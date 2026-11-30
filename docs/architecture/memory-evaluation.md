# Memory 对照评测

此维护者入口评估指定记忆通道对分析的影响。它不会启用后台学习、发布 Skill 或应用 overlay。

```bash
npm --prefix backend run memory:evaluate:smoke
npm --prefix backend run memory:evaluate -- catalog catalog-request.json catalog.json
npm --prefix backend run memory:evaluate -- prepare spec.json plan.json
npm --prefix backend run memory:evaluate -- run plan.json result.json
```

`prepare` 只校验并冻结实验（包括当前真实存储的指纹）；`run` 会真实调用 plan 固定的 Provider，消耗其预算。输出文件采用排他创建，不覆盖旧证据。请为每次执行使用新输出路径。没有可持久化的包外数据目录时，`run` 返回 `memory_evaluation_NOT_AVAILABLE_persistent_external_data_root`，不会降级为临时成功结果。外部目录配置沿用 [Self-Evolution](../getting-started/self-evolution.md)。

## 输入与前置条件

`spec.json` 遵循 `backend/src/services/selfEvolution/memoryEvaluation.ts` 的 `MemoryEvaluationSpecV1`：

- `schemaVersion: 1` 与明确的 `scope`（tenant/workspace）。
- `pinned`：既有 EvalPinnedEnvironmentV1；明确 runtime、providerId、model、语言、工具清单哈希、overlay generation；`injections` 必须是 `selective`。
- `scoringClockMs`：所有记忆评分、衰减与 TTL 使用的固定时间；运行 deadline、取消和当前权限检查仍使用实时状态。
- `budget`：每次实际执行的 token、工具次数、墙钟、trace processor CPU 上限，采用既有评测预算合同。
- `cases`：既有 EvalCaseV1 的完整快照，必须同时有 validation 和 holdout，不能含 train。运行时必须与同 scope 的持久化 EvalCaseStore 完全一致，trace 仍由已有 materializer 校验和装载。
- `categories`：显式选择 `patterns`、`skillNotes` 中要评测的通道。`prepare` 从真实存储派生这些通道的完整可召回目录。
- `memories`：可省略；提供时只能断言与上述权威目录完全一致，不能删减条目或自行填写来源。目录的 ref 使用稳定内容身份，来源取自持久化准入、provenance/history、run→trace 关联及实际 curated note 文件。缺少可解析来源的学习记录、legacy ProjectMemory 或 runtime note 会使准备失败；不能把它们在输入里改成 curated。已策展 note 若带 sourceSessionId，也必须解析并检查原来源。来源与任何评测 case 重叠会拒绝。
- `candidate`：上述清单的子集，表示候选检索政策；首版不支持在实验中生成新的记忆正文。
- `nonMemory`：与既有 RunInjectionAttribution 同形，patterns/skillNotes 为空，cases/knowledgeDocs 等其他背景保持不变。

`catalog` 接收 `{scope,categories,scoringClockMs}`，只读输出当前权威目录；其 ref 可用于填写 `candidate`。它不补写缺失来源。

首版可变化的 category 为 `patterns` 和 `skillNotes`。项目记忆和 SQL 修正经验通过各自命名空间纳入 patterns。相同记忆在预取与主动检索中使用相同稳定内容哈希；查询分数、顺序和实际呈现内容另记为投影，不可把 recall 计数或生命周期 confirmed 当作正确性标签。

真实分析中由模型自主检索，因此选中条目是**允许曝光**，不要求每条都被使用。实际送入模型的条目进入既有曝光回执；选中但未调用不算曝光，未知版本被拒绝。比较前应确认 current/candidate 实际曝光量，current 臂零曝光会明确记为 `inconclusive / memory_evaluation_current_exposure_missing`，不会把第二次 off 当成有效记忆对照。

## 三臂如何执行

使用现有生产 ReplayRunner 执行两组配对：off↔current、off↔candidate。off 对应 baseline，另外两臂对应 candidate role；角色、持久化和 attestation 合同不另造。两组 off 共享冻结输入，但保持为两个独立观测，不冒充同一次 baseline 结果。

新增 `memory_selection` treatment 只改变允许曝光的冻结 ref 集合，不更改 Skill、Strategy 或实际存储内容，也不能转成可激活 overlay。每组配对保持相同来源语料、评分时间、模型与预算；组间的 Provider、registry、非记忆背景漂移会使总结果变成 `inconclusive`。受支持的记忆写入路径在实验上下文内不接受学习，防止前一臂的输出改变后一臂。计划载入和每组配对前后会重新读取真实存储指纹（权威 DB 行或 JSON、SQL 修正、notes、supersede 与撤回状态）；发现变化就拒绝发布本次完整比较，并保留失败回执。该检查保守覆盖全 scope，其他进程的合法记忆更新也会要求重新准备实验。

## 结果与证据边界

结果保存每个 case、split、arm 的 task 状态、累计 usage、实际 exposure、记忆曝光计数、配对判定及已有 scorer 的 golden 结果，并汇总每个处理臂的实际曝光量。没有 ground truth 时，`correctness` 是 `not_measured`，不把模型回答、执行完成或 SQL 成功率当正确性。任一运行失败、环境不一致、缺少匹配证明都保留 inconclusive，不能丢掉失败后只比较成功样本。

此入口不自动宣布“记忆提升了准确率”。需分别检查 validation/holdout 的正确性覆盖、误导与场景退化、工具/SQL 失败、token 和端到端延迟。候选只在净收益有证据时继续扩大。

`memory:evaluate:smoke` 是合成的门控/曝光/只读隔离测试，Provider 调用数为零；其通过不能代表真实 trace、真实 Provider 或质量收益验收。
