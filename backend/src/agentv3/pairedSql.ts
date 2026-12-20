// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {serializedByteLength} from '../agentRuntime/runtimeLimits';
import {structuralSqlTokens, tokensAreReadOnly} from '../services/skillEngine/sqlStructure';
import type {QueryResult} from '../services/traceProcessorService';

type Side = 'current' | 'reference';
type Key = Array<string | number>;
type Values = Array<number | null>;
interface Group {
  key: Key;
  index: number;
  values: Values;
}

// These are limits on joining already aggregated results, not SQL LIMITs.
// Cutting off either input before joining would invent one-sided differences.
export const MAX_COMPARISON_GROUPS = 50_000;
const MAX_GROUP_BYTES = 1024;

export function pairedQueryError(sql: string) {
  const tokens = structuralSqlTokens(sql, {cache: false});
  if (!tokensAreReadOnly(tokens)) return 'comparison_requires_read_only_select';
  // A window selector inside a CTE may legitimately use LIMIT 1. Applying
  // LIMIT to either final ranking before the join would lose counterparts.
  let depth = 0;
  for (const token of tokens) {
    if (token.kind === 'punct' && token.text === '(') depth++;
    if (token.kind === 'punct' && token.text === ')') depth--;
    if (depth === 0 && token.kind === 'word' && token.text === 'LIMIT') return 'remove_outer_limit_before_comparing';
  }
  return undefined;
}

export function validComparisonColumns(keys: unknown, metrics: unknown): boolean {
  if (!Array.isArray(keys) || !Array.isArray(metrics) || !metrics.length || metrics.length > 8 || keys.length > 6) return false;
  const fields = [...keys, ...metrics];
  return new Set(fields).size === fields.length &&
    fields.every(field => typeof field === 'string' && field.trim() && field.length <= 128);
}

function usableNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}

function indexGroups(table: QueryResult, side: Side, keys: string[], metrics: string[]) {
  const columns = [...keys, ...metrics];
  const indexes = columns.map(name => table.columns.indexOf(name));
  for (const [i, column] of columns.entries()) {
    if (indexes[i] === -1) return {error: 'missing_column', side, column};
    if (table.columns.lastIndexOf(column) !== indexes[i]) return {error: 'ambiguous_column', side, column};
  }
  const groups = new Map<string, Group>();
  let keyBytes = 0;
  for (const [index, row] of table.rows.entries()) {
    const key: Key = [];
    const values: Values = [];
    for (const [i, field] of indexes.entries()) {
      const value: unknown = row[field];
      if (i < keys.length) {
        if (typeof value !== 'string' && !usableNumber(value)) return {error: 'invalid_key', side, index, column: keys[i]};
        key.push(value);
      } else {
        if (value !== null && !usableNumber(value)) return {error: 'invalid_metric', side, index, column: columns[i]};
        values.push(value);
      }
    }
    const id = JSON.stringify(key);
    const bytes = Buffer.byteLength(id);
    if (bytes > MAX_GROUP_BYTES) return {error: 'oversized_key', side, index};
    keyBytes += bytes;
    if (keyBytes > 8 * 1024 * 1024) return {error: 'aggregate_before_comparing', side};
    const previous = groups.get(id);
    if (previous) return {error: 'duplicate_key', side, index, firstIndex: previous.index};
    groups.set(id, {key, index, values});
  }
  return {groups};
}

function ranked<T>(rows: T[], metrics: string[], values: (row: T) => Values) {
  const magnitude = (row: T, index: number) => {
    const value = values(row)[index];
    return value === null ? -1 : Math.abs(value);
  };
  rows.sort((a, b) => magnitude(b, 0) - magnitude(a, 0));
  const preview: T[] = [];
  let bytes = 0;
  for (const row of rows) {
    bytes += serializedByteLength(row);
    if (bytes > 4096 || preview.length === 12) break;
    preview.push(row);
  }

  // Large duration changes can have small count changes and vice versa.
  // Surface the other metrics' leaders without repeating a query or a row.
  const seen = new Set(preview);
  const additionalLeaders = [];
  let remaining = 4096;
  for (let index = 1; index < metrics.length && seen.size < rows.length && remaining > 0; index++) {
    const top: T[] = [];
    for (const row of rows) {
      const score = magnitude(row, index);
      if (score <= 0 || (top.length === 3 && score <= magnitude(top[2], index))) continue;
      top.push(row);
      top.sort((a, b) => magnitude(b, index) - magnitude(a, index));
      if (top.length > 3) top.pop();
    }
    for (const [rank, row] of top.entries()) {
      if (seen.has(row)) continue;
      const entry = {metric: metrics[index], rank: rank + 1, row};
      remaining -= serializedByteLength(entry);
      if (remaining < 0) break;
      additionalLeaders.push(entry);
      seen.add(row);
    }
  }
  return {count: rows.length, omitted: rows.length - seen.size, rows: preview,
    ...(additionalLeaders.length ? {additionalLeaders} : {})};
}

/** Full outer join on explicit semantic keys, never rank, position, or an inferred id. */
export function compareSqlGroups(current: QueryResult, reference: QueryResult, keys: string[], metrics: string[]) {
  const left = indexGroups(current, 'current', keys, metrics);
  if (!left.groups) return left;
  const right = indexGroups(reference, 'reference', keys, metrics);
  if (!right.groups) return right;
  const matched = [];
  const currentOnly = [];
  for (const [id, row] of left.groups) {
    const baseline = {key: row.key, currentIndex: row.index, current: row.values};
    const peer = right.groups.get(id);
    if (!peer) {
      currentOnly.push(baseline);
      continue;
    }
    right.groups.delete(id);
    const delta = row.values.map((value, i) => {
      const other = peer.values[i];
      return value === null || other === null ? null : other - value;
    });
    if (delta.some(value => value !== null && !usableNumber(value))) return {error: 'unsafe_delta', currentIndex: row.index};
    matched.push({...baseline, referenceIndex: peer.index, reference: peer.values, delta});
  }
  const referenceOnly = Array.from(right.groups.values(), row =>
    ({key: row.key, referenceIndex: row.index, reference: row.values}));
  return {comparison: {
    direction: 'reference-current', keys, metrics, rankedByAbsolute: metrics[0], scope: 'returned_groups_only',
    matched: ranked(matched, metrics, row => row.delta),
    currentOnly: ranked(currentOnly, metrics, row => row.current),
    referenceOnly: ranked(referenceOnly, metrics, row => row.reference),
  }};
}
