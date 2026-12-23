const { runTests } = require('@vscode/test-electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');

async function main() {
  // A launch from an Electron-based terminal can inherit Node-only CLI mode.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'csp-host-'));
  try {
    const folder = path.join(root, 'practice');
    await fs.mkdir(folder);
    const packaged = process.argv[2];
    const profile = ['--user-data-dir=' + path.join(root, 'data'), '--extensions-dir=' + path.join(root, 'extensions')];
    const cli = (...args) => execFileSync('code', [...profile, ...args], { encoding: 'utf8' });
    const dev = packaged ? path.join(root, 'runner') : path.resolve(__dirname, '..');
    if (packaged) {
      await fs.mkdir(dev);
      await fs.writeFile(path.join(dev, 'package.json'), JSON.stringify({
        name:'csp-test-runner', version:'1.0.0', publisher:'local', engines:{vscode:'^1.134.0'},
      }));
      cli('--install-extension', path.resolve(packaged));
      assert.match(cli('--list-extensions'), /local\.csp-for-vscode/);
    }
    const cache = path.join(root, 'data/User/globalStorage/local.csp-for-vscode/public/oj.shumeng.tech/system/68330d72efce6d5ac2765a62');
    await fs.mkdir(cache, { recursive: true });
    await fs.writeFile(path.join(cache, 'index.json'), JSON.stringify({
      version: 1, updated: Date.now(), chapters: [{ title: 'Test', pids: [45] }], missing: [],
      problems: [{ docId: 45, domainId: 'system', pid: 'CSP201312A', title: 'Test', language: 'zh',
        content: '```input1\n42\n```\n```output1\n42\n```' }],
    }));
    await runTests({
      vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH || '/usr/share/code/code',
      extensionDevelopmentPath: dev,
      extensionTestsPath: path.resolve(__dirname, '../test/host.cjs'),
      launchArgs: [
        folder,
        ...packaged ? [] : ['--disable-extensions'],
        '--disable-telemetry', '--disable-gpu', ...profile,
      ],
    });
    if (packaged) {
      cli('--uninstall-extension', 'local.csp-for-vscode');
      assert.doesNotMatch(cli('--list-extensions'), /local\.csp-for-vscode/);
      const dir = path.join(folder, '2013/2013-12/CSP201312A');
      assert.match(await fs.readFile(path.join(dir, 'main.cpp'), 'utf8'), /user content/);
      await fs.access(path.join(dir, 'samples/custom-1.in'));
      console.log('Installed VSIX passed. Uninstall preserved source and custom samples.');
    }
  } finally {
    await fs.rm(root, { force: true, recursive: true, maxRetries: 3 });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
