// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {memoryEvaluationStoreFingerprint, readAuthoritativeMemoryCatalog, type MemoryEvaluationCategory} from './memoryEvaluationCorpus';
import type {EvalCaseV1, EvalPinnedEnvironmentV1, RunInjectionAttribution, RunManifestScope} from '../../types/selfEvolution';
import {canonicalContentHash, canonicalJsonString, immutableCanonicalSnapshot} from './canonicalJson';
import {parseEvalCase, evalPinnedFingerprint} from './evalContracts';
import {createEvaluationRoleInjectionContract, type EvaluationInjectionRefV1} from './evaluationInjectionContext';
import {createEvaluationTreatmentArtifact, resolveEvaluationRoleVariant, evaluationRoleVariantRefs,
  evaluationFullTreatmentContractHash, type EvaluationRoleVariantV1} from './evaluationTreatment';
import {normalizeEvaluationBudgetLimits, type EvaluationBudgetLimitsV1} from './evaluationTelemetry';
import type {EvaluationReplayRolePlan} from './orchestratorReplayExecutor';
import type {ReplayRunResult} from './replayRunner';
import {createEvaluationReplayService, type EvaluationReplayServiceOptions} from './evaluationReplayService';
import {buildEffectiveRuntimeRegistrySnapshot} from './effectiveRuntimeRegistryProvider';
import {captureEvaluationEnvironmentStart, normalizeEvaluationInjectionSelector} from './evaluationEnvironmentProof';

/** Operator-curated provenance: not extracted from model answers or inferred from recalls. */
export interface MemoryEvaluationSource {
  ref: EvaluationInjectionRefV1;
  origin: 'curated' | 'public_run';
  sourceRunIds: string[];
  sourceTraceHashes: string[];
}

export interface MemoryEvaluationSpecV1 {
  schemaVersion: 1;
  scope: RunManifestScope;
  pinned: EvalPinnedEnvironmentV1;
  scoringClockMs: number;
  budget: EvaluationBudgetLimitsV1;
  cases: EvalCaseV1[];
  /** Explicit experimental channels; all other channels remain held constant. */
  categories: MemoryEvaluationCategory[];
  /** Optional assertion of the actual catalog; omitted means derive from stores. */
  memories?: MemoryEvaluationSource[];
  candidate: EvaluationInjectionRefV1[];
  /** Knowledge/cases are held constant; this experiment varies only patterns and skillNotes. */
  nonMemory: RunInjectionAttribution;
}

export interface MemoryEvaluationPlanV1 extends MemoryEvaluationSpecV1 {
  memories: MemoryEvaluationSource[];
  corpusHash: string;
  storeFingerprint: string;
  contentHash: string;
}

const key = (ref: EvaluationInjectionRefV1) => `${ref.category}\0${ref.id}\0${ref.contentHash}`;
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const scopeKey = (scope: RunManifestScope) => `${scope.tenantId}\0${scope.workspaceId}`;

