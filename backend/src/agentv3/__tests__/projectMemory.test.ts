// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {describe, it, expect, beforeEach, afterEach} from '@jest/globals';

import {ProjectMemory} from '../projectMemory';
import {withdrawMemoryScope} from '../../services/memory/memoryGovernance';
import {
  type MemoryPromotionPolicy,
  type ProjectMemoryEntry,
} from '../../types/sparkContracts';

let tmpDir: string;
let storagePath: string;

const governanceDataBefore = process.env.SMARTPERFETTO_BACKEND_DATA_DIR;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-memory-test-'));
  process.env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(tmpDir, 'data');
  storagePath = path.join(tmpDir, 'project-memory.json');
});

afterEach(() => {
  if (governanceDataBefore === undefined) delete process.env.SMARTPERFETTO_BACKEND_DATA_DIR;
  else process.env.SMARTPERFETTO_BACKEND_DATA_DIR = governanceDataBefore;
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

function makeEntry(
  overrides: Partial<ProjectMemoryEntry> = {},
): ProjectMemoryEntry {
  return {
    entryId: 'sha256:test001',
    scope: 'project',
    projectKey: 'com.example/pixel-9',
    tags: ['scrolling', 'binder'],
    insight: 'Binder S>5ms before Choreographer doFrame',
    confidence: 0.78,
    status: 'provisional',
    createdAt: 1714600000000,
    ...overrides,
  };
}

const REVIEWER_POLICY: MemoryPromotionPolicy = {
  fromScope: 'project',
  toScope: 'world',
  trigger: 'reviewer_approval',
  reviewer: 'chris',
  promotedAt: 1714600000000,
};

describe('ProjectMemory — basic CRUD', () => {
  it('saves and reads back a project entry', () => {
    const store = new ProjectMemory(storagePath);
    const entry = makeEntry();
    store.saveProjectMemoryEntry(entry);
    expect(store.getProjectMemoryEntry(entry.entryId)).toEqual(entry);
  });

  it('returns undefined for unknown entryId', () => {
    const store = new ProjectMemory(storagePath);
    expect(store.getProjectMemoryEntry('nope')).toBeUndefined();
  });

  it('removeProjectMemoryEntry returns true when present', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a'}));
    expect(store.removeProjectMemoryEntry('a')).toBe(true);
    expect(store.removeProjectMemoryEntry('a')).toBe(false);
  });

  it('replaces an entry on re-save with the same id', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(
      makeEntry({entryId: 'a', insight: 'old'}),
    );
    store.saveProjectMemoryEntry(
      makeEntry({entryId: 'a', insight: 'new'}),
    );
    expect(store.getProjectMemoryEntry('a')?.insight).toBe('new');
  });
});

describe('ProjectMemory legacy scope quarantine', () => {
  it('does not let another workspace read, delete, promote or contaminate the local file during dual-write', () => {
    const previousEnterprise = process.env.SMARTPERFETTO_ENTERPRISE;
    const previousPhase = process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE;
    try {
      delete process.env.SMARTPERFETTO_ENTERPRISE;
      delete process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE;
      const store = new ProjectMemory(storagePath);
      store.saveProjectMemoryEntry(makeEntry({entryId: 'local'}));
      const before = fs.readFileSync(storagePath, 'utf8');
      const foreign = {tenantId: 'other-tenant', workspaceId: 'other-workspace', userId: 'other-user'};
      for (const enabled of [false, true]) {
        if (enabled) process.env.SMARTPERFETTO_ENTERPRISE = 'true';
        expect(store.getProjectMemoryEntry('local', foreign)).toBeUndefined();
        expect(store.listProjectMemoryEntries({}, foreign)).toEqual([]);
        expect(store.recallProjectMemory({}, foreign)).toEqual([]);
        expect(store.getPromotionAudit(foreign)).toEqual([]);
        expect(store.getStats(foreign)).toEqual({project: 0, world: 0});
        expect(() => store.saveProjectMemoryEntry(makeEntry({entryId: 'foreign'}), foreign))
          .toThrow('DB-authoritative storage');
        expect(() => store.removeProjectMemoryEntry('local', foreign)).toThrow('DB-authoritative storage');
        expect(() => store.promoteEntry('local', REVIEWER_POLICY, foreign)).toThrow('DB-authoritative storage');
        expect(fs.readFileSync(storagePath, 'utf8')).toBe(before);
      }
      delete process.env.SMARTPERFETTO_ENTERPRISE;
      expect(store.getProjectMemoryEntry('local')).toBeDefined();
      expect(store.removeProjectMemoryEntry('local')).toBe(true);
    } finally {
      if (previousEnterprise === undefined) delete process.env.SMARTPERFETTO_ENTERPRISE;
      else process.env.SMARTPERFETTO_ENTERPRISE = previousEnterprise;
      if (previousPhase === undefined) delete process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE;
      else process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE = previousPhase;
    }
  });
});

