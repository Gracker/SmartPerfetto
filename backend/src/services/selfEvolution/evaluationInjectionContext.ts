// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {AsyncLocalStorage} from 'async_hooks';

import type {
  EvalPinnedEnvironmentV1,
  RunInjectionAttribution,
  RunInjectionCategory,
  RunInjectionReference,
} from '../../types/selfEvolution';
import {
  canonicalContentHash,
  immutableCanonicalSnapshot,
} from './canonicalJson';

export type EvaluationRole = 'baseline' | 'candidate';
export type EvaluationExposureGuarantee =
  | 'provider_request_observed'
  | 'sdk_handoff_observed'
  | 'unavailable';

export interface EvaluationInjectionRefV1 extends RunInjectionReference {
  category: RunInjectionCategory;
}

export interface EvaluationExpectedExposureV1 {
  ref: EvaluationInjectionRefV1;
  minimumGuarantee: Exclude<EvaluationExposureGuarantee, 'unavailable'>;
}

export interface EvaluationRoleInjectionContractV1 {
  schemaVersion: 1;
  role: EvaluationRole;
  mode: EvalPinnedEnvironmentV1['injections'];
  selected: RunInjectionAttribution;
  reservedTreatmentNamespace: EvaluationInjectionRefV1[];
  expectedMaterializedRefs: EvaluationInjectionRefV1[];
  expectedObservedRefs: EvaluationExpectedExposureV1[];
  /** Allowed on-demand treatment exposures; absence is not failure. */
  optionalObservedRefs?: EvaluationExpectedExposureV1[];
  forbiddenObservedRefs: EvaluationInjectionRefV1[];
  contractHash: string;
}

export interface EvaluationObservedInjectionRefV1
  extends EvaluationInjectionRefV1 {
  guarantee: EvaluationExposureGuarantee;
  placement: string;
  /** Hash of the actual query-specific projection, independent of selected memory identity. */
  projectionHash?: string;
}

export interface EvaluationExposureReceiptV1 {
  schemaVersion: 1;
  role: EvaluationRole;
  observed: EvaluationObservedInjectionRefV1[];
  observedHash: string;
  pendingDiscarded: number;
  /** Final tool text was delivered, but these complete projections were not proven visible. */
  incompleteProjectionCount?: number;
  sealed: true;
  contentHash: string;
}

interface PendingExposure {
  sequence: number;
  ref: EvaluationInjectionRefV1;
  placement: string;
  /** Exact rendered prompt text bound before the prompt budget is applied. */
  promptText?: string;
  /** Exact rendered fragments, checked against the adapter's final model-visible text. */
  toolText?: readonly string[];
  projectionHash?: string;
  state: 'pending' | 'committed' | 'discarded' | 'incomplete';
  guarantee?: EvaluationExposureGuarantee;
}

interface EvaluationInjectionState {
  contract: EvaluationRoleInjectionContractV1;
  nextSequence: number;
  entries: PendingExposure[];
  sealed: boolean;
  toolCall?: boolean;
}

const context = new AsyncLocalStorage<EvaluationInjectionState>();
const CATEGORIES: RunInjectionCategory[] = [
  'patterns',
  'skillNotes',
  'cases',
  'phaseHints',
  'knowledgeDocs',
];

function refKey(ref: EvaluationInjectionRefV1): string {
  return `${ref.category}\0${ref.id}\0${ref.contentHash}`;
}

function logicalKey(ref: Pick<EvaluationInjectionRefV1, 'category' | 'id'>):
string {
  return `${ref.category}\0${ref.id}`;
}

function normalizeRef(
  value: EvaluationInjectionRefV1,
): EvaluationInjectionRefV1 {
  if (
    !CATEGORIES.includes(value.category)
    || typeof value.id !== 'string'
    || !value.id.trim()
    || !/^[0-9a-f]{64}$/.test(value.contentHash)
  ) {
    throw new Error('evaluation_injection_ref_invalid');
  }
  return {
    category: value.category,
    id: value.id,
    contentHash: value.contentHash,
  };
}

function normalizeRefs(
  values: readonly EvaluationInjectionRefV1[],
): EvaluationInjectionRefV1[] {
  const refs = values.map(normalizeRef).sort((left, right) =>
    refKey(left).localeCompare(refKey(right)));
  if (new Set(refs.map(refKey)).size !== refs.length) {
    throw new Error('evaluation_injection_ref_duplicate');
  }
  return refs;
}

