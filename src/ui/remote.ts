import * as v from 'vscode';
import { AuthService, Session } from '../services/auth-service';
import { Receipt, SubmissionService } from '../services/submission-service';
import { check, HydroError } from '../hydro/errors';
import { CPP20, Judgement, ORIGIN } from '../hydro/protocol';
import { markdown } from '../parsing/problem';
import { readSource } from '../services/source';
import { Library } from './library';
import { display, panel } from './panels';

const { window, workspace } = v;
const escape = markdown.utils.escapeHtml;

export function recordHtml(row: Judgement, title: string) {
  const metrics = [row.time == null ? '' : row.time + ' ms', row.memory == null ? '' : row.memory + ' KiB']
    .filter(Boolean).join('　·　');
  return `<header><small>${escape(title)}　/　曙梦 OJ</small>
    <h1>${escape(row.label)}　${row.score === undefined ? '' : row.score + ' 分'}</h1>
    <div>${metrics}　<a href="${ORIGIN}/record/${row.rid}">查看原始记录 ↗</a></div></header>`
    + (row.compiler ? `<h2>编译信息</h2><pre>${escape(row.compiler)}</pre>` : '')
    + (row.details?.length ? `<table><thead><tr><th>项目</th><th>状态</th><th>分数</th>
      <th>时间 (ms)</th><th>内存 (KiB)</th></tr></thead><tbody>` + row.details.map(part =>
        `<tr><td>${escape(part.label)}</td><td>${escape(part.status)}</td><td>${part.score ?? '—'}</td>
        <td>${part.time ?? '—'}</td><td>${part.memory ?? '—'}</td></tr>`).join('') + '</tbody></table>' : '')
    + (row.state === 'pending' ? '<p>正在查询。关闭此标签只会停止本地等待。</p>' : '');
}

export class RemoteActions {
  private result?: v.WebviewPanel;
  private readonly status = window.createStatusBarItem(v.StatusBarAlignment.Left, 10);
  private submissions: SubmissionService;
  private polling?: AbortController;
  private sending = false;
  private sessionBusy = false;
  private readonly life = new AbortController();
  onSession: (s?: Session, login?: boolean) => void = () => {};
  onRecord: (s: Session, row: Judgement) => void = () => {};

  constructor(private lib: Library, readonly auth: AuthService) {
    this.submissions = new SubmissionService(auth);
    this.status.command = 'csp.actions';
    this.status.show();
    this.update();
  }

  private get state() { return this.lib.ctx.globalState; }
  private key(s: Session) { return 'shumeng.system.' + s.account.uid; }

  private update(text = '') {
    this.status.text = `$(code) CSP　${this.auth.current?.account.name ?? '未登录'}${text && ' · ' + text}`;
    this.status.tooltip = '打开 CSP 操作列表';
  }

  sessionChanged(login = false) {
    this.polling?.abort();
    this.result?.dispose();
    this.update();
    this.onSession(this.auth.current, login);
  }

  async restore() {
    if (this.sessionBusy) return;
    this.sessionBusy = true;
    try {
      await this.auth.restore(this.life.signal);
      this.sessionChanged();
    } catch (e) {
      if (!(e instanceof HydroError && e.kind === 'auth')) this.update('会话待验证');
    } finally { this.sessionBusy = false; }
  }

  async login() {
    if (this.sessionBusy || this.sending) throw new HydroError('busy');
    if (this.auth.current) { void window.showInformationMessage('已登录，切换账号请先退出。'); return; }
    this.sessionBusy = true;
    try {
      const name = await window.showInputBox({ title: '曙梦 OJ · 登录', prompt: ORIGIN, placeHolder: '用户名' });
      if (!name?.trim()) return;
      const password = await window.showInputBox({ title: '曙梦 OJ · 登录', password: true,
        prompt: '仅保存会话，不保存密码', ignoreFocusOut: true });
      if (!password) return;
      await this.auth.login(name.trim(), password, this.life.signal);
      this.sessionChanged(true);
    } finally { this.sessionBusy = false; }
  }

  async logout() {
    if (this.sessionBusy || this.sending) throw new HydroError('busy');
    this.sessionBusy = true;
    try {
      this.polling?.abort();
      this.result?.dispose();
      if (!this.auth.current) await this.auth.restore(this.life.signal);
      const pending = this.auth.logout(this.life.signal);
      this.sessionChanged();
      await pending;
      void window.showInformationMessage('已退出曙梦 OJ。');
    } catch {
      await this.auth.invalidate();
      this.sessionChanged();
      void window.showWarningMessage('本地会话已清除，无法确认远端注销。');
    } finally { this.sessionBusy = false; }
  }

  async expired(session?: Session) {
    if (session && session === this.auth.current) {
      await this.auth.invalidate();
      this.sessionChanged();
    }
  }

  private receipts(s: Session) {
    return this.state.get<Receipt[]>(this.key(s) + '.receipts', []);
  }

  private save(s: Session, docId: number, receipt?: Receipt) {
    const rows = this.receipts(s).filter(r => r.docId !== docId);
    if (receipt) rows.unshift(receipt);
    return this.state.update(this.key(s) + '.receipts', rows);
  }

  private async confirm(detail: string) {
    return !!await window.showWarningMessage('确认向曙梦 OJ 提交？',
      { modal: true, detail }, '确认真实提交');
  }

