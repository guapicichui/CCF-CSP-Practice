import * as v from 'vscode';
import { Verification } from './ui/verify-hydro';
import { HydroClient, ClientOptions } from './hydro/client';
import { check, HydroError } from './hydro/errors';
import { ProblemService } from './services/problem-service';
import { config, Library } from './ui/library';
import { LocalActions } from './ui/local';
import { RemoteActions } from './ui/remote';
import { AuthService } from './services/auth-service';
import { Progress } from './ui/progress';

export function activate(ctx: v.ExtensionContext) {
  const stop = new AbortController();
  const output = v.window.createOutputChannel('CSP');
  const options: ClientOptions = {
    timeout: () => config().get('requestTimeoutMs', 15000),
    diagnostic: message => output.appendLine(message),
  };
  const client = new HydroClient(options);
  const library = new Library(ctx, new ProblemService(ctx.globalStorageUri.fsPath, client), stop.signal);
  const auth = new AuthService(ctx.secrets, options);
  const remote = new RemoteActions(library, auth);
  const local = new LocalActions(library);
  const progress = new Progress(library, auth, remote);
  ctx.subscriptions.push(remote, local, progress);
  const development = ctx.extensionMode === v.ExtensionMode.Development;
  ctx.subscriptions.push(output, { dispose() { stop.abort(); client.close(); } });
  if (development) {
    const verification = new Verification(ctx, auth);
    ctx.subscriptions.push(verification,
      v.commands.registerCommand('csp.dev.verifyHydro', async () => {
        await verification.run();
        remote.sessionChanged();
      }));
  }
  const actions = new Map<string, (arg: unknown) => unknown>([
    ['syncTraining', () => library.sync(stop.signal)],
    ['searchProblem', () => library.open()],
    ['openProblem', arg => {
      const id = arg instanceof v.TreeItem ? arg.command?.arguments?.[0] : arg;
      check(id === undefined || typeof id === 'number');
      return library.open(id);
    }],
    ['refreshProblem', () => library.refreshProblem()],
    ['addSample', () => local.add()],
    ['runSamples', () => local.run(false)],
    ['runSample', () => local.run(true)],
    ['cancelRun', () => local.cancel()],
    ['login', () => remote.login()],
    ['logout', () => remote.logout()],
    ['submit', () => remote.submit()],
    ['refreshRecord', () => remote.refresh()],
    ['syncProgress', () => progress.sync()],
    ['showDiagnostics', () => output.show()],
  ]);
  const menu: { command: string; title: string }[] = ctx.extension.packageJSON.contributes.commands;
  ctx.subscriptions.push(v.commands.registerCommand('csp.actions', async () => {
    const items = menu.filter(c => actions.has(c.command.slice(4))).map(c => ({ label: c.title, command: c.command }));
    if (development) items.push({ label: '验证曙梦 OJ 链路', command: 'csp.dev.verifyHydro' });
    const picked = await v.window.showQuickPick(items, { title: 'CSP · 操作列表' });
    if (picked) await v.commands.executeCommand(picked.command);
  }));
  for (const [name, execute] of actions) {
    ctx.subscriptions.push(v.commands.registerCommand('csp.' + name, async arg => {
      const session = auth.current;
      try { await execute(arg); }
      catch (e) {
        if (e instanceof HydroError && e.kind === 'cancelled') return;
        const kind = e instanceof HydroError ? e.kind : 'local';
        if (kind === 'auth') await remote.expired(session);
        output.appendLine(`${name} · ${kind}`);
        void v.window.showErrorMessage(e instanceof HydroError ? e.message : '操作失败，请检查路径、权限和本地存储。');
      }
    }));
  }
  library.start();
  if (ctx.extensionMode === v.ExtensionMode.Test) return { options, auth, remote, library, progress };
  void remote.restore();
}
