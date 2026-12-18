// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as runtime from '../../agentRuntime';
import * as leases from '../../services/analysisRunTraceProcessorLease';
import * as traceMetadata from '../../services/traceMetadataStore';
import {getTraceProcessorService} from '../../services/traceProcessorService';
import * as authorization from '../../services/resolvedAnalysisContext';
import type {IOrchestrator} from '../../agent/core/orchestratorTypes';
import {toAnalysisHistoryTurn} from '../../agentRuntime/analysisHistory';
import {getProviderService, resetProviderService} from '../../services/providerManager';
import {resolveProviderRuntimeSnapshot} from '../../services/providerManager/providerSnapshot';
import {getConversationSessionStore, resetConversationSessionStoreForTests,
  type ConversationSessionDescriptor} from '../../services/conversationSessionStore';
import {persistAnalysisRunState, resetAnalysisRunStoreForTests} from '../../services/analysisRunStore';
import {ENTERPRISE_DB_PATH_ENV, openEnterpriseDb} from '../../services/enterpriseDb';
import {registerAgentConversationRoutes} from '../agentConversationRoutes';
import * as finalization from '../../services/finalizeAnalysisResult';
import {NO_PRIVATE_CONTEXT} from '../../services/security/analysisPrivateContext';
import {createLoopbackServerFixture} from '../../../tests/helpers/loopbackServer';
import {runtimeSupportsDraftAnswerStreaming} from '../../agentRuntime/runtimeDescriptors';

const loopbackServers = createLoopbackServerFixture();

const previousPath = process.env[ENTERPRISE_DB_PATH_ENV];
const owner = {tenantId: 'recovery-tenant', workspaceId: 'recovery-workspace', userId: 'recovery-owner'};
let tmp: string;
let sequence = 0;
let descriptor: ConversationSessionDescriptor;
let factory: jest.SpiedFunction<typeof runtime.createAgentOrchestrator>;
async function app(userId = owner.userId) {
  const value = express(); value.use(express.json());
  value.use((req, _res, next) => {
    (req as any).requestContext = {...owner, userId, authType: 'dev', requestId: 'recovery-request', roles: ['org_admin'], scopes: ['*']};
    next();
  });
  const router = express.Router(); registerAgentConversationRoutes(router); value.use('/api/agent/v1', router);
  return loopbackServers.listen(value);
}
function storeSnapshot(overrides: Partial<ConversationSessionDescriptor> = {},
  turnOverrides: Partial<ReturnType<typeof toAnalysisHistoryTurn>> = {}) {
  descriptor = {...descriptor, ...overrides};
  const traceId = descriptor.traceContext.kind === 'attached' ? descriptor.traceContext.traceId
    : `conversation-no-trace:${descriptor.sessionId}`;
  persistAnalysisRunState({...owner, sessionId: descriptor.sessionId, runId: descriptor.lastRun.runId, traceId,
    privateContext: NO_PRIVATE_CONTEXT}, 'running');
  getConversationSessionStore().save(descriptor, {...toAnalysisHistoryTurn({id: descriptor.lastRun.runId,
    turnIndex: 0, traceId, query: descriptor.lastRun.query, timestamp: 100,
    result: {conclusion: 'Final retained answer', partial: true, terminationReason: 'max_turns',
      uncertainties: ['Unobserved wakeup'], nextSteps: ['Inspect wakeup']}}), ...turnOverrides});
}
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartperfetto-conversation-route-'));
  process.env[ENTERPRISE_DB_PATH_ENV] = path.join(tmp, 'enterprise.sqlite');
  const pin = resolveProviderRuntimeSnapshot(getProviderService(), null, owner);
  const sessionId = `recovery-conversation-${++sequence}`;
  descriptor = {version: 1, ...owner, sessionId, traceContext: {kind: 'none'}, providerId: null,
    providerFollowsActive: false, runtimeKind: pin.snapshot.runtimeKind, providerSnapshotHash: pin.snapshotHash,
    analysisContextFingerprint: authorization.buildAnalysisContextAuthorizationFingerprint({}, owner),
    status: 'completed', createdAt: 100, lastActivityAt: 200,
    lastRun: {runId: `${sessionId}-run`, query: 'previous question', turnIndex: 0, startedAt: 100, completedAt: 200, status: 'completed'},
    lastOutcome: {kind: 'answered', message: 'Final retained answer'}};
  factory = jest.spyOn(runtime, 'createAgentOrchestrator').mockImplementation(() => {
    const emitter = new EventEmitter() as unknown as IOrchestrator;
    emitter.reset = jest.fn(); emitter.analyze = jest.fn<IOrchestrator['analyze']>();
    return emitter;
  });
});
afterEach(async () => {
  await loopbackServers.close();
  jest.restoreAllMocks(); resetConversationSessionStoreForTests(); resetAnalysisRunStoreForTests();
  if (previousPath === undefined) delete process.env[ENTERPRISE_DB_PATH_ENV]; else process.env[ENTERPRISE_DB_PATH_ENV] = previousPath;
  fs.rmSync(tmp, {recursive: true, force: true});
});

