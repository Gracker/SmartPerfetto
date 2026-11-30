// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {resolveMemoryGovernancePath, resolveMemoryAuthorityPath} from '../../runtimePaths';
import {resolveKnowledgeScope, type KnowledgeScope} from '../scopedKnowledgeStore';
import {withFilesystemRegistryLock, withFilesystemRegistryLockAsync} from '../filesystemRegistryLock';
import {parseStoredJson} from '../../utils/storedData';
import {AnalysisContextAuthorizationChangedError} from '../resolvedAnalysisContext';

export type MemoryKind = 'pattern' | 'project_memory' | 'sql_fix' | 'skill_note';
export interface MemoryAuthority {authorityId: string; revision: number}
export function parseMemoryAuthorityStamp(value: unknown): MemoryAuthority | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const stamp = value as MemoryAuthority;
  return typeof stamp.authorityId === 'string' && /^[a-f0-9]{64}$/.test(stamp.authorityId) &&
    Number.isSafeInteger(stamp.revision) && stamp.revision >= 0
    ? {authorityId: stamp.authorityId, revision: stamp.revision} : undefined;
}
export interface MemoryReference {
  kind: MemoryKind;
  id: string;
  sourceRunIds?: readonly string[];
  admission?: MemoryAuthority;
}
export interface MemoryWithdrawal extends MemoryReference {
  tenantId: string;
  workspaceId: string;
  actor: string;
  withdrawnAt: number;
  revision: number;
  scopeWide?: boolean;
}
interface Journal {version: 1; authorityId: string; withdrawals: MemoryWithdrawal[]}
interface Marker {version: 1; authorityId: string; state: 'initializing' | 'ready'}
interface Consumption {
  scope: KnowledgeScope;
  /** Opaque execution identity, never used as a path or storage partition. */
  runId?: string;
  authority: MemoryAuthority;
  refs: Map<string, {ref: MemoryReference; placements: Set<string>; committed: boolean}>;
  history: boolean;
}
const context = new AsyncLocalStorage<Consumption>();
const kinds: readonly MemoryKind[] = ['pattern', 'project_memory', 'sql_fix', 'skill_note'];
const resultStamps = new WeakMap<object, MemoryAuthority>();
const productSkillNoteRefs = new WeakSet<object>();