function selectedRefKeys(selected: RunInjectionAttribution): Set<string> {
  return new Set(CATEGORIES.flatMap(category =>
    selected[category].map(ref => refKey({...ref, category}))));
}

export function createEvaluationRoleInjectionContract(input: Omit<
  EvaluationRoleInjectionContractV1,
  'schemaVersion' | 'contractHash'
>): EvaluationRoleInjectionContractV1 {
  const reservedTreatmentNamespace = normalizeRefs(
    input.reservedTreatmentNamespace,
  );
  const expectedMaterializedRefs = normalizeRefs(
    input.expectedMaterializedRefs,
  );
  const forbiddenObservedRefs = normalizeRefs(input.forbiddenObservedRefs);
  const expectedObservedRefs = input.expectedObservedRefs.map(entry => ({
    ref: normalizeRef(entry.ref),
    minimumGuarantee: entry.minimumGuarantee,
  })).sort((left, right) => refKey(left.ref).localeCompare(refKey(right.ref)));
  if (
    new Set(expectedObservedRefs.map(entry => refKey(entry.ref))).size
    !== expectedObservedRefs.length
  ) {
    throw new Error('evaluation_expected_observation_duplicate');
  }
  const optionalObservedRefs = input.optionalObservedRefs?.map(entry => ({
    ref: normalizeRef(entry.ref), minimumGuarantee: entry.minimumGuarantee,
  })).sort((a, b) => refKey(a.ref).localeCompare(refKey(b.ref)));
  const requiredKeys = new Set(expectedObservedRefs.map(entry => refKey(entry.ref)));
  const materializedKeys = new Set(expectedMaterializedRefs.map(refKey));
  const selectedKeys = selectedRefKeys(input.selected);
  if (optionalObservedRefs && (
    new Set(optionalObservedRefs.map(entry => refKey(entry.ref))).size !== optionalObservedRefs.length
    || optionalObservedRefs.some(entry => requiredKeys.has(refKey(entry.ref))
      || !materializedKeys.has(refKey(entry.ref)) || !selectedKeys.has(refKey(entry.ref))
      || !namespaceContains(reservedTreatmentNamespace, entry.ref)
      || !['provider_request_observed', 'sdk_handoff_observed'].includes(entry.minimumGuarantee))
  )) throw new Error('evaluation_optional_observation_invalid');
  const forbiddenKeys = new Set(forbiddenObservedRefs.map(refKey));
  if ([...expectedObservedRefs, ...(optionalObservedRefs ?? [])].some(entry => forbiddenKeys.has(refKey(entry.ref)))) {
    throw new Error('evaluation_observation_contract_conflict');
  }
  const withoutHash = {
    schemaVersion: 1 as const,
    role: input.role,
    mode: input.mode,
    selected: immutableCanonicalSnapshot(input.selected),
    reservedTreatmentNamespace,
    expectedMaterializedRefs,
    expectedObservedRefs,
    ...(optionalObservedRefs ? {optionalObservedRefs} : {}),
    forbiddenObservedRefs,
  };
  return immutableCanonicalSnapshot({
    ...withoutHash,
    contractHash: canonicalContentHash(withoutHash),
  });
}

function requireState(): EvaluationInjectionState {
  const state = context.getStore();
  if (!state) throw new Error('evaluation_injection_context_missing');
  if (state.sealed) throw new Error('evaluation_injection_context_sealed');
  return state;
}

function namespaceContains(
  refs: readonly EvaluationInjectionRefV1[],
  ref: EvaluationInjectionRefV1,
): boolean {
  const key = logicalKey(ref);
  return refs.some(candidate => logicalKey(candidate) === key);
}

export interface EvaluationInjectionDecision {
  allowed: boolean;
  pendingSequence?: number;
  classification?: 'ambient' | 'treatment';
}

