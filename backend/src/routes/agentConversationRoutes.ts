// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import type express from 'express';

import {effectiveAnalysisSelection} from '../services/effectiveAnalysisSelection';
import {ConversationContextError} from '../assistant/application/conversationPendingContext';
import {projectAssistantWork} from '../assistant/application/assistantWorkProjection';
import type {ConversationContextRequest} from '../assistant/contracts/assistantWorkContract';
import type {AnalysisOptions} from '../agent/core/orchestratorTypes';
import {createAgentOrchestrator} from '../agentRuntime';
import {toAnalysisHistoryTurn} from '../agentRuntime/analysisHistory';
import {getConversationSessionStore, type ConversationSessionDescriptor} from '../services/conversationSessionStore';
import {
  ConversationRequestError,
  ConversationSessionService,
  traceContextsEqual,
  type ConversationRun,
  type ConversationSession,
  type ConversationTraceContext,
} from '../assistant/application/conversationSessionService';
import {OrchestratorConversationRuntimeAdapter} from '../assistant/runtime/orchestratorConversationRuntimeAdapter';
import {agentSessionConfig} from '../config';
import {
  requireRequestContext,
} from '../middleware/auth';
import {DEFAULT_TENANT_ID, DEFAULT_WORKSPACE_ID} from '../utils/localDevIdentity';
import {authorizeAnalysisContext} from '../services/analysisContextAuthorization';
import {
  heartbeatAnalysisRun,
  persistAnalysisRunState,
  type AnalysisRunPersistenceScope,
  type PersistedAnalysisRunStatus,
} from '../services/analysisRunStore';
import {evaluateAnalysisRunQuota, type EnterpriseQuotaDecision} from '../services/enterpriseQuotaPolicyService';
import {
  evaluateTenantMutationPolicy,
  sendTenantMutationDeniedPayload,
} from '../services/enterpriseTenantLifecycleService';
import {hasRbacPermission, sendForbidden} from '../services/rbac';
import {
  isOwnedByContext,
  ownerFieldsFromContext,
  sendResourceNotFound,
} from '../services/resourceOwnership';
import {
  AnalysisContextAuthorizationChangedError,
  assertCurrentAnalysisContextAuthorization,
  buildAnalysisContextAuthorizationFingerprint,
} from '../services/resolvedAnalysisContext';
import {knowledgeScopeFromRequestContext} from '../services/scopedKnowledgeStore';
import {readTraceMetadataForContext} from '../services/traceMetadataStore';
import {getTraceProcessorService} from '../services/traceProcessorService';
import {
  getProviderService,
  ProviderStoreUnreadableError,
  type ProviderScope,
  type ProviderService,
} from '../services/providerManager';
import {sendProviderStoreUnreadableIfPresent} from './providerStoreHttp';
import {sendPublicRequestError, sendRouteError, type PublicErrorClass} from '../middleware/routeFailure';
import {ProviderRequestError} from '../services/providerManager/providerRequestError';
import {resolveProviderRuntimeSnapshot} from '../services/providerManager/providerSnapshot';
import {
  reconcileRecordedProviderPin,
  type RuntimeMigrationContinuityNote,
} from '../services/providerManager/providerPinContinuity';
import {parseOutputLanguage, type OutputLanguage} from '../agentv3/outputLanguage';
import {requireAiEnabledForHttp} from './aiCapabilityPolicyHttp';
import {AnalyzeOptionsError, normalizeAnalyzeOptions} from './agent/normalizeAnalyzeOptions';
import {privateContextRestrictsAudience} from '../services/security/analysisPrivateContext';
import {sanitizeOwnerCodeAwareText} from '../services/security/codeAwareOutputRegistry';

const CONVERSATION_RUN_HEARTBEAT_MS = 30_000;
const heartbeatTimers = new Map<string, NodeJS.Timeout>();
/** Errors whose text a conversation route returns: written by the conversation and authorization layers. */
const CONVERSATION_PUBLIC_ERRORS: readonly PublicErrorClass[] = [
  ConversationRequestError,
  ConversationContextError,
  AnalysisContextAuthorizationChangedError,
  ProviderRequestError,
];
/** Starting also validates the analyze options. */
const CONVERSATION_START_PUBLIC_ERRORS: readonly PublicErrorClass[] = [
  ...CONVERSATION_PUBLIC_ERRORS,
  AnalyzeOptionsError,
];

/** A run's stream ends at its terminal event, or after replaying a run that already settled. */
export function shouldCloseConversationStream(input: {
  eventType?: string;
  replay?: boolean;
  runSettled?: boolean;
}): boolean {
  if (input.replay) return input.runSettled === true;
  return input.eventType === 'run_completed' || input.eventType === 'run_failed';
}

function configuredOutputLanguage(): OutputLanguage {
  return parseOutputLanguage(process.env.SMARTPERFETTO_OUTPUT_LANGUAGE);
}

function sendQuotaDenied(
  res: express.Response,
  decision: EnterpriseQuotaDecision,
): express.Response {
  return res.status(decision.httpStatus).json({
    success: false,
    code: decision.code,
    status: decision.status,
    error: decision.message,
    details: decision.details,
  });
}