function scopeOf(scope?: KnowledgeScope) {
  const owner = scope ?? context.getStore()?.scope;
  return resolveKnowledgeScope({tenantId: owner?.tenantId, workspaceId: owner?.workspaceId, userId: owner?.userId});
}
export function memoryGovernancePath(env: NodeJS.ProcessEnv = process.env, scope?: KnowledgeScope): string {
  return resolveMemoryGovernancePath(env, scopeOf(scope));
}
function markerPath(scope?: KnowledgeScope): string {return resolveMemoryAuthorityPath(process.env, scopeOf(scope));}
function coldAuthority(scope?: KnowledgeScope): string {
  return createHash('sha256').update(memoryGovernancePath(process.env, scope)).digest('hex');
}
export const MAX_MEMORY_SOURCE_RUN_IDS = 256;
export function isMemoryReferenceValid(value: MemoryReference): boolean {
  return kinds.includes(value.kind) && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 512 &&
    (!value.sourceRunIds || (Array.isArray(value.sourceRunIds) && value.sourceRunIds.length <= MAX_MEMORY_SOURCE_RUN_IDS &&
      value.sourceRunIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512)));
}
function readMarker(scope?: KnowledgeScope): Marker | undefined {
  const file = markerPath(scope);
  if (!fs.existsSync(file)) return undefined;
  const value = parseStoredJson<Marker>(fs.readFileSync(file, 'utf8'), 'memory authority marker');
  if (value?.version !== 1 || !/^[a-f0-9]{64}$/.test(value.authorityId) ||
    !['initializing', 'ready'].includes(value.state)) throw new Error('memory_authority_marker_invalid');
  return value;
}
function readJournal(scope?: KnowledgeScope): Journal {
  const file = memoryGovernancePath(process.env, scope);
  const marker = readMarker(scope);
  if (!fs.existsSync(file)) {
    if (marker?.state === 'ready') throw new Error('memory_withdrawal_journal_unavailable');
    return {version: 1, authorityId: marker?.authorityId ?? coldAuthority(scope), withdrawals: []};
  }
  if (!marker) throw new Error('memory_authority_marker_unavailable');
  if (fs.statSync(file).size > 8 * 1024 * 1024) throw new Error('memory_withdrawal_journal_capacity');
  const value = parseStoredJson<Journal>(fs.readFileSync(file, 'utf8'), 'memory withdrawal journal');
  const owner = scopeOf(scope);
  if (value?.version !== 1 || value.authorityId !== marker.authorityId || !Array.isArray(value.withdrawals) ||
    (marker.state === 'initializing' && value.withdrawals.length > 0) || value.withdrawals.some(row =>
      !row || !isMemoryReferenceValid(row) || row.tenantId !== owner.tenantId || row.workspaceId !== owner.workspaceId || !row.actor ||
      !Number.isSafeInteger(row.revision) || row.revision < 1 || !Number.isFinite(row.withdrawnAt))) {
    throw new Error('memory_withdrawal_journal_invalid');
  }
  return value;
}
function atomicJson(file: string, value: unknown): void {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > 8 * 1024 * 1024) throw new Error('memory_withdrawal_journal_capacity');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {fs.writeFileSync(fd, body); fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
  fs.renameSync(temporary, file);
  if (process.platform !== 'win32') {
    const directory = fs.openSync(path.dirname(file), 'r');
    try {fs.fsyncSync(directory);} finally {fs.closeSync(directory);}
  }
}
/** Called under the marker lock. An interrupted empty initialization is retryable. */
function initialize(scope?: KnowledgeScope): Journal {
  const journal = readJournal(scope);
  if (readMarker(scope)?.state === 'ready') return journal;
  const marker: Marker = {version: 1, authorityId: journal.authorityId, state: 'initializing'};
  atomicJson(markerPath(scope), marker);
  atomicJson(memoryGovernancePath(process.env, scope), journal);
  atomicJson(markerPath(scope), {...marker, state: 'ready'});
  return journal;
}
export function listMemoryWithdrawals(scope?: KnowledgeScope): MemoryWithdrawal[] {return readJournal(scope).withdrawals;}
export function captureMemoryAuthority(scope?: KnowledgeScope): MemoryAuthority {
  const journal = readJournal(scope);
  return {authorityId: journal.authorityId, revision: journal.withdrawals.reduce((max, row) => Math.max(max, row.revision), 0)};
}
export function isMemoryAuthorityCurrent(stamp: MemoryAuthority | undefined, scope?: KnowledgeScope): boolean {
  const current = captureMemoryAuthority(scope);
  return stamp ? stamp.authorityId === current.authorityId && stamp.revision === current.revision : current.revision === 0;
}
/** Only the product note loader issues this nonserializable provenance. It is not instruction authority. */
export function productSkillNoteReference(id: string): MemoryReference {
  const ref: MemoryReference = {kind: 'skill_note', id};
  if (!isMemoryReferenceValid(ref)) throw new Error('memory_reference_invalid');
  productSkillNoteRefs.add(ref);
  return ref;
}
function allowed(ref: MemoryReference, journal: Journal): boolean {
  if (ref.admission && ref.admission.authorityId !== journal.authorityId) return false;
  const sources = new Set(ref.sourceRunIds ?? []);
  return !journal.withdrawals.some(row => row.scopeWide
    ? ref.kind !== 'project_memory' && !productSkillNoteRefs.has(ref) &&
      (!ref.admission || ref.admission.revision < row.revision)
    : (row.kind === ref.kind && row.id === ref.id) || row.sourceRunIds?.some(id => sources.has(id)));
}
export function memoryAvailabilityCheck(scope?: KnowledgeScope): (ref: MemoryReference) => boolean {
  const journal = readJournal(scope);
  return ref => {
    if (!isMemoryReferenceValid(ref)) throw new Error('memory_reference_invalid');
    return allowed(ref, journal);
  };
}
export function isMemoryAvailable(ref: MemoryReference, scope?: KnowledgeScope): boolean {
  return memoryAvailabilityCheck(scope)(ref);
}
function withdraw(input: MemoryReference & {actor: string; scopeWide?: boolean}, scope?: KnowledgeScope,
  resolveSources?: () => readonly string[]): MemoryWithdrawal {
  if (!isMemoryReferenceValid(input) || !input.actor.trim()) throw new Error('memory_withdrawal_invalid');
  const owner = scopeOf(scope);
  return withFilesystemRegistryLock(markerPath(owner), 'memory_withdrawal_busy', () => {
    const journal = initialize(owner);
    const sources = [...new Set([...(input.sourceRunIds ?? []), ...(resolveSources?.() ?? [])])].sort();
    if (!isMemoryReferenceValid({...input, sourceRunIds: sources})) throw new Error('memory_reference_invalid');
    const prior = journal.withdrawals.find(row => Boolean(row.scopeWide) === Boolean(input.scopeWide) && row.kind === input.kind && row.id === input.id &&
      sources.every(id => row.sourceRunIds?.includes(id)));
    if (prior) return prior;
    const row: MemoryWithdrawal = {kind: input.kind, id: input.id, sourceRunIds: sources,
      tenantId: owner.tenantId, workspaceId: owner.workspaceId, actor: input.actor, ...(input.scopeWide ? {scopeWide: true} : {}),
      withdrawnAt: Date.now(), revision: journal.withdrawals.reduce((max, item) => Math.max(max, item.revision), 0) + 1};
    journal.withdrawals.push(row);
    atomicJson(memoryGovernancePath(process.env, owner), journal);
    return row;
  });
}
export function withdrawMemory(input: MemoryReference & {actor: string}, scope?: KnowledgeScope,
  resolveSources?: () => readonly string[]): MemoryWithdrawal {return withdraw(input, scope, resolveSources);}
