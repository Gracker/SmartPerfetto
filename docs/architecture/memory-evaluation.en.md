# Memory comparison evaluation

This maintainer entry point measures the effect of selected memory channels. It does not enable background learning, publish Skills, or activate overlays.

```bash
npm --prefix backend run memory:evaluate:smoke
npm --prefix backend run memory:evaluate -- catalog catalog-request.json catalog.json
npm --prefix backend run memory:evaluate -- prepare spec.json plan.json
npm --prefix backend run memory:evaluate -- run plan.json result.json
```

`prepare` validates and freezes the experiment, including a fingerprint of its actual stores. `run` makes real calls to the pinned Provider and consumes its budget. Output files are created exclusively and never overwrite earlier evidence; use a new path for each execution. Without durable external storage, `run` returns `memory_evaluation_NOT_AVAILABLE_persistent_external_data_root` instead of pretending an ephemeral run succeeded. External data configuration follows [Self-Evolution](../getting-started/self-evolution.en.md).

## Input and prerequisites

`spec.json` follows `MemoryEvaluationSpecV1` in `backend/src/services/selfEvolution/memoryEvaluation.ts`:

- `schemaVersion: 1` and an explicit tenant/workspace `scope`.
- `pinned`: the existing EvalPinnedEnvironmentV1, with explicit runtime, providerId, model, language, tool allowlist hash, and overlay generation. `injections` must be `selective`.
- `scoringClockMs`: fixed memory scoring, decay, and TTL time. Execution deadlines, cancellation, and current authorization still use live state.
- `budget`: token, tool-call, wallclock, and trace processor CPU limits for each actual execution, using the existing evaluation budget contract.
- `cases`: complete snapshots of existing EvalCaseV1 records, including both validation and holdout, and no train split. Runtime requires exact matches in the persistent, scoped EvalCaseStore. The existing materializer verifies and loads traces.
- `categories`: explicitly selects the evaluated `patterns` and/or `skillNotes` channels. Preparation derives the complete recallable inventory from the actual stores.
- `memories`: optional. When supplied, it must exactly equal the authoritative inventory; callers cannot omit records or author provenance. Stable references and source lineage come from persisted admission, provenance/history, run-to-trace links, and actual curated note files. Unresolvable learned records, legacy ProjectMemory, and runtime notes block preparation; input cannot relabel them curated. A curated note with a sourceSessionId must also resolve that source. Overlap with any evaluation case is rejected.
- `candidate`: a subset of this inventory representing the candidate retrieval policy. This version does not generate new memory bodies during evaluation.
- `nonMemory`: the existing RunInjectionAttribution shape, with empty patterns/skillNotes and unchanged cases/knowledgeDocs or other background channels.

`catalog` reads `{scope,categories,scoringClockMs}` and returns the authoritative inventory without writing missing provenance. Its references can populate `candidate`.

The variable categories are `patterns` and `skillNotes`. Project memory and SQL correction hints use their own namespaces within patterns. Prefetch and active recall use the same stable memory content identity. Query scores, order, and rendered content are recorded separately as projections. Recall frequency and lifecycle confirmed are not correctness labels.

The model chooses its own lookups, so selected entries are **allowed exposure**, not mandatory usage. Actual model delivery enters the existing exposure receipt; unused selections are not exposure, and unknown versions are refused. Inspect actual current/candidate exposure before comparing results: a current arm with zero exposure is explicitly `inconclusive / memory_evaluation_current_exposure_missing`, never treated as a valid second off run.

## Three-arm execution

The production ReplayRunner executes two pairs: off↔current and off↔candidate. Off uses the baseline role; the other arms use the candidate role. Existing role, persistence, and attestation contracts remain authoritative. The two off runs share frozen inputs but remain separate observations rather than being presented as the same baseline result.

The new `memory_selection` treatment changes only the allowed frozen reference set. It changes no Skill, Strategy, or stored memory body and cannot become an active overlay. Each pair shares its source inventory, scoring clock, model, and budget. Provider, registry, or non-memory background drift between pairs makes the overall result `inconclusive`. Supported memory write paths refuse learning inside evaluation context, so one arm cannot train the next. Plan loading and each pair boundary re-read actual store fingerprints: authoritative DB rows or JSON, SQL fixes, notes, supersede state, and withdrawals. Drift refuses a complete comparison and retains a failure receipt. This conservative check covers the whole scope; legitimate memory updates by another process also require preparing a new experiment.

## Results and evidence limits

Results retain task state, cumulative usage, actual exposure and per-arm treatment counts, paired verdict, and existing golden scorer output for each case, split, and arm. Without ground truth, `correctness` is `not_measured`; generated prose, completion, and successful SQL are not correctness. Failed runs, environment mismatch, and missing proofs remain inconclusive; do not discard failures and compare only successful samples.

The entry point does not automatically claim that memory improves accuracy. Inspect validation and holdout correctness coverage, misleading guidance and scene regressions, tool/SQL failures, tokens, and end-to-end latency separately. Expand a candidate only when net benefit is supported.

`memory:evaluate:smoke` is a synthetic selection/exposure/read-only isolation test with zero Provider calls. Passing it is not real-trace, real-provider, or quality-benefit acceptance.
