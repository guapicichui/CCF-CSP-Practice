import * as v from 'vscode';
import { realpath } from 'node:fs/promises';
import { relative, isAbsolute, resolve, sep } from 'node:path';
import { check, HydroError } from '../hydro/errors';
import { Problem, Sample } from '../parsing/problem';
import { renderProblem } from '../parsing/render';
import { ProblemService } from '../services/problem-service';
import { openSource, sourcePath } from '../storage/workspace-store';
import { display, panel } from './panels';
import { Tree } from './tree';

export interface Exercise {
  problem: Problem;
  samples: Sample[];
  file?: { root: string; path: string; created: boolean };
  confirmed: boolean;
}
export const config = () => v.workspace.getConfiguration('csp');
type Binding = { folder: string; root: string; path: string; relative: string; confirmed: boolean };
const { window, workspace } = v;

export class Library {
  readonly tree = new Tree();
  readonly view = window.createTreeView('csp.training', { treeDataProvider: this.tree, showCollapseAll: true });
  readonly ready: Promise<void>;
  private statement?: v.WebviewPanel;
  private offline = false;
  private opening?: AbortController;
  private readonly opened = new Map<string, Exercise>();
  private last?: Exercise;
  private timer?: NodeJS.Timeout;
  refresh = () => {
    if (this.problems.training) this.tree.update(this.problems.training);
  };

