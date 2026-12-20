// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {loadPromptTemplate, renderTemplate} from '../agentv3/strategyLoader';
import type {OutputLanguage} from '../agentv3/outputLanguage';
import {projectToolResultForExternalSurface} from '../services/rag/toolResultProjectionFilter';
import {decodeRuntimeToolResult, readRuntimeToolResultFacts} from './runtimeToolResult';
import type {RuntimeToolObserver} from './runtimeToolObserver';
import type {AnalysisTurnIntent} from './analysisTurnIntent';
import {buildNativeOutputCompletionPrompt} from './runtimeConclusionProtocol';

/** The last model call belongs to delivery; one-turn configurations cannot add a call. */
export function resolveRuntimeTurnBudget(maxTurns: number) {
  const totalTurns = Number.isSafeInteger(maxTurns) && maxTurns > 0 ? maxTurns : 1;
  const deliveryTurns: 0 | 1 = totalTurns > 1 ? 1 : 0;
  return {totalTurns, acquisitionTurns: totalTurns - deliveryTurns, deliveryTurns};
}

function boundedText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const bytes = Buffer.from(text);
  // Remove a partial UTF-8 codepoint as well as explicitly label the omission.
  return `${bytes.subarray(0, Math.max(0, maxBytes - 40)).toString('utf8').replace(/\uFFFD$/u, '')}\n[omitted: byte budget]`;
}

/** Keep JSON values intact; a truncated string is visibly an excerpt, never a full value. */
function boundedValue(value: unknown, state: {nodes: number; omitted: number}, depth = 0): unknown {
  if (++state.nodes > 300 || depth > 8) { state.omitted++; return '[omitted: structure budget]'; }
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > 1600) state.omitted++;
    return boundedText(value, 1600);
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const result = value.slice(0, 16).map(item => boundedValue(item, state, depth + 1));
    if (value.length > 16) { state.omitted += value.length - 16; result.push(`[omitted: ${value.length - 16} items]`); }
    return result;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    const result: Record<string, unknown> = {};
    for (const [key, item] of entries.slice(0, 32)) result[boundedText(key, 200)] = boundedValue(item, state, depth + 1);
    if (entries.length > 32) { state.omitted += entries.length - 32; result.__omittedFields = entries.length - 32; }
    return result;
  }
  return undefined;
}

interface DeliveryPromptInput {
  query: string;
  priorConclusion: string;
  outputLanguage?: OutputLanguage;
}

interface ToolExcerpt {
  toolCallId: string;
  toolName: string;
  state: 'pending' | 'returned' | 'failed';
  resultFacts?: ReturnType<typeof readRuntimeToolResultFacts>;
  returnedData?: unknown;
  omittedValues?: number;
}

// Only the projected result identifies a side. Arguments, call order and
// tool narration cannot establish that a particular trace returned rows.
function pairedSqlSide(entry: ToolExcerpt): 'current' | 'reference' | 'both' | undefined {
  if (entry.toolName !== 'execute_sql_on' || entry.state !== 'returned' ||
      entry.resultFacts?.success !== true) return undefined;
  const data = entry.returnedData as Record<string, unknown> | undefined;
  if (data?.trace === 'both') {
    const groups = data.comparison as Record<string, {rows?: unknown[]}> | undefined;
    const rows = groups?.matched?.rows;
    return Array.isArray(rows) && rows.length ? 'both' : undefined;
  }
  if (!Array.isArray(data?.rows) || !data.rows.length) return undefined;
  return data.traceSide === 'current' || data.traceSide === 'reference' ? data.traceSide : undefined;
}

/**
 * Ephemeral, returned-data excerpts from this run. This is deliberately neither
 * SDK history nor a verification store, and must not be logged or persisted.
 */
