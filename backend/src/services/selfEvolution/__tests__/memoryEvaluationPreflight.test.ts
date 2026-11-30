// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {LOCAL_DEV_OWNER} from '../../../utils/localDevIdentity';
import type {EvalCaseV1, RunManifestV1} from '../../../types/selfEvolution';
import type {ProviderService} from '../../providerManager/providerService';
import type {EvalCaseStore} from '../evalCaseStore';
import {canonicalContentHash} from '../canonicalJson';
import {checkMemoryEvaluationIsolation, preflightMemoryEvaluation, type MemoryEvaluationPreflightInput} from '../memoryEvaluationPreflight';
import {verifyMemoryEvaluationBootstrap} from '../memoryEvaluationBootstrap';
import {resolveCapabilityTraceIdentity} from '../../capabilityManifestRuntimeIdentity';
import {readPersistedRunManifestByRunId} from '../runManifestStore';
import {readAuthoritativeMemoryCatalog} from '../memoryEvaluationCorpus';
import {resolveProviderRuntimeSnapshot} from '../../providerManager/providerSnapshot';
import {buildEffectiveRuntimeRegistrySnapshot} from '../effectiveRuntimeRegistryProvider';
import {openSqliteReadSnapshot} from '../../../utils/sqliteReadSnapshot';
import {materializeEvaluationTraces} from '../evaluationTraceMaterializer';
import {getProductionRuntimeDescriptor} from '../../../agentRuntime/runtimeDescriptors';

jest.mock('../memoryEvaluationBootstrap', () => ({verifyMemoryEvaluationBootstrap: jest.fn()}));
jest.mock('../../capabilityManifestRuntimeIdentity', () => ({resolveCapabilityTraceIdentity: jest.fn()}));
jest.mock('../runManifestStore', () => {
  const read = jest.fn();
  return {
    readPersistedRunManifestByRunId: read,
    withPersistedRunManifestReader: (
      scope: unknown,
      action: (lookup: (runId: string) => unknown) => unknown,
      databasePath: string,
    ) => action(runId => read(scope, runId, databasePath)),
  };
});
jest.mock('../memoryEvaluationCorpus', () => ({readAuthoritativeMemoryCatalog: jest.fn(), memoryEvaluationStoreFingerprint: () => 'f'.repeat(64)}));
jest.mock('../../providerManager/providerSnapshot', () => ({resolveProviderRuntimeSnapshot: jest.fn()}));
jest.mock('../effectiveRuntimeRegistryProvider', () => ({buildEffectiveRuntimeRegistrySnapshot: jest.fn()}));
jest.mock('../../../utils/sqliteReadSnapshot', () => ({openSqliteReadSnapshot: jest.fn()}));
jest.mock('../evaluationTraceMaterializer', () => ({materializeEvaluationTraces: jest.fn()}));
jest.mock('../../../agentRuntime/runtimeDescriptors', () => ({getProductionRuntimeDescriptor: jest.fn()}));
jest.mock('../../workingTraceProcessor', () => ({getTraceProcessorPath: () => process.execPath}));

const scope = {tenantId: LOCAL_DEV_OWNER.tenantId, workspaceId: LOCAL_DEV_OWNER.workspaceId};
const trainingHash = '1'.repeat(64);
const baseHash = '2'.repeat(64);
const providerHash = '3'.repeat(64);
const skillHash = '4'.repeat(64);
const ref = {category: 'patterns' as const, id: 'training-pattern', contentHash: '5'.repeat(64)};
const emptyInjections = {patterns: [], skillNotes: [], cases: [], knowledgeDocs: [], phaseHints: []};

function evalCase(caseId: string, split: EvalCaseV1['split'], contentHash: string): EvalCaseV1 {
  return {schemaVersion: 1, caseId, evalSetId: 'experiment', scope, origin: 'manual_golden', split,
    query: 'Inspect the requested trace window', analysisMode: 'full', createdAt: '2026-11-30T00:00:00.000Z',
    traces: [{role: 'current', contentHash, corpusId: contentHash}]};
}

