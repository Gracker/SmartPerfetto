# 平台兼容与验证边界

[English](platform-compatibility.en.md) | [中文](platform-compatibility.md)

<!-- i18n-headings: paired -->

SmartPerfetto 有四种分发 / runtime 家族；产品内部仍有更多具体入口。宿主系统、实际
运行系统和发布证据不能混为一谈：
例如 macOS 上的 Docker Desktop 仍运行 Linux container，交叉构建出的 Windows 归档也
不等于已经在 Windows 上启动验证。

| 入口 | 推荐宿主 / target | CPU 架构边界 | runtime 是否随产物提供 | 更新路径 | 当前证据类别 |
|---|---|---|---|---|---|
| Source Web (`./start.sh`) | macOS、Linux；原生 Windows 开发使用 WSL2 | 由 Node.js 24 和当前原生依赖约束（Go 只用于构建 portable launcher） | 否；使用宿主 Node.js，并准备固定 trace processor | Git 同步后重新启动 | source build、readiness 和项目门禁 |
| npm CLI (`smp`) | 支持 Node.js 24 的 macOS、Linux、Windows shell | Linux x64、macOS arm64、Windows x64 随包提供 trace processor；其他 host 按固定版本下载且可能不受支持 | CLI runtime 随 npm 包；不包含 Web launcher | npm 安装新的明确版本 | npm pack contract + 空目录真实安装 smoke |
| Docker image | 任意可运行兼容 Linux container 的 Docker host；实际 runtime 是 Linux | 发布镜像为 `linux/amd64`、`linux/arm64` | 是；镜像包含 Node、后端、提交版 UI 和固定 trace processor | 拉取明确 tag 后重建 container | image build/health + 已发布 tag/manifest 验收 |
| Portable archive | Windows 10 / Windows Server 2016 及以上 x64、macOS arm64 13.5+、Linux x64 glibc 2.34+；必须在匹配 target 上运行，不支持 Alpine 等 musl 系统 | 每个归档只支持文件名和 manifest 声明的单一 target；Windows、macOS 最低系统版本写入 manifest，macOS 同时以包内 `LSMinimumSystemVersion` 为准 | 是；包含 launcher、Node、原生依赖、后端、提交版 UI 和固定 trace processor | 下载新归档并按平台说明迁移/保留数据 | static package contract + 全 payload ELF/Mach-O 最低版本审计 + 匹配 target 的 exact-archive runtime smoke + GitHub release 验收 |

## 证据类别

1. **Packaged/static contract**：验证版本、target、manifest、目录、固定依赖和静态签名。
   这能发现错误归档，但不能证明目标系统能启动。
2. **Target-native runtime smoke**：在归档声明的 OS/arch 上运行同一份最终字节，检查
   `127.0.0.1` health、包内 runtime、最小 trace processor 查询、受控退出和端口释放。
3. **Published-surface acceptance**：在对应分发面核对不可变版本、远端 digest、tag/
   manifest 或空目录安装等公开状态。它不能由本地构建结果替代。

任一层缺少证据时，只报告已完成的层级；Windows/Linux 交叉构建不能写成 Windows/Linux
runtime smoke，Docker host 的操作系统也不能写成 container target。

Windows 用户操作以 [Windows 指南](../getting-started/windows.md) 为准。托管的 exact-archive
smoke 在 Windows Server 2025 runner 上运行最终 Windows x64 归档，检查包内 runtime、health、
最小 trace processor 查询、实际加载 SQLite/sodium、Windows DPAPI SecretStore probe、受控退出和
端口释放；macOS 与 Linux 分别在 macOS 15 和 Ubuntu 24.04 runner 上运行。某个版本是否已有这份证据，
以该版本 GitHub release 的 smoke 证据为准。runner 证据不等于 Windows 10/11 桌面、SmartScreen
或 Provider UI 已人工验收。

## Perfetto 版本和旧 Trace