export function prepareMemoryEvaluation(input: MemoryEvaluationSpecV1): MemoryEvaluationPlanV1 {
  if (!input || input.schemaVersion !== 1 || !input.scope?.tenantId?.trim() || !input.scope.workspaceId?.trim()
    || !Number.isSafeInteger(input.scoringClockMs) || input.scoringClockMs < 0) {
    throw new Error('memory_evaluation_spec_invalid');
  }
  evalPinnedFingerprint(input.pinned);
  const pinned = immutableCanonicalSnapshot(input.pinned);
  if (pinned.injections !== 'selective' || !pinned.model) throw new Error('memory_evaluation_explicit_pins_required');
  const cases = input.cases.map(parseEvalCase);
  if (!cases.some(item => item.split === 'validation') || !cases.some(item => item.split === 'holdout')
    || cases.some(item => item.split === 'train' || scopeKey(item.scope) !== scopeKey(input.scope))
    || new Set(cases.map(item => item.caseId)).size !== cases.length) {
    throw new Error('memory_evaluation_case_split_or_scope_invalid');
  }
  const evalTraceHashes = new Set(cases.flatMap(item => item.traces.map(trace => trace.contentHash)));
  const evalRunIds = new Set(cases.flatMap(item => item.sourceRunId ? [item.sourceRunId] : []));
  const memories = readAuthoritativeMemoryCatalog(input.scope, input.categories, input.scoringClockMs);
  if (input.memories !== undefined && canonicalJsonString(input.memories) !== canonicalJsonString(memories)) {
    throw new Error('memory_evaluation_authoritative_catalog_mismatch');
  }
  if (!Array.isArray(memories) || memories.length === 0) throw new Error('memory_evaluation_corpus_empty');
  for (const source of memories) {
    if (!['curated', 'public_run'].includes(source.origin)
      || !Array.isArray(source.sourceRunIds) || !Array.isArray(source.sourceTraceHashes)
      || source.sourceRunIds.some(id => typeof id !== 'string' || !id.trim())
      || source.sourceTraceHashes.some(id => !hash(id))
      || (source.origin === 'public_run' && (!source.sourceRunIds.length || !source.sourceTraceHashes.length))) {
      throw new Error('memory_evaluation_source_provenance_required');
    }
    if (source.sourceRunIds.some(id => evalRunIds.has(id)) || source.sourceTraceHashes.some(id => evalTraceHashes.has(id))) {
      throw new Error('memory_evaluation_corpus_contamination');
    }
  }
  // Reuse the strict, evaluation-only treatment parser for refs and subset checks.
  createEvaluationTreatmentArtifact({artifactId: 'memory-plan-validation', scope: input.scope,
    sourceCandidateContentHash: canonicalContentHash(input.candidate), baseSkillRegistryFingerprint: '0'.repeat(64),
    baseStrategyRegistryFingerprint: '0'.repeat(64), createdAt: new Date(input.scoringClockMs).toISOString(),
    entries: [{kind: 'memory_selection', universe: memories.map(item => item.ref), baseline: [],
      candidate: input.candidate, scoringClockMs: input.scoringClockMs, corpusHash: canonicalContentHash(memories)}]});
  const nonMemory = normalizeEvaluationInjectionSelector({schemaVersion: 1, mode: 'selective', selected: input.nonMemory}).selected;
  if (nonMemory.patterns.length || nonMemory.skillNotes.length) {
    throw new Error('memory_evaluation_ambient_memory_not_allowed');
  }
  createEvaluationRoleInjectionContract({role: 'baseline', mode: 'selective', selected: input.nonMemory,
    reservedTreatmentNamespace: [], expectedMaterializedRefs: [], expectedObservedRefs: [], forbiddenObservedRefs: []});
  const spec: MemoryEvaluationSpecV1 = {schemaVersion: 1, scope: input.scope, pinned, scoringClockMs: input.scoringClockMs,
    budget: normalizeEvaluationBudgetLimits(input.budget), cases, categories: [...input.categories], memories, candidate: input.candidate, nonMemory};
  const withoutHash = {...spec, memories, corpusHash: canonicalContentHash({cases, memories}),
    storeFingerprint: memoryEvaluationStoreFingerprint(input.scope)};
  return immutableCanonicalSnapshot({...withoutHash, contentHash: canonicalContentHash(withoutHash)});
}

export function parseMemoryEvaluationPlan(value: MemoryEvaluationPlanV1): MemoryEvaluationPlanV1 {
  const plan = prepareMemoryEvaluation(value);
  if (plan.contentHash !== value.contentHash || plan.corpusHash !== value.corpusHash) {
    throw new Error('memory_evaluation_plan_hash_mismatch');
  }
  return plan;
}

