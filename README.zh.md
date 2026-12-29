# dsh-waypoint

[![CI](https://github.com/wooyang2018/dsh-waypoint/actions/workflows/ci.yml/badge.svg)](https://github.com/wooyang2018/dsh-waypoint/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-waypoint.svg)](https://www.npmjs.com/package/dsh-waypoint)
[![npm downloads](https://img.shields.io/npm/dm/dsh-waypoint.svg)](https://www.npmjs.com/package/dsh-waypoint)
[![GitHub release](https://img.shields.io/github/v/release/wooyang2018/dsh-waypoint.svg)](https://github.com/wooyang2018/dsh-waypoint/releases)
[![License](https://img.shields.io/github/license/wooyang2018/dsh-waypoint.svg)](LICENSE)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

[English](README.md) | 中文

**像本地会话一样的 DeepSeek Harness（DSH）SSH 远端开发。**

`dsh-waypoint` 是一个 DSH 插件：把远端 Linux 或 macOS 主机变成 DSH 桌面界面里的本地工作区与会话。添加一次 SSH 主机，插件自己部署远端 DSH 运行时，把远端工作区与会话镜像到本地侧边栏，并在**普通对话界面**里打开远端会话——相同的转录、输入框、工具卡片、停止按钮与会话列表。远端终端、文件、审批、提问与 dev server 都走同一条 SSH 隧道。

## 快速开始

1. 在 DSH 桌面打开**插件 → 添加插件**，输入 `dsh-waypoint`（或安装精确版本 `dsh-waypoint@3.0.0`）。
2. 按提示重启 DSH，打开**设置 → 远程开发**，在 `~/.ssh/config` 的主机上点**连接**。
3. 在该主机上创建工作区并发送提示。远端会话会在普通对话界面里打开；终端、文件与 dev server 都在同一个窗口里。

每一步点哪里、看到什么，见[快速上手](docs/usage/getting-started.md)。

![截图：镜像的远端会话在 DSH 桌面普通对话界面里打开，右侧是运行在 /tmp/waypoint-demo 的远端终端](https://raw.githubusercontent.com/wooyang2018/dsh-waypoint/main/packages/local-plugin/screenshots/session-terminal.png)

## 为什么选择 dsh-waypoint

- **远端会话使用真正的本地对话界面。** 远端 DSH 执行该轮，本地侧边栏、转录、输入框、工具卡片、停止按钮与会话列表保持你熟悉的样子。
- **不需要手工部署远端。** 插件通过 SSH 安装远端 DSH 运行时与 `dsh-waypoint-agent`、启动 `dsh web`，并维持隧道健康。
- **一条隧道承载完整远端工作流。** 终端、工作区文件、`@` 引用、dev server 预览、审批与 `ask_user_question` 卡片都走同一条已认证的 SSH 隧道。
- **模型 key 由你选择。** 用本地凭据代理把 key 留在本机，或复制到远端主机直接调用模型。

## 适合谁

- 需要从笔记本使用**远端 GPU 工作站或云开发机**的开发者。
- 在**共享 Linux 或 macOS 主机**上运行 DeepSeek Harness、希望把远端工作区与会话放进本地桌面界面的团队。
- 已经在 `~/.ssh/config` 管理主机、想要远端终端/文件/dev server 又不想再装一个客户端的家庭实验室与自托管用户。
- 在比较**普通 SSH**、**VS Code Remote** 与**远端 DSH Web UI**，希望远端 agent 的工作出现在本地 DSH 对话界面里的人。

## 和其他方式对比

| | 普通 SSH | VS Code Remote | 远端 DSH Web UI | dsh-waypoint |
|---|---|---|---|---|
| 在哪里工作 | 本地终端 | 本地编辑器 | 远端浏览器 | 本地 DSH 桌面对话界面 |
| 远端 DSH 运行时 | 手工安装 | 不适用 | 手工安装 | 插件通过 SSH 自动部署 |
| 工作区与会话 | 只有终端路径 | 编辑器文件夹 | 远端 DSH UI | 镜像到本地侧边栏与对话界面 |
| 终端、文件、dev server | 手工 SSH 与端口转发 | 编辑器内置 | 在远端主机上 | 原生面板，走同一条 SSH 隧道 |
| 审批与提问 | 终端提示 | 不适用 | 远端浏览器 | 本地审批与提问卡片 |

这些是不同工具，不是严格排名：VS Code Remote 以编辑器为先，普通 SSH 以终端为先，远端 DSH Web UI 以浏览器为先；`dsh-waypoint` 则把 DSH 对话界面留在本地，让运行时与工具留在远端主机。

## 目录

- [快速开始](#快速开始)
- [为什么选择 dsh-waypoint](#为什么选择-dsh-waypoint)
- [适合谁](#适合谁)
- [和其他方式对比](#和其他方式对比)
- [支持环境](#支持环境)
- [已实现功能](#已实现功能)
- [安装](#安装)
- [使用](#使用)
- [文档](#文档)

```text
本地 DSH                                            远端主机
┌────────────────────────────────────────┐          ┌──────────────────────────────────┐
│ 普通侧边栏 + 对话界面                  │          │ dsh web（插件安装）              │
│  本地镜像会话 + Agent 门面             │          │ dsh-waypoint-agent               │
│  主机注册表 / 自动部署                 │          │  工作区/会话写入                 │
│  直连 key 或本地 key 代理              │          │  远端工具 + 模型调用             │
│  已认证的 /api 路由                    │          │                                  │
└────────────────────────────────────────┘          └──────────────────────────────────┘
```

## 支持环境

本插件面向**官方 DSH 桌面应用**开发。支持的 DSH 版本：

| 组件 | 版本 |
|---|---|
| [DSH 桌面 / 官方客户端](https://github.com/deepseek-ai/deepseek-harness) | [**0.4.0-rc.1**](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1)（已测试） |
| 插件 | [**3.0.0**](https://www.npmjs.com/package/dsh-waypoint) |
| 远端 DSH 运行时 | [**0.4.0-rc.1**](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1)（已测试；新装默认跟随本地 DSH 版本） |
| 远端 Node.js | [**22.19+**](https://nodejs.org/en/download)（主机卡片提供一键 nvm + 最新 LTS 安装） |
| 远端系统 | Linux 或 macOS |

只有官方桌面客户端是经过验证的 GUI 目标。其它 DSH GUI 插件、社区分支、改装客户端与非 DSH GUI **未**经过测试。本版本只支持 DSH 0.3 线（`>=0.3.0-rc.5 <0.4.0-0`），更早的次版本会被依赖范围拒绝。新装远端跟随本地 DSH 运行时版本。

## 已实现功能

以下全部在真实 SSH 主机上可用，且不需要 fork 客户端：

- 插件自己通过 SSH 部署远端（包括用 `scripts/dev/install-local.mjs` 安装本地开发版）
- 主机注册表、发现、SSH 隧道、健康检查、重连
- 远端工作区出现在普通本地工作区列表里
- 远端会话出现在普通侧边栏，并在普通对话界面里打开
- 界面语言跟随 DSH（中文 / 英文）
- 提示、停止、转录、工具卡片、用量
- 每主机独立的模型 key 来源（本地代理或远端直连）
- 远端模型目录，镜像会话的模型菜单直接可选
- 不重装即可重启远端 DSH（`systemd` unit 或 `nohup` 启动，按主机实际的部署走）
- 通过隧道打远端 DSH Web UI
- 远端文件树与预览，走 SSH 隧道、由 agent 提供
- 在原生文件面板里做远端工作区搜索（按名称或工作区相对路径）
- 每个会话的远端终端——本地会话用本地 PTY，远端会话用远端 agent 的 PTY，走同一条隧道
- 右侧栏浏览器里的远端 dev server，通过本机 loopback 端口转发（见下文）
- 主机/工作区/会话操作的 Agent 工具，可按组关闭
- 审批提示桥接到本地界面
- `ask_user_question` 卡片同样桥接，远端 agent 需要决策时不会卡在一个只出现在远端 Web UI 的问题上
- 镜像会话的原生 Forge 面板与远端 worktree 整面板委托给远端 DSH 自己的 `forgePanel` 控制器；主机生效的 `autoProvision` 打开时在连接期启用安装自带的官方 Forge 套件，归档时按远端原生规则清理工作树（已有单测；真实主机 rc5 的原生 UI 验收仍待完成，见 [open-items.md](docs/contributing/open-items.md#验收覆盖的缺口)）

> 远端文件与终端操作需要 agent 提供的 API。若已连接的远端 agent 较旧，文件/终端操作会给出「重装」提示，而不是另开 SSH 连接。

## 环境要求

**本机：** 官方 [DSH 桌面](https://github.com/deepseek-ai/deepseek-harness)，或同核心版本的 DSH Web，加上 `ssh`（key 或 ssh-agent 认证）。

**远端：** 带 SSH 服务的 Linux 或 macOS。[Node.js 22.19+](https://nodejs.org/en/download) 通过该账号自己的 shell 发现，因此 PATH、nvm、Volta、fnm、Bun、asdf、mise、Nix、Homebrew 都能答上。部署**不会**自己安装运行时：选版本是你的决定，机器上第二个运行时常是两条命令打架的起点。缺 Node.js 或版本过低会中止安装，并说明它查到的东西。想交给插件做时，主机 `⋯` 菜单提供**安装远端 Node.js**：一次点击，先探测，只在需要时装 nvm 与最新 LTS（`nvm install --lts`），绝不改 shell 启动文件，并把结果作为卡片上的一行报告出来。不支持 Windows 远端。

镜像会话的终端由**远端 DSH 自己的原生 `terminal-controller`** 提供，waypoint agent 只做代理（能力名 `terminal.native`）。PTY 可用性、shell 发现、屏幕缓冲、配额、`retain` 窗口保持与空闲回收都属于远端 DSH 的终端配置；新终端开在远端 Session 的当前工作目录。远端没有原生终端服务时，不广告镜像终端能力并明确拒绝相关操作，绝不退回本地 shell。

`pnpm` 与 `@deepseek-ai/dsh` 安装到 **全局**，也就是 `npm prefix -g` 报告的前缀，因此插件启动的 `dsh` 和你自己敲的 `dsh` 是同一个文件、同一个版本。当 npm 的答案不是你要的，用 `remoteGlobalPrefix` 覆盖；不存在备用位置，因为被静默挪走的 `dsh` 恰好就是这里要消除的分歧。若该前缀不在登录 shell 的 `PATH` 里，安装日志会打印唯一那条要加的 `export PATH=…`——安装器从不改你的 shell 启动文件。npm 写不进去的前缀会让安装以 npm 自己的错误失败，而不是装到别处；注意 npm 写的是 `<prefix>/lib/node_modules` 与 `<prefix>/bin`，一台机器可能一个可写一个不可写，这正是安装器的 `doctor` 子命令要回答的（`node packages/installer/lib/cli.js doctor --target <host>`）。

远端需要代理时，把 `remoteInstallProxy` 设成**从远端主机**可达的地址，例如端口转发把代理送到远端时写 `http://127.0.0.1:17890`。安装器为 bootstrap 导出 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 与 `npm_config_*`。留空时，它用账号真实的登录 shell（bash、zsh、fish 等）及其登录/交互启动文件读取 `HTTPS_PROXY`/`HTTP_PROXY`。同一个代理也会写进远端 systemd unit（或被 `nohup` 进程继承），因此远端模型请求也走它，不只是安装阶段。

## 安装

### 从 DSH 插件页安装

打开**插件 → 添加插件**，输入：

```text
dsh-waypoint
```

包发布在 [npm](https://www.npmjs.com/package/dsh-waypoint)；DSH 从 registry 安装该 bundle。包内已包含远端 agent 资源，无需再装别的。插件页提示重启时重启 DSH；随后出现**设置 → 远程开发**。

如果 npmjs.com 对新发布的版本仍解析到旧的 `latest` 标签，装精确版本：

```text
dsh-waypoint@3.0.0
```

### 从源码安装

开发时克隆仓库并运行安装脚本：

```sh
cd /path/to/dsh-waypoint
pnpm install
pnpm -r build
node scripts/dev/install-local.mjs
```

脚本会构建整个 workspace、打出单个插件 tarball 并安装——默认装进 `desktop` profile：

```sh
node scripts/dev/install-local.mjs              # desktop profile
node scripts/dev/install-local.mjs --profile web
```

它做两件手工安装做不到的事：把 tarball 暂存到该 profile 自己的 DSH home 下，所以删掉 checkout 不会弄坏已安装的插件；并调用 CLI 自己的 `runCli`（带保留的 `desktop` profile 所需的那项进程内许可），使 bundle 注册与 profile 锁的行为和运行时完全一致。运行中的 DSH 会占着插件文件，所以安装前先退出、装完再打开。早期安装留下的坏记录可以用 `--repair` 清掉。细节见 [docs/contributing/development.md](docs/contributing/development.md)。

## 使用

1. 在**设置 → 远程开发**里，面板会列出 `~/.ssh/config` 中发现的别名。点目标别名上的**连接**，插件注册并连接它。
2. 首次使用时，插件发现或安装远端 agent、启动远端 `dsh web`、打开 loopback 隧道。同时应用模型 key 来源：从未选过来源的主机默认走本地代理，key 留在本机。卡片显示**安装中 → 连接中 → 已连接**，行上写**本地代理**；那台主机有自己的凭据时，在卡片上把**模型来源**切到**远端直连**。
3. 在侧边栏**工作区**标题栏点 **+**。创建对话框要一个名字、一个目标（**本机**，或已连接的**远端设备**），以及一个源目录——用**浏览…**选择——然后**创建工作区**。没有已连接主机时，列表末尾是**连接远端主机…**，点击打开**设置 → 远程开发**。
4. 创建流程会打开一个远端会话、建立本地镜像，并**在普通对话界面里打开它**。工作区行上的**新建会话**走同一条远端路径。
5. 在平常的输入框里输入。远端 DSH 执行该轮，本地转录实时更新。工具调用、用量、停止、多轮追问都像本地会话。
6. **工作区文件**与**新建终端**面板跟随当前选中的会话：本地会话用本机，镜像会话用远端工作区。

设置页负责主机与工作区管理。对话不是弹窗。

## 模型凭据

**来源按主机选择。** 每张主机卡片有**模型来源**开关，两个取值（**本地代理** / **远端直连**）；折叠行把实时结果写成**本地代理**或**远端直连**：

- **本地代理** —— key 只留在本机。远端 DSH 获得 `DEEPSEEK_BASE_URL=http://127.0.0.1:47821` 和一个每主机独立的占位 key；SSH 隧道增加 `-R 127.0.0.1:47821:127.0.0.1:<local-proxy-port>`；本地代理校验该 token、注入真实 key，再转发到 `credentialProxyUpstream`。它同时发布本机 provider 列表，镜像会话因此能选本机能跑的任何模型。
- **远端直连** —— 远端 DSH 只使用它自己配置的模型凭据。插件不写 `DEEPSEEK_BASE_URL` 或 `DEEPSEEK_API_KEY`，不复制本地 key，也不发布 provider overlay。

切换某台主机的来源会重启它的远端 DSH，所以卡片上会先确认一次再应用。profile 配置里没有全局默认来源：从未选过来源的主机使用代码常量 `DEFAULT_MODEL_SOURCE = 'proxy'`（`packages/local-plugin/src/hosts/types.ts`）。旧的 `credentialProxy`、`copyModelKey`、`remoteModelBaseUrl` 三个 profile 键已删除，`resolveConfig` 会拒绝它们。

本机解析不到 key 时，选择**本地代理**的主机连接会报 `error.modelKeyMissing`：请在本机配置 `DEEPSEEK_API_KEY`，或把那台主机切到**远端直连**。操作步骤见 [docs/usage/operations.md](docs/usage/operations.md)。

## Agent 工具

| 工具 | 用途 |
|---|---|
| `remote_hosts_list` | 主机、阶段、远端事实 |
| `remote_host_add` | 添加 SSH 主机并开始部署 |
| `remote_host_connect` | 连接/重连/刷新 |
| `remote_host_provision` | 强制重装/重启并重连 |
| `remote_host_restart` | 不重装、重启远端 DSH 服务 |
| `remote_host_auto_provision` | 打开或关闭某主机的自动安装/更新 |
| `remote_workspace_add` | 注册远端目录 |
| `remote_workspaces_list` | 列出远端工作区 |
| `remote_session_create` | 创建远端会话 |
| `remote_sessions_list` | 列出远端会话 |
| `remote_session_prompt` | 发送提示 |
| `remote_session_snapshot` | 读取一页转录 |
| `remote_session_cancel` | 取消当前轮 |

`remote_host_add`、`remote_host_connect`、`remote_host_provision`、`remote_host_restart`、`remote_host_auto_provision` 运行前要审批。前四个可能打开 SSH 连接；模型凭据默认走本地代理，远端直连只使用那台主机自己的凭据。`remote_host_auto_provision` 本身不写任何东西，但它决定此后每次连接是否可重装该主机，所以批准它就等于批准这个插件对该机器的一项长期改动。`remote_host_restart` 两种部署都能用：有可达的 systemd user manager 就重启那个用户单元，没有就重跑 `nohup` 启动命令，两者都不安装任何东西。

整族工具可按组关闭。**设置 → 远程开发 → Agent 工具**列出这些工具，主机（6）、工作区（2）、会话（5）各一个开关，默认全开。关掉的组不会出现在该 profile 的下一次模型请求里，因此不占上下文（十三个全部约 1.5k token），切换时已打开的对话会显示 DSH 自己的「工具已更新」提示。镜像会话、设置页与主机操作不依赖这些工具。工作区与会话工具需要 `hostId`；关掉主机组后，只有在对话里已存在 `hostId` 时它们仍可用，卡片上写明了这一点。

刻意没有「发布端口」的工具。转发只在持有 SSH 连接的那台机器上有意义，而那正是画浏览器的那台，所以它由点击发起，而不是由 agent。

### 预览远端 dev server

右侧栏浏览器在**你的**机器上渲染页面，所以在里面输入 `http://localhost:5173` 找的是本机服务，不是远端。在从远端镜像来的会话里，**点击转录里的 loopback 地址**就够了：插件把该端口发布到本机 loopback，并在对话旁的浏览器标签里打开页面。

识别的地址是 `127.0.0.1`、`localhost`、`[::1]`、`0.0.0.0`，必须带显式端口，写成 `http://…` 或裸的 `localhost:5173`。指向非 loopback 主机的链接保持原样——每条转发的远端端点是字面量 `127.0.0.1`，所以 `192.168.x.x` 服务不了。

优先用相同端口号，这样 dev server 自己的绝对链接仍然可用。该端口在本机被占用时改用临时端口，设置页中该主机的行会警告：写死原端口的绝对 URL 会失效——请改用相对路径，或设置 dev server 的 base/origin。HMR 可用，因为转发承载原始 TCP，包含 WebSocket。

发布过哪些端口记在主机记录上，所以重连会按它重建——**惰性**重建：设置页里该主机的展开行被显示时才建，而不是一连上就全拉起来。隧道本身留不下来（一条转发是一个 `ssh` 子进程），而且若原来的本地端口号已被占用，重建后可能落在另一个号上。每一行都带**取消发布**：没有它，重建出来的端口就再也删不掉了。机制与边界见 [docs/internals/port-forwarding.md](docs/internals/port-forwarding.md)。

## 移除本地镜像工作区

从本地侧边栏移除镜像工作区会暂停它的本地同步。远端工作区、文件、运行中的会话与远端会话历史都保留；插件删除本地影子会话并保留本地墓碑，所以 catalog 刷新、重连、插件重启都不会把该行加回来。

要恢复，用 **设置 → 远程开发 → ⋯ → 恢复镜像**，或用**添加工作区**选择同一个远端设备与目录再加一次。插件清掉墓碑、复用锚点并从远端快照重新构建镜像：本机未发送的草稿与视图状态被丢弃，而远端会话（包括已归档的会话）与运行中的轮次不受影响。**恢复镜像**在已同步的行上也提供，用来丢弃本地投影并重新从远端拉取。从已移除的工作区创建会话必须先恢复；仅在远端 catalog 里发现它不会恢复同步。

在远端删除工作区注册是另一回事：本地行、它的影子会话与绑定都被删除且不写墓碑，之后在同一路径重新注册，下一趟同步会自动重新镜像。归档镜像会话会先请求远端归档，成功后删除本地影子；远端已归档的会话保持不出现，在远端 DSH UI 取消归档后，下一趟同步会新建影子。设置页把工作区放在主机卡下方的独立顶层**工作区**卡片里，并按主机分段；点击某个工作区行会在该行下方展开这个工作区的全部会话，未归档会话正常显示，远端已归档会话显示为灰色并带「已归档」标记。正常行提供**归档**（远端归档成功后再删除本地影子），已归档行提供**取消归档**（远端取消归档成功后再重建影子）；只展开浏览不会创建影子，也不写本地归档集合。

设置页会说明某行处于什么状态：**设置 → 远程开发**为每个远端注册列一个状态点——**已同步**、**本地已移除**、**待同步**——以及一个 `⋯` 菜单，提供**恢复镜像**、**新建会话**、**重命名**、**复制路径**、**删除**（已移除的行改为提供**恢复镜像**与**复制路径**；对已同步的行点恢复镜像会先弹出内联确认，说明会丢弃本地草稿与视图状态）。手动**同步到本地**会先要求确认，再按远端重建每个未本地移除、未隐藏工作区的镜像（丢弃未发送草稿与本地视图状态），并报告重建数与跳过数（跳过项只有已移除与隐藏工作区）；自动对账仍保持增量。会话数是路径旁的两个图标——本地镜像的数量与远端已归档的数量——从不合并成一个总数。机制见 [docs/internals/workspaces.md](docs/internals/workspaces.md)。

## 安全

- SSH 是传输层；隧道只绑 `127.0.0.1`。
- 主机 key 默认 TOFU（`accept-new`）；严格的校验请用 `yes` 加准备好的 `known_hosts`。
- 远端 agent 只监听 loopback 并做 bearer 认证。该 token 等价于远端账号的 shell 访问：agent 分配终端、运行 Git、执行被转发的命令（`/commands/execute` 通过远端命令注册表执行命令行）、接收附件字节，并能读该账号可读的任何文件。提示还可以让远端 DSH 在远端沙箱与审批策略下使用它自己的工具。
- 镜像终端是远端 DSH Host 上的原生终端，仍走同一个 bearer-token 边界；准入、shell 发现、保留与配额由远端终端控制器负责。agent 只转发请求、不保存终端历史；本地 Host 对镜像会话上本地发起的 Agent 终端保持拒绝（远端 Agent 自己开的原生终端仍可列出和 attach）。
- 主机默认走**本地代理**，模型 key 留在本机，模型流量经反向 SSH 隧道回到本机。代理请求需要每主机独立的 token，远端无关本地用户无法复用该凭据端点。**远端直连**从不接收本地 key，只使用那台主机自己配置的凭据。
- 浏览器请求走 DSH Connection 的已认证 `/api` Fetch 路由。token/凭据存在 `0600` 文件里，从不返回浏览器。
- 文件树、预览、目录选择器与终端流量都走已认证 SSH 隧道内的远端 agent API；每个文件或终端操作都不会另开 SSH 连接。
- 只连接可信远端账号；远端 DSH 拥有该账号的权限。

## 配置

常用设置，作为 profile 覆盖：

```yaml
- id: dsh-waypoint
  config:
    autoProvision: true
    remoteDshHome: ~/.dsh
    # pnpm 与 @deepseek-ai/dsh 装进这个前缀；留空则问 `npm prefix -g`。
    remoteGlobalPrefix: ''
    remotePnpmVersion: 11.21.0
    # 远端可见的 npm/DSH 下载代理。留空表示读取远端登录 shell。
    remoteInstallProxy: ''
    remoteStart: systemd          # systemd | nohup | none
    # 模型来源按主机选择；从未选过的主机默认走本地代理。
    credentialProxyUpstream: https://api.deepseek.com/anthropic

    mirrorRemote: true
    mirrorPollMs: 1500
    mirrorMaxEvents: 2000
    mirrorRemoteCatalog: true
    portForwarding: true
```

[docs/usage/operations.md](docs/usage/operations.md) 列出每个键及其默认值——包括重连与超时、安装代理 bypass 列表、`mirrorLocalProviders`/`mirrorProviderIds`，以及远端 agent 自己的 `questionTimeoutMs`、`approvalTimeoutMs`。权威定义是 `packages/local-plugin/src/config.ts` 里的 schema。

## 已知限制

- 完整的远端 DSH 浏览器 UI 是诊断面，不是主流程。远端 agent 保持 `dsh-api-remotes` 启用，让该界面仍能启动；它的审批桥以 `prepend` 注册，镜像审批仍能到达原生本地 UI；需要远端浏览器时用主机卡片的**打开远端 Web UI**（例如去装远端插件）。
- 本地工作区锚点只是一个元数据句柄。文件列表、预览、终端以及改动文件卡片（含逐文件 diff）都路由到远端工作区。部分高级文件操作仍使用原生会话自己的工具结果；并且本插件从不经 `ctx.fs` 写——写落在发起调用的那台机器上。
- DSH 新版本若改名了文件适配层替换的方法，该路由会关闭；此时设置 → 远程开发 会把 `fileRouting` / `workingDirectoryRouting` 报告为 bypassed，而不是显示一个没有解释的空树。
- 超过 `mirrorMaxEvents` 的远端会话只镜像可用尾部中的第一个完整轮；更早的历史留在远端会话里。调大上限可多镜像一些，或直接去远端主机上读。
- 镜像会话上的 Forge 工作树归远端 DSH 与它安装的官方 `@deepseek-ai/dsh-experimental-forge-bundle` 所有；插件不在本地创建或模拟工作树。主机生效的 `autoProvision` 打开时，每次连接都经远端原生插件管理器代为确保该套件，原生回答 `restart-required` 且 `remoteStart` 为 `systemd` 或 `nohup` 时，每个显式连接周期至多自动重启一次（`none` 只报告需手动重启）；关掉它插件从不写远端 profile，远端已启用的套件仍照常工作。带原生 Forge UI 的客户端打开镜像草稿的会话页时，只要当前连接可用就会把草稿物化成一个真实远端 Session，即使尚未发第一条消息；Forge 不可用时调用以 `waypoint/forge-unavailable` 失败且不创建任何远端会话。归档镜像会话遵循远端原生清理规则：干净、自有、无人引用的工作树会被真实删除并保留分支，脏、继承、仍被引用或设置为保留的会被保留或失败，结果由原生归档提示告知。这条路径在真实主机 rc5 上的验证尚未完成，[docs/contributing/open-items.md](docs/contributing/open-items.md#验收覆盖的缺口) 列着待办验收矩阵。
- 从镜像会话发出的附件内联穿过隧道，单文件上限约 9 MB。更大的文件请放进远端工作区并用路径引用。远端用户发出的附件在镜像重放时被复制进本地附件库；若远端对象之后被回收，文件卡片仍显示名称与大小，而图片渲染成占位符。
- 桌面应用里选中的非图片文件会变成 `@path` 引用而不是上传，所以镜像会话收到的是只有你本机才有的文件路径文本。插件会在本机文件系统上解析这样的引用并把文件本身转发过去；解析不到时（路径不存在、是目录、文件过大，或远端 agent 太旧不接受）它会报告出来，而不是发一个远端打不开的路径。`dsh web` 不受影响：在那里每个选中的文件都是直接上传。
- 被转发的 dev server 端口发布在 `http://127.0.0.1:<port>/`；侧边栏浏览器的 iframe 策略（`X-Frame-Options`、混合内容）仍然适用，拒绝被嵌入的主机需要自己改响应头，或改用普通浏览器标签打开。本地端口与远端不同时，写死远端端口的绝对 URL 无法解析。
- 不支持 Windows 远端，也不支持中继/NAT 穿透。

## 故障排查

| 现象 | 处理 |
|---|---|
| **安装中**一直不结束 / 卡片停在**仍在等待远端 DSH Web…** | 先查 `ssh -o BatchMode=yes my-host true`。部署通过你的 shell 发现 Node.js，且从不自己装，所以缺 Node.js 或版本过低会以明确消息中止。用 `⋯` → **安装远端 Node.js**，再**重装远端 Agent** |
| 刚切完**模型来源**模型调用就失败 | 切换会重启远端 DSH，等**已连接**。代理返回 404 表示 `credentialProxyUpstream` 必须是 `https://api.deepseek.com/anthropic` |
| 原生会话没有回复 | 看主机行的**本地代理 / 远端直连**状态；本地代理需要本机 `DEEPSEEK_API_KEY`，远端直连需要远端自己的凭据 |
| 远端终端打开的是本地 shell | 本地会话本该如此；远端会话使用远端 DSH 原生终端（标题由远端分配）。若**镜像**会话拿到本地 shell，说明连上的是不支持 `terminal.native` 的旧 agent——更新/重装它 |
| 远端重启后主机不再重连 | 一段故障持续超过 `reconnectWindowMs`（默认两分钟，按一次重启加冷启动来定）后自动重连停止。此时卡片显示**等待主机**，低频探测仍在盯着它，主机回来自动接上；点**连接**则立刻再试一次，重启更慢的主机把 `reconnectWindowMs` 调大（`0` = 永不放弃） |
| 侧边栏里没有远端工作区 | **设置 → 远程开发**里看该行状态：**本地已移除** → `⋯` → **恢复镜像**；**待同步** → **同步到本地** |
| 远端 agent 端口乱跳或主机反复断开 | 有两个 `dsh web` 在写同一个 `agent.json`。每个 `DSH_HOME` 只跑一个；`doctor` 报告 `dsh_web_processes`。见 [docs/usage/operations.md](docs/usage/operations.md) 的故障排查表 |
| 装完后自己的 shell 里找不到 `dsh` | 安装日志打印了要加进 shell 启动文件的 `export PATH=…`。安装器不会自己改那些文件 |

远端日志：`journalctl --user -u dsh-waypoint-agent -f` 或 `$DSH_HOME/waypoint-agent/web.log`。完整症状表——npm 前缀、profile 锁、运行时缺失、Node.js 安装、端口转发、问题桥——见 [docs/usage/operations.md](docs/usage/operations.md)。

## 验证

```sh
pnpm verify
```

该套件覆盖协议/SSE/cursor/写入契约、安装器渲染、代理解析转发、镜像状态机与客户端 bundle。真实主机分层——端到端运行与验收 harness——从不在 CI 里跑：场景运行前如何认证主机、各驱动能证明什么，见 [docs/contributing/acceptance.md](docs/contributing/acceptance.md)。

```sh
node scripts/acceptance/suite.mjs --target <ssh-alias> --allow-model --judge-dir .e2e/judgements
```

这些场景大多在真实浏览器里点真实控件，对着一台真实 SSH 主机、跑在一次性的 `DSH_HOME` 里：主机卡片与设置页、**经真正的对话框**创建工作区、镜像会话的行（重命名、归档、停止、fork、两轮），远端文件面板与终端，转写里被转发的 dev server 链接，附件，以及模型菜单。**条数写在磁盘上，不写在这句话里**——`ls scripts/acceptance/scenarios/*.scenario.json | wc -l` 才是权威。需要人按步骤确认的检查都列在[人工验收清单](docs/contributing/open-items.md#验收覆盖的缺口)，各自写明手工步骤和为什么没有自动化。

## 文档

`docs/` 下的页面均为中文，[docs/README.md](docs/README.md) 是索引页，每页一句话说明、给出三个入口（安装 / 改代码 / 排障），按读者分成 `usage/`、`internals/`、`contributing/` 三个目录，另设 `specs/` 存放已批准的设计规格。下面这份列表逐一列出所有页面。

**`docs/usage/` 上手与运维**

- [快速上手](docs/usage/getting-started.md)——装插件、加主机、建工作区、发第一条提示
- [运维指南](docs/usage/operations.md)——加主机、加工作区、使用镜像会话、预览 dev server、更新，以及故障排查表
- [配置参考](docs/usage/configuration.md)——本地插件与远端 agent 的每一个键，含默认值、作用与何时改
- [安全](docs/usage/security.md)——威胁模型、凭据落点、主机密钥与加固清单

**`docs/internals/` 工作原理**

- [远端工作区原理](docs/internals/architecture.md)——机制地图：各包职责、被替换的 Host 服务，以及改动时的入手点
- [连接远端主机](docs/internals/connection.md)——发现、bootstrap 边界、隧道、连接维护，以及重启与重装的区别
- [远端工作区](docs/internals/workspaces.md)——锚点是什么、同步 pass、三种状态，以及移除与恢复
- [镜像会话](docs/internals/sessions.md)——本地会话如何诞生、门面 Agent、seed，以及归档、重命名与 fork
- [上行事件与压缩](docs/internals/session-events.md)——两条流加一个 poll、序号映射、空洞，以及压缩卡片如何重建
- [分布式日志投影协议](docs/internals/replay-protocol.md)——影子镜像重放的技术理念：三方状态、崩溃窗口、本地写入身份、压缩事务与 DSH 版本契约
- [会话适配器](docs/internals/session-adapters.md)——Remote 命名空间分类、下行提示、审批、提问，以及由远端作答的 `/` 菜单
- [文件与终端](docs/internals/files-and-terminals.md)——文件列表、搜索、Git、`@` 菜单与 PTY 如何到达远端主机
- [端口转发](docs/internals/port-forwarding.md)——点击一个 loopback 链接如何打开远端 dev server
- [Wire protocol](docs/internals/protocol.md)——路由、信封、错误表、数值边界，以及机器校验的导出清单
- [本地状态的所有权](docs/internals/local-state-ownership.md)——影子会话在这台机器上留了什么（日志、记录、运行时表、纯本地状态）、重建会丢什么、六类与远端冲突的来源，以及新增状态前该回答的问题

**`docs/contributing/` 贡献与发版**

- [开发](docs/contributing/development.md)——工作区布局、本地测试与构建命令、文档门禁
- [验收运行](docs/contributing/acceptance.md)——运行前如何认证真实主机，以及为什么环境故障不能报成产品故障
- [适配新的 DSH 版本](docs/contributing/adapting-to-dsh-releases.md)——迁移被测的 DSH 发布，包括每次挪基线都要对 `app.asar` 重核的桌面外壳能力表
- [待办](docs/contributing/open-items.md)——还没做的事、各自卡在谁、以及关闭它的那条断言；它与机制页分开是刻意的：限制是永久的、决定只用论证一次，而这些行会被认领、会被删掉
- [发版](RELEASING.md)
- [安全策略](SECURITY.md)
- [参与贡献](CONTRIBUTING.md)
- [变更记录](CHANGELOG.md)
- [第三方声明](THIRD_PARTY_NOTICES.md)

**`docs/specs/` 已批准的设计规格**

- [镜像 pending 读取合并进 snapshot](docs/specs/2026-12-26-mirror-pending-snapshot.md)——把每轮 poll 的 pending 合并进 snapshot，显式刷新继续经过 `PollGate`，并按 `hostId` 查主机
- [镜像会话标题的单一远端权威](docs/specs/2026-12-27-shadow-session-title-authority.md)——镜像仅以远端为标题写者、移除本地兜底，不给空白草稿添加自造的改名或展示替换，只为已物化镜像转发原生重命名
- [SSE 健康时轮询降为对账频率](docs/specs/2026-12-26-mirror-stream-poll-reconcile.md)——流健康时降低 poll 频率、流异常立即恢复快轮询，并把每 follower 心跳改为每服务共享 ticker
- [Agent 发现与配置清理](docs/specs/2026-12-26-agent-discovery-config-cleanup.md)——移除停机注记与 `agent/stopped`、删除 `strictHostKeyChecking: ask` 与 `remoteDshVersion`
- [模型凭据只保留按主机的两种模式](docs/specs/2026-12-26-simplify-model-credential-modes.md)——删除 `credentialProxy`、`copyModelKey`、`remoteModelBaseUrl` 三个种子键与本地 key 复制路径，默认来源硬编码为本地代理
- [配置键收敛为每个包一张字段表](docs/specs/2026-12-26-config-fields-table.md)——schema、默认值、数值范围与 `resolveConfig` 全部由每个包唯一的 `CONFIG_FIELDS` 表派生
- [镜像会话的完整远端 worktree](docs/specs/2026-12-27-remote-worktree.md)——镜像的 Forge 面板整体委托给远端原生控制器，草稿在 Forge 挂载时物化，授权连接确保官方套件且至多重启一次，归档保留原生真实删除并回传清理结果
- [适配 DSH 0.4.0-rc.1](docs/specs/2026-12-28-adapt-dsh-040-rc1.md)——只支持 0.4 线，迁移 cordis/schemastery 与 WorkspaceFiles/WorkingDirectory 契约，并用本机与 native3 验证
- [补齐 0.4.0-rc.1 镜像适配的四项缺口](docs/specs/2026-12-29-mirror-rc1-gaps.md)——镜像 `worktreeUi` 经远端原生桥转发、镜像工作区文件夹经插件 Host API 编辑、本机全文搜索沿用镜像影子、`workingDirectoryHost` 从重放日志折叠
- [镜像会话 fork 的真主机覆盖](docs/specs/2026-12-29-fork-real-host-coverage.md)——真机验收断言按键后侧栏新增 fork 行；真机 e2e 以旧格式源会话证明 `session/migration-required` 原码过线


## 包结构

| 包 | 职责 |
|---|---|
| [`@dsh-waypoint/protocol`](packages/protocol) | 线上类型、surface 元数据、cursor、SSE、类型化客户端 |
| [`dsh-waypoint`](packages/local-plugin) | 部署、隧道、代理、**原生会话镜像**、工具、设置页 |
| [`dsh-waypoint-agent`](packages/remote-agent) | 远端主机插件：工作区、会话、提示、SSE |
| [`@dsh-waypoint/installer`](packages/installer) | 插件调用的 bootstrap 库/CLI |

## License

MIT，见 [LICENSE](LICENSE)。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
