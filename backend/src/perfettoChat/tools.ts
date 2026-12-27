// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomUUID} from 'node:crypto';
import {EvidencePages, TOOL_RESULT_LIMIT, type ChatEvidence} from './evidencePages';
import type {ChatTool} from './piSession';
import {runStandardSkill, type RunnerMode} from './runner';
import {describeSkillCatalog, discoverPerfetto, readSkillResource, type Bundle, type SkillRuntime} from './skillBundle';
import type {TraceBounds} from './trace';
import {observedTraceInterval} from './traceReference';

export interface TraceReference {
  referenceId: string;
  toolCallId: string;
  traceId: string;
  label: string;
  startNs: string;
  endNs: string;
}

export interface ProbeResult { bounds: TraceBounds }
function content(result: unknown, hasTraceEvidence = false, skillDocument = false) {
  const text = JSON.stringify(result);
  return {
    content: [{type: 'text' as const, text: text.length <= TOOL_RESULT_LIMIT ? text :
      JSON.stringify({error: 'TOOL_RESULT_TOO_LARGE'})}],
    details: text.length <= TOOL_RESULT_LIMIT ? {
      ...(hasTraceEvidence ? {nativeQueryEvidence: true} : {}), ...(skillDocument ? {skillDocument: true} : {}),
    } : {},
  };
}

// Keep this browser projection separate from model context and native rows.
export interface QueryReceipt {queryId: string; rowCount: number}

function queryReceipt(item: ChatEvidence): QueryReceipt | undefined {
  const {queryId, rowCount, rows, status} = item;
  if (typeof queryId !== 'string' || queryId.length > 160 || !/^[\w-]+\/[\w.-]+$/.test(queryId) ||
      typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || !Array.isArray(rows)) return;
  const empty = status === 'empty' && rowCount === 0 && rows.length === 0;
  const observed = status === 'observed' && rows.length > 0 && rowCount >= rows.length;
  return empty || observed ? {queryId, rowCount} : undefined;
}

interface ToolOptions {
  bundle?: Bundle;
  getTrace?(): Promise<{id: string; file: string; runtime: SkillRuntime; probe: ProbeResult}>;
  signal: AbortSignal;
  authorize(): Promise<void>;
  onBudgetExceeded(): void;
  onTool(name: string): void;
  onResults(traceId: string, queries: QueryReceipt[]): void;
  onReference(reference: TraceReference): void;
}