describe('ProjectMemory promotion audit ownership', () => {
  it('never exposes local or another DB workspace audit through a shared store instance', () => {
    const names = ['SMARTPERFETTO_ENTERPRISE', 'SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE', 'SMARTPERFETTO_ENTERPRISE_DB_PATH'] as const;
    const saved = names.map(name => process.env[name]);
    try {
      delete process.env.SMARTPERFETTO_ENTERPRISE;
      delete process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE;
      const store = new ProjectMemory(storagePath);
      store.saveProjectMemoryEntry(makeEntry({entryId: 'local-audit'}));
      store.promoteEntry('local-audit', REVIEWER_POLICY);
      expect(store.getPromotionAudit()).toHaveLength(1);
      const a = {tenantId: 'audit-tenant', workspaceId: 'workspace-a'};
      const b = {...a, workspaceId: 'workspace-b'};
      expect(store.getPromotionAudit(a)).toEqual([]);
      process.env.SMARTPERFETTO_ENTERPRISE = 'true';
      process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE = 'retired';
      process.env.SMARTPERFETTO_ENTERPRISE_DB_PATH = path.join(tmpDir, 'audit-scope.sqlite');
      for (const scope of [a, b]) {
        store.saveProjectMemoryEntry(makeEntry({entryId: 'same-id'}), scope);
        store.promoteEntry('same-id', {...REVIEWER_POLICY, reviewer: scope.workspaceId}, scope);
      }
      expect(store.getPromotionAudit(a).map(row => row.policy.reviewer)).toEqual(['workspace-a']);
      expect(store.getPromotionAudit(b).map(row => row.policy.reviewer)).toEqual(['workspace-b']);
      expect(store.getPromotionAudit().map(row => row.entryId)).toEqual(['local-audit']);
    } finally {
      names.forEach((name, index) => {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
      });
    }
  });
});

describe('ProjectMemory explicit withdrawal boundary', () => {
  it('keeps manual entries writable and readable after learning reset, and still honors entry deletion', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'manual-before-reset'}));
    withdrawMemoryScope({}, 'local-operator', 'reset-learning');
    expect(store.getProjectMemoryEntry('manual-before-reset')).toBeDefined();
    store.saveProjectMemoryEntry(makeEntry({entryId: 'manual-after-reset'}));
    expect(store.listProjectMemoryEntries().map(entry => entry.entryId))
      .toEqual(['manual-after-reset', 'manual-before-reset']);
    expect(store.removeProjectMemoryEntry('manual-before-reset')).toBe(true);
    expect(store.getProjectMemoryEntry('manual-before-reset')).toBeUndefined();
    expect(store.getProjectMemoryEntry('manual-after-reset')).toBeDefined();
  });
});

describe('ProjectMemory — save invariants', () => {
  it('rejects scope=session entries (those belong elsewhere)', () => {
    const store = new ProjectMemory(storagePath);
    expect(() =>
      store.saveProjectMemoryEntry(
        makeEntry({scope: 'session' as never}),
      ),
    ).toThrow(/session/);
  });

  it("rejects scope='world' entries without a promotionPolicy", () => {
    const store = new ProjectMemory(storagePath);
    expect(() =>
      store.saveProjectMemoryEntry(makeEntry({scope: 'world'})),
    ).toThrow(/promotionPolicy/);
  });

  it("accepts scope='world' entries with a valid promotionPolicy", () => {
    const store = new ProjectMemory(storagePath);
    expect(() =>
      store.saveProjectMemoryEntry(
        makeEntry({scope: 'world', promotionPolicy: REVIEWER_POLICY}),
      ),
    ).not.toThrow();
  });

  it('rejects entries whose promotionPolicy carries an unrecognized trigger', () => {
    const store = new ProjectMemory(storagePath);
    expect(() =>
      store.saveProjectMemoryEntry(
        makeEntry({
          scope: 'world',
          promotionPolicy: {
            ...REVIEWER_POLICY,
            trigger: 'auto_inferred' as never,
          },
        }),
      ),
    ).toThrow(/invalid promotion trigger/i);
  });
});

