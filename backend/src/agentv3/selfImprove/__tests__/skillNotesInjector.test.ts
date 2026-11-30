// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import { describe, it, expect, beforeEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SkillNotesBudget,
  loadSkillNotes,
  cloneSkillNoteForRegistry,
  FULL_PATH_TOTAL_TOKENS,
  FULL_PATH_PER_SKILL_TOKENS,
  QUICK_PATH_MAX_TOTAL_TOKENS,
  __testing,
} from '../skillNotesInjector';
import type { PersistedSkillNote } from '../skillNotesWriter';
import {
  assertEvaluationExposureMatchesContract,
  createEvaluationRoleInjectionContract,
  sealEvaluationExposureReceipt,
  withEvaluationInjectionContext,
  withEvaluationToolHandoff,
} from '../../../services/selfEvolution/evaluationInjectionContext';
import {
  createEvaluationTreatmentArtifact,
  evaluationSkillNoteInjectionContentHash,
  resolveEvaluationRoleVariant,
  withEvaluationRoleVariant,
} from '../../../services/selfEvolution/evaluationTreatment';
import {withMemoryConsumption, withdrawMemoryScope, withdrawMemory, assertMemoryConsumptionCurrent}
  from '../../../services/memory/memoryGovernance';
import {canonicalContentHash} from '../../../services/selfEvolution/canonicalJson';

const sampleNote: PersistedSkillNote = {
  id: 'note-1',
  failureCategory: 'misdiagnosis_vsync_vrr',
  evidenceSummary: 'frame 12 mistakenly flagged as jank because VRR boundary',
  candidateKeywords: ['vsync', 'vrr'],
  candidateConstraints: 'invoke vsync_dynamics_analysis first',
  candidateCriticalTools: ['vsync_dynamics_analysis'],
  createdAt: 1_700_000_000_000,
  cooldownUntil: 0,
  byteSize: 200,
};

describe('estimateTokens', () => {
  it('returns ceil(length/3)', () => {
    expect(__testing.estimateTokens('')).toBe(0);
    expect(__testing.estimateTokens('abc')).toBe(1);
    expect(__testing.estimateTokens('abcd')).toBe(2);
    expect(__testing.estimateTokens('a'.repeat(900))).toBe(300);
  });
});

describe('SkillNotesBudget — full path', () => {
  it('exposes the §8 caps', () => {
    const b = new SkillNotesBudget({ mode: 'full' });
    expect(b.totalCap).toBe(FULL_PATH_TOTAL_TOKENS);
    expect(b.perSkillCap).toBe(FULL_PATH_PER_SKILL_TOKENS);
  });

  it('accepts a single skill within budget', () => {
    const b = new SkillNotesBudget({ mode: 'full' });
    const out = b.tryConsume('s1', [sampleNote]);
    expect(out).not.toBeNull();
    expect(out!.text).toContain('Skill Notes');
    expect(out!.text).toContain('misdiagnosis_vsync_vrr');
    expect(out!.tokensUsed).toBeGreaterThan(0);
  });

  it('refuses re-injection of the same skill within one analysis', () => {
    const b = new SkillNotesBudget({ mode: 'full' });
    expect(b.tryConsume('s1', [sampleNote])).not.toBeNull();
    expect(b.tryConsume('s1', [sampleNote])).toBeNull();
    expect(b.snapshot().droppedReasons[0].reason).toBe('already_injected_this_analysis');
  });

  it('skips notes whose cooldownUntil is still in the future', () => {
    const future = Date.now() + 10_000;
    const cool = { ...sampleNote, cooldownUntil: future };
    const b = new SkillNotesBudget({ mode: 'full' });
    const out = b.tryConsume('s1', [cool]);
    expect(out).toBeNull();
    expect(b.snapshot().droppedReasons[0].reason).toBe('no_eligible_notes');
  });

  it('respects per-skill cap when notes are large', () => {
    const huge = { ...sampleNote, evidenceSummary: 'x'.repeat(2000) };
    const b = new SkillNotesBudget({ mode: 'full' });
    const out = b.tryConsume('s1', [huge]);
    expect(out).toBeNull();
    expect(b.snapshot().droppedReasons[0].reason).toBe('first_note_exceeds_per_skill_cap');
  });

  it('runs out of total budget after enough skills consume their share', () => {
    const b = new SkillNotesBudget({ mode: 'full' });
    let injected = 0;
    // 50 distinct skills × ~70 tokens each is comfortably past the 1500 cap.
    for (let i = 0; i < 50; i++) {
      const result = b.tryConsume(`s${i}`, [sampleNote]);
      if (result) injected += 1;
    }
    expect(injected).toBeGreaterThan(0);
    const snap = b.snapshot();
    expect(snap.totalUsed).toBeLessThanOrEqual(FULL_PATH_TOTAL_TOKENS);
    expect(snap.droppedReasons.some(d => d.reason === 'total_budget_exhausted')).toBe(true);
  });
});

