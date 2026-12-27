# 远端工作区的整体架构

这页写给刚接手本仓库的开发者，回答两个问题：一个远端目录怎么变成侧栏里的本地工作区，以及想改一处行为该从哪个包下手。连接的握手细节、镜像算法、文件与终端的拦截各有专页，这里只给地图。

这个插件同时把四样东西放进**本地** DSH 进程：主机注册表、SSH 隧道、本地会话镜像、以及挂在镜像会话上的门面 Agent。远端跑一个完整的 `dsh web`，外加 `dsh-waypoint-agent` 插件注册的 HTTP/SSE 路由。侧栏看到的是本地会话，真正执行的是远端；本地镜像只在内存里，重启后从远端快照重新 seed 新本地 id。

```text
本地 DSH 进程                                      远端主机
┌──────────────────────────────────────┐        ┌────────────────────────────────┐
│ workspaceRegistry.create(锚点)        │        │ dsh web (127.0.0.1:随机端口)    │
│ 会话创建（seed=远端事件日志）          │ ssh -L │  └ dsh-waypoint-agent 路由      │
│ agents.enter(RemoteMirrorAgent)       │◀──────▶│     /dsh-waypoint-agent/api/v1  │
│ HostsApi ── /api/dsh-waypoint ──┐     │        │                                │
│                                 ▼     │ ssh -R │ workspaces/sessions/PTY/files  │
│ RemoteHostsService ── RemoteAgentClient ──────▶│ 模型调用（直连或经本机代理）     │
└──────────────────────────────────────┘        └────────────────────────────────┘
```

关键在于：**没有第二个界面，也没有第二个 agent loop**。远端 DSH 始终是执行的拥有者，本地会话只是远端已提交事件日志的一份内存投影（`packages/local-plugin/src/mirror/service.ts` 的模块注释把它写成一条设计约束）。直接收益是侧栏、会话装配器、输入框、工具卡片、停止按钮全部复用既有代码路径。

代价也落在同一处：镜像必须自己维护"远端 seq ↔ 本地 seq"的映射，任何一处它接不上的空洞都会让跟随停下。

## 本页导航

这是机制地图的入口页：先看总图与四件事，再按「想改什么」跳出去。

