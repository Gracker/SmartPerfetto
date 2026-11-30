# Memory comparison evaluation

This maintainer entry point measures the effect of selected memory channels. It does not enable background learning, publish Skills, or activate overlays.

```bash
npm --prefix backend run memory:evaluate:smoke
npm --prefix backend run memory:evaluate -- bootstrap bootstrap-request.json bootstrap.json
npm --prefix backend run memory:evaluate -- doctor doctor-request.json doctor.json
npm --prefix backend run memory:evaluate -- train doctor-request.json training.json
npm --prefix backend run memory:evaluate -- catalog catalog-request.json catalog.json
npm --prefix backend run memory:evaluate -- prepare spec.json plan.json
npm --prefix backend run memory:evaluate -- run plan.json result.json
```

`prepare` validates and freezes the experiment, including a fingerprint of its actual stores. `run` makes real calls to the pinned Provider and consumes its budget. Output files are created exclusively and never overwrite earlier evidence; use a new path for each execution. Without durable external storage, `run` returns `memory_evaluation_NOT_AVAILABLE_persistent_external_data_root` instead of pretending an ephemeral run succeeded. External data configuration follows [Self-Evolution](../getting-started/self-evolution.en.md).

## Initial preparation and isolation

`bootstrap/doctor/train` are maintainer commands for a full source checkout, not installed `smp` commands. Prepare repository traces with the existing `npm --prefix backend run trace:materialize`. Missing corpus assets are reported as unavailable; no substitute traces are generated.

The experiment process must explicitly configure absolute paths:

| Setting | Location |
|---|---|
| `SMARTPERFETTO_BACKEND_DATA_DIR` | Data directory within the experiment root |
| `SMARTPERFETTO_BACKEND_LOG_DIR` | Logs and learned records within the experiment root |
| `SMARTPERFETTO_ENTERPRISE_DB_PATH` | Database file within the experiment root |
| `UPLOAD_DIR`, `SMARTPERFETTO_TRACE_UPLOAD_DIR` | Upload root and trace directory within the experiment root |
| `PROVIDER_DATA_DIR_OVERRIDE` | Existing Provider directory outside the experiment root |

The experiment root must be separate from the checkout. Checks resolve symlinks and existing ancestors of paths that do not exist yet. Provider secrets are not copied and the active Provider is not changed. Changing only the data root is insufficient: patterns, SQL repairs and runtime notes use the separate log root.

`bootstrap-request.json` contains `scope: {tenantId, workspaceId}` and `experimentRoot`. The versioned manifest is `backend/tests/e2e/memory-evaluation-fixtures/manifest.json`. Output separates `receipt` from `oracleReview`:

- train: `system-scheduling-evidence`, base family `android-scroll-customer`.
- validation: `lock-held-ownership`, base family `android-startup-heavy`.
- holdout: `memory-gc-pressure`, base family `android-startup-light`.

Ancestry comes from the actual catalog. Base bytes, overlay bytes, merged output and build provenance are checked separately. The versioned fixture pins the merged output SHA; the overlay SHA in `case.json` is not its replacement. Repeated imports are idempotent, while changed content or conflicting case IDs are refused. The families still share a generator and processor revision: source-content separation does not establish independent SQL schema knowledge or statistical distributions.

Oracle values come from committed construction scenarios and include read-only SQL for inspection with the pinned processor and a human reviewer. They are not copied into queries or `groundTruth` and do not become automatic answer scores.

## Training and prerequisite diagnostics

`doctor-request.json` contains:

```json
{
  "scope": {"tenantId": "default-dev-tenant", "workspaceId": "default-workspace"},
  "experimentRoot": "/absolute/path/to/experiment",
  "bootstrapReceipt": {},
  "categories": ["patterns"],
  "candidate": [],
  "scoringClockMs": 0,
  "budget": {"schemaVersion": 1, "maxTokens": 150000, "maxToolCalls": 20, "maxWallclockMs": 240000, "maxTraceProcessorCpuMs": 30000}
}
```

Replace `bootstrapReceipt` with the full bootstrap `receipt`, and set the scoring clock to the experiment freeze time in epoch milliseconds. These budgets are adjustable examples. `candidate` explicitly selects a subset of catalog refs; an empty array means that the candidate policy injects none of the selected memory channels. An optional `providerId` must match the active Provider used for training.

Without `sourceRunId`, doctor checks training prerequisites and returns `trainingReady`. It makes no model call: `providerReadiness: configuration_only` does not establish network or credential-service availability. Tools have not been observed, so no fake hash is supplied. Tokens are observed after responses and CPU use is sampled; these are not hard monetary limits.

`train` supports the default local owner only. It uses the actual CLI fresh-session, full-analysis path with source access off and no private knowledge, outside the evaluation read-only context. It neither manufactures LearningAdmission nor guarantees that learning occurs. The ordinary CLI manifest store may be ephemeral; this command reads the actual sealed object in the same process and appends it to the persistent store only after a complete public run with matching source and pins. It neither reconstructs a manifest from sidecars nor initializes legacy migration.

The training query requests new evidence from the attached trace. If runtime intent skips source probing, missing ready attribution stops the attempt with an unavailable-lineage result, without retry. Timeouts, failures, private results and pin drift also cannot become successful training.

