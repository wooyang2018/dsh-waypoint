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
| 主机注册表 | 一份 `hosts.json`，记每个 SSH 目的地、连接阶段、远端事实与 bearer token；连接期经 `ManagedBundleEnableCoordinator` 按显式连接周期记录受管套件可用性与一次主机级重启授权 | `RemoteHostsService`，`packages/local-plugin/src/service.ts`；`ManagedBundleEnableCoordinator`，`packages/local-plugin/src/remote/bundle-enable.ts` | [connection.md](connection.md) |
| SSH 隧道 | 一条常驻 `ssh -L`（本地端口 → 远端 `dsh web`），代理模式下再加一条 `ssh -R` | `packages/local-plugin/src/ssh/` | [connection.md](connection.md) |
| 镜像 | 用远端已提交事件 seed 一个本地 `Session`，再按自适应轮询追加：SSE 健康且无失败时用对账间隔 `max(5s, mirrorPollMs × 4)`，流异常或失败时回到 `mirrorPollMs` 并按连续失败退避 | `RemoteMirrorService`，`packages/local-plugin/src/mirror/service.ts` | [sessions.md](sessions.md)、[session-events.md](session-events.md) |
| 门面 Agent | 一个实现 `Agent` 接口的类，让 DSH 把镜像会话当成可寻址的 Agent；子代理按 `origin === 'subagent'` 沿远端父链挂在已镜像父会话下 | `RemoteMirrorAgent`，`packages/local-plugin/src/mirror/agents.ts`；`mirrorPlacement`，`packages/local-plugin/src/mirror/subagent-identity.ts` | [sessions.md](sessions.md#3-门面-agentremotemirroragent)、[workspaces.md](workspaces.md#3-哪些会话被镜像哪些不被镜像) |

`apply` 先构造 `RemoteHostsService`、`RemoteMirrorService`、`RemoteTerminals` 与 `RemoteForgePanels`，再按依赖顺序 `mirrors.start()` → `service.start()` → `terminals.start()` → `mirrors.sync()`，最后经 `installSurfaceExecutor` 按 Surface Manifest 安装全部 Host 适配器与各条边界（`packages/local-plugin/src/index.ts` 的 `apply`）。顺序是刻意的：镜像必须先加载自己的绑定并在第一次读主机库或第一次 `await` 连接之前就拥有自己的关系表，否则启动时的重放会把远端会话当成本地会话处理。

`apply` 还构造 `RemoteForgePanels`（`remote/forge.ts`）；`installRemoteForgeController`（`remote/forge-controller.ts`）由 `surface-executor.ts` 按 `surface-manifest.ts` 的 `host/forge-controller` 行安装：原生 Forge 面板只有在远端 DSH 组合了官方 Forge 套件时才存在，缺席时插件的其余部分照常启动。镜像会话的 Session 作用域 Forge 方法由这个适配器整面板委托给拥有它的远端原生控制器，本地不运行 Forge 的 `WorktreeCreations` 状态机（[files-and-terminals.md](files-and-terminals.md#3-审查数据forge-面板worktree-与变更卡片)）。`RemoteForgePanels` 只转发请求与监视流，不计算 worktree 状态；远端 `NativeForgeBridge`（`packages/remote-agent/src/forge.ts`）把调用交给远端原生网关。

镜像会话的几条专用边界同样由 `installSurfaceExecutor` 按清单行安装：`installRemoteTitleServiceGuard`（`remote/title-service-guard.ts`）在 `sessionTitle` 服务上让镜像会话的本地标题调用早退（rename 抛错，自动回调与 fallback 直接返回）；它先核对 `REQUIRED_TITLE_SERVICE_METHODS` / `TITLE_SERVICE_SIGNATURES`，不通过时只报告 `inactive`、不替换任何方法，镜像仍可用，写入由下层的 `installTitleWriteGuard`（`mirror/title-write-guard.ts`）兜住。下层 guard 在建 Session 时包住 `append` 的两种形式，只放行 `withRemoteTitleReplay` 的一次性远端重放授权；包不住的镜像 Session 不进入 store，也不被 announce。物化镜像的会话重命名由 `installRemoteSessionRename`（`remote/rename.ts`）远端先行；插件不为空白草稿提供自有 Rename 入口或标题物化，沿用 DSH 的原生行为。`installMirroredSessionReferences`（`remote/namespaces.ts`）把 `@` 会话引用候选转发到远端并广告 `session.references`；`installProjectionOverlay`（`remote/projection-bridge.ts`）在镜像会话的投影导出面上覆盖远端权威键（[session-adapters.md](session-adapters.md)）。

`RemoteMirrorService` 内的 `GoalActivationBridge`（`mirror/goal-activation-bridge.ts`）把远端 `goal/activation-changed` 边转发成本地 Host 事件，供浏览器 GoalBar 即时更新；激活状态是远端进程事实，重放的 goal 投影只折叠为 `disarmed`。Timeline 的本地存储门是 `installMirrorTimelineStorageGate`（`remote/timeline-storage-guard.ts`，装在局部 `timeline` 服务上）；`POST /timeline/edit` 经 `installHttpGuard` 与 `forwardTimelineEdit`（`remote/timeline-bridge.ts`）转到远端 `timelineEdit` 路由。

受管套件统一走协议 `POST /bundles/ensure`，键由 `MANAGED_REMOTE_BUNDLES`（`packages/protocol/src/bundles.ts`）定义。本地 `ManagedBundleEnableCoordinator` 按显式连接周期记录可用性和一次主机级重启授权；远端 `ManagedBundleEnsurer`（`packages/remote-agent/src/bundles.ts`）只读原生 `pluginManager` 并调用 `setBundleEnabled`，自有 ledger 记住用户手动关闭的套件。连接期规则和数值边界见 [connection.md](connection.md)；Forge 面板透传与协议信封见 [protocol.md](protocol.md)。

## 2. 每个包拥有什么

| 包 | 运行时角色 | 入口 |
|---|---|---|
| `packages/local-plugin` | 主机注册表、隧道、凭据路径、镜像服务、`/api` 路由、设置页、模型工具 | `packages/local-plugin/src/index.ts` 的 `apply` |
| `packages/remote-agent` | 装进远端 `web` profile 的 DSH 插件，注册 loopback HTTP/SSE 路由 | `packages/remote-agent/src/index.ts` 的 `apply` |
| `packages/protocol` | 路由表、信封校验、SSE 解析、带类型客户端 | `packages/protocol/src/client.ts` 的 `RemoteAgentClient` |
| `packages/installer` | 生成并执行远端 bootstrap 与重启脚本（ssh stdin 上传 + `bash -s`） | `packages/installer/src/provision.ts` 的 `provisionRemoteAgent`、`src/restart.ts` 的 `restartRemoteAgent` |

`packages/protocol` 不是发布包：发布流程只发 `dsh-waypoint` 与 `dsh-waypoint-agent`，`scripts/build/build-host.mjs` 把它打进 host 入口，所以打好的 tarball 不依赖它。[protocol.md](protocol.md) 的导出清单是它的公开面的权威描述。

## 3. 被替换的 Host 服务

边界不在一个点上。`packages/local-plugin/src/index.ts` 在多个 Host 服务上替换方法；多数被补丁的服务经过契约检查，这样一次重命名某个方法的 DSH 升级会被**报告**出来，而不是安静地什么都不路由。下面按领域分组；最后一组是投影与 Timeline 边界，原生 Forge 面板是一个可选服务。

| 组 | Host 服务 | 替换决定了什么 |
|---|---|---|
| 运行时路由 | `subprocess`、`fs`、`sandbox`、`sandboxPolicy`、`workspaceChanges`、`workingDirectory` | 一次调用在**本机**跑还是在**会话所属主机**跑（[files-and-terminals.md](files-and-terminals.md)） |
| 文件树与终端 | `workspaceFiles`、`fileReferences`、`terminalController` | 原生文件面板、搜索、`@` 菜单与 PTY 的答案来自哪台机器（[files-and-terminals.md](files-and-terminals.md)） |
| 会话自有状态 | `sessionController`（队列、重命名、fork、模型选择；投影导出面的远端 overlay 见下）、`workspaceRegistry`（归档：只替换 `archiveSession`，远端成功后删除本地影子；`unarchiveSession` 不替换）、`workspaceController`（工作区重命名）、`uiWorkspace.editProject`（镜像工作区的「Edit workspace」由客户端插件对话框承担，远端文件夹经 `host/mirror/workspace/*` 与 `workspace/environment` 协议读写）、`commands`、`sessionSkillCatalog`、`sessionReferenceResolver`（`session.references` 候选转发）、`desktopFiles`（镜像路径的原生打开与关联应用查询拒绝）；`sessionTitle` 服务上的镜像调用早退 | 把一次写转发给会话的拥有者，而不是本地作答（[session-adapters.md](session-adapters.md)）。`desktopFiles` 是按路径寻址（不经 Session） |
| 镜像命名空间策略与强制兜底 | `goals`、`agentTeams`、`jobController`、`subagents`、`messageFeedback`、`sessionFeedback`、`sessionToolResults`、`agentPresets`、`permissionPresets`、`approval`、`userQuestions`；`worktrees` 上的镜像操作明确拒绝 | 已分类操作由各适配器转发或拒绝，`installSurfaceEnforcement`（`packages/local-plugin/src/remote/surface-enforcement.ts`）按活着的 Typert 描述符的真实服务键与实现名对 `forward`/`refuse` 及可寻址的未分类操作做镜像侧 fail-closed 兜底，并在适配器认领、服务/描述符晚到或更换、卸载时跟随；本地目标与 `delegate`/`local-view` 透明（[session-adapters.md](session-adapters.md)）。`approval` 是 `dsh-user-approval` 注册服务时用的名字，与包名不同；未分类的镜像远端操作同样明确拒绝。`worktreeUi`（rc.1 的 worktree 生命周期命名空间）的每个 Session 作用域方法按 `WORKTREE_UI_METHODS` 显式 `forward`，由 `worktree-ui-controller` 适配器委托远端原生控制器 |
| 原生 Forge 面板 | `forgePanel`（可选原生服务，仅当远端 DSH 组合了官方 Forge 套件时存在） | `installRemoteForgeController` 只替换 `FORGE_PANEL_METHODS` 里的 Session 作用域方法：非镜像会话原样交回原方法（保留每次调用的 `this` 与参数），镜像会话的面板调用委托给所属主机的原生 `forgePanel`（[files-and-terminals.md](files-and-terminals.md#3-审查数据forge-面板worktree-与变更卡片)、[protocol.md](protocol.md)）。原生网关的全局或 URL 寻址方法不在表里，保留本地原生实现；面板数据来自远端，本地不复制状态机。rc.1 的 worktree 生命周期已从 `forgePanel` 移到 `worktreeUi`，由 `installRemoteWorktreeUiController` 按 `WORKTREE_UI_METHODS` 以同样方式转发给所属主机的原生 `worktreeUi`；原生拒绝保持原码，waypoint 自身故障才报 `waypoint/forge-unavailable` / `waypoint/worktree-unavailable` |
| 投影与 Timeline 边界 | `sessionController` 的投影导出面（`overlayKeys` 来自 `MIRRORED_PROJECTION_POLICY` 中远端宿主的 `host-process-only` 行，即 `plan`、`permissions`、`timeline`）；局部 `timeline` 存储的 `available` 对镜像回答 `false`，面板编辑经 `http-guard.ts` 的 `/timeline/edit` 路由转发 | `durable-replay` 键由本地折叠，`local-view` 不覆盖；进程事实与 goal 激活状态归远端；镜像不本地写 Timeline 或运行其定时器（[session-adapters.md](session-adapters.md)、[protocol.md](protocol.md)） |

另有 `tools` 上的**注册**（不是替换）：`registerRemoteTools` 注册 `remote_*` 模型工具并按组开关，`installRemoteToolGuards` 挂一条 `tools/pre-execute` 守卫，对 `HOST_WRITE_TOOLS` 中的主机写工具在执行前要求审批（`packages/local-plugin/src/tools.ts`）。

替换可以保留原方法并委派：文件适配器对本地路径转发 `read`/`stat`，终端控制器对本地会话转给原实现。契约名单在 `packages/local-plugin/src/remote/patch-contract.ts`：`REQUIRED_*` 常量列出某组适配要求活服务暴露的方法，`checkPatchContract()` 拿它核对名字，`checkStockShape()` 核对实参个数与 async 形状，`checkReplacementShape()` 另外核对替换函数的 async 形状。只有 `fs`、`subprocess`、`sandbox` 的 stock 形状因 profile 可换 provider 而列在 `UNMEASURABLE_STOCK_SHAPES`；它们仍经过名字检查，不把名字检查当作形状检查。

所有 Host 侧适配器的安装都从 `packages/local-plugin/src/remote/surface-manifest.ts` 的可执行行（带 `install` 规格）经 `packages/local-plugin/src/remote/surface-executor.ts` 的 `installSurfaceExecutor` 安装；`index.ts` 只保留对执行器的一次调用，不再有散装安装表。执行器统一负责注入真实 Cordis 服务、`checkPatchContract` 与 `checkStockShape`（规格声明了方法/签名的行）、安装与恢复；handler 只实现领域翻译。`workspaceFiles` 与 `workingDirectory` 的 `active`/`bypassed` 状态分别写入 `fileRouting` / `workingDirectoryRouting`，供设置页显示。契约不通过的 Host 适配器保留原装实现；对声明为 `forward`/`refuse` 的镜像操作，缺失或失效的适配器由同一清单驱动的 `installSurfaceEnforcement` 具名拒绝，本地会话和显式 `delegate` 仍由原装处理。`replaceMethods` 以 Cordis 原始服务槽位读写并记录适配器认领，恢复不会因追踪代理而失效。标题服务的上层 guard 也是同样的告警降级：契约不通过时本地标题服务保持原样，Session 级的 `installTitleWriteGuard` 仍拒绝直接写入；只有后者无法安装时该镜像 Session 才不被发布。

`typertGateway.hasLiveClient` 是名单里的例外：它不是替换，而是两个卡片桥判断有没有可作答 Client 的探针。`REQUIRED_TYPERT_GATEWAY_METHODS` / `TYPERT_GATEWAY_SIGNATURES` 仍由 `checkPatchContract`、`checkStockShape` 检查，但 `packages/local-plugin/src/index.ts` 的 `apply()` 在创建镜像前先调用 `assertAnsweringClientContract`；缺失或形状不符直接启动失败，因为这里没有可安全保留的原生实现（见 [session-adapters.md](session-adapters.md)）。

## 4. 被架构决定的边界

这一节只收**约束**：缺的东西落在本仓库之外，写多少代码都消不掉，但 DSH 一改就会自然消失。它们与「我们决定不做」的区别是后续动作完全不同——前者只能写下来，后者是一张待办；那一类在 [open-items.md](../contributing/open-items.md) 里。

判据只有一条：**约束是否落在本仓库之外**。这条隧道两端都是本仓库的代码（`packages/protocol` 的路由表、`packages/remote-agent`、`packages/local-plugin`），`provisionRemoteAgent` 成对部署它们；协议修订版先过硬门，同一修订版内每条可选路由由 `AgentCapability` 声明是否可用——所以「需要一条路由」不是边界，是待办。

**但「路由在我们手里」不等于「消费方在我们手里」。** 有几条卡在 DSH 客户端或运行时才注册的服务上，这些才是真的仓库外。

| 边界 | 外部约束是什么 |
|---|---|
| `workspaceFiles` 的方法被改名会关掉文件路由，但**不是安静的** | 方法名在 `@deepseek-ai/*` 的 `WorkspaceFiles.prototype` 上。本仓库能做的只有检测：`checkPatchContract` 或形状检查不通过就告警并把 `fileRouting: 'bypassed'` 写进 routing 汇，设置卡片上显示这一行（[files-and-terminals.md](files-and-terminals.md)） |
| `workingDirectory` 的方法被改名会重新拿本地磁盘校验远端 cwd | 同上，`REQUIRED_WORKING_DIRECTORY_METHODS` 对活服务比对，结果进 `workingDirectoryRouting: 'bypassed'` |
| 转发出去的子会话激活握在主机进程里，主机重启就丢 | `result` 是 DSH 在拆卸时算出的契约值，`dispose` 关闭一个活对象。重启之后那个对象不存在，**没有任何路由能把它载过来**（`remote-agent/src/service.ts` 的 `subagent-receipts.ts` 因此答 `subagent/unknown-child`）。从重放的子日志折叠出一个近似值是**另一个事实**，代码不编造 |
| 需要 SSH 可达；不做中继或 NAT 穿透 | 自建中继需要本仓库发不出去的基础设施。**跳板机是支持的**：`sshBaseArgs` 只注入 `-o` 选项且目标是别名，所以操作者 ssh config 里的 `ProxyJump` 会被尊重，发现流程还会给它打标（`sshBaseArgs` in `packages/installer/src/ssh.ts`） |
| 转发到不同本地端口会打断 dev server 的绝对 URL | 页面自己写出的 origin 是远端字节事实，本仓库改不了它。`planLocalPort` 优先沿用远端号，**只在那个号在本机被占用时**才换号；不匹配的那一行会告警并给出相对路径/base 的修法（[port-forwarding.md](port-forwarding.md)） |
| 纯文本里的无 scheme 地址点不动 | 拦截器只读 `a[href]`（`client/link-forwarding.ts`），而「改写转写文本去补链接」会与渲染器的重渲染、选中与复制起冲突 |
| 远端 agent 早于 `session.catalog` 时 `/` 菜单是**具名拒绝** | 老二进制的 capability 集合。`autoProvision` 默认会重装自愈 |
| 镜像会话的 goal、Team 模式、job 与待发输入需要较新的远端 agent，缺少时具名拒绝 | 同上：对应能力只在远端 agent 广告它时使用 |
| 对镜像会话做 fork 需要较新的远端 agent | `session/fork` 只在远端能 fork 时被广告 |
| 镜像会话上 `/export` 被拒绝，页头下载给出远端界面提示 | 卡在 DSH 客户端：可下载日志的是客户端运行时提供的可选 `sessionLogDownload` 插件，而镜像的日志属于远端进程，本地投影没有可导出的持久日志。`remote/catalog.ts` 与客户端的 `mirror-command-refusals.ts` 只能在各自入口拒绝，不能替远端导出 |
| 镜像终端由远端 DSH 的终端控制器执行 | waypoint agent 把终端请求转发给同一个远端 DSH 进程里的原生 `terminalController`，`terminal.native` 能力只在 `typertGateway`、`connection.browserPeer`、`terminalController` 都存在时广告。缺少时镜像终端不可用并明确拒绝，本地终端与镜像会话隔离；远端 Linux 的 PTY 可用性由远端 DSH 自己的 subprocess provider 决定，由真机验收覆盖 |

## 5. 刻意不做的决定

这一节收**决定**：本仓库改得动，但评估后选择不做。每一行都带理由，因为「不做」与「做不动」在代码里长得一样，区分它们靠的是写下来的判断；没有理由的不做，下一个读者只能重新推一遍。

| 决定 | 为什么不做 |
|---|---|
| 物化镜像（读穿缓存到锚点，`file.watch` 失效） | 那是一个独立项目，不是待办：同一份字节会出现两个写者，而且 `remote/` 下所有适配器都要从「路由」变成「缓存」。把它写成「迟早要做」会让人以为它只差一次重构 |
| 为每个 subagent backend 预组合远端 profile | 远端 profile 确实由我们写（`packages/installer` 的 overlay），但把每个 backend 都塞进去会让远端启动变成一个兼容矩阵；猜错一次就是远端 `dsh web` 起不来，而那正是 `#reconcileModelEnvironment` 的启动环境对账要防的一类故障 |
| `ctx.fs` 的写方法也转发到远端 | 写远端文件要一次远端路径校验加一条冲突规则（远端版本 vs 本地编辑），而锚点目录在本机是空的——一个在锚点上打开编辑器的人会把文件写进一个假目录。它与上一条绑在一起才有意义 |
| 用响应头剥离代理让页面能在侧栏渲染 | 那等于让插件替远端站点关掉它自己选的保护（`X-Frame-Options`），同时过不了混合内容与 framebusting，还把用户 dev 流量变成插件 MITM。更便宜的解法是 `ForwardDelivery` 的载体回退（sidebar → window → 系统浏览器） |
| 镜像会话转发实时工具结果（`toolResults/watch`） | 镜像转写重放持久化的 `tool/result`，工具卡片本来就会显示结果；`watch` 只是 trajectory inspector 的实时视图，读的是跑过那个工具的进程内存里的临时 JSON 值，不持久，也不是历史。所以对镜像会话它以空流结束，这是决定而不是未完成 |
| 给 fork 拒绝的两个残余情形补动作 | 两个可操作 code（`session/fork-unavailable`、`session/migration-required`）由 `mirror/refusals.ts` 保留，侧栏按它们分支。残余的是 DSH 自己的文案表——仓库外那半改不动，仓库内那半不值一个补丁 |
| 支持 Windows 远端 | 明确不支持，不是待办：bootstrap 只渲染 POSIX bash、`node.ts` 的 `uname` 白名单只收 Linux/macOS、`StartMode` 只有 POSIX 的 `systemd|nohup|none`、远端路径命名空间也是 POSIX 的。这里没有可重复的 Windows 远端验证环境，也不另建第二份渲染器 |
| 原生终端控制器缺席时退回本地终端 | 那会把镜像会话的 shell 放到错误机器上，并制造第二个执行环境。当前行为是能力不广告、镜像终端操作明确拒绝；本地 Host 对镜像会话的 `openForAgent` 也拒绝误路由，远端 Agent 自己的原生终端由远端 DSH 负责 |


## 6. 想改某处行为看哪里

| 想改的行为 | 入口 |
|---|---|
| 连接阶段、重试、凭据路径 | `packages/local-plugin/src/service.ts`（`#doConnect`、`#modelPathFor`、`#restartForForge`）（[connection.md](connection.md)） |
| 受管套件启用与重启授权 | `src/remote/bundle-enable.ts`（`ManagedBundleEnableCoordinator`：`reconcile`、`ensureOnDemand`）、`packages/remote-agent/src/bundles.ts`（`ManagedBundleEnsurer`）、`packages/protocol/src/bundles.ts`；连接期状态只活在当前主机连接周期，不写本地 profile（[connection.md](connection.md)、[configuration.md](../usage/configuration.md#23-部署provisioning)） |
| 远端安装与重启 | `packages/installer/src/provision.ts`（`provisionRemoteAgent`）、`src/script.ts`（`renderBootstrapScript`、`renderRestartScript`）、`src/restart.ts`（`restartRemoteAgent`）（[connection.md](connection.md)） |
| 工作区与会话的映射和同步 | `packages/local-plugin/src/mirror/service.ts`（`sync`、`#syncHost`、`#ensureMirrorOnce`） |
| 本地提示 → 远端 | `#sendPrompt` in `packages/local-plugin/src/mirror/service.ts`、`RemoteMirrorAgent` in `packages/local-plugin/src/mirror/agents.ts` |
| 远端事件 → 本地会话 | `#appendEvent`、`toSeedEvent`、`isInjectedContext`、`seedWindow`（后两者在 `mirror/events.ts`） |
| 新增一项远端能力 | `packages/protocol/src/routes.ts` + `packages/remote-agent/src/http.ts` + `RemoteAgentClient`（[protocol.md](protocol.md)） |
| 文件与终端路由 | `src/remote/files.ts`、`src/remote/terminal-controller.ts`（[files-and-terminals.md](files-and-terminals.md)） |
| 镜像会话的 Forge 面板与远端 worktree | `src/remote/forge-controller.ts`、`src/remote/worktree-ui-controller.ts`（方法补丁）、`src/remote/forge.ts`、`src/remote/worktree-ui.ts`（`RemoteForgePanels` / `RemoteWorktreeUiPanels` 与 `waypoint/forge-unavailable` / `waypoint/worktree-unavailable`）、`packages/remote-agent/src/forge.ts`、`packages/remote-agent/src/worktree.ts`（`NativeForgeBridge` / `NativeWorktreeUiBridge`）、`packages/protocol/src/forge.ts`、`packages/protocol/src/worktree.ts`（`FORGE_PANEL_METHODS` / `WORKTREE_UI_METHODS` 与信封）（[protocol.md](protocol.md)） |
| 镜像会话的标题、程序状态与 Timeline | `src/remote/title-service-guard.ts` + `src/mirror/title-write-guard.ts`（标题服务早退与 Session 写入边界）、`src/remote/projection-bridge.ts` + `src/remote/surface-manifest.ts`（投影 overlay 与 `MIRRORED_PROJECTION_POLICY`）、`src/mirror/goal-activation-bridge.ts`（goal 激活边）、`src/remote/http-guard.ts` + `src/remote/timeline-bridge.ts`（Timeline 编辑转发）、`src/remote/timeline-storage-guard.ts`（本地 Timeline 不对镜像作答）、`src/client/mirror-goal-activation.ts`（浏览器侧 goal 激活） |
| 镜像会话的 `@` 引用与子代理 | `src/remote/namespaces.ts`（`installMirroredSessionReferences`）、`packages/remote-agent/src/session-references.ts`、`src/mirror/subagent-identity.ts`（`mirrorPlacement`） |
| 镜像会话的工作目录 | `src/remote/working-directory.ts`（[files-and-terminals.md](files-and-terminals.md)） |
| 镜像里的 `/` 菜单与命令执行 | `src/remote/catalog.ts`、`packages/remote-agent/src/catalog.ts`、`catalogAddressFor` in `src/mirror/service.ts`（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)） |
| 镜像里的 `@` 菜单 | `src/remote/file-references.ts`、`packages/remote-agent/src/file-references.ts`、`localPathReferences` in `src/mirror/events.ts`（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 镜像里 goal、Team 模式、job 读取或反馈该转发还是拒绝 | `packages/local-plugin/src/remote/surface-manifest.ts`（唯一的分类与清单）与 `packages/local-plugin/src/remote/surface-executor.ts`（通用安装执行器）（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 镜像的命令行要不要显示压缩卡片 | `isCompactionCheckpoint` / `localSpan` in `src/mirror/service.ts`；顺序要紧——先做 `surfaceOp` 重映射（[session-events.md](session-events.md#9-压缩卡片的重建)） |
| 远端 dev server 端口 | `src/client/link-forwarding.ts`（点击）、`src/client/loopback-url.ts`（哪些地址算）、`publishPort` in `src/service.ts`、`host/ports/publish` in `src/host-api/`（[port-forwarding.md](port-forwarding.md)） |
| 哪台机器持有模型 key | `#modelPathFor` in `src/service.ts`、`src/model/providers.ts`、`src/credentials/proxy.ts`（[operations.md](../usage/operations.md#7-模型的凭据落点)） |
| 设置页行为 | `src/client/RemoteDevelopmentPanel.tsx` + `src/host-api/handler.ts` |
| 启动时的默认值 | `packages/local-plugin/src/config.ts` 的 `CONFIG_FIELDS`（[configuration.md](../usage/configuration.md)） |

## 7. 三条贯穿全局的取舍

§6 逐条指向限制与入口，但只有三条取舍真正决定了这套结构长什么样。读代码时如果某处看起来"绕"，八成是这三条之一在起作用。

**一、为什么宁可做投影，也不做转发 UI。** 把远端的 `/api` 整体代理过来、让浏览器直接对着远端 URL 跑，看起来最省事，但它过不了**身份**这一关：DSH 的会话装配器、工具卡片、队列、审批桥都以本地 `Agent` 实例为键，远端会话在本地进程里根本没有这样的实例。于是所有"这个会话是什么状态"的问题都会得到一个本地答案，而那个答案是编的。镜像的解法是造一个真实的本地 `Session` 并把远端事件喂进去——代价是必须维护序号映射与空洞语义（[session-events.md](session-events.md)），收益是**下游一切都不必知道远端存在**。

**二、协议修订版是硬门，能力协商只区分同一修订版内的可选面。** `PROTOCOL_VERSION = 2` 是唯一受支持的协议修订版（`MIN_SUPPORTED_PROTOCOL_VERSION` 与 `MAX_SUPPORTED_PROTOCOL_VERSION` 同为 2）。两端在每个请求和每个响应上交换修订版：agent 的 `handleAgentRequest` 先验证 bearer token，再用 `negotiateProtocol` 核对请求头 `x-dsh-waypoint-protocol`；缺失、格式错误或不受支持一律回 `409 protocol/version-mismatch`，不进入任何业务路由。客户端 `RemoteAgentClient` 在每个响应上核对信封的 `protocolVersion`（缺省才读 `x-dsh-waypoint-server-protocol`），不受支持即抛 `protocol/version-mismatch`。因此连接时先做的 `health` 也过同一道门；版本不匹配是 `isUnretryableAgentFailure` 中的一项，健康检查失败不会用重连去重试。需要改变线上形状时两端一起升修订版，不存在「老协议端只失去一项、其余照常」的降级路径。

能力协商与这道门并存，回答的是另一个问题：在修订版相同的前提下，这台主机此刻是否真的提供某项可选操作。`HostInfo.capabilities`（`AgentCapability`）由 agent 按自身构建与 profile 组合如实广告：有些路由只在 profile 挂载了相应 DSH 服务时才存在（例如原生终端、子代理、命令目录），有些操作按存在性单独广告。客户端在发起动作前用 `supportsAgent` 查已缓存的 `hostInfo.capabilities`，缺失时禁用控件或具名拒绝，而不是猜它一定可用。代价是每项能力都要显式检查；因此每项能力为什么独立存在，写在 [protocol.md](protocol.md) 与 `packages/protocol/src/types.ts` 的注释里。兼容较旧 agent 的路径属于同一修订版内的能力缺失；跨修订版的旧二进制在硬门处直接失败，由 `autoProvision` 的对账重装到本构建的 agent 或由用户重装修复。

**三、为什么写操作能转发的转发、不能转发的明确拒绝，中间没有"先写本地"。** 归档、重命名、fork、goal、Team 模式、权限预设、模型选择每一项都写远端进程拥有的状态，而远端会把这些追加进它自己的会话日志——镜像随后把那次追加当成普通事件重放回来。如果本地先写一遍，就会出现两个写者写同一个事实，且远端那一份迟一步到达并覆盖掉本地的，用户看到的是自己的操作被撤销。所以这些适配器的规则统一为：能转发就转发，不能转发就**让这次操作失败并说明原因**，而不是写一个本地暂时正确的副本；归档成功后远端是唯一归档状态，本地影子被删除而不是记成本地归档，这一对能力缺一个时也拒绝。

## 8. `mirror/service.ts` 的四个枢纽

这个类围绕四个存储枢纽组织：`#ctx`、`#hosts`、`#state`、`#runtimes`。读它时先知道一个方法属于哪类状态，就能判断改动该落在哪个模块。

| 枢纽 | 内容与访问方式 |
|---|---|
| `#ctx` | Cordis composition 根。服务经窄 getter 取用（`#sessions`、`#sessionData`、`#workspaceRegistry`、`#agents`，以及可选的 `#storageDomain`、`#agentPresets`、`#attachmentStore` 等），`RemoteMirrorAgent` / `LazyRemoteMirrorAgent` 构造需要真实的 composition 上下文；`#projections` 与 `#forAttachments` 是委托给 `#ctx` 的小适配器 |
| `#hosts` | `RemoteHostsService`。纯本地可答的名单与能力问题经 `#roster`（`list` / `supportsAgent`）回答，命令执行经 `#commandRunner`（`executeCommand`）；其余调用要真实的 `promptSession`、`createSession`、`forkSession`、`snapshot`、`archiveSession`、`workspaces` 等远端往返，没有本地答案 |
| `#state` | 持久记录的当前文档。`#workspaceRows` / `#hiddenRows` / `#document` 读写 `mirrors.json` 保存的工作区绑定与测试可见性；`#sessionRows` 仅是本进程内存表。文件格式由 `mirror/record-store.ts` 的 `MirrorRecordStore` 实现，`mirror/replay-windows.ts` 的 `MirrorReplayWindows` 持有它并提供 load/discard/write；重放表不在其中 |
| `#runtimes` | 按本地 Session id 索引的已挂载 `MirrorRuntime`；投影、轮询、SSE 与重放表的生命周期都跟着这里 |

拆分时看搬走的东西有没有独立状态机与测试：`mirror/approval-bridge.ts`、`mirror/question-bridge.ts`、`mirror/attribution.ts` 各自拥有状态并单独测试。`MirrorRuntime.replay` 是每个挂载运行时的重放表（定义在 `mirror/replay/state.ts`），不写进记录文件；记录内容、损坏时拒绝构建和丢弃后的本地投影清理仍由 `service.ts` 决定。注释里引用的 `` `#member` `` 必须真实存在，由 `scripts/check/check-doc-symbols.mjs` 校验，与 `docs/` 共用同一份成员集合。

### 8.1 长方法：它们是决策序列，不是状态大户

`service.ts` 里最长的决策方法（如 `#mountRuntime`、`#sendPrompt`、`#poll`、`#syncHost`）长在做一串决策，而不是抓住很多状态。它们主要调用兄弟方法与少量运行时字段，所以把每一步命名比把代码搬到别的文件更合适：搬走会需要同一串兄弟方法与共享的运行时状态。

文件中的具名步骤包括 `#settleColdRemote`（一次冷远端轮询意味着什么）、`#enterAgentScope`（注册 façade 与回收陈旧注册）、`#mirrorSubagentDag`（按远端父链自顶向下，一次拓扑收敛全部子代理）。模型选择只走 `installSelection` 一条路，提示不携带选择，「远端不认这个选型」直接变成报给用户的失败（见 [session-adapters.md](session-adapters.md#模型选择只有一条写路径)）。

### 8.2 导航：七段横幅

这个类用七段分节横幅导航；每段说明职责并列出**入口方法**：

1. **Lifecycle** —— `start`、`dispose`、`syncHostNow`（周期对账的 `sync` 由 `start` 的定时器驱动）
2. **Path attribution** —— `remoteContextForRemotePath`、`hostForRemotePathOnBehalfOf`、`#resolveTextReferences`；规则见 `mirror/path-owner.ts` 与 `mirror/attribution.ts`
3. **Workspace and Session retirement** —— `remoteWorkspaceGone`、`#retireWorkspace`
4. **Prompts, questions and approvals** —— `#sendPrompt`、`prompt`、`cancel`、`applyMirrorQueueMutation`
5. **Mounting and reconciliation** —— `#ensureWorkspace`、`#ensureMirror`、`#ensureMirrorOnce`、`#mountRuntime`
6. **Event replay and streaming** —— `#poll`、`#followStream`、`#appendEvent`
7. **Durable record** —— `#load`、`#saveCritical`（只写 `mirrors.json` 的工作区绑定与测试可见性；事件回放和轮询不写记录文件）

模块注释指向横幅，不重复成员清单。

### 8.3 这个文件值得哪种改动

**值得**：把有独立状态机与测试的东西整个搬走；把同一个决策的多份副本收成一处；让被引用的成员名真实存在并保持导航。

**不值得**：为了行数拆分，或为了整齐重排共享 `MirrorRuntime` 可变字段的核心方法——这些字段跨方法共享，分组排序只是导航整理，不改变运行时结构。

## 9. 这些结论怎么被验证

这里一条没有测试或场景覆盖的断言，是从代码读出来的，不是观察到的。两层自动化覆盖远端面：

- `packages/local-plugin/test-e2e/` 放端到端跑法，包括 `remote-forward.e2e.ts`：它拿真实 `RemoteHostsService` 对着隔离的 `stateDir`、`autoProvision: false` 跑，并通过真实隧道驱动一个已发布端口。
- `scripts/acceptance/scenarios/` 放真机场景，清单由目录与 `scenarios.lock.json` 的摘要锁定，`scenarios.test.mjs` 校验漂移。机制相关场景包括 `forward-publish`、`terminal-remote`、`attachment-roundtrip`、`session-archive`、`settings-workspaces`、`host-restart-recovery` 与 `host-card-details`；[acceptance.md](../contributing/acceptance.md) 讲宿主如何先被认证、判定式检查为何必须引用真实存在的产物，以及哪些行为仍需人工验收。

两层之外还有第三个判据，它不跑代码但会拦住一类错误：**一条断言引用的产物必须存在**。判定检查的引用、`run.identity-stable` 的 pid 比对与 `run.process-hygiene` 的进程数都回答「这一趟测的是不是一个东西」，而不是「产品对不对」。

`node scripts/test/test-sandbox.mjs` 提供最小的可复现环境：在隔离环境里构建并安装。本地测试工程见 [development.md](../contributing/development.md)，真实主机验收见 [acceptance.md](../contributing/acceptance.md)。

相关页：[connection.md](connection.md)、[workspaces.md](workspaces.md)、[sessions.md](sessions.md)、[replay-protocol.md](replay-protocol.md)、[session-events.md](session-events.md)、[session-adapters.md](session-adapters.md)、[files-and-terminals.md](files-and-terminals.md)、[port-forwarding.md](port-forwarding.md)、[protocol.md](protocol.md)、[configuration.md](../usage/configuration.md)、[operations.md](../usage/operations.md)