function runScope(
  session: ConversationSession,
  run: ConversationRun,
): AnalysisRunPersistenceScope {
  return {
    tenantId: session.tenantId ?? DEFAULT_TENANT_ID,
    workspaceId: session.workspaceId ?? DEFAULT_WORKSPACE_ID,
    userId: session.userId,
    sessionId: session.sessionId,
    runId: run.runId,
    traceId: session.traceContext.kind === 'attached'
      ? session.traceContext.traceId
      : `conversation-no-trace:${session.sessionId}`,
    // The run store keeps no question text for a run with private context.
    query: run.query,
    mode: 'conversation',
    privateContext: run.privateContext,
  };
}

function sessionDescriptor(session: ConversationSession, run: ConversationRun): ConversationSessionDescriptor {
  if (!session.tenantId || !session.workspaceId || !session.userId || !session.runtimeKind ||
    !session.providerSnapshotHash || !session.analysisContextFingerprint || session.providerId === undefined) {
    throw new Error('conversation_recovery_context_missing');
  }
  const {finalResult: _result, recoveryStatus: _recovery, ...outcome} = run.outcome ?? {kind: 'cancelled' as const, message: ''};
  return {version: 1, sessionId: session.sessionId, tenantId: session.tenantId, workspaceId: session.workspaceId,
    userId: session.userId, traceContext: session.traceContext, providerId: session.providerId,
    providerFollowsActive: session.providerFollowsActive ?? true, runtimeKind: session.runtimeKind,
    providerSnapshotHash: session.providerSnapshotHash, analysisContextFingerprint: session.analysisContextFingerprint,
    ...(session.runtimeMigration ? {runtimeMigration: session.runtimeMigration} : {}),
    outputLanguage: session.outputLanguage, codeAwareMode: session.codeAwareMode,
    codebaseIds: session.codebaseIds, knowledgeSourceIds: session.knowledgeSourceIds,
    ...(session.sourceDepth ? {sourceDepth: session.sourceDepth} : {}),
    status: session.status, createdAt: session.createdAt, lastActivityAt: session.lastActivityAt,
    // The creator's conversation record keeps the question; the run store keeps none.
    lastRun: {runId: run.runId, query: run.query, turnIndex: run.turnIndex,
      status: run.status, startedAt: run.startedAt, completedAt: run.completedAt,
      ...(privateContextRestrictsAudience(run.privateContext) ? {sourceDerived: true} : {})},
    ...(run.outcome ? {lastOutcome: outcome} : {}),
  };
}

function settleRun(session: ConversationSession, run: ConversationRun): void {
  const timer = heartbeatTimers.get(run.runId);
  if (timer) clearInterval(timer);
  heartbeatTimers.delete(run.runId);
  const status: PersistedAnalysisRunStatus = run.status === 'cancelled'
    ? 'cancelled'
    : run.status === 'failed'
      ? 'failed'
      : run.outcome?.kind === 'needs_user_input'
        ? 'awaiting_user'
        : 'completed';
  persistAnalysisRunState(runScope(session, run), status, {error: run.error});
  const descriptor = sessionDescriptor(session, run);
  const turn = session.historyTurns.find(turn => turn.id === run.runId);
  if (!turn) throw new Error('conversation_finalized_history_missing');
  // Descriptor and the exact finalized public turn share one SQLite transaction.
  getConversationSessionStore().save(descriptor, turn);
}

const conversationSessionService = new ConversationSessionService({
  createRuntime: input => {
    const providerScope = input.owner
      ? {
          tenantId: input.owner.tenantId,
          workspaceId: input.owner.workspaceId,
          userId: input.owner.userId,
        }
      : undefined;
    const orchestrator = createAgentOrchestrator({
      traceProcessorService: getTraceProcessorService(),
      providerId: input.providerId,
      runtimeOverride: input.runtimeKind,
      providerScope,
    });
    return new OrchestratorConversationRuntimeAdapter(orchestrator, {
      runtimeKind: input.runtimeKind,
      analysisOptions: {
        ...input.runtimeOptions,
        providerId: input.providerId,
        ...(providerScope ?? {}),
      },
    });
  },
  onRunStarted: (session, run) => {
    const scope = runScope(session, run);
    persistAnalysisRunState(scope, 'running');
    const descriptor = sessionDescriptor(session, run);
    try {
      getConversationSessionStore().save(descriptor, toAnalysisHistoryTurn({id: run.runId,
        turnIndex: run.turnIndex, query: run.query, traceId: scope.traceId,
        timestamp: run.startedAt, sourceDerived: descriptor.lastRun.sourceDerived,
        analysisContextFingerprint: descriptor.analysisContextFingerprint,
        result: {partial: true, completion: {status: 'unknown'}},
      }));
    } catch (error) {
      // The run row and descriptor are separate writes. Compensate the first
      // if admission fails; never leave a phantom running row with no owner.
      persistAnalysisRunState(scope, 'failed', {error: 'conversation_start_persistence_failed'});
      throw error;
    }
    const timer = setInterval(() => heartbeatAnalysisRun(scope), CONVERSATION_RUN_HEARTBEAT_MS);
    timer.unref?.();
    heartbeatTimers.set(run.runId, timer);
  },
  onRunSettled: settleRun,
});

