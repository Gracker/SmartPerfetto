// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {createHash, type Hash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {EvalCaseV1, RunManifestScope} from '../../types/selfEvolution';
import {parseStoredJson} from '../../utils/storedData';
import {canonicalContentHash, canonicalJsonString, immutableCanonicalSnapshot} from './canonicalJson';
import {parseEvalCase} from './evalContracts';
import type {EvalCaseStore} from './evalCaseStore';

const DEFAULT_MANIFEST = 'backend/tests/e2e/memory-evaluation-fixtures/manifest.json';
const SHA256 = /^[a-f0-9]{64}$/;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

interface SliceSelector {
  processName: string;
  threadName: string;
  sliceName: string;
}

export interface MemoryEvaluationFixtureManifestV1 {
  schemaVersion: 1;
  datasetId: string;
  createdAt: string;
  cases: Array<{
    caseId: string;
    split: EvalCaseV1['split'];
    catalogCaseId: string;
    outputSha256: string;
    analysisMode: EvalCaseV1['analysisMode'];
    question: 'slice_window_evidence_v1';
    oracle: {selector: SliceSelector; expectedDurationNs: string};
  }>;
}

export interface MemoryEvaluationFixtureLineageV1 {
  caseId: string;
  split: EvalCaseV1['split'];
  catalogCaseId: string;
  baseCaseId: string;
  contentHash: string;
  baseContentHash: string;
  overlayContentHash: string;
  ancestorContentHashes: string[];
  catalogManifestHash: string;
  baseManifestHash: string;
  scenarioHash: string;
  sizeBytes: number;
}

export interface MemoryEvaluationBootstrapReceiptV1 {
  schemaVersion: 1;
  datasetId: string;
  datasetHash: string;
  scope: RunManifestScope;
  createdAt: string;
  trainingCase: EvalCaseV1;
  cases: EvalCaseV1[];
  lineage: MemoryEvaluationFixtureLineageV1[];
}

export interface MemoryEvaluationOracleReviewV1 {
  schemaVersion: 1;
  datasetHash: string;
  processorRevision: string;
  status: 'requires_trace_processor_and_human_review';
  answerCorrectness: 'not_measured';
  entries: Array<{
    caseId: string;
    contentHash: string;
    selector: SliceSelector;
    sql: string;
    expected: {rowCount: 1; durationNs: string};
    labelBasis: 'committed_construction_scenario';
  }>;
}

export interface MemoryEvaluationBootstrapResult {
  receipt: MemoryEvaluationBootstrapReceiptV1;
  oracleReview: MemoryEvaluationOracleReviewV1;
}

export interface MemoryEvaluationBootstrapOptions {
  /** Source checkout containing the versioned manifest and Trace corpus. */
  repoRoot: string;
  scope: RunManifestScope;
  evalCaseStore: EvalCaseStore;
  /** Repository-relative; defaults to the maintained versioned fixture. */
  manifestPath?: string;
}

function fail(reason: string): never {
  throw new Error(`memory_evaluation_bootstrap_${reason}`);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_record');
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some(key => !keys.includes(key)) || keys.some(key => !(key in value))) fail('unknown_or_missing_field');
}

function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) fail('invalid_string');
  return value;
}

function id(value: unknown): string {
  const result = string(value);
  if (!ID.test(result)) fail('invalid_id');
  return result;
}

function hash(value: unknown): string {
  const result = string(value);
  if (!SHA256.test(result)) fail('invalid_hash');
  return result;
}

function parseManifest(value: unknown): MemoryEvaluationFixtureManifestV1 {
  const manifest = record(value);
  exact(manifest, ['schemaVersion', 'datasetId', 'createdAt', 'cases']);
  const createdAt = string(manifest.createdAt);
  if (manifest.schemaVersion !== 1 || !Number.isFinite(Date.parse(createdAt))
    || new Date(createdAt).toISOString() !== createdAt || !Array.isArray(manifest.cases)) fail('manifest_invalid');
  const cases = manifest.cases.map(raw => {
    const item = record(raw);
    exact(item, ['caseId', 'split', 'catalogCaseId', 'outputSha256', 'analysisMode', 'question', 'oracle']);
    const oracle = record(item.oracle);
    exact(oracle, ['selector', 'expectedDurationNs']);
    const selector = record(oracle.selector);
    exact(selector, ['processName', 'threadName', 'sliceName']);
    const expectedDurationNs = string(oracle.expectedDurationNs);
    if (!['train', 'validation', 'holdout'].includes(String(item.split))
      || !['fast', 'full'].includes(String(item.analysisMode)) || item.question !== 'slice_window_evidence_v1'
      || !/^[1-9][0-9]*$/.test(expectedDurationNs) || BigInt(expectedDurationNs) > BigInt(Number.MAX_SAFE_INTEGER)) fail('case_invalid');
    return {caseId: id(item.caseId), split: item.split as EvalCaseV1['split'], catalogCaseId: id(item.catalogCaseId),
      outputSha256: hash(item.outputSha256), analysisMode: item.analysisMode as EvalCaseV1['analysisMode'],
      question: 'slice_window_evidence_v1' as const,
      oracle: {selector: {processName: string(selector.processName), threadName: string(selector.threadName), sliceName: string(selector.sliceName)}, expectedDurationNs}};
  });
  if (cases.length !== 3 || ['train', 'validation', 'holdout'].some(split => cases.filter(item => item.split === split).length !== 1)
    || new Set(cases.map(item => item.caseId)).size !== cases.length || new Set(cases.map(item => item.catalogCaseId)).size !== cases.length) fail('splits_invalid');
  return {schemaVersion: 1, datasetId: id(manifest.datasetId), createdAt, cases};
}

