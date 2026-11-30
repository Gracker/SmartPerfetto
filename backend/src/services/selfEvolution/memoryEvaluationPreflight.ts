// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import fs from 'node:fs';
import path from 'node:path';
import type {EvalPinnedEnvironmentV1, RunManifestScope, RunManifestV1} from '../../types/selfEvolution';
import {LOCAL_DEV_OWNER} from '../../utils/localDevIdentity';
import {openSqliteReadSnapshot, type SqliteReadSnapshot} from '../../utils/sqliteReadSnapshot';
import {getProductionRuntimeDescriptor} from '../../agentRuntime/runtimeDescriptors';
import {isProductionAgentRuntimeKind} from '../../agentRuntime/runtimeKinds';
import {resolveAiCapabilityPolicy} from '../aiCapabilityPolicy';
import {resolveCapabilityTraceIdentity} from '../capabilityManifestRuntimeIdentity';
import type {ProviderService} from '../providerManager/providerService';
import {resolveProviderRuntimeSnapshot} from '../providerManager/providerSnapshot';
import {mergeIsolatedProviderEnv} from '../providerManager/envIsolation';
import {getTraceProcessorPath} from '../workingTraceProcessor';
import {canonicalContentHash} from './canonicalJson';
import type {EvalCaseStore} from './evalCaseStore';
import {buildEffectiveRuntimeRegistrySnapshot} from './effectiveRuntimeRegistryProvider';
import type {EvaluationInjectionRefV1} from './evaluationInjectionContext';
import {materializeEvaluationTraces} from './evaluationTraceMaterializer';
import {evaluationRuntimeCapabilities} from './evaluationRuntimeCapabilities';
import {normalizeEvaluationBudgetLimits, type EvaluationBudgetLimitsV1} from './evaluationTelemetry';
import {prepareMemoryEvaluation, type MemoryEvaluationSpecV1} from './memoryEvaluation';
import {verifyMemoryEvaluationBootstrap} from './memoryEvaluationBootstrap';
import {readAuthoritativeMemoryCatalog, type AuthoritativeMemorySource, type MemoryEvaluationCategory} from './memoryEvaluationCorpus';
import {readPersistedRunManifestByRunId, withPersistedRunManifestReader} from './runManifestStore';

export interface MemoryEvaluationPreflightInput {
  bootstrapReceipt: unknown;
  experimentRoot: string;
  sourceRunId?: string;
  providerId?: string | null;
  categories: MemoryEvaluationCategory[];
  candidate: EvaluationInjectionRefV1[];
  scoringClockMs: number;
  budget: EvaluationBudgetLimitsV1;
}

export interface MemoryEvaluationPreflightDependencies {
  repoRoot: string;
  scope: RunManifestScope;
  evalCaseStore: EvalCaseStore;
  providerService: ProviderService;
  /** Internal environment seam; production callers use the current process environment. */
  env?: NodeJS.ProcessEnv;
}

export interface MemoryEvaluationPreflightReportV1 {
  schemaVersion: 1;
  trainingReady: boolean;
  replayReady: boolean;
  checks: Array<{code: string; status: 'ready' | 'not_available' | 'not_checked'}>;
  providerReadiness: 'configuration_only';
  budgetGuarantees: {tokens: 'soft_response_observed'; wallclock: 'hard_realtime'; traceProcessorCpu: 'sampled_bounded' | 'unavailable'};
  tools: 'not_observed' | 'source_run_observed';
  resolvedProvider?: {providerId: string | null; runtime: string; model: string; snapshotHash: string};
  pins?: EvalPinnedEnvironmentV1;
  catalog?: AuthoritativeMemorySource[];
  spec?: MemoryEvaluationSpecV1;
}

const HASH = /^[a-f0-9]{64}$/;
const EXPERIMENT_PATHS = ['SMARTPERFETTO_BACKEND_DATA_DIR', 'SMARTPERFETTO_BACKEND_LOG_DIR',
  'SMARTPERFETTO_ENTERPRISE_DB_PATH', 'UPLOAD_DIR', 'SMARTPERFETTO_TRACE_UPLOAD_DIR'] as const;

function requireCondition(condition: unknown): asserts condition {
  if (!condition) throw new Error('memory_evaluation_precondition_failed');
}

