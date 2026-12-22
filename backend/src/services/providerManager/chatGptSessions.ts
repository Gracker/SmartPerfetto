// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomUUID} from 'node:crypto';
import {localPlanOwner, planBrowser} from '../../security/localPlanAccess';
import {withFilesystemRegistryLockAsync} from '../filesystemRegistryLock';
import {LocalEncryptedSecretStore} from './localSecretStore';
import {providerDataPath} from './providerPaths';
import {ChatGptError, renew, revoke, type PlanSession, type Registration} from './chatGptOAuth';

function owner(): string {
  const id = localPlanOwner();
  if (!id) throw new ChatGptError('unavailable');
  return id;
}

type RecordStore = Pick<LocalEncryptedSecretStore, 'get' | 'put' | 'delete'>;

export class ChatGptSessions {
  private readonly refreshes = new Map<string, Promise<PlanSession>>();
  private store?: RecordStore;

  constructor(private readonly open: () => RecordStore = () => new LocalEncryptedSecretStore()) {}

  private secrets(): RecordStore {
    try {
      return this.store ??= this.open();
    } catch {
      throw new ChatGptError('storage');
    }
  }

  host(): string {
    owner();
    const store = this.secrets();
    const saved = store.get('chatgpt-host').host;
    if (saved) return saved;
    const host = 'urn:uuid:' + randomUUID();
    store.put('chatgpt-host', {host});
    return host;
  }

  private read(id: string) {
    const expected = owner();
    const record = this.secrets().get('chatgpt:' + id);
    if (record.owner !== expected || record.providerId !== id || !record.subject || !record.clientId) {
      throw new ChatGptError('signed_out');
    }
    return record;
  }

  registration(id: string): Registration {
    const {clientId, subject} = this.read(id);
    return {clientId, subject};
  }

  private session(id: string): PlanSession {
    const {clientId, subject, access, refresh, expires, scopes, idToken, browser} = this.read(id);
    if (!browser || browser !== planBrowser()) throw new ChatGptError('signed_out');
    if (!access || !refresh || !idToken || !Number.isFinite(Number(expires)) ||
      !scopes?.split(/\s+/).includes('chatgpt.tokens.use.direct')) throw new ChatGptError('signed_out');
    return {clientId, subject, access, refresh, expires: Number(expires), scopes, idToken};
  }

  signedOut(id: string): boolean {
    try {this.session(id); return false;} catch {return true;}
  }

  save(id: string, session: PlanSession): void {
    const browser = planBrowser();
    if (!browser) throw new ChatGptError('unavailable');
    this.secrets().put('chatgpt:' + id, {...session, providerId: id, owner: owner(), browser, expires: String(session.expires)});
  }

  private lock<T>(id: string, action: (assertHeld: () => void) => Promise<T>): Promise<T> {
    return withFilesystemRegistryLockAsync(providerDataPath('chatgpt-' + id), 'chatgpt_busy',
      lease => action(lease.assertHeld));
  }

  async current(id: string): Promise<PlanSession> {
    const session = this.session(id);
    if (session.expires > Date.now() + 60000) return session;
    const pending = this.refreshes.get(id);
    if (pending) return pending;
    const task = this.lock(id, async assertHeld => {
      const live = this.session(id);
      if (live.expires > Date.now() + 60000) return live;
      try {
        const next = await renew(live);
        assertHeld();
        this.save(id, next);
        return next;
      } catch (error) {
        assertHeld();
        if (error instanceof ChatGptError && ['signed_out', 'permission'].includes(error.code)) this.clear(id);
        throw error;
      }
    }).finally(() => this.refreshes.delete(id));
    this.refreshes.set(id, task);
    return task;
  }

  private clear(id: string): void {
    this.secrets().put('chatgpt:' + id, {...this.registration(id), providerId: id, owner: owner(), browser: this.read(id).browser});
  }

  async invalidate(id: string, rejected: string): Promise<void> {
    await this.lock(id, async () => {
      const record = this.read(id);
      if (record.browser === planBrowser() && record.access === rejected) this.clear(id);
    });
  }

  async disconnect(id: string): Promise<boolean> {
    return this.lock(id, async assertHeld => {
      const record = this.read(id);
      if (!record.browser || record.browser !== planBrowser()) throw new ChatGptError('unavailable');
      if (!record.refresh) return false;
      const session = this.session(id);
      this.clear(id);
      assertHeld();
      return revoke(session);
    });
  }

  async replace(id: string, session: PlanSession): Promise<void> {
    await this.lock(id, async () => {
      const previous = this.registration(id);
      if (previous.subject !== session.subject || previous.clientId !== session.clientId) throw new ChatGptError('identity');
      this.save(id, session);
    });
  }

  forget(id: string): void {
    this.secrets().delete('chatgpt:' + id);
  }
}

export const chatGptSessions = new ChatGptSessions();
