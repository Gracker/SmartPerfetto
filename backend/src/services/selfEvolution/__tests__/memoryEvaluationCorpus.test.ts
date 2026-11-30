// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {memoryEvaluationStoreFingerprint, readAuthoritativeMemoryCatalog} from '../memoryEvaluationCorpus';
import * as noteInjector from '../../../agentv3/selfImprove/skillNotesInjector';
import type {PersistedSkillNote} from '../../../agentv3/selfImprove/skillNotesWriter';
import {withdrawMemory, withdrawMemoryScope, withMemoryConsumption} from '../../memory/memoryGovernance';
import {RunManifestStore} from '../runManifestStore';
import type {RunManifestV1} from '../../../types/selfEvolution';
import Database from '../../sqliteDatabase';
import {resolveEnterpriseDbPath} from '../../enterpriseDb';
import {createHash} from 'node:crypto';
import {enterpriseKnowledgeStoreEnabled} from '../../scopedKnowledgeStore';

jest.mock('../../scopedKnowledgeStore', () => ({enterpriseKnowledgeStoreEnabled: jest.fn(() => false),
  resolveKnowledgeScope: (scope: unknown) => scope ?? {tenantId: 'tenant', workspaceId: 'workspace'}}));
let originalEnterprisePath: string | undefined;
beforeEach(() => {
  originalEnterprisePath = process.env.SMARTPERFETTO_ENTERPRISE_DB_PATH;
  delete process.env.SMARTPERFETTO_ENTERPRISE_DB_PATH;
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.mocked(enterpriseKnowledgeStoreEnabled).mockReturnValue(false);
  if (originalEnterprisePath === undefined) delete process.env.SMARTPERFETTO_ENTERPRISE_DB_PATH;
  else process.env.SMARTPERFETTO_ENTERPRISE_DB_PATH = originalEnterprisePath;
});