/** Withdraws prior learning, including evicted origins; manual project and product notes retain ID withdrawals. */
export function withdrawMemoryScope(scope: KnowledgeScope, actor: string, actionId: string): MemoryWithdrawal {
  if (!actionId.trim() || actionId.length > 200) throw new Error('memory_withdrawal_action_invalid');
  return withdraw({kind: 'pattern', id: `scope:${actionId}`, scopeWide: true, actor}, scope);
}
export async function withMemoryWrite<T>(write: () => Promise<T> | T, scope?: KnowledgeScope): Promise<T> {
  return withFilesystemRegistryLockAsync(markerPath(scope), 'memory_withdrawal_busy', async () => {
    initialize(scope);
    return write();
  });
}
export function withMemoryMutation<T>(write: () => T, scope?: KnowledgeScope): T {
  return withFilesystemRegistryLock(markerPath(scope), 'memory_withdrawal_busy', () => {
    initialize(scope);
    return write();
  });
}
export function withMemoryConsumption<T>(scope: KnowledgeScope, callback: () => T): T {
  const inherited = context.getStore();
  const owner = scopeOf(scope);
  const runId = scope.sourceRunId ?? scope.runId;
  if (inherited) {
    const active = scopeOf(inherited.scope);
    if (owner.tenantId !== active.tenantId || owner.workspaceId !== active.workspaceId) throw new Error('memory_consumption_scope_mismatch');
    if (!runId || !inherited.runId || runId === inherited.runId) return callback();
  }
  return context.run({scope: owner, runId, authority: captureMemoryAuthority(owner), refs: new Map(), history: false}, callback);
}
export function recordMemoryConsumption(ref: MemoryReference, scope?: KnowledgeScope, placement = 'tool'): void {
  if (!isMemoryAvailable(ref, scope)) throw new AnalysisContextAuthorizationChangedError();
  const run = context.getStore();
  if (!run) return; // Pure preparation is allowed; real dispatch requires an issued context below.
  const owner = scopeOf(scope);
  const actual = scopeOf(run.scope);
  if (owner.tenantId !== actual.tenantId || owner.workspaceId !== actual.workspaceId) throw new Error('memory_consumption_scope_mismatch');
  const productNote = productSkillNoteRefs.has(ref);
  const key = `${ref.kind}:${ref.id}:${productNote ? 'product' : 'learning'}`;
  if (!run.refs.has(key) && run.refs.size >= 2048) throw new Error('memory_consumption_capacity');
  const prior = run.refs.get(key);
  const consumed = {...ref, sourceRunIds: [...new Set([...(prior?.ref.sourceRunIds ?? []), ...(ref.sourceRunIds ?? [])])]};
  if (productNote) productSkillNoteRefs.add(consumed);
  run.refs.set(key, {ref: consumed,
    placements: new Set([...(prior?.placements ?? []), placement]), committed: prior?.committed ?? false});
}
export function discardMemoryConsumptionPlacement(placement: string): void {
  const run = context.getStore();
  if (!run) return;
  for (const [key, value] of run.refs) {
    if (value.committed) continue;
    value.placements.delete(placement);
    if (value.placements.size === 0) run.refs.delete(key);
  }
}
export function recordMemoryHistoryUse(): void {const run = context.getStore(); if (run) run.history = true;}
function checkConsumption(run: Consumption | undefined): void {
  if (!run) throw new Error('memory_dispatch_context_required');
  const journal = readJournal(run.scope);
  if ((run.history && !isMemoryAuthorityCurrent(run.authority, run.scope)) ||
    [...run.refs.values()].some(value => !allowed(value.ref, journal))) throw new AnalysisContextAuthorizationChangedError();
  for (const value of run.refs.values()) value.committed = true;
}
/** Binds the issued run context, so callbacks may safely cross asynchronous SDK boundaries. */
export function captureMemoryConsumptionCheck(): () => void {
  const run = context.getStore();
  return () => checkConsumption(run);
}
export function assertMemoryConsumptionCurrent(): void {checkConsumption(context.getStore());}
export function bindMemoryResult<T extends object>(result: T): T {
  const run = context.getStore();
  if (!run) throw new Error('memory_dispatch_context_required');
  resultStamps.set(result, {...run.authority});
  return result;
}
export function readMemoryResultStamp(result: object): MemoryAuthority | undefined {return resultStamps.get(result);}

export function copyMemoryResultStamp(source: unknown, target: object): void {
  if (!source || typeof source !== 'object') return;
  const stamp = resultStamps.get(source);
  if (stamp) resultStamps.set(target, {...stamp});
}
