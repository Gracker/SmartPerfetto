// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {backendDataPath, backendLogPath} from '../../runtimePaths';
import {resolveEnterpriseDbPath} from '../enterpriseDb';
import {openSqliteReadSnapshot} from '../../utils/sqliteReadSnapshot';
import {enterpriseKnowledgeStoreEnabled, resolveKnowledgeScope, type KnowledgeScope} from '../scopedKnowledgeStore';
import {listMemoryWithdrawals} from '../memory/memoryGovernance';
import {parseStoredJson} from '../../utils/storedData';
import {canonicalContentHash} from './canonicalJson';

import {readRecallablePatternInventory, patternMemoryReference} from '../../agentv3/analysisPatternMemory';
import {ProjectMemory} from '../../agentv3/projectMemory';
import {loadLearnedSqlFixPairs} from '../../agentv3/claudeMcpServer';
import {loadSkillNotesFromSources, isProductSkillNote, skillNoteReference, curatedSkillNotesDir} from '../../agentv3/selfImprove/skillNotesInjector';
import {isMemoryAvailable} from '../memory/memoryGovernance';
import {patternMemoryContentHash, sqlFixMemoryContentHash, skillNoteMemoryContentHash} from './memoryIdentity';
import {withMemoryEvaluationSnapshot} from './memoryEvaluationContext';
import {withPersistedRunManifestReader} from './runManifestStore';
import type {RunManifestV1} from '../../types/selfEvolution';

