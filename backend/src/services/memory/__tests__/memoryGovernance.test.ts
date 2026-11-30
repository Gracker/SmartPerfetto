// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.
import {resolveMemoryAuthorityPath} from '../../../runtimePaths';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';
import {memoryGovernancePath, withdrawMemory, isMemoryAvailable, listMemoryWithdrawals,
  withMemoryConsumption, recordMemoryConsumption, discardMemoryConsumptionPlacement,
  assertMemoryConsumptionCurrent, captureMemoryAuthority, withdrawMemoryScope} from '../memoryGovernance';
import {createRuntimeRunAuthorization} from '../../../agentRuntime/runAuthorizationFence';
import {RuntimeExecutionGuard} from '../../../agentRuntime/runtimeExecutionGuard';
import {createRuntimeAnalysisHistoryReader, type AnalysisHistoryTurn} from '../../../agentRuntime/analysisHistory';
import {withDurableLearningPermission, resolveDurableLearningPermission, admitLearnedEntry} from '../../security/durableLearning';
import {NO_PRIVATE_CONTEXT} from '../../security/analysisPrivateContext';
import {saveAnalysisPattern, readPatternBucketCensus, matchPatterns, withdrawAnalysisPattern} from '../../../agentv3/analysisPatternMemory';

const a = {tenantId: 'tenant-a', workspaceId: 'workspace-a', userId: 'user-a'};
const b = {...a, workspaceId: 'workspace-b'};
const ref = {kind: 'pattern' as const, id: 'pattern-a', sourceRunIds: ['source-a']};
let root: string;
let dataBefore: string | undefined;
let logsBefore: string | undefined;
beforeEach(() => {
  dataBefore = process.env.SMARTPERFETTO_BACKEND_DATA_DIR;
  logsBefore = process.env.SMARTPERFETTO_BACKEND_LOG_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-governance-'));
  process.env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(root, 'data');
  process.env.SMARTPERFETTO_BACKEND_LOG_DIR = path.join(root, 'logs');
});
afterEach(() => {
  if (dataBefore === undefined) delete process.env.SMARTPERFETTO_BACKEND_DATA_DIR;
  else process.env.SMARTPERFETTO_BACKEND_DATA_DIR = dataBefore;
  if (logsBefore === undefined) delete process.env.SMARTPERFETTO_BACKEND_LOG_DIR;
  else process.env.SMARTPERFETTO_BACKEND_LOG_DIR = logsBefore;
  fs.rmSync(root, {recursive: true, force: true});
});
const grant = (runId: string, scope = a) => resolveDurableLearningPermission(
  withDurableLearningPermission({...scope, runId}, NO_PRIVATE_CONTEXT))!;