export function memoryEvaluationRolePlan(
  variant: EvaluationRoleVariantV1,
  role: 'baseline' | 'candidate',
  nonMemory: RunInjectionAttribution,
): EvaluationReplayRolePlan {
  if (!variant.memorySelection) throw new Error('memory_evaluation_treatment_required');
  const refs = evaluationRoleVariantRefs({variant, role});
  const selected = JSON.parse(canonicalJsonString(nonMemory)) as RunInjectionAttribution;
  for (const ref of refs.materializedRefs) selected[ref.category].push({id: ref.id, contentHash: ref.contentHash});
  const allowed = new Set(refs.materializedRefs.map(key));
  return {roleVariant: variant, fullTreatmentContractHash: evaluationFullTreatmentContractHash(variant),
    injectionContract: createEvaluationRoleInjectionContract({role, mode: 'selective', selected,
      reservedTreatmentNamespace: refs.treatmentNamespaceRefs, expectedMaterializedRefs: refs.materializedRefs,
      expectedObservedRefs: [], optionalObservedRefs: refs.materializedRefs.map(ref => ({ref, minimumGuarantee: 'sdk_handoff_observed'})),
      forbiddenObservedRefs: refs.treatmentNamespaceRefs.filter(ref => !allowed.has(key(ref)))})};
}

type RunnerDependencies = Pick<EvaluationReplayServiceOptions,
  'persistence' | 'evalCaseStore' | 'traceProcessorService' | 'providerService' | 'runManifestStore' | 'resolveProviderScope'>;