let directory: string;
let experimentRoot: string;
let repoRoot: string;
let env: NodeJS.ProcessEnv;
let source: RunManifestV1;
let input: MemoryEvaluationPreflightInput;
let providerService: ProviderService;
let activeId: string;
let rows: Record<string, {session_id: string; status: string; private_context: number | null}>;
let cleanup: jest.Mock;

const dependencies = () => ({repoRoot, scope, env, providerService, evalCaseStore: {} as EvalCaseStore});
const run = () => preflightMemoryEvaluation(input, dependencies());

beforeEach(() => {
  jest.clearAllMocks();
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memory-preflight-test-')));
  experimentRoot = path.join(directory, 'experiment');
  repoRoot = path.join(directory, 'repo');
  const providerRoot = path.join(directory, 'provider');
  for (const dir of [experimentRoot, repoRoot, providerRoot]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(providerRoot, 'providers.json'), '{}');
  env = {SMARTPERFETTO_BACKEND_DATA_DIR: path.join(experimentRoot, 'data'),
    SMARTPERFETTO_BACKEND_LOG_DIR: path.join(experimentRoot, 'logs'),
    SMARTPERFETTO_ENTERPRISE_DB_PATH: path.join(experimentRoot, 'data', 'sessions.db'),
    UPLOAD_DIR: path.join(experimentRoot, 'uploads'), SMARTPERFETTO_TRACE_UPLOAD_DIR: path.join(experimentRoot, 'uploads', 'traces'),
    PROVIDER_DATA_DIR_OVERRIDE: providerRoot};
  const trainingCase = evalCase('training', 'train', trainingHash);
  const cases = [evalCase('validation', 'validation', '6'.repeat(64)), evalCase('holdout', 'holdout', '7'.repeat(64))];
  const receipt = {schemaVersion: 1 as const, datasetId: 'experiment', datasetHash: '8'.repeat(64), scope,
    createdAt: trainingCase.createdAt, trainingCase, cases,
    lineage: [trainingCase, ...cases].map((item, index) => ({caseId: item.caseId, split: item.split,
      catalogCaseId: item.caseId, baseCaseId: `base-${index}`, contentHash: item.traces[0].contentHash,
      baseContentHash: index === 0 ? baseHash : String(index + 8).repeat(32).slice(0, 64).padEnd(64, 'a'),
      ancestorContentHashes: [index === 0 ? baseHash : String(index + 8).repeat(32).slice(0, 64).padEnd(64, 'a')],
      overlayContentHash: 'a'.repeat(64), catalogManifestHash: 'b'.repeat(64), baseManifestHash: 'c'.repeat(64),
      scenarioHash: 'd'.repeat(64), sizeBytes: 10}))};
  jest.mocked(verifyMemoryEvaluationBootstrap).mockReturnValue({receipt, oracleReview: {} as never});
  cleanup = jest.fn();
  jest.mocked(materializeEvaluationTraces).mockReturnValue({directory: '/temporary',
    traces: [{role: 'current', traceId: 'temporary', leaseId: 'lease', filePath: '/temporary/trace', contentHash: trainingHash, sizeBytes: 10}], cleanup});
  jest.mocked(resolveCapabilityTraceIdentity).mockResolvedValue({status: 'ready', identity: {fingerprintSha256: trainingHash} as never});
  source = {schemaVersion: 1, runManifestId: 'manifest', runId: 'training-run', sessionId: 'session', sealedAt: 1,
    scope, sceneType: 'general', promptTemplateHashes: [], skills: [], skillRegistryFingerprint: skillHash,
    evolutionOverlayGeneration: `builtin:${skillHash}`, sqlStatementCount: 1, sqlErrorCount: 0,
    runtime: 'pi-agent-core', providerId: 'active', providerSnapshotHash: providerHash, model: 'model', outputLanguage: 'en',
    toolAllowlistHash: canonicalContentHash(['execute_sql']), featureFlagSnapshot: {}, analysisMode: 'full', resolvedMode: 'full',
    capabilityFlags: ['public_runtime'], capabilityManifest: {schemaVersion: 'capability_manifest_attribution@1',
      resolution: {status: 'ready', traceFingerprintSha256: trainingHash} as never, probeCache: {hits: 0, misses: 0, bypasses: 0}},
    injections: emptyInjections, turns: 1, wallclockMs: 10};
  jest.mocked(readPersistedRunManifestByRunId).mockImplementation((_scope, runId) => runId === source.runId ? source : undefined);
  rows = {'training-run': {session_id: 'session', status: 'completed', private_context: 0}};
  jest.mocked(openSqliteReadSnapshot).mockImplementation(() => ({database: {prepare: () => ({get: (_tenant: string, _workspace: string, id: string) => rows[id]}), close: jest.fn()}, cleanup: jest.fn()}) as never);
  activeId = 'active';
  providerService = {getRawEffectiveProvider: () => ({id: activeId}), getRawProvider: (id: string) => ({id}),
    getEnvForProviderConfig: () => ({ANTHROPIC_API_KEY: 'secret-do-not-emit'})} as unknown as ProviderService;
  jest.mocked(resolveProviderRuntimeSnapshot).mockImplementation((_service, providerId) => ({snapshotHash: providerHash,
    snapshot: {runtimeKind: 'pi-agent-core', providerId, resolvedModels: {primary: 'model'}}}) as never);
  jest.mocked(getProductionRuntimeDescriptor).mockReturnValue({getDiagnostics: () => ({configured: true})} as never);
  jest.mocked(buildEffectiveRuntimeRegistrySnapshot).mockResolvedValue({overlayGeneration: `builtin:${skillHash}`,
    skillRegistry: {registryFingerprint: skillHash}} as never);
  jest.mocked(readAuthoritativeMemoryCatalog).mockReturnValue([{ref, origin: 'public_run', sourceRunIds: ['training-run'], sourceTraceHashes: [trainingHash]}]);
  input = {experimentRoot, bootstrapReceipt: receipt, sourceRunId: source.runId, categories: ['patterns'], candidate: [ref],
    scoringClockMs: Date.parse(trainingCase.createdAt), budget: {schemaVersion: 1, maxTokens: 10000, maxToolCalls: 20,
      maxWallclockMs: 60000, maxTraceProcessorCpuMs: 10000}};
});