function attachedTraceIds(context: ConversationTraceContext): string[] {
  if (context.kind === 'none') return [];
  return context.referenceTraceId ? [context.traceId, context.referenceTraceId] : [context.traceId];
}

async function ensureTraceAccessible(
  req: express.Request,
  res: express.Response,
  traceId: string,
): Promise<boolean> {
  const metadata = await readTraceMetadataForContext(traceId, requireRequestContext(req));
  if (metadata) return true;
  res.status(404).json({
    success: false,
    code: 'TRACE_NOT_UPLOADED',
    error: 'Trace not found in backend',
  });
  return false;
}

function routeParam(value: string | string[]): string {
  return Array.isArray(value) ? value[0] ?? '' : value;
}

function requireConversationRunPermission(
  req: express.Request,
  res: express.Response,
): ReturnType<typeof requireRequestContext> | undefined {
  const requestContext = requireRequestContext(req);
  if (!hasRbacPermission(requestContext, 'agent:run')) {
    sendForbidden(res, 'Conversation access requires agent:run permission');
    return undefined;
  }
  return requestContext;
}

async function startConversation(req: express.Request, res: express.Response): Promise<void> {
  try {
    const requestContext = requireConversationRunPermission(req, res);
    if (!requestContext) return;
    if (!requireAiEnabledForHttp(res, 'agent_analyze')) return;
    const tenantDecision = evaluateTenantMutationPolicy(requestContext);
    if (!tenantDecision.allowed) {
      res.status(tenantDecision.httpStatus).json(sendTenantMutationDeniedPayload(tenantDecision));
      return;
    }

    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!query) {
      res.status(400).json({success: false, code: 'QUERY_REQUIRED', error: 'query is required'});
      return;
    }
    if (query.length > 50_000) {
      res.status(413).json({success: false, code: 'QUERY_TOO_LARGE', error: 'query is too large'});
      return;
    }
    const requestedSessionId = typeof req.body?.sessionId === 'string'
      ? req.body.sessionId.trim()
      : '';
    const existing = requestedSessionId ? conversationSessionService.getSession(requestedSessionId) : undefined;
    const persisted = requestedSessionId && !existing
      ? getConversationSessionStore().load(ownerFieldsFromContext(requestContext), requestedSessionId) : undefined;
    const previous = existing ?? persisted;
    if (requestedSessionId && (!previous || !isOwnedByContext(previous, requestContext))) {
      sendResourceNotFound(res, 'Conversation not found', 'CONVERSATION_NOT_FOUND');
      return;
    }
    const traceId = typeof req.body?.traceId === 'string' ? req.body.traceId.trim() : '';
    const referenceTraceId = typeof req.body?.referenceTraceId === 'string' ? req.body.referenceTraceId.trim() : '';
    if (req.body?.referenceTraceId !== undefined && (!traceId || !referenceTraceId || referenceTraceId === traceId)) {
      throw new ConversationRequestError('INVALID_TRACE_CONTEXT', 'A comparison requires two distinct traces');
    }
    const effectiveTraceContext: ConversationTraceContext = traceId
      ? {kind: 'attached', traceId, ...(referenceTraceId ? {referenceTraceId} : {})}
      : previous?.traceContext ?? {kind: 'none'};
    const attached = effectiveTraceContext.kind === 'attached' ? effectiveTraceContext : undefined;
    const providerId = req.body?.providerId === null
      ? null
      : typeof req.body?.providerId === 'string'
        ? req.body.providerId.trim()
        : undefined;
    const options = normalizeAnalyzeOptions(
      {outputLanguage: previous?.outputLanguage, codeAwareMode: previous?.codeAwareMode,
        codebaseIds: previous?.codebaseIds, knowledgeSourceIds: previous?.knowledgeSourceIds,
        ...(req.body?.options ?? {}), analysisMode: 'fast'},
      {endpoint: '/analyze', hasReferenceTraceId: Boolean(attached?.referenceTraceId),
        traceId: attached?.traceId, referenceTraceId: attached?.referenceTraceId},
    );
    const failureLanguage = options.outputLanguage ?? configuredOutputLanguage();
    const analysisContextAuthorization = authorizeAnalysisContext({
      selection: options,
      scope: knowledgeScopeFromRequestContext(requestContext),
      outputLanguage: failureLanguage,
      canReadRegisteredContext: hasRbacPermission(requestContext, 'codebase:read'),
    });
    if (!analysisContextAuthorization.allowed) {
      res.status(analysisContextAuthorization.httpStatus)
        .json(analysisContextAuthorization.payload);
      return;
    }
    const analysisContextFingerprint = buildAnalysisContextAuthorizationFingerprint(
      options,
      knowledgeScopeFromRequestContext(requestContext),
    );
    if (previous && providerId !== undefined && previous.providerId !== providerId) {
      res.status(409).json({
        success: false,
        code: 'CONVERSATION_PROVIDER_CHANGED',
        error: 'Start a new conversation after changing the AI provider',
      });
      return;
    }
    if (previous?.outputLanguage && previous.outputLanguage !== failureLanguage) {
      res.status(409).json({
        success: false,
        code: 'CONVERSATION_LANGUAGE_CHANGED',
        error: 'Start a new conversation after changing the output language',
      });
      return;
    }
    if (
      previous?.analysisContextFingerprint &&
      previous.analysisContextFingerprint !== analysisContextFingerprint
    ) {
      res.status(409).json({
        success: false,
        code: 'ANALYSIS_CONTEXT_CHANGED_RESTART_REQUIRED',
        error: 'Start a new conversation after changing authorized sources',
      });
      return;
    }

    if (previous && !traceContextsEqual(previous.traceContext, effectiveTraceContext)) {
      res.status(409).json({
        success: false,
        code: 'CONVERSATION_TRACE_CHANGED',
        error: 'Start a new conversation after changing the attached Trace',
      });
      return;
    }
    if (req.body?.options?.tracePairContext !== undefined && !options.tracePairContext) {
      throw new ConversationRequestError('INVALID_TRACE_CONTEXT', 'Pane identities must match the attached traces');
    }
    const traceIds = attachedTraceIds(effectiveTraceContext);
    for (const id of traceIds) {
      if (!(await ensureTraceAccessible(req, res, id))) return;
    }
    for (const id of traceIds) {
      if (!(await getTraceProcessorService().getOrLoadTrace(id))) {
        res.status(404).json({
          success: false,
          code: 'TRACE_NOT_UPLOADED',
          error: 'Trace not found in backend',
        });
        return;
      }
    }

    const runtimeOptions: AnalysisOptions = {
      outputLanguage: failureLanguage,
      codeAwareMode: options.codeAwareMode,
      codebaseIds: options.codebaseIds,
      knowledgeSourceIds: options.knowledgeSourceIds,
      sourceDepth: options.sourceDepth,
      selectionContext: options.selectionContext,
      tracePairContext: options.tracePairContext,
      analysisContextFingerprint,
    };
    const quotaDecision = evaluateAnalysisRunQuota(requestContext, {
      replacingRunId: existing?.activeRun?.runId,
    });
    if (!quotaDecision.allowed) {
      sendQuotaDenied(res, quotaDecision);
      return;
    }
    if (existing?.activeRun) {
      // At most one watchdog bound: a delivered answer commits its turn first.
      await conversationSessionService.supersedeRun(existing.sessionId, existing.activeRun.runId);
    }
    // Resolve immediately before the synchronous startTurn boundary. Any
    // awaited Trace load or cancellation above may have allowed a Provider
    // mutation request to run in the same process.
    const providerScope: ProviderScope = {
      tenantId: requestContext.tenantId,
      workspaceId: requestContext.workspaceId,
      userId: requestContext.userId,
    };
    const providerService = getProviderService();
    const providerFollowsActive = previous
      ? previous.providerFollowsActive ?? true
      : providerId === undefined;
    const pinnedProviderId = previous ? previous.providerId : providerId;
    // Read the active provider only when it decides the pin or must still match
    // it, so an explicit pin (including env's null) survives an unreadable
    // providers.json, which leaves the active provider unknown.
    let activeProviderId: string | null = null;
    if (providerFollowsActive || pinnedProviderId === undefined) {
      const active = readActiveProviderId(res, providerService, providerScope);
      if (active === undefined) return;
      activeProviderId = active;
    }
    const effectiveProviderId = pinnedProviderId !== undefined ? pinnedProviderId : activeProviderId;
    if (previous && providerFollowsActive && effectiveProviderId !== activeProviderId) {
      res.status(409).json({
        success: false,
        code: 'CONVERSATION_PROVIDER_CHANGED',
        error: 'Start a new conversation after changing the active AI provider',
      });
      return;
    }
    let providerPin: ReturnType<typeof resolveProviderRuntimeSnapshot>;
    try {
      providerPin = resolveProviderRuntimeSnapshot(
        providerService,
        effectiveProviderId,
        providerScope,
      );
    } catch (error) {
      if (error instanceof ProviderRequestError && error.code === 'provider_not_found') {
        sendPublicRequestError(res, new ConversationRequestError('PROVIDER_NOT_FOUND', error.message, 404));
        return;
      }
      sendRouteError(res, error, {
        code: 'CONVERSATION_PROVIDER_UNAVAILABLE',
        error: 'The conversation AI provider could not be resolved',
        logLabel: '[AgentConversation] Provider pin error',
        // A pin missing from an unreadable providers.json is unknown, not deleted.
      }, [ProviderRequestError, ProviderStoreUnreadableError]);
      return;
    }
    let runtimeMigration: RuntimeMigrationContinuityNote | undefined;
    if (
      previous?.providerSnapshotHash &&
      previous.providerSnapshotHash !== providerPin.snapshotHash
    ) {
      const continuity = reconcileRecordedProviderPin(providerService, {
        providerId: previous.providerId ?? null, runtimeKind: previous.runtimeKind,
        snapshotHash: previous.providerSnapshotHash, analysisContextFingerprint: previous.analysisContextFingerprint,
      }, providerPin, {providerScope, currentAnalysisContextFingerprint: analysisContextFingerprint});
      if (continuity.status !== 'migrated') {
        res.status(409).json({
          success: false,
          code: 'CONVERSATION_PROVIDER_SNAPSHOT_CHANGED',
          error: 'Start a new conversation after changing the AI provider configuration',
        });
        return;
      }
      runtimeMigration = continuity.note;
    }
    const turnInput = {
      query,
      ...(requestedSessionId ? {sessionId: requestedSessionId} : {}),
      traceContext: effectiveTraceContext,
      owner: ownerFieldsFromContext(requestContext),
      providerId: effectiveProviderId,
      providerFollowsActive,
      runtimeKind: providerPin.snapshot.runtimeKind,
      providerSnapshotHash: providerPin.snapshotHash,
      ...(runtimeMigration ? {runtimeMigration} : {}),
      runtimeOptions,
      analysisContextFingerprint,
      requestId: requestContext.requestId,
    };
    assertCurrentAnalysisContextAuthorization(runtimeOptions, knowledgeScopeFromRequestContext(requestContext),
      analysisContextFingerprint);
    if (persisted) {
      const history = getConversationSessionStore().listTurns(persisted);
      conversationSessionService.restoreSession(persisted, history, turnInput);
    }
    const receipt = conversationSessionService.startTurn(turnInput);
    void receipt.completion.catch(() => undefined);
    res.status(202).json({
      success: true,
      sessionId: receipt.sessionId,
      runId: receipt.runId,
      isNewSession: receipt.isNewSession,
      traceContextAttached: turnInput.traceContext.kind === 'attached',
      status: 'running',
      context: receipt.context,
    });
  } catch (error: unknown) {
    // Typed option, conversation and authorization errors carry text we
    // wrote; any other failure (stores, Trace loading, runtime setup) gets
    // fixed text.
    sendRouteError(res, error, {
      code: 'CONVERSATION_START_FAILED',
      error: 'Failed to start the conversation',
      logLabel: '[AgentConversation] Start error',
    }, CONVERSATION_START_PUBLIC_ERRORS);
  }
}