After training completes, put the actual `training.json.runId` in the doctor's `sourceRunId`, update the scoring clock and run doctor again. It rechecks stored cases, public/completed state, sealed manifests, current configuration and every memory's training source. Without admissible memory, `replayReady` remains false; old records cannot be upgraded to bypass the refusal.

Only when `replayReady: true` should the returned `spec` be saved as `spec.json` and passed through `prepare → run`. Pins come from the real source run and are labeled `source_run_observed`. Each future replay's environment proof remains authoritative; a dynamic tool-set change may make the first paid attempt inconclusive. The minimum two evaluation cases require 8 analysis executions with zero retries.

Commands with output paths reserve those files exclusively before parsing or checking prerequisites, so prerequisite failures also retain sanitized reasons. Unready doctor/train commands exit with code 2. SQLite source checks use temporary snapshots to retain committed WAL data without modifying source files; large-database snapshot cost has not been measured.

## Input and prerequisites

`spec.json` follows `MemoryEvaluationSpecV1` in `backend/src/services/selfEvolution/memoryEvaluation.ts`:

- `schemaVersion: 1` and an explicit tenant/workspace `scope`.
- `pinned`: the existing EvalPinnedEnvironmentV1, with explicit runtime, providerId, model, language, tool allowlist hash, and overlay generation. `injections` must be `selective`.
- `scoringClockMs`: fixed memory scoring, decay, and TTL time. Execution deadlines, cancellation, and current authorization still use live state.
- `budget`: token, tool-call, wallclock, and trace processor CPU limits for each actual execution, using the existing evaluation budget contract.
- `cases`: complete snapshots of existing EvalCaseV1 records, including both validation and holdout, and no train split. Runtime requires exact matches in the persistent, scoped EvalCaseStore. The existing materializer verifies and loads traces.
- `categories`: explicitly selects the evaluated `patterns` and/or `skillNotes` channels. Preparation derives the complete recallable inventory from the actual stores.
- `memories`: optional. When supplied, it must exactly equal the authoritative inventory; callers cannot omit records or author provenance. Stable references and source lineage come from persisted admission, provenance/history, run-to-trace links, and actual curated note files. Unresolvable learned records and legacy ProjectMemory block preparation. Legacy runtime notes are excluded from recall and the catalog. A curated note with a sourceSessionId must also resolve that source. Overlap with any evaluation case is rejected.
- `candidate`: a subset of this inventory representing the candidate retrieval policy. This version does not generate new memory bodies during evaluation.
- `nonMemory`: the existing RunInjectionAttribution shape, with empty patterns/skillNotes and unchanged cases/knowledgeDocs or other background channels.

`catalog` reads `{scope,categories,scoringClockMs}` and returns the authoritative inventory without writing missing provenance. Its references can populate `candidate`.

The variable categories are `patterns` and `skillNotes`. Project memory and SQL correction hints use their own namespaces within patterns. Prefetch and active recall use the same stable memory content identity. Query scores, order, and rendered content are recorded separately as projections. Recall frequency and lifecycle confirmed are not correctness labels.

The model chooses its own lookups, so selected entries are **allowed exposure**, not mandatory usage. Tool exposure is verified against complete fragments handed off by the runtime adapter after projection. Background prompts, tag lookup, evidence lookup, and case hints in similarity results use the same case version selection. Inspect actual current/candidate exposure before comparing results: a current arm with zero exposure is explicitly `inconclusive / memory_evaluation_current_exposure_missing`, never treated as a valid second off run.

## Three-arm execution

The production ReplayRunner executes two pairs: off↔current and off↔candidate. Off uses the baseline role; the other arms use the candidate role. Existing role, persistence, and attestation contracts remain authoritative. The two off runs share frozen inputs but remain separate observations rather than being presented as the same baseline result.

The new `memory_selection` treatment changes only the allowed frozen reference set. It changes no Skill, Strategy, or stored memory body and cannot become an active overlay. Each pair shares its source inventory, scoring clock, model, and budget. Provider, registry, or non-memory background drift between pairs makes the overall result `inconclusive`. Supported memory write paths refuse learning inside evaluation context, so one arm cannot train the next. Plan loading and each pair boundary re-read actual store fingerprints: authoritative DB rows or JSON, SQL fixes, curated cases and case search inputs, notes, supersede state, and withdrawals. Drift refuses a complete comparison and retains a failure receipt. This conservative check covers the whole scope; legitimate memory updates by another process also require preparing a new experiment. Regenerate plans after an upgrade of case versioning or store fingerprinting.

## Results and evidence limits

Results retain task state, cumulative usage, actual exposure and per-arm treatment counts, paired verdict, and existing golden scorer output for each case, split, and arm. Plain-text outputs can publish operational and exposure receipts with claim quality marked `not_measured`. Missing exposure proof yields a `null` count. Zero requires an observation. Without ground truth, `correctness` is `not_measured`. Operational pairs with unmeasured claims remain ineligible for proposal promotion. Failed runs, environment mismatch, and missing proofs remain inconclusive; do not discard failures and compare only successful samples.

The entry point does not automatically claim that memory improves accuracy. Inspect validation and holdout correctness coverage, misleading guidance and scene regressions, tool/SQL failures, tokens, and end-to-end latency separately. Expand a candidate only when net benefit is supported.

`memory:evaluate:smoke` is a synthetic selection/exposure/read-only isolation test with zero Provider calls. Passing it is not real-trace, real-provider, or quality-benefit acceptance.
