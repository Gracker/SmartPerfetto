# 功能总览

[English](features.en.md) | [中文](features.md)

<!-- i18n-headings: paired -->

这份文档面向 SmartPerfetto 使用者，说明它大概能做什么、从哪里触发、输出结果是什么。安装和配置步骤见 [快速开始](quick-start.md) 和 [配置指南](configuration.md)。

## 1. Perfetto UI 内的 AI Assistant

SmartPerfetto 在 Perfetto UI 中内置 AI Assistant 面板。用户加载 `.pftrace` 或 `.perfetto-trace` 后，可以直接用自然语言提问，例如：

```text
分析启动性能
分析滑动卡顿
帮我看看这个 ANR
这段选区里主线程为什么卡住？
```

入口：

- 打开运行入口给出的地址（`./start.sh` 与 Docker 默认 `http://127.0.0.1:10000`）。
- 加载 Trace。
- 打开 SmartPerfetto AI Assistant 面板。
- 默认的 `对话` 适合从现象开始追问。要用较少步骤查一个事实可选 `快速`，需要深入查因可选 `完整`，希望系统按问题选择分析预算可选 `智能`。
- 输入问题并发送。

还没有 Trace 时，可以在「AI 对话」页直接输入问题，或选一个示例改好再发。若恢复的历史来自带 Trace 的对话，页面会在发送前提示这次是否还会使用原录制。

