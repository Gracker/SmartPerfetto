// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {describe, expect, it} from '@jest/globals';
import {
  assertEvaluationExposureMatchesContract, bindEvaluationPromptText, commitEvaluationExposureSince,
  createEvaluationRoleInjectionContract, registerEvaluationInjection,
  sealEvaluationExposureReceipt, withEvaluationInjectionContext,
} from '../evaluationInjectionContext';
import {SkillNotesBudget} from '../../../agentv3/selfImprove/skillNotesInjector';
import {withMemoryEvaluationSnapshot} from '../memoryEvaluationContext';
import {canonicalContentHash} from '../canonicalJson';
import {buildQuickMemoryContextPayload} from '../../../agentRuntime/runtimePromptContext';
import {buildSystemPromptParts, estimatePromptTokens} from '../../../agentv3/claudeSystemPrompt';
import {buildStrategyRegistrySnapshotFromDefinitions, getRegisteredScenes} from '../../../agentv3/strategyLoader';
import {sqlMemoryProjection, sqlMemoryReference} from '../memoryExposure';
import type {ClaudeAnalysisContext} from '../../../agentv3/types';

const empty = {patterns: [], skillNotes: [], cases: [], phaseHints: [], knowledgeDocs: []};
const pair = {errorSql: 'SELECT missing_column FROM frames', errorMessage: 'no such column',
  fixedSql: 'SELECT actual_column FROM frames', sourceRunIds: ['private-metadata-not-for-prompt']};
const ref = {category: 'patterns' as const, id: `sql_fix:${sqlMemoryReference(pair).id}`,
  contentHash: canonicalContentHash(sqlMemoryProjection(pair))};
const registry = buildStrategyRegistrySnapshotFromDefinitions({definitions: getRegisteredScenes(), overlayGeneration: 'memory-exposure-test'});
const prompt: ClaudeAnalysisContext = {query: 'Inspect current evidence', strategyRegistry: registry, outputLanguage: 'en',
  turnIntent: {schemaVersion: 1, status: 'resolved', source: 'semantic', sceneId: 'general',
    taskKind: 'fact', scope: 'bounded_question', recommendedComplexity: 'quick', deliverable: 'answer',
    evidenceAccess: 'existing_only', registryFingerprint: registry.registryFingerprint}};
const contract = (mode: 'on' | 'off' = 'on') => createEvaluationRoleInjectionContract({role: 'baseline', mode,
  selected: empty, reservedTreatmentNamespace: [], expectedMaterializedRefs: [], expectedObservedRefs: [], forbiddenObservedRefs: []});