/** Reject traversal and symlinks, including parent components, before any file read. */
function repoFile(root: string, relative: string): string {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).some(part => part === '..')) fail('path_invalid');
  const file = path.resolve(root, relative);
  if (!file.startsWith(root + path.sep)) fail('path_invalid');
  let current = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {stat = fs.lstatSync(current);} catch {return fail('NOT_AVAILABLE_fixture_file');}
    if (stat.isSymbolicLink()) fail('path_invalid');
  }
  if (!fs.statSync(file).isFile()) fail('file_not_regular');
  return file;
}

function readJson(root: string, relative: string): unknown {
  const file = repoFile(root, relative);
  if (fs.statSync(file).size > 16 * 1024 * 1024) fail('metadata_too_large');
  try {return parseStoredJson(fs.readFileSync(file, 'utf8'), 'memory evaluation fixture');}
  catch {return fail('metadata_invalid');}
}

function digestFile(file: string, concatenated?: Hash): {contentHash: string; sizeBytes: number} {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const before = fs.fstatSync(descriptor);
    if (!before.isFile()) fail('file_not_regular');
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let sizeBytes = 0;
    for (;;) {
      const read = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (read === 0) break;
      const bytes = buffer.subarray(0, read);
      digest.update(bytes);
      concatenated?.update(bytes);
      sizeBytes += read;
    }
    const after = fs.fstatSync(descriptor);
    const current = fs.lstatSync(file);
    if (!current.isFile() || before.ino !== current.ino || before.dev !== current.dev
      || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
      || before.size !== current.size || before.mtimeMs !== current.mtimeMs || before.ctimeMs !== current.ctimeMs
      || sizeBytes !== before.size) fail('source_changed');
    return {contentHash: digest.digest('hex'), sizeBytes};
  } finally {fs.closeSync(descriptor);}
}

function catalogEntry(root: string, entries: unknown[], wantedId: string): Record<string, unknown> {
  const matches = entries.map(record).filter(item => item.id === wantedId);
  if (matches.length !== 1) fail('catalog_case_missing_or_duplicate');
  const {case_dir: caseDir, manifest_path: manifestPath, ...indexed} = matches[0];
  const kind = indexed.kind;
  if (!['real', 'constructed'].includes(String(kind)) || caseDir !== `Trace/${kind}/${wantedId}`
    || manifestPath !== `${caseDir}/case.json`) fail('catalog_path_invalid');
  const actual = record(readJson(root, string(manifestPath)));
  if (canonicalJsonString(actual) !== canonicalJsonString(indexed) || actual.schema_version !== 1) fail('catalog_manifest_drift');
  return {...actual, case_dir: caseDir};
}

function verifyOracle(scenario: Record<string, unknown>, oracle: MemoryEvaluationFixtureManifestV1['cases'][number]['oracle']): void {
  const actors = record(scenario.actors);
  if (!Array.isArray(actors.processes) || !Array.isArray(actors.threads) || !Array.isArray(scenario.signals)) fail('scenario_invalid');
  const processes = actors.processes.map(record).filter(item => item.name === oracle.selector.processName);
  const threads = actors.threads.map(record).filter(item => item.name === oracle.selector.threadName && processes.some(process => process.id === item.process));
  const signals = scenario.signals.map(record).filter(item => item.type === 'atrace-slice' && item.name === oracle.selector.sliceName
    && threads.some(thread => thread.id === item.thread && thread.process === item.process));
  if (processes.length !== 1 || threads.length !== 1 || signals.length !== 1
    || signals[0].duration_ns !== oracle.expectedDurationNs) fail('oracle_scenario_mismatch');
}