afterEach(() => fs.rmSync(directory, {recursive: true, force: true}));

it('produces source-observed pins and a validated spec without any provider calls or secret output', async () => {
  const result = await run();
  expect(result.trainingReady).toBe(true);
  expect(result.replayReady).toBe(true);
  expect(result.tools).toBe('source_run_observed');
  expect(result.pins?.toolAllowlistHash).toBe(source.toolAllowlistHash);
  expect(result.spec?.cases.map(item => item.split)).toEqual(['validation', 'holdout']);
  expect(result.resolvedProvider).toEqual({providerId: 'active', runtime: 'pi-agent-core', model: 'model', snapshotHash: providerHash});
  expect(result.providerReadiness).toBe('configuration_only');
  expect(JSON.stringify(result)).not.toContain('secret-do-not-emit');
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(readPersistedRunManifestByRunId).toHaveBeenCalledWith(scope, source.runId, path.join(env.SMARTPERFETTO_BACKEND_DATA_DIR!, 'self_improve', 'run_manifests.db'));
});

it('reports ready-to-train without pretending tools or memory were observed', async () => {
  delete input.sourceRunId;
  const result = await run();
  expect(result.trainingReady).toBe(true);
  expect(result.replayReady).toBe(false);
  expect(result.tools).toBe('not_observed');
  expect(result.pins).toBeUndefined();
  expect(result.spec).toBeUndefined();
  expect(readAuthoritativeMemoryCatalog).not.toHaveBeenCalled();
});

