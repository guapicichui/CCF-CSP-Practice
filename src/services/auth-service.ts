import { ClientOptions, HydroClient } from '../hydro/client';
import { check, HydroError } from '../hydro/errors';
import { Account, ORIGIN } from '../hydro/protocol';

export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}
const KEY = ORIGIN + '/system/session.v1';

export type Session = { client: HydroClient; account: Account };

export class AuthService {
  private active?: Session;
  private pending?: HydroClient;

  constructor(private secrets: SecretStore, private options: ClientOptions = {}) {}

  get current() { return this.active; }

  require() {
    check(this.active, 'auth');
    return this.active;
  }

  async login(name: string, password: string, signal?: AbortSignal) {
    check(!this.active && !this.pending, 'busy');
    return this.establish(client => client.login(name, password, signal));
  }

  async restore(signal?: AbortSignal) {
    check(!this.pending, 'busy');
    this.close();
    return this.establish(async client => {
      const value = await this.secrets.get(KEY);
      check(value, 'auth');
      client.restore(value);
      return client.verify(signal);
    });
  }

  private async establish(authenticate: (client: HydroClient) => Promise<Account>) {
    const client = new HydroClient(this.options);
    this.pending = client;
    try {
      const account = await authenticate(client);
      check(this.pending === client, 'cancelled');
      await client.persist(async value => {
        try { await this.secrets.store(KEY, value); }
        catch { throw new HydroError('storage'); }
      });
      check(this.pending === client, 'cancelled');
      this.active = { client, account };
      return account;
    } catch (e) {
      client.close();
      if (e instanceof HydroError && e.kind === 'auth') await this.secrets.delete(KEY);
      throw e;
    } finally {
      if (this.pending === client) this.pending = undefined;
    }
  }

  async invalidate() {
    this.close();
    await this.secrets.delete(KEY);
  }

  async logout(signal?: AbortSignal) {
    const current = this.active;
    this.active = undefined;
    try {
      if (current) await current.client.logout(signal);
    } finally {
      current?.client.close();
      await this.invalidate();
    }
  }

  close() {
    this.pending?.close();
    this.pending = undefined;
    this.active?.client.close();
    this.active = undefined;
  }
}