async function readAuthorizedConversationMetadata(req: express.Request, res: express.Response, mutation = false) {
  const context = requireConversationRunPermission(req, res);
  if (!context) return undefined;
  const sessionId = routeParam(req.params.sessionId);
  const live = conversationSessionService.getSession(sessionId);
  const stored = !live ? getConversationSessionStore().load(ownerFieldsFromContext(context), sessionId) : undefined;
  const metadata = live ?? stored;
  if (!metadata || !isOwnedByContext(metadata, context)) {
    sendResourceNotFound(res, 'Conversation not found', 'CONVERSATION_NOT_FOUND');
    return undefined;
  }
  if (metadata.providerId === undefined || !metadata.runtimeKind || !metadata.providerSnapshotHash ||
    !metadata.analysisContextFingerprint) {
    res.status(409).json({success: false, code: 'CONVERSATION_RECOVERY_UNAVAILABLE',
      error: 'The conversation is missing its pinned runtime or authorization context'});
    return undefined;
  }
  const authorized = authorizeAnalysisContext({selection: metadata, scope: knowledgeScopeFromRequestContext(context),
    outputLanguage: metadata.outputLanguage ?? configuredOutputLanguage(),
    canReadRegisteredContext: hasRbacPermission(context, 'codebase:read')});
  if (!authorized.allowed) {
    if (mutation && live) conversationSessionService.discardPendingContext(live);
    res.status(authorized.httpStatus).json(authorized.payload); return undefined;
  }
  const assertMetadataCurrent = () => {
    try { assertCurrentAnalysisContextAuthorization(metadata, knowledgeScopeFromRequestContext(context), metadata.analysisContextFingerprint!); }
    catch (error) { if (mutation && live) conversationSessionService.discardPendingContext(live); throw error; }
  };
  assertMetadataCurrent();
  for (const id of attachedTraceIds(metadata.traceContext)) {
    if (!(await ensureTraceAccessible(req, res, id))) return undefined;
  }
  // Recheck after the awaited access lookup, before loading any history or creating an SDK adapter.
  assertMetadataCurrent();
  const provider = getProviderService();
  const owner = ownerFieldsFromContext(context);
  let pin: ReturnType<typeof resolveProviderRuntimeSnapshot>;
  let activeProviderId: string | null | undefined;
  try {
    pin = resolveProviderRuntimeSnapshot(provider, metadata.providerId, owner);
    if (metadata.providerFollowsActive) activeProviderId = provider.getRawEffectiveProvider(owner)?.id ?? null;
  } catch (error) {
    // A pin that depends on an unreadable providers.json cannot be checked. A
    // live conversation keeps the runtime it has (its next run is checked when
    // it starts); recovery would build a new one, so it waits for the file.
    if (!mutation && live && error instanceof ProviderStoreUnreadableError) return {metadata, live, stored, owner};
    if (sendProviderStoreUnreadableIfPresent(res, error)) return undefined;
    throw error;
  }
  const continuity = metadata.providerFollowsActive && activeProviderId !== metadata.providerId
    ? {status: 'changed' as const}
    : reconcileRecordedProviderPin(provider, {providerId: metadata.providerId, runtimeKind: metadata.runtimeKind,
      snapshotHash: metadata.providerSnapshotHash, analysisContextFingerprint: metadata.analysisContextFingerprint},
    pin, {providerScope: owner, currentAnalysisContextFingerprint: metadata.analysisContextFingerprint});
  if (continuity.status === 'changed') {
    if (mutation && live) conversationSessionService.discardPendingContext(live);
    res.status(409).json({success: false, code: 'CONVERSATION_PROVIDER_SNAPSHOT_CHANGED',
      error: 'Start a new conversation after changing the AI provider configuration'});
    return undefined;
  }
  const currentPin = continuity.status === 'migrated'
    ? {runtimeKind: pin.snapshot.runtimeKind, providerSnapshotHash: pin.snapshotHash, runtimeMigration: continuity.note}
    : undefined;
  if (live && currentPin) conversationSessionService.rebindProviderPin(live, currentPin);
  return {metadata, live, stored, owner, currentPin};
}

