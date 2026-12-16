# SmartPerfetto Agent Guide

This is the canonical project guide. `CLAUDE.md` and `GEMINI.md` import it;
keep adapter files minimal and maintain area contracts in `.claude/rules/`.

## Outcome and acceptance

Deliver the requested result on the affected [product surfaces](.claude/rules/product-surface.md).
Use Simplified Chinese by default. Respect read-only and planning-only requests.
Do not use the brainstorming Skill.

- Establish what should change and what must stay compatible from the live
  worktree, relevant source, tests and area rules. Preserve unrelated work.
- For implementation, keep going through verification. Investigate failures,
  correct the cause and recheck the affected behavior. Ask only when an
  unresolved decision changes scope, authorization or acceptance.
- Use the applicable [testing tier](.claude/rules/testing.md) and required gates.
  Follow [Git and dependency rules](.claude/rules/git.md) and apply
  [review and delegation](.claude/rules/agent-orchestration.md) for material
  risks or shared work. Check the final diff against the goal.
- Report the result, evidence, delivery state and material gaps. If blocked,
  finish independent work and identify the missing prerequisite (NOT AVAILABLE)
  or undefined check (NOT CONFIGURED).

## Project and Commands

SmartPerfetto is an AGPL-licensed Android Perfetto analysis platform: forked
Perfetto UI, Express backend, TypeScript strict mode, Node.js 24 LTS, native AI
runtimes, YAML Skills, Markdown strategies and a `trace_processor_shell` pool.
The Web UI, standalone CLI and API share analysis and finalization contracts.
`frontend/` is the committed prebuild used by source, Docker and portable paths.

```bash
./start.sh                          # Default user/source entry
./scripts/start-dev.sh              # Perfetto UI plugin development
./scripts/start-dev.sh --quick
./scripts/update-frontend.sh
./scripts/restart-backend.sh
cd backend && npm run build
```

Use [architecture overview](docs/architecture/overview.md) and
[agent runtime](docs/architecture/agent-runtime.md) for current module ownership.

## Product Contracts

- Keep prompts in `backend/strategies/` and Skills in `backend/skills/`.
  Discover tools, scenes and output contracts from their registries/frontmatter;
  do not duplicate them or their counts in TypeScript or adapters.
- Fix generators/templates and regenerate their outputs; do not hand-edit
  generated files. After AI Assistant UI changes, verify in dev mode and run
  `./scripts/update-frontend.sh`.
- Keep final conclusions, delivery assurance, identity resolution, reports,
  snapshots, CLI artifacts and chat projection as separate surfaces.
  Readability changes must preserve provenance. Data accuracy comes from Skills
  and SQL: fix data acquisition rather than adding per-claim verification. Model
  prose is never evidence or authorization.
- Use actual dispatch, collection and streaming state to determine authorship
  and completion. Check real input and context before changing detectors.
  Preserve structured attribution/success facts before transport truncation.
  Shared tool narration should describe an honest finding, not raw payloads.
- Preserve provider pinning, current-run ownership, authorization and privacy
  projection. Budget, scope, evidence access, deliverable and source need are
  independent; model autonomy does not widen access or waive verification.
- Before committing/pushing Skills, Strategies, portable SQL, evidence/identity
  contracts, processor pins or exporter changes, run
  `npm run check:perfetto-skills-impact` per [skills](.claude/rules/skills.md).
  Record `required`, `not_required` or `deferred`, the reason/handoff and change
  fingerprint.
- Treat startup/readiness, loopback URLs, portable paths/layout, bundled
  runtimes/native modules, signing and notarization as portable-impacting work;
  follow the matching [testing](.claude/rules/testing.md) and
  [release](.claude/rules/release.md) gates.
- Do not publish a root gitlink pointing at a local-only Perfetto commit.
  Follow [git](.claude/rules/git.md) for submodule landing/anchoring and
  [perfetto-sync](.claude/rules/perfetto-sync.md) before upstream/prebuilt sync.
- Keep tracked docs focused on current user, architecture, runtime and
  maintainer contracts. Use issues, PRs and Git history for dated plans/reports.

## Area Rules

Read only the rules relevant to the touched area:

| Area | Rule |
| --- | --- |
| Backend, runtime, provider, evidence, sessions | [backend](.claude/rules/backend.md) |
| Perfetto UI plugin and committed prebuild | [frontend](.claude/rules/frontend.md) |
| Prompt/strategy assets | [prompts](.claude/rules/prompts.md) |
| Skill/SQL contracts and public pairing | [skills](.claude/rules/skills.md) |
| Source, knowledge, CodeRefs and privacy | [codebase-aware](.claude/rules/codebase-aware.md) |
| Test ownership and verification tiers | [testing](.claude/rules/testing.md) |
| Dependencies, GitNexus, Git and submodules | [git](.claude/rules/git.md) |
| Perfetto upstream, processor and UI assets | [perfetto-sync](.claude/rules/perfetto-sync.md) |
| Packaging and public release | [release](.claude/rules/release.md) |

During development, run the affected owning test tier; use root
`npm run verify:dev` for the combined fast root/backend checks. It is not full
acceptance. Before opening or landing a PR, run root `npm run verify:pr`; release
gates remain separate. Reuse unchanged passing evidence instead of repeating
checks after each edit. See [testing](.claude/rules/testing.md) for selection and
[release](.claude/rules/release.md) for artifact acceptance.
