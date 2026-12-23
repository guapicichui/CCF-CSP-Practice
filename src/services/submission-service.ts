import { setTimeout as delay } from 'node:timers/promises';
import { check, HydroError } from '../hydro/errors';
import { Judgement } from '../hydro/protocol';
import { Problem } from '../parsing/problem';
import { AuthService, Session } from './auth-service';

export interface Receipt { docId: number; rid?: string }
export interface Submission {
  problem: Problem;
  read: () => Promise<string>;
  confirm: () => Promise<boolean>;
  remember: (receipt: Receipt | undefined) => PromiseLike<void>;
}

export class SubmissionService {
  private busy = false;
  constructor(private auth: AuthService) {}

  async submit({ problem, read, confirm, remember }: Submission, signal: AbortSignal) {
    check(!this.busy, 'busy');
    this.busy = true;
    try {
      const session = this.auth.require();
      const { client, account } = session;
      await client.checkOptions(problem, signal);
      const source = await read();
      check(source.trim(), 'workspace');
      check(!signal.aborted && this.auth.current === session, 'cancelled');
      if (!await confirm()) return;
      const verified = await client.verify(signal);
      check(verified.uid === account.uid, 'auth');
      // Persist the uncertain state before POST so an interrupted host cannot silently retry.
      const { docId } = problem;
      await remember({ docId });
      let rid: string;
      try {
        check(await read() === source && this.auth.current === session, 'changed');
        check(!signal.aborted, 'cancelled');
        rid = await client.submit(problem, source, signal);
      } catch (e) {
        if (!(e instanceof HydroError && e.kind === 'unknown')) await remember(undefined);
        throw e;
      }
      await remember({ docId, rid });
      return rid;
    } finally {
      this.busy = false;
    }
  }

  async poll(session: Session, docId: number, rid: string, signal: AbortSignal,
             report: (row: Judgement) => void, limitMs = 120_000) {
    const deadline = AbortSignal.timeout(limitMs);
    const stop = AbortSignal.any([deadline, signal]);
    try {
      for (let wait = 1000; ; wait = Math.min(5000, wait * 2)) {
        check(this.auth.current === session, 'auth');
        const row = await session.client.record(session.account.uid, rid, docId, stop);
        check(this.auth.current === session && !stop.aborted, 'cancelled');
        report(row);
        if (row.state !== 'pending') return row;
        await delay(wait, undefined, { signal: stop });
      }
    } catch (e) {
      if (stop.aborted) throw new HydroError(deadline.aborted ? 'timeout' : 'cancelled');
      throw e;
    }
  }
}
