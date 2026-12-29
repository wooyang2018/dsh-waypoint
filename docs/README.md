# 文档索引

`dsh-waypoint` 是一个 DSH 插件：通过 SSH 把远端机器变成"本地"开发环境——注册主机后插件自己去远端装运行时，把远端工作区与 Session 镜像进侧边栏，并用一条隧道转发终端、文件和端口。

这页是 `docs/` 的索引。所有页面均为中文，按读者分成三个目录，另设 `specs/` 存放已批准的设计规格：

| 目录 | 收什么 | 写给谁 |
|---|---|---|
| [`usage/`](usage/getting-started.md) | 装、用、配、安全 | 使用者与运维 |
| [`internals/`](internals/architecture.md) | 机制：一个远端目录怎么变成本地工作区 | 改代码的人 |
| [`contributing/`](contributing/development.md) | 构建、测试、验收、适配新 DSH 版本 | 贡献者与维护者 |
| [`specs/`](specs/2026-12-26-mirror-pending-snapshot.md) | 已批准的设计规格：背景、边界与验收 | 实施与评审的人 |
| [镜像会话标题的单一远端权威](specs/2026-12-27-shadow-session-title-authority.md) | 镜像只从远端日志写标题、禁用本地兜底；空白草稿保持 DSH 原生文案和无 Rename 入口，只为已物化镜像转发重命名 | 实施与评审的人 |

## 从这里开始

| 你想做什么 | 从这里开始 |
|---|---|
| **我要安装并使用** | [快速上手](usage/getting-started.md) → 出问题看 [运维指南](usage/operations.md) 的故障排查表 |
| **我要改代码** | [远端工作区原理](internals/architecture.md) → 按那张"想改 X 看哪里"表跳到具体机制页 |
| **我正在排障** | [运维指南](usage/operations.md) 的故障排查表 → 按症状跳到连接、工作区或会话页 |

## `usage/` — 上手与运维

| 页面 | 回答什么问题 | 写给谁 |
|---|---|---|
| [快速上手](usage/getting-started.md) | 装插件、加主机、建工作区、发第一条提示，每一步点哪里、看到什么 | 首次使用者 |
| [运维指南](usage/operations.md) | 日常操作与故障排查：加主机、加工作区、用镜像会话、预览 dev server、更新、故障排查 | 运维 |
| [配置参考](usage/configuration.md) | 本地插件与远端 agent 的每一个配置键，默认值、作用、何时该改 | 运维、排障者 |
| [安全](usage/security.md) | 威胁模型：token 等于远端 shell 访问；凭据落在哪台机器；主机密钥；加固清单 | 安全审计者、运维 |

## `internals/` — 工作机制

| 页面 | 回答什么问题 | 写给谁 |
|---|---|---|
| [远端工作区原理](internals/architecture.md) | 总图：一个远端目录怎么在运行时变成本地工作区；每个包负责什么；替换了哪些 Host 服务；改动从哪入手 | 新加入的开发者 |
| [连接远端主机](internals/connection.md) | 发现、bootstrap 边界、隧道、连接维持，以及重启与重装的差别 | 开发者、排障者 |
| [远端工作区](internals/workspaces.md) | 锚点是什么、为什么是空的；同步 pass；三种状态；移除与恢复 | 开发者、运维 |
| [镜像会话](internals/sessions.md) | 本地会话怎么诞生、门面 Agent 与子代理回执、seed 窗口、草稿物化，以及归档、远端标题与 fork | 开发者 |
| [上行事件与压缩](internals/session-events.md) | 两条流加一个 poll、可见性与轮询调度、游标推进、空洞的处置、内存序号映射与压缩卡片的呈现 | 改镜像读取路径的人 |
| [分布式日志投影协议](internals/replay-protocol.md) | 影子镜像重放的技术理念：三方状态、崩溃窗口、本地写入身份、压缩事务与 DSH 版本契约 | 改镜像重放或设计恢复机制的人 |
| [会话适配器](internals/session-adapters.md) | Remote 命名空间与路径边界、下行提示、子代理控制、审批与提问桥、标题双层保护、`/` 菜单与 Timeline/投影 | 改适配器的人 |
| [文件与终端](internals/files-and-terminals.md) | 文件面板、搜索与 Git 数据、`@` 菜单、远端原生 Forge 面板、变更卡片与原生 PTY | 开发者 |
| [端口转发](internals/port-forwarding.md) | 点一个 loopback 链接怎么打开远端 dev server，以及它做不到什么 | 开发者 |
| [远端开发线协议](internals/protocol.md) | 线上契约：端点、信封、错误表、每条路由、数值边界、机器校验的导出清单 | 实现者、审计者 |
| [本地状态的所有权](internals/local-state-ownership.md) | 影子会话自留了哪些状态（日志、磁盘、内存、纯本地）、重建会丢什么、六类冲突来源，以及新增状态时的判据 | 给镜像加状态、或解释“两边为什么不一样”的人 |

