// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {canonicalContentHash} from './canonicalJson';
import type {PersistedSkillNote} from '../../agentv3/selfImprove/skillNotesWriter';

/** Match the JSON actually persisted; undefined optional fields are absent. */
export function memoryProjectionHash(value: unknown): string {
  return canonicalContentHash(JSON.parse(JSON.stringify(value)));
}

/** Retrieval scores/ranks describe a query, not a new version of stored memory. */
export function patternMemoryContentHash(entry: object): string {
  const {score: _score, rank: _rank, ...stored} = entry as Record<string, unknown>;
  return memoryProjectionHash(stored);
}

export function projectMemoryContentHash(entry: object): string {
  return memoryProjectionHash(entry);
}

export function sqlFixMemoryContentHash(pair: {errorSql?: string; errorMessage?: string; fixedSql?: string}): string {
  return memoryProjectionHash({errorSql: pair.errorSql, errorMessage: pair.errorMessage, fixedSql: pair.fixedSql});
}

/** Preserves the existing Skill Notes treatment identity. */
export function skillNoteMemoryContentHash(note: PersistedSkillNote): string {
  return canonicalContentHash({failureCategory: note.failureCategory, failureModeHash: note.failureModeHash ?? null,
    evidenceSummary: note.evidenceSummary, candidateKeywords: note.candidateKeywords,
    candidateConstraints: note.candidateConstraints, candidateCriticalTools: note.candidateCriticalTools});
}