it('detects changes to live memory, SQL fixes and notes without creating missing stores', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-corpus-'));
  const keys = ['SMARTPERFETTO_BACKEND_LOG_DIR', 'SMARTPERFETTO_BACKEND_DATA_DIR'] as const;
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.SMARTPERFETTO_BACKEND_LOG_DIR = path.join(dir, 'logs');
  process.env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(dir, 'data');
  const scope = {tenantId: 'tenant', workspaceId: 'workspace'};
  jest.spyOn(noteInjector, 'curatedSkillNotesDir').mockReturnValue(path.join(dir, 'logs', 'curated'));
  try {
    const empty = memoryEvaluationStoreFingerprint(scope);
    expect(fs.readdirSync(dir)).toEqual([]);
    for (const relative of ['analysis_patterns.json', 'sql_learning/tenant/workspace/error_fix_pairs.json', 'curated/test.notes.json']) {
      const file = path.join(dir, 'logs', relative);
      fs.mkdirSync(path.dirname(file), {recursive: true});
      const before = memoryEvaluationStoreFingerprint(scope);
      fs.writeFileSync(file, '[]');
      expect(memoryEvaluationStoreFingerprint(scope)).not.toBe(before);
      const created = memoryEvaluationStoreFingerprint(scope);
      fs.writeFileSync(file, '[{"changed":true}]');
      expect(memoryEvaluationStoreFingerprint(scope)).not.toBe(created);
    }
    expect(memoryEvaluationStoreFingerprint(scope)).not.toBe(empty);
  } finally {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

it('uses the runtime loader proof for curated notes after learning withdrawal, while honoring explicit ID withdrawal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-curated-catalog-'));
  const keys = ['SMARTPERFETTO_BACKEND_LOG_DIR', 'SMARTPERFETTO_BACKEND_DATA_DIR'] as const;
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.SMARTPERFETTO_BACKEND_LOG_DIR = path.join(dir, 'logs');
  process.env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(dir, 'data');
  const scope = {tenantId: 'tenant', workspaceId: 'workspace'};
  const curatedDir = path.join(dir, 'curated');
  jest.spyOn(noteInjector, 'curatedSkillNotesDir').mockReturnValue(curatedDir);
  const runtimeDir = path.join(dir, 'logs', 'skill_notes');
  const note: PersistedSkillNote = {id: 'product-note', failureCategory: 'unknown', evidenceSummary: 'Use SQL evidence',
    candidateKeywords: [], candidateConstraints: '', candidateCriticalTools: [], createdAt: 1, cooldownUntil: 0, byteSize: 16};
  const file = (notes: PersistedSkillNote[]) => JSON.stringify({schemaVersion: 1, skillId: 'test', notes, lastUpdated: 1, totalBytes: 16});
  fs.mkdirSync(curatedDir, {recursive: true});
  fs.mkdirSync(runtimeDir, {recursive: true});
  fs.writeFileSync(path.join(curatedDir, 'test.notes.json'), file([note]));
  fs.writeFileSync(path.join(runtimeDir, 'test.notes.json'), file([{...note, id: 'runtime-note', ...{source: 'curated'}}]));
  const load = noteInjector.loadSkillNotesFromSources;
  const loader = jest.spyOn(noteInjector, 'loadSkillNotesFromSources').mockImplementation(skillId => load(skillId, {curatedDir, runtimeDir}));
  try {
    expect(readAuthoritativeMemoryCatalog(scope, ['skillNotes'], 1000).map(source => source.ref.id)).toEqual([note.id]);
    const initialFingerprint = memoryEvaluationStoreFingerprint(scope);
    fs.writeFileSync(path.join(runtimeDir, 'test.notes.json'), '{quarantined and unreadable');
    const quarantinedFileRead = jest.spyOn(fs, 'readFileSync');
    const quarantinedDirectoryRead = jest.spyOn(fs, 'readdirSync');
    expect(memoryEvaluationStoreFingerprint(scope)).toBe(initialFingerprint);
    expect(readAuthoritativeMemoryCatalog(scope, ['skillNotes'], 1000).map(source => source.ref.id)).toEqual([note.id]);
    expect(quarantinedFileRead.mock.calls.some(([file]) => String(file).startsWith(runtimeDir))).toBe(false);
    expect(quarantinedDirectoryRead.mock.calls.some(([dir]) => String(dir) === runtimeDir)).toBe(false);
    quarantinedFileRead.mockRestore();
    quarantinedDirectoryRead.mockRestore();
    withdrawMemoryScope(scope, 'operator', 'reset-learning');
    const catalog = readAuthoritativeMemoryCatalog(scope, ['skillNotes'], 1000);
    expect(catalog).toEqual([expect.objectContaining({origin: 'curated', ref: expect.objectContaining({id: note.id})})]);
    const loaded = load('test', {curatedDir, runtimeDir});
    withMemoryConsumption(scope, () => {
      expect(new noteInjector.SkillNotesBudget({mode: 'full'}).tryConsume('test', loaded)).not.toBeNull();
      expect(loaded.some(item => item.id === 'runtime-note')).toBe(false);
    });
    loader.mockReturnValue(JSON.parse(JSON.stringify(loaded.slice(0, 1))));
    expect(readAuthoritativeMemoryCatalog(scope, ['skillNotes'], 1000)).toEqual([]);
    loader.mockImplementation(skillId => load(skillId, {curatedDir, runtimeDir}));
    withdrawMemory({kind: 'skill_note', id: note.id, actor: 'operator'}, scope);
    expect(readAuthoritativeMemoryCatalog(scope, ['skillNotes'], 1000)).toEqual([]);
    withMemoryConsumption(scope, () => {
      expect(new noteInjector.SkillNotesBudget({mode: 'full'}).tryConsume('test', load('test', {curatedDir, runtimeDir}))).toBeNull();
    });
  } finally {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

it('derives refs and holdout-relevant lineage from actual admitted rows, never caller labels', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-catalog-'));
  const previous = process.env.SMARTPERFETTO_BACKEND_LOG_DIR;
  process.env.SMARTPERFETTO_BACKEND_LOG_DIR = dir;
  const scope = {tenantId: 'tenant', workspaceId: 'workspace'};
  const entry = {id: 'stored-pattern', sceneType: 'scrolling', traceFeatures: ['scene:scrolling'],
    keyInsights: ['stored'], confidence: 0.8, matchCount: 0, createdAt: 1000,
    learningAdmission: {version: 1, basis: 'public_run', runId: 'source-run', admittedAt: 1000},
    provenance: {sourceTenantId: scope.tenantId, sourceWorkspaceId: scope.workspaceId,
      sourceRunId: 'source-run', traceContentHash: 'f'.repeat(64)}};
  try {
    fs.writeFileSync(path.join(dir, 'analysis_patterns.json'), JSON.stringify([entry]));
    const catalog = readAuthoritativeMemoryCatalog(scope, ['patterns'], 1000);
    expect(catalog).toEqual([expect.objectContaining({origin: 'public_run',
      sourceRunIds: ['source-run'], sourceTraceHashes: ['f'.repeat(64)],
      ref: expect.objectContaining({category: 'patterns', id: 'stored-pattern'})})]);
    const unknown = {...entry, provenance: {...entry.provenance, traceContentHash: undefined}};
    fs.writeFileSync(path.join(dir, 'analysis_patterns.json'), JSON.stringify([unknown]));
    expect(() => readAuthoritativeMemoryCatalog(scope, ['patterns'], 1000)).toThrow('source_lineage_not_available');
  } finally {
    if (previous === undefined) delete process.env.SMARTPERFETTO_BACKEND_LOG_DIR;
    else process.env.SMARTPERFETTO_BACKEND_LOG_DIR = previous;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

describe('sealed run manifest source trace identity', () => {
  const scope = {tenantId: 'tenant', workspaceId: 'workspace'};
  const hash = 'a'.repeat(64);
  let dir: string;
  let original: Record<string, string | undefined>;
  const keys = ['SMARTPERFETTO_BACKEND_LOG_DIR', 'SMARTPERFETTO_BACKEND_DATA_DIR'] as const;
  const entry = {id: 'stored-pattern', sceneType: 'scrolling', traceFeatures: ['scene:scrolling'],
    keyInsights: ['stored'], confidence: 0.8, matchCount: 0, createdAt: 1000,
    learningAdmission: {version: 1, basis: 'public_run', runId: 'source-run', admittedAt: 1000},
    provenance: {sourceTenantId: scope.tenantId, sourceWorkspaceId: scope.workspaceId, sourceRunId: 'source-run'}};

  function sourceManifest(): RunManifestV1 {
    return {schemaVersion: 1, runManifestId: 'source-manifest', runId: 'source-run', sessionId: 'source-session', sealedAt: 900,
      scope, sceneType: 'scrolling', promptTemplateHashes: [], skills: [], skillRegistryFingerprint: 'registry',
      evolutionOverlayGeneration: 'builtin:registry', sqlStatementCount: 1, sqlErrorCount: 0, runtime: 'openai-agents-sdk',
      providerId: null, outputLanguage: 'en', toolAllowlistHash: 'tools', featureFlagSnapshot: {}, analysisMode: 'full',
      resolvedMode: 'full', capabilityFlags: [], injections: {patterns: [], skillNotes: [], cases: [], phaseHints: [], knowledgeDocs: []},
      turns: 1, wallclockMs: 10, capabilityManifest: {schemaVersion: 'capability_manifest_attribution@1',
        resolution: {status: 'ready', manifestId: 'capability', contentHash: 'b'.repeat(64), manifestSchemaVersion: 'capability_manifest@1',
          traceFingerprintSha256: hash, traceProcessor: {source: 'bundled', gitRevision: 'revision'}},
        probeCache: {hits: 0, misses: 1, bypasses: 0}}};
  }

  function persist(value = sourceManifest()): void {
    const store = new RunManifestStore({persistence: {persistence: 'available', configured: true, writable: true,
      outsidePackage: true, externalMount: true, dataRoot: dir, packageRoot: '/app', checkedAt: 1}});
    try {store.append(scope, value);} finally {store.close();}
  }

  function writePattern(provenance = entry.provenance): void {
    fs.writeFileSync(path.join(dir, 'logs', 'analysis_patterns.json'), JSON.stringify([{...entry, provenance}]));
  }

  function enterpriseTrace(sha256: string | null, sessionId = 'source-session'): void {
    const databasePath = resolveEnterpriseDbPath();
    fs.mkdirSync(path.dirname(databasePath), {recursive: true});
    const database = new Database(databasePath);
    try {
      database.pragma('journal_mode = WAL');
      database.exec(`CREATE TABLE analysis_runs (id TEXT, tenant_id TEXT, workspace_id TEXT, session_id TEXT);
        CREATE TABLE analysis_sessions (id TEXT, tenant_id TEXT, workspace_id TEXT, trace_id TEXT);
        CREATE TABLE trace_assets (id TEXT, tenant_id TEXT, workspace_id TEXT, sha256 TEXT);`);
      database.prepare('INSERT INTO analysis_runs VALUES (?, ?, ?, ?)').run('source-run', scope.tenantId, scope.workspaceId, sessionId);
      database.prepare('INSERT INTO analysis_sessions VALUES (?, ?, ?, ?)').run(sessionId, scope.tenantId, scope.workspaceId, 'trace');
      database.prepare('INSERT INTO trace_assets VALUES (?, ?, ?, ?)').run('trace', scope.tenantId, scope.workspaceId, sha256);
    } finally {database.close();}
  }

  function sourceDatabaseSnapshot() {
    const directory = path.dirname(resolveEnterpriseDbPath());
    return fs.readdirSync(directory).sort().map(file => {
      const full = path.join(directory, file);
      return {file, hash: createHash('sha256').update(fs.readFileSync(full)).digest('hex'), mtime: fs.statSync(full).mtimeMs};
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-source-manifest-'));
    original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    process.env.SMARTPERFETTO_BACKEND_LOG_DIR = path.join(dir, 'logs');
    process.env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(dir, 'data');
    fs.mkdirSync(path.join(dir, 'logs'));
    writePattern();
  });
  afterEach(() => {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    fs.rmSync(dir, {recursive: true, force: true});
  });

  it('uses actual ready sealed evidence when legacy provenance and trace_assets have no hash', () => {
    persist();
    enterpriseTrace(null);
    const before = sourceDatabaseSnapshot();
    expect(readAuthoritativeMemoryCatalog(scope, ['patterns'], 1000)[0].sourceTraceHashes).toEqual([hash]);
    expect(sourceDatabaseSnapshot()).toEqual(before);
  });

  it('keeps one identity when all existing proofs agree', () => {
    persist();
    writePattern({...entry.provenance, ...{traceContentHash: hash}});
    enterpriseTrace(hash);
    expect(readAuthoritativeMemoryCatalog(scope, ['patterns'], 1000)[0].sourceTraceHashes).toEqual([hash]);
  });

  it('fingerprints enterprise memory without changing its DB or creating WAL sidecars', () => {
    enterpriseTrace(null);
    const database = new Database(resolveEnterpriseDbPath());
    database.exec('CREATE TABLE memory_entries (id TEXT, scope TEXT, content_json TEXT, tenant_id TEXT, workspace_id TEXT, updated_at INTEGER)');
    database.close();
    jest.mocked(enterpriseKnowledgeStoreEnabled).mockReturnValue(true);
    const before = sourceDatabaseSnapshot();
    expect(memoryEvaluationStoreFingerprint(scope)).toMatch(/^[a-f0-9]{64}$/);
    expect(sourceDatabaseSnapshot()).toEqual(before);
  });

  it.each(['provenance', 'database', 'session'] as const)('rejects %s conflicts instead of combining incompatible source proofs', source => {
    persist();
    if (source === 'provenance') writePattern({...entry.provenance, ...{traceContentHash: 'c'.repeat(64)}});
    if (source === 'database') enterpriseTrace('c'.repeat(64));
    if (source === 'session') enterpriseTrace(hash, 'other-session');
    const before = source === 'provenance' ? undefined : sourceDatabaseSnapshot();
    expect(() => readAuthoritativeMemoryCatalog(scope, ['patterns'], 1000)).toThrow('source_lineage_conflict');
    if (before) expect(sourceDatabaseSnapshot()).toEqual(before);
  });

  it('does not turn absent or unavailable probe evidence into a trace identity', () => {
    expect(() => readAuthoritativeMemoryCatalog(scope, ['patterns'], 1000)).toThrow('source_lineage_not_available');
    const value = sourceManifest();
    value.capabilityManifest!.resolution = {status: 'unavailable', reason: 'trace_file_unavailable'};
    persist(value);
    expect(() => readAuthoritativeMemoryCatalog(scope, ['patterns'], 1000)).toThrow('source_lineage_not_available');
  });
});