function evaluationInjectionDecision(input: {
  category: RunInjectionCategory;
  id: string;
  contentHash: string;
}): EvaluationInjectionDecision {
  const state = context.getStore();
  if (!state) return {allowed: true};
  if (state.sealed) throw new Error('evaluation_injection_context_sealed');
  const ref = normalizeRef(input);
  const contract = state.contract;
  const treatment = namespaceContains(
    contract.reservedTreatmentNamespace,
    ref,
  );
  const exactTreatment = contract.expectedMaterializedRefs.some(
    expected => refKey(expected) === refKey(ref),
  );
  const forbidden = contract.forbiddenObservedRefs.some(
    expected => refKey(expected) === refKey(ref),
  );
  let allowed = contract.mode === 'on';
  if (contract.mode === 'selective') {
    allowed = selectedRefKeys(contract.selected).has(refKey(ref));
  }
  if (treatment && !exactTreatment) allowed = false;
  if (forbidden) allowed = false;
  if (!allowed) return {allowed: false};
  return {
    allowed: true,
    classification: treatment ? 'treatment' : 'ambient',
  };
}

export function isEvaluationInjectionAllowed(input: {
  category: RunInjectionCategory;
  id: string;
  contentHash: string;
}): boolean {
  return evaluationInjectionDecision(input).allowed;
}

export function registerEvaluationInjection(input: {
  category: RunInjectionCategory;
  id: string;
  contentHash: string;
  placement: string;
  projectionHash?: string;
  toolText?: string | readonly string[];
}): EvaluationInjectionDecision {
  if (input.projectionHash !== undefined && !/^[0-9a-f]{64}$/.test(input.projectionHash)) {
    throw new Error('evaluation_projection_hash_invalid');
  }
  const decision = evaluationInjectionDecision(input);
  if (!decision.allowed) return decision;
  const state = context.getStore();
  if (!state) return decision;
  const ref = normalizeRef(input);
  const sequence = state.nextSequence++;
  state.entries.push({
    sequence,
    ref,
    placement: input.placement,
    ...(input.projectionHash !== undefined ? {projectionHash: input.projectionHash} : {}),
    state: 'pending',
  });
  if (input.toolText !== undefined) bindEvaluationToolText(sequence, input.toolText);
  return {
    allowed: true,
    pendingSequence: sequence,
    classification: decision.classification,
  };
}

export function evaluationExposureCursor(): number {
  const state = context.getStore();
  return state?.nextSequence ?? 0;
}

export function commitEvaluationExposureSince(
  cursor: number,
  guarantee: Exclude<EvaluationExposureGuarantee, 'unavailable'>,
): void {
  const state = requireState();
  if (state.toolCall) throw new Error('evaluation_tool_exposure_requires_adapter_handoff');
  for (const entry of state.entries) {
    if (entry.sequence < cursor || entry.state !== 'pending') continue;
    // A model-request hook cannot publish a tool that never completed its adapter.
    if (entry.toolText !== undefined) continue;
    entry.state = 'committed';
    entry.guarantee = guarantee;
  }
}

export function bindEvaluationToolText(sequence: number | undefined, text: string | readonly string[]): void {
  if (sequence === undefined) return;
  const state = requireState();
  const entry = state.entries.find(candidate => candidate.sequence === sequence);
  const fragments = typeof text === 'string' ? [text] : [...text];
  if (!entry || entry.state !== 'pending' || fragments.length === 0 ||
    fragments.some(fragment => typeof fragment !== 'string' || !fragment.length)) {
    throw new Error('evaluation_tool_projection_binding_invalid');
  }
  entry.toolText = Object.freeze(fragments);
}

function includesRenderedText(text: readonly string[], fragment: string): boolean {
  const encoded = JSON.stringify(fragment).slice(1, -1);
  return text.some(value => value.includes(fragment) || value.includes(encoded));
}

/**
 * One adapter invocation owns one staging context, even when tools run concurrently.
 * Only a successful callback return publishes its final text handoff. Abort/error
 * paths return without committing. Adapter truncation does not change tool behavior;
 * incomplete proof is rejected later by the evaluation evidence contract.
 */