  async submit() {
    if (this.sending || this.sessionBusy) throw new HydroError('busy');
    const s = this.auth.require();
    this.sending = true;
    let receipt: Receipt | undefined;
    try {
      const { file, source, confirmed, problem } = await this.lib.current();
      check(confirmed, 'changed');
      const previous = this.receipts(s).find(r => r.docId === problem.docId);
      if (previous && !previous.rid) throw new HydroError('unknown');
      const version = source.version;
      const relative = workspace.asRelativePath(source.uri, true);
      const detail = [ORIGIN, '账号　' + s.account.name, `题目　${problem.pid} · ${problem.title}`,
        '文件　' + relative, '语言　C++20 · ' + CPP20, '', '将上传此文件的完整源码并创建真实评测记录。'].join('\n');
      check(this.auth.current === s, 'changed');
      this.update('准备提交');
      const rid = await this.submissions.submit({
        problem,
        read: async () => {
          check(workspace.isTrusted && workspace.getWorkspaceFolder(source.uri)
            && !source.isClosed && !source.isDirty && source.version === version, 'changed');
          return readSource(file.root, file.path);
        },
        confirm: () => this.confirm(detail),
        remember: value => this.save(s, problem.docId, value ?? previous),
      }, this.life.signal);
      if (rid) receipt = { rid, docId: problem.docId };
    } finally { this.sending = false; this.update(); }
    if (receipt) await this.poll(s, receipt);
  }

  async refresh() {
    const s = this.auth.require();
    if (this.sending) throw new HydroError('busy');
    const choices = this.receipts(s);
    const m1 = this.state.get<Receipt>(this.key(s) + '.m1.receipt');
    const options = [...choices, ...(m1?.rid ? [m1] : [])].map(row => ({
      label: (row === m1 ? 'M1 · ' : '') + this.title(row.docId),
      description: row.rid ?? '提交结果未知，核对本人记录', row,
    }));
    const picked = await window.showQuickPick([...options,
      { label: '浏览本人近期记录', description: '从曙梦 OJ 查询', row: undefined }], { title: '刷新评测结果' });
    if (!picked) return;
    check(this.auth.current === s, 'changed');
    if (picked.row?.rid) return this.poll(s, picked.row);
    const uncertain = picked.row;
    for (let page = 1; ; page++) {
      const all = await s.client.history(s.account.uid, page, this.life.signal);
      check(this.auth.current === s, 'changed');
      const rows = all.filter(r => !uncertain || r.docId === uncertain.docId).map(row => ({
        label: this.title(row.docId), description: row.label + ' ' + (row.score ?? '—'), detail: row.rid, row,
      }));
      const next = { label: '下一页', description: '', detail: '', row: undefined };
      const skip = { ...next, label: '已核对，未生成记录，解除本题提交锁定' };
      const choice = await window.showQuickPick([...rows, ...(all.length ? [next] : []), ...(uncertain ? [skip] : [])],
        { title: `本人普通练习记录 · 第 ${page} 页` });
      if (!choice) return;
      check(this.auth.current === s, 'changed');
      if (choice === next) continue;
      if (uncertain) {
        const message = choice.row ? '将选中的评测关联到本题？' : '确认没有生成记录？解除锁定不会自动重新提交。';
        if (!await window.showWarningMessage(message, { modal: true }, '已核对')) return;
        await this.save(s, uncertain.docId, choice.row && { rid: choice.row.rid, docId: uncertain.docId });
      }
      if (choice.row) await this.poll(s, choice.row);
      return;
    }
  }

  private title(docId: number) {
    return this.lib.problems.training?.problems.get(docId)?.pid ?? '#' + docId;
  }

  private async poll(s: Session, receipt: Receipt) {
    check(this.auth.current === s && receipt.rid, 'changed');
    this.polling?.abort();
    const active = this.polling = new AbortController();
    const title = this.title(receipt.docId);
    if (!this.result) {
      this.result = panel(this.lib.ctx, this.lib.problems.dir, 'result', '评测');
      this.result.onDidDispose(() => { this.polling?.abort(); this.result = undefined; });
    }
    const view = this.result;
    view.title = title + ' · 评测';
    display(view, this.lib.ctx, '<p>正在查询评测记录…</p>');
    try {
      const rid = receipt.rid;
      await window.withProgress({ location: v.ProgressLocation.Notification, title: '曙梦 OJ · ' + title, cancellable: true },
        async (progress, token) => {
          const cancel = token.onCancellationRequested(() => active.abort());
          try {
            await this.submissions.poll(s, receipt.docId, rid, active.signal, row => {
              progress.report({ message: row.label });
              this.update(row.label);
              this.onRecord(s, row);
              display(view, this.lib.ctx, recordHtml(row, title));
            });
          } finally { cancel.dispose(); }
        });
    } catch (e) {
      if (this.result === view && this.polling === active) {
        display(view, this.lib.ctx, '<p>查询已停止。使用“CSP: 查询评测记录”继续查询。</p>');
      }
      throw e;
    } finally {
      if (this.polling === active) { this.polling = undefined; this.update(); }
    }
  }

  dispose() {
    this.life.abort();
    this.polling?.abort();
    this.result?.dispose();
    this.auth.close();
    this.status.dispose();
  }
}
