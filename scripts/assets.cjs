const fs = require('node:fs');
const path = require('node:path');

fs.mkdirSync('dist/katex', { recursive: true });
fs.copyFileSync('node_modules/katex/dist/katex.min.css', 'dist/katex/katex.min.css');
fs.cpSync('node_modules/katex/dist/fonts', 'dist/katex/fonts', { recursive: true });

const notices = [];
for (const [dir, pkg] of Object.entries(require('../package-lock.json').packages)) {
  if (!dir || pkg.dev) continue;
  const license = fs.readdirSync(dir).find(n => /^licen[cs]e(-MIT)?(?:\..*)?$/i.test(n));
  if (!license) throw new Error('Missing license: ' + dir);
  notices.push(dir.replace('node_modules/', '') + ' ' + pkg.version + '\n' +
    fs.readFileSync(path.join(dir, license), 'utf8'));
}
fs.writeFileSync('dist/THIRD-PARTY-NOTICES.txt', notices.join('\n\n'));