  constructor(readonly ctx: v.ExtensionContext, readonly problems: ProblemService, private signal: AbortSignal) {
    this.ready = this.problems.restore().catch(() => { void window.showWarningMessage('题库缓存不可用，请刷新。'); });
    ctx.subscriptions.push(this.view, this.tree.changes, this,
      window.onDidChangeActiveTextEditor(() => this.context()),
      workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('csp.refreshIntervalMinutes')) this.schedule();
        if (e.affectsConfiguration('csp.workspaceRoot')) {
          this.last = undefined;
          this.opened.clear();
          this.context();
        }
      }));
  }

  start() {
    this.context();
    const show = async () => {
      await this.ready;
      if (this.signal.aborted) return;
      const interval = config().get<number>('refreshIntervalMinutes', 0);
      if (!this.problems.training || (interval && Date.now() - this.problems.updated >= interval * 60000)) {
        try { await this.sync(this.signal); }
        catch { this.describe(true); }
      } else this.describe(this.offline);
      this.schedule();
    };
    if (this.view.visible) void show();
    this.ctx.subscriptions.push(this.view.onDidChangeVisibility(e => { if (e.visible) void show(); }));
  }

  private schedule() {
    clearInterval(this.timer);
    const interval = config().get<number>('refreshIntervalMinutes', 0);
    if (interval > 0) this.timer = setInterval(() => {
      if (this.view.visible && Date.now() - this.problems.updated >= interval * 60000)
        void this.sync(this.signal).catch(() => this.describe(true));
    }, Math.min(interval * 60000, 2147483647));
  }

  private describe(offline = false) {
    this.offline = offline;
    this.view.description = this.problems.updated ? (offline ? '离线 · ' : '') + new Date(this.problems.updated).toLocaleString() : '';
    this.view.message = offline && !this.problems.training ? '无法同步，请检查网络后刷新。' : undefined;
    this.refresh();
  }

  async sync(signal: AbortSignal) {
    await this.ready;
    try { await this.problems.sync(signal); }
    catch (e) { this.describe(true); throw e; }
    this.describe();
  }

  private context() {
    const file = window.activeTextEditor?.document.uri.fsPath;
    const bound = file && (this.opened.has(file) || this.bindingKey(file));
    void v.commands.executeCommand('setContext', 'csp.bound', !!bound);
  }

  private bindingKey(file: string) {
    return this.ctx.workspaceState.keys().find(k => k.startsWith('binding.system.')
      && this.ctx.workspaceState.get<Binding>(k)?.path === file);
  }

  private async file(problem: Problem) {
    if (!workspace.isTrusted || !workspace.workspaceFolders?.length) return;
    const folders = workspace.workspaceFolders.filter(f => f.uri.scheme === 'file');
    const saved = this.ctx.workspaceState.get<string>('trainingFolder');
    const folder = folders.find(f => f.uri.fsPath === saved) ?? (folders.length === 1 ? folders[0]
      : await window.showWorkspaceFolderPick({ placeHolder: '选择练习工作区' }));
    if (!folder || folder.uri.scheme !== 'file') return;
    await this.ctx.workspaceState.update('trainingFolder', folder.uri.fsPath);
    const subdir = config().get<string>('workspaceRoot', '');
    const key = 'binding.system.' + problem.docId;
    const previous = this.ctx.workspaceState.get<Binding>(key);
    const reuse = previous?.folder === folder.uri.fsPath && previous.root === subdir;
    const relative = reuse ? previous.relative : sourcePath(problem);
    const conflict = this.bindingKey(resolve(folder.uri.fsPath, subdir, relative));
    check(!conflict || conflict === key, 'binding');
    const file = await openSource(folder.uri.fsPath, subdir, relative);
    const doc = await workspace.openTextDocument(v.Uri.file(file.path));
    await window.showTextDocument(doc, { viewColumn: v.ViewColumn.One, preview: false });
    let confirmed = file.created || (reuse && previous.confirmed);
    if (!confirmed) {
      confirmed = !!await window.showWarningMessage(`已有源码是否属于 ${problem.pid}？`,
        { modal: true, detail: `${relative}\n文件内容保持不变。确认归属后才可提交。` }, '确认绑定');
    }
    await this.ctx.workspaceState.update(key, { folder: folder.uri.fsPath, root: subdir, path: file.path, relative, confirmed });
    return { file, confirmed };
  }

  async open(id?: number, force = false) {
    await this.ready;
    if (!this.problems.training) await this.sync(this.signal);
    const training = this.problems.training!;
    if (id === undefined) {
      const option = await window.showQuickPick([...training.problems.values()].map(p => ({
        label: p.pid, description: p.title, id: p.docId,
      })), { title: '搜索 CSP 题目', matchOnDescription: true });
      if (!option) return;
      id = option.id;
    }
    const selected = training.problems.get(id);
    check(selected);
    this.opening?.abort();
    this.opening = new AbortController();
    const signal = AbortSignal.any([this.signal, this.opening.signal]);
    let problem = selected;
    try { problem = await this.problems.detail(selected, signal, force); }
    catch (e) {
      if (signal.aborted) return;
      if (force) throw e;
      void window.showWarningMessage('详情下载失败，仍可编辑本地源码。');
    }
    if (signal.aborted) return;
    let binding: Pick<Exercise, 'file' | 'confirmed'> | undefined;
    try {
      binding = await this.file(problem);
      if (!binding) void window.showInformationMessage('只读题面。打开并信任本地练习文件夹后可编辑代码。');
    }
    catch (e) {
      this.last = undefined;
      void window.showWarningMessage(e instanceof HydroError ? e.message : '无法创建或打开源码，请检查工作区写入权限。');
    }
    if (signal.aborted) return;
    if (!this.statement) {
      this.statement = panel(this.ctx, this.problems.dir, 'problem', problem.pid);
      this.statement.onDidDispose(() => { this.statement = undefined; this.opening?.abort(); });
    }
    const view = this.statement;
    view.title = problem.pid + ' · 题面';
    display(view, this.ctx, '<p>正在加载题面和图片…</p>');
    const render = await renderProblem(problem, async src => {
      const path = await this.problems.image(src, signal);
      return view.webview.asWebviewUri(v.Uri.file(path)).toString();
    });
    if (signal.aborted) return;
    this.last = { problem, samples: render.samples, confirmed: false, ...binding };
    if (binding?.file) this.opened.set(binding.file.path, this.last);
    this.context();
    if (this.statement === view) display(view, this.ctx, render.html);
  }

  async refreshProblem() { await this.open(this.last?.problem.docId, true); }

  async current() {
    check(workspace.isTrusted, 'workspace');
    const doc = window.activeTextEditor?.document;
    if (doc && !this.opened.has(doc.uri.fsPath)) {
      const key = this.bindingKey(doc.uri.fsPath);
      if (key) await this.open(Number(key.split('.').pop()));
    }
    const exercise = doc ? this.opened.get(doc.uri.fsPath) : this.last;
    if (!exercise?.file) throw new HydroError('workspace');
    const file = exercise.file;
    const folder = workspace.getWorkspaceFolder(v.Uri.file(file.path));
    check(workspace.isTrusted && folder && folder.uri.scheme === 'file', 'workspace');
    const rel = relative(await realpath(folder.uri.fsPath), await realpath(file.root));
    check(!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep), 'workspace');
    const source = await workspace.openTextDocument(v.Uri.file(file.path));
    if (source.isDirty && (!await window.showWarningMessage('先保存源码再继续？', { modal: true }, '保存')
      || !await source.save())) throw new HydroError('cancelled');
    return { ...exercise, file, source };
  }

  dispose() {
    this.opening?.abort();
    this.statement?.dispose();
    clearInterval(this.timer);
  }
}