另有独立的 [Perfetto 对话实验](configuration.md#perfetto-对话实验)，默认关闭，只适用于受信任的单用户 macOS arm64 源码运行。附加录制后，可展开查询记录核对查询名和原生返回行数。零行表示该查询未找到匹配项，排除事件前还需检查录制覆盖。

效果：

- AI 会调用后端 TraceProcessor、SQL、Skill 和场景策略进行分析。
- UI 会流式展示进度、SQL/Skill 证据、表格结果和最终结论。
- 每轮的分析过程和步骤位于本轮结论上方，结论是该轮最后的内容；各轮独立排列。
- 结论应能追溯到具体时间段、线程、slice、SQL 行或 Skill 结果。
- 服务器交付详情默认折叠，点击可查看完整证据和源码引用。数值来自 Skill 与 SQL 结果，而不是逐句复核；服务器记录原生完成状态、双 Trace 对比身份，以及选用源码时正文写出的源码位置是否与本轮读取的源码一致。警告仍直接显示。
- 回答会边生成边显示为草稿；运行结束后由最终回答替换草稿，之后不再有复核步骤；点“停止”会取消本次运行。选用了源码或知识库的会话同样显示草稿，但草稿只发给本人，并先经过与最终回答相同的脱敏投影；一旦某段草稿需要脱敏，本轮草稿整体撤回，回答写完后再显示投影后的正文。
- 分析进行中可以继续发送补充说明（默认开启，`SMARTPERFETTO_RUN_SUPPLEMENT=false` 关闭）；说明会进入正在运行的 Agent 上下文，若改变了分析目标或范围，界面会提示重新开始。

### 面板布局与快捷操作

- 面板边缘的拖拽条用于调整宽度或高度；双击恢复默认大小。聚焦拖拽条后，方向键微调，`Shift` 加快，`Home` / `End` 调到最小 / 最大，`Enter` 复位。
- 标题栏保留双窗、新对话、历史对话和收起入口。`工具与布局` 菜单提供结果对比、抓取配置、场景还原、设置，以及右侧 / 底部停靠和浮窗切换。
- 点击“新对话”或历史面板的“＋”会保留原对话。“历史对话”显示当前浏览器、工作区和 Trace 下的本地记录，分析后端离线时也能查看。手动切回记录后，对话模式的下一次提问会使用新的模型上下文。`/clear` 会清空当前对话。
- 输入框右上角的 `快捷分析` 提供教学、场景与性能分析入口；选区分析和 Critical path 操作仍在有选区时直接显示。
- 收起后点击 AI 边栏恢复。调整大小、切换右侧 / 底部停靠和收起不会清空输入草稿；窄面板中的历史对话、场景与 Trace 选择器以抽屉显示。
- 浮窗左右边缘可单独调整宽度，右下角调整宽高。面板和 Provider 配置使用 Perfetto 当前主题。

### 浏览器 Trace 工具与本地 WASM

提交的 Perfetto 前端还提供一组直接在浏览器中运行的 trace 探索能力：

- Trace Doctor 诊断视图，以及统一的 Stack Samples / flamegraph 入口。
- 原始多 trace 打开/合并、Video Frames，以及 Pixel 输入生命周期与 CUJ 视图。
- 实验性的 Memscope/OOM 视图；只有 trace 含所需数据且相应实验能力可用时才显示。
- 本地 WASM 可解析 zstd 压缩 trace 和 `strace -ttt` 输入，并支持一次执行多条 SQL
  statement 的 Perfetto UI 查询场景。

这些能力属于浏览器本地时间线和 Perfetto 插件。原始多 trace 打开/合并不同于
SmartPerfetto 的双 Trace AI 对比；WASM 新能力也不会自动扩展后端 AI、Skill、CLI 或
HTML 报告。后者使用发布包固定的 native `trace_processor_shell`，它与前端来自同一
Perfetto 上游修订（`scripts/trace-processor-pin.env`）；浏览器里的新查看能力要等后端
Skill、策略或工具接入后才会进入 AI 分析。

### Critical path 等待链与火焰图

- **Critical path 分析**：在时间线上选中一个 `thread_state` task 后，AI Assistant 选区分析旁
  会出现 `Critical path 分析` 按钮，打开抽屉展示唤醒链、异常判断、关联模块、下一步和可复制的
  验证 SQL；“在对话中继续追问”把结果交给对话。
- **火焰图**：AI Assistant 视图中的 `火焰图` 页签自动读取当前 Trace，检查是否含 CPU 调用栈采样，
  再给出自占/累计热点、热点路径和归类。

两者的 AI 总结使用当前 Provider，要求调用方有 `agent:run` 权限；AI 被关闭、权限或凭证不足、
模型调用失败或超时时返回规则兜底总结，分析本身照常返回。结果不写入报告、快照或对话。
操作说明见 [Critical path 与火焰图](critical-path-and-flamegraph.md)。

### 智能分析模式

智能模式适合一条 trace 覆盖完整测试脚本的情况，例如冷启动、热启动、滑动、点击、Back/Home、亮灭屏和再次启动混在一起。它不会一开始就深钻所有场景，而是先在主 AI 面板中输出场景盘点：

- 按时间顺序列出识别到的启动、滑动、惯性滑动、点击、导航、设备状态、ANR 等场景。
- 标出哪些场景可以进入深钻，哪些只是 marker 或上下文证据。
- 提供 `全部`、`启动`、`滑动`、`点击`、`导航`、`设备`、`ANR` 等范围按钮。
- 用户选择范围后，才运行对应的启动分析、滑动分析或其他深钻，并沿用单独选择该场景时的证据与结论契约。

## 2. 常见性能场景分析

SmartPerfetto 内置 Android 性能分析场景，适合从 trace 中快速定位问题。

| 场景 | 可以问什么 | 典型输出 |
|---|---|---|
| 启动 | `分析启动性能`、`启动慢在哪里` | 启动阶段拆解、主线程阻塞、关键 slice、耗时指标 |
| 滑动/动画/Jank | `分析滑动卡顿`、`窗口动画期间哪些内容加载任务占用主线程` | 连续主线程工作、帧内/帧间任务及来源、执行/等待、帧结果 |
| ANR | `帮我看看这个 ANR` | 主线程等待、Binder/锁/调度线索、可疑根因 |
| 交互延迟 | `点击后为什么响应慢` | 输入到绘制链路、主线程与渲染线程延迟 |
| 内存/CPU | `看下内存压力`、`CPU 为什么这么高` | 进程/线程维度统计、调度与资源占用证据 |
| 渲染管线 | `分析这段渲染链路` | App、Framework、SurfaceFlinger、HWC/GPU 相关证据 |

动画与内容加载并行时，选中整个动画区间并指定目标应用。分析会保留两次 doFrame 之间、首尾边界以及未标注 slice 的主线程执行，再结合帧结果判断影响。任务表包含可回查的 slice、线程和时间信息；缺少调度、请求或源码证据时会说明补证方向，不把所有等待归为 IO，也不凭任务名称证明初始化导致掉帧。

效果：

- 轻量问题可以用 `fast`。
- 启动、滑动、ANR、复杂渲染根因建议用 `full` 或 `auto`。
- 对于不确定结论，SmartPerfetto 会保留 uncertainty 或要求更多证据，而不是把推测写成事实。

## 3. 选区和上下文追问

SmartPerfetto 会把 Perfetto UI 中的 area selection 或 track event selection 传给 AI Assistant。前端只传 Event/Track 身份和时间边界，不把卡片展示查询当作分析证据；名称、线程、进程和异常状态由后端工具重新查询并验证。你可以先在时间线上选中一段，再问：

```text
只看我选中的这段时间，为什么 UI thread 变慢？
这个 slice 前后有没有 Binder 或调度问题？
```

入口：

- 在 Perfetto 时间线上选中时间范围或事件。
- 在 AI Assistant 中提问。

效果：

- AI 会优先围绕选区分析。
- 适合把大 trace 缩小到一次点击、一次滑动、一帧或一个可疑 slice。
- 多轮追问会复用当前 session，适合逐步收敛根因。
- `/anr` 和 `/jank` 快捷命令也走后端证据管线；AI 被策略禁用时不会退回本地阈值猜测。

## 4. 证据表格、Skill 结果和可追溯结论

SmartPerfetto 的输出通常分成三类：

- SQL 结果：来自 `trace_processor_shell` 的精确查询结果。
- Skill 结果：来自内置 YAML Skill 的结构化分析，通常按 L1-L4 从概览到深层根因展开。
- Agent 结论：AI 基于 SQL、Skill、策略和 verifier 生成的解释。

效果：

- 适合把“看到一堆 timeline”变成可读的根因链路。
- 关键数值应该有来源，不应只出现在自然语言里。
- 复杂分析会尽量给出优化方向、验证方式和残留不确定性。

## 5. HTML 分析报告

AI 分析完成后，后端会生成 HTML report。

入口：

- 在 AI Assistant 中完成一次分析。
- 从 UI 返回的报告入口打开。
- 后端也提供通用报告接口 `/api/reports/:reportId`。

效果：

- 把本次分析的问题、证据、结论和建议整理成可阅读报告。
- 适合分享给团队、贴到 issue、保存为回归分析记录。
- 指标以表格展示原始数值和已声明单位；警告、严重问题使用文字标签，普通观测值不显示绿色健康标记。不从字段名称猜测单位。
- 完整表格、嵌套值、更多原始列、案例匹配和对话时间线可展开查看；同名或共用引用的不同数据不会被去重丢弃。
- 点击“保存 HTML 报告”通过浏览器本地下载保存当前页面，可离线重开；打印会展开已采集的详情和折叠行。
- 打开历史报告时会更新布局及保存控件。旧文件生成时已经遗漏的单位或数据无法从页面恢复，需要重新生成报告。

## 6. Trace 实时对比

Trace 实时对比用于在同一个 AI 对话中，从当前 workspace 任意选择两条 Trace 放进基线/对比双窗，让 AI 同时查询两侧数据。

入口：

- 在 AI Assistant 顶部点击 `compare_arrows`。
- 没有当前 Trace 时，在无 Trace AI Assistant 页面点击 `双 Trace`，直接打开左右都为空的双窗。
- `打开双窗` 会立即把当前页面 Trace 作为默认基线，并打开一个空的对比窗，不需要先经过历史 Trace picker。
- 两个窗口都有 selector。左/上固定为基线，右/下固定为对比；两侧都可以选择当前 workspace 的任意 Trace。
- 空 pane 提供“上传 Trace”，已有内容提供“替换文件”；上传走 workspace backend 并自动选择新 `traceId`，两侧可并行上传。
- 历史选项以 Trace filename 为主；只有同名 Trace 需要区分时才追加上传时间和文件大小，不再把内部 id 当作主名称。
- 当前页面 Trace 只负责提供初始默认值，不强制留在 pair 中；支持“历史 A + 历史 B”。选择另一侧已有 Trace 或点击“交换”会原子交换基线/对比。
- 可以切换横向/纵向、拖动分隔条、最大化/最小化任意一边，或把某一边在新标签页打开。
- 双窗工具栏常驻明确的“AI 助手”按钮，用于收起或恢复对话面板；操作不会关闭双窗，也不会重新加载任一 Trace。
- 布局切换、最大化/最小化以及 AI Panel 的隐藏/再次显示不会重新加载双窗 iframe。只有显式退出双窗、当前 Trace unload 或 workspace 切换才销毁它们。
- 最近 pair 与布局按 workspace 本地保存；Trace、完成分析、snapshot 和报告继续使用后端现有持久化。重启后的未完成 run 明确标记中断，不冒充完成。
- `退出双窗` 会释放视觉窗口，但可以继续保留双 Trace AI 上下文；`退出对比` 会清空 pair。
- 继续提问，例如 `对比基线和对比 Trace 的滑动差异`、`左边启动为什么慢`、`上面的 trace 和下面的 trace 频率差异是什么`。

效果：

- AI 可以在同一次分析中访问基线/对比两条 raw trace。
- AI Panel 会把基线/对比、left/right、top/bottom、当前激活侧、双窗是否打开、分隔比例、最大化/最小化状态一起传给后端；兼容字段仍为 `current/reference`。
- 用户说“左边、右边、上面、下面、基线、对比”时，AI 会按当前实际窗口映射解析到对应 Trace；双窗退出后仍可继续用基线/对比提问。
- 适合临时对比两条已加载或可访问的 Trace。
- 这个模式偏实时分析，不是跨窗口、跨用户的持久结果对比。

完整操作模型见 [双 Trace 工作区操作模型](../architecture/dual-trace-workspace.md)。

## 7. 多 Trace 分析结果对比

多 Trace 分析结果对比用于比较已经完成的 AI 分析结果。它不要求另一个 Perfetto UI 窗口继续打开。

入口：

- 完成至少两次 AI 分析，等 AI Assistant 顶部出现 `Ready result` 或 `Partial result`。
- 快捷方式：直接在 AI 输入框里说 `对比一下另外一份`，或用结果标题旁的 `Result ID` 指定对象，例如 `对比 AR-1234abcd`。
- 点击顶部 `fact_check` 图标打开“分析结果对比”。
- 选择一个 `基线` 和一个或多个 `候选`。
- 可选：把 private 结果 `共享` 为 workspace 可见。
- 可选：点结果行上的 `travel_explore` 查看相似 snapshot / case hint，
  这些 hint 只作为 `navigation_hint_only`。
- 点击 `开始对比`。

效果：

- 输出 baseline/candidate 的标准指标矩阵和 delta。
- 支持启动耗时、FPS/Jank 等可标准化指标。
- 支持 2 个或更多 snapshot。
- 支持在开始正式对比前查看相似历史结果提示，但不会把相似度当作诊断证据。
- 当存在唯一的其他候选结果时，AI 可以直接从自然语言请求触发对比；对象不唯一时会要求选择。
- 输出显著变化数量，并提供 HTML comparison report。

完整说明见 [多 Trace 分析结果对比](multi-trace-result-comparison.md)。

## 8. 文档知识库与 Android Internals Wiki

用户可以把任意文档目录（`.md .markdown .mdx .txt .rst .adoc .html .htm`）注册为文档知识库，
包括自己的设备 tag 定义、Trace 片段说明、团队文档和公开的 Android Internals Wiki 的
`src/` 目录。知识库按轮显式选择，模型用
`search_knowledge` / `read_knowledge_section` 按需检索，并以 `kb:路径#L起-L止` 引用出处。

入口：

- AI Assistant 对话框的上下文控件 →“管理…”→“文档知识库”：预览、注册、重建索引、试检索、删除。
- CLI：`smp knowledge preview/register/reindex/list/search/remove`，分析时用 `--knowledge-source-id`。

效果：

- 知识库只作为背景，不能代替当前 trace 的 SQL/Skill 证据；只依据知识库的说法会被标明。
- 报告、快照和 CLI 产物记录交付了哪些知识库引用（`knowledge_use@1`）以及答案中每条引用是否对得上。
- Web 回答下方的“知识库使用”分别显示检索交付数与答案引用数，未引用也明确显示。

完整说明见[私有知识库](private-knowledge.md)和
[把 Android Internals Wiki 作为知识库使用](android-internals-knowledge.md)。

## 9. Code-Aware 本机源码分析

Code-Aware Analysis 允许用户把本机 App、AOSP、kernel 或 OEM SDK 源码注册给 SmartPerfetto。注册只创建可选数据源，不会自动附加到 session；每轮在输入框旁的“本轮分析上下文”中选择 `仅定位`（模型只看到 `CodeRef` 元数据）或 `发送正文`（模型可按需读取已授权范围内的脱敏源码片段）。不建索引也可以对 live root 做有界按需搜索/读取。

入口：

- AI Assistant 设置中的 `源码库` 页：预览并添加（`仅添加，不用于分析` 或 `添加并用于分析`）、编辑范围、`允许发送正文`（审阅服务端给出的包含范围、排除规则和语言后 `确认允许`）与撤销、受限索引候选的接受/丢弃、构建可选索引、审计和删除。
- 输入框旁的“本轮分析上下文”弹层：按轮选择源码模式、源码库、源码深度和知识库。
- CLI：`smp codebase list/preview/register/selection/consent/authorize-content/authorize-extensions/authorize-selection/pending/audit/delete/reindex/symbols`。
- CLI 分析时显式传入 `--codebase-id <id>`（默认 `metadata_only`，模型只看到 `CodeRef`）；`--code-aware provider_send` 还需要先授予正文：`smp codebase authorize-content <id>` 显示披露范围与 token，再用 `--confirm <token>` 授予。Web 的“添加并用于分析”在你确认披露范围后即授予正文。

效果：

- 把调用栈、native frame 或 kernel symbol 映射到相对文件路径、行号和 symbol。
- 选中源码只把已授权的源码工具交给模型，是否检索由模型按问题决定；源码回执按本轮实际调用记录状态，不能取得新证据的回合为 `not_needed`。
- Trace/Skill/SQL 证明发生，`CodeRef` 解释实现机制；回答写出的源码位置会与本轮读取的源码比对（旧版本保存的结果可能显示 `corroborated|compatible|ambiguous|unverified` 绑定强度）。
- Web 显示安全源码回执；HTML report、CLI、snapshot 和 API 共用同一 provenance 投影。源码正文只以授权分析随结果保存的引用出现，没有 API 返回已索引的源码正文。
- 未给 session 配置 codebase 时，普通 trace-only 分析路径保持不变。

完整说明见 [Code-Aware Analysis](code-aware-analysis.md)。

## 10. Provider 管理

SmartPerfetto 支持在 UI 中管理模型 provider，也支持通过 `.env` 配置。

入口：

- 无 Trace 时，从首页左侧 **Settings → 模型提供商**，或点 **AI 对话** 页的 **模型提供商**。
- 加载 Trace 后，使用时间线 **AI Assistant 设置 → Providers**。
- `backend/.env` 或 Docker 根目录 `.env`。
- AI 输入框旁的 provider 切换入口。

效果：

- 本机源码版和支持此功能的免安装版可[使用 ChatGPT 订阅接入 OpenAI](configuration.md#在本机使用-chatgpt-套餐)，无需 API Key。
- 可以接入 Anthropic、Claude/Anthropic-compatible provider、OpenAI/OpenAI-compatible provider。
- 分析统一运行在 Pi Agent Core 上；已有 provider 和 env 在读取时自动迁移，无法换算的 Qoder/OpenCode 记录需要改填 endpoint。
- UI 中激活的 Provider Manager profile 优先于 `.env`。
- 受保护的 `/api/runtime-health` 会显示当前 credential source，便于排障；
  公开 `/health` 只提供 readiness 与版本。

完整配置见 [配置指南](configuration.md)。

## 11. 受控 Self-Evolution

Self-Evolution 把有效的公开反馈变成可审阅提案，并在固定 validation/holdout case
上配对比较 baseline 与 candidate。功能默认关闭，只面向有权限的维护者和管理员。

入口：

- 普通分析完成后的勾/叉反馈。
- **AI Assistant Settings → 自进化 / Evolution** 控制台。
- `/api/admin/self-evolution` 管理 API。

效果：

- 每次分析用不可变 RunManifest 固定归因和 overlay generation。
- private feedback 只存本地私有路径；只有 effective public feedback 可被显式策展。
- 提案必须通过固定 paired evaluation 并由人接受，才能显式 apply；overlay 可对账、
  可 revert，不会自动 commit、push 或调用 GitHub。
- 未配置包外持久化、缺少权限或 gate 失效时 fail-closed；默认状态不会改变普通分析。

完整操作与验收步骤见 [Self-Evolution 使用与验收](self-evolution.md)。

有权限的 workspace 策展者可撤回单条学习模式或重置本工作区的历史学习。维护者还可以在源码检出中准备隔离样本并比较记忆回放策略。查看 [记忆治理](../architecture/memory-governance.md)和[记忆对照评估](../architecture/memory-evaluation.md)。

## 12. Agent 辅助 GitHub 反馈

完成分析后，SmartPerfetto 会从该 run 的持久化回执、证据和运行归因中检测可能值得
反馈或贡献的信号。用户点击后，独立 Agent 判断是否适合公开反馈、影响面是什么、
用户能贡献什么，以及仍缺什么证据。

- 支持当前和历史完成消息，不读取当前 session 的临时 result。
- review 固定到源 run 的 provider/runtime snapshot；不匹配时明确降级，不切换模型。
- Agent 输出必须引用真实 signal/claim/evidence/Skill，并经过固定校验和脱敏。
- private/code-aware 分析禁用公开反馈；安全问题改走 private advisory。
- 只生成可预览 GitHub 草稿，绝不自动提交或触发 Self-Evolution。

操作、隐私边界和测试见
[Agent 辅助 GitHub 反馈](agent-assisted-feedback.md)。

## 13. 自动化、API 和 CLI

除了 UI，SmartPerfetto 也提供 workspace API、CLI 和 MCP 工具，适合自动化场景。

入口：

- Workspace API：[API 参考](../reference/api.md)，用于 batch trace、显式 snapshot
  promotion、comparison bridge 和 trace-config proposal。
- CLI：[CLI 参考](../reference/cli.md)，用于本机 session、batch、capture 和 report
  自动化。
- MCP/Agent host：[MCP 工具参考](../reference/mcp-tools.md)，使用 request-scoped
  工具面接入兼容 host。

效果：

- 可以把 Trace 分析接入脚本、CI、批处理或内部平台。
- `smp batch skill` 可以对有界本机 trace 集运行确定性 Skill 并导出 JSON/HTML；
  workspace batch API 还支持显式 snapshot promotion 和 comparison bridge。
- `smp capture suggest/config` 可无副作用地产生 Android 采集方案，连接设备后再用
  `smp capture android` 抓取；Camera 等 preset 会声明所需证据类别。
- 可以复用相同的 Skill、策略、报告和 evidence-backed 输出机制。

## 14. 运行和分发方式

SmartPerfetto 支持多种运行方式：

| 方式 | 适合谁 | 说明 |
|---|---|---|
| Docker | 普通使用者、快速部署 | 使用已提交的预构建 Perfetto UI，不需要本地构建 submodule |
| 免安装包 | 不想安装 Docker 的用户 | Windows、macOS、Linux 包内带 Node runtime、后端、预构建 UI 和 trace_processor |
| 本地源码运行 | 开发者、调试者 | 使用 `./start.sh` 启动后端和预构建 UI |
| Dev 模式 | 修改 Perfetto UI 插件的人 | 使用 `./scripts/start-dev.sh` 调试 `perfetto/` submodule 前端 |

运行方式见 [快速开始](quick-start.md)，打包发布见 [免安装包打包](../reference/portable-packaging.md)。
宿主系统、实际 target 和“静态验证 / target-native smoke / 已发布验收”的区别见
[平台兼容与验证边界](../reference/platform-compatibility.md)。UI 与 CLI 的应用更新
检查只提示版本和对应动作，不会自动替换当前运行目录；见
[应用更新](application-updates.md)。

## 功能选择建议

| 你想做什么 | 推荐入口 |
|---|---|
| 快速问一个 trace 的事实 | AI Assistant + `fast` |
| 深入分析启动、滑动、ANR | AI Assistant + `full` 或 `auto` |
| 只看某一段时间或某个 slice | Perfetto 选区 + AI Assistant |
| 生成可分享的分析结论 | HTML report |
| 当前对话中临时对比 reference Trace | `compare_arrows` Trace 实时对比 |
| 跨窗口/跨用户对比已完成结果 | `fact_check` 多 Trace 分析结果对比 |
| 查询 Android Internals 或团队文档背景 | 注册并选择文档知识库 |
| 把结论映射到本机源码文件和行号 | Code-Aware Analysis |
| 判断一次分析是否值得反馈、能贡献什么 | 结果下方“让 Agent 帮我判断是否应反馈” |
| 审阅并应用经过门控的分析改进 | 设置 → 自进化 / Evolution |
| 对多条本机 trace 跑同一个确定性分析 | `smp batch skill` |
| 先生成采集配置、再从 Android 设备抓 trace | `smp capture suggest/config/android` |
| 接入脚本或平台 | API / CLI / MCP 工具 |

## 跨场景系统证据

系统证据由可复用 Skill 提供，场景策略选择关键任务及依赖链。启动、滑动、输入响应、阻塞与其他性能场景采用统一时间范围和身份口径，并按相关性补充 Binder、锁、IO、内存、GPU 或显示链路。缺失拓扑不归入小核，未知调度策略不推断为 RT。根因详情完整可读；报告保留全部调查维度及证据引用。