describe('memory exposure at prompt delivery', () => {
  it('removes SQL memory in both prompt paths while preserving current trace context', async () => {
    await withEvaluationInjectionContext({contract: contract('off')}, async () => {
      const quick = buildQuickMemoryContextPayload({sqlErrorFixPairs: [pair], recentSqlResultsContext: 'CURRENT_TRACE_ROWS'});
      expect(quick.text).toContain('CURRENT_TRACE_ROWS');
      expect(quick.text).not.toContain('actual_column');
      const full = buildSystemPromptParts({...prompt, sqlErrorFixPairs: [pair]});
      expect(full.fullPrompt).not.toContain('actual_column');
      expect(sealEvaluationExposureReceipt().observed).toEqual([]);
    });
  });

  it('uses one stable SQL identity for full and compacted quick projections', async () => {
    const longPair = {...pair, fixedSql: 'SELECT LONG_SQL_CONTEXT '.repeat(30)};
    const identity = {category: 'patterns' as const, id: `sql_fix:${sqlMemoryReference(longPair).id}`,
      contentHash: sqlMemoryReference(longPair).contentHash};
    const selected = createEvaluationRoleInjectionContract({role: 'candidate', mode: 'selective',
      selected: {...empty, patterns: [identity]}, reservedTreatmentNamespace: [identity],
      expectedMaterializedRefs: [identity], expectedObservedRefs: [],
      optionalObservedRefs: [{ref: identity, minimumGuarantee: 'provider_request_observed'}], forbiddenObservedRefs: []});
    await withEvaluationInjectionContext({contract: selected}, async () => {
      const quick = buildQuickMemoryContextPayload({sqlErrorFixPairs: [longPair]});
      expect(quick.counts.sqlPitfallPairs).toBe(1);
      const result = buildSystemPromptParts({...prompt, sqlErrorFixPairs: [longPair], quickMemoryContext: quick.text});
      expect(result.fullPrompt).toContain('LONG_SQL_CONTEXT');
      commitEvaluationExposureSince(0, 'provider_request_observed');
      const receipt = sealEvaluationExposureReceipt();
      expect(receipt.observed).toHaveLength(2);
      expect(new Set(receipt.observed.map(entry => entry.contentHash))).toEqual(new Set([identity.contentHash]));
      expect(new Set(receipt.observed.map(entry => entry.projectionHash)).size).toBe(2);
      expect(() => assertEvaluationExposureMatchesContract({contract: selected, receipt})).not.toThrow();
      const altered = {...receipt, observed: receipt.observed.map(entry => ({...entry, projectionHash: 'b'.repeat(64)}))};
      expect(() => assertEvaluationExposureMatchesContract({contract: selected, receipt: altered})).toThrow('evaluation_exposure_receipt_hash_mismatch');
    });
    expect(() => registerEvaluationInjection({...identity, placement: 'mcp:test', projectionHash: 'invalid'}))
      .toThrow('evaluation_projection_hash_invalid');
  });

  it('records selected SQL projection without rendering internal provenance', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      const full = buildSystemPromptParts({...prompt, sqlErrorFixPairs: [pair]});
      expect(full.fullPrompt).toContain('actual_column');
      expect(full.fullPrompt).not.toContain(pair.sourceRunIds[0]);
      commitEvaluationExposureSince(0, 'provider_request_observed');
      expect(sealEvaluationExposureReceipt().observed).toEqual([
        {...ref, projectionHash: ref.contentHash, placement: 'system_prompt:sql_error_pairs', guarantee: 'provider_request_observed'},
      ]);
    });
  });

  it('discards queued memory omitted by the final prompt budget', async () => {
    const huge = 'MEMORY_CANARY '.repeat(4000);
    const baseline = buildSystemPromptParts(prompt);
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      registerEvaluationInjection({...ref, placement: 'system_prompt:pattern_memory'});
      const result = buildSystemPromptParts({...prompt, patternContext: huge}, estimatePromptTokens(baseline.fullPrompt) + 10);
      expect(result.fullPrompt).not.toContain('MEMORY_CANARY');
      commitEvaluationExposureSince(0, 'provider_request_observed');
      const receipt = sealEvaluationExposureReceipt();
      expect(receipt.observed).toEqual([]);
      expect(receipt.pendingDiscarded).toBe(1);
    });
  });

  it('does not retain omitted pattern exposure just because a quick SQL context survived', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      const pattern = 'OMITTED_PATTERN_CANARY '.repeat(4000);
      const patternRef = {...ref, id: 'omitted-pattern', contentHash: canonicalContentHash(pattern)};
      registerEvaluationInjection({...patternRef, placement: 'system_prompt:pattern_memory'});
      bindEvaluationPromptText('system_prompt:pattern_memory', pattern);
      const quick = buildQuickMemoryContextPayload({sqlErrorFixPairs: [pair]});
      const baseline = buildSystemPromptParts({...prompt, quickMemoryContext: quick.text});
      // Queue a fresh candidate, since building the baseline correctly discarded it.
      registerEvaluationInjection({...patternRef, placement: 'system_prompt:pattern_memory'});
      bindEvaluationPromptText('system_prompt:pattern_memory', pattern);
      const result = buildSystemPromptParts({...prompt, patternContext: pattern, quickMemoryContext: quick.text},
        estimatePromptTokens(baseline.fullPrompt) + 10);
      expect(result.fullPrompt).not.toContain('OMITTED_PATTERN_CANARY');
      expect(result.fullPrompt).toContain('actual_column');
      commitEvaluationExposureSince(0, 'provider_request_observed');
      expect(sealEvaluationExposureReceipt().observed.map(entry => entry.id)).toEqual([ref.id]);
    });
  });

  it('refuses partial quick memory during evaluation before it can reach a provider', async () => {
    const quickMemoryContext = 'PARTIAL_MEMORY_CANARY '.repeat(4000);
    const budget = estimatePromptTokens(buildSystemPromptParts(prompt).fullPrompt) + 100;
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      registerEvaluationInjection({...ref, placement: 'system_prompt:quick_sql_memory'});
      bindEvaluationPromptText('system_prompt:quick_sql_memory', quickMemoryContext);
      expect(() => buildSystemPromptParts({...prompt, quickMemoryContext}, budget))
        .toThrow('evaluation_memory_projection_truncated');
      expect(sealEvaluationExposureReceipt().observed).toEqual([]);
    });
    // Production retains its existing bounded-history presentation behavior.
    expect(buildSystemPromptParts({...prompt, quickMemoryContext}, budget).truncatedLabels)
      .toContain('conversation_context');
  });

  it('does not register SQL memory when its atomic segment was dropped', async () => {
    const budget = estimatePromptTokens(buildSystemPromptParts(prompt).fullPrompt) + 10;
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      const result = buildSystemPromptParts({...prompt, sqlErrorFixPairs: [
        {...pair, fixedSql: 'DROPPED_SQL_CANARY '.repeat(4000)},
      ]}, budget);
      expect(result.droppedLabels).toContain('sql_error_pairs');
      expect(result.fullPrompt).not.toContain('DROPPED_SQL_CANARY');
      commitEvaluationExposureSince(0, 'provider_request_observed');
      expect(sealEvaluationExposureReceipt().observed).toEqual([]);
    });
  });

  it('does not claim a built but undispatched SQL prompt was observed', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      buildSystemPromptParts({...prompt, sqlErrorFixPairs: [pair]});
      expect(sealEvaluationExposureReceipt()).toMatchObject({observed: [], pendingDiscarded: 1});
    });
  });
});

