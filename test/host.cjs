const vscode = require('vscode');
const assert = require('node:assert/strict');

async function assertTab(label) {
  for (let i = 0; i < 60; i++) {
    if (vscode.window.tabGroups.all.some(g => g.viewColumn === vscode.ViewColumn.Two
      && g.tabs.some(t => t.label.includes(label)))) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('Missing tab: ' + label);
}

exports.run = async function () {
  const extension = vscode.extensions.getExtension('local.csp-for-vscode');
  assert.ok(extension);
  const api = await extension.activate();
  let posts = 0;
  const rid = 'abcdef1234567890abcdef12';
  if (api) api.options.transport = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/login') return Response.json({ builtInLogin: true });
    if (path === '/home/settings/preference') return Response.json({ current: { _id: 123, uname: 'fixture' } });
    if (path === '/p/CSP201312A/submit') {
      if (init.method === 'POST') {
        posts++;
        assert.match(JSON.parse(init.body).code, /user content/);
        return Response.json({ rid });
      }
      return Response.json({ pdoc: { docId:45, domainId:'system' }, langRange: ['cc.cc20o2'] });
    }
    if (path === '/record/' + rid) return Response.json({
      rdoc: { _id: rid, domainId: 'system', pid: 45, uid: 123, status: 2, score: 30,
        testCases: [{status:1,score:30}], subtasks: {1:{score:30}} },
    });
    if (path === '/record') {
      const page = Number(new URL(url).searchParams.get('page'));
      return Response.json({ page, rdocs: page === 1 ? [
        { _id: rid, domainId:'system', pid:45, uid:123, status:2, score:30 },
        { _id:'abcdef1234567890abcdef11', domainId:'system', pid:45, uid:123, status:2, score:80 }
      ] : [] });
    }
    throw Error('Unexpected network request');
  };
  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('csp.actions'));
  assert.ok(!commands.includes('csp.dev.verifyHydro'));
  assert.equal(vscode.workspace.getConfiguration('csp').get('requestTimeoutMs'), 15000);
  assert.equal(typeof fetch, 'function');
  assert.equal(typeof Headers.prototype.getSetCookie, 'function');
  assert.equal(typeof AbortSignal.any, 'function');
  await vscode.commands.executeCommand('csp.openProblem', 45);
  const first = vscode.window.activeTextEditor;
  assert.ok(first?.document.uri.fsPath.endsWith('/2013/2013-12/CSP201312A/main.cpp'));
  assert.equal(first.viewColumn, vscode.ViewColumn.One);
  assert.match(first.document.getText(), /int main/);
  await first.edit(edit => edit.insert(new vscode.Position(0,0), '// user content\n'));
  await first.document.save();
  await vscode.commands.executeCommand('csp.openProblem', 45);
  assert.match(vscode.window.activeTextEditor.document.getText(), /^\/\/ user content/);
  await assertTab('题面');
  await vscode.commands.executeCommand('csp.runSamples');
  await assertTab('样例');
  assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, first.document.uri.fsPath);
  if (!api) {
    await vscode.commands.executeCommand('csp.addSample');
    assert.match(vscode.window.activeTextEditor.document.uri.fsPath, /custom-1\.in$/);
    console.log('CSP installed extension: offline statement, G++, samples and source verified');
    return;
  }
  await api.auth.login('fixture','mock');
  api.remote.sessionChanged();
  let confirmations = 0;
  api.remote.confirm = async detail => {
    assert.match(detail, /CSP201312A/);
    assert.match(detail, /main.cpp/);
    return ++confirmations === 2;
  };
  await vscode.commands.executeCommand('csp.submit');
  assert.equal(posts, 0);
  await vscode.commands.executeCommand('csp.submit');
  assert.equal(posts, 1);
  await assertTab('评测');
  assert.match(api.remote.result.webview.html, /30 分/);
  await vscode.commands.executeCommand('csp.syncProgress');
  assert.equal(api.progress.active.stats(45).best, 80);
  assert.equal(api.progress.active.stats(45).current, 30);
  assert.equal(api.progress.active.complete, true);
  await api.auth.invalidate();
  api.remote.sessionChanged();
  assert.equal(api.progress.active, undefined);
  assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, first.document.uri.fsPath);
  console.log('CSP host activation, test-mode isolation and network APIs verified');
};