describe('ProjectMemory — listing', () => {
  function seed(store: ProjectMemory): void {
    store.saveProjectMemoryEntry(
      makeEntry({entryId: 'a', scope: 'project', tags: ['scrolling']}),
    );
    store.saveProjectMemoryEntry(
      makeEntry({
        entryId: 'b',
        scope: 'project',
        projectKey: 'com.other/pixel',
        tags: ['anr'],
      }),
    );
    store.saveProjectMemoryEntry(
      makeEntry({
        entryId: 'c',
        scope: 'world',
        tags: ['lmk'],
        promotionPolicy: REVIEWER_POLICY,
      }),
    );
  }

  it('returns everything sorted by id by default', () => {
    const store = new ProjectMemory(storagePath);
    seed(store);
    expect(
      store.listProjectMemoryEntries().map(e => e.entryId),
    ).toEqual(['a', 'b', 'c']);
  });

  it('respects scope filter', () => {
    const store = new ProjectMemory(storagePath);
    seed(store);
    expect(
      store.listProjectMemoryEntries({scope: 'world'}).map(e => e.entryId),
    ).toEqual(['c']);
  });

  it('respects projectKey filter', () => {
    const store = new ProjectMemory(storagePath);
    seed(store);
    const list = store.listProjectMemoryEntries({
      projectKey: 'com.other/pixel',
    });
    expect(list.map(e => e.entryId)).toEqual(['b']);
  });

  it('respects anyOfTags filter', () => {
    const store = new ProjectMemory(storagePath);
    seed(store);
    const list = store.listProjectMemoryEntries({anyOfTags: ['scrolling']});
    expect(list.map(e => e.entryId)).toEqual(['a']);
  });
});

describe('ProjectMemory — recall (read-only)', () => {
  it('ranks entries by tag overlap with the query', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(
      makeEntry({entryId: 'a', tags: ['scrolling', 'binder']}),
    );
    store.saveProjectMemoryEntry(
      makeEntry({entryId: 'b', tags: ['anr', 'broadcast']}),
    );
    const hits = store.recallProjectMemory({tags: ['scrolling']});
    expect(hits[0].entry.entryId).toBe('a');
    expect(hits[0].score).toBeGreaterThan(0);
  });

  it('respects topK', () => {
    const store = new ProjectMemory(storagePath);
    for (let i = 0; i < 7; i++) {
      store.saveProjectMemoryEntry(
        makeEntry({entryId: `a${i}`, tags: ['scrolling']}),
      );
    }
    const hits = store.recallProjectMemory({tags: ['scrolling'], topK: 3});
    expect(hits).toHaveLength(3);
  });

  it('skips entries with unsupportedReason', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(
      makeEntry({
        entryId: 'a',
        tags: ['scrolling'],
        unsupportedReason: 'evicted',
      }),
    );
    expect(store.recallProjectMemory({tags: ['scrolling']})).toHaveLength(0);
  });

  it('does NOT mutate the store across many recall calls (P1#1 invariant)', () => {
    const store = new ProjectMemory(storagePath);
    const entry = makeEntry({entryId: 'a'});
    store.saveProjectMemoryEntry(entry);
    const before = fs.readFileSync(storagePath, 'utf-8');

    for (let i = 0; i < 1000; i++) {
      store.recallProjectMemory({tags: ['scrolling']});
    }
    const after = fs.readFileSync(storagePath, 'utf-8');
    expect(after).toBe(before);
  });

  it('returned hit is a copy — mutating it does not affect storage', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a', tags: ['t']}));
    const [hit] = store.recallProjectMemory({tags: ['t']});
    hit.entry.insight = 'mutated';
    hit.entry.tags.push('extra');
    const stored = store.getProjectMemoryEntry('a')!;
    expect(stored.insight).not.toBe('mutated');
    expect(stored.tags).not.toContain('extra');
  });
});

