# Quick Start

[English](quick-start.en.md) | [中文](quick-start.md)

This page selects the shortest startup path. For complete model and proxy configuration, see the [Configuration Guide](configuration.en.md).

## 1. Choose A Distribution

- **Windows desktop users**: prefer the `windows-x64` portable archive. Open the
  [Latest Release](https://github.com/Gracker/SmartPerfetto/releases/latest), download and
  verify SHA256, use Extract All, and run `SmartPerfetto.exe`. Open **Settings → Providers**
  to use a ChatGPT subscription or configure an API key, then load a trace. Follow the complete [Windows guide](windows.en.md).
- **macOS or Linux desktop users**: download the matching `macos-arm64` or
  `linux-x64` portable archive; it bundles Node.js, the backend, the pre-built
  UI, and trace processor. Platform requirements are in
  [Platform Compatibility](../reference/platform-compatibility.en.md).
- **Container deployment**: use Docker Desktop/Engine; Windows uses the WSL2 backend.
- **Terminal or automation**: install the standalone CLI with Node.js 24 via
  `npm install -g @gracker/smartperfetto`, then run `smp doctor`; the CLI has no
  Web UI. See the [CLI Reference](../reference/cli.en.md).
- **Developers**: clone the repository for backend, Skill, or source work. Initialize the
  `perfetto/` submodule only for Perfetto UI plugin development.

## 2. Docker Or Source Users: Clone The Repository

Regular users do not need to initialize the `perfetto/` submodule. The repository already includes a pre-built Perfetto UI bundle.

Step 1: run `git clone https://github.com/Gracker/SmartPerfetto.git`.

Step 2: run `cd SmartPerfetto`.

Initialize the submodule only when you need to modify the AI Assistant frontend plugin.

## 3. Prepare Model Configuration

**Already subscribe to ChatGPT Plus or Pro?** Eligible accounts can use OpenAI models with their subscription allowance, without an API key. On local source or supported portable builds, skip the env setup below and start SmartPerfetto.

1. Open **Settings → Providers → Continue with ChatGPT**.
2. Approve ChatGPT plan usage on OpenAI’s page.
3. Return to SmartPerfetto, choose a model and select **Use this model**. Start a new conversation or open a trace.

See [plan usage and sign-in troubleshooting](configuration.en.md#use-a-chatgpt-plan-locally). Docker, shared deployments and the CLI require separate credentials.

All analysis runs on Pi Agent Core. For **other options**, add a provider in the UI or configure Anthropic, the OpenAI API, a compatible endpoint, Bedrock, Vertex or a custom Pi model through environment variables. Claude Code sign-in alone does not supply credentials. Local OpenAI-compatible endpoints can omit the key.

If you choose env configuration, create the env file:

Step 1: run `cp backend/.env.example backend/.env`.

Step 2: edit `backend/.env`. Uncomment `ANTHROPIC_API_KEY` for direct Anthropic access, uncomment one Claude Code / Anthropic-compatible provider block for compatible providers, use the `OPENAI_*` fields for OpenAI / OpenAI-compatible providers, or use the Pi Agent Core custom section for a full model definition. Pi calls that endpoint with its API and model. An old OpenCode setup migrates to Pi; a Qoder setup must be re-entered with an Anthropic- or OpenAI-compatible endpoint.

`backend/.env.example` includes presets for common Claude-compatible and OpenAI-compatible providers such as DeepSeek, GLM, Qwen, Kimi, Doubao, MiniMax, MiMo, and TokenHub. Pi uses the main model only, so `CLAUDE_LIGHT_MODEL` / `OPENAI_LIGHT_MODEL` have no effect on it. Docker reads the repository-root `.env` file, including both Docker Hub images and local source Docker builds:

Step 1: run `cp .env.example .env`.

Step 2: edit `.env` and uncomment one provider block. Skip this if you will configure the provider in UI Provider Manager, or if you only need a health/UI smoke check; real AI analysis requires one provider source.

If a Provider Manager profile is active in the UI, it overrides `.env` fallback. Confirm the active source in the container startup log, Provider settings, or authenticated `/api/runtime-health`; public `/health` is liveness-only.

## 4. Run with Docker

Use this path when you only want to try SmartPerfetto and do not want to configure a local development toolchain.

Step 1: run `docker compose -f docker-compose.hub.yml pull`.

Step 2: run `docker compose -f docker-compose.hub.yml up -d`.

Open [http://localhost:10000](http://localhost:10000), load a `.pftrace` or `.perfetto-trace` file, then open the AI Assistant panel.

The image already contains the pinned trace processor and committed UI; the host
does not download those runtime assets.

## 5. Run Locally

Use this path for local use, backend debugging, strategy/Skill edits, or pull requests.

Step 1: run `./start.sh`.

`./start.sh` starts the backend and the repository's pre-built Perfetto UI and
reports success only after both HTTP readiness checks pass. On first run it
installs dependencies and downloads the pinned `trace_processor_shell`
prebuilt binary. If your network cannot access Google's artifact bucket,
prefer Docker, or set `TRACE_PROCESSOR_PATH`,
`TRACE_PROCESSOR_DOWNLOAD_BASE`, or `TRACE_PROCESSOR_DOWNLOAD_URL` before
running the script. If a process outside the current checkout owns a configured
port, startup reports its owner and exits instead of killing it.

| Service | Address |
|---|---|
| Perfetto UI | `http://localhost:10000` |
| Backend API | `http://localhost:3000` |
| Backend health | `http://localhost:3000/health` |

The backend starts automatically and the frontend uses the checked-in pre-built UI. Only AI Assistant frontend plugin work requires `git submodule update --init --recursive` followed by `./scripts/start-dev.sh`.

## 6. Docker Or Source Users: First Analysis

1. Open `http://localhost:10000`.
2. If you have not configured a model, open **Settings → Providers** in the home page sidebar. Local source users can follow section 3 to use their ChatGPT plan or add, test and activate an API provider. Docker users need API or cloud credentials.
3. Load a Perfetto trace and open the timeline's AI Assistant.
4. Ask a question, for example `Analyze scrolling jank`.

Common prompts:

- `Analyze startup performance`
- `Is there a CPU scheduling problem?`
- `Analyze this ANR`
- `What is the app package name and main process in this trace?`

If a completed result shows a feedback opportunity, select **Ask the Agent whether to report this**
(shown as **Ask the Agent what I should report or contribute** after a
thumbs-down). The Agent uses that run's persisted evidence to explain whether the
finding is actionable, who owns it, and what contribution could help. After
required answers and sensitive-data review, SmartPerfetto opens only an
unsubmitted GitHub draft. See
[Agent-Assisted GitHub Feedback](agent-assisted-feedback.en.md).

## 7. Required Checks

Pick the smallest validation layer that proves your change. Maintainers and
LLM/agents should first read [Product Surface Rules](../../.claude/rules/product-surface.md)
and [Testing Rules](../../.claude/rules/testing.md):

- Contract / type-only: `cd backend && npx tsc --noEmit` plus the relevant `sparkContracts` tests.
- CRUD-only service: the service's unit test.
- MCP / memory / report / agent runtime: `cd backend && npm run test:scene-trace-regression`.
- Documentation entry, command, or link: `npm run verify:docs`.
- PR landing: `npm run verify:pr`.

Release, npm, Docker, or portable-package changes also need the
[Release Runbook](../reference/release.en.md) and
[Release Rules](../../.claude/rules/release.md).

## 8. Trace Corpus

The repository's [Trace corpus](../../Trace/README.md) separates real cases from reproducible constructed cases. Each real case keeps its trace, analysis results, logs, provenance, and Android/API metadata in one directory. Constructed cases store deterministic overlays on real base traces and cover the current Skill and Strategy inventory.

- Check indexes, hashes, publication approvals, and exact coverage: `npm run trace:validate`
- Build every combined trace: `npm run trace:build`
- Run the full release regression: `npm run trace:regression`

New captures must enter the ignored `.private/` staging area through `import-real`. Run `promote-real` only after recording license, consent, privacy review, and sanitization review. See [Trace/README.md](../../Trace/README.md) for complete commands, the constructed-scenario template, coverage quality levels, and Android-version conventions.
