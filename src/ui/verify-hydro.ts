import * as vscode from 'vscode';
import { HydroClient, ClientOptions } from '../hydro/client';
import { check, HydroError } from '../hydro/errors';
import { CPP20, Judgement, ORIGIN } from '../hydro/protocol';
import { extractSamples, Problem, Training } from '../parsing/problem';
import { AuthService } from '../services/auth-service';
import { Receipt, SubmissionService } from '../services/submission-service';
import { readSource } from '../services/source';

const { window, workspace } = vscode;

function describe(row: Judgement) {
  return `${row.label} · 状态码 ${row.status} · ${row.score === undefined ? '暂无有效分数' : row.score + ' 分'}`;
}

export class Verification implements vscode.Disposable {
  private readonly auth: AuthService;
  private readonly submissions: SubmissionService;
  private readonly publicApi: HydroClient;
  private readonly output = window.createOutputChannel('CSP · 链路诊断');
  private readonly stop = new AbortController();
  private training?: Training;
  private busy = false;

  constructor(private readonly ctx: vscode.ExtensionContext, auth: AuthService) {
    const options: ClientOptions = {
      timeout: () => workspace.getConfiguration('csp').get('requestTimeoutMs', 15000),
      diagnostic: line => this.output.appendLine(line),
    };
    this.auth = auth;
    this.publicApi = new HydroClient(options);
    this.submissions = new SubmissionService(this.auth);
  }

  dispose() {
    this.stop.abort();
    this.publicApi.close();
    this.output.dispose();
  }

  private async publicCheck(signal: AbortSignal) {
    const t = await this.publicApi.training(signal);
    this.training = t;
    let pairs = 0, covered = 0;
    for (const problem of t.problems.values()) {
      const { samples } = extractSamples(problem.content);
      if (samples.length) covered++;
      pairs += samples.length;
    }
    // Bound the extra requests to the three known regressions.
    for (const pid of ['CSP202109C', 'CSP202309D', 'CSP202612C']) {
      const p = [...t.problems.values()].find(p => p.pid === pid);
      if (!p || extractSamples(p.content).samples.length) continue;
      const detail = await this.publicApi.problem(pid, signal);
      check(detail.docId === p.docId);
      const { samples } = extractSamples(detail.content);
      if (samples.length) covered++;
      pairs += samples.length;
    }
    const result = `${t.chapters.length} 章 · ${t.problems.size} 道可见题 · ${t.missing.length} 道缺失 · ${covered} 道含样例，共 ${pairs} 组`;
    this.output.appendLine(result);
    void window.showInformationMessage(result);
  }

  private async login(signal: AbortSignal) {
    const name = await window.showInputBox({ title: '曙梦 OJ · 登录', prompt: ORIGIN, placeHolder: '用户名' });
    if (!name?.trim()) return;
    const password = await window.showInputBox({
      title: '曙梦 OJ · 登录', password: true, prompt: '仅保存会话，不保存密码', ignoreFocusOut: true,
    });
    if (!password) return;
    const account = await this.auth.login(name.trim(), password, signal);
    void window.showInformationMessage(`已验证 ${account.name}。请重载开发宿主后选择“恢复并验证会话”。`);
  }

  private key() { return `shumeng.system.${this.auth.require().account.uid}.m1.receipt`; }

  private async poll(docId: number, rid: string, signal: AbortSignal, progress: vscode.Progress<{message: string}>) {
    const row = await this.submissions.poll(this.auth.require(), docId, rid, signal,
      row => progress.report({ message: row.label }));
    const state = row.state === 'final' && row.score !== undefined ? '已取得终态与分数' : '终态或分数有待核实';
    void window.showInformationMessage(`${state} · ${describe(row)} · rid ${rid}`, { modal: true });
  }

  private async history(signal: AbortSignal, progress: vscode.Progress<{message: string}>) {
    const { client, account } = this.auth.require();
    const receipt = this.ctx.globalState.get<Receipt>(this.key());
    let page = 1;
    for (;;) {
      const rows = await client.history(account.uid, page, signal);
      const choices = rows.map(row => ({
        label: `题目 ${row.docId} · ${describe(row)}`, description: row.rid,
        detail: row.rid === receipt?.rid ? 'M1 验证提交' : undefined, row,
      }));
      const next = { label: '查询下一页', description: '', detail: undefined, row: undefined };
      const picked = await window.showQuickPick(rows.length ? [...choices, next] : [], {
        title: `本人普通练习记录 · 第 ${page} 页 · ${rows.length} 条`, placeHolder: '选择记录查询详情，Esc 返回',
      });
      if (!picked) return;
      if (!picked.row) { page++; continue; }
      const { docId, rid } = picked.row;
      if (receipt && !receipt.rid && receipt.docId === docId) {
        const answer = await window.showWarningMessage('将所选记录关联到结果未知的验证提交？',
          { modal: true, detail: `请核对题目与记录 ${rid}。此操作不会发送源码。` }, '已核对，关联');
        if (answer) await this.ctx.globalState.update(this.key(), { docId, rid });
      }
      return this.poll(docId, rid, signal, progress);
    }
  }

