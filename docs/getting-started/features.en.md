# Feature Overview

[English](features.en.md) | [中文](features.md)

<!-- i18n-headings: paired -->

This guide is for SmartPerfetto users. It explains what the product can do, where to trigger each feature, and what output to expect. For installation and configuration, see [Quick Start](quick-start.en.md) and [Configuration Guide](configuration.en.md).

## 1. AI Assistant Inside Perfetto UI

SmartPerfetto embeds an AI Assistant panel inside Perfetto UI. After loading a `.pftrace` or `.perfetto-trace`, you can ask natural-language questions such as:

```text
Analyze startup performance
Analyze scrolling jank
Analyze this ANR
Why is the main thread blocked in my selected range?
```

Entry points:

- Open the address your entry point prints (`./start.sh` and Docker default to `http://127.0.0.1:10000`).
- Load a trace.
- Open the SmartPerfetto AI Assistant panel.
- Start in `Chat` to describe a symptom and ask follow-up questions. Choose `Fast` to check a fact in fewer steps, `Full` to investigate a cause, or `Auto` to let the system choose the analysis budget.
- Ask a question.

Without a trace, open AI Conversation and type a question or edit one of the examples before sending. If restored history came from a trace-backed conversation, the page tells you whether your next question will use that recording.

The separate [Perfetto Chat experiment](configuration.en.md#perfetto-chat-experiment) is off by default and requires a trusted, single-user macOS arm64 source checkout. After attaching a recording, expand the query receipts to check names and native result row counts. Zero rows means the query found no matches. Check recording coverage before ruling out an event.

Output:

- The AI calls backend TraceProcessor, SQL, Skills, and scene strategies.
- The UI streams progress, SQL/Skill evidence, tables, and the final conclusion.
- Each round places its analysis process and steps above its final conclusion, keeping each round together.
- Conclusions should trace back to concrete time ranges, threads, slices, SQL rows, or Skill results.
- Server delivery details are collapsed by default; expand them for the full evidence and source references. Numbers come from Skill and SQL results rather than a per-sentence check; the server records native completion, dual-trace comparison identity and, with source selected, whether written source locations match source this run read. Warnings remain visible.
- The answer streams in as a draft while it is written. Once the run finishes, the final answer replaces the draft, with no review step after it; Stop cancels the run. Sessions with source or knowledge selected also show a draft, but only to you and only after the same redacting projection as the final answer; once any draft text needs redaction, the draft is withdrawn for the rest of the run and the projected answer appears when it is finished.
- While an analysis runs you can send more context to it (on by default; `SMARTPERFETTO_RUN_SUPPLEMENT=false` turns it off). The note enters the running agent's context; if it changes the goal or scope, the UI asks you to restart.

### Panel Layout And Shortcuts

- Drag the panel edge to adjust width or height; double-click to restore its default size. Focus the divider to use arrow keys, `Shift` for larger steps, `Home` / `End` for minimum / maximum, or `Enter` to reset.
- The header keeps Dual View, New Chat, History and Collapse within reach. `Tools and layout` contains result comparison, capture configuration, Scene Story, settings, right / bottom docking and floating-window controls.
- New Chat and the + button in History keep the previous chat. History lists local chats for this browser, workspace and trace, even when the analysis backend is offline. After you select a saved chat, your next question in Conversation mode starts with fresh model context. `/clear` clears the current chat.
- `Quick analysis` at the top right of the input provides tutorial, scene and performance shortcuts. Selection analysis and Critical path actions still appear directly when a selection is available.
- Click the collapsed AI rail to reopen it. Resizing, switching right / bottom docking and collapsing preserve the input draft. History, scene and trace pickers use drawers in narrow panels.
- Resize a floating window horizontally from either side, or in both dimensions from its bottom-right corner. The panel and Provider configuration follow Perfetto's current theme.

### Browser Trace Tools And Local WASM

The committed Perfetto frontend also includes trace exploration capabilities
that run directly in the browser:

- Trace Doctor diagnostics and a unified Stack Samples/flamegraph entry point.
- Raw multi-trace open/merge, Video Frames, and Pixel input-lifecycle and CUJ
  views.
- Experimental Memscope/OOM views, shown only when the trace contains the
  required data and the corresponding experimental capability is available.
- Local WASM parsing for zstd-compressed traces and `strace -ttt` input, plus
  Perfetto UI query flows that execute multiple SQL statements at once.

These capabilities belong to the local browser timeline and Perfetto plugins.
Raw multi-trace open/merge is separate from SmartPerfetto dual-trace AI
comparison, and new WASM capabilities do not automatically extend backend AI,
Skills, CLI, or HTML reports. Those surfaces use the packaged, pinned native
`trace_processor_shell`, built from the same upstream Perfetto revision as the
frontend (`scripts/trace-processor-pin.env`); a new browser view reaches AI
analysis only once a backend Skill, strategy, or tool uses it.

### Critical Path Wait Chain And Flamegraph

- **Critical-path analysis**: after you select a `thread_state` task on the
  timeline, a `Critical-path analysis` button appears next to the AI Assistant
  selection analysis control. It opens a drawer with the wakeup chain, anomaly
  assessment, related modules, next steps, and copyable verification SQL;
  "Continue in the conversation" hands the result to the chat.
- **Flamegraph**: the `火焰图` (flamegraph) tab in the AI Assistant view reads
  the current trace, checks for CPU call-stack samples, and shows self/total
  hotspots, hot paths, and categories.

Both AI summaries use the current Provider and require the `agent:run`
permission. When AI is disabled, permission or credentials are missing, or the
model call fails or times out, they return a rule-based fallback summary;
the analysis itself still returns. Results are not written to reports,
snapshots, or the conversation. See
[Critical Path And Flamegraph](critical-path-and-flamegraph.en.md).

### Smart Analysis Mode

Auto mode is designed for traces that contain a full test script, such as cold start, warm start, scrolling, taps, Back/Home, screen on/off, and another launch in one recording. It does not deep-dive every scene immediately. Instead, the main AI panel first returns a scene inventory:

- Lists detected startup, scrolling, inertial scrolling, click, navigation, device-state, ANR, and related scenes in timeline order.
- Marks which scenes are eligible for deep dives and which are only marker or context evidence.
- Shows scope buttons such as `All`, `Startup`, `Scrolling`, `Click`, `Navigation`, `Device`, and `ANR`.
- After the user chooses a scope, SmartPerfetto runs the matching startup, scrolling, or other deep-dive path with the same evidence and conclusion contract as the dedicated analysis mode.

## 2. Common Performance Scenarios

SmartPerfetto includes Android performance analysis scenarios for common trace investigations.

| Scenario | Example prompt | Typical output |
|---|---|---|
| Startup | `Analyze startup performance`, `Why is startup slow?` | Startup phase breakdown, main-thread blocking, key slices, duration metrics |
| Scrolling/animation/jank | `Analyze scrolling jank`, `Which content-loading tasks occupy the main thread during this window animation?` | Continuous main-thread work, tasks within/between frames, source clues, execution/wait time and frame outcomes |
| ANR | `Analyze this ANR` | Main-thread wait, Binder/lock/scheduler signals, likely root cause |
| Interaction latency | `Why did this tap respond slowly?` | Input-to-render path, main-thread and rendering-thread delay |
| Memory/CPU | `Check memory pressure`, `Why is CPU high?` | Process/thread stats, scheduling and resource evidence |
| Rendering pipeline | `Analyze this rendering path` | App, Framework, SurfaceFlinger, HWC/GPU evidence |

For animations with concurrent content loading, select the full animation interval and identify the app. Analysis includes work between doFrame callbacks, window boundaries and execution without slice annotations, then checks frame outcomes. Task evidence retains slice, thread and time locators. Missing scheduling, request or source evidence remains explicit; a task name alone does not prove initialization caused a missed frame.

Output:

- Use `fast` for lightweight facts.
- Use `full` or `auto` for startup, scrolling, ANR, and complex rendering root-cause analysis.
- When evidence is incomplete, SmartPerfetto should preserve uncertainty instead of presenting guesses as facts.

## 3. Selection-Aware Follow-Up

SmartPerfetto sends Perfetto area selections and track-event selections to AI Assistant. The frontend sends only event/track identity and time bounds; card display queries are not analysis evidence, and the backend re-queries names, thread/process identity, and anomaly status. Select a time range or event first, then ask:

```text
Only inspect my selected time range. Why did the UI thread slow down?
Is there a Binder or scheduling problem around this slice?
```

Entry points:

- Select a time range or event in the Perfetto timeline.
- Ask a question in AI Assistant.

Output:

- The AI focuses on the selected context first.
- Useful for reducing a large trace to one tap, one scroll, one frame, or one suspicious slice.
- Follow-up questions reuse the current session so you can narrow the root cause step by step.
- The `/anr` and `/jank` shortcuts use the backend evidence pipeline and do not fall back to local threshold guesses when AI is disabled by policy.

## 4. Evidence Tables, Skill Results, And Traceable Conclusions

SmartPerfetto output usually contains three evidence types:

- SQL results from `trace_processor_shell`.
- Skill results from built-in YAML analysis pipelines, often rendered as L1-L4 layers from overview to deep root cause.
- Agent conclusions based on SQL, Skills, strategies, and verifier checks.

Output:

- Turns dense timelines into readable causal chains.
- Key numbers should have sources, not only natural-language statements.
- Complex analyses should include optimization direction, validation ideas, and remaining uncertainty.

## 5. HTML Analysis Reports

After an AI analysis completes, the backend generates an HTML report.

Entry points:

- Complete an AI analysis in AI Assistant.
- Open the report link returned by the UI.
- The backend also exposes `/api/reports/:reportId`.

Output:

- Packages the question, evidence, conclusion, and suggestions into a readable report.
- Useful for team sharing, issues, and regression records.
- Metric tables retain literal values and declared units. Warning and critical observations have explicit labels; ordinary observations carry no green health marker. Units are never guessed from field names.
- Expand complete tables, nested values, additional captured columns, case matches, and the conversation timeline. Different captures sharing a title or reference are retained.
- `Save HTML Report` downloads the current page locally for offline reopening. Printing expands captured details and collapsed rows.
- Opening a historical report upgrades its layout and save controls. Units or data omitted when an old file was generated require report regeneration; they cannot be recovered from the page.

## 6. Live Trace Comparison

Live trace comparison lets the user choose any two traces from the current workspace for a baseline/comparison dual view, so the AI can query both traces in one conversation.

Entry points:

- Click `compare_arrows` in the AI Assistant header.
- With no current trace, click `Dual Trace` on the trace-free AI Assistant page to open two empty panes.
- `Open Dual View` immediately uses the current page trace as the initial baseline and opens an empty comparison pane; no separate history picker is required first.
- Both panes have a selector. Left/top is always the baseline and right/bottom is always the comparison; either selector can choose any trace in the current workspace.
- Empty panes expose `Upload trace`; occupied panes expose `Replace file`. Uploads use the workspace backend, select the returned `traceId`, and may run independently on both sides.
- History options lead with the trace filename. Upload time/file size are appended only when same-name records need disambiguation; internal ids are never the main label.
- The current page trace is only an initial default. It is not required to remain in the pair, so history A can be compared directly with history B. Choosing the trace already shown on the other side or clicking `Swap` atomically reverses baseline/comparison.
- You can switch horizontal/vertical layout, drag the splitter, maximize/minimize either side, or open either side in a new tab.
- The dual-view toolbar keeps an explicit `AI Assistant` button visible. It collapses or restores the conversation panel without closing or reloading either trace pane.
- Layout changes, maximize/minimize, and AI Panel hide/show do not reload dual-view iframes. Only explicit dual-view exit, current-trace unload, or workspace switch destroys them.
- The latest pair and layout are stored per workspace. Trace assets, completed analyses, snapshots, and reports use existing backend persistence; interrupted runs remain explicitly interrupted after restart.
- `Exit Dual View` releases the visual workspace while its two-trace AI context may remain; `Exit Comparison` clears the pair.
- Ask a comparison question, for example `Compare scrolling behavior between the baseline and comparison traces`, `Why is the left trace slower to start`, or `What frequency difference exists between the top and bottom traces`.

Output:

- The AI can access both baseline/comparison raw traces in one analysis.
- The AI Panel sends baseline/comparison, left/right, top/bottom, active side, dual-view open state, split ratio, and maximized/minimized state to the backend; compatibility fields remain `current/reference`.
- When the user says "left", "right", "top", "bottom", "baseline", or "comparison", the AI resolves that wording against the actual pane mapping; after dual-view exit, baseline/comparison wording still works.
- Useful for temporary two-trace comparison.
- This mode is live analysis, not cross-window or cross-user persistent result comparison.

See [Dual Trace Workspace Operation Model](../architecture/dual-trace-workspace.en.md) for the full interaction model.

## 7. Multi-Trace Analysis Result Comparison

Multi-trace analysis result comparison compares completed AI analysis results. It does not require the other Perfetto UI window to stay open.

Entry points:

- Complete at least two AI analyses and wait for `Ready result` or `Partial result` in the AI Assistant header.
- Shortcut: type `Compare with the other result`, or specify a result by the `Result ID` shown next to the result title, for example `Compare AR-1234abcd`.
- Click the `fact_check` icon to open analysis result comparison.
- Choose one `Baseline` and one or more `Candidate` results.
- Optional: `Share` a private result to make it workspace-visible.
- Optional: click the row-level `travel_explore` icon to view similar snapshot
  or case hints. These hints are `navigation_hint_only`.
- Click `Start comparison`.

Output:

- Standard metric matrix and deltas between baseline/candidates.
- Standardized metrics such as startup duration and FPS/Jank when available.
- 2 or more snapshots in one comparison.
- Similar historical result hints before starting a formal comparison, without
  treating similarity as diagnostic evidence.
- When there is exactly one clear other candidate, the AI can start the comparison from a natural-language request; when the target is ambiguous, it asks you to choose.
- Significant change count and an HTML comparison report.

See [Multi-Trace Analysis Result Comparison](multi-trace-result-comparison.en.md) for the full workflow.

## 8. Document Knowledge Bases And The Android Internals Wiki

Any folder of documents (`.md .markdown .mdx .txt .rst .adoc .html .htm`) can be
registered as a document knowledge base, including your device tag definitions,
trace passage notes, team documents and the public Android Internals Wiki's
`src/` folder. Knowledge bases are selected explicitly per turn;
the model searches them on demand with `search_knowledge` /
`read_knowledge_section` and cites them as `kb:path#Lstart-Lend`.

Entry points:

- The AI Assistant composer's context control → "Manage…" → "Document
  knowledge bases": preview, register, reindex, test search, delete.
- CLI: `smp knowledge preview/register/reindex/list/search/remove`, and
  `--knowledge-source-id` for an analysis.

Effects:

- A knowledge base is background only and never stands in for current-trace
  SQL/Skill evidence; statements based only on it are labelled.
- Reports, snapshots, and CLI artifacts record which knowledge references were
  delivered (`knowledge_use@1`) and whether each citation in the answer matches.
- "Knowledge use" below each Web answer shows retrieved passages and answer
  citations separately, including an explicit indication when none were cited.

See [Private Knowledge](private-knowledge.en.md) and
[Using The Android Internals Wiki As A Knowledge Base](android-internals-knowledge.en.md).

## 9. Code-Aware Local Source Analysis

Code-Aware Analysis lets users register local App, AOSP, kernel, or OEM SDK source trees with SmartPerfetto. Registration only creates a selectable source and never attaches it to a session automatically; each turn chooses `Locate only` (the model sees only `CodeRef` metadata) or `Send text` (the model may read redacted snippets inside the authorized scope on demand) in the composer's "Analysis context for this turn" popover. A live root supports bounded on-demand search/read without an index.

Entry points:

- `Codebases` tab in AI Assistant settings: preview and add (`Add without using` or `Add and use for analysis`), edit scope, `Allow source text` (review the server-reported include scope, exclude globs, and languages, then `Allow`) and revoke, accept/reject a limited index candidate, build the optional index, audit, and delete.
- The composer's "Analysis context for this turn" popover: choose the source mode, codebases, source depth, and knowledge bases per turn.
- CLI: `smp codebase list/preview/register/selection/consent/authorize-content/authorize-extensions/authorize-selection/pending/audit/delete/reindex/symbols`.
- In the CLI, pass `--codebase-id <id>` explicitly (defaults to `metadata_only`: the model sees only `CodeRef`s); `--code-aware provider_send` additionally needs source text granted first: `smp codebase authorize-content <id>` prints the disclosure and its token, and `--confirm <token>` grants it. Web "Add and use for analysis" grants source text once you confirm the disclosed scope.

Output:

- Maps call stacks, native frames, or kernel symbols to relative file paths, line ranges, and symbols.
- Selecting source only hands the authorized source tools to the model, which decides whether to search for the question; the source receipt records status from the calls the run actually made, and `not_needed` for a turn that may acquire no evidence.
- Trace/Skill/SQL proves occurrence and `CodeRef` explains mechanism; source locations written in the answer are matched against source this run read (results saved by earlier versions may show a `corroborated|compatible|ambiguous|unverified` binding strength).
- Web shows a safe source receipt, while HTML reports, CLI, snapshots, and APIs reuse the same provenance projection. Source text appears only as quotations an authorized analysis saved with its own results; no API returns indexed source text.
- If no codebase is configured for the session, the normal trace-only analysis path is unchanged.

See [Code-Aware Analysis](code-aware-analysis.en.md) for the full workflow.

## 10. Provider Management

SmartPerfetto supports UI-managed model providers and `.env` configuration.

Entry points:

- With no trace loaded, open **Settings → Providers** in the home page sidebar, or use **Providers** in AI Conversation.
- With a trace open, use **AI Assistant Settings → Providers** in the timeline.
- `backend/.env` or Docker root `.env`.
- Provider switcher near the AI input.

Output:

- On local source and supported portable builds, [use a ChatGPT subscription](configuration.en.md#use-a-chatgpt-plan-locally) to run OpenAI models without an API key.
- Supports Anthropic, Claude/Anthropic-compatible providers, and OpenAI/OpenAI-compatible providers.
- Analysis always runs on Pi Agent Core; existing providers and env migrate on read, and an unconvertible Qoder/OpenCode record needs an endpoint.
- The active Provider Manager profile takes priority over `.env`.
- The protected `/api/runtime-health` endpoint shows the current credential
  source for troubleshooting; public `/health` exposes only readiness and version.

See [Configuration Guide](configuration.en.md) for setup details.

## 11. Controlled Self-Evolution

Self-Evolution turns effective public feedback into reviewable proposals and
compares a baseline and candidate on fixed validation/holdout cases. It is off
by default and intended for authorized maintainers and administrators.

Entry points:

- Thumbs up/down after a normal analysis.
- **AI Assistant Settings -> Evolution** control plane.
- `/api/admin/self-evolution` admin API.

Output:

- Every analysis uses an immutable RunManifest to pin attribution and overlay
  generation.
- Private feedback stays in a private local path; only effective public
  feedback can enter explicit curation.
- A proposal needs fixed paired evaluation and human acceptance before explicit
  apply. Overlays can be reconciled and reverted and never commit, push, or call
  GitHub automatically.
- Missing external persistence, permissions, or a valid gate binding fails
  closed; the default state does not change normal analysis.

See [Self-Evolution Usage And Acceptance](self-evolution.en.md) for the complete
workflow and tests.

Authorized workspace curators can withdraw an individual learned pattern or reset prior workspace learning. Maintainers can prepare isolated fixtures and compare memory replay policies from a source checkout. See [memory governance](../architecture/memory-governance.en.md) and [memory comparison evaluation](../architecture/memory-evaluation.en.md).

## 12. Agent-Assisted GitHub Feedback

After an analysis, SmartPerfetto detects signals worth reporting or
contributing from that run's persisted receipt, evidence, and runtime
attribution. On user request, an independent Agent decides whether a public
report is appropriate, which surface owns it, what the user can contribute,
and what evidence is still missing.

- Works for current and historical completed messages without reading the
  current session's temporary result.
- Review pins the source run's provider/runtime snapshot; mismatch produces
  explicit fallback, never a silent model switch.
- Agent output must reference real signals, claims, evidence, and Skills and
  passes deterministic validation and redaction.
- Private/code-aware analysis disables public feedback; security reports use a
  private advisory.
- It creates a reviewable GitHub draft only and never submits or triggers
  Self-Evolution automatically.

See [Agent-Assisted GitHub Feedback](agent-assisted-feedback.en.md) for the
workflow, privacy boundary, and tests.

## 13. Automation, API, And CLI

SmartPerfetto also provides workspace APIs, a CLI, and MCP tools for automation.

Entry points:

- Workspace API: [API Reference](../reference/api.en.md) for batch traces,
  explicit snapshot promotion, the comparison bridge, and trace-config proposals.
- CLI: [CLI Reference](../reference/cli.en.md) for local sessions, batch,
  capture, and report automation.
- MCP/agent hosts: [MCP Tools Reference](../reference/mcp-tools.en.md) for
  request-scoped tools in compatible hosts.

Output:

- Integrate trace analysis into scripts, CI, batch jobs, or internal platforms.
- `smp batch skill` runs one deterministic Skill across a bounded local trace
  set and exports JSON/HTML. The workspace batch API also supports explicit
  snapshot promotion and a comparison bridge.
- `smp capture suggest/config` creates side-effect-free Android capture
  proposals. With a connected device, `smp capture android` records the trace;
  presets such as Camera declare the required evidence categories.
- Reuse the same Skills, strategies, reports, and evidence-backed output flow.

## 14. Runtime And Distribution Options

SmartPerfetto supports multiple runtime paths:

| Mode | Best for | Notes |
|---|---|---|
| Docker | Users and quick deployments | Uses committed prebuilt Perfetto UI; no local submodule build required |
| Portable packages | Users who do not want Docker | Windows, macOS, and Linux packages include Node runtime, backend, prebuilt UI, and trace_processor |
| Local source run | Developers and debugging | `./start.sh` starts backend and prebuilt UI |
| Dev mode | Perfetto UI plugin development | `./scripts/start-dev.sh` watches the `perfetto/` submodule frontend |

Runtime setup is in [Quick Start](quick-start.en.md). Packaging and release details are in [Portable Packaging](../reference/portable-packaging.en.md).
See [Platform Compatibility And Verification Boundaries](../reference/platform-compatibility.en.md)
for the distinction between host OS, actual target, static validation,
target-native smoke, and published acceptance. UI and CLI application-update
checks only report the version and matching action; they do not replace the
running directory. See [Application Updates](application-updates.en.md).

## Which Feature Should I Use?

| Goal | Recommended entry |
|---|---|
| Ask a quick fact about one trace | AI Assistant + `fast` |
| Deeply analyze startup, scrolling, or ANR | AI Assistant + `full` or `auto` |
| Inspect one selected time range or slice | Perfetto selection + AI Assistant |
| Produce a shareable conclusion | HTML report |
| Temporarily compare a reference trace in this conversation | `compare_arrows` live trace comparison |
| Compare completed results across windows or users | `fact_check` multi-trace result comparison |
| Retrieve Android Internals or team-document background | Register and select a document knowledge base |
| Map findings to local source files and line ranges | Code-Aware Analysis |
| Decide whether an analysis is worth reporting and what to contribute | “Ask the Agent whether to report this” below the result |
| Review and apply a qualified analysis improvement | Settings -> Evolution |
| Run one deterministic analysis across local traces | `smp batch skill` |
| Propose a config, then record from an Android device | `smp capture suggest/config/android` |
| Integrate with scripts or platforms | API / CLI / MCP tools |

## System evidence across scenes

Reusable Skills provide system evidence; scene strategies select critical tasks and dependency chains. Startup, scrolling, input response, blocking and other performance investigations share scoped timing and identity semantics, with relevant Binder, lock, IO, memory, GPU or display evidence. Missing topology does not become little-core placement, and unknown scheduling policy does not become RT. Root-cause details remain fully readable, while reports retain all investigation dimensions and evidence references.