/** Two real paired replays. Off inputs are identical; results remain separate observations. */
export async function runMemoryEvaluation(input: MemoryEvaluationPlanV1, deps: RunnerDependencies) {
  const plan = parseMemoryEvaluationPlan(input);
  if (deps.persistence.persistence !== 'available') throw new Error('memory_evaluation_persistence_not_available');
  // Require existing immutable cases. Never silently create missing managed traces or labels.
  for (const item of plan.cases) {
    const stored = deps.evalCaseStore.getCase(plan.scope, item.caseId);
    if (!stored || canonicalJsonString(stored) !== canonicalJsonString(item)) {
      throw new Error('memory_evaluation_frozen_case_not_available');
    }
  }
  const assertCorpus = () => {
    if (memoryEvaluationStoreFingerprint(plan.scope) !== plan.storeFingerprint) {
      throw new Error('memory_evaluation_live_corpus_drift');
    }
  };
  assertCorpus();
  const registry = await buildEffectiveRuntimeRegistrySnapshot({scope: plan.scope});
  if (registry.overlayGeneration !== plan.pinned.overlayGeneration) throw new Error('memory_evaluation_registry_drift');
  const results: Array<{arm: 'current' | 'candidate'; replay: ReplayRunResult; treatmentExposureCount: number | null; observations: unknown[]}> = [];
  const reasons: string[] = [];
  let missingExposureProof = false;
  for (const arm of ['current', 'candidate'] as const) {
    assertCorpus();
    const artifact = createEvaluationTreatmentArtifact({artifactId: `memory:${plan.contentHash}:${arm}`,
      scope: plan.scope, sourceCandidateContentHash: plan.contentHash,
      baseSkillRegistryFingerprint: registry.skillRegistry.registryFingerprint,
      baseStrategyRegistryFingerprint: registry.strategyRegistry.registryFingerprint,
      createdAt: new Date(plan.scoringClockMs).toISOString(), entries: [{kind: 'memory_selection',
        universe: plan.memories.map(item => item.ref), baseline: [],
        candidate: arm === 'current' ? plan.memories.map(item => item.ref) : plan.candidate,
        scoringClockMs: plan.scoringClockMs, corpusHash: plan.corpusHash}]});
    const variant = resolveEvaluationRoleVariant({artifact, scope: plan.scope,
      baseSkillRegistryFingerprint: registry.skillRegistry.registryFingerprint,
      baseStrategyRegistryFingerprint: registry.strategyRegistry.registryFingerprint});
    const fullTreatmentContractHash = evaluationFullTreatmentContractHash(variant);
    const service = createEvaluationReplayService({...deps,
      resolveRolePlan: ({replay}) => memoryEvaluationRolePlan(variant, replay.role, plan.nonMemory),
      resolveBudgetLimits: () => plan.budget,
      resolveBaselineContext: ({pinned}) => ({
        environmentStart: captureEvaluationEnvironmentStart({providerService: deps.providerService,
          providerScope: deps.resolveProviderScope?.(plan.scope), scope: plan.scope, pinned,
          selector: {schemaVersion: 1, mode: 'selective', selected: plan.nonMemory}}),
        roleContract: memoryEvaluationRolePlan(variant, 'baseline', plan.nonMemory).injectionContract,
        fullTreatmentContractHash}),
      executionContractFingerprint: canonicalContentHash({component: 'memory-evaluation@1', plan: plan.contentHash}),
      concurrency: 1, taskTimeoutMs: plan.budget.maxWallclockMs,
      absoluteRunTimeoutMs: plan.budget.maxWallclockMs * plan.cases.length * 2,
      maxRetries: 0});
    try {
      const replay = await service.runner.run({scope: plan.scope, cases: plan.cases, pinned: plan.pinned,
        candidateId: artifact.artifactId, treatmentBinding: {candidateContentHash: plan.contentHash,
          treatmentArtifactContentHash: artifact.contentHash, materializedInputHash: variant.materializedInputHash,
          fullTreatmentContractHash}});
      assertCorpus();
      let treatmentExposureCount: number | null = 0;
      const observations = await Promise.all(replay.tasks.map(async task => {
        const published = task.resultRef ? await service.publisher.loadPublished({scope: plan.scope, resultRef: task.resultRef}) : undefined;
        const treatmentKeys = new Set(plan.memories.map(item => key(item.ref)));
        const memoryExposureCount = published?.roleProof.exposureReceipt.observed
          .filter(ref => treatmentKeys.has(key(ref))).length ?? null;
        return {caseId: task.caseId, memoryExposureCount, exposureStatus: published ? 'observed' : 'not_available',
          split: plan.cases.find(item => item.caseId === task.caseId)!.split,
          arm: task.role === 'baseline' ? 'off' : arm, state: task.state, reason: task.inconclusiveReason,
          usage: task.usage, score: published?.score, correctness: published?.score.golden ?? {status: 'not_measured'},
          exposure: published?.roleProof.exposureReceipt,
          comparison: replay.comparisons[task.caseId]};
      }));
      for (const observation of observations) {
        if (observation.reason) reasons.push(observation.reason);
        else if (observation.state !== 'completed') reasons.push('memory_evaluation_task_not_completed');
        if (observation.memoryExposureCount === null) missingExposureProof = true;
        if (observation.arm !== 'off') {
          treatmentExposureCount = treatmentExposureCount === null || observation.memoryExposureCount === null
            ? null : treatmentExposureCount + observation.memoryExposureCount;
        }
      }
      results.push({arm, replay, treatmentExposureCount, observations});
    } finally { service.close(); }
  }
  const attestations = results.flatMap(result => Object.values(result.replay.attestations));
  const commonEnvironments = new Set(attestations.map(proof => canonicalContentHash({
    pinned: proof.commonPinnedFingerprint, provider: proof.commonProviderSnapshotHash,
    registry: proof.commonBaseRegistryContentHash, ambient: proof.ambientObservedHash,
  })));
  const allPairsAttested = attestations.length === plan.cases.length * 2;
  if (missingExposureProof) reasons.push('memory_evaluation_exposure_not_available');
  if (!allPairsAttested) reasons.push('memory_evaluation_pair_attestation_missing');
  if (commonEnvironments.size > 1) reasons.push('memory_evaluation_cross_pair_environment_drift');
  if (results[0].treatmentExposureCount === 0) reasons.push('memory_evaluation_current_exposure_missing');
  const uniqueReasons = [...new Set(reasons)];
  return {schemaVersion: 1, planHash: plan.contentHash, corpusHash: plan.corpusHash,
    evidenceKind: 'production_paired_replay',
    status: uniqueReasons.length === 0 ? 'paired' : 'inconclusive',
    ...(uniqueReasons.length ? {reason: uniqueReasons[0], reasons: uniqueReasons} : {}),
    treatmentExposureCounts: Object.fromEntries(results.map(result => [result.arm, result.treatmentExposureCount])),
    results,
    // No text judge and no causal improvement verdict from operational success alone.
    conclusion: 'inspect_paired_results_and_ground_truth_coverage'};
}
