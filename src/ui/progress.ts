import * as v from 'vscode';
import { AuthService, Session } from '../services/auth-service';
import { ProgressService } from '../services/progress-service';
import { Library } from './library';
import { RemoteActions } from './remote';
import { check } from '../hydro/errors';

export class Progress {
  private active?: ProgressService;
  private pending?: AbortController;
  private ready: Promise<void> = Promise.resolve();

  constructor(private lib: Library, private auth: AuthService, remote: RemoteActions) {
    remote.onSession = (session, login) => {
      this.dispose();
      this.redraw();
      this.ready = this.activate(session, login).catch(() => {
        if (session && session === auth.current) void v.window.showWarningMessage('恢复训练进度失败，请手动同步。');
      });
    };
    remote.onRecord = (session, row) => {
      const progress = this.active;
      if (auth.current !== session || !progress) return;
      void progress.record(row).catch(() => { void v.window.showWarningMessage('成绩更新未能保存到本机。'); });
      this.redraw();
    };
    lib.refresh = () => this.redraw();
  }

  private redraw() {
    const p = this.active;
    const t = this.lib.problems.training;
    if (!t) return;
    const visible = new Set(t.problems.keys());
    this.lib.tree.update(t, p && (n => p.stats(n)), p && (ids => p.group(ids, visible)));
    if (p) this.lib.view.message = p.scope;
    else this.lib.view.message = undefined;
  }

  private async activate(session?: Session, login = false) {
    if (!session) return;
    const p = this.active = new ProgressService(this.lib.ctx.globalStorageUri.fsPath, session.account.uid);
    await p.restore();
    if (session !== this.auth.current || p !== this.active) return;
    this.redraw();
    const state = this.lib.ctx.globalState;
    const key = 'shumeng.system.' + session.account.uid + '.askedHistory';
    if (login && !state.get(key)) {
      await state.update(key, true);
      void v.window.showInformationMessage('同步该账号全部可见的普通练习历史？以后可手动同步。', '同步历史成绩')
        .then(choice => {
          if (choice && session === this.auth.current) void v.commands.executeCommand('csp.syncProgress');
        });
    }
  }

  async sync() {
    const s = this.auth.require();
    await this.ready;
    const p = this.active;
    check(p && this.auth.current === s, 'auth');
    check(!this.pending, 'busy');
    const cancel = this.pending = new AbortController();
    try {
      await this.lib.ready;
      if (!this.lib.problems.training) await this.lib.sync(cancel.signal);
      const ids = new Set(this.lib.problems.training!.problems.keys());
      await v.window.withProgress({ location: v.ProgressLocation.Notification, title: '同步训练进度', cancellable: true },
        async (progress, token) => {
          const listener = token.onCancellationRequested(() => cancel.abort());
          try {
            await p.sync(page => {
              progress.report({ message: `第 ${page} 页` });
              return s.client.history(s.account.uid, page, cancel.signal);
            }, ids, cancel.signal);
          } finally { listener.dispose(); }
        });
    } finally {
      if (this.pending === cancel) this.pending = undefined;
      this.redraw();
    }
  }

  dispose() {
    this.pending?.abort();
    this.pending = undefined;
    this.active = undefined;
  }
}
