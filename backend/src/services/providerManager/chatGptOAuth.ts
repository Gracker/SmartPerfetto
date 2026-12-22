// SPDX-License-Identifier: AGPL-3.0-or-later

import {createHash, randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import type {JSONWebKeySet} from 'jose';

const issuer = 'https://auth.openai.com';
export const OPENAI_RESOURCE = 'https://api.openai.com/v1';
const directScope = 'chatgpt.tokens.use.direct';
const dynamicClient = 'dynamic_agent_client';
const random = () => randomBytes(32).toString('base64url');

export class ChatGptError extends Error {
  constructor(readonly code: 'denied' | 'expired' | 'permission' | 'unavailable' | 'identity' | 'models' |
    'busy' | 'storage' | 'offline' | 'invalid' | 'signed_out' | 'limit') {
    super('ChatGPT: ' + code);
  }
}

export interface Registration {clientId: string; subject: string}
export interface PlanSession extends Registration {
  access: string;
  refresh: string;
  expires: number;
  idToken: string;
  scopes: string;
}

async function request(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, {...init, redirect: 'error', signal: AbortSignal.timeout(15000)});
  } catch {
    throw new ChatGptError('offline');
  }
}

async function metadata(): Promise<{jwks: string; revoke: string}> {
  const response = await request(issuer + '/.well-known/openid-configuration');
  if (!response.ok) throw new ChatGptError('offline');
  const data = z.object({issuer: z.string(), jwks_uri: z.string(), revocation_endpoint: z.string()}).parse(await response.json());
  if (data.issuer !== issuer || new URL(data.jwks_uri).origin !== issuer ||
    new URL(data.revocation_endpoint).origin !== issuer) throw new ChatGptError('identity');
  return {jwks: data.jwks_uri, revoke: data.revocation_endpoint};
}

async function verifyIdentity(token: string, clientId: string, nonce: string): Promise<string> {
  const response = await request((await metadata()).jwks);
  if (!response.ok) throw new ChatGptError('offline');
  const keys = await response.json() as JSONWebKeySet;
  try {
    const {jwtVerify, createLocalJWKSet} = await import('jose');
    const {payload} = await jwtVerify(token, createLocalJWKSet(keys), {
      issuer, audience: clientId, algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'sub', 'nonce'],
    });
    if (typeof payload.sub !== 'string' || !payload.sub || payload.nonce !== nonce || (payload.azp && payload.azp !== clientId) ||
      (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)) throw new Error();
    return payload.sub;
  } catch {
    throw new ChatGptError('identity');
  }
}

async function exchange(fields: Record<string, string>, prior?: PlanSession) {
  const response = await request(issuer + '/api/accounts/oauth/token', {
    method: 'POST', body: new URLSearchParams({...fields, resource: OPENAI_RESOURCE}),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as {error?: string} | null;
    throw new ChatGptError(error?.error === 'invalid_grant' ? 'signed_out' : 'offline');
  }
  const parsed = z.object({
    access_token: z.string().min(1), refresh_token: z.string().min(1), id_token: z.string().min(1).optional(),
    scope: z.string().optional(), expires_in: z.number().positive(),
  }).safeParse(await response.json());
  if (!parsed.success) throw new ChatGptError('invalid');
  const body = parsed.data;
  const scopes = body.scope ?? prior?.scopes;
  if (typeof scopes !== 'string' || !scopes.split(/\s+/).includes(directScope)) throw new ChatGptError('permission');
  const idToken = body.id_token ?? prior?.idToken;
  if (!idToken) throw new ChatGptError('invalid');
  return {access: body.access_token, refresh: body.refresh_token,
    idToken, expires: Date.now() + body.expires_in * 1000, scopes};
}

export async function renew(session: PlanSession): Promise<PlanSession> {
  return {...session, ...await exchange({grant_type: 'refresh_token', client_id: session.clientId,
    refresh_token: session.refresh}, session)};
}

export async function revoke(session: PlanSession): Promise<boolean> {
  try {
    const url = (await metadata()).revoke;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await delay(500);
      const response = await request(url, {method: 'POST', body: new URLSearchParams({
        token: session.refresh, token_type_hint: 'refresh_token', client_id: session.clientId,
      })}).catch(() => undefined);
      if (response?.status === 200) return true;
      if (response && response.status < 500) return false;
    }
  } catch { /* The caller still signs out locally and reports unconfirmed revocation. */ }
  return false;
}