## `contributing/` — 贡献与发版

| 页面 | 回答什么问题 | 写给谁 |
|---|---|---|
| [开发](contributing/development.md) | 工作区布局、构建脚本、测试工程、文档门禁、Windows 包管理器 shim | 贡献者 |
| [验收运行](contributing/acceptance.md) | 真实主机上的验收 harness：运行前怎么认证主机，为什么环境故障不能报成产品故障 | 有 SSH 主机的贡献者 |
| [适配新的 DSH 版本](contributing/adapting-to-dsh-releases.md) | 从一个已测试的 DSH 版本迁到下一个的完整清单 | 维护者 |
| [待办与验收覆盖的缺口](contributing/open-items.md) | 本仓库改得动但还没做的事（各自卡在谁、关闭判据），以及哪些行为今天没有机器证据、哪些只能人工验收 | 维护者、补场景的人 |

## `specs/` — 已批准的设计规格

| 页面 | 回答什么问题 | 写给谁 |
|---|---|---|
| [镜像 pending 读取合并进 snapshot](specs/2026-12-26-mirror-pending-snapshot.md) | 如何把每轮 poll 的 pending 读取并入 snapshot、保持显式刷新受 `PollGate` 约束，并按 `hostId` 做 O(1) 主机查找 | 实施与评审的人 |
| [SSE 健康时轮询降为对账频率](specs/2026-12-26-mirror-stream-poll-reconcile.md) | 流健康时 poll 如何降为兜底对账频率、流异常如何立即恢复快轮询，以及多 follower 如何共享一个心跳 ticker | 实施与评审的人 |
| [移除停机注记、`ask` 主机密钥选项与 `remoteDshVersion`](specs/2026-12-26-agent-discovery-config-cleanup.md) | 状态文件只写绑定事实、发现返回结构化结果与恢复规则表，以及两项配置删除的范围与验收 | 实施者、审查者 |
| [模型凭据只保留按主机的两种模式](specs/2026-12-26-simplify-model-credential-modes.md) | 删除 `credentialProxy`、`copyModelKey`、`remoteModelBaseUrl` 三个种子键与本地 key 复制路径，默认来源硬编码为本地代理 | 实施者、审查者 |
| [配置键收敛为每个包一张字段表](specs/2026-12-26-config-fields-table.md) | 如何让每个包唯一的 `CONFIG_FIELDS` 表同时派生 schema、默认值、数值范围与 `resolveConfig`，以及两个跨键例外保留在哪 | 实施者、审查者 |
| [镜像会话的完整远端 worktree](specs/2026-12-27-remote-worktree.md) | 如何把镜像的 Forge 面板整体委托给远端原生控制器，草稿何时物化，连接期怎样启用官方套件，以及归档清理的真实删除与回执 | 实施者、审查者 |
| [适配 DSH 0.4.0-rc.1](specs/2026-12-28-adapt-dsh-040-rc1.md) | 只支持 0.4 线、迁移 cordis/schemastery 与 WorkspaceFiles/WorkingDirectory 契约，并用本机与 native3 验证 | 实施者、审查者 |
| [补齐 0.4.0-rc.1 镜像适配的四项缺口](specs/2026-12-29-mirror-rc1-gaps.md) | 镜像 `worktreeUi` 转发、镜像工作区文件夹同步、镜像会话搜索与 `workingDirectoryHost` 投影的设计与验收 | 实施者、审查者 |
| [镜像会话 fork 的真主机覆盖](specs/2026-12-29-fork-real-host-coverage.md) | 真实主机验收怎样证明按键后侧栏新增 fork 行，以及旧格式源会话的 `session/migration-required` 怎样在真机 e2e 中保持原码 | 实施者、审查者 |
