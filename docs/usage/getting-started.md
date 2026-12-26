# 快速上手

这页写给第一次用 dsh-waypoint 的人，回答一个问题：从装上插件到在远端跑完第一条提示，一共要点哪几下。每一步只讲点哪里、应该看到什么、失败了去翻哪一页，不讲机制。

照着走完，你会得到一条镜像到本地侧边栏的远端会话，外加一组走同一条 SSH 隧道的文件面板与终端。整条路径五个动作：**装插件 → 加主机 → 建工作区 → 发第一条提示 → 看文件与终端**。

| # | 动作 | 做完你应该看到 | 卡住了去哪 |
|---|---|---|---|
| 1 | [装插件](#1-装插件) | 设置里多出 **Settings → Remote development** | [operations.md](operations.md) 的故障排查表 |
| 2 | [加一台主机](#2-加一台主机) | 主机行变成 **Connected**，展开有隧道行 | [operations.md](operations.md) 的故障排查表 |
| 3 | [建一个工作区](#3-建一个工作区) | 侧栏出现 `<主机> · <标题>` 行，并打开一个镜像会话 | [workspaces.md](../internals/workspaces.md) |
| 4 | [发第一条提示](#4-发第一条提示) | 远端执行这一轮，本地转录实时跟上 | [operations.md](operations.md#7-模型的凭据落点) |
| 5 | [看文件与终端](#5-看文件与终端) | 文件树是远端那份，终端 `pwd` 落在远端路径 | [files-and-terminals.md](../internals/files-and-terminals.md) |

前提：本机装有官方 DSH 桌面应用，`~/.ssh/config` 里至少有一个能免密登录的远端主机（`ssh <alias> true` 不提示输入密码），该主机是 Linux 或 macOS，且有 Node.js 22.19+。远端缺 Node.js 不是死路：第 2 步里写着卡片上的一键安装动作。

## 1. 装插件

两条路，选一条。

**插件市场（推荐）。** 打开 **Plugins → Add plugin**（插件 → 添加插件），输入：

```text
dsh-waypoint
```

DSH 会从 npm 装这个 bundle。装完插件页会提示重启，重启后左侧设置里多出 **Settings → Remote development**（设置 → 远程开发）——看到这一项就说明插件在跑了。如果 npm 上 `latest` 还指着旧版本，就写全版本号：`dsh-waypoint@2.2.3`。

**从源码装（开发用）。** 克隆仓库后：

```sh
cd /path/to/dsh-waypoint
pnpm install
pnpm -r build
node scripts/dev/install-local.mjs
```

脚本会构建、打包并装进 `desktop` profile（桌面应用读的那个）。**装之前先退出 DSH**：运行中的 Host 占着插件文件，pnpm 换包靠改目录名，会撞上 `EPERM`。装完再打开。

看到什么：设置侧栏出现 **Settings → Remote development**，里面暂时是一张空的或只列出本机 SSH 别名的列表。

失败了看哪页：

- 脚本报 profile 指向一个不存在的 tarball → 加 `--repair` 重跑（[operations.md](operations.md#1-安装本地插件)）。它做的不只是重试：脚本会把 profile 里那条指向缺失 tarball 的**记录丢弃**，再继续。
- 想知道脚本为什么不让你手动改 `package.json` → [development.md](../contributing/development.md#把本地构建装进-profile)。
- 装完设置里没有这一项 → 确认插件确实装进了**桌面应用正在加载**的那个 profile。

## 2. 加一台主机

打开 **Settings → Remote development**。面板列出它从 `~/.ssh/config` 里读到的别名，每个别名右边一个 **Connect**（连接）按钮；已经注册过的显示 **Added**。

点你要的那台。卡片上的状态会依次经过 **Discovering**（发现中）→ **Installing**（安装中）→ **Connecting**（连接中）→ **Connected**（已连接），这一行同时写出模型 key 的来源：**Remote direct**（远端直连）或 **Local proxy**（本地代理）。

首次连接会慢一些：插件要在远端装好 agent 和 `dsh`、起一个远端 `dsh web`、再打开隧道。几分钟是正常的；卡在 **Installing** 超过这个量级就按下面的表排查。

**这件事会把什么写到远端**：在远端账户的 npm 全局前缀下安装 `pnpm` 和 `@deepseek-ai/dsh`，在远端 `web` profile 里加一个 agent。模型凭据默认走**本地代理**，本机 key 不写进远端；如果那台主机使用自己的凭据，就在卡片的 **Model source**（模型来源）上切到**远端直连**——切换会重启远端 DSH，卡片会先确认一次。

**不想让插件以后自动改动这台机器**：把卡片上的 **Auto-deploy** 关掉。之后连接不再重装 agent、不再重写模型环境，这台主机就交给你手工维护。

**远端没有 Node.js**：部署从不替你装运行时，缺了会以 `exit 21` / `exit 22` 停下并说明它问的是哪个 shell。卡片上 `⋯` → **Install remote Node.js**（安装远端 Node.js）是这条失败信息指的那一步：先探测，已满足就什么也不下；否则用 nvm 装最新 LTS（不碰你的 shell 启动文件）。装完还要点一次 **Reinstall remote agent**（重装远端 Agent），因为正在跑的 DSH 还在用旧运行时。

看到什么：这一行变成 **Connected**，展开卡片里出现隧道行（`本机 :<local> → 远端 :<remote>`）、诊断条和已发布端口区（此时为空）。

失败了看哪页：

- 一直在 **Installing**、或写 **Still waiting for remote DSH Web…** → 远端 `dsh web` 没写出状态文件，看 [operations.md](operations.md) 的故障排查表头两行。
- 报 `profile-locked`、`runtime-missing`、`does not accept POST` → 同一张故障表，各有对应的一键动作。
- 想弄清连接到底做了什么、失败边界在哪 → [connection.md](../internals/connection.md)。
- key 的来源选错了、或想知道 key 落在哪台机器上 → [operations.md](operations.md#7-模型的凭据落点)。

## 3. 建一个工作区

在左侧边栏 **Workspaces**（工作区）标题栏点 **+**。只有一个对话框，不是先选类型：

1. **名字**：随你写，远端目录名会补在后面。
2. **目标**：**This computer**（本机）或 **Remote devices**（远端设备）下已连接的主机。
3. **源目录**：目标机器上的一个已存在的绝对路径，可以手打，也可以点 **Browse…**（浏览…）。远端那一半是一个只读的 SSH 目录浏览器——它只读，不会往远端写任何东西。
4. 点 **Create workspace**（创建工作区）。

列表里一台已连接主机都没有时，目标列表末尾是 **Connect a remote host…**（连接远端主机…），点它关掉对话框、打开 **Settings → Remote development**，回到第 2 步。

看到什么：侧边栏出现一行标题为 `<主机标签> · <远端标题>` 的工作区，并且创建流程会顺手打开一个远端会话、建好本地镜像、在**普通对话界面**里打开它。远端已有的其它工作区和会话会在下一轮同步里自己出现（已连接主机每 `max(5s, mirrorPollMs × 4)` 对账一次）。

失败了看哪页：

- 行没出现。打开 **Settings → Remote development** 看那一行的状态点：**Pending**（待同步）点一下那个主机分组标题里的 **Sync to this machine**（同步到本地），在内联确认里点 **Sync and rebuild**（同步并重建）；**Removed here**（本地已移除）走 `⋯` → **Restore mirror**（恢复镜像）。
- 想搞清「同步 / 待同步 / 本地已移除」三态各是什么意思 → [workspaces.md](../internals/workspaces.md)。
- 远端目录浏览器里看不到你想选的目录 → 那是权限问题，先在远端 shell 里 `ls` 一下同一路径。

## 4. 发第一条提示

会话已经开在对话界面里了，直接在平常的输入框里打字、回车。

看到什么：远端 DSH 执行这一轮，本地转录实时跟上——工具卡片、用量、停止按钮、多轮追问都和本地会话一样。输入框上方显示的是**远端**主机的模型目录，不是本机的。

**两件事值得知道**：

- **这个会话有两个 id。** 行菜单里的 **Copy Session ID** 复制的是本地镜像的 id（本地会话搜索认的那个），旁边的 **Copy remote Session ID** 复制远端那个——`remote_session_snapshot`、`remote_session_prompt`、`remote_session_cancel` 这三个 agent 工具要的是后者。
- **没发过提示的会话在侧边栏没有行。** 侧边栏只列日志里已经有内容的会话，所以空会话要靠工作区行上的 **New session**（新建会话）重新打开。

失败了看哪页：

- 镜像会话的行在远端归档后消失了 → 这是预期行为：远端归档集合是权威，同步会删除本地影子；要恢复对话，在远端 DSH 里取消归档，下一轮同步会从快照新建影子（[operations.md](operations.md) 的故障排查表）。
- 回复报没有凭据、或 `DeepSeek Messages request failed (404)` → 卡片上的 **Model source** 与 `credentialProxyUpstream` 两个地方，取值说明见 [operations.md](operations.md#7-模型的凭据落点)。
- 附件发不出去 → 通常是远端 agent 太旧；故障表那行写着先点 **Reinstall remote agent**。

## 5. 看文件与终端

**Workspace files**（工作区文件）和 **New terminal**（新建终端）两个面板跟随当前选中的会话：

- 本地会话 → 本机的文件树与本机 PTY；
- 镜像会话 → 远端工作区的文件树、搜索、Git 与远端 PTY，全部走已有那条 SSH 隧道。

在镜像会话里点文件，看到的是远端那份内容；在它的终端里 `pwd`，落在远端工作区路径上。终端标题由远端 DSH 的原生终端控制器给出（默认是 shell 名），不再带旧的 `Remote ·` 前缀——远端目录归属由提示符路径和会话的位置说明。

**预览远端 dev server**：远端起一个绑 loopback 的服务（Vite 默认 `localhost:5173`），然后在转录里点 agent 打印出来的那个地址。插件把这个端口发布到本机 loopback，并在对话旁的浏览器标签里打开页面，HMR 一起可用。本机同端口被占时改用临时端口，设置页该行会警告写死端口的绝对 URL 会失效。**这条只对镜像会话生效**：本地会话里的 `localhost` 本来就指向本机，插件不拦它。

失败了看哪页：

- 文件树是空的、或某个操作静默没反应 → 多半是远端 agent 版本比本地旧，卡片会写 **Agent 较旧 · 重装后可启用文件/终端 API**；点 **Reinstall remote agent**。
- 终端打不开、或很快自己关掉 → 镜像终端由远端 DSH 的原生 `terminal-controller` 提供：先确认远端启用了该控制器且 agent 已更新到带 `terminal.native` 能力的版本；终端被关通常来自远端 DSH 自己的保留/空闲策略（`unattendedTimeoutMs`、`retain`），另有故障表里的「终端」相关行。
- 转发没生效、HMR 不动 → [port-forwarding.md](../internals/port-forwarding.md) 讲了它怎么判定可用地址。

## 6. 出错时先看哪页

| 现象 | 先翻这页 |
|---|---|
| 装不上、连不上、卡片一直在转、报某个 `exit NN` | [operations.md](operations.md) 的故障排查表 |
| 连接中发生了什么、重启和重装差在哪 | [connection.md](../internals/connection.md) |
| 工作区行不在侧边栏、状态点什么意思 | [workspaces.md](../internals/workspaces.md) |
| 提示被拒、附件发不出、模型菜单不对 | [operations.md](operations.md) 的故障排查表与 [operations.md](operations.md#7-模型的凭据落点) |
| 文件与终端不是远端那份 | [files-and-terminals.md](../internals/files-and-terminals.md) |
| 端口转发、右侧栏浏览器打不开远端页面 | [port-forwarding.md](../internals/port-forwarding.md) |
| 想让对话里的模型自己去管主机和会话 | [operations.md](operations.md) 的 Agent tools 一段 |

正常的日常使用到此为止。再往下要改代码或排查更深一层故障时：机制地图见 [architecture.md](../internals/architecture.md)，本地测试与构建见 [development.md](../contributing/development.md)，真实主机上的验收见 [acceptance.md](../contributing/acceptance.md)。

相关页：[operations.md](operations.md)、[connection.md](../internals/connection.md)、[workspaces.md](../internals/workspaces.md)