function sliceQuery(selector: SliceSelector): string {
  return `请实际查询当前挂载的 trace，采集新证据，只分析进程「${selector.processName}」、线程「${selector.threadName}」中名为「${selector.sliceName}」的唯一 slice。先确认该 slice 的身份和起止时间，报告准确时长，并采集该时间窗口内的线程状态分布和 CPU 背景证据。按现有工具流程发现并纠正查询错误。仅回答这个范围内的问题，不生成全量报告；说明缺失的证据，不把事件名称当作因果或设备机制证明。`;
}

function oracleSql(selector: SliceSelector): string {
  const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
  return `SELECT s.id AS row_id, s.dur AS duration_ns, s.ts AS start_ts, s.ts + s.dur AS end_ts, t.upid, t.utid FROM slice s JOIN thread_track tt ON s.track_id = tt.id JOIN thread t USING(utid) JOIN process p USING(upid) WHERE s.name = ${literal(selector.sliceName)} AND t.name = ${literal(selector.threadName)} AND p.name = ${literal(selector.processName)}`;
}

function resolveDataset(options: MemoryEvaluationBootstrapOptions): MemoryEvaluationBootstrapResult & {sourcePaths: string[]} {
  if (options.evalCaseStore.storageMode !== 'sqlite') fail('NOT_AVAILABLE_persistent_store');
  const rawScope = record(options.scope);
  exact(rawScope, ['tenantId', 'workspaceId']);
  const scope = {tenantId: string(rawScope.tenantId), workspaceId: string(rawScope.workspaceId)};
  const root = fs.realpathSync(options.repoRoot);
  const manifest = parseManifest(readJson(root, options.manifestPath ?? DEFAULT_MANIFEST));
  const catalog = record(readJson(root, 'Trace/catalog.json'));
  exact(catalog, ['schema_version', 'cases']);
  if (catalog.schema_version !== 1 || !Array.isArray(catalog.cases)) fail('catalog_invalid');
  const processorRevision = fs.readFileSync(repoFile(root, 'scripts/trace-processor-pin.env'), 'utf8')
    .match(/^PERFETTO_VERSION=([a-f0-9]{40})$/m)?.[1];
  if (!processorRevision) fail('processor_pin_invalid');
  const lineage: MemoryEvaluationFixtureLineageV1[] = [];
  const sourcePaths: string[] = [];
  const ancestors = new Set<string>();
  for (const item of manifest.cases) {
    const entry = catalogEntry(root, catalog.cases, item.catalogCaseId);
    const construction = record(entry.construction);
    const overlay = record(entry.trace);
    const baseId = id(construction.base_case_id);
    const base = catalogEntry(root, catalog.cases, baseId);
    const baseTrace = record(base.trace);
    if (entry.kind !== 'constructed' || base.kind !== 'real' || base.construction !== undefined
      || overlay.materialization !== 'base-plus-overlay' || baseTrace.materialization !== 'committed'
      || construction.runtime_revision !== processorRevision || record(entry.source).publication !== 'public'
      || record(base.source).publication !== 'public') fail('catalog_source_invalid');
    const sourcePath = repoFile(root, string(construction.output));
    if (construction.output !== `Trace/.generated/constructed/${item.catalogCaseId}/trace.pftrace`) fail('output_path_invalid');
    const concatenated = createHash('sha256');
    const baseDigest = digestFile(repoFile(root, `${string(base.case_dir)}/${string(baseTrace.file)}`), concatenated);
    const overlayDigest = digestFile(repoFile(root, `${string(entry.case_dir)}/${string(overlay.file)}`), concatenated);
    const outputDigest = digestFile(sourcePath);
    if (baseDigest.contentHash !== hash(baseTrace.sha256) || overlayDigest.contentHash !== hash(overlay.sha256)) fail('catalog_content_drift');
    if (outputDigest.contentHash !== item.outputSha256 || concatenated.digest('hex') !== item.outputSha256
      || outputDigest.sizeBytes !== baseDigest.sizeBytes + overlayDigest.sizeBytes) fail('output_drift');
    const provenance = record(readJson(root, `Trace/.generated/constructed/${item.catalogCaseId}/build-provenance.json`));
    const expectedProvenance = {schema_version: 1, materialization: 'committed-base-plus-overlay', case_id: item.catalogCaseId,
      base_case_id: baseId, base_sha256: baseDigest.contentHash, overlay_sha256: overlayDigest.contentHash,
      output_sha256: outputDigest.contentHash, base_bytes: baseDigest.sizeBytes, overlay_bytes: overlayDigest.sizeBytes, output_bytes: outputDigest.sizeBytes};
    if (canonicalJsonString(provenance) !== canonicalJsonString(expectedProvenance)) fail('provenance_drift');
    // The current Trace construction contract has exactly one real base, never a nested overlay.
    const ancestorContentHashes = [baseDigest.contentHash, overlayDigest.contentHash].sort();
    if (ancestorContentHashes.some(source => ancestors.has(source))) fail('shared_ancestor');
    for (const source of ancestorContentHashes) ancestors.add(source);
    const scenario = record(readJson(root, `${string(entry.case_dir)}/${string(construction.scenario_file)}`));
    verifyOracle(scenario, item.oracle);
    lineage.push({caseId: item.caseId, split: item.split, catalogCaseId: item.catalogCaseId, baseCaseId: baseId,
      contentHash: outputDigest.contentHash, baseContentHash: baseDigest.contentHash, overlayContentHash: overlayDigest.contentHash,
      ancestorContentHashes, catalogManifestHash: canonicalContentHash(entry),
      baseManifestHash: canonicalContentHash(base), scenarioHash: canonicalContentHash(scenario), sizeBytes: outputDigest.sizeBytes});
    sourcePaths.push(sourcePath);
  }
  const cases = manifest.cases.map(item => parseEvalCase({schemaVersion: 1, caseId: item.caseId, evalSetId: manifest.datasetId,
    origin: 'synthetic_seed', scope, traces: [{role: 'current', corpusId: item.outputSha256, contentHash: item.outputSha256}],
    query: sliceQuery(item.oracle.selector), analysisMode: item.analysisMode, split: item.split, createdAt: manifest.createdAt}));
  const datasetHash = canonicalContentHash({manifest, lineage, processorRevision, queries: cases.map(item => item.query)});
  const receipt: MemoryEvaluationBootstrapReceiptV1 = {schemaVersion: 1, datasetId: manifest.datasetId, datasetHash,
    scope, createdAt: manifest.createdAt, trainingCase: cases.find(item => item.split === 'train')!,
    cases: cases.filter(item => item.split !== 'train'), lineage};
  const oracleReview: MemoryEvaluationOracleReviewV1 = {schemaVersion: 1, datasetHash, processorRevision,
    status: 'requires_trace_processor_and_human_review', answerCorrectness: 'not_measured',
    entries: manifest.cases.map(item => ({caseId: item.caseId, contentHash: item.outputSha256, selector: item.oracle.selector,
      sql: oracleSql(item.oracle.selector), expected: {rowCount: 1, durationNs: item.oracle.expectedDurationNs},
      labelBasis: 'committed_construction_scenario'}))};
  return {...immutableCanonicalSnapshot({receipt, oracleReview}), sourcePaths};
}