it.each(['SMARTPERFETTO_BACKEND_DATA_DIR', 'SMARTPERFETTO_BACKEND_LOG_DIR', 'SMARTPERFETTO_ENTERPRISE_DB_PATH', 'UPLOAD_DIR', 'SMARTPERFETTO_TRACE_UPLOAD_DIR'])('requires explicit isolated %s before opening stores', async key => {
  delete env[key];
  const result = await run();
  expect(result.trainingReady).toBe(false);
  expect(result.checks).toEqual([{code: 'experiment_paths_isolated', status: 'not_available'}]);
  expect(verifyMemoryEvaluationBootstrap).not.toHaveBeenCalled();
  expect(openSqliteReadSnapshot).not.toHaveBeenCalled();
});

it('rejects package overlap, provider overlap, symlink escapes and dangling ancestors', () => {
  expect(checkMemoryEvaluationIsolation(repoRoot, repoRoot, env)[0].status).toBe('not_available');
  expect(checkMemoryEvaluationIsolation(directory, repoRoot, env)[0].status).toBe('not_available');
  env.PROVIDER_DATA_DIR_OVERRIDE = experimentRoot;
  expect(checkMemoryEvaluationIsolation(experimentRoot, repoRoot, env)[0].status).toBe('not_available');
  env.PROVIDER_DATA_DIR_OVERRIDE = path.join(directory, 'provider');
  fs.symlinkSync(repoRoot, path.join(experimentRoot, 'escape'));
  env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(experimentRoot, 'escape', 'future-child');
  expect(checkMemoryEvaluationIsolation(experimentRoot, repoRoot, env)[0].status).toBe('not_available');
  fs.symlinkSync(path.join(directory, 'missing'), path.join(experimentRoot, 'dangling'));
  env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(experimentRoot, 'dangling', 'future-child');
  expect(checkMemoryEvaluationIsolation(experimentRoot, repoRoot, env)[0].status).toBe('not_available');
});

it('fails closed on changed bootstrap bytes and unavailable real training identity', async () => {
  jest.mocked(verifyMemoryEvaluationBootstrap).mockImplementationOnce(() => {throw new Error('secret-do-not-emit');});
  const changed = await run();
  expect(changed.trainingReady).toBe(false);
  expect(changed.spec).toBeUndefined();
  expect(JSON.stringify(changed)).not.toContain('secret-do-not-emit');
  jest.mocked(resolveCapabilityTraceIdentity).mockResolvedValueOnce({status: 'unavailable', reason: 'trace_hash_failed'});
  expect((await run()).trainingReady).toBe(false);
  expect(cleanup).toHaveBeenCalledTimes(1);
});

it('refuses nonlocal training and an explicitly nonactive provider', async () => {
  delete input.sourceRunId;
  input.providerId = 'another';
  expect((await run()).trainingReady).toBe(false);
  delete input.providerId;
  const result = await preflightMemoryEvaluation(input, {...dependencies(), scope: {tenantId: 'another', workspaceId: 'workspace'}});
  expect(result.trainingReady).toBe(false);
});

it('retains a source provider pin for replay but rejects an explicit provider change', async () => {
  activeId = 'new-active';
  const retained = await run();
  expect(retained.trainingReady).toBe(false);
  expect(retained.replayReady).toBe(true);
  expect(retained.resolvedProvider?.providerId).toBe('active');
  input.providerId = 'new-active';
  expect((await run()).replayReady).toBe(false);
});

it.each(['private', 'unknown', 'incomplete', 'wrong_session', 'comparison', 'quick', 'missing_identity', 'wrong_trace', 'missing_source'])('rejects %s training provenance', async condition => {
  if (condition === 'private') rows['training-run'].private_context = 1;
  if (condition === 'unknown') rows['training-run'].private_context = null;
  if (condition === 'incomplete') rows['training-run'].status = 'running';
  if (condition === 'wrong_session') rows['training-run'].session_id = 'another';
  if (condition === 'comparison') source.referenceTraceId = 'reference';
  if (condition === 'quick') source.resolvedMode = 'quick';
  if (condition === 'missing_identity') delete source.capabilityManifest;
  if (condition === 'wrong_trace') (source.capabilityManifest!.resolution as {traceFingerprintSha256: string}).traceFingerprintSha256 = '9'.repeat(64);
  if (condition === 'missing_source') jest.mocked(readPersistedRunManifestByRunId).mockReturnValue(undefined);
  const result = await run();
  expect(result.replayReady).toBe(false);
  expect(result.spec).toBeUndefined();
  expect(result.tools).toBe('not_observed');
});

