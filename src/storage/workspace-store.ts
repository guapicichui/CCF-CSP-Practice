import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { check } from '../hydro/errors';
import { Problem, Sample } from '../parsing/problem';

const template = `#include <bits/stdc++.h>
using namespace std;

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    return 0;
}
`;

export function dateOf(pid: string) {
  const m = /^CSP(\d{4})(0[1-9]|1[0-2])[A-Z]\d*$/i.exec(pid);
  return m ? { year: m[1]!, month: m[2]! } : undefined;
}

export function sourcePath(p: Problem) {
  const d = dateOf(p.pid);
  return d ? join(d.year, d.year + '-' + d.month, p.pid, 'main.cpp') : join('other', String(p.docId), 'main.cpp');
}

function within(root: string, file: string) {
  const rel = relative(root, file);
  check(!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep), 'workspace');
}

// Check each existing ancestor before creating the next component.
async function directory(root: string, target: string) {
  within(root, target);
  let current = root;
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    try { await mkdir(current); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    check((await lstat(current)).isDirectory(), 'workspace');
  }
  within(await realpath(root), await realpath(current));
  return current;
}

async function create(path: string, contents: string) {
  try { await writeFile(path, contents, { flag: 'wx' }); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  check((await lstat(path)).isFile(), 'workspace');
  return false;
}

export async function openSource(folder: string, subdir: string, relativePath: string) {
  const root = await directory(folder, resolve(folder, subdir));
  const path = resolve(root, relativePath);
  within(root, path);
  await directory(root, dirname(path));
  const created = await create(path, template);
  return { root, path, created };
}

export async function newSample(root: string, path: string) {
  const dir = await directory(root, join(dirname(path), 'samples'));
  const names = new Set(await readdir(dir));
  for (let i = 1; ; i++) {
    const name = 'custom-' + i;
    if (names.has(name + '.in') || names.has(name + '.out')) continue;
    const input = join(dir, name + '.in'), output = join(dir, name + '.out');
    if (!await create(input, '')) continue;
    check(await create(output, ''), 'workspace');
    return { input, output };
  }
}

export async function customSamples(root: string, path: string): Promise<Sample[]> {
  const dir = join(dirname(path), 'samples');
  let names: string[];
  try {
    within(await realpath(root), await realpath(dir));
    check((await lstat(dir)).isDirectory(), 'workspace');
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const read = async (name: string) => {
    const path = join(dir, name);
    check((await lstat(path)).isFile(), 'workspace');
    return readFile(path, 'utf8');
  };
  const inputs = names.filter(n => n.endsWith('.in')).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  check(names.filter(n => n.endsWith('.out')).length === inputs.length, 'samples');
  const samples: Sample[] = [];
  for (const file of inputs) {
    const name = file.slice(0, -3);
    check(names.includes(name + '.out'), 'samples');
    samples.push({ number: '自定义 ' + name, input: await read(file), output: await read(name + '.out') });
  }
  return samples;
}