export async function withEvaluationToolHandoff<T>(
  callback: (handoff: {commit(text: string | readonly string[]): void}) => Promise<T>,
): Promise<T> {
  const parent = context.getStore();
  if (!parent) return callback({commit: () => {}});
  if (parent.sealed) throw new Error('evaluation_injection_context_sealed');
  const staged: EvaluationInjectionState = {contract: parent.contract, nextSequence: 0, entries: [], sealed: false, toolCall: true};
  let delivered = false;
  let handoffSequence: number | undefined;
  const fullyVisible = new Set<PendingExposure>();
  try {
    const result = await context.run(staged, () => callback({commit: text => {
      if (delivered) throw new Error('evaluation_tool_handoff_already_committed');
      const rendered = typeof text === 'string' ? [text] : text;
      for (const entry of staged.entries) {
        if (entry.state === 'discarded') continue;
        if (!entry.toolText?.length) throw new Error('evaluation_tool_projection_unbound');
        if (entry.toolText.every(fragment => includesRenderedText(rendered, fragment))) fullyVisible.add(entry);
      }
      delivered = true;
      handoffSequence = staged.nextSequence;
    }}));
    if (parent.sealed) throw new Error('evaluation_injection_context_sealed');
    if (delivered && handoffSequence !== staged.nextSequence) throw new Error('evaluation_tool_registration_after_handoff');
    for (const entry of staged.entries) {
      if (entry.state === 'discarded') continue;
      entry.state = !delivered ? 'discarded' : fullyVisible.has(entry) ? 'committed' : 'incomplete';
      if (entry.state === 'committed') entry.guarantee = 'sdk_handoff_observed';
      else delete entry.guarantee;
    }
    return result;
  } catch (error) {
    for (const entry of staged.entries) entry.state = 'discarded';
    throw error;
  } finally {
    staged.sealed = true;
    if (!parent.sealed) {
      for (const entry of staged.entries) parent.entries.push({...entry, sequence: parent.nextSequence++});
    }
  }
}

export function discardPendingEvaluationExposures(cursor = 0): void {
  const state = context.getStore();
  if (!state || state.sealed) return;
  for (const entry of state.entries) {
    if (entry.sequence >= cursor && entry.state === 'pending') {
      entry.state = 'discarded';
    }
  }
}

/** Binds newly queued references to the exact text the prompt builder receives. */
export function bindEvaluationPromptText(placement: string, text: string): string {
  const state = context.getStore();
  if (state && !state.sealed) {
    for (const entry of state.entries) {
      if (entry.state === 'pending' && entry.placement === placement && entry.promptText === undefined) {
        entry.promptText = text.trim();
      }
    }
  }
  return text;
}

/** Labels alone cannot prove that a combined quick/history segment contains a memory. */
export function reconcileEvaluationPromptExposure(prompt: string): string[] {
  const state = context.getStore();
  if (!state || state.sealed) return [];
  const placements = new Set<string>();
  for (const entry of state.entries) {
    if (entry.state !== 'pending' || !entry.placement.startsWith('system_prompt:')) continue;
    if (!entry.promptText) throw new Error('evaluation_memory_projection_unbound');
    const encoded = JSON.stringify(entry.promptText).slice(1, -1);
    if (!prompt.includes(encoded) && !prompt.includes(entry.promptText)) {
      entry.state = 'discarded';
      placements.add(entry.placement);
    }
  }
  return [...placements].filter(placement => !state.entries.some(entry =>
    entry.placement === placement && entry.state !== 'discarded'));
}

/** Prompt budget pruning cannot count an omitted segment as model exposure. */
export function discardPendingEvaluationPlacements(placements: readonly string[]): void {
  const state = context.getStore();
  if (!state || state.sealed) return;
  const removed = new Set(placements);
  for (const entry of state.entries) {
    if (entry.state === 'pending' && removed.has(entry.placement)) entry.state = 'discarded';
  }
}

function guaranteeRank(value: EvaluationExposureGuarantee): number {
  if (value === 'provider_request_observed') return 2;
  if (value === 'sdk_handoff_observed') return 1;
  return 0;
}

export function sealEvaluationExposureReceipt():
EvaluationExposureReceiptV1 {
  const state = requireState();
  discardPendingEvaluationExposures();
  state.sealed = true;
  const observed = state.entries
    .filter((entry): entry is PendingExposure & {
      guarantee: EvaluationExposureGuarantee;
    } => entry.state === 'committed' && entry.guarantee !== undefined)
    .map(entry => ({
      ...entry.ref,
      guarantee: entry.guarantee,
      placement: entry.placement,
      ...(entry.projectionHash !== undefined ? {projectionHash: entry.projectionHash} : {}),
    }))
    .sort((left, right) =>
      refKey(left).localeCompare(refKey(right))
      || left.placement.localeCompare(right.placement)
      || (left.projectionHash ?? '').localeCompare(right.projectionHash ?? '')
      || guaranteeRank(right.guarantee) - guaranteeRank(left.guarantee));
  const deduplicated = [...new Map(observed.map(entry => [
    `${refKey(entry)}\0${entry.placement}\0${entry.projectionHash ?? ''}`,
    entry,
  ])).values()];
  const observedHash = canonicalContentHash(deduplicated);
  const incompleteProjectionCount = state.entries.filter(entry => entry.state === 'incomplete').length;
  const withoutHash = {
    schemaVersion: 1 as const,
    role: state.contract.role,
    observed: deduplicated,
    observedHash,
    pendingDiscarded: state.entries.filter(
      entry => entry.state === 'discarded',
    ).length,
    ...(incompleteProjectionCount ? {incompleteProjectionCount} : {}),
    sealed: true as const,
  };
  return immutableCanonicalSnapshot({
    ...withoutHash,
    contentHash: canonicalContentHash(withoutHash),
  });
}

