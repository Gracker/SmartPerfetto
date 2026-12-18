// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {Readable} from 'stream';
import request from 'supertest';
import { ENTERPRISE_FEATURE_FLAG_ENV } from '../../config';
import { authenticate } from '../../middleware/auth';
import {
  bindWorkspaceRouteContext,
  requireWorkspaceRouteContext,
} from '../../middleware/workspaceRouteContext';
import { listEnterpriseAuditEvents } from '../../services/enterpriseAuditService';
import { ENTERPRISE_DB_PATH_ENV, openEnterpriseDb } from '../../services/enterpriseDb';
import {
  ENTERPRISE_MIGRATION_CUTOVER_CONFIRMED_ENV,
  ENTERPRISE_MIGRATION_PHASE_ENV,
} from '../../services/enterpriseMigration';
import {
  ENTERPRISE_DATA_DIR_ENV,
  writeTraceMetadata,
  readTraceMetadata,
  ensureTraceProcessorLeaseBackingMetadata,
} from '../../services/traceMetadataStore';
import { setTraceProcessorServiceForTests } from '../../services/traceProcessorService';
import { persistAnalysisRunState, resetAnalysisRunStoreForTests } from '../../services/analysisRunStore';
import {
  frontendHolderRef,
  getTraceProcessorLeaseStore,
  setTraceProcessorLeaseStoreForTests,
} from '../../services/traceProcessorLeaseStore';
import { TraceProcessorFactory } from '../../services/workingTraceProcessor';
import {getPortPool} from '../../services/portPool';
import * as traceMetadataStore from '../../services/traceMetadataStore';
import {TRACE_PROCESSOR_CAPABILITY_SECRET_ENV} from '../../services/traceProcessorProxyCapability';
import {setPublicHttpDownloadForTests} from '../../services/publicHttpDownload';
import traceRoutes from '../simpleTraceRoutes';
import {NO_PRIVATE_CONTEXT} from '../../services/security/analysisPrivateContext';
import {createLoopbackServerFixture} from '../../../tests/helpers/loopbackServer';

const loopbackServers = createLoopbackServerFixture();

const originalEnv = {
  enterprise: process.env[ENTERPRISE_FEATURE_FLAG_ENV],
  trustedHeaders: process.env.SMARTPERFETTO_SSO_TRUSTED_HEADERS,
  oidcIssuerUrl: process.env.SMARTPERFETTO_OIDC_ISSUER_URL,
  oidcClientId: process.env.SMARTPERFETTO_OIDC_CLIENT_ID,
  oidcClientSecret: process.env.SMARTPERFETTO_OIDC_CLIENT_SECRET,
  oidcRedirectUri: process.env.SMARTPERFETTO_OIDC_REDIRECT_URI,
  oidcAllowInsecureHttp: process.env.SMARTPERFETTO_OIDC_ALLOW_INSECURE_HTTP,
  serverSecret: process.env.SMARTPERFETTO_SERVER_SECRET,
  frontendUrl: process.env.FRONTEND_URL,
  enterpriseDbPath: process.env[ENTERPRISE_DB_PATH_ENV],
  enterpriseDataDir: process.env[ENTERPRISE_DATA_DIR_ENV],
  uploadDir: process.env.UPLOAD_DIR,
  apiKey: process.env.SMARTPERFETTO_API_KEY,
  proxyCapabilitySecret: process.env[TRACE_PROCESSOR_CAPABILITY_SECRET_ENV],
  migrationPhase: process.env[ENTERPRISE_MIGRATION_PHASE_ENV],
  cutoverConfirmed: process.env[ENTERPRISE_MIGRATION_CUTOVER_CONFIRMED_ENV],
};

interface TraceAssetRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  owner_user_id: string | null;
  local_path: string;
  status: string;
  size_bytes: number;
  metadata_json: string;
  expires_at: number | null;
}

let tmpDir: string;
let dbPath: string;
let dataDir: string;
let uploadDir: string;
let fakeTraceProcessorService: {
  initializeUploadWithId: jest.Mock;
  completeUpload: jest.Mock;
  getTraceWithPort: jest.Mock;
  getTraceWithLeasePort: jest.Mock;
  getLeaseProcessorSnapshot: jest.Mock;
  invalidateNativeProvenance: jest.Mock;
  invalidateNativeProvenanceForProcessorKey: jest.Mock;
  exposeNativePort: jest.Mock;
  isPrivateAnalysisProcessorKey: jest.Mock;
  registerStoredTrace: jest.Mock;
  ensureProcessorForLease: jest.Mock;
  isLeaseProcessorBusy: jest.Mock;
  cleanupLeaseProcessor: jest.Mock;
  getAllTraces: jest.Mock;
  deleteTrace: jest.Mock;
  cleanupProcessorsForTraces: jest.Mock;
  registerExternalRpc: jest.Mock;
};

async function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/traces', traceRoutes);
  return loopbackServers.listen(app);
}

async function makeWorkspaceApp() {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/workspaces/:workspaceId/traces',
    bindWorkspaceRouteContext,
    authenticate,
    requireWorkspaceRouteContext,
    traceRoutes,
  );
  return loopbackServers.listen(app);
}

function restoreEnvValue(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function scopedSsoHeaders(
  req: request.Test,
  options: {
    userId?: string;
    email?: string;
    tenantId?: string;
    workspaceId?: string;
    windowId?: string;
    roles?: string;
    scopes?: string;
  } = {},
): request.Test {
  const userId = options.userId ?? 'user-a';
  const requestWithIdentity = req
    .set('X-SmartPerfetto-SSO-User-Id', userId)
    .set('X-SmartPerfetto-SSO-Email', options.email ?? `${userId}@example.test`)
    .set('X-SmartPerfetto-SSO-Tenant-Id', options.tenantId ?? 'tenant-a')
    .set('X-SmartPerfetto-SSO-Workspace-Id', options.workspaceId ?? 'workspace-a')
    .set('X-SmartPerfetto-SSO-Roles', options.roles ?? 'analyst')
    .set('X-SmartPerfetto-SSO-Scopes', options.scopes ?? 'trace:read,trace:write,trace:download');
  return options.windowId
    ? requestWithIdentity.set('X-Window-Id', options.windowId)
    : requestWithIdentity;
}

function ssoHeaders(req: request.Test, workspaceId = 'workspace-a'): request.Test {
  return scopedSsoHeaders(req, { workspaceId });
}

function adminHeaders(req: request.Test, workspaceId = 'workspace-a'): request.Test {
  return req
    .set('X-SmartPerfetto-SSO-User-Id', 'admin-a')
    .set('X-SmartPerfetto-SSO-Email', 'admin-a@example.test')
    .set('X-SmartPerfetto-SSO-Tenant-Id', 'tenant-a')
    .set('X-SmartPerfetto-SSO-Workspace-Id', workspaceId)
    .set('X-SmartPerfetto-SSO-Roles', 'workspace_admin')
    .set('X-SmartPerfetto-SSO-Scopes', 'trace:read,trace:write,trace:delete:any,audit:read');
}

function readTraceAsset(traceId: string): TraceAssetRow | null {
  const db = openEnterpriseDb(dbPath);
  try {
    return db.prepare<unknown[], TraceAssetRow>(`
      SELECT *
      FROM trace_assets
      WHERE id = ?
    `).get(traceId) || null;
  } finally {
    db.close();
  }
}

function readTraceProcessorLeases(traceId: string): Array<{
  id: string;
  mode: string;
  state: string;
  rss_bytes: number | null;
  holder_type: string;
  holder_ref: string;
}> {
  const db = openEnterpriseDb(dbPath);
  try {
    return db.prepare<unknown[], {
      id: string;
      mode: string;
      state: string;
      rss_bytes: number | null;
      holder_type: string;
      holder_ref: string;
    }>(`
      SELECT l.id, l.mode, l.state, l.rss_bytes, h.holder_type, h.holder_ref
      FROM trace_processor_leases l
      JOIN trace_processor_holders h ON h.lease_id = l.id
      WHERE l.trace_id = ?
      ORDER BY h.holder_type
    `).all(traceId);
  } finally {
    db.close();
  }
}

function readTraceProcessorLeaseRows(traceId: string): Array<{
  id: string;
  state: string;
  holder_count: number;
}> {
  const db = openEnterpriseDb(dbPath);
  try {
    return db.prepare<unknown[], {
      id: string;
      state: string;
      holder_count: number;
    }>(`
      SELECT l.id, l.state, COUNT(h.id) as holder_count
      FROM trace_processor_leases l
      LEFT JOIN trace_processor_holders h ON h.lease_id = l.id
      WHERE l.trace_id = ?
      GROUP BY l.id
      ORDER BY l.id ASC
    `).all(traceId);
  } finally {
    db.close();
  }
}

function readAuditActions(): string[] {
  const db = openEnterpriseDb(dbPath);
  try {
    return listEnterpriseAuditEvents(db).map(event => event.action);
  } finally {
    db.close();
  }
}

function readCount(table: 'trace_assets' | 'trace_processor_leases'): number {
  const db = openEnterpriseDb(dbPath);
  try {
    return db.prepare<unknown[], { count: number }>(`
      SELECT COUNT(*) as count FROM ${table}
    `).get()?.count ?? 0;
  } finally {
    db.close();
  }
}

function setLeaseState(leaseId: string, state: string): void {
  const db = openEnterpriseDb(dbPath);
  try {
    db.prepare(`
      UPDATE trace_processor_leases
      SET state = ?
      WHERE id = ?
    `).run(state, leaseId);
  } finally {
    db.close();
  }
}

function expireTraceAsset(traceId: string): void {
  const db = openEnterpriseDb(dbPath);
  try {
    db.prepare(`
      UPDATE trace_assets
      SET expires_at = ?
      WHERE id = ?
    `).run(Date.now() - 1, traceId);
  } finally {
    db.close();
  }
}

async function createConnectionLease(input: {
  traceId: string;
  windowId?: string;
  userId?: string;
}): Promise<{
  id: string;
  mode: 'shared' | 'isolated';
}> {
  const userId = input.userId ?? 'user-a';
  const windowId = input.windowId ?? 'window-a';
  const scope = {
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    userId,
  };
  await writeTraceMetadata({
    id: input.traceId,
    filename: `${input.traceId}.trace`,
    size: 24,
    uploadedAt: new Date().toISOString(),
    status: 'ready',
    path: path.join(
      dataDir,
      'tenant-a',
      'workspace-a',
      'traces',
      `${input.traceId}.trace`,
    ),
    ...scope,
  });
  const lease = getTraceProcessorLeaseStore().acquireHolder(
    scope,
    input.traceId,
    {
      holderType: 'frontend_http_rpc',
      holderRef: windowId,
      windowId,
      metadata: {userId},
    },
  );
  return {id: lease.id, mode: lease.mode};
}

function writeWorkspacePolicies(input: {
  quotaPolicy?: Record<string, unknown>;
  retentionPolicy?: Record<string, unknown>;
}): void {
  const db = openEnterpriseDb(dbPath);
  const now = Date.now();
  try {
    db.prepare(`
      INSERT OR IGNORE INTO organizations (id, name, status, plan, created_at, updated_at)
      VALUES ('tenant-a', 'tenant-a', 'active', 'enterprise', ?, ?)
    `).run(now, now);
    db.prepare(`
      INSERT OR REPLACE INTO workspaces
        (id, tenant_id, name, retention_policy, quota_policy, created_at, updated_at)
      VALUES
        ('workspace-a', 'tenant-a', 'workspace-a', ?, ?, ?, ?)
    `).run(
      input.retentionPolicy ? JSON.stringify(input.retentionPolicy) : null,
      input.quotaPolicy ? JSON.stringify(input.quotaPolicy) : null,
      now,
      now,
    );
  } finally {
    db.close();
  }
}

function writeTenantTombstone(): void {
  const db = openEnterpriseDb(dbPath);
  const now = Date.now();
  try {
    db.prepare(`
      INSERT OR IGNORE INTO organizations (id, name, status, plan, created_at, updated_at)
      VALUES ('tenant-a', 'tenant-a', 'tombstoned', 'enterprise', ?, ?)
    `).run(now, now);
    db.prepare(`
      INSERT INTO tenant_tombstones
        (tenant_id, requested_by, requested_at, purge_after, status, proof_hash)
      VALUES
        ('tenant-a', NULL, ?, ?, 'tombstoned', NULL)
    `).run(now, now + 7 * 24 * 60 * 60 * 1000);
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'smartperfetto-enterprise-trace-routes-'));
  dbPath = path.join(tmpDir, 'enterprise.sqlite');
  dataDir = path.join(tmpDir, 'data');
  uploadDir = path.join(tmpDir, 'uploads');

  process.env[ENTERPRISE_FEATURE_FLAG_ENV] = 'true';
  delete process.env.SMARTPERFETTO_OIDC_ISSUER_URL;
  delete process.env.SMARTPERFETTO_OIDC_CLIENT_ID;
  delete process.env.SMARTPERFETTO_OIDC_CLIENT_SECRET;
  delete process.env.SMARTPERFETTO_OIDC_REDIRECT_URI;
  delete process.env.SMARTPERFETTO_OIDC_ALLOW_INSECURE_HTTP;
  delete process.env.SMARTPERFETTO_SERVER_SECRET;
  delete process.env.FRONTEND_URL;
  process.env.SMARTPERFETTO_SSO_TRUSTED_HEADERS = 'true';
  process.env[ENTERPRISE_DB_PATH_ENV] = dbPath;
  process.env[ENTERPRISE_DATA_DIR_ENV] = dataDir;
  process.env[ENTERPRISE_MIGRATION_PHASE_ENV] = 'cutover';
  process.env[ENTERPRISE_MIGRATION_CUTOVER_CONFIRMED_ENV] = 'true';
  process.env.UPLOAD_DIR = uploadDir;
  delete process.env.SMARTPERFETTO_API_KEY;
  process.env[TRACE_PROCESSOR_CAPABILITY_SECRET_ENV] =
    'enterprise-trace-route-test-capability-secret-v1';
  await fs.mkdir(uploadDir, { recursive: true });

  fakeTraceProcessorService = {
    initializeUploadWithId: jest.fn(async () => undefined),
    completeUpload: jest.fn(async () => undefined),
    getTraceWithPort: jest.fn(() => undefined),
    getTraceWithLeasePort: jest.fn(() => undefined),
    getLeaseProcessorSnapshot: jest.fn(() => undefined),
    invalidateNativeProvenance: jest.fn(),
    invalidateNativeProvenanceForProcessorKey: jest.fn(),
    exposeNativePort: jest.fn(),
    isPrivateAnalysisProcessorKey: jest.fn(() => false),
    registerStoredTrace: jest.fn((input: any) => ({
      ...input,
      uploadTime: new Date(),
      status: 'ready',
    })),
    ensureProcessorForLease: jest.fn(async () => ({status: 'ready'})),
    isLeaseProcessorBusy: jest.fn(() => false),
    cleanupLeaseProcessor: jest.fn(() => false),
    getAllTraces: jest.fn(() => []),
    deleteTrace: jest.fn(async () => undefined),
    cleanupProcessorsForTraces: jest.fn(() => 0),
    registerExternalRpc: jest.fn(async () => undefined),
  };
  setTraceProcessorServiceForTests(fakeTraceProcessorService as any);
});

