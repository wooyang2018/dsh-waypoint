# 运维指南

这页写给要把本插件跑起来、日常操作和排障的人，回答"点哪里、它对一台机器做了什么、失败时看哪一页"。机制在 [architecture.md](../internals/architecture.md) 与它映射到的各页里，线协议在 [protocol.md](../internals/protocol.md)，每个配置键在 [configuration.md](configuration.md)，安全取舍在 [security.md](security.md)。

正常路径是：装一次本地插件，加一台 SSH 主机，然后在普通的 DSH 侧栏与对话界面里使用由此产生的远端工作区与会话。远端那一侧由插件自己 provision。

## 本页导航

运维手册。**先跑通，再排障**：§1–§8 是你每天走的路，§9–§10 是偶尔才需要的那几次，§11 是出事了再看。

| 阶段 | 节 |
|---|---|
| 装起来 | [§1 安装本地插件](#1-安装本地插件) · [§2 加一台主机](#2-加一台主机) · [§3 加一个工作区](#3-加一个工作区本地或远端) |
| 用起来 | [§4 普通对话界面](#4-使用普通的对话界面) · [§5 预览远端 dev server](#5-预览远端-dev-server) · [§7 模型的凭据落点](#7-模型的凭据落点) · [§8 镜像的原生规则](#8-镜像的原生规则) |
| 出事了 | [§11 故障排查](#11-故障排查)——按症状查表，日志位置在那一节末尾 |
| 偶尔才动 | [§6 测试可见性](#6-测试与-ci-的工作区可见性) · [§9 手动安装器](#9-手动安装器仅调试) · [§10 更新](#10-更新) |

## 1. 安装本地插件

先退出 DSH Desktop：运行中的 Host 会持有插件文件，而 pnpm 是靠重命名目录来替换包的。然后跑安装脚本：

```sh
cd /path/to/dsh-waypoint
node scripts/dev/install-local.mjs
```

它默认装进 `desktop` profile。CLI 在参数解析阶段就会拒掉那个 profile，所以脚本调的是 CLI 自己导出的 `runCli`，并传入那个检查要找的进程内许可——与运行中的 Host 走同一条代码路径，包括 bundle 注册与 profile 文件锁。之后重新打开 DSH。

DSH Web profile：

```sh
node scripts/dev/install-local.mjs --profile web
# 脚本结束后重启 DSH Web 进程
```

脚本会装依赖、构建所有包、把远端 agent 打进本地插件，并把结果加进选定的 profile。

它**不**把 tarball 装在打包的位置。profile 在 `package.json` 与 `pnpm-lock.yaml` 里记下它安装的来源路径，而 pnpm 只要需要重新物化这个包就会读那条记录——换了一个或清过的 store、复制或重置过的 profile 都算——所以构建产物被暂存到 `$DSH_HOME/waypoint-dev/<profile>/dsh-waypoint.tgz`，profile 装的是那份副本。因此替换检出（或删掉一个 worktree）不会在以后弄坏插件市场。若一次安装报告 profile 指向缺失的 tarball，用 `--repair` 重跑。

## 2. 加一台主机

打开 **设置 → 远程开发**（**Settings → Remote development**）：面板列出它在 `~/.ssh/config` 里找到的主机，每台一个 **Connect** 按钮。已注册的别名显示 **Added**。点 **Connect** 即注册并连接该主机。

插件随后：

1. 经 SSH 读 `<remoteDshHome>/waypoint-agent/agent.json`；
2. 若没有 agent 且 `autoProvision` 为 true，上传它自带的 agent，把 `pnpm` 与 `@deepseek-ai/dsh` **全局**装进 npm 前缀（`remoteGlobalPrefix`，否则 `npm prefix -g`），把 agent 加进远端的 `web` profile，并在 `127.0.0.1` 上启动同一个 `dsh` 来跑 `dsh web`；
3. 等状态文件出现，然后打开 loopback 隧道；
4. 当该主机的模型来源是 **Local proxy** 时，启动本地凭据代理并加上反向 SSH 转发。

`@deepseek-ai/dsh` 的安装每次 provision 都会跑，所以远端 `dsh` 永远是本次运行要求的那个版本。前缀从不被搬走：npm 写不进去就用 npm 自己的错误失败。时序与它的失败边界见 [connection.md](../internals/connection.md)。

`pnpm` 是例外，因为一个 Node.js 发行版往往已经占着这个名字。`corepack` 随 Node.js 发行，把 `bin/pnpm` 装成指向它自己 dispatcher 的**符号链接**；`npm install --global` 于是拒绝替换那个链接（`EEXIST`）。这里有一件不可接受的事——删掉那个链接（会悄悄从该账户的每个其他项目手里拿走 corepack）。所以 provision 分两步解析 pnpm，只有都不成立时才落到安装：

1. `<prefix>/bin/pnpm --version` 能成功执行——就用它（无论它是真实文件还是 npm 自己放进前缀的符号链接）。
2. 否则若它是符号链接且 `PATH` 上有 `corepack`——跑 `corepack prepare pnpm@<remotePnpmVersion> --activate`，这填的是 corepack 自己的缓存，然后用 `corepack pnpm`。链接原样不动。
3. 否则照旧把 pnpm 装进前缀；安装失败以通用安装失败（`exit 24`）报告，stderr 提示用 `remoteGlobalPrefix`、或先 `corepack prepare`、或仅在别的项目不依赖 corepack 时删掉链接。

`corepack prepare` 需要能到 registry。在没有 registry 的主机上这一步失败、provision 继续走到第 3 步，所以离网安装仍有路——只是得自己经前缀或 `remoteGlobalPrefix` 供货 pnpm。

Node.js 是通过账户自己的 shell 解析的，不是裸 SSH 命令。版本管理器（nvm、fnm、Volta）只在登录或交互 shell 的启动文件里把 `bin` 目录加到 `PATH` 前面，而裸 SSH 读不到这些文件，所以一台同时有系统 Node.js 与版本管理 Node.js 的主机会被采纳成系统那个 Node——随之算出的 `npm prefix -g` 通常是 `/usr` 或 `/usr/local` 这类普通账户写不进的前缀。安装器不再猜测版本管理器的目录，而是问账户的登录 shell：优先用 `$SHELL`，不可用时取 passwd 里登记的 shell，只接受 bash、zsh、sh、dash、ksh，其余退回 `/bin/sh`；用 `-lic` 问 `command -v node`，没有回答再退到 `-lc`。只有问到的 shell 确实加载了版本管理器，它的回答才指向版本管理器管的那个 Node；管理器只配在别的 shell 的启动文件里，或 shell 被退回 `/bin/sh` 时，回答仍可能是系统 Node，而 nvm 兜底只覆盖 nvm 一种。

最终采用的 Node.js 按固定顺序决定：

1. shell 回答的 `node` 若可执行，它所在的 `bin` 被放到 `PATH` 最前面；
2. 此后 `PATH` 上仍然找不到 `node` 时，把 nvm 目录（`$NVM_DIR`，否则 `$XDG_CONFIG_HOME/nvm`，否则 `$HOME/.nvm`）下版本号最新的那个 `bin` 放到最前面；
3. 随后再比较一次：若 nvm 目录下最新的 `node` 可执行，且其主、次版本号高于当前 `PATH` 解析出的 `node`，nvm 那个胜出；否则保留当前的。主、次版本号相同时不切换，补丁版本不参与比较。

第 3 条是为 **Install remote Node.js** 留下的状态准备的：那个动作不改 shell 启动文件，账户的 shell 可能仍回答旧 Node，刚装好的 LTS 只在 nvm 目录里；不覆盖的话，重装会继续用旧运行时。这也意味着用户 shell 当前选中的版本并不总是最终答案。`doctor` 会显示解析出来的 `node` 与 `global_prefix`，所以这能在安装之前就被看见。

### 主机行

一台已连接主机的摘要行带四个控件，这个分配很要紧：三个作用于连接的控件在行上，更罕用的全在它的 `⋯` 菜单里。

| 控件 | 做什么 |
|---|---|
| **Connect** / **Disconnect** | 开或关隧道。断开是一个决定，所以后面不跟自动重连——每个已发布端口也随传输一起释放 |
| **Open remote Web UI** | 经隧道用它自己的启动令牌打开远端 DSH 自己的浏览器界面。用于装远端插件，或看看一个合并表面长什么样 |
| **Restart remote DSH** | 重启远端 DSH 并重连：`systemd` 部署重写并重启那个用户单元，`nohup` 部署重跑它的启动命令。不安装、不改写 profile（[connection.md](../internals/connection.md) §6） |
| `⋯` → **Update remote DSH** | 只在主机报告的运行时比这份构建更老时出现 |
| `⋯` → **Install remote Node.js** | 下面讲的可选运行时安装 |
| `⋯` → **Reinstall remote agent** | 替换 agent（目标版本不同时连运行时一起），并重启 |
| `⋯` → **Remove host** | 两次点击——**Confirm removal?**——之后主机记录、隧道与运行时都没了。**镜像行也会在下一趟同步里退役**：插件按主机表对账，被删主机留下的工作区影子的本地 Session 被删除、本地行移出侧栏，绑定记录标成已移除但保留——主机 id 是目的地的稳定哈希，重新添加同一台主机后可以用 **Restore mirror** 从远端快照重建新影子 |

行下面展开的卡片装着带确认的 **Model source** 开关、**Auto-deploy** 开关、DSH 更新行、隧道行、诊断带，以及已发布端口的行。连接正在重试时，行上写 **Connection problem; retrying automatically…** 与 `Auto-retry #N in Ns`。

**Auto-deploy** 决定这个插件可不可以安装或更新那台主机。关掉它就是把一台远端交给人工维护的受支持做法：它停掉"版本不同就自动重装"、"模型环境对账"，以及重连时的任何 provision。一台被阻断或人工维护的主机于是保留它自己的 agent 构建与自己的 provider。

**Auto-deploy 也决定连接时是否代为启用受管官方可选套件。** 这个开关读的是该主机生效的 `autoProvision`（主机记录覆盖全局）。开着时，每次连接在健康检查与 agent / 模型环境对账之后、报告已连接之前，插件会经远端 agent 的 `/bundles/ensure` 询问并让原生 `pluginManager` 启用安装自带的受管官方套件：`@deepseek-ai/dsh-experimental-forge-bundle`，以及本地 Host 组合了时间线 UI 时的 `@deepseek-ai/dsh-timeline`；它不改写远端 profile 文件、不装包，只在原生明确回答 `restart-required` 且 `remoteStart` 自动拉起时，才用既有重启路径执行**每显式连接周期所有受管套件共用一次**的有界重启（同一周期内的自动重连和后续套件不再重启；之后手动 **Connect** / Reconnect 是新周期）。`remoteStart: none` 不代为启动，只显示需手动重启的原因。确保失败不会使主机连接失败：普通镜像、文件与终端照常可用，相应功能显示可操作原因。**用户经远端原生 Plugins 页手动关闭的受管套件保持关闭**：远端 agent 台账回答 `manually-disabled`，插件不调用 setter、不覆盖、不重启；即使用户只是关掉套件的必需插件行也如此；重新在原生页打开后下一次核对恢复。台账的丢失/损坏边界和其余不自动启用的可选套件清单见 [configuration.md](configuration.md#受管官方套件启用与连接周期)。关掉 **Auto-deploy** 后插件不调用 ensure、不写远端台账或 manifest、不触发因受管套件而起的重启，也不改变远端已经启用的套件；远端已启用并运行的套件照常使用。没有新增配置键或远端 profile 记录。

### 远端 Node.js

Provision 要求 Node.js 22.19+ 且**从不**自己装一个。下载并解包一个运行时是那种应该由操作者刻意做出的变更，而一个被悄悄选定的版本正好是让两个运行时抢同一个命令的原因。缺失或过老的运行时会以 `exit 21`/`exit 22` 结束 provision，并给出一条点名它问过的 shell 与它找到的版本的消息。

这个失败通向某处而不是死路：`⋯` → **Install remote Node.js** 就是失败消息点名的动作。一次点击、没有面板——结果是展开卡片上的一行状态：

1. 它**先探测**并报告主机实际有什么——已经满足最低要求的主机得到"already meets the requirement …, nothing was changed"，什么都不下载；
2. 否则跑安装：在该账户下装 nvm，然后 `nvm install --lts` 装当前 LTS。卡片上的那行说明装进去的是哪个版本；
3. 给 nvm 的安装器传 `PROFILE=/dev/null`，所以**不改任何 shell 启动文件**；让 `nvm` 在你自己的交互 shell 里可用仍是你自己的选择，安装日志会打印那段片段；
4. 让它生效需要 **Reinstall remote agent**，因为正在跑的 DSH 仍在用上一个运行时——成功那句话会说明这点，而不是再给一个按钮。

标签刻意是"install"而不是"reinstall"或"manage"：安装器加一个版本管理的运行时，从不替换该账户已有的那个，而这个条目点名点击的结果。

值得知道的细节：

- nvm 钉在 `v0.40.1`，只用官方 `install.sh`（有 `curl` 用 curl，否则 `wget`）安装；不需要 root，不以 root 跑 `curl | sh`。已安装的 `nvm.sh` 直接使用，不重复安装。
- 安装从不改写你的 `nvm alias default`，所以你自己 shell 用的 Node.js 不变。DSH 直接解析 `lts/*`。两个坑是 nvm 自己的行为而不是插件的：`nvm install --lts` 会切那个非交互 shell 的**当前**版本，而在完全没有 nvm 的主机上 nvm 自己会为它安装的第一个版本创建 `default` 别名。
- 探测在没有官方 Node.js 构建的平台或 CPU 架构上拒绝下载任何东西（只有 Linux 与 macOS，x64 与 arm64）。一台既没有 `curl` 也没有 `wget` 的主机会让安装以 `node/no-downloader` 失败，因为什么都下载不了。
- 安装是幂等的：在已有可用 `nvm` 与当前 LTS 的主机上，探测答 `node.satisfied`，nvm 命令一次都不跑。
- nvm 有了更新的 Node.js 之后，bootstrap 会优先用它而不是更老的系统那个，所以 **Reinstall remote agent** 真的会切运行时，而不是悄悄复用旧 `node`。
- 走 nvm 安装本身不改变 `remoteGlobalPrefix`：`npm prefix -g` 解析到 nvm 版本目录内部，所以重装会把 `dsh` 放到新 Node.js 旁边。显式配置的 `remoteGlobalPrefix` 仍然优先。

### Provision 停下来的时候

永久性原因会停掉自动重试。没有 Node.js、版本过老、没有 npm、或一个被另一个 `dsh plugin` 进程占住的 profile 锁，都会被记成 blocked：重连不会重新上传 agent、也不会重跑 bootstrap，卡片停在错误态，重试行消失。瞬时失败（包括通用的 `install/failed`，具体原因写在远端 stderr 输出里）继续重试，受 `reconnectWindowMs`（默认 120 s，退避 1 s / 2 s / 4 s 起、封顶 `maxReconnectDelayMs`）约束；窗口用尽后卡片进**等待主机**并保留一个低频探测，不是彻底不管。两种情况下，**Reinstall remote agent** 都清掉阻断并跑一次完整尝试。

卡片显示 **Installing → Connecting → Connected**。失败就修 SSH，然后点 **Reinstall remote agent**。

## 3. 加一个工作区（本地或远端）

点侧栏 **Workspaces** 头部的 **+**。只有一个对话框，不是选择器：它要一个名字、一个目的地、一个源目录——该目的地上的一个既有绝对路径，手打或用 **Browse…** 选——然后 **Create workspace**。

目的地列表给出 **This computer** 与 **Remote devices** 下你连接过的主机。**Browse…** 对这台电脑用原生系统选择器，对远端目录用一个只读的 SSH 文件夹浏览器；那个浏览器从不写远端主机。没有已连接主机时，列表改以一个 **Connect a remote host…** 结尾，它关掉对话框并打开 **设置 → 远程开发**——加主机或手动连接就在那一页。

插件创建一个本地锚点和一个镜像工作区。远端工作区随即出现在普通左侧栏，标题是 `<主机标签> · <远端标题>`，它的会话自动镜像。锚点为什么存在、代价是什么，见 [workspaces.md](../internals/workspaces.md)。

### 什么会被镜像，以及什么时候

已连接主机按 `max(5s, mirrorPollMs × 4)` 对账一次，所以侧栏会自己填上。规则只有一条：**只镜像主机归属于某个已镜像注册工作区的会话。** `workspaceId` 是主机自己的归属判断；插件不从会话的 `cwd` 推断，主机留在所有工作区之外的会话（远端的 Ungrouped）完全不被镜像，也没有本地兜底桶。面向模型的 `remote_session_create` 工具带裸 `cwd` 时在主机上创建，同样不镜像。

**远端归档集合是唯一的归档权威。** 远端 `archivedSessionIds` 里的会话不镜像；已有影子对应的远端会话一旦被归档、从远端列表消失或不再归属于某个已镜像工作区，下一趟同步就删除它的影子，本地那一行随之消失。在远端 DSH 取消归档之后，下一趟同步从远端快照新建影子（新本地 id）。没有本地归档状态，也没有"远端已归档"提示或提示前的归档拒绝。

**远端工作区注册消失时，本地行、它的影子与绑定记录一起删掉，不写移除墓碑。** 在远端重新注册同一目录后，下一趟同步会自动重新镜像。只有**从本地侧栏删除镜像工作区**才写本地移除墓碑：它按工作区 id **和**远端目录双重匹配，是粘性的，直到 **Restore mirror** 或显式重新添加。

### 主机卡片的 Workspaces 列表

每行列出远端目录与两个会话计数，并带一个状态点。

计数是两个小图标——对话气泡（`SessionsIcon`）后面是镜像在这里的会话，归档盒（`ArchivedIcon`）后面是主机归档的——因为"N sessions, M archived"这一个数字会被读成总数而它其实是其中一部分。悬停任一图标，或用屏幕阅读器读该行，可得到完整句子。`N` 只算主机留在**未归档**状态的会话；归档数字段是协议必需的，缺少它的响应会被拒绝。

点就是该行的镜像状态，它的 `title`/`aria-label` 说出名字：

| 状态（点的标签） | 含义 | `⋯` 菜单给什么 |
|---|---|---|
| **Synced** | 该行在侧栏里 | **Restore mirror**、**New session**、**Rename**、**Copy path**、**Delete** |
| **Pending** | 在主机上已注册，尚未镜像 | **New session**（先跑一次同步）、**Copy path**、**Delete** |
| **Removed here** | 用户早先删了这个镜像；任何一趟都不会把它带回来 | **Restore mirror**、**Copy path** |

已连接的 agent 不广告 `workspace.rename` / `workspace.delete` 时，重命名与删除被禁用；重装远端 agent 即可启用。**Restore mirror** 在 `Synced` 与被移除的行上都是第一条菜单项而不是行上的按钮。对已移除的行点击它直接恢复；对 `Synced` 行点击它会先在工作区行下方展开内联确认，说明本机未发送的草稿、置顶等视图状态会被丢弃，而远端会话、归档状态和正在运行的轮次不受影响。恢复成功后设置页等待该行变成 `Synced` 且带本地工作区 id，然后给出成功 toast；行还没刷新到 `Synced` 时给出一条"已开始重建、稍后刷新"的滞后 toast，失败则在列表上方显示错误 banner。

**Workspaces** 是主机卡下方的一张独立顶层卡片，卡内按主机分段列出工作区（添加工作区、刷新、同步到本地与行操作菜单也在这里）。点击某个工作区行时，它在该行下方展开这个工作区的**全部会话**：未归档会话正常显示，远端已归档会话显示为灰色并带「已归档」标记；首次展开时才读取，刷新或操作后重读。正常会话行提供 **Archive**：插件先在远端归档，成功后再删除对应的本地影子（没有影子、删除失败也如实报告，不写本地归档集合）；已归档行提供 **Unarchive**：插件先在远端取消归档，成功后再从远端快照重建影子（工作区镜像已移除、会话不可镜像或重建抛错时，远端取消归档仍算成功并说明本地结果）。远端 agent 缺少 `session.workspace-sessions` 时展开面板只显示更新提示，不发出会话请求。标题/创建时间读取失败只让那一行退回兜底，不影响整张列表。

**Sync to this machine** 是整台主机一个按钮，在分组头部。点击后先出现内联确认，说明它会按远端重建**所有未移除、未隐藏工作区**的本地镜像，丢弃未发送的草稿、置顶等本地视图状态；远端会话、归档状态与运行中的轮次不受影响。确认后它对每个保留工作区执行一次 **Restore mirror**，并把最后一次结果留在按钮下面：`上次同步 12:03 · 重建 3 个工作区的镜像、5 个会话`；有跳过时追加 `跳过：已移除工作区 X、隐藏工作区 Y`。跳过项只有这两类，不再有"本地已归档会话"；自动后台对账仍是增量，不会重置健康影子。`Restore mirror` 的单工作区菜单项仍只重建那一个工作区。

### 在任一侧移除一个注册

那个菜单里的 **Delete** 先请求主机丢掉注册，然后由 `remoteWorkspaceGone` 退役本地镜像：本地行被删除，该锚点下的全部影子被删除，绑定记录也一起删掉，**不写移除墓碑**。DSH 对移除工作区的语义在主机侧生效：**目录与每一份会话日志都留着**，那些会话在远端 DSH 的 Ungrouped 下显示。因为本插件只镜像被归属的会话，本地这一侧不会在一个新桶里重建它们。若之后在同一远端重新注册这个工作区，下一趟同步会自动重新镜像——远端是事实来源，本地不需要保留旧状态。

从侧栏删除镜像行（原生工作区删除）是另一个决定：那是"在本地移除"。它在绑定记录上写粘性的 `removed` 墓碑、删除该工作区的影子与本地行；即使远端仍列着它，后续同步也不会自动重建。**Restore mirror**（或再次添加那个目录）会清掉墓碑、复用锚点并从远端快照重新 seed 全新的影子；本机未发送的草稿与置顶等视图状态被丢弃，远端工作区、文件与会话不受影响。

**Restore mirror 对 `Synced` 行也提供**：它是"丢掉本地投影、从远端重新拉取"的本地操作，适用于想清掉本地状态或修复本地镜像的情况。它不写远端工作区、不归档/取消归档/取消远端会话；远端已归档的会话保持不出现，远端运行中的轮次继续（新影子按快照跟随）。

## 4. 使用普通的对话界面

创建流程会替你打开远端会话；之后用设置列表里工作区行的 **New session**，或侧栏在该工作区上自己的新建会话控件。两者都走这条远端路径。插件：

1. 创建远端会话；
2. 创建一个本地镜像会话并注册自定义 Agent 门面；
3. 经 `uiWorkspace.openSession` 打开那个本地会话。

从那以后就是普通的输入框与转写。远端 DSH 执行那一轮，本地镜像追加它已提交的事件，于是工具卡片、用量、追问与停止都像本地会话一样工作。发给一个未在本进程挂载的镜像的提示会先把它挂上。

一个镜像会话有**两个 id**，它的侧栏行菜单可以复制任一个。**Copy Session ID** 是 DSH 自己的动作，复制本地镜像的 id——本地会话搜索认的值——而 **Copy remote Session ID** 就在它旁边，复制主机上那个会话认的 id，也就是 `remote_session_snapshot`、`remote_session_prompt` 与 `remote_session_cancel` 期望的值。第二项只出现在已由远端会话支撑的行上（草稿仍只有本地 id），而且它不点名主机：该行的工作区分组已经写着 `<主机标签> · <远端标题>`。

**Workspace files** 与 **New terminal** 面板是会话作用域的：

- 本地会话：原生的本地工作区文件与本地 PTY；
- 镜像会话：工作区的文件、搜索、Git 由远端 agent 经既有 SSH 隧道提供；终端由远端 DSH 原生 `terminal-controller` 持有，agent 只做转发。远端没有提供原生终端服务（没有 `terminal.native` 能力）时，镜像终端操作被明确拒绝，不另开 SSH 连接，也不退回本地终端。

**Forge 面板与 worktree 在镜像会话上同样由远端回答。** 装了带原生 Forge UI 的 DSH 客户端时，镜像会话的 Forge 面板的 Session 作用域方法由本地适配器整面板委托给拥有该会话的远端 DSH 原生 `forgePanel` 控制器，工作树建在远端、分支与目录在远端池内，阶段、阻塞、失败、重试、恢复和归档后的清理提示都是原生值。全局或 URL 寻址的 Forge 方法（如 PR 审阅列表、host readiness、扩展）留在本地原生实现；镜像会话在非 Git 工作区不会创建 worktree，原生面板只显示不适合的状态。**草稿页挂载 Forge 会提前物化：** 带 Forge UI 的客户端打开一个尚未发送提示的镜像草稿会话页时，原生面板挂载即订阅，插件因此会把该草稿物化成一个真实远端 Session（即使你还没发消息），此后远端侧栏可看见这个空会话；`follow`、立即发送的首条提示与工作树请求共用同一个单飞，最多创建一个远端 Session，本地 id 不变。Forge 当前不可用（未连接、远端未广告 `forge.panel`、本次连接的 ensure 未就绪）时不会创建远端 Session，也不会退回本地 worktree。原生 `worktree_enter` / `worktree_exit` 等模型工具与归档清理仍由远端 DSH 的官方套件执行；本地 `ctx.worktrees` 对镜像的拒绝只是防止误写本地锚点的安全网，不是功能开关。远端原生失败保留原码与原文；只有 waypoint 自身的故障（未连接、未启用/无能力、ensure 未就绪、传输失败、草稿物化失败）显示为 `waypoint/forge-unavailable` 并带可操作说明。

安装脚本不为终端多加一行 profile：原生 `terminal-controller` 行继续提供该服务，插件按会话替换那个服务上的方法。这是 profile 本地的；`app.asar` 不被触碰。

**Agent tools** 是同一个插件在模型那一侧的形状。**设置 → 远程开发 → Agent tools** 列出 13 个 `remote_*` 工具，每个分组一个开关——主机工具（6 个）、工作区工具（2 个）、会话工具（5 个），默认全开。关掉一个分组就是在该 profile 的下一次模型请求里整个省掉它。每个主机写工具在运行前都要一次审批。开关持久化到 `$DSH_HOME/waypoint/preferences.json`；丢掉那个文件会重新启用全部分组。

**这些工具注册在本地 Host，由本地会话里的模型调用。** 镜像会话的轮次由远端 DSH 执行，因此看不到它们；设置页、镜像和主机操作也不依赖它们。

**验收覆盖。** `settings-agent-tools` 证明设置页开关后的状态与文案；`agent-tools-model-groups` 用本地脚本化模型证明三组开关会改变同一会话下一次真实模型请求里的 `remote_*` 工具表，重新打开后恢复。`agent-tools-model-tools` 让模型依次调用 8 个非主机写工具并收到真实结果；`agent-tools-host-approval` 让模型逐个触发 5 个主机写工具，确认每张审批卡都弹出、允许后才执行。脚本化端点是确定性的调用路径，不衡量真实模型是否会自发选择某个工具。

## 5. 预览远端 dev server

右侧栏浏览器渲染的是这台机器上的页面，所以远端 dev server 需要一跳 loopback 才能到达。没有端口卡片也没有手动步骤：在一个从远端主机镜像来的会话里，点转写中的一个 loopback 地址。

1. 在远端主机上，把服务器绑到它的 loopback——Vite 默认的 `npm run dev` 已经是 `localhost:5173`。
2. 点 agent 打印出的那个地址。插件在本地 loopback 上发布那个端口，并在对话旁的 Browser 标签里打开该页面。

被识别的地址带显式端口和 loopback 主机：`127.0.0.1`、`localhost`、`[::1]` 或 `0.0.0.0`，形如 `http://…` 或裸的 `localhost:5173`。局域网地址留给浏览器：每次转发的远端端都是字面量 `127.0.0.1`。指回 DSH 页面自身的链接永不转发。[port-forwarding.md](../internals/port-forwarding.md) 有机制与客户端那一半。

端口被发布时主机的展开行显示什么：

| 行 | 含义 |
|---|---|
| 一个点与 `remote → local` | 那个端口的 `ssh -L` 子进程在监听；远端服务可能还在启动 |
| 红点与一条消息 | 只影响那个端口。本地端口被占、特权端口，或 ssh 拒绝那次 `-L`；主机本身仍连着。原生浏览器的 iframe 策略（`X-Frame-Options`、混合内容）不因一次转发而改变，所以拒绝被嵌入的主机需要自己改响应头 |
| 什么都没有 | 没有端口被发布。主机重连或 DSH 重启会清空这个集合 |

调试之前值得知道的三个限制：

- 两个端口号不同时，行会以 `ports.mismatch` 告警：绝对 URL 里写着远端端口的页面不会解析。修 dev server 的 `base`/`origin`，或者在本地腾出原端口再点一次。
- 已发布端口只在内存里，所以重启或重连就丢。再点一次链接就重新发布；没有记录要清理。
- 每台主机最多 32 个端口（`MAX_FORWARDS`），且不允许低于 1024 的本地端口。

发布端口没有对应的 agent 工具。一次转发只在持有 SSH 连接的那台机器上才有意义，而那也正是画浏览器的那台，所以这个工具永远到不了需要它的会话。把插件配置里的 `portForwarding` 设为 `false` 可整体关掉这个功能；也可以在设置页“安全能力”中关闭“允许发布远端端口转发”。从设置页关闭会立即停止现有转发子进程，但核心 agent SSH 隧道仍保留。

## 6. 测试与 CI 的工作区可见性

测试工作区用 `$DSH_HOME/waypoint/test-visibility.json`（隐藏的路径与 id），绝不通过设置控件或 agent 工具。这个清单在每趟镜像时应用；两种受支持的流程——后端测试在创建前隐藏，UI 测试先可见、结束后再隐藏——见 [workspaces.md](../internals/workspaces.md#7-测试可见性条目)。

## 7. 模型的凭据落点

来源是**按主机**选的，在主机卡片上的 **Model source**（**模型来源**）里，只有两种模式：
**Local proxy**（本地代理）与 **Remote direct**（远端直连）。从未选过来源的主机默认走本地代理
（代码常量 `DEFAULT_MODEL_SOURCE`）。折叠的行按运行中的 `modelProxy` 标志写 **Local proxy**
或 **Remote direct**。

直连模式（**Remote direct**）：

- 远端 DSH 只使用它自己配置的模型凭据；
- 插件不向远端写入 `DEEPSEEK_BASE_URL`、`DEEPSEEK_API_KEY`，也不发布 provider overlay；
- 从本地代理切到直连时，重启会以无模型环境重写远端 unit/nohup，清掉插件之前写入的值。

代理模式（**Local proxy**）：

- 远端 DSH 以 `DEEPSEEK_BASE_URL=http://127.0.0.1:47821` 和一个按主机生成的占位令牌启动；
- 隧道加上 `-R 127.0.0.1:47821:127.0.0.1:<本地代理端口>`；
- 本地代理校验那个令牌、注入真 key、转发到 `credentialProxyUpstream`。

代理模式还会发布这台机器的 provider 列表。每个本地 `llm-pi-ai` provider 带着自己的 `api`、模型与兼容设置被投影，可在 `<proxy>/p/<provider-id>` 到达；bootstrap 把那份投影写到 `$DSH_HOME/waypoint-agent/model-routes.json` 并作为 `--patch` 传给 `dsh web`。于是远端提供的模型是真正能作答的那些，每一个都用自己的 key 到各自配置的端点。协议之间不做任何翻译。没有 `apiKeyEnv` 的 provider 没有 key 可转发，会被跳过并告警，而不是给它编一个。因为一层 patch 会替换该行的整个 `config`，被代理的主机就不再提供在远端本机配置的 provider；把 `mirrorLocalProviders` 设为 `false` 可保留它们，或用 `mirrorProviderIds` 发布一个子集。细节见本节与 [configuration.md](configuration.md) 的模型凭据键表。

要确认 overlay 生效了，把主机在 `modelRouteIds` 里报的和那个文件里的 id 对比。字段是必需的；空数组表示当前没有可比较的已发布路由。

切换主机的来源会重启它的远端 DSH，所以卡片在应用前问一次。代理是一个校验按主机令牌的 loopback 服务器，所以几台主机可以共享它而各自保持自己的来源；直连主机从不收到代理令牌，直连主机也从不收到本地 key。如果本地解析不到任何 key，选择本地代理的主机连接会报错并提示配置本机 `DEEPSEEK_API_KEY` 或切换到远端直连。

设置页“安全能力”中的“允许通过本地代理提供模型凭据”只控制本地代理。关闭时会停止本地代理、断开使用代理的主机；直连主机不受影响，所有主机随后只能使用自己的模型凭据。

如果远端此前由旧版本插件写入过本地 key，切到远端直连或重装/重写远端服务会清掉插件写入的模型环境；也可以手动重装远端 agent 确保环境已清理。

键名、默认值与"什么时候该改"见 [configuration.md](configuration.md)；钥匙放在哪台机器上的取舍见 [security.md](security.md)。

## 8. 镜像的原生规则

- 镜像是从远端已提交事件日志 seed 出来的本地 `Session`。远端会话仍是执行的拥有者。
- 本地提示被投递给远端 agent。乐观的本地提交会在远端 `user/message` 事件到达时复用它自己的消息身份被结算，所以转写里不会出现一条重复的待发消息。
- 选中的模型由一次独立的转发写入远端会话日志；提示本身不携带模型选择。远端不认这个模型时，选择器会报错并停在原来的模型上。
- 镜像在 SSE 健康且轮询无失败时按 `max(5s, mirrorPollMs × 4)`（默认 6s）对账兜底，流结束/报错/gap 或轮询失败时回到 `mirrorPollMs`（默认 1.5s），连续失败逐次翻倍、上限 30s；每轮从本地已消费的位置（`from=lastSeq`）只读取增量、只追加连续的事件，并在一个冷的远端会话被完全追上时停下。一条新提示会重启它。日志里的一个空洞会作为记录写进会话，而不是被悄悄跳过（[session-events.md](../internals/session-events.md)）。
- 长于 `mirrorMaxEvents` 的远端会话从可用尾部里第一个完整轮开始镜像；更早的历史留在远端会话里。提高这个上限可以往更早镜像，或者直接在那台远端主机上工作。
- 归档一个镜像会话会先归档它的远端会话，**远端成功之后直接删除本地影子**，而不是把本地会话写进 DSH 的本地归档集合。删除影子会停止本地跟随，但不取消远端工作；门面 Agent 被反注册，Session 从本地 store 摘掉（发出 `session/disposed`）并从本地工作区会计中 detach，插件自有的会话产物也被删除。插件需要 agent **同时**广告 `session.archive` 与 `session.unarchive`；缺任一时**拒绝**归档（会话留在列表里），因为一个被归档却没有回头路的远端会话跑不了任何模型步骤。远端归档失败（包括主机断开）时影子保留、拒绝归档并给出一条 toast（"检查远端连接后重试"），会话仍可打开、可重试。
- **归档镜像也会按远端原生规则清理工作树。** 远端官方 Forge 套件运行 `WorktreeReclamation`：对**本会话创建、不是 fork 继承、没有未提交改动、也没有仍引用它的活动会话**的池内已登记 worktree 执行 `git worktree remove`（不带 force，保留分支），默认 `retainOnArchive = false`。这意味着归档这类镜像会话会真正删除远端的干净自有工作树目录及其登记，里面的未提交改动随之消失；保留分支不等于保留工作树。脏、继承、仍被引用或远端设置了 `retainOnArchive` 的工作树被保留或失败。本地影子删除后，原生归档提示会按远端 id 查询清理回执（`scheduled` → 等待同一 `revision` 的终态），由原生钩子显示清除、保留或失败；映射只在本次连接/适配器存活期间保留。远端归档本身失败时影子不删、镜像不清理。
- **侧栏没有本地取消归档可做；设置页工作区面板另走两条入口。** 插件只替换 `workspaceRegistry.archiveSession`，不安装 `unarchiveSession` 替换；影子从不进入本地归档集合，所以侧栏没有可取消的归档。在远端 DSH 取消归档后，下一趟同步会从远端快照为它新建一个影子；设置页 **Workspaces** 卡片里点正常行的 **Archive** 由 `archiveWorkspaceSession` 远端归档后删除影子，点已归档行的 **Unarchive** 由 `unarchiveArchivedSession` 远端取消归档后重建影子（见上文）。
- 草稿（还没发过第一条提示、没有远端会话的 pending blank）归档时只本地删除，不调用远端。远端归档集合中的会话不镜像；同步观察到影子对应的远端会话被归档或从列表消失，就删除该影子。没有"远端已归档"的提示或警告。
- 镜像会话的 `/` 菜单与命令执行由它的主机作答，前提是 agent 广告 `session.catalog` / `session.command`；`mirrorRemoteCatalog: false` 把菜单留给这台机器。

**「归档」写的是哪个服务，先说清。** 侧栏按钮解析到 `uiWorkspace.archiveSession`，落到 Host 的 **`workspaceRegistry`** 上——`archiveSession` 是这个服务的方法，不是 `sessionController` 的（重命名与 fork 才是 `sessionController` 的 `rename`/`fork`）。插件拦截器在 `packages/local-plugin/src/remote/archive.ts`，只替换 `archiveSession`；远端能力名是 `session.archive` 与 `session.unarchive`。层次与机制见 [session-adapters.md](../internals/session-adapters.md) 与 [sessions.md](../internals/sessions.md)。

## 9. 手动安装器（仅调试）

```sh
node packages/installer/lib/cli.js plan --target user@host
node packages/installer/lib/cli.js doctor --target user@host
node packages/installer/lib/cli.js discover --target user@host
node packages/installer/lib/cli.js install --target user@host --start nohup
node packages/installer/lib/cli.js install --target user@host --global-prefix ~/npm-global
```

`dsh-waypoint-install help` 打印完整参数表。`doctor` 报告它解析出的 node 与前缀（经账户的登录 shell，所以 nvm/fnm/Volta 的答案会生效）、npm 能否写它实际写的两条路径（`global_modules_writable` 对应 `<prefix>/lib/node_modules`，`global_bin_writable` 对应 `<prefix>/bin`）、跑 `dsh -V` 读到的已装 `dsh` 版本、你的登录 shell 能否找到那个命令（`login_path_has_dsh`），以及有几个 `dsh web` 进程在跑。

`global_modules_writable=yes` 配 `global_bin_writable=no` 是那个别扭情形：npm 装得进包但建不出 `<prefix>/bin/dsh`，而那正是该用 `remoteGlobalPrefix` 覆盖的前缀。

正常的插件流程调的是同一个 provision 库，所以手动跑与点卡片不可能分叉：两者都在主机上解析上传目录，并把 agent 包放到 `<remoteDshHome>/waypoint-agent/agent-package.tgz`——远端 profile 的 `pnpm-lock.yaml` 记录的那个固定路径。`plan` 预览同一个路径；它打印不出绝对路径，因为只有远端 shell 能展开 `~`。

## 10. 更新

- **本地插件**：退出 DSH，跑 `node scripts/dev/install-local.mjs`，重新打开。脚本自己装进 `desktop` profile。
- **远端 agent**：`⋯` → **Reinstall remote agent**。只要它的版本与打进包里的那个不同就替换（不只是更老时），并重启远端 DSH。
- **远端 DSH**：卡片报告运行时比本地老时，点 **Update remote DSH**。更新待办期间主机仍然可用；插件替换运行时、重启服务、重连。
- **只重启不重装**：**Restart remote DSH**（agent 工具 `remote_host_restart`）按主机**记录的实际**部署方式重启、等状态文件、重连：`systemd` 重写并重启那个用户单元，`nohup` 重跑它的启动命令。它保留已装的远端插件，也不覆盖远端 profile，并且不跑 `npm install`／`dsh plugin add`，所以是秒级而不是分钟级。没有 systemd user manager 的容器也走这条路——安装开始时就已选定并记录 `nohup`，重启照同样的方式启动。
- 新主机跟随本地 DSH 版本安装（没有钉版本的配置键）；既有主机永不被自动升级，除非显式点更新。
- 因为 `dsh` 活在 npm 全局前缀里，任何替换它的动作都在下一次重启时生效：一次手动的 `npm i -g @deepseek-ai/dsh@…` 会让那个版本一直跑到下一次 provision 重新钉住目标版本。
- 远端重启若改变了端口，隧道会断，插件会重连并自己重跑发现；**Restart remote DSH** 或 **Reinstall remote agent** 可随时做同样的事。

## 11. 故障排查

| 症状 | 可能原因 | 动作 |
|---|---|---|
| **Installing** 一直不结束，或卡片显示 **Still waiting for remote DSH Web…** | 远端 DSH web host 没写出它的状态文件 | 查 `systemctl --user status dsh-waypoint-agent` 与 `~/.dsh/waypoint-agent/web.log`。Node.js 经账户的 shell 发现，provision 从不安装它；想要时用 `⋯` → **Install remote Node.js** 装 nvm 加最新 LTS。bootstrap 失败就重装 |
| 安装停下来说找不到 Node.js，卡片也停止重试 | Provision 从不安装运行时，而永久性原因不再循环 | 用 `⋯` → **Install remote Node.js**（先探测，然后 nvm 加最新 LTS，不碰 shell 文件），再 **Reinstall remote agent**。或者自己在该账户里装 Node.js 22.19+ 再重装 |
| Node.js 安装以 unsupported-platform 失败 | 远端是 Windows（Windows 远端不受支持），或其 CPU 架构没有官方 Node.js 构建 | Windows 远端请换用 Linux 或 macOS；其它受支持平台在远端手动装 Node.js 22.19+ 再重装 |
| Node.js 安装以 `node/no-downloader` 失败 | 远端既没有 curl 也没有 wget | 在远端装 curl（或 wget）再跑一次该动作 |
| 装了之后远端仍报旧 Node.js | 正在跑的 DSH 是用上一个运行时启动的 | 点 **Reinstall remote agent**；bootstrap 会优先用 nvm 的 Node.js 而不是更老的系统那个 |
| Provision 以 `profile-locked` 失败（卡片停止重试） | 另一个进程握着 `profiles/<profile>/package.json.lock`；安装器**不会**等它或结束它，但会删掉自己能确认无主的锁与陈旧 `run.json` | 结束锁文件指名的 pid **和** `.plugin-manager/run.json` 里它启动的 pnpm（只杀前者不解决问题，锁是后者撑着的），或在两者都已退出后删掉锁文件，然后重试或 **Reinstall remote agent** |
| 安装失败，退出码为 24（通用 `install/failed`），stderr 说 `dsh plugin add` 超时 | `dsh plugin add` 超过 300 s 上限，被安装器连同它启动的 pnpm 一起停掉了（`plugin-add-timeout` 已并入此码） | 直接重试：那把锁随进程一起消失，没有残留要清。反复超时说明该主机访问 npm registry 太慢，检查远端代理。宿主缺 `timeout` 时该上限不生效，只提示一次 `the plugin add is unbounded`；若卡住按 `profile-locked` 那行处理，或远端装 `timeout`（coreutils） |
| 安装失败并点名 npm 全局前缀、pnpm 或 `dsh` 的版本 | npm 写不进前缀、无法替换已有的 corepack 链接、或安装后的 `dsh -V` 不符（原先的 `prefix-unreadable`、`dsh-missing`、`pnpm-missing`、`overlay-write-failed` 均已并入通用码 24，具体原因见 stderr） | 按 stderr 点名的那一项处理：设置 `remoteGlobalPrefix` 到本账户可写的空目录、先 `corepack prepare` 或仅在别的项目不依赖 corepack 时删掉链接、或检查 Node.js 版本与 `$DSH_HOME/waypoint-agent` 的写权限；修好后**重试或重装** |
| 重启或切模型以 `runtime-missing` 失败 | 全局前缀里的 `dsh` 不见了，只有重装才能启动 host | 点 **Reinstall remote agent**。模型来源切换自己会回落到一次完整 provision |
| 安装一直不结束，且没有安装器错误 | SSH 认证是交互式的，或远端缺 Node/npm | `ssh -o BatchMode=yes host true`；跑 `doctor`；看卡片 |
| 安装以 `install/failed` 失败，stderr 说无法切换部署或前一个部署没有停 | 请求从 `systemd` 切换到 `nohup`（或反向）时旧进程不肯停，安装器拒绝再起第二个 `dsh web` | 先停掉旧监督路径（`systemctl --user disable --now dsh-waypoint-agent.service`，或 kill `$DSH_HOME/waypoint-agent/web.pid` 里的进程），确认没有残留 `dsh web` 后重试 |
| `remote agent state file was not found` | Auto-deploy 被关，或远端启动失败 | 点 **Reinstall remote agent**；查 `$DSH_HOME/waypoint-agent/web.log` |
| `does not accept POST` | 远端 agent 比本地插件老 | 点 **Reinstall remote agent** |
| 远端工作区不在侧栏 | 要么从没添加过，要么远端注册已被删除，要么镜像行在本地被移除了（那次移除是粘性的） | 打开 **设置 → 远程开发** 看该行的点：**Removed here** 表示 `⋯` → **Restore mirror**；**Pending** 表示 **Sync to this machine**。列表里连这一行都没有而远端注册也已不存在时，先在远端重新注册该工作区，下一趟同步会自动镜像。主机留在所有工作区之外的会话完全不被镜像 |
| 行上说 **Removed here** 但侧栏还显示它 | 主机或目录拼写不同 | 状态按主机、按工作区 id 与目录双重匹配；查该行所属的主机卡片 |
| 远端归档了一个镜像会话，本地那行没有立刻消失 | 同步尚未跑到 | 等下一趟同步（默认约 6 秒）；归档集合是权威，同步会删除该影子。要恢复对话，在远端 DSH 取消归档，下一趟同步会从快照新建影子 |
| 原生会话没有回复 | 没有本地 key 可拷，远端也没有凭据 | 看 **Model source**；要么把主机切到 **Local proxy**，要么在远端 DSH 上配置凭据 |
| `DeepSeek Messages request failed (404)` | 代理上游指向了错的 provider 根或路径 | 设 `credentialProxyUpstream: https://api.deepseek.com/anthropic`；固定代理保留 `/anthropic` 前缀，也容忍它已经在请求路径上；重装本地插件 |
| 审批出现在本地，但远端工具仍失败 | 决定已送达，工具在远端失败 | 查看远端工具结果 |
| `dsh-waypoint: question stream <host> failed: …` | 那台主机的 agent 服务不了提问桥，或一条能到主机但到不了它 agent 的隧道 | 重连那台主机：连接流程会替换版本不同的 agent。这条日志每个不同的失败只记一次，并且只在流已送出过一帧之后才会再记，所以在 `warn` 级别上重复出现意味着失败本身变了 |
| 归档镜像会话被拒绝，提示远端不支持 | 远端 agent 缺少 `session.archive` 或 `session.unarchive` | 重装远端 agent 让归档这一对被广告；缺任一时插件拒绝归档，会话留在列表里，不会本地假装归档 |
| 睡眠之后隧道断了 | SSH 重置 | 插件自己会重连；或者点 **Connect** |
| 远端重启之后卡片停在**等待主机** | `reconnectWindowMs`（默认 120 s）就是为一次重启设的窗口；超出它的宕机不是重启，而是一台没在回来的机器 | 插件仍在低频探测（`maxReconnectDelayMs`，默认 30 s），主机一回来就自动接上；要更长的容忍就调大 `reconnectWindowMs`（`0` = 永不放弃）。卡在 **等待主机** 不等于失败，点 **Connect** 也仍然立即尝试 |
| 安装失败并点名 npm 全局前缀 | npm 为该账户写不了 `<prefix>/lib/node_modules` 或 `<prefix>/bin`，或 `npm prefix -g` 什么都没打印 | 把 `remoteGlobalPrefix` 设成你拥有的目录（例如 `~/npm-global`）再试。这里刻意没有回退的安装位置。`doctor` 区分那两个写入目标 |
| 操作者自己的 shell 里找不到 `dsh` | 全局前缀不在那个 shell 的 `PATH` 上 | 自己把安装日志打印的 `export PATH=…` 那行加进该 shell 的启动文件；安装器从不编辑它们 |
| 切 Node.js 版本后远端 DSH 停止启动 | nvm/Volta 挪了全局前缀，单元里烘死的 `dsh` 路径没了 | 点 **Reinstall remote agent**；`doctor` 显示 `global_dsh` 与 `login_path_has_dsh` |
| 打开远端 Web UI 时提示远端没有发布 Web UI 启动链接 | 远端 DSH 没有通过 `webserver/entry-url` 发布启动令牌 URL，或远端 agent 版本与本构建不同 | 让连接流程重装版本不同的 agent；手动维护的主机需自己更新。插件不会打开远端登录页 |
| agent 端口乱跳 / 主机反复重连 | 两个 `dsh web` 进程写同一个 `agent.json` | 每个 `DSH_HOME` 只留一个；`doctor` 报 `dsh_web_processes`。现在**第二个进程会拒绝启动**：agent 启动时会看 `agent.json` 里的 pid，存活且仍是 `node`/`dsh` 就以具名错误退出，并把原因写进 `web.log`。所以再看到两个进程，说明第二次启动发生在那个文件被写坏之后——先停监督单元再 kill 任何东西，然后清状态 |
| 被代理的主机上模型菜单一个本地 provider 都不给 | 发布的 overlay 没有生效 | 把 `modelRouteIds` 与 `$DSH_HOME/waypoint-agent/model-routes.json` 对比；被拒的 `--patch` 会在那里露出。重装远端 agent |
| 日志写着 `"…" is inside a mirrored workspace but no Session attributed it to a host; running it on this machine instead` | 一条 Git 命令被指向某条镜像记录覆盖的路径，但本进程里没有任何东西能说出它的主机 | 该命令于是跑在这台机器上，所以变更卡片可能是空的，或命令以 "cannot change to …" 失败。告警按路径记录；把那个目录作为工作区打开一次（表里随即点名它的主机）再试。判定规则在 `mirror/path-owner.ts` 与 `mirror/attribution.ts` 的模块注释里。 |
| 镜像会话的 Forge 面板不可用，提示 `waypoint/forge-unavailable` | 远端主机未连接；远端 DSH 没为镜像提供 Forge 桥（没有 `forge.panel` 能力）；本次连接在 `autoProvision` 开启时 ensure 未就绪（套件缺失、不兼容、原生失败、服务未运行或需要重启）；或草稿物化、传输失败 | 看提示里的原生原因后重新连接。若远端未启用官方 Forge 套件：在远端 DSH 的 Plugins 启用 `@deepseek-ai/dsh-experimental-forge-bundle` 并重启远端 DSH，或为本主机开启 **Auto-deploy** 后重连；`remoteStart: none` 或本连接周期已用掉唯一一次自动重启时需手动重启远端。未开启 **Auto-deploy** 时插件不会替你写远端 profile；原生业务失败（分支已存在、名称非法、恢复失败等）保留 `forgePanel/*` 原码，不显示此码 |
| 连接时远端 DSH 自动重启了一次，或重启后仍不可用 | 开启 **Auto-deploy** 的连接在原生插件管理器报告 `restart-required` 时会执行一次有界重启；每个显式连接周期所有受管套件共用至多一次，`remoteStart: none` 不代为重启；按需 Timeline ensure 不在请求中途重启 | 重启后仍不可用或同一周期的自动重连再次遇到 `restart-required` 时，按提示手动重启远端 DSH 或重新连接（新周期再授权一次）。普通镜像与终端不受影响；`waypoint-agent` 的部署方式见「远端状态」日志 |
| 镜像会话的时间线编辑返回 `timeline/unavailable`，`details.reason` 为 `manually-disabled` | 用户已在远端原生 Plugins 页关闭 `@deepseek-ai/dsh-timeline` 或其必需 `timeline-experimental` 插件行；远端台账记 opt-out，waypoint 不调用 setter 覆盖用户选择，也不重试写入 | 在远端 DSH 的 Plugins 页重新打开 Timeline（或该必需行）；下一次编辑或重连见其已启用即恢复。若要连自动检查都停止，为这台主机关闭 **Auto-deploy**。`reason` 为 `capability`/`native-unavailable`/`restart-required`/`transport` 时按 [configuration.md](configuration.md) 的受管套件说明排查 |

### 日志位置

- 本地插件：DSH 进程的 stderr / 桌面端日志。
- 远端 systemd：`journalctl --user -u dsh-waypoint-agent -f`。
- 远端 nohup：`$DSH_HOME/waypoint-agent/web.log`。
- 本地主机注册表：`$DSH_HOME/waypoint/hosts.json`（含令牌；不要粘贴）。
- Forge 面板与 worktree：本地不保存状态；面板状态、工作树清单与清理结论都在远端 DSH 原生 `forgePanel` / `worktrees`。本地进程内只有当前连接周期的 ensure 结果与一次性自动重启记账，以及归档确认后至主机断开或适配器停用前的延迟清理回执路由；二者都不落盘。远端官方套装的选择由远端 DSH 的原生 `pluginManager` 保存在远端 profile 中，waypoint 只在主机生效的 `autoProvision` 为真时于每次连接协调。
- 本地镜像绑定：`$DSH_HOME/waypoint/mirrors.json`（当前 `MIRROR_VERSION=3`，只保存 `version`、`workspaces`、`testHidden`：工作区绑定与测试可见性，不含会话 id、会话进度或重放表）。会话映射与重放表只活在内存，重启或恢复后从远端快照重新 seed 新本地 id。版本与当前构建不同的记录在启动时被原样移入 `$DSH_HOME/waypoint/discarded/<时间>-<后缀>/`，此后不再被插件读回；其旧本地投影在本机清理，原生本地工作区与远端会话不动。损坏的记录不会被移走，而是保留原文件并暂停镜像直到人工处理（见[本地状态归属](../internals/local-state-ownership.md)）。
- 本地 agent 工具开关：`$DSH_HOME/waypoint/preferences.json`。
- 远端状态：`$DSH_HOME/waypoint-agent/agent.json`（含令牌；不要粘贴）。

相关页：[architecture.md](../internals/architecture.md)、[configuration.md](configuration.md)、[security.md](security.md)、[connection.md](../internals/connection.md)、[workspaces.md](../internals/workspaces.md)、[sessions.md](../internals/sessions.md)、[session-events.md](../internals/session-events.md)、[files-and-terminals.md](../internals/files-and-terminals.md)、[port-forwarding.md](../internals/port-forwarding.md)、[protocol.md](../internals/protocol.md)、[development.md](../contributing/development.md)
