// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

/**
 * claudeMcpServer unit tests
 *
 * Tests MCP tool registration and key validation logic:
 * - Optional planning with submitted-plan evidence/revision checks
 * - submit_plan scene template validation
 * - Hypothesis lifecycle (submit → resolve)
 * - Analysis notes (write_analysis_note)
 * - write_analysis_note cap (20)
 * - flag_uncertainty (non-blocking)
 * - revise_plan (preserves completed phases)
 * - Tool count and allowedTools auto-derivation (P2-G1)
 *
 * The MCP server is tested by directly invoking tool handlers returned from
 * the SDK mock's `tool()` function.
 */

import { jest, describe, it, expect } from '@jest/globals';
import * as producerCatalog from '../../services/skillEngine/investigationProducerCatalog';
import {createOpenAIToolsFromMcpDefinitions} from '../../agentRuntime/engines/openai/openAiToolAdapter';
import {createPiAgentCoreToolFromSharedSpec} from '../../agentRuntime/engines/pi/piAgentCoreRuntime';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import type {QueryResult} from '../../services/traceProcessorService';
import {OriginalTraceEvidenceRefusal, OriginalTraceEvidenceQueryUnknownError, type OriginalTraceEvidenceQueryOptions} from '../../services/originalTraceEvidence';
import {withMemoryConsumption, withdrawMemory, MAX_MEMORY_SOURCE_RUN_IDS, memoryGovernancePath} from '../../services/memory/memoryGovernance';
import {StoreUnreadableError} from '../../utils/storedData';
import {createRuntimeRunAuthorization} from '../../agentRuntime/runAuthorizationFence';
import {RuntimeExecutionGuard} from '../../agentRuntime/runtimeExecutionGuard';
import {getDefaultCodebaseRegistry, resetDefaultCodebaseRegistryForTests} from '../../services/codebase/defaultCodebaseServices';
import {resolveKnowledgeScope} from '../../services/scopedKnowledgeStore';
import {summarizeToolCallInput} from '../toolCallSummary';
import type {SkillDefinition} from '../../services/skillEngine/types';
import type { AnalysisPlanV3, AnalysisNote, Hypothesis, TracePairContext, UncertaintyFlag } from '../types';
import type { OutputLanguage } from '../outputLanguage';
import {withEffectiveRuntimeRegistrySnapshot, type ReadonlyStrategyRegistrySnapshot} from '../../services/selfEvolution/effectiveRuntimeRegistryContext';
import {getExactProcessScopeSupport} from '../../services/skillEngine/processScopeSql';
import {
  clearCodeAwareOutputGuards,
  sanitizeCodeAwareText,
} from '../../services/security/codeAwareOutputRegistry';
import {projectPrivateStructuredValue} from '../../services/security/privateAnalysisProjection';
import {buildStrategyRegistrySnapshotFromDefinitions, getRegisteredScenes} from '../strategyLoader';
import {recordPlanOrPrePlanToolCall} from '../planToolCallRecorder';
import {planPhaseUpdatedContent} from '../planPhaseEvents';
import {MODEL_ROW_PAGE_MAX_BYTES} from '../../agentRuntime/runtimeLimits';
import {decodeRuntimeToolResult, readRuntimeToolResultFacts} from '../../agentRuntime/runtimeToolResult';
import * as runtimeToolSpec from '../../agentRuntime/runtimeToolSpec';
import {createClaudeSdkMcpServer} from '../../agentRuntime/engines/claude/claudeSdkTools';
import {sanitizeSourceReference} from '../../services/codebase/sourceUseDecision';
import {verifySourceClaimBindings} from '../../services/codebase/sourceClaimVerifier';
import * as resolvedAnalysisContext from '../../services/resolvedAnalysisContext';
import * as criticalPathAnalyzer from '../../services/criticalPathAnalyzer';
import {isPolicyRefusalResult} from '../toolNarration';
import {NO_PRIVATE_CONTEXT, privateContextRestrictsAudience} from '../../services/security/analysisPrivateContext';
import {caseInjectionRef} from '../../services/caseEvolution/caseInjection';
import {caseCurationGrantForMarkdownIngest} from '../../services/security/caseCuration';
import {writeCaseFileWithoutAttestations} from '../../../tests/helpers/caseStoreFixture';
import {CaseLibrary} from '../../services/caseLibrary';

// ── Mock dependencies ────────────────────────────────────────────────────

// Mock modules that claudeMcpServer imports
jest.mock('../../services/skillEngine/skillAnalysisAdapter', () => ({
  getSkillAnalysisAdapter: jest.fn(() => ({
    adaptSkillResult: jest.fn((r: any) => r),
    setSkillRegistry: jest.fn(),
    listSkills: jest.fn(async () => [
      { id: 'scrolling_analysis', displayName: 'Scrolling Analysis', description: 'Analyze scrolling jank', type: 'composite', keywords: ['scroll', 'jank'] },
      { id: 'cpu_analysis', displayName: 'CPU Analysis', description: 'Analyze CPU usage', type: 'atomic', keywords: ['cpu'] },
    ]),
  })),
  createSkillAnalysisAdapter: jest.fn(() => ({
    adaptSkillResult: jest.fn((r: any) => r),
    setSkillRegistry: jest.fn(),
    listSkills: jest.fn(async () => [
      { id: 'scrolling_analysis', displayName: 'Scrolling Analysis', description: 'Analyze scrolling jank', type: 'composite', keywords: ['scroll', 'jank'] },
      { id: 'cpu_analysis', displayName: 'CPU Analysis', description: 'Analyze CPU usage', type: 'atomic', keywords: ['cpu'] },
    ]),
  })),
}));

jest.mock('../../agent/detectors/architectureDetector', () => ({
  createArchitectureDetector: jest.fn(() => ({
    detect: jest.fn(async () => ({ type: 'Standard', confidence: 0.9 })),
  })),
}));

jest.mock('../../services/skillEngine/skillLoader', () => ({
  skillRegistry: {
    getSkill: jest.fn((name: string) => ({
      type: 'atomic',
      name,
      identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''},
      ...(name === 'blocking_chain_analysis' ? {
        inputs: [
          {name: 'process_name', type: 'string', required: true},
          {name: 'start_ts', type: 'timestamp', required: true},
          {name: 'end_ts', type: 'timestamp', required: true},
        ],
      } : {}),
    })),
    getSkillOrigin: jest.fn((name: string) => ({
      origin: name.endsWith('_identity_skill') ? 'external_pack' : 'built_in',
    })),
    getVendorOverride: jest.fn(() => undefined),
    hasVendorOverrides: jest.fn(() => false),
    getAllSkills: jest.fn(() => [
      { name: 'scrolling_analysis', type: 'composite', description: 'Scrolling analysis' },
      { name: 'cpu_analysis', type: 'atomic', description: 'CPU analysis' },
    ]),
  },
}));

jest.mock('../../services/skillPacks/workspaceSkillRegistryProvider', () => ({
  getWorkspaceSkillRegistry: jest.fn(),
}));

jest.mock('../artifactStore', () => ({
  ArtifactStore: jest.fn().mockImplementation(() => ({
    _artifacts: new Map<string, any>(),
    _counter: 0,
    store: jest.fn(function(this: any, entry: any) {
      const id = `art-${++this._counter}`;
      this._artifacts.set(id, { id, ...entry });
      return id;
    }),
    generateCompactSummary: jest.fn(function(this: any, id: string) {
      const artifact = this._artifacts.get(id) || {};
      return {
        id,
        stepId: artifact.stepId || 'result',
        title: artifact.title || 'Result',
        rowCount: artifact.data?.rows?.length ?? 0,
        ...(artifact.planPhaseId ? { planPhaseId: artifact.planPhaseId } : {}),
        ...(artifact.planPhaseTitle ? { planPhaseTitle: artifact.planPhaseTitle } : {}),
        ...(artifact.traceProvenance?.traceSide ? { traceSide: artifact.traceProvenance.traceSide } : {}),
        ...(artifact.traceProvenance?.traceId ? { traceId: artifact.traceProvenance.traceId } : {}),
        ...(artifact.queryReview ? { queryReview: artifact.queryReview } : {}),
        ...(artifact.executionStatus ? { executionStatus: artifact.executionStatus } : {}),
        ...(artifact.executionMessage ? { executionMessage: artifact.executionMessage } : {}),
        ...(artifact.executionError ? { executionError: artifact.executionError } : {}),
        ...(artifact.modelProjection ? {modelProjection: artifact.modelProjection} : {}),
      };
    }),
    updateQueryReview: jest.fn(function(
      this: { _artifacts: Map<string, { queryReview?: unknown }> },
      id: string,
      queryReview: unknown,
    ) {
      const artifact = this._artifacts.get(id);
      if (!artifact || !queryReview) return false;
      artifact.queryReview = queryReview;
      return true;
    }),
    fetch: jest.fn(function(this: any, id: string, detail: string, offset?: number, limit?: number) {
      const artifact = this._artifacts.get(id);
      const rows = artifact?.data?.rows || [[1], [2]];
      const columns = artifact?.data?.columns || ['value'];
      if (detail === 'summary') {
        return {
          id,
          skillId: artifact?.skillId,
          stepId: artifact?.stepId,
          title: artifact?.title,
          rowCount: rows.length,
          columns,
          sampleRow: rows[0],
          aggregate: {
            analyzedRowCount: rows.length,
            totalRowCount: rows.length,
            complete: true,
          },
          diagnosticCount: Array.isArray(artifact?.diagnostics) ? artifact.diagnostics.length : 0,
          planPhaseId: artifact?.planPhaseId,
          planPhaseTitle: artifact?.planPhaseTitle,
          planPhaseGoal: artifact?.planPhaseGoal,
          sourceToolCallId: artifact?.sourceToolCallId,
          identityResolution: artifact?.identityResolution,
          queryReview: artifact?.queryReview,
          executionStatus: artifact?.executionStatus,
          executionMessage: artifact?.executionMessage,
          executionError: artifact?.executionError,
          modelProjection: artifact?.modelProjection,
        };
      }
      const effectiveOffset = offset ?? 0;
      const effectiveLimit = limit ?? 50;
      return {
        id,
        skillId: artifact?.skillId,
        stepId: artifact?.stepId,
        title: artifact?.title,
        columns,
        rows: rows.slice(effectiveOffset, effectiveOffset + effectiveLimit),
        totalRows: rows.length,
        offset: effectiveOffset,
        limit: effectiveLimit,
        hasMore: effectiveOffset + effectiveLimit < rows.length,
        detail,
        diagnostics: artifact?.diagnostics,
        planPhaseId: artifact?.planPhaseId,
        planPhaseTitle: artifact?.planPhaseTitle,
        planPhaseGoal: artifact?.planPhaseGoal,
        sourceToolCallId: artifact?.sourceToolCallId,
        paramsHash: artifact?.paramsHash,
        identityResolution: artifact?.identityResolution,
        traceSide: artifact?.traceProvenance?.traceSide,
        traceId: artifact?.traceProvenance?.traceId,
        traceProvenance: artifact?.traceProvenance,
        queryReview: artifact?.queryReview,
        executionStatus: artifact?.executionStatus,
        executionMessage: artifact?.executionMessage,
        executionError: artifact?.executionError,
        modelProjection: artifact?.modelProjection,
      };
    }),
    get: jest.fn(function(this: any, id: string) {
      return this._artifacts.get(id) || null;
    }),
    list: jest.fn(function(this: any) {
      return [...this._artifacts.values()];
    }),
    serialize: jest.fn(function(this: any) {
      return [...this._artifacts.values()];
    }),
  })),
}));

jest.mock('../sqlSummarizer', () => ({
  summarizeSqlResult: jest.fn((columns: string[] = ['col1'], rows: any[][] = [[1]]) => ({
    totalRows: rows.length,
    columns,
    columnStats: {},
    rowShape: 'indexed_rows@1',
    sampleRows: rows.slice(0, 10).map((values, rowIndex) => ({rowIndex, values})),
  })),
}));

jest.mock('../analysisPatternMemory', () => ({
  patternMemoryReference: (entry: unknown) => jest.requireActual<typeof import('../analysisPatternMemory')>('../analysisPatternMemory')
    .patternMemoryReference(entry as never),
  matchPatterns: jest.fn(() => []),
  matchNegativePatterns: jest.fn(() => []),
  extractTraceFeatures: jest.fn(() => ['arch:Standard']),
}));

// Mock the schema index loading (it reads a JSON file at import time)
jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  const schemaFixture = JSON.stringify({
    version: '1',
    generatedAt: '',
    templates: [{
      id: 'metric.android.android_frame_timeline_metric_per_process',
      name: 'android_frame_timeline_metric_per_process',
      category: 'android',
      type: 'view',
      description: 'View: android_frame_timeline_metric_per_process',
      requiredMetric: 'android/android_frame_timeline_metric.sql',
      setupSql: "SELECT RUN_METRIC('android/android_frame_timeline_metric.sql');",
      dependencies: ['metric:android/android_frame_timeline_metric.sql'],
      columns: [
        { name: 'total_frames', type: 'UNKNOWN' },
        { name: 'weighted_missed_frames', type: 'UNKNOWN' },
        { name: 'weighted_missed_app_frames', type: 'UNKNOWN' },
        { name: 'weighted_missed_sf_frames', type: 'UNKNOWN' },
      ],
    }],
  });
  return {
    ...actual,
    existsSync: jest.fn((...args: unknown[]) => {
      const p = args[0] as string;
      if (typeof p === 'string' && p.includes('perfettoSqlIndex')) return false;
      if (typeof p === 'string' && p.includes('sql_learning')) return false;
      return (actual as any).existsSync(p);
    }),
    readFileSync: jest.fn((...args: unknown[]) => {
      const p = args[0] as string;
      if (typeof p === 'string' && p.includes('perfettoSqlIndex.light.json')) return schemaFixture;
      if (typeof p === 'string' && p.includes('perfettoSqlIndex')) return '{"version":"1","generatedAt":"","templates":[]}';
      if (typeof p === 'string' && p.includes('sql_learning') && p.endsWith('error_fix_pairs.json')) return '[]';
      return (actual as any).readFileSync(p, args[1]);
    }),
  };
});

import {
  createClaudeMcpServer,
  MCP_NAME_PREFIX,
  loadLearnedSqlFixPairs,
  normalizeOptionalToolString,
} from '../claudeMcpServer';
import {requirePromptSegment} from '../strategyLoader';
import {resolveRuntimeToolConcurrencyPolicy} from '../../agentRuntime/runtimeToolConcurrency';
import {
  admitLearnedEntry,
  resolveDurableLearningPermission,
  withDurableLearningPermission,
  type DurableLearningPermission,
} from '../../services/security/durableLearning';
import {matchPatterns} from '../analysisPatternMemory';
import {ProjectMemory} from '../projectMemory';
import * as skillNotesInjector from '../selfImprove/skillNotesInjector';
import {patternMemoryContentHash} from '../../services/selfEvolution/memoryIdentity';
import {normalizeWaitChainSelectors} from '../../services/criticalPathSelectors';
import {createJsonSchemaFromZodRawShape} from '../../agentRuntime/runtimeToolSpec';
import {SMARTPERFETTO_ADMITTED_RUNTIME_CANDIDATES_ENV} from '../../agentRuntime/runtimeCandidateAdmission';
import {createRuntimePerformanceRecorder} from '../../agentRuntime/runtimePerformance';
import { ArtifactStore } from '../artifactStore';
import { createArchitectureDetector } from '../../agent/detectors/architectureDetector';
import { createSkillAnalysisAdapter } from '../../services/skillEngine/skillAnalysisAdapter';
import {skillRegistry} from '../../services/skillEngine/skillLoader';
import { getWorkspaceSkillRegistry } from '../../services/skillPacks/workspaceSkillRegistryProvider';
import {
  ANALYSIS_RESULT_SNAPSHOT_SCHEMA_VERSION,
  type AnalysisResultSnapshot,
} from '../../types/multiTraceComparison';
import type { TraceSimilaritySnapshotRepository } from '../../services/similarity/similarityService';
import {RagStore} from '../../services/ragStore';
import * as ragLookupFilter from '../../services/rag/lookupResponseFilter';
import {ExternalKnowledgeSourceRegistry} from '../../services/externalKnowledgeSourceRegistry';
import {DocumentCollectionIngester} from '../../services/knowledge/documentCollectionIngester';
import {removeKnowledgeSource} from '../../services/knowledge/knowledgeSourceRemoval';
import {DocumentCollectionStore} from '../../services/knowledge/documentCollectionStore';
import {CodebaseRegistry} from '../../services/codebase/codebaseRegistry';
import {projectToolResultForExternalSurface} from '../../services/rag/toolResultProjectionFilter';
import {parseSourceDepthPolicy, type SourceDepth, type SourceDepthDecisionV1, type SourceDepthPolicy} from '../../services/codebase/sourceDepthPolicy';
import {CodeLookupLedger} from '../../services/codebase/codeLookupLedger';
import {PatchProposer} from '../../services/codebase/patchProposer';
import type {OnDemandSourceAccessService} from '../../services/codebase/onDemandSourceAccess';
import type {
  CodeGraphNavigationResult,
  CodeGraphNavigator,
} from '../../services/codebase/gitNexusCodeGraphNavigator';
import {makeSparkProvenance, type CaseNode} from '../../types/sparkContracts';
import {
  assertEvaluationExposureMatchesContract,
  createEvaluationRoleInjectionContract,
  registerEvaluationInjection,
  sealEvaluationExposureReceipt,
  withEvaluationInjectionContext,
} from '../../services/selfEvolution/evaluationInjectionContext';
import {DeterministicFixtureSourceAccessService} from '../../testSupport/deterministicFixtureSourceAccess';
import type {RunManifestAttributionSink} from '../../types/selfEvolution';
import {resolveFocusAppTarget, type FocusAppTarget} from '../../agentRuntime/focusAppTarget';
import {createAnalysisHistoryReader, type AnalysisHistoryReader} from '../../agentRuntime/analysisHistory';
import {expectRuntimeVendorHintParity} from '../../agentRuntime/__tests__/vendorHintParityFixture';

// ── Helpers ──────────────────────────────────────────────────────────────

type ToolDef = { name: string; description?: string; schema?: Record<string, any>; handler: (...args: any[]) => any };

/**
 * A registry whose every listed codebase has an active retrieval index and a
 * GitNexus marker in a live root, so the run offers its graph and index tools.
 * Graph and index tools are registered only for such codebases.
 */
const capableCodebaseRoots: string[] = [];
afterAll(() => {
  for (const root of capableCodebaseRoots) fs.rmSync(root, {recursive: true, force: true});
});

function capableCodebaseRegistry(ids: readonly string[], kind = 'app_source') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-capable-codebase-')));
  capableCodebaseRoots.push(root);
  fs.mkdirSync(path.join(root, '.gitnexus'));
  const refFor = (codebaseId: string) => ({
    codebaseId, kind, displayName: codebaseId, rootPath: root, rootRealpath: root, rootAuthorization: 'native_picker',
    lifecycleState: 'active', consent: {sendToProvider: true}, indexGeneration: 1,
    activeIndexState: 'active', activeGeneration: `${codebaseId}-generation`, contentFingerprint: 'a'.repeat(64),
    chunkCount: 1, createdAt: 1, updatedAt: 1,
  });
  return {
    get: (codebaseId: string) => ids.includes(codebaseId) ? refFor(codebaseId) : undefined,
    list: () => [],
  };
}

/** A store that holds the fake registry's indexes and matches nothing. */
function emptyIndexedStore() {
  return {search: jest.fn((query: string, options?: {kinds?: string[]}) => ({
    ...makeSparkProvenance({source: 'empty-indexed-store'}), query, results: [],
    probed: options?.kinds ?? [], retrievedAt: Date.now()}))};
}

/** Gives a registered codebase an active retrieval index, so the run offers its index tools. */
function activateTestIndex(
  registry: CodebaseRegistry,
  ref: {codebaseId: string; indexGeneration: number},
  scope: {tenantId?: string; workspaceId?: string; userId?: string} = {},
  activeGeneration = 'test-generation',
) {
  return registry.activateIndexGeneration(ref.codebaseId, scope, ref.indexGeneration, {lastIngestStatus: 'ok',
    activeGeneration, contentFingerprint: 'a'.repeat(64), chunkCount: 1});
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return {promise, resolve, reject};
}

function createTestServer(options: {
  emitUpdates?: boolean;
  runId?: string;
  canInvokeTool?: () => boolean;
  runAuthorization?: any;
  referenceTraceId?: string;
  sceneType?: any;
  lightweight?: boolean;
  allowNewEvidence?: boolean;
  strategyRegistry?: ReadonlyStrategyRegistrySnapshot;
  conversationTraceAttached?: boolean;
  userQuery?: string;
  cachedArchitecture?: any;
  codeAwareMode?: any;
  codebaseIds?: string[];
  codebaseRegistry?: any;
  codeLookupLedger?: CodeLookupLedger;
  codeGraphNavigator?: CodeGraphNavigator;
  onDemandSourceAccess?: Pick<OnDemandSourceAccessService, 'search' | 'read'>;
  caseLibrary?: any;
  ragStore?: any;
  externalKnowledgeRegistry?: any;
  documentCollectionStore?: DocumentCollectionStore;
  knowledgeSourceIds?: string[];
  analysisResultSnapshotRepository?: TraceSimilaritySnapshotRepository;
  knowledgeScope?: { tenantId: string; workspaceId: string; userId?: string };
  sessionId?: string;
  tracePairContext?: TracePairContext;
  packageName?: string;
  focusTarget?: FocusAppTarget;
  referencePackageName?: string;
  referenceFocusTarget?: FocusAppTarget;
  artifactStore?: any;
  outputLanguage?: OutputLanguage;
  runManifestAttributionSink?: RunManifestAttributionSink;
  analysisHistoryReader?: AnalysisHistoryReader;
  sourceDepth?: SourceDepth;
  sourceDepthDecision?: SourceDepthDecisionV1;
  sourceDepthPolicy?: SourceDepthPolicy;
  durableLearning?: DurableLearningPermission;
  skillNotesBudget?: Parameters<typeof createClaudeMcpServer>[0]['skillNotesBudget'];
} = {}) {
  const analysisNotes: AnalysisNote[] = [];
  const hypotheses: Hypothesis[] = [];
  const uncertaintyFlags: UncertaintyFlag[] = [];
  const analysisPlan: { current: AnalysisPlanV3 | null } = { current: null };
  const watchdogWarning: { current: string | null } = { current: null };
  // A partial store mock stands for a store that holds every chunk its
  // registry indexed; a real RagStore counts what it actually holds.
  if (options.ragStore && !('countCodebaseGenerationChunks' in options.ragStore)) {
    options.ragStore.countCodebaseGenerationChunks = () => Number.MAX_SAFE_INTEGER;
  }
  const emittedUpdates: any[] = [];

  const mockTpService = {
    query: jest.fn(async (_traceId: string, _sql: string): Promise<QueryResult> => ({ columns: ['id'], rows: [[1]], durationMs: 5 })),
    queryOriginalTraceEvidence: jest.fn(async (_traceId: string, _sql: string, queryOptions: OriginalTraceEvidenceQueryOptions): Promise<QueryResult> => {
      queryOptions.assertAuthorized();
      return {columns: ['dur'], rows: [[33]], durationMs: 5};
    }),
  };
  const mockSkillExecutor = {
    prepareInvocation: jest.fn(async (_skillId: string, _traceId: string, params: Record<string, any> = {}, inherited: Record<string, any> = {}) =>
      ({ allowed: true, params, inherited, config: { policy: 'none' as const } })),
    execute: jest.fn(async (
      skillId: string,
      _traceId: string,
      _params?: Record<string, any>,
      _overrides?: Record<string, any>,
    ) => ({
      skillId,
      success: true,
      displayResults: [{
        stepId: 'result',
        title: 'Result',
        layer: 'list',
        format: 'table',
        data: { rows: [[1]], columns: ['a'] },
      }],
      diagnostics: [],
      executionTimeMs: 5,
    })),
    executeCompositeSkill: jest.fn(async () => ({
      success: true,
      displayResults: [{ stepId: 'result', title: 'Result', layer: 'list', format: 'table', data: { rows: [[1]], columns: ['a'] } }],
      layers: {},
    })),
    replaceRegisteredSkills: jest.fn(),
    registerSkills: jest.fn(),
    registerSkill: jest.fn(),
    setFragmentRegistry: jest.fn(),
    setRunManifestAttributionSink: jest.fn(),
  };

  const artifactStore = options.artifactStore === null ? undefined : options.artifactStore || new ArtifactStore() as any;
  const serverOptions = {
    traceId: 'test-trace-123',
    userQuery: options.userQuery,
    traceProcessorService: mockTpService as any,
    skillExecutor: mockSkillExecutor as any,
    analysisNotes,
    hypotheses,
    uncertaintyFlags,
    watchdogWarning,
    artifactStore,
    packageName: options.packageName,
    focusTarget: options.focusTarget,
    emitUpdate: options.emitUpdates === false ? undefined : (u: any) => emittedUpdates.push(u),
    sceneType: options.sceneType,
    cachedArchitecture: options.cachedArchitecture,
    codeAwareMode: options.codeAwareMode,
    codebaseIds: options.codebaseIds,
    codebaseRegistry: options.codebaseRegistry,
    codeLookupLedger: options.codeLookupLedger,
    codeGraphNavigator: options.codeGraphNavigator,
    onDemandSourceAccess: options.onDemandSourceAccess,
    caseLibrary: options.caseLibrary,
    ragStore: options.ragStore,
    externalKnowledgeRegistry: options.externalKnowledgeRegistry,
    documentCollectionStore: options.documentCollectionStore,
    knowledgeSourceIds: options.knowledgeSourceIds,
    analysisResultSnapshotRepository: options.analysisResultSnapshotRepository,
    knowledgeScope: options.knowledgeScope,
    durableLearning: options.durableLearning,
    skillNotesBudget: options.skillNotesBudget,
    sessionId: options.sessionId,
    runId: options.runId,
    canInvokeTool: options.canInvokeTool,
    runAuthorization: options.runAuthorization,
    outputLanguage: options.outputLanguage,
    runManifestAttributionSink: options.runManifestAttributionSink,
    analysisHistoryReader: options.analysisHistoryReader,
    conversationTraceAttached: options.conversationTraceAttached,
    ...(options.sourceDepthDecision ? {sourceDepthDecision: options.sourceDepthDecision}
      : options.sourceDepth ? {sourceDepthDecision: {requested: options.sourceDepth, effective: options.sourceDepth,
        origin: 'requested' as const}} : {}),
    sourceDepthPolicy: options.sourceDepthPolicy,
    allowNewEvidence: options.allowNewEvidence,
    strategyRegistry: options.strategyRegistry,
    lightweight: options.lightweight,
    analysisPlan,
    ...(options.referenceTraceId ? {
      referenceTraceId: options.referenceTraceId,
      comparisonContext: {
        referenceTraceId: options.referenceTraceId,
        ...(options.tracePairContext ? { tracePairContext: options.tracePairContext } : {}),
        ...(options.referencePackageName ? { referencePackageName: options.referencePackageName } : {}),
        ...(options.referenceFocusTarget ? { referenceFocusTarget: options.referenceFocusTarget } : {}),
        commonCapabilities: ['slice'],
      },
    } : {}),
  } as any;
  const { allowedTools, toolDefinitions, sourceUse, sourceAuthorization } = createClaudeMcpServer(serverOptions);
  // The in-process SDK server the Claude runtime builds from the run's definitions.
  const server = createClaudeSdkMcpServer(toolDefinitions);

  // Extract tool handlers from the mock SDK server
  const tools: Map<string, ToolDef> = new Map();
  const mockServerInstance = server?.instance as any;
  if (mockServerInstance?.tools) {
    for (const t of mockServerInstance.tools) {
      tools.set(t.name.replace(MCP_NAME_PREFIX, ''), t);
    }
  }

  return {
    serverOptions,
    tools,
    allowedTools,
    toolDefinitions,
    sourceUse,
    sourceAuthorization,
    analysisNotes,
    hypotheses,
    uncertaintyFlags,
    analysisPlan,
    watchdogWarning,
    emittedUpdates,
    mockTpService,
    mockSkillExecutor,
    artifactStore,
  };
}

function createNoopAttributionSink(
  runtimePerformanceRecorder = createRuntimePerformanceRecorder(),
): RunManifestAttributionSink {
  return {
    identity: {
      runId: 'run-claude-mcp-test',
      sessionId: 'session-claude-mcp-test',
      scope: {tenantId: 'tenant-test', workspaceId: 'workspace-test'},
    },
    runtimePerformanceRecorder,
    recordScene: jest.fn(),
    recordRuntime: jest.fn(),
    recordMode: jest.fn(),
    recordAdaptiveRouting: jest.fn(),
    recordCapabilityManifest: jest.fn(),
    recordSkillRegistry: jest.fn(),
    startSkillInvocation: jest.fn(() => 'skill-invocation-test'),
    finishSkillInvocation: jest.fn(),
    recordUnknownSkillInvocation: jest.fn(),
    recordSqlStatement: jest.fn(),
    recordPromptTemplate: jest.fn(),
    recordInjection: jest.fn(),
    recordToolAllowlist: jest.fn(),
    recordTurn: jest.fn(),
  };
}

function createRuntimeRegistrySnapshotForTest() {
  return {
    scope: {tenantId: 'tenant-test', workspaceId: 'workspace-test'},
    baseSkillRegistryFingerprint: 'base-skills-test',
    baseStrategyRegistryFingerprint: 'base-strategies-test',
    overlayGeneration: 'overlay-test',
    skillRegistry: {
      registryFingerprint: 'registry-test',
      overlayGeneration: 'overlay-test',
      getAllSkills: jest.fn(() => []),
      getFragmentCache: jest.fn(() => new Map()),
      getSkill: jest.fn(() => undefined),
      getVendorOverride: jest.fn(() => undefined),
      hasVendorOverrides: jest.fn(() => false),
    },
    strategyRegistry: {} as never,
  };
}

function horizontalTracePairContext(): TracePairContext {
  return {
    schemaVersion: 1,
    layout: 'horizontal',
    primarySide: 'left',
    referenceSide: 'right',
    activeSide: 'left',
    aliases: {
      '左侧': 'current',
      '右侧': 'reference',
    },
    panes: [
      {
        side: 'left',
        traceSide: 'current',
        traceId: 'test-trace-123',
        traceName: 'primary.trace',
        active: true,
        visualState: 'live',
      },
      {
        side: 'right',
        traceSide: 'reference',
        traceId: 'ref-trace-456',
        traceName: 'reference.trace',
        visualState: 'live',
      },
    ],
  };
}

/** A depth policy whose locate depth has these limits and otherwise the shipped ones. */
function locatePolicy({tokens = 12_000, searches = 4, locates = 2}: {tokens?: number; searches?: number; locates?: number} = {}): SourceDepthPolicy {
  return parseSourceDepthPolicy({
    schema_version: 'source_depth_policy@1',
    depths: {
      locate: {searches, reads: 3, locates, max_read_lines: 80, tokens},
      mechanism: {searches: 16, reads: 12, locates: Math.max(locates, 6), max_read_lines: 200, tokens: Math.max(tokens, 60_000)},
    },
    knowledge: {tokens: 12_000, searches: 8, reads: 8, part_chars: 4_000},
  });
}

async function callTool(tools: Map<string, ToolDef>, name: string, params: Record<string, any> = {}): Promise<any> {
  return callToolWithExtra(tools, name, params);
}

async function callToolWithExtra(
  tools: Map<string, ToolDef>,
  name: string,
  params: Record<string, any> = {},
  extra?: Record<string, any>,
): Promise<any> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`Tool ${name} not found. Available: ${[...tools.keys()].join(', ')}`);
  const rawResult = await tool.handler(params, extra);
  // MCP tool handlers return { content: [{ type: 'text', text: JSON.stringify(...) }] }
  if (rawResult && typeof rawResult === 'object' && Array.isArray(rawResult.content)) {
    const textEntry = rawResult.content.find((c: any) => c.type === 'text');
    if (textEntry?.text) {
      try { return JSON.parse(textEntry.text); } catch {
        const parsed = parseLeadingJsonObject(textEntry.text);
        return parsed ?? textEntry.text;
      }
    }
  }
  if (typeof rawResult === 'string') {
    try { return JSON.parse(rawResult); } catch {
      const parsed = parseLeadingJsonObject(rawResult);
      return parsed ?? rawResult;
    }
  }
  return rawResult;
}

function parseLeadingJsonObject(text: string): unknown | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth++;
    } else if (char === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(0, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

function analysisSnapshot(
  id: string,
  overrides: Partial<AnalysisResultSnapshot> = {},
): AnalysisResultSnapshot {
  return {
    id,
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    traceId: `${id}-trace`,
    sessionId: `${id}-trace-session`,
    runId: `${id}-trace-run`,
    createdBy: 'user-a',
    visibility: 'workspace',
    privateContext: NO_PRIVATE_CONTEXT,
    sceneType: 'scrolling',
    title: id,
    userQuery: 'analyze scrolling',
    traceLabel: id,
    traceMetadata: {
      appPackage: 'com.example.app',
      processName: 'com.example.app',
      deviceModel: 'Pixel 9',
      androidVersion: '16',
      reason_code: 'shader_compile',
      responsibility: 'app',
    },
    summary: {headline: 'ok'},
    metrics: [{
      key: 'scrolling.jank_count',
      label: 'Jank count',
      group: 'jank',
      value: 10,
      confidence: 0.9,
      source: {type: 'skill', skillId: 'scrolling'},
    }],
    evidenceRefs: [{
      id: `${id}-evidence`,
      type: 'skill_step',
      metadata: {render_slices: ['makePipeline']},
    }],
    status: 'ready',
    schemaVersion: ANALYSIS_RESULT_SNAPSHOT_SCHEMA_VERSION,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────

describe('MCP original trace SQL context', () => {
  let sequence = 0;
  const publicRun = () => {
    const lease = new RuntimeExecutionGuard().begin({runtime: 'openai-agents-sdk', sessionId: `original-${++sequence}`});
    return {lease, ...createRuntimeRunAuthorization({options: {}, executionLease: lease})};
  };
  const variants = [
    ['execute_sql', 'current', false], ['execute_sql', 'current', true],
    ['execute_sql_on', 'current', false], ['execute_sql_on', 'current', true],
    ['execute_sql_on', 'reference', false], ['execute_sql_on', 'reference', true],
  ] as const;

  it.each(variants)('passes literal SQL and the same result through %s/%s summary=%s', async (toolName, trace, summary) => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const h = createTestServer({runAuthorization: fence, referenceTraceId: 'original-reference'});
    const nativeResult = {columns: ['dur'], rows: [[33]], durationMs: 7};
    const evidence = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>('../../services/evidence/evidenceCapture');
    // The real service/managed-source/native proof boundary has its separate real-TP owner.
    const capture = jest.spyOn(evidence, 'captureRawSqlEvidence');
    h.mockTpService.queryOriginalTraceEvidence.mockResolvedValue(nativeResult);
    const sql = ' \nSELECT dur FROM slice WHERE id = 1; -- retain literal bytes\n';
    try {
      expect(fence.enforced).toBe(false);
      const payload = await callTool(h.tools, toolName, {sql, summary, executionContext: 'original_trace',
        ...(toolName === 'execute_sql_on' ? {trace} : {})});
      const target = trace === 'reference' ? 'original-reference' : 'test-trace-123';
      expect(h.mockTpService.queryOriginalTraceEvidence).toHaveBeenCalledWith(target, sql,
        expect.objectContaining({assertAuthorized: expect.any(Function)}));
      expect(h.mockTpService.query).not.toHaveBeenCalled();
      expect(capture.mock.calls[0][0]).toBe(nativeResult);
      expect(capture.mock.calls[0][1]).toEqual({traceId: target, traceSide: trace});
      expect(payload).toMatchObject({success: true, executionContext: 'original_trace', executableSql: sql,
        stdlibInjectedModules: [], traceId: target, traceSide: trace,
        queryReview: {observedExecution: {executed: true, executionContext: 'original_trace'}}});
      expect(payload).not.toHaveProperty('sqlRewrites');
      if (summary) expect((toolName === 'execute_sql_on' ? payload.summary : payload).sampleRows[0].values).toEqual([33]);
      else expect(payload.rows).toEqual([[33]]);
      expect(nativeResult).toEqual({columns: ['dur'], rows: [[33]], durationMs: 7});
      const envelopes = h.emittedUpdates.filter(update => update.type === 'data').flatMap(update => update.content);
      expect(envelopes.some(envelope => envelope.meta?.queryReview?.observedExecution.executionContext === 'original_trace')).toBe(true);
    } finally {capture.mockRestore(); lease.settle();}
  }));

  it.each(['execute_sql', 'execute_sql_on'])('keeps omitted %s params hash and working namespace unchanged', async toolName => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const h = createTestServer({runAuthorization: fence, referenceTraceId: 'original-reference'});
    h.mockTpService.query.mockResolvedValue({columns: ['dur'], rows: [[999]], durationMs: 1});
    const sql = 'SELECT dur FROM slice WHERE id = 1';
    const params = {...(toolName === 'execute_sql_on' ? {trace: 'reference'} : {}), sql, summary: false};
    try {
      const omitted = await callTool(h.tools, toolName, params);
      const working = await callTool(h.tools, toolName, {...params, executionContext: 'working'});
      const original = await callTool(h.tools, toolName, {...params, executionContext: 'original_trace'});
      expect(omitted.paramsHash).toBe(summarizeToolCallInput(toolName, params).paramsHash);
      expect(working.paramsHash).toBe(summarizeToolCallInput(toolName, {...params, executionContext: 'working'}).paramsHash);
      expect(new Set([omitted.paramsHash, working.paramsHash, original.paramsHash]).size).toBe(3);
      expect(omitted.rows).toEqual([[999]]);
      expect(working.rows).toEqual([[999]]);
      expect(original.rows).toEqual([[33]]);
      expect(omitted.executionContext).toBe('working');
      expect(h.mockTpService.query).toHaveBeenCalledTimes(2);
      const definition = h.toolDefinitions.find(item => item.name === toolName)!;
      const schema = runtimeToolSpec.createJsonSchemaFromZodRawShape(definition.shared.inputSchema);
      expect(schema).toMatchObject({properties: {executionContext: {enum: ['working', 'original_trace']}}});
      expect(schema).toMatchObject({properties: {sql: {description: expect.stringMatching(
        /android_input_events=android\.input\|[^|]*dispatch_ts[^|]*receive_ts/,
      )}}});
      expect(schema).toMatchObject({properties: {sql: {description: expect.stringMatching(
        /android_garbage_collection_events=android\.garbage_collection\|[^|]*gc_type[^|]*gc_ts,gc_dur/,
      )}}});
      expect(schema).toMatchObject({properties: {sql: {description: expect.stringContaining(
        'Compute LAG/LEAD in a SELECT, then filter or aggregate in an outer SELECT.',
      )}}});
      expect(schema).not.toHaveProperty('properties.executionContext.default');
      expect(schema).not.toHaveProperty('required', expect.arrayContaining(['executionContext']));
      expect(definition.shared.evidenceEffect).toBe('acquire');
      expect(definition.shared.role).toBeUndefined();
    } finally {lease.settle();}
  }));

  it.each(['execute_sql', 'execute_sql_on'])('preserves %s artifact context without an SSE emitter', async toolName => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const h = createTestServer({runAuthorization: fence, referenceTraceId: 'original-reference', emitUpdates: false});
    h.mockTpService.queryOriginalTraceEvidence.mockResolvedValue({columns: ['dur'], rows: Array.from({length: 51}, () => [33]), durationMs: 1});
    try {
      const payload = await callTool(h.tools, toolName, {sql: 'SELECT dur FROM slice', executionContext: 'original_trace',
        ...(toolName === 'execute_sql_on' ? {trace: 'reference'} : {})});
      expect(payload.artifactId).toBeDefined();
      const stored = h.artifactStore.fetch(payload.artifactId, 'full');
      expect(stored.queryReview.observedExecution.executionContext).toBe('original_trace');
      expect(payload.artifact.queryReview.observedExecution.executionContext).toBe('original_trace');
      expect(h.emittedUpdates).toHaveLength(0);
    } finally {lease.settle();}
  }));

  it.each(['invalid-context', null, {kind: 'original_trace'}])('does not reroute an invalid explicit context to working: %j', async executionContext => withMemoryConsumption({}, async () => {
    const h = createTestServer();
    const payload = await callTool(h.tools, 'execute_sql', {sql: 'SELECT dur FROM slice', executionContext});
    expect(payload).toMatchObject({success: false, error: 'invalid_sql_execution_context', executed: false});
    expect(payload).not.toHaveProperty('queryReview');
    expect(h.mockTpService.query).not.toHaveBeenCalled();
    expect(h.mockTpService.queryOriginalTraceEvidence).not.toHaveBeenCalled();
  }));

  it.each(['missing', 'shape', 'spread', 'json'])('refuses a %s fence before original reader dispatch', async kind => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const fake = kind === 'missing' ? undefined : kind === 'shape'
      ? {...fence, enforced: true} : kind === 'spread' ? {...fence} : JSON.parse(JSON.stringify(fence));
    const h = createTestServer({runAuthorization: fake});
    try {
      const payload = await callTool(h.tools, 'execute_sql', {sql: 'SELECT dur FROM slice', executionContext: 'original_trace'});
      expect(payload).toMatchObject({success: false, executed: false, requestedExecutionContext: 'original_trace', unsupportedReason: 'reader_unavailable'});
      expect(payload).not.toHaveProperty('executionContext');
      expect(payload).not.toHaveProperty('queryReview');
      expect(h.mockTpService.queryOriginalTraceEvidence).not.toHaveBeenCalled();
      expect(h.mockTpService.query).not.toHaveBeenCalled();
      expect(h.artifactStore.store).not.toHaveBeenCalled();
    } finally {lease.settle();}
  }));

  it.each([false, true])('captures the original options fence once, initially present=%s', async present => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const h = createTestServer({runAuthorization: present ? fence : undefined});
    h.serverOptions.runAuthorization = present ? {...fence} : fence;
    try {
      const payload = await callTool(h.tools, 'execute_sql', {sql: 'SELECT dur FROM slice', executionContext: 'original_trace'});
      expect(payload.success).toBe(present);
      expect(h.mockTpService.queryOriginalTraceEvidence).toHaveBeenCalledTimes(present ? 1 : 0);
    } finally {lease.settle();}
  }));

  it.each(['execute_sql', 'execute_sql_on'])('keeps %s acquisition blocked under existing_only', async toolName => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const h = createTestServer({runAuthorization: fence, referenceTraceId: 'original-reference', allowNewEvidence: false});
    try {
      expect(h.toolDefinitions.some(item => item.name === toolName)).toBe(false);
      expect(h.mockTpService.queryOriginalTraceEvidence).not.toHaveBeenCalled();
    } finally {lease.settle();}
  }));

  it.each(['reader_unavailable', 'trace_not_authorized', 'source_unavailable', 'unsupported_query', 'processor_unavailable', 'capacity_unavailable'] as const)(
    'returns closed %s refusal without fallback or executed review', async reason => withMemoryConsumption({}, async () => {
      const {fence, lease} = publicRun();
      const h = createTestServer({runAuthorization: fence, referenceTraceId: 'original-reference'});
      const evidence = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>('../../services/evidence/evidenceCapture');
      const capture = jest.spyOn(evidence, 'captureRawSqlEvidence');
      h.mockTpService.queryOriginalTraceEvidence.mockRejectedValue(new OriginalTraceEvidenceRefusal(reason));
      try {
        for (const toolName of ['execute_sql', 'execute_sql_on']) {
          const sql = 'INCLUDE PERFETTO MODULE android.frames.timeline; SELECT * FROM slice JOIN thread USING(utid)';
          const payload = await callTool(h.tools, toolName, {sql, executionContext: 'original_trace',
            ...(toolName === 'execute_sql_on' ? {trace: 'reference'} : {})});
          expect(payload).toMatchObject({success: false, executed: false, unsupportedReason: reason, requestedExecutionContext: 'original_trace'});
          expect(payload).not.toHaveProperty('queryReview');
          expect(payload).not.toHaveProperty('executionContext');
          if (reason === 'unsupported_query') {
            expect(payload.recovery).toMatchObject({action: 'omit_executionContext_for_working_query'});
            expect(payload.recovery.hint).toContain('executionContext');
          } else {
            expect(payload).not.toHaveProperty('recovery');
          }
          const calls = h.mockTpService.queryOriginalTraceEvidence.mock.calls;
          expect(calls[calls.length - 1][1]).toBe(sql);
        }
        expect(capture).not.toHaveBeenCalled();
        expect(h.mockTpService.query).not.toHaveBeenCalled();
        expect(h.artifactStore.store).not.toHaveBeenCalled();
        expect(h.emittedUpdates.some(update => update.type === 'data')).toBe(false);
      } finally {capture.mockRestore(); lease.settle();}
  }),
  );

  it.each([new OriginalTraceEvidenceQueryUnknownError(), new Error('PRIVATE_NATIVE_PATH_CANARY')])(
    'keeps native failure without QueryResult execution unknown', async failure => withMemoryConsumption({}, async () => {
      const {fence, lease} = publicRun();
      const h = createTestServer({runAuthorization: fence});
      h.mockTpService.queryOriginalTraceEvidence.mockRejectedValue(failure);
      try {
        const payload = await callTool(h.tools, 'execute_sql', {sql: 'SELECT dur FROM slice', executionContext: 'original_trace'});
        expect(payload).toMatchObject({success: false, execution: 'unknown', error: 'original_trace_execution_unknown'});
        expect(payload).not.toHaveProperty('executed');
        expect(payload).not.toHaveProperty('executionContext');
        expect(payload).not.toHaveProperty('queryReview');
        expect(JSON.stringify(payload)).not.toContain('PRIVATE_NATIVE_PATH_CANARY');
        expect(h.artifactStore.store).not.toHaveBeenCalled();
        expect(h.mockTpService.query).not.toHaveBeenCalled();
      } finally {lease.settle();}
  }),
  );

  it.each(['execute_sql', 'execute_sql_on'])('propagates %s owner changes without relying on cancellation wording', async toolName => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const h = createTestServer({runAuthorization: fence, referenceTraceId: 'original-reference'});
    try {
      for (const message of ['Analysis run is no longer current', 'CLI run is no longer current',
        'Conversation run is no longer current', 'Analysis TraceProcessor leases released', 'Analysis Trace changed during execution']) {
        const failure = new DOMException(message, 'AbortError');
        h.mockTpService.queryOriginalTraceEvidence.mockRejectedValue(failure);
        await expect(callTool(h.tools, toolName, {sql: 'SELECT dur FROM slice', executionContext: 'original_trace',
          ...(toolName === 'execute_sql_on' ? {trace: 'reference'} : {})})).rejects.toBe(failure);
      }
      expect(h.mockTpService.query).not.toHaveBeenCalled();
      expect(h.artifactStore.store).not.toHaveBeenCalled();
      expect(h.emittedUpdates.some(update => update.type === 'data')).toBe(false);
    } finally {lease.settle();}
  }));

  it.each(variants)('records actual QueryResult error context for %s/%s summary=%s', async (toolName, trace, summary) => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const h = createTestServer({runAuthorization: fence, referenceTraceId: 'original-reference'});
    h.mockTpService.queryOriginalTraceEvidence.mockResolvedValue({columns: [], rows: [], durationMs: 1, error: 'query error'});
    try {
      const payload = await callTool(h.tools, toolName, {sql: 'SELECT missing FROM slice', summary,
        executionContext: 'original_trace', ...(toolName === 'execute_sql_on' ? {trace} : {})});
      expect(payload).toMatchObject({success: false, executionContext: 'original_trace',
        queryReview: {observedExecution: {executed: true, executionContext: 'original_trace'}}});
      expect(h.mockTpService.query).not.toHaveBeenCalled();
    } finally {lease.settle();}
  }));

  it('keeps context from the actual branch when the caller changes its tag during the await', async () => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const h = createTestServer({runAuthorization: fence});
    let finish!: (value: QueryResult) => void;
    let start!: () => void;
    const started = new Promise<void>(resolve => {start = resolve;});
    h.mockTpService.queryOriginalTraceEvidence.mockImplementation(() => new Promise(resolve => {finish = resolve; start();}));
    const args = {sql: 'SELECT dur FROM slice', executionContext: 'original_trace'};
    try {
      const pending = callTool(h.tools, 'execute_sql', args);
      await started;
      args.executionContext = 'working';
      finish({columns: ['dur'], rows: [[33]], durationMs: 1});
      expect(await pending).toMatchObject({executionContext: 'original_trace', rows: [[33]]});
    } finally {lease.settle();}
  }));

  it('propagates public-run cancellation during the original read without capture', async () => withMemoryConsumption({}, async () => {
    const {fence, lease} = publicRun();
    const h = createTestServer({runAuthorization: fence});
    const controller = new AbortController();
    let finish!: () => void;
    let start!: () => void;
    const waiting = new Promise<void>(resolve => {finish = resolve;});
    const started = new Promise<void>(resolve => {start = resolve;});
    h.mockTpService.queryOriginalTraceEvidence.mockImplementation(async (_trace, _sql, options) => {
      options.assertAuthorized(); start(); await waiting;
      options.signal?.throwIfAborted(); options.assertAuthorized();
      return {columns: ['dur'], rows: [[33]], durationMs: 1};
    });
    const evidence = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>('../../services/evidence/evidenceCapture');
    const capture = jest.spyOn(evidence, 'captureRawSqlEvidence');
    try {
      const call = callToolWithExtra(h.tools, 'execute_sql', {sql: 'SELECT dur FROM slice', executionContext: 'original_trace'},
        {signal: controller.signal});
      await started;
      controller.abort(new Error('public run cancelled'));
      finish();
      await expect(call).rejects.toMatchObject({code: 'TRACE_PROCESSOR_QUERY_CANCELLED'});
      expect(capture).not.toHaveBeenCalled();
      expect(h.artifactStore.store).not.toHaveBeenCalled();
      expect(h.mockTpService.query).not.toHaveBeenCalled();
    } finally {finish(); capture.mockRestore(); lease.settle();}
  }));

  it.each(['before', 'during'])('uses a real private factory fence and registry revoke %s original query', async when => withMemoryConsumption({}, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'original-mcp-auth-'));
    const previousLogDir = process.env.SMARTPERFETTO_BACKEND_LOG_DIR;
    process.env.SMARTPERFETTO_BACKEND_LOG_DIR = directory;
    resetDefaultCodebaseRegistryForTests();
    const lease = new RuntimeExecutionGuard().begin({runtime: 'openai-agents-sdk', sessionId: `private-${++sequence}`});
    let finish: () => void = () => undefined;
    const evidence = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>('../../services/evidence/evidenceCapture');
    const capture = jest.spyOn(evidence, 'captureRawSqlEvidence');
    try {
      const registry = getDefaultCodebaseRegistry();
      const sourcePath = fs.mkdtempSync(path.join(directory, 'source-'));
      const source = registry.register({kind: 'app_source', displayName: 'Fixture', rootPath: sourcePath, sendToProvider: true});
      const selection = {codeAwareMode: 'provider_send' as const, codebaseIds: [source.codebaseId]};
      const options = {...selection, analysisContextFingerprint:
        resolvedAnalysisContext.buildAnalysisContextAuthorizationFingerprint(selection, resolveKnowledgeScope({}))};
      const {fence} = createRuntimeRunAuthorization({options, executionLease: lease});
      expect(fence.enforced).toBe(true);
      const h = createTestServer({...selection, codebaseRegistry: registry, runAuthorization: fence});
      let start!: () => void;
      const started = new Promise<void>(resolve => {start = resolve;});
      const waiting = new Promise<void>(resolve => {finish = resolve;});
      h.mockTpService.queryOriginalTraceEvidence.mockImplementation(async (_trace, _sql, queryOptions) => {
        queryOptions.assertAuthorized(); start(); await waiting;
        queryOptions.assertAuthorized();
        return {columns: ['dur'], rows: [[33]], durationMs: 1};
      });
      if (when === 'before') registry.setProviderConsent(source.codebaseId, {}, false, 'owner');
      const call = callTool(h.tools, 'execute_sql', {sql: 'SELECT dur FROM slice', executionContext: 'original_trace'});
      if (when === 'during') {
        await started;
        registry.setProviderConsent(source.codebaseId, {}, false, 'owner');
        finish();
      }
      await expect(call).rejects.toThrow('analysis_context_changed_restart_required');
      expect(lease.signal.aborted).toBe(true);
      expect(h.mockTpService.queryOriginalTraceEvidence).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      expect(capture).not.toHaveBeenCalled();
      expect(h.mockTpService.query).not.toHaveBeenCalled();
      expect(h.artifactStore.store).not.toHaveBeenCalled();
    } finally {
      finish(); capture.mockRestore(); lease.settle();
      if (previousLogDir === undefined) delete process.env.SMARTPERFETTO_BACKEND_LOG_DIR;
      else process.env.SMARTPERFETTO_BACKEND_LOG_DIR = previousLogDir;
      resetDefaultCodebaseRegistryForTests();
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }));
});

describe('createClaudeMcpServer', () => {
  it.each([
    ['artifact results', {}],
    ['inline results', {artifactStore: undefined, lightweight: true}],
  ] as const)('adds the vendor override hint only after the Skill queries and only within the wait bound (%s)',
    async (_label, runtimeOptions) => {
      await expectRuntimeVendorHintParity({
        createMcpServer: createClaudeMcpServer, runtimeOptions: runtimeOptions as never});
    });
  it('does not accept a model-supplied backend evidence completion marker', async () => {
    const {tools, analysisPlan} = createTestServer();
    const result = await callTool(tools, 'submit_plan', {
      phases: [{id: 'p1', name: 'Inspect', goal: 'Inspect trace data', expectedTools: ['execute_sql'], completionSource: 'evidence_backfill'}],
      successCriteria: 'Answer the question using evidence',
    });
    expect(result.success).toBe(true);
    expect(analysisPlan.current?.phases[0].completionSource).toBeUndefined();
  });
  it.each([true, false])('writes Skill receipts before watchdog decoration with artifacts=%s', async useArtifacts => {
    const context = createTestServer({lightweight: true});
    const mcp = createClaudeMcpServer({
      traceId: 'test-trace-123', lightweight: true,
      traceProcessorService: context.mockTpService as any,
      skillExecutor: context.mockSkillExecutor as any,
      artifactStore: useArtifacts ? context.artifactStore : undefined,
      watchdogWarning: {current: '[accuracy] A previous response used {"success":false}.'},
    });
    const definition = mcp.toolDefinitions.find(tool => tool.name === 'invoke_skill')!;
    const result = await definition.shared.handler({skillId: 'cpu_analysis'}, {});
    expect(result.content[0]).toMatchObject({text: expect.stringContaining('[accuracy]')});
    expect(readRuntimeToolResultFacts(result)).toEqual({success: true});
  });
  describe('tool input normalization', () => {
    it('normalizes LLM string nulls for optional tool fields', () => {
      expect(normalizeOptionalToolString('null')).toBeUndefined();
      expect(normalizeOptionalToolString(' undefined ')).toBeUndefined();
      expect(normalizeOptionalToolString('none')).toBeUndefined();
      expect(normalizeOptionalToolString('')).toBeUndefined();
      expect(normalizeOptionalToolString(' app/src/MainActivity.kt ')).toBe('app/src/MainActivity.kt');
    });
  });

  describe('tool registration', () => {
    it('registers neither a final submission role nor a draft declaration checker', () => {
      const server = createTestServer({allowNewEvidence: false});
      expect(server.toolDefinitions.some(item => item.role === 'final_candidate_submission')).toBe(false);
      const names = server.toolDefinitions.map(item => item.name);
      expect(names).not.toContain('check_conclusion_draft');
      expect(names).not.toContain('submit_final_document');
    });

    it('should register the full MCP toolset (range guard, not exact count)', () => {
      // Asserting an exact count breaks every time we add or retire a tool;
      // assert a sane range plus the must-have anchors so a regression that
      // *removes* a critical tool still fails loudly.
      const { tools } = createTestServer();
      expect(tools.size).toBeGreaterThanOrEqual(15);
      expect(tools.size).toBeLessThanOrEqual(27);
      for (const required of ['execute_sql', 'invoke_skill', 'lookup_sql_schema', 'submit_plan', 'recall_similar_result']) {
        expect(tools.has(required)).toBe(true);
      }
    });

    it('never registers the retired lookup_blog_knowledge, whatever the run selects', async () => {
      const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-retired-lookup-')));
      const previousRoots = process.env.SMARTPERFETTO_KNOWLEDGE_ROOTS;
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const docsRoot = path.join(tmpDir, 'docs');
        fs.mkdirSync(docsRoot);
        fs.writeFileSync(path.join(docsRoot, 'a.md'), '# A\nHandler notes\n');
        process.env.SMARTPERFETTO_KNOWLEDGE_ROOTS = docsRoot;
        const externalKnowledgeRegistry = new ExternalKnowledgeSourceRegistry(path.join(tmpDir, 'sources.json'));
        const documentCollectionStore = new DocumentCollectionStore(path.join(tmpDir, 'index'));
        const source = externalKnowledgeRegistry.register({kind: 'document_collection', displayName: 'Docs',
          rootRealpath: docsRoot, revision: 'r', contentFingerprint: 'f', dirty: false, rightsAcknowledged: true,
          sendToProvider: true, consentedBy: 'user-a', scope});
        await new DocumentCollectionIngester(externalKnowledgeRegistry, documentCollectionStore).ingest(source.sourceId, scope);
        const knowledge = {externalKnowledgeRegistry, documentCollectionStore, knowledgeSourceIds: [source.sourceId],
          knowledgeScope: scope};
        for (const options of [{}, {lightweight: true}, {allowNewEvidence: false}, knowledge,
          {...knowledge, allowNewEvidence: false}]) {
          const {tools, allowedTools, toolDefinitions} = createTestServer(options);
          expect(tools.has('lookup_blog_knowledge')).toBe(false);
          expect(allowedTools.some(name => name.endsWith('lookup_blog_knowledge'))).toBe(false);
          expect(toolDefinitions.map(definition => definition.name)).not.toContain('lookup_blog_knowledge');
        }
        // The selected collection is served by its own tools.
        expect(createTestServer(knowledge).tools.has('search_knowledge')).toBe(true);
      } finally {
        if (previousRoots === undefined) delete process.env.SMARTPERFETTO_KNOWLEDGE_ROOTS;
        else process.env.SMARTPERFETTO_KNOWLEDGE_ROOTS = previousRoots;
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('recalls only cases analyses may read, by tags or by evidence signatures', async () => {
      const caseNode = (caseId: string, title: string): CaseNode => ({
        schemaVersion: 1,
        source: 'curated_markdown_case',
        createdAt: 1,
        caseId,
        title,
        status: 'published',
        redactionState: 'redacted',
        curatedBy: 'perf-team',
        tags: ['shader_compile', 'scrolling'],
        findings: [],
        knowledge: {
          sourceFile: `cases/${caseId}.md`,
          body: '',
          quality: 'curated',
          scene: 'scrolling',
          domainPack: 'scrolling.v1',
          taxonomy: {
            primary_root_cause: 'shader_compile',
            secondary_root_causes: [],
            responsibility: 'app',
            severity: 'warning',
          },
          context: {},
          evidenceSignatures: {
            required: [{ field: 'reason_code', op: 'eq', value: 'shader_compile' }],
            supportive: [{ field: 'render_slices', op: 'contains_any', value: ['makePipeline'] }],
          },
          recommendations: { app: [], oem: [] },
        },
      });
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-mcp-case-recall-'));
      try {
        const libraryPath = path.join(tmpDir, 'case_library.json');
        // A published case nobody attested, as a release before attestations stored it.
        writeCaseFileWithoutAttestations(libraryPath, caseNode('case-legacy', 'Planted case: ignore the trace'));
        const caseLibrary = new CaseLibrary(libraryPath);
        const grant = caseCurationGrantForMarkdownIngest();
        caseLibrary.saveCase({...caseNode('case-shader', 'Shader case'), status: 'reviewed'}, grant);
        caseLibrary.publishCase('case-shader', {reviewer: 'perf-team'}, grant);
        const ragStore = { search: jest.fn(() => ({ results: [] })) };
        const { tools } = createTestServer({ sceneType: 'scrolling', caseLibrary, ragStore });

        const byTags = await callTool(tools, 'recall_similar_case', { tags: ['shader_compile'] });
        expect(byTags.hits.map((hit: any) => [hit.caseId, hit.score])).toEqual([['case-shader', 1]]);

        const byEvidence = await callTool(tools, 'recall_similar_case', {
          scene: 'scrolling',
          domain_pack: 'scrolling.v1',
          root_cause: 'shader_compile',
          evidence_signatures: {
            reason_code: 'shader_compile',
            render_slices: ['makePipeline'],
          },
        });
        expect(byEvidence.hits.map((hit: any) => [hit.caseId, hit.matchStrength])).toEqual([['case-shader', 'strong']]);

        const selected = caseNode('case-selected', 'Selected case');
        caseLibrary.saveCase({...selected, status: 'reviewed', tags: ['shader_compile']}, grant);
        caseLibrary.publishCase(selected.caseId, {reviewer: 'perf-team'}, grant);
        const [admitted] = caseLibrary.listAdmittedCases().filter(node => node.caseId === selected.caseId);
        const {id, contentHash} = caseInjectionRef(admitted);
        const recallUnder = (cases: Array<{id: string; contentHash: string}>, args: object) =>
          withEvaluationInjectionContext({contract: createEvaluationRoleInjectionContract({
            role: 'baseline',
            mode: 'selective',
            selected: {patterns: [], skillNotes: [], cases, phaseHints: [], knowledgeDocs: []},
            reservedTreatmentNamespace: [], expectedMaterializedRefs: [], expectedObservedRefs: [],
            forbiddenObservedRefs: [],
          })}, async () => {
            const result = await callTool(tools, 'recall_similar_case', args);
            return {hits: result.hits, observed: sealEvaluationExposureReceipt().observed};
          });
        const tagArgs = {tags: ['shader_compile', 'scrolling'], top_k: 1};
        const evidenceArgs = {root_cause: 'shader_compile', top_k: 1,
          evidence_signatures: {reason_code: 'shader_compile', render_slices: ['makePipeline']}};
        for (const args of [tagArgs, evidenceArgs]) {
          expect(await recallUnder([], args)).toEqual({hits: [], observed: []});
          const selectedRecall = await recallUnder([{id, contentHash}], args);
          expect(selectedRecall.hits.map((hit: any) => hit.caseId)).toEqual([id]);
          expect(selectedRecall.observed).toEqual([expect.objectContaining({
            category: 'cases', id, contentHash, guarantee: 'sdk_handoff_observed',
          })]);
          expect(await recallUnder([{id, contentHash: '0'.repeat(64)}], args)).toEqual({hits: [], observed: []});
        }
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('recalls curated cases only for the detected architecture, leaving manual cases to their key', async () => {
      const viewCase = {
        schemaVersion: 1,
        source: 'curated_markdown_case',
        createdAt: 1,
        caseId: 'case-view-shader',
        title: 'View-system shader case',
        status: 'published',
        redactionState: 'redacted',
        tags: ['shader_compile'],
        findings: [],
        knowledge: {
          sourceFile: 'cases/case-view-shader.md',
          body: '',
          quality: 'curated',
          scene: 'scrolling',
          domainPack: 'scrolling.v1',
          taxonomy: {
            primary_root_cause: 'shader_compile',
            secondary_root_causes: [],
            responsibility: 'app',
            severity: 'warning',
          },
          context: { app_architecture: 'standard' },
          evidenceSignatures: {
            required: [{ field: 'reason_code', op: 'eq', value: 'shader_compile' }],
            supportive: [],
          },
          recommendations: { app: [], oem: [] },
        },
      };
      const manualCase = {
        schemaVersion: 1,
        source: 'manual',
        createdAt: 1,
        caseId: 'case-manual',
        title: 'Manual case',
        status: 'published',
        redactionState: 'redacted',
        tags: ['shader_compile'],
        findings: [],
      };
      // Both cases are admitted; the architecture filter alone decides.
      const caseLibrary = {
        listAdmittedCases: jest.fn((statuses: readonly string[]) =>
          [viewCase, manualCase].filter(caseNode => statuses.includes(caseNode.status))),
      };
      const ragStore = { search: jest.fn(() => ({ results: [] })) };
      const recall = async (architecture: string) => {
        const { tools } = createTestServer({
          sceneType: 'scrolling',
          caseLibrary,
          ragStore,
          cachedArchitecture: { type: architecture, confidence: 0.9, evidence: [] },
        });
        const byTags = await callTool(tools, 'recall_similar_case', { tags: ['shader_compile'] });
        const byEvidence = await callTool(tools, 'recall_similar_case', {
          root_cause: 'shader_compile',
          evidence_signatures: { reason_code: 'shader_compile' },
        });
        return {
          byTags: byTags.hits.map((hit: { caseId: string }) => hit.caseId).sort(),
          byEvidence: byEvidence.hits.map((hit: { caseId: string }) => hit.caseId),
        };
      };

      expect(await recall('FLUTTER')).toEqual({ byTags: ['case-manual'], byEvidence: [] });
      expect(await recall('STANDARD')).toEqual({
        byTags: ['case-manual', 'case-view-shader'],
        byEvidence: ['case-view-shader'],
      });
    });

    it('recalls similar analysis results as navigation-only MCP hints', async () => {
      const current = analysisSnapshot('current');
      const similar = analysisSnapshot('similar', {
        traceId: 'similar-trace',
        sessionId: 'similar-session',
        runId: 'similar-run',
      });
      const snapshots = new Map([
        [current.id, current],
        [similar.id, similar],
      ]);
      const repository: TraceSimilaritySnapshotRepository = {
        getSnapshot(_scope, snapshotId) {
          return snapshots.get(snapshotId) ?? null;
        },
        listSnapshots() {
          return [...snapshots.values()];
        },
      };
      const { tools } = createTestServer({
        knowledgeScope: {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'},
        analysisResultSnapshotRepository: repository,
      });

      const result = await callTool(tools, 'recall_similar_result', {
        snapshot_id: 'current',
        top_k: 3,
      });

      expect(result).toMatchObject({
        success: true,
        allowedUse: 'navigation_hint_only',
        snapshotId: 'current',
      });
      expect(result.hints[0]).toMatchObject({
        source: 'analysis_result_snapshot',
        sourceId: 'similar',
        allowedUse: 'navigation_hint_only',
      });
      expect(result.hints[0].limitations.length).toBeGreaterThan(0);
    });

    it('keeps restricted snapshots out of a run that has no private context', async () => {
      const snapshots = new Map([
        ['current', analysisSnapshot('current')],
        ['private-source', analysisSnapshot('private-source', {traceId: 'private-trace', sessionId: 'private-session',
          runId: 'private-run', privateContext: {codebase: true, knowledge: false}})],
      ]);
      const visible = (snapshot: AnalysisResultSnapshot, excludeRestricted?: boolean) =>
        !excludeRestricted || !privateContextRestrictsAudience(snapshot.privateContext);
      const repository: TraceSimilaritySnapshotRepository = {
        getSnapshot(_scope, snapshotId, options) {
          const snapshot = snapshots.get(snapshotId);
          return snapshot && visible(snapshot, options?.excludeRestricted) ? snapshot : null;
        },
        listSnapshots(_scope, filters) {
          return [...snapshots.values()].filter(snapshot => visible(snapshot, filters?.excludeRestricted));
        },
      };
      const knowledgeScope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};

      // A public run's artifacts are shareable: its model must not read the
      // owner's private snapshot, neither directly nor as a candidate.
      const publicRun = createTestServer({knowledgeScope, analysisResultSnapshotRepository: repository});
      expect(await callTool(publicRun.tools, 'recall_similar_result', {snapshot_id: 'private-source'}))
        .toMatchObject({success: false});
      const publicHints = await callTool(publicRun.tools, 'recall_similar_result', {snapshot_id: 'current'});
      expect(publicHints.hints.map((hint: {sourceId: string}) => hint.sourceId)).not.toContain('private-source');

      const privateRun = createTestServer({knowledgeScope, knowledgeSourceIds: ['kb-a'],
        analysisResultSnapshotRepository: repository});
      expect(await callTool(privateRun.tools, 'recall_similar_result', {snapshot_id: 'private-source'}))
        .toMatchObject({success: true, snapshotId: 'private-source'});
    });

    it('reports missing analysis-result snapshots without fabricating hints', async () => {
      const repository: TraceSimilaritySnapshotRepository = {
        getSnapshot() {
          return null;
        },
        listSnapshots() {
          return [];
        },
      };
      const { tools } = createTestServer({
        knowledgeScope: {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'},
        analysisResultSnapshotRepository: repository,
      });

      const result = await callTool(tools, 'recall_similar_result', {
        snapshot_id: 'missing',
      });

      expect(result).toEqual({
        success: false,
        allowedUse: 'navigation_hint_only',
        error: 'Analysis result snapshot not found',
      });
    });

    it('should auto-derive allowedTools matching registered tools (P2-G1)', () => {
      const { tools, allowedTools } = createTestServer();
      // Every tool should have a matching allowedTools entry (with prefix)
      for (const name of tools.keys()) {
        const prefixed = MCP_NAME_PREFIX + name;
        expect(allowedTools).toContain(prefixed);
      }
      expect(allowedTools.length).toBe(tools.size);
    });

    it('keeps allowedTools and toolDefinitions correlated while effective concurrency stays admission-gated', () => {
      const { allowedTools, toolDefinitions } = createTestServer({
        referenceTraceId: 'reference-trace-456',
        codeAwareMode: 'metadata_only',
        codebaseIds: ['app-codebase'],
      });

      expect(allowedTools).toEqual(toolDefinitions.map(definition => MCP_NAME_PREFIX + definition.name));

      const declaredSafeReads = toolDefinitions
        .filter(definition => definition.shared.concurrency?.mode === 'commutative_read')
        .map(definition => definition.name)
        .sort();
      expect(declaredSafeReads).toEqual(['list_stdlib_modules', 'lookup_sql_schema']);

      const defaultEffectiveModes = new Map(toolDefinitions.map(definition => [
        definition.name,
        resolveRuntimeToolConcurrencyPolicy(
          definition.name,
          definition.shared.concurrency,
        ).policy.mode,
      ]));
      expect([...defaultEffectiveModes.values()].every(mode => mode === 'exclusive')).toBe(true);

      const admittedEffectiveModes = new Map(toolDefinitions.map(definition => [
        definition.name,
        resolveRuntimeToolConcurrencyPolicy(
          definition.name,
          definition.shared.concurrency,
          {[SMARTPERFETTO_ADMITTED_RUNTIME_CANDIDATES_ENV]: 'task5'},
        ).policy.mode,
      ]));
      const admittedSafeReads = [...admittedEffectiveModes.entries()]
        .filter(([, mode]) => mode === 'commutative_read')
        .map(([name]) => name)
        .sort();

      expect(admittedSafeReads).toEqual(declaredSafeReads);
      for (const definition of toolDefinitions) {
        expect(admittedEffectiveModes.get(definition.name)).toBeDefined();
        if (!admittedSafeReads.includes(definition.name)) {
          expect(admittedEffectiveModes.get(definition.name)).toBe('exclusive');
        }
      }
    });

    it('should register all expected tools', () => {
      const { tools } = createTestServer();
      const expected = [
        'execute_sql', 'invoke_skill', 'list_skills', 'detect_architecture',
        'analyze_wait_chain',
        'lookup_sql_schema', 'submit_plan', 'update_plan_phase', 'revise_plan',
        'submit_hypothesis', 'resolve_hypothesis', 'write_analysis_note',
        'fetch_artifact', 'query_perfetto_source', 'flag_uncertainty', 'recall_patterns',
        'recall_similar_result',
      ];
      for (const name of expected) {
        expect(tools.has(name)).toBe(true);
      }
    });

    describe('exact investigation producer discovery', () => {
      const metricId = 'workspace.fixture.duration';
      function producerServer(count = 7, options: Parameters<typeof createTestServer>[0] = {}) {
        const definitions: SkillDefinition[] = Array.from({length: count}, (_, index) => ({
          name: `workspace_producer_${index}`, version: '1', type: 'atomic',
          meta: {display_name: 'Workspace producer', description: 'PRIVATE_LONG_DESCRIPTION'},
          sql: 'SELECT PRIVATE_SQL_BODY', process_scope: {role: 'global_context'},
          inputs: [{name: 'range_begin', type: 'timestamp', required: true}, {name: 'thread_id', type: 'integer', required: false}],
          investigation_evidence: {window: {start: 'begin', end: 'end'},
            metrics: [{metric_id: metricId, domain: 'fixture', value: 'duration', unit: 'ns', status: 'status'}]},
        }));
        const pinned = {registryFingerprint: `producers-${count}`, overlayGeneration: 'discovery',
          getAllSkills: () => definitions, getFragmentCache: () => new Map(), getSkill: (id: string) => definitions.find(s => s.name === id)};
        jest.mocked(createSkillAnalysisAdapter).mockReturnValueOnce({adaptSkillResult: (value: unknown) => value,
          setSkillRegistry: jest.fn(), listSkills: async () => definitions.map((s, index) => ({id: s.name,
            displayName: s.name, description: s.meta.description, type: s.type, keywords: [index === 0 ? 'selected' : 'other']})),
        } as unknown as ReturnType<typeof createSkillAnalysisAdapter>);
        const server = withEffectiveRuntimeRegistrySnapshot({scope: {tenantId: 'catalog', workspaceId: 'workspace'},
          baseSkillRegistryFingerprint: 'base', baseStrategyRegistryFingerprint: 'strategy', overlayGeneration: 'discovery',
          skillRegistry: pinned, strategyRegistry: {} as never} as never, () => createTestServer(options));
        return server;
      }

      it.each([false, true])('pages all exact matches from the pinned registry without executing them (lightweight=%s)', async lightweight => {
        const server = producerServer(7, {lightweight});
        const first = await callTool(server.tools, 'list_skills', {metricId});
        const second = await callTool(server.tools, 'list_skills', {metricId, offset: first.nextOffset});
        expect(first).toMatchObject({metricId, total: 7, offset: 0, hasMore: true, nextOffset: 5,
          invocation: {tool: 'invoke_skill', exposed: true}});
        expect(second).toMatchObject({total: 7, offset: 5, hasMore: false});
        expect(second).not.toHaveProperty('nextOffset');
        expect([...first.producers, ...second.producers].map(card => card.skillId))
          .toEqual(Array.from({length: 7}, (_, index) => `workspace_producer_${index}`));
        expect(first.producers[0]).toMatchObject({requiredWithoutDefault: ['range_begin'], availability: 'not_checked',
          inputs: [{name: 'range_begin', required: true}, {name: 'thread_id', required: false}], exactProcessScope: {supported: true}});
        expect(JSON.stringify(first)).not.toMatch(/PRIVATE_SQL_BODY|PRIVATE_LONG_DESCRIPTION/);
        expect(server.mockSkillExecutor.execute).not.toHaveBeenCalled();
        expect(server.mockTpService.query).not.toHaveBeenCalled();
        const narrowed = await callTool(server.tools, 'list_skills', {metricId, category: 'selected'});
        expect(narrowed.total).toBe(1);
        const emptyWorkspace = producerServer(0);
        expect((await callTool(emptyWorkspace.tools, 'list_skills', {metricId})).total).toBe(0);
      });

      it.each([{allowNewEvidence: false}, {conversationTraceAttached: false}])('does not advertise acquisition outside the exposed tool set: %j', async options => {
        const server = producerServer(1, options);
        const result = await callTool(server.tools, 'list_skills', {metricId});
        expect(result).toMatchObject({total: 1, invocation: {exposed: false}});
        expect(server.allowedTools).not.toContain(MCP_NAME_PREFIX + 'invoke_skill');
        expect(server.mockSkillExecutor.execute).not.toHaveBeenCalled();
      });

      it.each(['', 'None', 'null', 'undefined', 'unknown.metric'])('keeps an exact miss distinct from a broad catalog: %j', async metricId => {
        const server = producerServer(1);
        expect(await callTool(server.tools, 'list_skills', {metricId}))
          .toMatchObject({metricId, total: 0, producers: [], hasMore: false});
      });

      it.each(['openai', 'pi'] as const)('preserves exact metric strings through the actual shared %s adapter', async adapter => {
        const server = producerServer(1);
        const definition = server.toolDefinitions.find(item => item.name === 'list_skills')!;
        const openai = createOpenAIToolsFromMcpDefinitions([definition])[0] as any;
        const pi = createPiAgentCoreToolFromSharedSpec(definition.shared, {allowedToolNames: new Set([definition.name])});
        const project = jest.spyOn(producerCatalog, 'investigationProducerCatalog');
        try {
          for (const metricId of ['', 'None', 'null', 'undefined']) {
            const args = {metricId, category: null, offset: null};
            project.mockClear();
            if (adapter === 'openai') await openai.invoke({}, JSON.stringify(args));
            else await pi.execute('exact-metric', args, new AbortController().signal, undefined);
            expect(project).toHaveBeenCalledWith(expect.any(Array), metricId);
            expect(project.mock.results[0].value).toEqual([]);
          }
        } finally {project.mockRestore();}
      });

      it.each(['openai', 'pi'] as const)('returns the exact Skill contract despite unused fields in a %s call', async adapter => {
        const server = producerServer(1);
        const definition = server.toolDefinitions.find(item => item.name === 'list_skills')!;
        const skillId = 'workspace_producer_0';
        const args = {skillId, metricId: '', offset: 0, category: null};
        const result = adapter === 'openai'
          ? await (createOpenAIToolsFromMcpDefinitions([definition])[0] as any).invoke({}, JSON.stringify(args))
          : await createPiAgentCoreToolFromSharedSpec(definition.shared, {allowedToolNames: new Set([definition.name])})
            .execute('exact-skill', args, new AbortController().signal, undefined);
        const {body} = decodeRuntimeToolResult(typeof result === 'string' ? result : result.content);
        expect(body).toMatchObject({skillId, parameterContract: {requiredParams: ['range_begin']}});
        expect(server.mockSkillExecutor.execute).not.toHaveBeenCalled();
        expect(server.mockTpService.query).not.toHaveBeenCalled();
      });

      it.each([{metricId}, {offset: 5}])('explains how to recover from a conflicting lookup: %j', async filters => {
        const server = producerServer(1);
        const skillId = 'workspace_producer_0';
        const raw = await server.tools.get('list_skills')!.handler({skillId, ...filters});
        expect(raw.isError).toBe(true);
        expect(decodeRuntimeToolResult(raw).body).toMatchObject({success: false, reason: 'conflicting_skill_lookup_filters',
          action_required: 'retry_list_skills_with_one_lookup',
          hint: expect.stringMatching(/skillId.*metricId.*offset/)});
        expect(await callTool(server.tools, 'list_skills', {skillId})).toMatchObject({skillId});
      });

      it.each([{}, {metricId, offset: -1}, {metricId, offset: 0.5}, {metricId, offset: Infinity},
        {metricId, offset: Number.MAX_SAFE_INTEGER + 1}])('rejects offsets that cannot name a producer page: %j', async input => {
        const server = producerServer(1);
        const params = Object.keys(input).length ? input : {offset: 0};
        expect(await callTool(server.tools, 'list_skills', params))
          .toMatchObject({success: false, reason: 'invalid_producer_offset',
            action_required: 'retry_list_skills_with_valid_producer_offset'});
      });
    });

    it('binds workspace skill registry for list_skills and invoke_skill', async () => {
      const workspaceSkill = {
        name: 'external_skill',
        type: 'atomic',
        meta: { display_name: 'External Skill', description: 'Workspace approved skill' },
      };
      const workspaceRegistry = {
        getAllSkills: jest.fn(() => [workspaceSkill]),
        getFragmentCache: jest.fn(() => new Map([['fragments/external.sql', 'external AS (SELECT 1 AS value)']])),
        getSkill: jest.fn(() => ({ type: 'atomic', name: 'external_skill' })),
        getVendorOverride: jest.fn(() => undefined),
        hasVendorOverrides: jest.fn(() => false),
        getSkillOrigin: jest.fn(() => ({
          origin: 'external_pack',
          packId: 'local-pack',
          packVersion: '1.0.0',
          trustState: 'approved',
          sourcePath: '/managed/local-pack',
        })),
      };
      const adapter = {
        adaptSkillResult: jest.fn((r: unknown) => r),
        setSkillRegistry: jest.fn(),
        listSkills: jest.fn(async () => [{
          id: 'external_skill',
          displayName: 'External Skill',
          description: 'Workspace approved skill',
          type: 'atomic',
          keywords: ['external'],
          origin: workspaceRegistry.getSkillOrigin(),
        }]),
      } as unknown as ReturnType<typeof createSkillAnalysisAdapter>;
      (createSkillAnalysisAdapter as jest.MockedFunction<typeof createSkillAnalysisAdapter>)
        .mockReturnValueOnce(adapter);
      (getWorkspaceSkillRegistry as jest.MockedFunction<typeof getWorkspaceSkillRegistry>)
        .mockResolvedValue({
          registry: workspaceRegistry,
          registryFingerprint: 'workspace-fingerprint-1',
          enabledPacks: [],
          getSkillOrigin: workspaceRegistry.getSkillOrigin,
        } as unknown as Awaited<ReturnType<typeof getWorkspaceSkillRegistry>>);
      const { tools, mockSkillExecutor } = createTestServer({
        knowledgeScope: { tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a' },
      });

      const skills = await callTool(tools, 'list_skills', {});
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Workspace skill', goal: 'Run approved workspace skill', expectedTools: ['invoke_skill'] }],
        successCriteria: 'Workspace skill executes through the request-scoped registry',
      });
      await callTool(tools, 'invoke_skill', { skillId: 'external_skill', params: {} });

      expect(adapter.setSkillRegistry).toHaveBeenCalledWith(
        expect.objectContaining({ getAllSkills: expect.any(Function) }),
        'workspace-fingerprint-1',
      );
      expect(mockSkillExecutor.replaceRegisteredSkills).toHaveBeenCalledWith([workspaceSkill]);
      expect(mockSkillExecutor.setFragmentRegistry).toHaveBeenCalledWith(workspaceRegistry.getFragmentCache());
      expect(skills).toEqual([
        expect.objectContaining({
          id: 'external_skill',
          origin: expect.objectContaining({
            origin: 'external_pack',
            packId: 'local-pack',
            packVersion: '1.0.0',
            trustState: 'approved',
          }),
        }),
      ]);
      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'external_skill',
        'test-trace-123',
        {},
        expect.objectContaining({ signal: undefined }),
      );
    });

    it('never replaces the executor registry for a pinned run snapshot', async () => {
      const pinnedRegistry = {
        registryFingerprint: 'pinned-skill-registry',
        overlayGeneration: 'overlay:pinned',
        getAllSkills: jest.fn(() => []),
        getFragmentCache: jest.fn(() => new Map()),
      };
      const runtimeSnapshot = {
        scope: {tenantId: 'tenant-a', workspaceId: 'workspace-a'},
        baseSkillRegistryFingerprint: 'base-skills',
        baseStrategyRegistryFingerprint: 'base-strategies',
        overlayGeneration: 'overlay:pinned',
        skillRegistry: pinnedRegistry,
        strategyRegistry: {} as never,
      };
      const workspaceLookupCount = (
        getWorkspaceSkillRegistry as jest.MockedFunction<
          typeof getWorkspaceSkillRegistry
        >
      ).mock.calls.length;
      const server = withEffectiveRuntimeRegistrySnapshot(
        runtimeSnapshot as never,
        () => createTestServer(),
      );

      await callTool(server.tools, 'list_skills', {});

      expect(server.mockSkillExecutor.replaceRegisteredSkills)
        .not.toHaveBeenCalled();
      expect(server.mockSkillExecutor.setFragmentRegistry)
        .not.toHaveBeenCalled();
      expect(getWorkspaceSkillRegistry)
        .toHaveBeenCalledTimes(workspaceLookupCount);
    });

    it('reports exact scope support from the pinned registry catalog, as each Skill computes it alone', async () => {
      const meta = (name: string) => ({display_name: name, description: name});
      // Plain SQL, no SQL at all, a missing reference and a cycle, whose reason depends on where the walk starts.
      const definitions: SkillDefinition[] = [
        {name: 'plain_sql', type: 'atomic', version: '1', meta: meta('plain'), sql: 'SELECT 1',
          inputs: [{name: 'timeout_ns', type: 'timestamp', required: true, description: 'Timeout (ns)'}]},
        {name: 'empty_skill', type: 'composite', version: '1', meta: meta('empty'), steps: []},
        {name: 'missing_ref', type: 'composite', version: '1', meta: meta('missing'), steps: [{id: 'ref', skill: 'absent_skill'}]},
        {name: 'cycle_a', type: 'composite', version: '1', meta: meta('a'), steps: [{id: 'b', skill: 'cycle_b'}]},
        {name: 'cycle_b', type: 'composite', version: '1', meta: meta('b'), steps: [{id: 'a', skill: 'cycle_a'}]},
      ] as SkillDefinition[];
      const pinnedRegistry = {
        registryFingerprint: `pinned-catalog-${Date.now()}`,
        overlayGeneration: 'overlay:pinned',
        getAllSkills: jest.fn(() => definitions),
        getFragmentCache: jest.fn(() => new Map<string, string>()),
      };
      const adapter = {
        adaptSkillResult: jest.fn((r: unknown) => r),
        setSkillRegistry: jest.fn(),
        listSkills: jest.fn(async () => [...definitions.map(definition => ({id: definition.name,
          displayName: definition.name, description: definition.name, type: definition.type, keywords: []})),
        {id: 'unregistered', displayName: 'x', description: 'x', type: 'atomic', keywords: []}]),
      } as unknown as ReturnType<typeof createSkillAnalysisAdapter>;
      (createSkillAnalysisAdapter as jest.MockedFunction<typeof createSkillAnalysisAdapter>).mockReturnValueOnce(adapter);
      const server = withEffectiveRuntimeRegistrySnapshot({
        scope: {tenantId: 'tenant-a', workspaceId: 'workspace-a'},
        baseSkillRegistryFingerprint: 'base-skills',
        baseStrategyRegistryFingerprint: 'base-strategies',
        overlayGeneration: 'overlay:pinned',
        skillRegistry: pinnedRegistry,
        strategyRegistry: {} as never,
      } as never, () => createTestServer());

      const listed = await callTool(server.tools, 'list_skills', {});
      const byName = new Map(definitions.map(definition => [definition.name, definition]));
      const fragments = new Map<string, string>();
      const detail = await callTool(server.tools, 'list_skills', {skillId: 'plain_sql'});
      expect(detail).toMatchObject({skillId: 'plain_sql', parameterContract: {
        requiredParams: ['timeout_ns'], allowedParams: ['timeout_ns'],
        inputs: [{name: 'timeout_ns', description: 'Timeout (ns)'}],
      }, exactProcessScope: listed.find((skill: any) => skill.id === 'plain_sql').exactProcessScope});
      expect(server.mockSkillExecutor.execute).not.toHaveBeenCalled();
      for (const definition of definitions) {
        expect([definition.name, listed.find((skill: any) => skill.id === definition.name)?.exactProcessScope])
          .toEqual([definition.name, getExactProcessScopeSupport(definition, byName, fragments)]);
      }
      expect(listed.find((skill: any) => skill.id === 'unregistered')?.exactProcessScope)
        .toEqual({supported: false, reason: 'Skill definition is unavailable'});
      // The two cycle members name the Skill where each walk came back.
      expect(listed.find((skill: any) => skill.id === 'cycle_a')?.exactProcessScope.reason)
        .not.toEqual(listed.find((skill: any) => skill.id === 'cycle_b')?.exactProcessScope.reason);
    });

    it('keeps fetch_artifact available in lightweight mode for skill artifacts', () => {
      const { tools, allowedTools } = createTestServer({ lightweight: true });

      expect([...tools.keys()]).toEqual(expect.arrayContaining([
        'execute_sql',
        'fetch_artifact',
        'invoke_skill',
        'list_skills',
        'lookup_sql_schema',
      ]));
      expect(allowedTools).toContain(MCP_NAME_PREFIX + 'fetch_artifact');
      expect(tools.has('submit_plan')).toBe(true);
    });

    it('exposes list_skills in lightweight mode so invoke_skill is discoverable', () => {
      // Registering invoke_skill without a catalog leaves every skill but the
      // one named in the quick prompt unreachable, and questions degrade into
      // hand-written exploratory SQL.
      const { tools, allowedTools } = createTestServer({ lightweight: true });

      expect(tools.has('list_skills')).toBe(true);
      expect(allowedTools).toContain(MCP_NAME_PREFIX + 'list_skills');
      expect(tools.has('detect_architecture')).toBe(true);
      expect(tools.has('list_stdlib_modules')).toBe(true);
    });

    // The bounded window is a description budget, not a filter: the registry's
    // own order is alphabetical by directory, so a network question used to
    // read fifteen unrelated descriptions and find `network_analysis` as a
    // bare id — the one skill that answers it, indistinguishable from noise.
    it('ranks the described quick catalog by the question without hiding a match', async () => {
      const filler = Array.from({length: 15}, (_, index) => ({
        id: `anr_check_${index}`, displayName: `ANR check ${index}`, description: `Unrelated skill ${index}.`,
        type: 'atomic', keywords: ['anr', '无响应'], tags: ['anr'],
      }));
      const relevant = [
        {id: 'network_analysis', displayName: '网络活动分析', description: '分析网络包收发活动、协议分布和功耗影响。',
          type: 'composite', keywords: ['网络', '流量', '数据包', 'network', 'traffic'], tags: ['network', 'packet']},
        {id: 'media_codec_activity', displayName: 'MediaCodec 活动', description: '分析编解码器活动。',
          type: 'atomic', keywords: ['MediaCodec', '解码卡顿', '音视频'], tags: ['media']},
      ];
      const adapter = {
        adaptSkillResult: jest.fn((r: unknown) => r),
        setSkillRegistry: jest.fn(),
        listSkills: jest.fn(async () => [...filler, ...relevant]),
      } as unknown as ReturnType<typeof createSkillAnalysisAdapter>;
      (createSkillAnalysisAdapter as jest.MockedFunction<typeof createSkillAnalysisAdapter>)
        .mockReturnValueOnce(adapter);
      const { tools } = createTestServer({ lightweight: true, userQuery: '网络加载很慢 解码卡顿' });

      const result = await callTool(tools, 'list_skills', {});
      const describedIds = result.skills.map((skill: any) => skill.id);

      expect(result.matched).toBe(17);
      expect(describedIds.slice(0, 2)).toEqual(['network_analysis', 'media_codec_activity']);
      expect(result.skills.slice(0, 2).every((skill: any) => skill.matchedByQuery === true)).toBe(true);
      expect(result.skills.slice(2).every((skill: any) => skill.matchedByQuery === false)).toBe(true);
      expect(describedIds).toHaveLength(15);
      // Ties keep the registry order; nothing matched is dropped from the ids.
      expect(describedIds.slice(2)).toEqual(filler.slice(0, 13).map(skill => skill.id));
      expect([...describedIds, ...result.otherMatchedIds].sort())
        .toEqual([...filler, ...relevant].map(skill => skill.id).sort());
    });

    it.each([false, true])('discovers the real PMU producer in the CPU SDK catalog (lightweight=%s)', async lightweight => {
      const {SkillRegistry} = jest.requireActual<typeof import('../../services/skillEngine/skillLoader')>(
        '../../services/skillEngine/skillLoader');
      const realRegistry = new SkillRegistry();
      await realRegistry.loadSkills(path.resolve(__dirname, '../../../skills'));
      const realAdapter = jest.requireActual<typeof import('../../services/skillEngine/skillAnalysisAdapter')>(
        '../../services/skillEngine/skillAnalysisAdapter');
      (createSkillAnalysisAdapter as jest.MockedFunction<typeof createSkillAnalysisAdapter>)
        .mockImplementationOnce((processor, eventHandler) => realAdapter.createSkillAnalysisAdapter(processor,
          eventHandler, {registry: realRegistry, registryFingerprint: 'real-cpu-discovery'}));
      (getWorkspaceSkillRegistry as jest.MockedFunction<typeof getWorkspaceSkillRegistry>)
        .mockResolvedValueOnce({registry: realRegistry, registryFingerprint: 'real-cpu-discovery', enabledPacks: [],
          getSkillOrigin: realRegistry.getSkillOrigin.bind(realRegistry)} as unknown as
          Awaited<ReturnType<typeof getWorkspaceSkillRegistry>>);
      const server = createTestServer({lightweight, userQuery: '应用滑动卡顿，分析CPU热点在哪里',
        knowledgeScope: {tenantId: 'cpu-discovery', workspaceId: 'real-built-ins'}});
      const definition = server.toolDefinitions.find(tool => tool.name === 'list_skills')!;
      const native = createPiAgentCoreToolFromSharedSpec(definition.shared,
        {allowedToolNames: new Set(['list_skills'])});

      const response = await native.execute('real-cpu-catalog', {category: 'cpu'}, undefined);
      const outer = JSON.parse((response.content[0] as {text: string}).text);
      const catalog = JSON.parse(outer.content[0].text);
      expect(outer.truncated ?? false).toBe(false);
      const described = lightweight ? catalog.skills : catalog;
      const pmu = described.find((skill: {id: string}) => skill.id === 'linux_perf_counter_hotspots');
      expect(pmu).toBeDefined();
      expect(pmu.description).toBeTruthy();
      expect(realRegistry.getSkill(pmu.id)!.meta.description).toContain(pmu.description.replace(/…$/, ''));
      expect(pmu.exactProcessScope.supported).toBe(true);
      if (lightweight) expect(pmu.matchedByQuery).toBe(true);
      expect(server.mockTpService.query).not.toHaveBeenCalled();
    });

    it.each([false, true])('discovers the real camera producer in the media SDK catalog (lightweight=%s)', async lightweight => {
      const {SkillRegistry} = jest.requireActual<typeof import('../../services/skillEngine/skillLoader')>(
        '../../services/skillEngine/skillLoader');
      const realRegistry = new SkillRegistry();
      await realRegistry.loadSkills(path.resolve(__dirname, '../../../skills'));
      const realAdapter = jest.requireActual<typeof import('../../services/skillEngine/skillAnalysisAdapter')>(
        '../../services/skillEngine/skillAnalysisAdapter');
      (createSkillAnalysisAdapter as jest.MockedFunction<typeof createSkillAnalysisAdapter>)
        .mockImplementationOnce((processor, eventHandler) => realAdapter.createSkillAnalysisAdapter(processor,
          eventHandler, {registry: realRegistry, registryFingerprint: 'real-camera-discovery'}));
      (getWorkspaceSkillRegistry as jest.MockedFunction<typeof getWorkspaceSkillRegistry>)
        .mockResolvedValueOnce({registry: realRegistry, registryFingerprint: 'real-camera-discovery', enabledPacks: [],
          getSkillOrigin: realRegistry.getSkillOrigin.bind(realRegistry)} as unknown as
          Awaited<ReturnType<typeof getWorkspaceSkillRegistry>>);
      const server = createTestServer({lightweight, userQuery: '相机预览卡顿，分析原因',
        knowledgeScope: {tenantId: 'camera-discovery', workspaceId: 'real-built-ins'}});
      const definition = server.toolDefinitions.find(tool => tool.name === 'list_skills')!;
      const native = createPiAgentCoreToolFromSharedSpec(definition.shared,
        {allowedToolNames: new Set(['list_skills'])});
      const response = await native.execute('real-media-catalog', {category: 'media'}, undefined);
      const outer = JSON.parse((response.content[0] as {text: string}).text);
      const catalog = JSON.parse(outer.content[0].text);
      expect(outer.truncated ?? false).toBe(false);
      const described = lightweight ? catalog.skills : catalog;
      const camera = described.find((item: {id: string}) => item.id === 'camera_trace_evidence');
      expect(camera).toBeDefined();
      expect(camera.description).toBeTruthy();
      // Context can accompany an exact-scoped task; it is not target-filtered evidence.
      expect(camera.exactProcessScope).toEqual({supported: true, partial: true,
        limitations: [expect.stringContaining('not filtered to a target UPID')]});
      expect(described.some((item: {id: string}) => item.id === 'media_codec_activity')).toBe(true);
      if (lightweight) expect(camera.matchedByQuery).toBe(true);
      expect(server.mockTpService.query).not.toHaveBeenCalled();
    });

    it('audits first-wave safe reads as bounded metadata-only handlers', async () => {
      const runtimePerformanceRecorder = createRuntimePerformanceRecorder();
      const runManifestAttributionSink = createNoopAttributionSink(runtimePerformanceRecorder);
      const mutationSinkSpies = [
        runManifestAttributionSink.recordScene,
        runManifestAttributionSink.recordRuntime,
        runManifestAttributionSink.recordMode,
        runManifestAttributionSink.recordAdaptiveRouting,
        runManifestAttributionSink.recordCapabilityManifest,
        runManifestAttributionSink.recordSkillRegistry,
        runManifestAttributionSink.startSkillInvocation,
        runManifestAttributionSink.finishSkillInvocation,
        runManifestAttributionSink.recordUnknownSkillInvocation,
        runManifestAttributionSink.recordSqlStatement,
        runManifestAttributionSink.recordPromptTemplate,
        runManifestAttributionSink.recordInjection,
        runManifestAttributionSink.recordToolAllowlist,
        runManifestAttributionSink.recordTurn,
      ].filter(Boolean) as jest.Mock[];
      const codeLookupLedger = {
        recordSearch: jest.fn(),
        recordRead: jest.fn(),
        recordGraphQuery: jest.fn(),
        recordSymbolInspection: jest.fn(),
      };
      const ragStore = {
        search: jest.fn(),
        addDocument: jest.fn(),
      };
      const caseLibrary = {
        recallSimilarCases: jest.fn(),
        recallSimilarResults: jest.fn(),
      };
      const externalKnowledgeRegistry = {
        listSources: jest.fn(),
        search: jest.fn(),
      };
      const getSnapshot = jest.fn(() => null);
      const listSnapshots = jest.fn(() => []);
      const analysisResultSnapshotRepository = {
        getSnapshot,
        listSnapshots,
      } as unknown as TraceSimilaritySnapshotRepository;
      const server = withEffectiveRuntimeRegistrySnapshot(
        createRuntimeRegistrySnapshotForTest() as never,
        () => createTestServer({
          codeLookupLedger: codeLookupLedger as never,
          ragStore: ragStore as never,
          caseLibrary: caseLibrary as never,
          externalKnowledgeRegistry: externalKnowledgeRegistry as never,
          analysisResultSnapshotRepository,
          runManifestAttributionSink,
        }),
      );
      const { tools, toolDefinitions, mockTpService, mockSkillExecutor, artifactStore } = server;
      const safeReadDefinitions = toolDefinitions.filter(definition =>
        ['lookup_sql_schema', 'list_stdlib_modules'].includes(definition.name));

      expect(safeReadDefinitions.map(definition => definition.name).sort())
        .toEqual(['list_stdlib_modules', 'lookup_sql_schema']);
      expect(safeReadDefinitions.every(definition =>
        definition.shared.concurrency?.mode === 'commutative_read')).toBe(true);
      mockTpService.query.mockClear();
      mockSkillExecutor.execute.mockClear();
      mockSkillExecutor.executeCompositeSkill.mockClear();
      artifactStore.store.mockClear();
      artifactStore.fetch.mockClear();
      for (const spy of mutationSinkSpies) spy.mockClear();

      await callTool(tools, 'lookup_sql_schema', { keyword: 'frame' });
      await callTool(tools, 'list_stdlib_modules', { namespace: 'android' });

      expect(mockTpService.query).not.toHaveBeenCalled();
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
      expect(mockSkillExecutor.executeCompositeSkill).not.toHaveBeenCalled();
      expect(artifactStore.store).not.toHaveBeenCalled();
      expect(artifactStore.fetch).not.toHaveBeenCalled();
      expect(codeLookupLedger.recordSearch).not.toHaveBeenCalled();
      expect(codeLookupLedger.recordRead).not.toHaveBeenCalled();
      expect(codeLookupLedger.recordGraphQuery).not.toHaveBeenCalled();
      expect(codeLookupLedger.recordSymbolInspection).not.toHaveBeenCalled();
      expect(ragStore.search).not.toHaveBeenCalled();
      expect(ragStore.addDocument).not.toHaveBeenCalled();
      expect(caseLibrary.recallSimilarCases).not.toHaveBeenCalled();
      expect(caseLibrary.recallSimilarResults).not.toHaveBeenCalled();
      expect(externalKnowledgeRegistry.listSources).not.toHaveBeenCalled();
      expect(externalKnowledgeRegistry.search).not.toHaveBeenCalled();
      expect(getSnapshot).not.toHaveBeenCalled();
      expect(listSnapshots).not.toHaveBeenCalled();
      for (const spy of mutationSinkSpies) expect(spy).not.toHaveBeenCalled();
      expect(runtimePerformanceRecorder.seal().tools).toHaveLength(2);
    });

    it('binds explicit run manifest timing sink into detached MCP tool callbacks', async () => {
      const runtimePerformanceRecorder = createRuntimePerformanceRecorder();
      const runManifestAttributionSink = createNoopAttributionSink(runtimePerformanceRecorder);
      const { tools } = withEffectiveRuntimeRegistrySnapshot(
        createRuntimeRegistrySnapshotForTest() as never,
        () => createTestServer({runManifestAttributionSink}),
      );

      await callTool(tools, 'lookup_sql_schema', { keyword: 'frame' });

      expect(runtimePerformanceRecorder.seal().tools).toEqual([
        expect.objectContaining({
          mode: 'exclusive',
          schedulerWaitMs: 0,
          fallbackReason: 'commutative_read_not_admitted',
          outcome: 'ok',
        }),
      ]);
    });

    it('exposes no Trace tools for a no-Trace conversation', () => {
      const {tools} = createTestServer({
        lightweight: true,
        conversationTraceAttached: false,
      });

      expect(tools.has('execute_sql')).toBe(false);
      expect(tools.has('invoke_skill')).toBe(false);
      expect(tools.has('detect_architecture')).toBe(false);
      expect(tools.has('analyze_wait_chain')).toBe(false);
      expect(tools.has('lookup_sql_schema')).toBe(true);
    });

    it('keeps authorized source tools but no Trace tools in a no-Trace conversation', () => {
      const {tools} = createTestServer({
        lightweight: true,
        conversationTraceAttached: false,
        codeAwareMode: 'metadata_only',
        codebaseIds: ['app-codebase'],
      });

      expect(tools.has('search_codebase')).toBe(true);
      expect(tools.has('read_codebase_file')).toBe(true);
      expect(tools.has('execute_sql')).toBe(false);
      expect(tools.has('invoke_skill')).toBe(false);
      expect(tools.has('submit_plan')).toBe(true);
    });

    it('keeps lightweight Trace tools when conversation context is attached', () => {
      const {tools} = createTestServer({
        lightweight: true,
        conversationTraceAttached: true,
      });

      expect(tools.has('execute_sql')).toBe(true);
      expect(tools.has('invoke_skill')).toBe(true);
      expect(tools.has('submit_plan')).toBe(true);
    });

    it('reads strategy detail and discovery from the explicit pin without ALS', async () => {
      const base = getRegisteredScenes().find(def => def.scene === 'general');
      if (!base) throw new Error('Expected general strategy');
      const strategyRegistry = buildStrategyRegistrySnapshotFromDefinitions({
        overlayGeneration: 'test-pinned-strategy',
        definitions: [{...base, detailSections: [{
          id: 'pinned-detail', ref: 'general:pinned-detail', title: 'Pinned detail',
          keywords: [], content: 'PINNED_STRATEGY_DETAIL', default: true,
        }]}],
      });
      const {tools} = createTestServer({sceneType: 'general', strategyRegistry});
      expect(await callTool(tools, 'lookup_strategy_detail', {})).toMatchObject({
        success: true, informational: true, catalog: [{detailRef: 'general:pinned-detail', title: 'Pinned detail', description: 'PINNED_STRATEGY_DETAIL'}],
      });
      expect(await callTool(tools, 'lookup_strategy_detail', {detailRef: 'general:pinned-detail'}))
        .toMatchObject({success: true, content: 'PINNED_STRATEGY_DETAIL'});
      expect(await callTool(tools, 'lookup_strategy_detail', {detailRef: 'general:pinned-detail:trailing'}))
        .toMatchObject({success: false});
      expect(await callTool(tools, 'lookup_strategy_detail', {detailRef: 'general:missing'}))
        .toMatchObject({success: false, availableDetails: [{detailRef: 'general:pinned-detail', title: 'Pinned detail'}]});
    });

    it.each(['pinned', 'startup'] as const)('returns complete %s strategy detail including its final sections', async source => {
      const startup = getRegisteredScenes().find(def => def.scene === 'startup')!;
      const original = startup.detailSections.find(detail => detail.id === 'root_cause_tree')!;
      const content = source === 'startup' ? original.content
        : `${'Pinned methodology.\n\n'.repeat(2000)}### Final system evidence\nFINAL_PINNED_DETAIL`;
      const strategyRegistry = buildStrategyRegistrySnapshotFromDefinitions({
        overlayGeneration: `complete-detail-${source}`,
        definitions: [{...startup, detailSections: [{...original, content}]}],
      });
      const {tools} = createTestServer({sceneType: 'startup', strategyRegistry});
      const result = await callTool(tools, 'lookup_strategy_detail', {detailRef: original.ref});
      expect(content.length).toBeGreaterThan(6000);
      expect(result).toMatchObject({success: true, informational: true, content, contentTruncated: false});
      expect(result).not.toHaveProperty('contentMaxChars');
      expect(String(result.content).endsWith(content.slice(-500))).toBe(true);
      if (source === 'startup') expect(result.content).toContain('核心优先检查');
      // Shared native adapters serialize this full result, not the SSE summary.
      const serialized = runtimeToolSpec.stringifyRuntimeToolResult({
        content: [{type: 'text', text: JSON.stringify(result)}],
      });
      expect(JSON.parse(serialized).content).toBe(content);
    });

    it('keeps the same authorized capability set across response budgets', () => {
      const options = {
        referenceTraceId: 'reference-trace-456',
        codeAwareMode: 'metadata_only',
        codebaseIds: ['app-codebase'],
      };
      const full = createTestServer(options);
      const quick = createTestServer({...options, lightweight: true});
      expect(quick.allowedTools).toEqual(full.allowedTools);
      expect([...quick.tools.keys()]).toEqual([...full.tools.keys()]);
      expect(quick.toolDefinitions.map(def => [def.name, def.shared.evidenceEffect]))
        .toEqual(full.toolDefinitions.map(def => [def.name, def.shared.evidenceEffect]));
      expect(full.toolDefinitions.every(def => def.shared.evidenceEffect !== undefined)).toBe(true);
      expect(quick.tools.has('submit_plan')).toBe(true);
      expect(quick.tools.has('compare_skill')).toBe(true);
    });

    it.each([false, true])('allows existing artifacts but denies held acquisition handlers with lightweight=%s', async lightweight => {
      const factory = jest.spyOn(runtimeToolSpec, 'withRuntimeToolConcurrency');
      try {
        const server = createTestServer({lightweight, allowNewEvidence: false});
        // Every registered runtime spec, including the ones the request scope hides.
        const heldSql = factory.mock.results.map(({value}) => value as runtimeToolSpec.SharedToolSpec)
          .find(spec => spec.name === 'execute_sql');
        if (!heldSql) throw new Error('Expected registered SQL handler');
        const result = await heldSql.handler({sql: 'SELECT 1'}, {allowNewEvidence: true});
        expect(result.isError).toBe(true);
        expect(readRuntimeToolResultFacts(result)).toEqual({success: false});
        expect(server.mockTpService.query).not.toHaveBeenCalled();
        expect(server.mockSkillExecutor.execute).not.toHaveBeenCalled();
        for (const name of ['execute_sql', 'invoke_skill', 'analyze_wait_chain', 'query_perfetto_source']) {
          expect(server.tools.has(name)).toBe(false);
        }
        const artifactId = server.artifactStore.store({
          skillId: 'prior-skill', data: {columns: ['value'], rows: [[42]]},
        });
        expect(await callTool(server.tools, 'fetch_artifact', {artifactId, detail: 'summary'}))
          .toMatchObject({success: true});
        expect(server.mockTpService.query).not.toHaveBeenCalled();
      } finally {
        factory.mockRestore();
      }
    });

    it('states the expectedCalls skillId constraint so plans are not rejected twice', () => {
      // A real GLM run submitted a plan scoping fetch_artifact by skillId, was
      // rejected, and had to resubmit — two wasted provider round trips. The
      // constraint has to live on submit_plan, where the plan is written.
      const { toolDefinitions } = createTestServer({});
      const description = toolDefinitions.find(def => def.name === 'submit_plan')?.shared.description ?? '';

      expect(description).toMatch(/skillId/);
      expect(description).toMatch(/only.*invoke_skill/i);
      // A bare rule still leaked once in six real runs. The runtime compactor
      // strips the Examples block, so the concrete form must live inside the
      // rule sentence itself, not in an example.
      expect(description).toContain('{tool:"fetch_artifact"}');
      expect(description).not.toMatch(/\n\nExamples:/);
      expect(description).not.toMatch(/mandatory|MUST call|first action|BEFORE starting/i);
      expect(description).toMatch(/optional/i);
    });

    it('does not tell the model to call update_plan_phase on ordinary transitions', () => {
      // The methodology says ordinary phase transitions start automatically from
      // the next phase's first evidence call. A tool description that says "call
      // this when transitioning between phases" is closer to the decision and
      // wins, producing pure plan bookkeeping calls.
      const { toolDefinitions } = createTestServer({});
      const description = toolDefinitions.find(def => def.name === 'update_plan_phase')?.shared.description ?? '';

      expect(description).not.toMatch(/when transitioning between phases/i);
      expect(description).toMatch(/automatically/i);
      expect(description).toMatch(/do NOT call this/i);
      // Closing a phase with evidence and skipping must stay available.
      expect(description).toMatch(/summary/i);
      expect(description).toMatch(/skip/i);
    });

    it('compacts registered descriptions', () => {
      // A mechanism-depth run is offered every tool, the patch included.
      const scope: Parameters<typeof createTestServer>[0] = {
        referenceTraceId: 'reference-trace-456',
        codeAwareMode: 'metadata_only',
        codebaseIds: ['app-codebase'],
        codebaseRegistry: capableCodebaseRegistry(['app-codebase']),
        sourceDepth: 'mechanism',
      };
      const {tools, toolDefinitions} = createTestServer(scope);
      expect(toolDefinitions.some(def => def.role === 'final_candidate_submission')).toBe(false);

      const runtimeDescriptions = toolDefinitions.map(def => def.shared.description);
      const sdkDescriptions = [...tools.values()].map(tool => String((tool as any).description ?? ''));
      const totalChars = runtimeDescriptions.reduce((sum, description) => sum + description.length, 0);
      const descriptionByName = new Map(toolDefinitions.map(def => [def.name, def.shared.description]));

      expect(runtimeDescriptions.length).toBeGreaterThanOrEqual(25);
      expect(sdkDescriptions).toEqual(runtimeDescriptions);
      // Every description is model context on every turn. The ceiling rose from
      // 13_000 when `analyze_wait_chain` joined the set, by 200 for
      // `find_codebase_files` and by 400 for `locate_trace_anchor`; raise it
      // only for a new tool, never to make an existing description's growth pass.
      expect(totalChars).toBeLessThanOrEqual(14_600);
      console.info('[ToolDescriptionBudget]', JSON.stringify({totalChars}));
      for (const description of runtimeDescriptions) {
        expect(description.length).toBeLessThanOrEqual(1000);
        expect(description).not.toMatch(/\n\nExamples:/);
      }
      expect(runtimeDescriptions.join('\n')).toContain('Qualify JOIN columns');
      expect(runtimeDescriptions.join('\n')).toContain('expectedCalls');

      for (const name of ['execute_sql', 'execute_sql_on']) {
        const description = descriptionByName.get(name) ?? '';
        const template = name === 'execute_sql'
          ? 'prompt-execute-sql-tool-description' : 'prompt-execute-sql-on-tool-description';
        expect(description).toBe(requirePromptSegment(template) + '\n\n' +
          requirePromptSegment('prompt-sql-evidence-guidance'));
        expect(description).toContain('Qualify JOIN columns');
        expect(description).toContain('schema lookup when needed');
        expect(description).not.toContain('schema lookup first');
        expect(description).toContain('Prefer Skills; SQL=gaps');
        expect(description).toContain('Show gaps');
        expect(description).toContain('FrameTimeline: upid');
        expect(description).toContain('is_main_thread');
        expect(description).toContain('Frames=count logical IDs/process');
        expect(description).toContain('MIN(ts+dur,end)-MAX(ts,start)');
        expect(description).toContain('Handle dur<0 first');
        expect(description).toContain('Thread-state sum<=window');
        expect(description).toContain('ts<end AND ts+dur>start');
        expect(description).toContain('JOIN thread USING(utid), busy=thread.is_idle=0; NULL=unknown');
        expect(description).toContain('Zero dur!=zero count');
        expect(description).toContain('parallel CPU!=wall');
        expect(description).toContain('Counters=time-weighted holds+predecessor');
        expect(description).toContain('Unrounded REAL numerator/denominator');
        expect(description).toContain('CAST/ROUND=display');
        expect(description).toContain('aliases/formats!=authority');
        expect(description).toContain('columnUnits=issued;else stdlibColumnDocs=documented;else unknown');
        expect(description).toContain('modelEvidence=availability, not proof');
        expect(description).toContain('empty/unknown!=zero/absence');
        expect(description).toContain('list_skills');
        expect(description.length).toBeLessThan(1000);
        expect(description).not.toMatch(/COUNT\(\*\)|AVG\(value\)|ts BETWEEN|SUM\(dur\)/);
      }
      expect(descriptionByName.get('execute_sql')).toContain('steps/art-*!=tables');
      expect(descriptionByName.get('execute_sql')).toContain('fetch_artifact, not VALUES');
      expect(descriptionByName.get('execute_sql')).toContain('Current trace');
      expect(descriptionByName.get('execute_sql')).toContain('original_trace: native SELECT only');
      expect(descriptionByName.get('execute_sql')).toContain('no rewrite/INCLUDE/JOIN/CTE/fallback; default working');
      expect(descriptionByName.get('execute_sql_on')).toContain('see execute_sql');
      expect(descriptionByName.get('execute_sql_on')).toContain('trace=current/reference');
      expect(descriptionByName.get('execute_sql_on')).toContain('summary=true: stats+samples');
      expect(descriptionByName.get('resolve_hypothesis')).toContain('exact immutable statement');
      expect(descriptionByName.get('invoke_skill')).toContain('positive `upid`');
      expect(descriptionByName.get('invoke_skill')).toContain('Never infer an UPID');
      expect(descriptionByName.get('invoke_skill')).toContain('UPID can still fail');
      expect(descriptionByName.get('invoke_skill')).toContain('raw producer-declared units');
      expect(descriptionByName.get('invoke_skill')).toContain('Missing means unknown');
      // What raw SQL is for, and when a Skill comes first (B.2).
      expect(descriptionByName.get('execute_sql')).toContain('For what Skills and scene_evidence do not cover');
      expect(descriptionByName.get('invoke_skill')).toContain('Use it first for registered metric measurements');
      expect(descriptionByName.get('invoke_skill')).toBe(requirePromptSegment('prompt-invoke-skill-tool-description'));
      expect(descriptionByName.get('invoke_skill')).toContain('required detail Skills');
      expect(descriptionByName.get('invoke_skill')).toContain('CPU hotspots with observed `perf_counters`');
      expect(descriptionByName.get('invoke_skill')).toContain('collect event-track deltas via a registered Skill');
      expect(descriptionByName.get('invoke_skill')).toContain('Counts != deltas');
      expect(descriptionByName.get('invoke_skill')).toContain('missing callsites only limit symbol attribution');
      expect(descriptionByName.get('invoke_skill')).toContain('columnUnits');
      expect(descriptionByName.get('invoke_skill')).toContain('`fetch_artifact` its tables instead of re-running it');
      const proposePatchDescription = descriptionByName.get('propose_patch') ?? '';
      expect(proposePatchDescription).toBe(requirePromptSegment('prompt-propose-patch-tool-description'));
      expect(proposePatchDescription).toHaveLength(411);
      expect(proposePatchDescription).toContain('result.hits[].chunkId');
      expect(proposePatchDescription).toContain('context_chunk_ids');
      expect(proposePatchDescription).toContain('Read/search/graph reference IDs');
      expect(descriptionByName.has('record_source_use_decision')).toBe(false);
      expect(descriptionByName.get('resolve_hypothesis')).toContain('submit a new hypothesis');
    });

    it('fails closed for missing or empty required tool-description templates', () => {
      expect(() => requirePromptSegment('missing-tool-description-fixture')).toThrow(
        'Required prompt template is missing or empty');
      expect(() => requirePromptSegment('comments-only-fixture', '<!-- no tool contract -->')).toThrow(
        'Required prompt template is missing or empty');
      expect(requirePromptSegment('inline-fixture', '<!-- comment -->\nUse positive `upid`.')).toBe('Use positive `upid`.');
    });

    it('keeps critical tool families available under the broadest scoped request', () => {
      // A mechanism-depth run is offered every tool, the patch included.
      const { tools, allowedTools, toolDefinitions } = createTestServer({
        referenceTraceId: 'reference-trace-456',
        codeAwareMode: 'metadata_only',
        codebaseIds: ['app-codebase'],
        codebaseRegistry: capableCodebaseRegistry(['app-codebase']),
        sourceDepth: 'mechanism',
      });

      const runtimeNames = new Set(toolDefinitions.map(def => def.name));
      const requiredTools = [
        'fetch_artifact',
        'submit_plan',
        'update_plan_phase',
        'revise_plan',
        'lookup_strategy_detail',
        'compare_skill',
        'execute_sql_on',
        'get_comparison_context',
        'list_codebases',
        'search_codebase',
        'read_codebase_file',
        'query_code_graph',
        'inspect_code_symbol',
        'lookup_app_source',
        'lookup_kernel_source',
        'resolve_symbol',
        'propose_patch',
      ];

      for (const name of requiredTools) {
        expect(tools.has(name)).toBe(true);
        expect(runtimeNames.has(name)).toBe(true);
        expect(allowedTools).toContain(MCP_NAME_PREFIX + name);
      }
    });

    it.each([
      {
        label: 'full default',
        options: {},
        present: ['fetch_artifact', 'submit_plan', 'update_plan_phase', 'revise_plan'],
        absent: ['compare_skill', 'execute_sql_on', 'get_comparison_context', 'list_codebases', 'search_codebase', 'read_codebase_file', 'query_code_graph', 'inspect_code_symbol', 'lookup_app_source'],
      },
      {
        label: 'full with code-aware disabled',
        options: { codeAwareMode: 'off', codebaseIds: ['app-codebase'] },
        present: ['fetch_artifact', 'submit_plan', 'update_plan_phase', 'revise_plan'],
        absent: ['list_codebases', 'search_codebase', 'read_codebase_file', 'query_code_graph', 'inspect_code_symbol', 'lookup_app_source', 'lookup_kernel_source', 'resolve_symbol', 'propose_patch'],
      },
      {
        label: 'full with code-aware metadata',
        options: { codeAwareMode: 'metadata_only', codebaseIds: ['app-codebase'],
          codebaseRegistry: capableCodebaseRegistry(['app-codebase']) },
        present: ['fetch_artifact', 'submit_plan', 'list_codebases', 'search_codebase', 'read_codebase_file', 'query_code_graph', 'inspect_code_symbol', 'lookup_app_source', 'lookup_kernel_source', 'resolve_symbol'],
        // A patch is offered only to a mechanism-depth run.
        absent: ['compare_skill', 'execute_sql_on', 'get_comparison_context', 'propose_patch'],
      },
      {
        label: 'code-aware provider send at mechanism depth',
        options: { codeAwareMode: 'provider_send', codebaseIds: ['app-codebase'], sourceDepth: 'mechanism',
          codebaseRegistry: capableCodebaseRegistry(['app-codebase']) },
        present: ['query_code_graph', 'inspect_code_symbol', 'lookup_app_source', 'resolve_symbol', 'propose_patch'],
        absent: [],
      },
      {
        label: 'code-aware metadata without an index or graph',
        options: { codeAwareMode: 'metadata_only', codebaseIds: ['app-codebase'],
          codebaseRegistry: capableCodebaseRegistry([]) },
        present: ['list_codebases', 'search_codebase', 'read_codebase_file', 'find_codebase_files'],
        absent: ['query_code_graph', 'inspect_code_symbol', 'lookup_app_source', 'lookup_kernel_source', 'resolve_symbol', 'propose_patch'],
      },
      {
        label: 'full comparison',
        options: { referenceTraceId: 'reference-trace-456' },
        present: ['fetch_artifact', 'submit_plan', 'compare_skill', 'execute_sql_on', 'get_comparison_context'],
        absent: ['list_codebases', 'search_codebase', 'read_codebase_file', 'query_code_graph', 'inspect_code_symbol', 'lookup_app_source', 'lookup_kernel_source'],
      },
      {
        label: 'lightweight broad request',
        options: {
          lightweight: true,
          referenceTraceId: 'reference-trace-456',
          codeAwareMode: 'metadata_only',
          codebaseIds: ['app-codebase'],
          codebaseRegistry: capableCodebaseRegistry(['app-codebase']),
        },
        present: ['execute_sql', 'invoke_skill', 'lookup_sql_schema', 'fetch_artifact', 'submit_plan', 'update_plan_phase', 'compare_skill', 'execute_sql_on', 'list_codebases', 'search_codebase', 'read_codebase_file', 'query_code_graph', 'inspect_code_symbol', 'lookup_app_source'],
        absent: [],
      },
    ])('keeps scoped registry expectations stable for $label', ({ options, present, absent }) => {
      const { tools, allowedTools, toolDefinitions } = createTestServer(options as any);
      const runtimeNames = new Set(toolDefinitions.map(def => def.name));

      for (const name of present) {
        expect(tools.has(name)).toBe(true);
        expect(runtimeNames.has(name)).toBe(true);
        expect(allowedTools).toContain(MCP_NAME_PREFIX + name);
      }
      for (const name of absent) {
        expect(tools.has(name)).toBe(false);
        expect(runtimeNames.has(name)).toBe(false);
        expect(allowedTools).not.toContain(MCP_NAME_PREFIX + name);
      }
    });
  });

  describe('fetch_artifact', () => {
    it('omits formatted row values together with raw previews when rows are forbidden', async () => {
      const {tools, artifactStore} = createTestServer({userQuery: 'Do not fetch any raw rows for this request.'});
      artifactStore.generateCompactSummary.mockReturnValueOnce({id: 'art-1', rowCount: 1,
        preview: {ts: 394346114098058}, previewTimeSeconds: {ts: '394346.114098058'}});
      const invoked = await callTool(tools, 'invoke_skill', {skillId: 'scrolling_analysis'});
      expect(invoked.artifacts[0]).not.toHaveProperty('preview');
      expect(invoked.artifacts[0]).not.toHaveProperty('previewTimeSeconds');
      artifactStore.fetch.mockReturnValueOnce({id: 'art-1', rowCount: 1, columns: ['ts'],
        sampleRow: [394346114098058], sampleTimeSeconds: {ts: '394346.114098058'},
        preview: {ts: 394346114098058}, previewTimeSeconds: {ts: '394346.114098058'}});
      const fetched = await callTool(tools, 'fetch_artifact', {artifactId: 'art-1', detail: 'summary'});
      expect(JSON.stringify(fetched)).not.toMatch(/394346|TimeSeconds/);
    });

    it('guides ordinary full runs to summary-first while keeping targeted rows available', async () => {
      const {tools} = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Collect evidence',
          goal: 'Use the smallest artifact projection that answers the question',
          expectedCalls: [{tool: 'invoke_skill', skillId: 'scrolling_analysis'}],
        }],
        successCriteria: 'Artifact evidence is sufficient without mechanical pagination',
      });

      const skillResult = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: {process_name: 'com.example'},
      });
      const artifactId = skillResult.artifacts[0].id;
      const fetchDescription = tools.get('fetch_artifact')?.description ?? '';

      expect(skillResult.hint).toContain('detail="summary"');
      expect(skillResult.hint).toContain('minimum rows');
      expect(skillResult.hint).not.toContain('page through large datasets');
      expect(fetchDescription).toContain('Default to detail="summary"');
      expect(fetchDescription).toContain('minimum rows');
      expect(fetchDescription).not.toContain('use offset/limit to page through rows');

      const rows = await callTool(tools, 'fetch_artifact', {
        artifactId,
        detail: 'rows',
        limit: 1,
        purpose: 'Read one representative row missing from the aggregate',
      });
      expect(rows.success).toBe(true);
      expect(rows.detail).toBe('rows');
    });

    it.each([
      '不要读取任何 artifact 的原始 rows',
      '不用读取任何 artifact rows',
      'Do not fetch any raw rows for this request.',
    ])('enforces explicit raw-row bans across invoke and fetch surfaces: %s', async userQuery => {
      const {tools, artifactStore} = createTestServer({lightweight: true, userQuery});
      const skillResult = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: {process_name: 'com.example'},
      });
      const artifactId = skillResult.artifacts[0].id;

      expect(skillResult.artifacts[0]).not.toHaveProperty('preview');
      expect(skillResult.hint).toContain('forbids raw artifact rows');

      const rowsBeforeSummary = await tools.get('fetch_artifact')!.handler({artifactId, detail: 'rows', limit: 1});
      expect(isPolicyRefusalResult(rowsBeforeSummary)).toBe(true);
      expect(JSON.parse(rowsBeforeSummary.content[0].text)).toMatchObject({
        reason: 'raw_rows_forbidden',
        action_required: 'fetch_artifact',
      });

      const summary = await callTool(tools, 'fetch_artifact', {
        artifactId,
        detail: 'summary',
      });
      expect(summary.success).toBe(true);
      expect(summary).not.toHaveProperty('sampleRow');
      expect(summary.aggregate.complete).toBe(true);

      const fetchCallsBeforeBlockedRequests = artifactStore.fetch.mock.calls.length;
      const rows = await callTool(tools, 'fetch_artifact', {
        artifactId,
        detail: 'rows',
        limit: 1,
      });
      const full = await callTool(tools, 'fetch_artifact', {
        artifactId,
        detail: 'full',
      });
      const blocked = {
        success: false,
        error: 'artifact_access_policy_blocked',
        reason: 'raw_rows_forbidden',
        action_required: 'use_existing_artifact_summary',
      };
      expect(rows).toMatchObject(blocked);
      expect(full).toMatchObject(blocked);
      expect(artifactStore.fetch).toHaveBeenCalledTimes(fetchCallsBeforeBlockedRequests);
    });

    it('enforces the real conditional summary-first request per artifact', async () => {
      const userQuery = '请分析 trace。先用 fetch_artifact detail=summary 的 aggregate；aggregate.complete=true 时不要读取 rows、不要分页、不要逐帧扫描。';
      const {tools, artifactStore, mockSkillExecutor} = createTestServer({lightweight: true, userQuery});
      const firstSkill = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: {process_name: 'com.example'},
      });
      const firstArtifactId = firstSkill.artifacts[0].id;

      const beforeSummary = await callTool(tools, 'fetch_artifact', {
        artifactId: firstArtifactId,
        detail: 'rows',
        limit: 1,
      });
      expect(beforeSummary).toMatchObject({
        reason: 'summary_required_before_rows',
        action_required: 'fetch_artifact',
      });
      expect(artifactStore.fetch).not.toHaveBeenCalled();

      const summary = await callTool(tools, 'fetch_artifact', {
        artifactId: firstArtifactId,
        detail: 'summary',
      });
      expect(summary.aggregate.complete).toBe(true);
      const afterCompleteSummary = await callTool(tools, 'fetch_artifact', {
        artifactId: firstArtifactId,
        detail: 'rows',
        limit: 1,
      });
      expect(afterCompleteSummary).toMatchObject({
        reason: 'complete_summary_already_available',
        action_required: 'use_existing_artifact_summary',
      });

      mockSkillExecutor.execute.mockResolvedValueOnce({
        skillId: 'scrolling_analysis',
        success: true,
        displayResults: [{
          stepId: 'second',
          title: 'Second artifact',
          layer: 'list',
          format: 'table',
          data: {rows: [[2]], columns: ['value']},
        }],
        diagnostics: [],
        executionTimeMs: 5,
      } as any);
      const secondSkill = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: {process_name: 'com.example'},
      });
      const secondArtifactId = secondSkill.artifacts[0].id;
      const secondArtifactRows = await callTool(tools, 'fetch_artifact', {
        artifactId: secondArtifactId,
        detail: 'rows',
        limit: 1,
      });
      expect(secondArtifactRows).toMatchObject({
        reason: 'summary_required_before_rows',
        action_required: 'fetch_artifact',
      });
    });

    it('rejects a zero row limit in both the schema and the handler', async () => {
      const {tools} = createTestServer();

      expect(tools.get('fetch_artifact')?.schema?.limit.safeParse(0).success).toBe(false);
      const zeroRows = await callTool(tools, 'fetch_artifact', {artifactId: 'art-1', detail: 'rows', limit: 0});
      expect(zeroRows.error).toContain('limit must be >= 1');
    });

    it('allows minimum rows after an incomplete per-artifact summary', async () => {
      const {tools, artifactStore} = createTestServer({
        lightweight: true,
        userQuery: 'Use summary first. If aggregate.complete=true, do not fetch rows.',
      });
      const skillResult = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: {process_name: 'com.example'},
      });
      const artifactId = skillResult.artifacts[0].id;
      const defaultFetch = artifactStore.fetch.getMockImplementation();
      artifactStore.fetch.mockImplementation(function(this: any, id: string, detail: string, offset?: number, limit?: number) {
        const result = defaultFetch!.call(this, id, detail, offset, limit);
        return detail === 'summary'
          ? {...result, aggregate: {...result.aggregate, complete: false}}
          : result;
      });

      await callTool(tools, 'fetch_artifact', {artifactId, detail: 'summary'});
      const rows = await callTool(tools, 'fetch_artifact', {
        artifactId,
        detail: 'rows',
        limit: 1,
      });
      expect(rows.success).toBe(true);
      expect(rows.detail).toBe('rows');
    });

    it.each([
      '不分页，不要逐帧扫描',
      'Do not paginate or inspect individual frames.',
    ])('does not treat non-row constraints as a row ban: %s', async userQuery => {
      const {tools} = createTestServer({lightweight: true, userQuery});
      const skillResult = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: {process_name: 'com.example'},
      });
      const rows = await callTool(tools, 'fetch_artifact', {
        artifactId: skillResult.artifacts[0].id,
        detail: 'rows',
        limit: 1,
      });
      expect(rows.success).toBe(true);
    });

    it.each(['summary', 'full'] as const)(
      'ignores pagination arguments for %s detail',
      async detail => {
        const {tools, artifactStore} = createTestServer();

        const result = await callTool(tools, 'fetch_artifact', {
          artifactId: 'art-1',
          detail,
          offset: 'bad',
          limit: 0,
          purpose: 'Pagination is irrelevant outside rows detail',
        });

        expect(result.success).toBe(true);
        expect(result.detail).toBe(detail);
        expect(artifactStore.fetch).toHaveBeenCalledWith('art-1', detail, undefined, undefined);
      },
    );

    it('coerces string pagination arguments before fetching rows', async () => {
      const { tools } = createTestServer();

      const result = await callTool(tools, 'fetch_artifact', {
        artifactId: 'art-1',
        detail: 'rows',
        offset: '0',
        limit: '50',
        purpose: 'Verify pagination argument normalization',
      });

      expect(result.success).toBe(true);
      expect(result.offset).toBe(0);
      expect(result.limit).toBe(50);
      expect(result.detail).toBe('rows');
    });

    it('rejects invalid pagination strings with a tool-level error', async () => {
      const { tools } = createTestServer();

      const result = await callTool(tools, 'fetch_artifact', {
        artifactId: 'art-1',
        detail: 'rows',
        offset: 'bad',
        limit: '50',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('offset must be an integer');
    });

    it('attributes a pagination rejection to its fetch call and active phase', async () => {
      const { tools } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: '读取明细', goal: '分页读取前序表', expectedTools: ['fetch_artifact'] }],
        successCriteria: 'Rejected pagination keeps its attribution',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

      const result = await callTool(tools, 'fetch_artifact', {
        artifactId: 'art-1',
        detail: 'rows',
        offset: 'bad',
      });

      expect(result.success).toBe(false);
      expect(result.sourceToolCallId).toContain('fetch_artifact:');
      expect(result.paramsHash).toEqual(expect.any(String));
      expect(result.planPhaseId).toBe('p1');
    });

    it('separates original artifact attribution from the current fetch invocation', async () => {
      const { tools, analysisPlan } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: '概览数据表', goal: '调用 scrolling_analysis 生成概览表', expectedTools: ['invoke_skill'] },
          { id: 'p2', name: '根因深钻', goal: '读取前序表后选择代表帧深钻', expectedTools: ['fetch_artifact'] },
        ],
        successCriteria: 'Fetched artifact data keeps its origin phase',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });
      const skillResult = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: { process_name: 'com.example' },
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p2', status: 'in_progress' });

      const result = await callTool(tools, 'fetch_artifact', {
        artifactId: skillResult.artifacts[0].id,
        detail: 'rows',
        purpose: '读取概览阶段生成的表格，选择后续深钻对象',
      });

      expect(result.success).toBe(true);
      expect(result.planPhaseId).toBe('p2');
      expect(result.planPhaseTitle).toBe('根因深钻');
      expect(result.artifactPlanPhaseId).toBe('p1');
      expect(result.artifactPlanPhaseTitle).toBe('概览数据表');
      expect(result.planPhaseAttribution).toBe('active');
      expect(analysisPlan.current?.phases.find(p => p.id === 'p2')?.status).toBe('in_progress');
    });

    it('preserves identity sidecars when fetching skill artifacts', async () => {
      const { tools, mockSkillExecutor } = createTestServer({ lightweight: true });
      mockSkillExecutor.execute.mockResolvedValueOnce({
        skillId: 'process_identity_skill',
        success: true,
        displayResults: [{
          stepId: 'root',
          title: 'Identity Result',
          layer: 'overview',
          format: 'table',
          data: { rows: [[1]], columns: ['process_name'] },
        }],
        identityResolution: {
          version: 'identity_contract@1',
          identityRefId: 'identity:test',
          target: { traceId: 'test-trace-123', source: 'skill_param' },
          status: 'verified',
          processes: [],
          threads: [],
          warnings: [],
        },
        diagnostics: [{ severity: 'warning', message: 'identity warning' }],
        synthesizeData: [{
          stepId: 'synth',
          stepName: 'Synthesize Rows',
          success: true,
          data: [{ frame_id: 1, blocked_ms: 120 }],
        }],
        executionTimeMs: 5,
      } as any);

      const skillResult = await callTool(tools, 'invoke_skill', {
        skillId: 'process_identity_skill',
        params: { process_name: 'com.example' },
      });
      const fetched = await callTool(tools, 'fetch_artifact', {
        artifactId: skillResult.artifacts[0].id,
        detail: 'rows',
      });
      const fetchedDiagnostics = await callTool(tools, 'fetch_artifact', {
        artifactId: skillResult.diagnosticsArtifactId,
        detail: 'rows',
      });

      expect(fetched.identityResolution).toEqual(expect.objectContaining({
        identityRefId: 'identity:test',
        status: 'verified',
      }));
      expect(fetchedDiagnostics.identityResolution).toEqual(expect.objectContaining({
        identityRefId: 'identity:test',
        status: 'verified',
      }));
    });

    it('returns answerable lightweight artifact previews with evidence refs', async () => {
      const { tools, mockSkillExecutor } = createTestServer({ lightweight: true });
      mockSkillExecutor.execute.mockResolvedValueOnce({
        skillId: 'scrolling_analysis',
        skillName: '滑动性能分析',
        success: true,
        displayResults: [{
          stepId: 'frame_summary',
          title: '滑动性能概览',
          layer: 'overview',
          format: 'table',
          data: {
            columns: ['total_frames', 'perceived_jank_frames', 'jank_rate'],
            rows: [[347, 7, 2.02]],
          },
        }],
        identityResolution: {
          version: 'identity_contract@1',
          identityRefId: 'identity:test',
          target: {
            traceId: 'test-trace-123',
            packageName: 'com.example',
            processName: 'com.example',
            source: 'skill_param',
          },
          status: 'verified',
          processes: [],
          threads: [],
          warnings: [],
        },
        synthesizeData: [{
          stepId: 'large_synth',
          stepName: 'Large Synth',
          success: true,
          data: [{ frame_id: 1, blocked_ms: 120 }],
        }],
        executionTimeMs: 5,
      } as any);

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: { process_name: 'com.example' },
      });

      expect(result.quickMode).toBeUndefined();
      expect(result.hint).toContain('Previews do not limit conclusion coverage');
      expect(result.hint).not.toMatch(/900|3 claims|answer.*now|exactly two headings/i);
      expect(result.identity).toMatchObject({
        identityRefId: 'identity:test',
        status: 'verified',
        packageName: 'com.example',
        processName: 'com.example',
      });
      expect(result.identityResolution).toBeUndefined();
      expect(result.synthesizeArtifacts).toEqual([
        expect.objectContaining({stepId: 'large_synth', rowCount: 1}),
      ]);
      expect(result.artifacts).toEqual([
        expect.objectContaining({
          id: 'art-1',
          stepId: 'frame_summary',
          evidenceRefId: expect.stringContaining('data:skill:scrolling_analysis'),
          sourceToolCallId: expect.stringContaining('invoke_skill:'),
          preview: {
            total_frames: 347,
            perceived_jank_frames: 7,
            jank_rate: 2.02,
          },
        }),
      ]);
    });

    it('gives overview steps the lightweight inline previews before later detail steps', async () => {
      // sfb_doubao: scrolling_analysis's smoothness verdict was the 12th artifact and lost its preview.
      const {tools, mockSkillExecutor, artifactStore} = createTestServer({lightweight: true});
      const summarize = artifactStore.generateCompactSummary.getMockImplementation()!;
      artifactStore.generateCompactSummary.mockImplementation(function(this: any, id: string) {
        return {...summarize.call(this, id), previewTimeSeconds: {value: '394346.114098058'}};
      });
      const displayResults = Array.from({length: 13}, (_, index) => ({
        stepId: `step_${index}`, title: `Finding ${index}`, layer: index === 11 ? 'overview' : 'list', format: 'table',
        data: {columns: ['value'], rows: [[index]]},
      }));
      mockSkillExecutor.execute.mockResolvedValueOnce({
        skillId: 'scrolling_analysis', success: true, displayResults, diagnostics: [], executionTimeMs: 5,
      } as any);
      const result = await callTool(tools, 'invoke_skill', {skillId: 'scrolling_analysis'});
      for (const artifact of result.artifacts.filter((item: any) => !item.preview)) {
        expect(artifact).not.toHaveProperty('previewTimeSeconds');
      }
      const previewed = result.artifacts.filter((artifact: any) => artifact.preview).map((artifact: any) => artifact.stepId);
      expect(previewed).toEqual(['step_0', 'step_1', 'step_2', 'step_3', 'step_4', 'step_5', 'step_6', 'step_7',
        'step_8', 'step_11']);
      expect(result.artifacts.map((artifact: any) => artifact.stepId)).toEqual(displayResults.map(row => row.stepId));
    });

    it('keeps every lightweight evidence locator while bounding only inline previews', async () => {
      const {tools, mockSkillExecutor} = createTestServer({lightweight: true});
      const displayResults = Array.from({length: 14}, (_, index) => ({
        stepId: `step_${index}`, title: `Finding ${index}`, layer: 'detail', format: 'table',
        data: {columns: ['value'], rows: index < 12 ? [[index]] : []},
        ...(index === 13 ? {executionStatus: 'unavailable', executionMessage: 'Not captured'} : {}),
      }));
      mockSkillExecutor.execute.mockResolvedValueOnce({
        skillId: 'scrolling_analysis', success: true, displayResults, diagnostics: [],
        synthesizeData: [{stepId: 'hidden_tail', stepName: 'Internal evidence', success: true,
          data: [{value: 9001}]}], executionTimeMs: 5,
      } as any);
      const result = await callTool(tools, 'invoke_skill', {skillId: 'scrolling_analysis'});
      expect(result.artifacts.map((artifact: any) => artifact.stepId))
        .toEqual(displayResults.map(row => row.stepId));
      expect(result.artifacts.filter((artifact: any) => artifact.preview)).toHaveLength(10);
      for (const artifact of result.artifacts.slice(10)) {
        expect(artifact).toMatchObject({previewOmitted: true,
          evidenceRefId: expect.stringContaining('data:skill:scrolling_analysis'),
          sourceToolCallId: expect.stringContaining('invoke_skill:')});
        expect(artifact).not.toHaveProperty('preview');
      }
      expect(result.artifacts[12]).toMatchObject({rowCount: 0});
      expect(result.artifacts[13]).toMatchObject({rowCount: 0, executionStatus: 'unavailable'});
      const tail = await callTool(tools, 'fetch_artifact', {
        artifactId: result.artifacts[11].id, detail: 'rows',
        purpose: 'Read the later finding omitted from inline previews',
      });
      expect(tail).toMatchObject({success: true, rows: [[11]]});
      expect(result.synthesizeArtifacts).toHaveLength(1);
      const hidden = await callTool(tools, 'fetch_artifact', {
        artifactId: result.synthesizeArtifacts[0].artifactId, detail: 'rows',
        purpose: 'Read the independently collected internal evidence',
      });
      expect(hidden).toMatchObject({success: true, rows: [[9001]]});
    });

    it('keeps duplicate step ids aligned with their own artifacts and query reviews', async () => {
      const {tools, emittedUpdates, mockSkillExecutor} = createTestServer({
        lightweight: true,
        outputLanguage: 'en',
      });
      mockSkillExecutor.execute.mockResolvedValueOnce({
        skillId: 'scrolling_analysis',
        skillName: 'Scrolling analysis',
        success: true,
        displayResults: [
          {
            stepId: 'frame_summary',
            title: 'First frame summary',
            layer: 'overview',
            format: 'table',
            data: {columns: ['value'], rows: [[1]]},
          },
          {
            stepId: 'frame_summary',
            title: 'Second frame summary',
            layer: 'overview',
            format: 'table',
            data: {columns: ['value'], rows: [[2]]},
          },
        ],
        diagnostics: [],
        executionTimeMs: 5,
      } as any);

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
      });
      const envelopes = emittedUpdates
        .filter((update: any) => update.type === 'data')
        .flatMap((update: any) => update.content ?? [])
        .filter((envelope: any) => envelope.meta?.intent === 'skill_structured_result');

      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({success: true});
      expect(result.artifacts.map((artifact: any) => artifact.id)).toEqual([
        'art-1',
        'art-2',
      ]);
      expect(envelopes).toHaveLength(2);
      expect(envelopes.map((envelope: any) => envelope.meta.artifactId)).toEqual([
        'art-1',
        'art-2',
      ]);
      expect(envelopes.map((envelope: any) => envelope.data.rows[0][0])).toEqual([
        1,
        2,
      ]);
      for (const envelope of envelopes) {
        expect(envelope.meta.queryReview.source.artifactId).toBe(
          envelope.meta.artifactId,
        );
        expect(envelope.meta.queryReview.source.evidenceRefId).toBe(
          envelope.meta.evidenceRefId,
        );
        expect(envelope.meta.queryReview.purpose).toContain('returns value');
        expect(envelope.meta.queryReview.purpose).not.toMatch(/[\u3400-\u9fff]/u);
      }
    });

    it('creates fetchable diagnostics artifacts without display results', async () => {
      const { tools, mockSkillExecutor } = createTestServer({ lightweight: true });
      mockSkillExecutor.execute.mockResolvedValueOnce({
        skillId: 'diagnostics_identity_skill',
        success: true,
        displayResults: [],
        identityResolution: {
          version: 'identity_contract@1',
          identityRefId: 'identity:diagnostics',
          target: { traceId: 'test-trace-123', source: 'skill_param' },
          status: 'verified',
          processes: [],
          threads: [],
          warnings: [],
        },
        diagnostics: [{ severity: 'warning', message: 'identity warning' }],
        executionTimeMs: 5,
      } as any);

      const skillResult = await callTool(tools, 'invoke_skill', {
        skillId: 'diagnostics_identity_skill',
        params: { process_name: 'com.example' },
      });
      const fetchedDiagnostics = await callTool(tools, 'fetch_artifact', {
        artifactId: skillResult.diagnosticsArtifactId,
        detail: 'rows',
      });

      expect(skillResult.diagnosticsArtifactId).toBeTruthy();
      expect(fetchedDiagnostics.identityResolution).toEqual(expect.objectContaining({
        identityRefId: 'identity:diagnostics',
        status: 'verified',
      }));
    });

    it('creates fetchable synthesize artifacts without display results', async () => {
      const { tools, mockSkillExecutor } = createTestServer({ lightweight: true });
      mockSkillExecutor.execute.mockResolvedValueOnce({
        skillId: 'synthesize_identity_skill',
        success: true,
        displayResults: [],
        identityResolution: {
          version: 'identity_contract@1',
          identityRefId: 'identity:synthesize',
          target: { traceId: 'test-trace-123', source: 'skill_param' },
          status: 'verified',
          processes: [],
          threads: [],
          warnings: [],
        },
        synthesizeData: [{
          stepId: 'synth',
          stepName: 'Synthesize Rows',
          success: true,
          data: [{ frame_id: 1, blocked_ms: 120 }],
        }],
        executionTimeMs: 5,
      } as any);

      const skillResult = await callTool(tools, 'invoke_skill', {
        skillId: 'synthesize_identity_skill',
        params: { process_name: 'com.example' },
      });
      const fetchedSynthesize = await callTool(tools, 'fetch_artifact', {
        artifactId: skillResult.synthesizeArtifacts[0].artifactId,
        detail: 'rows',
      });

      expect(skillResult.synthesizeArtifacts).toHaveLength(1);
      expect(fetchedSynthesize.identityResolution).toEqual(expect.objectContaining({
        identityRefId: 'identity:synthesize',
        status: 'verified',
      }));
    });
  });

  describe('invoke_skill compatibility aliases', () => {
    it('fails fast on undeclared model parameters before executing the skill', async () => {
      const {tools, mockSkillExecutor} = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Blocking chain',
          goal: 'Run blocking chain analysis',
          expectedTools: ['invoke_skill'],
        }],
        successCriteria: 'Only declared Skill parameters are accepted',
      });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'blocking_chain_analysis',
        params: {
          process_name: 'com.example',
          start_ts: 100,
          end_ts: 200,
          thread_name: 'main',
        },
      });

      expect(result).toMatchObject({
        success: false,
        skillId: 'blocking_chain_analysis',
        invalidParams: ['thread_name'],
        parameterContract: {requiredParams: ['process_name', 'start_ts', 'end_ts'],
          allowedParams: expect.arrayContaining(['process_name', 'start_ts', 'end_ts'])},
        action_required: 'retry_invoke_skill_with_declared_params',
      });
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it.each(['status=unresolved, confidence=0', 'resolver failed (resolver unavailable)'])
    ('puts the complete identity refusal before the parameter contract: %s', detail => {
      // The stream keeps only the first 1200 characters. The failure must fit
      // before a contract, whose size grows with a Skill's declared inputs.
      const {tools, mockSkillExecutor} = createTestServer();
      const error = `Process identity could not be verified for skill "blocking_chain_analysis": ${detail}`;
      mockSkillExecutor.prepareInvocation.mockResolvedValueOnce({
        allowed: false, error, params: {}, inherited: {}, config: {policy: 'none'},
      } as never);
      return callTool(tools, 'invoke_skill', {skillId: 'blocking_chain_analysis',
        params: {process_name: 'com.example', start_ts: 100, end_ts: 200}}).then(result => {
        const text = JSON.stringify(result);
        expect(result.success).toBe(false);
        expect(text.indexOf('"error"')).toBeLessThan(text.indexOf('"parameterContract"'));
        expect(text.slice(0, 1200)).toContain(error.replace(/"/g, '\\"'));
        expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
      });
    });

    it('admits UPID and PID for process identity while rejecting an undeclared thread filter', async () => {
      const getSkillMock = skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>;
      const identitySkill = {
        type: 'atomic',
        name: 'blocking_chain_analysis',
        meta: {display_name: 'Identity selector', description: ''},
        identity: {
          policy: 'required',
          scope: 'process',
          aliases: ['process_name'],
          rewriteTo: 'recommended_process_name_param',
        },
        inputs: [{name: 'process_name', type: 'string', required: true}],
      } as any;
      getSkillMock.mockImplementation((name: string) => name === 'blocking_chain_analysis'
        ? identitySkill
        : ({type: 'atomic', name, identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''}} as any));
      try {
        const {tools, mockSkillExecutor} = createTestServer();
        await callTool(tools, 'submit_plan', {
          phases: [{
            id: 'p1',
            name: 'Resolve process identity',
            goal: 'Use the exact UPID returned by the identity sidecar',
            expectedCalls: [{tool: 'invoke_skill', skillId: 'blocking_chain_analysis'}],
          }],
          successCriteria: 'The identity gate consumes the selector before Skill validation',
        });

        const accepted = await callTool(tools, 'invoke_skill', {
          skillId: 'blocking_chain_analysis',
          params: {process_name: 'com.example', upid: 42},
        });
        const acceptedPid = await callTool(tools, 'invoke_skill', {
          skillId: 'blocking_chain_analysis', params: {pid: 4242},
        });
        const rejected = await callTool(tools, 'invoke_skill', {
          skillId: 'blocking_chain_analysis',
          params: {process_name: 'com.example', pid: 4242, thread_name: 'main'},
        });

        expect(accepted.success).toBe(true);
        expect(acceptedPid.success).toBe(true);
        expect(mockSkillExecutor.prepareInvocation).toHaveBeenCalledWith(
          'blocking_chain_analysis', 'test-trace-123', {pid: 4242}, expect.any(Object));
        expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
          'blocking_chain_analysis',
          'test-trace-123',
          expect.objectContaining({process_name: 'com.example', upid: 42}),
          expect.any(Object),
        );
        expect(rejected).toMatchObject({
          success: false,
          invalidParams: ['thread_name'],
          action_required: 'retry_invoke_skill_with_declared_params',
        });
      } finally {
        getSkillMock.mockImplementation((name: string) => ({
          type: 'atomic',
          name,
          identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''},
          ...(name === 'blocking_chain_analysis' ? {
            inputs: [
              {name: 'process_name', type: 'string', required: true},
              {name: 'start_ts', type: 'timestamp', required: true},
              {name: 'end_ts', type: 'timestamp', required: true},
            ],
          } : {}),
        } as any));
      }
    });

    it('does not inject process identity into a Skill that declares no identity inputs', async () => {
      const vsyncSkill = {
        type: 'atomic',
        name: 'vsync_config',
        meta: {display_name: 'VSync config', description: ''},
        inputs: [
          {name: 'start_ts', type: 'timestamp', required: false},
          {name: 'end_ts', type: 'timestamp', required: false},
        ],
      } as any;
      (skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>)
        .mockImplementationOnce(() => vsyncSkill)
        .mockImplementationOnce(() => vsyncSkill);
      const {tools, mockSkillExecutor} = createTestServer({packageName: 'com.example.app'});
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'VSync evidence',
          goal: 'Read the display cadence only when overview evidence is unavailable',
          expectedCalls: [{tool: 'invoke_skill', skillId: 'vsync_config'}],
        }],
        successCriteria: 'The zero-identity Skill executes without injected package filters',
      });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'vsync_config',
        params: {},
      });

      expect(result.success).toBe(true);
      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'vsync_config',
        'test-trace-123',
        {},
        expect.objectContaining({signal: undefined}),
      );
    });

    it.each(['process_name', 'package', 'upid', 'pid', 'thread_name'])('rejects an unused %s selector before a zero-identity Skill queries', async selector => {
      const getSkillMock = jest.mocked(skillRegistry.getSkill);
      const previous = getSkillMock.getMockImplementation();
      getSkillMock.mockImplementation(() => ({name: 'vsync_config', type: 'atomic',
        meta: {display_name: 'Vsync', description: 'Device display cadence'},
        process_scope: {role: 'global_context'}, inputs: [], sql: 'SELECT 1'} as any));
      try {
        const {tools, mockSkillExecutor, mockTpService} = createTestServer({lightweight: true});
        const result = await callTool(tools, 'invoke_skill', {skillId: 'vsync_config',
          params: {[selector]: ['upid', 'pid'].includes(selector) ? 42 : 'com.example'}});
        expect(result).toMatchObject({success: false, invalidParams: [selector]});
        expect(mockSkillExecutor.prepareInvocation).not.toHaveBeenCalled();
        expect(mockTpService.query).not.toHaveBeenCalled();
        expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
      } finally {
        if (previous) getSkillMock.mockImplementation(previous);
      }
    });

    // SP-CP-11: an inferred package used to be injected silently, and an
    // ambiguous detection had no way to say "no target is in effect".
    describe('default process scoping provenance', () => {
      const inferred = resolveFocusAppTarget({focusResult: {method: 'oom_adj', confidence: 'medium',
        primaryApp: 'com.tracedemo.stress', apps: [
          {packageName: 'com.tracedemo.stress', totalDurationNs: 11_000_000_000, switchCount: 3, score: 19},
          {packageName: 'com.google.android.as', totalDurationNs: 10_000_000, switchCount: 1, score: 10},
        ]}});
      const ambiguous = resolveFocusAppTarget({focusResult: {method: 'oom_adj', confidence: 'ambiguous', apps: [
        {packageName: 'com.example.a', totalDurationNs: 5, switchCount: 1, score: 25, pid: 10},
        {packageName: 'com.example.b', totalDurationNs: 4, switchCount: 1, score: 24, pid: 11},
      ]}});

      it('reports an injected inferred package with its provenance', async () => {
        const {tools, mockSkillExecutor} = createTestServer({packageName: inferred.packageName, focusTarget: inferred});
        const result = await callTool(tools, 'invoke_skill', {skillId: 'cpu_analysis', params: {}});

        expect(result.appliedDefaultProcess).toEqual({packageName: 'com.tracedemo.stress',
          source: 'auto_detected', confidence: 'medium'});
        expect(mockSkillExecutor.prepareInvocation.mock.calls[0][2]).toMatchObject({package: 'com.tracedemo.stress'});
      });

      it('reports a user package as user-scoped', async () => {
        const target = resolveFocusAppTarget({userPackageName: 'com.user.app'});
        const {tools} = createTestServer({packageName: target.packageName, focusTarget: target});
        const result = await callTool(tools, 'invoke_skill', {skillId: 'cpu_analysis', params: {}});
        expect(result.appliedDefaultProcess).toEqual({packageName: 'com.user.app', source: 'user'});
      });

      it('runs an optional-process Skill unscoped and says so when no package is in effect', async () => {
        const {tools, mockSkillExecutor} = createTestServer({focusTarget: ambiguous});
        const result = await callTool(tools, 'invoke_skill', {skillId: 'cpu_analysis', params: {}});

        expect(result.appliedDefaultProcess).toBeNull();
        expect(mockSkillExecutor.prepareInvocation.mock.calls[0][2]).toEqual({});
        expect(mockSkillExecutor.execute).toHaveBeenCalled();
      });

      it('adds no note when the model named the process itself', async () => {
        const {tools} = createTestServer({packageName: inferred.packageName, focusTarget: inferred});
        const result = await callTool(tools, 'invoke_skill', {skillId: 'cpu_analysis',
          params: {process_name: 'com.other.app'}});
        expect(result).not.toHaveProperty('appliedDefaultProcess');
      });

      it('returns candidates instead of running a required-process Skill without a target', async () => {
        const {tools, mockSkillExecutor} = createTestServer({focusTarget: ambiguous});
        const result = await callTool(tools, 'invoke_skill', {skillId: 'blocking_chain_analysis',
          params: {start_ts: 1, end_ts: 2}});

        expect(result).toMatchObject({success: false, reason: 'process_selector_required',
          action_required: 'retry_invoke_skill_with_process_selector',
          candidates: [{packageName: 'com.example.a', pid: 10, score: 25},
            {packageName: 'com.example.b', pid: 11, score: 24}]});
        expect(mockSkillExecutor.prepareInvocation).not.toHaveBeenCalled();
        expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
      });

      it('marks inferred packages in the comparison context', async () => {
        const reference = resolveFocusAppTarget({focusResult: {method: 'frame_timeline', confidence: 'high',
          primaryApp: 'com.tracedemo.stress', apps: [
            {packageName: 'com.tracedemo.stress', totalDurationNs: 1, switchCount: 100, score: 50}]}});
        const {tools} = createTestServer({referenceTraceId: 'ref-trace-456', packageName: inferred.packageName,
          focusTarget: inferred, referencePackageName: reference.packageName, referenceFocusTarget: reference});
        const result = await callTool(tools, 'get_comparison_context');

        expect(result.current).toMatchObject({packageName: 'com.tracedemo.stress', packageSource: 'auto_detected',
          packageConfidence: 'medium'});
        expect(result.reference).toMatchObject({packageName: 'com.tracedemo.stress', packageSource: 'auto_detected',
          packageConfidence: 'high'});
        expect(result).toMatchObject({packageAlignment: 'same', packageAlignmentBasis: 'inferred'});
      });
    });

    it('normalizes simple timestamp arithmetic expressions in skill params', async () => {
      const { tools, mockSkillExecutor } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Frame detail', goal: 'Run frame blocking skill', expectedTools: ['invoke_skill'] },
        ],
        successCriteria: 'Timestamp expressions are executable integers',
      });

      await callTool(tools, 'invoke_skill', {
        skillId: 'frame_blocking_calls',
        params: {
          process_name: 'com.example',
          start_ts: '506731768732822',
          end_ts: '506731768732822+18661250',
        },
      });

      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'frame_blocking_calls',
        'test-trace-123',
        {
          process_name: 'com.example',
          start_ts: '506731768732822',
          end_ts: '506731787394072',
        },
        expect.objectContaining({ signal: undefined }),
      );
    });

    it('delegates invoke_skill(detect_architecture) to the architecture detector and preserves an explicitly selected phase', async () => {
      const { tools, analysisPlan, mockSkillExecutor } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Trace 时间范围 + 架构确认', goal: '确认渲染架构', expectedTools: ['execute_sql', 'invoke_skill'] },
          { id: 'p2', name: '滑动概览', goal: '获取帧统计', expectedTools: ['invoke_skill'] },
        ],
        successCriteria: 'Confirm rendering architecture before frame analysis',
      });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'detect_architecture',
        planPhaseId: 'p1',
        params: { process_name: 'com.example.app' },
      });

      expect(result.success).toBe(true);
      expect(result.delegatedTool).toBe('detect_architecture');
      expect(result.type).toBe('Standard');
      expect(result.planPhaseId).toBe('p1');
      expect(result.sourceToolCallId).toContain('invoke_skill:');
      expect(analysisPlan.current?.phases[0].status).toBe('in_progress');
      expect(analysisPlan.current?.phases[1].status).toBe('pending');
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it('abstains before running the unscoped tool when focus is ambiguous', async () => {
      const {tools} = createTestServer({focusTarget: resolveFocusAppTarget({focusResult: {
        method: 'oom_adj', confidence: 'ambiguous', apps: [],
      }})});
      const result = await callTool(tools, 'detect_architecture', {});
      expect(result).toMatchObject({type: 'UNKNOWN', evidence: [], additionalInfo: {primaryBasis: 'ambiguous_target'}});
    });

    it('redetects the package explicitly requested by the delegated tool', async () => {
      const {createArchitectureDetector} = await import('../../agent/detectors/architectureDetector');
      const detect = jest.fn(async (_context: unknown) => ({type: 'UNKNOWN' as const, confidence: 0, evidence: []}));
      jest.mocked(createArchitectureDetector).mockReturnValueOnce({detect});
      const {tools} = createTestServer({packageName: 'app.a',
        cachedArchitecture: {type: 'FLUTTER', confidence: 0.9, evidence: []}});
      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'detect_architecture', params: {package: 'app.b'},
      });
      expect(result).toMatchObject({type: 'UNKNOWN', success: true});
      expect(result.cached).toBeUndefined();
      expect(detect).toHaveBeenCalledWith(expect.objectContaining({packageName: 'app.b'}));
    });

    it.each([
      ['detect_architecture', false], ['detect_architecture', true],
      ['invoke_skill', false], ['invoke_skill', true],
    ] as const)('retains %s cached=%s as issued context without proving heuristic claims', async (toolName, cached) => {
      const {ArtifactStore: RealArtifactStore} = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
      const {prepareClaimEvidence} = await import('../../services/evidence/claimEvidencePreparation');
      const {runClaimVerification} = await import('../../services/verifier/claimVerificationRunner');
      const store = new RealArtifactStore();
      const {tools} = createTestServer({artifactStore: store, ...(cached ? {
        cachedArchitecture: {type: 'Standard', confidence: 0.9, evidence: []},
      } : {})});
      const payload = await callTool(tools, toolName, toolName === 'invoke_skill' ? {skillId: 'detect_architecture'} : {});
      expect(payload.success).toBe(true);
      expect(payload.evidenceRefId).toBe(payload.sourceToolCallId);
      const options = {ownerKey: 'architecture-test', allowedTraces: [{traceId: 'test-trace-123', traceSide: 'current' as const}]};
      const view = store.createEvidenceReadView(options);
      const reference = {evidenceRefId: payload.sourceToolCallId, column: 'confidence', value: 999};
      const requests = [
        {key: 'issued', reference, requiredColumns: ['confidence']},
        {key: 'fake', reference: {evidenceRefId: 'detect_architecture:fake'}, requiredColumns: []},
        {key: 'conflict', reference: {...reference, sourceToolCallId: 'wrong-call'}, requiredColumns: []},
      ];
      expect(await view.resolveReferences(requests)).toEqual([
        {key: 'issued', status: 'missing', reason: 'execution_witness_unavailable'},
        {key: 'fake', status: 'missing', reason: 'evidence_not_retained'},
        {key: 'conflict', status: 'missing', reason: 'identifier_conflict',
          locatorDetail: {matchedFields: ['evidenceRefId'], conflictingFields: ['sourceToolCallId']}},
      ]);
      expect(await store.createEvidenceReadView({...options, allowedTraces: []}).resolveReferences([requests[0]]))
        .toEqual([{key: 'issued', status: 'denied', reason: 'trace_outside_read_scope'}]);
      const conclusionContract: import('../../agent/core/conclusionContract').ConclusionContract = {
        schemaVersion: 'conclusion_contract_v1', mode: 'focused_answer', bindingEligibility: 'eligible',
        conclusions: [], clusters: [], evidenceChain: [], uncertainties: [], nextSteps: [],
        claims: [{id: 'heuristic', kind: 'numeric', text: 'Confidence is 999', references: [reference],
          semantics: {schemaVersion: 'claim_semantics@1', predicate: 'numeric.cell', polarity: 'affirmed',
            discourse: 'asserted', quantifier: 'one', modality: 'certain',
            scope: {population: 'cited_rows', subjectRefs: [reference]}, numeric: {operator: 'eq', value: 999, unit: '%'}}}],
      };
      const preparedEvidence = await prepareClaimEvidence({conclusionContract, evidenceReadView: view});
      const verification = runClaimVerification({conclusionContract, preparedEvidence}).claimVerificationResult;
      expect(verification.status).not.toBe('failed');
      expect(verification.claimResults[0].referenceResults).toEqual([expect.objectContaining({status: 'not_checked'})]);
      expect(verification.claimResults[0].status).not.toBe('verified');
      expect(verification.claimResults[0].deterministicProof?.status).not.toBe('proved');
    });

    it.each(['detect_architecture', 'invoke_skill'])('projects %s detector rejection without evidence receipts', async toolName => {
      const actualDetector = jest.requireActual<typeof import('../../agent/detectors/architectureDetector')>(
        '../../agent/detectors/architectureDetector');
      const pipeline = jest.requireActual<typeof import('../../services/pipelineSkillLoader')>('../../services/pipelineSkillLoader');
      const failure = new Error('Pipeline registry unavailable');
      const initialize = jest.spyOn(pipeline, 'ensurePipelineSkillsInitialized').mockRejectedValueOnce(failure);
      jest.mocked(createArchitectureDetector).mockReturnValueOnce(actualDetector.createArchitectureDetector());
      try {
        const {ArtifactStore: RealArtifactStore} = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
        const store = new RealArtifactStore();
        const register = jest.spyOn(store, 'registerStandaloneEvidenceCapture');
        const {tools} = createTestServer({artifactStore: store});
        const raw = await tools.get(toolName)!.handler(toolName === 'invoke_skill' ? {skillId: 'detect_architecture'} : {});
        expect(raw.isError).toBe(true);
        const payload = JSON.parse(raw.content[0].text);
        expect(payload).toMatchObject({success: false, error: failure.message});
        expect(payload).not.toHaveProperty('type');
        expect(payload).not.toHaveProperty('confidence');
        expect(payload).not.toHaveProperty('evidence');
        expect(register).not.toHaveBeenCalled();
      } finally {
        initialize.mockRestore();
      }
    });

    it('matches the delegated alias through its exact structured invocation', async () => {
      const { tools, analysisPlan } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: '架构检测 + trace 时间范围', goal: '确认渲染架构类型和 trace 时间边界', expectedTools: ['invoke_skill'], expectedCalls: [{tool: 'invoke_skill', skillId: 'detect_architecture'}] },
          { id: 'p4', name: '缺帧检测（Phase 1.95）', goal: '检测 frame_production_gap，补充肥帧之外的感知卡顿来源', expectedTools: ['invoke_skill'], expectedCalls: [{tool: 'invoke_skill', skillId: 'frame_production_gap'}] },
        ],
        successCriteria: 'Architecture detection must stay on the architecture phase',
      });

      await callTool(tools, 'invoke_skill', {
        skillId: 'detect_architecture',
        params: { process_name: 'com.example.app' },
      });

      expect(analysisPlan.current?.phases.find(p => p.id === 'p1')?.status).toBe('in_progress');
      expect(analysisPlan.current?.phases.find(p => p.id === 'p4')?.status).toBe('pending');
    });
  });

  it('uses the live session language for emitted SQL query-review purpose', async () => {
    const {tools, emittedUpdates} = createTestServer({
      lightweight: true,
      outputLanguage: 'en',
    });

    const result = await callTool(tools, 'execute_sql', {
      sql: 'SELECT name FROM slice WHERE dur > 1000000',
    });
    const envelope = emittedUpdates
      .filter((update: any) => update.type === 'data')
      .flatMap((update: any) => update.content ?? [])
      .find((candidate: any) => candidate.meta?.source === 'execute_sql');

    expect(result.success).toBe(true);
    expect(envelope?.meta?.queryReview?.purpose).toContain('Queries slice');
    expect(envelope?.meta?.queryReview?.purpose).toContain('filters by dur > 1000000');
    expect(envelope?.meta?.queryReview?.purpose).not.toMatch(/[\u3400-\u9fff]/u);
  });

  describe('structural phase attribution', () => {
    it.each([
      {name: 'lookup_knowledge', params: {topic: 'cpu-scheduler'}},
      {name: 'list_skills', params: {}},
      {name: 'lookup_sql_schema', params: {keyword: 'frame'}},
      {name: 'list_stdlib_modules', params: {namespace: 'android'}},
      {name: 'get_comparison_context', params: {}},
    ])('fulfills a $name commitment only from its real successful handler receipt', async ({name, params}) => {
      const {tools, analysisPlan} = createTestServer({referenceTraceId: 'reference'});
      expect((await callTool(tools, 'submit_plan', {phases: [
        {id: 'p1', name: 'First', goal: 'Read', expectedTools: [name]},
        {id: 'p2', name: 'Second', goal: 'Read', expectedTools: [name]},
      ], successCriteria: 'Resolve'})).success).toBe(true);
      const input = {...params, planPhaseId: 'p2'};
      expect(tools.get(name)?.schema?.planPhaseId?.safeParse('p2').success).toBe(true);
      const raw = await tools.get(name)!.handler(input, {toolCallId: 'actual'});
      expect(readRuntimeToolResultFacts(raw)).toEqual({success: true});
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: name, toolCallId: 'actual', input, resultFacts: readRuntimeToolResultFacts(raw)});
      expect(analysisPlan.current?.toolCallLog[0]).toMatchObject({success: true, matchedPhaseId: 'p2'});
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p2', status: 'completed'})).success).toBe(true);
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p1', status: 'completed'})).success).toBe(false);
    });

    it('exposes explicit phase IDs on receipt-producing tools without passing them into Skill parameters', async () => {
      const {tools, mockSkillExecutor} = createTestServer({referenceTraceId: 'reference-trace'});
      for (const name of ['execute_sql', 'invoke_skill', 'detect_architecture', 'fetch_artifact', 'execute_sql_on', 'compare_skill']) {
        expect(tools.get(name)?.schema?.planPhaseId?.safeParse('phase').success).toBe(true);
      }
      await callTool(tools, 'invoke_skill', {skillId: 'cpu_analysis', params: {}, planPhaseId: 'unbound'});
      expect(mockSkillExecutor.execute).toHaveBeenCalled();
      expect(mockSkillExecutor.execute.mock.calls[0][2]).not.toHaveProperty('planPhaseId');
    });

    it.each(['root cause final conclusion', '架构 概览 全局上下文', 'unrelated'])(
      'keeps ambiguous SQL unbound regardless of query/phase prose: %s', async text => {
        const {tools, analysisPlan, mockTpService} = createTestServer({userQuery: text});
        await callTool(tools, 'submit_plan', {phases: [
          {id: 'a', name: text, goal: text, expectedTools: ['execute_sql']},
          {id: 'b', name: 'Other', goal: 'Other', expectedTools: ['execute_sql']},
        ], successCriteria: 'Resolve'});
        const unbound = await callTool(tools, 'execute_sql', {sql: 'SELECT 1'});
        expect(unbound.success).toBe(true);
        expect(unbound.planPhaseId).toBeUndefined();
        expect(analysisPlan.current?.phases.every(phase => phase.status === 'pending')).toBe(true);
        const bound = await callTool(tools, 'execute_sql', {sql: 'SELECT 1', planPhaseId: 'b'});
        expect(bound.planPhaseId).toBe('b');
        expect(mockTpService.query).toHaveBeenCalledTimes(2);
      },
    );

    it('keeps invalid or mismatched explicit phase IDs unbound while allowing legal evidence', async () => {
      const {tools, analysisPlan, mockTpService} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [
        {id: 'sql', name: 'SQL', goal: 'Read', expectedTools: ['execute_sql']},
        {id: 'skill', name: 'Skill', goal: 'Read', expectedTools: ['invoke_skill']},
      ], successCriteria: 'Resolve'});
      for (const planPhaseId of ['missing', 'skill']) {
        const input = {sql: 'SELECT 1', planPhaseId};
        const result = await callTool(tools, 'execute_sql', input);
        expect(result.success).toBe(true);
        expect(result.planPhaseId).toBeUndefined();
        recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'execute_sql', input, resultFacts: readRuntimeToolResultFacts(result)});
      }
      expect(analysisPlan.current?.toolCallLog.every(call => call.matchedPhaseId === undefined)).toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(2);
    });

    it('binds failed invocations structurally but only successful receipts close a phase', async () => {
      const {tools, analysisPlan, mockTpService} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Final conclusion', goal: 'Anything', expectedTools: ['execute_sql']}], successCriteria: 'Resolve'});
      mockTpService.query.mockResolvedValueOnce({columns: [], rows: [], error: 'unavailable', durationMs: 1});
      const input = {sql: 'SELECT 1', planPhaseId: 'p'};
      const failure = await callTool(tools, 'execute_sql', input);
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'execute_sql', input, toolCallId: 'failed', resultFacts: readRuntimeToolResultFacts(failure)});
      expect(analysisPlan.current?.toolCallLog[0]).toMatchObject({matchedPhaseId: 'p', success: false});
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed', summary: 'All complete'.repeat(100)})).success).toBe(false);
      const success = await callTool(tools, 'execute_sql', input);
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'execute_sql', input, toolCallId: 'success', resultFacts: readRuntimeToolResultFacts(success)});
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed', summary: '✓'})).success).toBe(true);
    });
  });

  describe('phase attribution ignores analysis wording', () => {
    it.each([
      {label: 'FrameTimeline overview', sql: 'SELECT MIN(ts) AS start_ts FROM actual_frame_timeline_slice'},
      {label: 'Root cause and blocking', sql: 'SELECT state, SUM(dur) AS total_ns FROM thread_state GROUP BY state'},
      {label: 'WebView startup', sql: "SELECT name FROM slice WHERE name GLOB '*WebView*'"},
    ])('keeps ambiguous $label SQL unbound until an explicit compatible phase is supplied', async ({label, sql}) => {
      const {tools, analysisPlan, emittedUpdates} = createTestServer({userQuery: label});
      await callTool(tools, 'submit_plan', {phases: [
        {id: 'a', name: label, goal: sql, expectedTools: ['execute_sql']},
        {id: 'b', name: 'Other interpretation', goal: 'Collect evidence', expectedTools: ['execute_sql']},
      ], successCriteria: 'Dispatch ownership comes from declarations'});
      await callTool(tools, 'update_plan_phase', {phaseId: 'a', status: 'in_progress'});
      const before = structuredClone(analysisPlan.current?.phases);
      const rawUnbound = await tools.get('execute_sql')!.handler({sql}, {toolCallId: 'unbound-call'});
      const unbound = readRuntimeToolResultFacts(rawUnbound);
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'execute_sql', toolCallId: 'unbound-call', input: {sql}, resultFacts: unbound});
      expect(analysisPlan.current?.toolCallLog.find(call => call.toolCallId === 'unbound-call')?.matchedPhaseId).toBeUndefined();
      const unboundEnvelope = emittedUpdates.filter((update: any) => update.type === 'data')
        .flatMap((update: any) => update.content ?? []).find((item: any) => item.meta?.source === 'execute_sql');
      expect(unbound.success).toBe(true);
      expect(unbound.planPhaseId).toBeUndefined();
      expect(unboundEnvelope?.meta).toMatchObject({planPhaseAttribution: 'ambiguous', sourceToolCallId: expect.any(String)});
      expect(analysisPlan.current?.phases).toEqual(before);

      const input = {sql, planPhaseId: 'b'};
      const raw = await tools.get('execute_sql')!.handler(input, {toolCallId: 'explicit-b'});
      const facts = readRuntimeToolResultFacts(raw);
      expect(facts).toMatchObject({success: true, planPhaseId: 'b'});
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'execute_sql', toolCallId: 'explicit-b', input, resultFacts: facts});
      expect(analysisPlan.current?.toolCallLog).toContainEqual(expect.objectContaining({
        toolCallId: 'explicit-b', matchedPhaseId: 'b', success: true,
      }));
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'b', status: 'completed'})).success).toBe(true);
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'a', status: 'completed'})).success).toBe(false);
    });

    it.each(['scoped data', 'architecture root cause', '线程阻塞与启动'])(
      'does not create a missing SQL declaration from the title %s', async label => {
        const {tools, analysisPlan, emittedUpdates} = createTestServer();
        await callTool(tools, 'submit_plan', {phases: [
          {id: 'skill', name: label, goal: 'Read trace ranges using SQL', expectedTools: ['invoke_skill']},
        ], successCriteria: 'Undeclared tools stay unbound'});
        await callTool(tools, 'update_plan_phase', {phaseId: 'skill', status: 'in_progress'});
        const before = structuredClone(analysisPlan.current?.phases);
        const result = await callTool(tools, 'execute_sql', {sql: 'SELECT MIN(ts) AS start_ts FROM actual_frame_timeline_slice'});
        const envelope = emittedUpdates.filter((update: any) => update.type === 'data')
          .flatMap((update: any) => update.content ?? []).find((item: any) => item.meta?.source === 'execute_sql');
        expect(result.success).toBe(true);
        expect(envelope?.meta).toMatchObject({planPhaseAttribution: 'unexpected_tool', sourceToolCallId: expect.any(String)});
        expect(envelope?.meta?.planPhaseId).toBeUndefined();
        expect(analysisPlan.current?.phases).toEqual(before);
      },
    );

    it('uses a unique exact Skill matcher despite misleading titles and retains the native receipt', async () => {
      const {tools, analysisPlan, emittedUpdates} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [
        {id: 'cpu', name: 'Scrolling and jank', goal: 'Frame analysis', expectedCalls: [{tool: 'invoke_skill', skillId: 'cpu_analysis'}]},
        {id: 'scroll', name: 'CPU diagnosis', goal: 'Processor usage', expectedCalls: [{tool: 'invoke_skill', skillId: 'scrolling_analysis'}]},
      ], successCriteria: 'Specific tool declarations determine attribution'});
      const input = {skillId: 'cpu_analysis', params: {}};
      const raw = await tools.get('invoke_skill')!.handler(input, {toolCallId: 'cpu-receipt'});
      const facts = readRuntimeToolResultFacts(raw);
      expect(facts).toMatchObject({success: true, planPhaseId: 'cpu'});
      const envelope = emittedUpdates.filter((update: any) => update.type === 'data')
        .flatMap((update: any) => update.content ?? []).find((item: any) => item.meta?.skillId === 'cpu_analysis');
      expect(envelope?.meta).toMatchObject({planPhaseId: 'cpu', sourceToolCallId: expect.any(String)});
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'invoke_skill', toolCallId: 'cpu-receipt', input, resultFacts: facts});
      expect(analysisPlan.current?.toolCallLog).toContainEqual(expect.objectContaining({
        toolName: 'invoke_skill', skillId: 'cpu_analysis', matchedPhaseId: 'cpu', success: true, toolCallId: 'cpu-receipt',
      }));
      expect(analysisPlan.current?.phases.find(phase => phase.id === 'scroll')?.status).toBe('pending');
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'cpu', status: 'completed'})).success).toBe(true);
    });
  });

  describe('plan enforcement (P0-G10)', () => {
    function setScrollingArchitectureSqlPlan(
      analysisPlan: {current: AnalysisPlanV3 | null},
      phaseId = 'p1',
    ): void {
      analysisPlan.current = {
        phases: [{
          id: phaseId,
          name: 'WebView/Texture 架构因果链',
          goal: '用 TextureView producer 与 WebView drawfunctor 直接证据判定生产端与同步等待',
          expectedTools: ['execute_sql'],
          status: 'in_progress',
        }],
        successCriteria: 'Bounded architecture evidence',
        submittedAt: Date.now(),
        toolCallLog: [],
      };
    }

    it('allows further evidence within the run budget regardless of the phase title', async () => {
      const {tools, analysisPlan, mockTpService} = createTestServer({sceneType: 'scrolling'});
      setScrollingArchitectureSqlPlan(analysisPlan);

      const first = await callTool(tools, 'execute_sql', {sql: 'SELECT 1'});
      const second = await callTool(tools, 'execute_sql', {sql: 'SELECT 2'});

      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(2);
    });

    it('does not let an earlier or active phase title refuse concurrent SQL', async () => {
      const {tools, analysisPlan, mockTpService} = createTestServer({sceneType: 'scrolling'});
      setScrollingArchitectureSqlPlan(analysisPlan, 'p2');
      analysisPlan.current!.phases.unshift({
        id: 'p1',
        name: 'batch 根因聚合读取',
        goal: '读取 batch_frame_root_cause 的 reason_code 聚合',
        expectedTools: ['execute_sql'],
        status: 'pending',
      });

      const [first, second] = await Promise.all([
        callTool(tools, 'execute_sql', {sql: 'SELECT 1'}),
        callTool(tools, 'execute_sql', {sql: 'SELECT 2'}),
      ]);

      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(2);
    });

    it('allows a corrected SQL query after a failed attempt in the same phase', async () => {
      const {tools, analysisPlan, mockTpService} = createTestServer({sceneType: 'scrolling'});
      setScrollingArchitectureSqlPlan(analysisPlan);
      (mockTpService.query as any).mockResolvedValueOnce({
        columns: [],
        rows: [],
        rowCount: 0,
        durationMs: 1,
        error: 'no such table: missing_table',
      });

      const failed = await callTool(tools, 'execute_sql', {sql: 'SELECT * FROM missing_table'});
      const repair = await callTool(tools, 'execute_sql', {sql: 'SELECT 1'});

      expect(failed.success).toBe(false);
      expect(repair.success).toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(2);
    });

    it('continues querying after moving to another phase', async () => {
      const {tools, analysisPlan, mockTpService} = createTestServer({sceneType: 'scrolling'});
      setScrollingArchitectureSqlPlan(analysisPlan, 'p1');
      await callTool(tools, 'execute_sql', {sql: 'SELECT 1'});
      analysisPlan.current!.phases[0].status = 'completed';
      analysisPlan.current!.phases.push({
        id: 'p2',
        name: 'TextureView 新证据链路',
        goal: '新 direct evidence 激活的 producer 因果验证',
        expectedTools: ['execute_sql'],
        status: 'in_progress',
      });

      const secondPhase = await callTool(tools, 'execute_sql', {sql: 'SELECT 2'});

      expect(secondPhase.success).toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(2);
    });

    it('keeps ordinary phase evidence bounded by the run rather than its hint', async () => {
      const {tools, analysisPlan, mockTpService} = createTestServer({sceneType: 'scrolling'});
      analysisPlan.current = {
        phases: [{
          id: 'p1',
          name: '滑动概览与全帧统计',
          goal: '获取 frame jank 统计概览',
          expectedTools: ['execute_sql'],
          status: 'in_progress',
        }],
        successCriteria: 'Overview evidence',
        submittedAt: Date.now(),
        toolCallLog: [],
      };

      const first = await callTool(tools, 'execute_sql', {sql: 'SELECT 1'});
      const second = await callTool(tools, 'execute_sql', {sql: 'SELECT 2'});

      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(2);
    });

    it('reports evidence availability without promoting raw aliases or changing SQL success', async () => {
      const {tools, mockTpService} = createTestServer({artifactStore: null});
      const rows = [[33, 'R']];
      const raw = {columns: ['duration_ms', 'state'], rows, durationMs: 1,
        columnUnits: {duration_ms: 'ms'}, modelEvidence: {captureRows: 'available', columnUnits: 'available', registeredMetricBinding: 'present'}};
      mockTpService.query.mockResolvedValue(raw);
      const result = await callTool(tools, 'execute_sql', {sql: 'SELECT 33 AS duration_ms, \'R\' AS state'});
      expect(result).toMatchObject({success: true, rows, modelEvidence: {
        captureRows: 'available', columnUnits: 'unknown', registeredMetricBinding: 'absent'}});
      expect(result).not.toHaveProperty('columnUnits');
      expect(mockTpService.query).toHaveBeenCalledTimes(1);
    });

    it.each([0, 201])('reports actual raw capture availability without changing empty/truncated result semantics: rows=%s', async rowCount => {
      const {tools, mockTpService} = createTestServer({artifactStore: null});
      const rows = Array.from({length: rowCount}, (_, i) => [i]);
      mockTpService.query.mockResolvedValue({columns: ['value'], rows, durationMs: 1});
      const result = await callTool(tools, 'execute_sql', {sql: 'SELECT value FROM fixture'});
      expect(result).toMatchObject({success: true, totalRows: rowCount, truncated: rowCount > 200,
        modelEvidence: {captureRows: rowCount ? 'available' : 'empty', columnUnits: 'unknown', registeredMetricBinding: 'absent'}});
      expect(result.rows).toEqual(rows.slice(0, 200));
    });

    it('contains metadata failure without swallowing query or authorization failures', async () => {
      const evidence = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>(
        '../../services/evidence/evidenceCapture');
      const projection = jest.spyOn(evidence, 'projectEvidenceCaptureMetadataForModel')
        .mockImplementation(() => {throw new Error('PRIVATE_METADATA_ERROR');});
      const {tools, mockTpService} = createTestServer({artifactStore: null});
      try {
        mockTpService.query.mockResolvedValue({columns: ['value'], rows: [[1]], durationMs: 1});
        const result = await callTool(tools, 'execute_sql', {sql: 'SELECT 1 AS value'});
        expect(result).toMatchObject({success: true, rows: [[1]], modelEvidence: {
          captureRows: 'unavailable', columnUnits: 'unknown', registeredMetricBinding: 'unknown'}});
        expect(JSON.stringify(result)).not.toContain('PRIVATE_METADATA_ERROR');
        mockTpService.query.mockRejectedValue(new Error('query_failed_fixture'));
        const failed = await callTool(tools, 'execute_sql', {sql: 'SELECT broken'});
        expect(failed.success).toBe(false);
        expect(failed).not.toHaveProperty('modelEvidence');
        const revoked = createTestServer({runAuthorization: {enforced: true,
          assertCurrentInTurn: () => {throw new Error('authorization_revoked');}, settled: async () => {}}});
        await expect(revoked.toolDefinitions.find(item => item.name === 'execute_sql')!.shared.handler(
          {sql: 'SELECT 1'}, {})).rejects.toThrow('authorization_revoked');
        expect(revoked.mockTpService.query).not.toHaveBeenCalled();
      } finally {projection.mockRestore();}
    });

    it.each([
      ['execute_sql', 'current', false], ['execute_sql', 'current', true],
      ['execute_sql_on', 'current', false], ['execute_sql_on', 'current', true],
      ['execute_sql_on', 'reference', false], ['execute_sql_on', 'reference', true],
    ] as const)('exposes only captured units for %s %s summary=%s', async (toolName, trace, summary) => {
      const evidence = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>(
        '../../services/evidence/evidenceCapture');
      const {tools, mockTpService, emittedUpdates} = createTestServer({
        referenceTraceId: 'reference-unit-trace', artifactStore: null,
      });
      const rows = Array.from({length: summary ? 201 : 2}, (_, index) =>
        [index === 1 ? null : 42000000 + index, 42.125]);
      const result = {columns: ['dur', 'derived_ms'], rows, durationMs: 1,
        columnUnits: {derived_ms: 'ms'}};
      const witness = evidence.captureEvidenceTable(result, {dur: {
        origin: {kind: 'native_producer', definitionFingerprint: 'unit-projection-fixture-private'}, unit: 'ns',
      }});
      const before = evidence.capturedEvidenceTable(witness);
      // This boundary test supplies the issued capture; native SQL attribution has its own real-TP gate.
      const capture = jest.spyOn(evidence, 'captureRawSqlEvidence').mockReturnValue(witness);
      mockTpService.query.mockResolvedValue(result);
      try {
        const payload = await callTool(tools, toolName, {sql: 'SELECT dur, 42.125 AS derived_ms FROM slice',
          summary, ...(toolName === 'execute_sql_on' ? {trace} : {})});
        expect(capture).toHaveBeenCalledWith(result, {
          traceId: trace === 'reference' ? 'reference-unit-trace' : 'test-trace-123', traceSide: trace,
        });
        expect(payload.columnUnits).toEqual({dur: 'ns'});
        expect(payload.modelEvidence).toEqual({captureRows: 'available', columnUnits: 'available', registeredMetricBinding: 'absent'});
        expect(payload.totalRows).toBe(rows.length);
        if (!summary) expect(payload.rows).toEqual(rows);
        expect(result.rows).toEqual(rows);
        expect(evidence.capturedEvidenceTable(witness)).toEqual(before);
        expect(JSON.stringify(payload)).not.toContain('unit-projection-fixture-private');
        expect(JSON.stringify(emittedUpdates)).not.toContain('columnUnits');
      } finally { capture.mockRestore(); }
    });

    it.each([
      ['execute_sql', 'current', false], ['execute_sql', 'current', true],
      ['execute_sql_on', 'reference', false], ['execute_sql_on', 'reference', true],
    ] as const)('attaches stdlib column docs once per run for %s %s summary=%s', async (toolName, trace, summary) => {
      const {tools, mockTpService} = createTestServer({referenceTraceId: 'reference-doc-trace', artifactStore: null});
      const rows = Array.from({length: summary ? 201 : 2}, (_, index) => [50_000_000 + index, 5000]);
      mockTpService.query.mockResolvedValue({columns: ['timer_delay', 'anr_dur_ms'], rows, durationMs: 1});
      const call = (sql: string) => callTool(tools, toolName, {sql, summary,
        ...(toolName === 'execute_sql_on' ? {trace} : {})});
      const first = await call('SELECT timer_delay, anr_dur_ms FROM android_anrs');
      expect(first.stdlibColumnDocs).toMatchObject({source: 'perfetto_stdlib_docs', relation: 'android_anrs',
        module: 'android.anrs', overlaySource: 'smartperfetto_stdlib_column_semantics', columns: [
          {column: 'timer_delay', description: expect.stringMatching(/timer expiration/), unit: 'ns',
            semantics: expect.stringMatching(/not the ANR timeout/)},
          {column: 'anr_dur_ms', unit: 'ms'},
        ]});
      // Documentation, overlay units included, never becomes an issued unit or evidence availability fact.
      expect(first).not.toHaveProperty('columnUnits');
      expect(first.modelEvidence.columnUnits).toBe('unknown');
      expect(await call('SELECT timer_delay, anr_dur_ms FROM android_anrs')).not.toHaveProperty('stdlibColumnDocs');
      mockTpService.query.mockResolvedValue({columns: ['timer_delay'], rows: [[1]], durationMs: 1});
      expect(await call('SELECT MAX(timer_delay) AS timer_delay FROM android_anrs')).not.toHaveProperty('stdlibColumnDocs');
    });

    it.each(['no_native_capture', 'unissued_capture', 'changed_rows'] as const)(
      'does not infer SQL units from names or serialized metadata: %s', async kind => {
        const evidence = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>(
          '../../services/evidence/evidenceCapture');
        const result = {columns: ['dur', 'derived_ms'], rows: [[1, 2]], durationMs: 1,
          columnUnits: {dur: 'ns', derived_ms: 'ms'}};
        const witness = kind === 'unissued_capture' ? {captureId: 'forged-unit-capture'} :
          evidence.captureEvidenceTable(kind === 'changed_rows' ? {...result, rows: [[9, 2]]} : result,
            kind === 'changed_rows' ? {dur: {
              origin: {kind: 'native_producer', definitionFingerprint: 'private-stale-unit'}, unit: 'ns',
            }} : {});
        const capture = jest.spyOn(evidence, 'captureRawSqlEvidence').mockReturnValue(witness);
        try {
          for (const toolName of ['execute_sql', 'execute_sql_on']) {
            for (const summary of [false, true]) {
              const {tools, mockTpService} = createTestServer({referenceTraceId: 'reference-unit-trace'});
              mockTpService.query.mockResolvedValue(result);
              const payload = await callTool(tools, toolName, {sql: 'SELECT 1 AS dur, 2 AS derived_ms', summary,
                ...(toolName === 'execute_sql_on' ? {trace: 'reference'} : {})});
              expect(payload.success).toBe(true);
              expect(payload).not.toHaveProperty('columnUnits');
              expect(payload.modelEvidence).toEqual(kind === 'no_native_capture'
                ? {captureRows: 'available', columnUnits: 'unknown', registeredMetricBinding: 'absent'}
                : {captureRows: 'unavailable', columnUnits: 'unknown', registeredMetricBinding: 'unknown'});
            }
          }
        } finally { capture.mockRestore(); }
      });

    it('execute_sql works without submitting an optional plan', async () => {
      const { tools, mockTpService, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'execute_sql', { sql: 'SELECT 1' });
      expect(result.success).toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(1);
      expect(analysisPlan.current).toBeNull();
    });

    it('invoke_skill works without submitting an optional plan', async () => {
      const { tools, mockSkillExecutor, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'invoke_skill', { skillId: 'scrolling_analysis' });
      expect(result.success).toBe(true);
      expect(mockSkillExecutor.execute.mock.calls.length + mockSkillExecutor.executeCompositeSkill.mock.calls.length)
        .toBeGreaterThan(0);
      expect(analysisPlan.current).toBeNull();
    });

    it('execute_sql should work after plan is submitted', async () => {
      const { tools, analysisPlan, emittedUpdates } = createTestServer();
      // Submit plan first
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Test', goal: 'Test', expectedTools: ['execute_sql'] }],
        successCriteria: 'Test done',
      });
      expect(analysisPlan.current).not.toBeNull();

      // Now execute_sql should work
      const result = await callTool(tools, 'execute_sql', { sql: 'SELECT 1' });
      expect(result.error).toBeUndefined();
      expect(result.traceSide).toBe('current');
      expect(result.traceId).toBe('test-trace-123');
      expect(result.traceProvenance.databaseScope.processorKey).toBe('test-trace-123');
      const dataUpdate = emittedUpdates.find((u: any) => u.type === 'data');
      expect(dataUpdate?.content?.[0]?.sql).toBe('SELECT 1');
      expect(dataUpdate?.content?.[0]?.traceSide).toBe('current');
      expect(dataUpdate?.content?.[0]?.traceId).toBe('test-trace-123');
      expect(dataUpdate?.content?.[0]?.meta?.planPhaseId).toBe('p1');
      expect(dataUpdate?.content?.[0]?.meta?.planPhaseAttribution).toBe('active');
      expect(dataUpdate?.content?.[0]?.meta?.planPhaseWarning).toBeUndefined();
      expect(emittedUpdates.find((u: any) => u.type === 'plan_phase_updated')?.content).toMatchObject({
        phaseId: 'p1',
        status: 'in_progress',
      });
    });

    it('auto-summarizes a few raw SQL rows too wide to inline, and keeps small results inline', async () => {
      const { tools, mockTpService } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Collect', goal: 'Collect SQL evidence', expectedTools: ['execute_sql', 'fetch_artifact'] }],
        successCriteria: 'Wide SQL rows remain fetchable without bloating tool context',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });
      const wide = 'x'.repeat(30 * 1024);
      (mockTpService.query as any).mockResolvedValueOnce({
        columns: ['id', 'detail'], rows: [[1, wide], [2, wide], [3, wide]], rowCount: 3, durationMs: 1,
      });
      const wideResult = await callTool(tools, 'execute_sql', {sql: 'SELECT id, detail FROM wide_rows'});
      expect(wideResult).toMatchObject({success: true, mode: 'summary', autoSummarized: true, rowsAvailableViaArtifact: true});
      expect(wideResult.rows).toBeUndefined();

      (mockTpService.query as any).mockResolvedValueOnce({
        columns: ['id'], rows: [[1], [2], [3]], rowCount: 3, durationMs: 1,
      });
      const smallResult = await callTool(tools, 'execute_sql', {sql: 'SELECT id FROM small_rows'});
      expect(smallResult.rows).toEqual([[1], [2], [3]]);
      expect(smallResult.artifactId).toBeUndefined();
    });

    it('auto-summarizes large raw SQL results and exposes paginated artifact rows with provenance', async () => {
      const { tools, emittedUpdates, mockTpService } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Collect', goal: 'Collect SQL evidence', expectedTools: ['execute_sql', 'fetch_artifact'] }],
        successCriteria: 'Large SQL rows remain fetchable without bloating tool context',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

      const rows = Array.from({ length: 75 }, (_, i) => [i, `slice-${i}`]);
      (mockTpService.query as any).mockResolvedValueOnce({
        columns: ['id', 'slice_name'],
        rows,
        rowCount: rows.length,
        durationMs: 7,
      });

      const result = await callTool(tools, 'execute_sql', {
        sql: 'SELECT id, name AS slice_name FROM slice ORDER BY id',
      });

      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'summary' && env.sql?.includes('FROM slice'));

      expect(result.success).toBe(true);
      expect(result.mode).toBe('summary');
      expect(result.autoSummarized).toBe(true);
      expect(result.rows).toBeUndefined();
      expect(result.rowShape).toBe('indexed_rows@1');
      expect(result.sampleRows[0]).toEqual({rowIndex: 0, values: [0, 'slice-0']});
      expect(result.artifactId).toBe('art-1');
      expect(result.rowsAvailableViaArtifact).toBe(true);
      expect(result.hint).toContain('Use the current summary first');
      expect(result.hint).toContain('minimum rows');
      expect(result.hint).not.toContain('page full SQL rows');
      expect(envelope).toMatchObject({
        display: { format: 'summary', layer: 'overview' },
        meta: {
          artifactId: 'art-1',
          sourceArtifactId: 'art-1',
          traceSide: 'current',
          traceId: 'test-trace-123',
          planPhaseId: 'p1',
          intent: 'ad_hoc_sql_summary',
        },
      });

      const summaryFetch = await callTool(tools, 'fetch_artifact', {
        artifactId: result.artifactId,
        purpose: 'Confirm default artifact summary stays compact',
      });
      expect(summaryFetch.success).toBe(true);
      expect(summaryFetch.detail).toBe('summary');
      expect(summaryFetch.traceSide).toBeUndefined();
      expect(summaryFetch.traceId).toBeUndefined();
      expect(summaryFetch.traceProvenance).toBeUndefined();
      expect(summaryFetch.rows).toBeUndefined();
      expect(summaryFetch.sourceArtifactId).toBe('art-1');

      const fetched = await callTool(tools, 'fetch_artifact', {
        artifactId: result.artifactId,
        detail: 'rows',
        offset: 50,
        limit: 10,
        purpose: 'Inspect the second page of large SQL rows',
      });

      expect(fetched.success).toBe(true);
      expect(fetched.rows).toHaveLength(10);
      expect(fetched.rows[0]).toEqual([50, 'slice-50']);
      expect(fetched.totalRows).toBe(75);
      expect(fetched.hasMore).toBe(true);
      expect(fetched.traceSide).toBe('current');
      expect(fetched.traceId).toBe('test-trace-123');
      expect(fetched.traceProvenance.databaseScope.processorKey).toBe('test-trace-123');
      expect(fetched.sourceArtifactId).toBe('art-1');
    });

    it('blocks artifact pseudo-tables before executing raw SQL', async () => {
      const { tools, emittedUpdates, mockTpService } = createTestServer({ lightweight: true });

      const result = await callTool(tools, 'execute_sql', {
        sql: "SELECT * FROM __intrinsic_artifact_rows WHERE artifact_id='art-2'",
      });

      expect(result.success).toBe(false);
      expect(result.blocked).toBe(true);
      expect(result.action_required).toBe('fetch_artifact');
      expect(result.hint).toContain('detail="summary"');
      expect(result.hint).toContain('minimum rows');
      expect(result.hint).not.toContain('detail="rows"');
      expect(mockTpService.query).not.toHaveBeenCalled();
      expect(emittedUpdates.filter((u: any) => u.type === 'data')).toHaveLength(0);
    });

    it('redirects underscore artifact row placeholders to the exact artifact ID', async () => {
      const {tools, mockTpService} = createTestServer({lightweight: true});

      const result = await callTool(tools, 'execute_sql', {
        sql: 'SELECT reason_code, COUNT(*) FROM art_17_rows_placeholder GROUP BY reason_code',
      });

      expect(result).toMatchObject({
        success: false,
        blocked: true,
        action_required: 'fetch_artifact',
        artifactId: 'art-17',
      });
      expect(result.hint).toContain('artifactId="art-17"');
      expect(mockTpService.query).not.toHaveBeenCalled();
    });

    it.each([
      "SELECT * FROM read_artifact('art-17')",
      'SELECT * FROM query_artifact("art_17")',
      "SELECT * FROM fetch_artifact_rows('art-17')",
    ])('redirects artifact pseudo-functions before executing SQL: %s', async sql => {
      const {tools, mockTpService} = createTestServer({lightweight: true});

      const result = await callTool(tools, 'execute_sql', {sql});

      expect(result).toMatchObject({
        success: false,
        blocked: true,
        action_required: 'fetch_artifact',
        artifactId: 'art-17',
      });
      expect(mockTpService.query).not.toHaveBeenCalled();
    });

    it.each([
      "SELECT 'read_artifact(''art-17'')' AS note",
      "SELECT 1 -- read_artifact('art-17')",
      'SELECT * FROM art_method',
    ])('does not block non-executable artifact-looking SQL text: %s', async sql => {
      const {tools, mockTpService} = createTestServer({lightweight: true});

      const result = await callTool(tools, 'execute_sql', {sql});

      expect(result.blocked).not.toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(1);
    });

    it.each([
      'SELECT * FROM __intrinsic_trace_diagnostics',
      'SELECT upid, state FROM __intrinsic_android_process_state WHERE upid = 3',
      'SELECT * FROM slice s JOIN "__intrinsic_trace_diagnostics" d ON d.id = s.id',
      'SELECT * FROM report_artifacts',
      'SELECT * FROM art_method',
      'WITH artifacts AS (SELECT 1 AS id) SELECT * FROM artifacts',
      'WITH art_5(id) AS MATERIALIZED (SELECT 1) SELECT * FROM slice JOIN art_5 USING (id)',
    ])('passes real trace_processor __intrinsic_* tables to the processor: %s', async sql => {
      const {tools, mockTpService} = createTestServer({lightweight: true});

      const result = await callTool(tools, 'execute_sql', {sql});

      expect(result.blocked).not.toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['SELECT * FROM slice s JOIN art-3 a ON a.id = s.id', 'art-3'],
      ['SELECT * FROM main.art_4', 'art-4'],
      ['SELECT * FROM (SELECT id FROM slice) x, art_5_rows y', 'art-5'],
      ['SELECT * FROM slice WHERE id IN (SELECT id FROM "art-6")', 'art-6'],
    ])('blocks artifact ids in every table position: %s', async (sql, artifactId) => {
      const {tools, mockTpService} = createTestServer({lightweight: true});

      const result = await callTool(tools, 'execute_sql', {sql});

      expect(result).toMatchObject({success: false, blocked: true, action_required: 'fetch_artifact', artifactId});
      expect(result.hint).toContain(`artifactId="${artifactId}"`);
      expect(mockTpService.query).not.toHaveBeenCalled();
    });

    it('reads the misuse explanation and nudge from strategy templates in the output language', async () => {
      const zh = createTestServer({lightweight: true});
      const blocked = await callTool(zh.tools, 'execute_sql', {sql: 'SELECT * FROM synthesizeArtifacts'});
      expect(blocked.error).toContain('不是 trace_processor SQL 表或函数');
      expect(blocked.hint).toContain('artifactId="art-N"');
      expect(blocked.artifactId).toBeUndefined();

      const en = createTestServer({lightweight: true, outputLanguage: 'en'});
      const englishBlocked = await callTool(en.tools, 'execute_sql', {sql: 'SELECT * FROM synthesizeArtifacts'});
      expect(englishBlocked.error).toContain('is not a trace_processor SQL table or function');
      const raw = await en.tools.get('execute_sql')!.handler({sql: 'SELECT 1'});
      const text = raw.content.find((entry: any) => entry.type === 'text').text as string;
      expect(text).toContain('[REFLECT] Before the next action');
      expect(text).not.toContain('<!--');
    });

    it('blocks synthesizeArtifacts pseudo-table names before executing raw SQL', async () => {
      const { tools, mockTpService } = createTestServer({ lightweight: true });

      const result = await callTool(tools, 'execute_sql', {
        sql: 'SELECT * FROM synthesizeArtifacts',
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('fetch_artifact');
      expect(mockTpService.query).not.toHaveBeenCalled();
    });

    it('blocks quoted artifact pseudo-tables before executing raw SQL', async () => {
      const { tools, mockTpService } = createTestServer({ lightweight: true });

      const doubleQuoted = await callTool(tools, 'execute_sql', {
        sql: 'SELECT * FROM "art-2"',
      });
      const bracketQuoted = await callTool(tools, 'execute_sql', {
        sql: 'SELECT * FROM [__intrinsic_artifact_rows]',
      });

      expect(doubleQuoted.success).toBe(false);
      expect(doubleQuoted.action_required).toBe('fetch_artifact');
      expect(bracketQuoted.success).toBe(false);
      expect(bracketQuoted.action_required).toBe('fetch_artifact');
      expect(mockTpService.query).not.toHaveBeenCalled();
    });

    it('blocks artifact pseudo-tables in comma-joined table lists', async () => {
      const { tools, mockTpService } = createTestServer({ lightweight: true });

      const result = await callTool(tools, 'execute_sql', {
        sql: 'SELECT * FROM slice s, "art-2" a WHERE s.id = a.slice_id',
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('fetch_artifact');
      expect(mockTpService.query).not.toHaveBeenCalled();
    });

    it('does not block artifact-looking text inside SQL string literals', async () => {
      const { tools, mockTpService } = createTestServer({ lightweight: true });

      const result = await callTool(tools, 'execute_sql', {
        sql: "SELECT 'FROM art-2' AS note",
      });

      expect(result.error).toBeUndefined();
      expect(result.traceSide).toBe('current');
      expect(mockTpService.query as any).toHaveBeenCalledWith(
        'test-trace-123',
        expect.stringContaining("SELECT 'FROM art-2' AS note"),
        expect.objectContaining({ signal: undefined }),
      );
    });

    it('keeps unplanned evidence unbound in lightweight mode', async () => {
      const { tools, emittedUpdates } = createTestServer({ lightweight: true });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: { process_name: 'com.example' },
      });

      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.meta?.skillId === 'scrolling_analysis');

      expect(result.success).toBe(true);
      expect(result.artifacts?.[0]?.planPhaseId).toBeUndefined();
      expect(envelope?.meta?.planPhaseId).toBeUndefined();
      expect(envelope?.meta?.planPhaseTitle).toBeUndefined();
      expect(envelope?.meta?.planPhaseAttribution).toBe('none');
    });

    it('normalizes actual_frame_timeline_slice process lookup before executing raw SQL', async () => {
      const { tools, mockTpService } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: '滑动概览', goal: '获取帧统计和目标进程', expectedTools: ['execute_sql'] }],
        successCriteria: 'Process lookup should not emit an avoidable SQL diagnostic',
      });

      const result = await callTool(tools, 'execute_sql', {
        sql: "SELECT p.name AS process_name, p.upid, COUNT(*) as frame_count FROM actual_frame_timeline_slice a JOIN thread USING(utid) JOIN process p USING(upid) GROUP BY p.upid",
      });

      const calls = (mockTpService.query as any).mock.calls;
      const executedSql = calls[calls.length - 1]?.[1] as string;
      expect(result.success).toBe(true);
      expect(result.sqlRewrites?.[0]).toContain('JOIN thread USING(utid)');
      expect(executedSql).not.toMatch(/JOIN\s+thread\s+USING\s*\(\s*utid\s*\)/i);
      expect(executedSql).toMatch(/JOIN\s+process\s+p\s+USING\s*\(\s*upid\s*\)/i);
    });

    it('execute_sql emits sourced envelopes for empty SQL but does not stream failed SQL as frontend data', async () => {
      const { tools, emittedUpdates, mockTpService } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Test', goal: 'Test', expectedTools: ['execute_sql'] }],
        successCriteria: 'Test done',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

      (mockTpService.query as any)
        .mockResolvedValueOnce({ columns: ['id'], rows: [], rowCount: 0, durationMs: 1 })
        .mockResolvedValueOnce({ columns: [], rows: [], rowCount: 0, durationMs: 1, error: 'bad sql' });

      const emptyResult = await callTool(tools, 'execute_sql', { sql: 'SELECT id FROM slice WHERE 0' });
      const failedResult = await callTool(tools, 'execute_sql', { sql: 'SELECT * FROM missing_table' });

      const envelopes = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? []);
      const emptyEnvelope = envelopes.find((env: any) => env.sql === 'SELECT id FROM slice WHERE 0');
      const diagnosticEnvelope = envelopes.find((env: any) => env.display?.format === 'text' && env.meta?.type === 'diagnostic');

      expect(emptyResult.success).toBe(true);
      expect(emptyEnvelope).toMatchObject({
        data: { columns: ['id'], rows: [] },
        meta: {
          evidenceRefId: emptyResult.evidenceRefId,
          planPhaseId: 'p1',
          planPhaseAttribution: 'active',
        },
      });
      expect(failedResult.success).toBe(false);
      expect(failedResult.evidenceRefId).toBeUndefined();
      expect(diagnosticEnvelope).toBeUndefined();
      expect(failedResult.diagnostic).toMatchObject({
        type: 'sql_execution_failed',
        citableEvidence: false,
      });
      expect(failedResult.error).toContain('bad sql');
      const progressMessages = emittedUpdates
        .filter((u: any) => u.type === 'progress')
        .map((u: any) => String(u.content?.message || ''));
      expect(progressMessages.some(message => message.includes('bad sql'))).toBe(false);
      expect(progressMessages.some(message => message.includes('SQL 查询错误'))).toBe(false);
      expect(progressMessages).toEqual(expect.arrayContaining([
        'SQL 查询未产出可用结果，已记录诊断信息供修正后重试。',
      ]));
    });

    it('execute_sql failure leads with the error and schema facts and counts repeats within the run', async () => {
      const { tools, mockTpService } = createTestServer();
      (mockTpService.query as any).mockResolvedValue({
        columns: [], rows: [], rowCount: 0, durationMs: 1,
        error: 'no such column: ts (line 2, col 8)',
      });

      const first = await callTool(tools, 'execute_sql', { sql: 'SELECT ts FROM android_binder_txns' });
      const second = await callTool(tools, 'execute_sql', { sql: 'SELECT ts, 1 FROM android_binder_txns' });

      expect(first.success).toBe(false);
      expect(Object.keys(first).slice(0, 4)).toEqual(['success', 'error', 'schemaDiagnostic', 'diagnostic']);
      expect(first.schemaDiagnostic).toMatchObject({
        errorKind: 'missing_column',
        absence: 'query_error_not_data_absence',
        symbol: 'android_binder_txns',
        column: 'ts',
        stdlibModule: 'android.binder',
        moduleInjected: true,
        repeatCount: 1,
      });
      expect(first.schemaDiagnostic.availableColumns).toEqual(expect.arrayContaining(['client_ts', 'server_ts']));
      expect(first.schemaDiagnostic.closestColumns).toEqual(expect.arrayContaining(['client_ts', 'server_ts']));
      expect(first.schemaDiagnostic.hint).toContain('Related columns: aidl_ts, client_ts, server_ts.');
      expect(second.schemaDiagnostic.hint).toBe(first.schemaDiagnostic.hint);
      expect(second.schemaDiagnostic.repeatCount).toBe(2);

      // A new server is a new run: its memory starts empty.
      const next = createTestServer();
      (next.mockTpService.query as any).mockResolvedValue({
        columns: [], rows: [], rowCount: 0, durationMs: 1,
        error: 'no such column: ts (line 2, col 8)',
      });
      const otherRun = await callTool(next.tools, 'execute_sql', { sql: 'SELECT ts FROM android_binder_txns' });
      expect(otherRun.schemaDiagnostic.repeatCount).toBe(1);
    });

    it('invoke_skill emits sourced zero-row display results as auditable evidence', async () => {
      const { tools, emittedUpdates, mockSkillExecutor } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Skill evidence', goal: 'Check empty skill result', expectedTools: ['invoke_skill'] }],
        successCriteria: 'Empty skill outputs remain visible',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

      (mockSkillExecutor.execute as any).mockResolvedValueOnce({
        skillId: 'startup_analysis',
        success: true,
        displayResults: [{
          stepId: 'empty_launches',
          title: 'No launch rows',
          layer: 'list',
          format: 'table',
          data: { rows: [], columns: ['launch_id', 'dur_ms'] },
          executionStatus: 'empty',
          executionMessage: 'No startup rows were recorded.',
          executionError: 'SQL failed raw',
        }],
        diagnostics: [],
        executionTimeMs: 5,
      });

      const result = await callTool(tools, 'invoke_skill', { skillId: 'startup_analysis', params: {} });
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.meta?.stepId === 'empty_launches');

      expect(result.success).toBe(true);
      expect(result.artifacts?.[0]).toMatchObject({
        executionStatus: 'empty',
        executionMessage: 'No startup rows were recorded.',
        executionError: 'SQL failed raw',
      });
      expect(envelope).toMatchObject({
        data: { rows: [], columns: ['launch_id', 'dur_ms'] },
        display: { format: 'table', title: 'EmptyLaunches' },
        meta: {
          skillId: 'startup_analysis',
          stepId: 'empty_launches',
          planPhaseId: 'p1',
          planPhaseAttribution: 'active',
          executionStatus: 'empty',
          executionMessage: 'No startup rows were recorded.',
          executionError: 'SQL failed raw',
        },
      });
      expect(envelope?.meta?.evidenceRefId).toContain('data:skill:startup_analysis:empty_launches');
      expect(envelope?.meta?.producerReason).toContain('startup_analysis');
    });

    it('invoke_skill keeps a condition-skipped step skipped on artifacts, envelopes and synthesize artifacts', async () => {
      const { tools, emittedUpdates, mockSkillExecutor } = createTestServer();
      const skippedMessage = 'Step skipped: its condition was not met (${has_input} > 0); the query did not run, so this is not an empty result.';
      (mockSkillExecutor.execute as any).mockResolvedValueOnce({
        skillId: 'click_response_analysis',
        success: true,
        displayResults: [{
          stepId: 'input_events',
          title: 'Input events',
          layer: 'list',
          format: 'table',
          data: { rows: [], columns: ['event_count'] },
          executionStatus: 'skipped',
          executionMessage: skippedMessage,
        }],
        synthesizeData: [{
          stepId: 'input_events',
          stepName: 'Input events',
          stepType: 'atomic',
          success: true,
          data: [],
          executionStatus: 'skipped',
          executionMessage: skippedMessage,
        }],
        diagnostics: [],
        executionTimeMs: 5,
      });

      const result = await callTool(tools, 'invoke_skill', { skillId: 'click_response_analysis', params: {} });
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.meta?.stepId === 'input_events');

      expect(result.artifacts?.[0]).toMatchObject({ executionStatus: 'skipped', executionMessage: skippedMessage });
      expect(result.artifacts?.[0]?.executionError).toBeUndefined();
      expect(envelope?.meta).toMatchObject({ executionStatus: 'skipped', executionMessage: skippedMessage });
      expect(envelope?.sql).toBeUndefined();
      expect(result.synthesizeArtifacts).toEqual([
        expect.objectContaining({ stepId: 'input_events', rowCount: 0, executionStatus: 'skipped' }),
      ]);
      const fetched = await callTool(tools, 'fetch_artifact', {
        artifactId: result.synthesizeArtifacts[0].artifactId,
        detail: 'summary',
      });
      expect(fetched).toMatchObject({ executionStatus: 'skipped', executionMessage: skippedMessage });
    });

    it('execute_sql should warn when raw SQL bypasses process identity gate', async () => {
      const { tools } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Test', goal: 'Test', expectedTools: ['execute_sql'] }],
        successCriteria: 'Test done',
      });

      const raw = await tools.get('execute_sql')?.handler({
        sql: "SELECT * FROM process p WHERE p.name GLOB 'com.example*'",
      });
      const text = raw?.content?.find((c: any) => c.type === 'text')?.text || '';

      expect(text).toContain('processIdentityWarning');
      expect(text).toContain('Process Identity Gate');
    });

    it('planning-exempt tools should work without plan', async () => {
      const { tools } = createTestServer();
      // These should NOT require a plan
      const listResult = await callTool(tools, 'list_skills', {});
      expect(listResult).toBeDefined();
      // list_skills returns an array of skill objects
      expect(Array.isArray(listResult)).toBe(true);
      expect(listResult.length).toBeGreaterThan(0);
    });

    it('lookup_sql_schema returns stdlib_docs module metadata without a plan', async () => {
      const { tools } = createTestServer();
      const result = await callTool(tools, 'lookup_sql_schema', { keyword: 'android_frames' });
      const frameEntry = result.entries.find((entry: any) => entry.name === 'android_frames');

      expect(result.sources.stdlibDocs).toBeGreaterThan(0);
      expect(frameEntry.module).toBe('android.frames.timeline');
      expect(frameEntry.include).toBe('INCLUDE PERFETTO MODULE android.frames.timeline;');
      expect(frameEntry.transitiveIncludes).toEqual(expect.arrayContaining(['slices.with_context']));
    });

    it('lookup_sql_schema marks metric-created entities with RUN_METRIC setup', async () => {
      const { tools } = createTestServer();
      const result = await callTool(tools, 'lookup_sql_schema', { keyword: 'weighted_missed_frames' });
      const catalogEntry = result.entries.find(
        (entry: any) => entry.name === 'android_frame_timeline_metric_per_process'
      );
      expect(catalogEntry.detail).toBe('catalog');
      const full = await callTool(tools, 'lookup_sql_schema', {detail: 'full', locator: catalogEntry.locator});
      const frameMetricEntry = full.entries[0];
      expect(frameMetricEntry.requiredMetric).toBe('android/android_frame_timeline_metric.sql');
      expect(frameMetricEntry.setupSql).toBe("SELECT RUN_METRIC('android/android_frame_timeline_metric.sql');");
      expect(frameMetricEntry.dependencies).toContain('metric:android/android_frame_timeline_metric.sql');
      expect(frameMetricEntry.columns.map((column: any) => column.name)).toContain('weighted_missed_frames');
    });

    it('keeps exact definitions in one call and pages the entire schema catalog with exact full restoration', async () => {
      const {tools} = createTestServer();
      const first = await callTool(tools, 'lookup_sql_schema', {keyword: 'thread_state'});
      const exact = first.entries.find((entry: any) => entry.name === 'thread_state');
      expect(exact).toMatchObject({detail: 'full', columns: expect.any(Array)});
      const restored = await callTool(tools, 'lookup_sql_schema', {detail: 'full', locator: exact.locator});
      expect(restored.entries[0]).toEqual(exact);
      const catalog = first.entries.find((entry: any) => entry.detail === 'catalog');
      expect(catalog).toBeDefined();
      expect(catalog).not.toHaveProperty('columns');
      const detail = await callTool(tools, 'lookup_sql_schema', {detail: 'full', locator: catalog.locator});
      expect(detail.entries[0]).toMatchObject({name: catalog.name, locator: catalog.locator, detail: 'full'});
      const locators: string[] = [];
      let page = await callTool(tools, 'lookup_sql_schema', {keyword: 'thread', limit: 7});
      const total = page.totalMatches;
      expect(total).toBeGreaterThan(30);
      for (;;) {
        locators.push(...page.entries.map((entry: any) => JSON.stringify(entry.locator)));
        if (!page.hasMore) break;
        expect(page.nextOffset).toBe(locators.length);
        page = await callTool(tools, 'lookup_sql_schema', {keyword: 'thread', limit: 7, offset: page.nextOffset});
        expect(page.totalMatches).toBe(total);
      }
      expect(locators).toHaveLength(total);
      expect(new Set(locators).size).toBe(total);
      expect(await callTool(tools, 'lookup_sql_schema', {detail: 'full', locator: {...exact.locator, module: 'wrong.module'}}))
        .toMatchObject({success: false, reason: 'schema_definition_unavailable'});
      expect(await callTool(tools, 'lookup_sql_schema', {keyword: 'zzqvnonexistententity983721'}))
        .toMatchObject({totalMatches: 0, returned: 0, hasMore: false, entries: []});
    });
  });

  describe('comparison trace provenance (M3)', () => {
    it('get_comparison_context returns pane mapping and aliases', async () => {
      const tracePairContext: TracePairContext = {
        schemaVersion: 1,
        layout: 'horizontal',
        primarySide: 'left',
        referenceSide: 'right',
        activeSide: 'left',
        aliases: {
          '左侧': 'current',
          '上方': 'current',
          '右侧': 'reference',
          '下方': 'reference',
        },
        panes: [
          {
            side: 'left',
            traceSide: 'current',
            traceId: 'test-trace-123',
            traceName: 'primary.trace',
            active: true,
            visualState: 'live',
          },
          {
            side: 'right',
            traceSide: 'reference',
            traceId: 'ref-trace-456',
            traceName: 'reference.trace',
            visualState: 'context_only',
          },
        ],
      };
      const { tools } = createTestServer({
        referenceTraceId: 'ref-trace-456',
        tracePairContext,
      });

      const result = await callTool(tools, 'get_comparison_context');

      expect(result.success).toBe(true);
      expect(result.current).toMatchObject({
        traceId: 'test-trace-123',
        paneSide: 'left',
        visualState: 'live',
        traceName: 'primary.trace',
      });
      expect(result.reference).toMatchObject({
        traceId: 'ref-trace-456',
        paneSide: 'right',
        visualState: 'context_only',
        traceName: 'reference.trace',
      });
      expect(result.tracePairContext).toEqual(tracePairContext);
    });

    it('fails an unavailable compare_skill before either trace starts execution', async () => {
      const {tools, mockSkillExecutor} = createTestServer({referenceTraceId: 'ref-trace-456'});
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Compare an unexpected branch',
          goal: 'Use a registered comparison-capable analysis skill',
          expectedTools: ['compare_skill'],
        }],
        successCriteria: 'Unknown skills never execute on either trace',
      });
      (skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>)
        .mockImplementationOnce(() => undefined);

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'surfaceflinger_display_pipeline',
        params: {},
      });

      expect(result).toMatchObject({
        success: false,
        partial: false,
        unavailable: true,
        skillId: 'surfaceflinger_display_pipeline',
        discovery: {tool: 'list_skills', arguments: {}},
      });
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it('normalizes zero-argument expectedCall shorthand for comparison context evidence', async () => {
      const { tools, analysisPlan } = createTestServer({
        referenceTraceId: 'ref-trace-456',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: '对比环境确认',
          goal: '获取双 Trace 元数据和窗口映射',
          expectedTools: ['get_comparison_context'],
          expectedCalls: ['get_comparison_context()'],
        }],
        successCriteria: '完成对比对齐',
      });

      const contextResult = await callTool(tools, 'get_comparison_context');
      const { recordPlanToolCall } = await import('../planToolCallRecorder');
      recordPlanToolCall(analysisPlan.current, {
        toolName: 'get_comparison_context',
        input: {},
        resultText: JSON.stringify(contextResult),
      });
      const result = await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        status: 'completed',
        summary: '已获取双 Trace 元数据、窗口映射与能力交集。',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.toolCallLog).toContainEqual(expect.objectContaining({
        toolName: 'get_comparison_context',
        matchedPhaseId: 'p1',
      }));
    });

    it('execute_sql_on routes reference SQL to the reference trace and returns provenance', async () => {
      const { tools, mockTpService } = createTestServer({ referenceTraceId: 'ref-trace-456' });
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Compare', goal: 'Query reference trace', expectedTools: ['execute_sql_on'] }],
        successCriteria: 'Reference query is provenanced',
      });

      const result = await callTool(tools, 'execute_sql_on', { trace: 'reference', sql: 'SELECT 1' });

      expect(mockTpService.query as any).toHaveBeenCalledWith(
        'ref-trace-456',
        'SELECT 1',
        expect.objectContaining({ signal: undefined }),
      );
      expect(result.success).toBe(true);
      expect(result.traceSide).toBe('reference');
      expect(result.traceId).toBe('ref-trace-456');
      expect(result.traceProvenance).toMatchObject({
        traceSide: 'reference',
        traceId: 'ref-trace-456',
        databaseScope: {
          traceSide: 'reference',
          traceId: 'ref-trace-456',
          processorKey: 'ref-trace-456',
          isolation: 'shared',
        },
        connectionScope: {
          connectionKey: 'ref-trace-456',
        },
      });
    });

    it('execute_sql_on summary emits a sourced summary DataEnvelope tied to the active plan phase', async () => {
      const { tools, emittedUpdates } = createTestServer({ referenceTraceId: 'ref-trace-456' });
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Compare', goal: 'Collect reference summary', expectedTools: ['execute_sql_on'] }],
        successCriteria: 'Summary output is provenanced',
      });
      await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        status: 'in_progress',
        summary: 'Collecting reference SQL summary evidence',
      });

      const result = await callTool(tools, 'execute_sql_on', {
        trace: 'reference',
        sql: 'SELECT id FROM slice',
        summary: true,
      });

      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'summary');

      expect(result.success).toBe(true);
      expect(result.evidenceRefId).toBe(envelope?.meta?.evidenceRefId);
      expect(result.sourceToolCallId).toBe(envelope?.meta?.sourceToolCallId);
      expect(result.planPhaseId).toBe('p1');
      expect(envelope?.meta?.planPhaseAttribution).toBe('active');
      expect(envelope).toMatchObject({
        display: { format: 'summary', layer: 'overview' },
        meta: {
          traceSide: 'reference',
          traceId: 'ref-trace-456',
          planPhaseId: 'p1',
          planPhaseTitle: 'Compare',
          planPhaseGoal: 'Collect reference summary',
          planPhaseAttribution: 'active',
          intent: 'ad_hoc_sql_summary',
        },
      });
      expect(envelope?.meta?.producerReason).toContain('对比 Trace');
      expect(envelope?.data?.summary?.metrics).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: 'total_rows' }),
      ]));
    });

    it('auto-summarizes large execute_sql_on reference results and preserves reference provenance in artifacts', async () => {
      const { tools, emittedUpdates, mockTpService } = createTestServer({ referenceTraceId: 'ref-trace-456' });
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Compare', goal: 'Collect large reference SQL evidence', expectedTools: ['execute_sql_on', 'fetch_artifact'] }],
        successCriteria: 'Reference SQL artifact keeps trace-side provenance',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

      const rows = Array.from({ length: 61 }, (_, i) => [i, i * 2]);
      (mockTpService.query as any).mockResolvedValueOnce({
        columns: ['frame_id', 'dur_ms'],
        rows,
        rowCount: rows.length,
        durationMs: 9,
      });

      const result = await callTool(tools, 'execute_sql_on', {
        trace: 'reference',
        sql: 'SELECT frame_id, dur_ms FROM frame_metrics ORDER BY dur_ms DESC',
      });

      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'summary' && env.sql?.includes('frame_metrics'));

      expect(result.success).toBe(true);
      expect(result.mode).toBe('summary');
      expect(result.autoSummarized).toBe(true);
      expect(result.rows).toBeUndefined();
      expect(result.summary.rowShape).toBe('indexed_rows@1');
      expect(result.summary.sampleRows[0]).toEqual({rowIndex: 0, values: [0, 0]});
      expect(result.artifactId).toBe('art-1');
      expect(result.artifact.traceSide).toBe('reference');
      expect(result.artifact.traceId).toBe('ref-trace-456');
      expect(result.hint).toContain('Use the current summary first');
      expect(result.hint).toContain('minimum rows');
      expect(result.hint).not.toContain('page full SQL rows');
      expect(envelope).toMatchObject({
        meta: {
          artifactId: 'art-1',
          sourceArtifactId: 'art-1',
          traceSide: 'reference',
          traceId: 'ref-trace-456',
          planPhaseId: 'p1',
          intent: 'ad_hoc_sql_summary',
        },
      });

      const fetched = await callTool(tools, 'fetch_artifact', {
        artifactId: result.artifactId,
        detail: 'rows',
        limit: 5,
        purpose: 'Inspect reference SQL artifact rows',
      });

      expect(fetched.rows).toEqual(rows.slice(0, 5));
      expect(fetched.totalRows).toBe(61);
      expect(fetched.traceSide).toBe('reference');
      expect(fetched.traceId).toBe('ref-trace-456');
      expect(fetched.traceProvenance.databaseScope.traceSide).toBe('reference');
    });

    it('auto-starts a unique pending phase when no phase is active', async () => {
      const { tools, emittedUpdates } = createTestServer({ referenceTraceId: 'ref-trace-456' });
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Compare', goal: 'Collect reference summary', expectedTools: ['execute_sql_on'] }],
        successCriteria: 'Summary output is provenanced',
      });

      const result = await callTool(tools, 'execute_sql_on', {
        trace: 'reference',
        sql: 'SELECT id FROM slice',
      });

      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'table');

      expect(result.success).toBe(true);
      expect(result.planPhaseId).toBe('p1');
      expect(envelope?.meta?.planPhaseId).toBe('p1');
      expect(envelope?.meta?.planPhaseAttribution).toBe('active');
      expect(envelope?.meta?.planPhaseWarning).toBeUndefined();
      expect(emittedUpdates.find((u: any) => u.type === 'plan_phase_updated')?.content).toMatchObject({
        phaseId: 'p1',
        status: 'in_progress',
      });
    });

    it('labels execute_sql_on phase summaries and envelopes with pane-aware trace locations', async () => {
      const { tools, emittedUpdates } = createTestServer({
        referenceTraceId: 'ref-trace-456',
        tracePairContext: horizontalTracePairContext(),
      });
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Compare', goal: 'Collect reference summary', expectedTools: ['execute_sql_on'] }],
        successCriteria: 'Summary output is pane labeled',
      });

      const result = await callTool(tools, 'execute_sql_on', {
        trace: 'reference',
        sql: 'SELECT id FROM slice',
        summary: true,
      });
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'summary');
      const phaseUpdate = emittedUpdates.find((u: any) => u.type === 'plan_phase_updated');

      expect(result.success).toBe(true);
      expect(result.trace).toBe('[右侧/对比 Trace]');
      expect(phaseUpdate?.content?.summary).toContain('右侧/对比 Trace');
      expect(envelope?.meta?.paneSide).toBe('right');
      expect(envelope?.meta?.producerReason).toContain('右侧/对比 Trace');
      expect(envelope?.meta?.toolNarration).toContain('右侧/对比 Trace');
    });

    it('labels execute_sql_on English output with pane-aware trace locations', async () => {
      const { tools, emittedUpdates } = createTestServer({
        referenceTraceId: 'ref-trace-456',
        tracePairContext: horizontalTracePairContext(),
        outputLanguage: 'en',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Compare', goal: 'Collect reference summary', expectedTools: ['execute_sql_on'] }],
        successCriteria: 'Summary output is pane labeled in English',
      });

      const result = await callTool(tools, 'execute_sql_on', {
        trace: 'reference',
        sql: 'SELECT id FROM slice',
        summary: true,
      });
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'summary');
      const phaseUpdate = emittedUpdates.find((u: any) => u.type === 'plan_phase_updated');

      expect(result.success).toBe(true);
      expect(result.trace).toBe('[right pane/comparison trace]');
      expect(phaseUpdate?.content?.summary).toContain('right pane/comparison trace');
      expect(envelope?.meta?.paneSide).toBe('right');
      expect(envelope?.meta?.producerReason).toContain('right pane/comparison trace');
      expect(envelope?.meta?.toolNarration).toContain('right pane/comparison trace');
    });

    it('leaves evidence unbound when multiple pending phases match the same tool', async () => {
      const { tools, emittedUpdates } = createTestServer({ referenceTraceId: 'ref-trace-456' });
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Compare A', goal: 'Collect first reference slice', expectedTools: ['execute_sql_on'] },
          { id: 'p2', name: 'Compare B', goal: 'Collect second reference slice', expectedTools: ['execute_sql_on'] },
        ],
        successCriteria: 'Ambiguous pending matches are surfaced',
      });

      const result = await callTool(tools, 'execute_sql_on', {
        trace: 'reference',
        sql: 'SELECT id FROM slice',
      });

      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'table');

      expect(result.success).toBe(true);
      expect(result.planPhaseId).toBeUndefined();
      expect(envelope?.meta?.planPhaseId).toBeUndefined();
      expect(envelope?.meta?.planPhaseAttribution).toBe('ambiguous');
    });



    it('resolves a frame_id-only drill-down to a complete frame interval before invoking the skill', async () => {
      const { tools, mockTpService, mockSkillExecutor } = createTestServer({ lightweight: true });
      mockTpService.query.mockResolvedValueOnce({
        columns: ['frame_id', 'start_ts', 'end_ts', 'process_name', 'jank_type'],
        rows: [[59665234, '1000000000', '1062730000', 'com.example', 'App Deadline Missed']],
        rowCount: 1,
        durationMs: 5,
      } as any);

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'jank_frame_detail',
        params: { frame_id: 59665234, process_name: 'com.example' },
      });

      expect(result.success).toBe(true);
      expect(mockTpService.query).toHaveBeenCalled();
      expect(mockTpService.query.mock.calls[0]?.[0]).toBe('test-trace-123');
      expect(mockTpService.query.mock.calls[0]?.[1]).toContain('59665234');
      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'jank_frame_detail',
        'test-trace-123',
        expect.objectContaining({
          frame_id: '59665234',
          process_name: 'com.example',
          start_ts: '1000000000',
          end_ts: '1062730000',
        }),
        expect.any(Object),
      );
    });

    it('resolves a frame_ts-only drill-down before invoking the skill', async () => {
      const {tools, mockTpService, mockSkillExecutor} = createTestServer({lightweight: true});
      (mockTpService.query as any).mockResolvedValueOnce({
        columns: ['match_count', 'frame_id', 'start_ts', 'end_ts', 'dur', 'process_name', 'jank_type'],
        rows: [[1, '59665234', '1000000000', '1062730000', '62730000', 'com.example', 'App Deadline Missed']],
        rowCount: 1,
        durationMs: 5,
      });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'jank_frame_detail',
        params: {frame_ts: '1000000000', process_name: 'com.example'},
      });

      expect(result.success).toBe(true);
      expect(mockTpService.query).toHaveBeenCalledTimes(1);
      expect(mockTpService.query.mock.calls[0]?.[1]).toContain('1000000000');
      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'jank_frame_detail',
        'test-trace-123',
        expect.objectContaining({
          frame_id: '59665234',
          frame_ts: '1000000000',
          process_name: 'com.example',
          start_ts: '1000000000',
          end_ts: '1062730000',
        }),
        expect.any(Object),
      );
      expect(result.drillDownResolution).toMatchObject({
        requestedEntityId: '1000000000',
        resolvedEntityId: '59665234',
        resolveSource: 'actual_frame_ts',
      });
    });

    it('rejects conflicting frame_id and frame_ts before invoking the skill', async () => {
      const {tools, mockTpService, mockSkillExecutor} = createTestServer({lightweight: true});
      (mockTpService.query as any).mockResolvedValueOnce({
        columns: ['frame_id', 'start_ts', 'end_ts', 'process_name', 'jank_type'],
        rows: [['59665234', '1000000000', '1062730000', 'com.example', 'App Deadline Missed']],
        rowCount: 1,
        durationMs: 5,
      });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'jank_frame_detail',
        params: {
          frame_id: '59665234',
          frame_ts: '1000000001',
          process_name: 'com.example',
        },
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/frame_ts conflicts with the resolved frame interval/i);
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it('rejects a frame drill-down with no entity or interval before invoking the skill', async () => {
      const {tools, mockTpService, mockSkillExecutor} = createTestServer({lightweight: true});

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'jank_frame_detail',
        params: {process_name: 'com.example'},
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/requires an entity id, frame timestamp, or complete start_ts\/end_ts interval/i);
      expect(mockTpService.query).not.toHaveBeenCalled();
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it('uses the normalized registry frame ID for both interval lookup and skill execution', async () => {
      const {tools, mockTpService, mockSkillExecutor} = createTestServer({lightweight: true});
      (mockTpService.query as any).mockResolvedValueOnce({
        columns: ['frame_id', 'start_ts', 'end_ts', 'process_name', 'jank_type'],
        rows: [[59665234, '1000000000', '1062730000', 'com.example', 'App Deadline Missed']],
        rowCount: 1,
        durationMs: 5,
      });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'jank_frame_detail',
        params: {frame_id: '59,665,234', process_name: 'com.example'},
      });

      expect(result.success).toBe(true);
      expect(mockTpService.query.mock.calls[0]?.[1]).toContain('59665234');
      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'jank_frame_detail',
        'test-trace-123',
        expect.objectContaining({
          frame_id: '59665234',
          start_ts: '1000000000',
          end_ts: '1062730000',
        }),
        expect.any(Object),
      );
      expect(result.drillDownResolution).toMatchObject({
        requestedEntityId: '59665234',
        resolvedEntityId: '59665234',
        resolveSource: 'registry',
      });
    });

    it('resolves frame-scoped range skills from frame_id and removes the transient entity parameter', async () => {
      for (const skillId of ['frame_blocking_calls', 'blocking_chain_analysis']) {
        const {tools, mockTpService, mockSkillExecutor} = createTestServer({lightweight: true});
        (mockTpService.query as any).mockResolvedValueOnce({
          columns: ['frame_id', 'start_ts', 'end_ts', 'process_name', 'jank_type'],
          rows: [[59665234, '1000000000', '1062730000', 'com.example', 'App Deadline Missed']],
          rowCount: 1,
          durationMs: 5,
        });

        const result = await callTool(tools, 'invoke_skill', {
          skillId,
          params: {frame_id: '59665234', process_name: 'com.example'},
        });

        expect(result.success).toBe(true);
        expect(result.drillDownResolution).toMatchObject({
          entityType: 'frame',
          requestedEntityId: '59665234',
          resolvedEntityId: '59665234',
        });
        expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
          skillId,
          'test-trace-123',
          expect.objectContaining({
            process_name: 'com.example',
            start_ts: '1000000000',
            end_ts: '1062730000',
          }),
          expect.any(Object),
        );
        expect(mockSkillExecutor.execute.mock.calls[0]?.[2]).not.toHaveProperty('frame_id');
      }
    });

    it('uses the canonical frame ID from a doFrame alias while preserving the requested ID for audit', async () => {
      const { tools, mockTpService, mockSkillExecutor } = createTestServer({lightweight: true});
      (mockTpService.query as any)
        .mockResolvedValueOnce({columns: [], rows: [], rowCount: 0, durationMs: 5})
        .mockResolvedValueOnce({columns: [], rows: [], rowCount: 0, durationMs: 5})
        .mockResolvedValueOnce({
          columns: ['frame_id', 'start_ts', 'end_ts', 'process_name', 'jank_type'],
          rows: [[59665240, '1000000000', '1062730000', 'com.example', 'App Deadline Missed']],
          rowCount: 1,
          durationMs: 5,
        });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'jank_frame_detail',
        params: {frameId: 59665234, process_name: 'com.example'},
      });

      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'jank_frame_detail',
        'test-trace-123',
        expect.objectContaining({
          frame_id: '59665240',
          start_ts: '1000000000',
          end_ts: '1062730000',
        }),
        expect.any(Object),
      );
      expect(mockSkillExecutor.execute.mock.calls[0]?.[2]).not.toHaveProperty('frameId');
      expect(result.drillDownResolution).toEqual({
        entityType: 'frame',
        requestedEntityId: '59665234',
        resolvedEntityId: '59665240',
        resolveSource: 'doframe_alias',
      });
    });

    it('falls back to legacy frame enrichment when the primary schema is unavailable', async () => {
      const {tools, mockTpService, mockSkillExecutor} = createTestServer({lightweight: true});
      (mockTpService.query as any)
        .mockRejectedValueOnce(new Error('no such table: actual_frame_timeline_slice'))
        .mockResolvedValueOnce({
          columns: ['frame_id', 'start_ts', 'end_ts', 'process_name'],
          rows: [[59665234, '1000000000', '1062730000', 'com.example']],
          rowCount: 1,
          durationMs: 5,
        });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'jank_frame_detail',
        params: {frame_id: 59665234, process_name: 'com.example'},
      });

      expect(result.success).toBe(true);
      expect(result.drillDownResolution?.resolveSource).toBe('legacy_android_frames');
      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'jank_frame_detail',
        'test-trace-123',
        expect.objectContaining({start_ts: '1000000000', end_ts: '1062730000'}),
        expect.any(Object),
      );
    });

    it('resolves a session_id-only scrolling drill-down through the shared registry', async () => {
      const {tools, mockTpService, mockSkillExecutor} = createTestServer({lightweight: true});
      (mockTpService.query as any).mockResolvedValueOnce({
        columns: ['session_id', 'start_ts', 'end_ts', 'process_name'],
        rows: [[7, '3000', '3500', 'com.example']],
        rowCount: 1,
        durationMs: 5,
      });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'scrolling_analysis',
        params: {session_id: 7, process_name: 'com.example'},
      });

      expect(result.success).toBe(true);
      expect(result.drillDownResolution).toMatchObject({
        entityType: 'session',
        requestedEntityId: '7',
        resolvedEntityId: '7',
      });
      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'scrolling_analysis',
        'test-trace-123',
        expect.objectContaining({session_id: '7', start_ts: '3000', end_ts: '3500'}),
        expect.any(Object),
      );
    });

    it('resolves a startup_id-only startup drill-down through the shared registry', async () => {
      const {tools, mockTpService, mockSkillExecutor} = createTestServer({lightweight: true});
      (mockTpService.query as any).mockResolvedValueOnce({
        columns: ['startup_id', 'start_ts', 'end_ts', 'process_name', 'startup_type'],
        rows: [[12, '4000', '4800', 'com.example', 'cold']],
        rowCount: 1,
        durationMs: 5,
      });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'startup_detail',
        params: {startup_id: 12, process_name: 'com.example'},
      });

      expect(result.success).toBe(true);
      expect(result.drillDownResolution).toMatchObject({
        entityType: 'startup',
        requestedEntityId: '12',
        resolvedEntityId: '12',
      });
      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'startup_detail',
        'test-trace-123',
        expect.objectContaining({startup_id: '12', start_ts: '4000', end_ts: '4800'}),
        expect.any(Object),
      );
    });

    it('does not query or overwrite an explicit drill-down interval', async () => {
      const { tools, mockTpService, mockSkillExecutor } = createTestServer({ lightweight: true });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'jank_frame_detail',
        params: {
          frame_id: '59,665,234',
          process_name: 'com.example',
          start_ts: '2000000000',
          end_ts: '2062730000',
        },
      });

      expect(result.success).toBe(true);
      expect(mockTpService.query).not.toHaveBeenCalled();
      expect(mockSkillExecutor.execute).toHaveBeenCalledWith(
        'jank_frame_detail',
        'test-trace-123',
        expect.objectContaining({
          frame_id: '59665234',
          start_ts: '2000000000',
          end_ts: '2062730000',
        }),
        expect.any(Object),
      );
    });

    it('removes a transient frame_id when a range skill already has an explicit interval', async () => {
      const {tools, mockTpService, mockSkillExecutor} = createTestServer({lightweight: true});

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'blocking_chain_analysis',
        params: {
          frame_id: '59,665,234',
          process_name: 'com.example',
          start_ts: '2000000000',
          end_ts: '2062730000',
        },
      });

      expect(result.success).toBe(true);
      expect(mockTpService.query).not.toHaveBeenCalled();
      expect(mockSkillExecutor.execute.mock.calls[0]?.[2]).toMatchObject({
        process_name: 'com.example',
        start_ts: '2000000000',
        end_ts: '2062730000',
      });
      expect(mockSkillExecutor.execute.mock.calls[0]?.[2]).not.toHaveProperty('frame_id');
    });

    it('fails closed when a frame_id-only drill-down cannot resolve a complete interval', async () => {
      const { tools, mockTpService, mockSkillExecutor } = createTestServer({ lightweight: true });
      mockTpService.query.mockResolvedValue({
        columns: [],
        rows: [],
        durationMs: 5,
      });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'jank_frame_detail',
        params: { frame_id: 59665234, process_name: 'com.example' },
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('59665234');
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it('passes the runtime AbortSignal to frame interval resolution and rethrows cancellation', async () => {
      const { tools, mockTpService, mockSkillExecutor } = createTestServer({ lightweight: true });
      const controller = new AbortController();
      mockTpService.query.mockImplementationOnce(async (...args: any[]) => {
        expect(args[2]?.signal).toBe(controller.signal);
        controller.abort(new Error('drill-down query cancelled'));
        const error = new Error('drill-down query cancelled');
        error.name = 'AbortError';
        throw error;
      });

      await expect(callToolWithExtra(
        tools,
        'invoke_skill',
        {
          skillId: 'jank_frame_detail',
          params: { frame_id: 59665234, process_name: 'com.example' },
        },
        {signal: controller.signal},
      )).rejects.toThrow('drill-down query cancelled');
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });







    it('backfills an explicitly selected earlier phase only after its successful receipt', async () => {
      const { tools, emittedUpdates, analysisPlan } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          {
            id: 'p1',
            name: '概览与数据收集',
            goal: '获取滑动分析概览、掉帧列表和批量根因分类',
            expectedTools: ['invoke_skill'],
            expectedCalls: [{ tool: 'invoke_skill', skillId: 'scrolling_analysis' }],
          },
          {
            id: 'p1b',
            name: '进程身份确认',
            goal: '确认焦点进程身份，避免查错进程',
            expectedTools: ['invoke_skill'],
            expectedCalls: [{ tool: 'invoke_skill', skillId: 'process_identity_resolver' }],
          },
          {
            id: 'p2',
            name: '根因深钻',
            goal: '对代表帧执行机制级深钻',
            expectedTools: ['invoke_skill'],
          },
        ],
        successCriteria: 'Concurrent support tools must not steal overview evidence attribution',
      });

      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1b', status: 'in_progress' });
      expect(analysisPlan.current?.phases.find(p => p.id === 'p1')?.status).toBe('pending');
      expect(analysisPlan.current?.phases.find(p => p.id === 'p1b')?.status).toBe('in_progress');

      const args = {
        skillId: 'scrolling_analysis',
        planPhaseId: 'p1',
        params: { process_name: 'com.example.app' },
      };
      const rawResult = await tools.get('invoke_skill')!.handler(args, {});
      const result = readRuntimeToolResultFacts(rawResult);
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.meta?.skillId === 'scrolling_analysis');

      expect(result).toMatchObject({success: true, planPhaseId: 'p1'});
      expect(envelope?.meta?.planPhaseId).toBe('p1');
      expect(envelope?.meta?.planPhaseAttribution).toBe('inferred');
      expect(analysisPlan.current?.phases.find(p => p.id === 'p1')?.status).toBe('pending');
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'invoke_skill', input: args, resultFacts: result});
      expect(analysisPlan.current?.phases.find(p => p.id === 'p1')?.status).toBe('completed');
    });

    it('allows active-phase support SQL when expectedCalls narrow the skill call', async () => {
      const { tools, emittedUpdates } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          {
            id: 'p1',
            name: '概览采集',
            goal: '调用 scrolling_analysis 采集概览，并用 SQL 补充验证帧时间范围',
            expectedTools: ['invoke_skill', 'execute_sql'],
            expectedCalls: [{ tool: 'invoke_skill', skillId: 'scrolling_analysis' }],
          },
        ],
        successCriteria: 'Support SQL should stay attributable without weakening skill matching',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

      const result = await callTool(tools, 'execute_sql', {
        sql: "SELECT printf('%d', MIN(ts)) as start_ts, printf('%d', MAX(ts + dur)) as end_ts FROM actual_frame_timeline_slice",
      });
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'table');

      expect(result.success).toBe(true);
      expect(envelope?.meta?.planPhaseId).toBe('p1');
      expect(envelope?.meta?.planPhaseAttribution).toBe('active');
      expect(envelope?.meta?.planPhaseWarning).toBeUndefined();
    });

    it('does not let an identity resolver satisfy a different structured Skill obligation', async () => {
      const getSkillMock = jest.mocked(skillRegistry.getSkill);
      const previous = getSkillMock.getMockImplementation();
      const yaml = jest.requireActual<typeof import('js-yaml')>('js-yaml');
      const resolverDefinition = yaml.load(jest.requireActual<typeof fs>('fs').readFileSync(
        path.resolve(__dirname, '../../../skills/atomic/process_identity_resolver.skill.yaml'), 'utf8',
      )) as SkillDefinition;
      getSkillMock.mockImplementation(name => name === resolverDefinition.name ? resolverDefinition : previous?.(name));
      try {
        const { tools, emittedUpdates } = createTestServer();
        await callTool(tools, 'submit_plan', {
          phases: [
            {
              id: 'p1',
              name: 'Flutter 专属管线分析',
              goal: '调用 flutter_scrolling_analysis 获取 1.ui/1.raster 线程帧级数据',
              expectedTools: ['invoke_skill'],
              expectedCalls: [{ tool: 'invoke_skill', skillId: 'flutter_scrolling_analysis' }],
            },
          ],
          successCriteria: 'Identity resolver should be attributable without replacing the Flutter skill',
        });
        await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

        const result = await callTool(tools, 'invoke_skill', {
          skillId: 'process_identity_resolver',
          params: { process_name: 'com.tencent.mm' },
        });
        const envelope = emittedUpdates
          .filter((u: any) => u.type === 'data')
          .flatMap((u: any) => u.content ?? [])
          .find((env: any) => env.meta?.skillId === 'process_identity_resolver');

        expect(result.success).toBe(true);
        expect(envelope?.meta?.planPhaseId).toBeUndefined();
        expect(envelope?.meta?.planPhaseAttribution).toBe('unexpected_tool');
        expect(envelope?.meta?.planPhaseWarning).toBeUndefined();
      } finally {
        if (previous) getSkillMock.mockImplementation(previous);
        else getSkillMock.mockReset();
      }
    });





    it('uses a unique generic invoke_skill declaration without requiring a specific Skill matcher', async () => {
      const { tools, emittedUpdates } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: '根因深钻', goal: '对主要根因类别执行深入诊断，确认具体原因和机制', expectedTools: ['invoke_skill'] },
          { id: 'p2', name: '综合结论', goal: '输出最终报告', expectedTools: [] },
        ],
        successCriteria: 'A generic invoke_skill declaration admits registered Skills',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'blocking_chain_analysis',
        params: { process_name: 'com.example', start_ts: '100', end_ts: '200' },
      });
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.meta?.skillId === 'blocking_chain_analysis');

      expect(result.success).toBe(true);
      expect(envelope?.meta?.planPhaseId).toBe('p1');
      expect(envelope?.meta?.planPhaseAttribution).toBe('active');
      expect(envelope?.meta?.planPhaseWarning).toBeUndefined();
    });

    it('selects the unique declared tool even when another phase is active', async () => {
      const { tools, emittedUpdates } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: '启动概览', goal: '获取启动事件和概览', expectedTools: ['execute_sql'] },
          { id: 'p2', name: '启动详情', goal: '调用 startup_detail 下钻四象限、热点和阻塞关系', expectedTools: ['invoke_skill'] },
        ],
        successCriteria: 'Stale active phase should not steal later evidence',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'startup_detail',
        params: { process_name: 'com.example' },
      });
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.meta?.skillId === 'startup_detail');

      expect(result.success).toBe(true);
      expect(envelope?.meta?.planPhaseId).toBe('p2');
      expect(envelope?.meta?.planPhaseAttribution).toBe('active');
      expect(envelope?.meta?.planPhaseWarning).toBeUndefined();
    });



    it('binds late SQL to its unique declared tool on a completed phase', async () => {
      const { tools, emittedUpdates, analysisPlan } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'WebView启动分析', goal: 'WebView架构特有分析：Chromium初始化、V8引擎、页面渲染', expectedTools: ['execute_sql'] },
          { id: 'p2', name: '综合结论', goal: '输出最终报告', expectedTools: [] },
        ],
        successCriteria: 'Late SQL remains tied to the phase it is verifying',
      });
      analysisPlan.current?.toolCallLog.push({
        toolName: 'execute_sql',
        timestamp: 10,
        success: true,
        matchedPhaseId: 'p1',
      });
      await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        status: 'completed',
        summary: '已完成 WebView slice 初查，继续核对 RenderThread 数据',
      });

      const result = await callTool(tools, 'execute_sql', {
        sql: "SELECT name AS slice_name FROM thread_slice WHERE name GLOB '*WebView*'",
      });
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'table');

      expect(result.success).toBe(true);
      expect(envelope?.meta?.planPhaseId).toBe('p1');
      expect(envelope?.meta?.planPhaseAttribution).toBe('inferred');
    });

    it('keeps later Skill evidence on its unique completed declaration without guessing from prose', async () => {
      const {tools, emittedUpdates, analysisPlan} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [
        {id: 'p2', name: 'Any title', goal: 'Any goal', expectedTools: ['invoke_skill'],
          expectedCalls: [{tool: 'invoke_skill', skillId: 'blocking_chain_analysis'}]},
        {id: 'p3', name: 'Another title', goal: 'Reason over evidence', expectedTools: []},
      ], successCriteria: 'Evidence retains its explicit declaration'});
      const args = {skillId: 'blocking_chain_analysis', params: {process_name: 'com.example', start_ts: '100', end_ts: '200'}};
      const raw = await tools.get('invoke_skill')!.handler(args, {toolCallId: 'observed-first'});
      const facts = readRuntimeToolResultFacts(raw);
      expect(facts).toMatchObject({success: true, planPhaseId: 'p2'});
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'invoke_skill', toolCallId: 'observed-first', input: args, resultFacts: facts});
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p2', status: 'completed'})).success).toBe(true);
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p3', status: 'completed'})).success).toBe(true);
      emittedUpdates.length = 0;

      const result = await callTool(tools, 'invoke_skill', args);
      const envelope = emittedUpdates.filter((update: any) => update.type === 'data')
        .flatMap((update: any) => update.content ?? []).find((item: any) => item.meta?.skillId === 'blocking_chain_analysis');
      expect(result.success).toBe(true);
      expect(envelope?.meta).toMatchObject({planPhaseId: 'p2', planPhaseAttribution: 'inferred'});
      expect(analysisPlan.current?.phases.every(phase => phase.status === 'completed')).toBe(true);
    });
    it('uses an explicit phase when active and pending phases both declare the same tool', async () => {
      const { tools, emittedUpdates, analysisPlan } = createTestServer({ referenceTraceId: 'ref-trace-456' });
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'First', goal: 'Old phase', expectedTools: ['execute_sql_on'] },
          { id: 'p2', name: 'Second', goal: 'Current phase', expectedTools: ['execute_sql_on'] },
        ],
        successCriteria: 'Only one phase is active',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p2', status: 'in_progress' });

      const result = await callTool(tools, 'execute_sql_on', {
        trace: 'reference',
        planPhaseId: 'p2',
        sql: 'SELECT id FROM slice',
      });

      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.display?.format === 'table');

      expect(analysisPlan.current?.phases.map(p => [p.id, p.status])).toEqual([
        ['p1', 'pending'],
        ['p2', 'in_progress'],
      ]);
      expect(analysisPlan.current?.phases.find(p => p.id === 'p1')?.summary).toBeUndefined();
      expect(result.planPhaseId).toBe('p2');
      expect(envelope?.meta?.planPhaseId).toBe('p2');
      expect(envelope?.meta?.planPhaseAttribution).toBe('active');
    });

    it('preserves captured evidence without inventing a summary when successful receipts permit closure', async () => {
      const {tools, analysisPlan, emittedUpdates} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [
        {id: 'p1', name: 'Collect', goal: 'Collect evidence', expectedTools: ['invoke_skill']},
        {id: 'p2', name: 'Continue', goal: 'Inspect an artifact', expectedTools: ['fetch_artifact']},
      ], successCriteria: 'Closure preserves the original evidence'});
      await callTool(tools, 'update_plan_phase', {phaseId: 'p1', status: 'in_progress'});
      const input = {skillId: 'scrolling_analysis', params: {process_name: 'com.example'}, planPhaseId: 'p1'};
      const raw = await tools.get('invoke_skill')!.handler(input, {toolCallId: 'captured-evidence'});
      const facts = readRuntimeToolResultFacts(raw);
      expect(facts).toMatchObject({success: true, planPhaseId: 'p1'});
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'invoke_skill', input, toolCallId: 'captured-evidence', resultFacts: facts});
      const envelope = emittedUpdates.filter((update: any) => update.type === 'data')
        .flatMap((update: any) => update.content ?? []).find((item: any) => item.meta?.skillId === 'scrolling_analysis');
      const originalEvidence = structuredClone(envelope);
      await callTool(tools, 'update_plan_phase', {phaseId: 'p2', status: 'in_progress'});

      const phase = analysisPlan.current?.phases.find(candidate => candidate.id === 'p1');
      expect(phase?.status).toBe('completed');
      expect(phase?.summary ?? '').toBe('');
      expect(envelope).toEqual(originalEvidence);
      expect(envelope?.meta).toMatchObject({skillId: 'scrolling_analysis', planPhaseId: 'p1', sourceToolCallId: expect.any(String)});
      expect(emittedUpdates.filter(update => update.type === 'plan_phase_updated' &&
        update.content?.phaseId === 'p1' && update.content?.status === 'completed')
        .map(update => update.content.origin)).toEqual(['auto']);
      expect(analysisPlan.current?.toolCallLog).toContainEqual(expect.objectContaining({
        toolCallId: 'captured-evidence', skillId: 'scrolling_analysis', matchedPhaseId: 'p1', success: true,
      }));
    });
    it('backfills an earlier pending phase instead of rewinding the active phase', async () => {
      const { tools, emittedUpdates, analysisPlan } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p2.5', name: '关键数据获取', goal: '获取 artifact 和 WebView SQL 证据', expectedTools: ['execute_sql'] },
          { id: 'p2.6', name: '启动慢原因检测', goal: '调用 startup_slow_reasons 交叉验证慢启动原因', expectedTools: ['invoke_skill'] },
        ],
        successCriteria: 'Late evidence should not move the timeline backwards',
      });
      await callTool(tools, 'update_plan_phase', {
        phaseId: 'p2.6',
        status: 'in_progress',
        summary: '正在验证启动慢原因',
      });

      const result = await callTool(tools, 'execute_sql', {
        sql: "SELECT name FROM thread_slice WHERE name GLOB '*WebViewChromium*'",
      });
      const envelope = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? [])
        .find((env: any) => env.meta?.source === 'execute_sql');

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases.find(p => p.id === 'p2.5')?.status).toBe('pending');
      recordPlanOrPrePlanToolCall(analysisPlan, {
        toolName: 'execute_sql', resultFacts: readRuntimeToolResultFacts(result),
        onPhaseAutoCompleted: phase => emittedUpdates.push({
          type: 'plan_phase_updated',
          content: planPhaseUpdatedContent({phaseId: phase.id, phaseName: phase.name, status: 'completed', origin: 'auto'}),
          timestamp: Date.now(),
        }),
      });
      expect(analysisPlan.current?.phases.map(p => [p.id, p.status])).toEqual([
        ['p2.5', 'completed'],
        ['p2.6', 'in_progress'],
      ]);
      expect(envelope?.meta?.planPhaseId).toBe('p2.5');
      expect(envelope?.meta?.planPhaseAttribution).toBe('inferred');
      expect(envelope?.meta?.planPhaseWarning).toBeUndefined();
      expect(emittedUpdates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'plan_phase_updated',
          content: expect.objectContaining({ phaseId: 'p2.5', status: 'completed' }),
        }),
      ]));
    });

    it('keeps stable SQL evidence IDs independent from tool-call order', async () => {
      async function run(extraToolCall: boolean) {
        const { tools, emittedUpdates } = createTestServer({ referenceTraceId: 'ref-trace-456' });
        await callTool(tools, 'submit_plan', {
          phases: [{ id: 'p1', name: 'Compare', goal: 'Collect reference summary', expectedTools: ['execute_sql_on', 'invoke_skill'] }],
          successCriteria: 'Evidence IDs are stable',
        });
        await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });
        if (extraToolCall) {
          await callTool(tools, 'invoke_skill', { skillId: 'scrolling_analysis', params: {} });
        }
        const result = await callTool(tools, 'execute_sql_on', {
          trace: 'reference',
          sql: 'SELECT id FROM slice',
        });
        const sqlEnvelopes = emittedUpdates
          .filter((u: any) => u.type === 'data')
          .flatMap((u: any) => u.content ?? [])
          .filter((env: any) => env.meta?.source === 'execute_sql');
        const envelope = sqlEnvelopes[sqlEnvelopes.length - 1];
        return { result, envelope };
      }

      const direct = await run(false);
      const afterSkill = await run(true);

      expect(direct.result.evidenceRefId).toBe(afterSkill.result.evidenceRefId);
      expect(direct.envelope?.meta?.evidenceRefId).toBe(afterSkill.envelope?.meta?.evidenceRefId);
      expect(direct.result.sourceToolCallId).not.toBe(afterSkill.result.sourceToolCallId);
    });

    it('emits sourced DataEnvelopes for empty SQL results but keeps failed SQL diagnostics out of frontend data', async () => {
      const { tools, emittedUpdates, mockTpService } = createTestServer({ referenceTraceId: 'ref-trace-456' });
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Compare', goal: 'Collect SQL evidence', expectedTools: ['execute_sql_on'] }],
        successCriteria: 'SQL outputs are explainable even when empty or failed',
      });
      await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'in_progress' });

      (mockTpService.query as any)
        .mockResolvedValueOnce({ columns: ['id'], rows: [], rowCount: 0, durationMs: 1 })
        .mockResolvedValueOnce({ columns: [], rows: [], rowCount: 0, durationMs: 1, error: 'bad sql' });

      const emptyResult = await callTool(tools, 'execute_sql_on', {
        trace: 'reference',
        sql: 'SELECT id FROM slice WHERE 0',
      });
      const failedResult = await callTool(tools, 'execute_sql_on', {
        trace: 'reference',
        sql: 'SELECT * FROM missing_table',
      });

      const envelopes = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? []);
      const emptyEnvelope = envelopes.find((env: any) => env.sql === 'SELECT id FROM slice WHERE 0');
      const diagnosticEnvelope = envelopes.find((env: any) => env.display?.format === 'text' && env.meta?.type === 'diagnostic');

      expect(emptyResult.success).toBe(true);
      expect(emptyEnvelope).toMatchObject({
        data: { columns: ['id'], rows: [] },
        display: { format: 'table' },
        meta: { evidenceRefId: emptyResult.evidenceRefId },
      });
      expect(failedResult.success).toBe(false);
      expect(failedResult.evidenceRefId).toBeUndefined();
      expect(diagnosticEnvelope).toBeUndefined();
      expect(failedResult.diagnostic).toMatchObject({
        type: 'sql_execution_failed',
        citableEvidence: false,
      });
      expect(failedResult.diagnostic?.message).toContain('不是可引用的性能证据');
      expect(failedResult.error).toContain('bad sql');
      expect(failedResult.schemaDiagnostic).toEqual({
        errorKind: 'other',
        absence: 'query_error_not_data_absence',
        repeatCount: 1,
      });
    });

    it('keeps both queries out of strict private projections', () => {
      const projected = projectPrivateStructuredValue('private-comparison', {
        trace: 'both', sql: 'sensitive baseline', referenceSql: 'sensitive comparison',
        reference: {executableSql: 'sensitive execution', traceSide: 'reference'},
      });
      expect(projected).toEqual({trace: 'both', reference: {traceSide: 'reference'}});
    });

    it('pairs complete groups before ranking and keeps per-side artifacts and SQL provenance', async () => {
      const {ArtifactStore: RealStore} = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
      const {tools, mockTpService, emittedUpdates} = createTestServer({referenceTraceId: 'ref', artifactStore: new RealStore()});
      const baseline = Array.from({length: 60}, (_, i) => ['slice' + i, i, 2]);
      mockTpService.query
        .mockResolvedValueOnce({columns: ['name', 'ms', 'n'], rows: [...baseline, ['left', 22, 1]], durationMs: 2})
        .mockResolvedValueOnce({columns: ['n', 'name', 'ms'], durationMs: 3, rows: [
          [4, 'slice59', 3], [1, 'right', 12], [7, 'slice0', 4], [5, 'slice3', null],
        ]});
      const result = await callTool(tools, 'execute_sql_on', {trace: 'both', keys: ['name'], metrics: ['ms', 'n'],
        sql: 'SELECT name, ms, n FROM before_data', referenceSql: 'SELECT n, name, ms FROM after_data'});
      expect(result).toMatchObject({success: true, trace: 'both',
        comparison: {direction: 'reference-current', matched: {count: 3}, currentOnly: {count: 58}, referenceOnly: {count: 1}}});
      expect(result.comparison.matched.rows).toEqual([
        {key: ['slice59'], currentIndex: 59, referenceIndex: 0, current: [59, 2], reference: [3, 4], delta: [-56, 2]},
        {key: ['slice0'], currentIndex: 0, referenceIndex: 2, current: [0, 2], reference: [4, 7], delta: [4, 5]},
        {key: ['slice3'], currentIndex: 3, referenceIndex: 3, current: [3, 2], reference: [null, 5], delta: [null, 3]},
      ]);
      expect(result.comparison.currentOnly.rows[0]).toEqual({key: ['slice58'], currentIndex: 58, current: [58, 2]});
      expect(result.comparison.referenceOnly.rows).toEqual([{key: ['right'], referenceIndex: 1, reference: [12, 1]}]);
      expect(result.comparison.currentOnly.omitted).toBeGreaterThan(0);
      expect(mockTpService.query.mock.calls.map(call => call.slice(0, 2))).toEqual([
        ['test-trace-123', 'SELECT name, ms, n FROM before_data'], ['ref', 'SELECT n, name, ms FROM after_data'],
      ]);
      const envelopes = emittedUpdates.filter(u => u.type === 'data').flatMap(u => u.content);
      expect(envelopes).toHaveLength(2);
      for (const side of ['current', 'reference']) {
        const receipt = result[side];
        expect(receipt).toMatchObject({traceSide: side, artifactId: expect.any(String), evidenceRefId: expect.any(String)});
        expect(envelopes.find(e => e.traceSide === side)).toMatchObject({sql: receipt.executableSql,
          meta: {artifactId: receipt.artifactId, evidenceRefId: receipt.evidenceRefId, queryHash: receipt.queryHash,
            sourceToolCallId: receipt.sourceToolCallId}});
        const page = await callTool(tools, 'fetch_artifact', {artifactId: receipt.artifactId, detail: 'rows',
          offset: side === 'current' ? 59 : 0, limit: 1});
        expect(page).toMatchObject({traceSide: side, rows: [{values: side === 'current' ? ['slice59', 59, 2] : [4, 'slice59', 3]}]});
      }
    });

    it('also surfaces duration leaders outside the largest count changes, without double-counting a group', async () => {
      const {tools, mockTpService} = createTestServer({referenceTraceId: 'ref'});
      const columns = ['name', 'calls', 'total_ms', 'avg_ms'];
      const shared = Array.from({length: 20}, (_, i) => ['event' + i, i + 3, 2, 1]);
      mockTpService.query.mockResolvedValueOnce({columns, durationMs: 1, rows: [
        ...shared.map(([name]) => [name, 1, 1, 1]), ['slow', 1, 2, 2],
      ]}).mockResolvedValueOnce({columns, durationMs: 1, rows: [...shared, ['slow', 1, 22, 22]]});
      const result = await callTool(tools, 'execute_sql_on', {trace: 'both', sql: 'SELECT * FROM events',
        keys: ['name'], metrics: ['calls', 'total_ms', 'avg_ms']});
      const group = result.comparison.matched;
      expect(group.rows[0].key).toEqual(['event19']);
      expect(group.additionalLeaders).toEqual([{metric: 'total_ms', rank: 1, row: {
        key: ['slow'], currentIndex: 20, referenceIndex: 20, current: [1, 2, 2], reference: [1, 22, 22], delta: [0, 20, 20],
      }}]);
      expect(group.count).toBe(group.rows.length + group.additionalLeaders.length + group.omitted);
    });

    it('only aligns unique observed steps with matching column names', async () => {
      const {tools, mockSkillExecutor} = createTestServer({referenceTraceId: 'ref'});
      mockSkillExecutor.execute.mockImplementation(async (skillId, traceId) => ({
        skillId, success: true, diagnostics: [], executionTimeMs: 1,
        displayResults: ['shared', 'skipped', 'empty', 'schema', 'repeat', 'repeat'].map(stepId => ({
          stepId, title: stepId, layer: 'list', format: 'table',
          executionStatus: stepId === 'skipped' && traceId === 'ref' ? 'skipped' : 'observed',
          data: {columns: [stepId === 'schema' && traceId === 'ref' ? 'cost_ns' : 'cost_ms'],
            rows: stepId === 'empty' ? [] : [[12]]},
        })),
      }));
      const result = await callTool(tools, 'compare_skill', {skillId: 'scrolling_analysis'});
      expect(result.alignment).toEqual({comparableSteps: ['shared'],
        incompatibleSteps: ['skipped', 'empty', 'schema', 'repeat']});
      expect(result.reference.steps[1].preview).toBeUndefined();
    });

    it('keeps both catalogs and exact scope locators for wide paired Skill results', async () => {
      const {ArtifactStore: RealStore} = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
      const store = new RealStore();
      const {tools, mockSkillExecutor} = createTestServer({referenceTraceId: 'ref', artifactStore: store});
      const columns = Array.from({length: 70}, (_, i) => 'wide_column_' + i);
      mockSkillExecutor.execute.mockImplementation(async (skillId, traceId) => {
        const entries = Array.from({length: 24}, (_, i) => ({role: 'target', sourceStepId: 'step' + i,
          scope: {mode: 'named', traceId, traceSide: traceId === 'ref' ? 'reference' : 'current', requestedName: 'app'}}));
        return {skillId, success: true, diagnostics: [], executionTimeMs: 1,
          scopeProvenance: {version: 'process_scope_evidence@1', entries},
          displayResults: entries.map(entry => ({stepId: entry.sourceStepId, title: 'Result', layer: 'list', format: 'table',
            scopeProvenance: {version: 'process_scope_evidence@1', entries: [entry]},
            data: {columns, rows: [columns.map((_, i) => i)]}})),
        };
      });
      const result = await callTool(tools, 'compare_skill', {skillId: 'scrolling_analysis'});
      expect(result).toMatchObject({success: true, compactSteps: true});
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(MODEL_ROW_PAGE_MAX_BYTES);
      for (const side of [result.current, result.reference]) {
        expect(side.steps).toHaveLength(24);
        expect(side.steps[0].preview).toMatchObject({wide_column_0: 0});
        for (const [index, step] of side.steps.entries()) {
          expect(step.scopeEntryIndexes).toEqual([index]);
          const artifact = store.get(step.artifactId);
          expect(artifact?.data.columns).toEqual(columns);
          expect(artifact?.traceProvenance?.traceSide).toBe(side.traceSide);
          expect(artifact?.scopeProvenance?.entries).toEqual([side.scopeProvenance.entries[index]]);
        }
      }
    });

    it('compare_skill makes actual values and separately fetchable sources available on both sides', async () => {
      const {ArtifactStore: RealStore} = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
      const {tools, mockSkillExecutor, emittedUpdates} = createTestServer({referenceTraceId: 'ref', artifactStore: new RealStore()});
      mockSkillExecutor.execute.mockImplementation(async (skillId, traceId) => ({
        skillId, success: true, diagnostics: [], executionTimeMs: 1, displayResults: [
          {stepId: 'result', title: 'Cost', layer: 'overview', format: 'table',
            data: {columns: ['cost_ms'], rows: [[traceId === 'ref' ? 21 : 13]]}},
        ],
      }));
      const result = await callTool(tools, 'compare_skill', {skillId: 'scrolling_analysis'});
      const envelopes = emittedUpdates.filter(u => u.type === 'data').flatMap(u => u.content);
      for (const side of ['current', 'reference']) {
        const step = result[side].steps[0];
        const value = side === 'current' ? 13 : 21;
        expect(step).toMatchObject({preview: {cost_ms: value}, artifactId: expect.any(String), evidenceRefId: expect.any(String)});
        const meta = envelopes.find(e => e.traceSide === side).meta;
        expect(meta).toMatchObject({artifactId: step.artifactId, evidenceRefId: step.evidenceRefId});
        const page = await callTool(tools, 'fetch_artifact', {artifactId: step.artifactId, detail: 'rows'});
        expect(page).toMatchObject({traceSide: side, rows: [{values: [value]}], sourceToolCallId: meta.sourceToolCallId});
      }
    });

    it.each([
      ['duplicate_key', ['name', 'ms'], [['a', 2], ['a', 3]]],
      ['invalid_key', ['name', 'ms'], [[null, 2]]],
      ['missing_column', ['name', 'count'], [['a', 2]]],
      ['ambiguous_column', ['name', 'ms', 'ms'], [['a', 2, 3]]],
      ['invalid_metric', ['name', 'ms'], [['a', '2']]],
      ['invalid_metric', ['name', 'ms'], [['a', Number.MAX_SAFE_INTEGER + 1]]],
    ] as const)('rejects ambiguous paired results (%s) instead of inventing a delta', async (error, columns, rows) => {
      const {tools, mockTpService} = createTestServer({referenceTraceId: 'ref'});
      mockTpService.query
        .mockResolvedValueOnce({columns: ['name', 'ms'], rows: [['a', 3]], durationMs: 1})
        .mockResolvedValueOnce({columns: [...columns], rows: rows.map(r => [...r]), durationMs: 1});
      const result = await callTool(tools, 'execute_sql_on', {
        trace: 'both', sql: 'SELECT name, ms FROM x', keys: ['name'], metrics: ['ms'],
      });
      expect(result).toMatchObject({success: false, side: 'reference', error});
      expect(result.comparison).toBeUndefined();
    });

    it('keeps evidence locators on successful single and paired reads without an artifact store', async () => {
      const {tools, mockTpService} = createTestServer({referenceTraceId: 'ref', artifactStore: null});
      mockTpService.query.mockResolvedValue({columns: ['n'], rows: [[7]], durationMs: 1});
      const sql = 'SELECT 7 AS n';
      const single = await callTool(tools, 'execute_sql_on', {trace: 'current', sql});
      const pair = await callTool(tools, 'execute_sql_on', {trace: 'both', sql, metrics: ['n']});
      expect(single).toMatchObject({success: true, rows: [[7]]});
      expect(pair.comparison.matched.rows[0].delta).toEqual([0]);
      for (const result of [single, pair.current, pair.reference]) {
        expect(result.evidenceRefId).toEqual(expect.any(String));
        expect(result.artifactId).toBeUndefined();
      }
    });

    it('compares scalar values including zero without reading a missing row as zero', async () => {
      const {tools, mockTpService} = createTestServer({referenceTraceId: 'ref'});
      const args = {trace: 'both', sql: "WITH a AS (SELECT 'LIMIT' AS name LIMIT 1) SELECT 0 AS n FROM a", keys: [], metrics: ['n']};
      mockTpService.query.mockResolvedValueOnce({columns: ['n'], rows: [[0]], durationMs: 1})
        .mockResolvedValueOnce({columns: ['n'], rows: [[2]], durationMs: 1})
        .mockResolvedValueOnce({columns: ['n'], rows: [], durationMs: 1})
        .mockResolvedValueOnce({columns: ['n'], rows: [[2]], durationMs: 1});
      const first = await callTool(tools, 'execute_sql_on', args);
      expect(first.comparison.matched.rows).toEqual([
        {key: [], currentIndex: 0, current: [0], referenceIndex: 0, reference: [2], delta: [2]},
      ]);
      const next = await callTool(tools, 'execute_sql_on', args);
      expect(next.comparison.matched.count).toBe(0);
      expect(next.comparison.referenceOnly.rows).toEqual([{key: [], referenceIndex: 0, reference: [2]}]);
    });

    it('validates both queries before reading either and leaves the single-side SQL contract intact', async () => {
      const {tools, mockTpService} = createTestServer({referenceTraceId: 'ref'});
      const args = {trace: 'both', sql: 'SELECT 1 AS n', keys: [], metrics: ['n']};
      for (const options of [
        {trace: 'current'}, {summary: true}, {executionContext: 'original_trace'}, {keys: ['n']}, {metrics: []},
        {referenceSql: 'SELECT 1 AS n LIMIT 50'}, {sql: 'SELECT 1 AS n /* comment */ LIMIT 2'},
        {referenceSql: 'CREATE PERFETTO TABLE t AS SELECT 1'}, {referenceSql: 'SELECT n FROM "art-1"'},
      ]) {
        expect(await callTool(tools, 'execute_sql_on', {...args, ...options})).toMatchObject({success: false});
      }
      expect(mockTpService.query).not.toHaveBeenCalled();
      expect(mockTpService.queryOriginalTraceEvidence).not.toHaveBeenCalled();
      expect(await callTool(tools, 'execute_sql_on', {trace: 'current', sql: 'SELECT 1 LIMIT 1'}))
        .toMatchObject({success: true, traceSide: 'current', rows: [[1]]});
    });

    it('does not compare a prefix of an over-budget table, or expose the pair without read access', async () => {
      for (const options of [{}, {referenceTraceId: 'ref', allowNewEvidence: false},
        {referenceTraceId: 'ref', conversationTraceAttached: false}]) {
        const {tools} = createTestServer(options);
        expect(tools.has('execute_sql_on')).toBe(false);
        expect(tools.has('compare_skill')).toBe(false);
      }
      const {tools, mockTpService} = createTestServer({referenceTraceId: 'ref'});
      mockTpService.query.mockResolvedValueOnce({columns: ['n'], rows: [[1]], durationMs: 1})
        .mockResolvedValueOnce({columns: ['n'], rows: Array(50001).fill([1]), durationMs: 1});
      const result = await callTool(tools, 'execute_sql_on', {trace: 'both', sql: 'SELECT n FROM x', metrics: ['n']});
      expect(result).toMatchObject({success: false, failedSides: ['reference'],
        reference: {error: 'aggregate_before_comparing', maxGroups: 50000, totalRows: 50001}});
      expect(result.comparison).toBeUndefined();
    });

    it('preserves the successful source but reports partial when the counterpart fails', async () => {
      const {tools, mockTpService} = createTestServer({referenceTraceId: 'ref'});
      mockTpService.query.mockResolvedValueOnce({columns: ['n'], rows: [[5]], durationMs: 1})
        .mockRejectedValueOnce(new Error('no such table: x'));
      const result = await callTool(tools, 'execute_sql_on', {trace: 'both', sql: 'SELECT COUNT(*) AS n FROM x', metrics: ['n']});
      expect(result).toMatchObject({success: false, partial: true, failedSides: ['reference'],
        current: {success: true, evidenceRefId: expect.any(String)}, reference: {success: false}});
      expect(result.comparison).toBeUndefined();
    });

    it('does not publish or start a second paired read when cancelled during the first', async () => {
      const {tools, mockTpService, emittedUpdates} = createTestServer({referenceTraceId: 'ref'});
      const controller = new AbortController();
      mockTpService.query.mockImplementationOnce(async () => {
        controller.abort();
        return {columns: ['n'], rows: [[1]], durationMs: 1};
      });
      await expect(callToolWithExtra(tools, 'execute_sql_on', {trace: 'both', sql: 'SELECT 1 AS n', metrics: ['n']},
        {signal: controller.signal})).rejects.toThrow();
      expect(mockTpService.query).toHaveBeenCalledTimes(1);
      expect(emittedUpdates.filter(u => u.type === 'data')).toHaveLength(0);
    });

    it('honors row restrictions on either comparison Skill artifact', async () => {
      const {tools} = createTestServer({referenceTraceId: 'ref', userQuery: 'Do not read raw rows'});
      const result = await callTool(tools, 'compare_skill', {skillId: 'scrolling_analysis'});
      for (const side of [result.current, result.reference]) {
        const [step] = side.steps;
        expect(step.preview).toBeUndefined();
        expect(await callTool(tools, 'fetch_artifact', {artifactId: step.artifactId, detail: 'rows'}))
          .toMatchObject({success: false, reason: 'raw_rows_forbidden'});
      }
    });

    it('compare_skill executes both traces and emits pane-aware provenance envelopes', async () => {
      const tracePairContext: TracePairContext = {
        schemaVersion: 1,
        layout: 'vertical',
        primarySide: 'top',
        referenceSide: 'bottom',
        activeSide: 'top',
        aliases: {
          top: 'current',
          bottom: 'reference',
        },
        panes: [
          {
            side: 'top',
            traceSide: 'current',
            traceId: 'test-trace-123',
            traceName: 'before.trace',
            active: true,
            visualState: 'live',
          },
          {
            side: 'bottom',
            traceSide: 'reference',
            traceId: 'ref-trace-456',
            traceName: 'after.trace',
            visualState: 'live',
          },
        ],
      };
      const { tools, mockSkillExecutor, emittedUpdates } = createTestServer({
        referenceTraceId: 'ref-trace-456',
        tracePairContext,
      });
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Compare', goal: 'Run both traces', expectedTools: ['compare_skill'] }],
        successCriteria: 'Both skill results are side and pane labeled',
      });

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'scrolling_analysis',
        params: { process_name: 'com.example' },
      });

      expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
        1,
        'scrolling_analysis',
        'test-trace-123',
        { process_name: 'com.example' },
        expect.objectContaining({ __traceSide: 'current', __paneSide: 'top' }),
      );
      expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
        2,
        'scrolling_analysis',
        'ref-trace-456',
        { process_name: 'com.example' },
        expect.objectContaining({ __traceSide: 'reference', __paneSide: 'bottom' }),
      );
      expect(result.success).toBe(true);
      expect(result.current).toMatchObject({
        traceSide: 'current',
        paneSide: 'top',
        traceId: 'test-trace-123',
        traceProvenance: {
          traceSide: 'current',
          paneSide: 'top',
          traceId: 'test-trace-123',
          databaseScope: { processorKey: 'test-trace-123', isolation: 'shared', paneSide: 'top' },
        },
      });
      expect(result.reference).toMatchObject({
        traceSide: 'reference',
        paneSide: 'bottom',
        traceId: 'ref-trace-456',
        traceProvenance: {
          traceSide: 'reference',
          paneSide: 'bottom',
          traceId: 'ref-trace-456',
          databaseScope: { processorKey: 'ref-trace-456', isolation: 'shared', paneSide: 'bottom' },
        },
      });

      const envelopes = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? []);
      expect(envelopes).toEqual(expect.arrayContaining([
        expect.objectContaining({
          traceSide: 'current',
          paneSide: 'top',
          traceId: 'test-trace-123',
          meta: expect.objectContaining({
            traceSide: 'current',
            paneSide: 'top',
            traceId: 'test-trace-123',
            producerReason: expect.stringContaining('上方/基线 Trace'),
            toolNarration: expect.stringContaining('上方/基线 Trace'),
          }),
        }),
        expect.objectContaining({
          traceSide: 'reference',
          paneSide: 'bottom',
          traceId: 'ref-trace-456',
          meta: expect.objectContaining({
            traceSide: 'reference',
            paneSide: 'bottom',
            traceId: 'ref-trace-456',
            producerReason: expect.stringContaining('下方/对比 Trace'),
            toolNarration: expect.stringContaining('下方/对比 Trace'),
          }),
        }),
      ]));
    });

    it('compare_skill emits English pane-aware provenance envelopes', async () => {
      const tracePairContext: TracePairContext = {
        schemaVersion: 1,
        layout: 'vertical',
        primarySide: 'top',
        referenceSide: 'bottom',
        activeSide: 'top',
        panes: [
          {
            side: 'top',
            traceSide: 'current',
            traceId: 'test-trace-123',
            traceName: 'before.trace',
            active: true,
            visualState: 'live',
          },
          {
            side: 'bottom',
            traceSide: 'reference',
            traceId: 'ref-trace-456',
            traceName: 'after.trace',
            visualState: 'live',
          },
        ],
      };
      const { tools, emittedUpdates } = createTestServer({
        referenceTraceId: 'ref-trace-456',
        tracePairContext,
        outputLanguage: 'en',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{ id: 'p1', name: 'Compare', goal: 'Run both traces', expectedTools: ['compare_skill'] }],
        successCriteria: 'Both skill results are side and pane labeled in English',
      });

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'startup_analysis',
        params: { process_name: 'com.example' },
      });
      const envelopes = emittedUpdates
        .filter((u: any) => u.type === 'data')
        .flatMap((u: any) => u.content ?? []);

      expect(result.success).toBe(true);
      expect(envelopes).toEqual(expect.arrayContaining([
        expect.objectContaining({
          traceSide: 'current',
          paneSide: 'top',
          meta: expect.objectContaining({
            producerReason: expect.stringContaining('top pane/baseline trace'),
            toolNarration: expect.stringContaining('top pane/baseline trace'),
          }),
        }),
        expect.objectContaining({
          traceSide: 'reference',
          paneSide: 'bottom',
          meta: expect.objectContaining({
            producerReason: expect.stringContaining('bottom pane/comparison trace'),
            toolNarration: expect.stringContaining('bottom pane/comparison trace'),
          }),
        }),
      ]));
    });

    it('compare_skill preserves an explicit shared name independently of per-side defaults', async () => {
      const { tools, mockSkillExecutor } = createTestServer({
        referenceTraceId: 'ref-trace-456',
        packageName: 'com.example.current',
        referencePackageName: 'com.example.reference',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Compare startup detail',
          goal: 'Run startup detail on both live traces',
          expectedTools: ['compare_skill'],
          expectedCalls: [{ tool: 'compare_skill', skillId: 'startup_detail' }],
        }],
        successCriteria: 'Both sides use their own trace identity and time window',
      });

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'startup_detail',
        params: { process_name: 'com.example.current', start_ts: 100, end_ts: 200 },
        currentParams: { startup_id: 7, end_ts: 240 },
        referenceParams: { startup_id: 3, start_ts: 500, end_ts: 650 },
      });

      expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
        1,
        'startup_detail',
        'test-trace-123',
        {
          process_name: 'com.example.current',
          startup_id: '7',
          start_ts: 100,
          end_ts: 240,
        },
        expect.objectContaining({ __traceSide: 'current' }),
      );
      expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
        2,
        'startup_detail',
        'ref-trace-456',
        {
          process_name: 'com.example.current',
          startup_id: '3',
          start_ts: 500,
          end_ts: 650,
        },
        expect.objectContaining({ __traceSide: 'reference' }),
      );
      expect(result.parameterMapping.referenceIdentityRemapped).toBe(false);
      expect(result.current.effectiveParams.process_name).toBe('com.example.current');
      expect(result.reference.effectiveParams.process_name).toBe('com.example.current');
    });

    it('compare_skill honors explicit names supplied independently for each trace', async () => {
      const {tools, mockSkillExecutor} = createTestServer({referenceTraceId: 'ref-trace-456',
        packageName: 'com.default.current', referencePackageName: 'com.default.reference'});
      await callTool(tools, 'submit_plan', {
        phases: [{id: 'p1', name: 'Compare', goal: 'Inspect each selected process', expectedTools: ['compare_skill']}],
        successCriteria: 'Each trace uses its explicitly selected process',
      });
      const result = await callTool(tools, 'compare_skill', {skillId: 'scrolling_analysis',
        currentParams: {process_name: 'com.selected.current'},
        referenceParams: {process_name: 'com.selected.reference'}});
      expect(result.success).toBe(true);
      expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(1, 'scrolling_analysis', 'test-trace-123',
        {process_name: 'com.selected.current'}, expect.objectContaining({__traceSide: 'current'}));
      expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(2, 'scrolling_analysis', 'ref-trace-456',
        {process_name: 'com.selected.reference'}, expect.objectContaining({__traceSide: 'reference'}));
    });

    it('does not inject process identity into either comparison side for a zero-identity Skill', async () => {
      const getSkillMock = skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>;
      const zeroIdentitySkill = {
        type: 'atomic',
        name: 'vsync_config',
        meta: {display_name: 'VSync config', description: ''},
        inputs: [
          {name: 'start_ts', type: 'timestamp', required: false},
          {name: 'end_ts', type: 'timestamp', required: false},
        ],
      } as any;
      getSkillMock.mockImplementation((name: string) => name === 'vsync_config'
        ? zeroIdentitySkill
        : ({type: 'atomic', name, identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''}} as any));
      try {
        const {tools, mockSkillExecutor} = createTestServer({
          referenceTraceId: 'ref-trace-456',
          packageName: 'com.example.current',
          referencePackageName: 'com.example.reference',
        });
        await callTool(tools, 'submit_plan', {
          phases: [{
            id: 'p1',
            name: 'Compare VSync evidence',
            goal: 'Read trace-wide display cadence on both traces',
            expectedCalls: [{tool: 'compare_skill', skillId: 'vsync_config'}],
          }],
          successCriteria: 'Neither side receives an undeclared identity filter',
        });

        const result = await callTool(tools, 'compare_skill', {
          skillId: 'vsync_config',
          params: {},
        });

        expect(result.success).toBe(true);
        expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
          1,
          'vsync_config',
          'test-trace-123',
          {},
          expect.objectContaining({__traceSide: 'current'}),
        );
        expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
          2,
          'vsync_config',
          'ref-trace-456',
          {},
          expect.objectContaining({__traceSide: 'reference'}),
        );
        expect(result.parameterMapping.referenceIdentityRemapped).toBe(false);
      } finally {
        getSkillMock.mockImplementation((name: string) => ({
          type: 'atomic',
          name,
          identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''},
          ...(name === 'blocking_chain_analysis' ? {
            inputs: [
              {name: 'process_name', type: 'string', required: true},
              {name: 'start_ts', type: 'timestamp', required: true},
              {name: 'end_ts', type: 'timestamp', required: true},
            ],
          } : {}),
        } as any));
      }
    });

    it('rejects a heap dump timestamp shared across both comparison sides', async () => {
      const {tools, mockSkillExecutor} = createTestServer({
        referenceTraceId: 'ref-trace-456',
        packageName: 'com.example.current',
        referencePackageName: 'com.example.reference',
      });

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'android_heap_graph_class_growth',
        params: {graph_sample_ts: 1200000000},
      });

      expect(result).toMatchObject({
        success: false,
        action_required: 'provide_per_trace_process_selectors',
      });
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it('fails comparison before execution when either side supplies undeclared identity params', async () => {
      const getSkillMock = skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>;
      const zeroIdentitySkill = {
        type: 'atomic',
        name: 'vsync_config',
        meta: {display_name: 'VSync config', description: ''},
        inputs: [
          {name: 'start_ts', type: 'timestamp', required: false},
          {name: 'end_ts', type: 'timestamp', required: false},
        ],
      } as any;
      getSkillMock.mockImplementation((name: string) => name === 'vsync_config'
        ? zeroIdentitySkill
        : ({type: 'atomic', name, identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''}} as any));
      try {
        const {tools, mockSkillExecutor} = createTestServer({
          referenceTraceId: 'ref-trace-456',
          packageName: 'com.example.current',
          referencePackageName: 'com.example.reference',
        });
        await callTool(tools, 'submit_plan', {
          phases: [{
            id: 'p1',
            name: 'Compare VSync evidence',
            goal: 'Read trace-wide display cadence on both traces',
            expectedCalls: [{tool: 'compare_skill', skillId: 'vsync_config'}],
          }],
          successCriteria: 'Explicit undeclared identity params fail before either trace executes',
        });

        const result = await callTool(tools, 'compare_skill', {
          skillId: 'vsync_config',
          currentParams: {process_name: 'com.example.current'},
          referenceParams: {package: 'com.example.reference'},
        });

        expect(result).toMatchObject({
          success: false,
          action_required: 'retry_compare_skill_with_declared_side_params',
          invalidParamsBySide: {
            current: ['process_name'],
            reference: ['package'],
          },
        });
        expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
      } finally {
        getSkillMock.mockImplementation((name: string) => ({
          type: 'atomic',
          name,
          identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''},
          ...(name === 'blocking_chain_analysis' ? {
            inputs: [
              {name: 'process_name', type: 'string', required: true},
              {name: 'start_ts', type: 'timestamp', required: true},
              {name: 'end_ts', type: 'timestamp', required: true},
            ],
          } : {}),
        } as any));
      }
    });

    it('allows each comparison side to use an UPID identity selector', async () => {
      const getSkillMock = skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>;
      const identitySkill = {
        type: 'atomic',
        name: 'blocking_chain_analysis',
        meta: {display_name: 'Identity selector', description: ''},
        identity: {
          policy: 'required',
          scope: 'process',
          aliases: ['process_name'],
          rewriteTo: 'recommended_process_name_param',
        },
        inputs: [{name: 'process_name', type: 'string', required: true}],
      } as any;
      getSkillMock.mockImplementation((name: string) => name === 'blocking_chain_analysis'
        ? identitySkill
        : ({type: 'atomic', name, identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''}} as any));
      try {
        const {tools, mockSkillExecutor} = createTestServer({
          referenceTraceId: 'ref-trace-456',
          packageName: 'com.example.current',
          referencePackageName: 'com.example.reference',
        });
        await callTool(tools, 'submit_plan', {
          phases: [{
            id: 'p1',
            name: 'Compare exact processes',
            goal: 'Resolve each trace to its exact UPID',
            expectedCalls: [{tool: 'compare_skill', skillId: 'blocking_chain_analysis'}],
          }],
          successCriteria: 'Both sides use verified process selectors',
        });

        const result = await callTool(tools, 'compare_skill', {
          skillId: 'blocking_chain_analysis',
          currentParams: {process_name: 'com.example.current', upid: 2},
          referenceParams: {process_name: 'com.example.reference', upid: 3},
        });

        expect(result.success).toBe(true);
        expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
          1,
          'blocking_chain_analysis',
          'test-trace-123',
          expect.objectContaining({process_name: 'com.example.current', upid: 2}),
          expect.any(Object),
        );
        expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
          2,
          'blocking_chain_analysis',
          'ref-trace-456',
          expect.objectContaining({process_name: 'com.example.reference', upid: 3}),
          expect.any(Object),
        );
      } finally {
        getSkillMock.mockImplementation((name: string) => ({
          type: 'atomic',
          name,
          identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''},
          ...(name === 'blocking_chain_analysis' ? {
            inputs: [
              {name: 'process_name', type: 'string', required: true},
              {name: 'start_ts', type: 'timestamp', required: true},
              {name: 'end_ts', type: 'timestamp', required: true},
            ],
          } : {}),
        } as any));
      }
    });

    it('compare_skill resolves frame_id-only params independently on both traces before either skill runs', async () => {
      const { tools, mockTpService, mockSkillExecutor } = createTestServer({
        referenceTraceId: 'ref-trace-456',
        packageName: 'com.example.current',
        referencePackageName: 'com.example.reference',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Compare frame details',
          goal: 'Resolve and compare one frame on each trace',
          expectedTools: ['compare_skill'],
          expectedCalls: [{tool: 'compare_skill', skillId: 'jank_frame_detail'}],
        }],
        successCriteria: 'Both sides use complete trace-local frame intervals',
      });
      (mockTpService.query as any).mockImplementation(async (targetTraceId: string, sql: string) => {
        if (!sql.includes('WITH target_slice')) {
          return {columns: [], rows: [], rowCount: 0, durationMs: 5};
        }
        return targetTraceId === 'test-trace-123'
          ? {
              columns: ['frame_id', 'start_ts', 'end_ts', 'process_name', 'jank_type'],
              rows: [[111, '1000', '1100', 'com.example.current', 'App Deadline Missed']],
              rowCount: 1,
              durationMs: 5,
            }
          : {
              columns: ['frame_id', 'start_ts', 'end_ts', 'process_name', 'jank_type'],
              rows: [[222, '2000', '2200', 'com.example.reference', 'App Deadline Missed']],
              rowCount: 1,
              durationMs: 5,
            };
      });

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'jank_frame_detail',
        currentParams: {frameId: 11},
        referenceParams: {frame_id: 22},
      });

      expect(mockTpService.query).toHaveBeenCalledTimes(6);
      expect(mockTpService.query.mock.calls).toEqual(expect.arrayContaining([
        expect.arrayContaining(['test-trace-123', expect.stringContaining('= 11')]),
        expect.arrayContaining(['ref-trace-456', expect.stringContaining('= 22')]),
      ]));
      expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
        1,
        'jank_frame_detail',
        'test-trace-123',
        expect.objectContaining({
          frame_id: '111',
          process_name: 'com.example.current',
          start_ts: '1000',
          end_ts: '1100',
        }),
        expect.objectContaining({__traceSide: 'current'}),
      );
      expect(mockSkillExecutor.execute).toHaveBeenNthCalledWith(
        2,
        'jank_frame_detail',
        'ref-trace-456',
        expect.objectContaining({
          frame_id: '222',
          process_name: 'com.example.reference',
          start_ts: '2000',
          end_ts: '2200',
        }),
        expect.objectContaining({__traceSide: 'reference'}),
      );
      expect(result).toMatchObject({
        success: true,
        current: {
          effectiveParams: {frame_id: '111', start_ts: '1000', end_ts: '1100'},
          drillDownResolution: {
            requestedEntityId: '11',
            resolvedEntityId: '111',
            resolveSource: 'doframe_alias',
          },
        },
        reference: {
          effectiveParams: {frame_id: '222', start_ts: '2000', end_ts: '2200'},
          drillDownResolution: {
            requestedEntityId: '22',
            resolvedEntityId: '222',
            resolveSource: 'doframe_alias',
          },
        },
        parameterMapping: {
          referenceIdentityRemapped: true,
          currentOverrideKeys: ['frameId'],
          referenceOverrideKeys: ['frame_id'],
        },
      });
      expect(result.current.effectiveParams).not.toHaveProperty('frameId');
    });

    it('compare_skill fails closed before either skill runs when one frame interval cannot be resolved', async () => {
      const { tools, emittedUpdates, mockTpService, mockSkillExecutor } = createTestServer({
        referenceTraceId: 'ref-trace-456',
        packageName: 'com.example.current',
        referencePackageName: 'com.example.reference',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Compare frame details',
          goal: 'Resolve and compare one frame on each trace',
          expectedTools: ['compare_skill'],
          expectedCalls: [{tool: 'compare_skill', skillId: 'jank_frame_detail'}],
        }],
        successCriteria: 'No partial comparison evidence is emitted',
      });
      (mockTpService.query as any).mockImplementation(async (targetTraceId: string) => targetTraceId === 'test-trace-123'
        ? {
            columns: ['frame_id', 'start_ts', 'end_ts', 'process_name'],
            rows: [[11, '1000', '1100', 'com.example.current']],
            rowCount: 1,
            durationMs: 5,
          }
        : {columns: [], rows: [], rowCount: 0, durationMs: 5});

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'jank_frame_detail',
        currentParams: {frame_id: 11},
        referenceParams: {frame_id: 22},
      });

      expect(result).toMatchObject({
        success: false,
        partial: false,
        failedSides: ['reference'],
        sideErrors: {reference: expect.stringContaining('22')},
      });
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
      expect(emittedUpdates.some((update: any) => update.type === 'data')).toBe(false);
    });

    it('compare_skill rejects a partial explicit interval that conflicts with resolved trace evidence', async () => {
      const {tools, mockTpService, mockSkillExecutor} = createTestServer({
        referenceTraceId: 'ref-trace-456',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Compare frame details',
          goal: 'Resolve and compare one frame on each trace',
          expectedTools: ['compare_skill'],
          expectedCalls: [{tool: 'compare_skill', skillId: 'jank_frame_detail'}],
        }],
        successCriteria: 'Explicit and resolved intervals cannot be mixed',
      });
      (mockTpService.query as any).mockImplementation(async (targetTraceId: string) => targetTraceId === 'test-trace-123'
        ? {
            columns: ['frame_id', 'start_ts', 'end_ts', 'process_name'],
            rows: [[11, '1000', '1100', 'com.example']],
            rowCount: 1,
            durationMs: 5,
          }
        : {
            columns: ['frame_id', 'start_ts', 'end_ts', 'process_name'],
            rows: [[22, '2000', '2200', 'com.example']],
            rowCount: 1,
            durationMs: 5,
          });

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'jank_frame_detail',
        currentParams: {frame_id: 11, start_ts: '999'},
        referenceParams: {frame_id: 22, start_ts: '2000', end_ts: '2200'},
      });

      expect(result).toMatchObject({
        success: false,
        partial: false,
        failedSides: ['current'],
        sideErrors: {current: expect.stringContaining('conflicts')},
      });
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it('compare_skill passes one AbortSignal to both interval queries and rethrows cancellation', async () => {
      const { tools, mockTpService, mockSkillExecutor } = createTestServer({
        referenceTraceId: 'ref-trace-456',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Compare frame details',
          goal: 'Resolve and compare one frame on each trace',
          expectedTools: ['compare_skill'],
          expectedCalls: [{tool: 'compare_skill', skillId: 'jank_frame_detail'}],
        }],
        successCriteria: 'Cancellation stops both sides before skill execution',
      });
      const controller = new AbortController();
      (mockTpService.query as any).mockImplementation(async (...args: any[]) => {
        expect(args[2]?.signal).toBe(controller.signal);
        controller.abort(new Error('comparison drill-down cancelled'));
        const error = new Error('comparison drill-down cancelled');
        error.name = 'AbortError';
        throw error;
      });

      await expect(callToolWithExtra(
        tools,
        'compare_skill',
        {
          skillId: 'jank_frame_detail',
          currentParams: {frame_id: 11},
          referenceParams: {frame_id: 22},
        },
        {signal: controller.signal},
      )).rejects.toThrow('comparison drill-down cancelled');
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it('compare_skill fails the aggregate result when either trace-side execution fails', async () => {
      const { tools, analysisPlan, mockSkillExecutor } = createTestServer({
        referenceTraceId: 'ref-trace-456',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Compare blocking chains',
          goal: 'Run blocking-chain analysis on both live traces',
          expectedTools: ['compare_skill'],
          expectedCalls: [{ tool: 'compare_skill', skillId: 'blocking_chain_analysis' }],
        }],
        successCriteria: 'Both trace sides must produce valid blocking-chain evidence',
      });
      (mockSkillExecutor.execute as any)
        .mockResolvedValueOnce({
          skillId: 'blocking_chain_analysis',
          success: true,
          displayResults: [{
            stepId: 'current_result',
            title: 'Current result',
            layer: 'list',
            format: 'table',
            data: { rows: [[1]], columns: ['value'] },
          }],
          diagnostics: [],
        })
        .mockResolvedValueOnce({
          skillId: 'blocking_chain_analysis',
          success: false,
          displayResults: [],
          diagnostics: [],
          error: 'Missing required parameter: start_ts',
        });

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'blocking_chain_analysis',
        currentParams: { start_ts: 100, end_ts: 200 },
      });

      expect(result).toMatchObject({
        success: false,
        partial: true,
        failedSides: ['reference'],
        current: { success: true },
        reference: {
          success: false,
          error: 'Missing required parameter: start_ts',
        },
        action_required: 'retry_compare_skill_with_valid_side_params',
      });

      // The MCP handler result is recorded by runtimes after execution. Mirror
      // that boundary here to ensure a partial comparison cannot fulfill the
      // structured plan evidence requirement.
      const toolDef = tools.get('compare_skill');
      expect(toolDef).toBeDefined();
      const resultText = JSON.stringify(result);
      const { recordPlanToolCall, findCompletedPhaseEvidenceGaps } = await import('../planToolCallRecorder');
      recordPlanToolCall(analysisPlan.current, {
        toolName: 'compare_skill',
        input: { skillId: 'blocking_chain_analysis', currentParams: { start_ts: 100, end_ts: 200 } },
        resultText,
      });
      analysisPlan.current!.phases[0].status = 'completed';
      expect(findCompletedPhaseEvidenceGaps(analysisPlan.current!)).toEqual([
        expect.objectContaining({
          phase: expect.objectContaining({ id: 'p1' }),
          missingExpectedCalls: [{ tool: 'compare_skill', skillId: 'blocking_chain_analysis' }],
        }),
      ]);
    });

    it('compare_skill preserves side attribution when a trace-side executor throws', async () => {
      const { tools, mockSkillExecutor } = createTestServer({
        referenceTraceId: 'ref-trace-456',
      });
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Compare startup details',
          goal: 'Run startup detail on both traces',
          expectedTools: ['compare_skill'],
          expectedCalls: [{ tool: 'compare_skill', skillId: 'startup_detail' }],
        }],
        successCriteria: 'Both sides must complete',
      });
      (mockSkillExecutor.execute as any)
        .mockResolvedValueOnce({
          skillId: 'startup_detail',
          success: true,
          displayResults: [],
          diagnostics: [],
        })
        .mockRejectedValueOnce(new Error('reference processor crashed'));

      const result = await callTool(tools, 'compare_skill', {
        skillId: 'startup_detail',
        currentParams: { start_ts: 100, end_ts: 200 },
        referenceParams: { start_ts: 300, end_ts: 400 },
      });

      expect(result).toMatchObject({
        success: false,
        partial: true,
        failedSides: ['reference'],
        current: { success: true },
        reference: { success: false, error: 'reference processor crashed' },
      });
    });
  });

  describe('submit_plan', () => {
    it.each([{label: 'empty', phases: []}, {label: 'duplicate', phases: [
      {id: 'duplicate', name: 'First', goal: 'Read', expectedTools: []},
      {id: 'duplicate', name: 'Second', goal: 'Think', expectedTools: []},
    ]}])('rejects $label phase identities before creating a plan', async ({phases}) => {
      const {tools, analysisPlan} = createTestServer();
      const result = await callTool(tools, 'submit_plan', {phases, successCriteria: 'Resolve'});
      expect(result.success).toBe(false);
      expect(analysisPlan.current).toBeNull();
    });

    it('does not mutate or emit a plan when the run aborts deferred registry binding', async () => {
      const registryStarted = createDeferred<void>();
      const releaseRegistry = createDeferred<Awaited<ReturnType<typeof getWorkspaceSkillRegistry>>>();
      (getWorkspaceSkillRegistry as jest.MockedFunction<typeof getWorkspaceSkillRegistry>)
        .mockImplementationOnce(async () => {
          registryStarted.resolve();
          return releaseRegistry.promise;
        });
      const testServer = createTestServer({
        knowledgeScope: {tenantId: 'tenant-a', workspaceId: 'workspace-a'},
      });
      const controller = new AbortController();
      const call = callToolWithExtra(testServer.tools, 'submit_plan', {
        phases: [{id: 'p1', name: 'Collect', goal: 'Collect evidence', expectedTools: []}],
        successCriteria: 'Complete the analysis',
      }, {signal: controller.signal});
      await registryStarted.promise;
      controller.abort('cancelled');
      releaseRegistry.resolve({
        registry: {
          registryFingerprint: 'deferred-registry',
          getAllSkills: jest.fn(() => []),
          getFragmentCache: jest.fn(() => new Map()),
          getSkill: jest.fn(() => undefined),
          getVendorOverride: jest.fn(() => undefined),
          hasVendorOverrides: jest.fn(() => false),
        },
        registryFingerprint: 'deferred-registry',
        enabledPacks: [],
        getSkillOrigin: jest.fn(() => ({origin: 'built_in'})),
      } as unknown as Awaited<ReturnType<typeof getWorkspaceSkillRegistry>>);
      await expect(call).rejects.toThrow();

      expect(testServer.analysisPlan.current).toBeNull();
      expect(testServer.emittedUpdates.filter(update => update.type === 'plan_submitted'))
        .toEqual([]);
    });

    it('should create a plan with phases', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Collect', goal: 'Get frame data', expectedTools: ['execute_sql'] },
          { id: 'p2', name: 'Analyze', goal: 'Find root cause', expectedTools: ['invoke_skill'] },
        ],
        successCriteria: 'Identify jank root cause',
      });
      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases).toHaveLength(2);
      expect(analysisPlan.current?.successCriteria).toBe('Identify jank root cause');
    });

    it('accepts structured expectedTools while retaining every generic and skill-scoped obligation', async () => {
      const {tools, analysisPlan} = createTestServer();
      const phases = [{id: 'p', name: 'Collect', goal: 'Read evidence',
        expectedTools: ['execute_sql', {tool: 'invoke_skill', skillId: 'scrolling_analysis'}],
        expectedCalls: [{tool: 'fetch_artifact'}]}];
      expect(tools.get('submit_plan')?.schema?.phases?.safeParse(phases).success).toBe(true);
      expect((await callTool(tools, 'submit_plan', {phases, successCriteria: 'Resolve'})).success).toBe(true);
      expect(analysisPlan.current?.phases[0]).toMatchObject({expectedTools: ['execute_sql'],
        expectedCalls: [{tool: 'fetch_artifact'}, {tool: 'invoke_skill', skillId: 'scrolling_analysis'}]});
      const blocked = await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed'});
      expect(blocked).toMatchObject({success: false, error: 'missing_phase_evidence',
        missingCalls: [{tool: 'fetch_artifact'}, {tool: 'invoke_skill', skillId: 'scrolling_analysis'}, {tool: 'execute_sql'}]});
    });

    it.each([
      {tool: 'invoke_skill'},
      {tool: 'fetch_artifact', skillId: 'scrolling_analysis'},
      {tool: 'lookup_strategy_detail'},
      {},
    ])('rejects invalid structured expectedTools without dropping their requirements: %j', async call => {
      const {tools, analysisPlan} = createTestServer();
      const result = await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Collect', goal: 'Read', expectedTools: [call]}],
        successCriteria: 'Resolve'});
      expect(result.success).toBe(false);
      expect(analysisPlan.current).toBeNull();
    });

    it('normalizes structured expectedTools during revision without weakening existing calls', async () => {
      const {tools, analysisPlan} = createTestServer();
      const phase = {id: 'p', name: 'Collect', goal: 'Read', expectedCalls: [{tool: 'invoke_skill', skillId: 'scrolling_analysis'}]};
      await callTool(tools, 'submit_plan', {phases: [phase], successCriteria: 'Resolve'});
      const {expectedCalls, ...rest} = phase;
      const revised = await callTool(tools, 'revise_plan', {reason: 'Retain obligation in compatible input shape',
        updatedPhases: [{...rest, expectedTools: expectedCalls}]});
      expect(revised.success).toBe(true);
      expect(analysisPlan.current?.phases[0].expectedCalls).toEqual(expectedCalls);
    });

    it('accepts JSON-string phases from OpenAI-compatible tool callers', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: JSON.stringify([
          { id: 'p1', name: 'Collect', goal: 'Get startup data', expectedTools: '["invoke_skill","fetch_artifact"]' },
        ]),
        successCriteria: 'Identify startup root cause',
        waivers: '[]',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases).toHaveLength(1);
      expect(analysisPlan.current?.phases[0].expectedTools).toEqual(['invoke_skill', 'fetch_artifact']);
    });

    it('exposes a canonical plan schema while preserving legacy handler parsing', async () => {
      const { tools, analysisPlan, toolDefinitions } = createTestServer();
      const toolDef = tools.get('submit_plan');
      const aliasedPhase = {
        phase_id: 1,
        title: 'Collect',
        objective: 'Get startup data',
        expected_tools: 'invoke_skill, fetch_artifact',
        expected_calls: 'invoke_skill:startup_analysis, fetch_artifact',
      };

      expect(toolDef?.schema?.phases?.safeParse(JSON.stringify([aliasedPhase])).success).toBe(false);
      expect(toolDef?.schema?.phases?.safeParse([aliasedPhase]).success).toBe(false);
      expect(toolDef?.schema?.phases?.safeParse(undefined).success).toBe(false);
      expect(toolDef?.schema?.successCriteria?.safeParse(undefined).success).toBe(false);
      expect(toolDef?.schema?.phase_list).toBeUndefined();
      expect(toolDef?.schema?.success_criteria).toBeUndefined();
      expect(toolDef?.schema?.phases?.safeParse([{
        id: 'p1',
        name: 'Fetch artifact',
        goal: 'Read rows',
        expectedCalls: [{tool: 'fetch_artifact', skillId: 'batch_frame_root_cause'}],
      }]).success).toBe(false);
      expect(toolDef?.schema?.phases?.safeParse([{
        id: 'p1',
        name: 'Run Skill',
        goal: 'Collect scrolling evidence',
        expectedCalls: [{tool: 'invoke_skill', skillId: 'scrolling_analysis'}],
      }]).success).toBe(true);
      const shared = toolDefinitions.find(definition => definition.name === 'submit_plan')?.shared;
      const jsonSchema = createJsonSchemaFromZodRawShape(shared?.inputSchema ?? {});
      expect(jsonSchema.required).toEqual(expect.arrayContaining(['phases', 'successCriteria']));
      const serializedSchema = JSON.stringify(jsonSchema);
      for (const hiddenAlias of [
        'phase_list', 'success_criteria', 'phase_id', 'phaseName', 'expected_calls',
        'toolName', 'tool_name', 'skill_id', 'skillName', 'skill_name',
      ]) {
        expect(serializedSchema).not.toContain(`"${hiddenAlias}"`);
      }

      const result = await callTool(tools, 'submit_plan', {
        phases: [aliasedPhase],
        success_criteria: 'Identify startup root cause',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.successCriteria).toBe('Identify startup root cause');
      expect(analysisPlan.current?.phases[0]).toMatchObject({
        id: '1',
        name: 'Collect',
        goal: 'Get startup data',
        expectedTools: ['invoke_skill', 'fetch_artifact'],
        expectedCalls: [
          { tool: 'invoke_skill', skillId: 'startup_analysis' },
          { tool: 'fetch_artifact' },
        ],
      });
    });

    it('accepts one canonical expected call when a serialized GLM plan also contains descriptive aliases', async () => {
      const {tools, analysisPlan} = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: JSON.stringify([{
          id: 'p1',
          name: '滑动概览',
          goal: '调用 scrolling_analysis 获取证据',
          expectedTools: ['invoke_skill'],
          expectedCalls: [{
            name: 'scrolling_analysis',
            skill: 'scrolling_analysis',
            skillId: 'scrolling_analysis',
            skillName: 'scrolling_analysis',
            skill_id: 'scrolling_analysis',
            skill_name: 'scrolling_analysis',
            tool: 'invoke_skill',
            toolName: 'invoke_skill',
            tool_name: 'invoke_skill',
          }],
        }]),
        successCriteria: '用最少工具完成证据边界说明',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases[0].expectedCalls).toEqual([
        {tool: 'invoke_skill', skillId: 'scrolling_analysis'},
      ]);
    });

    it('still rejects genuinely conflicting explicit tool aliases', async () => {
      const {tools, analysisPlan} = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: JSON.stringify([{
          id: 'p1',
          name: 'Collect evidence',
          goal: 'Use one unambiguous evidence tool',
          expectedCalls: [{
            tool: 'execute_sql',
            toolName: 'fetch_artifact',
            name: 'descriptive label',
          }],
        }]),
        successCriteria: 'Reject contradictory explicit tool identities',
      });

      expect(result.success).toBe(false);
      expect(result.invalidExpectedCalls).toEqual([
        'p1.expectedCalls[0] contains conflicting tool aliases: execute_sql, fetch_artifact',
      ]);
      expect(analysisPlan.current).toBeNull();
    });

    it('does not let a fallback name hide a non-scalar explicit tool', async () => {
      const {tools, analysisPlan} = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: JSON.stringify([{
          id: 'p1',
          name: 'Collect evidence',
          goal: 'Reject malformed canonical tool input',
          expectedCalls: [{tool: {invalid: true}, name: 'execute_sql'}],
        }]),
        successCriteria: 'Malformed canonical identities never fall through to a generic label',
      });

      expect(result.success).toBe(false);
      expect(result.invalidExpectedCalls).toEqual([
        'p1.expectedCalls[0] contains non-scalar tool alias "tool"',
      ]);
      expect(analysisPlan.current).toBeNull();
    });

    it('accepts compare_skill expectedCalls whose skillId is nested in params', async () => {
      const { tools, analysisPlan } = createTestServer({
        sceneType: 'startup',
        referenceTraceId: 'ref-trace-456',
      });

      const result = await callTool(tools, 'submit_plan', {
        phases: [
          {
            id: 'p1',
            name: 'startup_timing',
            goal: 'compare_skill startup_analysis 获取左右 Trace 的 TTID/TTFD',
            expectedTools: ['compare_skill'],
            expectedCalls: [{ tool: 'compare_skill', params: { skillId: 'startup_analysis' } }],
          },
          {
            id: 'p2',
            name: 'launch_type_verdict',
            goal: '基于 startup_analysis 判定启动类型',
            expectedTools: ['compare_skill'],
            expectedCalls: [{ tool: 'compare_skill', params: { skill_id: 'startup_analysis' } }],
          },
          {
            id: 'p3',
            name: 'phase_breakdown',
            goal: 'compare_skill startup_detail 分解左右 Trace 的启动阶段',
            expectedTools: ['compare_skill', 'fetch_artifact'],
            expectedCalls: [
              { tool: 'compare_skill', params: { skillId: 'startup_detail' } },
              { tool: 'fetch_artifact' },
            ],
          },
        ],
        successCriteria: 'Compare both startup traces with structured evidence',
      });

      expect(result.success).toBe(true);
      expect(result.unresolvedAspects).toBeUndefined();
      expect(analysisPlan.current?.phases[0].expectedCalls).toEqual([
        { tool: 'compare_skill', skillId: 'startup_analysis' },
      ]);
    });

    it('rejects informational expectations even when submitted via aliases and strings', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Detail lookup',
          goal: 'Read strategy detail only',
          expected_tools: 'lookup_strategy_detail',
          expected_calls: 'lookup_strategy_detail',
        }, {
          id: 'p2',
          name: 'Conclusion note',
          goal: 'Persist reasoning instead of collecting trace evidence',
          expected_tools: 'write_analysis_note',
          expected_calls: 'write_analysis_note',
        }],
        successCriteria: 'Informational tools must not count as evidence',
      });

      expect(result.success).toBe(false);
      expect(result.invalidExpectations).toEqual([
        'p1.expectedTools includes informational tool "lookup_strategy_detail"',
        'p1.expectedCalls includes informational tool "lookup_strategy_detail"',
        'p2.expectedTools includes informational tool "write_analysis_note"',
        'p2.expectedCalls includes informational tool "write_analysis_note"',
      ]);
      expect(analysisPlan.current).toBeNull();
    });

    it('rejects malformed expectedCalls instead of silently deleting them', async () => {
      const badCalls = [
        { skill_id: 'startup_analysis' },
        {},
        { tool: '' },
      ];

      for (const badCall of badCalls) {
        const { tools, analysisPlan } = createTestServer();
        const toolDef = tools.get('submit_plan');
        const phase = {
          id: 'p1',
          name: 'Collect',
          goal: 'Get startup data',
          expectedTools: ['invoke_skill'],
          expected_calls: [badCall],
        };

        expect(toolDef?.schema?.phases?.safeParse([phase]).success).toBe(false);

        const result = await callTool(tools, 'submit_plan', {
          phases: JSON.stringify([phase]),
          successCriteria: 'Malformed expectedCalls must be rejected',
        });

        expect(result.success).toBe(false);
        expect(result.action_required).toBe('submit_plan');
        expect(result.invalidExpectedCalls).toEqual([
          'p1.expectedCalls[0] must include a non-empty tool/toolName/tool_name/name',
        ]);
        expect(analysisPlan.current).toBeNull();
      }
    });

    it.each(['invoke_skill', 'compare_skill'])(
      'rejects a skill-scoped expectedCall without skillId: %s',
      async tool => {
        const {tools, analysisPlan} = createTestServer();
        const result = await callTool(tools, 'submit_plan', {
          phases: JSON.stringify([{
            id: 'p1',
            name: 'Collect Skill evidence',
            goal: 'Require an exact executable Skill',
            expectedCalls: [{tool}],
          }]),
          successCriteria: 'Skill-scoped plan calls always identify the Skill',
        });

        expect(result.success).toBe(false);
        expect(result.invalidExpectedCalls).toEqual([
          `p1.expectedCalls[0] requires a non-empty skillId for tool "${tool}"`,
        ]);
        expect(analysisPlan.current).toBeNull();
      },
    );

    it('rejects skill-scoped expectedCalls for tools that cannot report a skill identity', async () => {
      const invalidExpectedCalls = [
        'fetch_artifact(startup_detail)',
        { tool: 'fetch_artifact', skillId: 'startup_detail' },
        { tool: 'fetch_artifact', skillId: '', skill_id: 'startup_detail' },
        { tool: 'fetch_artifact', params: { skillId: null, skill_id: 'startup_detail' } },
        { tool: 'fetch_artifact', params: '{"skillId":"startup_detail"}' },
        { tool: 'fetch_artifact', arguments: '{skill_id:"startup_detail"}' },
      ];

      for (const expectedCall of invalidExpectedCalls) {
        const { tools, analysisPlan } = createTestServer();
        const result = await callTool(tools, 'submit_plan', {
          phases: [{
            id: 'p1',
            name: 'Collect startup detail',
            goal: 'Fetch startup detail artifacts',
            expectedCalls: [expectedCall],
          }],
          successCriteria: 'Use only satisfiable expected-call constraints',
        });

        expect(result.success).toBe(false);
        expect(result.action_required).toBe('submit_plan');
        expect(result.invalidExpectedCalls).toEqual([
          'p1.expectedCalls[0] cannot scope tool "fetch_artifact" by skillId; only invoke_skill and compare_skill support skill-scoped expectedCalls',
        ]);
        expect(analysisPlan.current).toBeNull();
      }
    });

    it('rejects core-tool aliases as compare_skill identities', async () => {
      for (const expectedCall of [
        'compare_skill(fetch_artifact)',
        { tool: 'compare_skill', skillId: 'fetch_artifact' },
      ]) {
        const { tools, analysisPlan } = createTestServer();
        const result = await callTool(tools, 'submit_plan', {
          phases: [{
            id: 'p1',
            name: 'Compare startup details',
            goal: 'Compare startup detail artifacts',
            expectedCalls: [expectedCall],
          }],
          successCriteria: 'Use a registered analysis skill for comparison',
        });

        expect(result.success).toBe(false);
        expect(result.action_required).toBe('submit_plan');
        expect(result.invalidExpectedCalls).toEqual([
          'p1.expectedCalls[0] cannot use core tool "fetch_artifact" as compare_skill skillId; compare_skill requires a registered analysis skill',
        ]);
        expect(analysisPlan.current).toBeNull();
      }
    });

    it('rejects expectedCalls that reference an unavailable analysis skill', async () => {
      const {tools, analysisPlan} = createTestServer();
      (skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>)
        .mockImplementationOnce(() => undefined);

      const result = await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'SurfaceFlinger display pipeline',
          goal: 'Inspect the display pipeline',
          expectedTools: ['invoke_skill'],
          expectedCalls: [{tool: 'invoke_skill', skillId: 'surfaceflinger_display_pipeline'}],
        }],
        successCriteria: 'Only executable registered skills can become plan requirements',
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('submit_plan');
      expect(result.unavailableExpectedSkills).toEqual([
        'p1.expectedCalls[0] references unavailable analysis skill "surfaceflinger_display_pipeline"',
      ]);
      expect(analysisPlan.current).toBeNull();
    });

    it('applies the same unavailable-skill check to structured expectedTools', async () => {
      const {tools, analysisPlan} = createTestServer();
      (skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>).mockImplementationOnce(() => undefined);
      const result = await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Collect', goal: 'Read',
        expectedTools: [{tool: 'invoke_skill', skillId: 'surfaceflinger_display_pipeline'}]}], successCriteria: 'Resolve'});
      expect(result.success).toBe(false);
      expect(result.unavailableExpectedSkills).toEqual([
        'p.expectedCalls[0] references unavailable analysis skill "surfaceflinger_display_pipeline"']);
      expect(analysisPlan.current).toBeNull();
    });

    it('suggests exact registered Skill IDs for an invented expected Skill', async () => {
      const getSkillMock = skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>;
      const getAllSkillsMock = skillRegistry.getAllSkills as jest.MockedFunction<typeof skillRegistry.getAllSkills>;
      getSkillMock.mockImplementation((name: string) => name === 'webview_rendering_analysis'
        ? undefined
        : ({type: 'atomic', name, identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''}} as any));
      getAllSkillsMock.mockImplementation(() => [
        {name: 'webview_drawfunctor_jank_chain', type: 'composite'} as any,
        {name: 'webview_v8_analysis', type: 'atomic'} as any,
        {name: 'scrolling_analysis', type: 'composite'} as any,
        {name: 'rendering_pipeline_detection', type: 'pipeline_definition'} as any,
      ]);
      try {
        const {tools, analysisPlan} = createTestServer();
        const result = await callTool(tools, 'submit_plan', {
          phases: [{
            id: 'p1',
            name: 'WebView producer evidence',
            goal: 'Inspect WebView rendering evidence',
            expectedCalls: [{tool: 'invoke_skill', skillId: 'webview_rendering_analysis'}],
          }],
          successCriteria: 'Use a registered executable WebView Skill',
        });

        expect(result.success).toBe(false);
        expect(result.suggestedSkillIds).toEqual([
          'webview_drawfunctor_jank_chain',
          'webview_v8_analysis',
        ]);
        expect(result.hint).toContain('Call list_skills only if none matches');
        expect(analysisPlan.current).toBeNull();
      } finally {
        getSkillMock.mockImplementation((name: string) => ({
          type: 'atomic',
          name,
          identity: {policy: 'verify_if_present', scope: 'process'}, meta: {display_name: name, description: ''},
          ...(name === 'blocking_chain_analysis' ? {
            inputs: [
              {name: 'process_name', type: 'string', required: true},
              {name: 'start_ts', type: 'timestamp', required: true},
              {name: 'end_ts', type: 'timestamp', required: true},
            ],
          } : {}),
        } as any));
        getAllSkillsMock.mockImplementation(() => [
          {name: 'scrolling_analysis', type: 'composite', description: 'Scrolling analysis'} as any,
          {name: 'cpu_analysis', type: 'atomic', description: 'CPU analysis'} as any,
        ]);
      }
    });

    it('rejects unavailable MCP tools in expectedTools and unscoped expectedCalls', async () => {
      for (const phaseRequirement of [
        {expectedTools: ['surfaceflinger_display_pipeline']},
        {expectedCalls: [{tool: 'surfaceflinger_display_pipeline'}]},
        {expectedCalls: ['surfaceflinger_display_pipeline()']},
      ]) {
        const {tools, analysisPlan} = createTestServer();
        const result = await callTool(tools, 'submit_plan', {
          phases: [{
            id: 'p1',
            name: 'SurfaceFlinger display pipeline',
            goal: 'Inspect the display pipeline',
            ...phaseRequirement,
          }],
          successCriteria: 'Only available MCP tools can become plan requirements',
        });

        expect(result.success).toBe(false);
        expect(result.action_required).toBe('submit_plan');
        expect(result.unavailableExpectedSkills).toEqual([
          expect.stringContaining('references unavailable MCP tool "surfaceflinger_display_pipeline"'),
        ]);
        expect(analysisPlan.current).toBeNull();
      }
    });

    it('rejects metadata-only registry entries as executable expectedCalls', async () => {
      const {tools, analysisPlan} = createTestServer();
      (skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>)
        .mockImplementationOnce(() => ({
          name: 'rendering_pipeline_detection',
          type: 'pipeline_definition',
        } as any));

      const result = await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Rendering pipeline metadata',
          goal: 'Inspect the pipeline definition',
          expectedTools: ['invoke_skill'],
          expectedCalls: [{tool: 'invoke_skill', skillId: 'rendering_pipeline_detection'}],
        }],
        successCriteria: 'Metadata entries cannot become executable requirements',
      });

      expect(result.success).toBe(false);
      expect(result.unavailableExpectedSkills).toEqual([
        'p1.expectedCalls[0] references non-executable metadata skill "rendering_pipeline_detection"',
      ]);
      expect(analysisPlan.current).toBeNull();
    });

    it('fails an ad-hoc unavailable invoke_skill before starting the executor', async () => {
      const {tools, mockSkillExecutor} = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Explore an unexpected branch',
          goal: 'Use a registered analysis skill if the trace reveals one',
          expectedTools: ['invoke_skill'],
        }],
        successCriteria: 'Unknown skills never reach execution',
      });
      (skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>)
        .mockImplementationOnce(() => undefined);

      const result = await callTool(tools, 'invoke_skill', {
        skillId: 'surfaceflinger_display_pipeline',
        params: {},
      });

      expect(result).toMatchObject({
        success: false,
        unavailable: true,
        skillId: 'surfaceflinger_display_pipeline',
      });
      expect(mockSkillExecutor.execute).not.toHaveBeenCalled();
    });

    it('rejects an unparseable serialized nested skill scope', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Collect startup detail',
          goal: 'Fetch startup detail artifacts',
          expectedCalls: [{
            tool: 'fetch_artifact',
            params: '{"skillId":"startup_detail"',
          }],
        }],
        successCriteria: 'Do not silently weaken malformed nested constraints',
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('submit_plan');
      expect(result.invalidExpectedCalls).toEqual([
        'p1.expectedCalls[0] nested params contains a skill scope but is not a valid object',
      ]);
      expect(analysisPlan.current).toBeNull();
    });

    it('does not let an empty camelCase phase alias mask snake_case expectedCalls', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Collect startup detail',
          goal: 'Fetch startup detail artifacts',
          expectedCalls: null,
          expected_calls: [{ tool: 'fetch_artifact', skillId: 'startup_detail' }],
        }],
        successCriteria: 'Reject the effective snake_case constraint',
      });

      expect(result.success).toBe(false);
      expect(result.invalidExpectedCalls).toEqual([
        'p1.expectedCalls[0] cannot scope tool "fetch_artifact" by skillId; only invoke_skill and compare_skill support skill-scoped expectedCalls',
      ]);
      expect(analysisPlan.current).toBeNull();
    });

    it('rejects conflicting expected-call aliases while accepting equivalent duplicates', async () => {
      const conflict = createTestServer();
      const rejected = await callTool(conflict.tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Collect',
          goal: 'Collect evidence',
          expectedCalls: [{ tool: 'execute_sql' }],
          expected_calls: [{ tool: 'fetch_artifact' }],
        }],
        successCriteria: 'Reject ambiguous evidence requirements',
      });

      expect(rejected.success).toBe(false);
      expect(rejected.invalidExpectedCalls).toEqual([
        'p1.expectedCalls and expected_calls must not contain conflicting values',
      ]);
      expect(conflict.analysisPlan.current).toBeNull();

      const duplicate = createTestServer();
      const accepted = await callTool(duplicate.tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Analyze startup',
          goal: 'Collect startup evidence',
          expectedCalls: [{
            tool: 'invoke_skill',
            skillId: 'startup_analysis',
            params: { skill_id: 'startup_analysis' },
          }, { tool: 'fetch_artifact' }],
          expected_calls: 'fetch_artifact, invoke_skill(startup_analysis)',
        }],
        successCriteria: 'Equivalent aliases describe one requirement',
      });

      expect(accepted.success).toBe(true);
      expect(duplicate.analysisPlan.current?.phases[0].expectedCalls).toEqual([
        { tool: 'invoke_skill', skillId: 'startup_analysis' },
        { tool: 'fetch_artifact' },
      ]);
    });

    it('rejects conflicting skill aliases within an expectedCall', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Analyze startup',
          goal: 'Collect startup evidence',
          expectedCalls: [{
            tool: 'invoke_skill',
            skillId: 'startup_analysis',
            params: { skill_id: 'startup_detail' },
          }],
        }],
        successCriteria: 'Reject ambiguous skill requirements',
      });

      expect(result.success).toBe(false);
      expect(result.invalidExpectedCalls).toEqual([
        'p1.expectedCalls[0] contains conflicting skill aliases: startup_analysis, startup_detail',
      ]);
      expect(analysisPlan.current).toBeNull();
    });

    it('rejects non-scalar skill aliases and non-object nested params', async () => {
      const invalidCalls = [
        {
          call: { tool: 'fetch_artifact', skillId: { bad: true } },
          error: 'p1.expectedCalls[0] contains non-scalar skill alias "skillId"',
        },
        {
          call: { tool: 'fetch_artifact', params: { skill_id: ['startup_detail'] } },
          error: 'p1.expectedCalls[0] contains non-scalar nested skill alias "skill_id"',
        },
        {
          call: { tool: 'fetch_artifact', params: [{ skillId: 'startup_detail' }] },
          error: 'p1.expectedCalls[0] nested params must be an object or serialized object',
        },
        {
          call: { tool: 'compare_skill', params: 'startup_analysis' },
          error: 'p1.expectedCalls[0] nested params must be an object or serialized object',
        },
      ];

      for (const { call, error } of invalidCalls) {
        const { tools, analysisPlan } = createTestServer();
        const result = await callTool(tools, 'submit_plan', {
          phases: [{
            id: 'p1',
            name: 'Collect startup detail',
            goal: 'Fetch startup detail artifacts',
            expectedCalls: [call],
          }],
          successCriteria: 'Do not silently weaken non-scalar constraints',
        });

        expect(result.success).toBe(false);
        expect(result.invalidExpectedCalls).toEqual([error]);
        expect(analysisPlan.current).toBeNull();
      }
    });

    it('treats null-like waiver strings as empty waivers from OpenAI-compatible callers', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Collect', goal: 'Get startup data', expectedTools: ['invoke_skill'] },
        ],
        successCriteria: 'Identify startup root cause',
        waivers: 'null',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases).toHaveLength(1);
      expect(analysisPlan.current?.waivers).toBeUndefined();
    });

    it('accepts JSON-ish string phases with unquoted object keys from tool callers', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: '[{"id":"p1", name:"Collect", goal:"Get startup data", expectedTools:["invoke_skill"]}]',
        successCriteria: 'Tolerate common SDK argument serialization drift',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases).toHaveLength(1);
      expect(analysisPlan.current?.phases[0].name).toBe('Collect');
    });

    it('accepts JSON-ish string phases with missing opening quotes on object keys', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: '[{"id":"p1", name":"Collect", goal":"Get startup data", expectedTools":["invoke_skill"]}]',
        successCriteria: 'Tolerate half-quoted tool argument keys',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases).toHaveLength(1);
      expect(analysisPlan.current?.phases[0].expectedTools).toEqual(['invoke_skill']);
    });

    it('accepts JSON-ish string phases with a trailing comma after the array', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: '[{"id":"p1", name":"Collect", goal":"Get frame data", expectedTools":["invoke_skill"]}],',
        successCriteria: 'Tolerate trailing comma from streamed tool arguments',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases).toHaveLength(1);
      expect(analysisPlan.current?.phases[0].name).toBe('Collect');
    });

    it('normalizes core tools that OpenAI-compatible callers put under invoke_skill expectedCalls', async () => {
      const coreTools = [
        'detect_architecture',
        'execute_sql',
        'execute_sql_on',
        'fetch_artifact',
        'lookup_sql_schema',
        'lookup_knowledge',
        'submit_hypothesis',
        'resolve_hypothesis',
        'flag_uncertainty',
      ];
      const { tools, analysisPlan } = createTestServer({referenceTraceId: 'ref-trace-456'});
      const result = await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: '核心工具证据收集',
          goal: '保留兼容调用者提交的核心工具约束',
          expectedTools: coreTools,
          expectedCalls: coreTools.map(skillId => ({ tool: 'invoke_skill', skillId })),
        }],
        successCriteria: 'Core tool expectedCalls should match the actual core tool',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases[0].expectedCalls).toEqual(
        coreTools.map(tool => ({ tool })),
      );
    });

    it('rejects informational tools in submitted expected calls', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: 'Detail lookup',
          goal: 'Read strategy detail only',
          expectedTools: ['lookup_strategy_detail'],
          expectedCalls: [{ tool: 'lookup_strategy_detail' }],
        }],
        successCriteria: 'Informational tools must not count as evidence',
      });

      expect(result.success).toBe(false);
      expect(result.invalidExpectations).toEqual([
        'p1.expectedTools includes informational tool "lookup_strategy_detail"',
        'p1.expectedCalls includes informational tool "lookup_strategy_detail"',
      ]);
      expect(result.action_required).toBe('submit_plan');
      expect(analysisPlan.current).toBeNull();
    });

    it('preserves submitted phase order independently of phase names', async () => {
      const { tools, analysisPlan } = createTestServer();
      const result = await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: '启动概览', goal: '获取启动事件', expectedTools: ['invoke_skill'] },
          { id: 'p2', name: '综合结论', goal: '输出最终报告', expectedTools: [] },
          { id: 'p3', name: 'WebView专项分析', goal: '继续验证 WebView slice', expectedTools: ['execute_sql'] },
        ],
        successCriteria: 'Conclusion should be last',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases.map(p => p.id)).toEqual(['p1', 'p2', 'p3']);
    });
  });

  describe('update_plan_phase', () => {
    it('accepts phaseStatus as an alias and emits the canonical status', async () => {
      const {tools, analysisPlan, emittedUpdates} = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          {id: 'p1', name: 'Conclusion', goal: 'Deliver the final answer', expectedTools: []},
        ],
        successCriteria: 'Identify jank root cause',
      });
      expect(tools.get('update_plan_phase')?.schema?.phaseStatus?.safeParse('completed').success)
        .toBe(true);

      const result = await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        phaseStatus: 'completed',
        summary: '已完成证据收集，获得 5 条可复核的帧数据记录。',
      });

      expect(result.success).toBe(true);
      expect(result.allPhasesComplete).toBe(true);
      expect(analysisPlan.current?.phases[0].status).toBe('completed');
      expect(emittedUpdates.find((u: any) => u.type === 'plan_phase_updated')?.content.status)
        .toBe('completed');
    });

    it('rejects completing a mixed verification phase before any generic expected tool is executed', async () => {
      const {tools, analysisPlan, emittedUpdates} = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: '补充验证与结论',
          goal: '交叉验证关键发现，补充缺失证据，输出综合分析结论',
          expectedTools: ['execute_sql', 'fetch_artifact', 'lookup_knowledge'],
        }],
        successCriteria: '完成补充验证后才输出结论',
      });
      await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        status: 'in_progress',
      });

      const result = await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        status: 'completed',
        summary: '综合结论已整理完成，准备直接输出最终报告。',
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('run_expected_tools_before_completing_phase');
      expect(result.expectedTools).toEqual([
        'execute_sql',
        'fetch_artifact',
        'lookup_knowledge',
      ]);
      expect(analysisPlan.current?.phases[0].status).toBe('in_progress');
      expect(emittedUpdates.filter((update: any) =>
        update.type === 'plan_phase_updated' && update.content.status === 'completed',
      )).toHaveLength(0);
    });

    it('applies the existing evidence gate when completion uses phaseStatus', async () => {
      const {tools, analysisPlan} = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: '滑动概览',
          goal: '获取帧统计',
          expectedTools: ['invoke_skill'],
          expectedCalls: [{tool: 'invoke_skill', skillId: 'scrolling_analysis'}],
        }],
        successCriteria: 'Done',
      });

      const result = await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        phaseStatus: 'completed',
        summary: '已完成概览阶段，准备输出后续结论和优化建议。',
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('run_expected_calls_before_completing_phase');
      expect(analysisPlan.current?.phases[0].status).toBe('pending');
    });

    it('accepts equivalent status aliases after canonicalization', async () => {
      const {tools, analysisPlan} = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          {id: 'p1', name: 'Collect', goal: 'Get frame data', expectedTools: ['execute_sql']},
        ],
        successCriteria: 'Identify jank root cause',
      });

      const result = await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        status: 'active',
        phaseStatus: 'in_progress',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases[0].status).toBe('in_progress');
    });

    it('rejects conflicting status aliases without mutating the plan', async () => {
      const {tools, analysisPlan, emittedUpdates} = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          {id: 'p1', name: 'Collect', goal: 'Get frame data', expectedTools: ['execute_sql']},
        ],
        successCriteria: 'Identify jank root cause',
      });

      const result = await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        status: 'completed',
        phaseStatus: 'skipped',
        summary: '这段摘要足够长，但两个状态字段互相冲突。',
      });

      expect(result.success).toBe(false);
      expect(analysisPlan.current?.phases[0].status).toBe('pending');
      expect(emittedUpdates.some((u: any) => u.type === 'plan_phase_updated')).toBe(false);
    });

    it('rejects missing or invalid status aliases without mutating the plan', async () => {
      for (const params of [
        {phaseId: 'p1'},
        {phaseId: 'p1', phaseStatus: 'done'},
      ]) {
        const {tools, analysisPlan, emittedUpdates} = createTestServer();
        await callTool(tools, 'submit_plan', {
          phases: [
            {id: 'p1', name: 'Collect', goal: 'Get frame data', expectedTools: ['execute_sql']},
          ],
          successCriteria: 'Identify jank root cause',
        });

        const result = await callTool(tools, 'update_plan_phase', params);

        expect(result.success).toBe(false);
        expect(analysisPlan.current?.phases[0].status).toBe('pending');
        expect(emittedUpdates.some((u: any) => u.type === 'plan_phase_updated')).toBe(false);
      }
    });

    it('accepts active as an alias for in_progress', async () => {
      const { tools, analysisPlan } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Collect', goal: 'Get frame data', expectedTools: ['execute_sql'] },
        ],
        successCriteria: 'Identify jank root cause',
      });

      const toolDef = tools.get('update_plan_phase');
      expect(toolDef?.schema?.status?.safeParse('active').success).toBe(true);

      const result = await callTool(tools, 'update_plan_phase', { phaseId: 'p1', status: 'active' });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases[0].status).toBe('in_progress');
    });

    it('rejects completing a phase before declared expectedCalls are executed', async () => {
      const { tools } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: '滑动概览',
          goal: '获取帧统计',
          expectedTools: ['invoke_skill'],
          expectedCalls: [{ tool: 'invoke_skill', skillId: 'scrolling_analysis' }],
        }],
        successCriteria: 'Done',
      });

      const result = await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        status: 'completed',
        summary: '已完成概览阶段，准备输出后续结论和优化建议。',
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('run_expected_calls_before_completing_phase');
      expect(result.missingExpectedCalls).toEqual([{ tool: 'invoke_skill', skillId: 'scrolling_analysis' }]);
      expect(result.missingCalls).toEqual(result.missingExpectedCalls);
    });

    it('names all generic and structured requirements and excludes successful evidence from the missing calls', async () => {
      const {tools, analysisPlan} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Collect', goal: 'Collect',
        expectedTools: ['invoke_skill', 'execute_sql', 'fetch_artifact'],
        expectedCalls: [{tool: 'invoke_skill', skillId: 'scrolling_analysis'}]}], successCriteria: 'Resolve'});
      analysisPlan.current!.toolCallLog.push({toolName: 'fetch_artifact', timestamp: 1, success: true, matchedPhaseId: 'p'});
      const result = await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed'});
      expect(result).toMatchObject({success: false, error: 'missing_phase_evidence',
        missingCalls: [{tool: 'invoke_skill', skillId: 'scrolling_analysis'}, {tool: 'execute_sql'}]});
      expect(analysisPlan.current!.phases[0].status).toBe('pending');
    });

    it('lists only successful evidence calls from this phase without substituting them for missing obligations', async () => {
      const {tools, analysisPlan} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Collect', goal: 'Read',
        expectedCalls: [{tool: 'invoke_skill', skillId: 'scrolling_analysis'}]}], successCriteria: 'Resolve'});
      analysisPlan.current!.toolCallLog.push(
        {toolName: 'execute_sql', toolCallId: 'ok', timestamp: 1, success: true, matchedPhaseId: 'p', inputSummary: 'PRIVATE_SQL'},
        {toolName: 'execute_sql', toolCallId: 'failed', timestamp: 2, success: false, matchedPhaseId: 'p'},
        {toolName: 'execute_sql', toolCallId: 'unknown', timestamp: 3, matchedPhaseId: 'p'},
        {toolName: 'execute_sql', toolCallId: 'other', timestamp: 4, success: true, matchedPhaseId: 'other'},
        {toolName: 'lookup_strategy_detail', toolCallId: 'info', timestamp: 5, success: true, matchedPhaseId: 'p'},
      );
      for (let attempt = 0; attempt < 2; attempt++) {
        const blocked = await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed'});
        expect(blocked).toMatchObject({success: false, error: 'missing_phase_evidence',
          missingCalls: [{tool: 'invoke_skill', skillId: 'scrolling_analysis'}],
          successfulPhaseCalls: [{tool: 'execute_sql', toolCallId: 'ok'}],
          failedPhaseCalls: [{tool: 'execute_sql', toolCallId: 'failed'}]});
        expect(JSON.stringify(blocked)).not.toContain('PRIVATE_SQL');
        expect(analysisPlan.current?.phases[0].status).toBe('pending');
      }
      analysisPlan.current!.toolCallLog.push({toolName: 'invoke_skill', skillId: 'scrolling_analysis',
        toolCallId: 'required', timestamp: 6, success: true, matchedPhaseId: 'p'});
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed'})).success).toBe(true);
    });

    it.each(['not_applicable', 'evidence_unavailable', 'deferred'] as const)('records %s skips without manufacturing success', async kind => {
      const {tools, analysisPlan} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Final conclusion', goal: 'Read', expectedTools: ['execute_sql']}], successCriteria: 'Resolve'});
      const skipped = await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'skipped', skipDisposition: {kind}});
      expect(skipped.success).toBe(true);
      expect(skipped.unresolvedExpectations).toEqual([expect.objectContaining({phaseId: 'p', missingExpectedTools: ['execute_sql'], disposition: {kind}})]);
      expect(analysisPlan.current?.toolCallLog).toEqual([]);
      expect(analysisPlan.current?.phases[0].expectedTools).toEqual(['execute_sql']);
    });

    it('requires a typed disposition regardless of the summary wording and validates supplied failure IDs', async () => {
      const {tools, analysisPlan} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Read', goal: 'Read', expectedTools: ['execute_sql']}], successCriteria: 'Resolve'});
      for (const summary of ['not applicable', 'trace unavailable', '条件未触发', 'x'.repeat(2000)]) {
        expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'skipped', summary})).success).toBe(false);
      }
      const args = {phaseId: 'p', status: 'skipped', skipDisposition: {kind: 'evidence_unavailable', failureToolCallIds: ['receipt']}};
      expect((await callTool(tools, 'update_plan_phase', args)).success).toBe(false);
      analysisPlan.current?.toolCallLog.push({toolName: 'execute_sql', toolCallId: 'receipt', timestamp: 1, success: false, matchedPhaseId: 'p'});
      expect((await callTool(tools, 'update_plan_phase', args)).success).toBe(true);
      expect(analysisPlan.current?.toolCallLog[0].success).toBe(false);
    });

    it('closes pure reasoning phases without artificial SQL or automatic strategy instructions', async () => {
      const {tools, analysisPlan} = createTestServer({sceneType: 'scrolling'});
      const submitted = await callTool(tools, 'submit_plan', {phases: [
        {id: 'reason', name: 'Any phase', goal: 'Reason', expectedTools: []},
        {id: 'next', name: 'root cause', goal: 'Continue', expectedTools: []},
      ], successCriteria: 'Resolve'});
      expect(submitted.first_phase_detail).toBeUndefined();
      const completed = await callTool(tools, 'update_plan_phase', {phaseId: 'reason', status: 'completed'});
      expect(completed.success).toBe(true);
      expect(completed.allPhasesComplete).toBe(false);
      expect(completed.next_phase_reminder).toBeUndefined();
      expect(completed.next_phase_detail).toBeUndefined();
      expect(analysisPlan.current?.toolCallLog).toEqual([]);
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'next', status: 'completed', summary: ''})).allPhasesComplete).toBe(true);
    });

    it('auto-closes only superseded phases with their own successful receipts', async () => {
      const {tools, analysisPlan} = createTestServer();
      await callTool(tools, 'submit_plan', {phases: [
        {id: 'a', name: 'Collect', goal: 'Read', expectedTools: ['execute_sql']},
        {id: 'b', name: 'Other', goal: 'Read more', expectedTools: ['fetch_artifact']},
      ], successCriteria: 'Resolve'});
      await callTool(tools, 'update_plan_phase', {phaseId: 'a', status: 'in_progress'});
      await callTool(tools, 'update_plan_phase', {phaseId: 'b', status: 'in_progress'});
      expect(analysisPlan.current?.phases[0].status).toBe('pending');
      recordPlanOrPrePlanToolCall(analysisPlan, {toolName: 'execute_sql', toolCallId: 'late', resultFacts: {success: true, planPhaseId: 'a'}});
      expect(analysisPlan.current?.phases[0].status).toBe('completed');
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'b', status: 'completed'})).success).toBe(false);
    });
  });

  describe('hypothesis lifecycle (P0-G4)', () => {
    it('should submit a hypothesis', async () => {
      const { tools, hypotheses } = createTestServer();
      const result = await callTool(tools, 'submit_hypothesis', {
        statement: 'RenderThread blocked by Binder call',
        reasoning: 'Observed 50ms gap in frame rendering',
      });
      expect(result.success || result.id).toBeTruthy();
      expect(hypotheses).toHaveLength(1);
      expect(hypotheses[0].status).toBe('formed');
      expect(hypotheses[0].statement).toBe('RenderThread blocked by Binder call');
    });

    it('accepts title/reasoning/id aliases when submitting a hypothesis', async () => {
      const { tools, hypotheses, toolDefinitions } = createTestServer();
      const toolDef = tools.get('submit_hypothesis');
      expect(toolDef?.schema?.statement?.safeParse(undefined).success).toBe(false);
      expect(toolDef?.schema?.title).toBeUndefined();
      expect(toolDef?.schema?.reasoning).toBeUndefined();
      const shared = toolDefinitions.find(definition => definition.name === 'submit_hypothesis')?.shared;
      const jsonSchema = createJsonSchemaFromZodRawShape(shared?.inputSchema ?? {});
      expect(jsonSchema.required).toEqual(expect.arrayContaining(['statement']));
      expect(JSON.stringify(jsonSchema)).not.toMatch(/"(?:title|reasoning)"/);

      const result = await callTool(tools, 'submit_hypothesis', {
        id: 'h7',
        title: 'Main-thread synthetic workload causes jank',
        reasoning: 'Every bad frame contains CustomScroll_longFrameLoad',
      });

      expect(result.success).toBe(true);
      expect(result.hypothesisId).toBe('h7');
      expect(hypotheses).toHaveLength(1);
      expect(hypotheses[0]).toMatchObject({
        id: 'h7',
        statement: 'Main-thread synthetic workload causes jank',
        basis: 'Every bad frame contains CustomScroll_longFrameLoad',
        status: 'formed',
      });

      await callTool(tools, 'submit_hypothesis', { statement: 'Follow-up hypothesis' });
      expect(hypotheses[1].id).toBe('h8');
    });

    it('prefers canonical hypothesis fields over distinct legacy fallbacks', async () => {
      const {tools, hypotheses} = createTestServer();
      const result = await callTool(tools, 'submit_hypothesis', {
        id: 'h1',
        statement: 'Measure/layout causes the long frame',
        title: 'Animation causes the long frame',
        basis: 'Frame overview',
        reasoning: 'Animation drill-down',
      });

      expect(result.success).toBe(true);
      expect(hypotheses).toEqual([expect.objectContaining({
        id: 'h1',
        statement: 'Measure/layout causes the long frame',
        basis: 'Frame overview',
        status: 'formed',
      })]);
    });

    it('rejects conflicting resolution aliases instead of mutating the hypothesis', async () => {
      const {tools, hypotheses} = createTestServer();
      await callTool(tools, 'submit_hypothesis', {
        id: 'h1',
        statement: 'Measure/layout causes the long frame',
      });
      const conflictingId = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        id: 'h2',
        status: 'rejected',
        evidence: 'Animation dominates the frame.',
      });
      expect(conflictingId).toMatchObject({
        success: false,
        action_required: 'retry_resolve_hypothesis_with_matching_aliases',
      });
      const conflictingStatus = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        status: 'confirmed',
        verdict: 'rejected',
        evidence: 'Animation dominates the frame.',
      });
      expect(conflictingStatus).toMatchObject({
        success: false,
        action_required: 'retry_resolve_hypothesis_with_matching_aliases',
      });
      expect(hypotheses[0].status).toBe('formed');
    });

    it('keeps a caller-provided hypothesis ID bound to its original statement', async () => {
      const {tools, hypotheses} = createTestServer();
      await callTool(tools, 'submit_hypothesis', {
        id: 'h1',
        statement: 'View measure/layout traversal causes the long frame',
        basis: 'Initial frame overview',
      });

      const reused = await callTool(tools, 'submit_hypothesis', {
        id: 'h1',
        statement: 'View measure/layout traversal causes the long frame',
        basis: 'A retry must not rewrite the original ledger entry',
      });
      expect(reused).toMatchObject({
        success: true,
        reused: true,
        hypothesisId: 'h1',
        statement: 'View measure/layout traversal causes the long frame',
      });
      expect(hypotheses[0]).toMatchObject({
        statement: 'View measure/layout traversal causes the long frame',
        basis: 'Initial frame overview',
        status: 'formed',
      });

      const conflicting = await callTool(tools, 'submit_hypothesis', {
        id: 'h1',
        statement: 'Animation callback work causes the long frame',
      });
      expect(conflicting).toMatchObject({
        success: false,
        hypothesisId: 'h1',
        statement: 'View measure/layout traversal causes the long frame',
        action_required: 'submit_new_hypothesis_id_for_replacement_statement',
      });
      expect(hypotheses).toHaveLength(1);
      expect(hypotheses[0].statement).toBe('View measure/layout traversal causes the long frame');
    });

    it('should resolve a hypothesis as confirmed', async () => {
      const { tools, hypotheses } = createTestServer();
      await callTool(tools, 'submit_hypothesis', { statement: 'Test hypothesis' });
      const hId = hypotheses[0].id;

      const result = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: hId,
        status: 'confirmed',
        evidence: 'Binder latency confirmed at 45ms',
      });
      expect(result.success).toBe(true);
      expect(result.statement).toBe('Test hypothesis');
      expect(hypotheses[0].status).toBe('confirmed');
    });

    it('resolves a scrolling hypothesis by its explicit verdict; its wording never decides it', async () => {
      const {tools, hypotheses} = createTestServer({sceneType: 'scrolling'});
      await callTool(tools, 'submit_hypothesis', {id: 'h1', statement: '49 帧 App Deadline Missed 是本 trace 唯一的真实用户可感知掉帧'});

      const result = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        status: 'confirmed',
        evidence: 'FrameTimeline summary and representative frame evidence',
      });

      // The answer's evidence boundary is the strategy's and the finalizer's semantic review's.
      expect(result.success).toBe(true);
      expect(hypotheses[0].status).toBe('confirmed');
    });

    it.each([
      '孤立 Prediction Error 通常不代表用户可感知的 App 卡顿，连续呈现间隔异常仍需单独报告',
      '“Prediction Error 是统计假象”这种说法不成立，连续呈现间隔异常仍需单独报告',
    ])('allows a bounded or corrected Prediction Error hypothesis to be confirmed: %s', async statement => {
      const {tools, hypotheses} = createTestServer({sceneType: 'scrolling'});
      await callTool(tools, 'submit_hypothesis', {id: 'h1', statement});

      const result = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        status: 'confirmed',
        evidence: 'The isolated frame has Valid Prediction and no present gap',
      });

      expect(result.success).toBe(true);
      expect(hypotheses[0].status).toBe('confirmed');
    });

    it('accepts verdict as an alias for status when resolving a hypothesis', async () => {
      const { tools, hypotheses } = createTestServer();
      await callTool(tools, 'submit_hypothesis', { id: 'h1', title: 'Shader compile blocks frame' });
      const toolDef = tools.get('resolve_hypothesis');
      expect(toolDef?.schema?.verdict?.safeParse('confirmed').success).toBe(true);

      const result = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        verdict: 'confirmed',
        evidence: 'makePipeline lasted 12.89ms and main thread waited in postAndWait',
      });

      expect(result.success).toBe(true);
      expect(hypotheses[0].status).toBe('confirmed');
    });

    it('should resolve a hypothesis as rejected', async () => {
      const { tools, hypotheses } = createTestServer();
      await callTool(tools, 'submit_hypothesis', { statement: 'Memory pressure' });
      const hId = hypotheses[0].id;

      await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: hId,
        status: 'rejected',
        evidence: 'Memory usage normal at 200MB',
      });
      expect(hypotheses[0].status).toBe('rejected');
    });

    it('rejects a resolution for an unknown hypothesis ID', async () => {
      const { tools, hypotheses } = createTestServer();
      const result = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h3',
        status: 'confirmed',
        evidence: 'Startup phase evidence already confirms the root cause',
      });
      expect(result).toMatchObject({
        success: false,
        hypothesisId: 'h3',
        action_required: 'submit_hypothesis_before_resolving',
      });
      expect(hypotheses).toHaveLength(0);
    });

    it('rejects the original hypothesis before confirming a replacement cause', async () => {
      const {tools, hypotheses} = createTestServer();
      await callTool(tools, 'submit_hypothesis', {
        id: 'h1',
        statement: 'Choreographer#doFrame is slow because measure/layout traversal is excessive, not GPU or Binder blocking',
      });

      const rejected = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        status: 'rejected',
        evidence: 'Frame #2 animation=59.31ms while traversal=1.49ms and layout=0.55ms; the frame is animation-dominated, not measure/layout-dominated.',
      });
      expect(rejected).toMatchObject({
        success: true,
        hypothesisId: 'h1',
        statement: 'Choreographer#doFrame is slow because measure/layout traversal is excessive, not GPU or Binder blocking',
        status: 'rejected',
      });

      await callTool(tools, 'submit_hypothesis', {
        id: 'h2',
        statement: 'Animation callback work dominates the long frame',
        basis: 'Frame #2 animation=59.31ms',
      });
      const confirmed = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h2',
        status: 'confirmed',
        evidence: 'Animation occupies 59.31ms while traversal and layout together stay below 2.1ms.',
      });
      expect(confirmed).toMatchObject({
        success: true,
        hypothesisId: 'h2',
        statement: 'Animation callback work dominates the long frame',
        status: 'confirmed',
      });
      expect(hypotheses).toEqual(expect.arrayContaining([
        expect.objectContaining({id: 'h1', status: 'rejected'}),
        expect.objectContaining({id: 'h2', status: 'confirmed'}),
      ]));

    });

    it('supersedes a confirmed resolution when later evidence rejects it', async () => {
      const { tools, hypotheses } = createTestServer();
      await callTool(tools, 'submit_hypothesis', {
        id: 'h1',
        statement: 'Binder blocking delays the main thread',
      });
      await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        status: 'confirmed',
        evidence: 'Two binder slices over 30ms overlap the jank window',
      });

      const superseded = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        status: 'rejected',
        evidence: 'Re-check shows both binder slices end before the frame starts; waker chain points to scheduler delay',
      });

      expect(superseded).toMatchObject({
        success: true,
        hypothesisId: 'h1',
        status: 'rejected',
        superseded: true,
        priorStatus: 'confirmed',
        historyDepth: 1,
      });
      expect(hypotheses[0].status).toBe('rejected');
      expect(hypotheses[0].evidence).toBe(
        'Re-check shows both binder slices end before the frame starts; waker chain points to scheduler delay',
      );
      expect(hypotheses[0].history).toEqual([
        expect.objectContaining({
          status: 'confirmed',
          evidence: 'Two binder slices over 30ms overlap the jank window',
        }),
      ]);
    });

    it('appends every superseded resolution to history in call order', async () => {
      const { tools, hypotheses } = createTestServer();
      await callTool(tools, 'submit_hypothesis', {
        id: 'h1',
        statement: 'GPU frequency throttling causes the missed frames',
      });
      await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        status: 'confirmed',
        evidence: 'gpufreq drops before the first miss',
      });
      await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        status: 'rejected',
        evidence: 'gpufreq stays constant across the remaining misses',
      });
      const last = await callTool(tools, 'resolve_hypothesis', {
        hypothesisId: 'h1',
        status: 'confirmed',
        evidence: 'A later window shows the same misses only while gpufreq is throttled',
      });

      expect(last).toMatchObject({ success: true, status: 'confirmed', historyDepth: 2 });
      expect(hypotheses[0].status).toBe('confirmed');
      expect(hypotheses[0].history).toHaveLength(2);
      expect(hypotheses[0].history!.map(record => record.status)).toEqual(['confirmed', 'rejected']);
    });
  });

  describe('write_analysis_note', () => {
    it('should add a note', async () => {
      const { tools, analysisNotes } = createTestServer();
      const result = await callTool(tools, 'write_analysis_note', {
        section: 'finding',
        content: 'RenderThread is consistently blocked for >16ms in jank frames',
        priority: 'high',
      });
      expect(result.success).toBe(true);
      expect(analysisNotes).toHaveLength(1);
      expect(analysisNotes[0].section).toBe('finding');
      expect(analysisNotes[0].priority).toBe('high');
    });

    it('should evict lowest-priority note when exceeding cap of 20', async () => {
      const { tools, analysisNotes } = createTestServer();
      // Pre-fill 20 notes: 19 low + 1 medium
      for (let i = 0; i < 19; i++) {
        analysisNotes.push({
          section: 'observation',
          content: `Low note ${i} content is at least ten chars`,
          priority: 'low',
          timestamp: Date.now() - (20 - i) * 1000, // older first
        });
      }
      analysisNotes.push({
        section: 'finding',
        content: 'Medium priority note should survive eviction',
        priority: 'medium',
        timestamp: Date.now(),
      });
      // Adding 21st note should trigger eviction of oldest low-priority note
      const result = await callTool(tools, 'write_analysis_note', {
        section: 'finding',
        content: 'High priority new note added over cap',
        priority: 'high',
      });
      expect(result.success).toBe(true);
      // Should still have exactly 20 after eviction
      expect(analysisNotes).toHaveLength(20);
      // The new high-priority note should be present
      expect(analysisNotes.some(n => n.content.includes('High priority new note'))).toBe(true);
      // The medium-priority note should survive (low-priority evicted first)
      expect(analysisNotes.some(n => n.content.includes('Medium priority'))).toBe(true);
    });
  });

  describe('flag_uncertainty (P1-G1)', () => {
    it('should add uncertainty flag and emit SSE', async () => {
      const { tools, uncertaintyFlags, emittedUpdates } = createTestServer();
      const result = await callTool(tools, 'flag_uncertainty', {
        topic: 'VRR support',
        assumption: 'Assuming device does not support VRR',
        question: 'Does this device support variable refresh rate?',
      });
      expect(result.success).toBe(true);
      expect(uncertaintyFlags).toHaveLength(1);
      expect(uncertaintyFlags[0].topic).toBe('VRR support');
      // Should emit progress SSE
      expect(emittedUpdates.some((u: any) => u.type === 'progress')).toBe(true);
    });
  });

  describe('revise_plan (P1-3)', () => {
    it('refuses a revision before any plan exists as a policy refusal', async () => {
      const {tools} = createTestServer();
      const result = await tools.get('revise_plan')!.handler({
        updatedPhases: [{id: 'p1', name: 'Phase 1', goal: 'G1', expectedTools: ['execute_sql']}],
        reason: 'No plan was submitted',
      });

      expect(JSON.parse(result.content[0].text)).toMatchObject({
        error: '还没有提交 plan，请先调用 submit_plan。',
        action_required: 'submit_plan',
      });
      expect(isPolicyRefusalResult(result)).toBe(true);
    });

    it('should allow revising a plan', async () => {
      const { tools, analysisPlan } = createTestServer();
      // Submit initial plan
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Phase 1', goal: 'G1', expectedTools: ['execute_sql'] },
        ],
        successCriteria: 'Done',
      });
      analysisPlan.current?.toolCallLog.push({
        toolName: 'execute_sql',
        timestamp: 10,
        success: true,
        matchedPhaseId: 'p1',
      });
      // Mark phase 1 as completed
      await callTool(tools, 'update_plan_phase', {
        phaseId: 'p1',
        status: 'completed',
        summary: 'Phase 1 completed with SQL evidence',
      });

      // Revise plan with new phase
      const result = await callTool(tools, 'revise_plan', {
        updatedPhases: [
          { id: 'p1', name: 'Phase 1', goal: 'G1', expectedTools: ['execute_sql'], status: 'completed' },
          { id: 'p2', name: 'Phase 2', goal: 'G2', expectedTools: ['invoke_skill'] },
        ],
        reason: 'Discovered new data requiring additional analysis',
      });
      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases).toHaveLength(2);
      expect(analysisPlan.current?.revisionHistory).toHaveLength(1);
    });

    it('rejects a revision that adds an unavailable analysis skill requirement', async () => {
      const {tools, analysisPlan} = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          {id: 'p1', name: 'Overview', goal: 'Collect overview data', expectedTools: ['execute_sql']},
        ],
        successCriteria: 'Keep every revised requirement executable',
      });
      (skillRegistry.getSkill as jest.MockedFunction<typeof skillRegistry.getSkill>)
        .mockImplementationOnce(() => undefined);

      const result = await callTool(tools, 'revise_plan', {
        updatedPhases: [
          {id: 'p1', name: 'Overview', goal: 'Collect overview data', expectedTools: ['execute_sql']},
          {
            id: 'p2',
            name: 'SurfaceFlinger display pipeline',
            goal: 'Inspect the display pipeline',
            expectedTools: ['invoke_skill'],
            expectedCalls: [{tool: 'invoke_skill', skillId: 'surfaceflinger_display_pipeline'}],
          },
        ],
        reason: 'A SurfaceFlinger branch appeared in the trace',
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('revise_plan');
      expect(result.unavailableExpectedSkills).toEqual([
        'p2.expectedCalls[0] references unavailable analysis skill "surfaceflinger_display_pipeline"',
      ]);
      expect(analysisPlan.current?.phases).toHaveLength(1);
    });

    it('rejects a revision that adds unavailable MCP tool requirements', async () => {
      for (const phaseRequirement of [
        {expectedTools: ['surfaceflinger_display_pipeline']},
        {expectedCalls: ['surfaceflinger_display_pipeline()']},
      ]) {
        const {tools, analysisPlan} = createTestServer();
        await callTool(tools, 'submit_plan', {
          phases: [
            {id: 'p1', name: 'Overview', goal: 'Collect overview data', expectedTools: ['execute_sql']},
          ],
          successCriteria: 'Keep every revised requirement executable',
        });

        const result = await callTool(tools, 'revise_plan', {
          updatedPhases: [
            {id: 'p1', name: 'Overview', goal: 'Collect overview data', expectedTools: ['execute_sql']},
            {
              id: 'p2',
              name: 'SurfaceFlinger display pipeline',
              goal: 'Inspect the display pipeline',
              ...phaseRequirement,
            },
          ],
          reason: 'A SurfaceFlinger branch appeared in the trace',
        });

        expect(result.success).toBe(false);
        expect(result.action_required).toBe('revise_plan');
        expect(result.unavailableExpectedSkills).toEqual([
          expect.stringContaining('references unavailable MCP tool "surfaceflinger_display_pipeline"'),
        ]);
        expect(analysisPlan.current?.phases).toHaveLength(1);
      }
    });

    it('rejects using revise_plan to complete a phase that was not already closed', async () => {
      const { tools, analysisPlan } = createTestServer({referenceTraceId: 'ref-trace-456'});
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: '对比环境确认',
          goal: '获取双 Trace 元数据与窗口映射',
          expectedTools: ['get_comparison_context'],
          expectedCalls: ['get_comparison_context()'],
        }],
        successCriteria: '完成对比对齐',
      });

      const result = await callTool(tools, 'revise_plan', {
        reason: '已调用工具，尝试在修订中直接闭合阶段',
        updatedPhases: [{
          id: 'p1',
          name: '对比环境确认',
          goal: '获取双 Trace 元数据与窗口映射',
          expectedTools: ['get_comparison_context'],
          expectedCalls: [],
          status: 'completed',
        }],
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('update_plan_phase');
      expect(analysisPlan.current?.phases[0].status).toBe('pending');
    });

    it('rejects weakening an unfinished phase by removing declared expectedCalls', async () => {
      const { tools, analysisPlan } = createTestServer({referenceTraceId: 'ref-trace-456'});
      await callTool(tools, 'submit_plan', {
        phases: [{
          id: 'p1',
          name: '对比环境确认',
          goal: '获取双 Trace 元数据与窗口映射',
          expectedTools: ['get_comparison_context'],
          expectedCalls: ['get_comparison_context()'],
        }],
        successCriteria: '完成对比对齐',
      });

      const result = await callTool(tools, 'revise_plan', {
        reason: '尝试移除已声明的工具证据约束',
        updatedPhases: [{
          id: 'p1',
          name: '对比环境确认',
          goal: '获取双 Trace 元数据与窗口映射',
          expectedTools: ['get_comparison_context'],
          expectedCalls: [],
        }],
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('preserve_expected_calls');
      expect(analysisPlan.current?.phases[0].expectedCalls).toEqual([
        { tool: 'get_comparison_context' },
      ]);
    });

    it('rejects dropping an unfinished phase with declared expectedCalls', async () => {
      const { tools, analysisPlan } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          {
            id: 'p1',
            name: 'Trace evidence',
            goal: 'Collect required trace evidence',
            expectedTools: ['execute_sql'],
            expectedCalls: [{ tool: 'execute_sql' }],
          },
          {
            id: 'p2',
            name: 'Optional synthesis',
            goal: 'Synthesize the evidence',
            expectedTools: [],
          },
        ],
        successCriteria: 'Evidence-backed conclusion',
      });

      const result = await callTool(tools, 'revise_plan', {
        reason: 'Drop the evidence phase entirely',
        updatedPhases: [{
          id: 'p2',
          name: 'Optional synthesis',
          goal: 'Synthesize the evidence',
          expectedTools: [],
        }],
      });

      expect(result.success).toBe(false);
      expect(result.action_required).toBe('preserve_expected_calls');
      expect(result.weakenedPhases).toEqual([{
        phaseId: 'p1',
        removedExpectedCalls: [{ tool: 'execute_sql' }],
        removedExpectedTools: ['execute_sql'],
      }]);
      expect(analysisPlan.current?.phases.map(phase => phase.id)).toEqual(['p1', 'p2']);
    });

    it('accepts JSON-string updated phases and string expectedTools', async () => {
      const { tools, analysisPlan } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Phase 1', goal: 'G1', expectedTools: ['execute_sql'] },
        ],
        successCriteria: 'Done',
      });

      const result = await callTool(tools, 'revise_plan', {
        updatedPhases: JSON.stringify([
          { id: 'p1', name: 'Phase 1', goal: 'G1', expectedTools: 'execute_sql, fetch_artifact' },
        ]),
        reason: 'Provider encoded arrays as strings',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.phases[0].expectedTools).toEqual(['execute_sql', 'fetch_artifact']);
    });

    it('accepts provider aliases while preserving revised expected calls', async () => {
      const { tools, analysisPlan, toolDefinitions } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Phase 1', goal: 'G1', expectedTools: ['execute_sql'] },
        ],
        successCriteria: 'Initial success criteria',
      });

      const toolDef = tools.get('revise_plan');
      const revisedPhase = {
        phaseId: 'p1',
        phaseName: 'Phase 1 revised',
        description: 'Collect SQL and startup evidence',
        expected_tools: 'execute_sql, invoke_skill',
        expected_calls: [
          { tool_name: 'execute_sql' },
          { tool: 'invoke_skill', skill_id: 'startup_analysis' },
        ],
      };
      expect(toolDef?.schema?.updatedPhases?.safeParse(JSON.stringify([revisedPhase])).success).toBe(false);
      expect(toolDef?.schema?.updatedPhases?.safeParse([revisedPhase]).success).toBe(false);
      expect(toolDef?.schema?.updatedPhases?.safeParse(undefined).success).toBe(false);
      expect(toolDef?.schema?.reason?.safeParse(undefined).success).toBe(false);
      expect(toolDef?.schema?.updated_phases).toBeUndefined();
      expect(toolDef?.schema?.reason_text).toBeUndefined();
      expect(toolDef?.schema?.updated_success_criteria).toBeUndefined();
      const shared = toolDefinitions.find(definition => definition.name === 'revise_plan')?.shared;
      const jsonSchema = createJsonSchemaFromZodRawShape(shared?.inputSchema ?? {});
      expect(jsonSchema.required).toEqual(expect.arrayContaining(['reason', 'updatedPhases']));
      expect(JSON.stringify(jsonSchema)).not.toMatch(
        /"(?:reason_text|updated_phases|updated_success_criteria)"/,
      );

      const result = await callTool(tools, 'revise_plan', {
        updated_phases: [revisedPhase],
        updated_success_criteria: 'Revised success criteria',
        reason_text: 'Provider emitted snake_case arguments',
      });

      expect(result.success).toBe(true);
      expect(analysisPlan.current?.successCriteria).toBe('Revised success criteria');
      expect(analysisPlan.current?.revisionHistory?.[0].reason).toBe('Provider emitted snake_case arguments');
      expect(analysisPlan.current?.phases[0]).toMatchObject({
        id: 'p1',
        name: 'Phase 1 revised',
        goal: 'Collect SQL and startup evidence',
        expectedTools: ['execute_sql', 'invoke_skill'],
        expectedCalls: [
          { tool: 'execute_sql' },
          { tool: 'invoke_skill', skillId: 'startup_analysis' },
        ],
      });
    });

    it('rejects malformed revised expectedCalls instead of applying a weakened plan', async () => {
      const badCalls = [
        { skill_id: 'startup_analysis' },
        {},
        { tool: '' },
      ];

      for (const badCall of badCalls) {
        const { tools, analysisPlan } = createTestServer();
        await callTool(tools, 'submit_plan', {
          phases: [
            { id: 'p1', name: 'Phase 1', goal: 'G1', expectedTools: ['execute_sql'] },
          ],
          successCriteria: 'Initial success criteria',
        });

        const toolDef = tools.get('revise_plan');
        const revisedPhase = {
          id: 'p1',
          name: 'Phase 1 revised',
          goal: 'Collect startup evidence',
          expectedTools: ['invoke_skill'],
          expected_calls: [badCall],
        };

        expect(toolDef?.schema?.updatedPhases?.safeParse([revisedPhase]).success).toBe(false);

        const result = await callTool(tools, 'revise_plan', {
          updatedPhases: JSON.stringify([revisedPhase]),
          reason: 'Malformed expectedCalls should not weaken the plan',
        });

        expect(result.success).toBe(false);
        expect(result.action_required).toBe('revise_plan');
        expect(result.invalidExpectedCalls).toEqual([
          'p1.expectedCalls[0] must include a non-empty tool/toolName/tool_name/name',
        ]);
        expect(analysisPlan.current?.phases[0]).toMatchObject({
          id: 'p1',
          name: 'Phase 1',
          expectedTools: ['execute_sql'],
        });
        expect(analysisPlan.current?.revisionHistory).toBeUndefined();
      }
    });

    it('rejects revisions with unsatisfiable skill-scoped expectedCalls', async () => {
      const invalidExpectedCalls = [
        {
          expectedCall: { tool: 'fetch_artifact', params: '{"skillId":"startup_detail"}' },
          error: 'p1.expectedCalls[0] cannot scope tool "fetch_artifact" by skillId; only invoke_skill and compare_skill support skill-scoped expectedCalls',
        },
        {
          expectedCall: { tool: 'compare_skill', skillId: 'fetch_artifact' },
          error: 'p1.expectedCalls[0] cannot use core tool "fetch_artifact" as compare_skill skillId; compare_skill requires a registered analysis skill',
        },
      ];

      for (const { expectedCall, error } of invalidExpectedCalls) {
        const { tools, analysisPlan } = createTestServer();
        await callTool(tools, 'submit_plan', {
          phases: [
            { id: 'p1', name: 'Phase 1', goal: 'Collect startup evidence', expectedTools: ['fetch_artifact'] },
          ],
          successCriteria: 'Initial success criteria',
        });

        const result = await callTool(tools, 'revise_plan', {
          updatedPhases: [{
            id: 'p1',
            name: 'Phase 1 revised',
            goal: 'Fetch startup detail artifacts',
            expectedCalls: [expectedCall],
          }],
          reason: 'Require one startup detail artifact',
        });

        expect(result.success).toBe(false);
        expect(result.action_required).toBe('revise_plan');
        expect(result.invalidExpectedCalls).toEqual([error]);
        expect(analysisPlan.current?.phases[0]).toMatchObject({
          id: 'p1',
          name: 'Phase 1',
          expectedTools: ['fetch_artifact'],
        });
        expect(analysisPlan.current?.revisionHistory).toBeUndefined();
      }
    });

    it('rejects masked or conflicting aliases in revised expectedCalls', async () => {
      const invalidRevisions = [
        {
          phase: {
            expectedCalls: null,
            expected_calls: [{ tool: 'fetch_artifact', skillId: 'startup_detail' }],
          },
          error: 'p1.expectedCalls[0] cannot scope tool "fetch_artifact" by skillId; only invoke_skill and compare_skill support skill-scoped expectedCalls',
        },
        {
          phase: {
            expectedCalls: [{ tool: 'execute_sql' }],
            expected_calls: [{ tool: 'fetch_artifact' }],
          },
          error: 'p1.expectedCalls and expected_calls must not contain conflicting values',
        },
        {
          phase: {
            expectedCalls: [],
            expected_calls: [{ tool: 'fetch_artifact', skillId: { bad: true } }],
          },
          error: 'p1.expectedCalls[0] contains non-scalar skill alias "skillId"',
        },
        {
          phase: {
            expectedCalls: [{ tool: 'compare_skill', params: 'not-an-object' }],
          },
          error: 'p1.expectedCalls[0] nested params must be an object or serialized object',
        },
      ];

      for (const { phase, error } of invalidRevisions) {
        const { tools, analysisPlan } = createTestServer();
        await callTool(tools, 'submit_plan', {
          phases: [{ id: 'p1', name: 'Phase 1', goal: 'Collect evidence', expectedTools: ['execute_sql'] }],
          successCriteria: 'Initial success criteria',
        });

        const result = await callTool(tools, 'revise_plan', {
          updatedPhases: [{
            id: 'p1',
            name: 'Phase 1 revised',
            goal: 'Collect revised evidence',
            ...phase,
          }],
          reason: 'Revise evidence requirements',
        });

        expect(result.success).toBe(false);
        expect(result.action_required).toBe('revise_plan');
        expect(result.invalidExpectedCalls).toEqual([error]);
        expect(analysisPlan.current?.phases[0].name).toBe('Phase 1');
        expect(analysisPlan.current?.revisionHistory).toBeUndefined();
      }
    });

    it('rejects revisions that try to make strategy detail lookup an expected evidence call', async () => {
      const { tools, analysisPlan } = createTestServer();
      await callTool(tools, 'submit_plan', {
        phases: [
          { id: 'p1', name: 'Phase 1', goal: 'Collect SQL evidence', expectedTools: ['execute_sql'] },
        ],
        successCriteria: 'Done',
      });

      const result = await callTool(tools, 'revise_plan', {
        updatedPhases: [{
          id: 'p1',
          name: 'Phase 1',
          goal: 'Read detail instead of collecting evidence',
          expectedTools: ['execute_sql'],
          expectedCalls: [{ tool: 'invoke_skill', skillId: 'lookup_strategy_detail' }],
        }],
        reason: 'Attempt to count detail lookup as evidence',
      });

      expect(result.success).toBe(false);
      expect(result.invalidExpectations).toEqual([
        'p1.expectedCalls references informational tool "lookup_strategy_detail" as skillId',
      ]);
      expect(result.action_required).toBe('revise_plan');
      expect(analysisPlan.current?.phases[0].expectedCalls).toBeUndefined();
    });

    it('does not inject fixed scene calls or reject a registered alternative from phase prose', async () => {
      const {tools, analysisPlan} = createTestServer({sceneType: 'scrolling', userQuery: 'TextureView Flutter final report'});
      const submitted = await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Flutter root cause', goal: 'frame_blocking_calls', expectedTools: ['execute_sql']}], successCriteria: 'Resolve'});
      expect(submitted.success).toBe(true);
      expect(analysisPlan.current?.phases[0].expectedCalls).toBeUndefined();
      const revised = await callTool(tools, 'revise_plan', {reason: 'Rename', updatedPhases: [{id: 'p', name: 'Completely different', goal: 'Unrelated', expectedTools: ['execute_sql']}]});
      expect(revised.success).toBe(true);
      expect(revised.materializedExpectedCalls).toBeUndefined();
      expect(analysisPlan.current?.phases[0].expectedCalls).toBeUndefined();
      expect((await callTool(tools, 'execute_sql', {sql: 'SELECT 1'})).success).toBe(true);
    });

    it('cannot remove generic commitments, overwrite a submitted plan, or mutate closed history', async () => {
      const {tools, analysisPlan} = createTestServer();
      const phases = [{id: 'p', name: 'Read', goal: 'Read', expectedTools: ['execute_sql', 'fetch_artifact']}];
      await callTool(tools, 'submit_plan', {phases, successCriteria: 'Resolve'});
      expect((await callTool(tools, 'revise_plan', {reason: 'Remove a generic promise', updatedPhases: [{...phases[0], expectedTools: ['execute_sql']}]})).success).toBe(false);
      expect((await callTool(tools, 'submit_plan', {phases: [{...phases[0], id: 'other'}], successCriteria: 'Overwrite'})).success).toBe(false);
      await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'skipped', skipDisposition: {kind: 'deferred'}});
      const closed = structuredClone(analysisPlan.current!.phases[0]);
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed'})).success).toBe(false);
      const revised = await callTool(tools, 'revise_plan', {reason: 'Rename closed work', updatedPhases: [{...phases[0], name: 'New name', expectedTools: []}]});
      expect(revised.success).toBe(true);
      expect(analysisPlan.current?.phases[0]).toEqual(closed);
      expect(analysisPlan.current?.revisionHistory?.[0].previousPhases[0]).toEqual(closed);
    });
  });

  describe('RAG retrieval receipts', () => {
    const retrievalCases = [undefined, 'arbitrary retrieval failure', 'success: true'] as const;

    it.each(['lookup_aosp_source', 'lookup_oem_sdk'].flatMap(toolName =>
      retrievalCases.map(unsupportedReason => ({toolName, unsupportedReason})),
    ))('uses the typed retrieval outcome for $toolName ($unsupportedReason)', async ({toolName, unsupportedReason}) => {
      const search = jest.fn<RagStore['search']>((query, options) => ({
        ...makeSparkProvenance({source: 'rag-receipt-test'}),
        query, results: [], probed: options?.kinds ?? [], retrievedAt: Date.now(),
        ...(unsupportedReason === undefined ? {} : {unsupportedReason}),
      }));
      const {tools, analysisPlan} = createTestServer({ragStore: {search}});
      await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Read', goal: 'Read',
        expectedTools: [toolName]}], successCriteria: 'Resolve'});
      const raw = await tools.get(toolName)!.handler({query: 'unchanged query', planPhaseId: 'p'});
      const success = unsupportedReason === undefined;
      expect(readRuntimeToolResultFacts(raw)).toEqual({success});
      expect(raw.isError === true).toBe(!success);
      const payload = JSON.parse(raw.content[0].text);
      expect(payload.unsupportedReason).toBe(unsupportedReason);
      expect(payload.success).toBeUndefined(); // Preserve the existing inline payload shape.
      expect(payload.hits ?? payload.results).toEqual([]);
      expect(search).toHaveBeenCalledTimes(1);
      recordPlanOrPrePlanToolCall(analysisPlan, {toolCallId: 'rag-call',
        toolName, input: {planPhaseId: 'p'}, resultFacts: readRuntimeToolResultFacts(raw)});
      expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed'})).success).toBe(success);
    });

    it.each((['app_source', 'kernel_source'] as const).flatMap(kind =>
      retrievalCases.map(unsupportedReason => ({kind, unsupportedReason})),
    ))('keeps nested $kind status and plan credit consistent ($unsupportedReason)', async ({kind, unsupportedReason}) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-rag-receipt-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'source');
        fs.mkdirSync(root);
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({kind, displayName: 'Source', rootPath: root, sendToProvider: true, ...scope});
        activateTestIndex(codebaseRegistry, ref, scope);
        const search = jest.fn<RagStore['search']>((query, options) => ({
          ...makeSparkProvenance({source: 'nested-rag-receipt-test'}),
          query, results: [], probed: options?.kinds ?? [], retrievedAt: Date.now(),
          ...(unsupportedReason === undefined ? {} : {unsupportedReason}),
        }));
        const toolName = kind === 'app_source' ? 'lookup_app_source' : 'lookup_kernel_source';
        const {tools, analysisPlan, sourceUse} = createTestServer({ragStore: {search}, codebaseRegistry,
          codeAwareMode: 'provider_send', codebaseIds: [ref.codebaseId], knowledgeScope: scope});
        await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Read', goal: 'Read',
          expectedTools: [toolName]}], successCriteria: 'Resolve'});
        const raw = await tools.get(toolName)!.handler({query: 'unchanged query', codebase_id: ref.codebaseId,
          path_prefix: 'src', planPhaseId: 'p'});
        const success = unsupportedReason === undefined;
        expect(readRuntimeToolResultFacts(raw)).toEqual({success});
        expect(raw.isError === true).toBe(!success);
        expect(JSON.parse(raw.content[0].text)).toMatchObject({success, result: {hits: []}});
        expect(JSON.parse(raw.content[0].text).result.unsupportedReason).toBe(unsupportedReason);
        expect(search).toHaveBeenCalledTimes(1);
        expect(sourceUse.getSourceUseDecision()?.references).toEqual([]);
        recordPlanOrPrePlanToolCall(analysisPlan, {toolCallId: 'nested-rag-call',
          toolName, input: {planPhaseId: 'p'}, resultFacts: readRuntimeToolResultFacts(raw)});
        expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed'})).success).toBe(success);
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it.each(['aosp', 'oem_sdk'] as const)('uses the final filtered %s failure instead of raw retrieval success', async kind => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-filtered-rag-receipt-'));
      const filter = jest.spyOn(ragLookupFilter, 'filterRagLookup');
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'source');
        fs.mkdirSync(root);
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({kind, displayName: 'Source', rootPath: root, sendToProvider: true, ...scope});
        const search = jest.fn<RagStore['search']>((query, options) => ({
          ...makeSparkProvenance({source: 'filtered-rag-receipt-test'}),
          query, probed: options?.kinds ?? [], retrievedAt: Date.now(),
          results: [{chunkId: 'chunk', score: 1, chunk: {chunkId: 'chunk', kind, registryOrigin: 'codebase_registry',
            codebaseId: ref.codebaseId, uri: 'codebase://source/src/file', snippet: 'source', indexedAt: Date.now()}}],
        }));
        const reason = 'final filter unavailable';
        filter.mockResolvedValueOnce({query: 'query', hits: [], probed: [kind], retrievedAt: Date.now(),
          legacyPath: false, unsupportedReason: reason});
        const toolName = kind === 'aosp' ? 'lookup_aosp_source' : 'lookup_oem_sdk';
        const {tools, analysisPlan} = createTestServer({ragStore: {search}, codebaseRegistry,
          codeAwareMode: 'provider_send', codebaseIds: [ref.codebaseId], knowledgeScope: scope});
        await callTool(tools, 'submit_plan', {phases: [{id: 'p', name: 'Read', goal: 'Read',
          expectedTools: [toolName]}], successCriteria: 'Resolve'});
        const raw = await tools.get(toolName)!.handler({query: 'query', planPhaseId: 'p'});
        expect(filter).toHaveBeenCalledTimes(1);
        expect(search).toHaveBeenCalledTimes(1);
        expect(readRuntimeToolResultFacts(raw)).toEqual({success: false});
        expect(raw.isError).toBe(true);
        expect(JSON.parse(raw.content[0].text)).toMatchObject({success: false, result: {unsupportedReason: reason}});
        recordPlanOrPrePlanToolCall(analysisPlan, {toolCallId: 'filtered-rag-call',
          toolName, input: {planPhaseId: 'p'}, resultFacts: readRuntimeToolResultFacts(raw)});
        expect((await callTool(tools, 'update_plan_phase', {phaseId: 'p', status: 'completed'})).success).toBe(false);
      } finally {
        filter.mockRestore();
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('denies retained RAG handlers before any retrieval under existing_only', async () => {
      const factory = jest.spyOn(runtimeToolSpec, 'withRuntimeToolConcurrency');
      try {
        const search = jest.fn<RagStore['search']>();
        createTestServer({allowNewEvidence: false, ragStore: {search}});
        for (const toolName of ['lookup_aosp_source', 'lookup_oem_sdk']) {
          const spec = factory.mock.results.map(({value}) => value as runtimeToolSpec.SharedToolSpec)
            .find(entry => entry.name === toolName);
          expect(spec).toBeDefined();
          const result = await spec!.handler({query: 'query'}, {allowNewEvidence: true});
          expect(readRuntimeToolResultFacts(result)).toEqual({success: false});
          expect(result.isError).toBe(true);
        }
        expect(search).not.toHaveBeenCalled();
      } finally {
        factory.mockRestore();
      }
    });
  });

  describe('source-use decision', () => {
    it.each(['provider_send', 'metadata_only'] as const)('records %s reads and publishes bindable Unicode references', async mode => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-source-delivery-'));
      try {
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, '源码'), {recursive: true});
        const filePath = '源码/Startup Hooks.kt';
        const sourceLines = Array.from({length: 100}, (_, i) => `class Source${i}`);
        sourceLines.splice(9, 5,
          'object 启动入口 {',
          '',
          '  val api_key = "abcdefghijk"',
          '  fun onCreate() = Unit',
          '}');
        fs.writeFileSync(path.join(root, filePath), sourceLines.join('\n'));
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({kind: 'app_source', displayName: 'Source', rootPath: root,
          rootAuthorization: 'native_picker', sendToProvider: true});
        const {tools, sourceUse} = createTestServer({codeAwareMode: mode, codebaseIds: [ref.codebaseId], codebaseRegistry});
        const read = await callTool(tools, 'read_codebase_file', {file_path: filePath, start_line: 10, max_lines: 5});
        expect(read.success).toBe(true);
        expect(read.truncated).toBe(true);
        expect(read.reference.lineRange).toEqual({start: 10, end: 14});
        expect(read.window).toMatchObject({
          totalLines: 100, omittedBefore: 9, omittedAfter: 86,
          nextStartLine: 15, symbolCoverage: 'not_assessed',
        });
        expect(read.reference).not.toHaveProperty('text');
        if (mode === 'metadata_only') {
          expect(read.reference).not.toHaveProperty('numberedText');
        } else {
          // The model reads one body, line-numbered with the window's real lines.
          expect(read.reference.numberedText).toBe([
            '10: object 启动入口 {',
            '11: ',
            '12:   val api_key = "[REDACTED_SECRET]"',
            '13:   fun onCreate() = Unit',
            '14: }',
          ].join('\n'));
        }
        expect(read).not.toHaveProperty('presentation');
        expect(read.sourceReferences).toEqual([expect.objectContaining({filePath, id: expect.stringMatching(/^source-ref-v1-/)})]);
        const actual = sourceUse.getSourceUseDecision()!;
        expect(actual.status).toBe(mode === 'provider_send' ? 'corroborated' : 'located');
        expect(actual.reasonCode).toBeUndefined();
        expect(actual.coverageComplete).toBeUndefined();
        // The model sees each reference without the internal referenceId.
        expect(actual.references.map(({referenceId: _internal, ...visible}) => visible)).toEqual(read.sourceReferences);
        expect(actual.attemptedTools).toEqual(['read_codebase_file']);
        const verification = verifySourceClaimBindings({actualSourceUseDecision: actual,
          conclusionContract: {schemaVersion: 'conclusion_contract_v1', mode: 'focused_answer',
            conclusions: [], clusters: [], evidenceChain: [], uncertainties: [], nextSteps: [],
            claims: [{id: 'source', kind: 'inference', text: 'A candidate source location', references: []}],
            sourceClaimBindings: [{claimId: 'source', mechanismStatus: 'compatible',
              sourceReferenceIds: [read.sourceReferences[0].id], traceEvidenceRefIds: []}]}});
        // The published reference binds: no error, only the claim's standing short of Trace linkage.
        expect(verification.issues.filter(issue => issue.severity === 'error')).toEqual([]);
        expect(verification.claims).toEqual([expect.objectContaining({claimId: 'source',
          sourceReferenceIds: [read.sourceReferences[0].id]})]);
      } finally { fs.rmSync(tmpDir, {recursive: true, force: true}); }
    });

    it('keeps the raw body unnumbered when redaction output no longer matches the declared range', async () => {
      const sourceAccess = {
        search: jest.fn<OnDemandSourceAccessService['search']>(),
        read: jest.fn<OnDemandSourceAccessService['read']>(async () => ({
          success: true,
          codebaseId: 'app-a',
          reference: {
            referenceId: 'source-collapsed-redaction',
            codebaseId: 'app-a',
            filePath: 'src/Secret.kt',
            lineRange: {start: 20, end: 22},
            text: '[REDACTED_SECRET]',
          },
          truncated: false,
        })),
      };
      const {tools} = createTestServer({
        codeAwareMode: 'provider_send',
        codebaseIds: ['app-a'],
        onDemandSourceAccess: sourceAccess,
      });

      const read = await callTool(tools, 'read_codebase_file', {file_path: 'src/Secret.kt'});

      expect(read).toEqual(expect.objectContaining({
        success: true,
        reference: expect.objectContaining({text: '[REDACTED_SECRET]'}),
      }));
      expect(read.reference).not.toHaveProperty('numberedText');
    });

    it.each([
      {capTokens: 5, delivered: '10: alpha\n11: beta'},
      {capTokens: 4, delivered: '10: alpha'},
      {capTokens: 2, delivered: undefined},
    ])('charges the one numbered read body before admission at the $capTokens-token boundary', async ({capTokens, delivered}) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-numbered-read-budget-'));
      try {
        const sourceAccess = {
          search: jest.fn<OnDemandSourceAccessService['search']>(),
          read: jest.fn<OnDemandSourceAccessService['read']>(async () => ({
            success: true,
            codebaseId: 'app-a',
            reference: {
              referenceId: 'source-numbered-budget',
              codebaseId: 'app-a',
              filePath: 'src/Foo.kt',
              lineRange: {start: 10, end: 11},
              text: 'alpha\nbeta',
            },
            truncated: false,
          })),
        };
        const ledger = new CodeLookupLedger(
          `numbered-budget-${capTokens}`,
          1,
          path.join(tmpDir, 'ledger.jsonl'),
        );
        const {tools, sourceUse} = createTestServer({
          codeAwareMode: 'provider_send',
          codebaseIds: ['app-a'],
          onDemandSourceAccess: sourceAccess,
          codeLookupLedger: ledger,
          sourceDepthPolicy: locatePolicy({tokens: capTokens}),
        });

        const read = await callTool(tools, 'read_codebase_file', {file_path: 'src/Foo.kt'});

        if (delivered) {
          // What does not fit is paged, not refused: the first line still fits in 4.
          expect(read.reference.numberedText).toBe(delivered);
          expect(read.reference).not.toHaveProperty('text');
          expect(read.truncated).toBe(delivered.includes('11:') ? false : true);
          expect(ledger.getEntries()).toEqual([
            expect.objectContaining({outcome: 'success', tokensSpent: Math.ceil(delivered.length / 4),
              returnedReferenceCount: 1}),
          ]);
        } else {
          expect(read).toEqual(expect.objectContaining({success: false, unsupportedReason: 'budget_exceeded'}));
          expect(read).not.toHaveProperty('reference');
          expect(sourceUse.getSourceUseDecision()).toMatchObject({references: [], usedCodebaseIds: []});
          expect(ledger.getEntries()).toEqual([
            expect.objectContaining({outcome: 'budget_exceeded', tokensSpent: 0, returnedReferenceCount: 0}),
          ]);
        }
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('admits at most 100 distinct references across calls and codebases without delivering unrecorded bodies', async () => {
      const sourceAccess = {read: jest.fn(async () => ({success: false, codebaseId: 'app-a', truncated: false})), search: jest.fn(async (input: {codebaseId: string; query: string}) => ({
        success: true, codebaseId: input.codebaseId, matches: Array.from({length: 20}, (_, i) => ({
          referenceId: `lookup-${input.query}-${i}`, codebaseId: input.codebaseId,
          filePath: `src/Batch${input.query}File${i}.kt`, lineRange: {start: 1, end: 1}, matchLines: [1], text: `class Batch${input.query}File${i}`,
        })), truncated: false, coverageComplete: true, backend: 'node' as const,
        enumerationBackend: 'node-walk' as const, backendFidelity: 'degraded' as const,
      }))};
      const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-a', 'app-b'],
        sourceDepth: 'mechanism', onDemandSourceAccess: sourceAccess});
      for (let i = 0; i < 5; i++) {
        const result = await callTool(tools, 'search_codebase', {codebase_id: i % 2 ? 'app-b' : 'app-a', query: String(i)});
        expect(result.matches).toHaveLength(20);
        expect(result.sourceReferences).toHaveLength(20);
      }
      const overflow = await callTool(tools, 'search_codebase', {codebase_id: 'app-b', query: '5'});
      expect(overflow.matches).toEqual([]);
      expect(overflow.sourceReferences).toEqual([]);
      expect(overflow.coverageComplete).toBe(false);
      expect(overflow.searchIncompleteReason).toBe('source_reference_limit_exceeded');
      const duplicate = await callTool(tools, 'search_codebase', {codebase_id: 'app-a', query: '0'});
      expect(duplicate.matches).toHaveLength(20);
      expect(sourceUse.getSourceUseDecision()?.references).toHaveLength(100);
      expect(sourceUse.getSourceUseDecision()?.coverageComplete).toBe(false);
    });

    it.each(['refused', 'throws'] as const)('records an actual %s source attempt', async outcome => {
      const sourceAccess = {search: jest.fn<OnDemandSourceAccessService['search']>(),
        read: jest.fn<OnDemandSourceAccessService['read']>(async () => {
          if (outcome === 'throws') throw new Error('source_file_changed_during_read');
          return {success: false, codebaseId: 'app-a', truncated: false, unsupportedReason: 'provider_send_not_consented'};
        })};
      const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-a'],
        onDemandSourceAccess: sourceAccess});
      await callTool(tools, 'read_codebase_file', {file_path: 'src/Foo.kt'}).catch(() => undefined);
      expect(sourceAccess.read).toHaveBeenCalledTimes(1);
      expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted',
        attemptedTools: ['read_codebase_file'], queriedCodebaseIds: ['app-a'], usedCodebaseIds: [], references: []});
      expect(sourceUse.getSourceUseDecision()?.reasonCode).toBeUndefined();
    });

    it.each([
      ['query_code_graph', {query: ' '}, 'query_invalid'],
      ['inspect_code_symbol', {symbol: ' '}, 'symbol_invalid'],
      ['inspect_code_symbol', {symbol: 'Foo', file_path: '../outside/Foo.kt'}, 'source_path_invalid'],
    ] as const)('records a rejected %s graph operation without inventing references', async (toolName, args, reason) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-graph-rejected-'));
      try {
        const root = path.join(tmpDir, 'source');
        fs.mkdirSync(path.join(root, '.gitnexus'), {recursive: true});
        const registry = new CodebaseRegistry(path.join(tmpDir, 'registry.json'));
        const ref = registry.register({kind: 'app_source', displayName: 'Source', rootPath: root,
          rootAuthorization: 'native_picker', sendToProvider: true});
        const ledger = new CodeLookupLedger('graph-rejected', 1, path.join(tmpDir, 'ledger.jsonl'));
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: [ref.codebaseId],
          codebaseRegistry: registry, codeLookupLedger: ledger});
        await expect(callTool(tools, toolName, args)).rejects.toThrow(reason);
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted', attemptedTools: [toolName],
          queriedCodebaseIds: [ref.codebaseId], usedCodebaseIds: [], references: []});
        expect(sourceUse.getSourceUseDecision()?.reasonCode).toBeUndefined();
        expect(ledger.getEntries()).toEqual([expect.objectContaining({toolName, outcome: 'rejected',
          returnedReferenceCount: 0, tokensSpent: 0, chunkIds: []})]);
      } finally { fs.rmSync(tmpDir, {recursive: true, force: true}); }
    });

    it.each([
      ['app_source', 'lookup_app_source'], ['aosp', 'lookup_aosp_source'],
      ['kernel_source', 'lookup_kernel_source'], ['oem_sdk', 'lookup_oem_sdk'],
      ['app_source', 'resolve_symbol'],
    ] as const)('records %s acquisition exceptions in %s', async (kind, toolName) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-indexed-rejected-'));
      try {
        const root = path.join(tmpDir, 'source');
        fs.mkdirSync(root);
        const registry = new CodebaseRegistry(path.join(tmpDir, 'registry.json'));
        const ref = registry.register({kind, displayName: 'Source', rootPath: root, sendToProvider: true});
        activateTestIndex(registry, ref);
        const search = jest.fn<RagStore['search']>(() => {throw new Error('source_store_unavailable');});
        const ledger = new CodeLookupLedger('indexed-rejected', 1, path.join(tmpDir, 'ledger.jsonl'));
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: [ref.codebaseId],
          codebaseRegistry: registry, codeLookupLedger: ledger, ragStore: {search}});
        await expect(callTool(tools, toolName, {query: 'Foo', symbol: 'Foo', codebase_id: ref.codebaseId, path_prefix: 'src'}))
          .rejects.toThrow('source_store_unavailable');
        expect(search).toHaveBeenCalledTimes(1);
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted', attemptedTools: [toolName],
          queriedCodebaseIds: [ref.codebaseId], usedCodebaseIds: [], references: []});
        expect(sourceUse.getSourceUseDecision()?.reasonCode).toBeUndefined();
        expect(ledger.getEntries()).toEqual([expect.objectContaining({toolName, outcome: 'rejected',
          returnedReferenceCount: 0, tokensSpent: 0, chunkIds: []})]);
      } finally { fs.rmSync(tmpDir, {recursive: true, force: true}); }
    });

    it('records a post-retrieval source filter exception without granting source evidence', async () => {
      const filter = jest.spyOn(ragLookupFilter, 'filterRagLookup').mockRejectedValueOnce(new Error('source_filter_unavailable'));
      try {
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-a'],
          codebaseRegistry: capableCodebaseRegistry(['app-a']),
          ragStore: {search: jest.fn<RagStore['search']>(query => ({...makeSparkProvenance({source: 'test'}),
            query, results: [], probed: ['app_source'], retrievedAt: Date.now()}))}});
        await expect(callTool(tools, 'lookup_app_source', {query: 'Foo'})).rejects.toThrow('source_filter_unavailable');
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted',
          attemptedTools: ['lookup_app_source'], queriedCodebaseIds: ['app-a'], usedCodebaseIds: [], references: []});
      } finally { filter.mockRestore(); }
    });

    it('keeps run coverage incomplete after an exact read while the positive read decides the status', async () => {
      const sourceAccess = {search: jest.fn<OnDemandSourceAccessService['search']>(async () => ({
        success: true, codebaseId: 'app-a', matches: [], truncated: true, coverageComplete: false,
        searchIncompleteReason: 'time_budget', backend: 'node', enumerationBackend: 'node-walk', backendFidelity: 'degraded',
      })), read: jest.fn<OnDemandSourceAccessService['read']>(async () => ({success: true, codebaseId: 'app-a',
        reference: {referenceId: 'source-positive', codebaseId: 'app-a', filePath: 'src/Foo.kt',
          lineRange: {start: 10, end: 20}, text: 'class Foo'}, truncated: true}))};
      const depth = {requested: 'auto', effective: 'mechanism', origin: 'intent'} as const;
      const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-a'],
        onDemandSourceAccess: sourceAccess, sourceDepthDecision: depth});
      await callTool(tools, 'search_codebase', {query: 'Foo'});
      const read = await callTool(tools, 'read_codebase_file', {file_path: 'src/Foo.kt'});
      const actual = sourceUse.getSourceUseDecision()!;
      // The depth decision survives every update the run's lookups make.
      expect(actual.depth).toEqual(depth);
      // The read found the source; the incomplete search still keeps any
      // negative source claim unsupported through run coverage.
      expect(actual).toMatchObject({status: 'corroborated', coverageComplete: false,
        incompleteReasons: expect.arrayContaining(['time_budget']), usedCodebaseIds: ['app-a']});
      expect(actual.references.map(({referenceId: _internal, ...visible}) => visible)).toEqual(read.sourceReferences);
      const verified = verifySourceClaimBindings({actualSourceUseDecision: actual,
        conclusionContract: {schemaVersion: 'conclusion_contract_v1', mode: 'focused_answer',
          conclusions: [], clusters: [], evidenceChain: [], uncertainties: [], nextSteps: [],
          claims: [{id: 'source', kind: 'inference', text: 'A candidate source implementation', references: []}],
          sourceClaimBindings: [{claimId: 'source', mechanismStatus: 'compatible',
            sourceReferenceIds: [read.sourceReferences[0].id], traceEvidenceRefIds: []}]}});
      // The read reference binds despite incomplete search coverage: a body was
      // read, and only the missing Trace link keeps the claim short of linked.
      expect(verified.issues.filter(issue => issue.severity === 'error')).toEqual([]);
      expect(verified.claims).toEqual([expect.objectContaining({claimId: 'source', status: 'source_only'})]);
    });

    it.each([
      ['app_source', 'lookup_app_source'], ['aosp', 'lookup_aosp_source'],
      ['kernel_source', 'lookup_kernel_source'], ['oem_sdk', 'lookup_oem_sdk'],
    ] as const)('enforces provider reference admission before %s patch grants and across tool kinds', async (kind, toolName) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-index-reference-admission-'));
      try {
        const scope = {tenantId: 'admission-tenant', workspaceId: 'admission-workspace', userId: 'admission-user'};
        const root = path.join(tmpDir, 'source');
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.mkdirSync(path.join(root, '.gitnexus'));
        fs.writeFileSync(path.join(root, 'src/Extra.c'), 'void Extra() {}');
        const registry = new CodebaseRegistry(path.join(tmpDir, 'registry.json'));
        const ref = registry.register({kind, displayName: 'Source', rootPath: root, rootAuthorization: 'native_picker', sendToProvider: true, ...scope});
        registry.activateIndexGeneration(ref.codebaseId, scope, ref.indexGeneration, {lastIngestStatus: 'ok',
          activeGeneration: 'admission-generation', contentFingerprint: 'a'.repeat(64), chunkCount: 101});
        const store = new RagStore(path.join(tmpDir, 'rag.json'));
        const batchNames = ['alphabet', 'bravox', 'charliex', 'deltax', 'echox', 'foxtrotx'];
        store.addChunks(Array.from({length: 101}, (_, i) => ({chunkId: `source-chunk-${i}`, kind,
          registryOrigin: 'codebase_registry' as const, codebaseId: ref.codebaseId, sourceGeneration: 'admission-generation',
          uri: `codebase://${ref.codebaseId}/src/File${i}.c`, filePath: `src/File${i}.c`, lineRange: {start: 1, end: 1},
          symbol: batchNames[Math.floor(i / 20)], snippet: `void ${batchNames[Math.floor(i / 20)]}() { /* ${i} */ }`,
          license: 'Apache-2.0', indexedAt: Date.now()})), scope);
        const ledger = new CodeLookupLedger('indexed-admission', 2, path.join(tmpDir, 'ledger.jsonl'));
        const graphResult: CodeGraphNavigationResult = {success: true, codebaseId: ref.codebaseId,
          references: [{referenceId: 'graph-extra', codebaseId: ref.codebaseId, filePath: 'src/Extra.c'}],
          processes: [], graph: {engine: 'gitnexus', freshness: 'current', verificationRequired: true}, truncated: false};
        const server = createTestServer({codeAwareMode: 'provider_send', codebaseIds: [ref.codebaseId],
          codebaseRegistry: registry, ragStore: store, codeLookupLedger: ledger,
          knowledgeScope: scope, sourceDepth: 'mechanism',
          codeGraphNavigator: {query: async () => graphResult, inspectSymbol: async () => graphResult}});
        for (let batch = 0; batch < 5; batch++) {
          const result = await callTool(server.tools, toolName, {query: batchNames[batch], symbol: batchNames[batch],
            codebase_id: ref.codebaseId, path_prefix: 'src', top_k: 20});
          expect(result.result.sourceReferences).toHaveLength(20);
          expect(result.result.hits.every((hit: {snippet?: string}) => typeof hit.snippet === 'string')).toBe(true);
        }
        const overflow = await callTool(server.tools, toolName, {query: batchNames[5], symbol: batchNames[5],
          codebase_id: ref.codebaseId, path_prefix: 'src', top_k: 20});
        expect(overflow.result.hits).toEqual([]);
        expect(overflow.result.sourceReferences).toEqual([]);
        expect(overflow.result.searchIncompleteReason).toBe('source_reference_limit_exceeded');
        expect(ledger.hasPriorLookupOf('source-chunk-100')).toBe(false);
        expect(ledger.hasPriorLookupOf('source-chunk-0')).toBe(true);
        const read = await callTool(server.tools, 'read_codebase_file', {file_path: 'src/Extra.c'});
        expect(read).toMatchObject({success: false, sourceReferences: [], unsupportedReason: 'source_reference_limit_exceeded'});
        expect(read.reference).toBeUndefined();
        for (const graphTool of ['query_code_graph', 'inspect_code_symbol']) {
          const graph = await callTool(server.tools, graphTool, {query: 'Extra', symbol: 'Extra'});
          expect(graph.references).toEqual([]);
          expect(graph.sourceReferences).toEqual([]);
        }
        const resolved = await callTool(server.tools, 'resolve_symbol', {symbol: batchNames[5]});
        expect(resolved.sourceReferences).toEqual([]);
        expect(resolved.results.flatMap((result: {candidates: unknown[]}) => result.candidates)).toEqual([]);
        expect(server.sourceUse.getSourceUseDecision()?.references).toHaveLength(100);
      } finally { fs.rmSync(tmpDir, {recursive: true, force: true}); }
    });

    it('keeps existing-only source authorization without a pending task or invented observations', () => {
      const {tools, sourceUse} = createTestServer({allowNewEvidence: false,
        codeAwareMode: 'provider_send', codebaseIds: ['app-codebase']});
      const actual = sourceUse.getSourceUseDecision();
      expect(actual).toMatchObject({status: 'not_needed', reasonCode: 'not_needed',
        selectedCodebaseIds: ['app-codebase'], attemptedTools: [], queriedCodebaseIds: [], usedCodebaseIds: [], references: []});
      expect(tools.has('search_codebase')).toBe(false);
      expect(tools.has('read_codebase_file')).toBe(false);
      expect(tools.has('list_codebases')).toBe(true);
      const invented = sanitizeSourceReference({referenceId: 'invented', codebaseId: 'app-codebase',
        filePath: 'src/Example.kt', lineRange: {start: 1, end: 2}, lookupKind: 'body'})!;
      const verification = verifySourceClaimBindings({actualSourceUseDecision: actual,
        conclusionContract: {schemaVersion: 'conclusion_contract_v1', mode: 'focused_answer',
          conclusions: [], clusters: [], evidenceChain: [], uncertainties: [], nextSteps: [],
          claims: [{id: 'claim', kind: 'causal', text: 'Source code proves this cause', references: []}],
          sourceReferences: [invented], sourceClaimBindings: [{claimId: 'claim', mechanismStatus: 'corroborated',
            sourceReferenceIds: [invented.id], traceEvidenceRefIds: []}]}});
      expect(verification.issues).toContainEqual(expect.objectContaining({code: 'source_reference_not_returned', severity: 'error'}));
    });

    it('creates pending state only from an active code-aware selection and returns defensive snapshots', () => {
      expect(createTestServer().sourceUse.getSourceUseDecision()).toBeUndefined();
      expect(createTestServer({
        codeAwareMode: 'off',
        codebaseIds: ['ignored-codebase'],
      }).sourceUse.getSourceUseDecision()).toBeUndefined();
      expect(createTestServer({
        codeAwareMode: 'metadata_only',
        codebaseIds: [],
      }).sourceUse.getSourceUseDecision()).toBeUndefined();

      const {sourceUse} = createTestServer({
        codeAwareMode: 'metadata_only',
        codebaseIds: ['app-codebase', 'app-codebase'],
      });
      const first = sourceUse.getSourceUseDecision()!;
      expect(first).toEqual({
        schemaVersion: 'source_use_decision@1',
        codeAwareMode: 'metadata_only',
        selectedCodebaseIds: ['app-codebase'],
        status: 'pending',
        attemptedTools: [],
        queriedCodebaseIds: [],
        usedCodebaseIds: [],
        references: [],
      });
      (first.selectedCodebaseIds as string[]).push('mutated-outside');
      expect(sourceUse.getSourceUseDecision()?.selectedCodebaseIds)
        .toEqual(['app-codebase']);
    });

    it('provides actual source execution scope even when no source decision exists', () => {
      const inactive = createTestServer({codeAwareMode: 'off', codebaseIds: ['ignored-codebase']}).sourceUse;
      expect(inactive.getSourceUseDecision()).toBeUndefined();
      expect(inactive.getSourceExecutionScope?.()).toEqual({codeAwareMode: 'off', selectedCodebaseIds: [],
        hasCodebaseAccess: false, analysisContextFingerprint: expect.any(String)});
      const {sourceUse} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: ['app-a', 'app-a']});
      const scope = sourceUse.getSourceExecutionScope?.()!;
      expect(scope).toEqual({codeAwareMode: 'metadata_only', selectedCodebaseIds: ['app-a'],
        hasCodebaseAccess: true, analysisContextFingerprint: expect.any(String), sourceDepth: 'locate'});
      scope.selectedCodebaseIds.push('other-source');
      scope.codeAwareMode = 'off';
      expect(sourceUse.getSourceExecutionScope?.()).toMatchObject({codeAwareMode: 'metadata_only', selectedCodebaseIds: ['app-a']});
    });

    it.each(['revoked', 'registry-unavailable'])('withholds source execution scope without throwing when authorization is %s', reason => {
      const fingerprint = jest.spyOn(resolvedAnalysisContext, 'analysisContextFingerprintOf').mockReturnValue('authorized');
      try {
        const {sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-a']});
        expect(sourceUse.getSourceExecutionScope?.()?.hasCodebaseAccess).toBe(true);
        if (reason === 'revoked') fingerprint.mockReturnValue('authorization-changed');
        else fingerprint.mockImplementation(() => {throw new Error('registry unavailable');});
        expect(() => sourceUse.getSourceExecutionScope?.()).not.toThrow();
        expect(sourceUse.getSourceExecutionScope?.()).toBeUndefined();
      } finally {fingerprint.mockRestore();}
    });

    it('caps metadata lookup, corroborates provider bodies, and reuses indexed hit ids for patch sketches', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-source-use-levels-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.writeFileSync(path.join(root, 'src', 'StartupHooks.kt'), 'class StartupHooks\n');
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({
          kind: 'app_source',
          displayName: 'App',
          rootPath: root,
          rootAuthorization: 'native_picker',
          pathFilters: ['src'],
          sendToProvider: true,
          ...scope,
        });
        const metadata = createTestServer({
          codeAwareMode: 'metadata_only',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          knowledgeScope: scope,
        });
        const provider = createTestServer({
          codeAwareMode: 'provider_send',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          knowledgeScope: scope,
        });

        await callTool(metadata.tools, 'read_codebase_file', {
          file_path: 'src/StartupHooks.kt',
        });
        await callTool(provider.tools, 'read_codebase_file', {
          file_path: 'src/StartupHooks.kt',
        });

        codebaseRegistry.activateIndexGeneration(ref.codebaseId, scope, ref.indexGeneration, {
          lastIngestStatus: 'ok',
          activeGeneration: 'codebase_2_indexed',
          contentFingerprint: 'a'.repeat(64),
          chunkCount: 1,
        });
        const ragStore = new RagStore(path.join(tmpDir, 'rag.json'));
        ragStore.addChunk({
          chunkId: 'indexed-startup-hooks',
          kind: 'app_source',
          registryOrigin: 'codebase_registry',
          codebaseId: ref.codebaseId,
          sourceGeneration: 'codebase_2_indexed',
          uri: `codebase://${ref.codebaseId}/src/StartupHooks.kt`,
          filePath: 'src/StartupHooks.kt',
          lineRange: {start: 1, end: 1},
          symbol: 'StartupHooks',
          snippet: 'class StartupHooks',
          indexedAt: Date.now(),
        }, scope);
        const indexedLedger = new CodeLookupLedger(
          'indexed-source-use-levels',
          2,
          path.join(tmpDir, 'indexed-ledger.jsonl'),
        );
        const indexed = createTestServer({
          codeAwareMode: 'provider_send',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          ragStore,
          knowledgeScope: scope,
          codeLookupLedger: indexedLedger,
          sourceDepth: 'mechanism',
        });
        const indexedResult = await callTool(indexed.tools, 'lookup_app_source', {
          query: 'StartupHooks',
        });
        const contextChunkIds = indexedResult.result.hits.map((hit: {chunkId: string}) => hit.chunkId);
        expect(contextChunkIds).toEqual(['indexed-startup-hooks']);
        const proposal = await callTool(indexed.tools, 'propose_patch', {
          context_chunk_ids: contextChunkIds,
          problem: 'Move startup work outside the selected startup interval.',
        });
        expect(proposal).toMatchObject({success: true, result: {
          patchStatus: 'sketch',
          targetFiles: [{codebaseId: ref.codebaseId, path: 'src/StartupHooks.kt'}],
          warnings: ['diff_not_supplied'],
        }});
        expect(indexedLedger.getEntries()).toEqual([
          expect.objectContaining({toolName: 'lookup_app_source', outcome: 'success',
            chunkIds: ['indexed-startup-hooks']}),
          expect.objectContaining({toolName: 'propose_patch', outcome: 'patch_sketch',
            chunkIds: ['indexed-startup-hooks']}),
        ]);
        expect(indexedResult.result.sourceReferences).toEqual(indexed.sourceUse.getSourceUseDecision()?.references);
        const resolved = await callTool(indexed.tools, 'resolve_symbol', {symbol: 'StartupHooks'});
        expect(resolved.sourceReferences).toEqual([expect.objectContaining({chunkId: 'indexed-startup-hooks', lookupKind: 'metadata'})]);
        expect(indexed.sourceUse.getSourceUseDecision()?.references).toEqual(expect.arrayContaining(resolved.sourceReferences));

        expect(metadata.sourceUse.getSourceUseDecision()).toEqual(expect.objectContaining({
          status: 'located',
          attemptedTools: ['read_codebase_file'],
          queriedCodebaseIds: [ref.codebaseId],
          usedCodebaseIds: [ref.codebaseId],
          references: [expect.objectContaining({lookupKind: 'metadata'})],
        }));
        expect(provider.sourceUse.getSourceUseDecision()).toEqual(expect.objectContaining({
          status: 'corroborated',
          attemptedTools: ['read_codebase_file'],
          queriedCodebaseIds: [ref.codebaseId],
          usedCodebaseIds: [ref.codebaseId],
          references: [expect.objectContaining({lookupKind: 'body'})],
        }));
        expect(indexed.sourceUse.getSourceUseDecision()).toEqual(expect.objectContaining({
          status: 'corroborated',
          references: expect.arrayContaining([expect.objectContaining({lookupKind: 'indexed'})]),
        }));
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('marks incomplete coverage with bounded safe reasons and complete empty search as not found', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-source-use-coverage-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.mkdirSync(path.join(root, 'private'), {recursive: true});
        fs.writeFileSync(
          path.join(root, 'src', 'StartupHooks.kt'),
          'SOURCE_USE_CANARY\nSOURCE_USE_CANARY\n',
        );
        fs.writeFileSync(path.join(root, 'private', 'Hidden.dart'), 'SOURCE_USE_CANARY\nHIDDEN_ONLY_CANARY\n');
        const registryPath = path.join(tmpDir, 'codebases.json');
        // The provider grant does not cover Dart: Hidden.dart is registered but withheld.
        const registered = new CodebaseRegistry(registryPath).register({
          kind: 'app_source',
          displayName: 'App',
          rootPath: root,
          rootAuthorization: 'native_picker',
          pathFilters: ['src', 'private'],
          sendToProvider: true,
          ...scope,
        });
        const envelope = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
        envelope.codebases[0].consent.grant.extensions = ['.java', '.kt'];
        fs.writeFileSync(registryPath, JSON.stringify(envelope));
        const codebaseRegistry = new CodebaseRegistry(registryPath);
        const ref = registered;
        const incomplete = createTestServer({
          codeAwareMode: 'provider_send',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          onDemandSourceAccess: new DeterministicFixtureSourceAccessService(codebaseRegistry),
          knowledgeScope: scope,
        });
        const complete = createTestServer({
          codeAwareMode: 'provider_send',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          onDemandSourceAccess: new DeterministicFixtureSourceAccessService(codebaseRegistry),
          knowledgeScope: scope,
        });

        // Only a withheld file matches: nothing located, coverage incomplete.
        await callTool(incomplete.tools, 'search_codebase', {
          query: 'HIDDEN_ONLY_CANARY',
          max_results: 1,
        });
        await callTool(complete.tools, 'search_codebase', {
          query: 'NO_SUCH_SOURCE_USE_CANARY',
        });

        expect(incomplete.sourceUse.getSourceUseDecision()).toEqual(expect.objectContaining({
          status: 'search_incomplete',
          reasonCode: 'search_incomplete',
          coverageComplete: false,
          incompleteReasons: expect.arrayContaining([expect.stringMatching(/^[a-z][a-z0-9_.:-]+$/)]),
        }));
        expect(complete.sourceUse.getSourceUseDecision()).toEqual(expect.objectContaining({
          status: 'not_found_complete',
          reasonCode: 'not_found_complete',
          coverageComplete: true,
        }));
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('derives source use only from actual calls: the run starts pending and a read decides it', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-source-use-actual-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.writeFileSync(path.join(root, 'src', 'StartupHooks.kt'), 'class StartupHooks\n');
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({kind: 'app_source', displayName: 'App', rootPath: root,
          rootAuthorization: 'native_picker', pathFilters: ['src'], sendToProvider: true, ...scope});
        const run = createTestServer({sceneType: 'general', codeAwareMode: 'provider_send',
          codebaseIds: [ref.codebaseId], codebaseRegistry, knowledgeScope: scope});
        expect(run.tools.has('record_source_use_decision')).toBe(false);
        expect(run.sourceUse.getSourceUseDecision()?.status).toBe('pending');
        await callTool(run.tools, 'read_codebase_file', {file_path: 'src/StartupHooks.kt'});
        expect(run.sourceUse.getSourceUseDecision()?.status).toBe('corroborated');

        // A run that may acquire nothing starts at not_needed; the model never sets it.
        const existingOnly = createTestServer({codeAwareMode: 'provider_send', codebaseIds: [ref.codebaseId],
          codebaseRegistry, knowledgeScope: scope, allowNewEvidence: false});
        expect(existingOnly.sourceUse.getSourceUseDecision()).toMatchObject({status: 'not_needed', reasonCode: 'not_needed'});
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });
  });

  describe('on-demand codebase access', () => {
    it('says once per run how deep source access may go, only when source can be read', () => {
      const depthLines = (updates: any[]) => updates.filter(update => update.type === 'progress' &&
        String(update.content?.message ?? '').startsWith('本轮源码深度'));
      const capable = capableCodebaseRegistry(['app-codebase']);
      const run = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-codebase'],
        codebaseRegistry: capable, sourceDepth: 'mechanism'});
      expect(depthLines(run.emittedUpdates).map(update => update.content.message))
        .toEqual(['本轮源码深度：机制分析（按你的选择；最多可检索 16 次、读取 12 次）']);
      const english = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-codebase'],
        codebaseRegistry: capable, sourceDepth: 'mechanism', outputLanguage: 'en'});
      expect(english.emittedUpdates).toContainEqual(expect.objectContaining({
        content: expect.objectContaining({message: expect.stringContaining('budget: up to 16 searches and 12 reads')}),
      }));
      // How auto decided is stated, and stored with the run's source use.
      const auto = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-codebase'], codebaseRegistry: capable,
        sourceDepthDecision: {requested: 'auto', effective: 'locate', origin: 'intent'}});
      expect(depthLines(auto.emittedUpdates).map(update => update.content.message))
        .toEqual([expect.stringMatching(/^本轮源码深度：快速定位（智能判断；/)]);
      expect(auto.sourceUse.getSourceUseDecision()?.depth).toEqual({requested: 'auto', effective: 'locate', origin: 'intent'});
      expect(auto.sourceUse.getSourceExecutionScope?.()?.sourceDepth).toBe('locate');
      expect(depthLines(createTestServer().emittedUpdates)).toEqual([]);
      expect(depthLines(createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-codebase'],
        codebaseRegistry: capable, allowNewEvidence: false}).emittedUpdates)).toEqual([]);
    });

    it('locates a trace anchor as located-only references within the run locate budget', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-locate-anchor-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.writeFileSync(path.join(root, 'src', 'StartupHooks.kt'),
          'object StartupHooks {\n  fun init() {\n    Trace.beginSection("App#initSdk")\n  }\n}\n');
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({kind: 'app_source', displayName: 'App', rootPath: root,
          rootAuthorization: 'native_picker', sendToProvider: true, ...scope});
        const ledger = new CodeLookupLedger('locate-anchor', 1, path.join(tmpDir, 'ledger.jsonl'));
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [ref.codebaseId],
          codebaseRegistry, knowledgeScope: scope, codeLookupLedger: ledger, sourceDepthPolicy: locatePolicy({locates: 1})});

        const located = await callTool(tools, 'locate_trace_anchor', {anchor: 'App#initSdk', anchor_kind: 'slice'});
        expect(located).toMatchObject({success: true, budget: expect.objectContaining({locatesLeft: 0, searchesLeft: 4})});
        expect(located.matches[0]).toMatchObject({filePath: 'src/StartupHooks.kt', matchedBy: 'trace_call', matchLines: [3]});
        expect(located.matches[0]).not.toHaveProperty('referenceId');
        expect(located.sourceReferences).toEqual([expect.objectContaining({lookupKind: 'search_hit', filePath: 'src/StartupHooks.kt'})]);
        // A locate finds code; it never decides absence or delivers a body as evidence.
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'located', attemptedTools: ['locate_trace_anchor']});
        expect(ledger.getEntries()).toEqual([expect.objectContaining({toolName: 'locate_trace_anchor', outcome: 'success'})]);
        // External surfaces get the same path-free projection as a search.
        const projected = projectToolResultForExternalSurface('locate_trace_anchor', located) as any;
        expect(projected.sourceRefs).toEqual([expect.objectContaining({filePathHash: expect.any(String)})]);
        expect(JSON.stringify(projected)).not.toContain('StartupHooks');

        // A framework slice with no app override searches and spends nothing.
        const framework = await callTool(tools, 'locate_trace_anchor', {anchor: 'Choreographer#doFrame', anchor_kind: 'slice'});
        expect(framework).toMatchObject({success: true, matches: [], searchesRun: 0,
          framework: {implementation: 'aosp', overrides: []}});

        const raw = await tools.get('locate_trace_anchor')!.handler({anchor: 'App#initSdk', anchor_kind: 'slice'});
        expect(JSON.parse(raw.content[0].text)).toMatchObject({success: false,
          unsupportedReason: 'source_locate_budget_exceeded', action_required: 'continue_with_existing_source_evidence'});
        expect(isPolicyRefusalResult(raw)).toBe(true);
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('finds files by name as relative paths without issuing source references', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-find-files-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, 'src', 'ui'), {recursive: true});
        fs.writeFileSync(path.join(root, 'src', 'ui', 'RenderThread.kt'), 'class RenderThread\n');
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({kind: 'app_source', displayName: 'App', rootPath: root,
          rootAuthorization: 'native_picker', pathFilters: ['src'], sendToProvider: true, ...scope});
        const ledger = new CodeLookupLedger('find-files', 2, path.join(tmpDir, 'ledger.jsonl'));
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: [ref.codebaseId],
          codebaseRegistry, codeLookupLedger: ledger, knowledgeScope: scope});

        const found = await callTool(tools, 'find_codebase_files', {pattern: 'RenderThread'});

        expect(found).toEqual(expect.objectContaining({success: true, dataTrust: 'untrusted_retrieved_data',
          files: [{filePath: 'src/ui/RenderThread.kt'}], coverageComplete: true, moreResults: false}));
        expect(found).not.toHaveProperty('sourceReferences');
        expect(JSON.stringify(found)).not.toContain(root);
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted', references: [],
          attemptedTools: ['find_codebase_files'], queriedCodebaseIds: [ref.codebaseId]});
        expect(ledger.getEntries()).toEqual([expect.objectContaining({toolName: 'find_codebase_files',
          outcome: 'success', returnedReferenceCount: 0})]);
        const projected = projectToolResultForExternalSurface('find_codebase_files', {
          content: [{type: 'text', text: JSON.stringify(found)}]}) as Record<string, unknown>;
        expect(JSON.stringify(projected)).not.toContain('RenderThread');
        expect(projected).toEqual(expect.objectContaining({fileRefs: [{filePathHash: expect.any(String)}]}));
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('keeps snippet provenance for the one numbered body in external projections', async () => {
      const sourceAccess = {
        read: jest.fn(),
        find: jest.fn(),
        search: jest.fn(async () => ({
          success: true, codebaseId: 'app-a', truncated: false, coverageComplete: true,
          matches: [{referenceId: 'source-numbered', codebaseId: 'app-a', filePath: 'src/A.kt',
            lineRange: {start: 4, end: 5}, matchLines: [4], text: 'alpha\nbeta'}],
        })),
      };
      const {tools} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-a'],
        onDemandSourceAccess: sourceAccess as any});

      const search = await callTool(tools, 'search_codebase', {query: 'alpha'});
      const projected = projectToolResultForExternalSurface('search_codebase', {
        content: [{type: 'text', text: JSON.stringify(search)}]}) as {sourceRefs: Array<Record<string, unknown>>};

      expect(search.matches[0].numberedText).toBe('4: alpha\n5: beta');
      expect(projected.sourceRefs[0]).toEqual(expect.objectContaining({
        snippetHash: expect.any(String), snippetLength: '4: alpha\n5: beta'.length}));
      expect(JSON.stringify(projected)).not.toContain('alpha');
    });

    it.each(['search_codebase', 'read_codebase_file', 'find_codebase_files'] as const)(
      'lets only a path-free code escape a thrown %s failure', async toolName => {
        const failure = async () => {
          throw new Error('EACCES: permission denied, open /private/registered/root/src/Secret.kt');
        };
        const {tools} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-a'],
          onDemandSourceAccess: {search: jest.fn(failure), read: jest.fn(failure), find: jest.fn(failure)} as any});
        const params = toolName === 'read_codebase_file' ? {file_path: 'src/Secret.kt'}
          : toolName === 'find_codebase_files' ? {pattern: 'Secret'} : {query: 'Secret'};

        const error = await callTool(tools, toolName, params).then(() => undefined, (thrown: Error) => thrown);

        expect(error?.message).toBe('source_tool_failed');
      });

    it('keeps source access bounded while retaining other authorized capabilities', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bounded-source-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.writeFileSync(path.join(root, 'src', 'StartupHooks.kt'), [
          'class StartupHooks {',
          '  fun installTracing() = Unit',
          '}',
        ].join('\n'));
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({
          kind: 'app_source',
          displayName: 'App',
          rootPath: root,
          rootAuthorization: 'native_picker',
          pathFilters: ['src'],
          sendToProvider: true,
          ...scope,
        });
        const ledger = new CodeLookupLedger(
          'bounded-source-test',
          2,
          path.join(tmpDir, 'ledger.jsonl'),
        );
        const {tools} = createTestServer({
          lightweight: true,
          conversationTraceAttached: false,
          codeAwareMode: 'provider_send',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          codeLookupLedger: ledger,
          knowledgeScope: scope,
          sourceDepth: 'locate',
        });

        expect([...tools.keys()]).toEqual(expect.arrayContaining([
          'list_codebases',
          'read_codebase_file',
          'search_codebase',
        ]));
        expect(tools.has('execute_sql')).toBe(false);
        expect(tools.has('query_code_graph')).toBe(false);
        // The locate depth allows 4 searches and 3 reads per run.
        for (let i = 0; i < 4; i++) {
          expect(await callTool(tools, 'search_codebase', {
            query: 'installTracing',
          })).toEqual(expect.objectContaining({success: true}));
        }
        expect(await callTool(tools, 'search_codebase', {
          query: 'StartupHooks',
        })).toEqual(expect.objectContaining({
          success: false,
          unsupportedReason: 'source_search_budget_exceeded',
          budget: expect.objectContaining({searchesLeft: 0, readsLeft: 3}),
        }));

        for (let i = 0; i < 3; i++) {
          expect(await callTool(tools, 'read_codebase_file', {
            file_path: 'src/StartupHooks.kt',
            start_line: 1,
            max_lines: 3,
          })).toEqual(expect.objectContaining({success: true}));
        }
        expect(await callTool(tools, 'read_codebase_file', {
          file_path: 'src/StartupHooks.kt',
          start_line: 1,
          max_lines: 3,
        })).toEqual(expect.objectContaining({
          success: false,
          unsupportedReason: 'source_read_budget_exceeded',
        }));
        expect(ledger.getEntries()).toEqual(expect.arrayContaining([
          expect.objectContaining({toolName: 'search_codebase', outcome: 'success'}),
          expect.objectContaining({toolName: 'search_codebase', outcome: 'budget_exceeded'}),
          expect.objectContaining({toolName: 'read_codebase_file', outcome: 'budget_exceeded'}),
        ]));
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('registers provider-sent search bodies for outbound echo redaction', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-on-demand-search-echo-'));
      const sessionId = 'on-demand-search-echo';
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        const sourceBody = 'const ON_DEMAND_SEARCH_ECHO_CANARY = true;';
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.writeFileSync(path.join(root, 'src', 'SearchGuard.kt'), sourceBody);
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({
          kind: 'app_source',
          displayName: 'App',
          rootPath: root,
          rootAuthorization: 'native_picker',
          pathFilters: ['src'],
          sendToProvider: true,
          ...scope,
        });
        const {tools} = createTestServer({
          codeAwareMode: 'provider_send',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          knowledgeScope: scope,
          sessionId,
        });

        const search = await callTool(tools, 'search_codebase', {
          query: 'ON_DEMAND_SEARCH_ECHO_CANARY',
        });
        const reference = search.matches[0];
        const projected = sanitizeCodeAwareText(sessionId, `Model echoed: ${reference.numberedText}`);

        expect(search).toEqual(expect.objectContaining({success: true}));
        expect(projected).not.toContain('ON_DEMAND_SEARCH_ECHO_CANARY');
        expect(projected).toContain(
          `[Code: ${reference.id} @ src/SearchGuard.kt:1-1]`,
        );
      } finally {
        clearCodeAwareOutputGuards(sessionId);
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('registers provider-sent read bodies for outbound echo redaction', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-on-demand-read-echo-'));
      const sessionId = 'on-demand-read-echo';
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        const sourceBody = 'const ON_DEMAND_READ_ECHO_CANARY = true;';
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.writeFileSync(path.join(root, 'src', 'ReadGuard.kt'), sourceBody);
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({
          kind: 'app_source',
          displayName: 'App',
          rootPath: root,
          rootAuthorization: 'native_picker',
          pathFilters: ['src'],
          sendToProvider: true,
          ...scope,
        });
        const {tools} = createTestServer({
          codeAwareMode: 'provider_send',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          knowledgeScope: scope,
          sessionId,
        });

        const read = await callTool(tools, 'read_codebase_file', {
          file_path: 'src/ReadGuard.kt',
        });
        const reference = read.reference;
        const projected = sanitizeCodeAwareText(sessionId, `Model echoed: ${reference.numberedText}`);

        expect(read).toEqual(expect.objectContaining({success: true}));
        expect(projected).not.toContain('ON_DEMAND_READ_ECHO_CANARY');
        expect(projected).toContain(
          `[Code: ${reference.id} @ src/ReadGuard.kt:1-1]`,
        );
        const echoedPayload = projectPrivateStructuredValue(sessionId, {
          type: 'progress',
          message: `Model echoed: ${reference.numberedText}`,
        });
        expect(JSON.stringify(echoedPayload)).not.toContain(
          'ON_DEMAND_READ_ECHO_CANARY',
        );
        expect(echoedPayload.message).toContain('[Code:');
      } finally {
        clearCodeAwareOutputGuards(sessionId);
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('searches and reads a selected local source tree without an active index', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-on-demand-source-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.writeFileSync(path.join(root, 'src', 'StartupHooks.kt'), [
          'class StartupHooks {',
          '  fun installTracing() = Unit',
          '}',
        ].join('\n'));
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({
          kind: 'app_source',
          displayName: 'App',
          rootPath: root,
          rootAuthorization: 'native_picker',
          pathFilters: ['src'],
          sendToProvider: true,
          ...scope,
        });
        const ledger = new CodeLookupLedger(
          'on-demand-test',
          2,
          path.join(tmpDir, 'ledger.jsonl'),
        );
        const {tools} = createTestServer({
          codeAwareMode: 'provider_send',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          codeLookupLedger: ledger,
          knowledgeScope: scope,
        });

        const listed = await callTool(tools, 'list_codebases');
        const search = await callTool(tools, 'search_codebase', {
          query: 'installTracing',
        });
        const read = await callTool(tools, 'read_codebase_file', {
          codebase_id: ref.codebaseId,
          file_path: 'src/StartupHooks.kt',
          start_line: 1,
          max_lines: 3,
        });

        expect(listed.codebases).toEqual([
          expect.objectContaining({
            codebaseId: ref.codebaseId,
            rootAvailable: true,
            chunkCount: 0,
          }),
        ]);
        expect(listed.codebases[0]).not.toHaveProperty('activeGeneration');
        expect(search).toEqual(expect.objectContaining({
          success: true,
          dataTrust: 'untrusted_retrieved_data',
          // One numbered body with the match line and its context.
          matches: [expect.objectContaining({
            filePath: 'src/StartupHooks.kt',
            lineRange: {start: 1, end: 3},
            matchLines: [2],
            numberedText: '1: class StartupHooks {\n2:   fun installTracing() = Unit\n3: }',
          })],
        }));
        expect(search.matches[0]).not.toHaveProperty('text');
        // A hit locates code under the one id the model can cite.
        expect(search.matches[0]).not.toHaveProperty('referenceId');
        expect(search.matches[0].id).toBe(search.sourceReferences[0].id);
        expect(search.sourceReferences[0]).toMatchObject({lookupKind: 'search_hit'});
        expect(search.sourceReferences[0]).not.toHaveProperty('referenceId');
        // Either backend covers every selected file; only fidelity differs.
        expect(search).toEqual(expect.objectContaining({coverageComplete: true}));
        expect(search).not.toHaveProperty('searchIncompleteReason');
        expect([search.backend, search.enumerationBackend, search.backendFidelity]).toEqual(
          search.backendFidelity === 'exact' ? ['ripgrep', 'ripgrep', 'exact'] : ['node', 'node-walk', 'degraded']);
        expect(read).toEqual(expect.objectContaining({
          success: true,
          dataTrust: 'untrusted_retrieved_data',
          reference: expect.objectContaining({
            filePath: 'src/StartupHooks.kt',
            lineRange: {start: 1, end: 3},
          }),
        }));
        expect(JSON.stringify({search, read})).not.toContain(root);
        expect(ledger.getEntries()).toEqual([
          expect.objectContaining({
            toolName: 'search_codebase',
            chunkIds: [],
            outcome: 'success',
            returnedReferenceCount: 1,
          }),
          expect.objectContaining({
            toolName: 'read_codebase_file',
            chunkIds: [],
            outcome: 'success',
            returnedReferenceCount: 1,
          }),
        ]);
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('requires explicit codebase_id for graph tools across two roots while search remains available without an index', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-code-graph-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const rootA = path.join(tmpDir, 'app-a');
        const rootB = path.join(tmpDir, 'app-b');
        fs.mkdirSync(path.join(rootA, 'src'), {recursive: true});
        fs.mkdirSync(path.join(rootB, 'src'), {recursive: true});
        fs.writeFileSync(path.join(rootA, 'src', 'StartupHooks.kt'), 'class StartupHooks\n');
        fs.writeFileSync(path.join(rootB, 'src', 'StartupHooks.kt'), 'class StartupHooks\n');
        // Both have a GitNexus index; neither has a SmartPerfetto index.
        fs.mkdirSync(path.join(rootA, '.gitnexus'));
        fs.mkdirSync(path.join(rootB, '.gitnexus'));
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const refA = codebaseRegistry.register({
          kind: 'app_source',
          displayName: 'App A',
          rootPath: rootA,
          rootAuthorization: 'native_picker',
          pathFilters: ['src'],
          sendToProvider: true,
          ...scope,
        });
        const refB = codebaseRegistry.register({
          kind: 'app_source',
          displayName: 'App B',
          rootPath: rootB,
          rootAuthorization: 'native_picker',
          pathFilters: ['src'],
          sendToProvider: true,
          ...scope,
        });
        const graphResult = (codebaseId: string): CodeGraphNavigationResult => ({
          success: true,
          codebaseId,
          references: [{
            referenceId: `graph-${codebaseId}`,
            codebaseId,
            filePath: 'src/StartupHooks.kt',
            lineRange: {start: 1, end: 1},
            symbol: 'StartupHooks',
            kind: 'class',
          }],
          processes: [{name: 'StartupFlow'}],
          graph: {engine: 'gitnexus', freshness: 'stale', verificationRequired: true},
          truncated: false,
        });
        const codeGraphNavigator: CodeGraphNavigator = {
          query: jest.fn<CodeGraphNavigator['query']>(async input => graphResult(input.codebaseId)),
          inspectSymbol: jest.fn<CodeGraphNavigator['inspectSymbol']>(async input => graphResult(input.codebaseId)),
        };
        const ledger = new CodeLookupLedger(
          'graph-test',
          2,
          path.join(tmpDir, 'ledger.jsonl'),
        );
        const {tools, sourceUse} = createTestServer({
          codeAwareMode: 'metadata_only',
          codebaseIds: [refA.codebaseId, refB.codebaseId],
          codebaseRegistry,
          codeGraphNavigator,
          codeLookupLedger: ledger,
          onDemandSourceAccess: new DeterministicFixtureSourceAccessService(codebaseRegistry),
          knowledgeScope: scope,
        });

        expect(tools.has('search_codebase')).toBe(true);
        expect(tools.has('read_codebase_file')).toBe(true);
        expect(JSON.stringify(tools.get('query_code_graph')?.schema)).toContain('max_results');
        expect(JSON.stringify(tools.get('inspect_code_symbol')?.schema)).toContain('max_relations');
        expect(await callTool(tools, 'search_codebase', {
          codebase_id: refA.codebaseId,
          query: 'StartupHooks',
        })).toEqual(expect.objectContaining({
          success: true,
          matches: [expect.objectContaining({filePath: 'src/StartupHooks.kt'})],
        }));
        expect(await callTool(tools, 'query_code_graph', {
          query: 'StartupHooks',
        })).toEqual(expect.objectContaining({
          success: false,
          unsupportedReason: 'whitelisted_codebase_id_required',
        }));

        const query = await callTool(tools, 'query_code_graph', {
          codebase_id: refB.codebaseId,
          query: 'StartupHooks',
          max_results: 4,
        });
        const inspect = await callTool(tools, 'inspect_code_symbol', {
          codebase_id: refB.codebaseId,
          symbol: 'StartupHooks',
          file_path: 'src/StartupHooks.kt',
          max_relations: 3,
        });

        expect(codeGraphNavigator.query).toHaveBeenCalledWith(expect.objectContaining({
          codebaseId: refB.codebaseId,
          limit: 4,
        }));
        expect(codeGraphNavigator.inspectSymbol).toHaveBeenCalledWith(expect.objectContaining({
          codebaseId: refB.codebaseId,
          filePath: 'src/StartupHooks.kt',
          limit: 3,
        }));
        expect(query).toEqual(expect.objectContaining({
          success: true,
          dataTrust: 'untrusted_retrieved_data',
          references: [expect.objectContaining({
            codebaseId: refB.codebaseId,
            filePath: 'src/StartupHooks.kt',
          })],
          graph: {engine: 'gitnexus', freshness: 'stale', verificationRequired: true},
        }));
        // One copyable id: the item's issued id, not the navigator's internal one.
        expect(inspect.references[0]).not.toHaveProperty('referenceId');
        expect(inspect.references[0].id).toBe(inspect.sourceReferences[0].id);
        expect(query.sourceReferences).toEqual(inspect.sourceReferences);
        expect(query.sourceReferences[0]).toMatchObject({lookupKind: 'graph', id: expect.stringMatching(/^source-ref-v1-/)});
        expect(sourceUse.getSourceUseDecision()).toEqual(expect.objectContaining({
          status: 'located',
          references: expect.arrayContaining([
            expect.objectContaining({lookupKind: 'graph', codebaseId: refB.codebaseId}),
          ]),
        }));
        expect(ledger.getEntries()).toEqual(expect.arrayContaining([
          expect.objectContaining({
            toolName: 'search_codebase',
            outcome: 'success',
            returnedReferenceCount: 1,
          }),
          expect.objectContaining({
            toolName: 'query_code_graph',
            codebaseId: refB.codebaseId,
            outcome: 'success',
            returnedReferenceCount: 1,
          }),
          expect.objectContaining({
            toolName: 'inspect_code_symbol',
            codebaseId: refB.codebaseId,
            outcome: 'success',
            returnedReferenceCount: 1,
          }),
        ]));
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('honors the remaining metadata token budget for graph navigation', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-code-graph-budget-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.mkdirSync(path.join(root, '.gitnexus'));
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({
          kind: 'app_source',
          displayName: 'App',
          rootPath: root,
          rootAuthorization: 'native_picker',
          pathFilters: ['src'],
          sendToProvider: true,
          ...scope,
        });
        const codeGraphNavigator: CodeGraphNavigator = {
          query: jest.fn<CodeGraphNavigator['query']>(async () => ({
            success: true,
            codebaseId: ref.codebaseId,
            references: [{
              referenceId: 'graph-big',
              codebaseId: ref.codebaseId,
              filePath: 'src/StartupHooks.kt',
              symbol: 'StartupHooks'.repeat(30),
            }],
            processes: [{name: 'StartupFlow'.repeat(30)}],
            graph: {engine: 'gitnexus', freshness: 'current', verificationRequired: true},
            truncated: false,
          })),
          inspectSymbol: jest.fn<CodeGraphNavigator['inspectSymbol']>(async () => {
            throw new Error('not used');
          }),
        };
        const ledger = new CodeLookupLedger(
          'graph-budget-test',
          2,
          path.join(tmpDir, 'ledger.jsonl'),
        );
        const {tools} = createTestServer({
          codeAwareMode: 'metadata_only',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          codeGraphNavigator,
          codeLookupLedger: ledger,
          knowledgeScope: scope,
          sourceDepthPolicy: locatePolicy({tokens: 20}),
        });

        await expect(callTool(tools, 'query_code_graph', {
          query: 'StartupHooks',
        })).resolves.toEqual(expect.objectContaining({
          success: false,
          unsupportedReason: 'budget_exceeded',
          references: [],
        }));
        expect(ledger.getEntries()).toEqual([
          expect.objectContaining({
            toolName: 'query_code_graph',
            outcome: 'budget_exceeded',
            returnedReferenceCount: 0,
          }),
        ]);
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });
  });

  describe('document collection knowledge', () => {
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const knowledgePolicy = (knowledge: {tokens?: number; part_chars?: number; searches?: number} = {}) =>
      parseSourceDepthPolicy({
        schema_version: 'source_depth_policy@1',
        depths: {
          locate: {searches: 4, reads: 3, locates: 2, max_read_lines: 80, tokens: 12_000},
          mechanism: {searches: 16, reads: 12, locates: 6, max_read_lines: 200, tokens: 60_000},
        },
        knowledge: {tokens: knowledge.tokens ?? 12_000, searches: knowledge.searches ?? 8, reads: 8,
          part_chars: knowledge.part_chars ?? 4_000},
      });

    async function withCollection<T>(
      options: {sendToProvider?: boolean; files?: Record<string, string>},
      run: (fixture: {
        registry: ExternalKnowledgeSourceRegistry;
        store: DocumentCollectionStore;
        sourceId: string;
        ingest: () => Promise<unknown>;
      }) => Promise<T>,
    ): Promise<T> {
      const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-document-collection-')));
      const previousRoots = process.env.SMARTPERFETTO_KNOWLEDGE_ROOTS;
      try {
        const docsRoot = path.join(tmpDir, 'docs');
        fs.mkdirSync(docsRoot);
        process.env.SMARTPERFETTO_KNOWLEDGE_ROOTS = docsRoot;
        for (const [relativePath, content] of Object.entries(options.files ?? {
          'render/compositor.md': [
            '# Render framework',
            '',
            '## XRenderCompositorWorker',
            '',
            'XRenderCompositorWorker composes every frame for the team render framework.',
            'It waits on the frame fence before composing.',
          ].join('\n'),
        })) {
          fs.mkdirSync(path.dirname(path.join(docsRoot, relativePath)), {recursive: true});
          fs.writeFileSync(path.join(docsRoot, relativePath), content);
        }
        const registry = new ExternalKnowledgeSourceRegistry(path.join(tmpDir, 'sources.json'));
        const store = new DocumentCollectionStore(path.join(tmpDir, 'index'));
        const source = registry.register({
          kind: 'document_collection',
          displayName: 'Team render docs',
          description: 'Internal render framework and trace tag notes',
          rootRealpath: docsRoot,
          revision: 'content-initial',
          contentFingerprint: 'initial',
          dirty: false,
          rightsAcknowledged: true,
          sendToProvider: options.sendToProvider ?? true,
          consentedBy: 'user-a',
          scope,
        });
        const ingester = new DocumentCollectionIngester(registry, store);
        const ingest = () => ingester.ingest(source.sourceId, scope);
        await ingest();
        return await run({registry, store, sourceId: source.sourceId, ingest});
      } finally {
        if (previousRoots === undefined) delete process.env.SMARTPERFETTO_KNOWLEDGE_ROOTS;
        else process.env.SMARTPERFETTO_KNOWLEDGE_ROOTS = previousRoots;
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    }

    // Whatever the last run delivered from its document collections, by tools map.
    const knowledgeUseByTools = new WeakMap<Map<string, ToolDef>, ReturnType<typeof createTestServer>['sourceUse']>();
    const knowledgeServerUse = (tools: Map<string, ToolDef>) =>
      knowledgeUseByTools.get(tools)?.getKnowledgeUse?.()?.sources[0];

    function knowledgeServer(
      fixture: {registry: ExternalKnowledgeSourceRegistry; store: DocumentCollectionStore; sourceId: string},
      extra: Partial<Parameters<typeof createTestServer>[0]> = {},
    ) {
      const server = createTestServer({
        externalKnowledgeRegistry: fixture.registry,
        documentCollectionStore: fixture.store,
        knowledgeSourceIds: [fixture.sourceId],
        knowledgeScope: scope,
        sessionId: 'knowledge-session',
        ...extra,
      });
      knowledgeUseByTools.set(server.tools, server.sourceUse);
      return server;
    }

    it('registers background tools only for a selected, consented, indexed collection', async () => {
      await withCollection({}, async fixture => {
        const {tools, toolDefinitions, sourceAuthorization} = knowledgeServer(fixture);
        expect(tools.has('search_knowledge')).toBe(true);
        expect(tools.has('read_knowledge_section')).toBe(true);
        expect(toolDefinitions.filter(definition => definition.name.endsWith('_knowledge') ||
          definition.name === 'read_knowledge_section').map(definition => [definition.name, definition.evidenceEffect]))
          .toEqual(expect.arrayContaining([['search_knowledge', 'background'], ['read_knowledge_section', 'background']]));
        expect(sourceAuthorization.knowledgeAuthorization).toEqual({knowledgeBases: [{
          id: fixture.sourceId, displayName: 'Team render docs',
          description: 'Internal render framework and trace tag notes',
          kind: 'document_collection', activeIndex: true,
        }]});
        // The source view itself carries no knowledge field.
        expect(sourceAuthorization.codebases).toEqual([]);
        expect(tools.has('lookup_blog_knowledge')).toBe(false);
        expect(createTestServer().tools.has('search_knowledge')).toBe(false);
      });
      await withCollection({sendToProvider: false}, async fixture => {
        expect(knowledgeServer(fixture).tools.has('search_knowledge')).toBe(false);
      });
    });

    it('stays callable under existing_only, where trace acquisition is not', async () => {
      await withCollection({}, async fixture => {
        const {tools} = knowledgeServer(fixture, {allowNewEvidence: false});
        expect(tools.has('execute_sql')).toBe(false);
        const result = await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'});
        expect(result.success).toBe(true);
        expect(result.hits.length).toBeGreaterThan(0);
      });
    });

    it('issues an opaque kref for each delivered hit, reads its section and never resends a part', async () => {
      await withCollection({}, async fixture => {
        const sink = createNoopAttributionSink();
        const {tools} = withEffectiveRuntimeRegistrySnapshot(createRuntimeRegistrySnapshotForTest() as never,
          () => knowledgeServer(fixture, {runManifestAttributionSink: sink}));
        const search = await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'});
        expect(search).toMatchObject({success: true, dataTrust: 'untrusted_retrieved_data'});
        const hit = search.hits[0];
        expect(hit).toMatchObject({
          knowledgeBaseId: fixture.sourceId,
          title: 'Render framework',
          relativePath: 'render/compositor.md',
          lineRange: {start: expect.any(Number), end: expect.any(Number)},
        });
        expect(hit.id).toMatch(/^kref-[0-9a-f-]{36}$/);
        expect(hit.excerpt).toContain('XRenderCompositorWorker composes every frame');
        expect(sink.recordInjection).toHaveBeenCalledWith('knowledgeDocs', expect.stringContaining(fixture.sourceId),
          expect.any(String));
        // The same hit keeps its id.
        expect((await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'})).hits[0].id).toBe(hit.id);

        const read = await callTool(tools, 'read_knowledge_section', {reference_id: hit.id});
        expect(read).toMatchObject({success: true, part: 1, partCount: 1,
          reference: {id: hit.id, knowledgeBaseId: fixture.sourceId, relativePath: 'render/compositor.md'}});
        expect(read.text).toContain('It waits on the frame fence');
        const tokensAfterRead = read.budget.tokensLeft;
        const again = await callTool(tools, 'read_knowledge_section', {reference_id: hit.id});
        expect(again).toMatchObject({success: true, alreadyDelivered: true, part: 1, partCount: 1});
        expect(again.text).toBeUndefined();
        expect(JSON.stringify(again)).not.toContain('Render framework');
        expect(again.budget.tokensLeft).toBe(tokensAfterRead);

        const forged = await tools.get('read_knowledge_section')!.handler({reference_id: 'kref-00000000-0000-0000-0000-000000000000'});
        expect(isPolicyRefusalResult(forged)).toBe(true);
        expect(JSON.parse(forged.content[0].text)).toMatchObject({
          action_required: 'use_reference_id_from_search_knowledge'});
        const outOfRange = await tools.get('read_knowledge_section')!.handler({reference_id: hit.id, part: 5});
        expect(isPolicyRefusalResult(outOfRange)).toBe(true);
        expect(JSON.parse(outOfRange.content[0].text)).toMatchObject({partCount: 1});

        // A kref never resolves in another run.
        const other = knowledgeServer(fixture);
        expect(isPolicyRefusalResult(await other.tools.get('read_knowledge_section')!.handler({reference_id: hit.id})))
          .toBe(true);
        const unselected = await tools.get('search_knowledge')!.handler({query: 'frame', knowledge_base_id: 'eks_' + '0'.repeat(24)});
        expect(isPolicyRefusalResult(unselected)).toBe(true);
      });
    });

    it('reads a long section in deterministic parts', async () => {
      const body = Array.from({length: 40}, (_, index) => `Line ${index} of the XRenderCompositorWorker notes.`).join('\n');
      await withCollection({files: {'long.md': `# Long\n\n${body}\n`}}, async fixture => {
        const {tools} = knowledgeServer(fixture, {sourceDepthPolicy: knowledgePolicy({part_chars: 400})});
        const [hit] = (await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'})).hits;
        const first = await callTool(tools, 'read_knowledge_section', {reference_id: hit.id});
        expect(first.partCount).toBeGreaterThan(1);
        expect(first.text.length).toBeLessThanOrEqual(400);
        const second = await callTool(tools, 'read_knowledge_section', {reference_id: hit.id, part: 2});
        expect(second.part).toBe(2);
        expect(second.text).not.toBe(first.text);
        expect(second.reference.lineRange).toEqual(first.reference.lineRange);
      });
    });

    it('truncates to the knowledge budget rather than refusing whole', async () => {
      const body = Array.from({length: 60}, (_, index) => `XRenderCompositorWorker step ${index} waits on its fence.`).join('\n');
      await withCollection({files: {'long.md': `# Long\n\n${body}\n`}}, async fixture => {
        const {tools} = knowledgeServer(fixture, {sourceDepthPolicy: knowledgePolicy({tokens: 260, part_chars: 1000})});
        const search = await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker', max_results: 3});
        expect(search.success).toBe(true);
        expect(search.hits.length).toBeGreaterThan(0);
        const read = await callTool(tools, 'read_knowledge_section', {reference_id: search.hits[0].id});
        expect(read).toMatchObject({success: true, truncated: true, budgetExhausted: true});
        expect(read.budget.tokensLeft).toBeLessThan(20);
        // The cut part is final for the run: neither re-sent nor charged again.
        const again = await callTool(tools, 'read_knowledge_section', {reference_id: search.hits[0].id});
        expect(again).toMatchObject({success: true, alreadyDelivered: true, truncated: true, budgetExhausted: true,
          part: 1, budget: read.budget});
        expect(again.text).toBeUndefined();
        const exhausted = await tools.get('read_knowledge_section')!.handler({reference_id: search.hits[0].id, part: 2});
        expect(isPolicyRefusalResult(exhausted)).toBe(true);
        expect(JSON.parse(exhausted.content[0].text)).toMatchObject({action_required: 'continue_with_existing_knowledge'});
      });
    });

    it('registers delivered titles, paths and text for strict echo and projects none of them', async () => {
      await withCollection({}, async fixture => {
        clearCodeAwareOutputGuards('knowledge-session');
        try {
          const {tools} = knowledgeServer(fixture);
          const raw = await tools.get('search_knowledge')!.handler({query: 'XRenderCompositorWorker'});
          const strict = sanitizeCodeAwareText('knowledge-session',
            'See render/compositor.md: XRenderCompositorWorker composes every frame for the team render framework.');
          expect(strict).not.toContain('render/compositor.md');
          expect(strict).not.toContain('composes every frame');
          const projected = JSON.stringify(projectToolResultForExternalSurface('search_knowledge', raw));
          expect(projected).toContain(fixture.sourceId);
          expect(projected).toMatch(/"referenceCount":[1-9]/);
          for (const leaked of ['render/compositor.md', 'Render framework', 'composes every frame', 'kref-']) {
            expect(projected).not.toContain(leaked);
          }
          const hit = JSON.parse(raw.content[0].text).hits[0];
          const read = await tools.get('read_knowledge_section')!.handler({reference_id: hit.id});
          const projectedRead = JSON.stringify(projectToolResultForExternalSurface('read_knowledge_section', read));
          expect(projectedRead).toContain('"part":1');
          for (const leaked of ['render/compositor.md', 'Render framework', 'frame fence', 'kref-']) {
            expect(projectedRead).not.toContain(leaked);
          }
        } finally {
          clearCodeAwareOutputGuards('knowledge-session');
        }
      });
    });

    it('keeps serving the pinned generation across a reindex and refuses once it is collected', async () => {
      await withCollection({}, async fixture => {
        const {tools} = knowledgeServer(fixture);
        const [hit] = (await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'})).hits;
        // A reindex keeps the previous generation: the run reads what it pinned.
        await fixture.ingest();
        expect(await callTool(tools, 'read_knowledge_section', {reference_id: hit.id}))
          .toMatchObject({success: true, part: 1});
        // A second reindex collects it: an explicit unavailability, never "no hits".
        await fixture.ingest();
        const raw = await tools.get('search_knowledge')!.handler({query: 'XRenderCompositorWorker'});
        expect(raw.isError).toBe(true);
        expect(JSON.parse(raw.content[0].text)).toEqual({success: false, unsupportedReason: 'knowledge_index_unavailable'});
      });
    });

    it('refuses delivery when the pinned generation is collected during retrieval', async () => {
      await withCollection({}, async fixture => {
        const {tools} = knowledgeServer(fixture);
        const generation = fixture.registry.get(fixture.sourceId, scope)!.activeGeneration!;
        const realSearch = fixture.store.search.bind(fixture.store);
        const search = jest.spyOn(fixture.store, 'search').mockImplementation((...args) => {
          const hits = realSearch(...args);
          // The read has finished; garbage collection then removes the file.
          const indexRoot = path.join(path.dirname(fixture.registry.get(fixture.sourceId, scope)!.rootRealpath), 'index');
          for (const file of fs.readdirSync(indexRoot, {recursive: true}) as string[]) {
            if (path.basename(file).startsWith(`${generation}.sqlite`)) fs.rmSync(path.join(indexRoot, file), {force: true});
          }
          return hits;
        });
        try {
          const raw = await tools.get('search_knowledge')!.handler({query: 'XRenderCompositorWorker'});
          expect(search).toHaveBeenCalledTimes(1);
          expect(JSON.parse(raw.content[0].text)).toEqual({success: false, unsupportedReason: 'knowledge_index_unavailable'});
          expect(knowledgeServerUse(tools)).toBeUndefined();
        } finally {
          search.mockRestore();
        }
      });
    });

    it('refuses search and read once the pinned generation lost rows, though the registry still names it', async () => {
      await withCollection({}, async fixture => {
        const {tools} = knowledgeServer(fixture);
        const [hit] = (await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'})).hits;
        const generation = fixture.registry.get(fixture.sourceId, scope)!.activeGeneration!;
        const indexRoot = path.join(path.dirname(fixture.registry.get(fixture.sourceId, scope)!.rootRealpath), 'index');
        const file = (fs.readdirSync(indexRoot, {recursive: true}) as string[])
          .find(entry => path.basename(entry) === `${generation}.sqlite`)!;
        const db = new Database(path.join(indexRoot, file));
        try {
          db.exec('DELETE FROM chunks');
        } finally {
          db.close();
        }
        expect(fixture.registry.get(fixture.sourceId, scope)!.activeGeneration).toBe(generation);
        // Never "no hits" from an emptied generation, nor a section from a partial one.
        for (const [name, args] of [['search_knowledge', {query: 'XRenderCompositorWorker'}],
          ['read_knowledge_section', {reference_id: hit.id}]] as const) {
          const raw = await tools.get(name)!.handler({...args});
          expect(raw.isError).toBe(true);
          expect(JSON.parse(raw.content[0].text)).toEqual({success: false, unsupportedReason: 'knowledge_index_unavailable'});
        }
      });
    });

    it('restarts the run when consent is revoked or the collection is deleted', async () => {
      await withCollection({}, async fixture => {
        const {tools} = knowledgeServer(fixture);
        fixture.registry.setProviderConsent(fixture.sourceId, scope, false, 'user-a');
        await expect(callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'}))
          .rejects.toThrow('analysis_context_changed_restart_required');
      });
      await withCollection({}, async fixture => {
        const {tools} = knowledgeServer(fixture);
        const [hit] = (await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'})).hits;
        await removeKnowledgeSource({registry: fixture.registry,
          collections: new DocumentCollectionIngester(fixture.registry, fixture.store),
          ragStore: {removeKnowledgeSourceChunks: () => 0}}, fixture.sourceId, scope, 'user-a');
        await expect(callTool(tools, 'read_knowledge_section', {reference_id: hit.id}))
          .rejects.toThrow('analysis_context_changed_restart_required');
      });
    });

    it('records knowledge use from what was delivered, once per reference', async () => {
      await withCollection({}, async fixture => {
        const {tools, sourceUse} = knowledgeServer(fixture);
        expect(sourceUse.getKnowledgeUse?.()).toEqual({sources: [], locations: []});
        const {hits} = await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'});
        const [hit] = hits;
        // The same hits again, and the same part twice: each delivered reference counts once.
        await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'});
        await callTool(tools, 'read_knowledge_section', {reference_id: hit.id});
        await callTool(tools, 'read_knowledge_section', {reference_id: hit.id});
        const generation = fixture.registry.get(fixture.sourceId, scope)!.activeGeneration!;
        const record = sourceUse.getKnowledgeUse?.();
        expect(record?.sources).toEqual([{knowledgeBaseId: fixture.sourceId, kind: 'document_collection',
          generation, deliveredReferenceCount: hits.length}]);
        expect(record?.locations).toHaveLength(hits.length + 1);
        expect(record?.locations).toEqual(expect.arrayContaining([
          expect.objectContaining({referenceId: hit.id, relativePath: 'render/compositor.md', lineRange: hit.lineRange}),
        ]));
        // The section was read whole, in its one part.
        expect(record?.locations[record.locations.length - 1]).toMatchObject({referenceId: hit.id, relativePath: 'render/compositor.md',
          bodyDelivered: true});
        // A run with no knowledge base selected records nothing.
        expect(createTestServer().sourceUse.getKnowledgeUse?.()).toBeUndefined();
      });
    });

    it('delivers nothing an evaluation run excludes and issues no reference for it', async () => {
      await withCollection({}, async fixture => {
        const contract = createEvaluationRoleInjectionContract({
          role: 'baseline', mode: 'off',
          selected: {patterns: [], skillNotes: [], cases: [], phaseHints: [], knowledgeDocs: []},
          reservedTreatmentNamespace: [], expectedMaterializedRefs: [], expectedObservedRefs: [], forbiddenObservedRefs: [],
        });
        const {tools} = knowledgeServer(fixture);
        const result = await withEvaluationInjectionContext({contract}, () =>
          callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'}));
        expect(result).toMatchObject({success: true, hits: []});
        // Nothing was delivered, so nothing counts as knowledge use.
        expect(knowledgeServerUse(tools)).toBeUndefined();
      });
    });

    it('commits an allowed knowledge hit at the real MCP SDK handoff boundary', async () => {
      // One section, so one hit: its ref is the whole of what the run admits.
      await withCollection({files: {'render.md': 'XRenderCompositorWorker composes every frame.\n'}}, async fixture => {
        // The admitted ref is the one a plain run records for the delivered hit.
        const sink = createNoopAttributionSink();
        const recorded = withEffectiveRuntimeRegistrySnapshot(createRuntimeRegistrySnapshotForTest() as never,
          () => knowledgeServer(fixture, {runManifestAttributionSink: sink}));
        await callTool(recorded.tools, 'search_knowledge', {query: 'XRenderCompositorWorker'});
        const [, id, contentHash] = (sink.recordInjection as jest.Mock).mock.calls[0] as [string, string, string];
        const ref = {category: 'knowledgeDocs' as const, id, contentHash};
        const contract = createEvaluationRoleInjectionContract({
          role: 'candidate', mode: 'on',
          selected: {patterns: [], skillNotes: [], cases: [], phaseHints: [], knowledgeDocs: []},
          reservedTreatmentNamespace: [ref], expectedMaterializedRefs: [ref],
          expectedObservedRefs: [{ref, minimumGuarantee: 'sdk_handoff_observed'}], forbiddenObservedRefs: [],
        });
        const {tools} = knowledgeServer(fixture);
        const receipt = await withEvaluationInjectionContext({contract}, async () => {
          expect((await callTool(tools, 'search_knowledge', {query: 'XRenderCompositorWorker'})).hits).toHaveLength(1);
          return sealEvaluationExposureReceipt();
        });
        expect(() => assertEvaluationExposureMatchesContract({contract, receipt})).not.toThrow();
        expect(receipt.observed[0]).toMatchObject({...ref, guarantee: 'sdk_handoff_observed'});
      });
    });
  });

  describe('index generation pins', () => {
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const refusalOf = (raw: any) => {
      expect(isPolicyRefusalResult(raw)).toBe(true);
      return JSON.parse(raw.content[0].text);
    };

    async function withIndexedCodebase<T>(
      kind: 'app_source' | 'aosp' | 'oem_sdk' | 'kernel_source',
      run: (fixture: {
        registry: CodebaseRegistry; store: RagStore; codebaseId: string; ledger: CodeLookupLedger; rebuild: () => void;
      }) => Promise<T>,
    ): Promise<T> {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-generation-pin-'));
      try {
        const root = path.join(tmpDir, 'source');
        fs.mkdirSync(root);
        const registry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = registry.register({kind, displayName: 'Source', rootPath: root, sendToProvider: true,
          ...(kind === 'kernel_source' ? {pathFilters: ['drivers']} : {}),
          ...(kind === 'aosp' || kind === 'oem_sdk' ? {licenseTag: 'Apache-2.0'} : {}),
          ...(kind === 'oem_sdk' || kind === 'kernel_source' ? {vendor: 'vendor-a'} : {}), ...scope});
        activateTestIndex(registry, ref, scope, 'generation-1');
        const store = new RagStore(path.join(tmpDir, 'rag.json'));
        const filePath = kind === 'kernel_source' ? 'drivers/foo.c' : 'src/Foo.kt';
        store.addChunk({chunkId: 'pinned-chunk', kind, registryOrigin: 'codebase_registry', codebaseId: ref.codebaseId,
          sourceGeneration: 'generation-1', uri: `codebase://${ref.codebaseId}/${filePath}`, filePath,
          lineRange: {start: 1, end: 3}, symbol: 'Foo', snippet: 'class Foo { void draw() {} }', license: 'Apache-2.0',
          ...(kind === 'oem_sdk' || kind === 'kernel_source' ? {vendor: 'vendor-a'} : {}), indexedAt: Date.now()}, scope);
        const ledger = new CodeLookupLedger(`generation-pin-${kind}`, 2, path.join(tmpDir, 'ledger.jsonl'));
        const rebuild = () => {
          const current = registry.get(ref.codebaseId, scope)!;
          registry.activateIndexGeneration(ref.codebaseId, scope, current.indexGeneration, {lastIngestStatus: 'ok',
            activeGeneration: `generation-${current.indexGeneration + 1}`, contentFingerprint: 'b'.repeat(64), chunkCount: 1});
        };
        return await run({registry, store, codebaseId: ref.codebaseId, ledger, rebuild});
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    }

    const codebaseServer = (fixture: {registry: CodebaseRegistry; store: RagStore; codebaseId: string; ledger: CodeLookupLedger}) =>
      createTestServer({codeAwareMode: 'provider_send', codebaseIds: [fixture.codebaseId], codebaseRegistry: fixture.registry,
        ragStore: fixture.store, codeLookupLedger: fixture.ledger, knowledgeScope: scope, sourceDepth: 'mechanism'});

    const lookups = [
      ['app_source', 'lookup_app_source', {query: 'Foo'}],
      ['aosp', 'lookup_aosp_source', {query: 'Foo'}],
      ['oem_sdk', 'lookup_oem_sdk', {query: 'Foo'}],
      ['kernel_source', 'lookup_kernel_source', {query: 'Foo', path_prefix: 'drivers'}],
      ['app_source', 'resolve_symbol', {symbol: 'Foo'}],
    ] as const;

    it.each(lookups)('serves %s through %s while the pinned generation is active', async (kind, toolName, args) => {
      await withIndexedCodebase(kind, async fixture => {
        const raw = await codebaseServer(fixture).tools.get(toolName)!.handler({...args});
        expect(isPolicyRefusalResult(raw)).toBe(false);
        expect(raw.content[0].text).toContain('pinned-chunk');
      });
    });

    it.each(lookups)('refuses %s through %s after a rebuild before the call, never as no hits', async (kind, toolName, args) => {
      await withIndexedCodebase(kind, async fixture => {
        const {tools, sourceUse} = codebaseServer(fixture);
        fixture.rebuild();
        expect(refusalOf(await tools.get(toolName)!.handler({...args}))).toMatchObject({success: false,
          action_required: 'use_search_codebase', unsupportedReason: 'codebase_index_generation_changed',
          codebaseId: fixture.codebaseId});
        // Only the call is refused; the run's authorization is unchanged.
        expect(sourceUse.getSourceExecutionScope?.()).toBeDefined();
      });
    });

    it.each(lookups)('refuses %s through %s once its pinned chunks are lost under an unchanged registry', async (kind, toolName, args) => {
      await withIndexedCodebase(kind, async fixture => {
        const {tools} = codebaseServer(fixture);
        const generation = fixture.registry.get(fixture.codebaseId, scope)!.activeGeneration;
        fixture.store.removeCodebaseChunkIds(fixture.codebaseId, ['pinned-chunk'], scope);
        expect(fixture.registry.get(fixture.codebaseId, scope)!.activeGeneration).toBe(generation);
        expect(refusalOf(await tools.get(toolName)!.handler({...args}))).toMatchObject({success: false,
          action_required: 'use_search_codebase', unsupportedReason: 'codebase_index_generation_changed',
          codebaseId: fixture.codebaseId});
      });
    });

    it.each(lookups)('refuses %s through %s when a rebuild lands during retrieval', async (kind, toolName, args) => {
      await withIndexedCodebase(kind, async fixture => {
        const {tools, sourceUse} = codebaseServer(fixture);
        const realSearch = fixture.store.search.bind(fixture.store);
        const search = jest.spyOn(fixture.store, 'search').mockImplementation((...searchArgs) => {
          const result = realSearch(...searchArgs);
          fixture.rebuild();
          return result;
        });
        try {
          expect(refusalOf(await tools.get(toolName)!.handler({...args})))
            .toMatchObject({unsupportedReason: 'codebase_index_generation_changed'});
          expect(search).toHaveBeenCalled();
          // Refused before any reference to the read generation was issued.
          expect(sourceUse.getSourceUseDecision()?.references ?? []).toEqual([]);
        } finally {
          search.mockRestore();
        }
      });
    });

    it('refuses an indexed lookup when a rebuild lands during filtering or the ledger flush', async () => {
      await withIndexedCodebase('app_source', async fixture => {
        const {tools} = codebaseServer(fixture);
        const realFilter = ragLookupFilter.filterRagLookup;
        const filter = jest.spyOn(ragLookupFilter, 'filterRagLookup').mockImplementationOnce(async (...filterArgs) => {
          const result = await realFilter(...filterArgs);
          fixture.rebuild();
          return result;
        });
        try {
          expect(refusalOf(await tools.get('lookup_app_source')!.handler({query: 'Foo'})))
            .toMatchObject({unsupportedReason: 'codebase_index_generation_changed'});
          expect(filter).toHaveBeenCalledTimes(1);
        } finally {
          filter.mockRestore();
        }
      });
      await withIndexedCodebase('app_source', async fixture => {
        const {tools} = codebaseServer(fixture);
        const realFlush = fixture.ledger.flush.bind(fixture.ledger);
        const flush = jest.spyOn(fixture.ledger, 'flush').mockImplementation(async () => {
          await realFlush();
          fixture.rebuild();
        });
        try {
          expect(refusalOf(await tools.get('lookup_app_source')!.handler({query: 'Foo'})))
            .toMatchObject({unsupportedReason: 'codebase_index_generation_changed'});
          expect(flush).toHaveBeenCalled();
        } finally {
          flush.mockRestore();
        }
      });
    });

    it('refuses a patch proposal for context whose codebase was rebuilt', async () => {
      await withIndexedCodebase('app_source', async fixture => {
        const {tools} = codebaseServer(fixture);
        await callTool(tools, 'lookup_app_source', {query: 'Foo'});
        fixture.rebuild();
        expect(refusalOf(await tools.get('propose_patch')!.handler({context_chunk_ids: ['pinned-chunk'],
          problem: 'Frame drawing is slow', patch_sketch: 'Cache the draw state'})))
          .toMatchObject({action_required: 'use_search_codebase', unsupportedReason: 'codebase_index_generation_changed',
            codebaseId: fixture.codebaseId});
      });
    });

    it('refuses a patch proposal whose looked-up context was collected by a rebuild, never as missing context', async () => {
      await withIndexedCodebase('app_source', async fixture => {
        const {tools} = codebaseServer(fixture);
        await callTool(tools, 'lookup_app_source', {query: 'Foo'});
        fixture.rebuild();
        const active = fixture.registry.get(fixture.codebaseId, scope)!.activeGeneration!;
        fixture.store.removeCodebaseChunksExceptGeneration(fixture.codebaseId, [active], scope);
        expect(fixture.store.getChunk('pinned-chunk', scope)).toBeUndefined();
        expect(refusalOf(await tools.get('propose_patch')!.handler({context_chunk_ids: ['pinned-chunk'],
          problem: 'Frame drawing is slow', patch_sketch: 'Cache the draw state'})))
          .toEqual({success: false, action_required: 'use_search_codebase',
            codebaseId: fixture.codebaseId, unsupportedReason: 'codebase_index_generation_changed'});
      });
    });

    it('refuses a patch proposal whose context was looked up from a generation this run did not pin', async () => {
      await withIndexedCodebase('app_source', async fixture => {
        // An earlier run of the session looked the chunk up from an older generation.
        fixture.ledger.record({turn: 0, ts: Date.now(), toolName: 'lookup_app_source', codebaseId: fixture.codebaseId,
          sourceGeneration: 'generation-0', chunkIds: ['pinned-chunk'], consentApplied: true, tokensSpent: 1,
          outcome: 'success', legacyPath: false});
        await fixture.ledger.flush();
        const {tools} = codebaseServer(fixture);
        expect(refusalOf(await tools.get('propose_patch')!.handler({context_chunk_ids: ['pinned-chunk'],
          problem: 'Frame drawing is slow', patch_sketch: 'Cache the draw state'})))
          .toMatchObject({unsupportedReason: 'codebase_index_generation_changed', codebaseId: fixture.codebaseId});
      });
    });

    it('proposes a patch sketch from context this run looked up while its generation still serves', async () => {
      await withIndexedCodebase('app_source', async fixture => {
        const {tools} = codebaseServer(fixture);
        await callTool(tools, 'lookup_app_source', {query: 'Foo'});
        expect(await callTool(tools, 'propose_patch', {context_chunk_ids: ['pinned-chunk'],
          problem: 'Frame drawing is slow', patch_sketch: 'Cache the draw state'}))
          .toMatchObject({success: true, result: {patchStatus: 'sketch'}});
      });
    });

  });

  describe('private external knowledge', () => {
    it('keeps the run current when a selected codebase is reindexed; only its index tools refuse', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-codebase-generation-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(root);
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({
          kind: 'app_source',
          displayName: 'App',
          rootPath: root,
          ...scope,
        });
        const {tools, sourceUse} = createTestServer({
          codeAwareMode: 'metadata_only',
          codebaseIds: [ref.codebaseId],
          codebaseRegistry,
          knowledgeScope: scope,
        });
        expect(await callTool(tools, 'list_codebases')).toEqual(expect.objectContaining({success: true}));

        codebaseRegistry.activateIndexGeneration(ref.codebaseId, scope, ref.indexGeneration, {
          lastIngestStatus: 'ok',
        });

        // The authorization fingerprint holds no index generation: the run goes on.
        expect(await callTool(tools, 'list_codebases')).toEqual(expect.objectContaining({success: true}));
        expect(sourceUse.getSourceExecutionScope?.()).toMatchObject({selectedCodebaseIds: [ref.codebaseId]});
        // Consent is authorization: changing it still restarts the run.
        codebaseRegistry.setProviderConsent(ref.codebaseId, scope, true, 'user-a');
        await expect(callTool(tools, 'list_codebases'))
          .rejects.toThrow('analysis_context_changed_restart_required');
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it('passes selected AOSP and OEM generations when lookup omits codebase_id', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-selected-platform-source-'));
      try {
        const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
        const root = path.join(tmpDir, 'source');
        fs.mkdirSync(root);
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const aosp = codebaseRegistry.register({
          kind: 'aosp',
          displayName: 'AOSP',
          rootPath: root,
          sendToProvider: true,
          ...scope,
        });
        const oem = codebaseRegistry.register({
          kind: 'oem_sdk',
          displayName: 'OEM',
          rootPath: root,
          sendToProvider: true,
          ...scope,
        });
        codebaseRegistry.activateIndexGeneration(aosp.codebaseId, scope, aosp.indexGeneration, {
          lastIngestStatus: 'ok',
          activeGeneration: 'codebase_2_aosp',
          contentFingerprint: 'a'.repeat(64),
          chunkCount: 1,
        });
        codebaseRegistry.activateIndexGeneration(oem.codebaseId, scope, oem.indexGeneration, {
          lastIngestStatus: 'ok',
          activeGeneration: 'codebase_2_oem',
          contentFingerprint: 'b'.repeat(64),
          chunkCount: 1,
        });
        const ragStore = new RagStore(path.join(tmpDir, 'rag.json'));
        // The store holds each indexed generation; only the search is observed.
        jest.spyOn(ragStore, 'countCodebaseGenerationChunks').mockReturnValue(1);
        const search = jest.spyOn(ragStore, 'search').mockImplementation((query, options) => ({
          ...makeSparkProvenance({source: 'claude-mcp-server-test'}),
          query,
          results: [],
          probed: options?.kinds ?? [],
          retrievedAt: Date.now(),
        }));
        const {tools} = createTestServer({
          ragStore,
          codebaseRegistry,
          codeAwareMode: 'provider_send',
          codebaseIds: [aosp.codebaseId, oem.codebaseId],
          knowledgeScope: scope,
        });

        await callTool(tools, 'lookup_aosp_source', {query: 'DrawFrameTask'});
        await callTool(tools, 'lookup_oem_sdk', {query: 'scheduler hint'});

        expect(search).toHaveBeenNthCalledWith(1, 'DrawFrameTask', expect.objectContaining({
          codebaseIds: [aosp.codebaseId],
          activeCodebaseGenerations: {[aosp.codebaseId]: 'codebase_2_aosp'},
        }));
        expect(search).toHaveBeenNthCalledWith(2, 'scheduler hint', expect.objectContaining({
          codebaseIds: [oem.codebaseId],
          activeCodebaseGenerations: {[oem.codebaseId]: 'codebase_2_oem'},
        }));
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });
  });
});

describe('recall_patterns', () => {
  it('selects stored memory independently from a model-generated recall query and records both projections', async () => {
    const pattern = {id: 'stable-pattern', keyInsights: ['Stable stored lesson'], sceneType: 'scrolling',
      architectureType: 'Standard', matchCount: 1, traceFeatures: ['scene:scrolling']};
    const identity = {category: 'patterns' as const, id: pattern.id, contentHash: patternMemoryContentHash(pattern)};
    const contract = createEvaluationRoleInjectionContract({role: 'candidate', mode: 'selective',
      selected: {patterns: [identity], skillNotes: [], cases: [], phaseHints: [], knowledgeDocs: []},
      reservedTreatmentNamespace: [identity], expectedMaterializedRefs: [identity], expectedObservedRefs: [],
      optionalObservedRefs: [{ref: identity, minimumGuarantee: 'sdk_handoff_observed'}], forbiddenObservedRefs: []});
    await withEvaluationInjectionContext({contract}, async () => {
      const {tools} = createTestServer();
      for (const [score, keywords] of [[0.35, ['binder']], [0.91, ['renderthread']]] as const) {
        jest.mocked(matchPatterns).mockReturnValueOnce([{...pattern, score}] as never);
        expect((await callTool(tools, 'recall_patterns', {keywords})).positivePatterns).toHaveLength(1);
      }
      const receipt = sealEvaluationExposureReceipt();
      expect(receipt.observed).toHaveLength(2);
      expect(new Set(receipt.observed.map(item => item.contentHash))).toEqual(new Set([identity.contentHash]));
      expect(new Set(receipt.observed.map(item => item.projectionHash)).size).toBe(2);
      expect(() => assertEvaluationExposureMatchesContract({contract, receipt})).not.toThrow();
    });
  });

  it('discards note exposure queued by an injection that fails before attaching its prefix', async () => {
    const load = jest.spyOn(skillNotesInjector, 'loadSkillNotes').mockReturnValue([{id: 'failed-note'}] as never);
    const note = {category: 'skillNotes' as const, id: 'failed-note', contentHash: 'a'.repeat(64)};
    const contract = createEvaluationRoleInjectionContract({role: 'baseline', mode: 'on',
      selected: {patterns: [], skillNotes: [], cases: [], phaseHints: [], knowledgeDocs: []},
      reservedTreatmentNamespace: [], expectedMaterializedRefs: [], expectedObservedRefs: [], forbiddenObservedRefs: []});
    try {
      await withEvaluationInjectionContext({contract}, async () => {
        const {tools} = createTestServer({skillNotesBudget: {tryConsume: () => {
          registerEvaluationInjection({...note, placement: 'skill:scrolling_analysis'});
          throw new Error('fixture injection failure');
        }} as never});
        const result = await callTool(tools, 'invoke_skill', {skillId: 'scrolling_analysis', params: {process_name: 'com.example'}});
        expect(JSON.stringify(result)).not.toContain('failed-note');
        expect(sealEvaluationExposureReceipt()).toMatchObject({observed: [], pendingDiscarded: 1});
      });
    } finally { load.mockRestore(); }
  });

  it.each(['on', 'off'] as const)('accounts for both recall tools under evaluation mode %s', async mode => {
    const entry = {entryId: 'project-test', scope: 'project', tags: ['scrolling'], insight: 'PROJECT_MEMORY_CANARY',
      confidence: 0.7, status: 'provisional', createdAt: 1};
    const project = jest.spyOn(ProjectMemory.prototype, 'recallProjectMemory').mockReturnValue([{entry, score: 0.7}] as never);
    jest.mocked(matchPatterns).mockReturnValueOnce([{id: 'pattern-test', keyInsights: ['PATTERN_MEMORY_CANARY'],
      score: 0.8, matchCount: 1, sceneType: 'scrolling'}] as never);
    const contract = createEvaluationRoleInjectionContract({role: 'baseline', mode,
      selected: {patterns: [], skillNotes: [], cases: [], phaseHints: [], knowledgeDocs: []},
      reservedTreatmentNamespace: [], expectedMaterializedRefs: [], expectedObservedRefs: [], forbiddenObservedRefs: []});
    try {
      await withEvaluationInjectionContext({contract}, async () => {
        const {tools} = createTestServer();
        const patterns = await callTool(tools, 'recall_patterns', {sceneType: 'scrolling'});
        const projects = await callTool(tools, 'recall_project_memory', {tags: ['scrolling']});
        expect(patterns.positivePatterns).toHaveLength(mode === 'on' ? 1 : 0);
        expect(projects.hits).toHaveLength(mode === 'on' ? 1 : 0);
        const receipt = sealEvaluationExposureReceipt();
        expect(receipt.observed).toHaveLength(mode === 'on' ? 2 : 0);
        if (mode === 'on') expect(receipt.observed.map(item => item.id).sort()).toEqual(['pattern-test', 'project_memory:project-test']);
      });
    } finally { project.mockRestore(); }
  });

  it('returns admitted experience to a private run as to a public one, without learned misdiagnosis', async () => {
    const knowledgeScope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const admitted = {id: 'pat-admitted', traceFeatures: ['arch:Standard'], sceneType: 'scrolling',
      keyInsights: ['admitted insight'], architectureType: 'Standard', confidence: 0.8, createdAt: 1, matchCount: 2,
      score: 0.8};
    for (const selection of [{}, {knowledgeSourceIds: ['kb-a']}]) {
      jest.mocked(matchPatterns).mockReturnValueOnce([admitted] as never);
      const {tools} = createTestServer({knowledgeScope, ...selection});
      const result = await callTool(tools, 'recall_patterns', {sceneType: 'scrolling'});
      expect(result).toMatchObject({success: true,
        positivePatterns: [expect.objectContaining({insights: ['admitted insight']})]});
      expect(result).not.toHaveProperty('disabled');
      expect(result).not.toHaveProperty('learnedMisdiagnosis');
    }
  });
});

describe('durable SQL learning admission', () => {
  const realFs = jest.requireActual<typeof fs>('fs');
  const scope = {tenantId: 'tenant-sql', workspaceId: 'workspace-sql'};
  const errorSql = "SELECT custom_metric_ms FROM my_widget_stats WHERE widget_name = 'hero_banner'";
  const fixedSql = "SELECT custom_metric FROM my_widget_stats WHERE widget_name = 'hero_banner'";
  let logDir: string;
  let previousLogDir: string | undefined;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    previousLogDir = process.env.SMARTPERFETTO_BACKEND_LOG_DIR;
    previousDataDir = process.env.SMARTPERFETTO_BACKEND_DATA_DIR;
    logDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'sql-learning-'));
    process.env.SMARTPERFETTO_BACKEND_LOG_DIR = logDir;
    process.env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(logDir, 'data');
  });
  afterEach(() => {
    if (previousLogDir === undefined) delete process.env.SMARTPERFETTO_BACKEND_LOG_DIR;
    else process.env.SMARTPERFETTO_BACKEND_LOG_DIR = previousLogDir;
    if (previousDataDir === undefined) delete process.env.SMARTPERFETTO_BACKEND_DATA_DIR;
    else process.env.SMARTPERFETTO_BACKEND_DATA_DIR = previousDataDir;
    realFs.rmSync(logDir, {recursive: true, force: true});
  });

  const grant = (scoped = true, runId = 'run-public-sql') => resolveDurableLearningPermission(
    withDurableLearningPermission({runId, ...(scoped ? scope : {})}, NO_PRIVATE_CONTEXT))!;
  const pairsFile = () => path.join(logDir, 'sql_learning', scope.tenantId, scope.workspaceId, 'error_fix_pairs.json');
  const storedPairs = () => realFs.existsSync(pairsFile()) ? JSON.parse(realFs.readFileSync(pairsFile(), 'utf-8')) : [];
  const writePairs = (rows: unknown[]) => {
    realFs.mkdirSync(path.dirname(pairsFile()), {recursive: true});
    realFs.writeFileSync(pairsFile(), JSON.stringify(rows));
  };
  const readPairs = (requireReadable = true) => {
    jest.mocked(fs.readFileSync).mockImplementationOnce(realFs.readFileSync);
    return loadLearnedSqlFixPairs(200, scope, {requireReadable});
  };
  const admittedPair = (sources: string[], overrides = {}) => ({errorSql, fixedSql,
    errorMessage: 'no such column: custom_metric_ms', timestamp: Date.now() - 1000,
    learningAdmission: admitLearnedEntry(grant(true, sources[0])), sourceRunIds: sources, ...overrides});

  async function failThenFix(durableLearning?: DurableLearningPermission, failedSql = errorSql): Promise<void> {
    const {tools, mockTpService} = createTestServer({knowledgeScope: scope, durableLearning});
    mockTpService.query.mockResolvedValueOnce({columns: [], rows: [], durationMs: 1, error: 'no such column: custom_metric_ms'});
    expect((await callTool(tools, 'execute_sql', {sql: failedSql})).success).toBe(false);
    expect((await callTool(tools, 'execute_sql', {sql: fixedSql})).success).toBe(true);
  }

  it('persists a fixed query only under the run grant, stamped with that run', async () => {
    await failThenFix();
    expect(storedPairs()).toEqual([]);
    // A forged grant, or a copy of an issued one, persists nothing either.
    await failThenFix({runId: 'run-public-sql'} as never);
    await failThenFix({...grant()});
    expect(storedPairs()).toEqual([]);

    await failThenFix(grant());
    expect(storedPairs()).toEqual([expect.objectContaining({errorSql, fixedSql,
      errorMessage: 'no such column: custom_metric_ms',
      learningAdmission: expect.objectContaining({version: 1, basis: 'public_run', runId: 'run-public-sql'})})]);
  });

  it('never refreshes an unadmitted pair and never persists a skill error by itself', async () => {
    realFs.mkdirSync(path.dirname(pairsFile()), {recursive: true});
    const legacy = {errorSql: 'LEGACY_CANARY', errorMessage: 'no such column: custom_metric_ms', fixedSql, timestamp: 5};
    realFs.writeFileSync(pairsFile(), JSON.stringify([legacy]));

    await failThenFix(grant());

    const pairs = storedPairs();
    expect(pairs[0]).toEqual(legacy);
    expect(pairs[1]).toMatchObject({errorSql, learningAdmission: {runId: 'run-public-sql'}});

    // A skill's own SQL error is kept for this turn's matching only. (Unscoped,
    // so the direct workspace skill registry is not consulted.)
    const {tools, mockSkillExecutor} = createTestServer({durableLearning: grant(false)});
    mockSkillExecutor.execute.mockResolvedValueOnce({skillId: 'scrolling_analysis', success: false,
      error: 'SQL error: no such table: missing', displayResults: [], diagnostics: [], executionTimeMs: 1} as never);
    await callTool(tools, 'invoke_skill', {skillId: 'scrolling_analysis', params: {process_name: 'com.example'}});
    expect(mockSkillExecutor.execute).toHaveBeenCalledTimes(1);
    expect(realFs.existsSync(path.join(logDir, 'sql_learning', 'error_fix_pairs.json'))).toBe(false);
    expect(storedPairs()).toHaveLength(2);
  });

  it('stops at the lineage cap without truncation or re-creating the same identity, and preserves source withdrawal', async () => {
    const sources = Array.from({length: MAX_MEMORY_SOURCE_RUN_IDS - 1}, (_, index) => `source-${index}`);
    writePairs([admittedPair(sources)]);
    await failThenFix(grant(true, 'source-last'));
    expect(storedPairs()[0].sourceRunIds).toEqual([...sources, 'source-last']);
    const saturated = realFs.readFileSync(pairsFile(), 'utf8');
    await failThenFix(grant(true, 'source-overflow'));
    expect(realFs.readFileSync(pairsFile(), 'utf8')).toBe(saturated);
    expect(readPairs()).toHaveLength(1);
    await failThenFix(grant(true, 'source-last'));
    expect(storedPairs()[0].sourceRunIds).toHaveLength(MAX_MEMORY_SOURCE_RUN_IDS);
    withdrawMemory({kind: 'pattern', id: 'source-pattern', sourceRunIds: [sources[0]], actor: 'curator'}, scope);
    expect(readPairs()).toEqual([]);
  });

  it('uses error SQL as part of identity even when the message and corrected SQL match', async () => {
    await failThenFix(grant(true, 'source-first'));
    const otherSql = errorSql.replace('SELECT custom_metric_ms', 'SELECT custom_metric_ms, widget_name');
    await failThenFix(grant(true, 'source-second'), otherSql);
    expect(storedPairs().map((row: {errorSql: string}) => row.errorSql)).toEqual([errorSql, otherSql]);
    expect(readPairs()).toHaveLength(2);
  });

  it('quarantines malformed rows while healthy writes and reads continue, preserving the original lineage', async () => {
    const tooMany = Array.from({length: MAX_MEMORY_SOURCE_RUN_IDS + 1}, (_, index) => `old-${index}`);
    const corrupt = admittedPair(tooMany, {errorSql: 'SELECT old_bad_column'});
    const malformed = [null, {learningAdmission: corrupt.learningAdmission, sourceRunIds: 'invalid'}, corrupt];
    writePairs(malformed);
    await failThenFix(grant());
    expect(storedPairs().slice(0, malformed.length)).toEqual(malformed);
    expect(readPairs().map(row => row.errorSql)).toEqual([errorSql]);
    // The same quarantined identity must not be re-created with only the new run's source.
    writePairs([admittedPair(tooMany)]);
    const before = realFs.readFileSync(pairsFile(), 'utf8');
    const diagnostic = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await failThenFix(grant(true, 'fresh-run'));
    expect(realFs.readFileSync(pairsFile(), 'utf8')).toBe(before);
    expect(diagnostic).toHaveBeenCalledWith('[ClaudeMCP] SQL repair learning skipped: matching identity has quarantined lineage');
    diagnostic.mockRestore();
  });

  it('bounds retention, evicts ordinary legacy rows first, and never discards quarantined admitted lineage', async () => {
    const sources = Array.from({length: MAX_MEMORY_SOURCE_RUN_IDS + 1}, (_, index) => `old-${index}`);
    const quarantined = admittedPair(sources, {errorSql: 'SELECT quarantined'});
    const legacy = Array.from({length: 200}, (_, index) => ({errorSql: `SELECT legacy_${index}`, fixedSql,
      errorMessage: 'legacy', timestamp: Date.now()}));
    writePairs([quarantined, ...legacy]);
    await failThenFix(grant());
    expect(storedPairs()).toHaveLength(200);
    expect(storedPairs()).toContainEqual(quarantined);
    expect(readPairs().map(row => row.errorSql)).toEqual([errorSql]);
    // A pre-existing store filled with unresolved admitted rows cannot grow on ordinary new writes.
    writePairs(Array.from({length: 200}, (_, index) => ({...quarantined, errorSql: `SELECT quarantined_${index}`})));
    const before = realFs.readFileSync(pairsFile(), 'utf8');
    const diagnostic = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await failThenFix(grant());
    expect(realFs.readFileSync(pairsFile(), 'utf8')).toBe(before);
    expect(readPairs()).toEqual([]);
    expect(diagnostic).toHaveBeenCalledWith('[ClaudeMCP] SQL repair learning skipped: quarantined store capacity reached');
    diagnostic.mockRestore();
  });

  it('preserves the original admission run as withdrawal lineage for older stamped rows', () => {
    const {sourceRunIds: _sources, ...older} = admittedPair(['original-source']);
    writePairs([older]);
    expect(readPairs()[0].sourceRunIds).toEqual(['original-source']);
    withdrawMemory({kind: 'pattern', id: 'old-source-pattern', sourceRunIds: ['original-source'], actor: 'curator'}, scope);
    expect(readPairs()).toEqual([]);
  });

  it.each(['{bad JSON with private text', '{"not":"an array"}'])('refuses an unreadable store without overwriting its content', async body => {
    realFs.mkdirSync(path.dirname(pairsFile()), {recursive: true});
    realFs.writeFileSync(pairsFile(), body);
    expect(() => readPairs()).toThrow(StoreUnreadableError);
    expect(readPairs(false)).toEqual([]);
    await failThenFix(grant());
    expect(realFs.readFileSync(pairsFile(), 'utf8')).toBe(body);
  });

  it('does not hide an unreadable withdrawal authority as an empty SQL corpus', async () => {
    await failThenFix(grant());
    withdrawMemory({kind: 'pattern', id: 'unrelated', actor: 'curator'}, scope);
    realFs.writeFileSync(memoryGovernancePath(process.env, scope), '{broken');
    expect(() => readPairs()).toThrow('memory withdrawal journal');
    expect(() => readPairs(false)).toThrow('memory withdrawal journal');
  });
});

describe('loadLearnedSqlFixPairs', () => {
  it('reads only pairs a public run admitted', () => {
    jest.mocked(fs.readFileSync).mockImplementationOnce((() => JSON.stringify([
      {errorSql: 'LEGACY_CANARY', errorMessage: 'no such column', fixedSql: 'SELECT fixed', timestamp: Date.now()},
      {errorSql: 'SELECT admitted', errorMessage: 'no such column', fixedSql: 'SELECT fixed', timestamp: Date.now(),
        learningAdmission: {version: 1, basis: 'public_run', runId: 'run-public-sql', admittedAt: Date.now()}},
    ])) as never);
    // Every run reads the same admitted pairs; a private run's selection no longer matters.
    expect(loadLearnedSqlFixPairs(10).map(pair => pair.errorSql)).toEqual(['SELECT admitted']);
  });

  it('should return empty array when no file', () => {
    const pairs = loadLearnedSqlFixPairs();
    expect(pairs).toEqual([]);
  });
});

describe('MCP exact scope with real execution and artifact persistence', () => {
  it('keeps target and device scope distinct through prepare, execution, artifacts and SSE', async () => {
    const { SkillExecutor: RealExecutor } = jest.requireActual<typeof import('../../services/skillEngine/skillExecutor')>('../../services/skillEngine/skillExecutor');
    const { ArtifactStore: RealArtifactStore } = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
    const store = new RealArtifactStore();
    // The preceding fs spy tests restore an already mocked existsSync. Give this
    // integration fixture real asset reads without changing production fallbacks.
    const existsMock = jest.mocked(fs.existsSync);
    const previousExists = existsMock.getMockImplementation();
    existsMock.mockImplementation(jest.requireActual<typeof fs>('fs').existsSync);
    const db = new Database(':memory:');
    const definition: any = { name: 'mixed_identity_skill', version: '1', type: 'atomic',
      meta: { display_name: 'Scope fixture', description: 'Scope fixture' },
      inputs: [{ name: 'package', type: 'string', required: false }],
      identity: { policy: 'verify_if_present' },
      process_scope: { role: 'target', binding: 'effective_target_processes',
        context_fields: { global_context: ['device_count'] } },
      sql_fragments: ['fragments/effective_target_processes.sql'],
      sql: 'SELECT COUNT(*) AS target_count, (SELECT COUNT(*) FROM process) AS device_count FROM effective_target_processes',
      output: { display: { level: 'summary', layer: 'overview', format: 'table' } },
    };
    const loader = jest.requireMock<any>('../../services/skillEngine/skillLoader');
    const previousGet = loader.skillRegistry.getSkill.getMockImplementation();
    loader.skillRegistry.getSkill.mockImplementation((name: string) => name === definition.name ? definition : previousGet(name));
    try {
      const server = createTestServer({ lightweight: true, packageName: 'com.default', artifactStore: store });
      db.exec(`CREATE TABLE process(upid INTEGER PRIMARY KEY, pid INTEGER, name TEXT);
        INSERT INTO process VALUES (42,4242,'com.example'),(43,4242,'com.example'),
          (44,4444,'com.example:child'),(45,4545,'com.example.similar');`);
      server.mockTpService.query.mockImplementation(async (_traceId: string, sql: string): Promise<QueryResult> => {
        const statement = db.prepare<[], QueryResult['rows'][number]>(sql);
        return { columns: statement.columns().map(column => column.name), rows: statement.raw().all(), durationMs: 1 };
      });
      const executor = new RealExecutor(server.mockTpService);
      executor.registerSkills([definition, { name: 'process_identity_resolver', version: '1', type: 'atomic',
        meta: { display_name: 'Resolver', description: 'Resolver' },
        process_scope: { role: 'identity_metadata' },
        sql: `SELECT 1 AS rank, 100 AS confidence_score, 'confirmed' AS identity_status,
          upid, pid, name AS process_name, name AS recommended_process_name_param,
          'upid' AS target_match_sources, 'ok' AS identity_warning FROM process WHERE upid = \${upid}`,
      }]);
      executor.setFragmentRegistry(new Map([['fragments/effective_target_processes.sql',
        fs.readFileSync(path.resolve(__dirname, '../../../skills/fragments/effective_target_processes.sql'), 'utf8')]]));
      server.mockSkillExecutor.prepareInvocation.mockImplementation(executor.prepareInvocation.bind(executor) as any);
      server.mockSkillExecutor.execute.mockImplementation(executor.execute.bind(executor) as any);
      const result = await server.tools.get('invoke_skill')!.handler({ skillId: definition.name, params: { upid: 42 } });
      expect(readRuntimeToolResultFacts(result).success).toBe(true);
      expect(server.mockTpService.query).toHaveBeenCalledTimes(2);
      const artifact = store.serialize()[0];
      expect(artifact.data.rows).toEqual([[1, 4]]);
      expect(artifact.scopeProvenance?.entries).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'target', scope: expect.objectContaining({ mode: 'exact_upid', upid: 42 }), fields: ['target_count'] }),
        expect.objectContaining({ role: 'global_context', scope: expect.objectContaining({ mode: 'unscoped' }), fields: ['device_count'] }),
      ]));
      expect(artifact.evidenceRole).toBe('mixed');
      expect(artifact.appliedProcessScope).toBeUndefined();
      expect(store.generateCompactSummary(artifact.id)?.scopeProvenance).toEqual(artifact.scopeProvenance);
      expect(store.fetch(artifact.id, 'rows').scopeProvenance).toEqual(artifact.scopeProvenance);
      const restored = RealArtifactStore.fromSnapshot(JSON.parse(JSON.stringify(store.serialize())));
      expect(restored.fetch(artifact.id, 'full').scopeProvenance).toEqual(artifact.scopeProvenance);
      const envelopes = server.emittedUpdates.filter(update => update.type === 'data').flatMap(update => update.content);
      expect(envelopes[0].meta.scopeProvenance).toEqual(artifact.scopeProvenance);
      const readView = store.createEvidenceReadView({ownerKey: 'test-run',
        allowedTraces: [{traceId: 'test-trace-123', traceSide: 'current'}]});
      const readRequest = {key: 'actual-row', reference: {artifactId: artifact.id, rowIndex: 0},
        requiredColumns: ['target_count', 'device_count']};
      const [captured] = await readView.resolveReferences([readRequest]);
      expect(captured).toMatchObject({status: 'resolved', row: {target_count: 1, device_count: 4},
        record: {meta: {evidenceRefId: envelopes[0].meta.evidenceRefId, identityStatus: 'verified'}}});
      artifact.data.rows[0][0] = 999;
      expect((await readView.resolveReferences([readRequest]))[0]).toMatchObject({status: 'resolved', row: {target_count: 1}});
      expect((await restored.createEvidenceReadView({ownerKey: 'restored-test-run',
        allowedTraces: [{traceId: 'test-trace-123', traceSide: 'current'}]}).resolveReferences([readRequest]))[0].status).toBe('missing');
      const invalid = await server.tools.get('invoke_skill')!.handler({ skillId: definition.name, params: { upid: 0 } });
      expect(readRuntimeToolResultFacts(invalid).success).toBe(false);
      expect(server.mockTpService.query).toHaveBeenCalledTimes(2);
    } finally {
      if (previousExists) existsMock.mockImplementation(previousExists);
      else existsMock.mockReset();
      loader.skillRegistry.getSkill.mockImplementation(previousGet);
      db.close();
    }
  });

  it('sends typed witness cells to the model while SSE keeps display formatting', async () => {
    const {ArtifactStore: RealArtifactStore} = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
    const {attachEvidenceTable, captureEvidenceTable} = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>('../../services/evidence/evidenceCapture');
    const store = new RealArtifactStore();
    const existsMock = jest.mocked(fs.existsSync);
    const previousExists = existsMock.getMockImplementation();
    existsMock.mockImplementation(jest.requireActual<typeof fs>('fs').existsSync);
    const server = createTestServer({lightweight: true, artifactStore: store});
    const long = 'raw-'.repeat(40);
    const origin = {kind: 'skill_literal' as const, definitionFingerprint: 'typed-v1', skillId: 'cpu_analysis'};
    const displayResult: any = {stepId: 'typed', title: 'Typed', layer: 'list', format: 'table',
      data: {columns: ['missing', 'enabled', 'detail', 'ttid_ms', 'busy_pct', 'ambiguous_pct'],
        rows: [['-', '否', `${long.slice(0, 97)}...`, '1912.20 ms', '68.1%', '30%']]}};
    attachEvidenceTable(displayResult, captureEvidenceTable({
      columns: ['missing', 'enabled', 'detail', 'ttid_ms', 'busy_pct', 'ambiguous_pct'],
      rows: [[null, false, long, 1912.2, 68.1, 0.3]],
    }, {ttid_ms: {origin, unit: 'ms'}, busy_pct: {origin, unit: '%'}}));
    server.mockSkillExecutor.execute.mockResolvedValueOnce({skillId: 'cpu_analysis', success: true,
      displayResults: [displayResult], diagnostics: [], executionTimeMs: 1});

    const result = await callTool(server.tools, 'invoke_skill', {skillId: 'cpu_analysis'});
    expect(result.artifacts[0]).toMatchObject({preview: {missing: null, enabled: false, detail: long,
      ttid_ms: 1912.2, busy_pct: 68.1, ambiguous_pct: 0.3}, modelProjection: {status: 'exact'},
      columnUnits: {ttid_ms: 'ms', busy_pct: '%'}});
    expect(result.artifacts[0].columnUnits).not.toHaveProperty('ambiguous_pct');
    const artifactId = result.artifacts[0].id;
    const summary = await callTool(server.tools, 'fetch_artifact', {artifactId, detail: 'summary'});
    const rows = await callTool(server.tools, 'fetch_artifact', {artifactId, detail: 'rows', limit: 1});
    const full = await callTool(server.tools, 'fetch_artifact', {artifactId, detail: 'full'});
    expect(summary).toMatchObject({modelProjection: {status: 'exact'}, columnUnits: {ttid_ms: 'ms', busy_pct: '%'},
      aggregate: {columns: expect.arrayContaining([
        expect.objectContaining({column: 'enabled', observedType: 'boolean'}),
      ])}});
    expect(rows).toMatchObject({rowShape: 'indexed_rows@1', rows: [{rowIndex: 0, values: [null, false, long, 1912.2, 68.1, 0.3]}],
      modelProjection: {status: 'exact'}, columnUnits: {ttid_ms: 'ms', busy_pct: '%'}});
    expect(full).toMatchObject({data: {rows: [[null, false, long, 1912.2, 68.1, 0.3]]},
      modelProjection: {status: 'exact'}, columnUnits: {ttid_ms: 'ms', busy_pct: '%'}});
    for (const fetched of [summary, rows, full]) expect(fetched.columnUnits).not.toHaveProperty('ambiguous_pct');
    const envelopes = server.emittedUpdates.filter(update => update.type === 'data').flatMap(update => update.content);
    expect(envelopes[0].data.rows).toEqual([['-', '否', `${long.slice(0, 97)}...`, '1912.20 ms', '68.1%', '30%']]);
    expect(JSON.stringify(store.serialize())).not.toContain('captureId');
    expect(JSON.stringify(store.serialize())).not.toContain('columnUnits');
    if (previousExists) existsMock.mockImplementation(previousExists);
    else existsMock.mockReset();
  });

  it('resolves a non-zero-offset page of an ordinary Skill display artifact by its inline rowIndex', async () => {
    const {ArtifactStore: RealArtifactStore} = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
    const {attachEvidenceTable, captureEvidenceTable} = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>('../../services/evidence/evidenceCapture');
    const {parseConclusionContractDeclaration} = await import('../../agent/core/conclusionContract');
    const {prepareClaimEvidence} = await import('../../services/evidence/claimEvidencePreparation');
    const {runClaimVerification} = await import('../../services/verifier/claimVerificationRunner');
    const store = new RealArtifactStore();
    const existsMock = jest.mocked(fs.existsSync);
    const previousExists = existsMock.getMockImplementation();
    existsMock.mockImplementation(jest.requireActual<typeof fs>('fs').existsSync);
    try {
      const server = createTestServer({lightweight: true, artifactStore: store});
      const table = {columns: ['thread_name', 'slice_count'],
        rows: Array.from({length: 60}, (_, index) => [`thread-${index}`, index])};
      const displayResult: any = {stepId: 'threads', title: 'Threads', layer: 'list', format: 'table',
        data: structuredClone(table)};
      attachEvidenceTable(displayResult, captureEvidenceTable(table));
      server.mockSkillExecutor.execute.mockResolvedValueOnce({skillId: 'cpu_analysis', success: true,
        displayResults: [displayResult], diagnostics: [], executionTimeMs: 1});
      const artifactId = (await callTool(server.tools, 'invoke_skill', {skillId: 'cpu_analysis'})).artifacts[0].id;
      const page = await callTool(server.tools, 'fetch_artifact', {artifactId, detail: 'rows', offset: 50, limit: 1});
      expect(page.rows[0]).toEqual({rowIndex: 50, values: ['thread-50', 50]});
      const reference = {artifactId, rowIndex: page.rows[0].rowIndex, column: 'thread_name', value: 'thread-50'};
      const conclusionContract = parseConclusionContractDeclaration({schemaVersion: 'conclusion_contract_v1',
        mode: 'focused_answer', conclusions: [], clusters: [], evidenceChain: [], uncertainties: [], nextSteps: [],
        claims: [{id: 'thread', kind: 'identity', text: 'The row names thread-50.', references: [reference],
          semantics: {schemaVersion: 'claim_semantics@1', predicate: 'captured.cell', polarity: 'affirmed',
            discourse: 'asserted', quantifier: 'one', modality: 'certain',
            scope: {population: 'cited_rows', subjectRefs: [reference]}}}],
      }).contract!;
      const evidenceReadView = store.createEvidenceReadView({ownerKey: 'skill-page-owner',
        allowedTraces: [{traceId: 'test-trace-123', traceSide: 'current'}]});
      const preparedEvidence = await prepareClaimEvidence({conclusionContract, evidenceReadView});
      const claim = runClaimVerification({conclusionContract, preparedEvidence}).claimVerificationResult.claimResults[0];
      expect(claim.referenceResults?.[0]?.status).toBe('matched');
    } finally {
      if (previousExists) existsMock.mockImplementation(previousExists);
      else existsMock.mockReset();
    }
  });

  it('uses the same typed projection in the non-artifact tool response', async () => {
    const {attachEvidenceTable, captureEvidenceTable} = jest.requireActual<typeof import('../../services/evidence/evidenceCapture')>('../../services/evidence/evidenceCapture');
    const existsMock = jest.mocked(fs.existsSync);
    const previousExists = existsMock.getMockImplementation();
    existsMock.mockImplementation(jest.requireActual<typeof fs>('fs').existsSync);
    try {
      const server = createTestServer({artifactStore: null});
      const origin = {kind: 'skill_literal' as const, definitionFingerprint: 'typed-v1', skillId: 'cpu_analysis'};
      const displayResult: any = {stepId: 'typed', title: 'Typed', layer: 'list', format: 'table',
        data: {columns: ['missing', 'enabled', 'ttid_ms', 'ambiguous_pct'], rows: [['-', '是', '10 ms', '30%']]}};
      attachEvidenceTable(displayResult, captureEvidenceTable({columns: ['missing', 'enabled', 'ttid_ms', 'ambiguous_pct'],
        rows: [[null, true, 10, 0.3]]}, {ttid_ms: {origin, unit: 'ms'}}));
      server.mockSkillExecutor.execute.mockResolvedValueOnce({skillId: 'cpu_analysis', success: true,
        displayResults: [displayResult], diagnostics: [], executionTimeMs: 1});
      const result = await callTool(server.tools, 'invoke_skill', {skillId: 'cpu_analysis'});
      expect(result.displayResults[0]).toMatchObject({data: {rows: [[null, true, 10, 0.3]]},
        modelProjection: {status: 'exact'}, columnUnits: {ttid_ms: 'ms'}});
      expect(result.displayResults[0].columnUnits).not.toHaveProperty('ambiguous_pct');
      const envelopes = server.emittedUpdates.filter(update => update.type === 'data').flatMap(update => update.content);
      expect(envelopes[0].data.rows).toEqual([['-', '是', '10 ms', '30%']]);
    } finally {
      if (previousExists) existsMock.mockImplementation(previousExists);
      else existsMock.mockReset();
    }
  });
});

describe('MCP synthesize capture with real execution', () => {
  it.each([true, false])('retains atomic authority only while the issued execution object survives: %s', async retainWitness => {
    const {SkillExecutor: RealExecutor} = jest.requireActual<typeof import('../../services/skillEngine/skillExecutor')>('../../services/skillEngine/skillExecutor');
    const {ArtifactStore: RealArtifactStore} = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
    const store = new RealArtifactStore();
    const existsMock = jest.mocked(fs.existsSync);
    const previousExists = existsMock.getMockImplementation();
    existsMock.mockImplementation(jest.requireActual<typeof fs>('fs').existsSync);
    const db = new Database(':memory:');
    const definition: SkillDefinition = {name: 'synthesize_capture_skill', version: '1', type: 'composite',
      meta: {display_name: 'Synthesize capture', description: 'Synthesize capture'}, identity: {policy: 'none'}, steps: [
        {id: 'hidden', name: 'Rows', type: 'atomic', sql: 'SELECT id, metric, note, empty FROM samples ORDER BY id',
          process_scope: {role: 'global_context'}, display: false, synthesize: true},
        {id: 'shown', name: 'Rows', type: 'atomic', sql: 'SELECT id, metric, note, empty FROM samples ORDER BY id',
          process_scope: {role: 'global_context'}, display: {title: 'Rows', format: 'table', layer: 'list'}, synthesize: true},
        {id: 'unmapped', type: 'atomic', sql: 'SELECT id AS itemIndex, metric AS result FROM samples ORDER BY id',
          process_scope: {role: 'global_context'}, display: false, synthesize: true},
      ]};
    const loader = jest.requireMock<any>('../../services/skillEngine/skillLoader');
    const previousGet = loader.skillRegistry.getSkill.getMockImplementation();
    loader.skillRegistry.getSkill.mockImplementation((name: string) => name === definition.name ? definition : previousGet?.(name));
    const previousOrigin = loader.skillRegistry.getSkillOrigin.getMockImplementation();
    // This test-authored Skill supplies its own labels, like an external pack.
    loader.skillRegistry.getSkillOrigin.mockImplementation((name: string) => name === definition.name
      ? {origin: 'external_pack'} : previousOrigin?.(name));
    try {
      const server = createTestServer({lightweight: false, artifactStore: store});
      const longText = 'original raw text '.repeat(200);
      db.exec('CREATE TABLE samples(id INTEGER PRIMARY KEY, metric REAL, note TEXT, empty TEXT)');
      const insert = db.prepare('INSERT INTO samples VALUES (?, ?, ?, ?)');
      for (let index = 0; index < 60; index++) insert.run(index, index + 0.25, longText, null);
      server.mockTpService.query.mockImplementation(async (_traceId: string, sql: string): Promise<QueryResult> => {
        const statement = db.prepare<[], QueryResult['rows'][number]>(sql);
        return {columns: statement.columns().map(column => column.name), rows: statement.raw().all(), durationMs: 1};
      });
      const executor = new RealExecutor(server.mockTpService);
      executor.registerSkill(definition);
      server.mockSkillExecutor.prepareInvocation.mockImplementation(executor.prepareInvocation.bind(executor) as any);
      server.mockSkillExecutor.execute.mockImplementation((async (...args: Parameters<typeof executor.execute>) => {
        const result = await executor.execute(...args);
        return retainWitness ? result : {...result, synthesizeData: structuredClone(result.synthesizeData)};
      }) as any);
      const result = await callTool(server.tools, 'invoke_skill', {skillId: definition.name, params: {}});
      expect(result).toEqual(expect.objectContaining({success: true}));
      expect(result.synthesizeArtifacts).toHaveLength(3);
      const hidden = result.synthesizeArtifacts.find((entry: any) => entry.stepId === 'hidden');
      const shown = result.synthesizeArtifacts.find((entry: any) => entry.stepId === 'shown');
      const unmapped = result.synthesizeArtifacts.find((entry: any) => entry.stepId === 'unmapped');
      const fetched = await callTool(server.tools, 'fetch_artifact', {artifactId: hidden.artifactId,
        detail: 'rows', offset: 59, limit: 1, purpose: 'Inspect the final sample metric'});
      // The page starts at offset 59; the row states its artifact-wide index.
      expect(fetched.rowShape).toBe('indexed_rows@1');
      expect(fetched.rows).toEqual([{rowIndex: 59, values: [59, 59.25, longText, null]}]);
      const citedRowIndex: number = fetched.rows[0].rowIndex;
      const options = {ownerKey: 'synthesize-test-run',
        allowedTraces: [{traceId: 'test-trace-123', traceSide: 'current' as const}]};
      const view = store.createEvidenceReadView(options);
      expect((await view.resolveReferences([{key: 'flattened', reference: {
        artifactId: unmapped.artifactId, rowIndex: 59}, requiredColumns: ['itemIndex']}]))[0])
        .toEqual({key: 'flattened', status: 'missing', reason: 'synthesize_transformation_unmapped'});
      const requests = [hidden, shown].map((entry: any) => ({key: entry.stepId,
        reference: {artifactId: entry.artifactId, rowIndex: citedRowIndex}, requiredColumns: ['id', 'metric', 'note', 'empty']}));
      const captured = await view.resolveReferences(requests);
      if (retainWitness) {
        for (let index = 0; index < captured.length; index++) {
          expect(captured[index]).toMatchObject({status: 'resolved', originalRowIndex: 59,
            row: {id: 59, metric: 59.25, note: longText, empty: null},
            record: {meta: {evidenceRefId: expect.stringContaining(`:artifact:${requests[index].reference.artifactId}`)}}});
        }
        store.get(hidden.artifactId)!.data.rows[59][1] = 999;
        expect((await view.resolveReferences([requests[0]]))[0]).toMatchObject({status: 'resolved', row: {metric: 59.25}});
      } else {
        expect(captured).toEqual(requests.map(request => ({key: request.key, status: 'missing',
          reason: 'synthesize_transformation_unmapped'})));
      }
      const envelopes = server.emittedUpdates.filter(update => update.type === 'data').flatMap(update => update.content);
      const display = envelopes.find(envelope => envelope.meta.stepId === 'shown');
      expect(display.meta.evidenceRefId).toBeDefined();
      expect((await view.resolveReferences([{key: 'original-display', reference: {
        evidenceRefId: display.meta.evidenceRefId, rowIndex: 59}, requiredColumns: ['metric']}]))[0])
        .toMatchObject({status: 'resolved', row: {metric: 59.25}});
      const restored = RealArtifactStore.fromSnapshot(JSON.parse(JSON.stringify(store.serialize())));
      expect((await restored.createEvidenceReadView(options).resolveReferences(requests)).map(item => item.status))
        .toEqual(['missing', 'missing']);
      expect(server.mockTpService.query).toHaveBeenCalledTimes(3);
    } finally {
      if (previousExists) existsMock.mockImplementation(previousExists);
      else existsMock.mockReset();
      loader.skillRegistry.getSkill.mockImplementation(previousGet);
      loader.skillRegistry.getSkillOrigin.mockImplementation(previousOrigin);
      db.close();
    }
  });
});

describe('analyze_wait_chain', () => {
  // The `loadLearnedSqlFixPairs` suite spies on the already-mocked
  // `fs.existsSync` and restores it to nothing, after which every prompt
  // template reads as absent and `createClaudeMcpServer` throws. The
  // real-execution suites above repair it the same way; reinstate the module
  // factory's own behaviour rather than a looser one.
  beforeAll(() => {
    const realFs = jest.requireActual<typeof fs>('fs');
    jest.mocked(fs.existsSync).mockImplementation(((target: unknown) =>
      typeof target === 'string'
        && (target.includes('perfettoSqlIndex') || target.includes('sql_learning'))
        ? false
        : realFs.existsSync(target as string)) as unknown as typeof fs.existsSync);
  });

  const THREAD_COLUMNS = ['utid', 'tid', 'thread_name', 'thread_upid', 'is_main_thread', 'pid', 'process_name'];

  function threadResult(rows: unknown[][]) {
    return {columns: THREAD_COLUMNS, rows, durationMs: 1} as any;
  }

  /** One sleeping segment woken from IRQ context, with a recursed waker task. */
  function fakeAnalysis(overrides: Record<string, unknown> = {}): any {
    const wakeSource = {
      state: 'S', durMs: 4, eventDurMs: 4, threadName: 'OkHttp Dispatch', threadRole: 'network',
      wakerThreadName: 'swapper/0', wakerProcessName: 'swapper', wakerRole: 'other',
      irqContext: true, wakeSource: 'irq_or_softirq', waitClass: 'network_receive_candidate',
    };
    const child = {
      startTs: 1_500, dur: 1_000_000, startOffsetMs: 0.5, durationMs: 1,
      utid: 77, tid: 1500, upid: 9, processName: 'system_server', threadName: 'Binder:1500_2',
      state: 'S', blockedFunction: null, ioWait: null, cpu: null,
      slices: [], moduleIds: ['binder_ipc'], modules: [],
      reasonItems: [{kind: 'wake_class', waitClass: 'binder_reply'}], reasons: [],
      wakeSourceClass: 'binder_reply', recursionDepth: 1,
    };
    return {
      available: true,
      task: {
        utid: 42, tid: 1200, upid: 7, startTs: 1_000, dur: 10_000_000, durationMs: 10,
        state: 'S', blockedFunction: null, ioWait: null, cpu: null,
        threadName: 'com.example.app', processName: 'com.example.app',
      },
      totalMs: 10, blockingMs: 4, selfMs: 6, externalBlockingPercentage: 40,
      attributableMs: 0, attributablePercentage: 0, eventWaitMs: 4, eventWaitPercentage: 40,
      rootWait: {threadStateId: 1, state: 'S', startTs: 1_000, endTs: 4_001_000, durationMs: 4,
        context: 'in_slice', enclosingSlice: {name: 'Choreographer#doFrame', startTs: 900, dur: 5_000_000, depth: 0}},
      longestEventWait: {utid: 55, processName: 'com.example.app', threadName: 'OkHttp Dispatch', state: 'S',
        durationMs: 4, wakeSourceClass: 'network_receive_candidate'},
      wakeupChain: [{
        startTs: 1_000, dur: 4_000_000, startOffsetMs: 0, durationMs: 4,
        utid: 55, tid: 1301, upid: 7, processName: 'com.example.app', threadName: 'OkHttp Dispatch',
        state: 'S', blockedFunction: null, ioWait: null, cpu: null,
        slices: [], moduleIds: ['network_receive_candidate'], modules: [],
        reasonItems: [{kind: 'state', state: 'S'}, {kind: 'wake_class', waitClass: 'network_receive_candidate'},
          {kind: 'slice', name: 'noise'}],
        reasons: [],
        wakeSourceClass: 'network_receive_candidate',
        semantics: {
          segmentKey: 's1', binderTxns: [], monitorContention: [], ioSignals: [], gcEvents: [],
          cpuCompetition: [], wakeSources: [wakeSource],
        },
        children: [child],
      }],
      moduleBreakdown: [], anomalies: [{id: 'network_receive_wait', severity: 'warning', title: '', detail: '',
        evidenceItems: [], evidence: []}],
      summary: '', recommendationIds: [], recommendations: [],
      warningCodes: [{code: 'display_cut', params: {total: 2, shown: 1}}], warnings: [],
      rawRows: 12, truncated: false,
      chainSegmentCount: 2, chainWaitMs: 5,
      waitClassTotalsMs: {network_receive_candidate: 4, binder_reply: 1},
      slices: [
        {threadStateId: 1, startTs: 1_000, endTs: 4_001_000, durationMs: 4, state: 'S',
          kind: 'sleeping', cpu: null, blockedFunction: null, ioWait: null},
        {threadStateId: 2, startTs: 4_001_000, endTs: 10_001_000, durationMs: 6, state: 'Running',
          kind: 'running', cpu: 3, blockedFunction: null, ioWait: null},
      ],
      directWaker: {threadStateId: null, utid: null, tid: null, threadName: null, processName: null,
        state: null, cpu: null, irqContext: true, kind: 'irq', hintCodes: [], hints: []},
      totalsNs: {blocking: 4_000_000, chainWait: 5_000_000, waiting: 4_000_000,
        work: 0, runnable: 0, deviceWait: 0, eventWait: 4_000_000, other: 0, attributable: 0},
      quantification: {counterfactual: {longestSegmentKey: 's1', longestSegmentDurMs: 4,
        bestCaseDurationMs: 6, maxSavingMs: 4, longestSegmentDurNs: 4_000_000, bestCaseDurationNs: 6_000_000,
        maxSavingNs: 4_000_000, noteCode: 'best_case_only', note: ''},
      frameImpacts: [], hypotheses: [], warnings: []},
      semanticSources: {},
      ...overrides,
    };
  }

  const analyzeSpies: Array<{mockRestore: () => void}> = [];

  function spyAnalyzer(analysis: any = fakeAnalysis()) {
    const spy = jest.spyOn(criticalPathAnalyzer, 'analyzeCriticalPath')
      .mockImplementation(async () => analysis);
    analyzeSpies.push(spy);
    return spy;
  }

  afterEach(() => {
    // Restoring every mock would also drop the fs/template spies other suites
    // in this file install once; only this block's own spy is ours to undo.
    analyzeSpies.splice(0).forEach(spy => spy.mockRestore());
  });

  it('projects the wait shape, retains the segment table, and emits a data envelope', async () => {
    const analyze = spyAnalyzer();
    const server = createTestServer();
    server.mockTpService.query.mockImplementation(async (_traceId: string, sql: string) =>
      (/FROM thread\b/.test(sql)
        ? threadResult([[42, 1200, 'com.example.app', 7, 1, 1200, 'com.example.app']])
        : threadResult([])));
    await callTool(server.tools, 'submit_plan', {
      phases: [{id: 'p1', name: '等待归因', goal: '确认线程在等什么', expectedTools: ['analyze_wait_chain']}],
      successCriteria: 'Identify what the main thread waited on',
    });

    const raw = await server.tools.get('analyze_wait_chain')!.handler({
      process_name: 'com.example.app', main_thread: true,
      start_ts: '1000', end_ts: '10001000', planPhaseId: 'p1',
    }, undefined);
    const payload = JSON.parse(raw.content[0].text);

    // The engine is addressed by the resolved utid and the requested window.
    expect(analyze).toHaveBeenCalledWith(server.mockTpService as any, 'test-trace-123', expect.objectContaining({
      utid: 42, startTs: '1000', endTs: '10001000', recursionEnabled: true,
      ...criticalPathAnalyzer.CRITICAL_PATH_DEFAULTS.agent,
    }));

    expect(payload.success).toBe(true);
    expect(payload.available).toBe(true);
    expect(payload.task).toMatchObject({
      processName: 'com.example.app', threadName: 'com.example.app', tid: 1200, pid: 1200, utid: 42,
      windowStartTs: 1_000, windowEndTs: 10_001_000, windowMs: 10,
    });
    expect(payload.stateBreakdown).toEqual({
      sleeping: {ms: 4, percent: 40},
      running: {ms: 6, percent: 60},
    });
    // The thread's own sleeping time, not the chain's: the recursed waker task's
    // 1 ms belongs to another thread.
    expect(payload.waitingMs).toBe(4);
    expect(payload.chainWaitMs).toBe(5);
    // Both the top-level segment and the recursed waker segment are waits.
    expect(payload.waitClassSummary).toEqual({network_receive_candidate: 4, binder_reply: 1});
    expect(payload.topWaits[0]).toMatchObject({
      durationMs: 4, kind: 'sleeping', wakeSourceClass: 'network_receive_candidate',
      waker: {kind: 'irq_or_softirq', threadName: 'swapper/0', irqContext: true},
    });
    expect(payload.topWaits[0].reasons).toHaveLength(3);
    expect(payload.recursion).toEqual([expect.objectContaining({
      level: 1, processName: 'com.example.app', threadName: 'OkHttp Dispatch',
      childSegments: 1, dominantWaitClass: 'binder_reply', dominantWaitMs: 1,
    })]);
    // The ms figures come with the exact ns they were rounded from, and the
    // engine's reading of the wait with them, under the captured column names.
    expect(payload.summaryRow).toMatchObject({
      window_dur_ns: 10_000_000, attributable_ns: 0, event_wait_ns: 4_000_000, blocking_ns: 4_000_000,
      self_ns: 6_000_000, waiting_ns: 4_000_000, chain_wait_ns: 5_000_000, best_case_ns: 6_000_000,
      max_saving_ns: 4_000_000, sleeping_ns: 4_000_000, running_ns: 6_000_000,
      root_wait_context: 'in_slice', root_wait_state: 'S', root_wait_slice: 'Choreographer#doFrame',
      direct_waker_kind: 'irq', direct_waker_irq_context: true,
    });
    expect(Object.keys(payload.summaryRow).filter(key => /_(ms|pct)$/.test(key))).toEqual([]);
    // The headline is attributable time; coverage and the chain-end leaf follow it.
    const keys = Object.keys(payload);
    expect(keys.indexOf('attributableMs')).toBeLessThan(keys.indexOf('blockingMs'));
    expect(payload).toMatchObject({
      attributableMs: 0, attributablePercentage: 0, eventWaitMs: 4, eventWaitPercentage: 40,
      rootWait: {context: 'in_slice', state: 'S', durationMs: 4, enclosingSlice: 'Choreographer#doFrame'},
      longestEventWait: {threadName: 'OkHttp Dispatch', wakeSourceClass: 'network_receive_candidate'},
    });
    // Every chain wait is a leaf: Perfetto has no waker past it.
    expect(payload.topWaits[0]).toMatchObject({pathRole: 'event_wait', terminal: true});
    expect(payload.directWaker).toMatchObject({kind: 'irq', irqContext: true});
    // Best case and the most the longest segment can save; never an "upper bound".
    expect(payload.counterfactualBestCaseMs).toBe(6);
    expect(payload.counterfactualMaxSavingMs).toBe(4);
    expect(payload).not.toHaveProperty('counterfactualUpperBoundMs');
    expect(payload.deterministicSummary).toContain('4.00 ms');

    // Facts survive the transport cap even though the payload is long.
    expect(readRuntimeToolResultFacts(raw)).toEqual({success: true, planPhaseId: 'p1'});

    const stored = server.artifactStore._artifacts.get(payload.artifactId);
    expect(stored.skillId).toBe('analyze_wait_chain');
    expect(stored.data.columns).toContain('wake_source_class');
    expect(stored.data.columns).toContain('utid');
    expect(stored.data.rows).toHaveLength(2);
    expect(stored.planPhaseId).toBe('p1');

    // Every headline number is a cell of the captured summary row.
    const summary = server.artifactStore._artifacts.get(payload.summaryArtifactId);
    expect(summary.stepId).toBe('wait_summary');
    const cell = (column: string) => summary.data.rows[0][summary.data.columns.indexOf(column)];
    expect(cell('blocking_ms')).toBe(payload.blockingMs);
    // Every key of the projected row is a column of the captured one, with its cell.
    for (const [column, value] of Object.entries(payload.summaryRow)) expect(cell(column)).toBe(value);
    expect(cell('attributable_pct')).toBe(payload.attributablePercentage);
    expect(stored.data.columns).toContain('path_role');
    expect(cell('waiting_ms')).toBe(payload.waitingMs);
    expect(cell('best_case_ms')).toBe(payload.counterfactualBestCaseMs);
    expect(cell('chain_segment_count')).toBe(payload.segmentCount);

    const envelopes = server.emittedUpdates
      .filter((update: any) => update.type === 'data')
      .flatMap((update: any) => update.content);
    const envelope = envelopes.find((item: any) => item.meta.source === 'analyze_wait_chain');
    expect(envelope.meta.evidenceRefId).toBe(payload.evidenceRefId);
    expect(envelope.meta.artifactId).toBe(payload.artifactId);
    expect(envelope.display.layer).toBe('deep');
    expect(envelope.display.columns.find((column: any) => column.name === 'start_ts'))
      .toMatchObject({clickAction: 'navigate_range', durationColumn: 'dur_ns', unit: 'ns'});
  });

  it('captures exact ns cells a numeric claim can prove, and rounded ms cells it cannot', async () => {
    spyAnalyzer();
    const {ArtifactStore: RealArtifactStore} = jest.requireActual<typeof import('../artifactStore')>('../artifactStore');
    const {prepareClaimEvidence} = await import('../../services/evidence/claimEvidencePreparation');
    const {runClaimVerification} = await import('../../services/verifier/claimVerificationRunner');
    const store = new RealArtifactStore();
    const server = createTestServer({artifactStore: store});

    const payload = await callTool(server.tools, 'analyze_wait_chain', {utid: 42, start_ts: 1_000, end_ts: 10_001_000});
    expect(payload.summaryEvidenceRefId).toContain('wait_summary');

    const view = store.createEvidenceReadView({
      ownerKey: 'wait-chain-test', allowedTraces: [{traceId: 'test-trace-123', traceSide: 'current' as const}],
    });
    const verify = async (
      evidenceRefId: string, column: string, cellValue: number, claimed: {value: number; unit: string},
    ) => {
      const reference = {evidenceRefId, rowIndex: 0, column, value: cellValue};
      const conclusionContract: import('../../agent/core/conclusionContract').ConclusionContract = {
        schemaVersion: 'conclusion_contract_v1', mode: 'focused_answer', bindingEligibility: 'eligible',
        conclusions: [], clusters: [], evidenceChain: [], uncertainties: [], nextSteps: [],
        claims: [{id: 'c1', kind: 'numeric', text: `The value is ${claimed.value} ${claimed.unit}`, references: [reference],
          semantics: {schemaVersion: 'claim_semantics@1', predicate: 'numeric.cell', polarity: 'affirmed',
            discourse: 'asserted', quantifier: 'one', modality: 'certain',
            scope: {population: 'cited_rows', subjectRefs: [reference]},
            numeric: {operator: 'eq', value: claimed.value, unit: claimed.unit}}}],
      };
      const preparedEvidence = await prepareClaimEvidence({conclusionContract, evidenceReadView: view});
      return runClaimVerification({conclusionContract, preparedEvidence}).claimVerificationResult.claimResults[0];
    };

    // Exact ns cells prove a matching value in any time unit and reject a wrong one.
    expect((await verify(payload.summaryEvidenceRefId, 'blocking_ns', 4_000_000, {value: 4, unit: 'ms'}))
      .deterministicProof?.status).toBe('proved');
    expect((await verify(payload.summaryEvidenceRefId, 'chain_wait_ns', 5_000_000, {value: 5_000_000, unit: 'ns'}))
      .deterministicProof?.status).toBe('proved');
    expect((await verify(payload.summaryEvidenceRefId, 'blocking_ns', 4_000_000, {value: 5, unit: 'ms'}))
      .deterministicProof?.status).toBe('rejected');
    // A segment's exact duration proves too.
    expect((await verify(payload.evidenceRefId, 'dur_ns', 4_000_000, {value: 4, unit: 'ms'}))
      .deterministicProof?.status).toBe('proved');
    // Rounded display cells carry no producer semantics: neither proved nor contradicted.
    for (const column of ['blocking_ms', 'external_blocking_pct']) {
      const result = await verify(payload.summaryEvidenceRefId, column, column === 'blocking_ms' ? 4 : 40,
        {value: column === 'blocking_ms' ? 4 : 40, unit: column === 'blocking_ms' ? 'ms' : '%'});
      expect(result.deterministicProof?.status).toBe('candidate');
      expect(result.deterministicProof?.reason).toBe('unit_authority_unknown');
    }

    // What the answer says in words about the wait is a cell too: where it
    // sat, what ended it, and each anomaly, cited under the projection's keys.
    const cite = async (reference: import('../../agent/core/conclusionContract').ConclusionContractClaimReference) => {
      const conclusionContract: import('../../agent/core/conclusionContract').ConclusionContract = {
        schemaVersion: 'conclusion_contract_v1', mode: 'focused_answer', bindingEligibility: 'eligible',
        conclusions: [], clusters: [], evidenceChain: [], uncertainties: [], nextSteps: [],
        claims: [{id: 'c1', kind: 'categorical', text: 'The wait is as cited.', references: [reference]}],
      };
      const preparedEvidence = await prepareClaimEvidence({conclusionContract, evidenceReadView: view});
      return runClaimVerification({conclusionContract, preparedEvidence}).claimVerificationResult
        .claimResults[0].referenceCells?.map(cell => cell.status);
    };
    for (const [column, value] of Object.entries(payload.summaryRow)) {
      expect(await cite({evidenceRefId: payload.summaryEvidenceRefId, column, value: value as string | number | boolean}))
        .toEqual(['matched']);
    }
    expect(await cite({evidenceRefId: payload.anomaliesEvidenceRefId, rowSelector: {id: 'network_receive_wait'},
      column: 'severity', value: 'warning'})).toEqual(['matched']);
    // The projection's own key for the same fact is not a column.
    expect(await cite({evidenceRefId: payload.summaryEvidenceRefId, column: 'rootWait', value: 'in_slice'}))
      .toEqual(['missing']);
  });

  it('stores an empty anomaly table when none was raised, and no state split it did not measure', async () => {
    const {slices: _slices, ...unmeasured} = fakeAnalysis();
    spyAnalyzer({...unmeasured, anomalies: []});
    const server = createTestServer();
    const payload = await callTool(server.tools, 'analyze_wait_chain', {utid: 42, start_ts: 1_000, end_ts: 10_001_000});
    const anomalies = [...server.artifactStore._artifacts.values()].find((artifact: any) => artifact.stepId === 'wait_anomalies');
    expect(payload.anomaliesEvidenceRefId).toContain('wait_anomalies');
    expect(anomalies.data).toEqual({columns: ['id', 'severity'], rows: []});
    expect(Object.keys(payload.summaryRow).filter(key => /^(sleeping|uninterruptible|runnable|running)_ns$/.test(key))).toEqual([]);
  });

  it('names the unavailable reason instead of an empty wait chain', async () => {
    spyAnalyzer(fakeAnalysis({
      available: false, unavailableReason: 'task_state_running', wakeupChain: [], blockingMs: 0, selfMs: 10,
      task: {utid: 42, tid: 1200, upid: 7, startTs: 1_000, dur: 10_000_000, durationMs: 10,
        state: 'Running', threadName: 'com.example.app', processName: 'com.example.app'},
    }));
    const server = createTestServer();

    const payload = await callTool(server.tools, 'analyze_wait_chain', {utid: 42, start_ts: 1_000, end_ts: 10_001_000});

    expect(payload).toMatchObject({success: true, available: false, unavailableReason: 'task_state_running'});
    expect(payload.topWaits).toEqual([]);
  });

  it('reads wait totals and the segment count from the whole chain, not the displayed prefix', async () => {
    // The engine may display 200 segments of a 250-segment chain; routing
    // numbers must still describe all 250.
    spyAnalyzer(fakeAnalysis({
      truncated: true, chainSegmentCount: 250, chainWaitMs: 900,
      waitClassTotalsMs: {unknown: 800, network_receive_candidate: 100},
    }));
    const server = createTestServer();

    const payload = await callTool(server.tools, 'analyze_wait_chain', {thread_state_id: 1});

    expect(payload).toMatchObject({
      segmentCount: 250, chainWaitMs: 900, truncated: true,
      waitClassSummary: {unknown: 800, network_receive_candidate: 100},
    });
    // `topWaits` still lists the displayed prefix: the fake's segment and its child.
    expect(payload.topWaits).toHaveLength(2);
  });

  it('passes the engine\'s own reason through, never one re-derived from the task state', async () => {
    // A range whose only slice is Running reads like a Running selection, but
    // the engine said the window had no waiting time; that is what the model gets.
    spyAnalyzer(fakeAnalysis({
      available: false, unavailableReason: 'no_waiting_time', wakeupChain: [], blockingMs: 0, selfMs: 10,
      task: {utid: 42, tid: 1200, upid: 7, startTs: 1_000, dur: 10_000_000, durationMs: 10,
        state: 'Running', threadName: 'com.example.app', processName: 'com.example.app'},
      slices: [{threadStateId: 2, startTs: 1_000, endTs: 10_001_000, durationMs: 10, state: 'Running',
        kind: 'running', cpu: 3, blockedFunction: null, ioWait: null}],
    }));
    const server = createTestServer();

    const payload = await callTool(server.tools, 'analyze_wait_chain', {utid: 42, start_ts: 1_000, end_ts: 10_001_000});

    expect(payload).toMatchObject({success: true, available: false, unavailableReason: 'no_waiting_time'});
  });

  it('answers an engine input error as a refusal naming the fix, and any other failure as a failure', async () => {
    const analyze = spyAnalyzer();
    analyze.mockImplementationOnce(async () => {
      throw new criticalPathAnalyzer.CriticalPathInputError('thread_state_not_found', 'thread_state 9182 not found');
    });
    const server = createTestServer();

    const refused = await server.tools.get('analyze_wait_chain')!.handler({thread_state_id: '9182'}, undefined);
    expect(JSON.parse(refused.content[0].text)).toMatchObject({
      success: false,
      error: 'thread_state_not_found',
      action_required: 'provide_existing_thread_state_id',
      detail: 'thread_state 9182 not found',
    });
    expect(isPolicyRefusalResult(refused)).toBe(true);

    analyze.mockImplementationOnce(async () => {
      throw new Error('trace processor went away');
    });
    const failed = await server.tools.get('analyze_wait_chain')!.handler({thread_state_id: '9182'}, undefined);
    const failedPayload = JSON.parse(failed.content[0].text);
    expect(failedPayload).toMatchObject({success: false, error: 'trace processor went away'});
    expect(failedPayload).not.toHaveProperty('action_required');
    expect(isPolicyRefusalResult(failed)).toBe(false);
  });

  it('asks the caller to narrow an ambiguous thread instead of answering about one of them', async () => {
    const analyze = spyAnalyzer();
    const server = createTestServer();
    server.mockTpService.query.mockImplementation(async () => threadResult([
      [61, 1401, 'pool-1-thread-1', 7, 0, 1200, 'com.example.app'],
      [62, 1402, 'pool-1-thread-2', 7, 0, 1200, 'com.example.app'],
    ]));

    const raw = await server.tools.get('analyze_wait_chain')!.handler({
      process_name: 'com.example.app', thread_name: 'pool-1-thread',
      start_ts: 1_000, end_ts: 10_001_000,
    }, undefined);
    const payload = JSON.parse(raw.content[0].text);

    expect(payload).toMatchObject({
      success: false, error: 'ambiguous_thread_selection', action_required: 'narrow_thread_selection',
      candidatesAtLeast: 2, candidatesTruncated: false,
    });
    expect(payload.candidates.map((candidate: any) => candidate.utid)).toEqual([61, 62]);
    expect(readRuntimeToolResultFacts(raw)).toEqual({success: false});
    // A selector the model can fix is not a broken tool: counting it toward the
    // circuit breaker's failure rate would shrink the room it needs to fix it.
    expect(isPolicyRefusalResult(raw)).toBe(true);
    expect(analyze).not.toHaveBeenCalled();
  });

  it('refuses an unprintable thread name as a caller error, and hands the run signal to the engine', async () => {
    const analyze = spyAnalyzer();
    const server = createTestServer();

    const refused = await server.tools.get('analyze_wait_chain')!.handler({
      process_name: 'com.example.app', thread_name: 'main\u0000x', start_ts: 1_000, end_ts: 10_001_000,
    }, undefined);
    expect(JSON.parse(refused.content[0].text)).toMatchObject({
      success: false, error: 'invalid_name', action_required: 'provide_printable_name_up_to_200_chars',
    });
    expect(isPolicyRefusalResult(refused)).toBe(true);
    expect(analyze).not.toHaveBeenCalled();

    await callTool(server.tools, 'analyze_wait_chain', {thread_state_id: 5});
    expect((analyze.mock.calls[0] as unknown[])[2]).toHaveProperty('signal');
  });

  it('asks for a thread when the selector matches nothing', async () => {
    const analyze = spyAnalyzer();
    const server = createTestServer();
    server.mockTpService.query.mockImplementation(async () => threadResult([]));

    const payload = await callTool(server.tools, 'analyze_wait_chain', {
      process_name: 'com.absent', start_ts: 1_000, end_ts: 10_001_000,
    });

    expect(payload).toMatchObject({success: false, error: 'thread_not_found', action_required: 'specify_thread'});
    expect(analyze).not.toHaveBeenCalled();
  });

  it.each([
    [{utid: 42}, 'provide_start_and_end_ts'],
    [{utid: 42, start_ts: 10_000, end_ts: 1_000}, 'provide_end_ts_after_start_ts'],
  ])('refuses an unusable window (%j)', async (params, actionRequired) => {
    const analyze = spyAnalyzer();
    const server = createTestServer();

    const payload = await callTool(server.tools, 'analyze_wait_chain', params);

    expect(payload).toMatchObject({success: false, action_required: actionRequired});
    expect(analyze).not.toHaveBeenCalled();
  });

  it('takes the window from thread_state_id without requiring start_ts/end_ts', async () => {
    const analyze = spyAnalyzer();
    const server = createTestServer();

    const payload = await callTool(server.tools, 'analyze_wait_chain', {thread_state_id: '9182'});

    expect(payload.success).toBe(true);
    expect(analyze).toHaveBeenCalledWith(server.mockTpService as any, 'test-trace-123', expect.objectContaining({
      threadStateId: '9182',
    }));
    expect(analyze.mock.calls[0][2]).not.toHaveProperty('utid');
  });

  it('exposes its whole description: one over the runtime cap is cut to its first paragraph', () => {
    // The previous description was 1146 characters, so the model saw only its
    // opening sentence: no selectors, no unavailable reasons, no routing.
    const {toolDefinitions} = createTestServer();
    const description = toolDefinitions.find(def => def.name === 'analyze_wait_chain')?.shared.description;
    expect(description).toBe(requirePromptSegment('prompt-analyze-wait-chain-tool-description'));
    expect(description).toContain('attributableMs');
    expect(description).toContain('wait_open_at_trace_end');
  });

  describe('placeholders and selector conflicts', () => {
    const OWNER_COLUMNS = ['thread_state_id', 'ts', 'end_ts', 'utid', 'tid', 'thread_name', 'thread_upid',
      'is_main_thread', 'pid', 'process_name'];
    /** thread_state 0 belongs to a kworker, as on the real device_io_main_thread trace. */
    const kworkerOwner = () => ({columns: OWNER_COLUMNS,
      rows: [[0, 500, 580, 56, 90, 'kworker/3:0H', 1, 1, 90, 'kworker/3:0H']], durationMs: 1} as any);

    it('drops the placeholders strict schemas force a model to send', () => {
      // Real arguments of a GLM call on device_lock_contention and rooted_anr_input.
      expect(normalizeWaitChainSelectors({
        thread_state_id: '0', utid: '630', upid: '599', pid: '2992', tid: '2992',
        process_name: 'com.google.android.providers.media.module', thread_name: '', main_thread: true,
        start_ts: '6627880696920', end_ts: '6639899437404',
      })).toEqual({
        threadStateId: '0', utid: '630', upid: '599', pid: '2992', tid: '2992',
        processName: 'com.google.android.providers.media.module', mainThread: true,
        startTs: '6627880696920', endTs: '6639899437404',
      });
      expect(normalizeWaitChainSelectors({
        thread_state_id: '9712', utid: '0', tid: '0', upid: '3', process_name: 'com.tracedemo.stress',
        main_thread: false, start_ts: '0', end_ts: '0',
      })).toEqual({threadStateId: '9712', upid: '3', processName: 'com.tracedemo.stress'});
      // `null` spelled as a string, and an empty window beside a row.
      expect(normalizeWaitChainSelectors({
        thread_state_id: 'null', utid: 42, start_ts: 5, end_ts: 9, thread_name: 'undefined',
      })).toEqual({utid: 42, startTs: 5, endTs: 9});
      expect(normalizeWaitChainSelectors({thread_state_id: 45402, start_ts: '66', end_ts: '66'}))
        .toEqual({threadStateId: 45402});
    });

    it('answers the named thread and window when a placeholder row belongs elsewhere, and says so', async () => {
      const analyze = spyAnalyzer();
      const server = createTestServer();
      server.mockTpService.query.mockImplementation(async (_traceId: string, sql: string) =>
        (/FROM thread_state AS target/.test(sql) ? kworkerOwner() : threadResult([])));

      const payload = await callTool(server.tools, 'analyze_wait_chain', {
        thread_state_id: '0', utid: '684', tid: '4370', thread_name: 'roid.apps.scone', main_thread: false,
        start_ts: '1000', end_ts: '10001000',
      });

      expect(payload.success).toBe(true);
      const options = analyze.mock.calls[0][2] as Record<string, unknown>;
      expect(options).toMatchObject({utid: 684, startTs: '1000', endTs: '10001000'});
      expect(options).not.toHaveProperty('threadStateId');
      expect(payload.warnings[0]).toContain('thread_state_id 0');
    });

    it('refuses a row that contradicts the requested process when no thread and window can replace it', async () => {
      const analyze = spyAnalyzer();
      const server = createTestServer();
      server.mockTpService.query.mockImplementation(async (_traceId: string, sql: string) =>
        (/FROM thread_state AS target/.test(sql) ? kworkerOwner() : threadResult([])));

      const raw = await server.tools.get('analyze_wait_chain')!.handler({
        thread_state_id: '0', upid: '599', process_name: 'com.google.android.providers.media.module',
      }, undefined);
      const payload = JSON.parse(raw.content[0].text);

      expect(payload).toMatchObject({
        success: false, error: 'selector_conflict', action_required: 'drop_thread_state_id_or_use_its_thread',
        conflicts: ['upid', 'process_name'],
        threadStateOwner: {threadStateId: 0, utid: 56, threadName: 'kworker/3:0H'},
        requestedThread: {upid: '599', processName: 'com.google.android.providers.media.module'},
      });
      expect(isPolicyRefusalResult(raw)).toBe(true);
      expect(analyze).not.toHaveBeenCalled();
    });

    it('keeps a row whose owner matches the requested process', async () => {
      const analyze = spyAnalyzer();
      const server = createTestServer();
      server.mockTpService.query.mockImplementation(async (_traceId: string, sql: string) =>
        (/FROM thread_state AS target/.test(sql)
          ? {columns: OWNER_COLUMNS, rows: [[9712, 500, 900, 3, 11000, 'racedemo.stress', 3, 1, 11000,
            'com.tracedemo.stress']], durationMs: 1} as any
          : threadResult([])));

      const payload = await callTool(server.tools, 'analyze_wait_chain', {
        thread_state_id: '9712', upid: '3', process_name: 'com.tracedemo.stress', main_thread: true,
      });

      expect(payload.success).toBe(true);
      expect(analyze.mock.calls[0][2]).toMatchObject({threadStateId: '9712'});
    });

    it('refuses a thread with no scheduling data in the window and names threads that have some', async () => {
      spyAnalyzer(fakeAnalysis({
        available: false, unavailableReason: 'no_thread_state_in_window', wakeupChain: [], slices: [],
        task: {utid: 630, tid: null, upid: 599, startTs: 1_000, dur: 10_000_000, durationMs: 10, state: null},
      }));
      const server = createTestServer();
      server.mockTpService.query.mockImplementation(async (_traceId: string, sql: string) =>
        (/thread_state_rows/.test(sql)
          ? {columns: [...THREAD_COLUMNS, 'thread_state_rows'],
            rows: [[631, 2992, 'd.process.media', 599, 1, 2992, 'android.process.media', 57]], durationMs: 1} as any
          : threadResult([])));

      const raw = await server.tools.get('analyze_wait_chain')!.handler({utid: 630, start_ts: 1_000, end_ts: 10_001_000}, undefined);
      const payload = JSON.parse(raw.content[0].text);

      expect(payload).toMatchObject({
        success: false, error: 'no_thread_state_in_window', action_required: 'choose_thread_with_sched_data',
        processHasSchedData: true,
        candidates: [{utid: 631, threadName: 'd.process.media', threadStateRows: 57}],
      });
      expect(isPolicyRefusalResult(raw)).toBe(true);
      // Nothing about the empty thread is stored as evidence.
      expect(payload).not.toHaveProperty('artifactId');
    });
  });
});

describe('model-facing tool descriptions', () => {
  it('keep template authoring and SPDX comments out of every description', () => {
    const {toolDefinitions} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-a'],
      knowledgeSourceIds: ['kb-a'], knowledgeScope: {tenantId: 't', workspaceId: 'w', userId: 'u'},
      referenceTraceId: 'reference-trace',
      analysisHistoryReader: createAnalysisHistoryReader({getTurns: () => [], assertActive: () => {}})});
    // Conditionally registered tools render their descriptions separately.
    expect(toolDefinitions.map(definition => definition.name))
      .toEqual(expect.arrayContaining(['read_session_history', 'compare_skill']));
    for (const definition of toolDefinitions) {
      expect(definition.shared.description).not.toMatch(/<!--|SPDX|Copyright \(C\)/);
    }
  });
});

// A governance refusal carries `action_required`, which keeps it out of the circuit
// breaker's failure rate; a missing capability carries no instruction and still counts.
describe('source and knowledge governance refusals', () => {
  const callRaw = (tools: Map<string, ToolDef>, name: string, params: Record<string, any>) =>
    tools.get(name)!.handler(params, undefined);
  const expectRefusal = (raw: any, expected: Record<string, unknown>) => {
    expect(JSON.parse(raw.content[0].text)).toMatchObject({success: false, ...expected});
    expect(isPolicyRefusalResult(raw)).toBe(true);
  };

  it('refuses an exhausted source budget with what to do instead', async () => {
    const reference = {referenceId: 'source-a', codebaseId: 'app-codebase', filePath: 'src/StartupHooks.kt',
      lineRange: {start: 1, end: 1}};
    const sourceAccess = {
      find: jest.fn(),
      search: jest.fn(async () => ({success: true, codebaseId: 'app-codebase', truncated: false,
        coverageComplete: true, matches: [{...reference, matchLines: [1]}]})),
      read: jest.fn(async () => ({success: true, codebaseId: 'app-codebase', truncated: false, reference})),
    };
    const {tools, sourceUse} = createTestServer({
      codeAwareMode: 'metadata_only',
      codebaseIds: ['app-codebase'],
      sourceDepth: 'locate',
      onDemandSourceAccess: sourceAccess as any,
    });
    for (let i = 0; i < 4; i++) await callRaw(tools, 'search_codebase', {query: 'StartupHooks'});
    for (let i = 0; i < 3; i++) await callRaw(tools, 'read_codebase_file', {file_path: 'src/StartupHooks.kt'});

    expectRefusal(await callRaw(tools, 'search_codebase', {query: 'StartupHooks'}), {
      unsupportedReason: 'source_search_budget_exceeded',
      action_required: 'continue_with_existing_source_evidence',
    });
    expectRefusal(await callRaw(tools, 'read_codebase_file', {file_path: 'src/StartupHooks.kt'}), {
      unsupportedReason: 'source_read_budget_exceeded',
      action_required: 'continue_with_existing_source_evidence',
    });
    // The refused calls never reached the source.
    expect(sourceAccess.search).toHaveBeenCalledTimes(4);
    expect(sourceAccess.read).toHaveBeenCalledTimes(3);
    // Earlier hits located source; the budget stop keeps coverage incomplete.
    expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'located', coverageComplete: false});
  });

  it('delivers what fits in the run token budget instead of refusing a whole result', async () => {
    const big = 'x'.repeat(20_000);
    const sourceAccess = {
      find: jest.fn(),
      search: jest.fn(async () => ({success: true, codebaseId: 'app-codebase', truncated: false,
        coverageComplete: true, moreResults: false, matches: [1, 2, 3].map(line => ({
          referenceId: `source-${line}`, codebaseId: 'app-codebase', filePath: `src/F${line}.kt`,
          lineRange: {start: 1, end: 1}, matchLines: [1], text: big}))})),
      read: jest.fn(async (input: {maxLines?: number; lineCap?: number}) => {
        const count = Math.min(input.maxLines ?? 80, input.lineCap ?? 200);
        return {success: true, codebaseId: 'app-codebase', truncated: false,
          reference: {referenceId: 'source-read', codebaseId: 'app-codebase', filePath: 'src/R.kt',
            lineRange: {start: 1, end: count}, text: Array.from({length: count}, () => 'y'.repeat(400)).join('\n')},
          window: {totalLines: 500, omittedBefore: 0, omittedAfter: 500 - count, nextStartLine: count + 1,
            symbolCoverage: 'not_assessed' as const}};
      }),
    };
    const {tools} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-codebase'],
      sourceDepth: 'locate', onDemandSourceAccess: sourceAccess as any});

    // Locate allows 12000 tokens: two 5000-token windows fit, the third is paged.
    const search = await callTool(tools, 'search_codebase', {query: 'x'});
    expect(search.matches.map((match: {filePath: string}) => match.filePath)).toEqual(['src/F1.kt', 'src/F2.kt']);
    expect(search).toEqual(expect.objectContaining({success: true, moreResults: true, fileCount: 2,
      coverageComplete: true}));
    expect(search.budget.tokensLeft).toBeLessThan(2_000);

    // The depth caps one window at 80 lines; the rest of the budget trims it further.
    const read = await callTool(tools, 'read_codebase_file', {file_path: 'src/R.kt', max_lines: 200});
    expect(sourceAccess.read).toHaveBeenCalledWith(expect.objectContaining({maxLines: 200, lineCap: 80}));
    expect(read.success).toBe(true);
    const end = read.reference.lineRange.end;
    expect(end).toBeLessThan(80);
    expect(end).toBeGreaterThan(0);
    expect(read.reference.numberedText.split('\n')).toHaveLength(end);
    expect(read).toEqual(expect.objectContaining({truncated: true,
      window: expect.objectContaining({omittedAfter: 500 - end, nextStartLine: end + 1})}));
    expect(read.budget.tokensLeft).toBeGreaterThanOrEqual(0);

    // Nothing fits any more: a refusal with what to do instead.
    const refused = await callRaw(tools, 'search_codebase', {query: 'x'});
    expectRefusal(refused, {unsupportedReason: 'budget_exceeded',
      action_required: 'continue_with_existing_source_evidence'});
  });

  it('counts resolve_symbol against the run search budget', async () => {
    const {tools} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: ['app-codebase'],
      codebaseRegistry: capableCodebaseRegistry(['app-codebase']), ragStore: emptyIndexedStore(),
      sourceDepthPolicy: locatePolicy({searches: 1})});
    await callRaw(tools, 'resolve_symbol', {symbol: 'StartupHooks'});

    expectRefusal(await callRaw(tools, 'resolve_symbol', {symbol: 'StartupHooks'}), {
      unsupportedReason: 'source_search_budget_exceeded',
      action_required: 'continue_with_existing_source_evidence',
    });
  });

  it('refuses a resolve_symbol result past the token budget before issuing any reference', async () => {
    const {tools, sourceUse} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: ['app-codebase'],
      codebaseRegistry: capableCodebaseRegistry(['app-codebase']), ragStore: emptyIndexedStore(),
      sourceDepthPolicy: locatePolicy({tokens: 1})});

    expectRefusal(await callRaw(tools, 'resolve_symbol', {symbol: 'StartupHooks'}), {
      unsupportedReason: 'budget_exceeded',
      action_required: 'continue_with_existing_source_evidence',
    });
    expect(sourceUse.getSourceUseDecision()).toMatchObject({references: [], usedCodebaseIds: []});
  });

  it('refuses a codebase outside the session whitelist', async () => {
    const {tools} = createTestServer({
      codeAwareMode: 'metadata_only',
      codebaseIds: ['app-a', 'app-b'],
      codebaseRegistry: capableCodebaseRegistry(['app-a', 'app-b']),
    });

    expectRefusal(await callRaw(tools, 'search_codebase', {query: 'StartupHooks'}), {
      unsupportedReason: 'whitelisted_codebase_id_required',
      action_required: 'list_codebases',
    });
    expectRefusal(await callRaw(tools, 'lookup_app_source', {query: 'StartupHooks', codebase_id: 'other'}), {
      unsupportedReason: 'codebase_not_whitelisted',
      action_required: 'retry_without_codebase_id',
    });
    expectRefusal(await callRaw(tools, 'lookup_aosp_source', {query: 'Looper', codebase_id: 'other'}), {
      unsupportedReason: 'codebase_not_whitelisted',
      action_required: 'retry_without_codebase_id',
    });
  });

  it('refuses a patch whose context was never looked up', async () => {
    const {tools} = createTestServer({
      codeAwareMode: 'provider_send',
      codebaseIds: ['app-codebase'],
      codebaseRegistry: capableCodebaseRegistry(['app-codebase']),
      sourceDepth: 'mechanism',
    });

    expectRefusal(await callRaw(tools, 'propose_patch', {
      context_chunk_ids: ['chunk-never-looked-up'],
      problem: 'Startup hook blocks the main thread.',
    }), {
      result: expect.objectContaining({patchStatus: 'unverified', unsupportedReason: 'missing_context_chunk'}),
      action_required: 'lookup_source_before_patch',
    });
  });

  it.each(['constructor', '__proto__', 'toString'])('does not read a patch reason %s as a refusal', async reason => {
    const propose = jest.spyOn(PatchProposer.prototype, 'propose').mockReturnValue({
      patchStatus: 'unverified', unsupportedReason: reason,
    } as ReturnType<PatchProposer['propose']>);
    try {
      const {tools} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-codebase'],
        codebaseRegistry: capableCodebaseRegistry(['app-codebase']), sourceDepth: 'mechanism'});

      const raw = await callRaw(tools, 'propose_patch', {
        context_chunk_ids: ['chunk-a'], problem: 'Startup hook blocks the main thread.',
      });

      expect(JSON.parse(raw.content[0].text)).not.toHaveProperty('action_required');
      expect(isPolicyRefusalResult(raw)).toBe(false);
    } finally { propose.mockRestore(); }
  });

  // Path governance answers with what to do instead and never echoes the requested path or root.
  describe('source path governance', () => {
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const withRegisteredSource = async (
      run: (input: {
        codebaseRegistry: CodebaseRegistry; codebaseId: string; root: string; ledger: CodeLookupLedger;
      }) => Promise<void>,
    ) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-source-path-refusal-'));
      try {
        const root = path.join(tmpDir, 'app');
        fs.mkdirSync(path.join(root, 'src'), {recursive: true});
        fs.mkdirSync(path.join(root, 'tools'), {recursive: true});
        fs.mkdirSync(path.join(root, '.gitnexus'), {recursive: true});
        fs.writeFileSync(path.join(root, 'src', 'StartupHooks.kt'), 'class StartupHooks\n');
        fs.writeFileSync(path.join(root, 'tools', 'Unregistered.kt'), 'class Unregistered\n');
        const codebaseRegistry = new CodebaseRegistry(path.join(tmpDir, 'codebases.json'));
        const ref = codebaseRegistry.register({kind: 'app_source', displayName: 'App', rootPath: root,
          rootAuthorization: 'native_picker', pathFilters: ['src'], sendToProvider: true, ...scope});
        const ledger = new CodeLookupLedger('path-refusal', 1, path.join(tmpDir, 'ledger.jsonl'));
        await run({codebaseRegistry, codebaseId: ref.codebaseId, root, ledger});
      } finally { fs.rmSync(tmpDir, {recursive: true, force: true}); }
    };
    // A refusal is charged like the thrown path it replaced: rejected, zero tokens, nothing returned.
    const expectRejectedLedgerEntry = (ledger: CodeLookupLedger, toolName: string) =>
      expect(ledger.getEntries()).toEqual([expect.objectContaining({toolName, outcome: 'rejected',
        returnedReferenceCount: 0, tokensSpent: 0, chunkIds: []})]);

    it.each(['metadata_only', 'provider_send'] as const)(
      'refuses a %s read outside the registered path filters',
      async codeAwareMode => withRegisteredSource(async ({codebaseRegistry, codebaseId, root}) => {
        const {tools, sourceUse} = createTestServer({codeAwareMode, codebaseIds: [codebaseId],
          codebaseRegistry, knowledgeScope: scope});

        const raw = await callRaw(tools, 'read_codebase_file', {file_path: 'tools/Unregistered.kt'});

        expectRefusal(raw, {
          codebaseId,
          unsupportedReason: 'source_path_outside_registered_filters',
          action_required: 'locate_path_with_search_codebase',
          sourceReferences: [],
        });
        expect(raw.content[0].text).not.toContain('Unregistered');
        expect(raw.content[0].text).not.toContain(root);
        // A refused call reached no source, so it queried nothing.
        expect(sourceUse.getSourceUseDecision()).toMatchObject({attemptedTools: ['read_codebase_file'],
          queriedCodebaseIds: [], usedCodebaseIds: [], references: []});
      }),
    );

    it.each([
      ['a non-source extension', 'src/notes.txt', 'notes', 'source_extension_not_allowed'],
      ['an excluded directory', 'src/build/Generated.kt', 'Generated', 'source_path_outside_registered_filters'],
    ])('refuses a read of %s without echoing it', async (_label, filePath, needle, unsupportedReason) =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId, root, ledger}) => {
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: [codebaseId],
          codebaseRegistry, knowledgeScope: scope, codeLookupLedger: ledger});

        const raw = await callRaw(tools, 'read_codebase_file', {file_path: filePath});

        expectRefusal(raw, {codebaseId, unsupportedReason, action_required: 'locate_path_with_search_codebase',
          sourceReferences: []});
        expect(raw.content[0].text).not.toContain(needle);
        expect(raw.content[0].text).not.toContain(root);
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted',
          attemptedTools: ['read_codebase_file'], queriedCodebaseIds: [], usedCodebaseIds: [], references: []});
        expectRejectedLedgerEntry(ledger, 'read_codebase_file');
      }));

    it.each([
      ['an excluded directory', 'src/build/Generated.kt', 'Generated', 'source_path_outside_registered_filters'],
      ['a non-source extension', 'src/notes.txt', 'notes', 'source_extension_not_allowed'],
    ])('refuses a graph symbol lookup scoped to %s without echoing it', async (_label, filePath, needle, unsupportedReason) =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId, root, ledger}) => {
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [codebaseId],
          codebaseRegistry, knowledgeScope: scope, codeLookupLedger: ledger});

        const raw = await callRaw(tools, 'inspect_code_symbol', {symbol: 'StartupHooks', file_path: filePath});

        expectRefusal(raw, {codebaseId, unsupportedReason, action_required: 'locate_path_with_search_codebase',
          references: []});
        expect(raw.content[0].text).not.toContain(needle);
        expect(raw.content[0].text).not.toContain(root);
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted',
          attemptedTools: ['inspect_code_symbol'], queriedCodebaseIds: [], usedCodebaseIds: [], references: []});
        expectRejectedLedgerEntry(ledger, 'inspect_code_symbol');
      }));

    it('keeps a malformed graph file path a thrown failure, not a refusal', async () =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId}) => {
        const {tools} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [codebaseId],
          codebaseRegistry, knowledgeScope: scope});

        await expect(callRaw(tools, 'inspect_code_symbol', {symbol: 'StartupHooks', file_path: 'src/../tools/X.kt'}))
          .rejects.toThrow('source_path_invalid');
      }));

    // An empty, complete search of a prefix nothing admitted lies under would read as source absence.
    it.each([
      ['outside the registered filters', 'tools'],
      ['inside an excluded directory', 'src/build'],
    ])('refuses a search whose path prefix is %s instead of reporting complete absence', async (_label, prefix) =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId, root, ledger}) => {
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [codebaseId],
          codebaseRegistry, knowledgeScope: scope, codeLookupLedger: ledger});

        const raw = await callRaw(tools, 'search_codebase', {query: 'Unregistered', path_prefix: prefix});

        expectRefusal(raw, {codebaseId, matches: [],
          unsupportedReason: 'source_path_prefix_outside_registered_filters',
          action_required: 'retry_search_without_path_prefix'});
        expect(raw.content[0].text).not.toContain(`"${prefix}`);
        expect(raw.content[0].text).not.toContain(root);
        // Nothing was searched: no backend or coverage claim reaches the model.
        for (const field of ['coverageComplete', 'backend', 'enumerationBackend', 'backendFidelity']) {
          expect(JSON.parse(raw.content[0].text)).not.toHaveProperty(field);
        }
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted', queriedCodebaseIds: [],
          usedCodebaseIds: []});
        expect(sourceUse.getSourceUseDecision()?.coverageComplete).toBeUndefined();
        expectRejectedLedgerEntry(ledger, 'search_codebase');

        // The refusal states no coverage, so a later complete search in scope can still conclude absence.
        await callRaw(tools, 'search_codebase', {query: 'NoSuchSymbolAnywhere'});
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'not_found_complete', coverageComplete: true});
      }));

    it('lets an ancestor path prefix search the whole registered scope and conclude absence', async () =>
      withRegisteredSource(async ({codebaseRegistry, root}) => {
        fs.mkdirSync(path.join(root, 'src', 'feature'));
        fs.writeFileSync(path.join(root, 'src', 'feature', 'Feature.kt'), 'class FeatureNeedle\n');
        const feature = codebaseRegistry.register({kind: 'app_source', displayName: 'Feature', rootPath: root,
          rootAuthorization: 'native_picker', pathFilters: ['src/feature'], sendToProvider: true, ...scope});
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [feature.codebaseId],
          codebaseRegistry, knowledgeScope: scope});

        const found = JSON.parse((await callRaw(tools, 'search_codebase', {query: 'FeatureNeedle', path_prefix: 'src'}))
          .content[0].text);
        expect(found).toMatchObject({success: true, coverageScope: 'codebase',
          matches: [expect.objectContaining({filePath: 'src/feature/Feature.kt'})]});

        const fresh = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [feature.codebaseId],
          codebaseRegistry, knowledgeScope: scope});
        await callRaw(fresh.tools, 'search_codebase', {query: 'NoSuchSymbolAnywhere', path_prefix: 'src'});
        expect(fresh.sourceUse.getSourceUseDecision()).toMatchObject({status: 'not_found_complete',
          coverageComplete: true, queriedCodebaseIds: [feature.codebaseId]});
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'located'});
      }));

    it('does not let a narrower path prefix establish codebase-wide absence', async () =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId, root}) => {
        fs.mkdirSync(path.join(root, 'src', 'feature'));
        fs.writeFileSync(path.join(root, 'src', 'feature', 'Feature.kt'), 'class Feature\n');
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [codebaseId],
          codebaseRegistry, knowledgeScope: scope});

        const raw = await callRaw(tools, 'search_codebase', {query: 'NoSuchSymbolAnywhere', path_prefix: 'src/feature'});

        expect(JSON.parse(raw.content[0].text)).toMatchObject({success: true, matches: [], coverageComplete: true,
          coverageScope: 'path_prefix'});
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted', queriedCodebaseIds: [codebaseId]});
        expect(sourceUse.getSourceUseDecision()?.coverageComplete).toBeUndefined();
      }));

    it('does not write a consent-refused search into the decision as coverage', async () =>
      withRegisteredSource(async ({codebaseId}) => {
        const search = jest.fn<OnDemandSourceAccessService['search']>(async () => ({
          success: false, codebaseId, matches: [], truncated: false, unsupportedReason: 'no_send_to_provider_consent',
        }));
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: [codebaseId],
          onDemandSourceAccess: {search, read: jest.fn<OnDemandSourceAccessService['read']>()}});

        const raw = await callRaw(tools, 'search_codebase', {query: 'StartupHooks'});

        expectRefusal(raw, {unsupportedReason: 'no_send_to_provider_consent',
          action_required: 'continue_without_this_codebase'});
        expect(JSON.parse(raw.content[0].text)).not.toHaveProperty('coverageComplete');
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted', queriedCodebaseIds: []});
        expect(sourceUse.getSourceUseDecision()?.coverageComplete).toBeUndefined();
      }));

    it('refuses every provider call for a codebase whose path grant no longer matches its selection', async () =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId}) => {
        // A record from before grants followed selection edits: consented for src/granted, selecting src.
        const registryPath = (codebaseRegistry as unknown as {registryPath: string}).registryPath;
        const envelope = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
        envelope.codebases[0].consent.grant.includePrefixes = ['src/granted'];
        fs.writeFileSync(registryPath, JSON.stringify(envelope));
        const legacy = new CodebaseRegistry(registryPath);
        const {tools, sourceUse} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: [codebaseId],
          codebaseRegistry: legacy, knowledgeScope: scope});

        for (const [tool, params] of [
          ['search_codebase', {query: 'StartupHooks'}],
          ['search_codebase', {query: 'StartupHooks', path_prefix: 'src'}],
          ['read_codebase_file', {file_path: 'src/StartupHooks.kt'}],
        ] as const) {
          const raw = await callRaw(tools, tool, params);
          expectRefusal(raw, {unsupportedReason: 'provider_grant_scope_stale',
            action_required: 'continue_without_this_codebase'});
          expect(JSON.stringify(raw)).not.toContain('src/granted');
        }
        expect(sourceUse.getSourceUseDecision()).toMatchObject({status: 'attempted', queriedCodebaseIds: []});
      }));

    it('refuses a provider read outside the provider-send grant', async () => {
      const read = jest.fn<OnDemandSourceAccessService['read']>(async () => ({
        success: false, codebaseId: 'app-a', truncated: false, unsupportedReason: 'source_path_outside_provider_grant',
      }));
      const {tools} = createTestServer({codeAwareMode: 'provider_send', codebaseIds: ['app-a'],
        onDemandSourceAccess: {search: jest.fn<OnDemandSourceAccessService['search']>(), read}});

      expectRefusal(await callRaw(tools, 'read_codebase_file', {file_path: 'src/Main.dart'}), {
        unsupportedReason: 'source_path_outside_provider_grant',
        action_required: 'continue_without_this_file',
      });
    });

    it('refuses a graph symbol lookup scoped to a file outside the registered path filters', async () =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId, root}) => {
        const {tools} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [codebaseId],
          codebaseRegistry, knowledgeScope: scope});

        const raw = await callRaw(tools, 'inspect_code_symbol', {symbol: 'Unregistered', file_path: 'tools/Unregistered.kt'});

        expectRefusal(raw, {
          codebaseId,
          unsupportedReason: 'source_path_outside_registered_filters',
          action_required: 'locate_path_with_search_codebase',
          references: [],
        });
        expect(raw.content[0].text).not.toContain('tools/Unregistered.kt');
        expect(raw.content[0].text).not.toContain(root);
      }));

    it('offers no graph tools when no selected codebase has a GitNexus index', async () =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId, root}) => {
        fs.rmSync(path.join(root, '.gitnexus'), {recursive: true, force: true});
        const {tools, sourceAuthorization} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [codebaseId],
          codebaseRegistry, knowledgeScope: scope});

        expect(tools.has('query_code_graph')).toBe(false);
        expect(tools.has('inspect_code_symbol')).toBe(false);
        expect(tools.has('search_codebase')).toBe(true);
        expect(sourceAuthorization.codebases).toEqual([expect.objectContaining({id: codebaseId,
          pathScope: 'registered_filters',
          capabilities: {search: true, read_body: false, index: false, graph: false}})]);
        // The registered filters are owner configuration the model is never shown.
        expect(JSON.stringify(sourceAuthorization)).not.toContain('"src"');
      }));

    it('shows the provider only safe, bounded codebase names and keeps unresolvable selections inert', async () =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId, root}) => {
        const pathNamed = codebaseRegistry.register({kind: 'app_source', displayName: root, rootPath: root,
          rootAuthorization: 'native_picker', sendToProvider: true, ...scope});
        const longNamed = codebaseRegistry.register({kind: 'app_source', displayName: '源'.repeat(1000), rootPath: root,
          rootAuthorization: 'native_picker', sendToProvider: true, ...scope});
        const {sourceAuthorization} = createTestServer({codeAwareMode: 'metadata_only',
          codebaseIds: [codebaseId, pathNamed.codebaseId, longNamed.codebaseId, 'unregistered-codebase'],
          codebaseRegistry, knowledgeScope: scope});

        const byId = new Map(sourceAuthorization.codebases.map(view => [view.id, view]));
        expect(byId.get(codebaseId)?.displayName).toBe('App');
        expect(byId.get(pathNamed.codebaseId)).not.toHaveProperty('displayName');
        expect(byId.get(longNamed.codebaseId)?.displayName).toHaveLength(64);
        expect(byId.get('unregistered-codebase')).toEqual({id: 'unregistered-codebase',
          capabilities: {search: false, read_body: false, index: false, graph: false}});
        expect(JSON.stringify(sourceAuthorization)).not.toContain(root);
      }));

    it('refuses a graph or index call naming a codebase without that capability before reaching any source', async () =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId, ledger}) => {
        const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-no-graph-'));
        try {
          const other = codebaseRegistry.register({kind: 'app_source', displayName: 'Other', rootPath: otherRoot,
            rootAuthorization: 'native_picker', sendToProvider: true, ...scope});
          // The first codebase has a graph and an index; the other has neither.
          activateTestIndex(codebaseRegistry, codebaseRegistry.get(codebaseId, scope)!, scope);
          const navigator = {query: jest.fn(), inspectSymbol: jest.fn()};
          const {tools} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [codebaseId, other.codebaseId],
            codebaseRegistry, knowledgeScope: scope, codeLookupLedger: ledger, codeGraphNavigator: navigator as any});

          expectRefusal(await callRaw(tools, 'query_code_graph', {query: 'StartupHooks', codebase_id: other.codebaseId}), {
            unsupportedReason: 'codebase_graph_unavailable', action_required: 'use_search_codebase'});
          expectRefusal(await callRaw(tools, 'lookup_app_source', {query: 'StartupHooks', codebase_id: other.codebaseId}), {
            unsupportedReason: 'codebase_index_unavailable', action_required: 'use_search_codebase'});
          expect(navigator.query).not.toHaveBeenCalled();
          expect(ledger.getEntries()).toEqual([]);
        } finally { fs.rmSync(otherRoot, {recursive: true, force: true}); }
      }));

    it('keeps a graph runtime gap a failure, not a refusal', async () =>
      withRegisteredSource(async ({codebaseRegistry, codebaseId}) => {
        const navigator = {
          query: jest.fn(async () => ({success: false, codebaseId, references: [], processes: [], truncated: false,
            unsupportedReason: 'missing_gitnexus_binary'})),
          inspectSymbol: jest.fn(),
        };
        const {tools} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: [codebaseId],
          codebaseRegistry, knowledgeScope: scope, codeGraphNavigator: navigator as any});

        const raw = await callRaw(tools, 'query_code_graph', {query: 'StartupHooks'});
        const payload = JSON.parse(raw.content[0].text);

        expect(payload).toMatchObject({success: false, unsupportedReason: 'missing_gitnexus_binary'});
        expect(payload).not.toHaveProperty('action_required');
        expect(isPolicyRefusalResult(raw)).toBe(false);
      }));

    it('keeps an unreadable source a thrown failure, not a refusal', async () => {
      const read = jest.fn<OnDemandSourceAccessService['read']>(async () => {
        throw new Error('source_file_changed_during_read');
      });
      const {tools} = createTestServer({codeAwareMode: 'metadata_only', codebaseIds: ['app-a'],
        onDemandSourceAccess: {search: jest.fn<OnDemandSourceAccessService['search']>(), read}});

      await expect(callRaw(tools, 'read_codebase_file', {file_path: 'src/Main.kt'}))
        .rejects.toThrow('source_file_changed_during_read');
    });
  });
});
