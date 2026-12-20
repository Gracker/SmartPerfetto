// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {MODEL_ROW_PAGE_MAX_BYTES, serializedByteLength} from '../agentRuntime/runtimeLimits';
import type {DisplayResult} from '../services/skillEngine/types';
import {scopeMetadata, type EvidenceScopeMetadata, type EvidenceScopeProvenanceV1} from '../types/identityContract';
import {localize, type OutputLanguage} from './outputLanguage';

interface Step extends EvidenceScopeMetadata {
  stepId: string;
  executionStatus?: DisplayResult['executionStatus'];
  rowCount: number;
  columns: string[];
  artifactId?: string;
}

interface Side {
  steps: Step[];
  success: boolean;
  scopeProvenance?: EvidenceScopeProvenanceV1;
}

/** Repeated step ids are ambiguous, even when both sides have the same number of iterations. */
function indexSteps(steps: Step[]) {
  const byId = new Map<string, Step | undefined>();
  for (const step of steps) byId.set(step.stepId, byId.has(step.stepId) ? undefined : step);
  return byId;
}

function observedColumns(step: Step | undefined) {
  if (!step?.rowCount || (step.executionStatus && step.executionStatus !== 'observed')) return undefined;
  const columns = new Set(step.columns);
  return columns.size && columns.size === step.columns.length ? columns : undefined;
}

/** Align schemas only. A column match never pairs individual rows by rank. */
function compareStepSchemas(current: Side, reference: Side, language: OutputLanguage) {
  const baseline = indexSteps(current.steps);
  const comparison = indexSteps(reference.steps);
  const comparableSteps: string[] = [];
  const incompatibleSteps: string[] = [];
  for (const id of new Set([...baseline.keys(), ...comparison.keys()])) {
    if (!comparison.has(id)) {
      incompatibleSteps.push(`${id} ${localize(language, '(仅基线 Trace)', '(baseline trace only)')}`);
    } else if (!baseline.has(id)) {
      incompatibleSteps.push(`${id} ${localize(language, '(仅对比 Trace)', '(comparison trace only)')}`);
    } else {
      const left = observedColumns(baseline.get(id));
      const right = observedColumns(comparison.get(id));
      if (current.success && reference.success && left && right &&
          left.size === right.size && [...left].every(column => right.has(column))) {
        comparableSteps.push(id);
      } else {
        incompatibleSteps.push(id);
      }
    }
  }
  return {comparableSteps, incompatibleSteps: incompatibleSteps.length ? incompatibleSteps : undefined};
}

// Repeated field-level scope and column lists can fill the model transport
// before the reference half. Only fold exact duplicates on the same side.
// Full scope, columns and data stay on each artifact and emitted envelope.
function compactSide(side: Side) {
  const scope = scopeMetadata(side.scopeProvenance).scopeProvenance;
  const entries = new Map(scope?.entries.map((entry, index) => [JSON.stringify(entry), index]));
  return {...side, steps: side.steps.map(step => {
    const {columns, scopeProvenance, appliedProcessScope, ...locator} = step;
    const indexes = scopeProvenance?.entries.map(entry => entries.get(JSON.stringify(entry)));
    return {
      ...locator,
      ...(step.artifactId ? {columnCount: columns.length} : {columns}),
      ...(indexes?.length && indexes.every(index => index !== undefined) && !scopeProvenance?.invalid
        ? {scopeEntryIndexes: indexes}
        : {scopeProvenance, appliedProcessScope}),
    };
  })};
}

export function pairedSkillResponse<T extends {current: Side; reference: Side; hint: string}>(
  result: T, language: OutputLanguage,
) {
  const alignment = compareStepSchemas(result.current, result.reference, language);
  const body = {...result, alignment};
  // Leave room for the runtime receipt and tool guidance.
  if (serializedByteLength(body) <= MODEL_ROW_PAGE_MAX_BYTES - 2048) return body;
  return {
    ...body,
    current: compactSide(result.current),
    reference: compactSide(result.reference),
    compactSteps: true,
    hint: result.hint + ' ' + localize(language,
      'scopeEntryIndexes 从零索引本侧 scopeProvenance.entries。列与明细按侧用 artifactId 获取。',
      'scopeEntryIndexes index this side’s scopeProvenance.entries from zero. Fetch columns and rows by side-specific artifactId.'),
  };
}