describe('conversation route stop', () => {
  it('a stop fully cancels the running turn and settles before it answers', async () => {
    factory.mockImplementation(() => {
      const emitter = new EventEmitter() as unknown as IOrchestrator;
      emitter.reset = jest.fn();
      emitter.analyze = jest.fn<IOrchestrator['analyze']>(async (_query, sessionId) => ({sessionId: sessionId!,
        success: true, findings: [], hypotheses: [], conclusion: 'Trace duration is 12.3 s.', confidence: 1,
        rounds: 1, totalDurationMs: 1}));
      return emitter;
    });
    let finalizing!: () => void;
    const reached = new Promise<void>(resolve => {finalizing = resolve;});
    jest.spyOn(finalization, 'finalizeAnalysisResult').mockImplementation(async input => {
      try {
        finalizing();
        const signal = input.owner.signal;
        await new Promise(resolve => signal.aborted ? resolve(undefined) : signal.addEventListener('abort', resolve, {once: true}));
        signal.throwIfAborted();
        return {result: input.result, conversationOutcome: {kind: 'answered', message: input.result.conclusion}};
      } finally {input.context?.dispose();}
    });
    const started = await request(await app()).post('/api/agent/v1/conversation').send({query: 'trace 时长'});
    expect(started.status).toBe(202);
    await reached;
    const cancelled = await request(await app()).post(`/api/agent/v1/conversation/${started.body.sessionId}/cancel`)
      .send({runId: started.body.runId});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({success: true, sessionId: started.body.sessionId, runId: started.body.runId,
      status: 'cancelled'});
    const snapshot = await request(await app()).get(`/api/agent/v1/conversation/${started.body.sessionId}`);
    expect(snapshot.body.activeRunId).toBeUndefined();
    expect(snapshot.body.history.map((message: {content: string}) => message.content)).toEqual(['trace 时长']);
  });
});

describe('conversation live-only drafts', () => {
  const previousRuntime = process.env.SMARTPERFETTO_LEGACY_AGENT_RUNTIME;
  // The default Pi runtime streams no draft; pin one that does.
  beforeEach(() => { process.env.SMARTPERFETTO_LEGACY_AGENT_RUNTIME = 'openai-agents-sdk'; });
  afterEach(() => {
    if (previousRuntime === undefined) delete process.env.SMARTPERFETTO_LEGACY_AGENT_RUNTIME;
    else process.env.SMARTPERFETTO_LEGACY_AGENT_RUNTIME = previousRuntime;
  });

  it('sends an answer draft without an SSE id or seqId, while replayable events keep theirs', async () => {
    const runtimeKind = resolveProviderRuntimeSnapshot(getProviderService(), null, owner).snapshot.runtimeKind;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    factory.mockImplementation(() => {
      const emitter = new EventEmitter() as unknown as IOrchestrator;
      emitter.reset = jest.fn();
      emitter.analyze = jest.fn<IOrchestrator['analyze']>(async (_query, sessionId, _traceId, options) => {
        await gate;
        emitter.emit('update', {type: 'answer_token', timestamp: 1,
          content: {token: 'Draft text', runId: options!.runId, attempt: 0}});
        return {sessionId: sessionId!, success: true, findings: [], hypotheses: [], conclusion: 'Final answer.',
          confidence: 1, rounds: 1, totalDurationMs: 1};
      });
      return emitter;
    });
    jest.spyOn(finalization, 'finalizeAnalysisResult').mockImplementation(async input => {
      input.context?.dispose();
      return {result: input.result, conversationOutcome: {kind: 'answered', message: input.result.conclusion}};
    });
    const started = await request(await app()).post('/api/agent/v1/conversation').send({query: 'trace 时长'});
    expect(started.status).toBe(202);
    const stream = request(await app()).get(`/api/agent/v1/conversation/${started.body.sessionId}/stream`)
      .query({runId: started.body.runId}).buffer(true).parse((res, done) => {
        let text = '';
        res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
        res.on('end', () => done(null, text));
      });
    const response = stream.then(value => value);
    await new Promise(resolve => setTimeout(resolve, 100));
    release();
    const frames = String((await response).body).split('\n\n').filter(frame => frame.includes('event: runtime_update'));
    const draftFrames = frames.filter(frame => frame.includes('Draft text'));
    // The pinned runtime must stream drafts; otherwise this test would prove nothing.
    expect(runtimeSupportsDraftAnswerStreaming(runtimeKind)).toBe(true);
    expect(draftFrames).toHaveLength(1);
    expect(draftFrames[0]).not.toMatch(/^id: /m);
    const data = JSON.parse(draftFrames[0].split('\n').find(line => line.startsWith('data: '))!.slice(6));
    expect(data).toMatchObject({type: 'runtime_update', liveOnly: true, update: {type: 'answer_token'}});
    expect(data).not.toHaveProperty('seqId');
    const completed = String((await response).body).split('\n\n').find(frame => frame.includes('event: run_completed'))!;
    expect(completed).toMatch(/^id: \d+$/m);
  });
});

