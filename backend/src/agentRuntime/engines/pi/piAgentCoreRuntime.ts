// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {withMemoryConsumption, assertMemoryConsumptionCurrent, bindMemoryResult} from '../../../services/memory/memoryGovernance';
import {setTimeout as delay} from 'node:timers/promises';
import {resolveRuntimePerformanceRecorder} from '../../runtimePerformanceContext';
import {ensureRuntimeAdmission} from '../../runtimeTaskDeadline';
import {createModelRequestMetricsFetch} from '../../modelRequestMetrics';

import {collectSceneEvidenceForPrompt, collectSelectedEvidenceForPrompt, evidenceFirstEnabled, scenePerformanceFromSink} from '../../sceneEntryEvidence';
import {createSkillResultNoteMemory, skillResultFactsEnabled} from '../../../agentv3/skillResultSemanticNotes';
import {shouldCollectSelectedEvidenceFoundation} from '../../selectedEvidenceFoundation';
import {snapshotSceneCoverageRegistry} from '../../../agent/scene/sceneCoveragePlan';
import { EventEmitter } from 'events';
import { createHash, randomUUID } from 'crypto';
import {resolveAgentRuntimeBudgetConfig} from '../../../config';
import {analysisDeliveryFingerprint, type AnalysisCompletion, type AnalysisCandidateIdentity, type AnalysisDeliveryContext} from '../../../types/analysisDelivery';
import {
  attachFinalizationContext,
  attachRunDeliveryRecord,
  sourceUseFinalizationFields,
} from '../../analysisFinalizationContext';
import {analysisOptionsSelectSource, createAnalysisTurnIntentResolver, type AnalysisTurnIntent} from '../../analysisTurnIntent';
import {resolveRunTurnPolicy, usesLightweightToolCatalog, type RuntimeTurnPolicy} from '../../runtimeTurnPolicy';
import {conversationTraceAttachedOption, runAllowedTraces, runTraceIdentity} from '../../runtimeTraceAttachment';
import {createRuntimeTurnCloseoutTape, resolveRuntimeTurnBudget} from '../../runtimeTurnCloseout';
import {candidateHasAnswerBody, buildNativeOutputCompletionPrompt} from '../../runtimeConclusionProtocol';
import {createRuntimeAnalysisHistoryReader, renderAnalysisHistoryContext, toAnalysisHistoryTurn,
  type AnalysisHistoryReader} from '../../analysisHistory';
import type {RuntimeToolObserver} from '../../runtimeToolObserver';
import {runIntentTransport, type IntentTransportInput} from '../../intentTransport';
import {runPiIntentTransport} from './piIntentTransport';
import {createPiRunSupplementBinding} from './piRunSupplementBinding';
import {createPiAgentModelCallTracker, piUsageToModelCallUsage} from './piAgentModelCalls';
import {createPiAnswerDraftController} from './piAnswerDraft';
import {addPiOutputLimitToolFeedback, piAssistantMessageHasToolCall, piOutputLimitedToolCalls} from './piAssistantMessage';
import logger from '../../../utils/logger';
import {SILENT_ANSWER_DRAFT, createAnswerDraftStream, createProjectedAnswerDraft} from '../../answerDraftStream';
import {createPiInvestigationAdapter} from './piInvestigationAdapter';
import {prepareInvestigationAcquisition} from '../../investigation/investigationAcquisition';
import {createInvestigationViewSource} from '../../investigation/investigationView';
import {admitDeliveryCall, deliveryCallFailsOpen} from '../../../services/runtimeCallStats';
import {buildComplexityClassifierInput} from '../../../agentv3/queryComplexityContext';
import type {ReadonlyStrategyRegistrySnapshot} from '../../../services/selfEvolution/effectiveRuntimeRegistryContext';
import { pathToFileURL } from 'url';
import type { IOrchestrator } from '../../../agent/core/orchestratorTypes';
import type { AnalysisOptions, AnalysisResult } from '../../../agent/core/orchestratorTypes';
import type { ConversationTurn, StreamingUpdate } from '../../../agent/types';
import { createArchitectureDetector } from '../../../agent/detectors/architectureDetector';
import type { ArchitectureInfo } from '../../../agent/detectors/types';
import { sessionContextManager } from '../../../agent/context/enhancedSessionContext';
import { createSkillExecutor } from '../../../services/skillEngine/skillExecutor';
import { ensureSkillRegistryInitialized, skillRegistry } from '../../../services/skillEngine/skillLoader';
import {resolveEffectiveSkillRegistryForRuntime} from '../../../services/selfEvolution/effectiveRuntimeRegistryProvider';
import {
  commitEvaluationSdkHandoffIfActive,
  recordEvaluationTokenDeltaIfPresent,
} from '../../../services/selfEvolution/evaluationRuntimeHooks';
import type { TraceProcessorService } from '../../../services/traceProcessorService';
import { getExtendedKnowledgeBase } from '../../../services/sqlKnowledgeBase';
import {createRuntimeRunAuthorization, throwIfRunAuthorizationRevoked, type RunAuthorizationCheck} from '../../runAuthorizationFence';
import {inspectCandidateProtocol, buildCandidateProtocolDiagnostic} from '../../../services/canonicalAnalysisResult';
import {
  isSensitiveRagToolName,
  projectToolResultForExternalSurface,
} from '../../../services/rag/toolResultProjectionFilter';
import {finalizeOwnerSourceAwareAnalysisResultWithProjection} from '../../../services/codebase/sourceClaimVerifier';
import {
  createPiAgentCoreSnapshotEngineState,
  projectSessionFieldsForDurableSnapshot,
  type SessionFieldsForSnapshot,
  type SessionStateSnapshot,
} from '../../../agentv3/sessionStateSnapshot';
import {
  createClaudeMcpServer,
  loadLearnedSqlFixPairs,
} from '../../../agentv3/claudeMcpServer';
import {buildSystemPrompt} from '../../../agentv3/claudeSystemPrompt';
import {withEvaluationToolHandoff} from '../../../services/selfEvolution/evaluationInjectionContext';
import { extractFindingsFromText } from '../../../agentv3/claudeFindingExtractor';
import { isAmbiguousFocusTarget, resolveFocusAppTarget } from '../../focusAppTarget';
import { registerFocusAppEvidence } from '../../focusAppEvidence';
import { ArtifactStore } from '../../../agentv3/artifactStore';
import {observeRuntimeInvestigationEvidence, resolveRuntimeEvidenceStore} from '../../runtimeEvidenceContext';
import {activateSceneRuntime, resolveSceneProductScope} from '../../../agent/scene/sceneRuntimeBinding';
import { probeTraceCompleteness } from '../../../agentv3/traceCompletenessProber';
import type {SceneType} from '../../../agentv3/sceneClassifier';
import { DEFAULT_OUTPUT_LANGUAGE, localize, parseOutputLanguage, type OutputLanguage } from '../../../agentv3/outputLanguage';
import { formatToolCallNarration, formatToolResultNarration, issuePrivateToolResultNarrationReceipt, toolResultIsFailure } from '../../../agentv3/toolNarration';
import { budgetTerminationReason, estimateAnalysisConfidence } from '../../../agentv3/analysisTermination';
import { planPhaseUpdatedContent } from '../../../agentv3/planPhaseEvents';
import type {
  AnalysisNote,
  AnalysisPlanV3,
  ClaudeAnalysisContext,
  Hypothesis,
  UncertaintyFlag,
  VerificationIssue,
} from '../../../agentv3/types';
import {
  recordPlanOrPrePlanToolCall,
  resetPrePlanToolCallsForNewRun,
  readToolResultFacts,
} from '../../../agentv3/planToolCallRecorder';
import {assessRuntimeDraft} from '../../runtimeDraftDiagnostics';
import {decodeRuntimeToolResult, runtimeToolReceiptMetadata} from '../../runtimeToolResult';
import type { ClaimVerificationResult } from '../../../types/claimVerification';
import type {
  RuntimeToolConcurrencyPolicy,
  RuntimeToolResult,
  SharedToolSpec,
} from '../../runtimeToolSpec';
import {
  createJsonSchemaFromZodRawShape,
  normalizeRuntimeToolArgs,
  stringifyRuntimeToolResult,
} from '../../runtimeToolSpec';
import type { RuntimeSelection } from '../../runtimeSelection';
import type { RuntimeFactoryInput } from '../../runtimeRegistry';
import { canonicalRuntimeKind, createAnalysisRunSpec, type AnalysisRunSpec } from '../../analysisRunSpec';
import {
  buildRuntimeTracePairComparisonContext,
  buildRuntimeTracePairIdentityContext,
  buildRuntimeMemoryContext,
  detectRunFocusApps,
} from '../../runtimePromptContext';
import { loadPromptTemplate, sceneEffort } from '../../../agentv3/strategyLoader';
import { PI_AGENT_CORE_RUNTIME_KIND } from '../../runtimeKinds';
import { getProductionEngineCapabilities } from '../../runtimeDescriptors';
import {
  buildQuickRunReceipt,
  buildQuickMemoryContextPayload,
  captureSkillDisplayEntities,
  createRuntimeSkillNotesBudget,
  quickStopReasonFromTermination,
  resolveQuickTurnBudget,
  toProtocolHypothesis as toRuntimeProtocolHypothesis,
} from '../../runtimeCommon';
import {
  createRuntimePerformanceRun,
  recordRuntimeModelExecutionPolicy,
  runtimeOutcomeFromError,
  type RuntimePerformanceOutcome,
  type RuntimePerformanceRun,
  type RuntimeModelDispatchPurpose,
} from '../../runtimePerformance';
import {stableStringify} from '../../../utils/stableJson';
import { RuntimeExecutionGuard, type RuntimeExecutionLease } from '../../runtimeExecutionGuard';
import {isRuntimeCandidateAdmitted} from '../../runtimeCandidateAdmission';
import {countCompletedQuickConversationTurns} from '../../quickBudget';
import {architectureForPackage, getLruCacheEntry, restoreArchitectureObservation} from '../../runtimeCache';
import {
  DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
  MODEL_ROW_PAGE_MAX_BYTES,
  type RuntimeTimeoutKind,
  resolveFullRequestTimeoutMs,
} from '../../runtimeLimits';
import type {AgentOptions as InstalledPiAgentOptions} from '@earendil-works/pi-agent-core';
import type {AssistantMessage, ModelThinkingLevel, SystemMessage, Usage} from '@earendil-works/pi-ai';
import {
  createPiAgentCoreProviderRuntime,
  type PiAgentCoreProviderRuntime,
  type PiAgentCoreProviderRuntimeLoader,
} from './piAgentCoreProvider';
import {
  PI_AGENT_CORE_MODEL_JSON_ENV,
  PI_AGENT_CORE_MODEL_UNAVAILABLE_ENV,
  PI_EFFORT_ENV,
  PI_MAX_BUDGET_USD_ENV,
  piModelUnavailableHint,
  readPiAgentCoreModelConfig,
  type PiAgentCoreModelConfig,
} from './piAgentCoreConfig';
import {analysisHasPrivateContext} from '../../../services/security/analysisPrivateContext';
import {createCodeAwareStreamingTextProjection} from '../../../services/security/codeAwareOutputRegistry';
import {resolveDurableLearningPermission} from '../../../services/security/durableLearning';

export {
  createPiAgentCoreProviderRuntime,
  type PiAgentCoreProviderRuntime,
} from './piAgentCoreProvider';
import {runtimeSourceDepth} from '../../../services/codebase/sourceDepthPolicy';
import {parseFlagValue} from '../../../utils/envFlag';
export type {PiAgentCoreModelConfig} from './piAgentCoreConfig';

export type PiAgentCoreRuntimeKind = typeof PI_AGENT_CORE_RUNTIME_KIND;
export { PI_AGENT_CORE_RUNTIME_KIND };

export const PI_AGENT_CORE_MODULE_PATH_ENV = 'SMARTPERFETTO_PI_AGENT_CORE_MODULE_PATH';
export const PI_AGENT_CORE_FAKE_STREAM_ENV = 'SMARTPERFETTO_PI_AGENT_CORE_FAKE_STREAM';
export {PI_AGENT_CORE_MODEL_JSON_ENV};
export const PI_AGENT_CORE_SYSTEM_PROMPT_ENV = 'SMARTPERFETTO_PI_AGENT_CORE_SYSTEM_PROMPT';
export const PI_AGENT_CORE_REQUEST_TIMEOUT_MS_ENV = 'SMARTPERFETTO_PI_AGENT_CORE_REQUEST_TIMEOUT_MS';
export const PI_AGENT_CORE_STREAM_IDLE_TIMEOUT_MS_ENV = 'SMARTPERFETTO_PI_AGENT_CORE_STREAM_IDLE_TIMEOUT_MS';
export const PI_AGENT_CORE_ABORT_JOIN_TIMEOUT_MS_ENV = 'SMARTPERFETTO_PI_AGENT_CORE_ABORT_JOIN_TIMEOUT_MS';

const AGENT_FULL_REQUEST_TIMEOUT_MS_ENV = 'AGENT_FULL_REQUEST_TIMEOUT_MS';
const AGENT_FULL_PER_TURN_MS_ENV = 'AGENT_FULL_PER_TURN_MS';
const AGENT_STREAM_IDLE_TIMEOUT_MS_ENV = 'AGENT_STREAM_IDLE_TIMEOUT_MS';
const PI_AGENT_CORE_DEFAULT_ABORT_JOIN_TIMEOUT_MS = 5_000;

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const PI_AGENT_CORE_PREVIEW_CLAIM_VERIFICATION: ClaimVerificationResult = {
  schemaVersion: 'claim_verifier@1',
  status: 'not_checked',
  policy: 'record_only',
  notCheckedReason: 'pi-agent-core public preview smoke is capability-limited and does not produce evidence-bound SmartPerfetto claims yet',
  passed: false,
  checkedClaimCount: 0,
  unsupportedClaimCount: 0,
  claimResults: [],
  issues: [],
};

type EnvLike = Record<string, string | undefined>;

interface PiAgentCoreAgentState {
  messages?: unknown[];
  tools?: unknown[];
}

interface PiAgentCoreAgent {
  state: PiAgentCoreAgentState;
  subscribe(listener: (event: PiAgentCoreEvent, signal?: AbortSignal) => Promise<void> | void): () => void;
  prompt(input: string): Promise<void>;
  /** Re-runs from the current transcript, whose last message must not be an assistant reply. */
  continue?(): Promise<void>;
  abort(): void;
  reset(): void;
  /** Optional: the installed SDK has these; a module loaded by path may not. */
  steer?(message: unknown): void;
  clearSteeringQueue?(): void;
}

/**
 * Bound to the installed SDK's option names so an upstream rename or removal
 * fails typecheck instead of being silently ignored by the dynamic import.
 */
export type PiAgentCoreAgentOptions = {
  [K in keyof InstalledPiAgentOptions]?: K extends 'streamFn' ? (...args: any[]) => unknown : unknown;
} & {streamFn: (...args: any[]) => unknown};

interface PiAgentCoreModule {
  Agent: new (options: PiAgentCoreAgentOptions) => PiAgentCoreAgent;
}

const importEsmModule = new Function(
  'specifier',
  'return import(specifier);',
) as (specifier: string) => Promise<unknown>;

export type PiAgentCoreModuleLoader = (
  env: EnvLike,
) => Promise<PiAgentCoreModule>;

export type PiAgentCoreEvent =
  | { type: 'agent_start' }
  | { type: 'agent_end'; messages?: unknown[] }
  | { type: 'turn_start' }
  | { type: 'turn_end'; message?: unknown; toolResults?: unknown[] }
  | {
      type: 'message_update';
      assistantMessageEvent?: {
        type?: string;
        text?: string;
        delta?: string;
        contentIndex?: number;
        partial?: unknown;
      };
      message?: unknown;
    }
  | { type: 'message_start'; message?: unknown }
  | { type: 'message_end'; message?: unknown }
  | { type: 'tool_execution_start'; toolName?: string; toolCallId?: string; args?: unknown }
  | { type: 'tool_execution_update'; toolName?: string; toolCallId?: string; args?: unknown; update?: unknown; partialResult?: unknown }
  | { type: 'tool_execution_end'; toolName?: string; toolCallId?: string; result?: unknown; isError?: boolean }
  | { type: string; [key: string]: unknown };

export interface PiAgentCoreTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  executionMode: PiAgentCoreNativeToolExecutionMode;
  concurrency?: RuntimeToolConcurrencyPolicy;
  execute(
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: (update: unknown) => void,
  ): Promise<{
    content: Array<{ type: 'text'; text: string }>;
    details?: unknown;
    isError?: boolean;
    terminate?: boolean;
  }>;
}

export interface PiAgentCoreRuntimeOptions {
  env?: EnvLike;
  moduleLoader?: PiAgentCoreModuleLoader;
  providerRuntimeLoader?: PiAgentCoreProviderRuntimeLoader;
}

/**
 * The run's reasoning level. An Anthropic-compatible gateway keeps the depth
 * the retired Claude engine asked of it: low for a quick budget, otherwise the
 * scene strategy's `effort`, which the strategy registry owns.
 * @internal Exported for tests.
 */
