// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

jest.mock('../memoryEvaluationCorpus', () => ({memoryEvaluationStoreFingerprint: jest.fn(() => 'f'.repeat(64)),
  readAuthoritativeMemoryCatalog: jest.fn(() => [{ref: {category: 'patterns', id: 'p1', contentHash: 'a'.repeat(64)},
    origin: 'public_run', sourceRunIds: ['source-run'], sourceTraceHashes: ['f'.repeat(64)]}])}));

import {memoryEvaluationStoreFingerprint, readAuthoritativeMemoryCatalog} from '../memoryEvaluationCorpus';
import {prepareMemoryEvaluation, parseMemoryEvaluationPlan, runMemoryEvaluation, memoryEvaluationRolePlan, type MemoryEvaluationSpecV1} from '../memoryEvaluation';
import {createEvaluationReplayService} from '../evaluationReplayService';
import {buildEffectiveRuntimeRegistrySnapshot} from '../effectiveRuntimeRegistryProvider';
import {memoryEvaluationSmoke} from '../memoryEvaluationSmoke';
import {createEvaluationTreatmentArtifact, resolveEvaluationRoleVariant, evaluationFullTreatmentContractHash} from '../evaluationTreatment';
import {createEvolutionOverlayPayloadFromTreatmentEntry} from '../evolutionOverlayContract';
import {assertRolePlan} from '../orchestratorReplayExecutor';
import {withMemoryEvaluationSnapshot, memoryEvaluationNow, isMemoryEvaluationReadOnly} from '../memoryEvaluationContext';

jest.mock('../evaluationReplayService', () => ({createEvaluationReplayService: jest.fn()}));
jest.mock('../effectiveRuntimeRegistryProvider', () => ({buildEffectiveRuntimeRegistrySnapshot: jest.fn()}));

const scope = {tenantId: 'tenant', workspaceId: 'workspace'};
const ref = {category: 'patterns' as const, id: 'p1', contentHash: 'a'.repeat(64)};
const spec = (): MemoryEvaluationSpecV1 => ({schemaVersion: 1, scope, scoringClockMs: 1000,
  pinned: {runtime: 'pi-agent-core', providerId: null, model: 'test', outputLanguage: 'en', toolAllowlistHash: 'b'.repeat(64),
    injections: 'selective', overlayGeneration: 'builtin:test'},
  budget: {schemaVersion: 1, maxTokens: 100, maxToolCalls: 10, maxWallclockMs: 1000, maxTraceProcessorCpuMs: 1000},
  cases: (['validation', 'holdout'] as const).map((split, index) => ({schemaVersion: 1, scope, split,
    caseId: split, evalSetId: 'set', origin: 'manual_golden', sourceRunId: `eval-${split}`,
    traces: [{role: 'current', contentHash: String(index + 1).repeat(64), corpusId: String(index + 1).repeat(64)}],
    query: 'Inspect trace', analysisMode: 'full', createdAt: '2026-01-01T00:00:00Z'})),
  categories: ['patterns'], memories: [{ref, origin: 'public_run', sourceRunIds: ['source-run'], sourceTraceHashes: ['f'.repeat(64)]}],
  candidate: [], nonMemory: {patterns: [], skillNotes: [], cases: [], phaseHints: [], knowledgeDocs: []}});

it('exercises real three-arm selection/exposure and denies learning without provider claims', async () => {
  const result = await memoryEvaluationSmoke();
  expect(result.providerCalls).toBe(0);
  expect(result.evidenceKind).toBe('synthetic_gate_smoke');
});

it('freezes the complete experiment and rejects tampering and baseline contamination', () => {
  const input = spec();
  const plan = prepareMemoryEvaluation(input);
  input.candidate.push(ref);
  expect(plan.candidate).toEqual([]);
  expect(parseMemoryEvaluationPlan(plan)).toEqual(plan);
  expect(() => parseMemoryEvaluationPlan({...plan, scoringClockMs: 2000})).toThrow('plan_hash_mismatch');
  const tainted = spec();
  tainted.memories![0].sourceTraceHashes = [tainted.cases[1].traces[0].contentHash];
  jest.mocked(readAuthoritativeMemoryCatalog).mockReturnValueOnce(tainted.memories!);
  expect(() => prepareMemoryEvaluation(tainted)).toThrow('corpus_contamination');
  tainted.memories![0].sourceTraceHashes = ['f'.repeat(64)];
  tainted.memories![0].sourceRunIds = ['eval-validation'];
  jest.mocked(readAuthoritativeMemoryCatalog).mockReturnValueOnce(tainted.memories!);
  expect(() => prepareMemoryEvaluation(tainted)).toThrow('corpus_contamination');
});

