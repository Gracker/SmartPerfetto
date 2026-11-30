# Memory 对照评测

此维护者入口评估指定记忆通道对分析的影响。它不会启用后台学习、发布 Skill 或应用 overlay。

```bash
npm --prefix backend run memory:evaluate:smoke
npm --prefix backend run memory:evaluate -- bootstrap bootstrap-request.json bootstrap.json
npm --prefix backend run memory:evaluate -- doctor doctor-request.json doctor.json
npm --prefix backend run memory:evaluate -- train doctor-request.json training.json
npm --prefix backend run memory:evaluate -- catalog catalog-request.json catalog.json
npm --prefix backend run memory:evaluate -- prepare spec.json plan.json
npm --prefix backend run memory:evaluate -- run plan.json result.json
```

`prepare` 只校验并冻结实验（包括当前真实存储的指纹）；`run` 会真实调用 plan 固定的 Provider，消耗其预算。输出文件采用排他创建，不覆盖旧证据。请为每次执行使用新输出路径。没有可持久化的包外数据目录时，`run` 返回 `memory_evaluation_NOT_AVAILABLE_persistent_external_data_root`，不会降级为临时成功结果。外部目录配置沿用 [Self-Evolution](../getting-started/self-evolution.md)。

## 首次准备与隔离

`bootstrap/doctor/train` 是完整源码 checkout 的维护者入口，不是安装包的 `smp` 命令。先用现有 `npm --prefix backend run trace:materialize` 准备仓库语料；缺少语料时明确返回不可用，不生成替代 Trace。

实验进程必须显式配置绝对路径：

| 配置 | 位置 |
|---|---|
| `SMARTPERFETTO_BACKEND_DATA_DIR` | 实验根内的数据目录 |
| `SMARTPERFETTO_BACKEND_LOG_DIR` | 实验根内的日志和学习记录目录 |
| `SMARTPERFETTO_ENTERPRISE_DB_PATH` | 实验根内的数据库文件 |
| `UPLOAD_DIR`、`SMARTPERFETTO_TRACE_UPLOAD_DIR` | 实验根内的上传根和 Trace 目录 |
| `PROVIDER_DATA_DIR_OVERRIDE` | 实验根之外、已经存在的 Provider 目录 |

实验根必须与源码根分离；检查会解析符号链接及尚未创建路径的既有祖先。不会复制 Provider 密钥或更改活跃 Provider。仅改数据根不够：模式、SQL 修正和运行时笔记沿用独立日志根。

`bootstrap-request.json` 包含 `scope: {tenantId, workspaceId}` 和 `experimentRoot`。固定清单在 `backend/tests/e2e/memory-evaluation-fixtures/manifest.json`，输出 `receipt` 与单独的 `oracleReview`：

- train：`system-scheduling-evidence`，原始家族 `android-scroll-customer`。
- validation：`lock-held-ownership`，原始家族 `android-startup-heavy`。
- holdout：`memory-gc-pressure`，原始家族 `android-startup-light`。

来源关系取自真实 catalog，base、overlay、合并产物和构建记录分别核对。合并产物 SHA 在版本化清单中固定；`case.json` 的 overlay SHA 不能替代它。重复导入幂等，内容变化或同 ID 冲突会拒绝。三个家族仍共享生成器和 processor revision；来源内容隔离不代表 SQL schema 知识或统计分布独立。

Oracle 的数值来自已提交的构造场景，随输出给出只读 SQL，需用固定 processor 与人工复核。它不会写入问题或 `groundTruth`，不成为自动答案评分。

## 训练与前置诊断

`doctor-request.json` 包含：

```json
{
  "scope": {"tenantId": "default-dev-tenant", "workspaceId": "default-workspace"},
  "experimentRoot": "/absolute/path/to/experiment",
  "bootstrapReceipt": {},
  "categories": ["patterns"],
  "candidate": [],
  "scoringClockMs": 0,
  "budget": {"schemaVersion": 1, "maxTokens": 150000, "maxToolCalls": 20, "maxWallclockMs": 240000, "maxTraceProcessorCpuMs": 30000}
}
```

把 `bootstrapReceipt` 替换为 bootstrap 输出的完整 `receipt`，把评分时钟设为本次冻结时的 epoch 毫秒；上述预算只是可调整示例。`candidate` 必须明确选择目录中的 ref 子集；空数组表示候选策略不注入任何指定记忆。可选 `providerId` 必须与训练时当前活跃 Provider 一致。

没有 `sourceRunId` 时，doctor 检查训练前置，返回 `trainingReady`；它不调用模型，`providerReadiness: configuration_only` 不证明网络或凭证服务可用。工具清单尚未观测，不填写假 hash。Token 是响应后观测，CPU 是采样限制，不是硬费用上限。

`train` 只支持默认本地 owner，复用真实 CLI 的 fresh-session、full、源码关闭、无私有知识的分析入口，在评测只读上下文之外执行一次。它不制造 LearningAdmission，也不保证一定产生记忆。普通 CLI 的默认 manifest store 可能仅在内存；此入口在同进程读取真实封存对象，并在完整公开运行、来源指纹和配置均匹配后追加到持久 store，不从侧写文件重建，不初始化 legacy migration。

训练查询要求实际读取当前 Trace；若运行时意图没有触发来源探测，缺少 ready 指纹就停止并报告来源不可用，不重试。超时、失败、私有结果或 pin 漂移也不会成为成功训练。

训练完成后，将真实 `training.json.runId` 填入 doctor 请求的 `sourceRunId`，更新评分时钟，再运行 doctor。它重新核对实际用例、public/completed 状态、封存 manifest、当前配置和每条记忆的训练来源。没有合法记忆时 `replayReady` 为 false，不能升级旧记录绕过拒绝。

