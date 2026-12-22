// backend/src/routes/providerRoutes.ts
// SPDX-License-Identifier: AGPL-3.0-or-later

import express from 'express';
import {localPlanOwner} from '../security/localPlanAccess';
import {chatGptSessions} from '../services/providerManager/chatGptSessions';
import {manageChatGpt} from '../services/providerManager/chatGptLogin';
import {ChatGptError} from '../services/providerManager/chatGptOAuth';
import {
  getProviderModelCatalogService,
  getProviderService,
  mergeModelOptions,
  officialTemplates,
} from '../services/providerManager';
import type { ProviderCreateInput, ProviderScope, ProviderUpdateInput } from '../services/providerManager';
import { isRecordedProductionRuntimeKind } from '../agentRuntime/runtimeKinds';
import type { ProviderConnection, ProviderType } from '../services/providerManager/types';
import { testProviderConnection } from '../services/providerManager/connectionTester';
import { withProviderRecordFacts, withTemplateApiSurfaces } from '../services/providerManager/providerRuntimeMatrix';
import { authenticate, requireRequestContext, type RequestContext } from '../middleware/auth';
import { sendRouteError } from '../middleware/routeFailure';
import { ProviderRequestError } from '../services/providerManager/providerRequestError';
import {isLocalDirectoryPickerRequest, NativeDirectoryPicker, NativeDirectoryPickerError} from '../services/codebase/nativeDirectoryPicker';
import {LocalAiImportError, LocalAiToolImporter} from '../services/providerManager/localAiToolImport';
import { recordEnterpriseAuditEventForContext } from '../services/enterpriseAuditService';
import { hasRbacPermission, sendForbidden } from '../services/rbac';
import { requireAiEnabledForHttp } from './aiCapabilityPolicyHttp';
import { PROVIDER_STORE_UNREADABLE_CODE, ProviderStoreUnreadableError } from '../services/providerManager/providerStore';

const router = express.Router();

type WorkspaceScopedRequest = express.Request & {
  workspaceRouteContext?: {
    workspaceId: string;
  };
};

router.use(authenticate);
router.use((req, res, next) => {
  const context = requireRequestContext(req);
  if (!hasRbacPermission(context, 'provider:manage_workspace')) {
    sendForbidden(res, 'Provider management requires provider:manage_workspace permission');
    return;
  }
  next();
});

function providerScopeForRequest(req: express.Request): ProviderScope {
  const context = requireRequestContext(req);
  const workspaceRouteContext = (req as WorkspaceScopedRequest).workspaceRouteContext;
  return {
    tenantId: context.tenantId,
    workspaceId: context.workspaceId,
    ...(workspaceRouteContext ? {} : { userId: context.userId }),
  };
}

/** The stored-profile state, so a client can tell an empty store from an unreadable one. */
function providerStoreState(): {status: 'ok'} | {status: 'unreadable'; code: string} {
  return getProviderService().getStoreStatus() === 'unreadable'
    ? {status: 'unreadable', code: PROVIDER_STORE_UNREADABLE_CODE}
    : {status: 'ok'};
}

function recordProviderAudit(
  context: RequestContext,
  action:
    | 'provider.read'
    | 'provider.created'
    | 'provider.updated'
    | 'provider.deleted'
    | 'provider.activated'
    | 'provider.deactivated'
    | 'provider.runtime_switched'
    | 'provider.secret_rotated'
    | 'provider.connection_tested',
  providerId: string | undefined,
  metadata: Record<string, unknown> = {},
): void {
  recordEnterpriseAuditEventForContext(context, {
    action,
    resourceType: 'provider',
    resourceId: providerId,
    metadata,
  });
}

router.get('/', (req, res) => {
  const svc = getProviderService();
  res.json({
    success: true,
    providers: svc.list(providerScopeForRequest(req)).map(provider => withProviderRecordFacts(
      provider.chatGptPlan && localPlanOwner()
        ? {...provider, chatGptSignedOut: chatGptSessions.signedOut(provider.id)}
        : provider,
    )),
    ...(localPlanOwner() ? {chatGptAvailable: true} : {}),
    store: providerStoreState(),
  });
});

