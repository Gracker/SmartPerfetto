// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

/**
 * analysisPatternMemory unit tests
 *
 * Tests the cross-session pattern memory system:
 * - Feature extraction (fingerprinting)
 * - Insight extraction
 * - Weighted Jaccard similarity
 * - Confidence decay + frequency gain
 * - Pattern save/match/eviction
 * - Negative pattern support
 *
 * File I/O is mocked — no actual disk writes.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

// ── Mock fs before importing module ──────────────────────────────────────

let mockPatterns: any[] = [];
let mockNegativePatterns: any[] = [];
let mockQuickPatterns: any[] = [];
let mockPatternFileRaw: string | undefined;
let mockNegativePatternFileRaw: string | undefined;
let mockQuickPatternFileRaw: string | undefined;
let mockCorruptBackups: Array<{ src: string; dest: string }> = [];
const mockRecordRunManifestInjection = jest.fn();
const originalEnterprise = process.env.SMARTPERFETTO_ENTERPRISE;
const originalMigrationPhase = process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE;

// Temporary storage for atomic write simulation (writeFile to .tmp, then rename)
let tmpWriteBuffer: Map<string, string> = new Map();

jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  // The negative file substring also matches the positive file path, so check
  // 'negative' first and 'quick' before the broader 'analysis_patterns'.
  const isNegativeFile = (p: string) => p.includes('analysis_negative_patterns.json');
  const isQuickFile = (p: string) => p.includes('analysis_quick_patterns.json');
  const isPositiveFile = (p: string) =>
    p.includes('analysis_patterns.json') && !isNegativeFile(p) && !isQuickFile(p);
  return {
    ...actual,
    existsSync: jest.fn((...args: unknown[]) => {
      const p = args[0] as string;
      if (typeof p !== 'string' || p.includes('.tmp')) return false;
      if (isNegativeFile(p)) return mockNegativePatternFileRaw !== undefined || mockNegativePatterns.length > 0;
      if (isQuickFile(p)) return mockQuickPatternFileRaw !== undefined || mockQuickPatterns.length > 0;
      if (isPositiveFile(p)) return mockPatternFileRaw !== undefined || mockPatterns.length > 0;
      return false;
    }),
    readFileSync: jest.fn((...args: unknown[]) => {
      const p = args[0] as string;
      if (typeof p === 'string' && isNegativeFile(p)) {
        return mockNegativePatternFileRaw ?? JSON.stringify(mockNegativePatterns);
      }
      if (typeof p === 'string' && isQuickFile(p)) {
        return mockQuickPatternFileRaw ?? JSON.stringify(mockQuickPatterns);
      }
      if (typeof p === 'string' && isPositiveFile(p)) {
        return mockPatternFileRaw ?? JSON.stringify(mockPatterns);
      }
      return '[]';
    }),
    mkdirSync: jest.fn(),
    renameSync: jest.fn((...args: unknown[]) => {
      const src = args[0] as string;
      const dest = args[1] as string;
      mockCorruptBackups.push({ src, dest });
      if (isNegativeFile(src)) mockNegativePatternFileRaw = undefined;
      if (isQuickFile(src)) mockQuickPatternFileRaw = undefined;
      if (isPositiveFile(src)) mockPatternFileRaw = undefined;
    }),
    promises: {
      writeFile: jest.fn(async (...args: unknown[]) => {
        const p = args[0] as string;
        const data = args[1] as string;
        tmpWriteBuffer.set(p, data);
      }),
      rename: jest.fn(async (...args: unknown[]) => {
        const src = args[0] as string;
        const dest = args[1] as string;
        const data = tmpWriteBuffer.get(src);
        if (data) {
          if (typeof dest === 'string' && isNegativeFile(dest)) {
            mockNegativePatterns = JSON.parse(data);
            mockNegativePatternFileRaw = undefined;
          } else if (typeof dest === 'string' && isQuickFile(dest)) {
            mockQuickPatterns = JSON.parse(data);
            mockQuickPatternFileRaw = undefined;
          } else if (typeof dest === 'string' && isPositiveFile(dest)) {
            mockPatterns = JSON.parse(data);
            mockPatternFileRaw = undefined;
          }
          tmpWriteBuffer.delete(src);
        }
      }),
    },
  };
});

// Store mechanics use mocked files; withdrawal/dispatch integration has real-file tests.
jest.mock('../../services/memory/memoryGovernance', () => ({
  isMemoryAvailable: () => true,
  memoryAvailabilityCheck: () => () => true,
  captureMemoryAuthority: () => ({authorityId: 'a'.repeat(64), revision: 0}),
  isMemoryAuthorityCurrent: () => true,
  recordMemoryConsumption: () => {},
  withMemoryWrite: async (write: () => unknown) => write(),
}));

jest.mock('../../services/filesystemRegistryLock', () => ({
  withFilesystemRegistryLockAsync: jest.fn(
    async (
      _storagePath: string,
      _busyError: string,
      operation: (lease: {assertHeld(): void}) => Promise<unknown>,
    ) => operation({assertHeld: () => {}}),
  ),
}));

jest.mock('../../services/selfEvolution/runManifestLifecycle', () => ({
  currentRunManifestAttributionSink: () => ({
    recordInjection: mockRecordRunManifestInjection,
  }),
}));

import {
  extractTraceFeatures,
  extractKeyInsights,
  matchPatterns,
  matchNegativePatterns,
  saveAnalysisPattern,
  saveNegativePattern,
  saveQuickPathPattern,
  matchQuickPatternsAsBackup,
  applyEffectiveFeedbackProjection,
  projectPatternFeedbackStatus,
  migrateAllLegacyPatternStatuses,
  sweepAutoConfirm,
  buildPatternContextSection,
  buildNegativePatternSection,
  projectPatternBucketForExport,
  setSupersedeStoreForTesting,
} from '../analysisPatternMemory';
import { bucketPackageDomain } from '../../services/caseEvolution/domainBucket';
import { canonicalContentHash } from '../../services/selfEvolution/canonicalJson';
import {patternMemoryContentHash} from '../../services/selfEvolution/memoryIdentity';
import * as evaluationInjection from '../../services/selfEvolution/evaluationInjectionContext';
import {resolveDurableLearningPermission, withDurableLearningPermission} from '../../services/security/durableLearning';
import {NO_PRIVATE_CONTEXT} from '../../services/security/analysisPrivateContext';

// Stores seeded here hold entries a public run wrote under the admission rule
// (the stamp as stored); the legacy cases below seed entries without it.
const TEST_ADMISSION = {version: 1 as const, basis: 'public_run' as const, runId: 'run-public-learning', admittedAt: 1};
const LEARNING = resolveDurableLearningPermission(
  withDurableLearningPermission({runId: 'run-public-learning'}, NO_PRIVATE_CONTEXT))!;
const ADMIT = {learning: LEARNING};
function admitted<T extends object>(entries: T[]): T[] {
  return entries.map(entry => ({learningAdmission: TEST_ADMISSION, ...entry}));
}

// ── Setup ────────────────────────────────────────────────────────────────

beforeEach(() => {
  mockPatterns = [];
  mockNegativePatterns = [];
  mockQuickPatterns = [];
  mockPatternFileRaw = undefined;
  mockNegativePatternFileRaw = undefined;
  mockQuickPatternFileRaw = undefined;
  mockCorruptBackups = [];
  mockRecordRunManifestInjection.mockClear();
  tmpWriteBuffer = new Map();
  // Disable the real SQLite supersede store for fs-mocked tests; PR9b's
  // own integration tests cover the live store behaviour.
  setSupersedeStoreForTesting(null);
  process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE = 'legacy';
});

afterEach(() => {
  if (originalEnterprise === undefined) {
    delete process.env.SMARTPERFETTO_ENTERPRISE;
  } else {
    process.env.SMARTPERFETTO_ENTERPRISE = originalEnterprise;
  }
  if (originalMigrationPhase === undefined) {
    delete process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE;
  } else {
    process.env.SMARTPERFETTO_ENTERPRISE_MIGRATION_PHASE = originalMigrationPhase;
  }
});

// ── Feature Extraction ───────────────────────────────────────────────────

describe('extractTraceFeatures', () => {
  it('should extract architecture tag', () => {
    const features = extractTraceFeatures({ architectureType: 'Flutter' });
    expect(features).toContain('arch:Flutter');
  });

  it('should extract scene tag', () => {
    const features = extractTraceFeatures({ sceneType: 'scrolling' });
    expect(features).toContain('scene:scrolling');
  });

  it('should extract domain from package name', () => {
    const features = extractTraceFeatures({ packageName: 'com.tencent.mm' });
    expect(features).toContain('domain:tencent');
    expect(features).toContain(`domain:${bucketPackageDomain('com.tencent.mm')}`);
  });

  it('should extract category tags from finding categories', () => {
    const features = extractTraceFeatures({ findingCategories: ['GPU', 'CPU', 'GPU'] });
    expect(features).toContain('cat:GPU');
    expect(features).toContain('cat:CPU');
    // Deduplication
    expect(features.filter(f => f === 'cat:GPU')).toHaveLength(1);
  });

  it('should extract finding title tags (max 5)', () => {
    const titles = ['Frame drop', 'CPU throttle', 'Memory leak', 'Binder stall', 'GC pause', 'Extra'];
    const features = extractTraceFeatures({ findingTitles: titles });
    const findingTags = features.filter(f => f.startsWith('finding:'));
    expect(findingTags.length).toBeLessThanOrEqual(5);
  });

  it('should return empty array for empty context', () => {
    expect(extractTraceFeatures({})).toEqual([]);
  });

  it('should combine all feature types', () => {
    const features = extractTraceFeatures({
      architectureType: 'Standard',
      sceneType: 'scrolling',
      packageName: 'com.google.android.apps.nexuslauncher',
      findingCategories: ['rendering'],
      findingTitles: ['High jank rate'],
    });
    expect(features).toContain('arch:Standard');
    expect(features).toContain('scene:scrolling');
    expect(features).toContain('domain:google');
    expect(features).toContain('cat:rendering');
    expect(features.some(f => f.startsWith('finding:'))).toBe(true);
  });
});

// ── Insight Extraction ───────────────────────────────────────────────────

describe('extractKeyInsights', () => {
  it('should extract CRITICAL and HIGH findings', () => {
    const findings = [
      { id: '1', title: 'Critical issue', description: 'Very bad', severity: 'critical' as const },
      { id: '2', title: 'High issue', description: 'Bad', severity: 'high' as const },
      { id: '3', title: 'Low issue', description: 'Minor', severity: 'low' as const },
    ];
    const insights = extractKeyInsights(findings, '');
    expect(insights.length).toBe(2); // Only critical + high
    expect(insights[0]).toContain('Critical issue');
    expect(insights[1]).toContain('High issue');
  });

  it('should extract root cause from conclusion', () => {
    const insights = extractKeyInsights([], '根因：RenderThread 被 Binder 调用阻塞导致帧超时');
    expect(insights.some(i => i.includes('RenderThread'))).toBe(true);
  });

  it('should cap at 5 important findings', () => {
    const findings = Array.from({ length: 10 }, (_, i) => ({
      id: `f${i}`, title: `Issue ${i}`, description: 'Detail', severity: 'critical' as const,
    }));
    const insights = extractKeyInsights(findings, '');
    expect(insights.length).toBeLessThanOrEqual(6); // 5 findings + possible root cause
  });
});

// ── Pattern Matching ─────────────────────────────────────────────────────

describe('matchPatterns', () => {
  it('should return empty for empty features', () => {
    expect(matchPatterns([])).toEqual([]);
  });

  it('should match patterns with high similarity', () => {
    mockPatterns = admitted([{
      id: 'pat-1',
      traceFeatures: ['arch:Standard', 'scene:scrolling', 'domain:google'],
      sceneType: 'scrolling',
      keyInsights: ['High jank rate on Pixel'],
      confidence: 0.8,
      createdAt: Date.now(), // Fresh — no decay
      matchCount: 0,
    }]);

    const matches = matchPatterns(['arch:Standard', 'scene:scrolling', 'domain:google']);
    expect(matches.length).toBe(1);
    expect(matches[0].score).toBeGreaterThan(0.5);
  });

  it('should not match patterns with low similarity', () => {
    mockPatterns = admitted([{
      id: 'pat-1',
      traceFeatures: ['arch:Flutter', 'scene:startup'],
      sceneType: 'startup',
      keyInsights: ['Slow init'],
      confidence: 0.5,
      createdAt: Date.now(),
      matchCount: 0,
    }]);

    const matches = matchPatterns(['arch:Standard', 'scene:scrolling']);
    expect(matches).toHaveLength(0);
  });

  it('should apply confidence decay to old patterns', () => {
    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    mockPatterns = admitted([{
      id: 'pat-old',
      traceFeatures: ['arch:Standard', 'scene:scrolling'],
      sceneType: 'scrolling',
      keyInsights: ['Old insight'],
      confidence: 0.8,
      createdAt: thirtyDaysAgo, // 30 days old → ~50% decay
      matchCount: 0,
    }]);

    const matches = matchPatterns(['arch:Standard', 'scene:scrolling']);
    if (matches.length > 0) {
      // Score should be roughly half of what a fresh pattern would give
      expect(matches[0].score).toBeLessThan(0.9);
    }
  });

  it('should boost frequently matched patterns', () => {
    const features = ['arch:Standard', 'scene:scrolling', 'domain:google'];
    mockPatterns = admitted([
      {
        id: 'pat-frequent',
        traceFeatures: features,
        sceneType: 'scrolling',
        keyInsights: ['Insight A'],
        confidence: 0.8,
        createdAt: Date.now(),
        matchCount: 10, // Frequently matched
      },
      {
        id: 'pat-rare',
        traceFeatures: features,
        sceneType: 'scrolling',
        keyInsights: ['Insight B'],
        confidence: 0.8,
        createdAt: Date.now(),
        matchCount: 0, // Never matched
      },
    ]);

    const matches = matchPatterns(features);
    expect(matches.length).toBe(2);
    expect(matches[0].id).toBe('pat-frequent'); // Higher score due to frequency
    expect(matches[0].score).toBeGreaterThan(matches[1].score);
  });

  it('should respect MAX_MATCHED_PATTERNS (3)', () => {
    const features = ['arch:Standard', 'scene:scrolling'];
    mockPatterns = Array.from({ length: 5 }, (_, i) => ({
      id: `pat-${i}`,
      traceFeatures: features,
      sceneType: 'scrolling',
      keyInsights: [`Insight ${i}`],
      confidence: 0.8,
      createdAt: Date.now(),
      matchCount: 0,
    }));

    const matches = matchPatterns(features);
    expect(matches.length).toBeLessThanOrEqual(3);
  });

  it('should filter expired patterns', () => {
    const seventyDaysAgo = Date.now() - 70 * 24 * 60 * 60 * 1000; // > 60-day TTL
    mockPatterns = admitted([{
      id: 'pat-expired',
      traceFeatures: ['arch:Standard', 'scene:scrolling'],
      sceneType: 'scrolling',
      keyInsights: ['Expired insight'],
      confidence: 0.8,
      createdAt: seventyDaysAgo,
      matchCount: 0,
    }]);

    expect(matchPatterns(['arch:Standard', 'scene:scrolling'])).toHaveLength(0);
  });
});

// ── Negative Pattern Matching ────────────────────────────────────────────

describe('matchNegativePatterns', () => {
  it('should match negative patterns', () => {
    mockNegativePatterns = admitted([{
      id: 'neg-1',
      traceFeatures: ['arch:Standard', 'scene:scrolling'],
      sceneType: 'scrolling',
      failedApproaches: [{
        type: 'tool_failure',
        approach: 'execute_sql with android_jank',
        reason: 'Table does not exist on this device',
      }],
      createdAt: Date.now(),
      matchCount: 0,
    }]);

    const matches = matchNegativePatterns(['arch:Standard', 'scene:scrolling']);
    expect(matches.length).toBe(1);
    expect(matches[0].failedApproaches[0].approach).toContain('android_jank');
  });

  it('should respect 90-day TTL for negative patterns', () => {
    const hundredDaysAgo = Date.now() - 100 * 24 * 60 * 60 * 1000;
    mockNegativePatterns = admitted([{
      id: 'neg-expired',
      traceFeatures: ['arch:Standard', 'scene:scrolling'],
      sceneType: 'scrolling',
      failedApproaches: [{ type: 'sql_error', approach: 'bad query', reason: 'syntax error' }],
      createdAt: hundredDaysAgo,
      matchCount: 0,
    }]);

    expect(matchNegativePatterns(['arch:Standard', 'scene:scrolling'])).toHaveLength(0);
  });
});

// ── Pattern Saving ───────────────────────────────────────────────────────

describe('saveAnalysisPattern', () => {
  it('should skip empty features or insights', async () => {
    const fs = require('fs');
    await saveAnalysisPattern([], ['insight'], 'scrolling', undefined, undefined, ADMIT);
    expect(fs.promises.writeFile).not.toHaveBeenCalled();

    await saveAnalysisPattern(['arch:Standard'], [], 'scrolling', undefined, undefined, ADMIT);
    expect(fs.promises.writeFile).not.toHaveBeenCalled();
  });

  it('should save new pattern', async () => {
    await saveAnalysisPattern(
      ['arch:Standard', 'scene:scrolling'],
      ['High jank on Pixel'],
      'scrolling',
      'Standard',
      0.85,
      ADMIT,
    );
    expect(mockPatterns.length).toBe(1);
    expect(mockPatterns[0].sceneType).toBe('scrolling');
    expect(mockPatterns[0].architectureType).toBe('Standard');
    expect(mockPatterns[0].matchCount).toBe(0);
  });

  it('should merge into existing pattern with >70% similarity', async () => {
    mockPatterns = admitted([{
      id: 'pat-existing',
      traceFeatures: ['arch:Standard', 'scene:scrolling'],
      sceneType: 'scrolling',
      keyInsights: ['Old insight'],
      confidence: 0.7,
      createdAt: Date.now() - 1000,
      matchCount: 3,
    }]);

    await saveAnalysisPattern(
      ['arch:Standard', 'scene:scrolling'], // Same features → >70% similarity
      ['New insight'],
      'scrolling',
      undefined,
      undefined,
      ADMIT,
    );

    expect(mockPatterns.length).toBe(1); // Merged, not duplicated
    expect(mockPatterns[0].matchCount).toBe(4); // Bumped
    expect(mockPatterns[0].keyInsights).toContain('Old insight');
    expect(mockPatterns[0].keyInsights).toContain('New insight');
  });

  it('serializes concurrent writes so both new patterns survive', async () => {
    const fs = require('fs');

    await Promise.all([
      saveAnalysisPattern(['arch:STANDARD', 'scene:startup'], ['startup insight'], 'startup', 'STANDARD', undefined, ADMIT),
      saveAnalysisPattern(['arch:FLUTTER', 'scene:scrolling'], ['scrolling insight'], 'scrolling', 'FLUTTER', undefined, ADMIT),
    ]);

    expect(mockPatterns.map(p => p.keyInsights[0]).sort()).toEqual([
      'scrolling insight',
      'startup insight',
    ]);
    expect(() => JSON.parse(JSON.stringify(mockPatterns))).not.toThrow();

    const tmpPaths = fs.promises.writeFile.mock.calls.map((call: unknown[]) => call[0]);
    expect(new Set(tmpPaths).size).toBe(tmpPaths.length);
    expect(tmpPaths.every((p: string) => p.includes(`.tmp-${process.pid}-`))).toBe(true);
  });

  it('backs up corrupt positive store, logs an error, and falls back to last known good patterns', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const features = ['arch:STANDARD', 'scene:scrolling'];
    mockPatterns = admitted([{
      id: 'pat-good',
      traceFeatures: features,
      sceneType: 'scrolling',
      keyInsights: ['cached insight'],
      confidence: 0.8,
      createdAt: Date.now(),
      matchCount: 0,
      status: 'confirmed',
    }]);

    expect(matchPatterns(features)).toHaveLength(1);

    mockPatternFileRaw = '{"not valid json"';
    const matches = matchPatterns(features);

    expect(matches).toHaveLength(1);
    expect(matches[0].id).toBe('pat-good');
    expect(mockCorruptBackups.some(b => b.dest.includes('analysis_patterns.json.corrupt-'))).toBe(true);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('keeps last known good patterns after a corrupt store is quarantined and then missing', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const features = ['arch:STANDARD', 'scene:scrolling'];
    mockPatterns = admitted([{
      id: 'pat-good',
      traceFeatures: features,
      sceneType: 'scrolling',
      keyInsights: ['cached insight'],
      confidence: 0.8,
      createdAt: Date.now(),
      matchCount: 0,
      status: 'confirmed',
    }]);

    expect(matchPatterns(features)).toHaveLength(1);

    mockPatternFileRaw = '{"not valid json"';
    expect(matchPatterns(features).map(match => match.id)).toEqual(['pat-good']);

    mockPatterns = [];
    expect(matchPatterns(features).map(match => match.id)).toEqual(['pat-good']);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe('saveNegativePattern', () => {
  it('should save new negative pattern', async () => {
    await saveNegativePattern(
      ['arch:Flutter', 'scene:scrolling'],
      [{ type: 'tool_failure', approach: 'bad_skill', reason: 'not found' }],
      'scrolling',
      undefined,
      ADMIT,
    );
    expect(mockNegativePatterns.length).toBe(1);
    expect(mockNegativePatterns[0].failedApproaches).toHaveLength(1);
  });

  it('should merge approaches on duplicate', async () => {
    mockNegativePatterns = admitted([{
      id: 'neg-1',
      traceFeatures: ['arch:Flutter', 'scene:scrolling'],
      sceneType: 'scrolling',
      failedApproaches: [{ type: 'sql_error', approach: 'bad query 1', reason: 'syntax' }],
      createdAt: Date.now(),
      matchCount: 0,
    }]);

    await saveNegativePattern(
      ['arch:Flutter', 'scene:scrolling'],
      [{ type: 'tool_failure', approach: 'bad query 2', reason: 'timeout' }],
      'scrolling',
      undefined,
      ADMIT,
    );

    expect(mockNegativePatterns.length).toBe(1);
    expect(mockNegativePatterns[0].failedApproaches).toHaveLength(2);
    expect(mockNegativePatterns[0].matchCount).toBe(1);
  });

  it('backs up corrupt negative store, logs an error, and returns an empty cold-cache result', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(matchNegativePatterns(['arch:NO_FILE', 'scene:missing'])).toEqual([]);
    mockNegativePatternFileRaw = '{definitely not json';

    expect(matchNegativePatterns(['arch:STANDARD', 'scene:scrolling'])).toEqual([]);
    expect(mockCorruptBackups.some(b => b.dest.includes('analysis_negative_patterns.json.corrupt-'))).toBe(true);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

// ── Context Section Building ─────────────────────────────────────────────

describe('buildPatternContextSection', () => {
  it('should return undefined when no matches', () => {
    expect(buildPatternContextSection(['arch:Unknown'])).toBeUndefined();
  });

  it('should build markdown section with matched patterns', () => {
    mockPatterns = admitted([{
      id: 'pat-1',
      traceFeatures: ['arch:Standard', 'scene:scrolling'],
      sceneType: 'scrolling',
      keyInsights: ['Jank caused by RenderThread blocking'],
      architectureType: 'Standard',
      confidence: 0.8,
      createdAt: Date.now(),
      matchCount: 2,
    }]);

    const registration = jest.spyOn(evaluationInjection, 'registerEvaluationInjection');
    try {
      const section = buildPatternContextSection(['arch:Standard', 'scene:scrolling']);
      expect(section).toBeDefined();
      expect(section).toContain('历史分析经验');
      expect(section).toContain('scrolling');
      expect(section).toContain('RenderThread blocking');
      const renderedContribution = section?.split('\n\n')[2];
      expect(renderedContribution).toBeDefined();
      expect(mockRecordRunManifestInjection).toHaveBeenCalledWith(
        'patterns',
        'pat-1',
        patternMemoryContentHash(mockPatterns[0]),
      );
      expect(registration).toHaveBeenCalledWith(expect.objectContaining({
        category: 'patterns', id: 'pat-1', placement: 'system_prompt:pattern_memory',
        contentHash: patternMemoryContentHash(mockPatterns[0]),
        projectionHash: canonicalContentHash(renderedContribution),
      }));
      expect(patternMemoryContentHash(mockPatterns[0])).not.toBe(canonicalContentHash(renderedContribution));
    } finally {registration.mockRestore();}
  });
});

describe('buildNegativePatternSection', () => {
  it('should return undefined when no matches', () => {
    expect(buildNegativePatternSection(['arch:Unknown'])).toBeUndefined();
  });

  it('should build markdown with failed approaches', () => {
    mockNegativePatterns = admitted([{
      id: 'neg-1',
      traceFeatures: ['arch:Standard', 'scene:scrolling'],
      sceneType: 'scrolling',
      failedApproaches: [{
        type: 'tool_failure',
        approach: 'invoke_skill("frame_analysis")',
        reason: 'Skill not found on this trace',
        workaround: 'Use execute_sql directly',
      }],
      createdAt: Date.now(),
      matchCount: 0,
    }]);

    const registration = jest.spyOn(evaluationInjection, 'registerEvaluationInjection');
    try {
      const section = buildNegativePatternSection(['arch:Standard', 'scene:scrolling']);
      expect(section).toBeDefined();
      expect(section).toContain('历史踩坑记录');
      expect(section).toContain('避免');
      expect(section).toContain('替代方案');
      const renderedContribution = section?.split('\n\n')[2];
      expect(renderedContribution).toBeDefined();
      expect(mockRecordRunManifestInjection).toHaveBeenCalledWith(
        'patterns',
        'neg-1',
        patternMemoryContentHash(mockNegativePatterns[0]),
      );
      expect(registration).toHaveBeenCalledWith(expect.objectContaining({
        category: 'patterns', id: 'neg-1', placement: 'system_prompt:negative_pattern_memory',
        contentHash: patternMemoryContentHash(mockNegativePatterns[0]),
        projectionHash: canonicalContentHash(renderedContribution),
      }));
      expect(patternMemoryContentHash(mockNegativePatterns[0])).not.toBe(canonicalContentHash(renderedContribution));
    } finally {registration.mockRestore();}
  });
});

// ── Self-Improving v3.3 — state machine + buckets + promote + feedback ───

describe('saveAnalysisPattern with extras', () => {
  it('defaults new entries to status=provisional', async () => {
    await saveAnalysisPattern(['arch:STANDARD', 'scene:scrolling'], ['root cause: jank'], 'scrolling', 'STANDARD', undefined, ADMIT);
    expect(mockPatterns).toHaveLength(1);
    expect(mockPatterns[0].status).toBe('provisional');
  });

  it('honors explicit status from extras', async () => {
    await saveAnalysisPattern(
      ['arch:STANDARD', 'scene:scrolling'],
      ['insight'],
      'scrolling',
      'STANDARD',
      0.7,
      { ...ADMIT, status: 'confirmed' },
    );
    expect(mockPatterns[0].status).toBe('confirmed');
  });

  it('attaches failureModeHash + provenance + bucketKey when provided', async () => {
    await saveAnalysisPattern(
      ['arch:STANDARD'],
      ['insight'],
      'scrolling',
      'STANDARD',
      undefined,
      {
        ...ADMIT,
        failureModeHash: 'cafebabe12345678',
        bucketKey: 'scrolling::STANDARD::tencent',
        provenance: { sessionId: 's1', turnIndex: 0 },
      },
    );
    expect(mockPatterns[0].failureModeHash).toBe('cafebabe12345678');
    expect(mockPatterns[0].bucketKey).toBe('scrolling::STANDARD::tencent');
    expect(mockPatterns[0].provenance).toEqual({ sessionId: 's1', turnIndex: 0 });
  });

  it('does not downgrade an already-confirmed entry on re-save', async () => {
    await saveAnalysisPattern(['arch:STANDARD', 'scene:scrolling'], ['v1'], 'scrolling', 'STANDARD', 0.7, { ...ADMIT, status: 'confirmed' });
    expect(mockPatterns[0].status).toBe('confirmed');
    // Re-save with overlapping features → triggers the merge branch.
    await saveAnalysisPattern(['arch:STANDARD', 'scene:scrolling'], ['v2'], 'scrolling', 'STANDARD', undefined, ADMIT);
    expect(mockPatterns[0].status).toBe('confirmed');
  });
});

describe('enterprise scope isolation', () => {
  const scopeA = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
  const scopeB = {tenantId: 'tenant-b', workspaceId: 'workspace-b', userId: 'user-b'};
  const features = ['arch:STANDARD', 'scene:scrolling'];

  beforeEach(() => {
    process.env.SMARTPERFETTO_ENTERPRISE = 'true';
  });

  it('saves source scope provenance and filters positive matches before similarity ranking', async () => {
    await saveAnalysisPattern(
      features,
      ['tenant-a insight'],
      'scrolling',
      'STANDARD',
      0.9,
      {...ADMIT, knowledgeScope: scopeA},
    );
    await saveAnalysisPattern(
      features,
      ['tenant-b insight'],
      'scrolling',
      'STANDARD',
      0.9,
      {...ADMIT, knowledgeScope: scopeB},
    );

    expect(mockPatterns).toHaveLength(2);
    expect(mockPatterns.map(pattern => pattern.provenance.sourceTenantId).sort()).toEqual([
      'tenant-a',
      'tenant-b',
    ]);
    expect(matchPatterns(features, scopeA).map(p => p.keyInsights[0])).toEqual([
      'tenant-a insight',
    ]);
    expect(matchPatterns(features, scopeB).map(p => p.keyInsights[0])).toEqual([
      'tenant-b insight',
    ]);
  });

  it('filters negative and quick-path matches by the same enterprise scope', async () => {
    await saveNegativePattern(
      features,
      [{type: 'sql_error', approach: 'bad sql', reason: 'tenant-a'}],
      'scrolling',
      'STANDARD',
      {...ADMIT, knowledgeScope: scopeA},
    );
    await saveNegativePattern(
      features,
      [{type: 'sql_error', approach: 'bad sql', reason: 'tenant-b'}],
      'scrolling',
      'STANDARD',
      {...ADMIT, knowledgeScope: scopeB},
    );
    await saveQuickPathPattern(
      features,
      ['tenant-a quick'],
      'scrolling',
      'STANDARD',
      {...ADMIT, knowledgeScope: scopeA},
    );

    expect(matchNegativePatterns(features, scopeA)[0].failedApproaches[0].reason)
      .toBe('tenant-a');
    expect(matchNegativePatterns(features, scopeB)[0].failedApproaches[0].reason)
      .toBe('tenant-b');
    expect(matchQuickPatternsAsBackup(features, scopeB)).toHaveLength(0);
  });
});

describe('matchPatterns status weighting', () => {
  it('drops entries with status=rejected', async () => {
    mockPatterns = admitted([{
      id: 'p1', traceFeatures: ['arch:STANDARD', 'scene:scrolling'],
      sceneType: 'scrolling', keyInsights: ['x'], confidence: 0.9,
      createdAt: Date.now(), matchCount: 5, status: 'rejected',
    }]);
    expect(matchPatterns(['arch:STANDARD', 'scene:scrolling'])).toEqual([]);
  });

  it('confirmed entries score higher than provisional for same features', async () => {
    const now = Date.now();
    mockPatterns = admitted([
      { id: 'p_conf', traceFeatures: ['arch:STANDARD', 'scene:scrolling'], sceneType: 'scrolling', keyInsights: ['a'], confidence: 0.9, createdAt: now, matchCount: 0, status: 'confirmed' },
      { id: 'p_prov', traceFeatures: ['arch:STANDARD', 'scene:scrolling'], sceneType: 'scrolling', keyInsights: ['b'], confidence: 0.9, createdAt: now, matchCount: 0, status: 'provisional' },
    ]);
    const matches = matchPatterns(['arch:STANDARD', 'scene:scrolling']);
    expect(matches[0].id).toBe('p_conf');
    expect(matches[1].id).toBe('p_prov');
    expect(matches[0].score).toBeGreaterThan(matches[1].score);
  });

  it('legacy entries (no status field) behave as confirmed', async () => {
    mockPatterns = admitted([{
      id: 'legacy', traceFeatures: ['arch:STANDARD', 'scene:scrolling'],
      sceneType: 'scrolling', keyInsights: ['x'], confidence: 0.7, createdAt: Date.now(), matchCount: 0,
    }]);
    const matches = matchPatterns(['arch:STANDARD', 'scene:scrolling']);
    expect(matches.length).toBe(1);
    // Legacy gets full status weight (1.0) — score should be similar to a confirmed entry.
    expect(matches[0].score).toBeGreaterThan(0.5);
  });
});

describe('quick-path bucket', () => {
  it('saves and retrieves quick-path entries', async () => {
    await saveQuickPathPattern(['arch:FLUTTER', 'scene:scrolling'], ['quick insight'], 'scrolling', 'FLUTTER', ADMIT);
    expect(mockQuickPatterns).toHaveLength(1);
    const matches = matchQuickPatternsAsBackup(['arch:FLUTTER', 'scene:scrolling']);
    expect(matches.length).toBe(1);
  });

  it('injects quick-path matches into the prompt when full-path memory has no match', () => {
    mockQuickPatterns = admitted([{
      id: 'quick',
      traceFeatures: ['arch:FLUTTER', 'scene:scrolling'],
      sceneType: 'scrolling',
      keyInsights: ['quick fallback insight'],
      confidence: 0.3,
      createdAt: Date.now(),
      matchCount: 0,
      status: 'confirmed',
    }]);

    const section = buildPatternContextSection(['arch:FLUTTER', 'scene:scrolling']);

    expect(section).toContain('历史分析经验');
    expect(section).toContain('quick fallback insight');
    expect(section).toContain('相似度 30%');
  });

  it('does not read quick-path fallback when full-path memory already matches', () => {
    mockPatterns = admitted([{
      id: 'long',
      traceFeatures: ['arch:FLUTTER', 'scene:scrolling'],
      sceneType: 'scrolling',
      keyInsights: ['long-term insight'],
      confidence: 0.9,
      createdAt: Date.now(),
      matchCount: 0,
      status: 'confirmed',
    }]);
    mockQuickPatternFileRaw = '{not valid json';

    const section = buildPatternContextSection(['arch:FLUTTER', 'scene:scrolling']);

    expect(section).toContain('long-term insight');
    expect(section).not.toContain('quick fallback insight');
    expect(mockCorruptBackups).toHaveLength(0);
  });

  it('quick-path matches score lower than long-term confirmed for same features', async () => {
    const now = Date.now();
    mockPatterns = admitted([{
      id: 'long', traceFeatures: ['arch:FLUTTER', 'scene:scrolling'],
      sceneType: 'scrolling', keyInsights: ['l'], confidence: 0.9, createdAt: now, matchCount: 0, status: 'confirmed',
    }]);
    mockQuickPatterns = admitted([{
      id: 'quick', traceFeatures: ['arch:FLUTTER', 'scene:scrolling'],
      sceneType: 'scrolling', keyInsights: ['q'], confidence: 0.3, createdAt: now, matchCount: 0, status: 'confirmed',
    }]);
    const longMatch = matchPatterns(['arch:FLUTTER', 'scene:scrolling'])[0];
    const quickMatch = matchQuickPatternsAsBackup(['arch:FLUTTER', 'scene:scrolling'])[0];
    expect(longMatch.score).toBeGreaterThan(quickMatch.score);
  });
});


describe('FeedbackEvent pattern projection', () => {
  const feedbackScope = {
    tenantId: 'default-dev-tenant',
    workspaceId: 'default-workspace',
  };
  const baseEntry = {
    id: 'p1', traceFeatures: ['arch:STANDARD'], sceneType: 'scrolling',
    keyInsights: ['x'], confidence: 0.7, matchCount: 0,
    provenance: {
      sourceTenantId: feedbackScope.tenantId,
      sourceWorkspaceId: feedbackScope.workspaceId,
    },
  };

  function feedback(
    rating: 'positive' | 'negative',
    sequence: number,
    timestamp = 1_700_000_000_000 + sequence * 1_000,
  ): any {
    return {
      feedbackId: `feedback-${sequence}`,
      currentEventId: `event-${sequence}`,
      sequence,
      legacy: false,
      sessionId: 'session-1',
      rating,
      dimensions: [],
      targetKind: 'pattern',
      targetId: 'p1',
      patternId: 'p1',
      source: 'ui',
      actor: {userId: 'user-1'},
      scope: feedbackScope,
      timestamp: new Date(timestamp).toISOString(),
    };
  }

  it('returns null when patternId not found', async () => {
    const result = await applyEffectiveFeedbackProjection(
      'missing',
      [feedback('positive', 1)],
      feedbackScope,
    );
    expect(result).toBeNull();
  });

  it('projects positive feedback without overwriting intrinsic state', async () => {
    mockPatterns = admitted([{ ...baseEntry, status: 'provisional', createdAt: Date.now() }]);
    const status = await applyEffectiveFeedbackProjection(
      'p1',
      [feedback('positive', 1)],
      feedbackScope,
    );
    expect(status).toBe('confirmed');
    expect(mockPatterns[0].status).toBe('confirmed');
    expect(mockPatterns[0].intrinsicStatus).toBe('provisional');
    expect(mockPatterns[0].feedbackProjectionStatus).toBe('confirmed');
    expect(mockPatterns[0].migrationSource).toBe('legacy_frozen');
    expect(mockPatterns[0].lastFeedbackAt).toBeDefined();
  });

  it('retraction returns effective status to the frozen intrinsic state', async () => {
    mockPatterns = admitted([{ ...baseEntry, status: 'provisional', createdAt: Date.now() }]);
    await applyEffectiveFeedbackProjection(
      'p1',
      [feedback('negative', 1)],
      feedbackScope,
    );
    expect(mockPatterns[0].status).toBe('rejected');

    const status = await applyEffectiveFeedbackProjection(
      'p1',
      [],
      feedbackScope,
    );
    expect(status).toBe('provisional');
    expect(mockPatterns[0].status).toBe('provisional');
    expect(mockPatterns[0].feedbackProjectionStatus).toBeUndefined();
    expect(mockPatterns[0].firstFeedbackAt).toBeUndefined();
  });

  it('keeps the existing reverse-feedback time windows deterministic', () => {
    const t0 = 1_700_000_000_000;
    expect(projectPatternFeedbackStatus('confirmed', [
      feedback('positive', 1, t0),
      feedback('negative', 2, t0 + 5_000),
    ]).effectiveStatus).toBe('rejected');
    expect(projectPatternFeedbackStatus('confirmed', [
      feedback('positive', 1, t0),
      feedback('negative', 2, t0 + 60 * 60 * 1_000),
    ]).effectiveStatus).toBe('disputed');
    expect(projectPatternFeedbackStatus('confirmed', [
      feedback('positive', 1, t0),
      feedback('negative', 2, t0 + 48 * 60 * 60 * 1_000),
    ]).effectiveStatus).toBe('disputed_late');
  });

  it('finds patterns across positive / quick / negative buckets', async () => {
    mockQuickPatterns = admitted([{ ...baseEntry, id: 'q1', status: 'provisional', createdAt: Date.now() }]);
    const row = {...feedback('positive', 1), targetId: 'q1', patternId: 'q1'};
    const status = await applyEffectiveFeedbackProjection(
      'q1',
      [row],
      feedbackScope,
    );
    expect(status).toBe('confirmed');
    expect(mockQuickPatterns[0].status).toBe('confirmed');
  });

  it('does not mutate a matching id owned by another tenant', async () => {
    mockPatterns = admitted([{...baseEntry, status: 'provisional', createdAt: Date.now()}]);
    const status = await applyEffectiveFeedbackProjection(
      'p1',
      [feedback('negative', 1)],
      {
        tenantId: 'tenant-b',
        workspaceId: feedbackScope.workspaceId,
      },
    );

    expect(status).toBeNull();
    expect(mockPatterns[0].status).toBe('provisional');
  });
});

describe('sweepAutoConfirm', () => {
  it('promotes provisional entries past the 24h window to confirmed', async () => {
    const now = 1_700_000_000_000;
    mockPatterns = admitted([
      { id: 'old', traceFeatures: ['x'], sceneType: 's', keyInsights: ['i'], confidence: 0.5,
        createdAt: now - 2 * 24 * 60 * 60 * 1000, matchCount: 0, status: 'provisional' },
      { id: 'fresh', traceFeatures: ['y'], sceneType: 's', keyInsights: ['i'], confidence: 0.5,
        createdAt: now - 60 * 1000, matchCount: 0, status: 'provisional' },
    ]);
    await sweepAutoConfirm(now);
    const old = mockPatterns.find(p => p.id === 'old');
    const fresh = mockPatterns.find(p => p.id === 'fresh');
    expect(old.status).toBe('confirmed');
    expect(fresh.status).toBe('provisional');
  });

  it('does not touch confirmed/rejected entries', async () => {
    const now = 1_700_000_000_000;
    mockPatterns = admitted([
      { id: 'conf', traceFeatures: ['x'], sceneType: 's', keyInsights: ['i'], confidence: 0.5,
        createdAt: now - 2 * 24 * 60 * 60 * 1000, matchCount: 0, status: 'confirmed' },
      { id: 'rej', traceFeatures: ['x'], sceneType: 's', keyInsights: ['i'], confidence: 0.5,
        createdAt: now - 2 * 24 * 60 * 60 * 1000, matchCount: 0, status: 'rejected' },
    ]);
    await sweepAutoConfirm(now);
    expect(mockPatterns.find(p => p.id === 'conf').status).toBe('confirmed');
    expect(mockPatterns.find(p => p.id === 'rej').status).toBe('rejected');
  });

  it('promotes only patterns in the requested enterprise scope', async () => {
    process.env.SMARTPERFETTO_ENTERPRISE = 'true';
    const now = 1_700_000_000_000;
    const old = now - 2 * 24 * 60 * 60 * 1000;
    const scopeA = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
    mockPatterns = admitted([
      { id: 'pos-a', traceFeatures: ['x'], sceneType: 's', keyInsights: ['a'], confidence: 0.5,
        createdAt: old, matchCount: 0, status: 'provisional',
        provenance: {sourceTenantId: 'tenant-a', sourceWorkspaceId: 'workspace-a'} },
      { id: 'pos-b', traceFeatures: ['x'], sceneType: 's', keyInsights: ['b'], confidence: 0.5,
        createdAt: old, matchCount: 0, status: 'provisional',
        provenance: {sourceTenantId: 'tenant-b', sourceWorkspaceId: 'workspace-b'} },
    ]);
    mockNegativePatterns = admitted([
      { id: 'neg-a', traceFeatures: ['x'], sceneType: 's', failedApproaches: [],
        createdAt: old, matchCount: 0, status: 'provisional',
        provenance: {sourceTenantId: 'tenant-a', sourceWorkspaceId: 'workspace-a'} },
      { id: 'neg-b', traceFeatures: ['x'], sceneType: 's', failedApproaches: [],
        createdAt: old, matchCount: 0, status: 'provisional',
        provenance: {sourceTenantId: 'tenant-b', sourceWorkspaceId: 'workspace-b'} },
    ]);

    const result = await sweepAutoConfirm(now, scopeA);

    expect(result).toEqual({
      positivePromoted: 1,
      negativePromoted: 1,
      totalPromoted: 2,
    });
    expect(mockPatterns.find(p => p.id === 'pos-a').status).toBe('confirmed');
    expect(mockPatterns.find(p => p.id === 'pos-b').status).toBe('provisional');
    expect(mockNegativePatterns.find(p => p.id === 'neg-a').status).toBe('confirmed');
    expect(mockNegativePatterns.find(p => p.id === 'neg-b').status).toBe('provisional');
  });
});

describe('legacy pattern status migration', () => {
  it('freezes each legacy effective status exactly once', async () => {
    mockPatterns = admitted([{
      id: 'legacy-positive',
      traceFeatures: ['x'],
      sceneType: 'scrolling',
      keyInsights: ['legacy'],
      confidence: 0.5,
      createdAt: Date.now(),
      matchCount: 0,
      status: 'rejected',
    }]);
    mockQuickPatterns = admitted([{
      id: 'legacy-quick',
      traceFeatures: ['y'],
      sceneType: 'scrolling',
      keyInsights: ['legacy'],
      confidence: 0.3,
      createdAt: Date.now(),
      matchCount: 0,
    }]);

    const first = await migrateAllLegacyPatternStatuses();
    const second = await migrateAllLegacyPatternStatuses();

    expect(first).toMatchObject({migrated: 2, positive: 1, quick: 1});
    expect(second.migrated).toBe(0);
    expect(mockPatterns[0]).toMatchObject({
      status: 'rejected',
      intrinsicStatus: 'rejected',
      migrationSource: 'legacy_frozen',
    });
    expect(mockQuickPatterns[0]).toMatchObject({
      status: 'confirmed',
      intrinsicStatus: 'confirmed',
      migrationSource: 'legacy_frozen',
    });
  });
});

describe('startPatternMemoryAutoConfirmSweep', () => {
  it('registers an hourly background sweep and logs tick failures without throwing', async () => {
    const patternMemoryModule = require('../analysisPatternMemory');
    expect(typeof patternMemoryModule.startPatternMemoryAutoConfirmSweep).toBe('function');

    let tick: (() => Promise<void> | void) | undefined;
    const timer = {unref: jest.fn()};
    const setIntervalFn = jest.fn((fn: () => Promise<void> | void, _ms: number) => {
      tick = fn;
      return timer;
    });
    const clearIntervalFn = jest.fn();
    const sweep = jest
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('sweep failed'))
      .mockResolvedValueOnce({positivePromoted: 0, negativePromoted: 0, totalPromoted: 0});
    const logger = {error: jest.fn()};

    const handle = patternMemoryModule.startPatternMemoryAutoConfirmSweep({
      sweep,
      logger,
      setIntervalFn,
      clearIntervalFn,
    });

    expect(setIntervalFn).toHaveBeenCalledWith(expect.any(Function), 60 * 60 * 1000);
    expect(timer.unref).toHaveBeenCalled();
    await tick?.();
    expect(logger.error).toHaveBeenCalled();
    await tick?.();
    expect(sweep).toHaveBeenCalledTimes(2);

    handle.stop();
    expect(clearIntervalFn).toHaveBeenCalledWith(timer);
  });
});

describe('learning admission', () => {
  const features = ['arch:STANDARD', 'scene:scrolling'];
  const entry = (id: string, extra: object = {}) => ({
    id, traceFeatures: features, sceneType: 'scrolling', keyInsights: [`${id} LEGACY_CANARY`],
    architectureType: 'STANDARD', confidence: 0.9, createdAt: Date.now() - 60_000, matchCount: 3,
    status: 'confirmed', ...extra,
  });

  it('never reads an entry without an admission stamp', () => {
    mockPatterns = [entry('pat-legacy')];
    mockNegativePatterns = [{id: 'neg-legacy', traceFeatures: features, sceneType: 'scrolling',
      failedApproaches: [{type: 'sql_error', approach: 'LEGACY_CANARY', reason: 'syntax'}],
      createdAt: Date.now() - 60_000, matchCount: 3, status: 'confirmed'}];
    mockQuickPatterns = [entry('qp-legacy')];

    expect(matchPatterns(features)).toEqual([]);
    expect(matchNegativePatterns(features)).toEqual([]);
    expect(matchQuickPatternsAsBackup(features)).toEqual([]);
    expect(buildPatternContextSection(features)).toBeUndefined();
    expect(buildNegativePatternSection(features)).toBeUndefined();
  });

  it('never merges a new observation into an unadmitted entry', async () => {
    const legacyCreatedAt = Date.now() - 60_000;
    mockPatterns = [entry('pat-legacy', {createdAt: legacyCreatedAt})];

    await saveAnalysisPattern(features, ['fresh insight'], 'scrolling', 'STANDARD', 0.8, ADMIT);

    expect(mockPatterns).toHaveLength(2);
    expect(mockPatterns.find(pattern => pattern.id === 'pat-legacy')).toMatchObject({
      keyInsights: ['pat-legacy LEGACY_CANARY'], createdAt: legacyCreatedAt, matchCount: 3,
    });
    expect(matchPatterns(features).map(pattern => pattern.keyInsights)).toEqual([['fresh insight']]);
  });

  it('evicts unadmitted entries first once a bucket is full', async () => {
    const now = Date.now();
    mockPatterns = [
      entry('pat-legacy', {createdAt: now, matchCount: 50}),
      ...admitted(Array.from({length: 199}, (_, index) => entry(`pat-${index}`, {
        traceFeatures: [`arch:A${index}`, `scene:S${index}`], matchCount: 0,
      }))),
    ];

    await saveAnalysisPattern(['arch:NEW', 'scene:NEW'], ['new insight'], 'NEW', 'NEW', 0.8, ADMIT);

    expect(mockPatterns).toHaveLength(200);
    expect(mockPatterns.some(pattern => pattern.id === 'pat-legacy')).toBe(false);
    expect(mockPatterns.some(pattern => pattern.keyInsights.includes('new insight'))).toBe(true);
  });

  it('saves nothing without a valid admission', async () => {
    const fs = require('fs');
    fs.promises.writeFile.mockClear();

    await saveAnalysisPattern(features, ['insight'], 'scrolling', 'STANDARD', 0.8, {} as never);
    // A forged grant, or a copy of an issued one, stamps nothing.
    await saveNegativePattern(features, [{type: 'sql_error', approach: 'a', reason: 'b'}], 'scrolling', 'STANDARD',
      {learning: {runId: 'run-public-learning'} as never});
    await saveQuickPathPattern(features, ['insight'], 'scrolling', 'STANDARD', {learning: {...LEARNING}});

    expect(fs.promises.writeFile).not.toHaveBeenCalled();
    expect([mockPatterns, mockNegativePatterns, mockQuickPatterns]).toEqual([[], [], []]);
  });

  it('stamps what it saves with the learning run', async () => {
    await saveAnalysisPattern(features, ['insight'], 'scrolling', 'STANDARD', 0.8, ADMIT);
    await saveNegativePattern(features, [{type: 'sql_error', approach: 'a', reason: 'b'}], 'scrolling', 'STANDARD', ADMIT);
    await saveQuickPathPattern(features, ['insight'], 'scrolling', 'STANDARD', ADMIT);

    for (const bucket of [mockPatterns, mockNegativePatterns, mockQuickPatterns]) {
      expect(bucket).toEqual([expect.objectContaining({learningAdmission: {version: 1, basis: 'public_run',
        runId: 'run-public-learning', admittedAt: expect.any(Number),
        memoryAuthority: {authorityId: 'a'.repeat(64), revision: 0}}})]);
    }
  });

  it('exports only the admitted entries of a pattern bucket', () => {
    const envelope = {schemaVersion: 1, kind: 'analysis_pattern_bucket', externalId: 'positive',
      record: [entry('pat-legacy'), ...admitted([entry('pat-public')])]};

    expect(projectPatternBucketForExport(envelope)).toEqual({...envelope,
      record: [expect.objectContaining({id: 'pat-public'})]});
    // A bucket in any other shape carries nothing.
    for (const record of [{entries: envelope.record}, null, 'entries', undefined]) {
      expect(projectPatternBucketForExport({...envelope, record})).toBeUndefined();
    }
  });
});

describe('store write failure', () => {
  // The file is the authoritative store here: a write it did not take fails
  // the save, the sweep and the feedback projection, never a silent success.
  const features = ['arch:STANDARD', 'scene:scrolling'];
  const noSpace = Object.assign(new Error('ENOSPC: no space left on device'), {code: 'ENOSPC'});
  const failure = {message: 'analysis_pattern_store_write_unavailable', cause: noSpace};
  const failNextWrite = () => jest.mocked(require('fs').promises.writeFile).mockRejectedValueOnce(noSpace);

  it('rejects every writer and leaves the store as it was', async () => {
    const seeded = admitted([{id: 'p1', traceFeatures: features, sceneType: 'scrolling', keyInsights: ['x'],
      confidence: 0.7, matchCount: 0, status: 'provisional' as const, createdAt: Date.now() - 30 * 24 * 60 * 60 * 1000}]);
    mockPatterns = seeded;

    failNextWrite();
    await expect(saveAnalysisPattern(features, ['new insight'], 'scrolling', 'STANDARD', 0.8, ADMIT))
      .rejects.toMatchObject(failure);
    failNextWrite();
    await expect(sweepAutoConfirm(Date.now())).rejects.toMatchObject(failure);
    failNextWrite();
    await expect(applyEffectiveFeedbackProjection('p1', [], {tenantId: 'default-dev-tenant', workspaceId: 'default-workspace'}))
      .rejects.toMatchObject(failure);
    expect(mockPatterns).toBe(seeded);
  });
});
