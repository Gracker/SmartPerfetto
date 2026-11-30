// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

jest.mock('../memoryEvaluationPreflight', () => ({preflightMemoryEvaluation: jest.fn()}));
jest.mock('../memoryEvaluationBootstrap', () => ({verifyMemoryEvaluationBootstrap: jest.fn()}));
jest.mock('../evaluationTraceMaterializer', () => ({materializeEvaluationTraces: jest.fn()}));
jest.mock('../../../cli-user/services/cliAnalyzeService', () => ({CliAnalyzeService: jest.fn()}));

import {trainMemoryEvaluation} from '../../../../scripts/memory-evaluation-training';
import {preflightMemoryEvaluation} from '../memoryEvaluationPreflight';
import {verifyMemoryEvaluationBootstrap} from '../memoryEvaluationBootstrap';
import {materializeEvaluationTraces} from '../evaluationTraceMaterializer';
import {withMemoryEvaluationSnapshot} from '../memoryEvaluationContext';
import {LOCAL_DEV_OWNER} from '../../../utils/localDevIdentity';
import type {RunManifestV1} from '../../../types/selfEvolution';
import type {RunTurnInput, RunTurnOutput} from '../../../cli-user/services/cliAnalyzeService';

const traceHash = 'a'.repeat(64);
const providerHash = 'b'.repeat(64);
const scope = {tenantId: LOCAL_DEV_OWNER.tenantId, workspaceId: LOCAL_DEV_OWNER.workspaceId};
const input = {bootstrapReceipt: {}, experimentRoot: '/tmp/memory-training-test',
  categories: ['patterns' as const], candidate: [], scoringClockMs: 1234,
  budget: {schemaVersion: 1 as const, maxTokens: 100, maxToolCalls: 5, maxWallclockMs: 1000, maxTraceProcessorCpuMs: 100}};
const manifest = {scope, runId: 'actual-run', runManifestId: 'actual-manifest', sessionId: 'fresh-session',
  runtime: 'pi-agent-core', providerId: 'provider', model: 'model', providerSnapshotHash: providerHash,
  analysisMode: 'full', resolvedMode: 'full', capabilityManifest: {resolution: {status: 'ready', traceFingerprintSha256: traceHash}}} as RunManifestV1;
const output = {sessionId: manifest.sessionId, traceId: 'loaded-trace', privateKnowledge: false, codeAwareMode: 'off',
  result: {success: true, partial: false, completion: {status: 'completed'}, conclusion: 'Observed fixture answer',
    analysisReceipt: {runManifestId: manifest.runManifestId}}} as RunTurnOutput;

function fixtures() {
  const cleanup = jest.fn();
  const service = {runTurn: jest.fn(async (_input: RunTurnInput) => output), shutdown: jest.fn(async () => {})};
  const append = jest.fn(() => ({storage: 'sqlite', manifest, idempotent: false}));
  const source = {get: jest.fn(() => manifest)};
  jest.mocked(preflightMemoryEvaluation).mockResolvedValue({schemaVersion: 1, trainingReady: true, replayReady: false,
    checks: [], providerReadiness: 'configuration_only', budgetGuarantees: {tokens: 'soft_response_observed',
      wallclock: 'hard_realtime', traceProcessorCpu: 'sampled_bounded'}, tools: 'not_observed',
    resolvedProvider: {providerId: 'provider', runtime: 'pi-agent-core', model: 'model', snapshotHash: providerHash}});
  jest.mocked(verifyMemoryEvaluationBootstrap).mockReturnValue({receipt: {datasetHash: 'dataset',
    trainingCase: {caseId: 'train', query: 'Collect new evidence', traces: [{contentHash: traceHash}]}}} as never);
  jest.mocked(materializeEvaluationTraces).mockReturnValue({directory: '/tmp/materialized', cleanup,
    traces: [{role: 'current', traceId: 'material', leaseId: 'lease', filePath: '/tmp/materialized/current.pftrace', contentHash: traceHash, sizeBytes: 1}]});
  const deps = {repoRoot: '/repo', scope, evalCaseStore: {} as never, providerService: {} as never,
    destinationManifests: {append} as never, sourceManifests: source, createService: () => service};
  return {deps, service, source, append, cleanup};
}