const withProviderRuntimes = <T extends {type: ProviderType; connection: ProviderConnection}>(provider: T | undefined) =>
  provider && withProviderRecordFacts(provider);

const TEMPLATES_WITH_RUNTIMES = officialTemplates.map(withTemplateApiSurfaces);

router.get('/templates', (_req, res) => {
  res.json({ success: true, templates: TEMPLATES_WITH_RUNTIMES });
});

function isLocalImportRequest(req: express.Request, options: {allowMissingOrigin?: boolean} = {}): boolean {
  return isLocalDirectoryPickerRequest({
    hostname: req.hostname,
    remoteAddress: req.socket.remoteAddress,
    origin: req.get('origin'),
  }, options);
}

let localImport: {picker: NativeDirectoryPicker; importer: LocalAiToolImporter<ProviderScope>} | undefined;

/** Local desktop only, on the same conditions and the same native dialogs as the folder picker. */
function localImportService(): {picker: NativeDirectoryPicker; importer: LocalAiToolImporter<ProviderScope>} {
  if (!localImport) {
    const picker = new NativeDirectoryPicker();
    localImport = {picker, importer: new LocalAiToolImporter<ProviderScope>({
      confirm: message => picker.confirm(message),
      listProviders: scope => getProviderService().list(scope),
      createProvider: (input, scope) => getProviderService().create(input, scope),
    })};
  }
  return localImport;
}

function sendLocalImportError(res: express.Response, error: unknown): void {
  sendRouteError(res, error, {
    code: 'local_ai_import_failed',
    error: 'Importing the local AI tool configuration failed',
    logLabel: '[ProviderRoutes] Local AI import error',
  }, [LocalAiImportError, NativeDirectoryPickerError, ProviderRequestError, ProviderStoreUnreadableError]);
}

function rejectUnavailableLocalImport(req: express.Request, res: express.Response): boolean {
  if (isLocalImportRequest(req) && localImportService().picker.canConfirm()) return false;
  res.status(403).json({
    success: false,
    code: 'LOCAL_AI_IMPORT_UNAVAILABLE',
    error: 'Importing local AI tool configuration is available only from the local SmartPerfetto UI',
  });
  return true;
}

router.get('/local-import/capability', (req, res) => {
  const {picker, importer} = localImportService();
  const capability = picker.capability();
  const available = picker.canConfirm() && isLocalImportRequest(req, {allowMissingOrigin: true});
  res.json({
    success: true,
    available,
    ...(available ? {sources: importer.sourcePaths()} : {reason: capability.reason ?? 'remote_request'}),
  });
});

router.post('/local-import/scan', async (req, res) => {
  if (rejectUnavailableLocalImport(req, res)) return;
  try {
    res.json({success: true, ...await localImportService().importer.scan(providerScopeForRequest(req))});
  } catch (error) {
    sendLocalImportError(res, error);
  }
});

router.post('/local-import/import', async (req, res) => {
  if (rejectUnavailableLocalImport(req, res)) return;
  try {
    const context = requireRequestContext(req);
    const scope = providerScopeForRequest(req);
    const result = await localImportService().importer.importCandidate(req.body?.candidateId, req.body?.models, scope);
    if (!result.imported) {
      res.json({success: true, imported: false, cancelled: true});
      return;
    }
    recordProviderAudit(context, 'provider.created', result.provider.id, {
      type: result.provider.type,
      category: result.provider.category,
      runtime: result.provider.connection.agentRuntime,
      source: 'local_ai_tool_import',
    });
    res.status(201).json({
      success: true,
      imported: true,
      provider: withProviderRuntimes(getProviderService().get(result.provider.id, scope)),
    });
  } catch (error) {
    sendLocalImportError(res, error);
  }
});

router.post('/chatgpt/:action', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const action = req.params.action;
  if (!['logout', 'forget', 'cancel'].includes(action) && !requireAiEnabledForHttp(res, 'provider_test')) return;
  try {
    const result = await manageChatGpt(getProviderService(), providerScopeForRequest(req), action, req.body ?? {});
    if ('providerId' in result && result.providerId) {
      recordProviderAudit(requireRequestContext(req), 'provider.activated', result.providerId, {source: 'chatgpt'});
    }
    res.json({success: true, ...result});
  } catch (error) {
    const code = error instanceof ChatGptError ? error.code : 'unavailable';
    res.status(code === 'unavailable' ? 403 : 400).json({success: false, code: 'chatgpt_' + code});
  }
});

