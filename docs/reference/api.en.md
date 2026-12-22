# API Reference

[English](api.en.md) | [中文](api.md)

The default backend address is `http://127.0.0.1:3000`. Set
`SMARTPERFETTO_BACKEND_PORT` to use a different backend port. The Web UI uses
the `/api/workspaces/:workspaceId/*` routes; the matching global paths
(`/api/agent/v1/*`, `/api/traces/*`, `/api/reports/*`, `/api/v1/providers/*`)
remain available for local and compatibility use, but every response carries
`Deprecation: true`, `Sunset: Wed, 30 Jun 2027 00:00:00 GMT`, and a
`Link: <...>; rel="successor-version"` naming the workspace route. If
`SMARTPERFETTO_API_KEY` is set, protected APIs require:

```http
Authorization: Bearer <token>
```

`SMARTPERFETTO_API_KEY` is the deployment-operator credential. Enterprise
users should use durable API keys with explicit roles and scopes.

## Unhandled Errors

Error contracts that an endpoint declares itself (for example
`{success: false, code, error}`) are unchanged. An exception no route handled,
which reaches the global fallback, returns only fixed content under every
`NODE_ENV`:

```json
{"success": false, "code": "unhandled_error", "error": "Internal Server Error", "requestId": "req-…"}
```

The HTTP status is the exception's own 4xx/5xx status, otherwise 500. `error`
is that status's standard name (such as `Bad Request` or `Payload Too Large`,
or `Request failed` for a status Node has no name for); it never contains the
exception message or a stack trace, and a malformed JSON body is not quoted
back. `requestId` is the request's id (see below) and equals the
`X-Request-Id` response header. The full message and stack go
only to the server log's `[UnhandledError]` line, correlated by `requestId`;
the raw request body a body-parse error carries is not logged. There is no
switch that echoes exception messages.

A request (preflight included) whose `Origin` is not in the `CORS_ORIGINS`
allow-list is not a server failure: it gets `403`
`{"success": false, "code": "cors_origin_rejected", "error": "This origin is not allowed to call the SmartPerfetto API", "requestId": "…"}`
without `Access-Control-Allow-Origin`, and the server logs one warning naming
the origin. Requests without an `Origin` (curl, server-to-server) are
unaffected.

## Request IDs

Each request gets exactly one request id when it reaches the backend. Every
response, including CORS rejections, body-parse failures, 404s and unhandled
errors, carries it in the `X-Request-Id` header, which CORS exposes to
browsers. The id is the first of the caller's `X-Request-Id`,
`X-Correlation-Id` and `X-Amzn-Trace-Id` headers that is non-empty after
sanitizing (only `A-Z a-z 0-9 . _ : -` are kept, at most 128 characters), else
a generated `req-<epoch ms>-<random hex>`. The same id is the authenticated
request context's id, the `requestId` that Agent endpoints return, the
analysis run's observability id, the Trace Processor proxy's WebSocket upgrade
id, and the id in server logs. A `requestId` field in the request body is not
read.

## Route-Level Failures

When an endpoint (including the SQL, Skill, Skill pack and batch trace
endpoints implemented under `backend/src/controllers/`) catches a downstream
failure itself (storage, filesystem, trace processor, secret store, export,
model call), it answers with the same shape:

```json
{"success": false, "code": "report_read_failed", "error": "Failed to get report", "requestId": "req-…"}
```

`code` is stable and names the failed operation (`report_export_failed`,
`provider_operation_failed`, `trace_processor_proxy_failed`, …); branch on it,
not on `error`. `error` is fixed text that never contains the exception
message, and `requestId` / `X-Request-Id` follow the rules above. The message
and stack go only to the server log line of that route, correlated by
`requestId`.

Errors SmartPerfetto writes for the caller keep their actionable text: the
same shape, with that text as `error`, the error's own HTTP status, and for a
few errors (Agent analyze options) structured `details`. In the backend they
are domain subclasses of `PublicRequestError`, and each route echoes only the
subclasses it lists; any other exception gets fixed text. A 5xx one (a system
directory picker that cannot open) still logs its cause. One that escapes to
the global error handler keeps its status there, with the handler's fixed
text. For example:

- Provider Manager input (`provider_invalid_request` 400, `provider_not_found`
  404) and an unreadable providers.json (`provider_store_unreadable` 409),
  trace list paging (`INVALID_TRACE_LIST_PAGE`), agent log level
  (`invalid_log_level`), Agent analyze options, RAG search input
  (`invalid_rag_search_input`), the directory picker (`DIRECTORY_*`), and
  enterprise workspace administration (`enterprise_admin_invalid_request` 400,
  `enterprise_admin_forbidden` 403, `enterprise_admin_not_found` 404,
  `enterprise_admin_conflict` 409).
- Conversations: `CONVERSATION_NOT_FOUND` 404, `CONVERSATION_QUERY_REQUIRED`
  400, a changed conversation context (`CONVERSATION_TRACE_CHANGED`,
  `CONVERSATION_PROVIDER_CHANGED`, `CONVERSATION_PROVIDER_SNAPSHOT_CHANGED`,
  `ANALYSIS_CONTEXT_CHANGED_RESTART_REQUIRED`, or the lowercase
  `analysis_context_changed_restart_required` when a source or knowledge grant
  no longer holds at recovery) 409, `RUN_ALREADY_ACTIVE` 409,
  `CANCELLATION_IN_PROGRESS` 409, and stopping a run that is no longer active
  `CONVERSATION_RUN_NOT_ACTIVE` 409. The error type decides the status; the
  message text is no longer matched.
- URL upload: `INVALID_TRACE_URL` 400, `TRACE_URL_TIMEOUT` 504,
  `TRACE_URL_REDIRECT_INVALID` 502.
- Knowledge curation (baselines, cases, memory promotion), enterprise API key
  creation, a refused OIDC login (`oidc_subject_tenant_conflict` 403), trace
  config proposals, feedback writes (input validation and a missing or contradictory target 400,
  supersede/idempotency conflicts 409), codebase and external knowledge source
  field validation (codebase management uses `CODEBASE_*` codes, including
  `CODEBASE_METADATA_INVALID` and `PENDING_GENERATION_ID_INVALID`), and batch
  trace requests (`error` may carry a field name, count or Skill type after
  `:`, e.g. `invalid_batch_trace_limit:trace_count:2>1`; a Skill colliding with
  a workspace Skill pack is 409).
- Skill packs: an invalid manifest, asset or pack Skill definition, or a pack
  that is not installable 400; an asset that changed
  since preview, an installed version whose content changed
  (`installed_pack_content_hash_mismatch`), or a collision with workspace Skills
  or fragments 409; an unknown pack 404. `error` is the reason code, possibly
  followed by the pack-relative path, field name or Skill id after `:`.
  Internal failures such as persistence get fixed text.

The services behind RAG administration throw machine reason codes as their
messages (`root_outside_allowlist`, `source_chunk_limit_exceeded:5000`). Only
the codes listed one by one as caller-actionable (source paths, knowledge
roots, the index lifecycle, consent and right-to-use acknowledgement;
`CALLER_FACING_RAG_REASONS` in `ragAdminRoutes.ts`) are returned as `code` and
`error`, without the detail after the first `:` (an id, path, size or excluded
item count), and the original message is logged at warn level; any unlisted
code, whatever its prefix (store corruption, staged chunk count mismatches,
subprocess failures), and messages that are not reason codes get fixed
text. Self-Evolution keeps its
`{success: false, error: <code>}` shape and returns the whole lowercase reason
code (only `a-z 0-9 _ : -`, possibly with an id after `:`); any other
exception is `self_evolution_request_failed`.

Failure records read later through other endpoints carry no exception text
either: a comparison run's `error` is `Comparison failed`; a tenant purge job
(`GET /api/tenant/purge/:jobId`) keeps only the purge-window and
missing-tombstone texts in `error` and adds `errorCode`
(`tenant_purge_window_open`, `tenant_tombstone_not_found`,
`tenant_purge_failed`); a failed report generation sets `reportError` to
`report generation failed`; and a trace that trace_processor_shell cannot load
after upload answers `trace_processor_shell could not load the trace`. A trace
upload `details` field is kept only for explanations we write (a rejected URL,
a file that is too large) and never carries exception text. In a batch trace
submitted through the API, a failed trace keeps only its reason code (else
`batch_trace_failed`, or `batch_skill_failed` when the Skill execution reports
the failure) in `error` and its diagnostic, while a local CLI batch
keeps the whole message; each skipped file's `reason` in a codebase reindex
result keeps only its reason code (else `source_file_unreadable`). In
enterprise mode an SSO session or API key lookup failure answers 401 with
fixed text. Records written before this change keep their stored text.

Analysis run failures follow one projection (`projectAnalysisFailure`) on
every surface the owner reads: the Agent analysis `error` SSE event, the
`error` of `/status` and of the analyze/run start response, and the
conversation `run_failed` event and stored run. A runtime or model provider
that fails (authentication, quota) returns a failed result whose own reason
reaches the owner through the result. A run that throws keeps the text only of
a failure SmartPerfetto wrote for the owner (authorization changed, provider
not found or unreadable, AI disabled, trace processor lease or memory
admission) or of a bare reason token (`analysis_history_parent_not_authorized`,
without any detail after `:`). Any other exception (SQLite, the filesystem)
answers `Analysis did not complete; the server logged the error (request ID:
<id>).` (Chinese by default), and the cause is logged under that id. A run
that uses private knowledge (source code, external knowledge sources) passes
that text through its own output guard, which suppresses it once its session
was revoked, and logs only the error class.

