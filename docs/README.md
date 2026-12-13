# 文档索引

`dsh-waypoint` 是一个 DSH 插件：通过 SSH 把远端机器变成"本地"开发环境——注册主机后插件自己去远端装运行时，把远端工作区与 Session 镜像进侧边栏，并用一条隧道转发终端、文件和端口。

这页是 `docs/` 的索引。所有页面均为中文，按读者分成四个目录：

| 目录 | 收什么 | 写给谁 |
|---|---|---|
| [`usage/`](usage/getting-started.md) | 装、用、配、安全 | 使用者与运维 |
| [`internals/`](internals/architecture.md) | 机制：一个远端目录怎么变成本地工作区 | 改代码的人 |
| [`contributing/`](contributing/development.md) | 构建、测试、验收、适配新 DSH 版本 | 贡献者与维护者 |
| [`design/`](design/remote-catalog-bridge.md) | 设计取舍记录（每篇都是别处没有记录的） | 想知道"为什么不是另一种做法"的人 |

## 从这里开始

| 你想做什么 | 从这里开始 |
|---|---|
| **我要安装并使用** | [快速上手](usage/getting-started.md) → 出问题看 [运维指南](usage/operations.md) 的故障排查表 |
| **我要改代码** | [远端工作区原理](internals/architecture.md) → 按那张"想改 X 看哪里"表跳到具体机制页 |
| **我正在排障** | [运维指南](usage/operations.md) 的故障排查表 → 按症状跳到连接、工作区或会话页 |
| **我要从上游 `dsh-remote` 迁移过来** | [运维指南 §13](usage/operations.md#13-从上游-dsh-remote-bundle-迁移过来) |

## `usage/` — 上手与运维

| 页面 | 回答什么问题 | 写给谁 |
|---|---|---|
| [快速上手](usage/getting-started.md) | 装插件、加主机、建工作区、发第一条提示，每一步点哪里、看到什么 | 首次使用者 |
| [运维指南](usage/operations.md) | 日常操作与故障排查：加主机、加工作区、用镜像会话、预览 dev server、更新、清理残留进程、从上游 bundle 迁移 | 运维 |
| [配置参考](usage/configuration.md) | 本地插件与远端 agent 的每一个配置键，默认值、作用、何时该改 | 运维、排障者 |
| [安全](usage/security.md) | 威胁模型：token 等于远端 shell 访问；凭据落在哪台机器；主机密钥；加固清单 | 安全审计者、运维 |

## `internals/` — 工作机制

| 页面 | 回答什么问题 | 写给谁 |
|---|---|---|
| [远端工作区原理](internals/architecture.md) | 总图：一个远端目录怎么在运行时变成本地工作区；每个包负责什么；替换了哪些 Host 服务；改动从哪入手 | 新加入的开发者 |
| [连接远端主机](internals/connection.md) | 发现、bootstrap 边界、隧道、连接维持，以及重启与重装的差别 | 开发者、排障者 |
| [远端工作区](internals/workspaces.md) | 锚点是什么、为什么是空的；同步 pass；三种状态；移除与恢复 | 开发者、运维 |
| [镜像会话](internals/sessions.md) | 本地会话怎么诞生、门面 Agent 是什么、seed 窗口怎么截，以及归档、重命名、fork 为什么必须打到远端 | 开发者 |
| [上行事件与压缩](internals/session-events.md) | 两条流加一个 poll、游标推进、空洞的五种状态、序号映射为什么落盘、压缩卡片怎么重建 | 改镜像读取路径的人 |
| [会话适配器](internals/session-adapters.md) | Remote 命名空间分类（什么转发、什么拒绝、什么留本地）、下行提示、审批桥、提问桥、`/` 菜单 | 改适配器的人 |
| [文件与终端](internals/files-and-terminals.md) | 文件列表、搜索、Git、`@` 菜单与 PTY 怎么到达远端机器 | 开发者 |
| [端口转发](internals/port-forwarding.md) | 点一个 loopback 链接怎么打开远端 dev server，以及它做不到什么 | 开发者 |
| [模型凭据](internals/model-credentials.md) | 模型密钥放在哪台机器上，远端被告知了什么 | 开发者、运维 |
| [远端开发线协议](internals/protocol.md) | 线上契约：端点、信封、错误表、每条路由、数值边界、机器校验的导出清单 | 实现者、审计者 |
| [镜像路径的主机归属](internals/mirror-host-resolution.md) | 一个远端绝对路径为什么不能反推出主机，歧义为什么被拒绝而不是猜 | 改路径归属的人 |
| [本地状态的所有权](internals/local-state-ownership.md) | 影子会话自留了哪些状态（日志、磁盘、内存、纯本地）、重建会丢什么、六类冲突来源，以及新增状态时的判据 | 给镜像加状态、或解释“两边为什么不一样”的人 |

## `contributing/` — 贡献与发版

| 页面 | 回答什么问题 | 写给谁 |
|---|---|---|
| [开发](contributing/development.md) | 工作区布局、构建脚本、文档门禁、Windows 包管理器 shim | 贡献者 |
| [测试](contributing/testing.md) | 从隔离沙箱到真实主机运行的每一层验证，以及 CI 的三个 job | 贡献者 |
| [验收运行](contributing/acceptance.md) | 真实主机上的验收 harness：运行前怎么认证主机，为什么环境故障不能报成产品故障 | 有 SSH 主机的贡献者 |
| [适配新的 DSH 版本](contributing/adapting-to-dsh-releases.md) | 从一个已测试的 DSH 版本迁到下一个的完整清单 | 维护者 |
| [架构评审](contributing/architecture-review.md) | 七条结构性结论、每个数值上限的作用域、主机动作与状态表、分阶段整改判据 | 维护者、准备动结构的人 |
| [踩坑记录与历史决策](contributing/pitfalls.md) | 已经修掉的坑、量过又推翻的结论、被否掉的替代方案，以及明知的未做项 | 动手改机制之前先查一眼的人 |
| [待办与验收覆盖的缺口](contributing/open-items.md) | 本仓库改得动但还没做的事（各自卡在谁、关闭判据），以及哪些行为今天没有机器证据、哪些只能人工验收 | 维护者、补场景的人 |
| [看似死代码但不能删](contributing/dead-code.md) | 看起来没人引用却必须留下的符号，以及仍覆盖它的检查 | 维护者 |

## `design/` — 设计取舍

这些页面存在的原因是别处没有记录它们的取舍。它们讲**为什么**是这样、以及被否决的方案错在哪；机制本身在 `internals/` 的页面里。

- [镜像会话的远端命令与技能目录](design/remote-catalog-bridge.md)
- [`@` 文件引用](design/remote-file-references.md)