router.get('/:id/models', async (req, res) => {
  const svc = getProviderService();
  const scope = providerScopeForRequest(req);
  const provider = svc.getRaw(req.params.id, scope);
  if (!provider) {
    return res.status(404).json({success: false, error: 'Provider not found'});
  }
  if (provider.chatGptPlan) {
    return res.json({success: true, providerId: provider.id, models: [{id: provider.models.primary, name: provider.models.primary, tier: 'primary'}]});
  }
  const template = officialTemplates.find(item => item.type === provider.type);
  if (!template) {
    return res.json({success: true, providerId: provider.id, models: []});
  }

  let catalog;
  try {
    catalog = await getProviderModelCatalogService().discover(
      provider,
      template,
      scope,
    );
  } catch {
    // Live discovery is only a convenience. Keep this read surface usable
    // when a provider omits /models or the endpoint is temporarily unavailable.
  }
  res.json({
    success: true,
    providerId: provider.id,
    models: mergeModelOptions(
      template.availableModels,
      catalog?.models ?? [],
    ),
    source: catalog ? 'curated+live' : 'curated',
    ...(catalog
      ? {fetchedAt: catalog.fetchedAt, cached: catalog.cached}
      : {}),
  });
});

router.get('/effective', (req, res) => {
  const svc = getProviderService();
  const scope = providerScopeForRequest(req);
  const store = providerStoreState();
  if (store.status === 'unreadable') {
    // The active provider is unknown, and analyses that follow it are refused
    // rather than run on env, so neither source would be true here.
    res.json({ success: true, source: 'provider-store-unreadable', provider: null, store });
    return;
  }
  const env = svc.getEffectiveEnv(scope);
  if (env) {
    const active = svc.list(scope).find(p => p.isActive);
    res.json({ success: true, source: 'provider-manager', provider: active && withProviderRecordFacts(active), env: maskEnvKeys(env), store });
  } else {
    res.json({ success: true, source: 'env-fallback', provider: null, store });
  }
});

router.get('/:id', (req, res) => {
  const svc = getProviderService();
  const context = requireRequestContext(req);
  const provider = svc.get(req.params.id, providerScopeForRequest(req));
  if (!provider) return res.status(404).json({ success: false, error: 'Provider not found' });
  recordProviderAudit(context, 'provider.read', provider.id, {
    type: provider.type,
    active: provider.isActive,
  });
  res.json({ success: true, provider: withProviderRecordFacts(provider) });
});

/**
 * A Provider Manager validation, not-found or unreadable-store error keeps its
 * user-facing text; anything else (secret store, database, mutation lease)
 * gets fixed text.
 */
function sendProviderError(res: express.Response, error: unknown, operation: string): void {
  sendRouteError(res, error, {
    code: 'provider_operation_failed',
    error: 'Provider operation failed',
    logLabel: `[ProviderRoutes] ${operation} error`,
  }, [ProviderRequestError, ProviderStoreUnreadableError]);
}

router.post('/', (req, res) => {
  try {
    const svc = getProviderService();
    const input: ProviderCreateInput = req.body;
    const context = requireRequestContext(req);
    const scope = providerScopeForRequest(req);
    const provider = svc.create(input, scope);
    recordProviderAudit(context, 'provider.created', provider.id, {
      type: provider.type,
      category: provider.category,
      runtime: provider.connection.agentRuntime,
    });
    res.status(201).json({ success: true, provider: withProviderRuntimes(svc.get(provider.id, scope)) });
  } catch (err: unknown) {
    sendProviderError(res, err, 'Create provider');
  }
});