function fileHash(file: string): string | null {
  if (!fs.existsSync(file)) return null;
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function notesHash(dir: string): unknown {
  if (!fs.existsSync(dir)) return null;
  return fs.readdirSync(dir).filter(file => file.endsWith('.notes.json')).sort()
    .map(file => [file, fileHash(path.join(dir, file))]);
}

/** Read-only fingerprint of the actual stores, not a caller's claim about its selection. */
export function memoryEvaluationStoreFingerprint(scope: KnowledgeScope): string {
  const owner = resolveKnowledgeScope(scope);
  const dbAuthority = enterpriseKnowledgeStoreEnabled();
  let dbRecords: unknown = null;
  let caseRecords: unknown = null;
  if (dbAuthority) {
    const snapshot = openSqliteReadSnapshot(resolveEnterpriseDbPath());
    try {
      const db = snapshot?.database;
      if (db) {
        dbRecords = db.prepare(`SELECT id, scope, content_json FROM memory_entries
          WHERE tenant_id = ? AND workspace_id = ?
            AND (scope LIKE 'pattern-memory:%' OR scope LIKE 'memory:%') ORDER BY id`)
          .all(owner.tenantId, owner.workspaceId);
        // Case keyword ranking also reads the system's case-library RAG chunks.
        caseRecords = db.prepare(`SELECT id, scope, content_json, updated_at FROM memory_entries
          WHERE (tenant_id = @tenant AND workspace_id = @workspace
            AND (scope LIKE 'case:%' OR scope = 'rag:case_library'))
            OR (tenant_id = 'system' AND workspace_id = 'system' AND scope = 'rag:case_library')
          ORDER BY tenant_id, workspace_id, id`)
          .all({tenant: owner.tenantId, workspace: owner.workspaceId});
      }
    } finally {try {snapshot?.database.close();} finally {snapshot?.cleanup();}}
  }
  const supersede = backendDataPath('self_improve', 'supersede.db');
  return canonicalContentHash({dbAuthority, dbRecords,
    cases: dbAuthority ? caseRecords : ['case_library.json', 'rag_store.json']
      .map(file => [file, fileHash(backendLogPath(file))]),
    legacy: dbAuthority ? null : ['analysis_patterns.json', 'analysis_negative_patterns.json',
      'analysis_quick_patterns.json', 'analysis_project_memory.json'].map(file => [file, fileHash(backendLogPath(file))]),
    sql: fileHash(backendLogPath('sql_learning', owner.tenantId, owner.workspaceId, 'error_fix_pairs.json')),
    curatedNotes: notesHash(curatedSkillNotesDir()),
    supersede: [fileHash(supersede), fileHash(`${supersede}-wal`)],
    withdrawals: listMemoryWithdrawals(scope)});
}

export type MemoryEvaluationCategory = 'patterns' | 'skillNotes';
export interface AuthoritativeMemorySource {
  ref: import('./evaluationInjectionContext').EvaluationInjectionRefV1;
  origin: 'curated' | 'public_run';
  sourceRunIds: string[];
  sourceTraceHashes: string[];
}

/** A missing source is a prerequisite failure, never permission to relabel learned content curated. */
export function readAuthoritativeMemoryCatalog(
  scope: KnowledgeScope,
  categories: readonly MemoryEvaluationCategory[],
  scoringClockMs: number,
): AuthoritativeMemorySource[] {
  if (!categories.length || categories.some(category => !['patterns', 'skillNotes'].includes(category))
    || new Set(categories).size !== categories.length) throw new Error('memory_evaluation_categories_invalid');
  const owner = resolveKnowledgeScope(scope);
  return withPersistedRunManifestReader(owner, readManifest =>
    readMemoryCatalog(scope, owner, categories, scoringClockMs, readManifest));
}

function readMemoryCatalog(
  scope: KnowledgeScope,
  owner: ReturnType<typeof resolveKnowledgeScope>,
  categories: readonly MemoryEvaluationCategory[],
  scoringClockMs: number,
  readManifest: (runId: string) => RunManifestV1 | undefined,
): AuthoritativeMemorySource[] {
  const snapshot = openSqliteReadSnapshot(resolveEnterpriseDbPath());
  const db = snapshot?.database;
  const result: AuthoritativeMemorySource[] = [];
  const tracesForRuns = (runIds: string[], provenance: readonly import('../../agentv3/types').PatternProvenance[] = []) => {
    if (!runIds.length) throw new Error('memory_evaluation_source_lineage_not_available');
    return [...new Set(runIds.flatMap(runId => {
      const recorded = provenance.filter(item => item.sourceRunId === runId || item.analysisRunId === runId)
        .flatMap(item => item.traceContentHash === undefined ? [] : [item.traceContentHash]);
      const row = db?.prepare(`SELECT t.sha256, r.session_id AS sessionId FROM analysis_runs r
        JOIN analysis_sessions s ON s.id=r.session_id AND s.tenant_id=r.tenant_id AND s.workspace_id=r.workspace_id
        JOIN trace_assets t ON t.id=s.trace_id AND t.tenant_id=s.tenant_id AND t.workspace_id=s.workspace_id
        WHERE r.id=? AND r.tenant_id=? AND r.workspace_id=?`).get(runId, owner.tenantId, owner.workspaceId) as {sha256: string | null; sessionId: string} | undefined;
      if (row?.sha256 != null) recorded.push(row.sha256);
      const manifest = readManifest(runId);
      if (manifest && row && manifest.sessionId !== row.sessionId) throw new Error('memory_evaluation_source_lineage_conflict');
      const resolution = manifest?.capabilityManifest?.resolution;
      if (resolution?.status === 'ready') recorded.push(resolution.traceFingerprintSha256);
      if (recorded.some(hash => !/^[a-f0-9]{64}$/.test(hash))) throw new Error('memory_evaluation_source_lineage_invalid');
      if (!recorded.length) throw new Error('memory_evaluation_source_lineage_not_available');
      const hashes = [...new Set(recorded)];
      if (hashes.length !== 1) throw new Error('memory_evaluation_source_lineage_conflict');
      return hashes;
    }))].sort();
  };
  try {
    return withMemoryEvaluationSnapshot({scoringClockMs, corpusHash: '0'.repeat(64)}, () => {
      if (categories.includes('patterns')) {
        for (const entry of readRecallablePatternInventory(scope)) {
          const sourceRunIds = [...patternMemoryReference(entry).sourceRunIds ?? []].sort();
          result.push({ref: {category: 'patterns', id: entry.id, contentHash: patternMemoryContentHash(entry)},
            origin: 'public_run', sourceRunIds,
            sourceTraceHashes: tracesForRuns(sourceRunIds, [...entry.provenanceHistory ?? [], ...entry.provenance ? [entry.provenance] : []])});
        }
        // The current runtime can recall these entries, but their legacy shape has no origin attestation.
        const projects = enterpriseKnowledgeStoreEnabled()
          ? (db?.prepare(`SELECT content_json FROM memory_entries WHERE tenant_id=? AND workspace_id=?
              AND scope LIKE 'memory:%' ORDER BY id`).all(owner.tenantId, owner.workspaceId) ?? []).map(row => {
              const envelope = parseStoredJson<{kind: string; record: import('../../types/sparkContracts').ProjectMemoryEntry}>(
                (row as {content_json: string}).content_json, 'project memory catalog');
              if (envelope.kind !== 'project_memory' || !envelope.record?.entryId) throw new Error('memory_evaluation_project_store_unreadable');
              return envelope.record;
            })
          : new ProjectMemory(backendLogPath('analysis_project_memory.json'))
            .recallProjectMemory({topK: Number.MAX_SAFE_INTEGER}, scope).map(hit => hit.entry);
        if (projects.some(entry => !entry.unsupportedReason && isMemoryAvailable({kind: 'project_memory', id: entry.entryId}, scope))) {
          throw new Error('memory_evaluation_project_lineage_not_available');
        }
        for (const pair of loadLearnedSqlFixPairs(200, scope, {requireReadable: true})) {
          const sourceRunIds = [...pair.sourceRunIds ?? []].sort();
          const contentHash = sqlFixMemoryContentHash(pair);
          result.push({ref: {category: 'patterns', id: `sql_fix:${contentHash}`, contentHash}, origin: 'public_run',
            sourceRunIds, sourceTraceHashes: tracesForRuns(sourceRunIds)});
        }
      }
      if (categories.includes('skillNotes')) {
        const curatedDir = curatedSkillNotesDir();
        const fileNames = fs.existsSync(curatedDir)
          ? fs.readdirSync(curatedDir).filter(file => file.endsWith('.notes.json')).sort() : [];
        for (const file of fileNames) {
          const skillId = file.slice(0, -'.notes.json'.length);
          for (const note of loadSkillNotesFromSources(skillId, {curatedDir})) {
            if (note.cooldownUntil > scoringClockMs || !isMemoryAvailable(skillNoteReference(note), scope)) continue;
            const contentHash = skillNoteMemoryContentHash(note);
            const ref = {category: 'skillNotes' as const, id: note.id, contentHash};
            if (isProductSkillNote(note)) {
              const sourceRunIds = note.sourceSessionId && db
                ? db.prepare('SELECT id FROM analysis_runs WHERE tenant_id=? AND workspace_id=? AND session_id=? ORDER BY id')
                  .all(owner.tenantId, owner.workspaceId, note.sourceSessionId).map(row => (row as {id: string}).id) : [];
              if (note.sourceSessionId && !sourceRunIds.length) throw new Error('memory_evaluation_note_lineage_not_available');
              result.push({ref, origin: 'curated', sourceRunIds,
                sourceTraceHashes: sourceRunIds.length ? tracesForRuns(sourceRunIds) : []});
            } else {
              // Legacy runtime notes have only a session id, no public-run admission or complete source set.
              // Resolving one trace would not prove all sources; do not upgrade them by an input declaration.
              throw new Error('memory_evaluation_note_lineage_not_available');
            }
          }
        }
      }
      const unique = new Map(result.map(source => [`${source.ref.category}\0${source.ref.id}\0${source.ref.contentHash}`, source]));
      return [...unique.values()].sort((a, b) => a.ref.category.localeCompare(b.ref.category) || a.ref.id.localeCompare(b.ref.id)
        || a.ref.contentHash.localeCompare(b.ref.contentHash));
    });
  } finally {try {snapshot?.database.close();} finally {snapshot?.cleanup();}}
}