/** Resolve existing ancestors too: a not-yet-created child can still escape via a symlink. */
function canonicalPath(value: string): string {
  requireCondition(typeof value === 'string' && path.isAbsolute(value));
  let ancestor = path.resolve(value);
  const missing: string[] = [];
  for (;;) {
    try {
      fs.lstatSync(ancestor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      requireCondition(parent !== ancestor);
      missing.push(path.basename(ancestor));
      ancestor = parent;
      continue;
    }
    // An existing dangling link or unreadable ancestor fails here, never masquerades as a missing child.
    return path.join(fs.realpathSync.native(ancestor), ...missing.reverse());
  }
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function requireExecutable(file: unknown): void {
  requireCondition(typeof file === 'string' && fs.statSync(file).isFile());
  fs.accessSync(file, fs.constants.X_OK);
}

function isolatedPaths(experimentRoot: string, repoRoot: string, env: NodeJS.ProcessEnv) {
  const root = canonicalPath(experimentRoot);
  const repo = canonicalPath(repoRoot);
  requireCondition(!contains(root, repo) && !contains(repo, root));
  const paths = Object.fromEntries(EXPERIMENT_PATHS.map(key => {
    const configured = env[key]?.trim();
    requireCondition(configured);
    const resolved = canonicalPath(configured);
    requireCondition(contains(root, resolved));
    return [key, resolved];
  })) as Record<typeof EXPERIMENT_PATHS[number], string>;
  const providerRoot = canonicalPath(env.PROVIDER_DATA_DIR_OVERRIDE?.trim() ?? '');
  requireCondition(fs.statSync(providerRoot).isDirectory()
    && !contains(root, providerRoot) && !contains(providerRoot, root));
  const providerFile = canonicalPath(path.join(providerRoot, 'providers.json'));
  requireCondition(contains(providerRoot, providerFile) && fs.statSync(providerFile).isFile());
  return paths;
}

/** Reused before bootstrap opens writable stores; only reads filesystem metadata. */
export function checkMemoryEvaluationIsolation(
  experimentRoot: string, repoRoot: string, env: NodeJS.ProcessEnv = process.env,
): MemoryEvaluationPreflightReportV1['checks'] {
  try {
    isolatedPaths(experimentRoot, repoRoot, env);
    return [{code: 'experiment_paths_isolated', status: 'ready'}];
  } catch {
    return [{code: 'experiment_paths_isolated', status: 'not_available'}];
  }
}

function requirePublicCompletedSource(
  manifest: RunManifestV1, db: SqliteReadSnapshot['database'] | undefined,
): void {
  const row = db?.prepare(`SELECT session_id, status, private_context FROM analysis_runs
    WHERE tenant_id=? AND workspace_id=? AND id=?`).get(manifest.scope.tenantId, manifest.scope.workspaceId, manifest.runId) as
    {session_id: string; status: string; private_context: number | null} | undefined;
  requireCondition(row?.session_id === manifest.sessionId && row.status === 'completed' && row.private_context === 0);
}

/** Zero provider calls. Only the verified managed trace is temporarily materialized and then removed. */
export async function preflightMemoryEvaluation(
  input: MemoryEvaluationPreflightInput,
  deps: MemoryEvaluationPreflightDependencies,
): Promise<MemoryEvaluationPreflightReportV1> {
  const report: MemoryEvaluationPreflightReportV1 = {
    schemaVersion: 1, trainingReady: false, replayReady: false, checks: [],
    providerReadiness: 'configuration_only', tools: 'not_observed',
    budgetGuarantees: {tokens: 'soft_response_observed', wallclock: 'hard_realtime', traceProcessorCpu: 'unavailable'},
  };
  const check = async <T>(code: string, work: () => T | Promise<T>, failureCode = code): Promise<T | undefined> => {
    try {
      const result = await work();
      report.checks.push({code, status: 'ready'});
      return result;
    } catch {
      // Never echo native errors, provider diagnostics, input JSON or credentials.
      report.checks.push({code: failureCode, status: 'not_available'});
      return undefined;
    }
  };
  const paths = await check('experiment_paths_isolated', () => isolatedPaths(input.experimentRoot, deps.repoRoot, deps.env ?? process.env));
  if (!paths) return report;
  const env = deps.env ?? process.env;
  await check('training_scope_local_owner', () => requireCondition(
    deps.scope.tenantId === LOCAL_DEV_OWNER.tenantId && deps.scope.workspaceId === LOCAL_DEV_OWNER.workspaceId));
  const budget = await check('evaluation_input_valid', () => {
    requireCondition(Number.isSafeInteger(input.scoringClockMs) && input.scoringClockMs >= 0
      && Array.isArray(input.categories) && input.categories.length > 0
      && input.categories.every(category => category === 'patterns' || category === 'skillNotes')
      && new Set(input.categories).size === input.categories.length && Array.isArray(input.candidate));
    return normalizeEvaluationBudgetLimits(input.budget);
  });
  const verified = await check('bootstrap_verified', () => verifyMemoryEvaluationBootstrap({
    repoRoot: deps.repoRoot, scope: deps.scope, evalCaseStore: deps.evalCaseStore, receipt: input.bootstrapReceipt,
  }));
  if (verified) await check('training_trace_identity_ready', async () => {
    const materialized = materializeEvaluationTraces({evalCaseStore: deps.evalCaseStore, evalCase: verified.receipt.trainingCase});
    try {
      const trace = materialized.traces.find(item => item.role === 'current');
      requireCondition(trace);
      const identity = await resolveCapabilityTraceIdentity({source: 'local_file', filePath: trace.filePath, traceSide: 'current'});
      requireCondition(identity.status === 'ready' && identity.identity.fingerprintSha256 === trace.contentHash);
    } finally { materialized.cleanup(); }
  });
  await check('runtime_locally_available', () => {
    requireCondition(resolveAiCapabilityPolicy(env).aiEnabled);
    requireExecutable(getTraceProcessorPath());
  });

  const sourcePath = path.join(paths.SMARTPERFETTO_BACKEND_DATA_DIR, 'self_improve', 'run_manifests.db');
  const source = input.sourceRunId ? await check('source_run_resolved', () => {
    const manifest = readPersistedRunManifestByRunId(deps.scope, input.sourceRunId!, sourcePath);
    requireCondition(manifest);
    return manifest;
  }) : undefined;
  const provider = await check('provider_configuration_ready', () => {
    const active = deps.providerService.getRawEffectiveProvider(deps.scope);
    const providerId = source ? source.providerId : (input.providerId === undefined ? active?.id ?? null : input.providerId);
    if (source && input.providerId !== undefined) requireCondition(input.providerId === source.providerId);
    const raw = providerId === null ? undefined : deps.providerService.getRawProvider(providerId, deps.scope);
    requireCondition(providerId === null || raw);
    const resolution = resolveProviderRuntimeSnapshot(deps.providerService, providerId, deps.scope);
    requireCondition(isProductionAgentRuntimeKind(resolution.snapshot.runtimeKind));
    const runtime = resolution.snapshot.runtimeKind;
    const model = resolution.snapshot.resolvedModels.primary;
    requireCondition(typeof model === 'string' && model.trim() && HASH.test(resolution.snapshotHash));
    const diagnostic = getProductionRuntimeDescriptor(runtime).getDiagnostics({kind: runtime, selectedProviderId: providerId,
      env: mergeIsolatedProviderEnv(env, raw ? deps.providerService.getEnvForProviderConfig(raw) : undefined)});
    requireCondition(diagnostic.configured);
    if (runtime === 'claude-agent-sdk') {
      const binary = diagnostic.sdkBinary as {source?: unknown; chosenPath?: unknown} | undefined;
      requireCondition(binary && binary.source !== 'none');
      requireExecutable(binary.chosenPath);
    }
    const resolved = {providerId, runtime, model, snapshotHash: resolution.snapshotHash};
    report.resolvedProvider = resolved;
    return {resolved, activeId: active?.id ?? null};
  });
  await check('training_provider_active', () => {
    requireCondition(provider && provider.resolved.providerId === provider.activeId
      && (input.providerId === undefined || input.providerId === provider.activeId));
  });
  if (provider) await check('runtime_metering_available', () => {
    const capabilities = evaluationRuntimeCapabilities({runtime: provider.resolved.runtime});
    requireCondition(capabilities.traceProcessorCpu === 'sampled_bounded');
    report.budgetGuarantees.traceProcessorCpu = capabilities.traceProcessorCpu;
  });
  const registry = await check('registry_available', () => buildEffectiveRuntimeRegistrySnapshot({scope: deps.scope}));
  report.trainingReady = report.checks.every(item => item.status === 'ready');
  if (!input.sourceRunId) {
    report.checks.push({code: 'source_run_required', status: 'not_checked'});
    return report;
  }
  if (!verified || !provider || !registry || !budget || !source) return report;

  const sourceReady = await check('source_run_public_completed_single_full', () => {
    const snapshot = openSqliteReadSnapshot(paths.SMARTPERFETTO_ENTERPRISE_DB_PATH);
    try {
      requirePublicCompletedSource(source, snapshot?.database);
      requireCondition(source.analysisMode === 'full' && source.resolvedMode === 'full' && source.turns > 0
        && !source.referenceTraceId && !source.comparisonIdentity && !source.resumeAncestry);
      return true;
    } finally { try { snapshot?.database.close(); } finally { snapshot?.cleanup(); } }
  });
  const sourceLineage = await check('source_trace_lineage_resolved', () => {
    const identity = source.capabilityManifest?.resolution;
    requireCondition(identity?.status === 'ready'
      && identity.traceFingerprintSha256 === verified.receipt.trainingCase.traces[0].contentHash);
    return true;
  }, 'lineage_not_resolvable');
  const pins = await check('source_environment_current', () => {
    requireCondition(source.runtime === provider.resolved.runtime && source.providerId === provider.resolved.providerId
      && source.model === provider.resolved.model && source.providerSnapshotHash === provider.resolved.snapshotHash
      && source.skillRegistryFingerprint === registry.skillRegistry.registryFingerprint
      && source.evolutionOverlayGeneration === registry.overlayGeneration && HASH.test(source.toolAllowlistHash)
      && source.toolAllowlistHash !== canonicalContentHash([]));
    return {runtime: source.runtime, providerId: source.providerId, model: source.model,
      outputLanguage: source.outputLanguage, toolAllowlistHash: source.toolAllowlistHash,
      injections: 'selective' as const, overlayGeneration: source.evolutionOverlayGeneration};
  });
  if (sourceReady && sourceLineage && pins) { report.pins = pins; report.tools = 'source_run_observed'; }

  const catalog = await check('memory_training_lineage_verified', () => {
    const training = verified.receipt.lineage.find(item => item.caseId === verified.receipt.trainingCase.caseId);
    requireCondition(training);
    const allowed = new Set([training.contentHash, ...training.ancestorContentHashes]);
    const evaluation = new Set(verified.receipt.lineage.filter(item => item.split !== 'train')
      .flatMap(item => [item.contentHash, ...item.ancestorContentHashes]));
    requireCondition([...allowed].every(hash => !evaluation.has(hash)));
    const entries = readAuthoritativeMemoryCatalog(deps.scope, input.categories, input.scoringClockMs);
    requireCondition(entries.length > 0);
    const snapshot = openSqliteReadSnapshot(paths.SMARTPERFETTO_ENTERPRISE_DB_PATH);
    try {
      withPersistedRunManifestReader(deps.scope, readManifest => {
        const runHashes = new Map<string, string>();
        for (const entry of entries) {
          requireCondition(entry.sourceRunIds.length > 0 && entry.sourceTraceHashes.length > 0
            && entry.sourceTraceHashes.every(hash => allowed.has(hash) && !evaluation.has(hash)));
          for (const runId of entry.sourceRunIds) {
            if (!runHashes.has(runId)) {
              const manifest = readManifest(runId);
              requireCondition(manifest);
              requirePublicCompletedSource(manifest, snapshot?.database);
              const identity = manifest.capabilityManifest?.resolution;
              requireCondition(identity?.status === 'ready' && allowed.has(identity.traceFingerprintSha256));
              runHashes.set(runId, identity.traceFingerprintSha256);
            }
            requireCondition(entry.sourceTraceHashes.includes(runHashes.get(runId)!));
          }
        }
      }, sourcePath);
    } finally { try { snapshot?.database.close(); } finally { snapshot?.cleanup(); } }
    return entries;
  });
  if (catalog) report.catalog = catalog;
  // A replay may deliberately retain a non-active source pin. Training never switches the CLI's active provider.
  const replayChecksReady = report.checks.every(item => item.status === 'ready'
    || item.code === 'training_provider_active' || item.code === 'training_scope_local_owner');
  if (sourceReady && sourceLineage && pins && catalog && replayChecksReady) {
    const spec: MemoryEvaluationSpecV1 = {schemaVersion: 1, scope: deps.scope, pinned: pins,
      scoringClockMs: input.scoringClockMs, budget, cases: verified.receipt.cases, categories: input.categories,
      memories: catalog, candidate: input.candidate,
      nonMemory: {...source.injections, patterns: [], skillNotes: []}};
    const validated = await check('evaluation_spec_ready', () => { prepareMemoryEvaluation(spec); return spec; });
    if (validated) { report.spec = validated; report.replayReady = true; }
  }
  return report;
}
