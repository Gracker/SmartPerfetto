// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {memoryEvaluationStoreFingerprint, readAuthoritativeMemoryCatalog} from '../memoryEvaluationCorpus';

jest.mock('../../scopedKnowledgeStore', () => ({enterpriseKnowledgeStoreEnabled: () => false,
  resolveKnowledgeScope: (scope: unknown) => scope ?? {tenantId: 'tenant', workspaceId: 'workspace'}}));
jest.mock('../../memory/memoryGovernance', () => ({listMemoryWithdrawals: () => [], isMemoryAvailable: () => true, memoryAvailabilityCheck: () => () => true}));
jest.mock('../../enterpriseDb', () => ({openEnterpriseDbReadOnly: () => undefined}));

it('detects changes to live memory, SQL fixes and notes without creating missing stores', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-corpus-'));
  const keys = ['SMARTPERFETTO_BACKEND_LOG_DIR', 'SMARTPERFETTO_BACKEND_DATA_DIR'] as const;
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.SMARTPERFETTO_BACKEND_LOG_DIR = path.join(dir, 'logs');
  process.env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(dir, 'data');
  const scope = {tenantId: 'tenant', workspaceId: 'workspace'};
  try {
    const empty = memoryEvaluationStoreFingerprint(scope);
    expect(fs.readdirSync(dir)).toEqual([]);
    for (const relative of ['analysis_patterns.json', 'sql_learning/tenant/workspace/error_fix_pairs.json', 'skill_notes/test.notes.json']) {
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
