// SPDX-License-Identifier: AGPL-3.0-or-later

import {isTraceTimestamp} from './skillBundle';
import type {TraceBounds} from './trace';

function isDecimalNs(value: unknown): value is string {
  return typeof value === 'string' && isTraceTimestamp(value);
}

export interface ObservedTraceInterval {
  startNs: string;
  endNs: string;
  startSecondsFromTraceStart: string;
  endSecondsFromTraceStart: string;
}

function decimalSeconds(offsetNs: bigint): string {
  const whole = offsetNs / 1_000_000_000n;
  const fraction = (offsetNs % 1_000_000_000n).toString().padStart(9, '0');
  return `${whole}.${fraction}`;
}

export function observedTraceInterval(
  row: Record<string, unknown>, bounds: TraceBounds,
): ObservedTraceInterval | undefined {
  const start = row.ts ?? row.start_ts;
  const duration = row.dur ?? row.dur_ns;
  let end = row.end_ts;
  if (!isDecimalNs(start)) return undefined;
  // A row with disagreeing absolute times or durations cannot identify a single event.
  if ((row.start_ts != null && row.start_ts !== start) ||
      (row.dur_ns != null && row.dur_ns !== duration)) return undefined;

  if (duration != null) {
    if (!isDecimalNs(duration)) return undefined;
    const calculated = (BigInt(start) + BigInt(duration)).toString();
    if (end != null && end !== calculated) return undefined;
    end = calculated;
  }
  if (!isDecimalNs(end)) return undefined;
  const traceStart = BigInt(bounds.start_ns);
  const startNs = BigInt(start);
  const endNs = BigInt(end);
  if (endNs <= startNs || startNs < traceStart || endNs > BigInt(bounds.end_ns)) return undefined;
  return {startNs: start, endNs: end, startSecondsFromTraceStart: decimalSeconds(startNs - traceStart),
    endSecondsFromTraceStart: decimalSeconds(endNs - traceStart)};
}
