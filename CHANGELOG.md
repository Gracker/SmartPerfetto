<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2024-2026 Gracker (Chris) | SmartPerfetto -->

# Changelog

All notable changes to SmartPerfetto are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Commit prefixes follow [Conventional Commits](https://www.conventionalcommits.org/).
Detailed commit-level history is available via `git log`.

## [Unreleased]

## [1.24.0] - 2026-12-28

### Added

- Inspect Android memory cgroup samples by process, UID and subtree with `android_memcg_intervals`. The result distinguishes unlimited limits from missing samples, clips intervals to the selected window and excludes time after process exit.
- Match GPU compute launches with their process-scoped logical queues, executed graph nodes and static incoming dependencies when recorded. The battery timeline also shows the device's recorded energy counter in µWh.
- Connect an eligible ChatGPT subscription in local provider settings, select a model and review plan usage. Find Android Profiler guides and named signals with or without an open trace.
- Inspect process memory over a time window, Compose self time and GPU active time. Use the compact analysis workspace and updated offline HTML reports.

### Changed

- Sync the Perfetto UI, WebAssembly engines, native trace processors and SQL references to [Google Perfetto main at 7e86efa664](https://github.com/google/perfetto/commit/7e86efa66417f88aac4d9d92ad495165ffbe1b42) after v60.0 (RPC API 15). The new memory and GPU queries report unsupported capabilities explicitly on the previous processor.
- Ship the Perfetto SQL formatter assets from the same versioned manifest in source, Docker and portable distributions.

### Fixed

- Keep the upload indicator out of assistant history so a connected trace shows one ready message. Restore scrolling after Markdown layout and keep local provider import actions visible.
- Keep measured evidence linked to the saved Pi analysis. Show which metrics were collected even when their relevance to the question still needs interpretation.

## [1.23.0] - 2026-12-21

### Added

- Compare same-named events across two traces using the whole trace or each viewer's own visible time window. The event diff shows counts, durations, direct children, and groups present on only one side. Open matching samples in their respective timelines.
- Compare aligned groups in AI Assistant with paired SQL and Skill results. Conversation and analysis retain the measurements and source trace for each side.

### Fixed

- Preserve dual-trace conversations when switching, swapping, or replacing viewers. Reconnect the selected pair without closing another workspace's processors.
- Keep measurements from both traces available through long-running analysis and report generation.

## [1.22.0] - 2026-12-16

### Added

- Startup analysis now reports total main-thread time for bindApplication, activityStart and activityResume within each startup window. Missing phases stay unset so older traces do not show misleading zeroes.

### Fixed

- Starting a new AI Assistant chat preserves earlier conversations for the same trace. Reopen saved messages offline or explicitly clear history. Local transcripts remain separate from model context.
- Recognize both legacy and current Java frame and JNI global root labels in Android heap analysis.

### Changed

- Refresh the bundled Perfetto UI and trace processors, include the frontend version reader in Docker builds, and update Claude Agent SDK, openid-client and sodium-native dependencies.

## [1.21.1] - 2026-12-09

### Security

- Update the aligned Pi SDK packages and their process-launch dependencies to pick up upstream Windows security fixes. Refresh the locked upload, request validation, MCP, and WebSocket dependencies addressed by the production advisory audit.

This release includes the Provider setup, conversation, and memory changes listed under 1.21.0.

## [1.21.0] - 2026-12-09

Superseded during packaging. The source tag is retained. Use 1.21.1 for distributed builds.

### Added

- Authorized workspace curators can withdraw individual learned patterns or reset prior workspace learning. A withdrawal remains in effect across recall, stale runs, and supported knowledge snapshot restores. Scope-wide withdrawal preserves manually maintained project records and product-curated notes.
- Maintainers can prepare isolated trace fixtures, diagnose training prerequisites, and compare memory policies with frozen inputs and recorded exposure. These tools run from a full source checkout. The comparison harness does not establish an accuracy gain on its own.

### Changed

- The AI Assistant offers starter questions that populate the composer for editing and explains when to use quick, smart, or full analysis. When resuming a conversation, the composer shows whether the next message can use the earlier trace.
- The opt-in Perfetto Chat experiment shows query names and native result row counts, including queries with no matching rows. It can look up the pinned SQL definition to explain what a result measures. The experiment remains off by default and requires a trusted, single-user macOS arm64 source checkout.
- Preserve the current memory withdrawal journal and authority markers alongside persisted data when restoring a workspace. Legacy file-backed ProjectMemory is no longer readable or writable from nondefault tenants or workspaces. There is no automatic historical backfill.

### Fixed

- Open Providers from the home page sidebar or AI Conversation before loading a trace. The same Provider Manager handles saving, testing, and activating a profile.
- Keep drafts editable while a prior conversation resumes, avoid duplicate submissions during recovery, and indicate when a displayed answer ended before completion.
- Keep Perfetto Chat's trace attachment and time context tied to the current turn, retain bounded measurements from native queries and workflows, and distinguish an empty result from a failed or unauthorized query.

## [1.20.3] - 2026-11-27

### Security

- Update Express's locked `body-parser` and `proxy-addr` dependencies to include upstream security fixes. The update preserves support for compressed request bodies.

This release also includes the analysis and timeline fixes listed under 1.20.2.

## [1.20.2] - 2026-11-27

Superseded during release verification. Use 1.20.3 for distributed builds.

### Fixed

- Identify the target app's rendering path from its recorded frame and composition evidence. Leave the path unknown when the trace cannot establish it, and keep the timeline's teaching cards aligned with that result.
- Use observed display ticks for scrolling frame budgets and session boundaries, fall back to app frame callbacks when presentation data is insufficient, and require stronger evidence before attributing jank to input handling or other causes.
- Keep whole-interaction and selected-window measurements distinct in scrolling reports. Flag conflicting measurements and retain trace evidence when source lookups fill the analysis closeout budget.
- Preserve the full time range when analyzing a timeline selection that spans many tracks. Bound the track hints sent with the request and identify invalid selection fields in API errors.
- Bound transient Pi provider retries, expose output-length stops and retain report artifact references in bounded calls. Recover from conflicting Skill lookup arguments with actionable guidance.

## [1.20.1] - 2026-11-25

### Added

- Add an opt-in Perfetto Chat for trusted, single-user macOS arm64 source installations. Open it from the sidebar to ask a question or attach the current trace, share a selection with your configured model and jump back to a time range returned by a query.
- Run the pinned public Perfetto Skills bundle locally through Pi with a separate model configuration and in-memory conversation. The attachment prompt identifies the model service that can receive selection details and bounded query results.

### Fixed

- Keep Viewer timestamps and track labels in the user turn. The chat system prompt describes the available capabilities, and each follow-up retains the focus of its own question.
- Expose the public query's nullable parameters during discovery and account for reclaimable memory on macOS when deciding whether a local Trace Processor can start.
- Restore both Viewers in dual-trace comparison by allowing the application to embed its own Viewer document.
- Keep ports previously exposed to the Viewer available for Viewer reuse while reserving undisclosed ports for private analysis. This allows a follow-up question to continue after a dual-trace comparison.

## [1.20.0] - 2026-11-24

### Added

- The Perfetto timeline shows Android framework process and freezer states when those events are recorded. Selecting an Android input slice shows its lifecycle arrows and a latency breakdown in the details panel.

### Changed

- Synchronize the Perfetto UI, WASM engine, native Trace Processor and SQL reference assets to Google Perfetto main at `6327533d57`, using its five-platform post-submit processor builds. This includes upstream fixes for Android CUJ frame attribution and Java heap graph root distances.
- Scrolling analysis shows the selected layer's pacing rating alongside the measured over-budget gaps, FrameTimeline labels and the combined signal. Touch-aligned gaps remain linked to their evidence, and scoped measurements remain available when the model summarizes early.
- Update CLI and backend dependencies, including the Claude Agent SDK compatibility runtime, Markdown parser, authentication client and TOML parser.

### Fixed

- Keep SQL schema recovery grounded in documented module columns and carry portable SQL guidance into the public export.
- Restore Java heap leak candidate reference details after the upstream private heap graph table was removed. The filter still excludes weak, phantom and finalizer referent edges and keeps soft referents.
- Use the public Perfetto class category for multi-dump heap growth reports so library and array rankings work across the old and new processors.
- Prevent the selection card from querying for a selection replaced or removed before its task starts, while retaining the upstream Perfetto memo lifecycle.

## [1.19.1] - 2026-11-16

### Fixed

- Clarify legal SQL window-function shapes with an executable CTE example, expand the unsupported-table quick card, and show the counter-to-track join instead of guessed counter columns.
- Give side-specific `client_ts` / `server_ts` recovery guidance when a failed query unambiguously requests `android_binder_txns.ts`, preserving the failed-query and evidence boundaries.
- Document INCLUDE requirements for module-created tables and views, including Binder, monitor contention and startup relations.
- Preserve the recorded Skill and stdlib startup classifications and expose the evidence behind any classification difference.
- Remove Pi's implicit whole-request elapsed cap; explicit limits remain enforced, and users can request a summary of evidence already collected.

## [1.19.0] - 2026-11-15

### Added

- **Bitmap memory shape**: inspect per-process Bitmap live sets, size distributions and large objects, with recorded allocation/heap evidence kept separate from total process memory.
- **Doze state timeline**: labelled light/deep idle states and transitions; rapid transitions are reported as observations rather than proof of abnormal power use.
- **CPU PMU evidence**: expose counter deltas, event ratios and process attribution when the trace records the required counters; unsupported or missing data remains explicit.

### Changed

- Continue hardening the **Pi Agent Core** default introduced in 1.18.0: cap model-facing tool rows while retaining retrievable evidence, retain a larger bounded investigation working set, and preserve tool result facts and complete discovery catalogs through transport previews.
- Rendering explanations now come from maintained product teaching cards. Pipeline detection and Buffer/Transaction analysis distinguish recorded frame-production and presentation evidence, including WebView, React Native and browser compositor boundaries.
- Camera analysis measures observed frame cadence and reuses a single SurfaceFlinger binding decision; presentation conclusions stay bounded by the available binding and frame evidence.
- Skill discovery explains how to execute a Skill and exposes pinned invocation parameters. Plans report missing, successful and failed phase calls with actual tool-call IDs; object-shaped legacy expectations normalize into the same validation contract.
- Timestamp previews derive exact seconds only from witnessed nanosecond units without changing source cells or the trace clock. SQL guidance now includes schema-grounded core columns, slice/thread joins and supported stdlib use.

### Fixed

- Recover transient Pi provider/idle-stream failures within the retry contract, preserve the last useful tool evidence, and honor billed-failure and cost-cap retry limits. Enforce the final model-facing tool budget and name the exhausted budget when closing out.
- Keep identity rejection reasons and safe next actions visible in CLI output even when a parameter contract is large. Parameter hints cannot bypass process-identity verification.
- Report bounded missing SQL table/column/function identifiers alongside the query hash without logging raw SQL; correct the invalid `sched.is_idle` guidance to use `thread.is_idle` through a thread join.
- Explain original-trace query refusals and the supported recovery path; distinguish Skill discovery from Skill execution.
- Preserve HTML report delivery in the text CLI and persisted turn artifacts.

### Validation and limits

- This release consolidates deterministic regressions and earlier real-provider investigations. Historical batches used different source revisions and workloads; they are not a single final-release benchmark or a measured accuracy rate.
- The 30-trace investigation originally completed 29 cases with one failure caused by concurrent runtime-asset drift. Three cases were subsequently replayed in isolation; the resulting evidence combines 27 original completions and three replays. Semantic review still identified overstrong causal wording in some model conclusions.
- Fresh50-driven fixes received focused camera/thermal CLI reruns and controlled diagnostic probes; the full 50-case batch was not rerun after those fixes. A one-case SQL-error reduction does not establish a general percentage improvement. A thermal report frequency-unit label was still noted as unresolved.
- Provider, identity, authorization and missing-evidence boundaries remain in force. Trace omissions still limit Bitmap/Doze/PMU/rendering attribution; model completion alone does not establish a correct causal diagnosis. The hidden legacy-runtime fallback remains available; its removal is not part of this release.

## [1.18.1] - 2026-11-10

### Added

- **Source per conversation**: source selection is saved per conversation, and a new conversation starts from your most recent selection.
- **Quick source selection**: choose a folder from the composer's analysis context. When you name a folder in the composer, a card opens the system folder dialog at that path; only your choice there grants access. The trace-less AI conversation page now has the same control.
- **Import from local AI tools**: Provider Management can import a third-party gateway configured in Claude Code or Codex, including one activated through CC Switch. It runs only after you start it, reads two named files, never shows the key, and asks for confirmation in a system dialog. See the configuration guide for what is and is not read.

### Fixed

- The npm package now carries `better-sqlite3` bindings for macOS arm64/x64, Linux x64/arm64 and Windows x64 on Node.js 24, so it works when npm does not run install scripts (the npm 12 default).
- Strategy files with CRLF line endings now parse the same as LF, and the repository checks out with LF on every platform.
- The Docker release gate now checks out the Perfetto submodule, which 1.18.0 needed to publish its image, and the npm public smoke follows the Pi default runtime.

### Security

- `providers.json` is created readable only by the current user, without a brief wider-permission window.

## [1.18.0] - 2026-11-09

### Added

- Run supplements: send extra context to an analysis while it runs. The panel shows whether each supplement was queued, delivered, or could not be applied. On by default; set `SMARTPERFETTO_RUN_SUPPLEMENT=false` to turn it off.
- Producer semantic notes and structured facts on Skill results, and a first-turn acquisition status for investigation requirements, so the agent reasons from the producer's units and row scope.

### Changed

- **Pi Agent Core is now the default analysis agent**, and answer drafts stream on it. External-issue triage and Self-Evolution review also run on Pi.
- Existing providers and env-only setups migrate without action: the API surface, endpoint, model, and credential form stay the same, and recovered sessions keep their provider pin only when the target is unchanged.
- The Claude and OpenAI engines remain a hidden fallback for this release through `SMARTPERFETTO_LEGACY_AGENT_RUNTIME`.
- Provider settings are Pi-only in the UI. Switching a provider's API surface requires re-entering a key when the request host changes, so a stored key is never sent to another vendor.
- Provider tuning and the `CLAUDE_*` / `OPENAI_*` limits now apply on Pi as `AGENT_MAX_TURNS`, `AGENT_QUICK_MAX_TURNS`, `AGENT_QUICK_PER_TURN_MS`, `AGENT_FULL_PER_TURN_MS`, `AGENT_CLASSIFIER_TIMEOUT_MS`, `SMARTPERFETTO_PI_MAX_BUDGET_USD`, and `SMARTPERFETTO_PI_EFFORT`. An explicit Pi setting wins.

### Removed

- OpenCode and Qoder runtimes. A provider that used them reports an explicit error asking for an Anthropic- or OpenAI-compatible endpoint.
- The runtime declaration and claim-verification chain. Analysis now trusts Skill and SQL results and fixes acquisition at the source.

### Fixed

- Third-party Anthropic-compatible endpoints keep the thinking effort the previous engine sent. In the 11-case acceptance set, cumulative time fell from 43.9 to 13.2 minutes on GLM and from 37.0 to 25.6 minutes on DeepSeek.
- A run that reaches its turn limit now writes a conclusion through the closeout turn. Acquisition previously consumed that turn, so such runs could end without one.
- A long run no longer ends on an empty reply when its context fills up: acquisition stops and the closeout writes the conclusion.
- A closeout or correction keeps the run's thinking level and the model's full output allowance, so thinking cannot truncate the conclusion.
- A retried or restored private supplement stays out of browser storage.

### Known limits

- Real-credential acceptance covered GLM and DeepSeek only. Anthropic, OpenAI, Bedrock, and Vertex were not verified with real credentials.
- `SMARTPERFETTO_EVIDENCE_FIRST` stays off by default; it did not pass its accuracy gates.
- Synthesized Vertex models and Claude models behind a relay run without extended thinking on Pi.
- The per-run cost cap applies only to models with known pricing, and one closeout call can still run after it is reached.
- `enableSubAgents` and the light-model field have no effect on Pi. `max` effort acts as `high`.
- With thinking off, DeepSeek occasionally ends a run after one sentence.
- Claude Code login alone has never configured SmartPerfetto: a subscription-only user needs an API key.

## [1.17.0] - 2026-11-05

### Added

- Expose Android process start context, startup delays and exit reasons alongside process-state transitions, keeping unknown values distinct from zero and lifecycle markers outside alive-time residency.
- Analyze JobScheduler pending reasons from framework track events alongside the existing ATrace view. Results identify completed jobs and package/UID scope; cancelled jobs and unrecorded waiting durations remain explicit limitations.

### Changed

- Synchronize the Perfetto fork, Web UI/Wasm, five-platform trace-processor pins and generated SQL knowledge to Google Perfetto v59.1 (`1e9c61e984`).
- Include upstream FrameTimeline layer groups, heap-dump navigation and merged-class warnings, CPU-time columns, Wattson selection improvements, subtree expansion controls, pinned-flow fixes and the ART heap-dump smaps option.

### Fixed

- Adapt process-state queries to the renamed upstream reason column without changing the existing output field.
- Generate complete SQL documentation through the pinned upstream parser and website formatter after removal of the old JSON generator.
- Incorporate upstream unreleased-heap accounting, CUJ/blocking analysis and trace-parser corrections while preserving SmartPerfetto's AI Assistant and trace ownership contracts.

### Scope

- This release targets the latest stable v59.1. Later main-only freezer/capability views, automatic input-lifecycle UI, heap retention workflows and pipeline changes are reviewed follow-up candidates, not included features.
- The independent Perfetto-Skills runtime/overlay migration is tracked in [Perfetto-Skills #4](https://github.com/Gracker/Perfetto-Skills/issues/4); this release does not claim that public projection has adopted v59.1.

### Verification limits

- Full real-model report acceptance is not established: exploratory GLM startup and scrolling runs produced invalid candidate framing/declarations and reached the 20-minute observation timeout without final reports. SQL/Skill and browser regression results remain separate from model delivery and claim verification.

## [1.16.4] - 2026-11-02

### Fixed

- Ship the previously uncommitted AI Assistant layout repairs: resize right and bottom docks within the available page area, keep drafts across docking and collapse, and resize floating windows from either horizontal edge.
- Keep each resize gesture bound to its owning pointer. Cancellation, capture loss, window blur and removal release listeners and restore the previous cursor and text-selection styles; another pointer cannot end an active gesture.
- Follow Perfetto's selected light or dark theme in the assistant and Provider configuration, including readable foreground colors on selected runtime controls.
- Display assistant message blocks immediately without staggered reveal delays.

### Changed

- Keep frequent conversation actions in the header and group tools, layout controls and preset analyses into native menus. Narrow panels use drawers for history and trace selection; comparison panes retain usable selectors and resize controls.
- Add keyboard and double-click reset controls to dock dividers and document the updated layout in Chinese and English.

## [1.16.3] - 2026-11-02

### Fixed

- AI Assistant conversations render completed and restored history without mixing keyed Mithril messages with null children, preserving the provisional answer's DOM identity when it becomes final.
- Abandoned shared trace processors release native processes and listening ports after the last holder disappears and a configurable idle grace elapses. Active queries, initialization, recovery and other holders remain protected; uploaded trace files are retained.
- CPU analysis retains the selected process identity, and FPS/jank analysis shares the same selected display target while preserving unknown values.

### Changed

- Update compatible upload, test and repository tooling dependencies. Pi runtime packages remain aligned at the existing verified version pending a coordinated major-version migration.
- Configure holderless processor retention with `TP_IDLE_TIMEOUT_MS` (default 120000 milliseconds), independently of live-window heartbeat grace.

### Verification limits

- The public Perfetto-Skills projection of the CPU/FPS fixes remains deferred under PRs #314 and #315; this release does not claim that the independent repository has been synchronized.

## [1.16.2] - 2026-10-14

### Fixed

- Malformed claim and investigation locations no longer discard healthy items from the entire semantic review. Invalid root envelopes remain rejected, and incomplete evidence remains explicitly unverified.
- Scrolling identity recovery accepts an evidence-selected UPID and retains the original time window. Ambiguous identity limits the affected attribution while independent findings and report text remain deliverable.
- Completed-answer declaration recovery uses the existing delivery reserve instead of an exhausted investigation deadline. Recovery remains bounded, preserves the original answer on failure, and revalidates declarations that could be swallowed by an unclosed comment or fence.
- Registered report scenes without section requirements receive an authoritative empty requirement set, avoiding an invalid snapshot before review.
- Current authorized evidence reads retain conservative handling of duplicate anchors, empty tables and exact captured-value rounding without inventing process identity, units or verified proof.
- Private document retrieval prioritizes complete tag and phrase matches, retains selected knowledge and citation guidance under prompt pressure, and distinguishes delivered passages from citations in Web answers.

### Changed

- Internal performance receipts record canonical declaration state and repair acceptance independently of provider-call completion.
- The portable packaging guide follows draft upload, exact three-platform smoke, promotion and npm Trusted Publishing in the same order as the release runbook.

### Verification limits

- Real-model startup, scrolling and Binder runs reached the targeted report-recovery checks; full strict claim verification remains incomplete where references, units, content or investigation coverage are insufficient. Delivered reports retain these limitations and actual rejected claims.
- The corresponding public Perfetto-Skills projection remains deferred; this release does not claim that independent repository has been synchronized.

## [1.16.1] - 2026-10-12

### Fixed

- HTML reports retain complete evidence rows, conversation timelines, nested details and comparison/batch data. Save, copy, expand and row controls work in exported reports and offline reopening.
- Private-report notices distinguish restricted backend access from the handling of exported files; report contract tests now verify the current notice while retaining secret and canary filtering assertions.

### Changed

- The committed AI Assistant frontend presents ordinary informational metrics as neutral tables instead of green status markers.
- Default GitHub Actions run clean Linux build, core lifecycle, authentication, privacy and report contracts. Native platform, Rust and Docker checks run for related paths; full Trace/SQL, runtime and performance regression remains available locally and by manual dispatch.
- Docker nightly builds use the smaller CI gate; version-tag publication retains the complete backend gate. Automatic CI cancels superseded runs and exposes one aggregate gate that preserves failures.

## [1.16.0] - 2026-10-11

### Added

- Scene entry evidence is collected through the shared Skill path before the first model turn, retaining pinned identity and strategy scope.
- Explicit numeric presentation declarations bind body literals, units, repeated occurrences and fixed-decimal rounding to original captured values using exact arithmetic.
- Flagship acceptance checks independently distinguish value correctness, complete producer-bound proof and finished delivery.
- A read-existing draft diagnostic tool reports declaration problems before submission without executing SQL or certifying final acceptance.

### Fixed

- Conclusion declarations retain per-entry validity, native repair diagnostics and original claim precision; a bounded framing repair preserves complete declarations without accepting truncated or duplicated payloads.
- Startup and scrolling Skills retain authored count, duration, ratio, frequency and frame-rate units through evidence capture and frontend contracts. Frame rate remains distinct from frequency and frame counts.
- Supported native SQL quantity expressions derive units from pinned formal schemas and sealed executions without acquiring native row identities or clocks.
- Startup acceptance compares the platform's original classification separately from Skill reclassification; semantic investigation review receives the fixed applicability constraints enforced by its parser.
- Count equivalence, wait-chain evidence citations and delivery budgeting preserve their evidence, identity and privacy boundaries.
- Investigation records retain distinct issued artifact identities, and snapshot-bound short references preserve the original ledger provenance.
- Runtime tool transport preserves schema-declared JSON strings and emits complete unit and evidence guidance within existing description budgets.
- Malformed reserved declaration comments remain ineligible but enter bounded strict repair without duplicating their payload in the answer body.
- OpenCode can spend its existing full-mode delivery reserve after a native output limit leaves no answer, retaining the original deadline, provider and strict completion checks.
- Declaration guidance distinguishes evidence references from required semantic subject cells and includes complete numeric and categorical examples within the existing prompt budget.
- Draft diagnostics locate conflicting identifier fields, safe JSON error positions and actual UTF-8 input budgets, prioritizing unproved candidates without reading new evidence, rewriting references or certifying a report.

### Changed

- Regenerated the frontend contract and committed production prebuild; refreshed architecture guidance and test ownership.
- Real-provider verification defaults to the GLM Coding Plan endpoint with pinned main and light models; retired DeepSeek commands stop before making provider calls.

## [1.15.1] - 2026-10-06

### Fixed

- CLI `doctor` now opens, queries and closes an isolated in-memory SQLite database. Missing native bindings and probe/close failures are diagnostic errors, including when AI is disabled, instead of remaining hidden behind successful version/help checks.
- Agent HTTP fixtures now isolate enterprise/session databases, provider data, logs and scene artifacts before importing runtime modules. Owned sessions, streams and stores finish before temporary directories are removed; shared suite listeners retain their lifecycle.

### Changed

- Public npm smoke explicitly approves reviewed source pins in its own consumer project, checks the SQLite probe and executes a real query against an immutable committed trace fixture. The OIDC publish job and hash-bound tarball boundary remain separate.
- CLI installation docs explain conditional dependency-script approval for project, global and one-off contexts. A publisher's `allowScripts` does not authorize a consumer installation; Node.js 24 remains required.

## [1.15.0] - 2026-10-06

### Security
- The backend no longer serves `/uploads/*` as static files. Whenever
  `NODE_ENV` was `development` (the default for source deployments unless
  explicitly overridden) it served `backend/uploads`,
  including uploaded traces and their metadata, outside `/api`: without
  authentication, trace ownership checks, or the keyless-mode Host check that
  stops DNS-rebinding pages. Reading a file required knowing its trace id.
  Default Docker and portable configurations set `NODE_ENV=production` and
  were not affected. Nothing in the product used the path; download traces through
  `GET /api/traces/:id/file` (or its workspace-scoped form), which is
  authenticated and ownership-checked.

### Added
- Per-turn analysis context in the composer: independently select source
  codebases and document knowledge bases, with disclosed scope and explicit
  provider-send consent. Source lookup works on demand without a prebuilt
  index; source depth controls the bounded lookup budget, not authorization.
- Document folders can be registered, indexed, searched and read through the
  Web UI and CLI. The analysis agent uses selected documents as background
  knowledge and keeps them distinct from trace execution evidence.
- Source search ranks declarations and trace sites, supports file discovery
  and bounded reads around a line, and records source locations and per-finding
  source bindings. The finalizer checks those bindings against actual reads.
- CPU, click-response and startup detail Skills support exact process-instance
  scope. Trace SQL regressions execute every admitted exact SQL unit and probe
  isolation from same-package processes and restarted instances.
- Heap-dump class growth, framework process-state residency, application
  wakelock/standby/freezer state and lock-holder intervals retain explicit
  availability and observation limits.
- `smp knowledge consent <id> --enable|--disable` grants or revokes a
  document knowledge base's provider-send consent after registration, through
  the same registry operation as the Web UI's switch, and prints the same
  disclosure when granting. Knowledge consent stays a boolean: a knowledge base
  has no path filters, so the folder is what a grant covers.

### Changed
- The finalizer owns the final delivery and verification state across all five
  runtimes. Runtime draft diagnostics only choose a bounded same-run repair;
  native completion, captured evidence and the semantic assessment remain
  separate inputs.
- Web chat streams a revocable answer draft where supported, then displays the
  finished body while its semantic review runs. The first stop after delivery
  ends the review; a second stop forces cancellation under a bounded watchdog.
  In CLI text output, the first Ctrl-C after delivery ends review; the second
  aborts the turn without saving. JSON/NDJSON abort on the first Ctrl-C and
  remain terminal-only. Drafts are never saved.
- Scrolling overviews place present cadence beside frame duration and
  FrameTimeline jank. Input delivery, monitor copies and speculative frame
  associations remain distinct; unavailable presentation evidence is explicit.
- Skill validation, SQL-unit discovery, saved-result reads and the eval runner
  share the executor's production paths. Every backend suite is reachable from
  the project gate; orphaned modules and unused production exports are checked.
- Follow-up turns start a fresh native model context and carry only authorized,
  typed shared history. Private source and document content is checked against
  the current run's grant before each model dispatch.

### Removed
- Strategy `phase_hints` and `plan_template` frontmatter is removed. Existing
  Self-Evolution overlays targeting phase hints are recorded as unsupported
  and never applied; new proposals no longer target them.
- The old Claude verifier timeout and verification toggle are removed from
  Provider configuration. Final verification follows the shared run deadline
  and delivery flow.
- Packages no longer generate or ship the unread full SQL index. The light
  SQL index, runtime stdlib symbols and SQL documentation remain available.
- **Breaking:** the Android Internals Wiki is now an ordinary document
  knowledge base, not a built-in Pack or a connector of its own. Register its
  public `src/` folder as a document knowledge base (`smp knowledge register`,
  or "Manage…" in the composer context control) and select it per turn.
  - The signed built-in Knowledge Pack is gone from npm, Docker, source and
    portable releases, together with the `smp knowledge-pack` command, the
    `SMARTPERFETTO_AIW_PACK_*` variables, the background update check, the
    `androidInternalsKnowledgePack` field of `/health`, and the doctor Pack
    line, `knowledgePack` field and `android_internals_pack` check of
    `smp doctor --format json`. In measured DeepSeek runs the model never
    called it unprompted, and the only unprompted call found in local history
    retrieved an unrelated article. Background references already stored in sessions, reports and
    snapshots are kept and still rendered.
  - The analysis agent's `lookup_blog_knowledge` tool is gone; selected
    knowledge bases are searched with `search_knowledge` /
    `read_knowledge_section`. The standalone MCP server keeps its separate
    blog lookup of the same name.
  - `/api/rag/android-internals/*` answers 410. Sources registered through the
    legacy Wiki connector stay listed (retired, not selectable) and can be
    deleted (`GET /knowledge` marks them `retired: true`; `smp knowledge
    remove` deletes them too); a consent grant is refused with 409
    `KNOWLEDGE_SOURCE_RETIRED`, and an analysis that selects one is refused
    with 409 `ANALYSIS_CONTEXT_SOURCE_RETIRED`. The Wiki article-to-Skill audit
    (`knowledge:android-internals:audit`) and its capability map are removed.
- `/api/perfetto-sql/*` now answers 410 in every deployment mode. It had no
  product caller; its fallback analyses interpolated the request package name
  into SQL unescaped, matching it as a prefix and as a substring of its last
  segment, and `/sql` ran caller-supplied SQL without a trace ownership check.
  Scene endpoints map to `POST /api/skills/execute/<skillId>` with the same
  `{traceId, packageName}` body (for example `/startup` to `startup_analysis`;
  in enterprise deployments that route is workspace-scoped too); the response
  names the successor. `/sql`, `/tables`, `/functions`, `/skills`, `/analyze`,
  `/input`, `/buffer-flow` and `/systemserver` have no direct successor. The
  unused `analyze_frame` legacy agent tool, which built the same kind of query,
  and the SQL knowledge-base code that only these paths read are gone too,
  including the `PERFETTO_PATH` setting.
- `/api/perfetto/*` (`/status`, `/start`, `/stop`, `/upload`, `/open-trace`,
  `/load`) is gone and falls through to the generic JSON 404; nothing called it.
  It started a second `trace_processor_shell --httpd` on a caller-supplied
  server path, outside the trace processor pool and trace ownership checks.
  Load traces through `/api/traces/upload` or the workspace trace API. The
  backend no longer creates the upload directory at import time.
- `/api/template-analysis/*` (`/auto`, `/four-quadrant`, `/cpu-core`,
  `/frame-stats`) now answers 410 in every deployment mode. Nothing called it;
  it skipped the trace ownership check, interpolated the request's `threadId`,
  `startTs` and `endTs` into SQL unvalidated, and matched `/frame-stats`
  packages by substring. No Skill route takes the same request bodies, so the
  response points to the workspace agent API. The template analyzers and the
  VSync period helpers only they used are gone.
- `/api/sql/*` (`/tables`, `/generate`) now answers 410 in every deployment
  mode. Nothing called it. `/tables` returned a fixed excerpt of five tables
  instead of the loaded trace's schema, and `/generate` matched a regex
  template or returned a canned query without reading a trace. No route takes
  the same request bodies, so the response points to the workspace agent API.
  The SQL template engine and the generator service only it used are gone.
- The runtime dashboard (`GET /api/admin/runtime`) no longer returns
  `llmCost`. Its counters came from a legacy model router that no analysis
  path called, so they were always zero, while the router itself read
  `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `DEEPSEEK_API_KEY` around Provider
  Manager. The router, its session-log telemetry hook and the unread
  `MODEL_DEFAULT`, `MODEL_FALLBACK_CHAIN`, `MODEL_ENABLE_ENSEMBLE`,
  `MODEL_ENSEMBLE_THRESHOLD` and `MODEL_NATIVE_*` settings are gone. The
  enterprise load-test script now reports the LLM counters as missing instead
  of reading a constant zero.
- `SMARTPERFETTO_USAGE_MAX_REQUESTS`, `SMARTPERFETTO_USAGE_MAX_TRACE_REQUESTS`
  and `SMARTPERFETTO_USAGE_WINDOW_MS` are gone. The configuration guide and
  `.env.example` documented them as request rate limiting, but the middleware
  that read them was never mounted, so they never limited anything. There is
  no built-in rate limiting: enable OIDC for public deployments and rate-limit
  at the reverse proxy.
- Agent endpoints no longer take a request id from a `requestId` field in the
  request body; send `X-Request-Id` (or `X-Correlation-Id`) instead.
- Skills no longer have model-calling steps. No production path ever gave the
  Skill executor a model, so `ai_summary`, `ai_decision` and a diagnostic's
  `ai_assist` fallback always ended as "AI service not available";
  `scene_reconstruction`'s `scene_summary` step (its only user) failed on every
  run and is removed. A Skill or Self-Evolution overlay that declares one of
  these step types now fails validation (`step_type_unsupported`), and
  `aiPolicy.blockedFeatures` no longer lists `llm_skill_step`.
- The enterprise acceptance load test and readiness audit no longer require
  LLM cost and call counters, which the runtime never kept; they project daily
  scale from completed analysis runs and say that model cost and call totals
  are not measured.

### Fixed
- CPU cluster load now subtracts suspend from both the clipped Running spans
  and the selected window. If any clock conversion is unavailable or invalid,
  both sides use wall-clock time. A fully suspended window reports zero awake
  time, zero active cores and no load percentage.
- CPU cluster metrics are unavailable, with an explicit reason, when local CPU
  numbers cannot distinguish machines or duplicate metadata. Ordinary
  single-machine unknown capacity remains measurable; percentages are never
  clamped to hide an identity or clock mismatch.
- Linux verification runners install ripgrep for the real source-search
  backend tests. The source-selection success test now creates the source it
  selects, while complete empty selections remain rejected.
- OpenAI and OpenCode delivery calls can finish inside the original run
  deadline, and a missing answer body can receive one bounded no-tool delivery
  continuation. GLM declaration repair and classifier request controls retain
  the actual provider protocol and evidence checks.
- Registering a document folder again keeps every channel it was registered
  through. A folder the Web directory picker registered and the CLI then
  registered again lost the picker's trust, so the server's next reindex
  failed with `outside_allowlist`; the CLI now records its own `local_cli`
  channel beside it.
- A trace processor no longer outlives the process that started it. A backend,
  CLI or test process that ended without destroying its processors (SIGKILL,
  a default-handled SIGTERM, a crash, `jest --forceExit`) left
  `trace_processor_shell` running under init, holding its port, until the next
  backend start; later runs then failed with `socket hang up` or exhausted
  their port range. On macOS and Linux processors now start as `server http
  --idle-start orphaned`, which reaps the server about two seconds after its
  owner is gone and never while the owner lives. On Windows and for a backend
  running as PID 1 the server is not bound to its owner, so a processor left
  behind there still lasts until the next backend start's orphan sweep.
- The trace processor now accepts the configured Perfetto UI origins. Its
  support probe read only `--help`, which the pinned binary no longer uses to
  list the classic CORS flag, so no origin was passed; and that binary's
  classic `--httpd` form keeps only the last of several comma-separated
  origins. Processors now start through `server http`, which accepts the whole
  list, whenever the binary has it; `--httpd` remains only for binaries
  without it. With a non-default `PERFETTO_UI_ORIGIN` or frontend port, the
  UI's direct-port trace processor access (`useDirectPort`) was refused by
  CORS and now works. The default origins (`ui.perfetto.dev`,
  `localhost:10000`, `127.0.0.1:10000`) were always allowed, and the processor
  still listens on loopback only.
- Trace download (`GET /api/traces/:id/file` and its workspace-scoped form)
  answered 404 whenever the stored trace sat below a directory whose name
  starts with a dot, such as the Linux portable data root
  `~/.local/share/smartperfetto`: the file was sent with a dotfile rule applied
  to every parent directory. Files the server resolved itself (trace files,
  the report Mermaid asset, the assistant-shell and admin pages) are now sent
  with that rule applied to the file name only.
- Every request now has one request id. Without a caller `X-Request-Id`, an
  Agent request's `X-Request-Id` header, analysis run and logs carried one id
  and its authenticated request context another, so they could not be
  correlated. One middleware now resolves it before CORS and body parsing and
  every consumer reads that id; the header is exposed to cross-origin browsers
  (see Request IDs in `docs/reference/api.en.md`).
- `scroll_session_analysis` counts frames of the target app only (issued
  process scope, else the exact package or its `name:*` subprocesses) instead
  of every main thread's `doFrame`.
- Owned HTTP test listeners bind IPv4 before Supertest sends requests to
  `127.0.0.1`, preventing the reproduced cross-address-family port misrouting
  on macOS. Tests await listener readiness and closure.
- Session persistence/export tests, runtime health and Agent route integration
  fixtures use owned temporary databases instead of the default user database.
  Route integration also isolates log cleanup and import-time scene stores.

### Known issues
- Real-provider acceptance is incomplete. Current DeepSeek startup runs on
  OpenAI and Pi returned answers that did not pass declaration or report
  checks. The OpenAI scrolling run delivered an answer but did not satisfy the
  declared-fact acceptance oracle. These results must not be treated as verified
  reports or as an all-runtime accuracy pass.
- The current OpenCode startup run returned a declaration without a usable
  answer body. Finalization rejected it. The saved E2E artifacts do not record
  whether its bounded body continuation was dispatched and failed or returned
  another empty body, so a software regression has not been established.
  Deterministic runtime tests do not replace this missing real-provider
  acceptance; inspect the terminal delivery status when using OpenCode for
  long reports.

## [1.14.0] - 2026-09-24

### Added
- CPU frequency limits are attributed to thermal, cooling-device and workload
  evidence: limit episodes are detected per cluster and matched against
  cooling-device state, thermal signals and the threads that ran during the
  episode, with a constructed thermal-limit trace case.
- Interruptible (S) waits are attributed by wake source. Android kernels emit
  `sched_blocked_reason` only for uninterruptible sleep, so socket, timer and
  hand-off waits were invisible; the waker and IRQ context of the wakeup row
  now classify them as network receive, timer/device, worker hand-off, binder
  reply or system service candidates. The new Skill
  `process_thread_wait_sources_in_range` covers every thread of a process.
- The wait-chain engine is available to the agent as the MCP tool
  `analyze_wait_chain`. Its segment and one-row summary tables carry
  native-producer semantics for exact ns values and `utid`, so a numeric
  claim citing them is proved or rejected by the deterministic verifier.
- The AI Assistant critical-path drawer renders every layer the engine
  returns (direct waker, semantic sources, the target's own states, the
  recursed chain, best case and maximum saving, affected frames, falsifiable
  hypotheses with copyable verification SQL). "Continue in the conversation"
  pre-fills the composer with an ids-and-numbers question for the current
  trace; it is never sent automatically.
- `/api/workspaces/:workspaceId/critical-path` serves the drawer in
  enterprise / OIDC deployments, where the global route answers 410. The
  response is declared once in a shared contract and generated into the
  frontend types.

### Changed
- Bounded first-turn questions keep trace-fact preflight (focus app,
  architecture, vendor, trace completeness); only memory-type prefetch is
  limited to scene-wide reads. `list_skills` describes the Skills most
  relevant to the query first, and scene classification uses each strategy's
  first keywords as lexical anchors.
- Final conclusions keep their comparison tables and evidence beyond the
  streamed previews, and the legacy quick/full prompt templates are removed
  in favour of the `knowledge-*` templates.
- The critical-path, comparison and flamegraph summaries share one isolated
  one-shot model call (AI capability gate, the caller's Provider Manager
  runtime, no tools or MCP servers, cancellation and deadline). The
  flamegraph summary has its own feature gate, `flamegraph_ai_summary`.
- Critical-path results carry stable ids for modules, anomalies,
  recommendations, warnings and reasons; text is rendered per request
  language in `presentationAnalysis`. `analysis` remains as the deprecated
  zh-CN rendering. Engine defaults are the single source for segment and
  recursion limits.
- Per-segment attribution (IO blocked-function families, wake sources,
  binder, monitor contention, GC, CPU competition and frequency) is shared
  SQL fragments used by both Skills and the critical-path engine.
- The static `assistant-critical-path.js` page is retired; the plugin owns
  the button. Static frontend assets are declared in
  `scripts/frontend-static-assets.json` and checked by
  `check:frontend-prebuild`.

### Fixed
- The critical-path engine reads the direct waker from the wakeup row, sums
  totals over the whole chain in ns (an external share can no longer exceed
  100%), stops when the caller disconnects or cancels, returns typed errors
  for invalid thread selectors, and attaches monitor contention to the lock
  owner's segment. The rendering-pipeline teaching flow reuses the engine's
  chain and waker.
- The flamegraph route validates its input before loading a trace and no
  longer hides trace-processor query errors.
- Scene reconstruction proposals accept the `planPhaseId` every evidence tool
  advertises, treat explicit nulls and blank identifiers as absent, and accept a
  numeric cell quoted as its exact decimal string. Changes commit in atomic
  groups, so one bad reference no longer discards the rest of a revision, and
  every failing reference is reported at once with its conflicting identifier,
  available columns or row count.
- Scene runs now pause evidence acquisition until a first revision is attempted
  and close acquisition before the budget limit, so the timeline is committed
  before a slow provider exhausts the run. Claude scene runs use the same
  progress-aware budget as OpenAI scene runs.
- A scene run that committed no timeline segment is reported as failed and no
  empty scene report is published; a run that retained a timeline states which
  revision survives. The story panel shows the reason.
- The final semantic review may use the unspent delivery reserve, and the
  OpenAI runtime streams its intent and semantic requests. A slow reasoning
  provider previously lost every review to fetch's default five-minute headers
  timeout. On OpenAI runs and Claude scene runs, a completed report may now
  spend its remaining run budget on the review, so a report that passes no
  longer fails its quality gate only because the review did not finish in
  the reserve.
- A well-framed conclusion declaration the parser rejected is repaired in the
  same single delivery turn on Claude, OpenCode and Qoder, where it previously
  left every claim unverified, and on Pi, where it replaces a full-answer
  correction. The body must stay unchanged and every declared claim must be
  kept. Repair diagnostics name each failing claim's position and schema
  field; OpenAI's continuation receives the same diagnostics.
- Finalized history, conversation descriptors, trace-processor lease
  acquisition and startup run recovery take the SQLite write lock before they
  read, so a commit from another process no longer fails the run with
  "database is locked".
- Summarized SQL results list the original row index of each sample row, and
  the Agent SSE verification script exits after writing its artifacts and
  treats a failed run's `error` event as terminal, as the AI panel does.

### Known issues
- With real providers, long startup reports are still frequently delivered as
  `partial` because the semantic review rejects undeclared assertions and
  body values that differ from their declarations. The answer is delivered
  with the failing checks named; treat it as unverified.

## [1.13.0] - 2026-09-21

### Added
- Evidence-linked scene reconstruction investigates user input, device state and
  application response through the selected Provider, with incremental timeline
  revisions, bounded evidence archives and consistent UI/report/history views.
- Explicit input, device-state and raw response-marker inventories retain exact
  timestamps, identities, missing observations and query coverage gaps.

### Changed
- The scene button starts investigation immediately through the shared analysis
  lifecycle, including Provider pinning, cancellation and replay safeguards.

### Fixed
- Missing input no longer becomes idle; touch movement and ACTION_SCROLL no
  longer imply application scrolling or a physical wheel. First state samples
  and OEM device-state numbers retain their observation limits.
- Time-boundary references, scene retries and asynchronous session cleanup are
  checked without treating a successful query as complete trace capture or a
  semantically verified story. Scene reconstruction remains explicitly partial
  when required observations or checks are unavailable.

## [1.12.1] - 2026-09-21

### Added
- Saved Providers can load a bounded, cached model catalog from their own
  OpenAI-compatible, Anthropic-compatible, or Ollama endpoint. Suggestions stay
  isolated by workspace and provider ID, keep curated presets and manual model
  entry, and exclude known embedding, reranking, media, moderation, and other
  non-analysis products.
- A weekly, read-only Provider Model Catalog workflow reports newly visible
  model candidates for every configured provider credential. It never edits
  `main`, and treats models hidden by an account, plan, region, or gateway as a
  visibility observation rather than retirement evidence.

### Changed
- The direct DeepSeek preset and runtime fallbacks now use the current
  `deepseek-flash` light-model ID alongside `deepseek-v4-pro`; gateway-specific
  model IDs remain unchanged.

### Fixed
- Large SQL/DataEnvelope results no longer duplicate complete tables through
  chat SSE, replay, statistics, charts, and redraws. Chat previews are bounded
  by row and byte budgets while reports, snapshots, evidence, and claim
  verification retain the complete result. Streaming Mermaid updates also
  coalesce obsolete renders instead of accumulating detached DOM work.
- Round 69 thermal, ANR, high-refresh presentation, and delivery-verification
  fixes now preserve unavailable evidence and corrected classifications instead
  of weakening detector or claim semantics.
- Startup wakeup-chain attribution, hypothesis re-resolution, and prompt budget
  handling retain methodology context without carrying superseded conclusions.
- Trace upload disk-precheck failures and server-verification details are
  actionable without expanding noisy diagnostic blocks by default.

## [1.12.0] - 2026-09-17

### Added
- Evidence conditions for investigation requirements: `condition: {kind: evidence}`
  resolves from the producer-bound evidence ledger instead of the answer text,
  so a scrolling conclusion cannot exclude the render/GPU/buffer mechanism
  without measuring it. The obligation attaches only when buffer stuffing
  actually dominates (`render.frame.buffer_stuffing.rate`,
  `render.buffer.dequeue.wait.duration`) and is satisfied only by a run that
  observed the producer/consumer boundary; an absent metric stays unknown
  rather than reading as cleared.
- `smp probe`: loads the strategy registry from the exact artifact a batch
  will run and prints `OK N` or the failure, so a dist parser meeting a new
  strategy schema fails the batch gate at startup instead of killing every
  session mid-run. `strategy_invalid_*` codes now carry the `#requirementId`
  and the source file.

### Fixed
- Switching a Trace from a conversation-mode answer to a fast or full analysis
  no longer fails with HTTP 409 "Trace processor lease backing identity
  conflicts with the registered Trace". The conversation run records its Trace
  as a metadata-only placeholder, and the first real registration now upgrades
  that placeholder in place; two real registrations that disagree still
  conflict.
- Claim verification states why a claim was not checked on every surface —
  CLI status line, HTML reports, persisted CLI evidence, and the AI Assistant
  panel — with closed-vocabulary cause codes (declaration issues, transport
  status and attempts) instead of silently stripping the detail. Relation
  proposal failures name the exact field a provider got wrong instead of a
  bare `invalid_relation_proposal`.
- The OpenAI runtime's semantic-review transport retries only transient
  provider failures (connection errors, 408/425/429/5xx). Deterministic 4xx
  and 200 error bodies no longer pay a doomed retry, and results report
  `httpStatus` and attempt counts for triage.

### Removed
- `phase_hints` no longer reaches any runtime path. The dead keyword matcher
  was removed and the strategy field is documented as authoring-only.

## [1.11.0] - 2026-09-16

### Added
- Evidence-backed final delivery: conclusion claims are checked against retained
  execution captures and one bounded, no-tool semantic review of the full answer.
  Web, CLI, HTML reports and snapshots show each claim's verification result,
  including failed and unchecked claims, while keeping the conclusion body intact.
- CLI session markers (`✓`, `~`, `!`, `✗`) and `deliveryVerdict` in JSON/NDJSON
  `complete` events. CLI turns persist their evidence bundle so exported reports
  keep claim verification.
- `AGENT_MAX_RUN_TIMEOUT_MS` / `OPENAI_MAX_RUN_TIMEOUT_MS`: the OpenAI runtime
  extends its initial deadline while tools return data or the provider is still
  producing output, and reserves one no-tool call to deliver a limited
  `partial` / `timeout` conclusion from returned data.

### Changed
- Startup analysis collects scheduling, blocking, CPU frequency and main-thread
  state evidence against explicit investigation requirements, and final reports
  keep exact values or mark rounded ones.
- All five runtimes share one conclusion declaration protocol, and MCP tool
  descriptions are loaded from strategy templates.
- Missing-credential errors, `smp doctor` and runtime health include setup
  guidance. The CLI Provider store stays separate from a source Web backend
  unless both use the same `SMARTPERFETTO_BACKEND_DATA_DIR`.

### Removed
- The Claude Agent SDK runtime no longer falls back to a local Claude Code login,
  and `ANTHROPIC_BASE_URL` alone no longer counts as configured, including for
  gateways that previously worked without a key. Analysis now stops early with
  setup guidance instead. To migrate, add a provider under
  **AI Assistant Settings → Providers**, or set `ANTHROPIC_API_KEY` /
  `ANTHROPIC_AUTH_TOKEN` (plus `ANTHROPIC_BASE_URL` for a compatible gateway),
  Bedrock or Vertex configuration in `backend/.env`, `~/.smartperfetto/env` or
  the Docker env.

### Fixed
- Delivery diagnostics name semantic review failures (answer text that differs
  from its declared claim, undeclared assertions) instead of reporting an
  unclassified check failure.
- CLI source supplements rebuild the turn evidence fingerprint, so later report
  export no longer reports valid evidence as mismatched.
- Qoder provider connection tests accept a local `qodercli` login, matching the
  runtime.

### Known issues
- With real providers, long startup and scrolling reports are frequently
  delivered as `partial`: the semantic review rejects rounded values written
  without an approximation marker and assertions without a matching claim
  declaration. The answer is still delivered with the failing checks named;
  treat it as unverified.

## [1.10.0] - 2026-09-11

### Added
- Durable investigation checkpoints and conversation recovery across Web, CLI,
  reports, and snapshots, with parent-run lineage preserved for later turns.
- Continuous main-thread scheduling evidence for frame work, observed cadence,
  task attribution, CPU placement, preemption, and shared system context.

### Changed
- Authorized source analysis can use registered folders on demand without
  requiring an index, while keeping source-backed answers readable and their
  provenance attached through verification and persistence.
- Provider setup uses refreshed mainstream model catalogs and simpler forms,
  while preserving saved values and arbitrary manual model identifiers.
- Analysis runtimes share structured investigation requirements and evidence
  context across Claude, OpenAI, Pi, OpenCode, and Qoder paths.

### Fixed
- Register CLI analysis parents before archival so completed turns no longer
  fail with `analysis_history_parent_not_authorized`; preserve cited evidence in
  final CLI results.
- Preserve complete model conclusions, source references, native SQL evidence,
  and verification diagnostics across owner-facing output surfaces.
- Start portable frontend readiness timing only after backend health succeeds,
  and keep release/test gates portable across Windows, macOS, and Linux.

## [1.9.0] - 2026-09-08

### Added
- Explicit Auto, Fast, and Full analysis modes in the AI Assistant, with mode
  intent preserved across follow-up turns and native runtimes.
- Codebase management commands for source selection, consent, pending-index
  decisions, and lifecycle audits, with trace-bound source-use provenance in
  analysis reports.

### Changed
- Analysis runtimes share typed turn intent and evidence context. Plans and
  report expansion follow the request instead of fixed scene templates.
- Tool progress describes meaningful outcomes through a shared narration layer.
- Portable Skill exports preserve explicit process scopes and parameter bindings.

### Fixed
- Preserve original claims and evidence through verification, streaming,
  snapshots, reports, and CLI output; incomplete assessments remain visible.
- Keep process identity, trace side, source permissions, and query provenance
  attached across composite Skills and truncated tool results.
- Distinguish runtime failure by execution state and authorship, and preserve
  provider reasoning and literal analysis content.
- Repair CLI command contracts, UTF-8 trace filenames, writable portable upload
  paths, and missing test-suite registration.

## [1.8.4] - 2026-08-27

### Fixed
- npm packages now declare the exact SmartPerfetto GitHub repository metadata
  required for Sigstore provenance validation during Trusted Publishing.

## [1.8.3] - 2026-08-27

### Added
- Codebase selections that expand after registration can now be explicitly
  authorized from the AI Assistant with a confirmation that shows the current
  include and exclude scope.

### Changed
- npm releases now use a hash-bound GitHub Actions Trusted Publishing workflow
  with isolated OIDC credentials and an immutable public-release recovery path.

### Fixed
- Source enumeration and on-demand search now distinguish valid empty results,
  partial traversal failures, and complete results across ripgrep, Git, and Node
  backends without treating normal symlinks, sparse entries, deleted files, or
  uninitialized submodules as permanent reindex failures.
- Indexed code lookup now reapplies the current source selection and session
  provider consent, while optional AOSP manifest failures degrade with visible
  diagnostics instead of blocking an otherwise valid preview.

## [1.8.2] - 2026-08-26

### Fixed
- Source enumeration now preserves `time_budget` when a bounded `.gitmodules`
  metadata read reaches its real wall-clock deadline, while unsafe or malformed
  submodule declarations continue to report `traversal_error`.

## [1.8.1] - 2026-08-26

### Added
- Code-aware analysis can preview and register bounded app, AOSP/OEM, and
  kernel source trees, search or read selected files without a prebuilt index,
  and build optional indexed generations with explicit coverage metadata.
- The AI Assistant now exposes codebase scope suggestions, language-consent
  changes, active and pending generation status, downgrade confirmation,
  maintenance warnings, audit details, and accessible operation feedback.

### Changed
- Trace-corpus verification now binds executable SQL to source-pinned
  provenance, realistic constructed evidence, and semantic result assertions
  instead of treating registration or row-only execution as correctness.
- Local source selection, provider disclosure, Git/ripgrep/Node discovery, and
  generation activation now share canonical policy and consent contracts across
  CLI, API, MCP, reports, and the committed Perfetto frontend.

### Fixed
- Codebase reindex, candidate replacement, expiry, cleanup, deletion, and
  provider-consent changes are fenced against stale generations and concurrent
  requests without deleting active or in-flight source chunks.
- Metadata reads, Git provenance, subprocess output, directory traversal, and
  local RAG persistence now have bounded cross-platform deadlines and capacity;
  Windows path casing, open flags, and Trace CLI expectations are portable.

## [1.8.0] - 2026-08-25

### Added
- The AI Assistant can open a dual-Trace workspace before any Trace is loaded,
  upload or replace baseline and comparison files independently, hand the pair
  into the main Viewer, and restore the pair and layout after page reload.
- Analysis receipts and reports now carry versioned trace-processor capability
  attribution, canonical trace summaries, deterministic evidence-relation
  checks, and shared selection evidence across comparison consumers.
- Offline golden evaluation and production shadow-routing foundations now record
  accuracy experiments and escalation recommendations without silently changing
  the public `fast`, `full`, or `auto` provider budget.

### Changed
- Live raw-Trace comparison now supports any two distinct workspace traces,
  stable baseline/comparison roles, explicit swapping, pane-local upload state,
  and persisted local/API-key workspaces while retaining OIDC page-local Trace
  isolation.
- The bundled Perfetto UI, trace processor, SQL documentation/indexes, and
  global trace sanity contracts are synchronized to Perfetto v58.2.

### Fixed
- Invalid DataEnvelope, pipeline-detection, capability-manifest, and evidence
  inputs now fail closed, while correlation evidence remains explicitly below
  causal claims.
- Dual-Trace browser diagnostics now tolerate bounded cold-backend readiness
  delays without hiding authentication failures, and stale pane uploads cannot
  overwrite a reset workspace lifecycle.

## [1.7.0] - 2026-08-21

### Added
- Qoder runtime integration now supports bring-your-own-key provider and model
  routing while preserving Provider Manager pinning and runtime boundaries.

### Changed
- The six maintained real-trace fixtures now carry explicit
  `AGPL-3.0-or-later` licensing, owner-approved publication consent, and
  completed privacy and sanitization reviews.

### Fixed
- DeepSeek reasoning-model tool continuations now retain the required
  `reasoning_content` across OpenAI-compatible multi-turn requests.
- Pi final correction now receives semantic final-result quality failures,
  including comparison-identity defects, before producing its terminal report.

## [1.6.0] - 2026-08-14

### Added
- Page-scoped OIDC analysis connections now preserve explicit Trace, provider,
  and session isolation across navigation and reload. Thanks to @cipherTing
  for the original contribution in #239.
- The Pi runtime now uses provider-explicit `pi-agent-core` and `pi-ai`
  integration with aligned dependencies and a dedicated runtime gate.
- Windows portable installs can select a fixed, writable `D:` drive for user
  data and conservatively migrate an existing default `C:` data directory
  without merging, overwriting, or deleting the source.

### Changed
- Claude-compatible and OpenAI runtimes now apply configurable full-request
  and provider-idle deadlines, bounded external tool projections, answer
  fallbacks, and retained continuation history.
- The setup, update, Windows, portable packaging, troubleshooting, and platform
  compatibility guides now use a shorter quick-start path with dedicated
  bilingual application-update guidance.
- Runtime and development dependencies were refreshed while preserving the
  committed frontend, Node.js 24, and provider-pinning contracts.

### Fixed
- Timed-out or history-limited analysis retains genuine partial conclusions,
  evidence, reports, snapshots, and provenance while still finalizing terminal
  `analysis_completed` and `end` events.
- Claude stream cleanup and OpenAI provider close no longer leave completed or
  partial sessions waiting indefinitely after a terminal result.
- Windows DPAPI portable smoke preserves PowerShell paths and the host provider
  profile, and frontend refresh tests now honor required local build tools.

## [1.5.0] - 2026-08-10

### Added
- The AI Assistant now supports evidence-aware conversation sessions with
  trace, Provider, runtime, source, and RAG context boundaries that are pinned
  and revalidated across turns.
- Analysis results can propose working timeline navigation, table opening, and
  session-scoped evidence collection actions. Non-table insights retain a
  bounded provenance snapshot, while table results retain their structured
  rows and columns.
- Windows portable installs now have a documented user-data layout, legacy
  migration path, runtime health checks, and target-native release evidence.

### Changed
- OpenAI Agents, Pi, and OpenCode runtimes share stricter plan-completion,
  final-report, claim-verification, and real DeepSeek regression contracts.
- Code-aware analysis can use GitNexus graph navigation while keeping private
  source queries out of persisted browser and backend projections.
- Provider/runtime changes and Trace attachment changes establish explicit new
  conversation identities instead of silently reusing stale model sessions.

### Fixed
- Timeline point/range actions now focus the intended timestamp or interval,
  table actions reveal the referenced result, and collected evidence survives
  reload without duplicate or legacy workspace shadow writes.
- Conversation handoff evidence is intersected with authoritative backend
  evidence, and previous private queries remain redacted from later model
  output and durable UI storage.
- Provider pinning, external-issue retries, public HTTP address validation,
  portable data migration, Mermaid fallback rendering, and bounded report
  continuation now fail closed at their documented boundaries.

## [1.4.0] - 2026-08-03

### Added
- Enterprise OIDC now provides an off-by-default discovery/login/callback
  flow, CSRF-protected backend sessions, and user-bound personal workspaces
  without trusting caller-supplied tenant or workspace identity.
- The committed Perfetto browser frontend now includes Trace Doctor, unified
  Stack Samples/flamegraphs, raw multi-trace open/merge, Video Frames, Pixel
  input/CUJ views, experimental Memscope/OOM views, and newer local WASM input
  and query capabilities.
- Completed analysis results can now run source-run-pinned, no-tool Agent
  triage for external feedback. It classifies reportability, ownership, and
  useful contribution type, collects missing user context, and creates a
  deidentified GitHub draft without submitting it.
- A dedicated Agent-Assisted Analysis Feedback Issue Form, public-artifact
  sanitizer, private/security fail-closed routing, and focused backend/UI tests
  document and enforce the new feedback boundary.
- An off-by-default Self-Evolution control plane now covers immutable run
  attribution, reversible public/private feedback projections, fixed
  validation/holdout paired replay, reviewable proposals, qualification gates,
  content-addressed overlays, upgrade reconciliation, and explicit rollback.
- The AI Assistant Evolution settings page and scoped admin API expose
  proposal diffs, progress, overlay generations, persistence diagnostics, and
  reconciliation without configuring an external L2 judge.

### Changed
- Browser timeline/plugin queries now have an explicit local WASM engine
  boundary, while AI, Skills, CLI, and report evidence continue to use the
  independently pinned native `trace_processor_shell`.
- New RunManifests persist a non-secret provider snapshot hash. Historical
  feedback triage must match the source run's provider/runtime snapshot or use
  explicit deterministic fallback; it never switches silently to the current
  provider.
- Analysis runtimes now consume run-pinned effective registry snapshots so a
  newly published overlay affects only new runs. Apply/revert requires an
  accepted and still-qualified proposal plus writable external user data, and
  remains fail-closed otherwise.
- Feedback is an append-only scoped fact stream with rebuildable effective
  projections. Private feedback stays in a separate local path and never enters
  curation or contribution bundles.

### Fixed
- Claude-compatible runtimes can preserve an evidence-referenced final report
  after an explicit stream interruption or maximum-turn termination. Generic
  execution, authentication, quota, permission, and configuration errors remain
  failed instead of being promoted to partial success.
- OIDC callback identity, personal-workspace ownership, and request-scoped
  authorization now stay aligned across login and subsequent API calls.
- Cross-platform startup-contract tests normalize Windows script paths without
  weakening the actual launcher contract.

## [1.3.0] - 2026-07-28

### Added
- Code-aware analysis can select authorized local source directories through a
  native folder picker, with bounded path validation, registry persistence, and
  matching API and bilingual documentation.
- Dual-trace workspaces can open large stored traces through isolated backend
  trace-processor RPC sessions instead of copying the complete trace into each
  browser pane.

### Changed
- Large-trace startup timeouts now scale with trace size, while processor leases
  protect active viewers and a runtime supervisor reclaims abandoned isolated
  processors.
- The maintained Perfetto fork now carries all SmartPerfetto UI work on its
  `main` branch, and the committed frontend prebuild matches that merged source.
- Maintainer guidance now includes the repository-scoped GitNexus exploration,
  impact-analysis, debugging, refactoring, and CLI workflows.

### Fixed
- Dual-trace reloads preserve stored trace identity, and the backend WebSocket
  proxy now handles browser capability subprotocols and loopback origin
  normalization correctly.
- GitHub release asset downloads use the supported API media type.

## [1.2.8] - 2026-07-28

### Fixed
- Windows cross-platform governance now builds and injects the same pinned Go
  health and process helper used by the exact-archive release gate.
- GitHub release download tests now inject a descriptor-level process runner,
  preserving the production no-shell `gh api` contract without relying on
  Windows command-shim resolution.

## [1.2.7] - 2026-07-28

### Fixed
- Portable readiness checks now use explicit IPv4 loopback semantics from the
  launcher through target-native release gates, preventing `localhost`
  resolution or proxy behavior from masking a healthy backend as a connection
  refusal.
- The Windows exact-archive gate now uses the repository-owned fixed Go HTTP
  probe and native Toolhelp32 process snapshots with bounded, fail-closed
  parsing instead of PowerShell, CIM, or WMI.
- Hosted lifecycle verification accepts legitimate native descendants while
  still proving product parentage, helper isolation, graceful shutdown, port
  release, and the absence of surviving launcher processes.

## [1.2.4] - 2026-07-27

### Added
- Portable release promotion now consumes target-native smoke summaries that
  bind the final archive name, byte size, SHA-256, source commit, health probes,
  lifecycle receipt, and port-release result.
- The application can surface GitHub update availability, and the maintained
  platform-compatibility reference now separates declared, packaged, executed,
  signed, and published support.

### Changed
- Portable launchers now own their complete backend/frontend process tree,
  coordinate graceful shutdown through a runtime control file, drain active
  HTTP and SSE responses, and record a shutdown receipt before releasing ports.
- Portable Node.js 24 runtimes are pinned by archive and executable-content
  digests. macOS deployment compatibility is derived from every bundled Mach-O
  file instead of a manually declared target.
- Public promotion now requires a clean release commit, exact-archive smoke on
  Windows, macOS, and Linux, and Developer ID signing, notarization, stapling,
  and Gatekeeper acceptance for the final macOS zip.

### Fixed
- Supersedes the broken v1.2.3 macOS portable asset: startup now preflights the
  bundled Node runtime, reports actionable backend/frontend log paths, and no
  longer masks an immediate runtime crash as a generic readiness timeout.
- macOS packaging signs every nested Mach-O inside-out while preserving only
  the required runtime identifiers and entitlements; release verification
  rejects incomplete signatures, missing notarization receipts, and mismatched
  final archive bytes.
- Portable archive inspection rejects traversal, absolute paths, links,
  duplicate normalized entries, and extraction-budget violations before
  launch.
- Loopback listeners and health checks consistently use `127.0.0.1`, and
  shutdown now accounts for upgraded sockets, trace processors, child
  descendants, interrupted startup, and forced-exit fallbacks.
- GPT-5.6 Chat Completions requests use the supported output-token limit field.

## [1.2.1] - 2026-07-18

### Fixed
- Docker releases now distribute AMD64 and ARM64 builds across native,
  platform-isolated runners before assembling and signing the final OCI
  manifest, preventing the bundled AIW Knowledge Pack from exhausting a shared
  runner's disk.

## [1.2.0] - 2026-07-18

### Added
- SmartPerfetto now ships a signed, versioned Android Internals Knowledge Pack
  containing the projected body content of every AIW article, including draft,
  review, finalized, and deprecated workflow states.
- The CLI, backend startup worker, runtime health, and report pipeline can
  inspect, update, and attribute the Pack through a TUF-verified stable channel
  while retaining the bundled snapshot as an offline fallback.
- AI analysis can retrieve bounded Android internals background excerpts with
  provenance, redaction, privacy projection, and explicit separation from
  current-trace SQL/Skill evidence.

### Changed
- npm, Docker, source, and three-platform portable packages now carry the
  locked compressed Pack, its aggregate audit, licenses, trusted root, and
  channel configuration as runtime assets.
- Knowledge Pack references are projected into reports and session snapshots
  without exposing excerpt bodies through logs or streaming metadata.

## [1.1.1] - 2026-07-17

### Fixed
- Docker builds normalize the OpenCode runtime link so the packaged provider
  entry remains usable across image layers.

## [1.1.0] - 2026-07-17

### Added
- Smart Profile can now compose user-authorized source repositories and
  external RAG knowledge independently or together, with pinned generations,
  consent modes, provenance, and fail-closed authorization.
- Provider-neutral run specifications align OpenAI Agents SDK, Pi Agent Core,
  OpenCode, and Claude-compatible runtimes across analysis, comparison,
  evidence verification, reports, snapshots, CLI output, and frontend chat.
- Evidence-first Android 17 rendering, camera, managed-heap, GPU-compute,
  kernel-wait, startup, and scrolling knowledge is backed by an expanded,
  deterministic real/constructed trace corpus.
- Cross-platform contracts cover Linux, macOS, Windows, Docker, the npm CLI,
  portable launchers, and the public Perfetto Agent Skill projection.

### Changed
- Smart scene selection, presentation, recovery, and prompt methodology are
  registry/template-driven, with final conclusions kept separate from
  evidence, reports, snapshots, and readable chat projections.
- The Perfetto UI uses unified analysis context and trace workspaces, with the
  committed frontend prebuild regenerated from the matching submodule commit.
- Trace listing, processor queues, report caching, source ingestion, RAG
  accounting, and registry reads now use bounded, cursor-based, lease-aware,
  or aggregate paths suitable for larger deployments.
- Public `/health` exposes only liveness and version; authenticated runtime and
  provider diagnostics are served by `/api/runtime-health`.
- The public Perfetto-Skills export now classifies all 101 Strategy/registry
  sources explicitly, exporting portable behavior while keeping product-only
  orchestration behind the SmartPerfetto boundary.

### Fixed
- Private source/RAG context now preserves tenant, workspace, user, consent,
  license, and provider-send boundaries through persistence, replay, SSE,
  reports, and snapshots without leaking intermediate model content.
- Provider endpoints enforce exact-origin allowlists, DNS/IP pinning, redirect
  revalidation, deadlines, and credential reconfirmation after origin changes.
- Cross-process trace-processor cleanup and port allocation no longer terminate
  another live instance or claim a port already held by the operating system.
- Chinese/English source and RAG controls, dual-trace language inheritance,
  narrow layouts, keyboard focus, and ARIA semantics remain consistent across
  partial-capability and error states.
- Machine-readable CLI commands preserve parseable stdout, while bootstrap,
  health, lifecycle, and cleanup diagnostics are routed to stderr.

## [1.0.21] - 2026-05-25

### Added
- Smart Analysis Mode now starts with a scene-inventory preview for mixed-action
  traces, then lets users deep-dive all scenes or only startup, scrolling,
  click, navigation, device-state, or ANR ranges.
- Smart scene reconstruction now carries eligibility, confidence, context,
  verification, and report ids into the main AI chat so the frontend can render
  scoped analysis buttons before spending deep-dive tokens.
- Smart selected-scope E2E coverage now verifies startup and scrolling
  conclusions against the direct single-scene analysis path.

### Changed
- Smart deep dives reuse the dedicated scene strategies and full analysis mode
  for the selected scope, keeping Smart output close to explicit startup or
  scrolling analysis.
- Smart job evidence is projected into bounded report payloads, with omitted
  rows kept as out-of-band scene-job artifacts.
- The committed Perfetto UI prebuild was refreshed from the updated AI
  Assistant plugin bundle.

### Fixed
- Smart scrolling conclusions now preserve corrected deep-dive root causes when
  batch reason codes are superseded by stronger evidence such as shader
  pipeline or `postAndWait` signals.

### Added
- Fast / Full / Auto three-tier analysis mode routing via `options.analysisMode`
  (env-configurable per-turn timeouts, classifier fast-path via keyword rules).
- Scene reconstruction pipeline with independent `sceneStoryService`
  (JobRunner concurrency=3, Haiku-summarized `SceneReport`).
- State Timeline V1: four swim-lane track overlays (device/input/app/system).
- Trace comparison prototype: three conditional MCP tools, orthogonal
  comparison mode.
- Perfetto stdlib integration: 22 critical-preload tables, `list_stdlib_modules`
  MCP tool, `lookup_knowledge` for on-demand background knowledge.
- Deep root-cause analysis skills: `blocking_chain_analysis`,
  `binder_root_cause`, `startup_slow_reasons`, `frame_blocking_calls`.
- Android version diff analysis (system-behavior vs app-adaptation root causes).
- Scrolling jank taxonomy: 21 reason codes, 2 new skills.
- Trace data completeness: capability registry + session-init probing.

### Changed
- agentv3 is now the primary runtime (Claude Agent SDK orchestrator, 20 MCP tools).
- Six shell scripts under `scripts/`; typecheck + test:core covered by `/health`
  dashboard.

### Fixed
- `claudeRuntime.ts` SDK `query()` close-handle convention to prevent zombie
  trace_processor_shell subprocesses.
- Verifier tightened around shallow root causes (critical-severity findings
  must include a quantitative claim and ≥ 2 causal chains).

## [0.1.0] - 2025-12-14

### Added
- Initial public repository structure.
- Perfetto fork submodule (`perfetto/`) with custom UI plugin
  `com.smartperfetto.AIAssistant`.
- Backend Express service with SSE streaming, in-memory session management,
  and trace_processor_shell integration.
- YAML skill system (`backend/skills/`) with L1–L4 layered results and
  `DataEnvelope` v2.0 contract.
- Scene classifier (12 scenes: scrolling / startup / anr / pipeline / memory /
  game / teaching / interaction / touch-tracking / overview / scroll-response /
  general) driven by strategy front-matter.
- Strategy + template system under `backend/strategies/` (`*.strategy.md`,
  `*.template.md`) with hot reload in dev mode.
- HTML report generation and CSV / JSON export.
- AGPL v3.0 licensing throughout.

[Unreleased]: https://github.com/Gracker/SmartPerfetto/compare/v1.24.0...HEAD
[1.24.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.23.0...v1.24.0
[1.23.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.22.0...v1.23.0
[1.22.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.21.1...v1.22.0
[1.21.1]: https://github.com/Gracker/SmartPerfetto/compare/v1.20.3...v1.21.1
[1.21.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.20.3...v1.21.0
[1.20.3]: https://github.com/Gracker/SmartPerfetto/compare/v1.20.1...v1.20.3
[1.20.2]: https://github.com/Gracker/SmartPerfetto/compare/v1.20.1...v1.20.2
[1.20.1]: https://github.com/Gracker/SmartPerfetto/compare/v1.20.0...v1.20.1
[1.20.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.19.1...v1.20.0
[1.19.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.18.1...v1.19.0
[1.14.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.13.0...v1.14.0
[1.13.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.12.1...v1.13.0
[1.12.1]: https://github.com/Gracker/SmartPerfetto/compare/v1.12.0...v1.12.1
[1.12.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.11.0...v1.12.0
[1.11.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.8.4...v1.9.0
[1.8.4]: https://github.com/Gracker/SmartPerfetto/compare/v1.8.3...v1.8.4
[1.8.3]: https://github.com/Gracker/SmartPerfetto/compare/v1.8.2...v1.8.3
[1.8.2]: https://github.com/Gracker/SmartPerfetto/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/Gracker/SmartPerfetto/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.2.8...v1.3.0
[1.2.8]: https://github.com/Gracker/SmartPerfetto/compare/v1.2.7...v1.2.8
[1.2.7]: https://github.com/Gracker/SmartPerfetto/compare/v1.2.4...v1.2.7
[1.2.4]: https://github.com/Gracker/SmartPerfetto/compare/v1.2.3...v1.2.4
[1.2.1]: https://github.com/Gracker/SmartPerfetto/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/Gracker/SmartPerfetto/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/Gracker/SmartPerfetto/compare/v1.0.39...v1.1.0
[1.0.21]: https://github.com/Gracker/SmartPerfetto/compare/v1.0.20...v1.0.21
[0.1.0]: https://github.com/Gracker/SmartPerfetto/releases/tag/v0.1.0
