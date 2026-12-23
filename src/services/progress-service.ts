import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Judgement, ORIGIN } from '../hydro/protocol';
import { check, HydroError } from '../hydro/errors';
import { DOMAIN } from '../parsing/problem';
import { atomicWrite, loadJson } from '../storage/files';

type Snapshot = {
  version: 1;
  uid: number;
  complete: boolean;
  updated: number;
  rows: Judgement[];
};

function summary(row: Judgement): Judgement {
  const { uid, rid, docId, status, label, state, score } = row;
  return { uid, rid, docId, status, label, state, score, time: undefined, memory: undefined };
}

export class ProgressService {
  private rows = new Map<string, Judgement>();
  private path: string;
  private writing = Promise.resolve();
  private revision = 0;
  private syncing = false;
  complete = false;
  updated = 0;

  constructor(root: string, readonly uid: number) {
    this.path = join(root, 'private', new URL(ORIGIN).host, DOMAIN, String(uid), 'progress.json');
  }

  async restore() {
    const saved = await loadJson<Snapshot>(this.path);
    if (saved?.version !== 1 || saved.uid !== this.uid || !Array.isArray(saved.rows)
      || !saved.rows.every(r => r?.uid === this.uid && typeof r.rid === 'string'
        && Number.isSafeInteger(r.docId) && typeof r.label === 'string')) return;
    for (const row of saved.rows) if (!this.rows.has(row.rid)) this.rows.set(row.rid, summary(row));
    this.complete = saved.complete === true;
    this.updated = saved.updated;
  }

  private save() {
    const snapshot: Snapshot = { version: 1, uid: this.uid, complete: this.complete,
      updated: this.updated, rows: [...this.rows.values()] };
    this.writing = this.writing.catch(() => {}).then(() => atomicWrite(this.path, JSON.stringify(snapshot)));
    return this.writing;
  }

  record(row: Judgement) {
    check(row.uid === this.uid, 'forbidden');
    this.rows.set(row.rid, summary(row));
    this.revision++;
    return this.save();
  }

  async sync(fetchPage: (page: number) => Promise<Judgement[]>, ids: Set<number>, signal: AbortSignal, gapMs = 300) {
    check(!this.syncing, 'busy');
    this.syncing = true;
    const revision = this.revision;
    const incoming = new Map<string, Judgement>();
    const seen = new Set<string>();
    let head = '', previous = '';
    try {
      for (let page = 1; ; page++) {
        check(!signal.aborted, 'cancelled');
        const rows = await fetchPage(page);
        check(!signal.aborted, 'cancelled');
        if (!rows.length) break;
        for (const row of rows) {
          check(row.uid === this.uid, 'forbidden');
          check(!seen.has(row.rid) && (!previous || previous > row.rid));
          seen.add(row.rid);
          previous = row.rid;
          if (ids.has(row.docId)) incoming.set(row.rid, summary(row));
        }
        if (page === 1) head = rows.map(r => r.rid).join(',');
        await delay(gapMs, undefined, { signal });
      }
      // An insertion at the front shifts every offset page; don't claim full coverage.
      if (head) {
        const first = await fetchPage(1);
        check(first.map(r => r.rid).join(',') === head);
      }
      check(!signal.aborted, 'cancelled');
      check(this.revision === revision, 'changed');
      this.rows = incoming;
      this.complete = true;
      this.updated = Date.now();
    } catch (e) {
      for (const [rid, row] of incoming) {
        if (!this.rows.has(rid) || revision === this.revision) this.rows.set(rid, row);
      }
      this.complete = false;
      this.updated = Date.now();
      throw signal.aborted ? new HydroError('cancelled') : e;
    } finally {
      this.syncing = false;
      await this.save();
    }
  }

  get scope() {
    return this.updated
      ? (this.complete ? '全部可见历史' : '部分历史') + ' · ' + new Date(this.updated).toLocaleString()
      : '尚未同步历史';
  }

  stats(docId: number) {
    const rows = [...this.rows.values()].filter(r => r.docId === docId).sort((a,b) => b.rid.localeCompare(a.rid));
    const scored = rows.filter(r => r.state === 'final' && r.score !== undefined);
    const current = scored[0]?.score;
    const best = scored.length ? Math.max(...scored.map(r => r.score!)) : undefined;
    const attempted = rows.length > 0;
    const passed = rows.some(r => r.status === 1);
    const latest = rows[0];
    const known = this.complete && rows.every(r => r.state === 'final'
      && (r.score !== undefined || [8, 9, 10, 30].includes(r.status)));
    let text = this.complete ? '未尝试' : '未同步';
    if (latest) {
      const status = latest.score === undefined || latest.status === 7 ? latest.label + ' · ' : '';
      text = status + (current === undefined ? '暂无可见分数'
        : `当前 ${current} · ${known ? '历史最高' : '已知最高'} ${best}`);
    }
    const icon = latest?.state === 'pending' ? 'sync~spin' : passed ? 'pass' : attempted ? 'circle-filled' : 'circle-outline';
    return { current, best, attempted, passed, known, text, icon };
  }

  group(ids: number[], visible: Set<number>) {
    const unique = [...new Set(ids)];
    const stats = unique.map(n => this.stats(n));
    const full = unique.every((n,i) => visible.has(n) && stats[i]?.known);
    const sum = stats.reduce((n,s) => n + (s.best ?? 0), 0);
    const n = stats.filter(s => s.attempted).length;
    const passed = stats.filter(s => s.passed).length;
    const value = full || stats.some(s => s.best !== undefined) ? String(sum) : '—';
    return `${full ? '已尝试' : '已知尝试'} ${n}/${stats.length} · 通过 ${passed} · ${full ? '最佳合计' : '已知合计'} ${value}`;
  }
}