/** Import only verified repository bytes. The immutable store supplies idempotent retry. */
export function bootstrapMemoryEvaluation(options: MemoryEvaluationBootstrapOptions): MemoryEvaluationBootstrapResult {
  const resolved = resolveDataset(options);
  const allCases = [resolved.receipt.trainingCase, ...resolved.receipt.cases];
  // Refuse a known conflict before importing any new corpus or case records.
  for (const item of allCases) {
    const stored = options.evalCaseStore.getCase(options.scope, item.caseId);
    if (stored && canonicalJsonString(stored) !== canonicalJsonString(item)) fail('case_conflict');
  }
  for (const item of allCases) {
    const sourceIndex = resolved.receipt.lineage.findIndex(source => source.caseId === item.caseId);
    const imported = options.evalCaseStore.importTrace({scope: options.scope, sourcePath: resolved.sourcePaths[sourceIndex],
      expectedContentHash: item.traces[0].contentHash, createdAt: item.createdAt});
    if (imported.corpusId !== item.traces[0].corpusId) fail('corpus_identity_mismatch');
    options.evalCaseStore.putCase(options.scope, item);
  }
  return {receipt: resolved.receipt, oracleReview: resolved.oracleReview};
}

/** Rebuild from current repository truth, then verify every managed case and trace. */
export function verifyMemoryEvaluationBootstrap(
  options: MemoryEvaluationBootstrapOptions & {receipt: unknown},
): MemoryEvaluationBootstrapResult {
  const expected = resolveDataset(options);
  if (canonicalJsonString(options.receipt) !== canonicalJsonString(expected.receipt)) fail('receipt_mismatch');
  for (const item of [expected.receipt.trainingCase, ...expected.receipt.cases]) {
    const stored = options.evalCaseStore.getCase(options.scope, item.caseId);
    if (!stored || canonicalJsonString(stored) !== canonicalJsonString(item)) fail('stored_case_mismatch');
    const opened = options.evalCaseStore.openTrace(options.scope, item.traces[0].corpusId!);
    if (!opened) fail('stored_trace_missing');
    try {
      const source = expected.receipt.lineage.find(line => line.caseId === item.caseId)!;
      if (opened.record.contentHash !== source.contentHash || opened.record.sizeBytes !== source.sizeBytes
        || canonicalJsonString(opened.record.scope) !== canonicalJsonString(options.scope)) fail('stored_trace_mismatch');
    } finally {opened.close();}
  }
  return {receipt: expected.receipt, oracleReview: expected.oracleReview};
}