it('requires independent splits, actual source provenance, pinned model and no ambient memory', () => {
  for (const mutate of [
    (s: MemoryEvaluationSpecV1) => {s.cases.pop();},
    (s: MemoryEvaluationSpecV1) => {s.pinned.model = undefined;},
    (s: MemoryEvaluationSpecV1) => {s.memories![0].sourceRunIds = [];},
    (s: MemoryEvaluationSpecV1) => {s.nonMemory.patterns.push(ref);},
    (s: MemoryEvaluationSpecV1) => {s.candidate.push({...ref, id: 'missing'});},
  ]) {
    const value = spec(); mutate(value);
    expect(() => prepareMemoryEvaluation(value)).toThrow();
  }
});

it('keeps time/read-only state isolated across concurrent jobs and restores after failure', async () => {
  await Promise.all([1000, 2000].map(time => withMemoryEvaluationSnapshot({scoringClockMs: time, corpusHash: 'a'.repeat(64)}, async () => {
    await Promise.resolve();
    expect(memoryEvaluationNow()).toBe(time);
    expect(isMemoryEvaluationReadOnly()).toBe(true);
  })));
  expect(isMemoryEvaluationReadOnly()).toBe(false);
  expect(() => withMemoryEvaluationSnapshot({scoringClockMs: 1, corpusHash: 'a'.repeat(64)}, () => {throw new Error('stop');})).toThrow('stop');
  expect(isMemoryEvaluationReadOnly()).toBe(false);
});

it('validates optional recall treatment through the production role plan and prevents activation', () => {
  const plan = prepareMemoryEvaluation(spec());
  const entry = {kind: 'memory_selection' as const, universe: [ref], baseline: [], candidate: [ref],
    scoringClockMs: plan.scoringClockMs, corpusHash: plan.corpusHash};
  const artifact = createEvaluationTreatmentArtifact({artifactId: 'memory-test', scope, entries: [entry],
    sourceCandidateContentHash: plan.contentHash, baseSkillRegistryFingerprint: 'c'.repeat(64),
    baseStrategyRegistryFingerprint: 'd'.repeat(64), createdAt: '2026-01-01T00:00:00Z'});
  const variant = resolveEvaluationRoleVariant({artifact, scope, baseSkillRegistryFingerprint: 'c'.repeat(64),
    baseStrategyRegistryFingerprint: 'd'.repeat(64)});
  for (const role of ['baseline', 'candidate'] as const) {
    const rolePlan = memoryEvaluationRolePlan(variant, role, plan.nonMemory);
    const replay = {role, pinned: plan.pinned, candidateId: artifact.artifactId,
      treatmentBinding: {candidateContentHash: plan.contentHash, treatmentArtifactContentHash: artifact.contentHash,
        materializedInputHash: variant.materializedInputHash, fullTreatmentContractHash: evaluationFullTreatmentContractHash(variant)}};
    expect(() => assertRolePlan(replay as never, rolePlan)).not.toThrow();
  }
  expect(() => createEvolutionOverlayPayloadFromTreatmentEntry(entry)).toThrow('memory_selection_is_evaluation_only');
  expect(() => createEvaluationTreatmentArtifact({...artifact, entries: [entry, entry]})).toThrow('must_be_standalone');
});

it('rejects a plan when live stores changed after its preparation', () => {
  const plan = prepareMemoryEvaluation(spec());
  jest.mocked(memoryEvaluationStoreFingerprint).mockReturnValueOnce('e'.repeat(64));
  expect(() => parseMemoryEvaluationPlan(plan)).toThrow('plan_hash_mismatch');
});

it('never lets callers relabel learned content or hide admitted entries from current', () => {
  const input = spec();
  input.memories![0].origin = 'curated';
  input.memories![0].sourceRunIds = [];
  input.memories![0].sourceTraceHashes = [];
  expect(() => prepareMemoryEvaluation(input)).toThrow('authoritative_catalog_mismatch');
  input.memories = [];
  expect(() => prepareMemoryEvaluation(input)).toThrow('authoritative_catalog_mismatch');
  delete input.memories;
  expect(prepareMemoryEvaluation(input).memories[0].origin).toBe('public_run');
});

it('keeps a zero-exposure current arm inconclusive even when both replay pairs attest', async () => {
  const plan = prepareMemoryEvaluation(spec());
  jest.mocked(buildEffectiveRuntimeRegistrySnapshot).mockResolvedValue({overlayGeneration: plan.pinned.overlayGeneration,
    skillRegistry: {registryFingerprint: 'c'.repeat(64)}, strategyRegistry: {registryFingerprint: 'd'.repeat(64)}} as never);
  const proof = {commonPinnedFingerprint: 'a', commonProviderSnapshotHash: 'b', commonBaseRegistryContentHash: 'c', ambientObservedHash: 'd'};
  jest.mocked(createEvaluationReplayService).mockImplementation(() => ({close: () => undefined,
    runner: {run: async () => ({attestations: Object.fromEntries(plan.cases.map(item => [item.caseId, proof])),
      comparisons: {}, tasks: plan.cases.flatMap(item => ['baseline', 'candidate'].map(role => ({
        caseId: item.caseId, role, state: 'completed', resultRef: role, usage: {tokens: 1}})))})},
    publisher: {loadPublished: async () => ({score: {}, roleProof: {exposureReceipt: {observed: []}}})}} as never));
  const result = await runMemoryEvaluation(plan, {persistence: {persistence: 'available'},
    evalCaseStore: {getCase: (_scope: unknown, id: string) => plan.cases.find(item => item.caseId === id)}} as never);
  expect(result.status).toBe('inconclusive');
  expect(result.reason).toBe('memory_evaluation_current_exposure_missing');
  expect(result.treatmentExposureCounts).toEqual({current: 0, candidate: 0});
});