export async function planModels(session: PlanSession): Promise<string[]> {
  const response = await request(OPENAI_RESOURCE + '/models', {headers: {Authorization: 'Bearer ' + session.access}});
  if (response.status === 401) throw new ChatGptError('signed_out');
  if (response.status === 429) throw new ChatGptError('limit');
  if (!response.ok) throw new ChatGptError('models');
  const {models} = await response.json() as {models?: unknown};
  const ids: string[] = [];
  if (Array.isArray(models)) for (const model of models) {
    if (model?.visibility === 'list' && typeof model.slug === 'string' && /^[a-zA-Z0-9][\w.-]{0,127}$/.test(model.slug)) {
      ids.push(model.slug);
    }
  }
  if (!ids.length) throw new ChatGptError('models');
  return [...new Set(ids)];
}

/** Only the browser redirect reaches this ephemeral listener. No Express URL logs or UI token exchange. */
export async function beginAuthorization(host: string, previous: Registration | undefined,
  signal: AbortSignal, finish: (result: PlanSession | ChatGptError) => void): Promise<string> {
  const state = random(), nonce = random(), verifier = random();
  let consumed = false;
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!req.url?.startsWith('/auth/callback?')) {res.writeHead(404).end(); return;}
    const url = new URL('http://127.0.0.1' + req.url);
    const query = url.searchParams;
    if (consumed || signal.aborted || req.method !== 'GET' || req.headers.host !== authority ||
      url.pathname !== '/auth/callback' || query.get('state') !== state ||
      (query.has('iss') && query.get('iss') !== issuer)) {
      res.writeHead(400).end('Invalid callback.');
      return;
    }
    consumed = true;
    res.end('请回到 SmartPerfetto 查看登录结果。 Return to SmartPerfetto to finish signing in.');
    server.close();
    void complete(query).then(finish, error => finish(error instanceof ChatGptError ? error : new ChatGptError('invalid')));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const close = () => {server.close(); server.closeAllConnections();};
  if (signal.aborted) {close(); throw new ChatGptError('expired');}
  signal.addEventListener('abort', close, {once: true});
  const address = server.address();
  if (!address || typeof address === 'string') throw new ChatGptError('unavailable');
  const authority = '127.0.0.1:' + address.port;
  const redirect = 'http://' + authority + '/auth/callback';
  async function complete(query: URLSearchParams): Promise<PlanSession> {
    if (query.has('error')) throw new ChatGptError('denied');
    const code = query.get('code');
    const clientId = query.get('client_id') ?? previous?.clientId;
    if (!code || !clientId || clientId === dynamicClient || (previous && previous.clientId !== clientId)) {
      throw new ChatGptError('invalid');
    }
    const tokens = await exchange({grant_type: 'authorization_code', client_id: clientId,
      code, code_verifier: verifier, redirect_uri: redirect});
    const subject = await verifyIdentity(tokens.idToken, clientId, nonce);
    if (previous && previous.subject !== subject) throw new ChatGptError('identity');
    return {...tokens, clientId, subject};
  }
  const params = new URLSearchParams({
    client_id: previous?.clientId ?? dynamicClient,
    ...(!previous ? {agent_name_hint: 'SmartPerfetto'} : {}),
    ext_agent_host_id: host, response_type: 'code', redirect_uri: redirect, resource: OPENAI_RESOURCE,
    scope: 'openid profile email offline_access resource.invoke ' + directScope,
    state, nonce, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  return issuer + '/api/accounts/authorize?' + params;
}
