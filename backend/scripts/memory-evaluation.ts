// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import fs from 'node:fs';
import path from 'node:path';
import {prepareMemoryEvaluation, parseMemoryEvaluationPlan, runMemoryEvaluation} from '../src/services/selfEvolution/memoryEvaluation';
import {readAuthoritativeMemoryCatalog} from '../src/services/selfEvolution/memoryEvaluationCorpus';
import {parseStoredJson} from '../src/utils/storedData';

const commands = ['catalog', 'bootstrap', 'doctor', 'train', 'prepare', 'run'];
const safeReason = (error: unknown) => error instanceof Error && /^memory_evaluation_[a-zA-Z0-9_]+$/.test(error.message)
  ? error.message : 'memory_evaluation_failed_check_local_runtime';

async function main(): Promise<void> {
  const [command, inputPath, outputPath] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help') {
    console.log(`memory:evaluate ${commands.join('|')} <input.json> <output.json>; smoke`);
    return;
  }
  if (command === 'smoke') {
    const {memoryEvaluationSmoke} = await import('../src/services/selfEvolution/memoryEvaluationSmoke');
    console.log(JSON.stringify(await memoryEvaluationSmoke(), null, 2));
    return;
  }
  if (!commands.includes(command) || !inputPath || !outputPath) throw new Error('memory_evaluation_usage');
  // Reserve before parsing or probing, so prerequisite failures also leave a receipt.
  // Existing evidence is never overwritten, including by a malformed input.
  const output = fs.openSync(outputPath, 'wx', 0o600);
  let planHash: string | undefined;
  try {
    const input = parseStoredJson<Parameters<typeof parseMemoryEvaluationPlan>[0] &
      import('../src/services/selfEvolution/memoryEvaluationPreflight').MemoryEvaluationPreflightInput>(
      fs.readFileSync(inputPath, 'utf8'), 'memory evaluation input');
    let result: unknown;
    if (command === 'catalog') result = readAuthoritativeMemoryCatalog(input.scope, input.categories, input.scoringClockMs);
    else if (command === 'prepare') result = prepareMemoryEvaluation(input);
    else {
      const {probeSelfEvolutionPersistence} = await import('../src/services/selfEvolution/persistenceCapability');
      const {EvalCaseStore} = await import('../src/services/selfEvolution/evalCaseStore');
      const {RunManifestStore} = await import('../src/services/selfEvolution/runManifestStore');
      const {getProviderService} = await import('../src/services/providerManager');
      const {getTraceProcessorService} = await import('../src/services/traceProcessorService');
      const {TraceProcessorFactory} = await import('../src/services/workingTraceProcessor');
      const {resolveKnowledgeScope} = await import('../src/services/scopedKnowledgeStore');
      if (!input.scope?.tenantId || !input.scope.workspaceId) throw new Error('memory_evaluation_scope_required');
      const owner = resolveKnowledgeScope(input.scope);
      const scope = {tenantId: owner.tenantId, workspaceId: owner.workspaceId};
      const repoRoot = path.resolve(__dirname, '../..');
      if (command !== 'run') {
        const {checkMemoryEvaluationIsolation} = await import('../src/services/selfEvolution/memoryEvaluationPreflight');
        const checks = checkMemoryEvaluationIsolation(input.experimentRoot, repoRoot);
        if (checks.some(check => check.status !== 'ready')) {
          result = {schemaVersion: 1, status: 'not_available', trainingReady: false, replayReady: false, checks};
          process.exitCode = 2;
          fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
          return;
        }
      }
      const persistence = probeSelfEvolutionPersistence();
      if (persistence.persistence !== 'available') throw new Error('memory_evaluation_NOT_AVAILABLE_persistent_external_data_root');
      const cases = new EvalCaseStore({persistence});
      const manifests = new RunManifestStore({persistence});
      try {
        if (command === 'bootstrap') {
          const {bootstrapMemoryEvaluation} = await import('../src/services/selfEvolution/memoryEvaluationBootstrap');
          result = bootstrapMemoryEvaluation({repoRoot, scope, evalCaseStore: cases});
        } else if (command === 'doctor') {
          const {preflightMemoryEvaluation} = await import('../src/services/selfEvolution/memoryEvaluationPreflight');
          const report = await preflightMemoryEvaluation(input, {repoRoot, scope, evalCaseStore: cases, providerService: getProviderService()});
          result = report;
          if (!(input.sourceRunId ? report.replayReady : report.trainingReady)) process.exitCode = 2;
        } else if (command === 'train') {
          const {trainMemoryEvaluation} = await import('./memory-evaluation-training');
          const report = await trainMemoryEvaluation(input, {repoRoot, scope, evalCaseStore: cases,
            providerService: getProviderService(), destinationManifests: manifests});
          result = report;
          if (report.status !== 'completed') process.exitCode = 2;
        } else {
          const plan = parseMemoryEvaluationPlan(input);
          planHash = plan.contentHash;
          result = await runMemoryEvaluation(plan, {persistence, evalCaseStore: cases,
            runManifestStore: manifests, providerService: getProviderService(),
            traceProcessorService: getTraceProcessorService(), resolveProviderScope: value => value});
        }
      } finally {cases.close(); manifests.close(); TraceProcessorFactory.cleanup();}
    }
    fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    fs.writeFileSync(output, JSON.stringify({status: 'inconclusive', ...(planHash ? {planHash} : {}), reason: safeReason(error)}, null, 2) + '\n');
    throw error;
  } finally {fs.closeSync(output);}
}

main().catch(error => {
  // Input parser errors and provider errors may carry private input or credentials.
  console.error(safeReason(error));
  process.exitCode = 1;
});