router.patch('/:id', (req, res) => {
  try {
    const svc = getProviderService();
    const input: ProviderUpdateInput = req.body;
    const context = requireRequestContext(req);
    const scope = providerScopeForRequest(req);
    const updated = svc.update(req.params.id, input, scope);
    recordProviderAudit(context, 'provider.updated', updated.id, {
      type: updated.type,
      changedFields: Object.keys(input),
    });
    res.json({ success: true, provider: withProviderRuntimes(svc.get(req.params.id, scope)) });
  } catch (err: unknown) {
    sendProviderError(res, err, 'Update provider');
  }
});

router.delete('/:id', (req, res) => {
  try {
    const svc = getProviderService();
    const context = requireRequestContext(req);
    const scope = providerScopeForRequest(req);
    const existing = svc.get(req.params.id, scope);
    svc.delete(req.params.id, scope);
    recordProviderAudit(context, 'provider.deleted', req.params.id, {
      type: existing?.type,
    });
    res.json({ success: true });
  } catch (err: unknown) {
    sendProviderError(res, err, 'Delete provider');
  }
});

router.post('/deactivate', (req, res) => {
  try {
    const svc = getProviderService();
    const context = requireRequestContext(req);
    const scope = providerScopeForRequest(req);
    const active = svc.list(scope).find(provider => provider.isActive);
    svc.deactivateAll(scope);
    recordProviderAudit(context, 'provider.deactivated', active?.id, {
      type: active?.type,
    });
    res.json({ success: true });
  } catch (err: unknown) {
    sendProviderError(res, err, 'Deactivate provider');
  }
});

router.post('/:id/activate', (req, res) => {
  try {
    const svc = getProviderService();
    const context = requireRequestContext(req);
    const scope = providerScopeForRequest(req);
    svc.activate(req.params.id, scope);
    const provider = svc.get(req.params.id, scope);
    recordProviderAudit(context, 'provider.activated', req.params.id, {
      type: provider?.type,
    });
    res.json({ success: true });
  } catch (err: unknown) {
    sendProviderError(res, err, 'Activate provider');
  }
});

router.post('/:id/runtime', (req, res) => {
  try {
    const svc = getProviderService();
    const runtime: unknown = req.body?.agentRuntime;
    if (!isRecordedProductionRuntimeKind(runtime)) {
      return res.status(400).json({ success: false, error: 'Invalid agentRuntime' });
    }
    const context = requireRequestContext(req);
    const scope = providerScopeForRequest(req);
    const provider = svc.switchAgentRuntime(req.params.id, runtime, scope);
    recordProviderAudit(context, 'provider.runtime_switched', req.params.id, {
      type: provider.type,
      runtime,
    });
    res.json({ success: true, provider: withProviderRuntimes(svc.get(req.params.id, scope)) });
  } catch (err: unknown) {
    sendProviderError(res, err, 'Switch provider runtime');
  }
});

router.post('/:id/rotate-secret', (req, res) => {
  try {
    const svc = getProviderService();
    const context = requireRequestContext(req);
    const scope = providerScopeForRequest(req);
    const secretVersion = svc.rotateSecret(req.params.id, scope);
    const provider = svc.get(req.params.id, scope);
    recordProviderAudit(context, 'provider.secret_rotated', req.params.id, {
      type: provider?.type,
      secretVersion,
    });
    res.json({ success: true, secretVersion, provider: withProviderRuntimes(svc.get(req.params.id, scope)) });
  } catch (err: unknown) {
    sendProviderError(res, err, 'Rotate provider secret');
  }
});

router.post('/:id/test', async (req, res) => {
  if (!requireAiEnabledForHttp(res, 'provider_test')) {
    return;
  }
  const svc = getProviderService();
  const context = requireRequestContext(req);
  const provider = svc.getRaw(req.params.id, providerScopeForRequest(req));
  if (!provider) return res.status(404).json({ success: false, error: 'Provider not found' });

  const result = await testProviderConnection(provider);
  recordProviderAudit(context, 'provider.connection_tested', req.params.id, {
    type: provider.type,
    success: result.success,
  });
  res.json({ success: true, result });
});

export function maskEnvKeys(env: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (/(?:key|token|secret|password|credential|authorization|cookie|model_json)/i.test(k)) {
      masked[k] = '****';
    } else {
      masked[k] = v;
    }
  }
  return masked;
}

export default router;