export function createRuntimeTurnCloseoutTape(options: {maxBytes?: number} = {}) {
  const maxBytes = Math.max(4096, Math.min(options.maxBytes ?? 24 * 1024, 64 * 1024));
  const entries = new Map<string, ToolExcerpt>();
  let omittedCalls = 0;
  let omittedPendingStarts = 0;
  let unavailableResults = 0;
  const envelope = (rows = [...entries.values()]) => ({kind: 'current_run_returned_data_excerpts',
    completeTranscript: false, verified: false, modelConsumptionKnown: false,
    omittedCalls, ...(omittedPendingStarts ? {omittedPendingStarts} : {}), unavailableResults, entries: rows});
  const exceedsBudget = () => entries.size > 32 || Buffer.byteLength(JSON.stringify(envelope())) > maxBytes;
  const trim = () => {
    if (!exceedsBudget()) return;
    // Preserve the opening measurements as well as the latest drill-down
    // from each pane. A long investigation can otherwise evict one side
    // entirely. All excerpts remain subject to the same hard size limits.
    const records = [...entries.values()];
    const first = new Map<string, ToolExcerpt>();
    const latest = new Map<string, ToolExcerpt>();
    for (const entry of records) {
      const usable = entry.state === 'returned' && entry.returnedData !== undefined && entry.resultFacts?.success !== false;
      const side = pairedSqlSide(entry);
      if (side && !first.has(side)) first.set(side, entry);
      latest.set(`${entry.toolName}:${side ?? (usable ? 'data' : 'status')}`, entry);
    }
    const opening = new Set(first.values());
    const representatives = new Set(latest.values());
    const evictionOrder = [
      ...records.filter(row => !representatives.has(row) && !opening.has(row)),
      ...records.filter(row => representatives.has(row) && !opening.has(row)),
      ...opening,
    ];
    for (const entry of evictionOrder) {
      entries.delete(entry.toolCallId);
      // A pending invocation may still return; do not count the missing start
      // as an omitted terminal call as well.
      if (entry.state === 'pending') omittedPendingStarts++;
      else omittedCalls++;
      if (!exceedsBudget()) break;
    }
  };
  const observe: RuntimeToolObserver = event => {
    if (event.role === 'final_candidate_submission') return;
    const toolCallId = boundedText(event.toolCallId, 200);
    const toolName = boundedText(event.toolName, 200);
    // Order by the actual observation, including an out-of-order completion.
    entries.delete(toolCallId);
    if (event.phase === 'started') {
      entries.set(toolCallId, {toolCallId, toolName, state: 'pending'});
    } else if (event.phase === 'failed') {
      // Exceptions can contain credentials or private source. Only the outcome is retained.
      entries.set(toolCallId, {toolCallId, toolName, state: 'failed'});
    } else {
      try {
        const resultFacts = readRuntimeToolResultFacts(event.result);
        const projected = projectToolResultForExternalSurface(toolName, event.result);
        const decoded = decodeRuntimeToolResult(projected);
        const bounds = {nodes: 0, omitted: 0};
        const returnedData = boundedValue(decoded.body ?? projected, bounds);
        const entry: ToolExcerpt = {toolCallId, toolName, state: 'returned', resultFacts,
          returnedData, ...(bounds.omitted ? {omittedValues: bounds.omitted} : {})};
        // A single oversized excerpt cannot fit even in an empty tape.
        if (Buffer.byteLength(JSON.stringify(envelope([entry]))) > maxBytes) {
          delete entry.returnedData;
          entry.omittedValues = bounds.omitted + 1;
          // A producer receipt can itself exceed the full allowance.
          if (Buffer.byteLength(JSON.stringify(envelope([entry]))) > maxBytes) {
            omittedCalls++;
            trim();
            return;
          }
        }
        entries.set(toolCallId, entry);
      } catch {
        unavailableResults++;
        entries.set(toolCallId, {toolCallId, toolName, state: 'returned', omittedValues: 1});
      }
    }
    trim();
  };
  /** At least one call returned data that survived projection; an unreadable result gives a delivery call nothing. */
  const hasReturnedData = () => [...entries.values()].some(entry => entry.state === 'returned' && entry.returnedData !== undefined);
  const render = (templateName: string, input: DeliveryPromptInput,
    extra: Record<string, string> = {}): string | undefined => {
    let template: string | undefined;
    try { template = loadPromptTemplate(`${templateName}-${input.outputLanguage === 'en' ? 'en' : 'zh'}`); }
    catch { return undefined; }
    if (!template?.trim()) return undefined;
    return renderTemplate(template.replace(/<!--[\s\S]*?-->/g, '').trim(), {
      ...extra,
      original_query: boundedText(input.query, 6000),
      prior_conclusion: boundedText(input.priorConclusion, 8000),
      returned_data: JSON.stringify(envelope()),
    });
  };
  const buildPrompt = (input: DeliveryPromptInput & {
    /** Which acquisition budget ran out; the delivery call is the same for all. */
    budgetExhausted?: 'turn_limit' | 'context_limit' | 'timeout' | 'user_requested';
  }): string | undefined => render('prompt-runtime-turn-closeout', input,
    {budget_exhausted: input.budgetExhausted ?? 'turn_limit'});
  /**
   * A completed run whose final reply had no answer body (only a stray machine segment,
   * or nothing): the one delivery call writes the body from the same returned
   * data. Without returned data there is nothing to answer from, so no prompt.
   */
  const buildEmptyBodyPrompt = (input: DeliveryPromptInput): string | undefined =>
    hasReturnedData() ? render('prompt-runtime-empty-body-continuation', input) : undefined;
  const buildOutputLimitPrompt = (input: DeliveryPromptInput & {intent: AnalysisTurnIntent}): string | undefined => {
    if (!hasReturnedData() || input.priorConclusion.trim()) return undefined;
    return buildNativeOutputCompletionPrompt({candidate: input.priorConclusion, intent: input.intent,
      outputLanguage: input.outputLanguage ?? 'zh-CN',
      issues: [{type: 'missing_check', severity: 'error', recoveryKind: 'continue_output',
        message: JSON.stringify({nativeCompletion: {status: 'incomplete', reason: 'output_limit'},
          originalQuery: boundedText(input.query, 6000), returnedData: envelope()})}],
    });
  };
  return {observe, buildPrompt, buildEmptyBodyPrompt, buildOutputLimitPrompt, hasReturnedData};
}
