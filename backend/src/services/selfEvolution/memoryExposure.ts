// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import type {KnowledgeScope} from '../scopedKnowledgeStore';
import type {RunManifestAttributionSink} from '../../types/selfEvolution';
import {isMemoryAvailable, recordMemoryConsumption, type MemoryReference, type MemoryAuthority} from '../memory/memoryGovernance';
import {memoryProjectionHash, sqlFixMemoryContentHash} from './memoryIdentity';
import {isEvaluationInjectionAllowed, registerEvaluationInjection} from './evaluationInjectionContext';
import {currentRunManifestAttributionSink} from './runManifestLifecycle';

export interface SqlMemoryHint {
  errorSql?: string;
  errorMessage?: string;
  fixedSql?: string;
  /** Internal source linkage, never rendered into a prompt. */
  sourceRunIds?: readonly string[];
  memoryAuthority?: MemoryAuthority;
}

export interface MemoryExposureReference extends MemoryReference {contentHash: string}

export function sqlMemoryReference(pair: SqlMemoryHint): MemoryExposureReference {
  const contentHash = sqlFixMemoryContentHash(pair);
  return {kind: 'sql_fix', id: contentHash, contentHash, sourceRunIds: pair.sourceRunIds, admission: pair.memoryAuthority};
}

export function sqlMemoryProjection(pair: SqlMemoryHint): Omit<SqlMemoryHint, 'sourceRunIds' | 'memoryAuthority'> {
  return {
    ...(pair.errorSql !== undefined ? {errorSql: pair.errorSql} : {}),
    ...(pair.errorMessage !== undefined ? {errorMessage: pair.errorMessage} : {}),
    ...(pair.fixedSql !== undefined ? {fixedSql: pair.fixedSql} : {}),
  };
}

function evaluationRef(ref: MemoryExposureReference) {
  return {category: 'patterns' as const,
    id: ref.kind === 'pattern' ? ref.id : `${ref.kind}:${ref.id}`,
    contentHash: ref.contentHash};
}

export function memoryExposureAllowed(ref: MemoryExposureReference, scope?: KnowledgeScope): boolean {
  return isMemoryAvailable(ref, scope) && isEvaluationInjectionAllowed(evaluationRef(ref));
}

/** Register only the projection actually handed off, never the raw stored row. */
export function recordMemoryExposure(ref: MemoryExposureReference, value: unknown, placement: string,
  scope?: KnowledgeScope, sink: RunManifestAttributionSink | undefined = currentRunManifestAttributionSink()): boolean {
  if (!isMemoryAvailable(ref, scope)) return false;
  const injection = evaluationRef(ref);
  const toolText = placement.startsWith('system_prompt:') ? undefined
    : (Array.isArray(value) ? value : [value]).map(item => typeof item === 'string' ? item : JSON.stringify(item));
  if (!registerEvaluationInjection({...injection, placement, projectionHash: memoryProjectionHash(value), toolText}).allowed) return false;
  recordMemoryConsumption(ref, scope, placement);
  sink?.recordInjection(injection.category, injection.id, injection.contentHash);
  return true;
}
