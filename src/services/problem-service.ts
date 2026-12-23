import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { HydroClient } from '../hydro/client';
import { ORIGIN } from '../hydro/protocol';
import { check } from '../hydro/errors';
import { DOMAIN, Problem, TRAINING, Training } from '../parsing/problem';
import { atomicWrite, loadJson } from '../storage/files';

type Index = Omit<Training, 'problems'> & { version: 1; updated: number; problems: Problem[] };

export class ProblemService {
  training?: Training;
  updated = 0;
  readonly dir: string;
  private syncing?: Promise<void>;
  private requests = new Map<number, Promise<Problem>>();
  private readonly index: string;

  constructor(root: string, private client: Pick<HydroClient, 'training' | 'problem'>) {
    this.dir = join(root, 'public', new URL(ORIGIN).host, DOMAIN, TRAINING);
    this.index = join(this.dir, 'index.json');
  }

  async restore() {
    const snapshot = await loadJson<Index>(this.index);
    if (snapshot?.version !== 1 || !Array.isArray(snapshot.problems)
      || !Array.isArray(snapshot.chapters) || !Array.isArray(snapshot.missing)
      || !snapshot.chapters.every(c => typeof c?.title === 'string' && Array.isArray(c.pids))
      || !snapshot.problems.every(p => p?.domainId === DOMAIN && Number.isSafeInteger(p.docId)
        && typeof p.title === 'string' && typeof p.content === 'string' && typeof p.pid === 'string')) return;
    this.training = { chapters: snapshot.chapters, missing: snapshot.missing,
      problems: new Map(snapshot.problems.map(p => [p.docId, p])) };
    this.updated = snapshot.updated;
  }

  sync(signal: AbortSignal) {
    return this.syncing ??= this.download(signal).finally(() => { this.syncing = undefined; });
  }

  private async download(signal: AbortSignal) {
    const next = await this.client.training(signal);
    const snapshot: Index = { ...next, version: 1, updated: Date.now(), problems: [...next.problems.values()] };
    await atomicWrite(this.index, JSON.stringify(snapshot));
    this.training = next;
    this.updated = snapshot.updated;
  }

  detail(problem: Problem, signal: AbortSignal, refresh = false) {
    const { docId } = problem;
    const existing = this.requests.get(docId);
    if (existing) return existing;
    const job = this.readDetail(problem, signal, refresh).finally(() => this.requests.delete(docId));
    this.requests.set(docId, job);
    return job;
  }

  private async readDetail(problem: Problem, signal: AbortSignal, refresh: boolean) {
    const path = join(this.dir, 'details', problem.docId + '.json');
    const cached = await loadJson<{ version: number; updated: number; problem: Problem }>(path);
    const stored = cached?.problem;
    const valid = cached?.version === 1 && stored?.docId === problem.docId &&
      stored.domainId === DOMAIN && stored.pid === problem.pid && typeof stored.content === 'string' && stored.content;
    if (!refresh) {
      if (valid && cached.updated >= this.updated) return stored;
      if (problem.content) return problem;
    }
    try {
      const detail = await this.client.problem(problem.docId, signal);
      check(detail.docId === problem.docId && detail.pid === problem.pid && detail.content.trim());
      await atomicWrite(path, JSON.stringify({ version: 1, updated: Date.now(), problem: detail }));
      return detail;
    } catch (e) {
      if (!refresh && !signal.aborted && valid) return stored;
      throw e;
    }
  }

  async image(src: string, signal: AbortSignal) {
    const url = new URL(src);
    check(url.origin === ORIGIN && /^\/(?:d\/system\/)?p\/[^/]+\/file\//.test(url.pathname));
    const ext = /\.(png|jpe?g|gif|webp|svg)$/i.exec(url.pathname)?.[1];
    check(ext);
    const path = join(this.dir, 'images', createHash('sha256').update(src).digest('hex') + '.' + ext);
    if (await stat(path).then(s => s.isFile(), () => false)) return path;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    let next = url;
    for (let n = 0; n < 4; n++) {
      check(next.origin === ORIGIN && !next.username && !next.password);
      const res = await fetch(next, { credentials: 'omit', redirect: 'manual', signal: stop });
      const redirect = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && redirect) {
        await res.body?.cancel();
        next = new URL(redirect, next);
        continue;
      }
      check(res.ok && res.body && /^image\//.test(res.headers.get('content-type') ?? ''));
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          check(size <= 8 * 1024 * 1024);
          chunks.push(value);
        }
      } finally { await reader.cancel(); }
      await atomicWrite(path, Buffer.concat(chunks));
      return path;
    }
    throw Error('Image redirects');
  }
}
