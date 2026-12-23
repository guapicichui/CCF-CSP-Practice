import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProblem, parseTraining } from '../src/parsing/problem';
import { ProblemService } from '../src/services/problem-service';
import { renderProblem } from '../src/parsing/render';
import { customSamples, newSample, openSource, sourcePath } from '../src/storage/workspace-store';

const base = { domainId: 'system', title: '<script>evil</script>', pid: 'CSP202605E3', docId: 77, content: '' };
const training = parseTraining({ tdoc: { dag: [{title:'场次',pids:[77]}] }, pids:[77], pdict:{77:base} });
const p = parseProblem({ pdoc: base });
const signal = new AbortController().signal;

test('coalesced training and detail cache survive restart, offline refresh and partial failure', async t => {
  const root = await mkdtemp(join(tmpdir(),'csp-cache-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  let hits = 0;
  const service = new ProblemService(root, {
    training: async () => {hits++; return training;},
    problem: async () => ({ ...p, content: 'Cached' }),
  });
  await Promise.all([service.sync(signal), service.sync(signal)]);
  assert.equal(hits, 1);
  await service.detail(p, signal);
  const offline = async () => {throw Error('offline');};
  const restored = new ProblemService(root, { training: offline, problem: offline });
  await restored.restore();
  await assert.rejects(restored.sync(signal));
  assert.equal(restored.training?.problems.get(77)?.pid, p.pid);
  assert.equal((await restored.detail(p, signal)).content,'Cached');
  assert.deepEqual((await readdir(restored.dir)).sort(),['details','index.json']);
});

test('exclusive creation, roots, variants, custom sample persistence and symlinks', async t => {
  const root = await mkdtemp(join(tmpdir(),'csp-workspace-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const rel = sourcePath(p);
  assert.equal(rel,'2026/2026-05/CSP202605E3/main.cpp');
  assert.equal(sourcePath({...p,pid:'../../a'}),'other/77/main.cpp');
  const f = await openSource(root, 'train', rel);
  assert.match(await readFile(f.path,'utf8'),/int main/);
  await writeFile(f.path,'my code');
  const s = await newSample(f.root, f.path);
  await writeFile(s.input, '42\n');
  await newSample(f.root, f.path);
  assert.equal((await customSamples(f.root, f.path))[0]?.input,'42\n');
  assert.equal((await openSource(root,'train',rel)).created,false);
  assert.equal(await readFile(f.path,'utf8'),'my code');
  await symlink(tmpdir(), join(root,'escape'));
  await assert.rejects(openSource(root,'escape',rel));
  await assert.rejects(openSource(root,'../bad',rel));
});

test('render math, numbered samples and attachments without enabling raw HTML or unsafe links', async () => {
  const content = '<script>bad()</script>\n\n$x^2$ [link](command:evil)\n\n![](file://foo.svg =300x)\n\n'
    + '```input1\n1\n```\n```output1\n2\n```';
  const r = await renderProblem({...p,content}, async url => {
    assert.equal(url, 'https://oj.shumeng.tech/p/77/file/foo.svg');
    return 'local-image';
  });
  assert.doesNotMatch(r.html, /<script|href="command:/);
  assert.match(r.html,/class="katex"/);
  assert.match(r.html,/src="local-image"/);
  assert.equal(r.samples[0]?.output,'2\n');
});
