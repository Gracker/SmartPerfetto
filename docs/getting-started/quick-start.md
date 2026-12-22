# 快速开始

[English](quick-start.en.md) | [中文](quick-start.md)

本页用于选择最短启动路径。更多模型和代理参数见 [配置指南](configuration.md)。

## 1. 选择运行方式

- **Windows 桌面用户**：优先下载 `windows-x64` 免安装包。打开
  [Latest Release](https://github.com/Gracker/SmartPerfetto/releases/latest)，下载并校验
  SHA256，全部解压，运行 `SmartPerfetto.exe`，在首页左侧 **Settings → 模型提供商** 选择 ChatGPT 订阅或配置 API Key，
  再加载 trace。完整步骤见 [Windows 配置与运行指南](windows.md)。
- **macOS 或 Linux 桌面用户**：下载对应的 `macos-arm64` 或 `linux-x64` 免安装包，包内带 Node.js、
  后端、预构建 UI 和 trace processor；平台要求见 [平台兼容与验证边界](../reference/platform-compatibility.md)。
- **容器部署**：使用 Docker Desktop/Engine；Windows 上使用 WSL2 backend。
- **终端或自动化**：用 Node.js 24 安装独立 CLI：`npm install -g @gracker/smartperfetto`，再运行
  `smp doctor` 检查环境；CLI 不带 Web UI，见 [CLI 参考](../reference/cli.md)。
- **开发者**：需要改后端、Skill 或源码时再克隆仓库；只有修改 Perfetto UI 插件时才
  初始化 `perfetto/` submodule。

## 2. Docker 或源码用户：克隆仓库

普通使用不需要初始化 `perfetto/` submodule。仓库已经包含预构建 Perfetto UI。

步骤 1：运行 `git clone https://github.com/Gracker/SmartPerfetto.git`。

步骤 2：运行 `cd SmartPerfetto`。

只有修改 AI Assistant 前端插件代码时，才需要初始化 submodule 并使用开发脚本。

## 3. 准备模型配置

**已有 ChatGPT Plus 或 Pro 订阅？** 符合条件的账号可以直接用订阅额度接入 OpenAI，无需 API Key。使用本机源码版或支持此功能的免安装版时，跳过下方 env 配置，先启动 SmartPerfetto。

1. 打开 **Settings → 模型提供商 → 使用 ChatGPT 登录**。
2. 在 OpenAI 页面授权使用 ChatGPT 套餐额度。
3. 返回 SmartPerfetto，选择模型并点击 **启用此模型**。新建对话或打开 Trace 即可提问。

[查看订阅用量和登录排障](configuration.md#在本机使用-chatgpt-套餐)。Docker、多人部署和 CLI 请使用独立凭据。

分析统一运行在 Pi Agent Core 上。使用**其他接入方式**时，可以在 UI 中添加提供商，或通过环境变量配置 Anthropic、OpenAI API、兼容端点、Bedrock、Vertex 或自定义 Pi 模型。Claude Code 登录态不能替代凭据，本地 OpenAI-compatible 端点可省略 key。

如果选择 env 配置方式，创建 env 文件：

步骤 1：运行 `cp backend/.env.example backend/.env`。

步骤 2：编辑 `backend/.env`。Anthropic 直连时解注释 `ANTHROPIC_API_KEY`；第三方 Claude Code / Anthropic-compatible provider 解注释一个 provider block，只替换 API key/token；OpenAI / OpenAI-compatible provider 使用 `OPENAI_*` 字段；需要完整模型定义时使用 Pi Agent Core custom 配置段。Pi 按该 endpoint 的接口和模型调用；旧的 OpenCode 配置会迁移到 Pi；Qoder 配置需要改填 Anthropic- 或 OpenAI-compatible 端点。

`backend/.env.example` 已经内置 DeepSeek、GLM、Qwen、Kimi、Doubao、MiniMax、MiMo、TokenHub 等常见 Claude-compatible 与 OpenAI-compatible provider 的 Base URL 和推荐主/轻模型；Pi 只使用主模型，`CLAUDE_LIGHT_MODEL` / `OPENAI_LIGHT_MODEL` 对 Pi 不生效。Docker 使用仓库根目录 `.env`，包括 Docker Hub 镜像和本地 source Docker build：

步骤 1：运行 `cp .env.example .env`。

步骤 2：编辑 `.env` 并解注释一个 provider block。如果准备在 UI Provider Manager 里配置 provider，或只做 health/UI smoke check，可以跳过；真正执行 AI 分析必须有一个 provider 来源。

如果 UI 里已经激活了 Provider Manager profile，它会覆盖 `.env` fallback。当前来源可以在容器启动日志、Provider 设置页或带鉴权的 `/api/runtime-health` 中确认；公开 `/health` 只用于存活检查。

## 4. Docker 运行

适合只想试用，不想配置本机开发工具链的场景。

步骤 1：运行 `docker compose -f docker-compose.hub.yml pull`。

步骤 2：运行 `docker compose -f docker-compose.hub.yml up -d`。

打开 [http://localhost:10000](http://localhost:10000)，加载 `.pftrace` 或 `.perfetto-trace` 文件，然后打开 AI Assistant 面板。

Docker image 已包含固定 trace processor 和提交版 UI；不需要宿主机下载这些运行时资产。

## 5. 本地开发运行

适合本地使用、调试后端、改策略/Skill 或提交 PR。

步骤 1：运行 `./start.sh`。

`./start.sh` 会同时启动后端和仓库内置的预构建 Perfetto UI；只有两端都通过 HTTP readiness 后才会报告启动成功。首次启动会安装依赖，并下载 version-pinned 的 `trace_processor_shell` 预编译产物。若当前网络无法访问 Google artifact bucket，优先改用 Docker 方式；或者设置 `TRACE_PROCESSOR_PATH` 指向已有 binary，设置 `TRACE_PROCESSOR_DOWNLOAD_BASE` / `TRACE_PROCESSOR_DOWNLOAD_URL` 指向可信镜像后再运行。若端口被当前 checkout 之外的进程占用，脚本会报告 owner 并退出，不会直接杀掉该进程。服务地址：

| 服务 | 地址 |
|---|---|
| Perfetto UI | `http://localhost:10000` |
| Backend API | `http://localhost:3000` |
| Backend health | `http://localhost:3000/health` |

后端会自动启动，前端使用仓库内的预构建 UI。只有修改 AI Assistant 前端插件时，才需要 `git submodule update --init --recursive` 后运行 `./scripts/start-dev.sh`。

## 6. Docker 或源码用户：第一次分析

步骤 1：打开 `http://localhost:10000`。

步骤 2：如果还没有配置模型，打开首页左侧 **Settings → 模型提供商**。本机源码版可按第 3 节使用 ChatGPT 订阅，也可以添加、测试并激活 API 提供商。Docker 请使用 API 或云平台凭据。

步骤 3：加载 Perfetto Trace，打开时间线的 AI Assistant。

步骤 4：输入问题，例如 `分析滑动卡顿`。

常用问题：

- `分析启动性能`
- `CPU 调度有没有问题？`
- `帮我看看这个 ANR`
- `这个 trace 的应用包名和主要进程是什么？`

分析完成后，如果结果旁出现反馈机会提示，可以点击 **让 Agent 帮我判断是否应反馈**（对该结果点过 👎 之后显示为 **让 Agent 分析我该反馈或贡献什么**）。Agent 会
结合该次运行的持久化证据说明是否值得反馈、归属哪个模块、可以贡献什么；用户回答必要
问题并完成敏感信息复核后，SmartPerfetto 只打开未提交的 GitHub 草稿。详见
[Agent 辅助 GitHub 反馈](agent-assisted-feedback.md)。

## 7. 必要检查

按改动类型选择最小测试层。维护者和 LLM/Agent 需要先读
[产品面规则](../../.claude/rules/product-surface.md) 和
[测试规则](../../.claude/rules/testing.md)：

- Contract / 纯类型：`cd backend && npx tsc --noEmit` + 相关 sparkContracts 单测
- CRUD-only service：该 service 的单测
- 触 mcp / memory / report / agent runtime：运行 `cd backend && npm run test:scene-trace-regression`
- 文档入口、命令或链接：运行 `npm run verify:docs`
- PR landing：`npm run verify:pr`（强制全量）

发布、npm、Docker 或免安装包相关改动还需要读
[发布手册](../reference/release.md) 和
[发布规则](../../.claude/rules/release.md)。

## 8. Trace 案例库

仓库的 [Trace 案例库](../../Trace/README.md) 分为真实案例和可复现构造案例。真实案例按“一例一目录”保存 trace、分析结果、日志、来源和 Android/API 元数据；构造案例保存真实 base trace 上的确定性 overlay，并覆盖当前全部 Skill 与 Strategy。

- 检查索引、哈希、发布审批和精确覆盖：`npm run trace:validate`
- 构建所有组合 trace：`npm run trace:build`
- 运行完整发布回归：`npm run trace:regression`

新抓取的真实 trace 必须先用 `import-real` 进入被 Git 忽略的 `.private/` 暂存区。完成许可、同意记录、隐私和脱敏审查后，再显式执行 `promote-real`。完整命令、构造场景模板、覆盖质量分级和 Android 版本约定见 [Trace/README.md](../../Trace/README.md)。