it.each(['providerSnapshotHash', 'model', 'skillRegistryFingerprint', 'toolAllowlistHash'])('rejects missing or changed %s', async field => {
  if (field === 'toolAllowlistHash') source.toolAllowlistHash = canonicalContentHash([]);
  else (source as unknown as Record<string, unknown>)[field] = 'changed';
  expect((await run()).replayReady).toBe(false);
});

it.each(['validation_trace', 'validation_base', 'unknown_run', 'empty_origin'])('rejects memory contamination or unresolved %s', async condition => {
  const bootstrap = input.bootstrapReceipt as {lineage: Array<{contentHash: string; ancestorContentHashes: string[]}>};
  jest.mocked(readAuthoritativeMemoryCatalog).mockReturnValue([{ref, origin: 'public_run',
    sourceRunIds: condition === 'unknown_run' ? ['unresolved'] : condition === 'empty_origin' ? [] : ['training-run'],
    sourceTraceHashes: [condition === 'validation_trace' ? bootstrap.lineage[1].contentHash
      : condition === 'validation_base' ? bootstrap.lineage[1].ancestorContentHashes[0] : trainingHash]}]);
  expect((await run()).replayReady).toBe(false);
});

it('rejects evaluation sharing a training base even when merged trace hashes differ', async () => {
  const receipt = input.bootstrapReceipt as {lineage: Array<{ancestorContentHashes: string[]}>};
  receipt.lineage[1].ancestorContentHashes = [baseHash];
  const result = await run();
  expect(result.replayReady).toBe(false);
  expect(result.checks).toContainEqual({code: 'memory_training_lineage_verified', status: 'not_available'});
});

it('uses the existing spec validation to reject candidate refs outside the frozen catalog', async () => {
  input.candidate = [{...ref, id: 'invented'}];
  const result = await run();
  expect(result.replayReady).toBe(false);
  expect(result.spec).toBeUndefined();
  expect(result.checks).toContainEqual({code: 'evaluation_spec_ready', status: 'not_available'});
});

it('cleans private SQLite snapshots when source records cannot be read', async () => {
  const close = jest.fn();
  const cleanupSnapshot = jest.fn();
  jest.mocked(openSqliteReadSnapshot).mockImplementation(() => ({database: {
    prepare: () => {throw new Error('secret-do-not-emit');}, close}, cleanup: cleanupSnapshot}) as never);
  const result = await run();
  expect(result.replayReady).toBe(false);
  expect(close).toHaveBeenCalledTimes(2);
  expect(cleanupSnapshot).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(result)).not.toContain('secret-do-not-emit');
});

it('blocks training when provider credentials are unconfigured without contacting the provider', async () => {
  jest.mocked(getProductionRuntimeDescriptor).mockReturnValue({getDiagnostics: () => ({configured: false, detail: 'secret-do-not-emit'})} as never);
  const result = await run();
  expect(result.trainingReady).toBe(false);
  expect(result.replayReady).toBe(false);
  expect(result.checks).toContainEqual({code: 'provider_configuration_ready', status: 'not_available'});
  expect(result.resolvedProvider).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('secret-do-not-emit');
});

it('resolves a shared training run once for multiple memory entries', async () => {
  jest.mocked(readAuthoritativeMemoryCatalog).mockReturnValue([ref, {...ref, id: 'second'}].map(item => ({ref: item,
    origin: 'public_run', sourceRunIds: ['training-run'], sourceTraceHashes: [trainingHash]})));
  const result = await run();
  expect(result.replayReady).toBe(true);
  // Once to select pins, once for the corpus's unique provenance set.
  expect(readPersistedRunManifestByRunId).toHaveBeenCalledTimes(2);
});