describe('conversation routes while providers.json is unreadable', () => {
  const previousProviderDir = process.env.PROVIDER_DATA_DIR_OVERRIDE;
  beforeEach(() => {
    const providerDir = path.join(tmp, 'providers');
    fs.mkdirSync(providerDir, {recursive: true});
    fs.writeFileSync(path.join(providerDir, 'providers.json'), '[{"id":');
    process.env.PROVIDER_DATA_DIR_OVERRIDE = providerDir;
    resetProviderService();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await loopbackServers.close();
    if (previousProviderDir === undefined) delete process.env.PROVIDER_DATA_DIR_OVERRIDE;
    else process.env.PROVIDER_DATA_DIR_OVERRIDE = previousProviderDir;
    resetProviderService();
  });

  it('refuses a new conversation that follows the active provider instead of running on env', async () => {
    const response = await request(await app()).post('/api/agent/v1/conversation').send({query: 'trace 时长'});
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({success: false, code: 'provider_store_unreadable'});
    expect(factory).not.toHaveBeenCalled();
  });

  it('refuses to recover a conversation that follows the active provider', async () => {
    storeSnapshot({providerFollowsActive: true});
    const historyRead = jest.spyOn(getConversationSessionStore(), 'listTurns');
    const response = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('provider_store_unreadable');
    expect(historyRead).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  it('recovers a conversation pinned explicitly to env, which does not depend on the file', async () => {
    storeSnapshot();
    const response = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
    expect(response.status).toBe(200);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({providerId: null}));
  });
});

describe('conversation routes authorized recovery', () => {
  it('restores the ordered pair, reauthorizes both traces and refuses to silently change one side', async () => {
    const pair = {kind: 'attached' as const, traceId: 'baseline', referenceTraceId: 'candidate'};
    storeSnapshot({traceContext: pair});
    const metadata = {filename: 'trace', size: 1, uploadedAt: new Date().toISOString(), status: 'ready', ...owner};
    const lookup = jest.spyOn(traceMetadata, 'readTraceMetadataForContext')
      .mockImplementation(async id => ({...metadata, id}));
    const load = jest.spyOn(getTraceProcessorService(), 'getOrLoadTrace').mockImplementation(async id =>
      ({id, filename: 'trace', size: 1, uploadTime: new Date(), status: 'ready'}));
    const server = await app();
    const path = '/api/agent/v1/conversation';
    const sessionId = descriptor.sessionId;
    const details = await request(server).get(`${path}/${sessionId}`).expect(200);
    expect(details.body.traceContext).toEqual(pair);
    expect(lookup.mock.calls.map(([id]) => id)).toEqual(['baseline', 'candidate']);
    for (const refs of [{traceId: 'baseline'}, {traceId: 'baseline', referenceTraceId: 'other'},
      {traceId: 'candidate', referenceTraceId: 'baseline'}]) {
      const response = await request(server).post(path).send({query: 'follow', sessionId, ...refs}).expect(409);
      expect(response.body.code).toBe('CONVERSATION_TRACE_CHANGED');
    }
    lookup.mockImplementation(async id => id === 'baseline' ? {...metadata, id} : null);
    await request(server).get(`${path}/${sessionId}`).expect(404);
    await request(server).post(path).send({query: 'follow', sessionId}).expect(404);
    expect(load).not.toHaveBeenCalled();
  });

  it('passes both identities and the latest layout to the native conversation even after a follow-up', async () => {
    const metadata = {filename: 'trace', size: 1, uploadedAt: new Date().toISOString(), status: 'ready', ...owner};
    jest.spyOn(traceMetadata, 'readTraceMetadataForContext').mockImplementation(async id => ({...metadata, id}));
    const load = jest.spyOn(getTraceProcessorService(), 'getOrLoadTrace').mockImplementation(async id =>
      ({id, filename: 'trace', size: 1, uploadTime: new Date(), status: 'ready'}));
    const prepare = jest.spyOn(leases, 'prepareAnalysisRunTraceProcessorLeases').mockImplementation(async input => ({
      entries: [], assertCurrent: input.assertCurrent, run: async fn => fn(), release: jest.fn(),
    }));
    const analyze = jest.fn<IOrchestrator['analyze']>(async (_query, sessionId) => ({sessionId: sessionId!,
      success: true, findings: [], hypotheses: [], conclusion: 'answer', confidence: 1, rounds: 1, totalDurationMs: 1}));
    factory.mockImplementation(() => Object.assign(new EventEmitter(), {reset: jest.fn(), analyze}) as unknown as IOrchestrator);
    jest.spyOn(finalization, 'finalizeAnalysisResult').mockImplementation(async input => {
      input.context?.dispose(); return {result: input.result, conversationOutcome: {kind: 'answered', message: 'answer'}};
    });
    const server = await app();
    const path = '/api/agent/v1/conversation';
    const pair = {traceId: 'baseline', referenceTraceId: 'candidate'};
    const mapping = (primarySide: string, referenceSide: string) => ({
      schemaVersion: 1, layout: primarySide === 'left' ? 'horizontal' : 'vertical', primarySide, referenceSide,
      panes: [{traceSide: 'current', side: primarySide, traceId: pair.traceId},
        {traceSide: 'reference', side: referenceSide, traceId: pair.referenceTraceId}],
    });
    for (const invalid of [{referenceTraceId: 'candidate'}, {...pair, referenceTraceId: 'baseline'},
      {...pair, referenceTraceId: 'other', options: {tracePairContext: mapping('top', 'bottom')}}]) {
      await request(server).post(path).send({query: 'invalid', ...invalid}).expect(400);
    }
    expect(load).not.toHaveBeenCalled();
    const first = await request(server).post(path).send({query: 'compare', ...pair,
      options: {tracePairContext: mapping('left', 'right')}}).expect(202);
    const {sessionId} = first.body;
    await request(server).post(path).send({query: 'why', sessionId,
      options: {tracePairContext: mapping('top', 'bottom')}}).expect(202);
    expect(load.mock.calls.map(([id]) => id)).toEqual(['baseline', 'candidate', 'baseline', 'candidate']);
    expect(getConversationSessionStore().load(owner, sessionId)?.traceContext).toEqual({kind: 'attached', ...pair});
    expect(prepare.mock.calls.map(([input]) => [input.currentTraceId, input.referenceTraceId]))
      .toEqual([['baseline', 'candidate'], ['baseline', 'candidate']]);
    expect(analyze.mock.calls.map(([, , id, options]) => [id, options?.referenceTraceId, options?.tracePairContext?.layout]))
      .toEqual([['baseline', 'candidate', 'horizontal'], ['baseline', 'candidate', 'vertical']]);
  });

  it('reopens an owner-authorized finalized turn with partial metadata and a pinned fresh adapter', async () => {
    storeSnapshot();
    const response = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({sessionId: descriptor.sessionId, status: 'completed', recoveryStatus: 'available',
      history: [expect.objectContaining({content: 'previous question'}), expect.objectContaining({content: 'Final retained answer',
        turn: expect.objectContaining({partial: true, uncertainties: ['Unobserved wakeup'], nextSteps: ['Inspect wakeup']})})]});
    expect(response.body).not.toHaveProperty('historyTurns');
    expect(response.body).not.toHaveProperty('activeRunId');
    expect(response.body.recommendedFullAnalysis).toBe(false);
    expect(response.body).not.toHaveProperty('fullHandoff');
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({providerId: null, runtimeOverride: descriptor.runtimeKind}));
  });

  it('returns a boolean recommendation and a separate structured full handoff after reopening', async () => {
    const fullHandoff = {question: 'Compare scheduling before and after the stall', scope: 'Main-thread scheduling',
      assumptions: ['The process selection is unchanged'], evidence: [{id: 'finding-1', label: 'Observed scheduling delay'}]};
    storeSnapshot({lastOutcome: {kind: 'recommend_full', message: 'A full comparison would help.', handoff: fullHandoff}});
    const response = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
    expect(response.status).toBe(200);
    expect(response.body.recommendedFullAnalysis).toBe(true);
    expect(response.body.fullHandoff).toEqual(fullHandoff);
    expect(Array.isArray(response.body.fullHandoff.assumptions)).toBe(true);
    const handoff = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}/full-handoff`);
    expect(handoff.status).toBe(200);
    expect(handoff.body.handoff).toEqual(response.body.fullHandoff);
  });

  it('does not expose a structured full handoff from an unavailable historical source grant', async () => {
    storeSnapshot({lastRun: {...descriptor.lastRun, sourceDerived: true}, lastOutcome: {kind: 'recommend_full',
      message: 'PRIVATE_HANDOFF_ANSWER', handoff: {question: 'PRIVATE_HANDOFF_QUESTION', scope: 'PRIVATE_HANDOFF_SCOPE',
        assumptions: ['PRIVATE_HANDOFF_ASSUMPTION'], evidence: []}}},
    {sourceDerived: true, analysisContextFingerprint: 'previous-source-grant'});
    const response = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty('recommendedFullAnalysis');
    expect(response.body).not.toHaveProperty('fullHandoff');
    expect(JSON.stringify(response.body)).not.toContain('PRIVATE_HANDOFF');
  });

  it('reopens an authorized private turn with its question under the owner view', async () => {
    const question = 'Why is Foo::bar slow here? api_key="conversation-secret-123456"';
    storeSnapshot({lastRun: {...descriptor.lastRun, query: question, sourceDerived: true}},
      {sourceDerived: true, analysisContextFingerprint: descriptor.analysisContextFingerprint});
    const response = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
    expect(response.status).toBe(200);
    // The stored question is the authorized original, read back by its creator
    // with only the credential withheld; source names stay readable.
    expect(response.body.history[0]).toMatchObject({role: 'user', sourceDerived: true,
      content: 'Why is Foo::bar slow here? api_key="[REDACTED_SECRET]"'});
    expect(JSON.stringify(response.body)).not.toContain('conversation-secret-123456');
    // What the model reads on a follow-up stays unrewritten.
    expect(getConversationSessionStore().listTurns(descriptor)[0].query).toBe(question);
  });

  it('does not hydrate or create an adapter for a different user in the same workspace', async () => {
    storeSnapshot();
    const response = await request(await app('other-owner')).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toContain('Final retained answer');
    expect(factory).not.toHaveBeenCalled();
  });

  it.each(['provider-missing', 'hash-changed', 'source-revoked'])(
    'fails closed before history hydration for %s', async failure => {
      storeSnapshot(failure === 'provider-missing' ? {providerId: 'deleted-provider-id'} :
        failure === 'hash-changed' ? {providerSnapshotHash: 'different-hash'} : {});
      const historyRead = jest.spyOn(getConversationSessionStore(), 'listTurns');
      if (failure === 'source-revoked') jest.spyOn(authorization, 'assertCurrentAnalysisContextAuthorization')
        .mockImplementation(() => {throw new authorization.AnalysisContextAuthorizationChangedError();});
      const response = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
      expect(response.status).toBe(failure === 'provider-missing' ? 404 : 409);
      expect(JSON.stringify(response.body)).not.toContain('Final retained answer');
      expect(historyRead).not.toHaveBeenCalled();
      expect(factory).not.toHaveBeenCalled();
    });

  it('reopens a crashed running turn as interrupted without resurrecting a pending run', async () => {
    storeSnapshot({status: 'running', lastRun: {...descriptor.lastRun, status: 'running'}, lastOutcome: undefined});
    const response = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({status: 'failed', recoveryStatus: 'interrupted'});
    expect(response.body).not.toHaveProperty('activeRunId');
    expect(response.body.history).toEqual([expect.objectContaining({role: 'user', content: 'previous question'})]);
  });
  it.each([undefined, 'old-source-grant'])(
    'omits source history with unavailable original grant %s and blocks replay/control disclosure', async originalGrant => {
      storeSnapshot({status: 'awaiting_user', lastRun: {...descriptor.lastRun, sourceDerived: true},
        lastOutcome: {kind: 'needs_user_input', message: 'PRIVATE_SOURCE_ANSWER', question: 'PRIVATE_SOURCE_QUESTION'}},
      {sourceDerived: true, analysisContextFingerprint: originalGrant, query: 'PRIVATE_SOURCE_QUERY', answer: 'PRIVATE_SOURCE_ANSWER'});
      const view = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
      expect(view.status).toBe(200);
      expect(view.body).toMatchObject({history: [], historyUnavailableMessages: 2});
      expect(view.body).not.toHaveProperty('pendingQuestion');
      expect(JSON.stringify(view.body)).not.toMatch(/PRIVATE_SOURCE/);
      const streamed = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}/stream?runId=${descriptor.lastRun.runId}`);
      expect(streamed.status).toBe(409);
      expect(streamed.body.code).toBe('CONVERSATION_HISTORY_SOURCE_UNAVAILABLE');
      expect(JSON.stringify(streamed.body)).not.toMatch(/PRIVATE_SOURCE/);
      const handoff = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}/full-handoff`);
      expect(handoff.status).toBe(409);
      expect(JSON.stringify(handoff.body)).not.toMatch(/PRIVATE_SOURCE/);
    });

});

describe('conversation route failures', () => {
  const CANARY = 'canary-conv /srv/data/conversations.sqlite SQLITE_CORRUPT';

  function expectFixed(res: request.Response, status: number, code: string, errorLog: jest.SpiedFunction<typeof console.error>) {
    expect(res.status).toBe(status);
    expect(res.body).toEqual({success: false, code, error: expect.any(String), requestId: expect.any(String)});
    expect(res.text).not.toContain('canary-conv');
    expect(errorLog.mock.calls.flat().map(value => (value instanceof Error ? value.message : '')).join()).toContain(CANARY);
  }

  it('answers a store failure on start and on read with fixed text, the cause in the log', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = getConversationSessionStore();
    const save = jest.spyOn(store, 'save').mockImplementation(() => {
      throw new Error(CANARY);
    });
    expectFixed(await request(await app()).post('/api/agent/v1/conversation').send({query: 'trace 时长'}), 500,
      'CONVERSATION_START_FAILED', errorLog);

    save.mockRestore();
    storeSnapshot();
    jest.spyOn(store, 'listTurns').mockImplementation(() => {
      throw new Error(CANARY);
    });
    expectFixed(await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`), 500,
      'CONVERSATION_READ_FAILED', errorLog);
  });

  it('answers a stop for a run that is no longer active with a typed 409', async () => {
    const started = await request(await app()).post('/api/agent/v1/conversation').send({query: 'trace 时长'});
    expect(started.status).toBe(202);

    const cancelled = await request(await app()).post(`/api/agent/v1/conversation/${started.body.sessionId}/cancel`)
      .send({runId: 'some-other-run'});
    expect(cancelled.status).toBe(409);
    expect(cancelled.body).toMatchObject({
      success: false,
      code: 'CONVERSATION_RUN_NOT_ACTIVE',
      error: 'Active conversation run not found: some-other-run',
    });
  });
});

