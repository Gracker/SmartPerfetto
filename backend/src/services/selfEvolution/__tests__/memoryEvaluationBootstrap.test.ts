// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {RunManifestScope} from '../../../types/selfEvolution';
import {canonicalJsonString} from '../canonicalJson';
import {EvalCaseStore} from '../evalCaseStore';
import {
  bootstrapMemoryEvaluation,
  verifyMemoryEvaluationBootstrap,
  type MemoryEvaluationBootstrapOptions,
  type MemoryEvaluationFixtureManifestV1,
} from '../memoryEvaluationBootstrap';

const scope: RunManifestScope = {tenantId: 'bootstrap-tenant', workspaceId: 'bootstrap-workspace'};
const processorRevision = 'b'.repeat(40);
const manifestPath = 'backend/tests/e2e/memory-evaluation-fixtures/manifest.json';
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

// These tiny bytes test import, lineage and immutability, never Perfetto answers.
type CatalogCase = {
  schema_version: number;
  id: string;
  kind: string;
  trace: {file: string; sha256: string; materialization: string};
  source: {publication: string};
  construction?: {base_case_id: string; scenario_file: string; output: string; runtime_revision: string};
};

describe('memory evaluation bootstrap', () => {
  let directory: string;
  let repoRoot: string;
  let store: EvalCaseStore;
  let options: MemoryEvaluationBootstrapOptions;
  let manifest: MemoryEvaluationFixtureManifestV1;
  let catalog: CatalogCase[];

  const write = (relative: string, value: string | Buffer) => {
    const file = path.join(repoRoot, relative);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, value);
  };
  const json = (relative: string, value: unknown) => write(relative, JSON.stringify(value));
  const caseDirectory = (entry: CatalogCase) => `Trace/${entry.kind}/${entry.id}`;
  const syncCatalog = () => {
    for (const entry of catalog) json(`${caseDirectory(entry)}/case.json`, entry);
    json('Trace/catalog.json', {schema_version: 1, cases: catalog.map(entry => ({...entry,
      case_dir: caseDirectory(entry), manifest_path: `${caseDirectory(entry)}/case.json`}))});
    json(manifestPath, manifest);
  };
  const materialize = (entry: CatalogCase) => {
    const base = catalog.find(item => item.id === entry.construction!.base_case_id)!;
    const baseBytes = fs.readFileSync(path.join(repoRoot, caseDirectory(base), base.trace.file));
    const overlayBytes = fs.readFileSync(path.join(repoRoot, caseDirectory(entry), entry.trace.file));
    const combined = Buffer.concat([baseBytes, overlayBytes]);
    write(entry.construction!.output, combined);
    const outputSha256 = digest(combined);
    json(path.join(path.dirname(entry.construction!.output), 'build-provenance.json'), {
      schema_version: 1, materialization: 'committed-base-plus-overlay', case_id: entry.id, base_case_id: base.id,
      base_sha256: digest(baseBytes), overlay_sha256: digest(overlayBytes), output_sha256: outputSha256,
      base_bytes: baseBytes.length, overlay_bytes: overlayBytes.length, output_bytes: combined.length,
    });
    manifest.cases.find(item => item.catalogCaseId === entry.id)!.outputSha256 = outputSha256;
  };

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-bootstrap-'));
    repoRoot = path.join(directory, 'repo');
    fs.mkdirSync(repoRoot);
    const dataRoot = path.join(directory, 'data');
    fs.mkdirSync(dataRoot);
    store = new EvalCaseStore({persistence: {persistence: 'available', configured: true, writable: true,
      outsidePackage: true, externalMount: true, dataRoot, packageRoot: repoRoot, checkedAt: 1},
      databasePath: path.join(dataRoot, 'eval.db'), corpusRoot: path.join(dataRoot, 'corpus')});
    options = {repoRoot, scope, evalCaseStore: store};
    manifest = {schemaVersion: 1, datasetId: 'memory-fixture-v1', createdAt: '2026-11-30T00:00:00.000Z', cases: []};
    catalog = [];
    for (const split of ['train', 'validation', 'holdout'] as const) {
      const baseBytes = `base-${split}`;
      const overlayBytes = `overlay-${split}`;
      const base: CatalogCase = {schema_version: 1, id: `base-${split}`, kind: 'real',
        trace: {file: 'trace.pftrace', sha256: digest(baseBytes), materialization: 'committed'}, source: {publication: 'public'}};
      const entry: CatalogCase = {schema_version: 1, id: `fixture-${split}`, kind: 'constructed',
        trace: {file: 'trace.overlay.pftrace', sha256: digest(overlayBytes), materialization: 'base-plus-overlay'}, source: {publication: 'public'},
        construction: {base_case_id: base.id, scenario_file: 'scenario.json',
          output: `Trace/.generated/constructed/fixture-${split}/trace.pftrace`, runtime_revision: processorRevision}};
      catalog.push(base, entry);
      write(`${caseDirectory(base)}/${base.trace.file}`, baseBytes);
      write(`${caseDirectory(entry)}/${entry.trace.file}`, overlayBytes);
      const selector = {processName: 'fixture.process', threadName: 'main', sliceName: `selected-${split}`};
      manifest.cases.push({caseId: `case-${split}`, catalogCaseId: entry.id, split, analysisMode: 'fast',
        outputSha256: '', question: 'slice_window_evidence_v1', oracle: {selector, expectedDurationNs: '123456789'}});
      json(`${caseDirectory(entry)}/scenario.json`, {actors: {processes: [{id: 'app', name: selector.processName}],
        threads: [{id: 'main', process: 'app', name: selector.threadName}]},
        signals: [{type: 'atrace-slice', name: selector.sliceName, process: 'app', thread: 'main', duration_ns: '123456789'}]});
      materialize(entry);
    }
    write('scripts/trace-processor-pin.env', `PERFETTO_VERSION=${processorRevision}\n`);
    syncCatalog();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(directory, {recursive: true, force: true});
  });

  it('imports an immutable scoped dataset idempotently while keeping numerical labels out of model input', () => {
    const first = bootstrapMemoryEvaluation(options);
    const second = bootstrapMemoryEvaluation(options);
    expect(second).toEqual(first);
    expect(first.receipt.trainingCase.split).toBe('train');
    expect(first.receipt.cases.map(item => item.split)).toEqual(['validation', 'holdout']);
    expect(store.listCases(scope)).toHaveLength(3);
    for (const item of store.listCases(scope)) {
      expect(item.origin).toBe('synthetic_seed');
      expect(item.createdAt).toBe(manifest.createdAt);
      expect(item.sourceRunId).toBeUndefined();
      expect(item.groundTruth).toBeUndefined();
      expect(item.label).toBeUndefined();
      expect(item.goldenPoints).toBeUndefined();
      expect(item.query).not.toContain('123456789');
      const opened = store.openTrace(scope, item.traces[0].corpusId!)!;
      expect(opened.record.contentHash).toBe(item.traces[0].contentHash);
      opened.close();
    }
    expect(first.oracleReview.entries.map(item => item.expected.durationNs)).toEqual(Array(3).fill('123456789'));
    expect(first.oracleReview.answerCorrectness).toBe('not_measured');
    expect(verifyMemoryEvaluationBootstrap({...options, receipt: first.receipt})).toEqual(first);
    expect(Object.isFrozen(first.receipt)).toBe(true);
  });

  it.each(['manifest', 'case', 'oracle', 'selector'])('rejects unknown %s fields before storing anything', target => {
    const value = JSON.parse(JSON.stringify(manifest));
    const selected = target === 'manifest' ? value : target === 'case' ? value.cases[0]
      : target === 'oracle' ? value.cases[0].oracle : value.cases[0].oracle.selector;
    selected.sourceRunId = 'not-issued';
    json(manifestPath, value);
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('unknown_or_missing_field');
    expect(store.listCases(scope)).toHaveLength(0);
  });

  it('rejects repeated or missing splits and source aliases', () => {
    manifest.cases[2].split = 'validation';
    syncCatalog();
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('splits_invalid');
    manifest.cases[2].split = 'holdout';
    manifest.cases[2].catalogCaseId = manifest.cases[0].catalogCaseId;
    syncCatalog();
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('splits_invalid');
  });

  it('rejects shared base ancestry even when overlay and output hashes differ', () => {
    const validation = catalog.find(item => item.id === 'fixture-validation')!;
    validation.construction!.base_case_id = 'base-train';
    materialize(validation);
    syncCatalog();
    expect(manifest.cases[0].outputSha256).not.toBe(manifest.cases[1].outputSha256);
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('shared_ancestor');
    expect(store.listCases(scope)).toHaveLength(0);
  });

  it('rejects reused overlay bytes across otherwise different real base families', () => {
    const validation = catalog.find(item => item.id === 'fixture-validation')!;
    write(`${caseDirectory(validation)}/${validation.trace.file}`, 'overlay-train');
    validation.trace.sha256 = digest('overlay-train');
    materialize(validation);
    syncCatalog();
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('shared_ancestor');
  });

  it.each(['base', 'overlay', 'output'])('rejects changed %s bytes without relying on metadata claims', target => {
    const entry = catalog.find(item => item.id === (target === 'base' ? 'base-train' : 'fixture-train'))!;
    write(target === 'output' ? entry.construction!.output : `${caseDirectory(entry)}/${entry.trace.file}`, 'changed');
    expect(() => bootstrapMemoryEvaluation(options)).toThrow(target === 'output' ? 'output_drift' : 'catalog_content_drift');
    expect(store.listCases(scope)).toHaveLength(0);
  });

  it('rejects forged output plus self-consistent receipt hashes when bytes are not base plus overlay', () => {
    const entry = catalog.find(item => item.id === 'fixture-train')!;
    const bytes = Buffer.from('unrelated-output');
    write(entry.construction!.output, bytes);
    manifest.cases[0].outputSha256 = digest(bytes);
    const provenancePath = path.join(path.dirname(entry.construction!.output), 'build-provenance.json');
    const provenance = JSON.parse(fs.readFileSync(path.join(repoRoot, provenancePath), 'utf8'));
    json(provenancePath, {...provenance, output_sha256: digest(bytes), output_bytes: bytes.length});
    syncCatalog();
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('output_drift');
  });

  it('checks catalog entries against case.json and refuses unknown provenance keys', () => {
    const entry = catalog.find(item => item.id === 'fixture-train')!;
    json(`${caseDirectory(entry)}/case.json`, {...entry, source: {publication: 'private'}});
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('catalog_manifest_drift');
    syncCatalog();
    const provenancePath = path.join(path.dirname(entry.construction!.output), 'build-provenance.json');
    const provenance = JSON.parse(fs.readFileSync(path.join(repoRoot, provenancePath), 'utf8'));
    json(provenancePath, {...provenance, origin: 'public_run'});
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('provenance_drift');
  });

  it('refuses private sources and oracle labels that disagree with scenario signals', () => {
    const base = catalog.find(item => item.id === 'base-train')!;
    base.source.publication = 'private';
    syncCatalog();
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('catalog_source_invalid');
    base.source.publication = 'public';
    manifest.cases[0].oracle.expectedDurationNs = '42';
    syncCatalog();
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('oracle_scenario_mismatch');
  });

  it('refuses nested construction rather than claiming an incomplete ancestry closure', () => {
    const base = catalog.find(item => item.id === 'base-train')!;
    base.construction = {...catalog.find(item => item.id === 'fixture-holdout')!.construction!};
    syncCatalog();
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('catalog_source_invalid');
  });

  it('rejects a conflicting immutable case before importing the remaining cases', () => {
    const receipt = bootstrapMemoryEvaluation(options).receipt;
    store.close();
    const dataRoot = path.join(directory, 'conflict');
    fs.mkdirSync(dataRoot);
    store = new EvalCaseStore({persistence: {persistence: 'available', configured: true, writable: true,
      outsidePackage: true, externalMount: true, dataRoot, packageRoot: repoRoot, checkedAt: 1},
      databasePath: path.join(dataRoot, 'eval.db'), corpusRoot: path.join(dataRoot, 'corpus')});
    options.evalCaseStore = store;
    store.putCase(scope, {...receipt.trainingCase, query: 'Existing frozen query'});
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('case_conflict');
    expect(store.listCases(scope)).toHaveLength(1);
    expect(fs.existsSync(store.corpusStorageRoot)).toBe(false);
  });

  it('verifies repository truth and actual scoped store content rather than accepting a receipt checksum', () => {
    const {receipt} = bootstrapMemoryEvaluation(options);
    expect(() => verifyMemoryEvaluationBootstrap({...options, receipt: {...receipt, unknown: true}})).toThrow('receipt_mismatch');
    expect(() => verifyMemoryEvaluationBootstrap({...options, scope: {...scope, workspaceId: 'other'}, receipt})).toThrow('receipt_mismatch');
    const otherScope = {...scope, workspaceId: 'other'};
    expect(() => verifyMemoryEvaluationBootstrap({...options, scope: otherScope, receipt: {...receipt, scope: otherScope,
      trainingCase: {...receipt.trainingCase, scope: otherScope}, cases: receipt.cases.map(item => ({...item, scope: otherScope}))}})).toThrow('stored_case_mismatch');
    const entry = catalog.find(item => item.id === 'fixture-holdout')!;
    write(entry.construction!.output, 'drift-after-bootstrap');
    expect(() => verifyMemoryEvaluationBootstrap({...options, receipt})).toThrow('output_drift');
  });

  it('detects corruption of imported corpus bytes even when repository files and receipt still match', () => {
    const {receipt} = bootstrapMemoryEvaluation(options);
    const walk = (dir: string): string[] => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
    const object = walk(store.corpusStorageRoot).find(file => path.basename(file) === `${receipt.trainingCase.traces[0].contentHash}.pftrace`)!;
    // Simulate disk corruption past the store's read-only object permissions.
    fs.chmodSync(object, 0o600);
    fs.writeFileSync(object, 'corrupt');
    expect(() => verifyMemoryEvaluationBootstrap({...options, receipt})).toThrow('eval_corpus_object_corrupt');
  });

  it('rejects symlink sources and source paths outside the checkout', () => {
    const entry = catalog.find(item => item.id === 'fixture-train')!;
    const output = path.join(repoRoot, entry.construction!.output);
    fs.renameSync(output, `${output}.real`);
    fs.symlinkSync(`${output}.real`, output);
    expect(() => bootstrapMemoryEvaluation(options)).toThrow('path_invalid');
    expect(() => bootstrapMemoryEvaluation({...options, manifestPath: '../manifest.json'})).toThrow('path_invalid');
  });

  it('records stable source identity for all three families without absolute workspace paths', () => {
    const result = bootstrapMemoryEvaluation(options);
    expect(new Set(result.receipt.lineage.flatMap(item => item.ancestorContentHashes)).size).toBe(6);
    expect(canonicalJsonString(result)).not.toContain(repoRoot);
    expect(result.receipt.lineage.every(item => item.ancestorContentHashes.includes(item.baseContentHash))).toBe(true);
  });
});