async function readAuthorizedConversation(req: express.Request, res: express.Response): Promise<ConversationSession | undefined> {
  const authorized = await readAuthorizedConversationMetadata(req, res);
  if (!authorized) return undefined;
  const {live, stored, owner, currentPin} = authorized;
  if (live) return live;
  const sessionId = stored!.sessionId;
  const runtimeOptions: AnalysisOptions = {outputLanguage: stored!.outputLanguage, codeAwareMode: stored!.codeAwareMode,
    codebaseIds: stored!.codebaseIds, knowledgeSourceIds: stored!.knowledgeSourceIds,
    sourceDepth: stored!.sourceDepth, analysisContextFingerprint: stored!.analysisContextFingerprint};
  return conversationSessionService.restoreSession(stored!, getConversationSessionStore().listTurns(stored!), {
    query: '', sessionId, owner, traceContext: stored!.traceContext, providerId: stored!.providerId,
    providerFollowsActive: stored!.providerFollowsActive,
    ...(currentPin ?? {runtimeKind: stored!.runtimeKind, providerSnapshotHash: stored!.providerSnapshotHash}),
    analysisContextFingerprint: stored!.analysisContextFingerprint,
    runtimeOptions,
  });
}

/**
 * The active provider's id (null: none). While providers.json is unreadable
 * the active provider is unknown: answers 409 `provider_store_unreadable` and
 * returns undefined rather than letting the run fall back to env.
 */
