import { realpath, readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, sep } from 'node:path';
import { check } from '../hydro/errors';

export async function readSource(root: string, file: string) {
  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(file)]);
  const local = relative(realRoot, realFile);
  check(local && !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep)
    && ['.cpp', '.cc', '.cxx'].includes(extname(realFile).toLowerCase()), 'workspace');
  const info = await stat(realFile);
  check(info.isFile() && info.size <= 2 * 1024 * 1024, 'workspace');
  return readFile(realFile, 'utf8');
}
