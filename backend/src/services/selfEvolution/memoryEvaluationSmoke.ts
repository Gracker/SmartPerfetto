// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {strict as assert} from 'node:assert';
import {canonicalContentHash} from './canonicalJson';
import {memoryEvaluationRolePlan} from './memoryEvaluation';
import {createEvaluationTreatmentArtifact, resolveEvaluationRoleVariant} from './evaluationTreatment';
import {assertEvaluationExposureMatchesContract, commitEvaluationExposureSince, registerEvaluationInjection,
  sealEvaluationExposureReceipt, withEvaluationInjectionContext} from './evaluationInjectionContext';
import {isMemoryEvaluationReadOnly, memoryEvaluationNow, withMemoryEvaluationSnapshot} from './memoryEvaluationContext';
import {NO_PRIVATE_CONTEXT} from '../security/analysisPrivateContext';
import {admitLearnedEntry, withDurableLearningPermission, resolveDurableLearningPermission} from '../security/durableLearning';

/** Exercises real selection/exposure gates. Never represents synthetic observations as provider evidence. */
export async function memoryEvaluationSmoke() {
  const ref = {category: 'patterns' as const, id: 'smoke-pattern', contentHash: 'a'.repeat(64)};
  const scope = {tenantId: 'memory-smoke', workspaceId: 'memory-smoke'};
  const empty = {patterns: [], skillNotes: [], cases: [], phaseHints: [], knowledgeDocs: []};
  const snapshot = {scoringClockMs: 1_800_000_000_000, corpusHash: canonicalContentHash([ref])};
  const plan = {...snapshot, contentHash: canonicalContentHash(snapshot)};
  const permission = resolveDurableLearningPermission(withDurableLearningPermission({runId: 'smoke-source'}, NO_PRIVATE_CONTEXT));
  assert.ok(permission);
  const results: Record<string, number> = {};
  await withMemoryEvaluationSnapshot(plan, async () => {
    assert.equal(memoryEvaluationNow(), plan.scoringClockMs);
    assert.equal(isMemoryEvaluationReadOnly(), true);
    // Even an otherwise valid public grant cannot write from an evaluation.
    assert.equal(admitLearnedEntry(permission), undefined);
    for (const arm of ['current', 'candidate'] as const) {
      const artifact = createEvaluationTreatmentArtifact({artifactId: `smoke:${arm}`, scope,
        sourceCandidateContentHash: plan.contentHash, baseSkillRegistryFingerprint: 'c'.repeat(64),
        baseStrategyRegistryFingerprint: 'd'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z',
        entries: [{kind: 'memory_selection', universe: [ref], baseline: [], candidate: arm === 'current' ? [ref] : [],
          scoringClockMs: plan.scoringClockMs, corpusHash: plan.corpusHash}]});
      const variant = resolveEvaluationRoleVariant({artifact, scope, baseSkillRegistryFingerprint: 'c'.repeat(64),
        baseStrategyRegistryFingerprint: 'd'.repeat(64)});
      for (const role of ['baseline', 'candidate'] as const) {
        const {injectionContract: contract} = memoryEvaluationRolePlan(variant, role, empty);
        await withEvaluationInjectionContext({contract}, async () => {
          registerEvaluationInjection({...ref, placement: 'synthetic:recall'});
          commitEvaluationExposureSince(0, 'sdk_handoff_observed');
          const receipt = sealEvaluationExposureReceipt();
          assertEvaluationExposureMatchesContract({contract, receipt});
          results[`${arm}:${role}`] = receipt.observed.length;
        });
      }
    }
  });
  assert.deepEqual(results, {'current:baseline': 0, 'current:candidate': 1, 'candidate:baseline': 0, 'candidate:candidate': 0});
  assert.equal(isMemoryEvaluationReadOnly(), false);
  return {status: 'passed', evidenceKind: 'synthetic_gate_smoke', providerCalls: 0,
    fixtureHash: plan.contentHash, exposures: results, correctness: 'NOT MEASURED'};
}