export function assertEvaluationExposureMatchesContract(input: {
  contract: EvaluationRoleInjectionContractV1;
  receipt: EvaluationExposureReceiptV1;
}): void {
  const {contractHash, ...contractWithoutHash} = input.contract;
  const {contentHash, ...receiptWithoutHash} = input.receipt;
  if (
    canonicalContentHash(contractWithoutHash) !== contractHash
    || canonicalContentHash(receiptWithoutHash) !== contentHash
    || input.receipt.observedHash
      !== canonicalContentHash(input.receipt.observed)
  ) {
    throw new Error('evaluation_exposure_receipt_hash_mismatch');
  }
  if (input.contract.role !== input.receipt.role) {
    throw new Error('evaluation_exposure_role_mismatch');
  }
  if (input.receipt.incompleteProjectionCount !== undefined) {
    if (!Number.isSafeInteger(input.receipt.incompleteProjectionCount) || input.receipt.incompleteProjectionCount <= 0) {
      throw new Error('evaluation_exposure_incomplete_count_invalid');
    }
    throw new Error('evaluation_exposure_projection_incomplete');
  }
  const observed = new Map<string, EvaluationObservedInjectionRefV1>();
  for (const entry of input.receipt.observed) {
    normalizeRef(entry);
    if (entry.projectionHash !== undefined && !/^[0-9a-f]{64}$/.test(entry.projectionHash)) {
      throw new Error('evaluation_projection_hash_invalid');
    }
    const key = refKey(entry);
    const existing = observed.get(key);
    if (
      !existing
      || guaranteeRank(entry.guarantee) > guaranteeRank(existing.guarantee)
    ) {
      observed.set(key, entry);
    }
  }
  const expectedKeys = new Set(
    [...input.contract.expectedObservedRefs, ...(input.contract.optionalObservedRefs ?? [])].map(entry => refKey(entry.ref)),
  );
  for (const expected of input.contract.expectedObservedRefs) {
    const actual = observed.get(refKey(expected.ref));
    if (
      !actual
      || guaranteeRank(actual.guarantee)
        < guaranteeRank(expected.minimumGuarantee)
    ) {
      throw new Error('evaluation_expected_exposure_missing');
    }
  }
  for (const optional of input.contract.optionalObservedRefs ?? []) {
    const actual = observed.get(refKey(optional.ref));
    if (actual && guaranteeRank(actual.guarantee) < guaranteeRank(optional.minimumGuarantee)) {
      throw new Error('evaluation_optional_exposure_guarantee_insufficient');
    }
  }
  if (input.contract.forbiddenObservedRefs.some(ref =>
    observed.has(refKey(ref)))) {
    throw new Error('evaluation_forbidden_exposure_observed');
  }
  const treatmentLogicalKeys = new Set(
    input.contract.reservedTreatmentNamespace.map(logicalKey),
  );
  if ([...observed.values()].some(entry =>
    treatmentLogicalKeys.has(logicalKey(entry))
    && !expectedKeys.has(refKey(entry)))) {
    throw new Error('evaluation_undeclared_treatment_exposure');
  }
}

export async function withEvaluationInjectionContext<T>(input: {
  contract: EvaluationRoleInjectionContractV1;
}, callback: () => Promise<T>): Promise<T> {
  const state: EvaluationInjectionState = {
    contract: input.contract,
    nextSequence: 0,
    entries: [],
    sealed: false,
  };
  return context.run(state, callback);
}

export function currentEvaluationInjectionContract():
EvaluationRoleInjectionContractV1 | undefined {
  return context.getStore()?.contract;
}

/** @internal Test seam. */
export const __testing = {
  logicalKey,
  refKey,
};