## OIDC Authentication

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/auth/oidc/login` | Create signed state, nonce, and PKCE values, then redirect to the OIDC provider |
| `GET` | `/api/auth/oidc/callback` | Validate the callback, establish the HttpOnly session cookie, and redirect to the frontend |
| `GET` | `/api/auth/session` | Return login state, read-only user/tenant/workspace, roles/scopes, expiry, and the CSRF token |
| `POST` | `/api/auth/onboarding/workspace` | Select an allowed workspace during OIDC onboarding; requires cookie mutation protection |
| `POST` | `/api/auth/logout` | Validate CSRF for the cookie session, revoke it, and clear the cookie |
| `GET` | `/api/auth/api-keys` | List API keys in the current tenant/workspace scope; requires API-key read permission |
| `POST` | `/api/auth/api-keys` | Create a scoped API key; the plaintext token is returned only in the creation response |
| `POST` | `/api/auth/api-keys/:id/revoke` | Revoke an API key |
| `DELETE` | `/api/auth/api-keys/:id` | Compatibility route for revoking an API key |

The OIDC session is the sole identity authority. Browser requests must use
`credentials: include`, and mutations also require `X-CSRF-Token`. Browser
tenant/workspace headers cannot override the session binding. Built-in personal
workspace mode has no workspace switch, and equal display names across users
do not share internal workspace IDs or data.

## Health

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Public minimal liveness status and version |
| `GET` | `/api/runtime-health` | Authenticated `runtime:manage` diagnostics for runtime, model, and AI policy |
| `GET` | `/api/debug` | Authenticated `runtime:manage` development diagnostics and legacy API snapshot |

`/api/runtime-health` returns top-level `aiPolicy` and mirrors `aiEnabled` plus
`disabledReason` under `aiEngine` so the frontend and CLI can decide whether
model-backed analysis is allowed. When `aiPolicy.aiEnabled=false`, trace
upload/read, SQL, reports, Provider configuration/switching, and deterministic
Skills remain available; model analysis, resume, scene reconstruction start,
and Provider tests return `403`:

```json
{
  "success": false,
  "code": "AI_DISABLED",
  "retryable": false,
  "feature": "agent_analyze",
  "aiPolicy": {
    "schemaVersion": 1,
    "aiEnabled": false,
    "source": "env"
  }
}
```

## Application Updates

Base path: `/api/application-update`. Both endpoints require authentication and
`runtime:manage`; application update state is independent from AI
runtime/provider health.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/status` | Return cached status; an expired cache starts a non-blocking background check |
| `POST` | `/check` | Explicit check; requests within 30 seconds reuse cache and concurrent checks are coalesced |

The v1 response includes the current distribution, channel, version, commit,
target, and signing mode, plus the candidate release, source, check time,
stale/LKG state, and a backend-authored distribution-specific upgrade action.
The service calls only fixed HTTPS endpoints for SmartPerfetto on GitHub, the
npm registry, or Docker Hub; clients cannot supply a URL. With
`SMARTPERFETTO_UPDATE_CHECK=off`, it returns `disabled` without network access.

## Trace Management

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/traces/health` | Trace service health |
| `POST` | `/api/traces/upload` | Upload a trace file with field name `file` |
| `POST` | `/api/traces/upload-url` | Fetch a trace server-side from an HTTP(S) URL after public-network URL validation |
| `GET` | `/api/traces` | List known traces |
| `GET` | `/api/traces/stats` | Trace statistics |
| `POST` | `/api/traces/cleanup` | Cleanup trace data |
| `POST` | `/api/traces/register-rpc` | Register an external trace_processor RPC endpoint |
| `GET` | `/api/traces/:id` | Trace metadata |
| `DELETE` | `/api/traces/:id` | Delete a trace |
| `GET` | `/api/traces/:id/file` | Download a trace file |
| `POST` | `/api/traces/:id/viewer` | Create an isolated trace-processor viewer lease for the current page |
| `GET` | `/api/traces/leases/:leaseId/connection` | Read the safe connection state for a lease held by the current page |

Upload example:

```bash
curl -F "file=@trace.pftrace" \
  http://127.0.0.1:3000/api/workspaces/default-workspace/traces/upload