describe('conversation source selection is read after merging the previous turn', () => {
  it('reads an explicit off over inherited codebase ids as no codebases, which is a changed authorization', async () => {
    const previous = {codeAwareMode: 'metadata_only' as const, codebaseIds: ['cb_previous']};
    storeSnapshot({...previous,
      analysisContextFingerprint: authorization.buildAnalysisContextAuthorizationFingerprint(previous, owner)});
    const response = await request(await app()).post('/api/agent/v1/conversation')
      .send({query: 'no source now', sessionId: descriptor.sessionId, options: {codeAwareMode: 'off'}});
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('ANALYSIS_CONTEXT_CHANGED_RESTART_REQUIRED');
  });

  it('continues the same authorization when off arrives with codebase ids, which authorize nothing', async () => {
    let analyzedOptions: Record<string, unknown> | undefined;
    factory.mockImplementation(() => {
      const emitter = new EventEmitter() as unknown as IOrchestrator;
      emitter.reset = jest.fn();
      emitter.analyze = jest.fn<IOrchestrator['analyze']>(async (_query, sessionId, _traceId, options) => {
        analyzedOptions = options as Record<string, unknown>;
        return {sessionId: sessionId!, success: true, findings: [], hypotheses: [], conclusion: 'Answer.',
          confidence: 1, rounds: 1, totalDurationMs: 1};
      });
      return emitter;
    });
    jest.spyOn(finalization, 'finalizeAnalysisResult').mockImplementation(async input => {
      input.context?.dispose();
      return {result: input.result, conversationOutcome: {kind: 'answered', message: input.result.conclusion}};
    });
    storeSnapshot();
    const response = await request(await app()).post('/api/agent/v1/conversation').send({query: 'still no source',
      sessionId: descriptor.sessionId, options: {codeAwareMode: 'off', codebaseIds: ['cb_hidden']}});
    expect(response.status).toBe(202);
    for (let attempt = 0; !analyzedOptions && attempt < 50; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(analyzedOptions).toMatchObject({codeAwareMode: 'off'});
    expect(analyzedOptions?.codebaseIds).toBeUndefined();
  });
});

describe('conversation status and supplemental context routes', () => {
  it('reads persisted status without restoring an adapter or reading history, and keeps owner isolation', async () => {
    storeSnapshot();
    const history = jest.spyOn(getConversationSessionStore(), 'listTurns');
    const response = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}/status`);
    expect(response.status).toBe(200);
    expect(response.body.work).toMatchObject({sessionId: descriptor.sessionId, phase: 'ready', hasResult: true});
    expect(response.body.context).toEqual({availability: 'unavailable'});
    expect(JSON.stringify(response.body)).not.toMatch(/previous question|Final retained answer|providerSnapshotHash|analysisContextFingerprint/);
    expect(factory).not.toHaveBeenCalled(); expect(history).not.toHaveBeenCalled();
    expect(response.body).not.toHaveProperty('sourceSelection');
    const detail = await request(await app()).get(`/api/agent/v1/conversation/${descriptor.sessionId}`);
    expect(detail.body.sourceSelection).toEqual({codeAwareMode: 'off', codebaseIds: [], knowledgeSourceIds: []});
    factory.mockClear();
    const denied = await request(await app('other-owner')).get(`/api/agent/v1/conversation/${descriptor.sessionId}/status`);
    expect(denied.status).toBe(404); expect(factory).not.toHaveBeenCalled();
  });

  it('keeps the active run while adding notes, then shares the effective request with analysis, finalizer and history', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const prompts: string[] = []; const finalQueries: string[] = [];
    factory.mockImplementation(() => {
      const emitter = new EventEmitter() as unknown as IOrchestrator;
      emitter.reset = jest.fn();
      emitter.analyze = jest.fn<IOrchestrator['analyze']>(async (query, sessionId) => {
        prompts.push(query); if (prompts.length === 1) await gate;
        return {sessionId: sessionId!, success: true, findings: [], hypotheses: [], conclusion: 'answer',
          confidence: 1, rounds: 1, totalDurationMs: 1};
      }); return emitter;
    });
    jest.spyOn(finalization, 'finalizeAnalysisResult').mockImplementation(async input => {
      finalQueries.push(input.query); input.context?.dispose();
      return {result: input.result, conversationOutcome: {kind: 'answered', message: input.result.conclusion}};
    });
    const server = await app();
    const start = await request(server).post('/api/agent/v1/conversation').send({query: 'original'});
    const base = `/api/agent/v1/conversation/${start.body.sessionId}`;
    const status = await request(server).get(`${base}/status`);
    const note = {expectedQueueEpoch: status.body.context.queueEpoch, expectedRunId: start.body.runId,
      idempotencyKey: 'note-route', text: 'SUPPLEMENT_MAIN_THREAD'};
    const added = await request(server).post(`${base}/context`).send(note);
    expect(added.status).toBe(200); expect(added.body.receipt.status).toBe('accepted');
    expect(prompts).toHaveLength(1);
    expect((await request(server).get(`${base}/status`)).body.work.runId).toBe(start.body.runId);
    const duplicate = await request(server).post(`${base}/context`).send(note);
    expect(duplicate.body).toEqual(added.body);
    const historyBefore = await request(server).get(base);
    expect(JSON.stringify(historyBefore.body.history)).not.toContain(note.text);
    release();
    for (let i = 0; i < 50; i++) {
      if (!(await request(server).get(base)).body.activeRunId) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const next = await request(server).post('/api/agent/v1/conversation').send({sessionId: start.body.sessionId, query: 'next question'});
    expect(next.status).toBe(202); expect(next.body.context.consumedContextIds).toEqual(['note-route']);
    for (let i = 0; i < 50 && finalQueries.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(prompts[1]).toContain(note.text); expect(finalQueries[1]).toContain(note.text);
    const after = await request(server).get(base);
    expect(after.body.history.find((message: {role: string; turnId: string}) => message.role === 'user' && message.turnId === next.body.runId)?.content).toBe(finalQueries[1]);
    expect((await request(server).post(`${base}/context`).send(note)).body.receipt)
      .toMatchObject({status: 'consumed', consumedByRunId: next.body.runId});
  });
});

describe('supplement provider boundary', () => {
  it('allows metadata reads but rejects writes while the live provider store is unreadable', async () => {
    const {ProviderStoreUnreadableError} = await import('../../services/providerManager/providerStore');
    let release!: () => void; const gate = new Promise<void>(resolve => {release = resolve;});
    factory.mockImplementation(() => {
      const emitter = new EventEmitter() as unknown as IOrchestrator; emitter.reset = jest.fn();
      emitter.analyze = jest.fn<IOrchestrator['analyze']>(async (_query, sessionId) => {await gate;
        return {sessionId: sessionId!, success: true, findings: [], hypotheses: [], conclusion: 'answer', confidence: 1, rounds: 1, totalDurationMs: 1};});
      return emitter;
    });
    jest.spyOn(finalization, 'finalizeAnalysisResult').mockImplementation(async input => {
      input.context?.dispose(); return {result: input.result, conversationOutcome: {kind: 'answered', message: 'answer'}};
    });
    const server = await app(); const started = await request(server).post('/api/agent/v1/conversation').send({query: 'q'});
    const base = `/api/agent/v1/conversation/${started.body.sessionId}`;
    const unavailable = jest.spyOn(getProviderService(), 'getRawEffectiveProvider').mockImplementation(() => {throw new ProviderStoreUnreadableError('read');});
    const status = await request(server).get(`${base}/status`); expect(status.status).toBe(200);
    const result = await request(server).post(`${base}/context`).send({expectedQueueEpoch: status.body.context.queueEpoch,
      expectedRunId: started.body.runId, idempotencyKey: 'pin-test', text: 'note'});
    expect(result.status).toBe(409); expect(result.body.code).toBe('provider_store_unreadable');
    unavailable.mockRestore(); release();
  });
});


describe('conversation admission compensation', () => {
  it('does not leave a running row when the descriptor write fails after run reservation', async () => {
    const save = jest.spyOn(getConversationSessionStore(), 'save').mockImplementationOnce(() => {throw new Error('storage failure');});
    const result = await request(await app()).post('/api/agent/v1/conversation').send({query: 'question'});
    expect(result.status).toBe(500);
    const db = openEnterpriseDb();
    try {
      expect(db.prepare('SELECT status FROM analysis_runs WHERE tenant_id = ? AND workspace_id = ?').all(owner.tenantId, owner.workspaceId))
        .toEqual([{status: 'failed'}]);
    } finally {db.close();}
    expect(save).toHaveBeenCalledTimes(1);
  });
});


describe('context await fencing', () => {
  it('rejects an old expected run after a new turn starts during Trace authorization lookup', async () => {
    const metadata = {id: 'race-trace', filename: 'trace', size: 1, uploadedAt: new Date().toISOString(), status: 'ready', ...owner};
    const lookup = jest.spyOn(traceMetadata, 'readTraceMetadataForContext').mockResolvedValue(metadata);
    jest.spyOn(getTraceProcessorService(), 'getOrLoadTrace').mockResolvedValue({id: metadata.id, filename: 'trace',
      size: 1, uploadTime: new Date(), status: 'ready'});
    factory.mockImplementation(() => {
      const emitter = new EventEmitter() as unknown as IOrchestrator; emitter.reset = jest.fn();
      emitter.analyze = jest.fn<IOrchestrator['analyze']>(async (_query, sessionId) => ({sessionId: sessionId!, success: true,
        findings: [], hypotheses: [], conclusion: 'answer', confidence: 1, rounds: 1, totalDurationMs: 1})); return emitter;
    });
    jest.spyOn(finalization, 'finalizeAnalysisResult').mockImplementation(async input => {
      input.context?.dispose(); return {result: input.result, conversationOutcome: {kind: 'answered', message: 'answer'}};
    });
    const server = await app();
    const first = await request(server).post('/api/agent/v1/conversation').send({query: 'first', traceId: metadata.id});
    const base = `/api/agent/v1/conversation/${first.body.sessionId}`;
    const status = await request(server).get(`${base}/status`);
    let reached!: () => void; let release!: () => void;
    const entered = new Promise<void>(resolve => {reached = resolve;});
    const held = new Promise<void>(resolve => {release = resolve;});
    lookup.mockImplementationOnce(async () => {reached(); await held; return metadata;});
    const delayed = request(server).post(`${base}/context`).send({expectedQueueEpoch: status.body.context.queueEpoch,
      expectedRunId: first.body.runId, idempotencyKey: 'delayed-note', text: 'OLD_NOTE_PRIVATE'}).then(response => response);
    await entered;
    const next = await request(server).post('/api/agent/v1/conversation').send({sessionId: first.body.sessionId, query: 'second'});
    expect(next.status).toBe(202); release();
    const result = await delayed;
    expect(result.status).toBe(409); expect(result.body.code).toBe('CONVERSATION_CONTEXT_RUN_CHANGED');
    expect(JSON.stringify(result.body)).not.toContain('OLD_NOTE_PRIVATE');
    expect((await request(server).get(`${base}/status`)).body.context.pendingCount).toBe(0);
  });
});
