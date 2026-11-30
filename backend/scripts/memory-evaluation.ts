// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import fs from 'node:fs';
import {prepareMemoryEvaluation, parseMemoryEvaluationPlan, runMemoryEvaluation} from '../src/services/selfEvolution/memoryEvaluation';
import {readAuthoritativeMemoryCatalog} from '../src/services/selfEvolution/memoryEvaluationCorpus';
import {parseStoredJson} from '../src/utils/storedData';

async function main(): Promise<void> {
  const [command, inputPath, outputPath] = process.argv.slice(2);
  if (command === 'smoke') {
    const {memoryEvaluationSmoke} = await import('../src/services/selfEvolution/memoryEvaluationSmoke');
    console.log(JSON.stringify(await memoryEvaluationSmoke(), null, 2));
    return;
  }
  if (!['catalog', 'prepare', 'run'].includes(command) || !inputPath || !outputPath) {
    throw new Error('memory_evaluation_usage: catalog|prepare|run <input.json> <output.json>; smoke');
  }
  const input = parseStoredJson<Parameters<typeof parseMemoryEvaluationPlan>[0]>(fs.readFileSync(inputPath, 'utf8'), 'memory evaluation input');
  if (command === 'catalog') {
    fs.writeFileSync(outputPath, JSON.stringify(readAuthoritativeMemoryCatalog(input.scope, input.categories, input.scoringClockMs), null, 2) + '\n', {flag: 'wx', mode: 0o600});
    return;
  }
  if (command === 'prepare') {
    fs.writeFileSync(outputPath, JSON.stringify(prepareMemoryEvaluation(input), null, 2) + '\n', {flag: 'wx', mode: 0o600});
    return;
  }
  const plan = parseMemoryEvaluationPlan(input);
  const {probeSelfEvolutionPersistence} = await import('../src/services/selfEvolution/persistenceCapability');
  const persistence = probeSelfEvolutionPersistence();
  if (persistence.persistence !== 'available') {
    throw new Error('memory_evaluation_NOT_AVAILABLE_persistent_external_data_root');
  }
  const {EvalCaseStore} = await import('../src/services/selfEvolution/evalCaseStore');
  const {RunManifestStore} = await import('../src/services/selfEvolution/runManifestStore');
  const {getProviderService} = await import('../src/services/providerManager');
  const {getTraceProcessorService} = await import('../src/services/traceProcessorService');
  const {TraceProcessorFactory} = await import('../src/services/workingTraceProcessor');
  const cases = new EvalCaseStore({persistence});
  const manifests = new RunManifestStore({persistence});
  // Reserve output before spending provider budget. Never overwrite earlier evidence.
  const output = fs.openSync(outputPath, 'wx', 0o600);
  try {
    const result = await runMemoryEvaluation(plan, {persistence, evalCaseStore: cases,
      runManifestStore: manifests, providerService: getProviderService(),
      traceProcessorService: getTraceProcessorService(), resolveProviderScope: scope => scope});
    fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    const reason = error instanceof Error && /^memory_evaluation_[a-z_]+$/.test(error.message)
      ? error.message : 'memory_evaluation_failed_check_local_runtime';
    fs.writeFileSync(output, JSON.stringify({status: 'inconclusive', planHash: plan.contentHash, reason}, null, 2) + '\n');
    throw error;
  } finally {
    fs.closeSync(output);
    cases.close();
    manifests.close();
    TraceProcessorFactory.cleanup();
  }
}

main().catch(error => {
  // Input parser errors and provider errors may carry private input or credentials.
  const message = error instanceof Error ? error.message : '';
  const code = /^memory_evaluation_[a-zA-Z0-9_:| <>.\-]+$/.test(message)
    ? message : 'memory_evaluation_failed_check_local_runtime';
  console.error(code);
  process.exitCode = 1;
});