describe('optional on-demand evaluation exposure', () => {
  const optional = () => createEvaluationRoleInjectionContract({role: 'candidate', mode: 'selective',
    selected: {...empty, patterns: [{id: ref.id, contentHash: ref.contentHash}]},
    reservedTreatmentNamespace: [ref], expectedMaterializedRefs: [ref], expectedObservedRefs: [],
    optionalObservedRefs: [{ref, minimumGuarantee: 'provider_request_observed'}], forbiddenObservedRefs: []});

  it('permits an unused selected recall without claiming it was delivered', async () => {
    const candidate = optional();
    await withEvaluationInjectionContext({contract: candidate}, async () => {
      const receipt = sealEvaluationExposureReceipt();
      expect(receipt.observed).toEqual([]);
      expect(() => assertEvaluationExposureMatchesContract({contract: candidate, receipt})).not.toThrow();
    });
  });

  it('still requires the declared guarantee for an optional entry that was observed', async () => {
    const candidate = optional();
    await withEvaluationInjectionContext({contract: candidate}, async () => {
      registerEvaluationInjection({...ref, placement: 'mcp:recall_patterns'});
      commitEvaluationExposureSince(0, 'sdk_handoff_observed');
      expect(() => assertEvaluationExposureMatchesContract({contract: candidate, receipt: sealEvaluationExposureReceipt()}))
        .toThrow('evaluation_optional_exposure_guarantee_insufficient');
    });
  });

  it('rejects optional refs outside the selected materialized namespace', () => {
    const {schemaVersion: _schema, contractHash: _hash, ...input} = optional();
    expect(() => createEvaluationRoleInjectionContract({...input, selected: empty})).toThrow('evaluation_optional_observation_invalid');
    expect(() => createEvaluationRoleInjectionContract({...input, expectedMaterializedRefs: []})).toThrow('evaluation_optional_observation_invalid');
    expect(() => createEvaluationRoleInjectionContract({...input, forbiddenObservedRefs: [ref]})).toThrow('evaluation_observation_contract_conflict');
  });
});


describe('frozen memory eligibility clock', () => {
  it('uses the scoring clock for notes without advancing the execution clock', () => {
    const note = {id: 'frozen-note', failureCategory: 'unknown' as const, evidenceSummary: 'An observed failure',
      candidateKeywords: [], candidateConstraints: '', candidateCriticalTools: [], createdAt: 10,
      cooldownUntil: 1200, byteSize: 20};
    const corpusHash = canonicalContentHash([note]);
    withMemoryEvaluationSnapshot({scoringClockMs: 1000, corpusHash}, () => {
      expect(new SkillNotesBudget({mode: 'full'}).tryConsume('example', [note])).toBeNull();
      expect(Date.now()).toBeGreaterThan(1200);
    });
    withMemoryEvaluationSnapshot({scoringClockMs: 1300, corpusHash}, () => {
      expect(new SkillNotesBudget({mode: 'full'}).tryConsume('example', [note])?.text).toContain('An observed failure');
    });
  });
});