[处理器版本](../../scripts/trace-processor-pin.env)固定了 UI/WASM、原生 Trace Processor 和 SQL 参考资料共同使用的上游修订。公开 Perfetto Skill 单独固定官方参考版本。录制端由设备或[录制工具版本](../../scripts/perfetto-recording-tools-pin.env)决定。更新分析端不会改变旧 Trace 的内容，也不会把设备切换到新版本默认使用的 TraceBufferV2。

构建 SmartPerfetto 时使用主仓库记录的 `perfetto/` 子模块提交。fork 的 `main` 可能已经合入更新的 Google 源码，而对应的五平台处理器仍未齐备。

| 分析场景 | 解读与兼容边界 |
|---|---|
| Android 启动阶段 | 在已定位的启动进程主线程上，分别累计启动窗口内开始、且时长为正的 `bindApplication`、`activityStart`、`activityResume` slice。旧处理器可从原始 slice 计算同一口径。未观察到的阶段保留空值，三项之和不能替代 TTID 或 TTFD。 |
| CUJ 帧 | 新版 `android.cujs` 保留只提交 SurfaceControl 事务的交互。某个 `doFrame` 即使没有 `DrawFrame`，只要满足 CUJ 的 vsync、时间和实际 FrameTimeline 匹配条件，仍可进入逐帧统计。这类帧只支持 UI 线程阻塞归因。跨版本比较帧数、时长前，用同一处理器重算两侧。 |
| 进程状态 | `android_process_state_intervals` 适合按 UPID 查看状态与驻留区间。状态切换原因、进程启动和退出信息需要更详细的数据。Skill 会探测处理器能力，旧处理器缺表和 Trace 未录到状态是两种不同结果。 |
| 内存与频率 | 同一 ART 堆根可能显示为 `JNI_GLOBAL` 或 `ROOT_JNI_GLOBAL`。sys_stats 的设备频率可能在旧版 `clock_frequency` 轨道或新版 `linux_device_frequency` 轨道。按实际根类型和轨道来源匹配；未录到的计数器不能按 0 计。 |
| 双 Trace 与本机文件 | 比较内存前，在各自会话中解析进程和时间窗口，并核对录制的信号。单 Trace UI 不会因此获得第二份 Trace 或录制权限。保持 SQL 文件访问关闭，使用现有双 Trace 流程，无需为比较开启 `ATTACH DATABASE`。 |

## 网络绑定边界

本地和自托管的 SmartPerfetto UI 不启用 Google Analytics 或 Google 托管的默认扩展服务。手工添加的扩展仍使用各自配置的地址。

Source Web 默认把前后端监听到 IPv4 loopback `127.0.0.1`。若维护者确实需要暴露源码
前端，可显式设置 `SMARTPERFETTO_FRONTEND_BIND_HOST`；这会改变本机安全边界，不能仅
因为日志或访问 URL 仍使用 loopback 就假定服务未对外监听。Portable launcher 为避免把
本机 Provider 与 trace 数据意外暴露到网络，会把前后端监听固定为 `127.0.0.1`，不继承
ambient bind-host 变量。Docker 内部则显式使用 `0.0.0.0`，宿主暴露范围由 compose 的
publish host 控制，默认仍只发布到宿主 `127.0.0.1`。

## 事实所有权

- 安装和首次运行：[快速开始](../getting-started/quick-start.md)
- Windows 下载、配置、更新与排障：[Windows 指南](../getting-started/windows.md)
- Node、Provider 和部署配置：[配置指南](../getting-started/configuration.md)
- npm CLI 平台与 fallback：[CLI](cli.md)
- portable target、数据目录和迁移：[免安装包](portable-packaging.md)
- 发布顺序和 published-surface 验收：[发布流程](release.md)
- Agent/维护者验证门禁：[测试规则](../../.claude/rules/testing.md)
- UI/CLI 更新提示和各分发更新动作：[应用更新](../getting-started/application-updates.md)

应用更新检查只报告可用版本和推荐动作，不会替换正在运行的源码、npm 包、Docker
container 或 portable 目录。