  private async submit(signal: AbortSignal, progress: vscode.Progress<{message: string}>) {
    const { account } = this.auth.require();
    const key = this.key();
    const receipt = this.ctx.globalState.get<Receipt>(key);
    if (receipt?.rid) return this.poll(receipt.docId, receipt.rid, signal, progress);
    if (receipt) throw new HydroError('unknown');
    check(workspace.isTrusted && workspace.workspaceFolders?.length, 'workspace');
    const t = this.training ??= await this.publicApi.training(signal);
    const choice = await window.showQuickPick([...t.problems.values()].map(p => ({
      label: p.pid, description: p.title, problem: p,
    })), { title: '选择一道普通练习题', matchOnDescription: true });
    if (!choice) return;
    const problem = await this.publicApi.problem(choice.problem.pid, signal);
    check(problem.docId === choice.problem.docId, 'changed');
    const uri = (await window.showOpenDialog({
      title: '选择本次提交的源码', canSelectMany: false, filters: { 'C++': ['cpp', 'cc', 'cxx'] },
      defaultUri: workspace.workspaceFolders[0]?.uri,
    }))?.[0];
    if (!uri) return;
    const root = workspace.getWorkspaceFolder(uri);
    check(root && uri.scheme === 'file' && root.uri.scheme === 'file', 'workspace');
    const doc = await workspace.openTextDocument(uri);
    await window.showTextDocument(doc, { preview: false });
    if (doc.isDirty) {
      if (!await window.showWarningMessage('先保存源码再继续？', { modal: true }, '保存')) return;
      if (!await doc.save()) return;
    }
    const version = doc.version;
    const rid = await this.submissions.submit({
      problem,
      read: async () => {
        check(workspace.isTrusted && !doc.isClosed && !doc.isDirty && doc.version === version
          && workspace.getWorkspaceFolder(uri)?.uri.toString() === root.uri.toString(), 'changed');
        return readSource(root.uri.fsPath, uri.fsPath);
      },
      confirm: () => this.confirm(problem, account.name, workspace.asRelativePath(uri, true)),
      remember: receipt => this.ctx.globalState.update(key, receipt),
    }, signal);
    if (rid) return this.poll(problem.docId, rid, signal, progress);
  }

  private async confirm(p: Problem, name: string, file: string) {
    const detail = [ORIGIN, `账号　${name}`, `题目　${p.pid} · ${p.title}`, `文件　${file}`,
      `语言　C++20 · ${CPP20}`, '', '将上传当前文件的完整源码并产生一条真实评测记录。'].join('\n');
    return !!await window.showWarningMessage('确认向曙梦 OJ 提交一次？', { modal: true, detail }, '确认真实提交');
  }

  async run() {
    if (this.busy) return;
    this.busy = true;
    try {
      const active = this.auth.current;
      const receipt = active && this.ctx.globalState.get<Receipt>(this.key());
      const items = [
        { label: '检查公开题单和题面', action: 'public' },
        ...(!active ? [{ label: '登录曙梦 OJ', action: 'login' }] : []),
        { label: '恢复并验证会话', action: 'restore' },
        ...(active ? [
          { label: '查看本人记录与详情', action: 'history' },
          { label: receipt?.rid ? '继续查询验证记录' : receipt ? '提交结果未知，核对本人记录' : '验证一次真实提交',
            action: receipt && !receipt.rid ? 'history' : 'submit' },
        ] : []),
        { label: '退出并清除会话', action: 'logout' },
        { label: '查看脱敏诊断', action: 'diagnostics' },
      ];
      const picked = await window.showQuickPick(items, {
        title: `验证曙梦 OJ 链路 · ${active?.account.name ?? '未验证登录'}`,
      });
      if (!picked) return;
      if (picked.action === 'diagnostics') return this.output.show();
      await window.withProgress({ location: vscode.ProgressLocation.Notification, title: picked.label, cancellable: true },
        async (progress, token) => {
          const cancel = new AbortController();
          const listener = token.onCancellationRequested(() => cancel.abort());
          const signal = AbortSignal.any([this.stop.signal, cancel.signal]);
          try {
            switch (picked.action) {
              case 'public': return await this.publicCheck(signal);
              case 'login': return await this.login(signal);
              case 'restore': {
                const account = await this.auth.restore(signal);
                void window.showInformationMessage(`会话验证成功 · ${account.name}`);
                return;
              }
              case 'history': return await this.history(signal, progress);
              case 'submit': return await this.submit(signal, progress);
              case 'logout':
                if (!active) {
                  try { await this.auth.restore(signal); }
                  catch (e) {
                    await this.auth.invalidate();
                    if (!(e instanceof HydroError && e.kind === 'auth')) throw e;
                  }
                }
                await this.auth.logout(signal);
                void window.showInformationMessage('已退出并清除本地会话。');
            }
          } catch (e) {
            if (e instanceof HydroError && e.kind === 'auth') await this.auth.invalidate();
            const message = e instanceof HydroError ? e.message : '操作失败，请检查文件和本地存储。';
            this.output.appendLine(`${picked.action} · ${e instanceof HydroError ? e.kind : 'local'}`);
            void window.showErrorMessage(picked.action === 'logout' ? '无法确认远端注销。' + message : message);
          } finally {
            listener.dispose();
          }
        });
    } finally {
      this.busy = false;
    }
  }
}