| 你想知道 | 节 |
|---|---|
| 一个远端目录怎么变成本地工作区 | 本文开头那张图 + [§1 四件事](#1-四件事) |
| 哪个包负责什么 | [§2](#2-每个包拥有什么) |
| 插件替换了 DSH 的哪些服务 | [§3](#3-被替换的-host-服务) |
| 哪些限制是墙、哪些是我们选的 | [§4](#4-被架构决定的边界) · [§5](#5-刻意不做的决定) |
| 还有什么没做，谁在等什么 | [open-items.md](../contributing/open-items.md) |
| **我要改 X，该看哪一页** | [§6](#6-想改某处行为看哪里)——这张表是整页的出口 |
| 三条贯穿全局的取舍 | [§7](#7-三条贯穿全局的取舍) |
| 最大的那个类怎么读 | [§8](#8-mirrorservicets-的四个枢纽) |
| 这些结论怎么被验证 | [§9](#9-这些结论怎么被验证) |

## 1. 四件事

| 那件事 | 是什么 | 代码入口 | 细节在哪 |
|---|---|---|---|
| 主机注册表 | 一份 `hosts.json`，记每个 SSH 目的地、连接阶段、远端事实与 bearer token | `RemoteHostsService`，`packages/local-plugin/src/service.ts` | [connection.md](connection.md) |
| SSH 隧道 | 一条常驻 `ssh -L`（本地端口 → 远端 `dsh web`），代理模式下再加一条 `ssh -R` | `packages/local-plugin/src/ssh/` | [connection.md](connection.md) |
| 镜像 | 用远端已提交事件 seed 一个本地 `Session`，再按自适应轮询追加：SSE 健康且无失败时用对账间隔 `max(5s, mirrorPollMs × 4)`，流异常或失败时回到 `mirrorPollMs` 并退避 | `RemoteMirrorService`，`packages/local-plugin/src/mirror/service.ts` | [sessions.md](sessions.md)、[session-events.md](session-events.md) |
| 门面 Agent | 一个实现 `Agent` 接口的类，让 DSH 把镜像会话当成可寻址的 Agent | `RemoteMirrorAgent`，`packages/local-plugin/src/mirror/agents.ts` | [sessions.md](sessions.md#3-门面-agentremotemirroragent) |

`apply` 按依赖顺序挂载这些：先构造 `RemoteHostsService` 与 `RemoteMirrorService`，再 `mirrors.start()` → `service.start()` → `mirrors.sync()`，最后才注册 `/api` 路由、Host 服务替换与模型工具（`packages/local-plugin/src/index.ts` 的 `apply`）。顺序是刻意的：镜像必须在第一次读主机库或第一次 `await` 连接之前就拥有自己的关系表，否则启动时的重放会把远端会话当成本地会话处理。

同一个 `apply` 还构造 `RemoteForgePanels` 并在 `ctx.inject(['forgePanel'], …)` 里安装 `installRemoteForgeController`（`packages/local-plugin/src/remote/forge-controller.ts`）：原生 Forge 面板只有在远端 DSH 组合了官方 Forge 套件时才存在，缺席时插件的其余部分照常启动。镜像会话的 Session 作用域 Forge 方法由这个适配器整面板委托给拥有它的远端原生控制器，本地不运行 Forge 的 `WorktreeCreations` 状态机（[files-and-terminals.md](files-and-terminals.md#3-审查数据forge-面板worktree-与变更卡片)）。

## 2. 每个包拥有什么

| 包 | 运行时角色 | 入口 |
|---|---|---|
| `packages/local-plugin` | 主机注册表、隧道、凭据路径、镜像服务、`/api` 路由、设置页、模型工具 | `packages/local-plugin/src/index.ts` 的 `apply` |
| `packages/remote-agent` | 装进远端 `web` profile 的 DSH 插件，注册 loopback HTTP/SSE 路由 | `packages/remote-agent/src/index.ts` 的 `apply` |
| `packages/protocol` | 路由表、信封校验、SSE 解析、带类型客户端 | `packages/protocol/src/client.ts` 的 `RemoteAgentClient` |
| `packages/installer` | 生成并执行远端 bootstrap 与重启脚本（ssh stdin 上传 + `bash -s`） | `packages/installer/src/provision.ts` 的 `provisionRemoteAgent`、`src/restart.ts` 的 `restartRemoteAgent` |

`packages/protocol` 不是发布包：发布流程只发 `dsh-waypoint` 与 `dsh-waypoint-agent`，`scripts/build/build-host.mjs` 把它打进 host 入口，所以打好的 tarball 不依赖它。[protocol.md](protocol.md) 的导出清单是它的公开面的权威描述。

## 3. 被替换的 Host 服务

边界不在一个点上。`packages/local-plugin/src/index.ts` 在多个 Host 服务上替换方法；多数被补丁的服务经过契约检查，这样一次重命名某个方法的 DSH 升级会被**报告**出来，而不是安静地什么都不路由。它们分五组，最后一组是按协议允许清单直接安装的原生面板路由。

要核对这份名单时不要相信这张表：`grep -o "ctx.get('[a-zA-Z]*')" packages/local-plugin/src/remote/*.ts | sort -u` 加上 `index.ts` 里那两张表才是答案。

| 组 | Host 服务 | 替换决定了什么 |
|---|---|---|
| 运行时路由 | `subprocess`、`fs`、`sandbox`、`sandboxPolicy`、`workspaceChanges`、`workingDirectory` | 一次调用在**本机**跑还是在**会话所属主机**跑（[files-and-terminals.md](files-and-terminals.md)） |
| 文件树与终端 | `workspaceFiles`、`sessionFileReferences`、`terminalController` | 原生文件面板、搜索、`@` 菜单与 PTY 的答案来自哪台机器（[files-and-terminals.md](files-and-terminals.md)） |
| 会话自有状态 | `sessionController`（队列、重命名、fork、模型选择）、`workspaceRegistry`（归档：只替换 `archiveSession`，远端成功后删除本地影子；`unarchiveSession` 不替换）、`workspaceController`（工作区重命名）、`commands`、`sessionSkillCatalog`、`desktopFiles`（镜像路径的原生打开与关联应用查询拒绝） | 把一次写转发给会话的拥有者，而不是本地作答（[session-adapters.md](session-adapters.md)）。`desktopFiles` 是按路径寻址（不经 Session），所以不改变右列的会话计数 |
| 镜像命名空间策略 | `goals`、`agentTeams`、`jobController`、`subagents`、`messageFeedback`、`sessionFeedback`、`sessionToolResults`、`agentPresets`、`permissionPresets`、`approval`、`userQuestions` | 逐命名空间决定转发、拒绝还是留本地（[session-adapters.md](session-adapters.md)）。`approval` 是 `dsh-user-approval` 注册服务时用的名字，与包名不同 |
| 原生 Forge 面板 | `forgePanel`（可选原生服务，仅当远端 DSH 组合了官方 Forge 套件时存在） | `installRemoteForgeController` 只替换 `FORGE_PANEL_METHODS` 里的 Session 作用域方法：非镜像会话原样交回原方法（保留每次调用的 `this` 与参数），镜像会话的整面板调用委托给所属主机的原生 `forgePanel`（[files-and-terminals.md](files-and-terminals.md#3-审查数据forge-面板worktree-与变更卡片)、[protocol.md](protocol.md)）。原生网关的全局或 URL 寻址方法不在表里，保留本地原生实现；工作树建在远端，本地不复制状态机。原生拒绝保持原码，waypoint 自身故障才报 `waypoint/forge-unavailable` |

另有 `tools` 上的**注册**（不是替换）：13 个 `remote_*` 模型工具，外加一条 `tools/pre-execute` 守卫，让每个主机写操作先要一次审批（`packages/local-plugin/src/tools.ts`）。

替换可以保留原方法并委派：文件适配器对本地路径转发 `read`/`stat`，终端控制器对本地会话转给原实现。契约名单在 `packages/local-plugin/src/remote/patch-contract.ts`，每个 `REQUIRED_*` 常量列出某组适配要求活服务暴露的每个方法，`checkPatchContract()` 拿它和活服务比对。常量的**个数不写在这里**：`grep -c "^export const REQUIRED" packages/local-plugin/src/remote/patch-contract.ts` 是唯一权威，因为每加一个适配器它就会变，而写死的数字不会。

每个适配器是否还按 `signatures` 校验形状见 `UNMEASURABLE_STOCK_SHAPES`。所有有明确实现的方法（包括系统服务从具体 provider 沿原型链捕获、`workspaceChanges` 从 `apply(ctx)` 提供的对象捕获）都有签名表；`installReplacements` 和 `checkReplacementSurface` 在替换前同时核对方法名、stock 形状与替换函数的 async 形状，形状不符时记录 bypassed 并继续保留本地实现。只有 `fs`、`subprocess`、`sandbox` 因 profile 可换 provider、无法保证所有实现同形，仍在 `UNMEASURABLE_STOCK_SHAPES` 写明原因并保留名字检查，不把名字检查冒充形状检查。

`typertGateway.hasLiveClient` 是名单里的例外：它不是替换，而是两个卡片桥判断有没有可作答 Client 的探针。`REQUIRED_TYPERT_GATEWAY_METHODS` / `TYPERT_GATEWAY_SIGNATURES` 仍由 `checkPatchContract`、`checkStockShape` 检查，但 `packages/local-plugin/src/index.ts` 的 `apply()` 在创建镜像前先调用 `assertAnsweringClientContract`；缺失或形状不符直接启动失败，因为这里没有可安全保留的原生实现（见 [session-adapters.md](session-adapters.md)）。

**谁真正调用了 `checkPatchContract`，和名单本身一样重要**：**文件名里有检查逻辑不等于文件里有调用**。逐个文件数一遍调用点：

| 文件 | 文件内调用 `checkPatchContract` 的次数 |
|---|---|
| `remote/namespaces.ts` | 13 |
| `remote/archive.ts` | 1 |
| `remote/rename.ts` | 1 |
| `remote/workspace-rename.ts` | 1 |
| `remote/sandbox-policy.ts` | 1 |
| `remote/patch-contract.ts` | 1（函数定义本身） |
| 其余 `remote/*.ts`，含 `files.ts`、`catalog.ts`、`file-references.ts`、`workspace-changes.ts`、`subprocess.ts`、`fs.ts`、`sandbox.ts`、`session-queue.ts`、`working-directory.ts`、`terminal-controller.ts`、`forge-controller.ts`、`forge.ts`、`forge-enable.ts` | **0** |

（每一行的数字同样会变，`grep -c "checkPatchContract(" packages/local-plugin/src/remote/*.ts` 是核对它的方式。）

没有调用的那些不是没人查，而是**查在了别处**：

- `files.ts`、`catalog.ts`、`file-references.ts`、`workspace-changes.ts`、`subprocess.ts`、`fs.ts`、`sandbox.ts`、`session-queue.ts`、`working-directory.ts`、`terminal-controller.ts` 全部由 `index.ts` 的 `installChecked` 这一个共享门代劳：它先 `checkPatchContract`、再 `logger.warn`、再安装、并把结果写进 `routing` 汇（`index.ts` 的 `installChecked`）。
- `catalog.ts` 还多一层显式检查，写在 `index.ts` 的 `ctx.inject(['commands' | 'sessionSkillCatalog'], …)` 块里（`index.ts` 内联的 `!checkPatchContract(target, methods).active`），因为它要在装配期就决定是否打日志。
- `sandbox-policy.ts` 使用 `REQUIRED_SANDBOX_POLICY_METHODS` 做契约检查，缺失或改名时会告警并不安装。
- `tools` 只有**注册**，完全没有契约检查——它是本页唯一一个「替换表里有、契约检查里没有」的服务。
- `archive.ts` 与 `rename.ts` 各自导出一个 `checkArchiveContract` / `checkRenameContract` 薄包装，`index.ts` 在安装前调用它们再告警。
- `forge-controller.ts` 是可选原生 UI 服务的路由：`ctx.inject(['forgePanel'], …)` 只在活服务存在时安装，方法名单就是协议常量 `FORGE_PANEL_METHODS`，不进入 `patch-contract.ts` 的 `REQUIRED_*`；`FORGE_PANEL_METHODS` 与生成 descriptor 的对齐由协议表测试和真实主机验收负责，不在这里重造一份名单。`forge-enable.ts` 是连接期协调器，没有服务补丁。

比对结果落地的地方不一样：`workspaceFiles` 与 `workingDirectory` 把结果交给 `routing` 汇，于是设置页上有 `fileRouting` / `workingDirectoryRouting` 两行；`subprocess`、`sandbox`、`fs`、`workspaceChanges` 没有这样的字段，一次重命名只会进启动日志，没有任何设置卡片显示它。[adapting-to-dsh-releases.md](../contributing/adapting-to-dsh-releases.md) 的 §3 是逐条列出这些名单的迁移清单。

## 4. 被架构决定的边界

这一节只收**约束**：缺的东西落在本仓库之外，写多少代码都消不掉，但 DSH 一改就会自然消失。它们与「我们决定不做」的区别是后续动作完全不同——前者只能写下来，后者是一张待办；那一类在 [open-items.md](../contributing/open-items.md) 里。

判据只有一条：**约束是否落在本仓库之外**。这条隧道两端都是本仓库的代码（`packages/protocol` 的路由表、`packages/remote-agent`、`packages/local-plugin`），`provisionRemoteAgent` 成对部署它们，每条路由都过 `AgentCapability` 协商——所以「需要一条路由」不是边界，是待办。

**但「路由在我们手里」不等于「消费方在我们手里」。** 有几条卡在 DSH 客户端或运行时才注册的服务上，这些才是真的仓库外。

| 边界 | 外部约束是什么 |
|---|---|
| `workspaceFiles` 的方法被改名会关掉文件路由，但**不是安静的** | 方法名在 `@deepseek-ai/*` 的 `WorkspaceFiles.prototype` 上。本仓库能做的只有检测，而它已经做到：`checkPatchContract` 不通过就告警并把 `fileRouting: 'bypassed'` 写进 routing 汇，设置卡片上显示这一行（[files-and-terminals.md](files-and-terminals.md)） |
| `workingDirectory` 的方法被改名会重新拿本地磁盘校验远端 cwd | 同上，`REQUIRED_WORKING_DIRECTORY_METHODS` 对活服务比对，结果进 `workingDirectoryRouting: 'bypassed'` |
| 转发出去的子会话激活握在主机进程里，主机重启就丢 | `result` 是 DSH 在拆卸时算出的契约值，`dispose` 关闭一个活对象。重启之后那个对象不存在，**没有任何路由能把它载过来**（`remote-agent/src/service.ts` 的 `subagent-receipts.ts` 因此答 `subagent/unknown-child`）。从重放的子日志折叠出一个近似值是**另一个事实**，代码明说不编 |
| 需要 SSH 可达；不做中继或 NAT 穿透 | 自建中继需要本仓库发不出去的基础设施。**跳板机是支持的**：`sshBaseArgs` 只注入 `-o` 选项且目标是别名，所以操作者 ssh config 里的 `ProxyJump` 会被尊重，发现流程还会给它打标（`sshBaseArgs` in `packages/installer/src/ssh.ts`） |
| 转发到不同本地端口会打断 dev server 的绝对 URL | 页面自己写出的 origin 是远端字节事实，本仓库改不了它。`planLocalPort` 已经优先沿用远端号，**只在那个号在本机被占用时**才换号；不匹配的那一行会告警并给出相对路径/base 的修法（[port-forwarding.md](port-forwarding.md)） |
| 纯文本里的无 scheme 地址点不动 | 拦截器只读 `a[href]`（`client/link-forwarding.ts`），而「改写转写文本去补链接」会与渲染器的重渲染、选中与复制起冲突 |
| 远端 agent 早于 `session.catalog` 时 `/` 菜单是**具名拒绝** | 老二进制的 capability 集合。`autoProvision` 默认会重装自愈 |
| 镜像会话的 goal、Team 模式与 job 名单路由需要较新的远端 agent | 同上 |
| 对镜像会话做 fork 需要较新的远端 agent | `session/fork` 只在远端能 fork 时被广告 |
| 镜像会话上 `/export` 被拒绝，页头下载给出远端界面提示 | 卡在 DSH 客户端：`sessionLogDownload` 在已安装依赖里**根本不存在**（运行时才注册），而 `ui.*` 只解析主文档。路由在我们手里，消费方不在 |
| 镜像终端由远端 DSH 的终端控制器执行 | waypoint agent 把终端请求转发给同一个远端 DSH 进程里的原生 `terminalController`，`terminal.native` 能力只在 `typertGateway`、`connection.browserPeer`、`terminalController` 都存在时广告。缺少时镜像终端不可用并明确拒绝，本地终端与镜像会话隔离；远端 Linux 的 PTY 可用性由远端 DSH 自己的 subprocess provider 决定，由真机验收覆盖 |

**这张表有几行，数一遍即可**，不写死数字：行数会随每一次得到结论的边界变化，而写死的数会在下次加一行时安静地过期。

```sh
sed -n '/^## 4\. 被架构决定的边界/,/^## 5\./p' docs/internals/architecture.md | grep '^| ' | grep -v '^| 边界 ' | wc -l
```

`grep '^| '` 会连表头一起数进来，所以后面那个 `grep -v` 是必需的——少了它，数出的行里会多出表头，而那个数没有意义。

## 5. 刻意不做的决定

这一节收**决定**：本仓库改得动，但我们评估后选了不做。每一行都带着当时的理由，因为「不做」与「做不动」在代码里长得一样，区分它们靠的是写下来的判断；没有理由的不做，下一个读者只能重新推一遍。

| 决定 | 为什么不做 |
|---|---|
| 物化镜像（读穿缓存到锚点，`file.watch` 失效） | 那是一个独立项目，不是待办：同一份字节会出现两个写者，而且 `remote/` 下所有适配器都要从「路由」变成「缓存」。把它写成「迟早要做」会让人以为它只差一次重构 |
| 为每个 subagent backend 预组合远端 profile | 远端 profile 确实由我们写（`packages/installer` 的 overlay），但把每个 backend 都塞进去会让远端启动变成一个兼容矩阵；猜错一次就是远端 `dsh web` 起不来，而那正是 `reconcileModelEnvironment` 已经在防的一类故障 |
| `ctx.fs` 的写方法也转发到远端 | 写远端文件要一次远端路径校验加一条冲突规则（远端版本 vs 本地编辑），而锚点目录在本机是空的——一个在锚点上打开编辑器的人会把文件写进一个假目录。它与上一条绑在一起才有意义 |
| 用响应头剥离代理让页面能在侧栏渲染 | 那等于让插件替远端站点关掉它自己选的保护（`X-Frame-Options`），同时仍然过不了混合内容与 framebusting，还把用户 dev 流量变成插件 MITM。真正的解法早已存在并且更便宜：`ForwardDelivery` 的载体回退（sidebar → window → 系统浏览器） |
| 镜像会话转发实时工具结果（`toolResults/watch`） | 明确不做：镜像转写已经重放持久化的 `tool/result`，工具卡片本来就会显示结果；`watch` 只是 trajectory inspector 的实时视图，读的是跑过那个工具的进程内存里的临时 JSON 值，不持久，也不是历史。所以对镜像会话它仍以空流结束，这是决定而不是未完成 |
| 给 fork 拒绝的两个残余情形补动作 | 两个可操作 code（`session/fork-unavailable`、`session/migration-required`）已由 `mirror/refusals.ts` 保留，侧栏按它们分支。残余的是 DSH 自己的文案表——仓库外那半改不动，仓库内那半不值一个补丁 |
| 支持 Windows 远端 | 明确不支持，不是待办：bootstrap 只渲染 POSIX bash、`node.ts` 的 `uname` 白名单只收 Linux/macOS、`StartMode` 只有 POSIX 的 `systemd|nohup|none`、远端路径命名空间也是 POSIX 的。这里没有可重复的 Windows 远端验证环境，也不会再建第二份渲染器 |
| 原生终端控制器缺席时退回本地终端 | 那会把镜像会话的 shell 放到错误机器上，并制造第二个执行环境。当前行为是能力不广告、镜像终端操作明确拒绝；本地 Host 对镜像会话的 `openForAgent` 也拒绝误路由，远端 Agent 自己的原生终端由远端 DSH 负责 |


## 6. 想改某处行为看哪里

| 想改的行为 | 入口 |
|---|---|
| 连接阶段、重试、凭据路径 | `packages/local-plugin/src/service.ts`（`#doConnect`、`#modelPathFor`）（[connection.md](connection.md)） |
| 远端安装与重启 | `packages/installer/src/provision.ts`、`src/provision.ts`、`src/restart.ts`（[connection.md](connection.md)） |
| 工作区与会话的映射和同步 | `packages/local-plugin/src/mirror/service.ts`（`sync`、`#syncHost`、`#ensureMirrorOnce`） |
| 本地提示 → 远端 | `#sendPrompt` in `packages/local-plugin/src/mirror/service.ts`、`RemoteMirrorAgent` in `packages/local-plugin/src/mirror/agents.ts` |
| 远端事件 → 本地会话 | `#appendEvent`、`toSeedEvent`、`isInjectedContext`、`seedWindow`（后两者在 `mirror/events.ts`） |
| 新增一项远端能力 | `packages/protocol/src/routes.ts` + `packages/remote-agent/src/http.ts` + `RemoteAgentClient`（[protocol.md](protocol.md)） |
| 文件与终端路由 | `src/remote/files.ts`、`src/remote/terminal-controller.ts`（[files-and-terminals.md](files-and-terminals.md)） |
| 镜像会话的 Forge 面板与远端 worktree | `src/remote/forge-controller.ts`（方法补丁）、`src/remote/forge.ts`（`RemoteForgePanels` 与 `waypoint/forge-unavailable`）、`src/remote/forge-enable.ts`（连接期 ensure 与一次重启授权）、`packages/remote-agent/src/forge.ts`（`NativeForgeBridge`）、`packages/protocol/src/forge.ts`（`FORGE_PANEL_METHODS` 与信封）（[protocol.md](protocol.md)） |
| 远端 Forge 套件启用与 native 失败原文 | `src/remote/forge-controller.ts`、`src/remote/forge.ts`、`src/remote/forge-enable.ts`、`packages/remote-agent/src/forge.ts`、`src/service.ts` 的 `#doConnect` / `#restartForForge`；连接期状态只活在本次主机连接周期，不写本地 profile（[configuration.md](../usage/configuration.md#23-部署provisioning)） |
| 镜像会话的工作目录 | `src/remote/working-directory.ts`（[files-and-terminals.md](files-and-terminals.md)） |
| 镜像里的 `/` 菜单与命令执行 | `src/remote/catalog.ts`、`packages/remote-agent/src/catalog.ts`、`catalogAddressFor` in `src/mirror/service.ts`（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)） |
| 镜像里的 `@` 菜单 | `src/remote/file-references.ts`、`packages/remote-agent/src/file-references.ts`、`localPathReferences` in `src/mirror/events.ts`（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 镜像里 goal、Team 模式、job 读取或反馈该转发还是拒绝 | `src/remote/namespace-policy.ts`（分类）与 `src/remote/namespaces.ts`（适配器）（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 镜像的命令行要不要显示压缩卡片 | `isCompactionCheckpoint` / `localSpan` in `src/mirror/service.ts`；顺序要紧——先做 `surfaceOp` 重映射（[session-events.md](session-events.md#9-压缩卡片的重建)） |
| 远端 dev server 端口 | `src/client/link-forwarding.ts`（点击）、`src/client/loopback-url.ts`（哪些地址算）、`publishPort` in `src/service.ts`、`host/ports/publish` in `src/host-api/`（[port-forwarding.md](port-forwarding.md)） |
| 哪台机器持有模型 key | `#modelPathFor` in `src/service.ts`、`src/model/providers.ts`、`src/credentials/proxy.ts`（[operations.md](../usage/operations.md#7-模型的凭据落点)） |
| 设置页行为 | `src/client/RemoteDevelopmentPanel.tsx` + `src/host-api/handler.ts` |
| 启动时的默认值 | `packages/local-plugin/src/config.ts` 的 `CONFIG_FIELDS`（[configuration.md](../usage/configuration.md)） |

## 7. 三条贯穿全局的取舍

上表逐条列了限制，但只有三条取舍真正决定了这套结构长什么样。读代码时如果某处看起来"绕"，八成是这三条之一在起作用。

**一、为什么宁可做投影，也不做转发 UI。** 把远端的 `/api` 整体代理过来、让浏览器直接对着远端 URL 跑，看起来最省事，但它过不了**身份**这一关：DSH 的会话装配器、工具卡片、队列、审批桥都以本地 `Agent` 实例为键，远端会话在本地进程里根本没有这样的实例。于是所有"这个会话是什么状态"的问题都会得到一个本地答案，而那个答案是编的。镜像的解法是造一个真实的本地 `Session` 并把远端事件喂进去——代价是必须维护序号映射与空洞语义（[session-events.md](session-events.md)），收益是**下游一切都不必知道远端存在**。

**二、为什么按能力协商，而不按协议版本号卡。** `PROTOCOL_VERSION` 停在 `1`，新能力靠 `AgentCapability` 逐个协商。理由是两条失败曲线的形状不同：版本号一升，落后一个版本的 agent 会拒绝**每一次**调用，连本来能用的健康检查、列会话一起失效；而能力协商让落后的 agent 只失去那一项，其余照旧，并且客户端可以在**发出请求之前**就把那个按钮禁掉。代价是客户端必须逐项判断，写错一处就是静默降级——所以每项能力在 [protocol.md](protocol.md) 里都单列一行说明它为什么单独存在。

**三、为什么写操作能转发的转发、不能转发的明确拒绝，中间没有"先写本地"。** 归档、重命名、fork、goal、Team 模式、权限预设、模型选择每一项都写远端进程拥有的状态，而远端会把这些追加进它自己的会话日志——镜像随后把那次追加当成普通事件重放回来。如果本地先写一遍，就会出现两个写者写同一个事实，且远端那一份迟一步到达并覆盖掉本地的，用户看到的是自己的操作被撤销。所以这些适配器的规则统一为：能转发就转发，不能转发就**让这次操作失败并说明原因**，而不是写一个本地暂时正确的副本；归档成功后远端是唯一归档状态，本地影子被删除而不是记成本地归档，这一对能力缺一个时也拒绝。

## 8. `mirror/service.ts` 的四个枢纽

这个类绕不开四个私有字段，值得知道它们各自为什么存在——因为要改动这个类时，这四个字段决定了哪些方法搬得走。

| 枢纽 | 剩下的是谁 |
|---|---|
| `#ctx` | `constructor`、`#createBlankSession`、`#mountRuntime`（`createScope(ctx, this)` 需要真实的 composition 对象）、`#forAttachments` |
| `#hosts` | 需要 `promptSession`/`createSession`/`forkSession`/`snapshot` 等真实远端调用的方法——这类没有本地答案 |
| `#state` | 表访问器（`#sessionRows`/`#workspaceRows`/`#hiddenRows`/`#document`）；`#workspaceRows`/`#hiddenRows` 是 `mirrors.json` 的持久文档，`#sessionRows` 只是内存表；文件格式本身在 `mirror/record-store.ts`，`mirror/replay-windows.ts` 的 `MirrorReplayWindows` 只是这个记录文件的拥有者，重放表不在其中 |
| `#runtimes` | 下一次要处理的枢纽；把它当出口就是把耦合换个地方 |

**为什么这些访问器不算耦合。** 一个方法写 `this.#ctx.get('attachments')` 是耦合：它为了拿一个服务而命名整个 composition，因此永远搬不走。而一个 body 就是这次查询的 getter 之所以存在，正是因为**别的方法不必再命名枢纽**。若把两者算成一样，任何缩小耦合的改动都会被指标判为无效——这正是那个预算最终被删掉的原因之一。

**为什么 `#hosts` 降不下去。** 够到 `#hosts` 的方法里，绝大多数需要至少一次真实远端调用（`promptSession`、`archiveSession`、`snapshot`……）。给这些套一层更宽的接口只是多一层转发，耦合一点没少。降下来的那部分是只需要 `list`/`supportsAgent` 的方法，这两个问题从本地记录就能答，不碰隧道。

**这个类的形状现在由什么约束。** 不靠度量，靠三样东西：文件里的七段分节横幅（见下）、`mirror/` 下各模块的职责说明，以及**判断一次拆分是否值得看「搬走的东西有没有自己的状态机和测试」**——`approval-bridge.ts`、`question-bridge.ts`、`attribution.ts` 都能独立读懂、独立测试，按名字拆的那七次里成功的就是它们；`mirror/replay-windows.ts` 的 `MirrorReplayWindows` 只拥有 `mirrors.json` 的记录存储与串行写入，不再持有重放表；重放表属于每个挂载运行时的 `mirror/replay/state.ts`。`service.ts` 仍决定记录内容、损坏时拒绝和丢弃后的投影回收。

注释里引用的成员必须真实存在，这件事仍有机器看守：`` `#member` `` 形式的引用由 `scripts/check/check-doc-symbols.mjs` 校验，与 `docs/` 里的引用共用同一份成员集合。

### 8.1 长方法：它们是决策序列，不是状态大户

`service.ts` 里那些最长的决策方法之所以长，原因不是它们抓住的状态多。具体行数会漂移，需要时在 `packages/local-plugin/src/mirror/service.ts` 里按 `async #` 方法与花括号配对数一遍，不要信任一段写死的表格。

它们**几乎不碰枢纽**，所以"降低枢纽可达性"对它们无效；它们长是因为各自在**做一串决策**。对这类方法的正确做法是把每一步命名，不是把代码搬到别的文件——搬走会立刻需要那串兄弟方法，而每个兄弟方法才真的碰枢纽。

于是有了三个具名步骤：`#settleColdRemote`（一次冷远端轮询意味着什么）、`#enterAgentScope`（注册 façade 与回收陈旧注册）、`#mirrorSubagentDag`（把子代理按父挂载到不动点）。模型选择不在这份名单里：它只走 `installSelection` 一条路，提示不携带选择，所以「远端不认这个选型」直接变成一个报给用户的失败（见 [session-adapters.md](session-adapters.md#模型选择只有一条写路径)）。

拆与不拆的判据是拆走后是否拥有自己的状态机和测试，而不是块的大小。

### 8.2 导航：七段横幅

这个类靠七段横幅定位；成员数和行数会随着改动漂移，核对时用 `grep` 而不是把它们写死。每段说明它为什么存在、**入口方法**是哪些：

1. **Lifecycle** —— `start`、`dispose`、`syncHostNow`
2. **Path attribution** —— `remoteContextForRemotePath` 等；改动前先读 `mirror/path-owner.ts` 与 `mirror/attribution.ts` 的模块注释
3. **Workspace and Session retirement** —— `remoteWorkspaceGone`、`#retireWorkspace`
4. **Prompts, questions and approvals** —— `#sendPrompt`、`prompt`、`cancel`
5. **Mounting and reconciliation** —— `#ensureWorkspace`、`#ensureMirrorOnce`
6. **Event replay and streaming** —— `#poll`、`#followStream`、`#appendEvent`
7. **Durable record** —— `#load`、`#saveCritical`（只写工作区绑定与测试可见性；事件回放和轮询不写记录文件）

模块注释指向横幅而不是重复那份清单，所以两者不会漂移。这在代码上是纯加法：没有成员移动、没有行为改变、没有引入新抽象。

### 8.3 这个文件值得哪种改动

**值得**：① 把有独立状态机的东西整个搬走（`approval-bridge`、`question-bridge`、`attribution`）；② 把同一个决策的多份副本收成一处（选型收窄 4→1、事件分类 4 表→1 表、**镜像停止 8 处→1 处**）；③ 让被引用的成员名真的存在、给文件加导航。

**不值得**：为了行数拆分；为了"更整齐"重构那些共享 24 个可变字段的核心方法——`MirrorRuntime` 的字段做连通分量后是一个 24 字段的整体，删掉任意单个方法都切不开它。把 `MirrorRuntime` 的字段声明分组排序只是导航整理，不改变运行时结构。

## 9. 这些结论怎么被验证

两层自动化覆盖远端面，哪一层都不是可省的：这里一条没有测试或场景覆盖的断言，是从代码读出来的，不是观察到的。

- `packages/local-plugin/test-e2e/` 放端到端跑法，包括 `remote-forward.e2e.ts`：它拿真实 `RemoteHostsService` 对着隔离的 `stateDir`、`autoProvision: false` 跑，并通过真实隧道驱动一个已发布端口。
- `scripts/acceptance/scenarios/` 放真机场景。**数量不写在这里**——`ls scripts/acceptance/scenarios/*.json | wc -l` 是唯一权威，`scenarios.lock.json` 锁的项数与它相等，`scenarios.test.mjs` 当场比对；把数字写死在这里，它会在场景增加之后变成一句读起来很像事实的错话。碰到本文所述机制的是 `forward-publish`、`terminal-remote`、`attachment-roundtrip`、`session-archive`、`settings-workspaces`、`host-restart-recovery` 与 `host-card-details`；[acceptance.md](../contributing/acceptance.md) 讲一台主机在被场景使用前如何先被认证、为何一次判定式检查必须引用一个真实存在的产物，以及**哪些行为确实需要人**——那份清单也在那一页，因为它是会变的东西。
- 镜像会话的原生 Forge 面板与远端 worktree 目前**只有单元层证据**：`packages/protocol/test/forge-panel.test.ts`（方法表与信封）、`packages/remote-agent/test/forge.test.ts`（真实桥逻辑配替身原生网关与 manager）、`packages/local-plugin/test/node/forge-controller.test.ts`、`test/node/forge.test.ts` 与 `test/node/remote-worktree.test.ts`（本地安全网）。真实 rc5 主机上的原生 UI 场景尚未完整验证，`native3` 目标只读取过版本；详见 [open-items.md](../contributing/open-items.md#验收覆盖的缺口)。

两层之外还有第三个判据，它不跑代码但会拦住一类错误：**一条断言引用的产物必须存在**。判定检查的引用、`run.identity-stable` 的 pid 比对、以及 `run.process-hygiene` 的进程数，都是这个形状——它们回答的不是「产品对不对」，而是「这一趟测的是不是一个东西」。

`node scripts/test/test-sandbox.mjs` 是最小的可复现环境：它在一个隔离环境里构建并安装；本地测试工程见 [development.md](../contributing/development.md)，真实主机验收见 [acceptance.md](../contributing/acceptance.md)。

相关页：[connection.md](connection.md)、[workspaces.md](workspaces.md)、[sessions.md](sessions.md)、[replay-protocol.md](replay-protocol.md)、[session-events.md](session-events.md)、[session-adapters.md](session-adapters.md)、[files-and-terminals.md](files-and-terminals.md)、[port-forwarding.md](port-forwarding.md)、[protocol.md](protocol.md)、[configuration.md](../usage/configuration.md)、[operations.md](../usage/operations.md)
