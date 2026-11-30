// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomUUID} from 'node:crypto';
import type {ObservedTraceInterval} from './traceReference';

type Row = Record<string, unknown>;
export interface ChatEvidence {
  queryId?: string;
  status?: string;
  rowCount?: number;
  rows?: Row[];
  truncated?: boolean;
  timelineIntervals?: (ObservedTraceInterval & {rowIndex: number})[];
}
interface SkillEvidence {skillId?: string; status?: string; evidence: ChatEvidence[]; truncated?: boolean}

export const TOOL_RESULT_LIMIT = 20_000;

/** Holds only already-authorized native projections, for the lifetime of one Pi turn. */
export class EvidencePages {
  private readonly retained = new Map<string, ChatEvidence[]>();

  project(result: ChatEvidence | SkillEvidence) {
    if (JSON.stringify(result).length <= TOOL_RESULT_LIMIT) return result;
    const resultId = randomUUID();
    const evidence = 'evidence' in result ? result.evidence : [result];
    // The native runner already bounds each projection; evict older handles within this turn.
    if (this.retained.size >= 4) this.retained.delete(this.retained.keys().next().value!);
    this.retained.set(resultId, evidence);
    const summary = {
      ...('evidence' in result ? {skillId: result.skillId, status: result.status, sourceTruncated: result.truncated} : {}),
      resultId, truncated: true,
      evidence: evidence.map(({queryId, status, rowCount, rows, truncated, timelineIntervals}, evidenceIndex) => ({
        evidenceIndex, queryId, status, rowCount, retainedRows: rows?.length ?? 0,
        sourceTruncated: truncated, timelineIntervals, rows: [] as Row[],
      })),
    };
    // Offer a representative row from each step before filling the remaining space.
    let remaining = TOOL_RESULT_LIMIT - JSON.stringify(summary).length;
    const maxRows = Math.max(0, ...summary.evidence.map(item => item.retainedRows));
    for (let i = 0; i < maxRows; i++) {
      for (const item of summary.evidence) {
        const row = evidence[item.evidenceIndex].rows?.[i];
        if (!row || item.rows.length !== i) continue;
        const size = JSON.stringify(row).length + 1;
        if (size > remaining) continue;
        item.rows.push(row);
        remaining -= size;
      }
    }
    return summary;
  }

  read(resultId: string, evidenceIndex: number, rowOffset: number, columnOffset: number) {
    const evidence = this.retained.get(resultId)?.[evidenceIndex];
    if (!evidence) throw new Error('RESULT_UNAVAILABLE');
    const source = evidence.rows ?? [];
    if (rowOffset > source.length || (columnOffset > 0 &&
        (!source[rowOffset] || columnOffset >= Object.keys(source[rowOffset]).length))) {
      throw new Error('INVALID_RESULT_OFFSET');
    }
    const rows: Row[] = [];
    // Leave room for identifiers and continuation offsets. Each native field is itself bounded.
    let remaining = TOOL_RESULT_LIMIT - 1024 - JSON.stringify(evidence.timelineIntervals ?? []).length;
    let nextRow = rowOffset;
    let nextColumn = columnOffset;
    while (nextRow < source.length) {
      const fields = Object.entries(source[nextRow]).slice(nextColumn);
      const row: Row = Object.fromEntries(fields);
      const size = JSON.stringify(row).length + 1;
      if (size > remaining) {
        if (!rows.length) {
          const page: [string, unknown][] = [];
          for (const field of fields) {
            const cost = JSON.stringify(Object.fromEntries([field])).length + 1;
            if (cost > remaining) break;
            page.push(field);
            remaining -= cost;
          }
          if (!page.length) throw new Error('TOOL_RESULT_TOO_LARGE');
          rows.push(Object.fromEntries(page));
          nextColumn += page.length;
        }
        break;
      }
      rows.push(row);
      remaining -= size;
      nextRow++;
      nextColumn = 0;
    }
    return {
      queryId: evidence.queryId, status: evidence.status, rowCount: evidence.rowCount,
      sourceTruncated: evidence.truncated, rowOffset, columnOffset, rows,
      timelineIntervals: evidence.timelineIntervals?.filter(({rowIndex}) => rowIndex >= rowOffset && rowIndex < rowOffset + rows.length),
      ...(nextRow < source.length ? {nextRowOffset: nextRow, nextColumnOffset: nextColumn} : {}),
    };
  }
}
