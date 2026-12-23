import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judge, matches } from '../src/services/local-judge';

const options = { compiler:'g++', args:['-std=c++20','-O2'], strict:false, sampleMs:220, maxBytes:4096 };
const sample = (input:string, output = '42\n') => ({ number:input, input, output });
const code = `
#include <cstdio>
#include <unistd.h>
int main(){
 int n;
 if(scanf("%d",&n)!=1) return 1;
 if(n==1) return 23;
 if(n==2) for(;;) sleep(1);
 if(n==3) for(;;) puts("abcdefghijk");
 if(n==4) {fork(); for(;;) sleep(1);}
 printf("%d  \\n",n);
}`;

test('comparison preserves significant whitespace', () => {
  assert.ok(matches(Buffer.from('42  \r\n'),'42',false));
  assert.ok(!matches(Buffer.from('  42\n'),'42',false));
  assert.ok(!matches(Buffer.from('42\n\n'),'42',false));
  assert.ok(!matches(Buffer.from('42\n'),'42',true));
});

test('G++ in spaced paths runs independently, limits outputs/time and reports failures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'judge fixture '));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const path = join(dir,'a b.cpp');
  await writeFile(path,code);
  const sig = new AbortController().signal;
  const rows = await judge(path,['42','0','1','2','3','4','42'].map(x=>sample(x)),options,sig,()=>{});
  assert.deepEqual(rows.map(r=>r.status),['PASSED','WRONG_ANSWER','RUNTIME_ERROR','TIMEOUT','OUTPUT_LIMIT','TIMEOUT','PASSED']);
  assert.equal(rows[4]?.actual.length,4096);
  const cancel = new AbortController();
  const stopped = await judge(path,[sample('4'),sample('42')],options,cancel.signal,msg=>{
    if(msg.startsWith('运行')) setTimeout(()=>cancel.abort(),40);
  });
  assert.equal(stopped.length,1);
  assert.equal(stopped[0]?.status,'CANCELLED');
  await writeFile(path,'invalid C++');
  const bad = await judge(path,[sample('42')],options,sig,()=>{});
  assert.equal(bad[0]?.status,'COMPILE_ERROR');
  assert.ok(bad[0]?.error);
  const missing = await judge(path,[],{...options,compiler:join(dir,'absent')},sig,()=>{});
  assert.match(missing[0]!.error,/compilerPath/);
});