describe('ProjectMemory — promotion', () => {
  it('records audit log on promotion', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a', scope: 'project'}));
    store.promoteEntry('a', REVIEWER_POLICY);
    const audit = store.getPromotionAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0].entryId).toBe('a');
    expect(audit[0].policy.toScope).toBe('world');
  });

  it("rejects auto_inferred trigger (Codex P1#3 invariant)", () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a', scope: 'project'}));
    expect(() =>
      store.promoteEntry('a', {
        ...REVIEWER_POLICY,
        trigger: 'auto_inferred' as never,
      }),
    ).toThrow(/auto-promotion is forbidden/i);
  });

  it("rejects promotion to 'world' without reviewer_approval", () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a', scope: 'project'}));
    expect(() =>
      store.promoteEntry('a', {
        ...REVIEWER_POLICY,
        trigger: 'user_feedback',
      }),
    ).toThrow(/scope='world' requires trigger='reviewer_approval'/);
  });

  it('rejects reviewer_approval without a reviewer field', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a', scope: 'project'}));
    expect(() =>
      store.promoteEntry('a', {
        ...REVIEWER_POLICY,
        reviewer: undefined,
      }),
    ).toThrow(/reviewer/);
  });

  it('rejects skill_eval_pass without an evalCaseId', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a', scope: 'project'}));
    expect(() =>
      store.promoteEntry('a', {
        fromScope: 'project',
        toScope: 'project',
        trigger: 'skill_eval_pass',
        promotedAt: 1714600000000,
      }),
    ).toThrow(/evalCaseId/);
  });

  it('promoted entry carries the policy on its promotionPolicy field', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a', scope: 'project'}));
    store.promoteEntry('a', REVIEWER_POLICY);
    const entry = store.getProjectMemoryEntry('a')!;
    expect(entry.scope).toBe('world');
    expect(entry.promotionPolicy).toEqual(REVIEWER_POLICY);
    expect(entry.promotionLevel).toBe(1);
  });

  it('rejects promotion when the entry is missing', () => {
    const store = new ProjectMemory(storagePath);
    expect(() => store.promoteEntry('missing', REVIEWER_POLICY)).toThrow(
      /not found/,
    );
  });

  it('rejects promotion when fromScope does not match current scope', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(
      makeEntry({entryId: 'a', scope: 'project'}),
    );
    expect(() =>
      store.promoteEntry('a', {
        ...REVIEWER_POLICY,
        fromScope: 'session',
      }),
    ).toThrow(/does not match/);
  });

  it('removed entry does NOT erase its audit row', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a', scope: 'project'}));
    store.promoteEntry('a', REVIEWER_POLICY);
    store.removeProjectMemoryEntry('a');
    expect(store.getPromotionAudit()).toHaveLength(1);
  });
});

describe('ProjectMemory — persistence', () => {
  it('persists entries and audit log across instances', () => {
    const store1 = new ProjectMemory(storagePath);
    store1.saveProjectMemoryEntry(makeEntry({entryId: 'a'}));
    store1.promoteEntry('a', REVIEWER_POLICY);

    const store2 = new ProjectMemory(storagePath);
    expect(store2.getProjectMemoryEntry('a')?.scope).toBe('world');
    expect(store2.getPromotionAudit()).toHaveLength(1);
  });

  it('survives corrupted JSON without losing the file', () => {
    fs.writeFileSync(storagePath, 'not-json{', 'utf-8');
    const store = new ProjectMemory(storagePath);
    expect(store.getProjectMemoryEntry('a')).toBeUndefined();
    expect(fs.existsSync(storagePath)).toBe(true);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a'}));
    expect(store.getProjectMemoryEntry('a')).toBeDefined();
  });

  it('getStats counts entries by scope', () => {
    const store = new ProjectMemory(storagePath);
    store.saveProjectMemoryEntry(makeEntry({entryId: 'a', scope: 'project'}));
    store.saveProjectMemoryEntry(makeEntry({entryId: 'b', scope: 'project'}));
    store.saveProjectMemoryEntry(
      makeEntry({
        entryId: 'c',
        scope: 'world',
        promotionPolicy: REVIEWER_POLICY,
      }),
    );
    expect(store.getStats()).toEqual({project: 2, world: 1});
  });
});