describe('memory governance', () => {
  it('cold reads are zero-write; withdrawal persists, partitions and excludes descendants under a new id', () => {
    expect(isMemoryAvailable(ref, a)).toBe(true);
    expect(fs.existsSync(path.dirname(memoryGovernancePath(process.env, a)))).toBe(false);
    const first = withdrawMemory({...ref, actor: 'curator'}, a);
    expect(withdrawMemory({...ref, actor: 'curator'}, a)).toEqual(first);
    expect(listMemoryWithdrawals(a)).toHaveLength(1);
    expect(isMemoryAvailable({...ref, id: 'new-id'}, a)).toBe(false);
    expect(isMemoryAvailable(ref, b)).toBe(true);
    const persistedRoot = fs.realpathSync(process.env.SMARTPERFETTO_BACKEND_DATA_DIR!);
    expect(memoryGovernancePath(process.env, a).startsWith(persistedRoot + path.sep)).toBe(true);
    expect(resolveMemoryAuthorityPath(process.env, a).startsWith(persistedRoot + path.sep)).toBe(true);
    expect(path.dirname(memoryGovernancePath(process.env, a))).not.toBe(path.dirname(resolveMemoryAuthorityPath(process.env, a)));
  });
  it('uses the same withdrawal authority through a symlink alias of user data', () => {
    const data = process.env.SMARTPERFETTO_BACKEND_DATA_DIR!;
    fs.mkdirSync(data, {recursive: true});
    withdrawMemory({...ref, actor: 'curator'}, a);
    const authority = memoryGovernancePath(process.env, a);
    const alias = path.join(root, 'data-alias');
    fs.symlinkSync(data, alias, process.platform === 'win32' ? 'junction' : 'dir');
    process.env.SMARTPERFETTO_BACKEND_DATA_DIR = alias;
    expect(memoryGovernancePath(process.env, a)).toBe(authority);
    expect(isMemoryAvailable(ref, a)).toBe(false);
  });
  it('retries interrupted empty initialization, but never treats a ready authority as cold after journal loss', () => {
    const realRename = fs.renameSync;
    const failure = jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(target) === memoryGovernancePath(process.env, a)) throw new Error('injected write failure');
      return realRename(source, target);
    });
    expect(() => withdrawMemory({...ref, actor: 'curator'}, a)).toThrow('injected write failure');
    failure.mockRestore();
    expect(JSON.parse(fs.readFileSync(resolveMemoryAuthorityPath(process.env, a), 'utf8')).state).toBe('initializing');
    withdrawMemory({...ref, actor: 'curator'}, a);
    fs.rmSync(path.dirname(memoryGovernancePath(process.env, a)), {recursive: true});
    jest.isolateModules(() => {
      const reloaded = require('../memoryGovernance') as typeof import('../memoryGovernance');
      expect(() => reloaded.isMemoryAvailable(ref, a)).toThrow('memory_withdrawal_journal_unavailable');
    });
  });
  it('isolates a corrupt journal to its workspace', () => {
    withdrawMemory({...ref, actor: 'curator'}, a);
    fs.writeFileSync(memoryGovernancePath(process.env, a), '{broken');
    expect(isMemoryAvailable(ref, b)).toBe(true);
    expect(() => isMemoryAvailable(ref, a)).toThrow('memory withdrawal journal');
  });
  it('preserves withdrawal and new learning across a data-only mounted-root copy and process reload', () => {
    withdrawMemory({...ref, actor: 'curator'}, a);
    const fresh = {kind: 'pattern' as const, id: 'new-generation-note', admission: captureMemoryAuthority(a)};
    const copied = path.join(root, 'recreated-container-data');
    // This is the existing Docker/portable persisted unit: no sibling directory is copied.
    fs.cpSync(process.env.SMARTPERFETTO_BACKEND_DATA_DIR!, copied, {recursive: true});
    process.env.SMARTPERFETTO_BACKEND_DATA_DIR = copied;
    jest.isolateModules(() => {
      const reloaded = require('../memoryGovernance') as typeof import('../memoryGovernance');
      expect(reloaded.isMemoryAvailable(ref, a)).toBe(false);
      expect(reloaded.isMemoryAvailable(fresh, a)).toBe(true);
      expect(reloaded.captureMemoryAuthority(a)).toEqual(fresh.admission);
    });
    fs.rmSync(path.dirname(memoryGovernancePath(process.env, a)), {recursive: true});
    jest.isolateModules(() => {
      const reloaded = require('../memoryGovernance') as typeof import('../memoryGovernance');
      expect(() => reloaded.isMemoryAvailable(fresh, a)).toThrow('memory_withdrawal_journal_unavailable');
    });
  });
  it('generation reset preserves manual project memory while explicit ID withdrawal still blocks it', () => {
    const project = {kind: 'project_memory' as const, id: 'manual-project-note'};
    withMemoryConsumption(a, () => {
      recordMemoryConsumption(project, a);
      assertMemoryConsumptionCurrent();
      withdrawMemoryScope(a, 'curator', 'clear-learning-only');
      expect(isMemoryAvailable(project, a)).toBe(true);
      expect(isMemoryAvailable(ref, a)).toBe(false);
      expect(() => assertMemoryConsumptionCurrent()).not.toThrow();
      withdrawMemory({...project, actor: 'curator'}, a);
      expect(isMemoryAvailable(project, a)).toBe(false);
      expect(() => assertMemoryConsumptionCurrent()).toThrow('analysis_context_changed_restart_required');
    });
  });
  it('keeps opaque run IDs out of path validation while isolating nested runs', () => {
    withMemoryConsumption({...a, runId: 'outer opaque label'}, () => {
      recordMemoryConsumption(ref, a);
      withMemoryConsumption({...a, runId: 'inner opaque label'}, () => {
        withdrawMemory({...ref, actor: 'curator'}, a);
        expect(() => assertMemoryConsumptionCurrent()).not.toThrow();
      });
      expect(() => assertMemoryConsumptionCurrent()).toThrow('analysis_context_changed_restart_required');
    });
  });
  it('rejects a model-dispatch fence without an issued consumption context', () => {
    const lease = new RuntimeExecutionGuard().begin({runtime: 'claude-agent-sdk', sessionId: 'unissued'});
    const run = createRuntimeRunAuthorization({options: a, executionLease: lease});
    expect(() => run.assertActive()).toThrow('memory_dispatch_context_required');
  });
  it('withdraws prior generations idempotently while permitting newly admitted learning', async () => {
    const features = ['scene:scrolling', 'arch:standard'];
    await saveAnalysisPattern(features, ['old'], 'scrolling', 'standard', 1, {knowledgeScope: a, learning: grant('old'), status: 'confirmed'});
    const withdrawal = withdrawMemoryScope(a, 'curator', 'reset-action');
    expect(matchPatterns(features, a)).toEqual([]);
    await saveAnalysisPattern(features, ['new'], 'scrolling', 'standard', 1, {knowledgeScope: a, learning: grant('new'), status: 'confirmed'});
    expect(matchPatterns(features, a)).toHaveLength(1);
    expect(withdrawMemoryScope(a, 'curator', 'reset-action')).toEqual(withdrawal);
    expect(matchPatterns(features, a)).toHaveLength(1);
  });
  it('does not merge matching features across workspace partitions in the shared legacy file', async () => {
    const features = ['scene:scrolling', 'arch:standard'];
    for (const scope of [a, b]) {
      await saveAnalysisPattern(features, [scope.workspaceId], 'scrolling', 'standard', 1,
        {knowledgeScope: scope, learning: grant(scope.workspaceId, scope), status: 'confirmed'});
    }
    expect(matchPatterns(features, a)[0].keyInsights).toEqual([a.workspaceId]);
    expect(matchPatterns(features, b)[0].keyInsights).toEqual([b.workspaceId]);
    withdrawMemoryScope(a, 'curator', 'clear-a');
    expect(matchPatterns(features, a)).toEqual([]);
    expect(matchPatterns(features, b)).toHaveLength(1);
  });
  it('does not discard captured lineage when locked lookup no longer finds an entry', () => {
    withdrawMemory({...ref, actor: 'curator'}, a, () => []);
    expect(isMemoryAvailable({...ref, id: 'replacement'}, a)).toBe(false);
  });
  it('fails closed after corruption or loss of the denial journal', () => {
    withdrawMemory({...ref, actor: 'curator'}, a);
    fs.writeFileSync(memoryGovernancePath(process.env, a), '{secret must not echo');
    expect(() => isMemoryAvailable(ref, a)).toThrow('memory withdrawal journal');
    fs.unlinkSync(memoryGovernancePath(process.env, a));
    expect(() => isMemoryAvailable(ref, a)).toThrow('memory_withdrawal_journal_unavailable');
  });
  it('aborts a public native run at the next tool boundary and never revives its context', () => {
    withMemoryConsumption(a, () => {
      const lease = new RuntimeExecutionGuard().begin({runtime: 'claude-agent-sdk', sessionId: 's'});
      const stopNative = jest.fn<() => void>();
      const run = createRuntimeRunAuthorization({options: a, executionLease: lease, stopNative});
      recordMemoryConsumption(ref, a);
      run.fence.assertCurrent();
      withdrawMemory({...ref, actor: 'curator'}, a);
      expect(() => run.fence.assertCurrentInTurn()).toThrow('analysis_context_changed_restart_required');
      expect(lease.signal.aborted).toBe(true);
      expect(stopNative).toHaveBeenCalledTimes(1);
      expect(() => run.fence.assertCurrent()).toThrow('analysis_context_changed_restart_required');
    });
  });
  it('ignores budget-discarded pending context but preserves already dispatched references', () => {
    withMemoryConsumption(a, () => {
      recordMemoryConsumption(ref, a, 'prompt');
      discardMemoryConsumptionPlacement('prompt');
      withdrawMemory({...ref, actor: 'curator'}, a);
      expect(() => assertMemoryConsumptionCurrent()).not.toThrow();
    });
    withMemoryConsumption(b, () => {
      recordMemoryConsumption(ref, b, 'prompt');
      assertMemoryConsumptionCurrent();
      discardMemoryConsumptionPlacement('prompt');
      withdrawMemory({...ref, actor: 'curator'}, b);
      expect(() => assertMemoryConsumptionCurrent()).toThrow('analysis_context_changed_restart_required');
    });
  });
  it('withdraws old public grants in the correct scope without granting private learning', () => {
    const before = grant('late-a');
    const other = grant('late-b', b);
    withdrawMemory({...ref, actor: 'curator'}, a);
    expect(admitLearnedEntry(before)).toBeUndefined();
    expect(admitLearnedEntry(other)).toBeDefined();
    expect(captureMemoryAuthority(a).revision).toBe(1);
    const scoped = withDurableLearningPermission({...a, runId: 'copy'}, NO_PRIVATE_CONTEXT);
    expect(resolveDurableLearningPermission({...scoped, workspaceId: b.workspaceId})).toBeUndefined();
  });
  it('keeps merged origins unverified and prevents withdrawn source runs being saved under fresh ids', async () => {
    const features = ['scene:scrolling', 'arch:standard'];
    const late = grant('late-before-delete');
    for (const runId of ['source-a', 'source-b']) {
      await saveAnalysisPattern(features, [`insight ${runId}`], 'scrolling', 'standard', 0.8,
        {knowledgeScope: a, learning: grant(runId), provenance: {analysisRunId: runId}, status: 'confirmed'});
    }
    const rows = readPatternBucketCensus('positive', a).admitted;
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceRunIds).toEqual(['source-a', 'source-b']);
    expect(rows[0].supportLevel).toBe('unverified');
    expect(withdrawAnalysisPattern(rows[0].id, a, 'curator')).toBeDefined();
    expect(matchPatterns(features, a)).toEqual([]);
    expect(readPatternBucketCensus('positive', a).admitted).toEqual([]);
    await saveAnalysisPattern(features, ['revived'], 'scrolling', 'standard', 1,
      {knowledgeScope: a, learning: grant('source-b'), status: 'confirmed'});
    await saveAnalysisPattern(features, ['late write'], 'scrolling', 'standard', 1,
      {knowledgeScope: a, learning: late, status: 'confirmed'});
    expect(matchPatterns(features, a)).toEqual([]);
  });
  it('does not replay older in-memory history after withdrawal', () => {
    const turn: AnalysisHistoryTurn = {id: 'old', turnIndex: 0, query: 'old', answer: 'memory-derived',
      timestamp: 1, traceId: 'trace', partial: false, completionStatus: 'completed', evidence: [], uncertainties: [], nextSteps: []};
    // Use a binding-free local scope so the test does not need an unrelated run/session database parent.
    withdrawMemory({...ref, actor: 'curator'});
    const reader = createRuntimeAnalysisHistoryReader({options: {}, sessionId: 's', traceId: 'trace',
      getTurns: () => [turn], assertActive: () => {}});
    expect(reader.getTurns()).toEqual([]);
  });
});