it('keeps the actual task failure and marks unavailable exposure instead of reporting observed zero', async () => {
  const plan = prepareMemoryEvaluation(spec());
  jest.mocked(buildEffectiveRuntimeRegistrySnapshot).mockResolvedValue({overlayGeneration: plan.pinned.overlayGeneration,
    skillRegistry: {registryFingerprint: 'c'.repeat(64)}, strategyRegistry: {registryFingerprint: 'd'.repeat(64)}} as never);
  jest.mocked(createEvaluationReplayService).mockImplementation(() => ({close: () => undefined,
    runner: {run: async () => ({attestations: {}, comparisons: {}, tasks: plan.cases.flatMap(item =>
      ['baseline', 'candidate'].map(role => ({caseId: item.caseId, role, state: 'inconclusive',
        inconclusiveReason: 'budget_exceeded:tokens', usage: {tokens: 100}})))})},
    publisher: {loadPublished: async () => {throw new Error('no_result_to_load');}}} as never));
  const result = await runMemoryEvaluation(plan, {persistence: {persistence: 'available'},
    evalCaseStore: {getCase: (_scope: unknown, id: string) => plan.cases.find(item => item.caseId === id)}} as never);
  expect(result.status).toBe('inconclusive');
  expect(result.reason).toBe('budget_exceeded:tokens');
  expect(result.reasons).toEqual(['budget_exceeded:tokens', 'memory_evaluation_exposure_not_available',
    'memory_evaluation_pair_attestation_missing']);
  expect(result.treatmentExposureCounts).toEqual({current: null, candidate: null});
  expect(result.results[0].observations).toEqual(expect.arrayContaining([expect.objectContaining({
    memoryExposureCount: null, exposureStatus: 'not_available', reason: 'budget_exceeded:tokens',
  })]));
});

it('reports an operationally paired experiment while leaving claim and answer quality unmeasured', async () => {
  const plan = prepareMemoryEvaluation(spec());
  jest.mocked(buildEffectiveRuntimeRegistrySnapshot).mockResolvedValue({overlayGeneration: plan.pinned.overlayGeneration,
    skillRegistry: {registryFingerprint: 'c'.repeat(64)}, strategyRegistry: {registryFingerprint: 'd'.repeat(64)}} as never);
  const proof = {commonPinnedFingerprint: 'a', commonProviderSnapshotHash: 'b', commonBaseRegistryContentHash: 'c', ambientObservedHash: 'd'};
  const l1 = {status: 'not_measured', reason: 'no_structured_claims'};
  let comparison = 0;
  jest.mocked(createEvaluationReplayService).mockImplementation(() => {
    const current = comparison++ === 0;
    return {close: () => undefined,
      runner: {run: async () => ({attestations: Object.fromEntries(plan.cases.map(item => [item.caseId, proof])),
        comparisons: Object.fromEntries(plan.cases.map(item => [item.caseId, {status: 'inconclusive', reason: 'claim_correctness_not_measured'}])),
        tasks: plan.cases.flatMap(item => ['baseline', 'candidate'].map(role => ({
          caseId: item.caseId, role, state: 'completed', resultRef: role, usage: {tokens: 10}})))})},
      publisher: {loadPublished: async ({resultRef}: {resultRef: string}) => ({score: {l1},
        roleProof: {exposureReceipt: {observed: current && resultRef === 'candidate' ? [ref] : []}}})}} as never;
  });
  const result = await runMemoryEvaluation(plan, {persistence: {persistence: 'available'},
    evalCaseStore: {getCase: (_scope: unknown, id: string) => plan.cases.find(item => item.caseId === id)}} as never);
  expect(result.status).toBe('paired');
  expect(result.reason).toBeUndefined();
  expect(result.treatmentExposureCounts).toEqual({current: 2, candidate: 0});
  expect(result.results[0].observations).toEqual(expect.arrayContaining([expect.objectContaining({
    exposureStatus: 'observed', score: {l1}, correctness: {status: 'not_measured'},
    comparison: {status: 'inconclusive', reason: 'claim_correctness_not_measured'},
  })]));
});