afterEach(async () => {
  await loopbackServers.close();
  jest.restoreAllMocks();
  setTraceProcessorServiceForTests(null);
  setPublicHttpDownloadForTests();
  setTraceProcessorLeaseStoreForTests(null);
  restoreEnvValue(ENTERPRISE_FEATURE_FLAG_ENV, originalEnv.enterprise);
  restoreEnvValue('SMARTPERFETTO_SSO_TRUSTED_HEADERS', originalEnv.trustedHeaders);
  restoreEnvValue('SMARTPERFETTO_OIDC_ISSUER_URL', originalEnv.oidcIssuerUrl);
  restoreEnvValue('SMARTPERFETTO_OIDC_CLIENT_ID', originalEnv.oidcClientId);
  restoreEnvValue('SMARTPERFETTO_OIDC_CLIENT_SECRET', originalEnv.oidcClientSecret);
  restoreEnvValue('SMARTPERFETTO_OIDC_REDIRECT_URI', originalEnv.oidcRedirectUri);
  restoreEnvValue(
    'SMARTPERFETTO_OIDC_ALLOW_INSECURE_HTTP',
    originalEnv.oidcAllowInsecureHttp,
  );
  restoreEnvValue('SMARTPERFETTO_SERVER_SECRET', originalEnv.serverSecret);
  restoreEnvValue('FRONTEND_URL', originalEnv.frontendUrl);
  restoreEnvValue(ENTERPRISE_DB_PATH_ENV, originalEnv.enterpriseDbPath);
  restoreEnvValue(ENTERPRISE_DATA_DIR_ENV, originalEnv.enterpriseDataDir);
  restoreEnvValue(ENTERPRISE_MIGRATION_PHASE_ENV, originalEnv.migrationPhase);
  restoreEnvValue(
    ENTERPRISE_MIGRATION_CUTOVER_CONFIRMED_ENV,
    originalEnv.cutoverConfirmed,
  );
  restoreEnvValue('UPLOAD_DIR', originalEnv.uploadDir);
  restoreEnvValue('SMARTPERFETTO_API_KEY', originalEnv.apiKey);
  restoreEnvValue(
    TRACE_PROCESSOR_CAPABILITY_SECRET_ENV,
    originalEnv.proxyCapabilitySecret,
  );
  resetAnalysisRunStoreForTests();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('enterprise trace metadata routes', () => {
  it('creates personal lease backing once without changing existing trace or user records', async () => {
    process.env[ENTERPRISE_FEATURE_FLAG_ENV] = 'false';
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const metadata = {id: 'personal-backing', filename: 'capture.trace', size: 24,
      uploadedAt: new Date(0).toISOString(), status: 'ready', path: path.join(uploadDir, 'capture.trace')};
    await writeTraceMetadata(metadata);
    ensureTraceProcessorLeaseBackingMetadata(metadata, scope);
    const db = openEnterpriseDb(dbPath);
    try {
      db.prepare('UPDATE users SET email = ?, display_name = ?, updated_at = ? WHERE id = ?')
        .run('actual@example.test', 'Actual Person', 17, scope.userId);
      const userBefore = db.prepare('SELECT * FROM users WHERE id = ?').get(scope.userId);
      const traceBefore = readTraceAsset(metadata.id);
      ensureTraceProcessorLeaseBackingMetadata({...metadata, filename: 'display-only.trace', status: 'processing'}, scope);
      ensureTraceProcessorLeaseBackingMetadata({...metadata, id: 'second-backing'}, scope);
      expect(db.prepare('SELECT * FROM users WHERE id = ?').get(scope.userId)).toEqual(userBefore);
      expect(readTraceAsset(metadata.id)).toEqual(traceBefore);
      expect(readTraceAsset('second-backing')).toBeTruthy();
      expect(await readTraceMetadata(metadata.id)).toEqual(metadata);
      expect(process.env[ENTERPRISE_FEATURE_FLAG_ENV]).toBe('false');
    } finally {db.close();}
  });

  it.each([
    {path: '/different/capture.trace'}, {size: 99}, {externalRpc: true, port: 9178},
  ])('rejects conflicting lease backing identity without overwriting the registered trace: %j', changed => {
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const metadata = {id: 'backing-conflict', filename: 'capture.trace', size: 24,
      uploadedAt: new Date(0).toISOString(), status: 'ready', path: path.join(uploadDir, 'capture.trace')};
    ensureTraceProcessorLeaseBackingMetadata(metadata, scope);
    const before = readTraceAsset(metadata.id);
    expect(() => ensureTraceProcessorLeaseBackingMetadata({...metadata, ...changed}, scope))
      .toThrow('Trace processor lease backing identity conflicts with the registered Trace');
    expect(readTraceAsset(metadata.id)).toEqual(before);
  });

  it.each([
    {backing: 'local file', localPath: () => path.join(uploadDir, 'capture.trace'),
      source: () => ({path: path.join(uploadDir, 'capture.trace')})},
    {backing: 'external RPC', localPath: () => 'external-rpc:9100', source: () => ({externalRpc: true, port: 9100})},
  ])('upgrades a metadata-only placeholder from an earlier run into the $backing lease backing', ({localPath, source}) => {
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const metadata = {id: 'placeholder-backing', filename: 'capture.trace', size: 24,
      uploadedAt: new Date(0).toISOString(), status: 'ready', ...source()};
    persistAnalysisRunState({...scope, traceId: metadata.id, sessionId: 'conversation-1', runId: 'run-1',
      privateContext: NO_PRIVATE_CONTEXT}, 'completed');
    expect(readTraceAsset(metadata.id)).toMatchObject({status: 'metadata_only', size_bytes: 0});

    ensureTraceProcessorLeaseBackingMetadata(metadata, scope);
    expect(readTraceAsset(metadata.id)).toMatchObject({status: 'ready', size_bytes: 24, local_path: localPath()});
    expect(() => ensureTraceProcessorLeaseBackingMetadata({...metadata, size: 25}, scope))
      .toThrow('Trace processor lease backing identity conflicts with the registered Trace');
  });

  it('preserves external RPC backing identity without inventing a local Trace path', () => {
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const metadata = {id: 'external-backing', filename: 'external', size: 0,
      uploadedAt: new Date(0).toISOString(), status: 'ready', externalRpc: true, port: 9178};
    ensureTraceProcessorLeaseBackingMetadata(metadata, scope);
    expect(readTraceAsset(metadata.id)?.local_path).toBe('external-rpc:9178');
    expect(JSON.parse(readTraceAsset(metadata.id)!.metadata_json)).toMatchObject({externalRpc: true, port: 9178});
    expect(() => ensureTraceProcessorLeaseBackingMetadata({...metadata, port: 9179}, scope))
      .toThrow('Trace processor lease backing identity conflicts with the registered Trace');
  });

  it('opens an authorized stored trace through an isolated viewer lease', async () => {
    const app = await makeApp();
    const traceId = 'viewer-trace';
    const tracePath = path.join(
      dataDir,
      'tenant-a',
      'workspace-a',
      'traces',
      `${traceId}.trace`,
    );
    await fs.mkdir(path.dirname(tracePath), {recursive: true});
    await fs.writeFile(tracePath, 'viewer-trace-content');
    await writeTraceMetadata({
      id: traceId,
      filename: 'viewer.trace',
      size: 'viewer-trace-content'.length,
      uploadedAt: new Date().toISOString(),
      status: 'ready',
      path: tracePath,
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      userId: 'user-a',
    });
    fakeTraceProcessorService.getTraceWithLeasePort.mockReturnValue({
      id: traceId,
      filename: 'viewer.trace',
      size: 'viewer-trace-content'.length,
      uploadTime: new Date(),
      status: 'ready',
      port: 9123,
      processor: {status: 'ready'},
    });

    const response = await scopedSsoHeaders(
      request(app)
        .post(`/api/traces/${traceId}/viewer`)
        .send({sessionId: 'pane-current'}),
      {scopes: 'trace:read'},
    );

    expect(response.status).toBe(200);
    expect(fakeTraceProcessorService.exposeNativePort).toHaveBeenCalledWith(9123);
    expect(response.body.trace).toEqual(expect.objectContaining({
      id: traceId,
      port: 9123,
      leaseMode: 'isolated',
      leaseModeReason: 'requested_isolated',
      websocketCapability: expect.objectContaining({
        protocol: expect.any(String),
      }),
    }));
    // The processor gets the stored file; the client gets no server path.
    expect(response.body.trace).not.toHaveProperty('path');
    expect(response.text).not.toContain(dataDir);
    expect(fakeTraceProcessorService.registerStoredTrace).toHaveBeenCalledWith(
      expect.objectContaining({id: traceId, filePath: tracePath}),
    );
    expect(fakeTraceProcessorService.ensureProcessorForLease).toHaveBeenCalledWith(
      traceId,
      expect.any(String),
      'isolated',
      expect.objectContaining({
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
      }),
    );

    const denied = await scopedSsoHeaders(
      request(app)
        .post(`/api/traces/${traceId}/viewer`)
        .send({sessionId: 'pane-denied'}),
      {roles: 'unprivileged', scopes: 'trace:write'},
    );
    expect(denied.status).toBe(403);
  });

  it('cleans up when the pane is removed while its processor is starting', async () => {
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const traceId = 'interrupted-viewer';
    const file = path.join(dataDir, scope.tenantId, scope.workspaceId, 'traces', traceId + '.trace');
    await fs.mkdir(path.dirname(file), {recursive: true});
    await fs.writeFile(file, 'x');
    await writeTraceMetadata({id: traceId, filename: 'viewer.trace', size: 1, status: 'ready',
      uploadedAt: new Date().toISOString(), path: file, ...scope});
    const app = express();
    let disconnect!: () => void;
    app.use('/api/traces', (_req, res, next) => {
      disconnect = () => res.destroy();
      next();
    }, traceRoutes);
    const server = await loopbackServers.listen(app);
    fakeTraceProcessorService.ensureProcessorForLease.mockImplementationOnce(async () => disconnect());
    await expect(scopedSsoHeaders(request(server).post(`/api/traces/${traceId}/viewer`),
      {windowId: 'discarded'})).rejects.toMatchObject({code: 'ECONNRESET'});
    const leaseId = fakeTraceProcessorService.ensureProcessorForLease.mock.calls[0][1] as string;
    expect(getTraceProcessorLeaseStore().getLeaseById(scope, leaseId)).toMatchObject({state: 'failed', holders: []});
    expect(fakeTraceProcessorService.cleanupLeaseProcessor).toHaveBeenCalledWith(traceId, leaseId, 'isolated');
    expect(fakeTraceProcessorService.exposeNativePort).not.toHaveBeenCalled();
  });

  it('closes only the owning isolated viewer and lets in-flight RPC finish', async () => {
    const app = await makeWorkspaceApp();
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const traceId = 'close-viewer';
    await writeTraceMetadata({id: traceId, filename: 'close.trace', size: 1,
      uploadedAt: new Date().toISOString(), status: 'ready', ...scope});
    const store = getTraceProcessorLeaseStore();
    const windowId = 'viewer-window';
    const acquire = (mode: 'isolated' | 'shared') => {
      const lease = store.acquireHolder(scope, traceId, {
        holderType: 'frontend_http_rpc', holderRef: frontendHolderRef({...scope, windowId}),
        windowId, metadata: {userId: scope.userId},
      }, {mode});
      store.markStarting(scope, lease.id);
      return store.markReady(scope, lease.id);
    };
    const close = (id: string, options = {}) => scopedSsoHeaders(
      request(app).post(`/api/workspaces/workspace-a/traces/leases/${id}/close-viewer`),
      {windowId, ...options},
    ).expect(204);
    const viewer = acquire('isolated');
    const shared = acquire('shared');
    await close(shared.id);
    await close(viewer.id, {windowId: 'other'});
    await close(viewer.id, {userId: 'user-b'});
    fakeTraceProcessorService.isPrivateAnalysisProcessorKey.mockReturnValueOnce(true);
    await close(viewer.id);
    expect(store.getLeaseById(scope, shared.id)).toEqual(shared);
    expect(store.getLeaseById(scope, viewer.id)).toEqual(viewer);
    expect(fakeTraceProcessorService.cleanupLeaseProcessor).not.toHaveBeenCalled();
    await close(viewer.id);
    await close(viewer.id);
    expect(store.getLeaseById(scope, viewer.id)?.state).toBe('released');
    expect(fakeTraceProcessorService.cleanupLeaseProcessor).toHaveBeenCalledWith(traceId, viewer.id, 'isolated');

    const busy = acquire('isolated');
    fakeTraceProcessorService.isLeaseProcessorBusy.mockReturnValueOnce(true);
    await close(busy.id);
    expect(store.getLeaseById(scope, busy.id)).toMatchObject({state: 'idle', holders: []});
    expect(fakeTraceProcessorService.cleanupLeaseProcessor).toHaveBeenCalledTimes(1);
    expect(store.sweepExpired(Date.now(), () => true).releasedLeases.map(l => l.id)).toContain(busy.id);
  });

  it('reports a ready page-scoped lease without refreshing its lifetime', async () => {
    const app = await makeWorkspaceApp();
    const traceId = 'connection-ready-trace';
    const leaseScope = {
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      userId: 'user-a',
    };
    await writeTraceMetadata({
      id: traceId,
      filename: 'connection-ready.trace',
      size: 24,
      uploadedAt: new Date().toISOString(),
      status: 'ready',
      path: path.join(dataDir, 'tenant-a', 'workspace-a', 'traces', `${traceId}.trace`),
      ...leaseScope,
    });
    const store = getTraceProcessorLeaseStore();
    let lease = store.acquireHolder(
      leaseScope,
      traceId,
      {
        holderType: 'frontend_http_rpc',
        holderRef: 'window-ready',
        windowId: 'window-ready',
        metadata: {userId: 'user-a'},
      },
      {now: 1_777_100_000_000},
    );
    lease = store.markStarting(leaseScope, lease.id);
    lease = store.markReady(leaseScope, lease.id);
    const before = store.getLeaseById(leaseScope, lease.id);
    fakeTraceProcessorService.getLeaseProcessorSnapshot.mockReturnValue({
      status: 'ready',
      port: 9234,
    });

    const response = await scopedSsoHeaders(
      request(app).get(
        `/api/workspaces/workspace-a/traces/leases/${lease.id}/connection`,
      ),
      {scopes: 'trace:read', windowId: 'window-ready'},
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      leaseId: lease.id,
      traceId,
      status: 'ready',
    });
    expect(fakeTraceProcessorService.getLeaseProcessorSnapshot).toHaveBeenCalledWith(
      traceId,
      lease.id,
      lease.mode,
    );
    expect(fakeTraceProcessorService.getTraceWithLeasePort).not.toHaveBeenCalled();
    expect(fakeTraceProcessorService.ensureProcessorForLease).not.toHaveBeenCalled();
    expect(store.getLeaseById(leaseScope, lease.id)).toEqual(before);
  });

  it('rejects private analysis connection status even if a frontend holder was already attached', async () => {
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    await writeTraceMetadata({id: 'private-connection', filename: 'private.trace', size: 1,
      uploadedAt: new Date().toISOString(), status: 'ready', ...scope});
    const store = getTraceProcessorLeaseStore();
    const lease = store.acquireHolder(scope, 'private-connection', {holderType: 'agent_run', holderRef: 'private-run',
      metadata: {analysisRunPrivate: true}}, {mode: 'isolated'});
    store.markStarting(scope, lease.id); store.markReady(scope, lease.id);
    store.acquireHolderForLease(scope, lease.id, {holderType: 'frontend_http_rpc', holderRef: 'window-private',
      windowId: 'window-private', metadata: {userId: 'user-a'}});
    const before = store.getLeaseById(scope, lease.id);
    const response = await scopedSsoHeaders(request(await makeWorkspaceApp()).get(
      `/api/workspaces/workspace-a/traces/leases/${lease.id}/connection`), {windowId: 'window-private'});
    expect(response.body).toEqual({success: true, leaseId: lease.id, status: 'lease_expired'});
    expect(fakeTraceProcessorService.getLeaseProcessorSnapshot).not.toHaveBeenCalled();
    expect(fakeTraceProcessorService.exposeNativePort).not.toHaveBeenCalled();
    expect(store.getLeaseById(scope, lease.id)).toEqual(before);
  });

  it.each([['true', false], ['false', false], ['true', true], ['false', true]] as const)(
    'keeps private ports hidden after stats I/O with enterprise=%s and public-port reuse=%s', async (enabled, reverseReuse) => {
    process.env[ENTERPRISE_FEATURE_FLAG_ENV] = enabled;
    const traceId = 'private-stats';
    const scope = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    const metadata = {id: traceId, filename: 'private-stats.trace', size: 1,
      uploadedAt: new Date().toISOString(), status: 'ready', ...scope};
    await writeTraceMetadata(metadata);
    ensureTraceProcessorLeaseBackingMetadata(metadata, scope);
    const store = getTraceProcessorLeaseStore();
    const lease = store.acquireHolder(scope, traceId, {holderType: 'agent_run', holderRef: 'private-stats-run',
      metadata: {analysisRunPrivate: true}}, {mode: 'isolated'});
    const privateKey = `${traceId}:lease:${lease.id}`;
    const processors = [
      {kind: 'owned_process' as const, processorId: 'shared', processorKey: traceId, traceId,
        status: 'ready' as const, activeQueries: 0, httpPort: 9177, rssBytes: 32, rssSampleSource: 'ps' as const},
      {kind: 'owned_process' as const, processorId: 'private', processorKey: privateKey, traceId,
        leaseId: lease.id, leaseMode: 'isolated', status: 'initializing' as const, activeQueries: 0,
        httpPort: 9188, rssBytes: 64, rssSampleSource: 'ps' as const,
        sqlWorker: {running: true, queuedP0: 2, queuedP1: 0, queuedP2: 0, usesWorkerThread: true}},
    ];
    const originalStats = TraceProcessorFactory.getStats();
    jest.spyOn(TraceProcessorFactory, 'getStats').mockReturnValue({...originalStats, count: 2,
      traceIds: [traceId], processorKeys: [traceId, privateKey], processors});
    const portPool = getPortPool();
    jest.spyOn(portPool, 'getStats').mockReturnValue({...portPool.getStats(), allocated: 2, allocations: [
      {port: 9177, traceId, allocatedAt: new Date(1)}, {port: 9188, traceId: privateKey, allocatedAt: new Date(1)},
    ]});
    fakeTraceProcessorService.getAllTraces.mockReturnValue([{id: traceId, filename: 'private-stats.trace',
      size: 1, uploadTime: new Date(), status: 'ready'}]);
    let privateStillPresent = true;
    let publicPortWasReused = false;
    fakeTraceProcessorService.isPrivateAnalysisProcessorKey.mockImplementation((key: unknown) => privateStillPresent && key === privateKey);
    jest.spyOn(TraceProcessorFactory, 'isPrivateAnalysisPort').mockImplementation(port => publicPortWasReused && port === 9177);
    const countMetadata = traceMetadataStore.countTraceMetadataForContext;
    let metadataEntered!: () => void;
    let resumeMetadata!: () => void;
    const entered = new Promise<void>(resolve => {metadataEntered = resolve;});
    const resume = new Promise<void>(resolve => {resumeMetadata = resolve;});
    jest.spyOn(traceMetadataStore, 'countTraceMetadataForContext').mockImplementation(async context => {
      metadataEntered();
      await resume;
      return countMetadata(context);
    });
    const pendingResponse = ssoHeaders(request(await makeApp()).get('/api/traces/stats')).then(response => response);
    await entered;
    privateStillPresent = false; // The old private instance was removed while metadata was loading.
    publicPortWasReused = reverseReuse; // Another private key now owns the old public allocation's port.
    resumeMetadata();
    const response = await pendingResponse;
    expect(response.status).toBe(200);
    const publicPorts = reverseReuse ? [] : [9177];
    expect(response.body.stats.processors).toEqual(expect.objectContaining({count: 2, queueLength: 2}));
    expect(response.body.stats.processors.items.map((item: {httpPort: number}) => item.httpPort)).toEqual(publicPorts);
    expect(response.body.stats.portPool.allocated).toBe(2);
    expect(response.body.stats.portPool.allocations.map((item: {port: number}) => item.port)).toEqual(publicPorts);
    // Match the port as a whole number: live RSS/memory byte counts in the same
    // body can contain the digits 9188 (e.g. 1918812160).
    expect(JSON.stringify(response.body)).not.toMatch(/(?<!\d)9188(?!\d)/);
    expect(JSON.stringify(response.body)).not.toContain(lease.id);
    expect(fakeTraceProcessorService.exposeNativePort.mock.calls).toEqual(publicPorts.map(port => [port]));
  });

  it.each(['pending', 'starting', 'restarting'])(
    'maps %s lease state to preparing',
    async (leaseState) => {
      const app = await makeWorkspaceApp();
      const traceId = `connection-${leaseState}-trace`;
      const lease = await createConnectionLease({traceId, windowId: 'window-state'});
      setLeaseState(lease.id, leaseState);
      fakeTraceProcessorService.getLeaseProcessorSnapshot.mockReturnValue(undefined);

      const response = await scopedSsoHeaders(
        request(app).get(
          `/api/workspaces/workspace-a/traces/leases/${lease.id}/connection`,
        ),
        {scopes: 'trace:read', windowId: 'window-state'},
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        leaseId: lease.id,
        traceId,
        status: 'preparing',
      });
    },
  );

  it('maps a deleted trace to trace_deleted', async () => {
    const app = await makeWorkspaceApp();
    const traceId = 'connection-deleted-trace';
    const lease = await createConnectionLease({traceId, windowId: 'window-deleted'});
    expireTraceAsset(traceId);

    const response = await scopedSsoHeaders(
      request(app).get(
        `/api/workspaces/workspace-a/traces/leases/${lease.id}/connection`,
      ),
      {scopes: 'trace:read', windowId: 'window-deleted'},
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      leaseId: lease.id,
      traceId,
      status: 'trace_deleted',
    });
  });

  it.each(['draining', 'released', 'failed', 'unexpected']) (
    'maps %s lease state to non-enumerable lease_expired',
    async (leaseState) => {
      const app = await makeWorkspaceApp();
      const traceId = `connection-${leaseState}-trace`;
      const lease = await createConnectionLease({traceId, windowId: 'window-terminal'});
      setLeaseState(lease.id, leaseState);

      const response = await scopedSsoHeaders(
        request(app).get(
          `/api/workspaces/workspace-a/traces/leases/${lease.id}/connection`,
        ),
        {scopes: 'trace:read', windowId: 'window-terminal'},
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        leaseId: lease.id,
        status: 'lease_expired',
      });
    },
  );

  it.each([
    ['crashed', undefined],
    ['active', undefined],
    ['active', {status: 'error'}],
    ['active', {status: 'initializing'}],
  ])(
    'maps lease %s with processor %j to backend_unavailable',
    async (leaseState, processor) => {
      const app = await makeWorkspaceApp();
      const traceId = `connection-unavailable-${leaseState}-${processor?.status ?? 'missing'}`;
      const lease = await createConnectionLease({traceId, windowId: 'window-unavailable'});
      setLeaseState(lease.id, leaseState);
      fakeTraceProcessorService.getLeaseProcessorSnapshot.mockReturnValue(processor);

      const response = await scopedSsoHeaders(
        request(app).get(
          `/api/workspaces/workspace-a/traces/leases/${lease.id}/connection`,
        ),
        {scopes: 'trace:read', windowId: 'window-unavailable'},
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        leaseId: lease.id,
        traceId,
        status: 'backend_unavailable',
      });
    },
  );

  it('keeps a busy processor ready when it has a usable port', async () => {
    const app = await makeWorkspaceApp();
    const traceId = 'connection-busy-trace';
    const lease = await createConnectionLease({traceId, windowId: 'window-busy'});
    setLeaseState(lease.id, 'active');
    fakeTraceProcessorService.getLeaseProcessorSnapshot.mockReturnValue({
      status: 'busy',
      port: 9235,
    });

    const response = await scopedSsoHeaders(
      request(app).get(
        `/api/workspaces/workspace-a/traces/leases/${lease.id}/connection`,
      ),
      {scopes: 'trace:read', windowId: 'window-busy'},
    );

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ready');
  });

  it('hides a lease from another user, window, workspace, and missing window context', async () => {
    const app = await makeWorkspaceApp();
    const traceId = 'connection-scope-trace';
    const lease = await createConnectionLease({traceId, windowId: 'window-owner'});
    setLeaseState(lease.id, 'active');
    fakeTraceProcessorService.getLeaseProcessorSnapshot.mockReturnValue({
      status: 'ready',
      port: 9236,
    });
    const path = `/api/workspaces/workspace-a/traces/leases/${lease.id}/connection`;

    const responses = await Promise.all([
      scopedSsoHeaders(request(app).get(path), {
        userId: 'user-b',
        scopes: 'trace:read',
        windowId: 'window-owner',
      }),
      scopedSsoHeaders(request(app).get(path), {
        scopes: 'trace:read',
        windowId: 'window-other',
      }),
      scopedSsoHeaders(
        request(app).get(
          `/api/workspaces/workspace-b/traces/leases/${lease.id}/connection`,
        ),
        {workspaceId: 'workspace-b', scopes: 'trace:read', windowId: 'window-owner'},
      ),
      scopedSsoHeaders(request(app).get(path), {scopes: 'trace:read'}),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        leaseId: lease.id,
        status: 'lease_expired',
      });
    }
  });

  it('requires trace:read permission for connection status', async () => {
    const app = await makeWorkspaceApp();
    const lease = await createConnectionLease({
      traceId: 'connection-permission-trace',
      windowId: 'window-permission',
    });

    const response = await scopedSsoHeaders(
      request(app).get(
        `/api/workspaces/workspace-a/traces/leases/${lease.id}/connection`,
      ),
      {roles: 'unprivileged', scopes: 'trace:write', windowId: 'window-permission'},
    );

    expect(response.status).toBe(403);
    expect(fakeTraceProcessorService.getLeaseProcessorSnapshot).not.toHaveBeenCalled();
  });

  it('paginates scoped database metadata and reports its total without loading every row', async () => {
    const app = await makeApp();
    for (const [index, id] of ['trace-a', 'trace-b', 'trace-c'].entries()) {
      await writeTraceMetadata({
        id,
        filename: `${id}.trace`,
        size: index + 1,
        uploadedAt: new Date(Date.UTC(2026, 6, 16, 0, 0, index)).toISOString(),
        status: 'ready',
        path: path.join(dataDir, 'tenant-a', 'workspace-a', 'traces', `${id}.trace`),
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        userId: 'user-a',
      });
    }

    const firstPage = await ssoHeaders(request(app).get('/api/traces?limit=2'));
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.traces.map((trace: any) => trace.id)).toEqual(['trace-c', 'trace-b']);
    expect(firstPage.body.nextCursor).toEqual(expect.any(String));

    const secondPage = await ssoHeaders(request(app).get(
      `/api/traces?limit=2&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`,
    ));
    expect(secondPage.status).toBe(200);
    expect(secondPage.body.traces.map((trace: any) => trace.id)).toEqual(['trace-a']);
    expect(secondPage.body.nextCursor).toBeUndefined();

    const stats = await ssoHeaders(request(app).get('/api/traces/stats'));
    expect(stats.status).toBe(200);
    expect(stats.body.stats.traces).toEqual(expect.objectContaining({
      count: 0,
      metadataCount: 3,
    }));
  });

  it('disables legacy direct RPC registration in enterprise mode before creating naked-port state', async () => {
    const app = await makeApp();

    const registerRes = await ssoHeaders(
      request(app)
        .post('/api/traces/register-rpc')
        .send({ port: 9123, traceName: 'direct-rpc.trace' }),
    );

    expect(registerRes.status).toBe(410);
    expect(registerRes.body).toEqual(expect.objectContaining({
      success: false,
      error: expect.stringContaining('disabled in enterprise mode'),
    }));
    expect(fakeTraceProcessorService.registerExternalRpc).not.toHaveBeenCalled();
    expect(readCount('trace_assets')).toBe(0);
    expect(readCount('trace_processor_leases')).toBe(0);
  });

  it('stores uploaded trace metadata in trace_assets and moves the trace into scoped data storage', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'fixture.trace');
    await fs.writeFile(sourceTracePath, 'trace-content');

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );

    expect(uploadRes.status).toBe(200);
    const traceId = uploadRes.body.trace.id as string;
    expect(uploadRes.body.trace.leaseId).toEqual(expect.any(String));
    expect(uploadRes.body.trace.leaseState).toBe('active');
    expect(uploadRes.body.trace.leaseMode).toBe('shared');
    expect(uploadRes.body.trace.leaseModeReason).toBe('frontend_interactive');
    expect(uploadRes.body.trace.leaseQueueLength).toBe(0);
    const expectedTracePath = path.join(dataDir, 'tenant-a', 'workspace-a', 'traces', `${traceId}.trace`);
    await expect(fs.access(expectedTracePath)).resolves.toBeUndefined();
    await expect(fs.access(path.join(uploadDir, 'traces', `${traceId}.json`))).rejects.toThrow();
    const traceDirFiles = await fs.readdir(path.dirname(expectedTracePath));
    expect(traceDirFiles).toEqual([`${traceId}.trace`]);

    expect(fakeTraceProcessorService.initializeUploadWithId).toHaveBeenCalledWith(
      traceId,
      'fixture.trace',
      'trace-content'.length,
      expectedTracePath,
      expect.objectContaining({kind: 'managed_trace_input'}),
    );

    const row = readTraceAsset(traceId);
    expect(row).toEqual(expect.objectContaining({
      id: traceId,
      tenant_id: 'tenant-a',
      workspace_id: 'workspace-a',
      owner_user_id: 'user-a',
      local_path: expectedTracePath,
      status: 'ready',
      size_bytes: 'trace-content'.length,
    }));
    expect(JSON.parse(row!.metadata_json)).toEqual(expect.objectContaining({
      filename: 'fixture.trace',
    }));
    expect(readTraceProcessorLeases(traceId)).toEqual([
      expect.objectContaining({
        mode: 'shared',
        state: 'active',
        holder_type: 'frontend_http_rpc',
      }),
    ]);

    // Upload, catalog and detail name the trace by id; none carries its server path.
    expect(uploadRes.text).not.toContain(dataDir);
    const listRes = await ssoHeaders(request(app).get('/api/traces'));
    expect(listRes.status).toBe(200);
    expect(listRes.body.traces).toEqual([expect.objectContaining({
      id: traceId, filename: 'fixture.trace', size: 'trace-content'.length, status: 'ready',
    })]);
    expect(listRes.body.traces[0]).not.toHaveProperty('path');
    expect(listRes.text).not.toContain(dataDir);

    const ownTraceRes = await ssoHeaders(request(app).get(`/api/traces/${traceId}`));
    expect(ownTraceRes.status).toBe(200);
    expect(ownTraceRes.body.trace).toEqual(expect.objectContaining({id: traceId, filename: 'fixture.trace'}));
    expect(ownTraceRes.body.trace).not.toHaveProperty('path');
    expect(ownTraceRes.text).not.toContain(dataDir);

    const downloadRes = await ssoHeaders(request(app).get(`/api/traces/${traceId}/file`));
    expect(downloadRes.status).toBe(200);
    expect(
      Buffer.isBuffer(downloadRes.body)
        ? downloadRes.body.toString('utf-8')
        : downloadRes.text,
    ).toBe('trace-content');

    expect(readAuditActions()).toEqual(expect.arrayContaining([
      'trace.uploaded',
      'trace.read',
    ]));

    const otherWorkspaceRes = await ssoHeaders(
      request(app).get(`/api/traces/${traceId}`),
      'workspace-b',
    );
    expect(otherWorkspaceRes.status).toBe(404);
    expect(otherWorkspaceRes.body).toEqual({
      error: 'Trace not found',
      id: traceId,
    });

    const missingTraceRes = await ssoHeaders(request(app).get('/api/traces/missing-trace-id'));
    expect(missingTraceRes.status).toBe(404);
    expect(missingTraceRes.body).toEqual({
      error: 'Trace not found',
      id: 'missing-trace-id',
    });

    const otherWorkspaceFileRes = await ssoHeaders(
      request(app).get(`/api/traces/${traceId}/file`),
      'workspace-b',
    );
    expect(otherWorkspaceFileRes.status).toBe(404);
    expect(otherWorkspaceFileRes.body).toEqual({
      error: 'Trace file not found',
      id: traceId,
    });

    const missingFileRes = await ssoHeaders(request(app).get('/api/traces/missing-trace-id/file'));
    expect(missingFileRes.status).toBe(404);
    expect(missingFileRes.body).toEqual({
      error: 'Trace file not found',
      id: 'missing-trace-id',
    });
  });

  it('downloads a stored trace whose data directory sits below a dot-directory', async () => {
    // The Linux portable data root is ~/.local/share/smartperfetto; a rootless
    // sendFile applied its dotfile rule to every parent segment and answered 404.
    const dotDataDir = path.join(tmpDir, '.local', 'share', 'data');
    process.env[ENTERPRISE_DATA_DIR_ENV] = dotDataDir;
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'fixture.trace');
    await fs.writeFile(sourceTracePath, 'dot-dir-trace');

    const uploadRes = await ssoHeaders(
      request(app).post('/api/traces/upload').attach('file', sourceTracePath),
    );
    expect(uploadRes.status).toBe(200);
    const traceId = uploadRes.body.trace.id as string;
    await expect(fs.access(
      path.join(dotDataDir, 'tenant-a', 'workspace-a', 'traces', `${traceId}.trace`),
    )).resolves.toBeUndefined();

    const downloadRes = await ssoHeaders(request(app).get(`/api/traces/${traceId}/file`));
    expect(downloadRes.status).toBe(200);
    expect(
      Buffer.isBuffer(downloadRes.body)
        ? downloadRes.body.toString('utf-8')
        : downloadRes.text,
    ).toBe('dot-dir-trace');
  });

  it('preserves UTF-8 upload names and repairs legacy mojibake in trace catalog responses', async () => {
    const app = await makeApp();
    const filename = '直播跳转卡顿 修改后.perfetto';
    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', Buffer.from('trace-content'), filename),
    );

    expect(uploadRes.status).toBe(200);
    expect(uploadRes.body.trace.filename).toBe(filename);
    const traceId = uploadRes.body.trace.id as string;
    expect(fakeTraceProcessorService.initializeUploadWithId).toHaveBeenCalledWith(
      traceId,
      filename,
      'trace-content'.length,
      expect.any(String),
      expect.objectContaining({kind: 'managed_trace_input'}),
    );
    expect(JSON.parse(readTraceAsset(traceId)!.metadata_json)).toEqual(
      expect.objectContaining({filename}),
    );

    const legacyFilename = Buffer.from('对比基准.perfetto', 'utf8').toString('latin1');
    await writeTraceMetadata({
      id: 'legacy-mojibake-trace',
      filename: legacyFilename,
      size: 24,
      uploadedAt: new Date().toISOString(),
      status: 'ready',
      path: path.join(
        dataDir,
        'tenant-a',
        'workspace-a',
        'traces',
        'legacy-mojibake-trace.trace',
      ),
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      userId: 'user-a',
    });
    await writeTraceMetadata({
      id: 'latin1-trace',
      filename: 'café.perfetto',
      size: 24,
      uploadedAt: new Date().toISOString(),
      status: 'ready',
      path: path.join(
        dataDir,
        'tenant-a',
        'workspace-a',
        'traces',
        'latin1-trace.trace',
      ),
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      userId: 'user-a',
    });

    const listRes = await ssoHeaders(request(app).get('/api/traces'));
    expect(listRes.status).toBe(200);
    expect(listRes.body.traces).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'legacy-mojibake-trace',
        filename: '对比基准.perfetto',
      }),
      expect.objectContaining({
        id: 'latin1-trace',
        filename: 'café.perfetto',
      }),
      expect.objectContaining({id: traceId, filename}),
    ]));
  });

  it('keeps one frontend holder for a client without a window id across trace requests', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'windowless.trace');
    await fs.writeFile(sourceTracePath, 'windowless');
    fakeTraceProcessorService.getTraceWithPort.mockImplementation((traceId: unknown) => ({
      id: String(traceId),
      filename: 'windowless.trace',
      size: 'windowless'.length,
      uploadTime: new Date(),
      status: 'ready',
      port: 9555,
    }));

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );
    expect(uploadRes.status).toBe(200);
    const traceId = uploadRes.body.trace.id as string;
    // Each request has its own request id, and the session id differs too.
    for (const sessionId of ['pane-a', 'pane-b']) {
      const res = await ssoHeaders(request(app).get(`/api/traces/${traceId}?sessionId=${sessionId}`));
      expect(res.status).toBe(200);
      expect(res.body.trace.leaseId).toBe(uploadRes.body.trace.leaseId);
    }

    expect(readTraceProcessorLeases(traceId)).toEqual([
      expect.objectContaining({
        holder_type: 'frontend_http_rpc',
        holder_ref: frontendHolderRef({userId: 'user-a'}),
      }),
    ]);
  });

  it('reports trace_processor startup failures without creating a frontend lease', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'tp-failure.trace');
    await fs.writeFile(sourceTracePath, 'tp-failure');
    const tpError = 'trace_processor_shell not found at: /missing/trace_processor_shell';
    fakeTraceProcessorService.completeUpload.mockImplementationOnce(async () => {
      throw new Error(tpError);
    });
    fakeTraceProcessorService.getTraceWithPort.mockImplementationOnce((traceId: unknown) => ({
      id: String(traceId),
      filename: 'tp-failure.trace',
      size: 'tp-failure'.length,
      filePath: path.join(dataDir, 'tenant-a', 'workspace-a', 'traces', `${String(traceId)}.trace`),
      uploadTime: new Date(),
      status: 'error',
      error: tpError,
    }));

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );

    expect(uploadRes.status).toBe(200);
    // The processor's own error (here a server path) stays in the log.
    expect(uploadRes.body).toEqual(expect.objectContaining({
      success: false,
      error: 'Trace uploaded, but trace_processor_shell could not load the trace',
    }));
    expect(uploadRes.text).not.toContain('/missing/trace_processor_shell');
    // The failed upload still names the stored trace, by id and not by its server path.
    expect(uploadRes.body.trace).toEqual(expect.objectContaining({filename: 'tp-failure.trace', status: 'error'}));
    expect(uploadRes.body.trace).not.toHaveProperty('filePath');
    expect(uploadRes.text).not.toContain(dataDir);
    const traceId = uploadRes.body.trace.id as string;
    expect(readTraceAsset(traceId)).toEqual(expect.objectContaining({
      id: traceId,
      status: 'ready',
    }));
    expect(readTraceProcessorLeases(traceId)).toEqual([]);
  });

  it('does not log a trace as loaded when trace_processor reports an error status', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'tp-status-error.trace');
    await fs.writeFile(sourceTracePath, 'tp-status-error');
    const tpError = 'trace_processor_shell not found at: /missing/trace_processor_shell';
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    fakeTraceProcessorService.completeUpload.mockImplementationOnce(async () => undefined);
    fakeTraceProcessorService.getTraceWithPort.mockImplementationOnce((traceId: unknown) => ({
      id: String(traceId),
      filename: 'tp-status-error.trace',
      size: 'tp-status-error'.length,
      uploadTime: new Date(),
      status: 'error',
      error: tpError,
    }));

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );

    expect(uploadRes.status).toBe(200);
    // The processor's own error (here a server path) stays in the log.
    expect(uploadRes.body).toEqual(expect.objectContaining({
      success: false,
      error: 'Trace uploaded, but trace_processor_shell could not load the trace',
    }));
    expect(uploadRes.text).not.toContain('/missing/trace_processor_shell');
    expect(logSpy.mock.calls.some(call => String(call[0]).includes('[TraceProcessor] Loaded trace'))).toBe(false);
    expect(readTraceProcessorLeases(uploadRes.body.trace.id)).toEqual([]);
  });

  it('keeps simultaneous user uploads scoped while concurrent cleanup is blocked by active holders', async () => {
    const app = await makeApp();

    const [uploadA, uploadB] = await Promise.all([
      scopedSsoHeaders(
        request(app)
          .post('/api/traces/upload')
          .attach('file', Buffer.from('trace-a'), 'same-name.trace'),
        { userId: 'user-a', workspaceId: 'workspace-a' },
      ),
      scopedSsoHeaders(
        request(app)
          .post('/api/traces/upload')
          .attach('file', Buffer.from('trace-b'), 'same-name.trace'),
        { userId: 'user-b', workspaceId: 'workspace-b' },
      ),
    ]);

    expect(uploadA.status).toBe(200);
    expect(uploadB.status).toBe(200);
    const traceA = uploadA.body.trace.id as string;
    const traceB = uploadB.body.trace.id as string;
    expect(traceA).not.toBe(traceB);

    await expect(fs.readFile(
      path.join(dataDir, 'tenant-a', 'workspace-a', 'traces', `${traceA}.trace`),
      'utf-8',
    )).resolves.toBe('trace-a');
    await expect(fs.readFile(
      path.join(dataDir, 'tenant-a', 'workspace-b', 'traces', `${traceB}.trace`),
      'utf-8',
    )).resolves.toBe('trace-b');

    const [listA, listB, cleanupA] = await Promise.all([
      scopedSsoHeaders(request(app).get('/api/traces'), { userId: 'user-a', workspaceId: 'workspace-a' }),
      scopedSsoHeaders(request(app).get('/api/traces'), { userId: 'user-b', workspaceId: 'workspace-b' }),
      adminHeaders(request(app).post('/api/traces/cleanup'), 'workspace-a'),
    ]);

    expect(listA.status).toBe(200);
    expect(listA.body.traces.map((trace: any) => trace.id)).toEqual([traceA]);
    expect(listB.status).toBe(200);
    expect(listB.body.traces.map((trace: any) => trace.id)).toEqual([traceB]);
    expect(cleanupA.status).toBe(409);
    expect(cleanupA.body.blockedLeases).toEqual([
      expect.objectContaining({
        traceId: traceA,
        holderCount: 1,
        holderTypes: ['frontend_http_rpc'],
      }),
    ]);
    expect(fakeTraceProcessorService.cleanupProcessorsForTraces).not.toHaveBeenCalled();
  });

  it('rejects uploads that exceed workspace trace quota before metadata is committed', async () => {
    const app = await makeApp();
    writeWorkspacePolicies({
      quotaPolicy: {
        maxTraceBytes: 4,
      },
    });

    const res = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', Buffer.from('12345'), 'too-large.trace'),
    );

    expect(res.status).toBe(413);
    expect(res.body).toEqual(expect.objectContaining({
      success: false,
      code: 'TRACE_SIZE_QUOTA_EXCEEDED',
      status: 'quota_exceeded',
    }));
    expect(readCount('trace_assets')).toBe(0);
    expect(fakeTraceProcessorService.initializeUploadWithId).not.toHaveBeenCalled();
  });

  it('rejects uploads after tenant tombstone before metadata is committed', async () => {
    const app = await makeApp();
    writeTenantTombstone();

    const res = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', Buffer.from('trace'), 'tombstoned.trace'),
    );

    expect(res.status).toBe(423);
    expect(res.body).toEqual(expect.objectContaining({
      success: false,
      code: 'TENANT_TOMBSTONED',
      status: 'tombstoned',
    }));
    expect(readCount('trace_assets')).toBe(0);
    expect(fakeTraceProcessorService.initializeUploadWithId).not.toHaveBeenCalled();
  });

  it('applies workspace trace retention policy to uploaded trace metadata', async () => {
    const app = await makeApp();
    writeWorkspacePolicies({
      retentionPolicy: {
        traceRetentionDays: 3,
      },
    });
    const beforeUpload = Date.now();

    const res = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', Buffer.from('trace-with-retention'), 'retained.trace'),
    );

    expect(res.status).toBe(200);
    const row = readTraceAsset(res.body.trace.id);
    expect(row?.expires_at).toBeGreaterThanOrEqual(beforeUpload + 3 * 24 * 60 * 60 * 1000);
    expect(row?.expires_at).toBeLessThanOrEqual(Date.now() + 3 * 24 * 60 * 60 * 1000);
  });

  it('records observed processor RSS on the frontend lease and exposes RAM budget stats', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'rss.trace');
    await fs.writeFile(sourceTracePath, 'rss-trace-content');
    let currentTraceId: string | null = null;

    fakeTraceProcessorService.getTraceWithPort.mockImplementation((...args: unknown[]) => {
      const traceId = String(args[0]);
      currentTraceId = traceId;
      return {
        id: traceId,
        filename: 'rss.trace',
        size: 'rss-trace-content'.length,
        uploadTime: new Date('2026-05-08T00:00:00.000Z'),
        status: 'ready',
        port: 9123,
        processor: { status: 'ready' },
      };
    });
    fakeTraceProcessorService.getAllTraces.mockImplementation(() => currentTraceId ? [{
      id: currentTraceId,
      filename: 'rss.trace',
      size: 'rss-trace-content'.length,
      uploadTime: new Date('2026-05-08T00:00:00.000Z'),
      status: 'ready',
    }] : []);
    jest.spyOn(TraceProcessorFactory, 'getStats').mockImplementation(() => ({
      count: currentTraceId ? 1 : 0,
      traceIds: currentTraceId ? [currentTraceId] : [],
      processorKeys: currentTraceId ? [currentTraceId] : [],
      processors: currentTraceId ? [{
        kind: 'owned_process',
        processorId: 'processor-a',
        traceId: currentTraceId,
        status: 'ready',
        activeQueries: 0,
        httpPort: 9123,
        pid: 123,
        rssBytes: 64 * 1024 * 1024,
        startupRssBytes: 48 * 1024 * 1024,
        peakRssBytes: 80 * 1024 * 1024,
        lastRssSampleAt: 1_777_777_777_000,
        rssSampleSource: 'ps',
        sqlWorker: {
          running: true,
          queuedP0: 1,
          queuedP1: 2,
          queuedP2: 3,
          usesWorkerThread: true,
        },
      }] : [],
      ramBudget: {
        enabled: true,
        totalMemoryBytes: 8 * 1024 * 1024 * 1024,
        nodeRssBytes: 128 * 1024 * 1024,
        osSafetyReserveBytes: 1024 * 1024 * 1024,
        uploadReserveBytes: 0,
        machineFactor: 0.60,
        budgetBytes: 2 * 1024 * 1024 * 1024,
        observedProcessorRssBytes: 64 * 1024 * 1024,
        availableForNewLeaseBytes: 1984 * 1024 * 1024,
        activeProcessorCount: currentTraceId ? 1 : 0,
        unknownRssProcessorCount: 0,
        estimateMultiplier: 1.5,
        minEstimateBytes: 128 * 1024 * 1024,
      },
    }));

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );

    expect(uploadRes.status).toBe(200);
    const traceId = uploadRes.body.trace.id as string;
    expect(readTraceProcessorLeases(traceId)).toEqual([
      expect.objectContaining({
        state: 'active',
        rss_bytes: 64 * 1024 * 1024,
        holder_type: 'frontend_http_rpc',
      }),
    ]);

    const statsRes = await ssoHeaders(request(app).get('/api/traces/stats'));

    expect(statsRes.status).toBe(200);
    expect(statsRes.body.stats.ramBudget).toEqual(expect.objectContaining({
      enabled: true,
      observedProcessorRssBytes: 64 * 1024 * 1024,
    }));
    expect(statsRes.body.stats.processors).toEqual(expect.objectContaining({
      count: 1,
      queueLength: 6,
      traceIds: [traceId],
    }));
    expect(statsRes.body.stats.leases).toEqual(expect.objectContaining({
      count: 1,
      activeCount: 1,
      crashCount: 0,
      holderCount: 1,
    }));
    expect(statsRes.body.stats.leases.items[0]).toEqual(expect.objectContaining({
      traceId,
      mode: 'shared',
      rssBytes: 64 * 1024 * 1024,
      queueLength: 6,
      holderCount: 1,
    }));
  });

  it('reports isolated report-generation lease queue length separately from the frontend shared queue', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'report-queue.trace');
    await fs.writeFile(sourceTracePath, 'report-queue-content');
    let currentTraceId: string | null = null;
    let reportLeaseId: string | null = null;

    fakeTraceProcessorService.getTraceWithPort.mockImplementation((...args: unknown[]) => {
      const traceId = String(args[0]);
      currentTraceId = traceId;
      return {
        id: traceId,
        filename: 'report-queue.trace',
        size: 'report-queue-content'.length,
        uploadTime: new Date('2026-05-08T00:00:00.000Z'),
        status: 'ready',
        port: 9124,
        processor: { status: 'ready' },
      };
    });
    fakeTraceProcessorService.getAllTraces.mockImplementation(() => currentTraceId ? [{
      id: currentTraceId,
      filename: 'report-queue.trace',
      size: 'report-queue-content'.length,
      uploadTime: new Date('2026-05-08T00:00:00.000Z'),
      status: 'ready',
    }] : []);
    jest.spyOn(TraceProcessorFactory, 'getStats').mockImplementation(() => ({
      count: currentTraceId ? (reportLeaseId ? 2 : 1) : 0,
      traceIds: currentTraceId ? [currentTraceId] : [],
      processorKeys: currentTraceId
        ? [
          currentTraceId,
          ...(reportLeaseId ? [`${currentTraceId}:lease:${reportLeaseId}`] : []),
        ]
        : [],
      processors: currentTraceId ? [
        {
          kind: 'owned_process',
          processorId: 'shared-processor',
          traceId: currentTraceId,
          status: 'ready',
          activeQueries: 0,
          httpPort: 9124,
          leaseMode: 'shared',
          rssBytes: 32 * 1024 * 1024,
          rssSampleSource: 'ps' as const,
          sqlWorker: {
            running: true,
            queuedP0: 1,
            queuedP1: 0,
            queuedP2: 0,
            usesWorkerThread: true,
          },
        },
        ...(reportLeaseId ? [{
          kind: 'owned_process' as const,
          processorId: 'report-processor',
          traceId: currentTraceId,
          status: 'ready' as const,
          activeQueries: 0,
          httpPort: 9125,
          leaseId: reportLeaseId,
          leaseMode: 'isolated',
          rssBytes: 96 * 1024 * 1024,
          rssSampleSource: 'ps' as const,
          sqlWorker: {
            running: true,
            queuedP0: 0,
            queuedP1: 0,
            queuedP2: 7,
            usesWorkerThread: true,
          },
        }] : []),
      ] : [],
      ramBudget: {
        enabled: true,
        totalMemoryBytes: 8 * 1024 * 1024 * 1024,
        nodeRssBytes: 128 * 1024 * 1024,
        osSafetyReserveBytes: 1024 * 1024 * 1024,
        uploadReserveBytes: 0,
        machineFactor: 0.60,
        budgetBytes: 2 * 1024 * 1024 * 1024,
        observedProcessorRssBytes: reportLeaseId ? 128 * 1024 * 1024 : 32 * 1024 * 1024,
        availableForNewLeaseBytes: 1900 * 1024 * 1024,
        activeProcessorCount: currentTraceId ? (reportLeaseId ? 2 : 1) : 0,
        unknownRssProcessorCount: 0,
        estimateMultiplier: 1.5,
        minEstimateBytes: 128 * 1024 * 1024,
      },
    }));

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );

    expect(uploadRes.status).toBe(200);
    const traceId = uploadRes.body.trace.id as string;
    const scope = {
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      userId: 'user-a',
    };
    const store = getTraceProcessorLeaseStore();
    const reportLease = store.acquireHolder(scope, traceId, {
      holderType: 'report_generation',
      holderRef: 'report-queue-a',
      reportId: 'report-queue-a',
    }, { mode: 'isolated' });
    reportLeaseId = reportLease.id;
    store.markStarting(scope, reportLease.id);
    store.markReady(scope, reportLease.id);

    const statsRes = await ssoHeaders(request(app).get('/api/traces/stats'));

    expect(statsRes.status).toBe(200);
    expect(statsRes.body.stats.processors.queueLength).toBe(8);
    expect(fakeTraceProcessorService.exposeNativePort.mock.calls.map(call => call[0]))
      .toEqual(expect.arrayContaining(statsRes.body.stats.processors.items.map((processor: any) => processor.httpPort)));
    const leaseItems = statsRes.body.stats.leases.items as Array<{
      id: string;
      mode: string;
      queueLength: number;
      holders: Array<{ holderType: string }>;
    }>;
    const frontendLease = leaseItems.find(item => item.mode === 'shared');
    const reportLeaseItem = leaseItems.find(item => item.id === reportLeaseId);
    expect(frontendLease).toEqual(expect.objectContaining({
      mode: 'shared',
      queueLength: 1,
    }));
    expect(frontendLease?.holders).toEqual([
      expect.objectContaining({ holderType: 'frontend_http_rpc' }),
    ]);
    expect(reportLeaseItem).toEqual(expect.objectContaining({
      mode: 'isolated',
      queueLength: 7,
    }));
    expect(reportLeaseItem?.holders).toEqual([
      expect.objectContaining({ holderType: 'report_generation' }),
    ]);
  });

  it('streams URL uploads into scoped trace storage without buffering the response body', async () => {
    const app = await makeApp();
    const traceBytes = 'url-trace-content';
    const fetchSpy = jest.fn(async (url: URL, _timeoutMs: number) => ({
      status: 200,
      statusText: 'OK',
      headers: {get: (name: string) => name.toLowerCase() === 'content-length'
        ? String(Buffer.byteLength(traceBytes))
        : null},
      body: Readable.from([traceBytes]) as any,
      finalUrl: url,
    }));
    setPublicHttpDownloadForTests(fetchSpy);

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload-url')
        .send({ url: 'https://example.test/traces/url-stream.trace' }),
    );

    expect(uploadRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledWith(
      new URL('https://example.test/traces/url-stream.trace'),
      300000,
    );

    const traceId = uploadRes.body.trace.id as string;
    const expectedTracePath = path.join(dataDir, 'tenant-a', 'workspace-a', 'traces', `${traceId}.trace`);
    await expect(fs.readFile(expectedTracePath, 'utf-8')).resolves.toBe(traceBytes);
    const traceDirFiles = await fs.readdir(path.dirname(expectedTracePath));
    expect(traceDirFiles).toEqual([`${traceId}.trace`]);

    expect(fakeTraceProcessorService.initializeUploadWithId).toHaveBeenCalledWith(
      traceId,
      'url-stream.trace',
      Buffer.byteLength(traceBytes),
      expectedTracePath,
      expect.objectContaining({kind: 'managed_trace_input'}),
    );
    expect(JSON.stringify(uploadRes.body)).not.toContain('managed_trace_input');
  });

  it('blocks enterprise cleanup when scoped trace processor leases still have active holders and audits the attempt', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'active-cleanup.trace');
    await fs.writeFile(sourceTracePath, 'active-cleanup');

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );
    expect(uploadRes.status).toBe(200);
    const traceId = uploadRes.body.trace.id as string;

    const cleanupRes = await adminHeaders(request(app).post('/api/traces/cleanup'));

    expect(cleanupRes.status).toBe(409);
    expect(cleanupRes.body).toEqual(expect.objectContaining({
      success: false,
      error: 'Trace cleanup blocked by active trace processor leases',
    }));
    expect(cleanupRes.body.blockedLeases).toEqual([
      expect.objectContaining({
        traceId,
        holderCount: 1,
        holderTypes: ['frontend_http_rpc'],
      }),
    ]);
    expect(fakeTraceProcessorService.cleanupProcessorsForTraces).not.toHaveBeenCalled();
    expect(readTraceProcessorLeaseRows(traceId)).toEqual([
      expect.objectContaining({
        state: 'active',
        holder_count: 1,
      }),
    ]);
    expect(readAuditActions()).toContain('trace_cleanup_blocked');
  });

  it('hides enterprise cleanup from non-admin analysts', async () => {
    const app = await makeApp();

    const cleanupRes = await ssoHeaders(request(app).post('/api/traces/cleanup'));

    expect(cleanupRes.status).toBe(404);
    expect(cleanupRes.body.success).toBe(false);
    expect(fakeTraceProcessorService.cleanupProcessorsForTraces).not.toHaveBeenCalled();
    expect(readAuditActions()).not.toContain('trace_cleanup_completed');
  });

  it('drains idle enterprise leases before scoped processor cleanup and records an audit event', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'idle-cleanup.trace');
    await fs.writeFile(sourceTracePath, 'idle-cleanup');

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );
    expect(uploadRes.status).toBe(200);
    const traceId = uploadRes.body.trace.id as string;
    const scope = {
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      userId: 'user-a',
    };
    const store = getTraceProcessorLeaseStore();
    const lease = store.listLeases(scope, { traceId })[0]!;
    for (const holder of lease.holders) {
      store.releaseHolder(scope, lease.id, holder.holderType, holder.holderRef);
    }

    fakeTraceProcessorService.cleanupProcessorsForTraces.mockImplementation((traceIds: unknown) => {
      expect(Array.from(traceIds as Iterable<string>)).toEqual([traceId]);
      return 1;
    });

    const cleanupRes = await adminHeaders(request(app).post('/api/traces/cleanup'));

    expect(cleanupRes.status).toBe(200);
    expect(cleanupRes.body).toEqual(expect.objectContaining({
      success: true,
      releasedLeaseIds: [lease.id],
      cleanedProcessors: 1,
      traceCount: 1,
    }));
    expect(fakeTraceProcessorService.cleanupProcessorsForTraces).toHaveBeenCalledTimes(1);
    expect(readTraceProcessorLeaseRows(traceId)).toEqual([
      expect.objectContaining({
        state: 'released',
        holder_count: 0,
      }),
    ]);
    expect(readAuditActions()).toContain('trace_cleanup_completed');
  });

  it('keeps another workspace running run and active lease intact during scoped delete and cleanup', async () => {
    const app = await makeApp();
    const sourceTraceA = path.join(tmpDir, 'delete-a.trace');
    const sourceTraceB = path.join(tmpDir, 'active-b.trace');
    await fs.writeFile(sourceTraceA, 'delete-a');
    await fs.writeFile(sourceTraceB, 'active-b');

    const [uploadA, uploadB] = await Promise.all([
      scopedSsoHeaders(
        request(app)
          .post('/api/traces/upload')
          .attach('file', sourceTraceA),
        { userId: 'user-a', workspaceId: 'workspace-a' },
      ),
      scopedSsoHeaders(
        request(app)
          .post('/api/traces/upload')
          .attach('file', sourceTraceB),
        { userId: 'user-b', workspaceId: 'workspace-b' },
      ),
    ]);
    expect(uploadA.status).toBe(200);
    expect(uploadB.status).toBe(200);
    const traceA = uploadA.body.trace.id as string;
    const traceB = uploadB.body.trace.id as string;
    const rowA = readTraceAsset(traceA);
    const rowB = readTraceAsset(traceB);
    expect(rowA?.workspace_id).toBe('workspace-a');
    expect(rowB?.workspace_id).toBe('workspace-b');

    const now = Date.now();
    const db = openEnterpriseDb(dbPath);
    try {
      db.prepare(`
        INSERT INTO analysis_sessions
          (id, tenant_id, workspace_id, trace_id, created_by, title, visibility, status, created_at, updated_at)
        VALUES ('session-b-running', 'tenant-a', 'workspace-b', ?, 'user-b', 'running b', 'private', 'running', ?, ?)
      `).run(traceB, now, now);
      db.prepare(`
        INSERT INTO analysis_runs
          (id, tenant_id, workspace_id, session_id, mode, status, question, started_at)
        VALUES ('run-b-running', 'tenant-a', 'workspace-b', 'session-b-running', 'full', 'running', 'keep b running', ?)
      `).run(now);
    } finally {
      db.close();
    }

    const leaseStore = getTraceProcessorLeaseStore();
    const scopeA = { tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a' };
    const leaseA = leaseStore.listLeases(scopeA, { traceId: traceA })[0]!;
    for (const holder of leaseA.holders) {
      leaseStore.releaseHolder(scopeA, leaseA.id, holder.holderType, holder.holderRef);
    }

    const deleteA = await scopedSsoHeaders(
      request(app).delete(`/api/traces/${traceA}`),
      { userId: 'user-a', workspaceId: 'workspace-a' },
    );
    expect(deleteA.status).toBe(200);
    expect(fakeTraceProcessorService.deleteTrace).toHaveBeenCalledWith(traceA);

    const cleanupA = await adminHeaders(request(app).post('/api/traces/cleanup'), 'workspace-a');
    expect(cleanupA.status).toBe(200);
    const cleanupCalls = fakeTraceProcessorService.cleanupProcessorsForTraces.mock.calls;
    const cleanupTraceSet = fakeTraceProcessorService.cleanupProcessorsForTraces
      .mock.calls[cleanupCalls.length - 1]?.[0] as Set<string>;
    expect(Array.from(cleanupTraceSet)).not.toContain(traceB);

    const verifyDb = openEnterpriseDb(dbPath);
    try {
      expect(verifyDb.prepare(`
        SELECT status
        FROM analysis_runs
        WHERE id = 'run-b-running'
      `).get()).toEqual({ status: 'running' });
    } finally {
      verifyDb.close();
    }
    expect(readTraceAsset(traceA)).toBeNull();
    expect(readTraceAsset(traceB)).not.toBeNull();
    expect(readTraceProcessorLeaseRows(traceB)).toEqual([
      expect.objectContaining({
        state: 'active',
        holder_count: 1,
      }),
    ]);
  });

  it('blocks enterprise trace delete while runs, active leases, or report holders still own the trace', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'active-delete.trace');
    await fs.writeFile(sourceTracePath, 'active-delete');

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );
    expect(uploadRes.status).toBe(200);
    const traceId = uploadRes.body.trace.id as string;
    const row = readTraceAsset(traceId);
    expect(row).not.toBeNull();

    const now = Date.now();
    const sessionId = 'session-active-delete';
    const runId = 'run-active-delete';
    const db = openEnterpriseDb(dbPath);
    try {
      db.prepare(`
        INSERT INTO analysis_sessions
          (id, tenant_id, workspace_id, trace_id, created_by, title, visibility, status, created_at, updated_at)
        VALUES (?, 'tenant-a', 'workspace-a', ?, 'user-a', 'active delete', 'private', 'running', ?, ?)
      `).run(sessionId, traceId, now, now);
      db.prepare(`
        INSERT INTO analysis_runs
          (id, tenant_id, workspace_id, session_id, mode, status, question, started_at)
        VALUES (?, 'tenant-a', 'workspace-a', ?, 'full', 'running', 'active delete', ?)
      `).run(runId, sessionId, now);
    } finally {
      db.close();
    }

    const scope = {
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      userId: 'user-a',
    };
    const store = getTraceProcessorLeaseStore();
    const lease = store.listLeases(scope, { traceId })[0]!;
    store.acquireHolderForLease(scope, lease.id, {
      holderType: 'report_generation',
      holderRef: 'report-active-delete',
      reportId: 'report-active-delete',
    });

    const deleteRes = await ssoHeaders(request(app).delete(`/api/traces/${traceId}`));

    expect(deleteRes.status).toBe(409);
    expect(deleteRes.body).toEqual(expect.objectContaining({
      success: false,
      error: 'Trace delete blocked by active analysis runs or trace processor leases',
      activeRuns: [
        expect.objectContaining({ runId, sessionId, status: 'running' }),
      ],
    }));
    expect(deleteRes.body.blockedLeases).toEqual([
      expect.objectContaining({
        traceId,
        state: 'draining',
        holderCount: 2,
        holderTypes: expect.arrayContaining(['frontend_http_rpc', 'report_generation']),
      }),
    ]);
    expect(fakeTraceProcessorService.deleteTrace).not.toHaveBeenCalled();
    await expect(fs.access(row!.local_path)).resolves.toBeUndefined();
    expect(readTraceAsset(traceId)).not.toBeNull();
    expect(readTraceProcessorLeaseRows(traceId)).toEqual([
      expect.objectContaining({
        state: 'draining',
        holder_count: 2,
      }),
    ]);
    expect(readAuditActions()).toContain('trace_delete_blocked');
  });

  it('deletes enterprise trace files and trace_assets metadata through the scoped owner path', async () => {
    const app = await makeApp();
    const sourceTracePath = path.join(tmpDir, 'delete-me.trace');
    await fs.writeFile(sourceTracePath, 'delete-me');

    const uploadRes = await ssoHeaders(
      request(app)
        .post('/api/traces/upload')
        .attach('file', sourceTracePath),
    );
    expect(uploadRes.status).toBe(200);
    const traceId = uploadRes.body.trace.id as string;
    const row = readTraceAsset(traceId);
    expect(row).not.toBeNull();
    const scope = {
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      userId: 'user-a',
    };
    const store = getTraceProcessorLeaseStore();
    const lease = store.listLeases(scope, { traceId })[0];
    for (const holder of lease.holders) {
      store.releaseHolder(scope, lease.id, holder.holderType, holder.holderRef);
    }

    const deleteRes = await ssoHeaders(request(app).delete(`/api/traces/${traceId}`));

    expect(deleteRes.status).toBe(200);
    expect(fakeTraceProcessorService.deleteTrace).toHaveBeenCalledWith(traceId);
    await expect(fs.access(row!.local_path)).rejects.toThrow();
    expect(readTraceAsset(traceId)).toBeNull();
    expect(readAuditActions()).toEqual(expect.arrayContaining([
      'trace.uploaded',
      'trace.deleted',
    ]));
  });
});
