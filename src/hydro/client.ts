import { CookieJar } from 'tough-cookie';
import { check, HydroError, obj } from './errors';
import { CPP20, identity, ORIGIN, parseHistory, parseDetail, recordId } from './protocol';
import { parseProblem, parseTraining, Problem, TRAINING } from '../parsing/problem';

export type Transport = (url: string, options: RequestInit) => Promise<Response>;
export type ClientOptions = {
  transport?: Transport;
  timeout?: () => number;
  diagnostic?: (message: string) => void;
};

function classify(response: Response, body: unknown, authPath?: string) {
  const login = authPath === '/login';
  const error = obj(body) && obj(body.error) ? body.error : undefined;
  const name = typeof error?.name === 'string' ? error.name : '';
  const url = response.headers.get('location') ?? (obj(body) && typeof body.url === 'string' ? body.url : '');
  if (url) {
    const target = new URL(url, ORIGIN);
    check(target.origin === ORIGIN);
    if (/^\/(?:d\/system\/)?login\/?$/.test(target.pathname)) {
      throw new HydroError(login ? 'credentials' : 'auth');
    }
    // Session changes are confirmed separately with a protected GET. Never replay a POST.
    if (authPath && [302, 303].includes(response.status) && !error) return {};
  }
  if (response.status === 429 || /RateLimit|TooManyRequests/i.test(name)) throw new HydroError('limited');
  if (/2FA|Authn|TwoFactor|Captcha/i.test(name)) throw new HydroError('challenge');
  if (response.status === 401 || /NotLoggedIn|LoginRequired/i.test(name)) throw new HydroError('auth');
  if (login && (error || [400, 403].includes(response.status))) throw new HydroError('credentials');
  if (response.status === 403 || /PermissionError|Forbidden/i.test(name)) throw new HydroError('forbidden');
  if (response.status >= 500) throw new HydroError('offline');
  if (response.status >= 400 || error || (obj(body) && body.error)) throw new HydroError('rejected');
  check(response.ok && obj(body));
  return body;
}

export class HydroClient {
  private jar = new CookieJar();
  private readonly stop = new AbortController();
  private save?: (cookies: string) => Promise<void>;

  constructor(private readonly options: ClientOptions = {}) {}

  close() {
    this.stop.abort();
    this.save = undefined;
    this.jar = new CookieJar();
  }

  restore(value: string) {
    try { this.jar = CookieJar.deserializeSync(value); }
    catch { throw new HydroError('storage'); }
  }

  persist(save: (cookies: string) => Promise<void>) {
    this.save = save;
    return save(JSON.stringify(this.jar.serializeSync()));
  }

  private async request(path: string, signal?: AbortSignal, body?: object, anonymous = false) {
    const url = new URL(path, ORIGIN);
    check(url.origin === ORIGIN);
    url.searchParams.set('json', '1');
    const timeout = AbortSignal.timeout(this.options.timeout?.() ?? 15000);
    const combined = AbortSignal.any([timeout, this.stop.signal, ...(signal ? [signal] : [])]);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body) Object.assign(headers, {
      'Content-Type': 'application/json', Origin: ORIGIN, Referer: ORIGIN + url.pathname,
    });
    if (!anonymous) {
      const cookie = this.jar.getCookieStringSync(url.href);
      if (cookie) headers.Cookie = cookie;
    }
    const method = body ? 'POST' : 'GET';
    const start = Date.now();
    let status = 0;
    let result = 'ok';
    try {
      combined.throwIfAborted();
      const response = await (this.options.transport ?? fetch)(url.href, {
        method, headers, body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual', credentials: 'omit', signal: combined,
      });
      status = response.status;
      const text = await response.text();
      combined.throwIfAborted();
      if (!anonymous) {
        const cookies = response.headers.getSetCookie();
        for (const value of cookies) this.jar.setCookieSync(value, url.href, { ignoreError: true });
        if (cookies.length && this.save) await this.save(JSON.stringify(this.jar.serializeSync()));
      }
      combined.throwIfAborted();
      let data: unknown;
      try { data = JSON.parse(text); } catch { /* redirects and maintenance pages */ }
      return classify(response, data, body && (path === '/login' || path === '/logout') ? path : undefined);
    } catch (cause) {
      const error = cause instanceof HydroError ? cause
        : new HydroError(timeout.aborted ? 'timeout' : combined.aborted ? 'cancelled' : status ? 'protocol' : 'offline');
      result = error.kind;
      throw error;
    } finally {
      const route = url.pathname.replace(/\/(p|training|record)\/[^/]+/, '/$1/:id');
      this.options.diagnostic?.(`${method} ${route} ${status} ${Date.now() - start}ms ${result}`);
    }
  }

  async training(signal?: AbortSignal) {
    return parseTraining(await this.request('/training/' + TRAINING, signal, undefined, true));
  }

  async problem(pid: string | number, signal?: AbortSignal) {
    const path = typeof pid === 'number' ? '/d/system/p/' + pid : '/p/' + encodeURIComponent(pid);
    const problem = parseProblem(await this.request(path, signal, undefined, true));
    check(typeof pid === 'number' ? problem.docId === pid : problem.pid === pid);
    return problem;
  }

  async login(uname: string, password: string, signal?: AbortSignal) {
    const form = await this.request('/login', signal);
    check(form.builtInLogin === true, 'challenge');
    await this.request('/login', signal, { uname, password, rememberme: true });
    return this.verify(signal);
  }

  async verify(signal?: AbortSignal) {
    return identity(await this.request('/home/settings/preference', signal));
  }

  async logout(signal?: AbortSignal) {
    await this.request('/logout', signal, {});
    try { await this.verify(signal); }
    catch (e) { if (e instanceof HydroError && e.kind === 'auth') return; throw e; }
    throw new HydroError('protocol');
  }

  async checkOptions(problem: Problem, signal?: AbortSignal) {
    const data = await this.request('/p/' + encodeURIComponent(problem.pid) + '/submit', signal);
    const allowed = data.langRange;
    check(!data.tdoc && obj(data.pdoc) && data.pdoc.docId === problem.docId
      && data.pdoc.domainId === problem.domainId
      && (!data.pdoc.pid || data.pdoc.pid === problem.pid), 'changed');
    check((Array.isArray(allowed) ? allowed.includes(CPP20) : obj(allowed) && Object.hasOwn(allowed, CPP20))
      && (!problem.langs || problem.langs.includes(CPP20)), 'language');
  }

  async submit(problem: Problem, code: string, signal?: AbortSignal) {
    try {
      const data = await this.request('/p/' + encodeURIComponent(problem.pid) + '/submit', signal, { lang: CPP20, code });
      return recordId(data.rid);
    } catch (e) {
      if (e instanceof HydroError && ['auth', 'forbidden', 'limited', 'rejected'].includes(e.kind)) throw e;
      throw new HydroError('unknown');
    }
  }

  async record(uid: number, rid: string, docId: number, signal?: AbortSignal) {
    const data = await this.request('/record/' + recordId(rid), signal);
    const row = parseDetail(data.rdoc, uid);
    check(row.rid === rid && row.docId === docId, 'forbidden');
    return row;
  }

  async history(uid: number, page: number, signal?: AbortSignal) {
    check(Number.isSafeInteger(page) && page > 0);
    const data = await this.request(`/record?uidOrName=${uid}&page=${page}`, signal);
    return parseHistory(data, uid, page);
  }
}