export function piRunThinkingLevel(
  providerRuntime: Pick<PiAgentCoreProviderRuntime, 'thinkingLevel' | 'runThinkingFollowsScene'>,
  quickMode: boolean,
  sceneType: SceneType,
  operatorEffort?: string,
): ModelThinkingLevel {
  if (!providerRuntime.runThinkingFollowsScene) return providerRuntime.thinkingLevel ?? 'off';
  if (quickMode) return 'low';
  const operator = operatorEffort?.trim().toLowerCase();
  const effort = operator === 'low' || operator === 'medium' || operator === 'high' || operator === 'max'
    ? operator : sceneEffort(sceneType);
  return effort === 'low' || effort === 'medium' ? effort : 'high';
}

function piMaxBudgetUsd(raw: string | undefined): number {
  const value = Number(raw ?? 0);
  if (value > 0) return value;
  if (raw?.trim() && value !== 0) logger.warn('PiAgentCoreRuntime', `Ignoring invalid ${PI_MAX_BUDGET_USD_ENV}; no cost cap applies`);
  return 0;
}

/** Below this much remaining context the SDK starves the next request's output, so acquisition stops first. */
const PI_CONTEXT_RESERVE_TOKENS = 16_384;

/**
 * Whether this turn left too little context for another: a run ends through
 * the turn-budget closeout rather than on an empty, output-starved reply.
 * @internal Exported for tests.
 */
export function piContextNearlyFull(message: {usage?: Usage}, contextWindow: number): boolean {
  const usage = piUsageToModelCallUsage(message.usage);
  if (!usage || !(contextWindow > 0)) return false;
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + PI_CONTEXT_RESERVE_TOKENS >= contextWindow;
}

/**
 * Re-sends of a turn that failed transiently, per run; each is a counted provider
 * turn inside the run's budget and deadline. Pi ends the run on an error turn
 * before running any of its tool calls, so the turn re-sends from the same transcript.
 */
const PI_TRANSIENT_TURN_RETRY_BASE_MS = 2_000;
const PI_TRANSIENT_TURN_RETRY_MAX_DELAY_MS = 30_000;
const PI_TRANSIENT_TURN_RETRY_WINDOW_MS = 240_000;

interface PiAnalysisPreparation {
  systemPrompt: string;
  prompt: string;
  tools: PiAgentCoreTool[];
  allowedToolNames: Set<string>;
  quickMode: boolean;
  turnIntent: AnalysisTurnIntent;
  policy: RuntimeTurnPolicy;
  sceneType: SceneType;
  packageName?: string;
  architecture?: ArchitectureInfo;
  sessionContext: ReturnType<typeof sessionContextManager.getOrCreate>;
  previousTurns: ConversationTurn[];
  analysisPlan: { current: AnalysisPlanV3 | null; history: AnalysisPlanV3[] };
  notes: AnalysisNote[];
  hypotheses: Hypothesis[];
  uncertaintyFlags: UncertaintyFlag[];
  analysisRunSpec: AnalysisRunSpec;
  quickMemoryContextCounts?: ReturnType<typeof buildQuickMemoryContextPayload>['counts'];
  sourceUse: ReturnType<typeof createClaudeMcpServer>['sourceUse'];
  artifactStore: ArtifactStore;
}

/** Bind completion before projection, then carry only the returned candidate context. */
function projectPiAnalysisResult(
  result: AnalysisResult,
  sourceUse: PiAnalysisPreparation['sourceUse'] | undefined,
  context: AnalysisDeliveryContext,
) {
  if (!result.conclusion.trim()) {
    result.success = false;
    result.partial = true;
  }
  return finalizeOwnerSourceAwareAnalysisResultWithProjection(result, sourceUse, {
    context,
  });
}

function piEvidenceReadOptions(runId: string, sessionId: string, traceId: string, options: AnalysisOptions) {
  const scope = options.runManifestAttributionSink?.identity.scope;
  return {
    currentRunId: runId,
    ownerKey: piRuntimeFingerprint({runId, sessionId,
      tenantId: options.tenantId ?? scope?.tenantId,
      workspaceId: options.workspaceId ?? scope?.workspaceId,
      userId: options.userId}),
    allowedTraces: runAllowedTraces(runTraceIdentity(traceId, options)),
  };
}

function createPiEvidenceReadView(
  store: ArtifactStore | undefined,
  runId: string,
  sessionId: string,
  traceId: string,
  options: AnalysisOptions,
) {
  if (!store) return undefined;
  return store.createEvidenceReadView(piEvidenceReadOptions(runId, sessionId, traceId, options));
}

function positiveIntegerEnv(env: EnvLike, keys: readonly string[], fallback: number): number {
  for (const key of keys) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return fallback;
}

/** @internal Exported for tests. */
export function resolvePiRuntimeTimeouts(env: EnvLike): {
  requestTimeoutMs: number;
  streamIdleTimeoutMs: number;
  abortJoinTimeoutMs: number;
} {
  const requestCapMs = positiveIntegerEnv(
    env,
    [PI_AGENT_CORE_REQUEST_TIMEOUT_MS_ENV, AGENT_FULL_REQUEST_TIMEOUT_MS_ENV],
    0,
  );
  const fullPerTurnMs = positiveIntegerEnv(env, [AGENT_FULL_PER_TURN_MS_ENV], 0);
  return {
    requestTimeoutMs: fullPerTurnMs > 0
      ? resolveFullRequestTimeoutMs(fullPerTurnMs, resolveAgentRuntimeBudgetConfig(env).maxTurns, requestCapMs || Number.MAX_SAFE_INTEGER)
      : requestCapMs,
    streamIdleTimeoutMs: positiveIntegerEnv(
      env,
      [PI_AGENT_CORE_STREAM_IDLE_TIMEOUT_MS_ENV, AGENT_STREAM_IDLE_TIMEOUT_MS_ENV],
      DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
    ),
    abortJoinTimeoutMs: positiveIntegerEnv(
      env,
      [PI_AGENT_CORE_ABORT_JOIN_TIMEOUT_MS_ENV],
      PI_AGENT_CORE_DEFAULT_ABORT_JOIN_TIMEOUT_MS,
    ),
  };
}

function piRuntimeFingerprint(value: unknown): string {
  return createHash('sha256')
    .update(stableStringify(value))
    .digest('hex');
}

function moduleCacheKey(env: EnvLike): string {
  return piRuntimeFingerprint({
    modulePath: env[PI_AGENT_CORE_MODULE_PATH_ENV]?.trim() || 'default',
  });
}

function providerCacheKey(config: PiAgentCoreModelConfig, env: EnvLike): string {
  return piRuntimeFingerprint({
    config,
    resolvedApiKeyEnv: config.apiKeyEnv
      ? {[config.apiKeyEnv]: env[config.apiKeyEnv]}
      : undefined,
  });
}

function buildPiTimeoutResult(input: {
  sessionId: string;
  startedAt: number;
  timeoutKind: RuntimeTimeoutKind;
  timeoutMs: number;
  cancelled?: boolean;
  reason?: unknown;
}): AnalysisResult {
  const message = input.cancelled ? 'Pi Agent Core analysis cancelled.' : input.timeoutKind === 'stream_idle'
    ? `Pi Agent Core provider stream idle timeout after ${input.timeoutMs}ms.`
    : `Pi Agent Core request timeout after ${input.timeoutMs}ms.`;
  const detail = input.reason instanceof Error
    ? input.reason.message
    : typeof input.reason === 'string' ? input.reason : undefined;
  const terminationMessage = detail && detail !== message ? `${message} ${detail}` : message;
  return {
    sessionId: input.sessionId,
    success: false,
    findings: [],
    hypotheses: [],
    conclusion: terminationMessage,
    confidence: 0,
    rounds: 1,
    totalDurationMs: Date.now() - input.startedAt,
    partial: true,
    terminationReason: 'timeout',
    terminationMessage,
  };
}

class PiProviderIdleTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Pi Agent Core provider stream idle timeout after ${timeoutMs}ms`);
  }
}

class PiSummaryRequestedError extends Error {
  constructor() { super('Summary requested by user'); }
}

function createPiProviderIdleSupervisor(input: {
  sessionId: string;
  timeoutMs: number;
  markTimeout: (kind: RuntimeTimeoutKind, timeoutMs: number) => void;
  abort: () => void;
}): {
  readonly promise: Promise<never>;
  readonly timeoutError: PiProviderIdleTimeoutError | undefined;
  start(): void;
  clear(): void;
  onEvent(event: PiAgentCoreEvent): void;
} {
  let activeTools = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectTimeout: ((error: Error) => void) | undefined;
  let settled = false;
  let timeoutError: PiProviderIdleTimeoutError | undefined;
  const promise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const schedule = () => {
    if (settled) return;
    clearTimer();
    if (activeTools > 0) return;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timer = undefined;
      timeoutError = new PiProviderIdleTimeoutError(input.timeoutMs);
      input.markTimeout('stream_idle', input.timeoutMs);
      // Publish the cause before abort can synchronously settle the SDK prompt.
      rejectTimeout?.(timeoutError);
      input.abort();
    }, input.timeoutMs);
  };
  return {
    promise,
    get timeoutError() { return timeoutError; },
    start: schedule,
    clear: () => {
      settled = true;
      clearTimer();
    },
    onEvent: (event) => {
      if (settled) return;
      if (event.type === 'tool_execution_start') {
        activeTools += 1;
        clearTimer();
        return;
      }
      if (event.type === 'tool_execution_end') {
        activeTools = Math.max(0, activeTools - 1);
        schedule();
        return;
      }
      if (isPiAgentCoreProviderActivityEvent(event)) schedule();
    },
  };
}

export function getPiAgentCoreRuntimeDiagnostics(
  env: EnvLike = process.env,
  runtime: PiAgentCoreRuntimeKind = PI_AGENT_CORE_RUNTIME_KIND,
) {
  const modelJson = env[PI_AGENT_CORE_MODEL_JSON_ENV]?.trim();
  const fakeStream = parseFlagValue(env[PI_AGENT_CORE_FAKE_STREAM_ENV]) === true;
  const modulePath = env[PI_AGENT_CORE_MODULE_PATH_ENV]?.trim();
  const unavailable = modelJson ? undefined : env[PI_AGENT_CORE_MODEL_UNAVAILABLE_ENV]?.trim();
  return {
    configured: Boolean(modelJson || fakeStream),
    runtime,
    // Part of the diagnostics payload contract; the experimental Pi runtime no longer exists.
    experimental: false,
    package: '@earendil-works/pi-agent-core',
    modelConfigured: Boolean(modelJson),
    ...(unavailable ? {modelUnavailableReason: unavailable, configHint: piModelUnavailableHint(unavailable)} : {}),
    fakeStream,
    modulePath: modulePath || undefined,
  };
}

export async function loadPiAgentCoreModule(
  env: EnvLike = process.env,
): Promise<PiAgentCoreModule> {
  const explicitModulePath = env[PI_AGENT_CORE_MODULE_PATH_ENV]?.trim();
  if (explicitModulePath) {
    return importEsmModule(pathToFileURL(explicitModulePath).href) as Promise<PiAgentCoreModule>;
  }

  const packageName = '@earendil-works/pi-agent-core';
  return importEsmModule(packageName) as Promise<PiAgentCoreModule>;
}

export const PI_FINAL_REPORT_CORRECTION_SECTION = 'smartperfetto-final-report-correction';

/** A later transcript system message that sets (or, with null, removes) one named prompt section. */
export function piSystemSectionMessage(name: string, text: string | null): SystemMessage {
  return {role: 'system', content: '', sections: {[name]: text}, timestamp: Date.now()};
}

function extractAssistantText(message: unknown): string {
  const content = (message as { content?: unknown[] } | undefined)?.content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    const block = part as { type?: string; text?: string; thinking?: string };
    if (block.type === 'text' && typeof block.text === 'string') return block.text;
    return '';
  }).filter(Boolean).join('\n');
}

/** Transport whitespace normalization only; prose never selects or deletes an answer. */
export function sanitizePiAgentCoreConclusionText(text: string): string {
  return text.trim();
}

/** The latest assistant in the caller's current-attempt slice owns the answer. */
export function selectAssistantConclusion(messages: unknown[] | undefined): string {
  return extractAssistantText(latestAssistantMessage(messages)).trim();
}

/** The acquisition budgets a run can exhaust; each is a distinct, separately actionable stop. */
type PiBudgetStop = Extract<NonNullable<AnalysisCompletion['reason']>, 'turn_limit' | 'context_limit' | 'budget_limit' | 'user_requested'>;

export function buildPiAnalysisCompletion(input: {
  assistant?: Record<string, unknown>;
  candidate: AnalysisCandidateIdentity;
  runtimeKind: PiAgentCoreRuntimeKind;
  /** Which acquisition budget ended the run before a finished answer. */
  budgetStop?: PiBudgetStop;
}): AnalysisCompletion {
  const stop = typeof input.assistant?.stopReason === 'string' ? input.assistant.stopReason : undefined;
  const failed = stop === 'error' || Boolean(input.assistant?.errorMessage);
  const toolCall = piAssistantMessageHasToolCall(input.assistant);
  return {
    ...input.candidate,
    schemaVersion: 1,
    runtimeKind: canonicalRuntimeKind(input.runtimeKind),
    status: input.budgetStop ? 'incomplete'
      : stop === 'aborted' ? 'cancelled' : failed ? 'failed'
      : stop === 'length' ? 'incomplete'
      : stop === 'stop' && !toolCall && input.assistant?.deferred === undefined ? 'completed' : 'unknown',
    ...(input.budgetStop ? {reason: input.budgetStop}
      : stop === 'aborted' ? {reason: 'cancelled' as const}
      : failed ? {reason: 'provider_error' as const}
      : stop === 'length' ? {reason: 'output_limit' as const} : {}),
    ...(stop ? {sdkFinishReason: stop} : {}),
  };
}

function latestAssistantMessage(messages: unknown[] | undefined): Record<string, unknown> | undefined {
  const reversed = [...(messages ?? [])].reverse();
  return reversed.find(message => (message as { role?: string }).role === 'assistant') as
    | Record<string, unknown>
    | undefined;
}

function loadPiFinalReportCorrectionSystemPrompt(outputLanguage: OutputLanguage): string {
  const templateName = outputLanguage === 'en'
    ? 'prompt-final-report-correction-system-en'
    : 'prompt-final-report-correction-system-zh';
  const template = loadPromptTemplate(templateName);
  if (!template) {
    throw new Error(`Missing Pi final-report correction system prompt template: ${templateName}`);
  }
  return template;
}

function summarizePiToolResult(result: unknown): string {
  const content = (result as { content?: Array<{ text?: unknown }> } | undefined)?.content;
  const text = Array.isArray(content)
    ? content.map(block => typeof block.text === 'string' ? block.text : '').filter(Boolean).join('\n')
    : typeof result === 'string'
      ? result
      : JSON.stringify(result);
  if (!text) return '';
  return text.length > 1200 ? `${text.slice(0, 1200)}...` : text;
}

function extractPiAssistantErrorMessage(message: unknown): string | undefined {
  const assistant = message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
  if (!assistant || assistant.role !== 'assistant') return undefined;
  const errorMessage = typeof assistant.errorMessage === 'string' && assistant.errorMessage.trim()
    ? assistant.errorMessage.trim()
    : undefined;
  const stopReason = typeof assistant.stopReason === 'string' ? assistant.stopReason : undefined;
  if (stopReason !== 'error' && stopReason !== 'aborted' && !errorMessage) return undefined;
  return errorMessage || `Pi Agent Core assistant stopped with ${stopReason || 'an execution error'}.`;
}

function hasPiAssistantMessageText(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasPiAssistantMessageText);
  const record = value as Record<string, unknown>;
  if (record.type === 'text' && typeof record.text === 'string' && record.text.trim().length > 0) {
    return true;
  }
  if (record.type === 'thinking' && typeof record.thinking === 'string' && record.thinking.trim().length > 0) {
    return true;
  }
  return hasPiAssistantMessageText(record.content);
}

function hasNonBlankPiEventText(event: Record<string, unknown>): boolean {
  return (typeof event.delta === 'string' && event.delta.trim().length > 0) ||
    (typeof event.text === 'string' && event.text.trim().length > 0) ||
    (typeof event.thinking === 'string' && event.thinking.trim().length > 0);
}

const PI_ASSISTANT_ACTIVITY_EVENT_TYPES = new Set([
  'start',
  'text_start',
  'text_delta',
  'text_end',
  'thinking_start',
  'thinking_delta',
  'thinking_end',
  'toolcall_start',
  'toolcall_delta',
  'toolcall_end',
  'done',
  'error',
]);

const PI_ASSISTANT_DELTA_ACTIVITY_EVENT_TYPES = new Set([
  'text_delta',
  'thinking_delta',
  'toolcall_delta',
]);

const PI_ASSISTANT_VISIBLE_OUTPUT_EVENT_TYPES = new Set([
  'text_delta',
  'thinking_delta',
]);

export function isPiAgentCoreProviderActivityEvent(event: PiAgentCoreEvent): boolean {
  if (event.type !== 'message_update') return false;
  const assistantEvent = event.assistantMessageEvent;
  if (!assistantEvent || typeof assistantEvent !== 'object') return false;
  const assistantRecord = assistantEvent as Record<string, unknown>;
  const eventType = typeof assistantRecord.type === 'string' ? assistantRecord.type : undefined;
  if (!eventType) {
    return typeof assistantRecord.text === 'string' && assistantRecord.text.trim().length > 0;
  }
  if (!PI_ASSISTANT_ACTIVITY_EVENT_TYPES.has(eventType)) return false;
  return PI_ASSISTANT_DELTA_ACTIVITY_EVENT_TYPES.has(eventType)
    ? hasNonBlankPiEventText(assistantRecord)
    : true;
}

export function isPiAgentCoreVisibleOutputEvent(event: PiAgentCoreEvent): boolean {
  if (event.type === 'message_update') {
    const assistantEvent = event.assistantMessageEvent;
    if (!assistantEvent || typeof assistantEvent !== 'object') return false;
    const assistantRecord = assistantEvent as Record<string, unknown>;
    const eventType = typeof assistantRecord.type === 'string' ? assistantRecord.type : undefined;
    if (!eventType) {
      return typeof assistantRecord.text === 'string' && assistantRecord.text.trim().length > 0;
    }
    return PI_ASSISTANT_VISIBLE_OUTPUT_EVENT_TYPES.has(eventType) &&
      hasNonBlankPiEventText(assistantRecord);
  }
  if (event.type === 'agent_end' && Array.isArray(event.messages)) {
    return event.messages.some(message => (
      (message as {role?: unknown} | undefined)?.role === 'assistant' &&
      hasPiAssistantMessageText(message)
    ));
  }
  return false;
}

export function isPiAgentCoreProviderOutputEvent(event: PiAgentCoreEvent): boolean {
  return isPiAgentCoreVisibleOutputEvent(event);
}

export function projectPiAgentCoreEventToStreamingUpdate(
  event: PiAgentCoreEvent,
  timestamp = Date.now(),
  outputLanguage: OutputLanguage = DEFAULT_OUTPUT_LANGUAGE,
): StreamingUpdate | undefined {
  switch (event.type) {
    case 'agent_start':
      return { type: 'progress', content: 'Pi agent-core run started', timestamp };
    case 'turn_start':
      return { type: 'progress', content: 'Pi agent-core turn started', timestamp };
    case 'message_update':
      // Pi agent-core providers can stream cumulative assistant partials,
      // tool-call JSON, SQL args, and reasoning deltas through message_update.
      // The final report is read from agent state after completion; the live
      // draft takes only text deltas, through `createPiAnswerDraftController`.
      return undefined;
    case 'message_end':
    case 'turn_end': {
      const errorMessage = extractPiAssistantErrorMessage(event.message);
      const rejectedCount = event.type === 'turn_end' ? piOutputLimitedToolCalls(event.message).length : 0;
      if (!errorMessage && rejectedCount > 0) {
        return {type: 'progress', content: {phase: 'tool_output_limit',
          message: localize(outputLanguage,
            `本响应 ${rejectedCount} 个工具调用未执行（触及输出 token 上限）。`,
            `${rejectedCount} tool calls in this response were not executed (output token limit).`)}, timestamp};
      }
      return errorMessage
        ? {
            type: 'error',
            content: {
              module: 'pi-agent-core',
              message: errorMessage,
            },
            timestamp,
          }
        : undefined;
    }
    case 'tool_execution_start': {
      const startToolName = typeof event.toolName === 'string' ? event.toolName : 'unknown';
      return {
        type: 'agent_task_dispatched',
        content: {
          taskId: event.toolCallId || 'unknown',
          toolName: startToolName,
          args: event.args,
          // Same shared narrator the Claude and OpenAI paths use, so the
          // timeline reads identically across runtimes.
          message: formatToolCallNarration(startToolName, event.args, outputLanguage),
        },
        timestamp,
      };
    }
    case 'tool_execution_update': {
      const toolName = typeof event.toolName === 'string' ? event.toolName : 'unknown';
      const rawUpdate = event.partialResult ?? event.update;
      const update = isSensitiveRagToolName(toolName)
        ? projectToolResultForExternalSurface(toolName, rawUpdate)
        : rawUpdate;
      return {
        type: 'progress',
        content: {
          module: 'pi-agent-core',
          tool: event.toolName,
          toolCallId: event.toolCallId,
          update,
        },
        timestamp,
      };
    }
    case 'tool_execution_end': {
      const toolName = typeof event.toolName === 'string' ? event.toolName : 'unknown';
      // Failure comes from the raw result: projection can replace a sensitive
      // tool's payload with a rejection envelope that carries no success field.
      const resultIsFailure = toolResultIsFailure({
        toolName,
        result: event.result,
        isError: event.isError === true,
      });
      const projected = projectToolResultForExternalSurface(toolName, event.result);
      const privateToolResultReceipt = issuePrivateToolResultNarrationReceipt({
        toolName, result: projected, isError: resultIsFailure,
      });
      const result = summarizePiToolResult(projected);
      // Narrate the projected object; `result` is byte-truncated for transport.
      const resultNarration = formatToolResultNarration({
        toolName,
        result: projected,
        ownerResult: event.result,
        isError: resultIsFailure,
        language: outputLanguage,
      });
      return event.isError
        ? {
            type: 'agent_response',
            content: {
              taskId: event.toolCallId || 'unknown',
              toolName,
              toolCallId: event.toolCallId,
              result,
              resultNarration,
              ...(privateToolResultReceipt ? {privateToolResultReceipt} : {}),
              isError: true,
              recoverable: true,
            },
            timestamp,
          }
        : {
            type: 'agent_response',
            content: {
              taskId: event.toolCallId || 'unknown',
              toolName,
              result,
              resultNarration,
              ...(privateToolResultReceipt ? {privateToolResultReceipt} : {}),
              isError: resultIsFailure,
            },
            timestamp,
          };
    }
    case 'agent_end':
      return { type: 'progress', content: 'Pi agent-core run ended', timestamp };
    default:
      return undefined;
  }
}

/** Keep the producer JSON as JSON, instead of embedding it in an escaped MCP text string. */
function piToolResultText(result: RuntimeToolResult): string {
  const body = result.structuredContent;
  const block = result.content.length === 1 ? result.content[0] : undefined;
  if (!body || block?.type !== 'text' || typeof block.text !== 'string') return stringifyRuntimeToolResult(result);
  // These names belong to the transport projection. Keep the original wrapper
  // if flattening would replace a producer-owned field with transport metadata.
  if (['_meta', 'toolGuidance', 'isError'].some(key => Object.prototype.hasOwnProperty.call(body, key))) {
    return stringifyRuntimeToolResult(result);
  }
  const json = JSON.stringify(body);
  const offset = block.text.indexOf(json);
  if (offset < 0) return stringifyRuntimeToolResult(result);
  const before = block.text.slice(0, offset);
  const after = block.text.slice(offset + json.length);
  return JSON.stringify({...body,
    _meta: runtimeToolReceiptMetadata(readToolResultFacts(result)),
    ...(result.isError === true ? {isError: true} : {}),
    ...(before || after ? {toolGuidance: {before, after}} : {}),
  });
}

/**
 * A text prefix can cut the id-to-step map in half. Preserve every artifact
 * locator before spending space on first-row previews; backing data is unchanged.
 */
function piArtifactCatalogText(text: string): string | undefined {
  let body: Record<string, unknown>;
  try {body = JSON.parse(text);} catch {return undefined;}
  if (!body || !Array.isArray(body.artifacts) || !body.artifacts.every(artifact => artifact
    && typeof artifact === 'object' && !Array.isArray(artifact)
    && typeof artifact.id === 'string' && typeof artifact.rowCount === 'number')) return undefined;
  const artifacts = (body.artifacts as Array<Record<string, unknown>>).map(artifact => {
    const {preview, ...locator} = artifact;
    if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return locator;
    const kept = Object.fromEntries(Object.entries(preview).filter(([, value]) =>
      value === null || typeof value === 'number' || typeof value === 'boolean'
      || typeof value === 'string' && Buffer.byteLength(value) <= 160));
    const omitted = Object.keys(preview).filter(key => !Object.prototype.hasOwnProperty.call(kept, key));
    return {...locator, preview: kept, ...(omitted.length ? {previewOmittedColumns: omitted} : {})};
  });
  const project = (items: typeof artifacts) => JSON.stringify({...body, artifacts: items,
    inlinePreviewsReduced: true,
    inlinePreviewHint: 'Artifact locators are preserved. Omitted preview columns are not absent; '
      + 'fetch only the required artifact summary or targeted rows. Backing evidence is unchanged.',
  });
  const withScalars = project(artifacts);
  if (Buffer.byteLength(withScalars) <= MODEL_ROW_PAGE_MAX_BYTES) return withScalars;
  const catalogOnly = project(artifacts.map(({preview: _preview, ...locator}) => ({...locator, previewOmitted: true})));
  return Buffer.byteLength(catalogOnly) <= MODEL_ROW_PAGE_MAX_BYTES ? catalogOnly : undefined;
}

/** A registry prefix can hide whole Skills; prioritize ids, types and scope over descriptive metadata. */
function piSkillCatalogText(result: RuntimeToolResult): string | undefined {
  const block = result.content.length === 1 ? result.content[0] : undefined;
  if (result.isError === true || block?.type !== 'text' || typeof block.text !== 'string') return undefined;
  let skills: unknown;
  try {skills = JSON.parse(block.text);} catch {return undefined;}
  if (!Array.isArray(skills) || !skills.every(skill => skill && typeof skill === 'object'
    && !Array.isArray(skill) && typeof skill.id === 'string')) return undefined;
  const metadata = (skills as Array<Record<string, unknown>>)
    .map(({description: _description, keywords: _keywords, displayName: _displayName,
      origin: _origin, localizationStatus: _localizationStatus, ...entry}) => entry);
  const catalog = {
    matched: skills.length, skills: metadata, catalogMetadataReduced: true,
    omittedFields: ['description', 'keywords', 'displayName', 'origin', 'localizationStatus'],
    hint: 'Every matched Skill id, type and scope declaration is retained. Descriptive metadata was omitted; '
      + 'call list_skills with a narrower category for full metadata. No Skill has been executed.',
  };
  const text = stringifyRuntimeToolResult({...result,
    content: [{...block, text: JSON.stringify(catalog)}],
  });
  return Buffer.byteLength(text) <= MODEL_ROW_PAGE_MAX_BYTES ? text : undefined;
}

function stringifyPiToolResult(toolName: string, result: RuntimeToolResult): Array<{ type: 'text'; text: string }> {
  const text = piToolResultText(result);
  const originalBytes = Buffer.byteLength(text);
  if (originalBytes <= MODEL_ROW_PAGE_MAX_BYTES) return [{type: 'text', text}];
  const catalog = toolName === 'invoke_skill' ? piArtifactCatalogText(text)
    : toolName === 'list_skills' ? piSkillCatalogText(result) : undefined;
  if (catalog) return [{type: 'text', text: catalog}];

  const body = decodeRuntimeToolResult(result).body;
  const artifactIds = [...new Set([
    toolName === 'fetch_artifact' ? body?.id : undefined, body?.artifactId, body?.diagnosticsArtifactId,
    ...(Array.isArray(body?.artifacts) ? body.artifacts.map(item => item?.id) : []),
    ...(Array.isArray(body?.synthesizeArtifacts) ? body.synthesizeArtifacts.map(item => item?.artifactId) : []),
  ].filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const facts = readToolResultFacts(result);
  // Scope/provenance can exceed the budget even after every preview was
  // removed. Keep the mapping that lets the model fetch the right evidence.
  const artifactSteps = toolName === 'invoke_skill' && Array.isArray(body?.artifacts)
    ? body.artifacts.flatMap(artifact => typeof artifact?.id === 'string' && typeof artifact.stepId === 'string'
      ? [{id: artifact.id, stepId: artifact.stepId}] : []) : [];
  const metadata = {...facts, ...(artifactIds.length ? {artifactIds} : {})};
  const namedMetadata = artifactSteps.length ? {...metadata, artifactSteps} : metadata;
  // Never shorten an identity into a different one. The original result remains
  // in details; exceptionally large metadata is explicitly unavailable here.
  const boundedMetadata = Buffer.byteLength(JSON.stringify(namedMetadata)) <= MODEL_ROW_PAGE_MAX_BYTES / 2 ? namedMetadata
    : Buffer.byteLength(JSON.stringify(metadata)) <= MODEL_ROW_PAGE_MAX_BYTES / 2 ? metadata
      : {success: facts.success, metadataOmitted: true, artifactCount: artifactIds.length};
  const projection = {
    ...boundedMetadata,
    ...(result.isError === true ? {isError: true} : {}),
    truncated: true,
    originalBytes,
    hint: (toolName === 'list_skills' ? 'Call list_skills with a narrower category for an incomplete Skill catalog. ' : '')
      + 'Incomplete text preview, not complete data or independently citable evidence. '
      + 'Use fetch_artifact with smaller offset/limit pages when available. If a fetched page was cut, '
      + 'retry its current offset with a smaller limit; do not skip to its original nextOffset. '
      + 'A single oversized row requires a narrower query or less cell content. Omitted data is not absent.',
    preview: '',
  };
  // Measure the serialized envelope too: quotes/control characters can expand
  // the preview, and a character limit would undercount CJK and emoji bytes.
  const prefix = Buffer.from(text).subarray(0, MODEL_ROW_PAGE_MAX_BYTES);
  const preview = (bytes: number) => prefix.subarray(0, bytes).toString('utf8').replace(/\uFFFD$/u, '');
  let low = 0;
  let high = prefix.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    projection.preview = preview(mid);
    if (Buffer.byteLength(JSON.stringify(projection)) <= MODEL_ROW_PAGE_MAX_BYTES) low = mid;
    else high = mid - 1;
  }
  projection.preview = preview(low);
  return [{type: 'text', text: JSON.stringify(projection)}];
}

export type PiAgentCoreNativeToolExecutionMode = 'sequential' | 'parallel';

export function resolvePiAgentCoreNativeToolExecutionMode(input: {
  quickMode: boolean;
  tools: readonly {concurrency?: RuntimeToolConcurrencyPolicy}[];
  env?: Record<string, string | undefined>;
}): PiAgentCoreNativeToolExecutionMode {
  if (
    !isRuntimeCandidateAdmitted('task7', input.env)
    || input.tools.length === 0
  ) return 'sequential';
  return 'parallel';
}

function createPiAbortPromise(signal: AbortSignal): {promise: Promise<never>; clear(): void} {
  if (signal.aborted) {
    return {
      promise: Promise.reject(signal.reason instanceof Error
        ? signal.reason
        : new Error(signal.reason ? String(signal.reason) : 'Pi Agent Core execution aborted')),
      clear: () => undefined,
    };
  }
  let onAbort: (() => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason instanceof Error
      ? signal.reason
      : new Error(signal.reason ? String(signal.reason) : 'Pi Agent Core execution aborted'));
    signal.addEventListener('abort', onAbort, {once: true});
  });
  return {
    promise,
    clear: () => {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    },
  };
}

async function joinPiPromptCleanup(
  promptPromise: Promise<unknown>,
  abortJoinTimeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = promptPromise.then(() => true, () => true);
  const bounded = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), abortJoinTimeoutMs);
  });
  try {
    return await Promise.race([cleanup, bounded]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runPiProviderPromptWithSupervision(input: {
  agent: PiAgentCoreAgent;
  prompt: string;
  /** Re-send from the transcript instead of adding the prompt again. */
  resume?: boolean;
  providerIdle: ReturnType<typeof createPiProviderIdleSupervisor>;
  executionLease: RuntimeExecutionLease;
  workSignal?: AbortSignal;
  summarySignal?: AbortSignal;
  abortJoinTimeoutMs: number;
}): Promise<void> {
  input.providerIdle.start();
  const promptPromise = input.resume ? input.agent.continue!() : input.agent.prompt(input.prompt);
  const workSignal = input.workSignal ?? input.executionLease.signal;
  const abort = createPiAbortPromise(workSignal);
  const summary = input.summarySignal ? createPiAbortPromise(input.summarySignal) : undefined;
  void abort.promise.catch(() => undefined);
  void summary?.promise.catch(() => undefined);
  try {
    await Promise.race([promptPromise, input.providerIdle.promise, abort.promise, ...(summary ? [summary.promise] : [])]);
    if (input.providerIdle.timeoutError) throw input.providerIdle.timeoutError;
  } catch (error) {
    input.agent.abort();
    input.providerIdle.clear();
    if ((error instanceof PiProviderIdleTimeoutError || error instanceof PiSummaryRequestedError) && !workSignal.aborted) {
      const cleanedUp = await joinPiPromptCleanup(promptPromise, input.abortJoinTimeoutMs);
      // Never overlap a retry/successor with a provider that ignored abort.
      if (!cleanedUp) input.executionLease.abort(error);
    }
    if (workSignal.aborted) {
      await promptPromise.catch(() => undefined);
    }
    throw error;
  } finally {
    input.providerIdle.clear();
    abort.clear();
    summary?.clear();
  }
}

interface PiRunWorkControl {
  readonly signal: AbortSignal;
  readonly summarySignal: AbortSignal;
  closeSummaryWindow(): void;
  assertActive(): void;
  setAgent(agent: PiAgentCoreAgent): void;
  checkpoint(factory: () => AnalysisResult): void;
}

function normalizePlanExpectedTools(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map(item => typeof item === 'string' ? item.trim() : item)
    .filter(item => typeof item !== 'string' || item.length > 0);
  return items.length > 0 ? items : undefined;
}

export function repairPiAgentCoreSubmitPlanArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(args.phases)) return args;

  const rootGoal = typeof args.goal === 'string' ? args.goal.trim() : undefined;
  const rootExpectedTools = normalizePlanExpectedTools(args.expectedTools);
  const phases = args.phases.map((phase, index) => {
    const source = phase && typeof phase === 'object' && !Array.isArray(phase)
      ? phase as Record<string, unknown>
      : {};
    const id = typeof source.id === 'string' && source.id.trim()
      ? source.id.trim()
      : `p${index + 1}`;
    const goal = typeof source.goal === 'string' && source.goal.trim()
      ? source.goal.trim()
      : rootGoal;
    const name = typeof source.name === 'string' && source.name.trim()
      ? source.name.trim()
      : id;

    return {
      ...source,
      id,
      name,
      goal: goal || name,
      // Preserve structured/invalid entries for the shared plan validator;
      // filtering to strings would silently erase skill-scoped obligations.
      expectedTools: normalizePlanExpectedTools(source.expectedTools) ?? rootExpectedTools ?? [],
      ...(source.expectedCalls !== undefined || args.expectedCalls !== undefined
        ? { expectedCalls: source.expectedCalls ?? args.expectedCalls }
        : {}),
    };
  });
  const repaired: Record<string, unknown> = {
    phases,
    successCriteria: typeof args.successCriteria === 'string' && args.successCriteria.trim()
      ? args.successCriteria.trim()
      : rootGoal || 'analysis_complete',
  };
  if (args.waivers !== undefined) {
    repaired.waivers = args.waivers;
  }

  return repaired;
}

export function createPiAgentCoreToolFromSharedSpec(
  spec: SharedToolSpec,
  options: {
    allowedToolNames: ReadonlySet<string>;
    runtimeKind?: PiAgentCoreRuntimeKind;
    analysisPlan?: { current: AnalysisPlanV3 | null };
    onPhaseAutoCompleted?: (phase: AnalysisPlanV3['phases'][number]) => void;
    extra?: unknown;
  },
): PiAgentCoreTool {
  if (!options.allowedToolNames.has(spec.name)) {
    throw new Error(`Pi agent-core tool is not allowed in this request: ${spec.name}`);
  }

  return {
    name: spec.name,
    label: spec.summary || spec.name,
    description: spec.description,
    parameters: createJsonSchemaFromZodRawShape(spec.inputSchema),
    executionMode: spec.concurrency?.mode === 'commutative_read' ? 'parallel' : 'sequential',
    ...(spec.concurrency ? {concurrency: spec.concurrency} : {}),
    execute: async (toolCallId, params, signal, onUpdate) => withEvaluationToolHandoff(async handoff => {
      if (signal?.aborted) {
        return {
          content: [{ type: 'text', text: 'Tool execution aborted before start.' }],
          isError: true,
        };
      }
      onUpdate?.({ type: 'smartperfetto_tool_started', toolCallId, toolName: spec.name });
      const normalizedArgs = normalizeRuntimeToolArgs(params, spec.inputSchema) as Record<string, unknown>;
      const toolArgs = spec.name === 'submit_plan'
        ? repairPiAgentCoreSubmitPlanArgs(normalizedArgs)
        : normalizedArgs;
      const result = await spec.handler(toolArgs, {
        runtime: options.runtimeKind ?? PI_AGENT_CORE_RUNTIME_KIND,
        toolCallId,
        signal,
        ...(options.extra && typeof options.extra === 'object' ? options.extra : {}),
      });
      if (signal?.aborted) {
        return {
          content: [{ type: 'text', text: 'Tool execution aborted after handler completion.' }],
          isError: true,
        };
      }
      recordPlanOrPrePlanToolCall(options.analysisPlan, {
        toolName: spec.name,
        toolCallId,
        onPhaseAutoCompleted: options.onPhaseAutoCompleted,
        input: toolArgs,
        // Read before truncation: planPhaseId and success sit after the body.
        resultFacts: readToolResultFacts(result),
        resultText: summarizePiToolResult(
          projectToolResultForExternalSurface(spec.name, result),
        ),
      });
      onUpdate?.({ type: 'smartperfetto_tool_finished', toolCallId, toolName: spec.name });
      const content = stringifyPiToolResult(spec.name, result);
      handoff.commit(content.map(block => block.text));
      return {
        content,
        details: result,
        ...(result.isError === true ? { isError: true } : {}),
      };
    }),
  };
}

function createFakePiStream(finalText: string) {
  return async (model: Record<string, unknown>) => {
    const timestamp = Date.now();
    const finalMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: finalText }],
      api: String(model.api ?? 'smartperfetto-fake'),
      provider: String(model.provider ?? 'smartperfetto'),
      model: String(model.id ?? model.name ?? 'experimental-pi-agent-core-fake'),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp,
    };
    const events = [
      { type: 'start', partial: { ...finalMessage, content: [] } },
      { type: 'text_start', contentIndex: 0, partial: { ...finalMessage, content: [] } },
      { type: 'text_delta', contentIndex: 0, partial: finalMessage, delta: finalText },
      { type: 'text_end', contentIndex: 0, partial: finalMessage, content: finalText },
      { type: 'done', reason: 'stop', message: finalMessage },
    ];
    return {
      async *[Symbol.asyncIterator]() {
        for (const event of events) {
          await new Promise(resolve => setTimeout(resolve, 50));
          yield event;
        }
      },
      result: async () => finalMessage,
    };
  };
}

function resolvePiAgentCoreModel(env: EnvLike, fakeStream: boolean): PiAgentCoreModelConfig {
  const configured = readPiAgentCoreModelConfig(env);
  if (configured) return configured;
  if (fakeStream) {
    return {
      model: {
        id: 'experimental-pi-agent-core-fake',
        name: 'experimental-pi-agent-core-fake',
        api: 'smartperfetto-fake',
        provider: 'smartperfetto',
        baseUrl: '',
        reasoning: false,
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 0,
        maxTokens: 0,
      },
    };
  }
  const unavailable = env[PI_AGENT_CORE_MODEL_UNAVAILABLE_ENV]?.trim();
  if (unavailable) throw new Error(piModelUnavailableHint(unavailable));
  throw new Error(
    'Pi Agent Core has no model: configure a provider (its endpoint, API key and model) or set ' +
    `${PI_AGENT_CORE_MODEL_JSON_ENV}; ${PI_AGENT_CORE_FAKE_STREAM_ENV}=1 runs a local smoke only.`,
  );
}


export class PiAgentCoreRuntime extends EventEmitter implements IOrchestrator {
  private readonly env: EnvLike;
  private readonly moduleLoader: PiAgentCoreModuleLoader;
  private readonly providerRuntimeLoader: PiAgentCoreProviderRuntimeLoader;
  private readonly moduleRuntimeCache = new Map<string, ReturnType<PiAgentCoreModuleLoader>>();
  private readonly providerRuntimeCache = new Map<string, ReturnType<PiAgentCoreProviderRuntimeLoader>>();
  private readonly activeAgents = new Map<string, PiAgentCoreAgent>();
  private readonly summaryRequests = new Map<string, {runId: string; controller: AbortController; accepting: boolean; signal: AbortSignal}>();
  private readonly artifactStores = new Map<string, ArtifactStore>();
  private readonly sessionNotes = new Map<string, AnalysisNote[]>();
  private readonly sessionPlans = new Map<string, { current: AnalysisPlanV3 | null; history: AnalysisPlanV3[] }>();
  private readonly sessionHypotheses = new Map<string, Hypothesis[]>();
  private readonly sessionUncertaintyFlags = new Map<string, UncertaintyFlag[]>();
  private readonly architectureCache = new Map<string, ArchitectureInfo>();
  private readonly executionGuard = new RuntimeExecutionGuard();

  constructor(
    private readonly traceProcessorService: TraceProcessorService,
    private readonly selection: RuntimeSelection<PiAgentCoreRuntimeKind>,
    options: PiAgentCoreRuntimeOptions = {},
  ) {
    super();
    this.env = {...(options.env ?? process.env)};
    this.moduleLoader = options.moduleLoader ?? loadPiAgentCoreModule;
    this.providerRuntimeLoader = options.providerRuntimeLoader ?? createPiAgentCoreProviderRuntime;
  }

  async analyze(
    query: string,
    sessionId: string,
    traceId: string,
    options: AnalysisOptions = {},
  ): Promise<AnalysisResult> {
    return withMemoryConsumption(options, async () => {
      const result = await this.analyzeWithMemory(query, sessionId, traceId, options);
      assertMemoryConsumptionCurrent();
      return bindMemoryResult(result);
    });
  }

  private async analyzeWithMemory(
    query: string,
    sessionId: string,
    traceId: string,
    options: AnalysisOptions = {},
  ): Promise<AnalysisResult> {
    options = {
      ...options,
      analysisMode: options.analysisMode ?? 'auto',
    };
    const executionLease = this.executionGuard.begin({
      runtime: PI_AGENT_CORE_RUNTIME_KIND,
      sessionId,
      referenceTraceId: options.referenceTraceId,
      runId: options.runId ?? options.runManifestAttributionSink?.identity.runId ?? randomUUID(),
    });
    let admission: ReturnType<typeof ensureRuntimeAdmission<AnalysisOptions>>;
    try {
      admission = ensureRuntimeAdmission(options, {runId: executionLease.key.runId!, sessionId,
        admittedAt: Date.now(), ownerSignal: executionLease.signal, assertCurrent: () => executionLease.throwIfAborted()});
      options = admission.options;
    } catch (error) {executionLease.settle(); throw error;}
    const startedAt = admission.admission.facts.admittedAt;
    const runtimePerformance = createRuntimePerformanceRun(
      options.runManifestAttributionSink,
    );
    const timeouts = resolvePiRuntimeTimeouts(this.env);
    let runtimePerformanceOutcome: RuntimePerformanceOutcome = 'ok';
    let result: AnalysisResult | undefined;
    let analysis: Promise<AnalysisResult> | undefined;
    let sourceUse: PiAnalysisPreparation['sourceUse'] | undefined;
    let turnIntent: AnalysisTurnIntent | undefined;
    let strategyRegistry: ReadonlyStrategyRegistrySnapshot | undefined;
    let currentArtifactStore: ArtifactStore | undefined;
    let requestTimeoutMs = timeouts.requestTimeoutMs;
    let deferLeaseSettleToAnalysisCleanup = false;
    let leaseSettled = false;
    let timedOut: {kind: RuntimeTimeoutKind; timeoutMs: number} | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    const workController = new AbortController();
    const workSignal = AbortSignal.any([executionLease.signal, workController.signal]);
    const summaryRequest = {runId: executionLease.key.runId!, controller: new AbortController(),
      accepting: true, signal: workSignal};
    this.summaryRequests.set(sessionId, summaryRequest);
    let runAgent: PiAgentCoreAgent | undefined;
    let acceptedCheckpoint: (() => AnalysisResult) | undefined;
    const getRunDeadlineMs = () => Math.min(requestTimeoutMs > 0 ? startedAt + requestTimeoutMs : Number.MAX_SAFE_INTEGER,
      admission.admission.task?.facts.hardDeadlineAt ?? Number.POSITIVE_INFINITY);
    const settleLease = () => {
      if (leaseSettled) return;
      leaseSettled = true;
      executionLease.settle();
    };
    const markTimeout = (kind: RuntimeTimeoutKind, timeoutMs: number) => {
      timedOut ??= {kind, timeoutMs};
    };
    let rejectRequestTimeout: (reason: Error) => void = () => undefined;
    const requestTimeout = new Promise<never>((_, reject) => { rejectRequestTimeout = reject; });
    const expireRequest = () => {
      if (workController.signal.aborted || executionLease.signal.aborted) return;
      const remaining = getRunDeadlineMs() - Date.now();
      if (remaining > 0) {
        requestTimer = setTimeout(expireRequest, Math.min(remaining, 2_147_483_647));
        return;
      }
      const budgetMs = Math.max(0, getRunDeadlineMs() - startedAt);
      markTimeout('request', budgetMs);
      const reason = new Error(`Pi Agent Core request timeout after ${budgetMs}ms`);
      workController.abort(reason);
      runAgent?.abort();
      rejectRequestTimeout(reason);
    };
    const work: PiRunWorkControl = {
      signal: workSignal,
      summarySignal: summaryRequest.controller.signal,
      closeSummaryWindow: () => {summaryRequest.accepting = false;},
      assertActive: () => {
        executionLease.throwIfAborted();
        if (Date.now() >= getRunDeadlineMs()) expireRequest();
        workSignal.throwIfAborted();
      },
      setAgent: agent => {runAgent = agent; if (workSignal.aborted) agent.abort();},
      // Recording a terminal already returned by the SDK is not a new dispatch.
      // Once work abort won, however, its late response cannot replace a candidate.
      checkpoint: factory => {executionLease.throwIfAborted(); workSignal.throwIfAborted(); acceptedCheckpoint = factory;},
    };
    const armRequestTimeout = (limitMs: number) => {
      if (requestTimer) clearTimeout(requestTimer);
      requestTimeoutMs = timeouts.requestTimeoutMs > 0 && limitMs > 0
        ? Math.min(timeouts.requestTimeoutMs, limitMs) : limitMs;
      const deadline = getRunDeadlineMs();
      if (deadline < Number.MAX_SAFE_INTEGER) {
        requestTimer = setTimeout(expireRequest, Math.min(2_147_483_647, Math.max(0, deadline - Date.now())));
      }
    };
    armRequestTimeout(requestTimeoutMs);
    void requestTimeout.catch(() => undefined);
    admission.admission.task?.deadlineSignal.addEventListener('abort', expireRequest, {once: true});
    if (admission.admission.task?.deadlineSignal.aborted) expireRequest();
    const executionAbort = createPiAbortPromise(executionLease.signal);
    void executionAbort.promise.catch(() => undefined);
    try {
      work.assertActive();
      // Scene reconstruction has its own controller/terminal protocol.
      if (resolveSceneProductScope(options, {sessionId, traceId, runId: executionLease.key.runId!})) work.closeSummaryWindow();
      const fakeStream = parseFlagValue(this.env[PI_AGENT_CORE_FAKE_STREAM_ENV]) === true;
      if (fakeStream) work.closeSummaryWindow();
      analysis = fakeStream
        ? this.analyzeFakeStream(
          query,
          sessionId,
          traceId,
          executionLease,
          runtimePerformance,
          timeouts.streamIdleTimeoutMs,
          timeouts.abortJoinTimeoutMs,
          markTimeout,
          work,
        )
        : this.analyzeWithSmartPerfettoTools(
          query,
          sessionId,
          traceId,
          options,
          executionLease,
          runtimePerformance,
          timeouts.streamIdleTimeoutMs,
          timeouts.abortJoinTimeoutMs,
          markTimeout,
          preparation => {
            sourceUse = preparation.sourceUse;
            currentArtifactStore = preparation.artifactStore;
          },
          (intent, policy, registry) => {
            turnIntent = intent;
            strategyRegistry = registry;
            if (policy.budgetMode === 'quick') {
              const budget = resolveQuickTurnBudget({env: this.env});
              const perTurnMs = positiveIntegerEnv(this.env, ['AGENT_QUICK_PER_TURN_MS'], 0);
              if (perTurnMs > 0) armRequestTimeout(budget.hardCapTurns * perTurnMs);
            }
          },
          getRunDeadlineMs,
          work,
        );
      void analysis.catch(() => undefined);
      result = await Promise.race([analysis, requestTimeout, executionAbort.promise]);
      throwIfRunAuthorizationRevoked(executionLease.signal);
      if (!(executionLease.signal.aborted && result.success === false)) {
        executionLease.throwIfAborted();
      }
      runtimePerformanceOutcome = executionLease.signal.aborted
        ? 'cancelled'
        : result.success === false ? 'error' : 'ok';
      return result;
    } catch (error) {
      if (error instanceof PiProviderIdleTimeoutError) markTimeout('stream_idle', error.timeoutMs);
      runtimePerformanceOutcome = runtimeOutcomeFromError(
        error,
        executionLease.signal,
      );
      if (executionLease.signal.aborted || workController.signal.aborted) {
        if (analysis) {
          const analysisCleanedUp = await joinPiPromptCleanup(analysis, timeouts.abortJoinTimeoutMs);
          deferLeaseSettleToAnalysisCleanup = !analysisCleanedUp;
        }
        throwIfRunAuthorizationRevoked(executionLease.signal);
        if (!executionLease.signal.aborted && acceptedCheckpoint) {
          result = acceptedCheckpoint();
          return result;
        }
        const timeout = timedOut ?? {kind: 'request' as const, timeoutMs: timeouts.requestTimeoutMs};
        const interrupted = buildPiTimeoutResult({
          sessionId,
          startedAt,
          timeoutKind: timeout.kind,
          timeoutMs: timeout.timeoutMs,
          cancelled: !timedOut,
          reason: error,
        });
        interrupted.turnIntent = turnIntent;
        interrupted.outputOrigin = 'runtime_fallback';
        interrupted.completion = {
          schemaVersion: 1, runtimeKind: canonicalRuntimeKind(this.selection.kind),
          runId: executionLease.key.runId!, attemptId: 'interrupted',
          candidateRef: `${executionLease.key.runId}:pi:interrupted`,
          conclusionFingerprint: analysisDeliveryFingerprint(interrupted.conclusion),
          status: timedOut ? 'incomplete' : 'cancelled',
          reason: timedOut ? 'timeout' : 'cancelled',
        };
        const projected = projectPiAnalysisResult(interrupted, sourceUse, {
          entry: 'runtime_draft', acceptedCandidate: interrupted.completion,
          completion: interrupted.completion, outputOrigin: interrupted.outputOrigin, turnIntent,
        });
        if (turnIntent && strategyRegistry && projected.deliveryContext) {
          attachFinalizationContext(projected.result, {
            runId: executionLease.key.runId!, sessionId, deadlineMs: getRunDeadlineMs(),
            turnIntent, strategyRegistry,
            traceIdentity: runTraceIdentity(traceId, options),
            deliveryContext: projected.deliveryContext,
            ...sourceUseFinalizationFields(sourceUse),
            evidenceReadView: createPiEvidenceReadView(currentArtifactStore, executionLease.key.runId!, sessionId, traceId, options),
          });
        }
        // An interruption before the run resolved its intent has no context; what was delivered still counts.
        attachRunDeliveryRecord(projected.result, {runId: executionLease.key.runId, sessionId,
          knowledgeUse: sourceUse?.getKnowledgeUse?.()});
        return projected.result;
      }
      throw error;
    } finally {
      summaryRequest.accepting = false;
      if (this.summaryRequests.get(sessionId) === summaryRequest) this.summaryRequests.delete(sessionId);
      const deliveredSupplements = options.runSupplementChannel?.deliveredRecords({includeText: false}).length ?? 0;
      if (deliveredSupplements > 0) runtimePerformance.recordRunSupplementsDelivered(deliveredSupplements);
      executionAbort.clear();
      admission.admission.task?.deadlineSignal.removeEventListener('abort', expireRequest);
      admission.disposeOwned();
      if (requestTimer) clearTimeout(requestTimer);
      const finalizationPhase = runtimePerformance.startPhase('finalization');
      try {
        if (deferLeaseSettleToAnalysisCleanup && analysis) {
          void analysis
            .finally(settleLease)
            .catch(() => undefined);
        } else {
          settleLease();
        }
      } finally {
        finalizationPhase.end(runtimePerformanceOutcome);
        runtimePerformance.finalize(runtimePerformanceOutcome);
      }
    }
  }

  private getProviderRuntime(modelConfig: PiAgentCoreModelConfig) {
    const key = providerCacheKey(modelConfig, this.env);
    const cached = this.providerRuntimeCache.get(key);
    if (cached) return cached;
    const loading = this.providerRuntimeLoader(modelConfig, this.env)
      .catch((error) => {
        if (this.providerRuntimeCache.get(key) === loading) {
          this.providerRuntimeCache.delete(key);
        }
        throw error;
      });
    this.providerRuntimeCache.set(key, loading);
    return loading;
  }

  private getPiAgentCoreModule() {
    const key = moduleCacheKey(this.env);
    const cached = this.moduleRuntimeCache.get(key);
    if (cached) return cached;
    const loading = this.moduleLoader(this.env)
      .catch((error) => {
        if (this.moduleRuntimeCache.get(key) === loading) {
          this.moduleRuntimeCache.delete(key);
        }
        throw error;
      });
    this.moduleRuntimeCache.set(key, loading);
    return loading;
  }

  private async analyzeFakeStream(
    query: string,
    sessionId: string,
    traceId: string,
    executionLease: RuntimeExecutionLease,
    runtimePerformance: RuntimePerformanceRun,
    streamIdleTimeoutMs: number,
    abortJoinTimeoutMs: number,
    markTimeout: (kind: RuntimeTimeoutKind, timeoutMs: number) => void,
    work: PiRunWorkControl,
  ): Promise<AnalysisResult> {
    work.assertActive();
    const startedAt = Date.now();
    const modelConfig = resolvePiAgentCoreModel(this.env, true);
    const { Agent } = await this.getPiAgentCoreModule();
    work.assertActive();
    const systemPrompt = this.env[PI_AGENT_CORE_SYSTEM_PROMPT_ENV] ?? '';
    const streamFn = createFakePiStream(
      this.selection.kind === PI_AGENT_CORE_RUNTIME_KIND
        ? `Pi agent-core smoke completed for query "${query}" on trace ${traceId}.`
        : `Experimental Pi agent-core smoke completed for query "${query}" on trace ${traceId}.`,
    );

    const agent = new Agent({
      initialState: {
        systemPrompt,
        model: modelConfig.model,
        tools: [],
        messages: [],
      },
      streamFn,
      toolExecution: 'sequential',
      beforeToolCall: async (context: unknown) => ({
        block: true,
        reason: `Tool calls are blocked until SmartPerfetto explicitly maps shared tools: ${JSON.stringify(context)}`,
      }),
    });
    this.activeAgents.set(sessionId, agent);
    work.setAgent(agent);
    const messageBoundary = agent.state.messages?.length ?? 0;

    const providerIdle = createPiProviderIdleSupervisor({
      sessionId,
      timeoutMs: streamIdleTimeoutMs,
      markTimeout,
      abort: () => {
        void this.executionGuard
          .abortSession(sessionId, `Pi Agent Core provider stream idle timeout after ${streamIdleTimeoutMs}ms`)
          .catch(() => undefined);
        this.activeAgents.get(sessionId)?.abort();
      },
    });
    void providerIdle.promise.catch(() => undefined);
    let acceptingProviderEvents = true;
    const unsubscribe = agent.subscribe((event) => {
      if (!acceptingProviderEvents || work.signal.aborted) return;
      providerIdle.onEvent(event);
      if (event.type === 'done') {
        recordEvaluationTokenDeltaIfPresent(event.message);
      }
      const update = projectPiAgentCoreEventToStreamingUpdate(event);
      if (
        isPiAgentCoreVisibleOutputEvent(event)
        || update?.type === 'answer_token'
        || update?.type === 'thought'
      ) {
        runtimePerformance.recordFirstOutput();
      }
      if (update) this.emit('update', update);
    });
    try {
      this.emit('update', {
        type: 'progress',
        content: {
          module: 'pi-agent-core',
          runtime: this.selection.kind,
          message: this.selection.kind === PI_AGENT_CORE_RUNTIME_KIND
            ? 'Pi agent-core runtime selected'
            : 'Hidden experimental Pi agent-core runtime selected',
          source: this.selection.source,
        },
        timestamp: Date.now(),
      });
      commitEvaluationSdkHandoffIfActive();
      executionLease.throwIfAborted();
      runtimePerformance.finishClassification('ok');
      const providerPhase = runtimePerformance.startPhase('provider');
      try {
        await runPiProviderPromptWithSupervision({
          agent,
          prompt: query,
          providerIdle,
          executionLease,
          workSignal: work.signal,
          abortJoinTimeoutMs,
        });
        providerPhase.end('ok');
      } catch (error) {
        providerPhase.end(runtimeOutcomeFromError(error, executionLease.signal));
        throw error;
      }
      executionLease.throwIfAborted();
    } finally {
      acceptingProviderEvents = false;
      providerIdle.clear();
      unsubscribe();
      if (this.activeAgents.get(sessionId) === agent) {
        this.activeAgents.delete(sessionId);
      }
    }

    const assistant = latestAssistantMessage((agent.state.messages ?? []).slice(messageBoundary));
    const conclusion = extractAssistantText(assistant).trim();
    const candidate: AnalysisCandidateIdentity = {
      runId: executionLease.key.runId!, attemptId: 'smoke',
      candidateRef: `${executionLease.key.runId}:pi:smoke`,
      conclusionFingerprint: analysisDeliveryFingerprint(conclusion),
    };
    const completion = buildPiAnalysisCompletion({assistant, candidate, runtimeKind: this.selection.kind});
    const result: AnalysisResult = {
      sessionId,
      success: completion.status !== 'failed' && completion.status !== 'cancelled',
      findings: [],
      hypotheses: [],
      conclusion, completion,
      outputOrigin: completion.status === 'completed' ? 'sdk_final' : 'assistant_stream',
      claimSupport: [],
      claimVerificationResult: PI_AGENT_CORE_PREVIEW_CLAIM_VERIFICATION,
      identityResolutions: [],
      confidence: 0.25,
      rounds: 1,
      totalDurationMs: Date.now() - startedAt,
      partial: true,
      terminationReason: 'plan_incomplete',
      terminationMessage: this.selection.kind === PI_AGENT_CORE_RUNTIME_KIND
        ? 'Pi agent-core runtime completed through the capability-limited public preview path.'
        : 'Hidden experimental Pi agent-core runtime smoke path; SmartPerfetto tool/report parity is not public yet.',
    };
    const projected = projectPiAnalysisResult(result, undefined, {
      entry: 'runtime_draft', acceptedCandidate: candidate, completion, outputOrigin: result.outputOrigin,
    });
    return projected.result;
  }

  private async analyzeWithSmartPerfettoTools(
    query: string,
    sessionId: string,
    traceId: string,
    options: AnalysisOptions,
    executionLease: RuntimeExecutionLease,
    runtimePerformance: RuntimePerformanceRun,
    streamIdleTimeoutMs: number,
    abortJoinTimeoutMs: number,
    markTimeout: (kind: RuntimeTimeoutKind, timeoutMs: number) => void,
    onPreparationReady: (input: {sourceUse: PiAnalysisPreparation['sourceUse']; artifactStore: ArtifactStore;
      selection: AnalysisRunSpec['selection']}) => void,
    onPolicyReady: (intent: AnalysisTurnIntent, policy: RuntimeTurnPolicy, registry: ReadonlyStrategyRegistrySnapshot) => void,
    getRunDeadlineMs: () => number,
    work: PiRunWorkControl,
  ): Promise<AnalysisResult> {
    work.assertActive();
    const startedAt = Date.now();
    const outputLanguage = options.outputLanguage
      ?? parseOutputLanguage(this.env.SMARTPERFETTO_OUTPUT_LANGUAGE);
    const sessionContext = sessionContextManager.getOrCreate(sessionId, traceId);
    const privateAnalysisContext = analysisHasPrivateContext(options);
    // Checked before every model request, through the one fenced streamFn every
    // dispatch below uses (each native continuation that resends earlier tool
    // results included), and around every tool call.
    let runAgent: PiAgentCoreAgent | undefined;
    const {fence: authorization, assertActive} = createRuntimeRunAuthorization({
      options, executionLease, stopNative: () => runAgent?.abort(),
    });
    const analysisHistoryReader = createRuntimeAnalysisHistoryReader({options, sessionId, traceId,
      getTurns: () => sessionContext.getAnalysisHistory?.() ?? (sessionContext.getAllTurns?.() ?? [])
        .map(turn => toAnalysisHistoryTurn({...turn, traceId, sourceDerived: turn.result?.sourceDerived,
          analysisContextFingerprint: turn.result?.analysisContextFingerprint})),
      assertActive});
    const modelConfig = resolvePiAgentCoreModel(this.env, false);
    // Pi accepts one complete configured model, not an ID-only light-model override.
    // The same pinned native provider is reused by classification and the main Agent.
    const fencedStream = (stream: PiAgentCoreProviderRuntime['streamFn'],
      purpose: RuntimeModelDispatchPurpose = 'answer_turn'): PiAgentCoreProviderRuntime['streamFn'] =>
      (model, context, streamOptions) => {
        authorization.assertCurrent();
        work.assertActive();
        // Only installed HTTP adapters whose native SDK accepts fetch injection.
        // WebSocket and other APIs retain their original transport untouched.
        const observableHttp = ['openai-completions', 'openai-responses', 'anthropic-messages'].includes(model.api)
          && streamOptions?.transport !== 'websocket' && streamOptions?.transport !== 'websocket-cached';
        return stream(model, context, observableHttp ? {...streamOptions,
          fetch: createModelRequestMetricsFetch(streamOptions?.fetch ?? fetch, {
            source: options.runManifestAttributionSink, purpose: () => ({purpose}),
          })} : streamOptions);
      };
    const onExecutionPolicy = (receipt: Parameters<typeof recordRuntimeModelExecutionPolicy>[1]) =>
      recordRuntimeModelExecutionPolicy(options.runManifestAttributionSink, receipt);
    const providerPromise = this.getProviderRuntime(modelConfig).then(runtime => ({
      ...runtime,
      streamFn: fencedStream(runtime.streamFnForPurpose?.('answer_turn', {onExecutionPolicy}) ?? runtime.streamFn),
      ...(runtime.streamFnForPurpose ? {streamFnForPurpose: (...args: Parameters<NonNullable<PiAgentCoreProviderRuntime['streamFnForPurpose']>>) =>
        fencedStream(runtime.streamFnForPurpose!(args[0], {...args[1], onExecutionPolicy: receipt => {
          onExecutionPolicy(receipt);
          try {args[1]?.onExecutionPolicy?.(receipt);} catch { /* Observation only. */ }
        }}), args[0])} : {}),
    }));
    const classifierTimeoutMs = positiveIntegerEnv(this.env, ['AGENT_CLASSIFIER_TIMEOUT_MS'], 30_000);
    const classificationDispatch = (input: IntentTransportInput) => runIntentTransport(input, async scope => runPiIntentTransport({
      ...input, signal: scope.signal, providerRuntime: await providerPromise, maxOutputTokens: 1024,
      purpose: 'classification',
    }));
    const intentResolver = createAnalysisTurnIntentResolver({
      productRun: {options, runId: executionLease.key.runId!, sessionId, traceId},
      context: buildComplexityClassifierInput({
        query, sceneType: 'general', selectionContext: options.selectionContext,
        hasReferenceTrace: Boolean(options.referenceTraceId), previousTurns: [], history: analysisHistoryReader.getTurns(),
        requestedMode: options.analysisMode ?? 'auto',
      }),
      modelCallAttribution: {
        ...(typeof modelConfig.model.id === 'string' ? {model: modelConfig.model.id} : {}),
        ...(typeof modelConfig.model.baseUrl === 'string' ? {providerOrigin: modelConfig.model.baseUrl} : {}),
      },
      signal: work.signal,
      deadlineMs: Math.min(getRunDeadlineMs(), Date.now() + classifierTimeoutMs),
      dispatch: classificationDispatch,
    });
    const turnIntent = await intentResolver.resolve();
    work.assertActive();
    const policy = resolveRunTurnPolicy(turnIntent, options);
    onPolicyReady(turnIntent, policy, intentResolver.strategyRegistry);
    runtimePerformance.finishClassification(turnIntent.status === 'resolved' ? 'ok' : 'error');
    // Bound here so a supplement sent during preflight is classified before the first request.
    const supplements = createPiRunSupplementBinding({channel: options.runSupplementChannel, runId: executionLease.key.runId!,
      outputLanguage, signal: work.signal, getRunDeadlineMs, dispatch: classificationDispatch,
      intent: turnIntent, registry: intentResolver.strategyRegistry,
      run: {sourceSelected: analysisOptionsSelectSource(options), knowledgeSelected: Boolean(options.knowledgeSourceIds?.length)},
      recorder: resolveRuntimePerformanceRecorder(options.runManifestAttributionSink),
      modelCallAttribution: {
        ...(typeof modelConfig.model.id === 'string' ? {model: modelConfig.model.id} : {}),
        ...(typeof modelConfig.model.baseUrl === 'string' ? {providerOrigin: modelConfig.model.baseUrl} : {}),
      },
    });
    const sdkStartPhase = runtimePerformance.startPhase('sdk_start');
    let Agent: Awaited<ReturnType<PiAgentCoreModuleLoader>>['Agent'];
    let providerRuntime: Awaited<ReturnType<PiAgentCoreProviderRuntimeLoader>>;
    try {
      Agent = (await this.getPiAgentCoreModule()).Agent;
      providerRuntime = await providerPromise;
      sdkStartPhase.end('ok');
    } catch (error) {
      sdkStartPhase.end(runtimeOutcomeFromError(error, executionLease.signal));
      throw error;
    }
    work.assertActive();
    const closeoutTape = createRuntimeTurnCloseoutTape();
    let toolAdmissionsOpen = true;
    const prep = await this.prepareAnalysis(
      query, sessionId, traceId, options, providerRuntime.model.id,
      executionLease, turnIntent, policy, intentResolver.strategyRegistry, analysisHistoryReader, work, closeoutTape.observe,
      () => toolAdmissionsOpen && !work.summarySignal.aborted && !work.signal.aborted && Date.now() < getRunDeadlineMs(), getRunDeadlineMs(), authorization,
    );
    onPreparationReady({sourceUse: prep.sourceUse, artifactStore: prep.artifactStore,
      selection: prep.analysisRunSpec.selection});
    work.assertActive();

    const runThinkingLevel = piRunThinkingLevel(providerRuntime, prep.quickMode, prep.sceneType, this.env[PI_EFFORT_ENV]);
    const quickBudget = resolveQuickTurnBudget({env: this.env, enforcement: 'turn_cap'});
    const maxTurns = prep.quickMode ? quickBudget.hardCapTurns : resolveAgentRuntimeBudgetConfig(this.env).maxTurns;
    const turnBudget = resolveRuntimeTurnBudget(maxTurns);
    let rounds = 0;
    let budgetStop: PiBudgetStop | undefined;
    // Error updates of a failed turn that may still be re-sent; emitted only if it is not.
    let heldTransientErrors: StreamingUpdate[] = [];
    const classifyFailedTurn = (message: unknown): 'context_overflow' | 'transient' | undefined => {
      const assistant = message as {role?: unknown; stopReason?: unknown} | undefined;
      if (assistant?.role !== 'assistant' || assistant.stopReason !== 'error') return undefined;
      const failure = providerRuntime.classifyFailedTurn?.(assistant as AssistantMessage);
      return failure === 'other' ? undefined : failure;
    };
    let spentUsd = 0;
    // Enforced where the model has known pricing; a gateway model reports no cost.
    const maxBudgetUsd = piMaxBudgetUsd(this.env[PI_MAX_BUDGET_USD_ENV]);
    let correctionInProgress = false;
    let providerTurnLimit = turnBudget.acquisitionTurns;
    let attempt = 0;
    let acceptedAssistant: Record<string, unknown> | undefined;
    let acceptedAttemptId = 'main';
    let acceptedBudgetStop: PiBudgetStop | undefined;
    let acceptedText = '';
    let closeoutAccepted = false;
    let checkpoint: (() => AnalysisResult) | undefined;
    const emitUpdate = (update: StreamingUpdate) => this.emit('update', update);
    const answerDraft = createAnswerDraftStream(executionLease.key.runId!, emitUpdate);
    const agentModelCalls = createPiAgentModelCallTracker(input => runtimePerformance.startModelCall(input),
      {model: providerRuntime.model.id, providerOrigin: providerRuntime.model.baseUrl}, work.signal);
    const runId = executionLease.key.runId!;
    const requestPurpose = () => correctionInProgress ? 'continuation' as const : 'answer_turn' as const;
    const evidenceReadOptions = piEvidenceReadOptions(runId, sessionId, traceId, options);
    // Observation only: one bounded receipt per native request; never changes it.
    const investigation = createPiInvestigationAdapter({
      view: createInvestigationViewSource({runId, intent: turnIntent, strategyRegistry: intentResolver.strategyRegistry,
        readEvidence: () => observeRuntimeInvestigationEvidence(prep.artifactStore, evidenceReadOptions),
        readBudget: () => ({providerTurnsUsed: rounds, providerTurnLimit, totalTurnLimit: turnBudget.totalTurns,
          startedAtMs: startedAt, deadlineMs: getRunDeadlineMs()})}),
      isActive: () => !work.signal.aborted && !executionLease.signal.aborted,
      attempt: () => attempt,
      purpose: requestPurpose,
      accepts: () => runtimePerformance.acceptsInvestigationRequest(),
      record: receipt => runtimePerformance.recordInvestigationRequest(receipt),
    });
    const agent = new Agent({
      initialState: {
        systemPrompt: prep.systemPrompt,
        model: providerRuntime.model,
        tools: prep.tools,
        // Each logical follow-up starts a fresh native context: scoped product
        // history is in the prompt, and a native transcript would carry stale
        // selections and unbounded tool payloads.
        messages: [],
        thinkingLevel: runThinkingLevel,
      },
      sessionId,
      streamFn: (...args: Parameters<PiAgentCoreProviderRuntime['streamFn']>) => {
        // Pi prepares every request before streaming it; that request fixes purpose and ordinal.
        const request = investigation.currentRequest();
        const purpose = request?.purpose ?? requestPurpose();
        return agentModelCalls.dispatch(purpose, onExecutionPolicy => (providerRuntime.streamFnForPurpose?.(purpose, {
          ...(purpose === 'continuation' ? {outputOnly: true} : {quickMode: prep.quickMode}), onExecutionPolicy,
        }) ?? providerRuntime.streamFn)(...args), request?.index);
      },
      ...(supplements ? {steeringMode: 'all' as const} : {}),
      transformContext: addPiOutputLimitToolFeedback,
      prepareRequest: supplements ? ((request: Parameters<typeof investigation.prepareRequest>[0], signal?: AbortSignal) => {
        const update = investigation.prepareRequest(request, signal);
        supplements.onPrepareRequest(investigation.currentRequest()?.index);
        return update;
      }) : investigation.prepareRequest,
      toolExecution: resolvePiAgentCoreNativeToolExecutionMode({quickMode: prep.quickMode, tools: prep.tools, env: this.env}),
      transport: modelConfig.transport ?? 'auto',
      maxRetryDelayMs: modelConfig.maxRetryDelayMs,
      thinkingBudgets: modelConfig.thinkingBudgets,
      // Pi calls this after the real assistant/tool turn, before dispatching another.
      finishTurn: (({message}) => {
        spentUsd += message.usage?.cost?.total ?? 0;
        // Pi calls this before `turn_end`, so the turn it describes is not in `rounds` yet.
        const spentBudget: PiBudgetStop | undefined = rounds + 1 >= providerTurnLimit ? 'turn_limit'
          : piContextNearlyFull(message, providerRuntime.model.contextWindow) ? 'context_limit'
          : maxBudgetUsd > 0 && spentUsd >= maxBudgetUsd ? 'budget_limit' : undefined;
        if (work.summarySignal.aborted) {
          budgetStop = maxBudgetUsd > 0 && spentUsd >= maxBudgetUsd ? 'budget_limit' : 'user_requested';
          return {action: 'end' as const};
        }
        if (!supplements && !spentBudget) return undefined;
        const toolCall = piAssistantMessageHasToolCall(message);
        // Never steer onto a finished answer: it would buy a provider request of its own.
        // Error and aborted turns are hard exits; the run's outcome settles those instead.
        const declinedSupplements = !toolCall && message.stopReason !== 'error' && message.stopReason !== 'aborted'
          ? supplements?.closeOnFinishedAnswer() ?? false : false;
        if (!spentBudget) return declinedSupplements ? {action: 'end' as const} : undefined;
        supplements?.closeWindow('turn_budget');
        const finished = message.stopReason === 'stop' && !message.errorMessage
          && message.deferred === undefined && !toolCall;
        budgetStop = !finished && message.stopReason !== 'error'
          && message.stopReason !== 'aborted' && message.stopReason !== 'length'
          && !message.errorMessage ? spentBudget : undefined;
        return {action: 'end' as const};
      }) satisfies InstalledPiAgentOptions['finishTurn'],
      beforeToolCall: (async ({toolCall}) => {
        work.assertActive();
        if (!toolAdmissionsOpen || work.summarySignal.aborted || budgetStop || !toolCall?.name || !prep.allowedToolNames.has(toolCall.name)) {
          return {block: true, reason: 'Tool is not in the SmartPerfetto request-scoped allowlist.'};
        }
        return undefined;
      }) satisfies InstalledPiAgentOptions['beforeToolCall'],
    });
    runAgent = agent;
    this.activeAgents.set(sessionId, agent);
    work.setAgent(agent);
    supplements?.bindAgent(agent);
    let providerIdle: ReturnType<typeof createPiProviderIdleSupervisor> | undefined;
    const runProviderPrompt = async (prompt: string, turnLimit = turnBudget.acquisitionTurns) => {
      work.assertActive();
      if (work.summarySignal.aborted) {
        budgetStop = 'user_requested';
        return {assistant: undefined, attemptId: `${attempt}`, text: '', budgetStop};
      }
      if (rounds >= turnLimit) { budgetStop = 'turn_limit'; return undefined; }
      providerTurnLimit = turnLimit;
      const boundary = agent.state.messages?.length ?? 0;
      const attemptId = `${++attempt}`;
      // A correction is delivered whole by the final conclusion, never as a draft.
      draftController.beginAttempt(correctionInProgress ? SILENT_ANSWER_DRAFT : createProjectedAnswerDraft(answerDraft,
        privateAnalysisContext ? createCodeAwareStreamingTextProjection(sessionId, `pi-answer-${attemptId}`, 'owner') : undefined));
      let retryWindow: {startedAt: number; checkpoint: number; retries: number} | undefined;
      for (let resume = false; ; resume = true) {
        const beforeTurn = rounds;
        let idleFailure: PiProviderIdleTimeoutError | undefined;
        providerIdle = createPiProviderIdleSupervisor({sessionId, timeoutMs: streamIdleTimeoutMs,
          // An idle attempt is not a run timeout until retries are ruled out.
          markTimeout: () => undefined, abort: () => agent.abort()});
        void providerIdle.promise.catch(() => undefined);
        try {
          await runPiProviderPromptWithSupervision({agent, prompt, resume, providerIdle, executionLease,
            workSignal: work.signal, summarySignal: work.summarySignal, abortJoinTimeoutMs});
        } catch (error) {
          if (error instanceof PiSummaryRequestedError) budgetStop = 'user_requested';
          else if (error instanceof PiProviderIdleTimeoutError) idleFailure = error;
          else throw error;
        } finally {
          providerIdle.clear();
          providerIdle = undefined;
          // Every attempted provider turn consumes budget, even without turn_end.
          if (rounds === beforeTurn) rounds++;
        }
        executionLease.throwIfAborted();
        work.signal.throwIfAborted();
        if (work.summarySignal.aborted) {
          heldTransientErrors = [];
          budgetStop = maxBudgetUsd > 0 && spentUsd >= maxBudgetUsd ? 'budget_limit' : 'user_requested';
          break;
        }
        const held = heldTransientErrors;
        heldTransientErrors = [];
        const messages = agent.state.messages ?? [];
        const last = messages.length > boundary ? messages[messages.length - 1] as
          {role?: string; stopReason?: string} : undefined;
        const failure = idleFailure ? 'transient' : classifyFailedTurn(last);
        // A failed request can still be billed; retries cannot reset the cost cap.
        if (failure && maxBudgetUsd > 0 && spentUsd >= maxBudgetUsd && !idleFailure) { budgetStop = 'budget_limit'; break; }
        if (failure === 'context_overflow') { budgetStop = 'context_limit'; break; }
        // A local abort may leave no terminal message. Retain completed tool/user turns;
        // remove only an aborted/error assistant, never an executed tool-call turn.
        const dropFailedReply = last?.role === 'assistant'
          && (last.stopReason === 'error' || last.stopReason === 'aborted');
        const resumeMessages = dropFailedReply ? messages.slice(0, -1) : messages;
        const resumeLast = resumeMessages[resumeMessages.length - 1] as {role?: string} | undefined;
        const canResume = !idleFailure || resumeLast?.role === 'user' || resumeLast?.role === 'toolResult';
        const now = Date.now();
        // Pi's continuation can complete more tool turns before another failure.
        // A longer retained transcript starts a fresh retry window for that turn.
        if (!retryWindow || resumeMessages.length > retryWindow.checkpoint) {
          retryWindow = {startedAt: now, checkpoint: resumeMessages.length, retries: 0};
        }
        const remainingMs = Math.min(retryWindow.startedAt + PI_TRANSIENT_TURN_RETRY_WINDOW_MS, getRunDeadlineMs()) - now;
        const backoffMs = Math.min(PI_TRANSIENT_TURN_RETRY_MAX_DELAY_MS,
          PI_TRANSIENT_TURN_RETRY_BASE_MS * 2 ** retryWindow.retries);
        if (!agent.continue || failure !== 'transient' || !canResume
          || budgetStop || rounds >= turnLimit || backoffMs >= remainingMs
          || maxBudgetUsd > 0 && spentUsd >= maxBudgetUsd) {
          for (const update of held) this.emit('update', update);
          if (idleFailure) {
            markTimeout('stream_idle', idleFailure.timeoutMs);
            executionLease.abort(idleFailure);
            throw idleFailure;
          }
          break;
        }
        const retry = ++retryWindow.retries;
        const remainingSeconds = Math.floor(remainingMs / 1000);
        if (dropFailedReply) agent.state.messages = resumeMessages;
        draftController.boundary();
        logger.warn('PiAgentCoreRuntime', `Provider turn failed in ${idleFailure ? 'stream idle' : 'transport'}; retry ${retry} in ${backoffMs}ms, window remaining ${remainingMs}ms`);
        this.emit('update', {type: 'progress', content: {module: 'pi-agent-core', phase: 'provider_retry', message: localize(outputLanguage,
          `模型服务连接中断，${backoffMs / 1000}s 后第 ${retry} 次重发本轮，重试窗口剩余 ${remainingSeconds}s。`,
          `Model provider connection interrupted. Retry ${retry} in ${backoffMs / 1000}s. Retry window remaining: ${remainingSeconds}s.`)},
        timestamp: Date.now()});
        try {
          await delay(backoffMs, undefined, {signal: AbortSignal.any([work.signal, work.summarySignal])});
        } catch (error) {
          work.assertActive();
          if (!work.summarySignal.aborted) throw error;
          budgetStop = 'user_requested';
          break;
        }
      }
      executionLease.throwIfAborted();
      work.signal.throwIfAborted();
      draftController.finish();
      const assistant = latestAssistantMessage((agent.state.messages ?? []).slice(boundary));
      return {assistant, attemptId, text: extractAssistantText(assistant).trim(), budgetStop};
    };
    const candidateIdentity = (text: string, attemptId: string): AnalysisCandidateIdentity => ({
      runId, attemptId, candidateRef: `${runId}:pi:${attemptId}`,
      conclusionFingerprint: analysisDeliveryFingerprint(text),
    });
    const completionFor = (assistant: Record<string, unknown> | undefined, text: string, attemptId: string, stop?: PiBudgetStop) => (
      buildPiAnalysisCompletion({assistant, candidate: candidateIdentity(text, attemptId), runtimeKind: this.selection.kind, budgetStop: stop})
    );
    let acceptingProviderEvents = true;
    const draftController = createPiAnswerDraftController({answerDraft,
      isActive: () => acceptingProviderEvents && !work.signal.aborted});
    const unsubscribe = agent.subscribe(event => {
      if (!acceptingProviderEvents || work.signal.aborted) return;
      providerIdle?.onEvent(event);
      supplements?.onEvent(event);
      draftController.onEvent(event);
      if (event.type === 'turn_end') rounds++;
      if (event.type === 'done') recordEvaluationTokenDeltaIfPresent(event.message);
      const visibleOutput = isPiAgentCoreVisibleOutputEvent(event);
      if (visibleOutput) agentModelCalls.recordFirstOutput();
      const update = projectPiAgentCoreEventToStreamingUpdate(event, Date.now(), outputLanguage);
      if (correctionInProgress && update?.type === 'error') return;
      // Held until the run decides: a re-sent or overflowed turn is not a run error.
      if (update?.type === 'error' && (work.summarySignal.aborted || providerIdle?.timeoutError || classifyFailedTurn((event as {message?: unknown}).message))) {
        heldTransientErrors.push(update);
        return;
      }
      if (visibleOutput) runtimePerformance.recordFirstOutput();
      if (update) this.emit('update', update);
    });
    const verifyCandidate = async (text: string, assistant: Record<string, unknown> | undefined, attemptId: string, stop?: PiBudgetStop) => {
      executionLease.throwIfAborted();
      const phase = runtimePerformance.startPhase('verification');
      try {
        const completion = completionFor(assistant, text, attemptId, stop);
        const draft = await assessRuntimeDraft({
          conclusion: text, plan: prep.analysisPlan.current, hypotheses: prep.hypotheses, outputLanguage,
          deliveryContext: {entry: 'runtime_draft', turnIntent,
            acceptedCandidate: candidateIdentity(text, attemptId), completion,
            outputOrigin: closeoutAccepted || completion.status === 'completed' ? 'sdk_final' : 'assistant_stream'},
        });
        const nativeProtocol = inspectCandidateProtocol(text);
        if (assistant) this.emit('update', {type: 'progress', content: {phase: 'candidate_protocol',
          candidateProtocolDiagnostic: buildCandidateProtocolDiagnostic(nativeProtocol, 'native', attemptId === '1' ? 1 : 2)}, timestamp: Date.now()});
        // Pi completes an output-limited or empty body with a full-answer correction.
        const nativeOutputLimited = completion.status === 'incomplete' && completion.reason === 'output_limit';
        const framingIssue: VerificationIssue | undefined = (nativeOutputLimited || completion.status === 'completed' &&
          !nativeProtocol.canonicalBody.trim()) ? {
            type: 'missing_check', severity: 'error', recoveryKind: 'continue_output',
            message: nativeOutputLimited
              ? localize(outputLanguage, '原生候选达到输出上限，交付未完成。',
                'The native candidate reached its output limit and delivery is incomplete.')
              : localize(outputLanguage, '当前候选没有可交付的正文，需要补全完整答案。',
                'The candidate has no deliverable body and needs a complete answer.')} : undefined;
        executionLease.throwIfAborted();
        phase.end('ok');
        return framingIssue ? {...draft, recoverableIssues: [...draft.recoverableIssues, framingIssue]} : draft;
      } catch (error) {
        phase.end(runtimeOutcomeFromError(error, executionLease.signal));
        throw error;
      }
    };
    try {
      this.emit('update', {
        type: 'progress', content: {module: 'pi-agent-core', runtime: this.selection.kind,
          mode: prep.quickMode ? 'fast' : 'full', source: this.selection.source}, timestamp: Date.now(),
      });
      commitEvaluationSdkHandoffIfActive();
      const providerPhase = runtimePerformance.startPhase('provider');
      try {
        const candidate = await runProviderPrompt(prep.prompt);
        if (candidate) {
          acceptedAssistant = candidate.assistant;
          acceptedText = candidate.text;
          acceptedAttemptId = candidate.attemptId;
          acceptedBudgetStop = candidate.budgetStop;
          checkpointAccepted();
        }
        providerPhase.end('ok');
      } catch (error) {
        providerPhase.end(runtimeOutcomeFromError(error, executionLease.signal));
        throw error;
      }
      // The main prompt ended: nothing later may pick up a queued supplement.
      work.closeSummaryWindow();
      supplements?.closeWindow('window_closed');
      toolAdmissionsOpen = false;
      if (acceptedBudgetStop === 'user_requested' && !acceptedText) {
        acceptedAssistant = undefined;
        acceptedText = localize(outputLanguage,
          '已按请求提前结束取证；当前尚无可交付结论，已保留本轮已返回的证据。',
          'Evidence acquisition ended at your request. No conclusion is available yet; returned evidence has been retained.');
        checkpointAccepted();
      }
      // An exhausted cost budget buys no further call, the closeout included.
      if (acceptedBudgetStop && acceptedBudgetStop !== 'budget_limit' && turnBudget.deliveryTurns > 0
        && rounds < turnBudget.totalTurns && Date.now() < getRunDeadlineMs()
        && (maxBudgetUsd <= 0 || spentUsd < maxBudgetUsd)) {
        const closeoutTapePrompt = closeoutTape.buildPrompt({query, priorConclusion: acceptedText, outputLanguage,
          budgetExhausted: acceptedBudgetStop});
        // The closeout transport sends only this prompt: delivered supplements must be carried explicitly.
        const closeoutPrompt = closeoutTapePrompt && `${closeoutTapePrompt}${supplements?.renderCloseoutSection() ?? ''}`;
        if (closeoutPrompt) {
          // The closeout replaces the partial body that reached the turn limit.
          draftController.boundary();
          try {
            executionLease.throwIfAborted();
            agent.state.tools = [];
            const closeoutAttemptId = `closeout-${++attempt}`;
            rounds++;
            const closeout = await runPiIntentTransport({
              purpose: 'continuation',
              prompt: closeoutPrompt, systemPrompt: prep.systemPrompt,
              signal: work.signal, deadlineMs: Math.min(getRunDeadlineMs(), Date.now() + streamIdleTimeoutMs),
              outputByteLimit: 64 * 1024, providerRuntime,
              // The closeout writes the conclusion, so it keeps the depth this run followed.
              ...(providerRuntime.runThinkingFollowsScene ? {reasoning: runThinkingLevel} : {}),
            });
            executionLease.throwIfAborted();
            authorization.assertCurrent();
            if (closeout.status === 'ok') {
              work.assertActive();
              acceptedText = closeout.text;
              acceptedAttemptId = closeoutAttemptId;
              acceptedAssistant = {role: 'assistant', stopReason: closeout.finishReason ?? 'stop',
                content: [{type: 'text', text: closeout.text}]};
              closeoutAccepted = true;
              checkpointAccepted();
            }
          } catch {
            executionLease.throwIfAborted();
            // Preserve the original candidate if optional delivery fails.
          }
        }
      }
      const draft = await verifyCandidate(acceptedText, acceptedAssistant, acceptedAttemptId, acceptedBudgetStop);
      const acceptedCompletion = completionFor(acceptedAssistant, acceptedText, acceptedAttemptId, acceptedBudgetStop);
      // One delivery turn, one correction: only recoverable issues get it.
      const recoverableIssues = draft.recoverableIssues;
      const outputLimitDelivery = acceptedCompletion.status === 'incomplete' && acceptedCompletion.reason === 'output_limit' &&
        acceptedAssistant?.deferred === undefined && !acceptedAssistant?.errorMessage &&
        !piAssistantMessageHasToolCall(acceptedAssistant);
      const correctionPrompt = recoverableIssues.length > 0 && buildNativeOutputCompletionPrompt({candidate: acceptedText,
        intent: turnIntent, issues: recoverableIssues, outputLanguage});
      if (correctionPrompt &&
        rounds < turnBudget.totalTurns
        && Date.now() < getRunDeadlineMs()
        && (acceptedCompletion.status === 'completed' || outputLimitDelivery)
        && admitDeliveryCall(resolveRuntimePerformanceRecorder(options.runManifestAttributionSink), {
          providerOrigin: providerRuntime.model.baseUrl, model: providerRuntime.model.id,
          purpose: 'continuation',
          inputBytes: Buffer.byteLength(correctionPrompt) + Buffer.byteLength(prep.systemPrompt),
          remainingMs: getRunDeadlineMs() - Date.now(),
          failOpen: deliveryCallFailsOpen(turnIntent, {bodyMissing: !candidateHasAnswerBody(acceptedText)})})) {
        const originalTools = agent.state.tools;
        correctionInProgress = true;
        try {
          agent.state.tools = [];
          // Pi replays the prompt from transcript system messages: the correction
          // adds a named section, removed by name in finally.
          agent.state.messages = [...(agent.state.messages ?? []), piSystemSectionMessage(
            PI_FINAL_REPORT_CORRECTION_SECTION, loadPiFinalReportCorrectionSystemPrompt(outputLanguage))];
          const candidate = await runProviderPrompt(correctionPrompt,
            Math.min(turnBudget.totalTurns, rounds + 1));
          authorization.assertCurrent();
          const correctionCompletion = candidate && completionFor(candidate.assistant, candidate.text, candidate.attemptId, candidate.budgetStop);
          console.log('[PiAgentCoreRuntime] correction result: ' +
            `status=${correctionCompletion?.status ?? 'not_dispatched'} reason=${correctionCompletion?.reason ?? 'none'}`);
          if (candidate && correctionCompletion?.status === 'completed') {
            const checked = await verifyCandidate(candidate.text, candidate.assistant, candidate.attemptId, candidate.budgetStop);
            if (candidateHasAnswerBody(candidate.text) &&
                checked.deliveryErrors.length === 0 && checked.recoverableIssues.length === 0) {
              work.assertActive();
              acceptedAssistant = candidate.assistant;
              acceptedText = candidate.text;
              acceptedAttemptId = candidate.attemptId;
              acceptedBudgetStop = candidate.budgetStop;
              checkpointAccepted();
            }
          }
        } catch {
          executionLease.throwIfAborted();
          console.log('[PiAgentCoreRuntime] correction result: status=exception');
          // A failed correction does not certify or replace the accepted candidate.
        } finally {
          agent.state.tools = originalTools;
          agent.state.messages = [...(agent.state.messages ?? []),
            piSystemSectionMessage(PI_FINAL_REPORT_CORRECTION_SECTION, null)];
          correctionInProgress = false;
        }
      }
    } finally {
      work.closeSummaryWindow();
      supplements?.closeWindow(work.signal.aborted ? 'run_stopped' : 'run_failed');
      acceptingProviderEvents = false;
      draftController.dispose();
      toolAdmissionsOpen = false;
      investigation.dispose();
      providerIdle?.clear();
      unsubscribe();
      if (this.activeAgents.get(sessionId) === agent) this.activeAgents.delete(sessionId);
    }
    executionLease.throwIfAborted();
    if (checkpoint) return checkpoint();
    const completion = completionFor(acceptedAssistant, acceptedText, acceptedAttemptId, acceptedBudgetStop);
    return buildAcceptedResult(acceptedText, completion, acceptedAttemptId, candidateOutputOrigin(completion));

    function candidateOutputOrigin(completion: AnalysisCompletion): AnalysisResult['outputOrigin'] {
      return !acceptedAssistant ? 'runtime_fallback'
        : closeoutAccepted || completion.status === 'completed' ? 'sdk_final' : 'assistant_stream';
    }

    function checkpointAccepted(): void {
      const text = acceptedText;
      const completion = Object.freeze(completionFor(acceptedAssistant, text, acceptedAttemptId, acceptedBudgetStop));
      const attemptId = acceptedAttemptId;
      const outputOrigin = candidateOutputOrigin(completion);
      let cached: AnalysisResult | undefined;
      const factory = () => {
        executionLease.throwIfAborted();
        authorization.assertCurrent();
        return cached ??= buildAcceptedResult(text, completion, attemptId, outputOrigin);
      };
      work.checkpoint(factory);
      checkpoint = factory;
    }

    function buildAcceptedResult(conclusion: string, acceptedCompletion: AnalysisCompletion,
      candidateAttemptId: string, outputOrigin: AnalysisResult['outputOrigin']): AnalysisResult {
      const completion = {...acceptedCompletion};
      const actualRounds = Math.max(rounds, attempt);
      // Native facts only: draft diagnostics chose a repair above and never set
      // the terminal state, which the shared finalizer assesses.
      const partial = completion.status !== 'completed' || !conclusion;
      const terminationReason: AnalysisResult['terminationReason'] = budgetTerminationReason(completion.reason)
        ?? (completion.status === 'failed' ? 'execution_error'
          : completion.status === 'cancelled' ? 'timeout' : undefined);
      const findings = extractFindingsFromText(conclusion);
      const nativeResult: AnalysisResult = {
        sessionId, success: completion.status !== 'failed' && completion.status !== 'cancelled', findings,
        hypotheses: prep.hypotheses.map(h => toRuntimeProtocolHypothesis(h, 'pi-agent-core')),
        conclusion, turnIntent, completion,
        outputOrigin,
        confidence: estimateAnalysisConfidence({findings, partial}),
        rounds: actualRounds, totalDurationMs: Date.now() - startedAt,
        partial: partial || undefined, terminationReason,
        ...(terminationReason === 'user_requested' ? {terminationMessage: localize(outputLanguage,
          '已按请求提前总结；未完成的调查仍保持未知。',
          'Summarized early at your request; unfinished investigation remains unresolved.')} : {}),
        ...(prep.quickMode ? {quickRun: buildQuickRunReceipt({
          requestedMode: options.analysisMode ?? 'auto', turnIntent, budget: quickBudget,
          actualTurns: actualRounds, elapsedMs: Date.now() - startedAt,
          stopReason: quickStopReasonFromTermination({partial, terminationReason, actualTurns: actualRounds,
            targetTurns: quickBudget.targetTurns, hardCapTurns: quickBudget.hardCapTurns}),
          evidence: {frontendPrequeryInjected: prep.analysisRunSpec.traceContext.datasetCount},
          contextInjected: {conversationTurns: countCompletedQuickConversationTurns(prep.previousTurns),
            ...prep.quickMemoryContextCounts},
        })} : {}),
      };
      const projected = projectPiAnalysisResult(nativeResult, prep.sourceUse, {
        entry: 'runtime_draft', acceptedCandidate: completion, completion,
        outputOrigin: nativeResult.outputOrigin, turnIntent,
      });
      const result = projected.result;
      emitUpdate({type: 'progress', content: {phase: 'candidate_protocol',
        candidateProtocolDiagnostic: buildCandidateProtocolDiagnostic(inspectCandidateProtocol(result.conclusion), 'runtime_projected',
          candidateAttemptId === '1' ? 1 : 2, projected.conclusionProjection.disposition)}, timestamp: Date.now()});
      executionLease.throwIfAborted();
      prep.sessionContext.addTurn(query, {
        primaryGoal: query, aspects: [], expectedOutputType: 'diagnosis',
        complexity: prep.quickMode ? 'simple' : 'complex',
        followUpType: prep.previousTurns.length > 0 ? 'extend' : 'initial',
      }, bindMemoryResult({
        agentId: 'pi-agent-core', success: result.success, findings: result.findings,
        confidence: result.confidence, message: result.conclusion, partial: result.partial,
        terminationReason: result.terminationReason, terminationMessage: result.terminationMessage,
        completion: result.completion, conclusionContract: result.conclusionContract,
        sourceDerived: privateAnalysisContext || undefined,
        analysisContextFingerprint: options.analysisContextFingerprint,
      }), result.findings);
      const deadlineMs = getRunDeadlineMs();
      if (projected.deliveryContext) {
        attachFinalizationContext(result, {
          runId, sessionId, deadlineMs, turnIntent, strategyRegistry: intentResolver.strategyRegistry,
          traceIdentity: runTraceIdentity(traceId, options),
          deliveryContext: projected.deliveryContext,
          ...sourceUseFinalizationFields(prep.sourceUse),
          evidenceReadView: createPiEvidenceReadView(prep.artifactStore, runId, sessionId, traceId, options),
          ...(result.completion?.status === 'completed' && result.success && result.conclusion
            && result.outputOrigin !== 'runtime_fallback' ? {
              providerQuery: {text: prep.analysisRunSpec.query.text, analysisContextFingerprint: options.analysisContextFingerprint},
            } : {}),
        });
      }
      return result;
    }
  }

  private async prepareAnalysis(
    query: string,
    sessionId: string,
    traceId: string,
    options: AnalysisOptions,
    model: string | undefined,
    executionLease: RuntimeExecutionLease,
    turnIntent: AnalysisTurnIntent,
    policy: RuntimeTurnPolicy,
    strategyRegistry: ReadonlyStrategyRegistrySnapshot,
    analysisHistoryReader: AnalysisHistoryReader,
    work: PiRunWorkControl,
    toolObserver?: RuntimeToolObserver,
    canInvokeTool?: () => boolean,
    sceneDeadlineMs?: number,
    runAuthorization?: RunAuthorizationCheck,
  ): Promise<PiAnalysisPreparation> {
    work.assertActive();
    const outputLanguage = options.outputLanguage
      ?? parseOutputLanguage(this.env.SMARTPERFETTO_OUTPUT_LANGUAGE);
    const sceneType = turnIntent.sceneId;
    const sessionContext = sessionContextManager.getOrCreate(sessionId, traceId);
    const previousTurns = sessionContext.getAllTurns?.() ?? [];
    const quickMode = policy.budgetMode === 'quick';
    const analysisRunSpec = createAnalysisRunSpec({
      history: analysisHistoryReader.getTurns(),
      query,
      sessionId,
      traceId,
      options,
      runtimeSelection: this.selection,
      engineCapabilities: getProductionEngineCapabilities(this.selection.kind),
      sceneType,
      outputLanguage,
      resolvedMode: quickMode ? 'quick' : 'full',
      resolvedModel: model,
      budget: {
        model,
        maxTurns: resolveAgentRuntimeBudgetConfig(this.env).maxTurns,
        quickMaxTurns: resolveQuickTurnBudget({env: this.env}).hardCapTurns,
        quickTargetTurns: resolveQuickTurnBudget({env: this.env}).targetTurns,
        quickPathPerTurnMs: positiveIntegerEnv(this.env, ['AGENT_QUICK_PER_TURN_MS'], 40_000),
        classifierTimeoutMs: positiveIntegerEnv(this.env, ['AGENT_CLASSIFIER_TIMEOUT_MS'], 30_000),
      },
      turnIntent,
    });
    const selectionContext = analysisRunSpec.selection.present ? analysisRunSpec.selection.context : undefined;
    const selectedInput = {turnIntent, policy, strategyRegistry, selectionContext,
      referenceTraceId: options.referenceTraceId, tracePairContext: options.tracePairContext,
      conversationTraceAttached: conversationTraceAttachedOption(options)};
    const initializeSkills = async () => {
      await ensureSkillRegistryInitialized();
      work.assertActive();
      const skillExecutor = createSkillExecutor(this.traceProcessorService, undefined,
        {diagnosticFacts: skillResultFactsEnabled(this.env)});
      const effectiveSkillRegistry =
        resolveEffectiveSkillRegistryForRuntime(skillRegistry);
      const sceneCoverageRegistry = resolveSceneProductScope(options, {sessionId, traceId, runId: options.runId ?? ''})
        ? snapshotSceneCoverageRegistry(effectiveSkillRegistry, strategyRegistry, turnIntent.sceneId) : undefined;
      skillExecutor.registerSkills(sceneCoverageRegistry ? [...sceneCoverageRegistry.skills] : effectiveSkillRegistry.getAllSkills());
      skillExecutor.setFragmentRegistry(
        sceneCoverageRegistry ? new Map(sceneCoverageRegistry.fragments) : effectiveSkillRegistry.getFragmentCache(),
      );
      return {skillExecutor, effectiveSkillRegistry, sceneCoverageRegistry};
    };
    const initializeStore = () => {
      const artifactStore = resolveRuntimeEvidenceStore(options, {sessionId, traceId},
        () => this.artifactStores.get(sessionId) ?? new ArtifactStore());
      this.artifactStores.set(sessionId, artifactStore);
      return artifactStore;
    };
    let earlySkills: Awaited<ReturnType<typeof initializeSkills>> | undefined;
    let earlyStore: ArtifactStore | undefined;
    let selected: Awaited<ReturnType<typeof collectSelectedEvidenceForPrompt>> = {handled: false};
    if (shouldCollectSelectedEvidenceFoundation(selectedInput)) {
      earlySkills = await initializeSkills();
      earlyStore = initializeStore();
      selected = await collectSelectedEvidenceForPrompt({...selectedInput, runId: executionLease.key.runId!, traceId,
        skillRegistry: earlySkills.effectiveSkillRegistry, skillExecutor: earlySkills.skillExecutor,
        traceProcessorService: this.traceProcessorService, artifactStore: earlyStore, userPackageName: options.packageName,
        outputLanguage, canInvokeTool, executionLease: {signal: AbortSignal.any([executionLease.signal, work.signal])}, runAuthorization,
        deadlineMs: sceneDeadlineMs, runtimePerformance: scenePerformanceFromSink(options.runManifestAttributionSink)});
      work.assertActive();
    }
    const focusResult = await detectRunFocusApps({
      traceProcessorService: this.traceProcessorService, traceId, preflight: policy.preflight,
      selectionContext,
    });
    work.assertActive();
    const focusTarget = resolveFocusAppTarget({userPackageName: options.packageName, focusResult});
    const effectivePackageName = focusTarget.packageName;


    const {skillExecutor, effectiveSkillRegistry, sceneCoverageRegistry} = earlySkills ?? await initializeSkills();

    const ambiguousTarget = isAmbiguousFocusTarget(focusTarget);
    if (ambiguousTarget) this.architectureCache.delete(traceId);
    let architecture = architectureForPackage(this.architectureCache, traceId, effectivePackageName);
    if (!ambiguousTarget && !architecture && policy.preflight !== 'none') {
      try {
        architecture = await createArchitectureDetector().detect({
          traceId,
          traceProcessorService: this.traceProcessorService,
          packageName: effectivePackageName,
          signal: work.signal,
        });
        work.assertActive();
        if (architecture) this.restoreArchitectureCache(traceId, architecture);
      } catch (err) {
        work.assertActive();
        console.warn('[PiAgentCoreRuntime] Architecture detection failed:', (err as Error).message);
      }
    }
    work.assertActive();
    if (architecture && architecture.type !== 'UNKNOWN') {
      this.emit('update', {
        type: 'architecture_detected',
        content: { architecture },
        timestamp: Date.now(),
      });
    }

    let traceCompleteness: Awaited<ReturnType<typeof probeTraceCompleteness>> | undefined;
    if (policy.preflight !== 'none') {
      try {
        traceCompleteness = await probeTraceCompleteness(
          this.traceProcessorService,
          traceId,
          architecture?.type,
        );
        work.assertActive();
      } catch (err) {
        work.assertActive();
        console.warn('[PiAgentCoreRuntime] Trace completeness probe failed:', (err as Error).message);
      }
    }

    const entityStore = sessionContext.getEntityStore();

    const watchdogWarning: { current: string | null } = { current: null };
    const knowledgeScope = analysisRunSpec.scopes.knowledge;
    const recentSqlErrors = policy.allowNewEvidence ? loadLearnedSqlFixPairs(5, knowledgeScope) : [];
    const skillNotesBudget = createRuntimeSkillNotesBudget(quickMode);
    const pairInput = {
      traceProcessorService: this.traceProcessorService,
      currentTraceId: traceId,
      ...(options.referenceTraceId ? { referenceTraceId: options.referenceTraceId } : {}),
      ...(options.tracePairContext ? { tracePairContext: options.tracePairContext } : {}),
    };
    const comparisonContext = policy.allowMemoryPrefetch
      ? await buildRuntimeTracePairComparisonContext(pairInput)
      : buildRuntimeTracePairIdentityContext(pairInput);
    work.assertActive();
    let knowledgeBaseContext: string | undefined;
    if (policy.allowMemoryPrefetch) {
      try {
        const kb = await getExtendedKnowledgeBase();
        work.assertActive();
        knowledgeBaseContext = kb.getContextForAI(query, 8);
      } catch {
        work.assertActive();
        // Non-fatal. Pi can still use lookup_sql_schema/knowledge tools.
      }
    }
    work.assertActive();

    const artifactStore = earlyStore ?? initializeStore();
    // The detector's primary app becomes citable current-run evidence.
    const citedFocusTarget = registerFocusAppEvidence({store: artifactStore, traceId, focusResult, focusTarget});

    let notes = this.sessionNotes.get(sessionId);
    if (!notes) {
      notes = [];
      this.sessionNotes.set(sessionId, notes);
    }

    if (!this.sessionPlans.has(sessionId)) {
      this.sessionPlans.set(sessionId, { current: null, history: [] });
    }
    const analysisPlan = this.sessionPlans.get(sessionId)!;
    if (analysisPlan.current) {
      analysisPlan.history.push(analysisPlan.current);
      if (analysisPlan.history.length > 3) analysisPlan.history.shift();
    }
    analysisPlan.current = null;
    resetPrePlanToolCallsForNewRun(analysisPlan);

    if (!this.sessionHypotheses.has(sessionId)) {
      this.sessionHypotheses.set(sessionId, []);
    }
    const hypotheses = this.sessionHypotheses.get(sessionId)!;
    hypotheses.splice(0);

    if (!this.sessionUncertaintyFlags.has(sessionId)) {
      this.sessionUncertaintyFlags.set(sessionId, []);
    }
    const uncertaintyFlags = this.sessionUncertaintyFlags.get(sessionId)!;
    uncertaintyFlags.splice(0);

    // Producer notes on Skill results, once per run; absent when SMARTPERFETTO_SKILL_RESULT_FACTS is off.
    const skillResultNotes = createSkillResultNoteMemory(this.env);
    // Product-owned scene entry evidence settles before any acquisition-capable MCP server exists.
    const sceneEvidence = selected.handled ? selected.data : await collectSceneEvidenceForPrompt({runId: executionLease.key.runId!, traceId, turnIntent, skillResultNotes,
      evidenceFirst: evidenceFirstEnabled(this.env),
      referenceTraceId: options.referenceTraceId, tracePairContext: options.tracePairContext, conversationTraceAttached: conversationTraceAttachedOption(options),
      policy, strategyRegistry, skillRegistry: effectiveSkillRegistry, skillExecutor,
      traceProcessorService: this.traceProcessorService, artifactStore, focusTarget, userPackageName: options.packageName,
      selectionContext, outputLanguage, canInvokeTool, executionLease, runAuthorization,
      deadlineMs: sceneDeadlineMs, runtimePerformance: scenePerformanceFromSink(options.runManifestAttributionSink)});
    work.assertActive();
    const sceneRunContext = await activateSceneRuntime(options, {sessionId, traceId, runId: options.runId ?? '',
      deadlineMs: sceneDeadlineMs ?? 0, traceProcessorService: this.traceProcessorService,
      artifactStore, sceneCoverageRegistry, signal: work.signal, canInvokeTool});
    work.assertActive();
    const { toolDefinitions, sourceUse, sourceAuthorization } = createClaudeMcpServer({
      sceneRunContext,
      runId: executionLease.key.runId!,
      toolObserver, canInvokeTool, runAuthorization, analysisHistoryReader,
      conversationTraceAttached: conversationTraceAttachedOption(options),
      runManifestAttributionSink: options.runManifestAttributionSink,
      sessionId,
      traceId,
      userQuery: query,
      traceProcessorService: this.traceProcessorService,
      skillExecutor,
      packageName: effectivePackageName,
      focusTarget,
      emitUpdate: (update) => this.emit('update', update),
      onSkillResult: (result) => {
        captureSkillDisplayEntities(result.displayResults, entityStore, 'pi-agent-core');
      },
      analysisNotes: notes,
      artifactStore,
      cachedArchitecture: architecture,
      recentSqlErrors,
      analysisPlan,
      watchdogWarning,
      hypotheses,
      sceneType,
      uncertaintyFlags,
      lightweight: usesLightweightToolCatalog(policy),
      allowNewEvidence: policy.allowNewEvidence,
      strategyRegistry,
      skillNotesBudget,
      skillResultNotes,
      outputLanguage,
      knowledgeScope,
      durableLearning: resolveDurableLearningPermission(options),
      codeAwareMode: options.codeAwareMode,
      codebaseIds: options.codebaseIds,
      knowledgeSourceIds: options.knowledgeSourceIds,
      sourceDepthDecision: runtimeSourceDepth(policy, options),
      analysisContextFingerprint: options.analysisContextFingerprint,
      referenceTraceId: options.referenceTraceId,
      ...(comparisonContext ? { comparisonContext } : {}),
    });
    const allowedToolNames = new Set(toolDefinitions.map(definition => definition.name));
    const investigationAcquisition = prepareInvestigationAcquisition({env: this.env, intent: turnIntent, strategyRegistry,
      readEvidence: () => observeRuntimeInvestigationEvidence(artifactStore,
        piEvidenceReadOptions(executionLease.key.runId!, sessionId, traceId, options))});
    const tools = toolDefinitions.map(definition => (
      createPiAgentCoreToolFromSharedSpec(definition.shared, {
        allowedToolNames,
        runtimeKind: this.selection.kind,
        analysisPlan,
        onPhaseAutoCompleted: phase => this.emit('update', {
          type: 'plan_phase_updated',
          content: planPhaseUpdatedContent({phaseId: phase.id, phaseName: phase.name, status: 'completed', summary: phase.summary, origin: 'auto'}),
          timestamp: Date.now(),
        }),
      })
    ));

    let prompt = query;
    const historyContext = renderAnalysisHistoryContext(analysisHistoryReader.getTurns(), {outputLanguage});
    if (historyContext) prompt = `${historyContext}\n\n${prompt}`;
    if (analysisRunSpec.traceContext.promptSection) {
      prompt = `${analysisRunSpec.traceContext.promptSection}\n\n${prompt}`;
    }
    const memoryContext = buildRuntimeMemoryContext({
      allowMemoryPrefetch: policy.allowMemoryPrefetch, sceneType, architectureType: architecture?.type,
      packageName: effectivePackageName, knowledgeScope, outputLanguage,
    });
    const traceInfo = this.traceProcessorService.getTrace(traceId);
    const systemPromptEnv = normalizeOptionalString(this.env[PI_AGENT_CORE_SYSTEM_PROMPT_ENV]);
    const analysisContext: ClaudeAnalysisContext = {
      query, turnIntent, strategyRegistry, onDemandContext: policy.onDemandContext,
      architecture,
      packageName: effectivePackageName,
      focusTarget: citedFocusTarget,
      ...(sceneEvidence ? {sceneEvidence} : {}),
      ...(investigationAcquisition ? {investigationAcquisition} : {}),
      knowledgeBaseContext,
      sceneType,
      sqlErrorFixPairs: recentSqlErrors
        .filter((entry: any) => entry.fixedSql)
        .slice(-3)
        .map((entry: any) => ({
          errorSql: entry.errorSql,
          errorMessage: entry.errorMessage,
          fixedSql: entry.fixedSql,
          memoryAuthority: entry.memoryAuthority ?? entry.learningAdmission?.memoryAuthority,
          sourceRunIds: entry.sourceRunIds ?? (entry.learningAdmission ? [entry.learningAdmission.runId] : undefined),
        })),
      ...memoryContext,
      selectionContext,
      traceCompleteness,
      traceOs: traceInfo?.traceOs,
      traceFormat: traceInfo?.traceFormat,
      outputLanguage,
      codeAwareMode: options.codeAwareMode,
      codebaseIds: options.codebaseIds,
      sourceAuthorization,
      ...(comparisonContext ? { comparison: comparisonContext } : {}),
    };
    const sharedSystemPrompt = buildSystemPrompt(analysisContext);
    return {
      systemPrompt: systemPromptEnv
        ? `${sharedSystemPrompt}\n\n${systemPromptEnv}`
        : sharedSystemPrompt,
      prompt,
      tools,
      allowedToolNames,
      quickMode,
      turnIntent,
      policy,
      sceneType,
      packageName: effectivePackageName,
      architecture,
      sessionContext,
      previousTurns,
      analysisPlan,
      notes,
      hypotheses,
      uncertaintyFlags,
      analysisRunSpec,
      sourceUse,
      artifactStore,
    };
  }

  restoreArchitectureCache(traceId: string, architecture: ArchitectureInfo): void {
    restoreArchitectureObservation(this.architectureCache, traceId, architecture);
  }

  getCachedArchitecture(traceId: string): ArchitectureInfo | undefined {
    return getLruCacheEntry(this.architectureCache, traceId);
  }

  getSessionNotes(sessionId: string): AnalysisNote[] {
    return this.sessionNotes.get(sessionId) || [];
  }

  getSessionPlan(sessionId: string): AnalysisPlanV3 | null {
    return this.sessionPlans.get(sessionId)?.current ?? null;
  }

  getSessionUncertaintyFlags(sessionId: string): UncertaintyFlag[] {
    return this.sessionUncertaintyFlags.get(sessionId) || [];
  }

  takeSnapshot(
    sessionId: string,
    traceId: string,
    sessionFields: SessionFieldsForSnapshot,
  ): SessionStateSnapshot {
    const privateKnowledge = analysisHasPrivateContext(sessionFields);
    const durableFields = projectSessionFieldsForDurableSnapshot(sessionFields);
    const planState = this.sessionPlans.get(sessionId);
    const artifactStore = this.artifactStores.get(sessionId);
    return {
      version: 1,
      snapshotTimestamp: Date.now(),
      sessionId,
      traceId,
      ...durableFields,
      analysisNotes: privateKnowledge ? [] : this.sessionNotes.get(sessionId) || [],
      analysisPlan: privateKnowledge ? null : planState?.current ?? null,
      planHistory: privateKnowledge ? [] : planState?.history ?? [],
      uncertaintyFlags: privateKnowledge ? [] : this.sessionUncertaintyFlags.get(sessionId) || [],
      claudeHypotheses: privateKnowledge ? undefined : this.sessionHypotheses.get(sessionId) || undefined,
      architecture: getLruCacheEntry(this.architectureCache, traceId),
      engineState: createPiAgentCoreSnapshotEngineState({
        providerId: sessionFields.agentRuntimeProviderId,
        providerSnapshotHash: sessionFields.agentRuntimeProviderSnapshotHash,
      }),
      agentRuntimeKind: PI_AGENT_CORE_RUNTIME_KIND,
      agentRuntimeProviderId: sessionFields.agentRuntimeProviderId,
      agentRuntimeProviderSnapshotHash: sessionFields.agentRuntimeProviderSnapshotHash,
      artifacts: privateKnowledge ? undefined : artifactStore?.serialize(),
    };
  }

  restoreFromSnapshot(sessionId: string, traceId: string, snapshot: SessionStateSnapshot): void {
    if (snapshot.analysisNotes.length > 0) {
      this.sessionNotes.set(sessionId, [...snapshot.analysisNotes]);
    }
    if (snapshot.analysisPlan || snapshot.planHistory.length > 0) {
      this.sessionPlans.set(sessionId, {
        current: snapshot.analysisPlan,
        history: snapshot.planHistory,
      });
    }
    if (snapshot.claudeHypotheses && snapshot.claudeHypotheses.length > 0) {
      this.sessionHypotheses.set(sessionId, [...snapshot.claudeHypotheses]);
    }
    if (snapshot.uncertaintyFlags.length > 0) {
      this.sessionUncertaintyFlags.set(sessionId, [...snapshot.uncertaintyFlags]);
    }
    if (snapshot.artifacts && snapshot.artifacts.length > 0) {
      this.artifactStores.set(sessionId, ArtifactStore.fromSnapshot(snapshot.artifacts));
    }
    if (snapshot.architecture) {
      this.restoreArchitectureCache(traceId, snapshot.architecture);
    }
  }

  reset(): void {
    this.executionGuard.clear();
    for (const agent of this.activeAgents.values()) {
      agent.reset();
    }
    this.activeAgents.clear();
    this.summaryRequests.clear();
    this.architectureCache.clear();
    this.providerRuntimeCache.clear();
    this.moduleRuntimeCache.clear();
    this.removeAllListeners();
  }

  abortActiveRun(): void {
    for (const agent of this.activeAgents.values()) {
      agent.abort();
    }
  }

  abortSession(sessionId: string): void {
    void this.executionGuard
      .abortSession(sessionId, `Runtime analysis aborted for session ${sessionId}`)
      .catch(() => undefined);
    this.activeAgents.get(sessionId)?.abort();
  }

  requestSummary(sessionId: string, runId: string): boolean {
    const request = this.summaryRequests.get(sessionId);
    if (!request || request.runId !== runId || !request.accepting || request.signal.aborted) return false;
    if (!request.controller.signal.aborted) request.controller.abort(new PiSummaryRequestedError());
    return true;
  }

  cleanupSession(sessionId: string): void {
    this.abortSession(sessionId);
    this.activeAgents.delete(sessionId);
    this.artifactStores.delete(sessionId);
    this.sessionNotes.delete(sessionId);
    this.sessionPlans.delete(sessionId);
    this.sessionHypotheses.delete(sessionId);
    this.sessionUncertaintyFlags.delete(sessionId);
  }
}

export function createPiAgentCoreRuntime(
  input: RuntimeFactoryInput,
  options: PiAgentCoreRuntimeOptions = {},
): IOrchestrator {
  const runtimeOptions: PiAgentCoreRuntimeOptions = {
    ...options,
    env: options.env ?? input.env,
  };
  return new PiAgentCoreRuntime(
    input.traceProcessorService,
    input.selection.kind === PI_AGENT_CORE_RUNTIME_KIND
      ? input.selection as RuntimeSelection<PiAgentCoreRuntimeKind>
      : { kind: PI_AGENT_CORE_RUNTIME_KIND, source: 'env' },
    runtimeOptions,
  );
}
