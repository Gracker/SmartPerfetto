# 跨会话记忆治理

SmartPerfetto 的分析模式、SQL 修正经验和 Skill Notes 是调查提示，不是当前
Trace 的证据。`confirmed` 表示旧有生命周期状态，不表示事实已经核验；管理 API
把模式的支持程度标为 `historical_hint`。当前 run 的结论仍由当前 Trace 采集支持。

## 准入与来源

学习仍要求产品签发的、绑定 run 和 workspace 的公开分析权限。私有、未知和
评测回放不能写入共享学习。记忆治理不扩大源码/知识库授权，不把外部文字提升为
用户指令，也不恢复已退役的自动学习 case 管线。

新的模式合并保留来源 run 集合和适用上下文。撤回时从存储记录解析来源，客户端
不能提供替代来源作为证明。历史条目缺少来源时不补造支持证据。

## 撤回与运行中上下文

管理 API 要求登录及 `audit:read`；修改还要求 `self_evolution:curate`。
晋升的 reviewer 与时间来自认证身份和服务端。接口如下：

| 接口 | 用途 |
|---|---|
| `GET /api/memory/patterns` | 查看当前 scope 的已准入模式标识和生命周期状态 |
| `POST /api/memory/patterns/:entryId/withdraw` | 撤回模式及其已记录来源的派生学习 |
| `GET /api/memory/withdrawals` | 查看当前 scope 的撤回记录 |
| `POST /api/memory/withdraw-learning` | 用 `{actionId}` 幂等撤回该 workspace 的旧代学习，包括已淘汰的来源 |
| `DELETE /api/memory/:entryId` | 撤回并删除项目记忆 |

学习代际重置只作用于分析模式、SQL 修正和运行时学习笔记；手工 ProjectMemory
与产品静态策展笔记保留，各自按 ID 撤回仍有效。旧运行时笔记没有新代际的准入机制，重置后新增的这类笔记
也不会注入，需要先经现有策展流程晋升；本次不恢复其自动写入管线。

撤回记录先持久化，再清理内容。相同请求可安全重试；撤回记录本身不通过普通记忆
删除接口移除。读取、模型派发以及学习提交会检查最新撤回状态，提前开始的旧 run
不能用新 ID 写回已撤回经验。记录不可读时拒绝使用，不按空库处理。

每个 run 记录其消费的记忆引用。公开与私有 run 都检查撤回；无法安全去除 native
上下文中的旧内容时，结束当前 run，由后续请求构建新的上下文。已发送给 Provider
的内容不能倒追回收。产品历史保留原 run 的权威标识和版本；撤回后排除版本不符或无从证明的旧历史，
不依赖机器时钟，也不把旧结果补签为最新版本。新的有效历史仍可用于后续对话，
这不删除用户持久化的历史报告。

## 存储与恢复

撤回账本通过 `resolveMemoryGovernancePath` 定位，在已持久化的用户数据根目录内
`.memory-governance/<scope-hash>.json` 中，按
tenant/workspace 分文件隔离。数据根内 `.memory-authority/<scope-hash>.json`
记录权威标识和初始化状态：首次空初始化中断可重试；已完成初始化后账本丢失则拒绝
使用，数据目录搬迁也不能静默丢掉撤回约束。Docker 既有的数据卷同时保存账本和标记；读取不创建文件。

支持的 enterprise 快照恢复会在任何修改前检查所有目标，并保留当前账本与权威标记，
不会从旧快照覆盖或重建缺失权威。目标直接落入撤回账本目录
时，以 `memory_governance_restore_overlap` 拒绝，运维者须先调整恢复流程以保留
最新撤回权威。新快照还绑定撤回账本位置，换数据根恢复时以
`memory_governance_restore_authority_mismatch` 拒绝静默换账本。旧快照的异地恢复
必须由运维者独立保留最新撤回账本。普通同根知识快照恢复不能撤销既有删除。备份用户数据时应同时保存
撤回账本和标记；任意手工整盘回滚和不兼容旧程序不在此保证范围内。

产品 curated loader 提供的静态 Skill Notes 不属于旧代学习，scope-wide 撤回不禁用它们；
按 ID 撤回仍生效，JSON 或运行时笔记不能伪造该来源。

非默认 tenant/workspace 的 ProjectMemory 要求 DB 权威存储；legacy/dual-write
共享本地文件不再向它们开放读取或修改。默认单机行为保留。

此功能不切换现有知识存储权威：legacy/dual-write/cutover/retired 仍遵循现有
迁移合同；不自动开启 enterprise，不引入向量扩展，不接管反馈 JSONL 事实日志。

## 评测与限制

预注入和主动 recall 使用共享的评测门控与归因。引用保留
`category/id/contentHash` 合同；被裁掉或未送出的内容不能算作已曝光。
对照实验需要冻结记忆语料、评分时钟及模型配置，控制指定记忆通道，保持其他
知识通道一致，禁止把回放结果重新写入记忆。

运行验收必须区别确定性回归、真实 Provider 的收益评测和产品发布。当前治理
不会自动生成新的可信项目事实；ProjectMemory 的完整策展写入产品仍是独立范围。
