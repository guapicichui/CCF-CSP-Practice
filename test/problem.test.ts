import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProblem, parseTraining, extractSamples } from '../src/parsing/problem';
import { readSource } from '../src/services/source';

const base = {
  domainId: 'system', docId: 45, pid: 'CSP201312A', title: 'Synthetic',
  content: JSON.stringify({ en: 'english', zh: '旧版中文' }),
};
const fence = (name: string, text: string) => '```' + name + '\n' + text + '\n```\n';

test('reconcile chapters, PID aliases, nonstandard PIDs and orphaned/missing problems', () => {
  const training = parseTraining({
    tdoc: { dag: [
      { title: 'a', pids: [45, 10, 11, 12, 13, 14, 45] },
      { title: 'b', pids: [10, 45] },
    ] },
    pids: [45, 10, 11, 12, 13, 14, 15],
    pdict: { 45: base, CSP201312A: base, 10: { ...base, docId: 10, pid: 'CSP-V2' }, 15: { ...base, docId: 15, pid: undefined } },
    missing: [11, 12, 13, 14],
    psdict: { 45: { score: 50 } },
  });
  assert.equal(training.problems.size, 3);
  assert.equal(training.problems.get(10)?.pid, 'CSP-V2');
  assert.equal(training.problems.get(15)?.pid, '15');
  assert.deepEqual(training.chapters.map(c => c.pids), [[45, 10, 11, 12, 13, 14], [10, 45], [15]]);
  assert.deepEqual(training.missing, [11, 12, 13, 14]);
  assert.ok(!('psdict' in training));
  assert.throws(() => parseTraining({ tdoc: { dag: [] } }));
});

test('statement selection handles old Markdown, JSON, empty, malformed and multilingual versions', () => {
  assert.equal(parseProblem({ pdoc: base }).content, '旧版中文');
  assert.equal(parseProblem({ pdoc: { ...base, content: 'raw' } }).content, 'raw');
  assert.equal(parseProblem({ pdoc: { ...base, content: '{"zh":' } }).content, '');
  assert.equal(parseProblem({
    pdoc: base, activeLang: 'en',
    statements: [{ lang: 'en', content: 'EN' }, { lang: 'zh-CN', content: '新中文' }],
  }).content, '新中文');
  assert.equal(parseProblem({
    pdoc: base, statements: [{ lang: 'zh', content: '   ' }, { lang: 'en', content: 'EN' }],
  }).content, '旧版中文');
  assert.throws(() => parseProblem({ pdoc: { ...base, domainId: 'different' } }));
});

for (const [pid, count] of [['CSP202109C', 2], ['CSP202309D', 1], ['CSP202612C', 1]] as const) {
  test(`${pid} uses details when the legacy statement is empty`, () => {
    const pdoc = { ...base, pid, content: '' };
    const content = Array.from({ length: count }, (_, i) =>
      fence('input' + (i + 1), '42') + fence('output' + (i + 1), '84')).join('');
    assert.equal(parseProblem({ pdoc }).content, '');
    const detail = parseProblem({ pdoc, statements: [{ lang: 'zh', content }] });
    assert.equal(extractSamples(detail.content).samples.length, count);
  });
}

test('numbered fences retain whitespace and input order, skip duplicate or incomplete pairs', () => {
  const { samples, invalid } = extractSamples(
    fence('output1', 'a') + fence('input2', '  b  ') + fence('cpp', 'int x;') + fence('input1', 'a')
    + fence('input3', 'x') + fence('output2', 'b') + fence('input3', 'x') + fence('output3', 'x')
    + fence('input4', 'missing') + fence('output5', 'missing'),
  );
  assert.deepEqual(samples, [
    { number: '2', input: '  b  \n', output: 'b\n' },
    { number: '1', input: 'a\n', output: 'a\n' },
  ]);
  assert.deepEqual(invalid, ['3', '4', '5']);
});

test('source selection accepts paths with spaces but rejects non-C++ and symlink escapes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csp-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'trusted workspace');
  await mkdir(root);
  await writeFile(join(root, 'a b.cpp'), 'sample');
  await writeFile(join(root, 'a.txt'), 'ignore');
  await writeFile(join(dir, 'outside.cpp'), 'outside');
  await symlink(join(dir, 'outside.cpp'), join(root, 'link.cpp'));
  assert.equal(await readSource(root, join(root, 'a b.cpp')), 'sample');
  for (const name of ['link.cpp', '../outside.cpp', 'a.txt']) {
    await assert.rejects(readSource(root, join(root, name)), { kind: 'workspace' });
  }
});
