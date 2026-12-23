import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDetail, parseRecord } from '../src/hydro/protocol';
import { ProgressService } from '../src/services/progress-service';

function fixture(n: number, score: number, pid = 45, status = 2) {
  return { _id:n.toString(16).padStart(24,'0'), domainId:'system', pid, uid:7, status, score };
}
const row = (n: number, score: number, pid = 45, status = 2) => parseRecord(fixture(n,score,pid,status),7);
const ids = new Set([45,46,47]);
const signal = new AbortController().signal;
async function store(t: import('node:test').TestContext) {
  const root = await mkdtemp(join(tmpdir(),'csp-scores-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  return { root, p:new ProgressService(root,7) };
}

test('complete history, zero, missing, rejudge and arrivals out of order',async t => {
  const { p } = await store(t);
  assert.equal(p.stats(45).text,'未同步');
  const pages = [[row(3,0,46),row(2,30)],[row(1,80)]];
  await p.sync(async page=>pages[page-1]??[],ids,signal,0);
  assert.equal(p.stats(45).current,30);
  assert.equal(p.stats(45).best,80);
  assert.equal(p.stats(46).current,0);
  assert.equal(p.stats(47).text,'未尝试');
  assert.match(p.group([45,46,47,45],ids),/已尝试 2\/3 · 通过 0 · 最佳合计 80/);
  assert.match(p.group([45,46,47,999],ids),/已知合计/);
  await p.record(row(1,10));
  assert.equal(p.stats(45).best,30);
  await p.record(row(4,0,45,20));
  assert.equal(p.stats(45).current,30);
  assert.match(p.stats(45).text,/评测中/);
  await p.record(row(4,100,45,1));
  assert.equal(p.stats(45).passed,true);
});

test('incomplete history never reports a full best, repeated pages and shifting head stop iteration',async t=>{
  const { p } = await store(t);
  await assert.rejects(p.sync(async ()=>[row(2,30)],ids,signal,0));
  assert.equal(p.complete,false);
  assert.match(p.stats(45).text,/已知最高 30/);
  let calls=0;
  await assert.rejects(p.sync(async page=>page===1?[row(++calls,30)]:[],ids,signal,0));
  assert.equal(p.complete,false);
  const cancel = new AbortController();
  await assert.rejects(p.sync(async page=>{
    if (page===2) cancel.abort();
    return [row(5,40)];
  },ids,cancel.signal,0),{kind:'cancelled'});
  assert.equal(p.stats(45).best,40);
  assert.match(p.group([45,46,47],ids),/已知合计 40/);
});

test('restart isolates accounts, raw data, compiler diagnostics and code are not persisted', async t => {
  const { root, p } = await store(t);
  const detail = parseDetail({...fixture(3,40), code:'SOURCE_SECRET', compilerTexts:['COMPILE_SECRET'],
    testCases:[{score:0,status:2}], subtasks:{1:{score:40}}},7);
  assert.equal(detail.details?.length,2);
  assert.equal(detail.details?.[1]?.score,0);
  await p.record(detail);
  const disk = await readFile(join(root,'private','oj.shumeng.tech','system','7','progress.json'),'utf8');
  assert.doesNotMatch(disk,/SECRET|testCases|subtasks/);
  const first = new ProgressService(root,7), other = new ProgressService(root,8);
  await Promise.all([first.restore(),other.restore()]);
  assert.equal(first.stats(45).current,40);
  assert.equal(other.stats(45).attempted,false);
  assert.throws(()=>other.record(detail),{kind:'forbidden'});
});

test('a score received mid-sync wins over stale pages',async t=>{
  const { p }=await store(t);
  await assert.rejects(p.sync(async page=>{
    if(page===2){await p.record(row(5,80));return [];}
    return [row(5,0)];
  },ids,signal,0),{kind:'changed'});
  assert.equal(p.stats(45).best,80);
  assert.equal(p.complete,false);
});
