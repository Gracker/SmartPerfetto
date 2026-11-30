// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import path from 'node:path';
import {CliAnalyzeService, type RunTurnInput, type RunTurnOutput} from '../src/cli-user/services/cliAnalyzeService';
import {isRecordedProductionRuntimeKind} from '../src/agentRuntime/runtimeKinds';
import {LOCAL_DEV_OWNER} from '../src/utils/localDevIdentity';
import {verifyMemoryEvaluationBootstrap} from '../src/services/selfEvolution/memoryEvaluationBootstrap';
import {preflightMemoryEvaluation, type MemoryEvaluationPreflightInput,
  type MemoryEvaluationPreflightDependencies} from '../src/services/selfEvolution/memoryEvaluationPreflight';
import {materializeEvaluationTraces} from '../src/services/selfEvolution/evaluationTraceMaterializer';
import {getRunManifestStore, type RunManifestStore} from '../src/services/selfEvolution/runManifestStore';
import {evaluationRuntimeCapabilities} from '../src/services/selfEvolution/evaluationRuntimeCapabilities';
import {normalizeEvaluationBudgetLimits, withEvaluationTelemetry, snapshotEvaluationUsageReceipt,
  evaluationUsageReceiptFromError, type EvaluationUsageReceiptV1} from '../src/services/selfEvolution/evaluationTelemetry';
import {isMemoryEvaluationReadOnly} from '../src/services/selfEvolution/memoryEvaluationContext';

interface TrainingService {
  runTurn(input: RunTurnInput): Promise<RunTurnOutput>;
  shutdown(): Promise<void>;
}

export interface MemoryEvaluationTrainingDependencies extends MemoryEvaluationPreflightDependencies {
  destinationManifests: Pick<RunManifestStore, 'append'>;
  /** Test seam; production always uses the actual public CLI service. */
  createService?: () => TrainingService;
  sourceManifests?: Pick<RunManifestStore, 'get'>;
}

/** One real public training run, never a replay or a manufactured learning record. */
export async function trainMemoryEvaluation(
  input: MemoryEvaluationPreflightInput,
  deps: MemoryEvaluationTrainingDependencies,
) {
  if (deps.scope.tenantId !== LOCAL_DEV_OWNER.tenantId || deps.scope.workspaceId !== LOCAL_DEV_OWNER.workspaceId) {
    throw new Error('memory_evaluation_training_local_owner_required');
  }
  if (input.sourceRunId || isMemoryEvaluationReadOnly()) throw new Error('memory_evaluation_training_context_invalid');
  const preflight = await preflightMemoryEvaluation(input, deps);
  const provider = preflight.resolvedProvider;
  if (!preflight.trainingReady || !provider || !isRecordedProductionRuntimeKind(provider.runtime)) {
    return {schemaVersion: 1, status: 'not_available', reason: 'memory_evaluation_training_preflight_failed',
      providerCalls: 0, preflight};
  }
  const verified = verifyMemoryEvaluationBootstrap({repoRoot: deps.repoRoot, scope: deps.scope,
    evalCaseStore: deps.evalCaseStore, receipt: input.bootstrapReceipt});
  const trainingCase = verified.receipt.trainingCase;
  const material = materializeEvaluationTraces({evalCaseStore: deps.evalCaseStore, evalCase: trainingCase});
  const trace = material.traces.find(item => item.role === 'current');
  if (!trace || material.traces.length !== 1) {
    material.cleanup();
    throw new Error('memory_evaluation_training_trace_invalid');
  }
  const limits = normalizeEvaluationBudgetLimits(input.budget);
  const capabilities = evaluationRuntimeCapabilities({runtime: provider.runtime});
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('evaluation_budget_exceeded:wallclock'), limits.maxWallclockMs);
  timer.unref();
  let service: TrainingService | undefined;
  let usage: EvaluationUsageReceiptV1 | undefined;
  try {
    service = deps.createService?.() ?? new CliAnalyzeService();
    const output = await withEvaluationTelemetry({limits, capabilities, signal: controller.signal,
      isAuthoritative: () => !controller.signal.aborted}, async () => {
      try {
        return await service!.runTurn({tracePath: trace.filePath, query: trainingCase.query,
          analysisMode: 'full', codeAwareMode: 'off', codebaseIds: [], knowledgeSourceIds: [],
          turn: 1, signal: controller.signal, taskTimeoutMs: limits.maxWallclockMs,
          resolveCliTurnPath: (sessionId, turn) => path.join(input.experimentRoot, 'training', sessionId, `turn-${turn}.md`),
          onEvent: () => { /* Actual handoffs are retained by the sealed manifest. */ }});
      } finally {usage = snapshotEvaluationUsageReceipt();}
    });
    const analysisReceipt = output.result.analysisReceipt;
    const manifestId = analysisReceipt && 'runManifestId' in analysisReceipt ? analysisReceipt.runManifestId : undefined;
    const manifest = manifestId ? (deps.sourceManifests ?? getRunManifestStore()).get(deps.scope, manifestId) : undefined;
    const receipt = {schemaVersion: 1, datasetHash: verified.receipt.datasetHash, scope: deps.scope,
      caseId: trainingCase.caseId, traceContentHash: trace.contentHash,
      sessionId: output.sessionId, runId: manifest?.runId, runManifestId: manifestId,
      observedUsage: usage, input: {query: trainingCase.query, analysisMode: 'full', sourceSelection: 'off', freshSession: true},
      result: {success: output.result.success, partial: output.result.partial,
        completion: output.result.completion, answer: output.result.conclusion},
      correctness: 'not_measured', experimentalTraining: true};
    if (output.privateKnowledge !== false || output.codeAwareMode !== 'off') {
      // Do not return private text if the supposedly public product boundary changed.
      return {schemaVersion: 1, status: 'inconclusive', reason: 'memory_evaluation_training_publicness_unproven',
        observedUsage: usage};
    }
    if (usage?.exceeded || !output.result.success || output.result.partial || output.result.completion?.status !== 'completed') {
      return {...receipt, status: 'inconclusive', reason: 'memory_evaluation_training_not_completed'};
    }
    const attribution = manifest?.capabilityManifest?.resolution;
    if (!manifest || manifest.sessionId !== output.sessionId || manifest.scope.tenantId !== deps.scope.tenantId
      || manifest.scope.workspaceId !== deps.scope.workspaceId || attribution?.status !== 'ready'
      || attribution.traceFingerprintSha256 !== trace.contentHash) {
      return {...receipt, status: 'inconclusive', reason: 'memory_evaluation_source_lineage_not_available'};
    }
    if (manifest.runtime !== provider.runtime || manifest.providerId !== provider.providerId
      || manifest.model !== provider.model || manifest.providerSnapshotHash !== provider.snapshotHash
      || manifest.analysisMode !== 'full' || manifest.resolvedMode !== 'full' || manifest.referenceTraceId) {
      return {...receipt, status: 'inconclusive', reason: 'memory_evaluation_training_pin_drift'};
    }
    const appended = deps.destinationManifests.append(deps.scope, manifest);
    return {...receipt, status: 'completed', manifestStorage: appended.storage,
      learning: 'inspect_authoritative_catalog', toolPins: 'source_run_observed'};
  } catch (error) {
    return {schemaVersion: 1, status: 'inconclusive', reason: controller.signal.aborted
      ? 'memory_evaluation_training_cancelled' : 'memory_evaluation_training_failed_check_local_runtime',
    observedUsage: usage ?? evaluationUsageReceiptFromError(error)};
  } finally {
    clearTimeout(timer);
    try {await service?.shutdown();} finally {material.cleanup();}
  }
}