describe('SkillNotesBudget — quick path', () => {
  it('default quick path budget is 0', () => {
    const b = new SkillNotesBudget({ mode: 'quick' });
    expect(b.totalCap).toBe(0);
    expect(b.tryConsume('s1', [sampleNote])).toBeNull();
    expect(b.snapshot().droppedReasons[0].reason).toBe('budget_disabled');
  });

  it('honors env override but caps at QUICK_PATH_MAX_TOTAL_TOKENS', () => {
    const b = new SkillNotesBudget({ mode: 'quick', quickOverrideTotal: 1_000_000 });
    expect(b.totalCap).toBe(QUICK_PATH_MAX_TOTAL_TOKENS);
  });

  it('clamps negative override to 0', () => {
    const b = new SkillNotesBudget({ mode: 'quick', quickOverrideTotal: -50 });
    expect(b.totalCap).toBe(0);
  });
});

describe('SkillNotesBudget — retry path', () => {
  it('correction retry never injects notes', () => {
    const b = new SkillNotesBudget({ mode: 'retry' });
    expect(b.totalCap).toBe(0);
    expect(b.tryConsume('s1', [sampleNote])).toBeNull();
  });
});

describe('loadSkillNotes', () => {
  let runtimeDir: string;
  let curatedDir: string;

  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-runtime-'));
    curatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-curated-'));
  });

  it('returns empty when no files exist', () => {
    expect(loadSkillNotes('s1', { runtimeDir, curatedDir })).toEqual([]);
  });

  it('isolates legacy runtime notes in every cold scope while preserving curated notes and source files', () => {
    fs.writeFileSync(path.join(curatedDir, 's1.notes.json'), JSON.stringify({
      schemaVersion: 1,
      skillId: 's1',
      notes: [{ ...sampleNote, id: 'curated-1' }],
      lastUpdated: 0,
      totalBytes: 0,
    }));
    fs.writeFileSync(path.join(runtimeDir, 's1.notes.json'), JSON.stringify({
      schemaVersion: 1,
      skillId: 's1',
      notes: [{ ...sampleNote, id: 'runtime-1' }],
      lastUpdated: 0,
      totalBytes: 0,
    }));
    const runtimeFile = path.join(runtimeDir, 's1.notes.json');
    const before = fs.readFileSync(runtimeFile, 'utf8');
    for (const workspaceId of ['cold-a', 'cold-b']) {
      withMemoryConsumption({tenantId: 'notes-test', workspaceId}, () => {
        const loaded = loadSkillNotes('s1', {runtimeDir, curatedDir});
        expect(loaded.map(n => n.id)).toEqual(['curated-1']);
        expect(new SkillNotesBudget({mode: 'full'}).tryConsume('s1', loaded)).not.toBeNull();
      });
    }
    expect(fs.readFileSync(runtimeFile, 'utf8')).toBe(before);
  });

  it('dedupes by note id when curated and runtime carry the same note', () => {
    const shared = { ...sampleNote, id: 'shared-1' };
    fs.writeFileSync(path.join(curatedDir, 's1.notes.json'), JSON.stringify({
      schemaVersion: 1,
      skillId: 's1',
      notes: [shared],
      lastUpdated: 0,
      totalBytes: 0,
    }));
    fs.writeFileSync(path.join(runtimeDir, 's1.notes.json'), JSON.stringify({
      schemaVersion: 1,
      skillId: 's1',
      notes: [shared],
      lastUpdated: 0,
      totalBytes: 0,
    }));
    const merged = loadSkillNotes('s1', { runtimeDir, curatedDir });
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe('shared-1');
  });

  it('keeps loader-proven product notes through generation reset and registry cloning, but honors ID withdrawal', () => {
    const scope = {tenantId: 'product-notes-test', workspaceId: 'reset'};
    fs.writeFileSync(path.join(curatedDir, 's1.notes.json'), JSON.stringify({
      schemaVersion: 1, skillId: 's1', notes: [{...sampleNote, id: 'product-note'}], lastUpdated: 0, totalBytes: 0,
    }));
    fs.writeFileSync(path.join(runtimeDir, 's1.notes.json'), JSON.stringify({
      schemaVersion: 1, skillId: 's1', notes: [{...sampleNote, id: 'runtime-note', source: 'curated'}], lastUpdated: 0, totalBytes: 0,
    }));
    const loaded = loadSkillNotes('s1', {runtimeDir, curatedDir});
    const product = cloneSkillNoteForRegistry(loaded.find(note => note.id === 'product-note')!);
    expect(loaded.some(note => note.id === 'runtime-note')).toBe(false);
    const runtime = {...sampleNote, id: 'runtime-note'};
    withMemoryConsumption(scope, () => {
      const initial = new SkillNotesBudget({mode: 'full'});
      expect(initial.tryConsume('s1', [product])).not.toBeNull();
      assertMemoryConsumptionCurrent();
      withdrawMemoryScope(scope, 'curator', 'reset-product-test');
      expect(() => assertMemoryConsumptionCurrent()).not.toThrow();
      expect(new SkillNotesBudget({mode: 'full'}).tryConsume('s1', [product])).not.toBeNull();
      expect(new SkillNotesBudget({mode: 'full'}).tryConsume('s1', [runtime])).toBeNull();
      const forged = JSON.parse(JSON.stringify(product));
      forged.source = 'curated';
      expect(new SkillNotesBudget({mode: 'full'}).tryConsume('s1', [forged])).toBeNull();
      const changed = cloneSkillNoteForRegistry(product);
      changed.evidenceSummary = 'unreviewed replacement';
      expect(new SkillNotesBudget({mode: 'full'}).tryConsume('s1', [changed])).toBeNull();
      withdrawMemory({kind: 'skill_note', id: product.id, actor: 'curator'}, scope);
      expect(new SkillNotesBudget({mode: 'full'}).tryConsume('s1', [product])).toBeNull();
      expect(() => assertMemoryConsumptionCurrent()).toThrow('analysis_context_changed_restart_required');
    });
  });

  it('materializes and selects the candidate note before a newer ambient note', async () => {
    const evaluationNote = {
      schemaVersion: 1 as const,
      noteId: 'candidate-note',
      content: `candidate-priority-${'c'.repeat(320)}`,
      keywords: ['startup'],
    };
    const artifact = createEvaluationTreatmentArtifact({
      artifactId: 'candidate-a',
      sourceCandidateContentHash: canonicalContentHash('candidate-a'),
      scope: {tenantId: 'local', workspaceId: 'local'},
      baseSkillRegistryFingerprint: 'a'.repeat(64),
      baseStrategyRegistryFingerprint: 'b'.repeat(64),
      entries: [{
        kind: 'skill_note',
        op: 'add',
        skillId: 's1',
        noteId: evaluationNote.noteId,
        after: evaluationNote,
      }],
      createdAt: '2026-07-29T00:00:00.000Z',
    });
    const variant = resolveEvaluationRoleVariant({
      artifact,
      scope: artifact.scope,
      baseSkillRegistryFingerprint: artifact.baseSkillRegistryFingerprint,
      baseStrategyRegistryFingerprint:
        artifact.baseStrategyRegistryFingerprint,
    });
    const evaluationRef = {
      category: 'skillNotes' as const,
      id: evaluationNote.noteId,
      contentHash: evaluationSkillNoteInjectionContentHash(evaluationNote),
    };
    fs.writeFileSync(path.join(curatedDir, 's1.notes.json'), JSON.stringify({
      schemaVersion: 1,
      skillId: 's1',
      notes: [{
        ...sampleNote,
        id: 'newer-ambient-note',
        evidenceSummary: `ambient-newer-${'a'.repeat(320)}`,
        createdAt: Date.parse('2026-07-30T00:00:00.000Z'),
      }],
      lastUpdated: 0,
      totalBytes: 0,
    }));
    const contract = createEvaluationRoleInjectionContract({
      role: 'candidate',
      mode: 'on',
      selected: {
        patterns: [],
        skillNotes: [],
        cases: [],
        phaseHints: [],
        knowledgeDocs: [],
      },
      reservedTreatmentNamespace: [evaluationRef],
      expectedMaterializedRefs: [evaluationRef],
      expectedObservedRefs: [{
        ref: evaluationRef,
        minimumGuarantee: 'sdk_handoff_observed',
      }],
      forbiddenObservedRefs: [],
    });

    const receipt = await withEvaluationRoleVariant(variant, () =>
      withEvaluationInjectionContext({contract}, async () => {
        const candidates = loadSkillNotes('s1', {runtimeDir, curatedDir});
        const output = await withEvaluationToolHandoff(async handoff => {
          const rendered = new SkillNotesBudget({mode: 'full'}).tryConsume('s1', candidates);
          handoff.commit(rendered!.text);
          return rendered;
        });
        expect(output?.text).toContain('candidate-priority');
        expect(output?.text).not.toContain('ambient-newer');
        return sealEvaluationExposureReceipt();
      }));

    expect(() => assertEvaluationExposureMatchesContract({
      contract,
      receipt,
    })).not.toThrow();
  });

  it('preserves non-semantic provenance when modifying a note', async () => {
    const existing: PersistedSkillNote = {
      ...sampleNote,
      sourceSessionId: 'source-session',
      sourceTurnIndex: 7,
      failureModeHash: 'f'.repeat(64),
    };
    fs.writeFileSync(path.join(curatedDir, 's1.notes.json'), JSON.stringify({
      schemaVersion: 1,
      skillId: 's1',
      notes: [existing],
      lastUpdated: 0,
      totalBytes: 0,
    }));
    const replacement = {
      schemaVersion: 1 as const,
      noteId: existing.id,
      content: 'Replacement evaluation note.',
      keywords: ['replacement'],
    };
    const artifact = createEvaluationTreatmentArtifact({
      artifactId: 'candidate-modify',
      sourceCandidateContentHash:
        canonicalContentHash('candidate-modify'),
      scope: {tenantId: 'local', workspaceId: 'local'},
      baseSkillRegistryFingerprint: 'a'.repeat(64),
      baseStrategyRegistryFingerprint: 'b'.repeat(64),
      entries: [{
        kind: 'skill_note',
        op: 'modify',
        skillId: 's1',
        noteId: existing.id,
        beforeContentHash: __testing.skillNoteContentHash(existing),
        after: replacement,
      }],
      createdAt: '2026-07-29T00:00:00.000Z',
    });
    const variant = resolveEvaluationRoleVariant({
      artifact,
      scope: artifact.scope,
      baseSkillRegistryFingerprint: artifact.baseSkillRegistryFingerprint,
      baseStrategyRegistryFingerprint:
        artifact.baseStrategyRegistryFingerprint,
    });

    const [materialized] = await withEvaluationRoleVariant(
      variant,
      async () => loadSkillNotes('s1', {runtimeDir, curatedDir}),
    );
    expect(materialized).toMatchObject({
      id: existing.id,
      evidenceSummary: replacement.content,
      createdAt: existing.createdAt,
      cooldownUntil: existing.cooldownUntil,
      sourceSessionId: existing.sourceSessionId,
      sourceTurnIndex: existing.sourceTurnIndex,
    });
    expect(materialized.failureModeHash).toBeUndefined();
  });
});