function readActiveProviderId(
  res: express.Response,
  providerService: ProviderService,
  providerScope: ProviderScope,
): string | null | undefined {
  try {
    return providerService.getRawEffectiveProvider(providerScope)?.id ?? null;
  } catch (error) {
    if (sendProviderStoreUnreadableIfPresent(res, error)) return undefined;
    throw error;
  }
}

function sourceHistoryTurnAccessible(session: ConversationSession, turnId: string | undefined): boolean {
  const turn = session.historyTurns.find(candidate => candidate.id === turnId);
  return Boolean(turn?.analysisContextFingerprint &&
    turn.analysisContextFingerprint === session.analysisContextFingerprint);
}

function settledRunHistoryAccessible(session: ConversationSession, run: ConversationRun): boolean {
  const turn = session.historyTurns.find(candidate => candidate.id === run.runId);
  return run.status === 'running' || !(turn?.sourceDerived || privateContextRestrictsAudience(run.privateContext)) ||
    sourceHistoryTurnAccessible(session, run.runId);
}

function requireAccessibleSettledRunHistory(session: ConversationSession, run: ConversationRun, res: express.Response): boolean {
  if (!settledRunHistoryAccessible(session, run)) {
    res.status(409).json({success: false, code: 'CONVERSATION_HISTORY_SOURCE_UNAVAILABLE',
      error: 'The source authorization for this historical turn is unavailable'});
    return false;
  }
  return true;
}

async function getConversationStatus(req: express.Request, res: express.Response): Promise<void> {
  const authorized = await readAuthorizedConversationMetadata(req, res);
  if (!authorized) return;
  const liveStatus = conversationSessionService.status(authorized.metadata.sessionId);
  if (authorized.live && conversationSessionService.getSession(authorized.live.sessionId) === authorized.live && liveStatus) {
    res.json(liveStatus); return;
  }
  const stored = authorized.stored;
  if (!stored) throw new ConversationContextError('CONVERSATION_CONTEXT_EXPIRED', 'The conversation instance changed', 409);
  res.json({success: true, work: projectAssistantWork({sessionId: stored.sessionId, runId: stored.lastRun.runId,
    status: stored.status, live: false, startedAt: stored.lastRun.startedAt, completedAt: stored.lastRun.completedAt,
    hasResult: Boolean(stored.lastOutcome?.message), outcomeKind: stored.lastOutcome?.kind}),
    context: {availability: 'unavailable'}});
}

