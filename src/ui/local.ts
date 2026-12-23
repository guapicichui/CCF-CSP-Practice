import * as v from 'vscode';
import { dirname, join } from 'node:path';
import { config, Library } from './library';
import { display, panel } from './panels';
import { markdown } from '../parsing/problem';
import { check } from '../hydro/errors';
import { judge, Outcome } from '../services/local-judge';
import { customSamples, newSample } from '../storage/workspace-store';
import { readSource } from '../services/source';

const escape = markdown.utils.escapeHtml;
const { window, workspace } = v;

export function localHtml(pid: string, rows: Outcome[], total: number) {
  const passed = rows.filter(r => r.status === 'PASSED').length;
  const ms = rows.reduce((n, r) => n + r.ms, 0);
  return `<header><small>${escape(pid)}　/　本地样例</small><h1>${passed} / ${total} 通过</h1>
    <div>${ms} ms　·　仅用于样例检查，成绩以远程评测为准</div></header>` +
    rows.map(r => `<details ${r.status === 'PASSED' ? '' : 'open'}><summary>${escape(r.number)}
      <strong class="${r.status === 'PASSED' ? 'pass' : 'fail'}">${r.status}</strong>　${r.ms} ms</summary>
      ${r.number === '编译' ? '' : `<small>输入</small><pre>${escape(r.input)}</pre>
      <div class="diff"><div><small>期望输出</small><pre>${escape(r.output)}</pre></div>
      <div><small>实际输出</small><pre>${escape(r.actual)}</pre></div></div>`}
      ${r.error ? `<small>诊断</small><pre>${escape(r.error)}</pre>` : ''}</details>`).join('');
}

export class LocalActions {
  private running?: AbortController;
  private result?: v.WebviewPanel;

  constructor(private lib: Library) {}

  async add() {
    const { file } = await this.lib.current();
    const pair = await newSample(file.root, file.path);
    await window.showTextDocument(v.Uri.file(pair.input), { viewColumn: v.ViewColumn.One, preview: false });
    await window.showTextDocument(v.Uri.file(pair.output), { viewColumn: v.ViewColumn.Two, preserveFocus: true, preview: false });
    void window.showInformationMessage('左侧填写输入，右侧填写期望输出。保存后切回 main.cpp 运行。');
  }

  async run(single: boolean) {
    if (this.running) { void window.showInformationMessage('已有样例正在运行。'); return; }
    const controller = this.running = new AbortController();
    try {
      const { problem, file, samples, source } = await this.lib.current();
      const prefix = join(dirname(file.path), 'samples') + '/';
      const dirty = workspace.textDocuments.filter(d => d.isDirty && d.uri.fsPath.startsWith(prefix)
        && /\.(in|out)$/.test(d.uri.fsPath));
      if (dirty.length) {
        if (!await window.showWarningMessage('先保存本题自定义样例？', { modal: true }, '保存')) return;
        for (const d of dirty) if (!await d.save()) return;
      }
      let cases = [...samples, ...await customSamples(file.root, file.path)];
      if (!cases.length) { void window.showInformationMessage('没有可运行的样例，请添加自定义样例。'); return; }
      if (single) {
        const choice = await window.showQuickPick(cases.map(row => ({ label: '样例 ' + row.number, row })));
        if (!choice) return;
        cases = [choice.row];
      }
      check(workspace.isTrusted && !source.isDirty, 'workspace');
      await readSource(file.root, file.path);
      const settings = config();
      await v.commands.executeCommand('setContext', 'csp.running', true);
      const rows = await window.withProgress({
        location: v.ProgressLocation.Notification, title: problem.pid, cancellable: true,
      }, async (progress, token) => {
        const cancel = token.onCancellationRequested(() => controller.abort());
        try {
          return await judge(file.path, cases, {
            compiler: settings.get<string>('compilerPath', 'g++'),
            args: settings.get<string[]>('compilerArgs', ['-std=c++20', '-O2']),
            strict: settings.get<string>('compareMode') === 'strict',
          }, controller.signal, message => progress.report({ message }));
        } finally { cancel.dispose(); }
      });
      if (!this.result) {
        this.result = panel(this.lib.ctx, this.lib.problems.dir, 'result', '本地样例');
        this.result.onDidDispose(() => { this.result = undefined; });
      }
      this.result.title = problem.pid + ' · 样例';
      display(this.result, this.lib.ctx, localHtml(problem.pid, rows, cases.length));
    } finally {
      this.running = undefined;
      await v.commands.executeCommand('setContext', 'csp.running', false);
    }
  }

  cancel() { this.running?.abort(); }
  dispose() { this.cancel(); this.result?.dispose(); }
}
