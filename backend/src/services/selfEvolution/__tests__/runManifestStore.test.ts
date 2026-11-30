// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {afterEach, describe, expect, it} from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import Database from '../../sqliteDatabase';

import type {
  RunManifestScope,
  RunManifestV1,
  SelfEvolutionPersistenceCapability,
} from '../../../types/selfEvolution';
import {RunManifestStore, readPersistedRunManifestByRunId, withPersistedRunManifestReader} from '../runManifestStore';

const scope: RunManifestScope = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
};
const persistenceAvailable: SelfEvolutionPersistenceCapability = {
  persistence: 'available',
  configured: true,
  writable: true,
  outsidePackage: true,
  externalMount: true,
  dataRoot: '/tmp/smartperfetto-run-manifest-tests',
  packageRoot: '/app',
  checkedAt: 1,
};
const persistenceUnavailable: SelfEvolutionPersistenceCapability = {
  ...persistenceAvailable,
  persistence: 'unavailable',
  reason: 'data_root_not_writable',
  writable: false,
};

function manifest(
  runManifestId: string,
  runId = `run-${runManifestId}`,
): RunManifestV1 {
  return {
    schemaVersion: 1,
    runManifestId,
    runId,
    sessionId: `session-${runManifestId}`,
    sealedAt: 10,
    scope,
    sceneType: 'general',
    promptTemplateHashes: [],
    skills: [],
    skillRegistryFingerprint: 'registry-a',
    evolutionOverlayGeneration: 'builtin:registry-a',
    sqlStatementCount: 0,
    sqlErrorCount: 0,
    runtime: 'openai-agents-sdk',
    providerId: null,
    outputLanguage: 'en',
    toolAllowlistHash: 'tools-a',
    featureFlagSnapshot: {},
    analysisMode: 'auto',
    resolvedMode: 'full',
    capabilityFlags: [],
    injections: {
      patterns: [],
      skillNotes: [],
      cases: [],
      phaseHints: [],
      knowledgeDocs: [],
    },
    turns: 1,
    wallclockMs: 10,
  };
}

const stores: RunManifestStore[] = [];
const directories: string[] = [];

function temporaryDatabase(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'persisted-run-manifest-'));
  directories.push(directory);
  return path.join(directory, 'run_manifests.db');
}

function diskSnapshot(databasePath: string) {
  return fs.readdirSync(path.dirname(databasePath)).sort().map(file => {
    const full = path.join(path.dirname(databasePath), file);
    return {file, hash: createHash('sha256').update(fs.readFileSync(full)).digest('hex'), mtime: fs.statSync(full).mtimeMs};
  });
}

function persist(databasePath: string, value: RunManifestV1): void {
  const store = new RunManifestStore({persistence: persistenceAvailable, databasePath});
  try {store.append(scope, value);} finally {store.close();}
}

afterEach(() => {
  stores.splice(0).forEach(store => store.close());
  directories.splice(0).forEach(directory => fs.rmSync(directory, {recursive: true, force: true}));
});