async function appendConversationContext(req: express.Request, res: express.Response): Promise<void> {
  try {
    const requestContext = requireConversationRunPermission(req, res);
    if (!requestContext) return;
    if (!requireAiEnabledForHttp(res, 'agent_analyze')) return;
    const tenantDecision = evaluateTenantMutationPolicy(requestContext);
    if (!tenantDecision.allowed) {
      res.status(tenantDecision.httpStatus).json(sendTenantMutationDeniedPayload(tenantDecision)); return;
    }
    const authorized = await readAuthorizedConversationMetadata(req, res, true);
    if (!authorized) return;
    if (!authorized.live) throw new ConversationContextError('CONVERSATION_CONTEXT_UNAVAILABLE',
      'Pending context is not available after restart; open the conversation before submitting it again', 409);
    const body: unknown = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !['expectedQueueEpoch', 'expectedRunId', 'idempotencyKey', 'text'].includes(key)) ||
      !['expectedQueueEpoch', 'expectedRunId', 'idempotencyKey', 'text'].every(key =>
        typeof (body as Record<string, unknown>)[key] === 'string')) {
      throw new ConversationContextError('CONVERSATION_CONTEXT_INVALID', 'Invalid supplemental context request', 400);
    }
    res.json(conversationSessionService.appendContext(authorized.live.sessionId,
      body as ConversationContextRequest, authorized.live));
  } catch (error) {
    sendRouteError(res, error, {code: 'CONVERSATION_CONTEXT_FAILED', error: 'Failed to add supplemental context',
      logLabel: '[AgentConversation] Context error'}, CONVERSATION_PUBLIC_ERRORS);
  }
}

async function getConversation(req: express.Request, res: express.Response): Promise<void> {
  const session = await readAuthorizedConversation(req, res);
  if (!session) return;
  const history = session.history.filter(message => !message.sourceDerived ||
    sourceHistoryTurnAccessible(session, message.turnId ?? message.turn?.id));
  const latestRun = session.runs[session.runs.length - 1];
  const controlsAccessible = !latestRun || settledRunHistoryAccessible(session, latestRun);
  const selection = effectiveAnalysisSelection(session);
  res.json({success: true, sessionId: session.sessionId, status: session.status, traceContext: session.traceContext,
    sourceSelection: {codeAwareMode: selection.codeAwareMode, codebaseIds: selection.codebaseIds ?? [],
      knowledgeSourceIds: selection.knowledgeSourceIds ?? []},
    // A private turn stores its question verbatim for the model, so every
    // source-derived message is read back under the owner guard. The run's
    // guards are gone by now, so only the credential patterns apply.
    history: history.slice(-200).map(({role, content, turnId, sourceDerived, turn}) => ({
      role, content: sourceDerived ? sanitizeOwnerCodeAwareText(undefined, content) : content, turnId, sourceDerived,
      ...(turn ? {turn: {id: turn.id, turnIndex: turn.turnIndex, partial: turn.partial, completionStatus: turn.completionStatus,
        terminationReason: turn.terminationReason, terminationMessage: turn.terminationMessage,
        uncertainties: turn.uncertainties, nextSteps: turn.nextSteps, evidence: turn.evidence}} : {}),
    })), historyOmittedMessages: Math.max(0, history.length - 200),
    historyUnavailableMessages: session.history.length - history.length, recoveryStatus: session.recoveryStatus,
    ...(controlsAccessible ? {pendingQuestion: session.pendingQuestion,
      recommendedFullAnalysis: Boolean(session.recommendedFullAnalysis),
      fullHandoff: conversationSessionService.buildFullAnalysisHandoff(session.sessionId)} : {}),
    activeRunId: session.activeRun?.runId});
}