```

Every `/api/traces/*` path in the table has the same child path under
`/api/workspaces/:workspaceId/traces/*`.

The list returns the newest 100 records by default. Use `limit=1..200` and the
opaque `nextCursor` from the previous response:

```http
GET /api/traces?limit=100&cursor=<nextCursor>
```

Clients must not parse or synthesize cursors. In `/api/traces/stats`,
`traces.metadataCount` is the total visible persisted trace count for the
workspace, while `traces.count` is the number active in the current process.

Trace records in responses (upload, failed upload, list, detail, viewer) carry
no server filesystem path (`path`, `filePath`); a client addresses a trace by
its `id`.

## Workspace-scoped APIs

New integrations should prefer workspace-scoped paths. When enterprise or
multiple workspaces are not enabled, the legacy global paths remain available
for local and compatibility flows.

| Base path | Purpose |
|---|---|
| `/api/workspaces/:workspaceId/traces` | Workspace-scoped trace upload, list, delete, and download |
| `/api/workspaces/:workspaceId/reports` | Workspace-scoped report read, export, and delete |
| `/api/workspaces/:workspaceId/agent` | Workspace-scoped agent analysis, SSE, turns, and feedback |
| `/api/workspaces/:workspaceId/providers` | Workspace-scoped Provider Manager profiles |
| `/api/workspaces/:workspaceId/analysis-results` | Analysis-result snapshot list, read, and update |
| `/api/workspaces/:workspaceId/windows` | Frontend window heartbeat and active-window state; a window is identified by (user, windowId), and other users' windows are listed only as pointers to analysis results you can read |
| `/api/workspaces/:workspaceId/comparisons` | Multi-result comparison create, read, stream, and export |
| `/api/workspaces/:workspaceId/trace-config` | Side-effect-free trace config proposals |
| `/api/workspaces/:workspaceId/skill-packs` | Local-directory Skill Pack preview, install, enable/disable, and remove |
| `/api/workspaces/:workspaceId/batch-traces` | Deterministic Skill batch over workspace trace sets, report export, snapshot promotion, and comparison bridge |
| `/api/workspaces/:workspaceId/critical-path` | Critical-path wait-chain analysis of a selected `thread_state`; see [Critical-Path Wait Chain](#critical-path-wait-chain) below |

## Skill Pack API

Base path: `/api/workspaces/:workspaceId/skill-packs`

All endpoints require `runtime:manage`. The first release accepts only a local
directory selected by an admin. Remote URLs, auto-sync, and archive unpacking
are not supported. Install reruns preview, then copies only manifest-declared
Skill YAML, SQL fragments, and docs into
`backendDataPath('skill-packs', tenantId, workspaceId, packId, version)`.

| Method | Path | Description |
|---|---|---|
| `GET` | `/` | List installed Skill Packs for the current workspace |
| `POST` | `/preview` | Validate a local directory and return manifest, Skill IDs, fragments, docs, and errors without writing managed storage |
| `POST` | `/install` | Rerun preview, copy declared assets, and write `skill_registry_entries` metadata |
| `PATCH` | `/:packId` | Send `{ "enabled": true | false }` to enable or disable an installed pack |
| `DELETE` | `/:packId` | Disable the pack and remove only its managed copy; built-in Skills are untouched |

```bash
curl -X POST http://127.0.0.1:3000/api/workspaces/default-workspace/skill-packs/preview \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{ "sourcePath": "/absolute/path/to/local-skill-pack" }'
```

Each `smartperfetto-skill-pack.json` asset must declare `kind`, `path`,
`sha256`, and `sizeBytes`. Allowed roots are `atomic/`, `composite/`, `deep/`,
`system/`, `comparison/`, `modules/`, `pipelines/`, `fragments/`, and `docs/`.
`strategies/`, `vendors/`, `custom/`, hidden files, symlinks, and executable
extensions are rejected. Skill IDs and SQL fragment keys cannot override
built-in content.

## Batch Trace API

Base path: `/api/workspaces/:workspaceId/batch-traces`

The first release executes a deterministic YAML Skill batch synchronously within
the request. Inputs must be existing `traceId` values in the current workspace;
uploading trace sets still goes through the workspace trace upload API. This API
does not call an LLM, execute raw batch SQL, create remote workers, provide a
browser UI, or automatically write analysis-result snapshots. Results enter
comparison only after explicit promotion.

Synchronous HTTP create accepts at most 20 traces by default, configurable with
`SMARTPERFETTO_BATCH_TRACE_API_SYNC_MAX_TRACES`. A process can run at most 2
HTTP batch creates at once by default, configurable with
`SMARTPERFETTO_BATCH_TRACE_API_MAX_IN_FLIGHT_RUNS`; excess requests return
`429` with `batch_trace_api_busy`. Offline CLI batch trace count remains governed
by `SMARTPERFETTO_BATCH_TRACE_MAX_TRACES`.

| Method | Path | Permission | Purpose |
|---|---|---|---|
| `POST` | `/` | `agent:run` | Create a batch run with `{ skillId, traceIds, params?, maxConcurrency? }` |
| `GET` | `/` | `report:read` | List batch runs for the current workspace |
| `GET` | `/:runId` | `report:read` | Read one batch run |
| `GET` | `/:runId/report/export` | `report:read` | Export an HTML batch report |
| `POST` | `/:runId/promote-snapshots` | `analysis_result:create` | Promote selected completed per-trace results into analysis-result snapshots |
| `POST` | `/:runId/comparisons` | `comparison:create` | Promote snapshots when needed, then create a normal analysis-result comparison |

Create example:

```bash
curl -X POST http://127.0.0.1:3000/api/workspaces/default-workspace/batch-traces \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{
    "skillId": "startup_analysis",
    "traceIds": ["trace-a", "trace-b"],
    "params": { "package": "com.example" },
    "maxConcurrency": 2
  }'
```

The response is `{ "success": true, "run": BatchTraceRunV1 }`. `run.perTrace`
preserves per-trace completion/failure state, diagnostics, metrics, and evidence
envelope IDs. `run.aggregate` preserves statistics, outlier ordinals, missing
metric limitations, and failed-trace limitations. Standard startup / scrolling
metrics are mapped to comparison metric keys; unmapped numeric values remain
batch-local metrics.

Promotion selects all completed traces by default, or accepts
`{ "ordinals": [0, 2] }`. Failed or unsupported per-trace results are never
promoted. The comparison bridge accepts
`{ "ordinals": [0, 1], "baselineSnapshotId": "...", "metricKeys": ["startup.total_ms"] }`;
when `ordinals` is omitted it uses all completed results. The comparison is
stored through the normal `/api/workspaces/:workspaceId/comparisons` product
path, not a private batch-only comparison format.

## Trace Config Proposal API

Base path: `/api/workspaces/:workspaceId/trace-config`

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/proposals` | Generate a deterministic Android trace config proposal from natural language |

The endpoint requires `trace:write`, but it does not call an LLM, ADB, or
tracebox, and it does not record the device. `proposal.config.textproto` is
rendered by the same renderer used by `smp capture config`.

```bash
curl -X POST http://127.0.0.1:3000/api/workspaces/default-workspace/trace-config/proposals \
  -H "Content-Type: application/json" \
  -d '{
    "request": "debug startup first frame jank",
    "app": "com.example.app",
    "durationSeconds": 10,
    "categories": ["dalvikviktime"]
  }'
```

Example response:

```json
{
  "success": true,
  "proposal": {
    "schemaVersion": 1,
    "source": "deterministic",
    "target": "android",
    "preset": "startup",
    "confidence": "high",
    "command": {
      "config": ["smp", "capture", "config", "--preset", "startup"],
      "capture": ["smp", "capture", "android", "--preset", "startup"]
    }
  }
}
```

## Agent v1 Main Path

Base path: `/api/agent/v1`

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/analyze` | Start analysis |
| `POST` | `/conversation` | Start or continue a lightweight conversation with optional trace and authorized source context |
| `GET` | `/work` | Page through the current owner's attention items or recent work |
| `GET` | `/conversation/:sessionId` | Read conversation state and the latest 200 history messages |
| `GET` | `/conversation/:sessionId/status` | Read run and pending-context metadata without interrupting analysis |
| `POST` | `/conversation/:sessionId/context` | Queue supplemental input for the next user turn |
| `GET` | `/conversation/:sessionId/stream` | Conversation SSE by `runId`, with `Last-Event-ID` replay |
| `POST` | `/conversation/:sessionId/cancel` | Cancel the exact conversation run |
| `GET` | `/conversation/:sessionId/full-handoff` | Read a recommended full-analysis handoff |
| `POST` | `/sessions/:sessionId/runs` | Start a new run in an existing session |
| `POST` | `/sessions/:sessionId/runs/:runId/supplements` | Add a user supplement to a running run (off with `SMARTPERFETTO_RUN_SUPPLEMENT=false`) |
| `GET` | `/:sessionId/stream` | Subscribe to SSE |
| `GET` | `/runs/:runId/stream` | Subscribe to SSE by run id |
| `GET` | `/:sessionId/status` | Poll status |
| `GET` | `/:sessionId/turns` | Get multi-turn history |
| `GET` | `/:sessionId/turns/:turnId` | Get a single turn |
| `POST` | `/resume` | Resume an existing session |
| `POST` | `/:sessionId/respond` | Continue an awaiting-user session |
| `POST` | `/sessions/:sessionId/respond` | Session-scoped alias for `respond` |
| `POST` | `/:sessionId/cancel` | Cancel the exact `runId` |
| `POST` | `/:sessionId/summarize` | Summarize returned evidence for the exact live `runId` |
| `POST` | `/:sessionId/interaction` | Record UI interaction |
| `GET` | `/:sessionId/focus` | Query focus state |
| `GET` | `/:sessionId/report` | Fetch generated report |
| `DELETE` | `/:sessionId` | Delete a session |
| `POST` | `/:sessionId/feedback` | Submit feedback into the self-improving path |
| `POST` | `/:sessionId/external-issue/opportunity` | Detect external-feedback signals from an exact persisted run |
| `POST` | `/:sessionId/external-issue/review` | Run source-pinned, no-tool Agent triage or return a safe fallback with a short-lived server attestation |
| `POST` | `/:sessionId/external-issue/draft` | Revalidate the provider pin, server review attestation, user answers, and sensitive-data confirmation, then create an unsubmitted GitHub draft |
| `POST` | `/scene-detect-quick` | Quick scene detection |
| `POST` | `/teaching/pipeline` | Rendering pipeline teaching |
| `GET` | `/sessions` | Session catalog |
| `GET` | `/logs` | List agent session logs |
| `GET` | `/logs/:sessionId` | Read one session's logs, filtered by `level`, `component`, `search`, `limit` |
| `GET` | `/logs/:sessionId/errors` | Read only that session's error logs |
| `GET` | `/logs/metrics/summary` | Aggregate session metrics over the last `days` (default 7) |
| `POST` | `/logs/cleanup` | Delete log files older than `maxAgeDays` (default 7) |
| `GET` / `PUT` | `/admin/log-level` | Read or set the process log level; `PUT {level: null}` restores the `LOG_LEVEL` default |

The workspace-scoped agent base is `/api/workspaces/:workspaceId/agent`, with
the same child paths as the table above. `/api/agent/v1` still exists; its
responses carry the `Deprecation` / `Sunset` / `Link` headers described above
and are counted by legacy telemetry.

`/logs*` is gated by `FEATURE_AGENT_LOGS_API` (on by default) and answers 503
`FEATURE_DISABLED` when it is off; only callers with the `org_admin` role or the
`*` scope can read it, everyone else gets 404. Reading and setting `/admin/log-level`
require the `runtime:manage` permission (the level is process-wide); without
it the route answers 403.

### Run Supplements

`POST /api/agent/v1/sessions/:sessionId/runs/:runId/supplements` adds a user note to an analysis in progress. It reaches the running agent without a restart, extra turns or a deadline change. On by default; with `SMARTPERFETTO_RUN_SUPPLEMENT=false` it always returns `409 RUN_SUPPLEMENT_UNSUPPORTED`. The run start response carries `runSupplement: {"supported": true}` when available.

The body is exactly `{"idempotencyKey": string, "text": string}`; `idempotencyKey` matches `[a-zA-Z0-9_.:-]{1,128}`, `text` is capped at 4 KiB and a run accepts at most 6 supplements. A retry with the same `idempotencyKey` replays the original receipt. Success is `202 {"receipt": {"id", "runId", "sequence", "state", "reason?", "disposition?"}}`:

- `state`: `classifying` -> `queued` -> `delivered` (entered the agent's context, which does not claim the provider received it), or `restart_required`, `rejected`, `not_applied`.
- `restart_required` means the supplement would change scope, evidence access, trace, provider or authorization and cannot apply in place; the user confirms a restart.
- `rejected` reasons are `classification_unavailable` and `policy`; `not_applied` reasons are `window_closed`, `turn_budget`, `run_stopped`, `run_failed`. In both cases the run is unaffected and the text should go back to the user.

Error codes, never retried automatically: `400 RUN_SUPPLEMENT_INVALID_BODY`, `413 RUN_SUPPLEMENT_TOO_LARGE`, `404 RUN_NOT_FOUND`, `409 RUN_SUPPLEMENT_UNSUPPORTED`, `409 RUN_NOT_ACTIVE`, `409 CANCELLATION_IN_PROGRESS`, `409 RUN_SUPPLEMENT_WINDOW_CLOSED`, `409 RUN_SUPPLEMENT_CAPACITY_EXCEEDED`, `409 RUN_SUPPLEMENT_IDEMPOTENCY_CONFLICT`. State changes are published as the SSE event `run_supplement`, which carries ids and enums only, never the text or its hash.

### Lightweight Conversation

The `/conversation` endpoints require `agent:run` and revalidate tenant,
workspace, and user ownership on every request. `POST /conversation` returns a
`sessionId` and exact `runId`. A new turn in the same session stops the older
run before reserving the new run and waits for its terminal commit. Without `traceId`, the runtime exposes no
trace tools. Codebase and knowledge-source selections still use the same
permission, registered-root, rights, and provider-send authorization as
`/analyze`. Private queries, tool bodies, and errors are projected before SSE
replay or durable persistence.

`GET /work` accepts `filter=needs_input|recent`, `limit` (default 20, maximum
50), and an opaque `cursor`. It reads only the current tenant/workspace/owner's
work, selects each session's latest candidate group, then filters and pages.
It never restores a runtime, invokes a model, or extends a session's lifetime.
Responses contain lifecycle, time, and authorized artifact locators, without
questions, source IDs, paths, or authorization fingerprints.

When run timestamps tie within a session, only a matching live-run or Conversation
recovery pointer resolves the latest run. Missing or conflicting evidence returns
`metadataReason: latest_run_ambiguous` and `phase: unknown`, without a definite
run or artifact. The attention filter retains unknown groups with potential
pending work. `nextCursor` follows scanned groups, so an empty display page may
still have a next page.

`hasResult` is separate from execution phase. An unexpired snapshot/report matching
the owner/session/run remains available even when live result metadata is incomplete;
a report also requires an existing file. Opening details does not stop the active
run. Explicit continuation reauthorizes and binds the selected conversation, retaining
its attached trace on the next send. Ordinary analysis opens an exact-run snapshot
when available; fallback content is labeled session history, not the selected run's
result.

`GET /conversation/:sessionId/status` returns `work` and `context` metadata.
It does not restore a runtime, load full history, execute Trace SQL, call a
model, or extend session liveness. `work.phase` distinguishes analysis,
waiting for input, an available result, a finished run without an available
result, and interruption (`reviewing` is a legacy value the current backend no
longer reports). `hasResult` remains separate from execution status.
Tool activity and capture-registration counts are diagnostic, not proof of
verification; unobserved counts are not filled with zero. Without an in-process
session, the pending queue is `availability: unavailable`, not already consumed.

`POST /conversation/:sessionId/context` accepts `expectedQueueEpoch`,
`expectedRunId`, `idempotencyKey`, and `text`. Read the queue epoch and current or
latest run from status first. An identical request with the same key returns
its original receipt; different input with that key returns 409. Stale epochs,
changed runs, and invalid authorization cannot admit new notes. The queue holds
at most eight pending notes totaling 16 KiB in the current backend process only.

An `accepted` receipt means queued, with `appliesTo: next_user_turn` and
`durability: process_memory`. The current run continues; queuing a note never
starts another turn automatically. On successful admission of the next user
question, the notes and original question form one frozen request shared by
intent classification, analysis, finalization, and authorized history.
The start receipt's `context.consumedContextIds` identifies the notes used in
that turn. Failed admission retains pending input; an execution failure after
admission does not replay it automatically. Notes must be submitted again after
a backend restart or session cleanup. Status reads never return their text.

`GET /conversation/:sessionId` returns `status`, `traceContext`, the latest 200
`history` messages (older ones counted in `historyOmittedMessages`, those hidden
because their source authorization is unavailable in
`historyUnavailableMessages`), `recoveryStatus`, the in-progress run's
`activeRunId`, and, when the latest turn's sources are readable,
`pendingQuestion`, `recommendedFullAnalysis`, and `fullHandoff`. Source-derived
messages pass the owner credential filter before they are returned.
The authorized detail also returns `sourceSelection` (mode, codebase IDs, and
knowledge-source IDs). The client compares it with the current selection in
memory to restore noninterrupting controls. It is absent from status/catalog
responses and browser locators and never changes the user's source settings.

The answer arrives with `run_completed`; the current backend sends no
`provisional_answer` and no review progress, and there is no review-only stop.
A cancel settles the run before it answers and returns the settled outcome kind
(`status: "answered"`, …, or `"cancelled"`); a cancel that wins stores nothing but
the cancelled marker. Each run has one terminal write: the descriptor and its
turn commit in one SQLite transaction that refuses a turn already terminal.
Turns saved by earlier versions may carry
`terminationReason: "review_not_finished"`; history readers and the preview
present such a turn as incomplete. Clients may keep handling
`provisional_answer` and `status: "review_stop_requested"` for legacy servers.

When the runtime declares the `draftAnswerStreaming` capability (currently
Pi Agent Core), the answer the model is writing before finalization streams
live as `runtime_update`: `update.type` is `answer_token` (`content` is
`{token, runId, attempt}`, sidecar-free, owner-projected, coalesced at about
200 ms / 256 characters) or `answer_segment_reset` (`{runId, attempt}`, which
revokes the draft shown so far, for example because the model then called a
tool, continued or retried). The draft is display-only: clients drop events of
an older `attempt`, `run_completed` replaces it on the
same message, and a stop turns it into the cancelled notice. It never enters the
replay buffer, history or any persistence, so a reconnect does not replay it.
Other runtimes send no draft. The loading label comes only from `progress`
runtime updates.

`run_completed` means the run has ended and its answer is ready for immediate
display; the stream closes after it. It carries the `outcome`. A failed run
ends with `run_failed`.
Reconnecting clients can send `Last-Event-ID` or the `lastEventId` query parameter; replay uses
monotonic event ids for deduplication. `full-handoff` succeeds only after a
`recommend_full` outcome; otherwise it returns
`409 FULL_ANALYSIS_NOT_RECOMMENDED`.

### Agent-Assisted External Issue

All three M10 POST routes require `agent:run`, and the session owner must match
the request context. Public requests pin one completed run:

```json
{
  "runId": "run-id",
  "runManifestId": "manifest-id",
  "resultSnapshotId": "optional-snapshot-id"
}
```

`opportunity` returns `external_issue_opportunity@1` with deterministic
signals. `review` runs only after explicit user action and returns
`external_issue_review@1`; Agent output may reference only claim, finding,
evidence, and Skill ids present in those signals. A source-provider snapshot
mismatch or unsupported runtime returns `source=deterministic_fallback`, whose
candidates can request verification but cannot claim an Agent recommended a
report.

`draft` additionally requires the full prior review, `candidateId`, at most two
`answers`, and `sensitiveDataReviewed=true`. It returns
`external_issue_draft@1`, `notSubmitted=true`, and an HTTPS browser URL. It
accepts no GitHub token and makes no GitHub API call.
`securitySensitive=true` returns `PRIVATE_SECURITY_ADVISORY_REQUIRED`.
Private/code-aware sources fail closed. See
[Agent-Assisted GitHub Feedback](../getting-started/agent-assisted-feedback.en.md)
for the user and privacy contract.

Start analysis:

```bash
curl -X POST http://127.0.0.1:3000/api/agent/v1/analyze \
  -H "Content-Type: application/json" \
  -d '{
    "traceId": "trace-id",
    "query": "Analyze scrolling jank",
    "options": {
      "analysisMode": "auto"
    }
  }'
```

The response returns `sessionId`. Then subscribe:

```bash
curl -N http://127.0.0.1:3000/api/agent/v1/<sessionId>/stream
```

Cancellation must include the exact `runId` returned by `/analyze`. A missing,
unknown, or no-longer-active run cannot trigger a session-level runtime abort:

```bash
curl -X POST http://127.0.0.1:3000/api/agent/v1/<sessionId>/cancel \
  -H "Content-Type: application/json" \
  -d '{"runId":"<runId>"}'
```

`POST /:sessionId/summarize` uses the same `{runId}` body and requires `agent:run` plus session access. Accepted requests return `{success:true,sessionId,runId,outcome:"accepted"}`; this is an acknowledgement, not a terminal result. Missing IDs return 400, unknown runs 404, and inactive/closing/unsupported runs 409. Keep consuming SSE until the matching terminal event. The runtime closes new acquisition, waits for current work to settle, and uses its reserved tool-free call; completion stays `incomplete/user_requested`. The existing cancellation endpoint retains its full-stop behavior.

The cancellation terminal may return before the runtime has fully settled. A
new run in the same session receives `409 CANCELLATION_IN_PROGRESS` until the
cancelled runtime exits, preventing old-run cleanup or continuity state from
affecting the replacement run.

Right after finalization, before report and snapshot generation, the stream
sends one `conclusion` whose `data` holds only `conclusion` (the finalized,
owner-projected body). Its body equals the later `analysis_completed` body, but
delivery assurance and terminal markers such as `!`/`~` come only from
`analysis_completed`. Clients show it at once as the final answer and keep the
run active (loading, stop control, session lock) until `analysis_completed`; on
`error`, `analysis_cancelled`, or a lost stream before that, they keep the text
and mark it unfinished. The runtime's own `conclusion` is not forwarded. For
private-knowledge sessions the event stays in the in-memory replay buffer and is
never written to the durable event store. Scene runs do not send it. The current
backend no longer sends `conclusion` with `provisional: true` /
`verification: "pending"`, nor `final_review` progress; clients may keep
handling them for legacy servers.

Answer draft: for a runtime with the `draftAnswerStreaming` capability
(currently Pi Agent Core) the stream sends display-only `answer_token`
events before finalization (`data` is `{token, runId, attempt}`, sidecar-free,
owner-projected, coalesced at about 200 ms / 256 characters) and
`answer_segment_reset` (`{runId, attempt}`), which revokes the draft shown so
far: at a model response start, at a tool call after text in the same response,
and before any continuation or retry. Clients drop events of an older `attempt`
or another run and clear the draft on a reset; the final
`conclusion` replaces it on the same message, and a stop, error or lost stream
discards it (a stop shows the cancelled notice). The draft is never written to
browser storage. For every session draft events carry no SSE `id`, never enter
the in-memory replay buffer or the durable event store, and are not replayed on
reconnect. In a session with registered source or knowledge, drafts reach
only the owner and pass the owner projection, which holds text until a
credential split across tokens or lines is complete. The first time that
projection has to redact or drop anything, the run's draft is revoked with an
`answer_segment_reset` and no further draft follows; the projected body arrives
at finalization. Other runtimes send no draft.

The finalizer makes no model call and does not verify each claim: data
accuracy comes from Skills and SQL. New results carry no `claimVerificationResult`
or `claimSupport`. `deliveryAssurance` checks `completion` (native completion
facts) and `identity` (dual-trace comparison identity), annotates `source` with
the citation check below, and records `claims`, `report`, `investigation` and
`investigationEvidence` as `not_applicable`. The terminal marker is `✓` when
completion passes; `~` remains for an axis that is `failed` or
`coverage_incomplete`, and `!` for a partial run. Stored results keep their
historical claim verification and render it unchanged.

A cancel for the run cancels it fully (`analysis_cancelled`); there is no
review-only stop. The current backend no longer answers
`status: "review_stop_requested"` or the force-stop outcomes `committed` /
`review_not_finished`.

The terminal `analysis_completed` event can include `analysisReceipt`,
`uiActionProposals`, and safely projected `conclusionContract.sourceUseDecision`
with `sourceClaimVerificationResult`. `sourceUseDecision` distinguishes selected,
queried, and used codebases plus status/reason code and search coverage.
`sourceClaimVerificationResult` (`source_claim_verifier@2`) is present only when
the run had source access and the answer wrote source locations: `citations[]`
matches each written location against this run's references
(`verified_body|located|unmatched|ambiguous`). All matched is source `passed`;
an unmatched or ambiguous citation is an advisory `coverage_incomplete`; without
access or citations, source is `not_applicable`. New results carry no
`sourceClaimBindings` or per-claim `claims[].status`; historical results keep
them (`invalid|unbound|location_only|source_only|trace_linked`) and may still be
`@1` with `mechanismStatus`. A `CodeRef` explains mechanism and cannot raise
occurrence or root-cause confidence alone; `metadata_only` is locate-only. The
projection contains no absolute root, snippet, search query, or model-authored
free-text binding reason.

A run that selected knowledge bases also carries `knowledgeUse`
(`knowledge_use@1`; absent means not recorded, never zero use): `sources[]`
lists each base that delivered content (`knowledgeBaseId`, `kind`, the pinned
index `generation`, distinct `deliveredReferenceCount`), and `citations[]`
grades each `kb:path#Lx-Ly` written in the answer as `delivered` (its text was
delivered), `located` (only its location), `unmatched` or `ambiguous`. It is
background, never trace evidence, and no verdict reads it; strict projections
keep the sources and drop the citations. The receipt may carry
`nonEvidenceContext.knowledgeReferenceCount`; older receipts lack it.

An index rebuild no longer revokes a session or run: the authorization
fingerprint (format `acf2:`) covers consent, selection, lifecycle and deletion
only. Index tools check the generation their run pinned and refuse a rebuilt
index with `codebase_index_generation_changed` (`action_required:
use_search_codebase`), `knowledge_index_generation_changed` for the Android
Internals Wiki, or `knowledge_index_unavailable` once a document collection's
pinned generation is gone or incomplete; an index whose stored data was lost
under an unchanged registry refuses the same way. Sessions, conversations and history recorded before
`acf2` do not match: a session starts fresh once, a conversation cannot be
recovered, and earlier source-derived history no longer enters the model context.

`uiActionProposals` only
contains safe UI proposals derived from DataEnvelope evidence and column click
metadata, such as navigating to a time range, opening an evidence table, or
`pin_evidence`. The `pin_evidence` action only saves an evidence or result snapshot
in the current UI conversation for `/pins`; it does not pin a timeline track or
automatically add the result to later AI context. Clients must execute actions
only after an explicit user click; they are not automatic commands.

Supported `selectionContext` values contain locator identity, time bounds and an optional native table hint:

For an `area`, `startNs` and `endNs` cover the full selection. The Web UI records the total number of selected tracks in `trackCount` and sends up to 256 resolvable track identity hints in `tracks`. Requests exceeding this limit return HTTP 400 with `INVALID_SELECTION_CONTEXT`, the field name, the actual count and the limit.

A `track_event` may include `nativeTable: "slice"` only from the actual track
renderer's native table metadata. Omit it for other tables or unknown sources.
The backend still rereads the native object, time window and identity; the hint
grants no evidence authority. Older requests may omit it; other values return
`INVALID_SELECTION_CONTEXT`.

```json
{
  "selectionContext": {
    "kind": "area",
    "startNs": 1000000000,
    "endNs": 2000000000
  }
}
```

```json
{
  "selectionContext": {
    "kind": "track_event",
    "trackUri": "/process_1/actual_frames",
    "eventId": 123,
    "ts": 1000000000
  }
}
```

Names, thread/process labels, depth, or child counts sent by older clients are
stripped during request normalization and do not enter runtime prompts or
evidence state.

With a codebase selected, `options.sourceDepth` may be `auto` (default), `locate`, or `mechanism`. It only sizes the run's source budget and grants no access: `locate` finds code, `mechanism` allows reading enough code to explain a mechanism, and `auto` follows the turn intent's source need (locating or no source → `locate`, explaining an implementation → `mechanism`), or the budget when the intent did not say (full → `mechanism`, quick → `locate`); `metadata_only` is capped at `locate`. The effective depth and how it was decided are recorded in `sourceUseDecision.depth`. The limits live in `backend/strategies/source-depth-policy.yaml`; an invalid value returns `SOURCE_DEPTH_INVALID`. In a lightweight conversation (`/conversation`), a `sourceDepth` given in one turn carries over to later turns and survives conversation recovery.

Dual-trace comparison requires `referenceTraceId`, and it must be different from `traceId`. `traceId` is the baseline and `referenceTraceId` is the comparison; either may be a workspace-history trace.

Smart analysis uses the same `/analyze` endpoint. The first request should usually run only the scene inventory:

```json
{
  "traceId": "trace-id",
  "query": "/smart",
  "options": {
    "analysisMode": "auto",
    "preset": "smart",
    "smartAction": "preview"
  }
}
```

When the preview completes, the `analysis_completed` payload includes `smartScenePreview.reportId` and the selectable scene ranges. Submit the selected scope with another `/analyze` request:

```json
{
  "traceId": "trace-id",
  "query": "/smart",
  "options": {
    "analysisMode": "auto",
    "preset": "smart",
    "smartAction": "analyze",
    "smartSelection": {
      "scope": "scene_types",
      "sceneTypes": ["scroll", "inertial_scroll"],
      "reportId": "scene-report-id"
    }
  }
}
```

`smartSelection.scope` accepts `all`, `scene_types`, and `scene_ids`. Smart analysis currently rejects `referenceTraceId` and existing-session continuation runs.

## Scene Reconstruction

Base path: `/api/agent/v1`

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/scene-reconstruct/preview` | Check cache and estimate cost without starting heavy work |
| `GET` | `/scene-reconstruct/report/:reportId` | Fetch a persisted SceneReport |
| `POST` | `/scene-reconstruct` | Start scene reconstruction |
| `GET` | `/scene-reconstruct/:analysisId/stream` | Subscribe to scene reconstruction SSE |
| `GET` | `/scene-reconstruct/:analysisId/tracks` | Fetch tracks |
| `GET` | `/scene-reconstruct/:analysisId/status` | Poll status; `result.narrative` is the same owner-projected body as `conclusion` from `/:sessionId/status` (scene-replay-only queries get the scene replay summary instead), and `error` is projected the same way |
| `POST` | `/scene-reconstruct/:analysisId/deep-dive` | Deep-dive one scene |
| `POST` | `/scene-reconstruct/:analysisId/cancel` | Cancel |
| `DELETE` | `/scene-reconstruct/:analysisId` | Delete |

This capability is controlled by `FEATURE_AGENT_SCENE_RECONSTRUCT`.

## Skill API

Base path: `/api/skills`

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | List Skills |
| `GET` | `/:skillId` | Skill detail |
| `POST` | `/execute/:skillId` | Execute a Skill |
| `POST` | `/analyze` | Detect and run a Skill |
| `POST` | `/detect-intent` | Intent detection |
| `POST` | `/detect-vendor` | Vendor detection |

`POST /detect-vendor` (body `{traceId}`) resolves the device identity from the
trace `metadata`, never from slice names, and caches the result per trace
identity. The response uses schema `trace_vendor@1`:

| Field | Meaning |
|---|---|
| `schemaVersion` | `trace_vendor@1` |
| `vendor` | `pixel`, `xiaomi`, `oppo`, `vivo`, `honor`, `huawei`, `samsung`, `aosp`, `other`, `unknown` |
| `brand` | Only when `vendor` is `other`: the normalized brand (for example `nubia`) |
| `confidence` | Number: high 0.9, medium 0.7, low 0.4; 0 when `vendor` is `unknown` or the query failed |
| `vendorConfidence` | `high`, `medium`, `low` |
| `soc` | `qualcomm`, `mtk`, `google_tensor`, `samsung_exynos`, `unknown` |
| `os` | `android`, `harmonyos`, `unknown` |
| `source` | `metadata_manufacturer`, `metadata_fingerprint`, `soc_model`, `trace_os`, `none`, `query_failed` |
| `evidence` | The manufacturer, fingerprint brand, SoC model and SDK used, plus conflict flags (`manufacturerBrandMismatch`, `osConflict`; for conflicting device identities, `scopeConflict` with each scope's `scopeIdentities`) |

Contract change: `aosp` now means an AOSP or generic build only. A trace with
no identity returns `unknown` (earlier versions returned `aosp`), and a failed
query returns `unknown` with `source: query_failed`. `harmonyos` is no longer a
`vendor` value; it appears only in `os`, and only when format detection says
HarmonyOS and no scope of the trace carries Android identity.
`POST /execute/:skillId` and `POST /analyze` include `vendor` only when an OEM
was identified (`vendor` is not `aosp`, `unknown` or `other`).

Admin path: `/api/admin`

| Method | Path | RBAC | Purpose |
|---|---|---|---|
| `GET` | `/skills` | `agent:run` | Admin Skill list (metadata only) |
| `GET` | `/skills/:skillId` | `runtime:manage` | Skill definition and raw YAML; `filePath` is relative to the Skills root (`composite/<id>.skill.yaml`) |
| `POST` | `/skills` | `runtime:manage` | Create a custom Skill (disabled in enterprise mode) |
| `PUT` | `/skills/:skillId` | `runtime:manage` | Update a custom Skill (disabled in enterprise mode) |
| `DELETE` | `/skills/:skillId` | `runtime:manage` | Delete a custom Skill (disabled in enterprise mode) |
| `POST` | `/skills/validate` | `runtime:manage` | Validate Skill YAML without saving |
| `POST` | `/skills/reload` | `runtime:manage` | Reload the process-wide Skill registry |
| `GET` | `/vendors` | `agent:run` | Vendor ids and the Skills they override |
| `GET` | `/vendors/:vendor/overrides` | `runtime:manage` | Vendor overrides with raw YAML |
| `POST` | `/strategies/reload` | `runtime:manage` | Reload strategies |
| `GET` | `/self-improve/metrics` | `audit:read` | Self-improvement metrics |

The built-in Skill catalog is the agent's own tool catalog, so whoever may run
the agent may list it; raw Skill content, server-side validation, reloads and
writes manage the runtime's analysis content. A missing permission is `403`
with `{success: false, error: 'Forbidden', details}`. Keyless local mode and
the operator API key hold every permission.

## Self-Evolution Admin API

Base path: `/api/admin/self-evolution`

Every endpoint uses standard SmartPerfetto authentication and request scope.
Proposals, operations, overlays, and reconciliation results are isolated by
`tenantId + workspaceId`.

| Method | Path | RBAC | Purpose |
|---|---|---|---|
| `GET` | `/overview` | `self_evolution:read` | Effective/requested config, persistence, proposal/overlay/operation counts, generation, reconciliation, and L2 status |
| `GET` | `/proposals` | `self_evolution:read` | List proposals in the current workspace |
| `GET` | `/proposals/:proposalId` | `self_evolution:read` | Proposal, latest gate attempt, and applied revisions |
| `POST` | `/operations/curation` | `self_evolution:curate` | Explicitly start one bounded curation run; returns `202 {operationId}` |
| `GET` | `/operations/:operationId/events` | `self_evolution:curate` | SSE replay plus live progress; closes after a terminal event |
| `POST` | `/proposals/:proposalId/gate` | `self_evolution:curate` | Run fixed validation + holdout paired evaluation |
| `POST` | `/proposals/:proposalId/accept` | `self_evolution:curate` | Human-accept a proposal that passed its gate |
| `POST` | `/proposals/:proposalId/reject` | `self_evolution:curate` | Human-reject a proposal |
| `POST` | `/proposals/:proposalId/export` | `self_evolution:export` | Create a local deidentified contribution bundle; never uploads |
| `POST` | `/proposals/:proposalId/apply` | `self_evolution:apply` | Apply an accepted proposal; body requires a unique `actionId` |
| `POST` | `/proposals/:proposalId/revert` | `self_evolution:revert` | Revert an applied proposal; body requires a unique `actionId` |
| `GET` | `/overlays` | `self_evolution:read` | Overlay registry entries for the current workspace |
| `GET` | `/reconciliation` | `self_evolution:read` | Latest upgrade reconciliation report; an issue `message` is an error code or the fixed text for its `reasonCode`, and `contentHash` names the stored report |

The control plane is off by default. `SELF_EVOLUTION_ENABLED=true` is required
for curation/gate/accept/reject/export. Apply/revert additionally require
`SELF_EVOLUTION_APPLY=true` and a writable user data root outside the package.
Unsatisfied dependencies return `503` and stay fail-closed; operation capacity
returns `429`; state conflicts return `409`. Browser clients must consume SSE
with `fetch()` so Authorization and workspace headers remain attached.
Each tenant/workspace may run at most four curation operations concurrently
and retain 20 operations; one operation may run for at most five minutes.
Exhausting either scoped or process-wide capacity returns `429`.

In the default RBAC matrix, Analysts have only `self_evolution:read`;
Workspace Admins and Org Admins have curate/export/apply/revert. The deployment
operator bootstrap credential `SMARTPERFETTO_API_KEY` defaults to `org_admin`
with `*`; enterprise API keys, SSO, and other production identities continue
to resolve least-privilege roles and scopes from durable bindings. See
[Self-Evolution Usage And Acceptance](../getting-started/self-evolution.en.md)
for enablement, control-plane order, fail-closed cases, and restart acceptance.

## Provider Manager API

Legacy base path: `/api/v1/providers`. New integrations should prefer
`/api/workspaces/:workspaceId/providers`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | List provider profiles |
| `GET` | `/templates` | Get built-in provider templates |
| `GET` | `/effective` | Get the effective provider/runtime |
| `GET` | `/:id` | Get one provider |
| `POST` | `/` | Create a provider |
| `PATCH` | `/:id` | Update a provider |
| `DELETE` | `/:id` | Delete a provider |
| `POST` | `/deactivate` | Deactivate the active provider and return to system default |
| `POST` | `/:id/activate` | Activate a provider |
| `POST` | `/:id/runtime` | Update runtime pinning |
| `POST` | `/:id/rotate-secret` | Rotate provider secret |
| `POST` | `/:id/test` | Test a provider; returns `AI_DISABLED` without provider network calls when AI is disabled |
| `POST` | `/chatgpt/login`, `/chatgpt/status`, `/chatgpt/cancel` | Local browser only. Start registration or reconnect by providerId. Poll or cancel by attempt. OAuth tokens stay on the server. |
| `POST` | `/chatgpt/connect`, `/chatgpt/models`, `/chatgpt/select` | Connect with attempt and model, or list and select authorized models by providerId. Connect and select activate the profile. |
| `POST` | `/chatgpt/logout`, `/chatgpt/forget` | Clear the local session by providerId and report revocation. Forget also removes the inactive registration. |
| `GET` | `/local-import/capability` | Whether importing local AI tool configuration is available, and which files it would read |
| `POST` | `/local-import/scan` | After a user click, reads the Claude Code and Codex configuration and returns candidates (endpoint, model, whether a key exists); never a key |
| `POST` | `/local-import/import` | `{candidateId, models?}`: re-reads and checks the configuration, then creates an inactive provider after a native confirmation; `imported: false` when declined |

`local-import` routes work only on source and portable installs, on loopback, where a system dialog can be shown; POST requires a local Origin. Otherwise they answer `LOCAL_AI_IMPORT_UNAVAILABLE`.

AI disabled only blocks Provider connection tests. Provider profile list, create,
update, delete, activate, deactivate, runtime pinning, and secret rotation remain
configuration operations and continue to work.

## Codebase / RAG API

Base path: `/api/rag`

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/stats` | RAG store stats |
| `GET` | `/chunks/:chunkId` | Read one chunk |
| `DELETE` | `/chunks/:chunkId` | Delete one chunk |
| `POST` | `/search` | Search the RAG store: public corpus chunks, or the indexed chunks of the codebases the request's `codebaseIds` names (a codebase chunk carries `snippetHash`/`snippetLength`, never its text); document knowledge bases are not searched here, use `/knowledge/:sourceId/search` |
| `*` | `/android-internals/*` | Removed; answers 410 (`migration.fallback` is `/api/rag/knowledge`). Use `/knowledge/*` below. Sources registered through the legacy Wiki connector are still listed by `GET /knowledge` (`kind: android_internals_wiki`, retired, not selectable) and can be removed with `DELETE /knowledge/:sourceId` |
| `GET` | `/knowledge` | List every external knowledge source in the current scope (with `kind`, `description`, `documentCount`, `hasActiveIndex`, `retired`), never its root path; a `retired: true` legacy Wiki record can only have its consent revoked or be deleted, and granting consent answers 409 `KNOWLEDGE_SOURCE_RETIRED` |
| `POST` | `/knowledge/preview` | Preview a document collection (`rootPath`, optional `directorySelectionId`): indexable documents, section/chunk counts and skips by reason; zero documents answers 400 `KNOWLEDGE_COLLECTION_EMPTY` |
| `POST` | `/knowledge/register` | Register a document collection (`rootPath`, `rightsAcknowledged: true`, optional `directorySelectionId`, `displayName`, `description` of at most 280 characters, `attribution`, `license`, `sendToProvider`); an omitted `sendToProvider` keeps the recorded consent |
| `PATCH` | `/knowledge/:sourceId/consent` | `{sendToProvider: boolean}` explicitly grants or revokes the source's provider-send consent; answers with the `/knowledge` list projection |
| `POST` | `/knowledge/:sourceId/reindex` | Build the local SQLite FTS index in batches and atomically activate the new generation; needs the rights acknowledgement, not provider-send consent |
| `POST` | `/knowledge/:sourceId/search` | Owner test search `{query, topK?}`: titles, relative paths, heading paths, line ranges and snippets |
| `DELETE` | `/knowledge/:sourceId` | Write a tombstone that revokes access at once, then delete the index files (chunks for a Wiki) and the registration; a failure can be retried |
| `GET` | `/codebases` | List registered codebases; an unavailable `rootAvailable` carries a fixed `unavailableReason`; with `contentDisclosure` |
| `GET` | `/codebases/directory-picker` | Report whether the backend can open a local system folder picker |
| `POST` | `/codebases/directory-picker` | Open the local system picker and return a short-lived, scope-bound directory authorization; optional `purpose: "codebase" \| "knowledge"` only sets the dialog title, codebases and knowledge bases share one kind of selection |
| `POST` | `/codebases/preview` | Preview source files and enumeration coverage with the same selection policy used by indexing |
| `POST` | `/codebases/register` | Register a local codebase; it grants no provider-send consent: `sendToProvider: true` answers 400 `CODEBASE_CONSENT_DISCLOSURE_REQUIRED`, registering nothing and leaving a directory selection unused; grant afterwards with the returned `contentDisclosure` through `PATCH /codebases/:id/consent` (`authorizeContent`) |
| `GET` | `/codebases/:id` | Codebase detail (including `rootAvailable` / `unavailableReason`, `contentDisclosure`) |
| `GET` | `/codebases/:id/symbols` | Resolve symbols |
| `POST` | `/codebases/:id/reindex` | Reindex; the request body retains a bounded `pathPrefix` compatibility input, while CLI `reindex` has no such option |
| `GET` | `/codebases/:id/audit` | Index audit |
| `PATCH` | `/codebases/:id/consent` | Perform exactly one action: `authorizeContent: true` with `contentDisclosureToken` grants the disclosed current scope and every language at once (recommended); revoke with `sendToProvider: false` (`true` answers 400 `CODEBASE_CONSENT_DISCLOSURE_REQUIRED` and changes nothing: it would revive the previous grant's old scope and languages without a disclosure); authorize only new languages with `authorizeAvailableExtensions: true`; or authorize only the current path scope with `authorizeCurrentSelection: true` |
| `POST` | `/codebases/:id/selection/preview` | Without saving, enumerate the files new include prefixes / exclude globs would admit, exactly as a save enumerates them (`complete` / `partial` / `unavailable`); relative paths only |
| `PATCH` | `/codebases/:id/selection` | Change include prefixes / exclude globs; the save enumerates again and a complete enumeration with no match is `400 CODEBASE_SELECTION_EMPTY_MATCH`; an optional `expectedSelectionPolicyRevision` is a CAS (`409 CODEBASE_SELECTION_STALE`) |
| `POST` | `/codebases/:id/pending/accept` | Echo `candidateGenerationId`, `selectionPolicyRevision`, and `grantRevision` to explicitly accept a truncated candidate generation with CAS |
| `POST` | `/codebases/:id/pending/reject` | Echo `candidateGenerationId` to reject a candidate generation with CAS and remove its staged chunks |
| `DELETE` | `/codebases/:id` | Retire the registration and remove every staged, active, and superseded generation in the current scope |

Preview, registration, and reindexing share one source-selection policy. Their
responses report `enumerationBackend`, `backendFidelity`,
`enumerationComplete`, `deterministic`, enumerated/selected file and byte
counts, and an explicit truncation reason. Git ignore rules participate in
candidate discovery only; they never expand provider authorization. Source
text can leave the backend only when both the current selection policy and the
consent grant admit its relative path. A successful AOSP/OEM preview preserves
enumeration when optional manifest metadata is unavailable and reports
`manifestUnavailableReason`; `codebase_root_realpath_drift` still blocks. Codebase
summaries expose `providerGrantScopeCurrent` to show whether the current path
filters/exclude globs match the frozen grant.

Any selection change advances `indexGeneration`, so an index build started
under the old scope (a first build included) cannot activate; only a codebase
that had an active generation gets `reindexRequired=selection_scope_changed`,
and one never indexed no longer shows it. The legacy `selection_scope_narrowed`
value remains readable.

A provider-send grant covers exactly the scope it was given for and must match
the current selection; there is no partial grant. On a selection change, a new
scope provably inside the grant (every new include prefix under a granted one or
a whole-root grant, no noise directory the grant left out, every granted
exclusion still excluded) narrows the grant with it (`grantRevision`
increments); anything else, including a change that cannot be proven narrower,
revokes provider-send consent until it is granted again. Languages are not part
of a path selection, so the grant keeps its languages.

`authorizeContent: true` is the one combined consent action: it turns
provider-send on and sets the grant to the current include prefixes/exclude
globs and every language of the kind. List and detail return
`contentDisclosure: {token, includePrefixes, excludeGlobs, extensions}`: the
three lists are exactly what `authorizeContent` writes into the grant, the
canonical scope and every language of the kind (not only the new languages in
`availableNotConsentedExtensions`), and `token` binds the selection revision and
a digest of the three lists. The request must carry the disclosed `token` in
the request-body field `contentDisclosureToken`: without it the answer is
`400 CODEBASE_CONSENT_DISCLOSURE_REQUIRED`, and after a selection edit or a
language a newer version adds it is `409 CODEBASE_CONSENT_DISCLOSURE_STALE`
with the grant unchanged. Show the lists of one response
and submit that response's `token`; after a 409 stale, read again, show again
and let the user confirm again rather than retrying with a fresh token. Repeating it
while the grant already says exactly that changes neither the consent hash nor
`grantRevision`, so it never interrupts a session; repeating
`sendToProvider: false` on revoked consent, or `authorizeAvailableExtensions` on a grant that already
covers every language, is idempotent too. The two narrow actions keep their own boundaries and
preconditions and are never widened into the combined one: extensions added by
a later version are reported as `availableNotConsentedExtensions` until
`authorizeAvailableExtensions: true` adds only them, and
`authorizeCurrentSelection: true` copies only the current path scope and keeps
the grant's languages. Both require existing provider-send consent and never
turn source-text sending on. With an active index a language expansion sets
`reindexRequired` to `provider_language_scope_expanded`.

`selection/preview` shares the save's enumeration: a `complete` count is exact
(a complete zero proves the selection empty); a `partial` count is a lower bound
from a traversal that stopped early; `unavailable` carries `unavailableReason`
(a root reason or `enumeration_failed`). Only a complete zero refuses a save.

`rootAvailable` and `unavailableReason` come from one root check that answers
the first failing reason in a fixed order: `deleting`, `root_missing`,
`root_identity_changed`, `root_not_directory`, `outside_allowlist`,
`unreadable`. The analysis start gate, a run's capabilities and every on-demand
read use the same check. Starting an analysis (`/analyze`, `/sessions/:id/runs`,
conversations) with a selected codebase that fails it answers 409 with
`codebases: [{codebaseId, reason}]`, one fixed reason per failing codebase, root
reasons before mode reasons: `ANALYSIS_CONTEXT_CODEBASE_ROOT_UNAVAILABLE` when any
root fails, otherwise `ANALYSIS_CONTEXT_CODEBASE_NOT_CONSENTED`
(`consent_required`) or `ANALYSIS_CONTEXT_CODEBASE_CONSENT_STALE`
(`consent_scope_stale`, a `provider_send` grant that no longer matches the
selection). Missing codebases stay 404 and missing `codebase:read` stays 403. An
on-demand source call against a stale grant is refused with
`provider_grant_scope_stale`.

`register` still accepts `commitHash` as registration compatibility metadata
for legacy callers, but it is not authoritative index provenance. Every
reindex reads Git `HEAD`, uncommitted/untracked state, and selected file
content from the actual checkout to produce `indexedRevision`, `indexedDirty`,
`commitProvenance`, and `contentFingerprint`. Those audit fields define the
current index provenance.

Incomplete or nondeterministic enumeration cannot activate an index. A
deterministic file/byte-budget truncation is staged as `pendingGeneration` when
a complete active generation already exists. Acceptance must echo the current
`candidateGenerationId`, `selectionPolicyRevision`, and `grantRevision` from
list/detail; rejection must echo `candidateGenerationId`. The candidate ID is
the compare-and-swap guard for concurrent replacement: an operation using a
stale ID fails instead of acting on a newer candidate after replacement,
acceptance, rejection, or expiry. Candidates are retained for seven days and
lazily expired with their staged chunks during list reads. When there is no
older active generation, a truncated index may be
used only as an explicitly degraded result with
`activeIndexCoverage.complete=false`.

Codebase deletion is a retryable two-phase lifecycle. Under the ingest lease,
the backend first marks the registration `deleting`, revokes provider consent,
and disconnects its active generation. It then removes every indexed chunk and
the registration. Concurrent reindex returns `409 CODEBASE_BUSY`. Interrupted
physical cleanup returns `500 CODEBASE_DELETE_INCOMPLETE`; the codebase is
already non-retrievable and cannot be reauthorized or reindexed, and repeating
the same `DELETE` resumes cleanup. An already deleted or out-of-scope ID returns
idempotent success without revealing another tenant/workspace/user registration.

Directory selection is enabled only for source/portable, non-enterprise,
loopback listeners receiving a loopback request. Picker, preview, and register
mutations also require a loopback Origin. A successful selection returns
a `directorySelectionId` valid for five minutes. Send it with the same
`rootPath` to `/codebases/preview` and `/codebases/register`. Preview does not
consume it. Register holds it exclusively for the whole registration (the root
check, the source enumeration and the registry write), consumes it after
success, and gives it back for a retry when the registration fails (a complete
enumeration that matched nothing included) unless it expired meanwhile; a
concurrent replay of the same `directorySelectionId` answers
`400 DIRECTORY_SELECTION_NOT_FOUND`. The
credential is bound to tenant/workspace/user and cannot authorize another
path. Docker, remote, or headless environments must use manual paths and
`SMARTPERFETTO_CODEBASE_ROOTS`. The backend retains the authorization source
for later reindex and deletion, but safe responses from `GET /codebases`,
`GET /codebases/:id`, and `GET /codebases/:id/audit` expose neither
`rootAuthorization`, absolute paths, nor raw operational errors. Deleting the
codebase revokes the persistent directory authorization.

Document knowledge bases use the same selection: send `directorySelectionId`
with the same `rootPath` to `/knowledge/preview` and `/knowledge/register`
(loopback Host, socket and Origin only, otherwise
`403 DIRECTORY_PICKER_UNAVAILABLE`); preview does not consume it, and register
holds it for the whole registration (the asynchronous preview and the registry
write), consumes it after success and gives it back on failure under the same
expiry rule. The registered source records
the `native_picker` channel in its own owner-scoped record (no shared
configuration is written), and only that source's own root is exempt from
`SMARTPERFETTO_KNOWLEDGE_ROOTS` on its later reindexes; every read still checks
the directory's identity, permissions and link boundaries, and deleting the
source revokes it. A request with only `rootPath`, including the same user
registering the same folder again, is admitted by `SMARTPERFETTO_KNOWLEDGE_ROOTS`
alone and never inherits a picker authorization; such a re-registration
replaces the recorded channel with the configured allowlist. Knowledge
responses and errors never return an absolute path or `rootAuthorization`.
When reading the chosen folder fails (an unreadable subdirectory, a directory
removed meanwhile), these knowledge routes and the codebase
preview/register/reindex routes answer a fixed code with the `requestId`, and
the server log keeps the errno, syscall and source stack frames, never a path.

The Android Internals Wiki joins as a document knowledge base; see
[Using The Android Internals Wiki As A Knowledge Base](../getting-started/android-internals-knowledge.en.md).

See [Private Analysis Context Architecture](../architecture/private-analysis-context.en.md)
for the source/RAG request matrix, authorization fingerprint, and private-output
boundary.

## Analysis Result Comparison API

Workspace base path: `/api/workspaces/:workspaceId/comparisons`

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/` | Create an analysis-result comparison |
| `PATCH` | `/:comparisonId/baseline` | Update baseline |
| `GET` | `/:comparisonId/report/export` | Export comparison report |
| `GET` | `/:comparisonId` | Get comparison |
| `GET` | `/:comparisonId/stream` | Subscribe to comparison stream |

A Skill result row may declare the definition of a metric column with a
`<column>_definition` string on the same row; the snapshot stores it as the
metric's `source.metricDefinition`. When two snapshots declare different
definitions for the same metric (including one side undeclared), the comparison
computes no delta (`deltaValue: null`, `assessment: "unknown"`) and names both
definitions in `matrix.warnings` and the conclusion `uncertainty`. Undeclared
historical metrics keep comparing as before.

`cpu.big_core_pct` has a producer contract
(`backend/src/services/comparisonMetricProducerContract.ts`) instead of taking the
first `big_core_pct` column:

- Definition `main_thread_running:core_tier_group:prime+big+medium@3`: the
  big-group (prime/big/medium) share of **one** main thread's Running time in the
  selected event window, with no time on unclassified cores. It describes the one
  selected startup or slow input event, not an aggregate over the analysis.
- Admitted sources, by envelope top-level `skillId` + display `stepId`:
  `cpu_core_analysis` of `startup_detail` and `click_response_detail`, and the
  `cpu_core_analysis` section of the iterator items of
  `startup_analysis.analyze_startups` and
  `click_response_analysis.analyze_slow_events` (`source.section` and
  `source.itemIndex` record which item). Same-named columns of other Skills,
  `type: skill` nested steps, raw SQL, frontend pre-queried data and
  reference-trace envelopes are never candidates.
- The first candidate unit that returned rows decides: exactly one row, its
  `big_core_pct_definition` equal to the definition above, `main_thread_count = 1`,
  and an unrounded numeric `unknown_core_ns = 0`. Otherwise the snapshot stores the
  metric with `value: null` and `missingReason: "producer_contract:<reason>"`
  (`ambiguous_population`, `definition_mismatch`, `unknown_core_time`,
  `unknown_core_time_unverified`, `value_unavailable`) and never takes a later
  thread, event or envelope instead; the comparison lists it as missing with that
  reason.
- A delta is computed only when both values were declared under the current
  definition by admitted producers. History is classified by provenance and never
  diffed; the warning names the class: `legacy_admitted_producer` (an admitted
  producer's earlier value, unknown-core time never checked), `outside_contract`
  (any other Skill step, including `cpu_profiling`'s earlier `@2` declaration), or
  `non_skill_source`.

Analysis-result snapshot base path: `/api/workspaces/:workspaceId/analysis-results`

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | List snapshots |
| `GET` | `/:snapshotId` | Read a snapshot |
| `PATCH` | `/:snapshotId` | Update snapshot metadata |
| `POST` | `/:snapshotId/similarity` | Find similar historical snapshots, with optional case-library hints |

`POST /:snapshotId/similarity` accepts `{ "limit": 5, "includeCases": false }`.
`limit` must be between 1 and 20; `includeCases` defaults to `false`. The
response includes `signature`, `snapshotHints`, `caseHints`, merged `hints`,
and `count`. Every hint is a `SimilarityHintV1` with
`allowedUse: "navigation_hint_only"`; it is a navigation/review aid, not
diagnostic evidence or root-cause proof for the current trace. The endpoint
reuses the current workspace scope, `analysis_result:read`, and the snapshot
repository readability rules.

## Reports and Export

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/reports/:reportId` | Fetch report |
| `GET` | `/api/reports/:reportId/export` | Download the persisted HTML report artifact |
| `DELETE` | `/api/reports/:reportId` | Delete report |
| `POST` | `/api/export/result` | Export one result |
| `POST` | `/api/export/session` | Export session |
| `POST` | `/api/export/analysis` | Export analysis |
| `GET` | `/api/export/formats` | Supported formats |
| `GET` | `/api/export/tenant` | Export a tenant compliance bundle without trace file bodies or secrets |

## Legacy and Compatibility APIs

The following global APIs still exist. New workspace product integrations
should prefer the `/api/workspaces/:workspaceId/*` paths above:

- `/api/traces/*`; prefer `/api/workspaces/:workspaceId/traces/*`
- `/api/reports/*`; prefer `/api/workspaces/:workspaceId/reports/*`
- `/api/agent/v1/*`; workspace products should prefer `/api/workspaces/:workspaceId/agent/*`
- `/api/v1/providers/*`; prefer `/api/workspaces/:workspaceId/providers/*`

Maintained auxiliary APIs include `/api/flamegraph/*`, `/api/critical-path/*`,
`/api/baselines/*`, `/api/memory/*`, `/api/cases/*`, `/api/ci/*`, `/api/tp/*`,
`/api/auth/*`, `/api/tenant/*`, and `/api/admin/runtime/*`. These are scoped to
specific product or admin surfaces; confirm the relevant feature/auth state
before integrating against them. Reading `/api/cases/*` needs a login; creating,
deleting, publishing and archiving cases and adding or removing edges need
`self_evolution:curate`, and the curator and reviewer are the signed-in
identity, never a name in the body. Learned cases are retired: ids beginning
`learned:` and cases of learned origin are no longer returned, and writing them
is refused. Analyses read only published or reviewed cases that are `redacted`
and carry a curation attestation: creating or publishing a case attests its
current content, while archiving keeps a case's admission and never grants
one. Every returned case carries `analysisAdmitted` and `curation` (issuer,
actor, issuedAt); a POST body's copies of these are ignored. A case written
before attestations needs one again: send a reviewed case back as GET returned
it, and publish a published case again.

The legacy agent API base is rejected by `rejectLegacyAgentApi` to avoid new external use of deprecated paths. Legacy direct AI routes such as `/api/advanced-ai/*`, `/api/auto-analysis/*`, and `/api/agent/v1/llm/*` have been removed; use `/api/agent/v1/analyze`. `/api/perfetto-sql/*` has been removed and answers 410 in every deployment mode: scene endpoints such as `/startup` and `/scrolling` map to `POST /api/skills/execute/<skillId>` with the same `{traceId, packageName}` body (enterprise deployments require the workspace route there too), named in the response's `migration.successor`; `/sql`, `/tables`, `/functions`, `/skills`, `/analyze`, `/input`, `/buffer-flow` and `/systemserver` have no direct successor, and `migration.fallback` points to the workspace agent API. `/api/template-analysis/*` likewise answers 410; `/auto`, `/four-quadrant`, `/cpu-core` and `/frame-stats` have no successor that takes the same body, so only `migration.fallback` is set. `/api/sessions/*` answers 410: it was an unscoped session-store API that ignored ownership, and `migration.successor` names the owner-checked route (`GET /api/sessions` → `/api/agent/v1/sessions`, `GET /api/sessions/:id` → `/api/agent/v1/:id/turns`, `DELETE /api/sessions/:id` → `/api/agent/v1/:id`); `/export` has none. `/api/sql/*` also answers 410: `/tables` returned a fixed five-table excerpt rather than the loaded trace's schema, and `/generate` only matched a regex template or returned a canned query without reading any trace. Neither has a successor that takes the same body; `migration.fallback` points to the workspace agent API, which reads the actual schema and runs SQL.

### Critical-path wait chain

`POST /api/workspaces/:workspaceId/critical-path/:traceId/analyze` backs the AI
Assistant Critical path drawer for a selected `thread_state`; the path's
workspace must be the caller's (otherwise 404). The legacy global
`POST /api/critical-path/:traceId/analyze` behaves the same but always returns
410 `ENTERPRISE_WORKSPACE_ROUTE_REQUIRED` in enterprise / OIDC deployments. The
trace must belong to the caller's workspace, and the caller needs `trace:read`.
The request and response types live in `backend/src/types/criticalPathContract.ts`;
`npm --prefix backend run generate:frontend-types` emits them into the
plugin's `generated/` types and `npm --prefix backend run check:types` fails
when the two drift.

The body takes `threadStateId`, or `utid` + `startTs` + `dur` (optional
`endTs`), plus optional `maxSegments`, `recursionDepth`, `recursionEnabled`,
`segmentBudget`, `includeAi`, `question`, and `outputLanguage`.

Success returns `{success: true, analysis, presentationAnalysis, aiSummary}`.
Blocking time, shares, module attribution and `chainSegmentCount` /
`chainWaitMs` / `waitClassTotalsMs` cover the whole top-level wait chain (up to
5000 stack segments; beyond that `truncated` is true and `warnings` says the totals
cover only the part before the cut); recursion children are not counted again.
`wakeupChain` is only the displayed prefix (`maxSegments`). Durations are summed
in ns before conversion, so the external share cannot exceed 100% by rounding.
Modules, anomalies, recommendations, warnings, reasons, waker hints and
hypotheses carry stable ids (`moduleIds` / `moduleId`, `anomalies[].id` +
`params` + `evidenceItems`, `recommendationIds`, `warningCodes`, `reasonItems`,
`directWaker.hintCodes`, `hypotheses[].params` + `noteCodes`); text is rendered
only at the edge: `presentationAnalysis` is the requested language. `analysis`
is the same result rendered in zh-CN and is deprecated: it stays for existing
clients and will be removed in a later release, so new clients read
`presentationAnalysis` only. `longestSegment` names the
longest attributable segment of the whole chain.
`totalsNs` (`blocking`, `chainWait`, `waiting`, integer ns; the window is
`task.dur` and self time is `task.dur - blocking`) and the
counterfactual's `longestSegmentDurNs`, `bestCaseDurationNs` and `maxSavingNs`
are additive; each ms field is rounded once from its ns value. Omitted
`maxSegments` / `recursionDepth` / `segmentBudget` take the engine's
`CRITICAL_PATH_DEFAULTS.ui` (160 / 2 / 16).
`aiSummary` falls back to the deterministic rule summary (`generated: false`)
with a `fallbackReason` and localized `warnings` when AI is disabled (feature
`critical_path_ai_summary`), the caller lacks `agent:run` (`permission_denied`:
reading a trace is not enough to spend the model), credentials are missing, the call times out, or
the client disconnects. Raw model errors go only to the server log.
Disabling AI never turns this route into a 403. A client disconnect cancels the
in-flight model call and any pending trace query; no response is written then.

Chain time is accounted by each segment's `pathRole`: `work` (Running),
`runnable` (R/R+), `device_wait` (D/DK), `event_wait` (S/I) and `other`.
Perfetto ends the wake chain at every S/I/D segment of another thread (that
thread was woken from IRQ context, by the idle task or out of an io_wait, so no
waker exists), so those segments are chain leaves and are never recursed into;
recursion expands `work` segments only. The headline is `attributableMs` /
`attributablePercentage` (other threads running, runnable or in uninterruptible
wait); `blockingMs` / `externalBlockingPercentage` is path coverage and includes
`eventWaitMs` / `eventWaitPercentage`, other threads' interruptible sleeps at the
end of the chain. `totalsNs` adds `work`, `runnable`, `deviceWait`, `eventWait`,
`other` and `attributable`, with `work + runnable + deviceWait + eventWait + other
= blocking` and `chainWait = deviceWait + eventWait`. `longestSegment` and the
counterfactual consider attributable segments only; `longestEventWait` names the
longest chain-end wait and its wake-source class. `rootWait` places the selected
thread's own wait (the selected row, or in range mode the longest waiting slice)
relative to its slices: `in_slice` (with `enclosingSlice`), `between_slices`
(slices before and after), or `no_slice_data` (no slices on one side, so idle
time cannot be told apart). The `idle_wait` anomaly appears only for a
`between_slices` wait with a low attributable share and means idle, not slow;
`peer_event_wait` appears when chain-end waits cover at least half the window
and the wait is not between slices, and points at the thread that waited for a
network, timer or device event. `unavailableReason` also takes
`no_thread_state_in_window` (the thread has no thread_state row in the range,
which is not idleness) and `wait_open_at_trace_end` (the selected wait never
ended before the trace did and there is no chain to follow); an open row
(`dur = -1`) is read up to the end of the trace with a `wait_open_at_trace_end`
warning. `threadStateId` 0 is a valid row id.

Failures return `{success: false, code, error}` with a localized `error`:

| Status | `code` | Meaning |
|---|---|---|
| 400 | `invalid_trace_id` | The traceId contains characters outside the safe set |
| 400 | `invalid_request_body` | The body failed validation; `issues` lists the fields |
| 400 | `invalid_thread_state_id`, `missing_selector`, `non_positive_duration`, `invalid_integer`, `invalid_name` | The task selector is unusable |
| 404 | `trace_not_found` | The trace does not exist or is not the caller's |
| 404 | `thread_state_not_found` | The trace has no such thread_state |
| 500 | `critical_path_failed` | Any other failure; the raw error goes only to the server log |

### Flamegraph

`GET /api/flamegraph/:traceId/availability` reports whether the trace has CPU
call-stack samples (a Perfetto summary tree); `POST /api/flamegraph/:traceId/analyze`
returns `{success: true, analysis, aiSummary}`. Both are global, non-workspace
routes (410 under enterprise / OIDC). Like the critical-path route they validate
the traceId and body first, then require the trace to be the caller's with
`trace:read`, and only then load it. The body takes optional `startTs`, `endTs`,
`packageName`, `threadName`, `sampleSource`, `maxNodes`, `minSampleCount`,
`includeAi` and `question`; undeclared fields are dropped. A trace processor
without the summary module or table reports `available: false`; any other query
failure is retried once and then returns 500. `aiSummary` (feature
`flamegraph_ai_summary`) falls back exactly like the critical-path summary,
including the `agent:run` requirement and `fallbackReason`; its output is
Chinese only. A client disconnect cancels pending queries and the model call.
Failures return `{success: false, code, error}` with `code` one of
`invalid_trace_id`, `invalid_request_body`, `trace_not_found` or
`flamegraph_failed`. The former `POST /api/flamegraph/:traceId/summarize`, which
sent client-supplied analysis to a model, is removed; nothing called it.


Memory management mutations additionally require `self_evolution:curate`; promotion
reviewers come from the authenticated identity. `GET /api/memory/patterns` lists
admitted pattern identifiers; `POST /api/memory/patterns/:entryId/withdraw` withdraws
a pattern and its recorded source lineage; `GET /api/memory/withdrawals` lists
withdrawals in the current scope. See [Memory governance](../architecture/memory-governance.en.md)
for invalidation and restoration contracts.