export function makeChatTools({bundle, getTrace, signal, authorize, onBudgetExceeded, onTool, onReference, onResults}: ToolOptions): ChatTool[] {
  if (!bundle) return [];
  type Params = Record<string, unknown>;
  let toolCalls = 0;
  let references = 0;
  function tool(name: string, description: string, properties: object, required: string[],
    run: (params: Params, id: string) => Promise<unknown>,
    nativeEvidence = false,
  ): ChatTool {
    return {
      name, label: name, description, traceResult: nativeEvidence,
      parameters: {type: 'object', properties, required, additionalProperties: false} as ChatTool['parameters'],
      async execute(id, params: Params) {
        try {
          await authorize();
          signal.throwIfAborted();
          if (++toolCalls > 24) {
            onBudgetExceeded();
            throw new Error('TOOL_BUDGET_EXCEEDED');
          }
          onTool(name);
          const result = await run(params, id);
          await authorize();
          signal.throwIfAborted();
          return content(result, nativeEvidence && hasQueryEvidence(result),
            name === 'read_perfetto_resource' && params.path !== 'catalog');
        } catch (error) {
          signal.throwIfAborted();
          const code = error instanceof Error ? error.message : '';
          return content({
            error: /^([A-Z]+_)+[A-Z]+$/.test(code) ? code : 'TOOL_UNAVAILABLE',
            ...(code === 'QUERY_REQUIRES_WORKFLOW' ? {
              hint: 'Use run_perfetto_skill with the Skill ID before the slash and its declared inputs. This step needs the context of its workflow.',
            } : ['UNKNOWN_SKILL_OR_QUERY', 'INVALID_SKILL_PARAMETER'].includes(code) ? {
              hint: 'Call discover_perfetto with {"search":""} to browse or use one English topic as search. Copy an exact returned id and bind its declared parameters.',
            } : ['RESOURCE_UNAVAILABLE', 'INVALID_RESOURCE_REQUEST'].includes(code) ? {
              hint: 'Read an exact file with read_perfetto_resource({"path":"SKILL.md"}). For query or Skill lookup call discover_perfetto({"search":""}) or search with one English topic.',
            } : {}),
          });
        }
      },
    };
  }
  const tools = [tool('discover_perfetto',
    'Find workflow guides, executable Perfetto Skills and standalone queries. Read guides[].path with read_perfetto_resource for methodology, SQL or recording advice. Guides are not measurements. Search by exact trace label, short English topic or Chinese title keyword. Empty search browses. Copy a returned queries[].id to query_trace; parameters lists every binding, nullableParameters accepts null. For a workflow use skills[].id with run_perfetto_skill.',
    {search: {type: 'string'}, offset: {type: 'integer', minimum: 0}}, ['search'],
    async ({search, offset = 0}) => {
      if (typeof search !== 'string' || search.length > 100 || !validOffset(offset)) throw new Error('INVALID_RESOURCE_REQUEST');
      return discoverPerfetto(bundle, search, offset);
    }),
  tool('read_perfetto_resource',
    'Read SKILL.md or an exact relative bundle file path from the Skill documentation. To find executable queries by topic use discover_perfetto. Supply nextOffset to continue a long resource.',
    {path: {type: 'string'}, offset: {type: 'integer', minimum: 0},
      skillId: {type: 'string'}, prefix: {type: 'string'}}, ['path'],
    async ({path, offset = 0, skillId, prefix = ''}) => {
      if (typeof path !== 'string' || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
          (skillId !== undefined && (typeof skillId !== 'string' || skillId.length > 100)) ||
          typeof prefix !== 'string' || prefix.length > 100) {
        throw new Error('INVALID_RESOURCE_REQUEST');
      }
      if (path === 'catalog') return describeSkillCatalog(bundle, skillId, prefix, offset);
      return readSkillResource(bundle, path, offset);
    },
  )];
  const attachedTrace = getTrace;
  if (!attachedTrace) return tools;
  const pages = new EvidencePages();
  tools.push(tool('read_perfetto_result',
    'Read retained native rows from a truncated result of this turn without re-running SQL. Use resultId and evidenceIndex from the summary and pass nextRowOffset/nextColumnOffset as rowOffset/columnOffset to continue.',
    {resultId: {type: 'string'}, evidenceIndex: {type: 'integer', minimum: 0},
      rowOffset: {type: 'integer', minimum: 0}, columnOffset: {type: 'integer', minimum: 0}},
    ['resultId', 'evidenceIndex'], async ({resultId, evidenceIndex, rowOffset = 0, columnOffset = 0}) => {
      if (typeof resultId !== 'string' || !validOffset(evidenceIndex) ||
          !validOffset(rowOffset) || !validOffset(columnOffset)) throw new Error('INVALID_RESULT_OFFSET');
      return pages.read(resultId, evidenceIndex, rowOffset, columnOffset);
    }, true));
  tools.push(tool('probe_trace', 'Read trace bounds and recorded Perfetto capabilities.', {}, [],
    async () => (await attachedTrace()).probe, true));
  // Pi may request several tools in one assistant message. Keep native work
  // serial for this turn even when its tool executor starts calls concurrently.
  let nativeQueue = Promise.resolve();
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = nativeQueue.then(() => {
      signal.throwIfAborted();
      return run();
    });
    nativeQueue = result.then(() => undefined, () => undefined);
    return result;
  }
  const addExecutionTool = (mode: Exclude<RunnerMode, 'probe'>, name: string, description: string) => {
    tools.push(tool(name, description,
      {id: {type: 'string'}, parameters: {
        type: 'object',
        additionalProperties: {anyOf: [
          {type: 'string'}, {type: 'number'}, {type: 'boolean'},
          ...(mode === 'query' ? [{type: 'null'}] : []),
          {type: 'array', items: {anyOf: [{type: 'string'}, {type: 'number'}, {type: 'boolean'}]}},
        ]},
      }}, ['id'], async ({id, parameters = {}}, toolCallId) => enqueue(async () => {
        if (typeof id !== 'string' || id.length > 160 || !parameters ||
            typeof parameters !== 'object' || Array.isArray(parameters) || Object.keys(parameters).length > 30) {
          throw new Error('INVALID_SKILL_PARAMETER');
        }
        await authorize();
        const trace = await attachedTrace();
        const result = await runStandardSkill(trace.runtime, trace.file, mode, id,
          parameters as Record<string, unknown>, signal) as ChatEvidence | {evidence: ChatEvidence[]};
        await authorize();
        signal.throwIfAborted();
        const evidence = 'evidence' in result ? result.evidence : [result];
        const queries = evidence.map(queryReceipt).filter(receipt => receipt !== undefined);
        if (queries.length) onResults(trace.id, queries);
        for (const item of evidence) {
          if (!item.queryId || !item.rows || item.status !== 'observed') continue;
          for (const [rowIndex, row] of item.rows.entries()) {
            const interval = observedTraceInterval(row, trace.probe.bounds);
            if (!interval) continue;
            if (references >= 24 || (item.timelineIntervals?.length ?? 0) >= 3) {
              // Keep offsets with unlinked rows so paging budgets account for
              // them without adding Viewer links or overwriting native columns.
              const {startSecondsFromTraceStart, endSecondsFromTraceStart} = interval;
              if (!('traceRelativeTime' in row)) {
                item.rows[rowIndex] = {...row, traceRelativeTime: {startSecondsFromTraceStart, endSecondsFromTraceStart}};
              }
              continue;
            }
            references++;
            (item.timelineIntervals ??= []).push({rowIndex, ...interval});
            onReference({referenceId: randomUUID(), toolCallId, traceId: trace.id,
              label: item.queryId, startNs: interval.startNs, endNs: interval.endNs});
          }
        }
        return pages.project(result);
      }), true,
    ));
  };
  addExecutionTool('query', 'query_trace',
    'Run one standard Perfetto manifest query by SKILL/STEP. Bind its declared parameters explicitly. Use null only for a catalog-listed nullable parameter you intend to leave unset. Pass absolute ns timestamps as decimal strings.');
  addExecutionTool('skill', 'run_perfetto_skill',
    'Run a complete exported standard Perfetto Skill by Skill ID. Use declared inputs. Pass absolute ns timestamps as decimal strings.');
  return tools;
}

function validOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasQueryEvidence(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const items = 'evidence' in result && Array.isArray(result.evidence) ? result.evidence : [result];
  return items.some(item => (item.status === 'observed' && Array.isArray(item.rows) && item.rows.length > 0) ||
    (item.status === 'empty' && queryReceipt(item)?.rowCount === 0));
}