async function streamConversation(req: express.Request, res: express.Response): Promise<void> {
  const session = await readAuthorizedConversation(req, res);
  if (!session) return;
  const runId = typeof req.query.runId === 'string' ? req.query.runId.trim() : '';
  const run = session.runs.find(candidate => candidate.runId === runId);
  if (!run) {
    sendResourceNotFound(res, 'Conversation run not found');
    return;
  }
  if (!requireAccessibleSettledRunHistory(session, run, res)) return;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  session.sseClients.push(res);

  let closed = false;
  let replaying = true;
  const pendingLiveEvents: typeof run.events = [];
  const lastEventIdValue = req.header('last-event-id') ?? req.query.lastEventId;
  const parsedLastEventId = Number(lastEventIdValue);
  let lastSentSeqId = Number.isSafeInteger(parsedLastEventId) && parsedLastEventId >= 0
    ? parsedLastEventId
    : 0;
  const send = (type: string, payload: unknown) => {
    if (!closed && !res.writableEnded) {
      res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
    }
  };
  const sendRunEvent = (event: (typeof run.events)[number]) => {
    if (event.seqId <= lastSentSeqId) return;
    lastSentSeqId = event.seqId;
    if (!closed && !res.writableEnded) {
      res.write(`id: ${event.seqId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    const index = session.sseClients.indexOf(res);
    if (index >= 0) session.sseClients.splice(index, 1);
    if (!res.writableEnded) res.end();
  };
  const unsubscribe = conversationSessionService.subscribe(session.sessionId, event => {
    if (event.runId !== runId) return;
    if ('liveOnly' in event) {
      // No `id:` line: a live-only draft is never a reconnect cursor. One
      // missed during replay is simply not shown.
      if (!replaying) send(event.type, event);
      return;
    }
    if (replaying) {
      pendingLiveEvents.push(event);
      return;
    }
    sendRunEvent(event);
    if (shouldCloseConversationStream({eventType: event.type})) close();
  });
  const heartbeat = setInterval(() => send('heartbeat', {timestamp: Date.now()}), 15_000);
  heartbeat.unref?.();
  req.on('close', close);
  send('connected', {sessionId: session.sessionId, runId, status: run.status});
  if (run.lifecycleSettled && run.events.length === 0 && run.outcome) {
    send('run_completed', {sessionId: session.sessionId, runId, outcome: run.outcome});
  }
  for (const event of [...run.events].sort((left, right) => left.seqId - right.seqId)) {
    sendRunEvent(event);
  }
  replaying = false;
  for (const event of pendingLiveEvents.sort((left, right) => left.seqId - right.seqId)) {
    sendRunEvent(event);
  }
  if (shouldCloseConversationStream({replay: true, runSettled: Boolean(run.outcome || run.error)})) close();
}

async function cancelConversation(req: express.Request, res: express.Response): Promise<void> {
  try {
    const requestContext = requireConversationRunPermission(req, res);
    if (!requestContext) return;
    const session = conversationSessionService.getSession(routeParam(req.params.sessionId));
    if (!session || !isOwnedByContext(session, requestContext)) {
      sendResourceNotFound(res, 'Conversation not found', 'CONVERSATION_NOT_FOUND');
      return;
    }
    const runId = typeof req.body?.runId === 'string' ? req.body.runId.trim() : '';
    if (!runId) {
      res.status(400).json({success: false, code: 'RUN_ID_REQUIRED', error: 'runId is required'});
      return;
    }
    const result = await conversationSessionService.cancelRun(session.sessionId, runId);
    res.json({success: true, sessionId: session.sessionId, runId, status: result.outcome.kind});
  } catch (error: unknown) {
    sendRouteError(res, error, {
      code: 'CONVERSATION_CANCEL_FAILED',
      error: 'Failed to stop the conversation run',
      logLabel: '[AgentConversation] Cancel error',
    }, CONVERSATION_PUBLIC_ERRORS);
  }
}

async function getFullHandoff(req: express.Request, res: express.Response): Promise<void> {
  const session = await readAuthorizedConversation(req, res);
  if (!session) return;
  const latestRun = session.runs[session.runs.length - 1];
  if (latestRun && !requireAccessibleSettledRunHistory(session, latestRun, res)) return;
  const handoff = conversationSessionService.buildFullAnalysisHandoff(session.sessionId);
  if (!handoff) {
    res.status(409).json({success: false, code: 'FULL_ANALYSIS_NOT_RECOMMENDED'});
    return;
  }
  res.json({success: true, sessionId: session.sessionId, handoff});
}

function conversationReadRoute(handler: (req: express.Request, res: express.Response) => Promise<void>) {
  return (req: express.Request, res: express.Response): void => {
    void handler(req, res).catch(error => {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendRouteError(res, error, {
        code: 'CONVERSATION_READ_FAILED',
        error: 'Failed to read the conversation',
        logLabel: '[AgentConversation] Read error',
      }, CONVERSATION_PUBLIC_ERRORS);
    });
  };
}

/** Composition-only read seam; listing never creates or restores a conversation. */
export const readLiveConversationWork: import('../services/assistantWorkCatalogService').AssistantWorkLiveReader =
  (owner, sessionId, runId) => conversationSessionService.catalogWork(owner, sessionId, runId);

export function registerAgentConversationRoutes(router: express.Router): void {
  router.post('/conversation', (req, res) => void startConversation(req, res));
  router.get('/conversation/:sessionId/status', conversationReadRoute(getConversationStatus));
  router.post('/conversation/:sessionId/context', (req, res) => void appendConversationContext(req, res));
  router.get('/conversation/:sessionId', conversationReadRoute(getConversation));
  router.get('/conversation/:sessionId/stream', conversationReadRoute(streamConversation));
  router.post('/conversation/:sessionId/cancel', (req, res) => void cancelConversation(req, res));
  router.get('/conversation/:sessionId/full-handoff', conversationReadRoute(getFullHandoff));
}

export function cleanupIdleAgentConversationSessions(): string[] {
  return conversationSessionService.cleanupIdleSessions({
    terminalMaxIdleMs: agentSessionConfig.terminalMaxIdleMs,
    nonTerminalMaxIdleMs: agentSessionConfig.nonTerminalMaxIdleMs,
  });
}