只有 `replayReady: true` 才将输出的 `spec` 保存为 `spec.json`，继续 `prepare → run`。pins 来自真实源运行，标为 `source_run_observed`；未来每次 replay 的环境证明仍是最终依据，动态工具集合改变可使首个付费运行变成 inconclusive。最小两份评测用例需要 8 次分析执行，重试为零。

所有带输出路径的命令在解析和检查之前排他预留结果文件；前置失败也保留脱敏原因。doctor/train 不就绪退出码为 2。目录和 doctor 按批次复用来源数据库快照，保留已提交 WAL 和一致读视图；大型数据库的快照成本尚未评测。

## 输入与前置条件

`spec.json` 遵循 `backend/src/services/selfEvolution/memoryEvaluation.ts` 的 `MemoryEvaluationSpecV1`：

- `schemaVersion: 1` 与明确的 `scope`（tenant/workspace）。
- `pinned`：既有 EvalPinnedEnvironmentV1；明确 runtime、providerId、model、语言、工具清单哈希、overlay generation；`injections` 必须是 `selective`。
- `scoringClockMs`：所有记忆评分、衰减与 TTL 使用的固定时间；运行 deadline、取消和当前权限检查仍使用实时状态。
- `budget`：每次实际执行的 token、工具次数、墙钟、trace processor CPU 上限，采用既有评测预算合同。
- `cases`：既有 EvalCaseV1 的完整快照，必须同时有 validation 和 holdout，不能含 train。运行时必须与同 scope 的持久化 EvalCaseStore 完全一致，trace 仍由已有 materializer 校验和装载。
- `categories`：显式选择 `patterns`、`skillNotes` 中要评测的通道。`prepare` 从真实存储派生这些通道的完整可召回目录。
- `memories`：可省略；提供时只能断言与上述权威目录完全一致，不能删减条目或自行填写来源。目录的 ref 使用稳定内容身份，来源取自持久化准入、provenance/history、run→trace 关联及实际 curated note 文件。缺少可解析来源的学习记录或 legacy ProjectMemory 会使准备失败。旧运行时笔记已从召回与目录中隔离。已策展 note 若带 sourceSessionId，也必须解析并检查原来源。来源与任何评测 case 重叠会拒绝。
- `candidate`：上述清单的子集，表示候选检索政策；首版不支持在实验中生成新的记忆正文。
- `nonMemory`：与既有 RunInjectionAttribution 同形，patterns/skillNotes 为空，cases/knowledgeDocs 等其他背景保持不变。

`catalog` 接收 `{scope,categories,scoringClockMs}`，只读输出当前权威目录；其 ref 可用于填写 `candidate`。它不补写缺失来源。

首版可变化的 category 为 `patterns` 和 `skillNotes`。项目记忆和 SQL 修正经验通过各自命名空间纳入 patterns。相同记忆在预取与主动检索中使用相同稳定内容哈希；查询分数、顺序和实际呈现内容另记为投影，不可把 recall 计数或生命周期 confirmed 当作正确性标签。

真实分析中由模型自主检索，因此选中条目是**允许曝光**，不要求每条都被使用。工具曝光以运行时适配器最终交付的完整片段为准，取消或丢弃不计入。案例预注入、标签召回、证据召回和相似结果附带案例均按同一案例版本选择。比较前应确认 current/candidate 实际曝光量，current 臂零曝光会明确记为 `inconclusive / memory_evaluation_current_exposure_missing`，不会把第二次 off 当成有效记忆对照。

## 三臂如何执行

使用现有生产 ReplayRunner 执行两组配对：off↔current、off↔candidate。off 对应 baseline，另外两臂对应 candidate role；角色、持久化和 attestation 合同不另造。两组 off 共享冻结输入，但保持为两个独立观测，不冒充同一次 baseline 结果。

新增 `memory_selection` treatment 只改变允许曝光的冻结 ref 集合，不更改 Skill、Strategy 或实际存储内容，也不能转成可激活 overlay。每组配对保持相同来源语料、评分时间、模型与预算；组间的 Provider、registry、非记忆背景漂移会使总结果变成 `inconclusive`。受支持的记忆写入路径在实验上下文内不接受学习，防止前一臂的输出改变后一臂。计划载入和每组配对前后会重新读取真实存储指纹（权威 DB 行或 JSON、SQL 修正、策展案例及案例搜索输入、notes、supersede 与撤回状态）；发现变化就拒绝发布本次完整比较，并保留失败回执。该检查保守覆盖全 scope，其他进程的合法记忆更新也会要求重新准备实验。案例版本或存储指纹合同升级后，请重新生成计划。

## 结果与证据边界

结果保存每个 case、split、arm 的 task 状态、累计 usage、实际 exposure、记忆曝光计数、配对判定及已有 scorer 的 golden 结果，并汇总每个处理臂的实际曝光量。普通文本输出仍可发布运行和曝光回执，声明质量标为 `not_measured`。缺少有效曝光证明时计数为 `null`，已观测到零时才计零。没有 ground truth 时，`correctness` 为 `not_measured`。仅有运行回执的配对仍不能通过要求实测声明质量的提案准入。任一运行失败、环境不一致、缺少匹配证明都保留 inconclusive，不能丢掉失败后只比较成功样本。

此入口不自动宣布“记忆提升了准确率”。需分别检查 validation/holdout 的正确性覆盖、误导与场景退化、工具/SQL 失败、token 和端到端延迟。候选只在净收益有证据时继续扩大。

`memory:evaluate:smoke` 是合成的门控/曝光/只读隔离测试，Provider 调用数为零；其通过不能代表真实 trace、真实 Provider 或质量收益验收。