beforeEach(() => jest.clearAllMocks());

it('persists the exact sealed product manifest after a complete fresh public run', async () => {
  const f = fixtures();
  const result = await trainMemoryEvaluation(input, f.deps);
  expect(result).toMatchObject({status: 'completed', runId: 'actual-run', manifestStorage: 'sqlite', correctness: 'not_measured'});
  expect(f.source.get).toHaveBeenCalledWith(scope, 'actual-manifest');
  expect(f.append).toHaveBeenCalledWith(scope, manifest);
  const run = f.service.runTurn.mock.calls[0]?.[0];
  expect(run).toMatchObject({analysisMode: 'full', codeAwareMode: 'off', codebaseIds: [], knowledgeSourceIds: [], turn: 1});
  expect(run).not.toHaveProperty('sessionId');
  expect(run).not.toHaveProperty('history');
  expect(f.service.shutdown).toHaveBeenCalledTimes(1);
  expect(f.cleanup).toHaveBeenCalledTimes(1);
});

it('does not dispatch before training prerequisites pass', async () => {
  const f = fixtures();
  jest.mocked(preflightMemoryEvaluation).mockResolvedValue({trainingReady: false} as never);
  expect(await trainMemoryEvaluation(input, f.deps)).toMatchObject({status: 'not_available', providerCalls: 0});
  expect(f.service.runTurn).not.toHaveBeenCalled();
  expect(materializeEvaluationTraces).not.toHaveBeenCalled();
});

it('refuses to impersonate a non-local workspace or train inside read-only replay', async () => {
  const f = fixtures();
  await expect(trainMemoryEvaluation(input, {...f.deps, scope: {...scope, workspaceId: 'other'}}))
    .rejects.toThrow('training_local_owner_required');
  await expect(withMemoryEvaluationSnapshot({scoringClockMs: 1, corpusHash: traceHash},
    () => trainMemoryEvaluation(input, f.deps))).rejects.toThrow('training_context_invalid');
  expect(f.service.runTurn).not.toHaveBeenCalled();
});

it.each([
  ['missing', undefined, 'source_lineage_not_available'],
  ['wrong source', {...manifest, capabilityManifest: {resolution: {status: 'ready', traceFingerprintSha256: 'c'.repeat(64)}}}, 'source_lineage_not_available'],
  ['different model', {...manifest, model: 'changed-model'}, 'training_pin_drift'],
])('does not manufacture an authoritative manifest on %s', async (_label, source, reason) => {
  const f = fixtures();
  f.source.get.mockReturnValue(source as RunManifestV1);
  expect(await trainMemoryEvaluation(input, f.deps)).toMatchObject({status: 'inconclusive', reason: `memory_evaluation_${reason}`});
  expect(f.append).not.toHaveBeenCalled();
  expect(f.cleanup).toHaveBeenCalledTimes(1);
});

it('withholds text if the supposedly public result is private', async () => {
  const f = fixtures();
  f.service.runTurn.mockResolvedValue({...output, privateKnowledge: true, result: {...output.result, conclusion: 'PRIVATE'}});
  const result = await trainMemoryEvaluation(input, f.deps);
  expect(result.status).toBe('inconclusive');
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
  expect(f.append).not.toHaveBeenCalled();
});

it('cancels once at the configured deadline and retains a sanitized failure receipt', async () => {
  const f = fixtures();
  f.service.runTurn.mockImplementation(arg => new Promise((_resolve, reject) => {
    arg.signal?.addEventListener('abort', () => reject(new Error('credential-looking-private-error')), {once: true});
  }));
  const result = await trainMemoryEvaluation({...input, budget: {...input.budget, maxWallclockMs: 10}}, f.deps);
  expect(result).toMatchObject({status: 'inconclusive', reason: 'memory_evaluation_training_cancelled'});
  expect(JSON.stringify(result)).not.toContain('credential-looking');
  expect(f.service.runTurn).toHaveBeenCalledTimes(1);
  expect(f.append).not.toHaveBeenCalled();
  expect(f.service.shutdown).toHaveBeenCalledTimes(1);
  expect(f.cleanup).toHaveBeenCalledTimes(1);
});
