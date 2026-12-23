import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sample } from '../parsing/problem';

type Stop = 'CANCELLED' | 'TIMEOUT' | 'OUTPUT_LIMIT';
interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: Buffer;
  err: string;
  ms: number;
  stopped?: Stop;
}
export interface Outcome extends Sample {
  status: Stop | 'COMPILE_ERROR' | 'RUNTIME_ERROR' | 'PASSED' | 'WRONG_ANSWER';
  actual: string;
  error: string;
  ms: number;
}
export interface Options {
  compiler: string;
  args: string[];
  strict: boolean;
  compileMs?: number;
  sampleMs?: number;
  maxBytes?: number;
}

function execute(cwd: string, command: string, args: string[], input: string,
                 timeout: number, cap: number, signal: AbortSignal): Promise<ProcessResult> {
  return new Promise(resolve => {
    const start = performance.now();
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let remaining = cap;
    let stopped: Stop | undefined;
    if (signal.aborted) {
      resolve({ code: null, signal: null, out: Buffer.alloc(0), err: '', ms: 0, stopped: 'CANCELLED' });
      return;
    }
    const child = spawn(command, args, { cwd, shell: false, detached: true, stdio: 'pipe' });
    const killGroup = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { /* the process group has already exited */ }
    };
    const stop = (reason: Stop) => { stopped ??= reason; killGroup(); };
    const cancel = () => stop('CANCELLED');
    const timer = setTimeout(() => stop('TIMEOUT'), timeout);
    signal.addEventListener('abort', cancel, { once: true });
    function collect(chunks: Buffer[], data: Buffer) {
      if (stopped) return;
      chunks.push(data.subarray(0, remaining));
      remaining -= data.length;
      if (remaining < 0) stop('OUTPUT_LIMIT');
    }
    child.stdout.on('data', data => collect(stdout, data));
    child.stderr.on('data', data => collect(stderr, data));
    child.stdin.on('error', () => { /* Programs may exit before consuming stdin. */ });
    child.on('error', (e: NodeJS.ErrnoException) => {
      stderr.push(Buffer.from(e.code === 'ENOENT' ? '找不到可执行文件，请检查 csp.compilerPath。' : e.message));
    });
    child.once('exit', killGroup);
    child.once('close', (code, sig) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      resolve({ code, signal: sig, out: Buffer.concat(stdout), err: Buffer.concat(stderr).toString(),
        ms: Math.round(performance.now() - start), stopped });
    });
    child.stdin.end(input);
  });
}

export function matches(actual: Buffer, expected: string, strict: boolean) {
  if (strict) return actual.equals(Buffer.from(expected));
  const normalize = (s: string) => s.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n$/, '');
  return normalize(actual.toString()) === normalize(expected);
}

export async function judge(file: string, samples: Sample[], options: Options,
                            signal: AbortSignal, report: (message: string) => void): Promise<Outcome[]> {
  const dir = await mkdtemp(join(tmpdir(), 'csp-run-'));
  const binary = join(dir, 'main');
  const limit = options.maxBytes ?? 1024 * 1024;
  const results: Outcome[] = [];
  try {
    report('正在编译');
    const compile = await execute(dir, options.compiler, [...options.args, file, '-o', binary], '',
      options.compileMs ?? 30000, limit, signal);
    if (compile.stopped || compile.code !== 0) {
      return [{ number: '编译', input: '', output: '', actual: compile.out.toString(),
        status: compile.stopped ?? 'COMPILE_ERROR', error: compile.err, ms: compile.ms }];
    }
    for (const s of samples) {
      report(`运行样例 ${results.length + 1} / ${samples.length}`);
      const r = await execute(dir, binary, [], s.input, options.sampleMs ?? 5000, limit, signal);
      const status = r.stopped ?? (r.code !== 0 ? 'RUNTIME_ERROR' :
        matches(r.out, s.output, options.strict) ? 'PASSED' : 'WRONG_ANSWER');
      const error = status === 'RUNTIME_ERROR' ? `${r.signal ?? '退出码 ' + r.code}\n${r.err}` : r.err;
      results.push({ ...s, status, actual: r.out.toString(), error, ms: r.ms });
      if (status === 'CANCELLED') break;
    }
    return results;
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
