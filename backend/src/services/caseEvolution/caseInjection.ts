// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import type {CaseNode} from '../../types/sparkContracts';
import {storedJsonContentHash} from '../selfEvolution/canonicalJson';
import {
  currentEvaluationInjectionContract,
  isEvaluationInjectionAllowed,
  registerEvaluationInjection,
} from '../selfEvolution/evaluationInjectionContext';
import {currentRunManifestAttributionSink} from '../selfEvolution/runManifestLifecycle';
import type {RunManifestAttributionSink} from '../../types/selfEvolution';

export function caseInjectionRef(node: CaseNode) {
  return {category: 'cases' as const, id: node.caseId, contentHash: storedJsonContentHash(node)};
}

/** Keep the exact admitted versions that were eligible for this tool call. */
export function createCaseToolInjection(
  placement: string,
  sink: RunManifestAttributionSink | undefined = currentRunManifestAttributionSink(),
) {
  const refs = new Map<string, ReturnType<typeof caseInjectionRef>>();
  return {
    allows(node: CaseNode): boolean {
      const ref = caseInjectionRef(node);
      if (!isEvaluationInjectionAllowed(ref)) return false;
      refs.set(ref.id, ref);
      return true;
    },
    record(id: string, projection: object): void {
      const ref = refs.get(id);
      if (!ref) {
        if (currentEvaluationInjectionContract()) throw new Error('case_injection_source_missing');
        console.warn('[CaseRecall] Skipped attribution for a result without its case version');
        return;
      }
      if (!registerEvaluationInjection({
        ...ref, placement, toolText: JSON.stringify(projection), projectionHash: storedJsonContentHash(projection),
      }).allowed) {
        throw new Error('case_injection_not_selected');
      }
      sink?.recordInjection(ref.category, ref.id, ref.contentHash);
    },
  };
}
