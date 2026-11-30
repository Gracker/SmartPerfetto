// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {AsyncLocalStorage} from 'async_hooks';

interface MemoryEvaluationSnapshot {
  scoringClockMs: number;
  corpusHash: string;
}

const context = new AsyncLocalStorage<Readonly<MemoryEvaluationSnapshot>>();

/** Freezes scoring time, never the execution deadline or current authorization. */
export function memoryEvaluationNow(): number {
  return context.getStore()?.scoringClockMs ?? Date.now();
}

export function isMemoryEvaluationReadOnly(): boolean {
  return context.getStore() !== undefined;
}

/** Evaluation cannot feed its outputs back into the memory under comparison. */
export function withMemoryEvaluationSnapshot<T>(
  snapshot: MemoryEvaluationSnapshot,
  callback: () => T,
): T {
  if (!Number.isSafeInteger(snapshot.scoringClockMs) || snapshot.scoringClockMs < 0
    || !/^[0-9a-f]{64}$/.test(snapshot.corpusHash)) {
    throw new Error('memory_evaluation_snapshot_invalid');
  }
  return context.run(Object.freeze({...snapshot}), callback);
}
