// SPDX-License-Identifier: AGPL-3.0-or-later

// Run in a real Node process so jose and Pi use the production ESM loader.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import express from 'express';
import request from 'supertest';
import {generateKeyPair, exportJWK, SignJWT} from 'jose';
import {createLoopbackServerFixture} from './loopbackServer';
import routes from '../../src/routes/providerRoutes';
import {getProviderService, resetProviderService} from '../../src/services/providerManager';
import {providerDataPath} from '../../src/services/providerManager/providerPaths';
import {resolveProviderRuntimeSnapshot} from '../../src/services/providerManager/providerSnapshot';

async function scenario() {
  const issuer = 'https://auth.openai.com';
  const origin = 'http://127.0.0.1:17887';
  const proof = 'e221c011-cad5-4974-a75a-253106bd2818';
  const native = globalThis.fetch;
  const servers = createLoopbackServerFixture();
  const app = express();
  app.use(express.json());
  app.use('/providers', routes);
  const server = await servers.listen(app);
  const post = (action: string, data = {}) => request(server).post('/providers/chatgpt/' + action)
    .set('Origin', origin).set('X-SmartPerfetto-Plan', proof).send(data);
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const clientId = 'oaiapp_fixture';
  let params: URLSearchParams;
  let refreshes = 0, sends = 0, revoked = 0;
  let badNonce = false, denied = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    assert.equal(init?.redirect, 'error');
    const fields = init?.body instanceof URLSearchParams ? init.body : undefined;
    if (url === issuer + '/.well-known/openid-configuration') {
      return Response.json({issuer, jwks_uri: issuer + '/keys', revocation_endpoint: issuer + '/revoke'});
    }
    if (url === issuer + '/keys') return Response.json({keys: [{...jwk, kid: 'fixture'}]});
    if (url === issuer + '/revoke') {
      if (fields?.get('token') === 'rotated-refresh') revoked++;
      return new Response('');
    }
    if (url === issuer + '/api/accounts/oauth/token') {
      assert.equal(fields?.get('client_id'), clientId);
      const refresh = fields?.get('grant_type') === 'refresh_token';
      if (refresh) {
        assert.equal(fields?.get('refresh_token'), 'fixture-refresh');
        refreshes++;
      } else {
        assert.equal(fields?.get('redirect_uri'), params.get('redirect_uri'));
        assert.equal(createHash('sha256').update(fields!.get('code_verifier')!).digest('base64url'), params.get('code_challenge'));
      }
      const jwt = await new SignJWT({nonce: badNonce ? 'wrong' : params.get('nonce')})
        .setIssuer(issuer).setSubject('fixture-user').setAudience(clientId).setIssuedAt().setExpirationTime('1h')
        .setProtectedHeader({alg: 'RS256', kid: 'fixture'}).sign(privateKey);
      return Response.json({id_token: jwt, access_token: refresh ? 'rotated-access' : 'fixture-access',
        refresh_token: refresh ? 'rotated-refresh' : 'fixture-refresh', expires_in: refresh ? 3600 : 45,
        scope: denied ? 'openid' : 'openid resource.invoke chatgpt.tokens.use.direct offline_access'});
    }
    if (url === 'https://api.openai.com/v1/models') {
      return Response.json({models: [{slug: 'gpt-5.4', visibility: 'list'}, {slug: 'hidden', visibility: 'hide'}]});
    }
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer rotated-access');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, 'gpt-5.4');
    assert.equal(body.stream, true);
    assert.equal(body.store, false);
    assert.equal(body.max_output_tokens, undefined);
    sends++;
    const item = {type: 'message', role: 'assistant', id: 'msg_1', content: [{type: 'output_text', text: 'OK', annotations: []}]};
    const events = [
      {type: 'response.created', response: {id: 'resp_1', status: 'in_progress', output: []}},
      {type: 'response.output_item.added', output_index: 0, item: {...item, content: []}},
      {type: 'response.content_part.added', output_index: 0, content_index: 0, part: {...item.content[0], text: ''}},
      {type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'OK'},
      {type: 'response.output_item.done', output_index: 0, item},
      {type: 'response.completed', response: {id: 'resp_1', status: 'completed', output: [item]}},
    ];
    return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
      {headers: {'content-type': 'text/event-stream'}});
  };
  async function login() {
    const {body} = await post('login').expect(200);
    params = new URL(body.url).searchParams;
    assert.equal(params.get('client_id'), 'dynamic_agent_client');
    assert.equal(params.get('agent_name_hint'), 'SmartPerfetto');
    const callback = new URL(params.get('redirect_uri')!);
    assert.equal(callback.hostname, '127.0.0.1');
    callback.search = new URLSearchParams({client_id: clientId, state: 'wrong', code: 'test'}).toString();
    assert.equal((await native(callback)).status, 400);
    callback.searchParams.set('state', params.get('state')!);
    assert.equal((await native(callback)).status, 200);
    for (let i = 0; i < 100; i++) {
      const result = await post('status', {attempt: body.attempt});
      if (!result.body.pending) return {...result.body, attempt: body.attempt};
      await delay(20);
    }
    throw new Error('OAuth did not finish');
  }
  try {
    await request(server).post('/providers/chatgpt/login').send({}).expect(403);
    await request(server).post('/providers/chatgpt/login').set('Origin', 'http://localhost:1234').send({}).expect(403);
    badNonce = true;
    assert.equal((await login()).code, 'chatgpt_identity');
    badNonce = false;
    denied = true;
    assert.equal((await login()).code, 'chatgpt_permission');
    denied = false;
    const result = await login();
    assert.deepEqual(result.models, ['gpt-5.4']);
    const attempt = result.attempt;
    await post('connect', {attempt, model: 'hidden'}).expect(400);
    const {body: {providerId}} = await post('connect', {attempt, model: 'gpt-5.4'}).expect(200);
    await post('connect', {attempt, model: 'gpt-5.4'}).expect(400);
    resetProviderService();
    const snapshot = () => resolveProviderRuntimeSnapshot(getProviderService(), providerId);
    const prior = snapshot();
    const path = '/providers/' + providerId;
    await request(server).patch(path).send({connection: {openaiBaseUrl: 'https://example.org'}}).expect(400);
    const probe = () => request(server).post(path + '/test').set('Origin', origin).set('X-SmartPerfetto-Plan', proof).send({});
    const probes = await Promise.all([probe(), probe()]);
    assert.deepEqual(probes.map(p => p.body.result.success), [true, true], JSON.stringify(probes.map(p => p.body)));
    assert.equal(refreshes, 1);
    assert.equal(sends, 2);
    assert.deepEqual(snapshot(), prior);
    const view = await request(server).get('/providers/effective').set('Origin', origin);
    assert.doesNotMatch(JSON.stringify([view.body, prior, readFileSync(providerDataPath('providers.json'), 'utf8')]),
      /fixture-access|rotated-access|fixture-refresh|rotated-refresh|fixture-user/);
    assert.equal((await request(server).post(path + '/test').send({})).body.result.success, false);
    assert.equal((await request(server).post(path + '/test').set('Origin', origin).send({})).body.result.success, false);
    await request(server).post('/providers/chatgpt/logout').set('Origin', origin).send({providerId}).expect(403);
    await post('logout', {providerId}).expect(200);
    assert.equal(revoked, 1);
    assert.equal((await probe()).body.result.success, false);
    assert.equal(sends, 2);
    const again = await post('login', {providerId}).expect(200);
    const returning = new URL(again.body.url).searchParams;
    assert.equal(returning.get('client_id'), clientId);
    assert.equal(returning.get('ext_agent_host_id'), params!.get('ext_agent_host_id'));
    await post('cancel', {attempt: again.body.attempt}).expect(200);
    await post('status', {attempt: again.body.attempt}).expect(400);
  } finally {
    globalThis.fetch = native;
    await servers.close();
  }
}
void scenario().catch(error => {console.error(error); process.exitCode = 1;});
