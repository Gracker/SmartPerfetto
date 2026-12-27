# 配置指南

[English](configuration.en.md) | [中文](configuration.md)

**OpenAI 支持两种接入方式。** 本机 Web UI 可直接使用 [ChatGPT 订阅额度](#在本机使用-chatgpt-套餐)，无需 API Key。按 API 单独计费时，配置 OpenAI API Key。两种方式都由 Pi Agent Core 执行分析。已有 Claude Code 登录态或仅填写 Base URL 都不代表模型已配置。

Windows 免安装包用户先按 [Windows 配置与运行指南](windows.md) 完成下载、解压和启动，
再使用本页的 Provider 字段。不要为普通 Windows 使用流程照抄 Unix 源码命令。

## 先回答：应该配置哪个 Runtime？

Pi Agent Core 是唯一的分析 runtime。你配置的是**模型 endpoint**：Pi 调用该 endpoint 的
接口（Anthropic Messages、OpenAI Responses/Chat Completions、Bedrock 或 Vertex）、模型 ID
和凭据形式。第一次配置只选一个来源：

| 你现在有什么 | 推荐选择 | 需要配置 |
|---|---|---|
| 本机有符合条件的 ChatGPT 订阅 | [使用 ChatGPT 登录](#在本机使用-chatgpt-套餐) | 授权使用套餐额度并选择模型，无需 API Key |
| 已有模型厂商密钥，想在界面中配置 | UI Provider Manager | 在 **模型提供商** 中添加密钥，测试后激活 |
| Anthropic API key 或 Claude/Anthropic-compatible provider | Anthropic-compatible endpoint | `ANTHROPIC_*` + `CLAUDE_*` |
| OpenAI API key、Ollama 或 OpenAI-compatible provider | OpenAI-compatible endpoint | `OPENAI_*`（`OPENAI_AGENTS_PROTOCOL` 选择 `responses` 或 `chat_completions`） |
| AWS Bedrock 或 Google Vertex | 云厂商 endpoint | Provider Manager 的 Bedrock/Vertex profile，或 `CLAUDE_CODE_USE_BEDROCK` / `CLAUDE_CODE_USE_VERTEX` env |
| 完整的 Pi model 配置 | 显式 Pi 模型 | custom Provider Manager profile 的 `piAgentCoreModelJson`，或 `SMARTPERFETTO_PI_AGENT_CORE_MODEL_JSON` |

### 在本机使用 ChatGPT 套餐

符合条件的 ChatGPT Plus、Pro 用户可以用订阅额度调用 OpenAI 模型。请使用本机源码版或包含 **使用 ChatGPT 登录** 的免安装版。Pi 直接调用 OpenAI Responses API，无需安装 Codex CLI、导入本机工具配置或填写 `OPENAI_*` 变量。

1. 打开 **Settings → 模型提供商 → 使用 ChatGPT 登录**。已加载 Trace 时，可从时间线的 **AI Assistant 设置 → Providers** 进入。
2. 在 OpenAI 页面登录，并**允许 SmartPerfetto 使用 ChatGPT 套餐额度**。只登录账号还不能使用额度。如果浏览器拦截了弹窗，点击 **打开授权页**。
3. 五分钟内返回 SmartPerfetto，从账号可用的模型列表中选择一个，点击 **启用此模型**。这一步会直接激活配置。
4. 确认页面显示 **正在使用 ChatGPT 套餐** 和模型名称。新建对话或加载 Trace 即可提问。已有会话保留原提供商绑定。

**分析和连接测试都会消耗套餐额度**，并将所需内容发送给 OpenAI。点击 [管理用量](https://chatgpt.com/settings/usage) 可查看限额及是否允许使用额外付费额度。套餐请求受限时，SmartPerfetto 不会自动切换到付费 API Key。详见 [OpenAI 套餐用量说明](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites)。

**找不到登录按钮时**，先确认版本已包含此功能。请使用启动器给出的本机地址（`127.0.0.1` 或 `localhost`）和默认工作区。Docker、多人部署、CLI 和无人值守任务不能使用这份授权。

后端在本机加密保存令牌，按需续期。只有授权时使用的浏览器可以使用这份额度。

- **重新登录**时请使用原账号。更换浏览器或清除网站数据后需要重新登录。安全存储不可用时，请检查系统钥匙串。
- **退出登录**会清除本机令牌并尝试远端撤销。如未确认撤销，请在 ChatGPT 设置中断开连接。
- **更换账号**时，先退出登录，切换到其他提供商或 **系统默认**，再点 **移除账号** 并重新登录。

### 从旧 runtime 迁移

Claude Agent SDK 与 OpenAI Agents SDK 已不再可选，OpenCode 和 Qoder Agent SDK 引擎已删除；
现有配置自动迁移，不需要手动修改：

- **Provider profile**：读取时把旧 `agentRuntime` 映射为 `pi-agent-core`，并记录原 runtime
  使用的 endpoint（`apiSurface`：`claude` 或 `openai`）。Pi 继续调用同一个 Base URL、同一个
  模型 ID，并保持原凭据形式：`claudeApiKey` / Anthropic 官方 key 发 `x-api-key`，双端点
  provider 的共享 key 与 `claudeAuthToken` 发 `Authorization: Bearer`，OpenAI-compatible key
  发 Bearer。迁移只改 runtime 字段并删除 OpenCode/Qoder 专用字段，不保存合成的模型 JSON；
  下一次正常保存时写回。显式填写的 `piAgentCoreModelJson` 仍是最高优先级的覆盖。
- **`.env`**：`SMARTPERFETTO_AGENT_RUNTIME` 的旧值（`claude-agent-sdk`、`openai-agents-sdk`、
  `opencode`、`qoder-agent-sdk`）仍被接受，统一映射为 Pi，并在日志与 `smp doctor` 中提示一次
  废弃；建议删除该变量。`ANTHROPIC_*`、`OPENAI_*`、Bedrock 和 Vertex env 会被换算成 Pi 模型。
- **已有会话**：恢复时若 provider 配置、请求地址、模型和授权指纹都未变化，会话会重新绑定到
  Pi 并记录一条连续性说明；任何一项变化都按原有规则提示新建会话。
- **模型元数据**：pi-ai 内置目录在同一 host、同一接口下有该模型时使用目录；否则按原接口合成，
  上下文默认 128000 token，输出上限 Anthropic/Bedrock/Vertex 为 32000、OpenAI 接口为 16384，
  费用记为 0（只用于展示，不参与任何门控）。

需要人工处理的少数情况：

- OpenCode 的 model JSON 若没有 OpenAI-compatible `baseURL`，或 Qoder profile（使用 Qoder
  自己的服务）：Pi 无法换算，保持显式报错，需要在 Providers 中填写 Base URL、key 和模型后保存。
- Bedrock 和 Vertex 的凭据来源与原 Claude runtime 一致：Bedrock 依次使用 bearer token、
  `AWS_PROFILE`、显式 access key；只用 `.env` 配置且都没有指定时，使用本机的 AWS SDK
  默认凭据链。Provider Manager 里的 Bedrock profile 必须明确填写其中一种凭据，不会落到
  服务器自身的 AWS 身份上。Vertex 有 `GOOGLE_APPLICATION_CREDENTIALS` 时用该文件，否则用
  Google ADC；未设置 `CLOUD_ML_REGION` 时与 Claude Code 一样默认 `us-east5`，并支持
  `us`/`eu` 多区域和 `ANTHROPIC_VERTEX_BASE_URL`。按模型设置的 `VERTEX_REGION_*` 会被
  明确报告，需要改用 `CLOUD_ML_REGION`。凭据在进程内解析成显式 key 后才交给 Pi；进程
  env 中不属于当前选中配置的 AWS 凭据链变量会直接报错。
- 自己填写的 Pi model JSON 不能指定 AWS profile 或默认凭据链，请改在 Bedrock profile 中填写。
- Claude 专用调优（effort、预算、sub-agent）不再生效。

如果一个第三方 provider 同时给了 Claude-compatible 和 OpenAI-compatible 两组 endpoint，UI 里可以保存两组地址和同一个共享 key，但运行时仍只会激活其中一侧。只用 `.env` 时，解注释 Claude-compatible block 或 OpenAI-compatible block 其中一个；不要为了“更完整”把两边都打开。

Perfetto UI 的 AI Assistant 设置面板包含 `Connection`、`Providers`、`Codebases` 和
`自进化 / Evolution`。前两页分别配置 SmartPerfetto 后端和模型 provider profile；
Codebases 管理 code-aware 数据源；自进化页只操作当前已保存后端的受控
Self-Evolution 工作流。`Connection` 页里的高级 backend auth token 是可选项，只在后端
启动时设置了 `SMARTPERFETTO_API_KEY` 才需要填写；它不是第三方大模型 provider key。
模型 provider 凭证可以来自下面的后端/Docker env 文件，也可以
通过前端 `Providers` 页写入后端 Provider Manager。

如需**通过 API Key 添加提供商**，请按以下步骤操作。使用 [ChatGPT 订阅](#在本机使用-chatgpt-套餐)可跳过这一节。

1. 启动 SmartPerfetto；免安装包使用启动器打印的实际 `Open:` 地址，Docker 默认打开 `http://localhost:10000`。
2. 无需导入 Trace。在首页左侧打开 **Settings → 模型提供商**，或从顶栏 **AI Assistant** 进入 **AI 对话**，然后点 **模型提供商 → 添加提供商**。Trace 已打开时，仍可从时间线 **AI Assistant 设置 → Providers** 管理配置。
3. 选择 provider，填写 **API Key**。名称、官方连接地址和模型已预填，通常可以直接保存；需要换模型时，可从建议中选择或直接输入模型 ID。
4. 点击 **Create Provider**。这一步只是保存 profile。
5. 回到 provider 列表，先点插头图标测试连接，再点击 provider 行或在输入框旁的 provider switcher 里选择它来激活。
6. 用带鉴权的 `/api/runtime-health` 验证。`aiEngine.credentialSource=provider-manager` 表示 UI provider 已经生效；`env-or-default` 表示仍在使用 env/默认配置；是否已配置凭据需检查 `aiEngine.configured`。公开 `/health` 只用于存活检查。

模型 Key 缺失、过期或被供应商拒绝时，在当前后端网页打开 **模型提供商**，更新供应商凭据、地址和模型，再保存、测试并激活。Bedrock 和 Vertex 使用各自的云认证字段。如果管理窗口本身无法连接受保护的 SmartPerfetto 后端，先按部署要求登录，或在时间线的 **AI Assistant 设置 → Connection** 保存后端凭证。修改 env 文件后重启对应后端、容器或 CLI。切换配置后新建分析会话。

active Provider Manager profile 会覆盖 `.env`。如果希望 `.env` 修改重新生效，在 provider switcher 里选择 `System Default`，或在设置里停用 active provider。

### 内置模型选项

在 **Providers** 中创建或编辑配置时，模型输入框会读取当前后端目录作为建议。可清空后
搜索并选择，也可直接填写尚未收录的新模型 ID；不需要改成 Custom Provider。保存后
再次编辑会显示原有 ID，轻量模型和子 Agent 模型也支持直接输入。模型 ID 大小写保持
不变，仅移除首尾空格；是否实际可用由供应商验证。

常用表单只显示供应商、密钥和主模型。**高级设置**中可修改显示名称、轻量模型、子 Agent
模型、连接覆盖项及调优参数，默认折叠；展开或收起不会清除已保存值。
Custom、Bedrock、Vertex 等需要额外配置的入口仍显示其必要字段。

新建配置自动使用模板默认值，优先选择供应商当前提供的通用、轻量或自动路由型号。
主模型与轻量模型可以相同；Custom 未填写轻量模型时使用主模型。Pi 只有一个模型，轻量模型对 Pi 不生效。更新后端后重新打开
设置即可获取新选项和新建默认值；编辑或克隆已有配置不会被新模板覆盖，会话绑定也
不会改变。选择新模型后保存配置，再测试连接。建议项来自公开目录，实际权限
仍由账号、套餐和地区决定；标记为 Experimental 或 Preview 的型号属于实验或预览版本。

编辑或克隆已保存的 **Provider** 时，后端会使用该 provider 自己的凭据，尝试读取其
OpenAI-compatible `/models`、Anthropic `/v1/models` 或 Ollama `/api/tags` 目录。
结果按 workspace、provider ID、端点、协议和凭据指纹隔离缓存 6 小时，只合并到该
provider 的模型建议；目录不支持、超时或认证失败时静默回退静态预置，不影响连接健康状态。
未保存的新配置没有可安全复用的后端凭据，首次创建仍使用静态预置或手动 ID；保存后
重新编辑即可看到该配置实际返回的新型号。Bedrock 和 Vertex 没有走上述通用 HTTP 目录，
继续使用经官方文档核对的静态选项。

不同入口的模型 ID 不能互换。例如 Kimi 平台使用 `kimi-k3`，Kimi Code 使用 `k3` /
`k3-256k`；国际 Qwen Coding Plan 只提供其套餐清单内的型号，不能直接使用通用 API 的
Qwen 3.8 系列。参考 [Kimi Code 模型配置](https://www.kimi.com/code/docs/en/kimi-code/models.html)
和 [国际 Qwen Coding Plan](https://www.alibabacloud.com/help/en/model-studio/coding-plan)。

旧选项可能为兼容已有配置而保留，不代表供应商仍在服务。例如 Kimi 平台的
`kimi-k2.5` 已退役，需手动切换到新模型，详见 [Kimi 模型目录](https://platform.kimi.ai/docs/models)。
套餐目录也可能调整；连接失败时核对当前套餐，而不是仅根据模型名称判断支持情况。

华为 MaaS 使用 OpenAI runtime 时，新建配置预设
`https://api.modelarts-maas.com/openai/v1`。已有配置若仍使用旧 `/v1`，需在 Providers
中手动修改 Base URL；旧接口不再扩展新模型。Claude runtime 的 `/anthropic` 地址保持
不变。地址和支持模型见 [华为 OpenAI 兼容接口](https://support.huaweicloud.com/model-call-maas/model-call-021.html)。

维护者只在 `backend/src/services/providerManager/templates.ts` 的统一目录补充模型，
按每个模板的 endpoint、地区和套餐核对官方 API ID，并在对应条目旁保留来源链接。
这里只列适用于文本分析和工具调用的型号；图像生成、语音、Embedding 等专用接口不属于
分析模型选项。默认值调整只影响新建配置，通过模板和 Provider API 测试验证；新增选项
不等于完成了真实供应商的完整 Agent 调用验收。`Provider Model Catalog` GitHub Actions
每周使用仓库已配置的 provider secrets 查找目录中新出现的候选型号；缺少凭据的供应商
明确跳过，发现候选只创建或更新 issue，不会把外部返回自动写入 `main`。当前凭据看不到
某个预置只记录为账号、套餐、地区或网关可见性，不据此判定模型退役。

预置的 Base URL 来自 provider 公开信息和公开文档，不保证对所有账号、套餐、地区长期正确。很多 provider 的入口会按地区、申请国家、套餐或专属控制台域名变化，例如新加坡区、国内区、国际区可能不同。如果连接、流式输出或 tool/function calling 出错，先到 provider 控制台核对 Base URL、模型 ID 和协议类型；确认是公开 preset 错误后，建议提交 issue 或 PR 修正。

如果选择本地源码的 env 文件路径，后端读取 `backend/.env`。推荐从模板开始：

```bash
cp backend/.env.example backend/.env
```

如果选择 Docker 的 env 文件路径，Docker Hub 镜像和本地 source Docker build 都读取仓库根目录 `.env`：

```bash
cp .env.example .env
```

## Self-Evolution（默认关闭）

Self-Evolution 不会因为已有反馈或已配置 provider 自动启用。源码当前只读取下面两个
Self-Evolution 专用开关：

```bash
# 允许人工显式触发 public feedback 策展、固定 paired evaluation 和提案审阅。
SELF_EVOLUTION_ENABLED=true

# 允许人工 apply/revert；必须同时启用上面的总开关。
SELF_EVOLUTION_APPLY=true
```

两个开关默认都是 `false`。只启用 `SELF_EVOLUTION_ENABLED` 可以策展、运行 gate、
接受/拒绝与查看结果，但不能 apply/revert。`SELF_EVOLUTION_APPLY=true` 还要求通用
user data root 可写、位于程序包之外并满足当前分发方式的持久化检查；否则启动会把
effective apply 降为关闭，API 返回 `503`，不会退回包内临时目录。

设置后重启后端，在 **AI Assistant Settings → 自进化 / Evolution** 查看 requested /
effective 状态。操作权限独立使用 `self_evolution:read`、`curate`、`export`、`apply`
和 `revert`。private feedback 永远不进入策展；贡献包只写本地且不会自动上传。
外部 L2 judge 当前未配置，也没有额外环境变量；未来接入必须逐次明确授权。
从默认关闭到 apply/revert、重启对账和 fail-closed 的完整验收步骤见
[Self-Evolution 使用与验收](self-evolution.md)。

Agent 辅助 GitHub 反馈不需要 `SELF_EVOLUTION_*` 开关。它默认使用
`https://github.com/Gracker/SmartPerfetto/issues/new` 生成未提交草稿。自托管 fork
可以把下面变量设为自己的 HTTPS Issue 新建地址：

```bash
SMARTPERFETTO_EXTERNAL_ISSUE_URL=https://github.example.com/org/repo/issues/new
```

该变量不是 GitHub API token，也不会启用自动提交。Agent review 只复用源 run
固定的 provider/runtime；provider pin 缺失或变化时明确降级。完整边界见
[Agent 辅助 GitHub 反馈](agent-assisted-feedback.md)。

npm CLI 不使用 Web UI 的 `Connection` 配置。CLI Provider store 默认是
`~/.smartperfetto/runtime/data/providers.json`，源码 Web 后端默认是
`backend/data/providers.json`。只有两个进程显式使用同一个
`SMARTPERFETTO_BACKEND_DATA_DIR` 时，网页 Provider profile 才会作用于 CLI。
手工编辑后若 `providers.json` 不是合法的 Provider 数组（JSON 语法错误、缺少或重复
`id` 等），后端照常启动，但不会用空列表覆盖它：Providers 页和 `smp provider list`
提示文件无法读取，所有新增、修改、激活、停用和删除都返回
`provider_store_unreadable`。跟随 active provider 或绑定某个 profile 的分析同样以该
code（HTTP 409）拒绝，而不是回落到 `.env`：文件里可能配置的是另一个网关或账号，
此时 active provider 是“未知”而不是“没有”。`/health` 与 `smp doctor` 会报告 AI
未配置。显式选择系统默认配置（`providerId: null`）的请求或会话仍按 `.env` 运行。
修复或移走该文件后刷新即可恢复，无需重启。
第一次用 CLI 时，推荐运行：

```bash
smp config init
```

它会创建 `~/.smartperfetto/env`。没有显式传 `--env-file` 时，CLI 先读取包内/源码目录的 `backend/.env`，再读取 `~/.smartperfetto/env`，后者覆盖前者；如果传了 `--env-file /path/to/env`，CLI 只读取这个文件。CLI 的数据目录（会话、trace 副本、`env`）默认是 `~/.smartperfetto`，可用 `--session-dir <path>` 或环境变量 `SMARTPERFETTO_HOME` 改到别处，前者优先。CLI 配置方式仍然遵守同一条规则：选择一个 runtime block，不要把所有 block 都打开。`smp provider list` 和 `smp provider test <providerId>` 只能检查当前 CLI store 中已有的 profile；CLI 当前不提供 Provider profile 的 add、edit 或 activate 命令。

## Codebase 选择与 Provider 授权

**设置 → 源码库** 中的注册项不会自动附加到分析。每轮在输入框旁的“本轮分析上下文”中显式
选择源码库和 `仅定位`（`metadata_only`）/ `发送正文`（`provider_send`）模式；CLI 用
`--codebase-id` 与 `--code-aware`。注册且仍可访问的 live root 无需索引就能有界搜索；
构建索引是可选加速。

`metadata_only` 只允许定位相对文件、行号和引用 `id`。`provider_send` 需要该源码库已获
正文授权，且目标文件位于授权范围内。注册本身不能授权：`POST /api/rag/codebases/register`
带 `sendToProvider: true` 会返回 400 `CODEBASE_CONSENT_DISCLOSURE_REQUIRED`。正文授权只能在
审阅服务端给出的披露范围（包含路径、排除规则、语言）之后授予：Web 点 **允许发送正文** →
**确认允许**（“添加并用于分析”在注册后直接进入这一步），CLI 用
`smp codebase authorize-content <id>` 查看披露与 token、再用 `--confirm <token>` 授予。之后放宽路径范围或
新增语言都不会自动扩大授权，需要重新审阅并确认。

改变已选源码库授权的操作（授予或撤销正文授权、保存范围、删除）会改变本轮分析上下文的授权
指纹：下一轮分析换用新的后端 session，对话模式要求重新开始对话，防止新旧权限混用。重建索引、
接受索引候选、未选源码库的变化以及内容相同的重复提交都不会重置会话。运行中撤销授权会终止
该 run。

部署者可设置 `SMARTPERFETTO_CODE_AWARE=off` 整体关闭源码分析：源码工具不再注册，带
`codebaseIds` 的请求返回 409 `FEATURE_DISABLED`，Web 上下文弹层显示“后端已关闭源码分析”。详细管理、回执与证据
语义见 [Code-Aware Analysis](code-aware-analysis.md)。

## LLM 配置

SmartPerfetto 后端只有一个 runtime：`pi-agent-core`。它复用共享 prompt、SQL/Skill、
plan/hypothesis 和 finalization/report 管线；后端只在需要时动态加载
`@earendil-works/pi-agent-core`，不会启用 `.pi` project discovery、package extension、shell
tool 或 file tool。模型 endpoint 来自 Provider Manager profile、`.env` 中的 Anthropic/OpenAI/
Bedrock/Vertex 变量，或显式 Pi model JSON。

配置 OpenAI-compatible endpoint 不需要安装或登录 Claude Code；配置 Anthropic endpoint 也不需要 OpenAI key，但本机 Claude Code 登录态不能替代显式凭据。真实模型路径应通过启动/滑动 E2E 验证分析质量；fake-stream 只用于 smoke/test，不能代表等价分析效果。

模型来源的优先级是：请求/会话里的 `providerId`、Provider Manager 当前 active provider、最后是 `.env`。只用 `.env` 时，若同时存在 Anthropic 与 OpenAI 两类变量，按原规则选择：`SMARTPERFETTO_AGENT_RUNTIME=openai-agents-sdk`（已废弃但仍被读取）选 OpenAI 一侧，否则有 Anthropic key/token、Bedrock 或 Vertex 时选 Anthropic 一侧，再否则使用 `OPENAI_*`。首次配置不要同时启用 `ANTHROPIC_*` 和 `OPENAI_*`。active Provider Manager profile 会覆盖 `.env` fallback；当前来源可通过带鉴权的 `/api/runtime-health` 中的 `aiEngine.credentialSource` 和 `aiEngine.providerOverridesEnv` 确认。

Perfetto UI 的 Provider Management 支持把同一个 provider 的两组端点一起保存：`claudeBaseUrl` / `claudeApiKey` / `claudeAuthToken` 对应 Anthropic-compatible 接口，`openaiBaseUrl` / `openaiApiKey` / `openaiProtocol` 对应 OpenAI-compatible 接口；`apiSurface`（`claude` 或 `openai`）记录 Pi 调用哪一侧，未设置时按 provider 类型的原默认侧（双端点 provider 为 Anthropic 一侧）。API 只为每种 provider 返回 `supportedRuntimes: ["pi-agent-core"]`；写入旧 runtime 值会记录警告并按上面的迁移规则落到 Pi。custom provider 还可以填写 `piAgentCoreModelJson` 以及可选 module path / system prompt，作为显式覆盖。切换 provider 会开启新的 session。

把 provider 的 `apiSurface` 切换到另一个 host，或修改 endpoint 的 origin 时，需要重新填写或清除该 provider 的凭据，否则保存会被拒绝，避免把已保存的 key 发给另一台主机。

Enterprise 模式下，Provider Manager 的远端端点默认必须是公网 HTTPS，并会校验 DNS
解析结果；重定向也必须保持同源。确实需要访问经过审计的内网 Ollama/网关时，使用
`SMARTPERFETTO_PROVIDER_PRIVATE_ENDPOINT_ALLOWLIST` 配置精确 origin（协议、主机、端口），
多个 origin 用逗号分隔。该配置不接受 wildcard 或 URL path，也不应扩大为整个私网网段。

DeepSeek、Qwen、Kimi、MiMo、TokenHub、MiniMax、StepFun、SiliconFlow 和 custom gateway 这类双端点 provider，在 UI 里会显示共享 Provider API Key 和可选的 runtime 专用 key override。如果同一个 key 两边都能用，只填共享 key。只有明确要在 Claude-compatible URL 和 OpenAI-compatible URL 之间切换时，才改 SDK Runtime。

已创建的分析 session 会固定当时使用的 credential source。也就是说，一个用 Provider A 创建的 session 恢复后仍尝试使用 Provider A；一个用 `.env` fallback 创建的 session 恢复后不会因为后来设置了 active provider 就改用该 provider。

直连 Anthropic API 时，显式配置 API key：

```bash
ANTHROPIC_API_KEY=your_anthropic_api_key_here
```

已经提供 Claude Code / Anthropic 兼容端点的第三方模型，可以从 `backend/.env.example` 里的预置 provider block 开始配置。通常只需要替换 API key/token，并保留 SmartPerfetto 的模型变量名；如果你的账号控制台给出不同 Base URL，以控制台为准：

```bash
ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
ANTHROPIC_AUTH_TOKEN=sk-your-deepseek-key
CLAUDE_MODEL=deepseek-v4-pro
CLAUDE_LIGHT_MODEL=deepseek-flash
```

小米 MiMo Token Plan 示例。下面两段是二选一，不要同时复制到同一个 env 文件里。

```bash
# Anthropic-compatible / Claude SDK
ANTHROPIC_BASE_URL=https://token-plan-sgp.xiaomimimo.com/anthropic
ANTHROPIC_API_KEY=your_xiaomi_mimo_api_key_here
CLAUDE_MODEL=mimo-v2.5-pro
CLAUDE_LIGHT_MODEL=mimo-v2.5
```

```bash
# OpenAI-compatible / OpenAI Responses 或 Chat Completions
OPENAI_BASE_URL=https://token-plan-sgp.xiaomimimo.com/v1
OPENAI_API_KEY=your_xiaomi_mimo_api_key_here
OPENAI_AGENTS_PROTOCOL=chat_completions
OPENAI_MODEL=mimo-v2.5-pro
OPENAI_LIGHT_MODEL=mimo-v2.5
```

当前模板内置的国内主流 Anthropic-compatible / Claude Code-compatible 和 OpenAI-compatible 入口只是公共信息 preset。Provider 模型目录、Base URL 和套餐权限会变化；如果你的账号控制台列出的模型 ID 或专属域名不同，以控制台为准替换对应字段。

下面的表是手动 env 配置和排障参考，不是需要逐项配置的清单。Provider Manager 中可以把同一个 provider 的 Anthropic-compatible URL、OpenAI-compatible URL 和共享 API key 一起预置；`apiSurface` 决定 Pi 使用 Anthropic-compatible URL 还是 OpenAI-compatible URL。

| Provider | Claude / Anthropic-compatible Base URL | OpenAI-compatible Base URL | 推荐主模型 | 推荐轻模型 |
|---|---|---|---|---|
| DeepSeek | `https://api.deepseek.com/anthropic` | `https://api.deepseek.com/v1` | `deepseek-v4-pro` | `deepseek-flash` |
| GLM / 智谱 | `https://open.bigmodel.cn/api/anthropic` | `https://open.bigmodel.cn/api/paas/v4` | `glm-5-turbo` | `glm-4.7-flashx` |
| Qwen / 百炼按量 | `https://dashscope.aliyuncs.com/apps/anthropic` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen3.7-plus` | `qwen3.6-flash` |
| Qwen Coding Plan | `https://coding-intl.dashscope.aliyuncs.com/apps/anthropic` | `https://coding-intl.dashscope.aliyuncs.com/v1` | `qwen3-coder-plus` | `qwen3-coder-plus` |
| Kimi Code 会员 | `https://api.kimi.com/coding/` | `https://api.kimi.com/coding/v1` | `kimi-for-coding` | `kimi-for-coding` |
| Kimi / Moonshot 平台 | `https://api.moonshot.cn/anthropic` | `https://api.moonshot.cn/v1` | `kimi-k2.7-code-highspeed` | `kimi-k2.7-code-highspeed` |
| Doubao / 火山方舟 Coding Plan | `https://ark.cn-beijing.volces.com/api/coding` | `https://ark.cn-beijing.volces.com/api/coding/v3` | `doubao-seed-2.0-code` | `doubao-seed-2.0-code` |
| MiniMax 国内 | `https://api.minimaxi.com/anthropic` | `https://api.minimaxi.com/v1` | `MiniMax-M3` | `MiniMax-M3` |
| 小米 MiMo Token Plan | `https://token-plan-sgp.xiaomimimo.com/anthropic` | `https://token-plan-sgp.xiaomimimo.com/v1` | `mimo-v2.5-pro` | `mimo-v2.5` |
| 腾讯 TokenHub Token Plan | `https://api.lkeap.cloud.tencent.com/plan/anthropic` | `https://api.lkeap.cloud.tencent.com/plan/v3` | `tc-code-latest` | `tc-code-latest` |
| 腾讯 TokenHub Coding Plan | `https://api.lkeap.cloud.tencent.com/coding/anthropic` | `https://api.lkeap.cloud.tencent.com/coding/v3` | `tc-code-latest` | `tc-code-latest` |
| 腾讯混元 legacy | `https://api.hunyuan.cloud.tencent.com/anthropic` | `https://api.hunyuan.cloud.tencent.com/v1` | `hunyuan-2.0-thinking-20251109` | `hunyuan-2.0-instruct-20251111` |
| 百度千帆 | `https://qianfan.baidubce.com/anthropic` | `https://qianfan.baidubce.com/v2` | `deepseek-v3.2` | `deepseek-v3.2` |
| 阶跃星辰 Step Plan | `https://api.stepfun.com/step_plan` | `https://api.stepfun.com/step_plan/v1` | `step-3.7-flash` | `step-3.5-flash` |
| 硅基流动 | `https://api.siliconflow.com/` | `https://api.siliconflow.com/v1` | `Qwen/Qwen3-235B-A22B-Instruct-2507` | `Qwen/Qwen3-30B-A3B-Instruct-2507` |
| 华为云 ModelArts MaaS | `https://api.modelarts-maas.com/anthropic` | `https://api.modelarts-maas.com/v1` | `deepseek-v4-pro` | `deepseek-v4-flash` |

Provider 官方文档可能写 `ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_HAIKU_MODEL`，但 SmartPerfetto 后端使用 `CLAUDE_MODEL` / `CLAUDE_LIGHT_MODEL`。模型必须稳定支持流式输出和 tool/function calling。
如果百度千帆的自定义应用要求额外 `appid` header，请使用千帆默认 appid，或在前面加一层自定义网关；SmartPerfetto env 文件目前不会注入任意 provider header。

**按 OpenAI API 单独计费**时，使用以下配置。使用 [ChatGPT 订阅额度](#在本机使用-chatgpt-套餐)请跳过此段。

```bash
OPENAI_API_KEY=sk-your-openai-key
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_AGENTS_PROTOCOL=responses
OPENAI_MODEL=gpt-5.4-mini
OPENAI_LIGHT_MODEL=gpt-5.4-mini
```

官方 OpenAI 直连应保持 `OPENAI_AGENTS_PROTOCOL=responses`。`chat_completions` 是兼容网关兜底，不是官方 OpenAI 的推荐路径。两种协议都不会续接之前的 provider response：每个问题都从新的模型上下文加 SmartPerfetto 有界的 typed history 开始。

主分析可选 `OPENAI_ANALYSIS_REASONING_EFFORT=low`；省略时保留服务商默认。可配置 `none/minimal/low/medium/high/xhigh/max`，实际合法组合由所选模型、接口和当前 SDK 决定。GLM 5.3 Flash 强制思考，不能设置 `none`；已识别的 DeepSeek Chat 将 `none` 映射为关闭思考。当前 adapter 仅在已识别且支持的 Chat 接口支持显式 `max`，未知网关和 Responses 的 `max` 暂不支持。此变量只作用于主分析和普通续写，不覆盖分类或超时收尾。切换后新建会话；active Provider Manager 的隔离配置优先于 ambient env。较低强度可能改变准确性，应按实际任务验证，不能凭 Flash 型号推断时延。

Ollama 或 OpenAI-compatible gateway 走 Chat Completions 协议：

```bash
OPENAI_BASE_URL=http://localhost:11434/v1
OPENAI_API_KEY=ollama
OPENAI_AGENTS_PROTOCOL=chat_completions
OPENAI_MODEL=qwen3:30b
OPENAI_LIGHT_MODEL=qwen3:30b
```

如果第三方 provider 同时提供 Anthropic-compatible 和 OpenAI-compatible endpoint，Provider Manager 里应同时填写两组 Base URL；`apiSurface` 决定 Pi 调用哪一侧。只用 `.env` 时，同一时刻只启用一侧：Anthropic-compatible 走 `ANTHROPIC_*` + `CLAUDE_*` 变量；OpenAI-compatible 走 `OPENAI_*` 变量。

Pi Agent Core：

```bash
SMARTPERFETTO_PI_AGENT_CORE_MODEL_JSON='{"id":"your-model-id","name":"Your Model","api":"openai-responses","provider":"openai","baseUrl":"https://api.openai.com/v1","reasoning":false,"input":["text"],"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"contextWindow":128000,"maxTokens":4096,"apiKeyEnv":"OPENAI_API_KEY"}'
# 可选：本地 checkout 或解包后的 npm package
# SMARTPERFETTO_PI_AGENT_CORE_MODULE_PATH=/absolute/path/to/@earendil-works/pi-agent-core/dist/index.js
# 可选 runtime-level prompt；SmartPerfetto 分析契约仍来自 strategies
# SMARTPERFETTO_PI_AGENT_CORE_SYSTEM_PROMPT=
```

`SMARTPERFETTO_PI_AGENT_CORE_MODEL_JSON` 应是 `@earendil-works/pi-ai` 的 Model
对象形状。SmartPerfetto 会为每个 runtime 实例创建私有的 Pi `Models` / provider /
credential store，并把实例私有、按调用用途配置的 stream function 显式传给 `Agent`，不会设置
进程级默认 stream function。`apiKey` / `apiKeyEnv` / `credential` / `transport` / `thinkingLevel` /
`thinkingBudgets` / `maxRetryDelayMs` 可以放在同一个 JSON 里作为 SmartPerfetto
runtime 选项；`apiKey` 和 `credential` 会在传给 Pi Agent Core 的 model state 前剥离，
避免进入 snapshot 或 report。认证优先级为 JSON `credential` 或 `apiKey`、JSON
`apiKeyEnv`、当前 Provider Manager runtime 的隔离环境、Pi provider 的常规环境变量。

省略 `thinkingLevel` 时，官方 GLM 主分析请求保留 provider 默认；显式 `off` 请求关闭思考。设置的级别必须受配置模型支持，不能静默换档。已确认支持 `reasoning_effort` 的 GLM 模型可在 model 内配置 `compat:{"supportsReasoningEffort":true}`，并按 provider 支持配置 `thinkingLevelMap`。分类使用独立的低强度或关闭请求，不改变主配置；不支持的组合会明确报告 unavailable。完整边界见 [runtime 架构](../architecture/agent-runtime.md)。
OAuth 使用 `credential:{"type":"oauth","refresh":"...","access":"...","expires":...}`，
只对 Pi 内建且声明 OAuth 的 provider 生效；SmartPerfetto 不在分析请求中启动交互式登录，
临近过期时由该 provider 的 Pi OAuth refresh 契约在实例私有 credential store 中串行刷新。
真实模型路径会使用 SmartPerfetto 共享 prompt、SQL/Skill、
plan/hypothesis 和 finalization/report 管线。`SMARTPERFETTO_PI_AGENT_CORE_FAKE_STREAM=1`
仅用于 smoke/test，不能代表真实分析效果。

上面的 `openai-responses` 示例适合官方 OpenAI Responses API。接入只兼容
chat/completions 的 OpenAI-compatible gateway 时，把 JSON 里的 `api` 改成
`openai-completions`，并使用对应 gateway 的 `baseUrl`、model id 和 key。
未知 `api` 会在创建 Agent 前失败；当前支持 Pi 的十种文本 API：
`anthropic-messages`、`azure-openai-responses`、`bedrock-converse-stream`、
`google-generative-ai`、`google-vertex`、`mistral-conversations`、
`openai-codex-responses`、`openai-completions`、`openai-responses` 和
`pi-messages`。
使用受管 custom provider 时，应把 `DEEPSEEK_API_KEY`、`OPENROUTER_API_KEY`、
`AWS_*`、`GOOGLE_*` 或 `AZURE_OPENAI_*` 等 provider 专用变量放在该 profile 的
custom 环境覆盖中。SmartPerfetto 会在创建 runtime 前清除其他 profile 的凭证，并只把
当前选中 runtime 的 provider-scoped 云环境传给 Pi。
Bedrock 的凭据在进程内解析成显式 key 再交给 Pi，Pi 的 AWS client 不会自己再读进程环境：
runtime 内的 `AWS_BEARER_TOKEN_BEDROCK`、AWS profile（每次请求严格按该 profile 读取共享
config/credentials 文件），或 `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`（可带
`AWS_SESSION_TOKEN`）；只启用 Bedrock 而没有指定任何凭据时，使用 AWS SDK 默认凭据链
（共享文件、SSO、web identity、容器或实例角色）。默认凭据链会读进程 env，所以进程 env 中
不属于当前选中配置的 AWS 凭据链变量会 fail closed。Vertex 使用当前配置
`GOOGLE_APPLICATION_CREDENTIALS` 指定的文件；没有指定时使用 Google ADC。

每种 Provider Manager profile 都在 Pi 上运行；显式 model JSON 只在需要覆盖自动换算时填写。

OpenCode 与 Qoder 引擎已删除：`SMARTPERFETTO_AGENT_RUNTIME=opencode|qoder-agent-sdk` 映射为
Pi。OpenCode 配置中的 OpenAI-compatible 字段（或 model JSON 中的 `baseURL` / `modelID` /
`apiKey`）会换算为 Pi 的 Chat Completions 模型；Qoder 使用自己的服务，无法换算，需要改为
Anthropic- 或 OpenAI-compatible endpoint。

### 从本机 AI 工具导入 Provider

已经用第三方 Key 配置过 Claude Code 或 Codex（包括通过 CC Switch）的，可以在 Provider 管理页点“从本机 AI 工具导入”。这个按钮只在 source / portable 本机模式显示。

| 项目 | 行为 |
|---|---|
| 何时读取 | 只在你看过说明并点击“扫描”之后，启动时不会自动扫描 |
| 读取内容 | `~/.claude/settings.json` 的 `env` 和 `model`；`~/.codex/config.toml` 的模型与 `model_providers`。分别遵循后端进程的 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` |
| 不读取 | CC Switch 数据库、Keychain、`.credentials.json`、`auth.json`、环境变量；不运行 `apiKeyHelper` |
| 无法导入 | ChatGPT 订阅请直接点 [使用 ChatGPT 登录](#在本机使用-chatgpt-套餐)。扫描不会导入订阅登录态、`env_key` 或 `apiKeyHelper` 提供的密钥，也不会导入 CC Switch 的 `PROXY_MANAGED` 占位符 |
| 密钥去向 | 不会发到页面。系统原生确认框显示端点和模型，确认后明文保存到本机 `providers.json`，文件权限 `0600`（Windows 由用户目录权限保护） |
| 导入之后 | 自动测试连接，由你决定是否启用；这是一次性复制，之后修改原工具配置不会同步 |

### 运行时与 Provider 诊断

Claude Code 的本地登录态不能作为 SmartPerfetto 已配置的依据。第三方 endpoint 的地址、API key/token 和模型也需要显式配置。SmartPerfetto 不会自动读取 Codex CLI、Gemini CLI、OpenCode 或 Qoder 的登录态；那些工具管理的是各自 CLI 的配置文件。

接入 Gemini 等 provider 时，如果账号只提供 OpenAI-compatible API，可以直接配置 `OPENAI_*`；如果该接口的 streaming tool call 不稳定，再让代理层暴露 Anthropic Messages 兼容接口，然后配置：

```bash
ANTHROPIC_BASE_URL=http://localhost:3000
ANTHROPIC_AUTH_TOKEN=sk-proxy-xxx
CLAUDE_MODEL=your-provider-main-model
CLAUDE_LIGHT_MODEL=your-provider-light-model
```

修改 `.env` 后需要重启后端；在 UI 里保存或激活 Provider Manager profile 通常不需要重启，但已有分析 session 会继续使用创建时固定的 provider 来源。显式 env/proxy 凭证可通过健康检查确认当前配置：

```bash
curl -H "Authorization: Bearer <backend-token>" http://localhost:3000/api/runtime-health
```

排查 provider 配置时先看这些 `/api/runtime-health` 字段：

| 字段 | 如何判断 |
|---|---|
| `aiEngine.credentialSource` | `provider-manager` 表示 UI provider 正在生效；`env-or-default` 表示使用 env/默认配置，不代表凭据已配置 |
| `aiEngine.providerOverridesEnv` | `true` 表示 `.env` 修改不会影响当前分析，除非停用 active provider |
| `aiEngine.runtime` | 正常为 `pi-agent-core`，不是 provider 名称；`aiEngine.diagnostics.modelUnavailableReason` 说明旧配置为何无法换算 |
| `aiEngine.providerMode` | 显示实际连接族，例如 `anthropic_compatible_proxy` 或 `openai_chat_completions_compatible` |
| `aiPolicy.aiEnabled` / `aiEngine.aiEnabled` | `false` 表示后端禁止模型分析；`aiPolicy.disabledReason` 会说明来源 |

响应中的 `aiEngine.providerMode` 会显示：

| providerMode | 含义 |
|---|---|
| `anthropic_direct` | 使用 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` 且未设置自定义 Base URL |
| `anthropic_compatible_proxy` | 使用 `ANTHROPIC_BASE_URL` 接入 Claude Code / Anthropic 兼容 provider 或代理 |
| `aws_bedrock` | 使用 AWS Bedrock |
| `google_vertex` | 使用 Google Vertex AI |
| `openai_responses` | 使用 OpenAI Responses API |
| `openai_chat_completions_compatible` | 使用 Chat Completions-compatible endpoint |
| `pi-agent-core` | 使用 Pi Agent Core（由 provider、env 或显式 model JSON 得到模型）和共享 SmartPerfetto 分析管线 |
| `unconfigured` | 尚未配置凭据。可在本机授权使用符合条件的 ChatGPT 订阅，或配置 API Key、token 或云平台认证 |

### 临时禁用模型分析

需要保留 trace 读取、SQL、报告、Provider 配置和确定性 Skill，但禁止所有模型调用时，设置：

```bash
SMARTPERFETTO_AI_ENABLED=false
```

未设置该变量时默认启用 AI。显式值接受 `1/0`、`true/false`、`yes/no`、`on/off`、`enabled/disabled`；无效值会 fail closed，也就是按禁用处理，并在 `/api/runtime-health` 的 `aiPolicy.env.valid=false`（需鉴权）和 `smp doctor` 中暴露原因。

禁用后仍可用：trace 上传/读取、SQL 查询、capture config proposal、Android capture（不带 `--analyze`）、报告读取、Provider profile 列表/编辑/激活，以及确定性 Skill（Skill 步骤都不调用模型）。会被阻断：agent analyze/resume、场景还原冷启动、Provider connection test、`smp provider test`、`smp capture android --analyze`。阻断响应统一包含 `code: "AI_DISABLED"` 和 `retryable: false`。只降级、不阻断：Critical path 等待链分析照常返回，其 AI 总结（feature `critical_path_ai_summary`）改为规则兜底总结，并通过 `aiSummary.fallbackReason: "ai_disabled"` 和 `aiSummary.warnings` 说明原因。

三个辅助 AI 总结只降级、不阻断，也都走同一个隔离的单轮模型调用（无工具、无 MCP、不读用户设置、不落会话），跟随调用者的 Provider Manager 配置：

| Feature | 入口 | AI 不可用时 |
| --- | --- | --- |
| `critical_path_ai_summary` | `POST /api/workspaces/:workspaceId/critical-path/:traceId/analyze` | 规则兜底总结，`aiSummary.fallbackReason` + `warnings` |
| `flamegraph_ai_summary` | `POST /api/flamegraph/:traceId/analyze` | 规则兜底总结，`aiSummary.fallbackReason` + `warnings` |
| `comparison_ai_conclusion` | 分析结果对比的 AI 结论 | 确定性对比结论，`uncertainty` 写明原因 |

除 AI 开关外，模型调用还要求：调用者有 `agent:run` 权限（只有 `trace:read` 的 viewer 得到 `fallbackReason: "permission_denied"`；对比结论沿用创建对比所需的 `comparison:create`），当前 Provider 能解析出 Pi 模型，以及已配置凭证。`SMARTPERFETTO_COMPARISON_AI_DISABLED=true` 只关闭对比结论，与全局开关同时生效。超时分别由 `CRITICAL_PATH_AI_TIMEOUT_MS`、`FLAMEGRAPH_AI_TIMEOUT_MS`（默认 60000）控制。火焰图的热点分析优先使用 Rust 分析器（`FLAMEGRAPH_ANALYZER_BIN` 指定可执行文件，`FLAMEGRAPH_ANALYZER_TIMEOUT_MS` 默认 60000），不可用时回退到 TypeScript 实现，见 [Critical path 与火焰图](critical-path-and-flamegraph.md)。

## 分析预算与超时

慢模型或本地模型通常需要更长的 per-turn timeout：

Pi 默认不限制整次分析总耗时；总时长及每轮耗时限制均未配置时，可持续分析大 trace。下例是主动设置上限的示例，轮次、费用、上下文限制与 provider 流 idle 恢复仍生效。可用**总结现有结果**提前结束取证并总结已有证据；**停止**则取消运行。

```bash
AGENT_FULL_REQUEST_TIMEOUT_MS=1200000
AGENT_STREAM_IDLE_TIMEOUT_MS=300000
AGENT_MAX_RUN_TIMEOUT_MS=3600000
AGENT_MAX_HISTORY_BYTES=4194304

CLAUDE_FULL_PER_TURN_MS=60000
CLAUDE_FULL_REQUEST_TIMEOUT_MS=1200000
CLAUDE_STREAM_IDLE_TIMEOUT_MS=300000
CLAUDE_QUICK_PER_TURN_MS=40000
CLAUDE_CLASSIFIER_TIMEOUT_MS=30000

OPENAI_FULL_PER_TURN_MS=60000
OPENAI_FULL_REQUEST_TIMEOUT_MS=1200000
OPENAI_STREAM_IDLE_TIMEOUT_MS=300000
OPENAI_MAX_RUN_TIMEOUT_MS=3600000
OPENAI_MAX_HISTORY_BYTES=4194304
OPENAI_QUICK_PER_TURN_MS=40000
OPENAI_CLASSIFIER_TIMEOUT_MS=30000
```

共享的 `AGENT_*` 安全上限适用于激活的 Provider profile；runtime-specific 值可在
直接 env provider 路径中覆盖。Pi 的 `*_FULL_REQUEST_TIMEOUT_MS` 仅在显式配置时限制总时长，默认无总时长上限；显式的 `maxTurns × per-turn timeout` 估算不能超过已配置总上限。`*_STREAM_IDLE_TIMEOUT_MS` 限制 provider 连续无流事件的时间，默认 5 分钟；Pi 会仅中止本次 SDK 请求，等待清理后在同一 transcript 上有界恢复，不重复已完成的工具调用；额度耗尽才以部分结果结束。以下 OpenAI/Claude 旧 runtime 的 20 分钟默认上限、延期与历史回放约束仍保留。
OpenAI runtime 的 `maxTurns × per-turn timeout`（full 模式再受上面的绝对上限约束）只是初始截止时间：
每返回一次工具结果，截止时间按最近几轮中最慢的一轮向后顺延；到点时若 provider 仍在输出正文、推理或工具参数，
则按一个 per-turn 步长有界延期。`AGENT_MAX_RUN_TIMEOUT_MS` / `OPENAI_MAX_RUN_TIMEOUT_MS`（默认 60 分钟）限制延期后的
总时长，并在其中固定预留一次无工具交付调用；小于初始预算时按初始预算处理，即它只限制延期，不缩短原预算。
调查仍超时且本轮已有返回数据时，后端用这次预留调用基于已返回数据给出有限结论，结果标记 `partial` / `timeout`；
没有返回数据或交付调用也超时，则保留“未生成可交付结论”。OpenAI 的
`AGENT_MAX_HISTORY_BYTES` / `OPENAI_MAX_HISTORY_BYTES` 默认 4 MiB，只限制本轮续写/恢复调用可重发的
当前 run transcript，超出时不会完整重发；Artifact、DataEnvelope、报告和证据来源不会因此被截断。

`SMARTPERFETTO_REVIEW_STOP_WATCHDOG_MS`、`SMARTPERFETTO_FINAL_SUBMISSION` 和
`SMARTPERFETTO_CONCLUSION_AUTHORING` 已废弃。分析交付普通 assistant 回答，之后不再有复核步骤，
停止即取消 run。看门狗变量不再读取；final submission 或声明语法变量只告警一次并回退到
`assistant_text`。它们都不会导致启动或运行失败，可从 `.env` 中删除。

分析模式由请求体 `options.analysisMode` 控制：

| 模式 | 行为 | 适用场景 |
|---|---|---|
| `fast` | 默认 50 turns（`AGENT_QUICK_MAX_TURNS` 或 runtime-specific quick 配置可调），按请求注册轻量工具面 | 包名、进程、简单事实查询 |
| `full` | 默认 100 turns（`AGENT_MAX_TURNS` 或 runtime-specific 配置可调），按能力注册完整工具面 | 启动、滑动、ANR、复杂根因分析 |
| `auto` | 统一语义意图分类器选择复杂度；不可用时使用明确 fallback | 默认模式 |

100/50 是单次调查的安全预算，不是需要用满的目标。预算大于一时预留一次无工具总结，
触顶后说明已有发现、证据不足和下一步；总结仍为部分完成。取消、超时、权限失效和
费用限制不会因为收尾而被绕过。具体边界见 [轮次预算与收尾](../architecture/agent-runtime.md#轮次预算与收尾)。

后续提问默认继承有界历史摘要，并可按需回查完整旧轮；来源、用户或 Trace 的权限边界
不会因历史继承而扩大。更早正文不需要每轮全部发送给模型。

前端会把选择持久化到 `localStorage['ai-analysis-mode']`。中途切换模式会清空当前 `agentSessionId`，让后端开启新的 agent session。

### 证据保留预算

结论里的每条断言都要能回到它引用的那次执行。运行时为此保留执行 witness，按
单元格（列 x 行）计量：一次查询的 witness 持有它返回的**全部**行，所以 40 列结果
的成本是同样长度单列结果的四十倍，只数条数或只数行都说明不了内存。默认约为每个
session store 几十 MB：

```bash
SMARTPERFETTO_EVIDENCE_RETENTION_CELLS=1000000
```

分析列更宽或结果更大的 trace 时可以调高；非正整数会 fail 回默认值。超出预算时按
最旧优先淘汰，单条超大 witness 会被保留而不是淘汰自己。预算之上还有一个条数上限，
用于兜住大量极小 witness 的每条固定开销；它不低于单条结论可引用的引用数上限，
否则一次结论必然引用到已被丢弃的证据。

## 服务配置

```bash
SMARTPERFETTO_BACKEND_PORT=3000
SMARTPERFETTO_FRONTEND_PORT=10000
PORT=3000
NODE_ENV=development
# 仅当浏览器实际访问地址与本地端口推导结果不同时设置：
# FRONTEND_URL=https://smartperfetto.example.com
# 反向代理、HTTPS 或 Docker 宿主端口不等于容器端口时设置：
# SMARTPERFETTO_BACKEND_PUBLIC_URL=http://localhost:3000
# 可选：自托管 fork 的 HTTPS Issue 新建地址；不会自动提交。
# SMARTPERFETTO_EXTERNAL_ISSUE_URL=https://github.example.com/org/repo/issues/new
# 仅当部署管理员确认本机 TUN 使用 RFC 2544 fake-IP 时，精确列出可信 Trace 主机：
# SMARTPERFETTO_TRACE_URL_TRUSTED_FAKE_IP_HOSTS=storage.googleapis.com
# JSON / 表单请求体大小上限（默认 50mb；trace 上传走单独的 MAX_FILE_SIZE）：
# BODY_LIMIT=50mb
# 场景还原报告的磁盘保留时间（默认 7 天）：
# SCENE_REPORT_TTL_MS=604800000
```

本地开发默认端口：

- Backend: `3000`
- Perfetto UI: `10000`
- trace_processor HTTP RPC pool: `9100-9900`（`TP_PORT_MIN` / `TP_PORT_MAX`）

后端端口优先使用 `SMARTPERFETTO_BACKEND_PORT`；`PORT` 仍保留为
Node/Docker/PaaS 兼容 fallback。Perfetto UI 端口使用
`SMARTPERFETTO_FRONTEND_PORT`。源码启动脚本会由这个端口推导本地
`FRONTEND_URL`，不用重复配置。只有浏览器实际访问的前端 Origin 不同（例如 HTTPS
域名或反向代理）时才显式设置 `FRONTEND_URL`。浏览器无法安全推导后端地址时，显式设置
`SMARTPERFETTO_BACKEND_PUBLIC_URL`。

后端接受的浏览器 Origin 默认是本机 `localhost` / `127.0.0.1` 上的前端端口（以及
8080、5173、5174 开发端口）加上 `FRONTEND_URL`；`CORS_ORIGINS`（逗号分隔）会整体
替换这份列表。Trace Processor WebSocket 由 Session Cookie、可信 SSO Header 或本地
免密身份认证时，同样只接受这些 Origin，其他页面（包括同站的兄弟子域名或本机其他端口）
发起的连接返回 403。Session Cookie 认证的连接还必须带 Origin。由页面自己持有的凭据
（企业 API Key、Bearer Session Token、Trace Processor 能力协议）认证的连接不检查
Origin；但请求带着 Session Cookie 且没有 `Authorization: Bearer` 头时（例如 Cookie
加能力协议），按 Cookie 的规则检查。反向代理不能剥掉浏览器
的 `Origin` 头，否则可信 SSO Header 模式下的这层检查不生效。

URL Trace 下载默认拒绝所有私有、保留和 RFC 2544 `198.18.0.0/15` 地址。若本机
TUN 代理把可信公网域名解析为 fake-IP，部署管理员可以通过
`SMARTPERFETTO_TRACE_URL_TRUSTED_FAKE_IP_HOSTS` 以逗号分隔精确主机名；不要配置
通配符、IP 或不受你控制的域名。该配置是服务端 SSRF 信任边界，普通用户请求不能修改。

## API 鉴权

如果后端暴露给多人或外网，设置：

```bash
# 本地单人使用可以不设置。
SMARTPERFETTO_API_KEY=replace_with_a_strong_random_secret
```

这是部署运维凭证，在本地/非企业模式下拥有管理权限，不应分发给普通用户。企业部署应为
用户签发具有明确角色和 scope 的持久化 API key。

受保护接口需要请求头：

```http
Authorization: Bearer <SMARTPERFETTO_API_KEY>
```

## OIDC 浏览器登录

OIDC 模式会把 Web UI 改成登录门禁：前端启动时先请求
`GET /api/auth/session`，只有 Session 为 `ready` 才加载 Perfetto 主程序；未登录时只显示
OIDC 登录页。授权码回调由后端换取 Token、校验 `state`、PKCE、`nonce`、JWT 签名、
issuer 和 audience，再写入 `HttpOnly` Session Cookie 并跳回 `FRONTEND_URL`。浏览器
业务请求统一携带 Cookie，写请求同时发送 Session 返回的 CSRF Token。

没有配置 OIDC 时不启用这道门禁，也不在 Perfetto 启动前探测认证 Session；前端继续按
原来的本地/静态方式加载，即使 AI 后端暂时不可用也不会把普通用户挡在登录页外。

```bash
SMARTPERFETTO_OIDC_ISSUER_URL=https://idp.example.com/application/o/smartperfetto/
SMARTPERFETTO_OIDC_CLIENT_ID=smartperfetto
SMARTPERFETTO_OIDC_CLIENT_SECRET=replace_with_oidc_client_secret
SMARTPERFETTO_OIDC_REDIRECT_URI=https://smartperfetto.example.com/api/auth/oidc/callback
SMARTPERFETTO_SERVER_SECRET=replace_with_at_least_32_random_bytes
FRONTEND_URL=https://smartperfetto.example.com
```

四个 OIDC 参数中只要出现任意一个，后端就进入 OIDC 模式；缺少其余参数时会拒绝启动，
不会悄悄退回本地身份。`SMARTPERFETTO_SERVER_SECRET` 是独立的服务端签名根，至少 32
字节，不能复用 OIDC Client Secret。Session 固定为 8 小时、`SameSite=Lax`，Secure
Cookie 根据 HTTPS 地址自动启用，OIDC Scope 固定为 `openid email profile`。

无论哪种认证模式，服务端签名（浏览器 Session、Trace Processor WebSocket 凭证、外部问题
复核证明，OIDC 下还有 Provider 密钥库的加密 key）都从同一个根按用途派生：依次检查
`SMARTPERFETTO_TP_PROXY_CAPABILITY_SECRET`（只用于 WebSocket 凭证）、
`SMARTPERFETTO_SERVER_SECRET`、`SMARTPERFETTO_SSO_COOKIE_SECRET` 和
`SMARTPERFETTO_API_KEY`，取第一个去掉首尾空白后足够长的值（按 UTF-8 字节计，WebSocket
凭证和密钥库要求 32 字节，其余 16 字节），更短的值会被跳过。OIDC 模式例外：启动时第一个
非空的 `SMARTPERFETTO_SERVER_SECRET` / `SMARTPERFETTO_SSO_COOKIE_SECRET` 不足 32 字节就
拒绝启动，而不是跳过。企业模式下找不到可用值时拒绝签发；其他模式退回进程内随机根，重启后
Session、WebSocket 凭证和复核证明都会失效。建议始终设置至少 32 字节的
`SMARTPERFETTO_SERVER_SECRET`，这样所有用途共用同一个根。

使用 `./start.sh` 或 `./scripts/start-dev.sh` 做本地分端口联调时，只设置
`SMARTPERFETTO_FRONTEND_PORT` 即可，脚本会生成对应的 `FRONTEND_URL`。上面的
`FRONTEND_URL` 是域名/反向代理部署示例，不需要和本地端口重复填写。

同一个 Issuer 下，每个 OIDC Subject 只创建一个由后端管理的个人工作区。不同用户的
工作区显示名称可以相同，但内部 User ID、Workspace ID、成员关系和所有数据范围都不同；
OIDC 前端不会允许用户修改工作区、后端地址或 API Key。租户 ID 只由标准化 Issuer
稳定派生，不接受用户 Claim 覆盖。内置 OIDC 不能和启用的
`SMARTPERFETTO_SSO_TRUSTED_HEADERS`（`true`、`1`、`yes`、`on`、`enabled` 任一值）
或旧的 `SMARTPERFETTO_API_KEY` 同时启用；OIDC 下 HTTP 请求和 Trace Processor
WebSocket 都不接受可信 SSO Header 或企业 API Key。
OIDC 会自动使用数据库作为分区数据的唯一读写来源，不需要再配置企业迁移阶段，也不允许
回退到会忽略用户范围的 `legacy` 或 `dual-write` 模式。

生产模式默认要求 Issuer、回调和前端 URL 全部使用 HTTPS，并使用 Secure Cookie。
只有受控联调环境才能显式设置 `SMARTPERFETTO_OIDC_ALLOW_INSECURE_HTTP=true`（`true`、`1`、
`yes`、`on`、`enabled` 任一值，与其他开关相同）；该开关会
允许明文 HTTP 并默认关闭 Secure Cookie，不能用于不可信网络。`FRONTEND_URL` 必须是
浏览器实际访问的前端 Origin，不能填写容器内部地址。前端 URL 与 OIDC 回调必须使用相同
协议和主机，端口可以不同；前端默认直接从回调地址的 Origin 推导后端地址，不需要再填写
`SMARTPERFETTO_BACKEND_PUBLIC_URL`。只有后端公开地址带路径前缀等无法从 Origin 推导的
代理场景才设置该变量，并且它必须与回调地址的协议、主机和路径前缀一致。这既支持同一
服务器上的前后端分端口部署，也保证 `SameSite=Lax` Session Cookie 能被浏览器业务请求
携带。OIDC 部署必须使用项目的动态前端服务器或等价的反向代理注入运行时配置，不能把
`frontend/` 当成不知道后端地址的纯静态目录直接发布。

## 上传与 trace processor

```bash
MAX_FILE_SIZE=2147483648
UPLOAD_DIR=./uploads
TRACE_PROCESSOR_PATH=/path/to/trace_processor_shell
TP_IDLE_TIMEOUT_MS=120000
```

最后一个 holder 释放或心跳过期后，后端最多再保留共享 trace processor
`TP_IDLE_TIMEOUT_MS` 毫秒（默认 2 分钟；非正整数或无效值使用默认值），由每 30 秒的
lease sweep 回收进程和端口。仍有 holder、查询、初始化或恢复任务时不会回收；后台窗口
继续沿用可见性对应的心跳宽限。这里只释放 processor，不删除上传文件。关闭窗口后若未显式
释放 holder，需先等待其心跳 TTL 到期；隔离 processor 在最后一个 holder 到期后即可回收。

trace processor 启动时等待 HTTP 就绪的时间取 `TP_STARTUP_TIMEOUT_MS`（默认 30000）与 trace 大小 ×
`TP_STARTUP_TIMEOUT_PER_GIB_MS`（默认每 GiB 120000）中的较大者，上限 `TP_STARTUP_TIMEOUT_MAX_MS`
（默认 900000）；超大 trace 在慢盘上启动超时时调大这几项。

`UPLOAD_DIR` 是上传根目录，相对路径按后端进程的工作目录解析。上传的 trace 文件与其元数据保存在
`${UPLOAD_DIR}/traces`；上传接口、元数据和后端重启后按 traceId 重新加载 trace 都使用这同一个目录。
`SMARTPERFETTO_TRACE_UPLOAD_DIR` 只在需要把 trace 目录单独放到别处时设置，它会同时覆盖上述三处
（npm CLI 用它把 trace 副本放在自己的 home 下）。

后端不会把上传目录作为静态文件对外提供。trace 文件只能通过经过鉴权和归属检查的 trace 下载接口获取
（`GET /api/traces/:id/file` 或其 workspace 作用域形式）。

默认不需要手动设置 `TRACE_PROCESSOR_PATH`。普通 `./start.sh` 和开发模式 `./scripts/start-dev.sh` 都优先使用经过固定 SHA256 校验的 prebuilt。显式的 `TRACE_PROCESSOR_PATH` 是用户拥有的覆盖路径：启动和 backend `predev` 只检查文件存在、可执行以及 `--version`，不会改权限、按固定 SHA 替换或向该路径下载。

只有在修改 Perfetto C++ 或需要自编译时才使用：

```bash
./scripts/start-dev.sh --build-from-source
```

该参数会对当前 Perfetto checkout 执行 `gn` / `ninja` 增量源码构建并使用 `perfetto/out/ui/trace_processor_shell`，不会因为仓库里已有 prebuilt 而跳过。

如果下载卡在 `commondatastorage.googleapis.com` 或 Google artifact bucket 无法访问，有三种出口：

```bash
# 1. 使用已有 binary，脚本会跳过下载
TRACE_PROCESSOR_PATH=/absolute/path/to/trace_processor_shell ./start.sh

# 2. 使用保持相同目录结构的可信镜像
TRACE_PROCESSOR_DOWNLOAD_BASE=https://your-mirror/perfetto-luci-artifacts ./start.sh

# 3. 使用当前平台的精确 binary URL
TRACE_PROCESSOR_DOWNLOAD_URL=https://your-mirror/trace_processor_shell ./start.sh
```

镜像需保持 `<PERFETTO_ARTIFACT_VERSION>/<platform>/trace_processor_shell` 的目录结构；`PERFETTO_ARTIFACT_VERSION` 可能是 release tag（如 `v58.2`），也可能是 Google CI 为 main 提交发布的完整 commit SHA，以 `scripts/trace-processor-pin.env` 为准。仓库只内置 Linux x64、macOS arm64、Windows x64 三个平台的 binary，其余平台（如 linux-arm64、mac-amd64）以及 npm CLI、Docker 构建会从该目录下载；Google 对 commit 目录不承诺保留期，长期离线部署建议自建镜像。镜像下载仍会按该文件中固定的 SHA256 校验；如果只是想快速使用，优先选择 Docker Hub 镜像，因为镜像内已经包含固定版本的 `trace_processor_shell`。

macOS 如果拦截 `trace_processor_shell`，可能会看到 `cannot be opened because the developer cannot be verified`、终端输出 `killed`，或脚本提示 `--version smoke test failed`。打开 **系统设置 → 隐私与安全性 → 安全性**，对 `trace_processor_shell` 点 **仍要打开 / Allow Anyway**，重新运行脚本并在弹窗里选择 **打开**。如果你确认 binary 来源可信，也可以：

```bash
xattr -dr com.apple.quarantine /absolute/path/to/trace_processor_shell
chmod +x /absolute/path/to/trace_processor_shell
```

## 可选文档知识库

知识库目录默认拒绝。本机 Web UI 可用目录选择器授权单个目录；服务器部署用
`SMARTPERFETTO_KNOWLEDGE_ROOTS` 建立路径 allowlist（多个目录用平台路径分隔符）。仍需
独立确认使用权、provider-send 同意、建立索引，并在每次分析的 `knowledgeSourceIds`
中显式选择。Android Internals Wiki 也按此接入，见
[把 Android Internals Wiki 作为知识库使用](android-internals-knowledge.md)。

## 请求限流

SmartPerfetto 没有内置的请求限流，也不读取旧文档列出的
`SMARTPERFETTO_USAGE_MAX_REQUESTS`、`SMARTPERFETTO_USAGE_MAX_TRACE_REQUESTS` 和
`SMARTPERFETTO_USAGE_WINDOW_MS`，设置它们没有效果。

公开或共享部署请启用 [OIDC 浏览器登录](#oidc-浏览器登录)（或至少配置
`SMARTPERFETTO_API_KEY`），并在反向代理或 API 网关层做限流。Enterprise workspace 的
trace 大小、并发 run 与每月 run 配额只约束分析资源，不是按请求计数的限流。

## Perfetto 对话实验

此入口默认关闭。仅在受信、单用户的 macOS arm64 源码环境中使用，服务需绑定
`127.0.0.1`，并处于无 API 密钥的本地模式。请勿经公网、共享反向代理或隧道暴露服务。
Docker、Portable 和企业 OIDC 环境下入口不可用。

| 后端环境变量 | 配置 |
|---|---|
| `SMARTPERFETTO_PERFETTO_CHAT` | 设置为 `1` 启用，重新启动 `./start.sh` 或 `./scripts/start-dev.sh`。 |
| `SMARTPERFETTO_PERFETTO_CHAT_BASE_URL` | 支持工具调用和流式输出的 OpenAI-compatible Chat Completions API 根地址。接受 HTTPS 或 `http://127.0.0.1`。 |
| `SMARTPERFETTO_PERFETTO_CHAT_MODEL` | 此实验固定使用的模型 ID。 |
| `SMARTPERFETTO_PERFETTO_CHAT_API_KEY` | 此模型的服务端密钥。 |
| `SMARTPERFETTO_PERFETTO_CHAT_SKILL_DIR` | [Perfetto-Skills 固定版本](https://github.com/Gracker/Perfetto-Skills/tree/fd8bed2d593d0f5836c51c955cea25e646ace3ae/skills/perfetto-performance-analysis) 中完整 `skills/perfetto-performance-analysis` 目录的绝对路径。 |
| `SMARTPERFETTO_PERFETTO_CHAT_PYTHON` | 本机 Python 3.11 或更新版本的可执行文件绝对路径。 |
| `SMARTPERFETTO_PERFETTO_CHAT_PROCESSOR` | 本机 Trace Processor 的绝对路径，需匹配固定 Skills 目录中 `references/trace-processor-lock.json` 的 mac-arm64 SHA-256。 |

先在服务启动前按公开 Skill 的说明安装文件和匹配的 Processor。服务会验证整套
Skills 和 Processor，运行时读取已验证的本地副本。修改配置或修复依赖后重新启动。
只有模型配置也可以普通对话。附加 Trace 需完整环境，且首版支持不超过 256 MiB、
允许分享及下载的本地单文件。该实验有独立的模型配置、对话和会话限额。

配置新版 Skill 后，不附加 Trace 也可以请助手查阅 SQL 和录制指南。例如「SPAN_JOIN 两边都按 utid 分区，还需要检查什么？」。助手可起草查询，不能执行任意 SQL。附加 Trace 后，可问「这个进程 RSS 的时间加权均值是多少？」「Compose 重组扣除子项后耗时多少？」或「GPU 工作区间内实际活跃了多久？」。是否有数据取决于录制信号。旧版 `3afbec193` 与其匹配的 Processor 仍可使用，新增查询需升级整套 Skill 和匹配的 Processor。

点击侧栏的「Perfetto 对话」。已打开 Trace 时会返回 Viewer 并显示右侧页签，
可明确附加当前 Trace，再切换本轮关注范围。未打开 Trace 时进入独立对话页。
可以直接打字，也可以点一个示例问题，改好再发送。普通问答适合了解概念和操作。
要查本次录制的数据，请先附加 Trace。「跟随当前选区」会在发送时读取选中的事件或区间，
没有可用选区时使用整份 Trace。「当前可视范围」使用时间线上正显示的时间段。
确认附加前，界面会展示模型服务地址。Trace 文件留在本机，
查询结果和选区信息可能发送给该服务。确认后会开启绑定这份 Trace 的新会话。
附加前的问答仍可在当前面板查看；新会话只接收附加后的问题。
依赖前置结果的汇总（例如启动证据矩阵）由完整 Skill 执行，以便用实际观测值回答。
展开「查看已执行的查询」可查看本轮保留下来的查询名和返回行数。零行表示这次查询没有匹配项。判断是否真的没有发生，还要看录制是否覆盖了所需的数据。
展开「时间线证据」可按相对录制起点的时间和查询名选择区间，点击后在 Viewer 中定位。
会话保存在进程内，刷新与重启后可新建对话。

## Runtime 与 Provider 的边界

后端编排 runtime 固定为 Pi Agent Core；provider 只决定 endpoint、模型和凭据。`SMARTPERFETTO_AGENT_RUNTIME` 已废弃：只接受曾经有效的 runtime 名称（`claude-agent-sdk`、`openai-agents-sdk`、`pi-agent-core`、`opencode`、`qoder-agent-sdk`），全部映射为 Pi 并提示一次废弃；未知值（例如 `deepseek` 这类 provider 名称）仍会报错。

## Pi 分析开关

默认值适用于绝大多数部署，只在排障或灰度时修改：

| 变量 | 默认 | 作用 |
|---|---|---|
| `SMARTPERFETTO_RUN_SUPPLEMENT` | 开启 | 分析进行中接收用户补充说明；设为 `false` 关闭 |
| `SMARTPERFETTO_EVIDENCE_FIRST` | 关闭 | 设为 `true` 后，声明了 `evidence_first` 的场景先运行入口 Skill；目前只有 ANR 场景声明 |
| `SMARTPERFETTO_INVESTIGATION_ACQUISITION_STATUS` | 开启 | 第 1 次请求的调查要求附带采集状态；设为 `false` 关闭 |
| `SMARTPERFETTO_SKILL_RESULT_FACTS` | 开启 | Skill 结果附带列语义说明和规则事实；设为 `false` 关闭 |

## Runtime 并发候选准入

发布配置默认不启用任何性能并发候选。只有维护者完成对应的确定性与真实 provider A/B 后，才可在目标 backend 进程上设置：

```bash
SMARTPERFETTO_ADMITTED_RUNTIME_CANDIDATES=task4,task7
```

该变量只接受 `task4`、`task5`、`task6`、`task7` 的逗号列表；随 OpenCode、Qoder 引擎删除的 `task8`、`task9` 已是未知项。值不能包含前后或分项空白、重复项、空项或未知项；任一问题都会让整个值 fail closed 为“无候选获准”。它是维护者部署边界，不属于 Provider Manager、UI 或 provider credential env。benchmark 产物也不会自动修改或激活它。

- `task4`：各 runtime 复用 quick evidence/focus 预取。
- `task5`：各 runtime 允许已标记的可交换只读工具做有界重叠；其余工具仍独占。
- `task6`：Claude/OpenAI 重叠独立 preflight（Pi 不适用）。
- `task7`：Pi 并发加载独立 SDK/provider，并在 quick 模式启用 parallel batch 调度；descriptor/tool gate 仍串行独占工作。

`task5` 已获准时，安全只读并发默认开启；下面的变量只能把它回滚为独占，不能在缺少 `task5` 准入时强行开启：

```bash
SMARTPERFETTO_SAFE_TOOL_CONCURRENCY=false
```

当前发布默认保持串行，因为各真实 adapter 的确定性准入为 `NOT CONFIGURED`，真实 provider base/candidate A/B 尚未执行，准入结论为 `INCONCLUSIVE`。执行 guard、processor 创建 single-flight、缓存失败重试、取消清理和内部性能 receipt 等 correctness/observability 修复不受候选开关影响。

### 有范围的本地 benchmark

benchmark 只接受两个不同的显式 loopback HTTP origin（含端口），不会连接远端主机。先由独立 lifecycle controller 启动 base/candidate，生成绑定两端 identity/config/source、不同且 fresh 的 data root/session、逐 pair cache reset、cold/warm protocol、候选指纹和 output nonce 的 receipt，再运行单一候选：

```bash
cd backend
npm run benchmark:agent-latency -- \
  --base-url http://127.0.0.1:10000 \
  --candidate-url http://127.0.0.1:10001 \
  --runtime pi-agent-core \
  --candidate task7 \
  --candidate-config-fingerprint <lowercase-hex-fingerprint> \
  --output-run-nonce <lowercase-hex-nonce> \
  --output-dir test-output/runtime-concurrency/<fresh-run> \
  --lifecycle-receipt /absolute/path/to/lifecycle-receipt.json
```

`--candidate` 必须与 runtime 匹配，并与 candidate fingerprint 同时出现。用于准入的真实运行必须提供经过校验且未过期的 lifecycle receipt；没有 receipt 的结果只能保持串行/不确定。`--output-dir` 必须是 `backend/test-output/runtime-concurrency/` 下尚不存在的新路径，该目录已被 Git ignore，不能复用旧结果。

如只需确认本机凭据/二进制可用性与 harness 写盘边界，省略 `--candidate`、candidate fingerprint、nonce 和 lifecycle receipt。该 diagnostic 仍要求两个 loopback URL、runtime 和 fresh output path，但不会调用任何 target、不会生成 admission，并会以非成功准入状态退出：

```bash
cd backend
npm run benchmark:agent-latency -- \
  --base-url http://127.0.0.1:10000 \
  --candidate-url http://127.0.0.1:10001 \
  --runtime pi-agent-core \
  --output-dir test-output/runtime-concurrency/<fresh-diagnostic>
```

RunManifest 内的 `RuntimePerformance` receipt 是内部证据；公开 SSE 不包含可用于准入的 model、provider snapshot、provider usage 或 performance 字段。确定性 gate 也不等于真实 provider：若凭据、SDK 或本地登录态不可用，分别记录 `NOT AVAILABLE` 或 `NOT CONFIGURED`。
