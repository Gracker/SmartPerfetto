# Cross-session memory governance

Analysis patterns, SQL repair experience, and Skill Notes are investigation hints,
not evidence about the current trace. `confirmed` retains its lifecycle meaning;
it does not prove a verified fact. Pattern inspection reports `historical_hint`
as its support level. Current trace acquisition still supports current conclusions.

## Admission and provenance

Learning still requires a product-issued public-run grant bound to the run and
workspace. Private, unknown, and evaluation runs cannot write shared learning.
Governance does not widen source or knowledge authorization, promote external
text to user instructions, or restore the retired learned-case pipeline.

New pattern merges retain originating runs and applicability context. Withdrawal
resolves sources from stored entries; caller-provided provenance is not authority.
Legacy entries with missing provenance do not acquire invented evidence.

## Withdrawal and live context

Management requires authentication and `audit:read`; mutations additionally need
`self_evolution:curate`. Promotion reviewer and time come from the authenticated
identity and server. The endpoints are:

| Endpoint | Purpose |
|---|---|
| `GET /api/memory/patterns` | Inspect admitted pattern identifiers and lifecycle state in the current scope |
| `POST /api/memory/patterns/:entryId/withdraw` | Withdraw a pattern and learning derived from its recorded sources |
| `GET /api/memory/withdrawals` | Inspect withdrawals in the current scope |
| `POST /api/memory/withdraw-learning` | Use `{actionId}` to idempotently withdraw the workspace's previous learning generation, including evicted origins |
| `DELETE /api/memory/:entryId` | Withdraw and delete project memory |

The generation reset invalidates learned patterns and SQL repairs from earlier
generations. Manual ProjectMemory and static product notes remain available.
Legacy runtime notes lack admission and workspace provenance and are excluded
from injection and the evaluation catalog. Their files remain available for
manual curation. When a SQL repair reaches the source limit, it retains its full
lineage and stops absorbing new sources.

Withdrawal authority persists before content cleanup. Repeating a request is safe;
ordinary memory deletion does not erase withdrawal records. Reads, model dispatch,
and learning commits check current withdrawals. Older runs cannot recreate withdrawn
learning under a new ID. An unreadable authority fails closed rather than appearing empty.

Each run tracks consumed memory references. Public and private runs both check
withdrawals. If old native context cannot safely be stripped, the current run ends
and a subsequent request builds fresh context. Data already sent to a provider
cannot be recalled. Product history retains its original run authority and revision. Withdrawals exclude
stale or unprovable history without relying on clocks or re-stamping old results.
New valid history remains usable in subsequent turns. This does not delete persisted reports.

## Storage and restoration

`resolveMemoryGovernancePath` locates the withdrawal journal inside the persisted user data
root at `.memory-governance/<scope-hash>.json`. Entries
use separate tenant/workspace files. The data root retains `.memory-authority/<scope-hash>.json`
with authority identity and initialization state. Interrupted empty initialization can
retry; a lost initialized journal fails closed, including after data-root relocation.
The existing Docker data volume preserves both journal and marker; reads never create them.

Supported enterprise snapshot restoration checks every target before any mutation,
preserves current journals and authority markers, and never replaces or recreates them from an old snapshot.
A target directly inside the journal directory is refused with
`memory_governance_restore_overlap`. Operators must preserve current withdrawal
authority when adjusting their restore process. New snapshots also bind the journal
location; a changed data root is refused with `memory_governance_restore_authority_mismatch`.
Operators restoring legacy snapshots elsewhere must independently preserve the latest
withdrawal journal. An ordinary same-root knowledge restore cannot undo withdrawals. Back up both the journal and authority markers with user data.
Arbitrary manual full-disk rollback and incompatible older binaries are outside
this guarantee.

Static Skill Notes issued by the product curated loader are not prior learned data;
a scope-wide reset preserves them, while explicit per-ID withdrawals still apply.
JSON and runtime notes cannot forge that provenance.

ProjectMemory for nondefault tenants/workspaces requires DB-authoritative storage.
Shared legacy/dual-write local files no longer permit their reads or mutations.
Canonical local behavior is preserved.

Governance does not change knowledge read authority: legacy/dual-write/cutover/
retired modes retain their migration contracts. It does not enable enterprise,
introduce vector extensions, or take ownership of the feedback JSONL fact log.

## Evaluation and limitations

Prefetch and active recall use shared evaluation gating and attribution. References
retain the `category/id/contentHash` contract. Dropped or unsent content must not
count as observed exposure. Experiments freeze memory corpus, scoring clock, and
model configuration; control selected memory channels while holding other knowledge
channels equal; and prohibit learning from replay results.

Acceptance distinguishes deterministic regression, real-provider benefit measurement,
and product release. Governance does not automatically create trusted project facts;
a complete curated ProjectMemory writing product remains a separate scope.