describe('readPersistedRunManifestByRunId', () => {
  it('does not create missing files or initialize a database without the manifest table', () => {
    const databasePath = temporaryDatabase();
    const absentParent = path.join(path.dirname(databasePath), 'absent', 'run_manifests.db');
    expect(readPersistedRunManifestByRunId(scope, 'missing', absentParent)).toBeUndefined();
    expect(diskSnapshot(databasePath)).toEqual([]);
    const database = new Database(databasePath);
    database.exec('CREATE TABLE unrelated (id TEXT)');
    database.close();
    const before = diskSnapshot(databasePath);
    expect(readPersistedRunManifestByRunId(scope, 'missing', databasePath)).toBeUndefined();
    expect(diskSnapshot(databasePath)).toEqual(before);
  });

  it('reads immutable sealed evidence by owner and run without changing database bytes or sidecars', () => {
    const databasePath = temporaryDatabase();
    const value = manifest('readonly');
    persist(databasePath, value);
    const before = diskSnapshot(databasePath);
    const read = readPersistedRunManifestByRunId(scope, value.runId, databasePath);
    expect(read).toEqual(value);
    expect(Object.isFrozen(read)).toBe(true);
    expect(readPersistedRunManifestByRunId({...scope, workspaceId: 'other'}, value.runId, databasePath)).toBeUndefined();
    expect(readPersistedRunManifestByRunId(scope, 'other-run', databasePath)).toBeUndefined();
    expect(diskSnapshot(databasePath)).toEqual(before);
  });

  it('keeps all source lookups within one snapshot even as the live store changes', () => {
    const databasePath = temporaryDatabase();
    const initial = manifest('initial');
    const later = manifest('later');
    const store = new RunManifestStore({persistence: persistenceAvailable, databasePath});
    stores.push(store);
    store.append(scope, initial);
    withPersistedRunManifestReader(scope, read => {
      expect(read(initial.runId)).toEqual(initial);
      store.append(scope, later);
      expect(read(later.runId)).toBeUndefined();
    }, databasePath);
    expect(readPersistedRunManifestByRunId(scope, later.runId, databasePath)).toEqual(later);
  });

  it('includes committed rows still in an active WAL without touching the live database family', () => {
    const databasePath = temporaryDatabase();
    const value = manifest('active-wal');
    const store = new RunManifestStore({persistence: persistenceAvailable, databasePath});
    stores.push(store);
    store.append(scope, value);
    expect(fs.statSync(`${databasePath}-wal`).size).toBeGreaterThan(0);
    const before = diskSnapshot(databasePath);
    expect(readPersistedRunManifestByRunId(scope, value.runId, databasePath)).toEqual(value);
    expect(diskSnapshot(databasePath)).toEqual(before);
  });

  it.each([
    ['invalid JSON', '{"secret":"never expose this"'],
    ['invalid payload', '{}'],
    ['wrong owner', JSON.stringify({...manifest('invalid'), scope: {...scope, workspaceId: 'other'}})],
    ['wrong run', JSON.stringify({...manifest('invalid'), runId: 'other-run'})],
    ['wrong session', JSON.stringify({...manifest('invalid'), sessionId: 'other-session'})],
    ['wrong seal', JSON.stringify({...manifest('invalid'), sealedAt: 11})],
    ['wrong capability', JSON.stringify({...manifest('invalid'), capabilityManifest: {schemaVersion: 'forged'}})],
  ])('rejects %s without exposing stored content or mutating it', (_label, payload) => {
    const databasePath = temporaryDatabase();
    const value = manifest('invalid');
    persist(databasePath, value);
    const database = new Database(databasePath);
    database.prepare('UPDATE run_manifests SET manifest_json = ?').run(payload);
    database.close();
    const before = diskSnapshot(databasePath);
    expect(() => readPersistedRunManifestByRunId(scope, value.runId, databasePath))
      .toThrow('persisted run manifests could not be read');
    expect(diskSnapshot(databasePath)).toEqual(before);
  });

  it('rejects an existing corrupt database or incompatible table instead of treating it as missing', () => {
    const databasePath = temporaryDatabase();
    fs.writeFileSync(databasePath, 'not a SQLite database');
    expect(() => readPersistedRunManifestByRunId(scope, 'run', databasePath)).toThrow('could not be read');
    fs.unlinkSync(databasePath);
    const database = new Database(databasePath);
    database.exec('CREATE TABLE run_manifests (run_id TEXT)');
    database.close();
    const before = diskSnapshot(databasePath);
    expect(() => readPersistedRunManifestByRunId(scope, 'run', databasePath)).toThrow('could not be read');
    expect(diskSnapshot(databasePath)).toEqual(before);
  });
});

describe('RunManifestStore', () => {
  it('appends idempotently in SQLite and enforces scoped lookup', () => {
    const store = new RunManifestStore({
      persistence: persistenceAvailable,
      databasePath: ':memory:',
    });
    stores.push(store);
    const value = manifest('manifest-sql');

    expect(store.append(scope, value).idempotent).toBe(false);
    expect(store.append(scope, value).idempotent).toBe(true);
    expect(store.get(scope, value.runManifestId)).toEqual(value);
    expect(store.getByRunId(scope, value.runId)).toEqual(value);
    expect(store.get(
      {tenantId: 'tenant-b', workspaceId: 'workspace-a'},
      value.runManifestId,
    )).toBeUndefined();
    expect(() => store.append(scope, {
      ...value,
      sceneType: 'startup',
    })).toThrow('run_manifest_append_conflict');
  });

  it('keeps pinned active manifests when bounded ephemeral storage evicts', () => {
    const store = new RunManifestStore({
      persistence: persistenceUnavailable,
      ephemeralCapacity: 1,
    });
    stores.push(store);
    const active = manifest('manifest-active');
    const overflow = manifest('manifest-overflow');

    expect(store.append(scope, active).storage).toBe('ephemeral');
    store.pin(scope, active.runManifestId);
    store.append(scope, overflow);

    expect(store.get(scope, active.runManifestId)).toEqual(active);
    expect(store.get(scope, overflow.runManifestId)).toBeUndefined();
  });

  it('rejects caller scope that disagrees with the immutable manifest scope', () => {
    const store = new RunManifestStore({
      persistence: persistenceUnavailable,
    });
    stores.push(store);
    expect(() => store.append(
      {tenantId: 'tenant-b', workspaceId: 'workspace-a'},
      manifest('manifest-scope'),
    )).toThrow('run_manifest_scope_mismatch');
  });
});
