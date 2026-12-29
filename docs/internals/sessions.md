# 镜像会话

这页写给要改镜像会话代码的人：一个跑在远端主机上的会话，怎样在本地成为一个可打开、可发送、可读的普通会话；门面 Agent 替它回答哪些问题；种子历史从哪里来；归档、重命名与 fork 为什么先落在远端，归档成功后本地影子为什么被删除。本页讲会话出生与生命周期；上行事件流、游标与压缩重建在 [session-events.md](session-events.md)，Remote 命名空间分类与下行提示在 [session-adapters.md](session-adapters.md)，重放协议与本地状态所有权在 [replay-protocol.md](replay-protocol.md) 与 [local-state-ownership.md](local-state-ownership.md)。

## 本页导航

| 你要做什么 | 从这节开始 |
|---|---|
| 镜像会话由什么拼成 | [§2](#2-镜像会话由三样东西拼起来) |
| 理解门面 Agent 与收件箱 | [§3](#3-门面-agentremotemirroragent) |
| 会话的入口、草稿与提升 | [§4](#4-会话的四种入口) |
| seed 重放多少历史 | [§5](#5-seed-与-seedwindow-的三种取法) |
| 远端归档集合与设置页操作 | [§6](#6-远端归档集合是唯一权威) |
| 门面为什么不报模型 | [§7](#7-门面为什么不报模型) |
| 归档、重命名与 fork | [§8](#8-归档重命名与-fork) |

## 1. 这页回答什么问题

本地侧只有一份 UI 与一份 agent loop。远端 DSH 执行会话并提交日志；本地会话是那份日志的一份投影，读取、显示、输入与工具栏全部复用 DSH 既有路径。代价是镜像要自己维护远端到本地的编号映射，并把任何投影不过去的空洞显式记录，见 [session-events.md](session-events.md)。

会话的形状与生命周期有三个容易混淆的地方：

- 本地 Session 存在，不等于它在侧栏可见或可追加；构造与会发布是分开的步骤（§4）。
- 草稿态与已实体化的镜像拥有不同的远端对象：没有远端会话时，草稿只保存本地状态，选择与归档本地处理，权限、审批与模型选择在物化时交接（§4）；一旦远端会话创建成功，后续路径以远端为准。标题只来自已物化的远端会话；空白行沿用 DSH 原生显示与入口。
- 归档、重命名、fork 看起来像本地操作，实际结果落在远端日志或远端工作区。远端是执行与历史的唯一所有者；本地不做第二份归档集合，也不在本地重命名后再转发。

## 2. 镜像会话由三样东西拼起来

| 组成 | 谁提供 | 作用 |
|---|---|---|
| 本地 `Session` | `#createSession`（`packages/local-plugin/src/mirror/service.ts`）：`sessionData.create` → `Session.fromData` → `sessions.enter` → `sessions.announce` | 侧栏一行、可打开、可检索；历史来自 seed 或实时投影 |
| 门面 Agent | `RemoteMirrorAgent`（`packages/local-plugin/src/mirror/agents.ts`） | 应答会话控制器、输入框和状态栏调用的 Agent 方法 |
| 跟随循环 | `RemoteMirrorService`（`packages/local-plugin/src/mirror/service.ts`） | 轮询快照、跟随事件流、把远端事件投影进本地日志 |

`#mountRuntime` 装配三者，`#stopRuntime` 或 `#deleteShadow` 拆除。归档成功后影子被直接删除，本地没有归档状态；取消归档由远端快照在后续同步里新建影子（§8）。

### 一条会话记录里存了什么

装配用一条只活在本进程内存的 `MirrorRecord`（`packages/local-plugin/src/mirror/types.ts`）：随影子建立，随影子删除或进程退出消失；下次启动在同步时从远端快照重新建立。

| 字段 | 作用 | 谁读它 |
|---|---|---|
| `hostId`、`remoteSessionId`、`localSessionId`、`anchor` | 身份与本地落点；锚点是空目录，见 [workspaces.md](workspaces.md) | 挂载、路由与归档 |
| `parentSessionId` | 仅子代理镜像：父会话的本机 id | 剪枝、删除子代 |
| `lastSeq` | 内存重放位置，下一项期望的远端序号 | 跟随、`#poll`、`ReplayEngine` |
| `localSeqAtLastSeq` | `lastSeq` 上次推进时本地日志长度 | `#transcriptBeyondRecord`、重挂 |
| `updatedAt` | 记录时间戳，只在内存更新 | 诊断 |

远端 seq → 本地 seq 映射与已验证窗口不在 `MirrorRecord` 里，而在运行时的 `MirrorRuntime.replay`（`ReplayState`，`packages/local-plugin/src/mirror/replay/state.ts`），同样只在内存，见 [session-events.md §6](session-events.md#6-序号映射表只属挂载运行时)。

`mirrors.json`（`MIRROR_VERSION=3`）只保存 `version`、`workspaces`（工作区绑定 `WorkspaceRecord`）与 `testHidden`。会话记录、映射、`lastSeq` 与重放表不进该文件，也没有边车；进程重启、影子删除或 Restore mirror 后，下一趟同步从远端快照重新 seed 新本地 id、新记录和新表。文件里没有远端归档标志；远端归档集合每趟同步读取后立即决定不创建或删除影子。完整本地状态盘点与判据在 [local-state-ownership.md](local-state-ownership.md)。

门面注册点是 `ctx.agents.enter(agent)`（`#enterAgentScope`，`packages/local-plugin/src/mirror/service.ts`）。这使它成为本机 Agent 注册表里的条目，所有以 `Agent` 为接收者的 Remote 服务都会认出它；这些服务按 [session-adapters.md](session-adapters.md#2-门面注册进-agents-之后的三种结局) 分类、转发或拒绝，避免一段跑在远端的对话读写这台机器的状态。

## 3. 门面 Agent——RemoteMirrorAgent

门面只实现 UI 真正会调用的方法。

| 方法 | 行为 |
|---|---|
| `status` | 跟随镜像的 `running`，只回答 `running` 或 `idle`；状态由远端 `turn/start`、`turn/end`、冷远端 settle、取消失败与拆卸驱动 |
| `cancel()` | 调 `#hosts.cancelSession` 发取消；**只有远端接受后**才把 `pendingUsers` 各条标为已取消并清空，不写事件、不改 `running`、不动队列，只安排一次轮询让远端结束事件尽快回来。远端拒绝只记 `lastError` 并把 `running` 置回 `true`，让 Stop 可以再按 |
| `whenIdle()` | `running` 为假就立即完成；否则把 resolver 推进 `runtime.waiters`，由 `#setRunning(runtime, false)` 在唯一的唤醒点清空并逐个调用 |
| `send` / `followup` | 以 `mode: 'queue'` 转发；`send` 在 `wakeup` 或已在运行时走 `followup`。远端决定排队还是立刻起轮次，本地不排队 |
| 提示身份 | 带 `source.rpcId` 的提示或空内容续跑转发给宿主机（`session.prompt-identity`），使远端写下的持久消息带客户端铸的同一 id；连接中的 agent 缺该能力时以 `outdatedAgent` 拒绝，不静默丢身份。本地不追加节点 |
| `steer` | 以 `mode: 'steer'` 转发，不排队 |
| `sessionController.updateQueue` | `remote/session-queue.ts` 把镜像的编辑、删除、改 steer 转发给 `applyMirrorQueueMutation`；只有实际列表由远端变更 |
| `inbox` | `createMirrorInbox`（`packages/local-plugin/src/mirror/inbox.ts`）是只读队列视图，读 `pendingQueues(runtime)`，回落 `queuedInput(runtime.session)` 的 `inbox` 投影，再回落空队列。所有 mutator 返回 `false` 或空数组，`clear()` 是空操作 |
| `model.current()` | 返回 `undefined`（§7） |
| `model.select()` | 调 `installSelection`：已物化镜像只转发，草稿记在 `PendingBlankSession.selection`（[session-adapters.md](session-adapters.md#模型选择只有一条写路径)） |
| 子代理控制 | 已物化父会话上的 `subagents.control`、模型选择与提示/中断转发给宿主机；子代理镜像仍以本机门面包住父子关系与生命周期（[session-adapters.md](session-adapters.md)） |

`inject()` 是空实现，远端上下文注入不属于镜像协议。`send` 与 `followup` 交出的是远端收件箱，`steer` 插入正在运行的轮次，两条路径在远端是两个不同的 `mode`。`cancel()` 的“接受才算数”与“leave queue”让本地不伪造一次结束：轮次与待发消息都在远端，取消后的界面保持运行状态，直到远端的 `turn/end` 经重放到达。`whenIdle` 用一个 waiter 列表，因为所有会结束运行状态的变化都汇聚到 `#setRunning`，唤醒只发生在一处。

### 子代理的启动、控制与回执

子代理必须活在父会话的执行世界；镜像会话上的子代理操作由已存在的父门面或宿主代理承担。分类与能力逐项写在 [session-adapters.md](session-adapters.md)，这里只列生命周期：

- **start 先转发宿主再挂子镜像。** `forwardSubagentStart`（`mirror/service.ts`）要求宿主广告 `subagent.start` 与 `subagent.receipt-lifecycle`，在远端创建子会话后才 `ensureRemoteSession(hostId, childId)` 挂到父锚点。草稿父会话没有远端对象，直接以 `mirror/unsupported` 拒绝。取消或本地挂载失败时，已创建的远端激活由 `disposeRemoteSubagent`（`subagent.control` 的专用释放）补偿，不冒充会话取消；失败在 `cleanup` 事实中如实返回。
- **控制走宿主持有的激活。** `observe` 查询宿主对该激活算出的结果并映射 `subagent/receipt-lost`（主机不再持有回执）；`dispose` 以 `subagent/release-unconfirmed` 报告宿主返回 `unknown-child` 时无法证明释放，而不是报成功。`forwardSubagentPrompt` / `forwardSubagentInterrupt` 用父子远端 id 调宿主 `subagent.prompt` / `subagent.interrupt`：提示文本里的本机 `@` 引用与顶层提示走同一条内容规划器，读成文件字节并把 `@路径` 改写为 `[名字]`；图片与 `file` 部件按字节转发，由宿主在拥有该激活的进程里准入（续写的文件要求 `subagent.prompt-files`，启动要求 `subagent.files`），缺能力的旧 agent 以 `outdatedAgent` 拒绝而不是静默丢弃。
- **子代理的模型选择走用户权限入口。** `subagent.model-selection` 只作用于已物化的子代理镜像，`forwardSubagentModel` 经父远端 id 调宿主 `subagents.selectModelByUser` 对应的路由，返回规范化选择后经本地待回显值反馈；宿主的 `subagent/model-unconfirmed` 清掉旧显示，不能把未确认当成失败或旧值仍有效。普通镜像与草稿仍用 `installSelection` 的路径。
- **身份与镜像一致。** 子代理按其 `origin === 'subagent'` 分类和父链挂载/剪枝，不依赖工作区注册表误归属（[workspaces.md](workspaces.md) §3）。

### 收件箱：远端唯一的队列

**队列是远端 Agent 的收件箱，本地只读。** 队列的 item id 由远端铸，取出、入队和消费由远端在轮次与步骤边界决定；本地若另存队列，就会得到远端查不到的 id 与一份无人执行的待发消息。

| 操作 | 实际发生什么 |
|---|---|
| 读 `nextTurn` / `nextStep` | 先看 `runtime.pending`：主机最近一次受代次检查的 pending 应答。主机相位不是 `connected`、尚未读到或草稿没有远端对象时返回 `undefined`，读者落到重放的 `inbox` 投影；连接中的 agent 缺 `session.pending` 时以 `outdatedAgent` 拒绝（`mirror/unsupported`、`error.agentOutdated`），不误报为断连 |
| 入队 | `prompt(…, 'queue')` 转发给远端；`#sendPrompt` 不写本地日志。远端接受后靠重放的持久 `user/message` 显示提示 |
| 编辑 / 删除 / 改成 steer | `applyMirrorQueueMutation` 调 `PendingQueueBridge.mutate`（`pending-queue.ts`）→ `hosts.updateQueue` → 远端自己的 `sessionController.updateQueue`。本地先校验动作只会是 `edit` / `remove` / `steer`（否则 `gateway/bad-request`），编辑只收非空文本块（否则 `session/attachment-invalid`）；缺 `session.queue` 的 agent 以 `outdatedAgent('queue edit')` 拒绝。成功后尽力 `#refreshPending`，不能刷新仍旧算变更成功；断连时转发自身失败为 `host/not-connected`，不做本地成功 |
| 刷新 | 挂载、每次变更后、实时流 `turn/end` 后、每轮 poll 都读；都经 `#polls`（`PollGatePool`）限流。合并轮询用 `session.snapshot-pending` 让主机把 pending 附在快照里；不支持该能力的 agent 在主机的同一条 poll 车道里顺序读 `GET /sessions/:id/pending`，不重新取门。每次读递增 `pendingReadGeneration`，只有当前代次的响应能写入 `runtime.pending`；缺失或失败只记 debug，保留上一份，poll 仍成功 |

只读视图的 mutator 存在，是因为 DSH `Agent` 契约要求它们。全部拒绝写入才能保证屏幕不会出现远端没收到的队列；`clear()` 尤其为空操作，因为 DSH 的一般取消会清队列，而远端 cancel 保留它，本地照做会删掉用户已输入但未发送的唯一可见副本。

`agent/inbox/spliced` 与 `compaction/start` 都从远端重放，理由见 [replay-protocol.md](replay-protocol.md#原理安全优先洞必须可见)：前者是队列的持久历史，按精确 splice 折叠；后者是压缩事务的括号，客户端轨迹与统计折叠需要它。

代价：

- 断连或尚未读到 pending 时，队列显示重放的 `inbox` 投影，停在上次主机写进日志的状态；主机已接受但未写进日志的条目在连接恢复前不可见。
- 入队与变更比纯本地多一次往返；空闲时远端 Web UI 的队列变化在远端写日志并重放前或下一次 pending 读前不可见。SSE 健康时默认对账轮询约 6 秒，否则约 1.5 秒，见 [session-events.md §4](session-events.md#4-一次跟随的成本)。
- 远端 Web UI 与本机读的是同一份队列，在任一端修改都会在远端日志或下一次读中反映。

### 队列的两条约束

两条约束看似优化细节，都会静默吞掉用户操作。

**第一条：被替换的方法必须以未绑定形式捕获。** Gateway 在每次调用的 receiver view 上解析 Remote 方法（`receiverContext.extend({ invocation })`）。安装时 `controller.updateQueue.bind(controller)` 冻结委托会丢掉调用时的 invocation。`remote/session-queue.ts` 以未绑定的 `originalUpdateQueue` 保存原方法，非镜像调用时用 `Reflect.apply(originalUpdateQueue, this, [request])` 执行；`remote/terminal-controller.ts` 用同一写法，使原装 `attach` 拿到本次调用的 uplink。镜像的 `applyMirrorQueueMutation` 必须 `async`，与宿主 Remote 方法一样以被拒绝的 Promise 报告拒绝。

**第二条：前置校验比转发更严格。** 远端拿到的是没有类型信息的 JSON，一个 `action.kind` 拼错的请求可能落到它的删除或未知分支；一个带图片块的 edit 会把图片塞进只承载文本的队列。因此 `applyMirrorQueueMutation` 在过隧道之前先拒绝未知动作种类、非文本块与全空白编辑。只有确认请求形状是宿主支持的真实意图之后才转发。

### 门面为什么只实现这些方法

`MirrorAgent` 的其余成员在构造时给定：`scope` 由 `createScope(agentScopeContext(ctx), this)` 创建；`options` 是 `#sendPrompt` 与会话内选择事件会就地更新的可变对象，供选择器在远端回放到达前显示本地选择或回退；`runMaintenance` 把任务交给一个新的 `AbortController.signal`，该信号永不主动中止，因为维护任务是远端自己的事，本地不伪造可取消句柄；`ctx` 来自 `scope.ctx`。

`agentScopeContext`（`packages/local-plugin/src/mirror/agents.ts`）取 DSH `AgentLoop` 的上下文，原生 Agent 的 scope 也由它派生。门面因此持有内置 `agent/created` 监听器与 Timeline 所需的依赖（`tools`、`systemPrompt`、`llm`、`sessionProjections`、`sessionData`、`agents`、`sessions`）；插件根 `inject` 声明 `agentLoop` 以保证首个门面创建前该服务已就绪。

判据是：本地必须有一份答案才能渲染的问题由门面回答；答案只在远端才有意义的，返回诚实的空值（`model.current`）或把调用转给镜像服务（`send`、`steer`、`cancel`）。不制作本地猜测的答案。

### 门面与本地原生会话的守卫

注册表需要门面是真正的 `RemoteMirrorAgent` 或草稿期的 `LazyRemoteMirrorAgent`。`RemoteMirrorService.start()` 的 `agent/created` 监听器在一条已镜像会话或待物化草稿被装上一个其他类型的 Agent 时抛 `Remote mirror is reconnecting; wait for the remote host before reopening this session.`，拒绝那次 resume；它防止重连窗口里把原生本地 Agent 装进镜像会话并用本地模型执行。

对称的 `agent/pre-step` 根监听器对两个门面直接 `next()`，不走提升逻辑；否则镜像会话每一步都会按 cwd 命中自己的锚点并试图提升一个已是镜像的会话。非门面的原生初稿被处理为提升候选，见 §4。

### 门面不绑预设

门面由 `createScope(ctx, this)` 创建，不加入任何 `agentPresets` 世代，因此 Web 表面按预设挂载的 `command-goal`、`command-compact`、`plan-mode`、`skill-filesystem` 不在它的作用域链里。斜杠菜单必须向远端要目录，见 [session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)。

## 4. 会话的四种入口

| 入口 | 路径 |
|---|---|
| 工作区行 `+` 或镜像工作区的全局新建 | `client/routing.ts` → `host/session/blank` → `startBlankSession`（`packages/local-plugin/src/mirror/service.ts`）→ 本地草稿 + `LazyRemoteMirrorAgent` |
| 新建工作区对话框 | `client/workspace-add.ts` → 建工作区 → 本地镜像就位 → `host/session/blank` |
| 远端已有会话 | `sync()` 发现 → `#ensureMirror` → 远端快照 seed 新本地会话 |
| 原生新会话的 cwd 落入镜像锚点 | `agent/pre-step` → `#promoteNativeDraft` 提升成远端会话，随后把原生草稿归档 |

前两种是**本地先、首次提示才创建远端会话**。`startBlankSession` 若同一主机、同一本地工作区已有未物化且 preset 相符的草稿就复用它，否则经 `singleFlight` 创建本地会话、登记 `LazyRemoteMirrorAgent` 并把 `PendingBlankSession` 放入 `#pendingBlanks`。`LazyRemoteMirrorAgent.#ensure` 把首次 `send`/`followup`/`steer` 合并到同一次 `materializeBlank`，由 `#materializeBlankOnce` 调远端 `POST /sessions`。新建是瞬时的；代价是草稿期要维持本地分支：`/` 菜单、归档、fork 在无远端对象时各有不同行为（§8 与下表），标题与其余 DSH 原生入口保持本地规则。

第三种是**远端先、再补本地投影**：没有本地用户输入，seed 全来自远端快照。

第四种处理用户已在原生会话中打字的竞态：会话新建在本地工作区，后续其 cwd 落入镜像锚点，既不能直接拒绝，也不能让这些提示在错误机器上执行。`agent/pre-step` 仅对非门面、无 `parentSession` 的初稿第一回合第一步（或已在 `#promotions` 的重试）且含用户提示时介入；`#mirroredWorkspaceFor` 确认锚点归属后才提升，其他情况 `next()`。

**带原生 Forge UI 的客户端打开镜像草稿的会话页时也会触发物化。** 本地原生 Forge 在草稿页挂载即订阅 `forgePanel.follow`，而镜像会话的 Forge 面板整面板委托给远端原生控制器。适配器在发出任何 Session 作用域的 Forge 调用前，先经 `RemoteMirrorService.remoteSessionForForgePanel`（`packages/local-plugin/src/mirror/service.ts`）进入同一个 `materializeBlank` 单飞：面板 `follow`、用户立即发送的首条提示、其他 Forge 调用与 `requestWorktree` 都加入同一个 pending 的物化承诺，最多创建一个远端 Session；本地 id 保持不变，物化完成后 `mirrorFor(localId)` 指向新的远端 id，后续调用重新读映射而不缓存旧 id。只有当前连接能提供 Forge 时才启动物化——`autoProvision` 生效值要求本次连接的 ensure 结果为 `ready`；否则要求健康能力 `forge.panel` 已广告且调用可用。缺能力、ensure 未就绪或未连接时抛 `waypoint/forge-unavailable`（`details.reason` 为 `capability-missing` / `ensure-not-ready` / `not-connected`），不创建远端 Session，也不把调用交给本地占位锚点。物化失败保留原文原因（`materialize-failed`），不写本地 `plugin:client-ui-forge` 或 `plugin:worktree` 记录；已创建但本地挂载失败的远端空 Session 留给后续同步收养。草稿被归档时走 `pending.abandoned` 放弃路径，不清理远端 worktree。**未发送提示的约束不适用于打开带 Forge 的草稿页**：此后远端侧栏可看见这个空 Session；打开不带 Forge UI 的会话不创建远端会话。原生本地草稿（在本地工作区建好、cwd 落进锚点、等待由 `#promoteNativeDraft` 提升者）不是 `PendingBlankSession`，不因 cwd 相同而冒充镜像草稿，也不在远端物化；提升成镜像后才有新本地 id 的 Forge 委托。

### 建会话与可见性

四步都在 `#createSession` 与 `#enterSession`（`packages/local-plugin/src/mirror/service.ts`）里，草稿与 seed 共用：

1. `sessionData.create` 写头与存储句柄，可选传入整组 seed；
2. `Session.fromData(data, { mode: 'create' })` 重放表面并写入 `mode` 要求的标记；
3. `sessions.enter(session)` 把会话放进 store，返回 detach disposer；
4. `sessions.announce(session)` 派发 `session/created`。DSH 会话控制器据此发 `api-session/added`，浏览器会话列表与 `sessions.retain` 才认识这个 id；在 announce 之前任何 `append` 都报 `cannot append before session/created completes`，而列表也不知道该 id，打开会报 `sessions.retain: unknown session`。

`announce` 抛错（同步 `session/created` 监听器否决）时，`#createSession` 先 detach 再重抛，不留 entered-but-unpublished 的残留，并把 detach disposer 放进 `#sessionDetachers` 供删除影子调用。`session-announcement.test.ts` 在 DSH 会话服务与镜像服务的边界上断言草稿与 seed 都被 announce、复用草稿不重复 announce、否决时 store 无新增条目。

`#createSession` 在 `sessions.enter` 之后、`announce` 之前经 `installTitleWriteGuard` 包装 Session 的 `append`。装不上时只 detach 已创建的入口、不宣布或登记这个 Session，再抛错。正常 detach 与 `announce` 失败都先撤销包装再释放原 Session；`#sessionDetachers` 存幂等的 detach disposer，避免同一 Session 的包装被释放两次。

客户端在 `client/blank-visibility.ts` 处理两次投递造成的空窗：宿主答复 `host/session/blank` 与浏览器列表收到 `api-session/added` 是不同投递，而 `openSession` 走 `sessions.retain`，列表未发布 id 时直接抛 `unknown session`。`awaitBlankVisible` 先看列表是否已发布，否则在 `BLANK_VISIBILITY_BUDGET`（9 次、每次间隔 250 ms，共约 2 秒）内每轮先 `refresh()` 再等目标 id 出现或间隔到期；`client/api.ts` 借它决定打开成功，`routing.ts` 按创建失败（`toast.createSessionFailed`）与创建成功但打开失败（`toast.openSessionFailed`）区分文案。

### 草稿态与已实体化的镜像

| 规则 | 草稿（无远端会话） | 已实体化镜像（两端都有） |
|---|---|---|
| 提示 | 第一条提示触发 `#materializeBlankOnce` 创建远端会话，交接设置后转发；创建出远端会话后的重试按普通转发 | 直接转发 |
| 归档 | 标记 `pending.abandoned` 并删除草稿（`no-remote-session`） | 先请求远端归档，成功后删除影子（§8） |
| 重命名 | DSH 原生不提供入口；不为此创建远端、不写草稿日志、不实现插件按钮（§8） | 已有远端 id 的镜像只发远端；待物化草稿拒绝改名且不物化（§8） |
| `/` 菜单 | 按预设 + 远端根目录寻址，不创建远端会话 | 按远端会话 id 寻址 |
| 命令执行 | `remoteSessionForCommand` 先物化，因 `command/run` 要进远端日志 | 直接转发 |
| fork | `forwardFork` 回答 `undefined`，由原装实现处理；DSH 因缺完成轮次而拒绝 | 翻译边界后转发 |
| 权限、审批与模型旋钮 | 记在 `PendingBlankSession`，物化时转发一次 | 只转发，随后由远端重放更新投影；子代理的模型选择另走用户权限入口（§3） |
| Forge 面板挂载（仅带 Forge UI 的客户端） | 首个 Session 作用域 Forge 调用触发同一条 `materializeBlank` 单飞，本地 id 不变；Forge 不可用时不创建 | 整面板直接委托给所属主机的原生 `forgePanel`；工作树与清理状态由远端回答 |

判据是有没有远端对象，而不是用户见过多少条消息：`#materializeBlankOnce` 一旦创建成功，`pending.remoteSessionId` 就设定，即使随后某一步失败，该会话已实体化。

### 提升与放弃时的补偿

`#promoteNativeDraft`（`packages/local-plugin/src/mirror/service.ts`）在多个 `await` 间存活，因此把状态记在 `#promotions` 的 `PromotionState` 上并持有对象引用；每个 await 之后检查 `isAbandonedPromotion`。放弃标记来自 `agent/disposed`、归档或 `dispose`，三种时机分别处理：

- 创建远端会话的 await 期间被放弃：`#stopAbandonedPromotion` → `#archiveAbandonedPromotion` 归档刚出现的空远端会话并删除已建影子，然后抛出 `blankAbandonedError`；
- 创建成功而镜像未能挂上：协议没有删除会话路由，空远端会话留着等待后续同步收养，原生草稿保持完整，用户仍可看到输入；一次失败的提升可在重试中继续，`sentMessageIds` 避免已发送消息重复转发；
- 挂载期间被归档：同样拆掉镜像并归档远端，避免把侧栏显示不出的会话交给调用者。

失败条件显式命名：`mirrored workspace is unavailable`（目标不再成立）、`remote promotion target changed`（`hostId` 或远端工作区变更）、`remote host is not connected`、`mirrored workspace is not attached`、`remote mirror Agent is unavailable` 与 `remote agent selected preset …, expected …`（远端未采用请求的 preset）。它们都让这一次提升失败并上报。

提升先把草稿已有的模型、权限预设与审批策略交给新远端会话（`#applyDraftSelection`、`#applyDraftPermission` 用 `latestPermissionPreset` / `latestApprovalPolicy` 读原生草稿日志），再逐条以 `'queue'` 转发尚未发送的用户消息；成功后排 `#queueOpenSession` 让客户端打开新镜像，并用 `setTimeout(…, 0)` 调本地工作区 `archiveSession` 归档原生的已完成草稿。`#promotions` 只在进程内存中，重建走正常 seed。

## 5. seed 与 seedWindow 的三种取法

`#ensureMirrorOnce` 取远端快照后按如下顺序种子化历史；压缩区间补取与 `CompactionLedger` 的规则在 [session-events.md §9](session-events.md#seed-与流式的差别)：

1. `#hosts.snapshot(host.id, remote.sessionId, mirrorMaxEvents)` 取尾页；`#deepenSeedWindow` 在 `truncated` 且条数不足预算时用 `session.event-page` 向后翻页到配置宽度，缺此能力的连接中 agent 以 `outdatedAgent('seed history read')` 明确拒绝；
2. `#mergeCompactionSpansIntoSeed` 按预算补齐当前窗口里压缩检查点、`compaction/summary` 与 `compaction/prune` 所缺的远端区间，再让 `seedWindow` 按完整轮次重新定起点；
3. `#buildSeedWindow` 过滤、丢弃无法放置的检查点与无法表示的摘要，并生成 seed 事件映射与 `seededChanges`；
4. `seedAttachments` 对过滤后窗口预热附件；然后 `#createSeeded` 用 `toSeedEvent` 转换并 `#createSession`，`#persistRecord` 设置 `lastSeq = (seedEndSeq ?? snapshot.cursor - 1) + 1`、`localSeqAtLastSeq = session.seq`，`#mountRuntime` 建立运行时，挂载后 `#prefetchTurn` 补齐 seed 带来的变更摘要。

三道过滤器目的是让本地历史可渲染，不追求完整：

- **`isInjectedContext`（`packages/local-plugin/src/mirror/events.ts`）只丢远端注入上下文，按白名单而非“来源不是用户”。** `user/message` 的 `source.kind` 在 `INJECTED_CONTEXT_SOURCES` 才丢，或结构上声明 `form` 为 `instructions` / `catalog` / `snapshot` 才丢；无 `source`、`kind: 'user'`、`kind: 'compact-checkpoint'` 和未见过来源一律保留。远端注入的指令、运行时上下文、技能目录与正文、提醒、本地没有意义的 `@` 引用会污染本地提示或让镜像卡在合成消息上；goal、tool-goal、agent-message、webhook 等自动轮次则是真正的对话与状态输入，丢失它们会破坏严格投影。检查点共享 `surfaceOp` 形状但不是注入，先认检查点再判来源。完整名单依据见 [local-state-ownership.md §3.2](local-state-ownership.md#32-过滤)。
- **`toSeedEvent`（`packages/local-plugin/src/mirror/events.ts`）把替换改成追加，只有可放置的检查点例外。** 窗口可能从替换链中间截起，照抄远端 `replace` 会指向本地不存在的节点。对 `localSpan` 非空的压缩检查点，仍放到本地交集上（`replace`）以保留压缩卡；交集为空或不自然的检查点不降级为 `append`，因为追加后的检查点不再是替换，客户端 `compactSource` 不认它，摘要会显示成普通用户气泡。判断基于过滤后的 seed 表，非原始窗口。
- **`seedableInboxEvents`（`packages/local-plugin/src/mirror/events.ts`）丢掉无法从空队列顺序折叠的 `agent/inbox/spliced`。** 截断可能切掉入队 splice 而留下出队 splice；DSH 的 `inbox` 投影把整份 seed 当作一条日志校验，`start + removedCount > 队列长度` 会拒绝整个 Session。丢弃不可放置或格式不合的 splice，按本地窗口实际能证明的队列继续折叠，后续仍合法的 splice 保留；丢弃条数记一条 warn。

快照超过 `mirrorMaxEvents`（默认 2 000）而只有尾部时，`seedWindow`（`packages/local-plugin/src/mirror/events.ts`）有三种取法：

1. **原样全取**：快照未截断、首事件 seq 是 0，或窗口里没有 `turn/start`（首条 turn 起点在索引 0 也原样）。这是没有证据表明窗口不完整的默认分支。
2. **完整轮次**：从尾部第一个 `turn/start` 开始，若其后存在 `turn/end`，取到最后一个 `turn/end`。本地开场轮次必须是完整的，才能被投影折叠。
3. **半截轮次**：从第一个 `turn/start` 一直取到尾部末尾，当第一个 `turn/start` 之后没有 `turn/end`。这是有意取舍：看得见的半截轮次胜过空镜像。

第二、三类都由尾部第一个 `turn/start` 决定；终点看它之后是否有 `turn/end`。窗口结束在一个完整轮次之后、下一条事件之前，与结束在轮次中间，是两种不同的尾部。窗口最后一条 seq 成为镜像 `lastSeq` 的基准（`seedEndSeq + 1`）；更早事件不进入本地日志，镜像不承诺看到更早历史。要显示完整历史需要单独设计按需拉取，放大 `mirrorMaxEvents` 仅扩大每次快照的读取宽度。

seed 还预热附件：`lastSeq` 越过后不会再有路径去取更早事件的字节，而 seed 是唯一看到这些引用的路径。`seedAttachments` 在本地会话存在之前用与实时路径共用的 `syncEventAttachments` 遍历过滤后窗口，按 host id 而不是按运行时取数；三条路径（实时流、快照重放、seed）共用一份“事件是否携带附件”的判定，避免图片在重建后永久空白。

seed 不产生逐事件事件。`sessionData.create` 一次交入整组事件，因此依赖 `session/event` 监听器的机制不会为窗口运行：附件由 `seedAttachments` 补，变更摘要由 `seededChanges` 与 `#prefetchTurn` 补，提问锚点必须在任何 `tool/call` 之前由 `#createSeeded` 插到最早。**seed 绕过事件流，每个依赖事件监听的副作用都要在 seed 侧显式补一次。**

`agent/inbox/spliced` 与压缩括号在保留一侧的原因不同，详见 [session-events.md §9](session-events.md#9-压缩卡片的重建)；`user/message` 的检查点与摘要也不是注入，它们正是聊天里压缩卡片渲染的来源。

## 6. 远端归档集合是唯一权威

宿主机保留已归档会话的日志，但从分组表面移除，`session.list` 不再返回它。插件不维护第二份归档状态：agent 在列表旁报告远端归档集合 `archivedSessionIds`（能力 `session.archive-list`），每趟同步读到它后直接决定影子去留。

| 远端事实 | 同步动作 | 用户看到什么 |
|---|---|---|
| 会话在 `archivedSessionIds` 里 | 不镜像；已有影子经 `#deleteShadow` 删除 | 本地行消失；没有本地“远端已归档”状态或提交前归档拒绝 |
| 会话未归档、在列表里且归属已镜像工作区 | 需要时 `#ensureMirror` 从快照 seed 新影子 | 本地出现可用会话，本地 id 是新铸的 |
| 会话从远端列表消失（删除、不再归属某个已镜像工作区，或子代理被剪） | 已有影子经 `#deleteShadow` 删除 | 本地行消失 |

远端归档之后，下一趟同步删除影子：`#deleteShadow` 停跟随、反注册门面 Agent、detach 本地 Session 与工作区会计、删除 `$DSH_HOME/sessions/*/<localId>` 下插件自有产物并删内存记录；远端的工作与历史不受影响。远端 DSH 取消归档后，会话回到列表，下一趟同步按普通 seed 新建影子，使用新的本地 id。本地没有“已归档的镜像”，也不把远端归档反向传播成 DSH 本地归档集合。连接中的 agent 缺 `archivedSessionIds` 时同步以 `outdatedAgent` 拒绝，不把不知道当没归档；断连期间已有影子保持原样，直到重连后的同步给出结论。

### 设置页怎样浏览一个工作区的全部会话并归档/取消归档

设置页顶部 **Workspaces** 卡片按主机分段。点击工作区行时面板调 `host/workspace/sessions` → 远端 `GET /api/workspaces/:workspaceId/sessions/all`（能力 `session.workspace-sessions`）。远端 `listWorkspaceSessions` 按该工作区原始 `sessionIds` 与归档集合只读返回全部会话：未归档在前、已归档在后，各自按创建时间降序，带 `archived` 标记、最新 `session/title` 与创建时间等摘要；标题从日志尾部向前按页查找，单条读失败只省略该行标题。浏览不创建影子、不改远端状态，也不参与周期对账。

正常行的 **Archive** 调 `host/session/archive` → `archiveWorkspaceSession`：先校验主机存在且已连接、`mirrorRemote` 开启、`archiveSupport` 为 `ok`，再请求远端归档；成功后若本机有影子就删除，结果 `ArchiveWorkspaceSessionResult.shadow` 为 `deleted` / `none` / `failed`，不调用本地 `workspaceRegistry.archiveSession`。已归档行的 **Unarchive** 调 `host/session/unarchive` → `unarchiveArchivedSession`：先请求远端取消归档，成功后调 `ensureRemoteSession(hostId, remoteSessionId)` 重建影子，`UnarchiveArchivedResult.rebuild` 为 `rebuilt` / `unavailable` / `failed`；远端失败拒绝且不建影子，远端成功而本地重建失败仍回报 `unarchived: true` 与非 rebuilt 的 `rebuild`。单工作区的 **Restore mirror** 是 `restoreWorkspaceMirror` 的纯本地路径，不取消远端归档。

### 通知的队列与投递

归档失败、重命名失败、fork 后镜像失败、goal 投影锁存等事件共享一套通知机制，因为它们需要同时满足三点：

- 队列在 `ClientClaimState`（`packages/local-plugin/src/mirror/client-claim.ts`）里。`queueNotice` 给条目 `NOTICE_TTL_MS`（60 秒）有效期，入队时丢弃过期条目并保留最新 `MAX_PENDING_NOTICES`（5）条，失败主机不能淹没下一次轮询；
- 投递搭 `host/session/open/claim` 心跳，无需新请求。前台页面默认每 500 ms 一次，隐藏时降到 5 秒；
- `takeNotices(localSessionId)` 只返回该会话的未过期通知并从队列移除，投递一次即消费，别的会话的通知仍留着等它自己的 claim；每条带稳定 `ui` 键，由浏览器本地化渲染。

60 秒与 5 条说明通知只在刚发生时有价值，投递一次即消失避免用户以为是新失败。

## 7. 门面为什么不报模型

`RemoteMirrorAgent.model.current()` 返回 `undefined`，这是契约里的“此 Agent 不表达本地路由”。本地提示准入会拿当前模型向 `ctx.llm` 解析，以检查图片等能力；对 `direct` 模式的宿主机，模型只存在于远端，解析抛 `LlmError NO_ADAPTER`。准入会把不认识的抛出包装成 `session/agent-busy`，若门面报告远端路由，用户就会看到文字提示正常、任何图片提示被判“agent 忙”。返回 `undefined` 时，本地消费方已有保护：准入在解析前检查 `current !== undefined`。

选择器和转发不依赖门面报告模型：

输入框选择器读 `modelDirectories`，由远端目录经 `installModelCatalogMerge`（`packages/local-plugin/src/client/model-catalog-merge.ts`）喂入；

转发读 `RemoteMirrorService.selectionFor`（`#sendPrompt` 不带 model 字段，模型由 `installSelection` / `#forwardSelection` 单独转发一次，宿主机重放 `model/selection` 后投影更新）；`forwardedSelection` 为测试与诊断保留同一答案。

这样既不加第二写者，也不让本机准入误判远端能力。

## 8. 归档、重命名与 fork

### 归档的能力门与替换入口

归档镜像必须打到远端；**侧栏没有本地取消归档可做**，因为影子从不进入 DSH 本地归档集合。DSH 的 `ArchivedSessionGate` 会拒绝已归档会话的每个 `agent/pre-step`，直到取消归档。只支持归档、不能取消归档的主机不可接受，远端会留下再也不能使用的会话。插件只向同时宣告 `session.archive` 与 `session.unarchive` 的宿主转发归档（`archiveSupport`，`packages/local-plugin/src/mirror/service.ts`）；落后任一能力时以 `mirror/unsupported`、`error.remoteArchiveUnsupported` **拒绝**，不改状态。设置页的 Archive / Unarchive 分别走 `archiveWorkspaceSession` / `unarchiveArchivedSession`（§6），同样以远端归档状态为准，再删除或重建影子。

`archiveSupport` 返回三值 `'ok' | 'not-connected' | 'unsupported'`：“主机连不上”与“agent 不会归档”需要不同的用户处理；支持的判断来自运行时的健康文档，断连会把它清空。`unsupported` 在拦截点直接拒绝；`not-connected` 继续到远端调用，在那里失败后由 `archiveRemoteFor` 以 `failed` 回应、排通知，拦截点再拒绝。

### 拦截点在哪一层

侧栏归档动作解析到 Host 的 `workspaceRegistry.archiveSession`，所以 `installRemoteSessionArchive`（`packages/local-plugin/src/remote/archive.ts`）只替换活服务实例上的 `archiveSession` 方法；浏览器侧适配器看不到这次解析。`unarchiveSession` 不替换，影子从不进入本地归档集合。`REQUIRED_WORKSPACE_REGISTRY_METHODS`（`packages/local-plugin/src/remote/patch-contract.ts`）只要求 `archiveSession`；`checkArchiveContract(registry).active` 为假时整组不安装并记录 warning，避免静默失效的替换（由 `surface-executor.ts` 按 `surface-manifest.ts` 的 `host/archive` 行调用）。

安装路径有两类，区别在谁负责契约检查：

| 路径 | 谁检查 | 用在哪 |
|---|---|---|
| `installSurfaceExecutor`（`packages/local-plugin/src/remote/surface-executor.ts`）按 `surface-manifest.ts` 的可执行行 | 统一 `checkPatchContract` 与可选 `checkStockShape`（规格声明了 `methods`/`signatures` 的行），把路由状态记成 `active` 或 `bypassed` | 文件、子进程、沙箱、终端、工作目录这些“整组存在才装”的服务 |
| 适配器自己检查 | 各 `install*` 开头调用 `checkXContract`，不通过返回空 restorer | 归档、重命名、模型选择、审批策略等单方法替换 |

两类都“不通过就不装”；`installSurfaceExecutor` 的失败另以 `bypassed` 上报给路由诊断，`operations.md` 的故障排查先查服务是否 `bypassed`。

### 归档：远端先，成功后删除影子

`archiveRemoteFor` 先请求远端 `archiveSession`；只有远端接受之后才 `#deleteShadow`。远端先保证失败时行还在、会话还能打开，不会留下“本地已经没了、远端还活着还在跑”的分叉。

侧栏没有取消归档分支：`unarchiveSession` 不由插件替换。取消归档在远端 DSH UI 或设置页的 Unarchive 完成；前者等下一趟同步新建影子，后者由 `unarchiveArchivedSession` 立即调 `ensureRemoteSession` 重建（§6）。

### 归档清理：远端原生删除与本地影子的延迟回执

有官方 Forge 套件的远端 DSH 自己在归档时运行原生 `WorktreeReclamation`：对**本 Session 创建、未被 fork 继承、干净、没有仍有引用的活动 Session** 的池内已登记工作树执行原生 `git worktree remove`（不带 force，保留分支），广播 `worktree/cleanup` 的 `scheduled` / `retained` / `removed` / `failed`。默认 `retainOnArchive = false`，所以归档镜像会删除远端干净自有工作树的目录及登记，未提交改动随之消失；脏、继承、仍被引用或设置为保留的工作树被保留或失败。waypoint 沿用原生全部条件与原生原因，不另设删除策略。

**rc.1 的 Forge 清理面收窄。** DSH 0.4.0-rc.1 的生成 `forgePanel` 描述符已移除 `worktreeCleanup` 等 worktree 生命周期方法；worktree 生命周期移到新的 Session 寻址命名空间 `worktreeUi`。本插件在 `surface-manifest.ts` 按 `WORKTREE_UI_METHODS` 把每个方法显式 `forward` 给远端原生 `worktreeUi`（`remote/worktree-ui-controller.ts`、`RemoteWorktreeUiPanels`、`packages/remote-agent/src/worktree.ts`）；本地 `worktrees` 安全网仍拒绝误路由。原生 worktree UI 在 Session 归档后会调用 `worktreeCleanup(sessionId, revision)`：本插件只在远端归档成功后于内存里记一条路由回执（`#worktreeUiArchiveReceipts`），让已被删除影子的 cleanup 仍能转发到原远端 Session；宿主断开即清空，不保存 worktree 清单或阶段。归档回执与草稿规则见 [protocol.md](protocol.md) 与 [local-state-ownership.md](local-state-ownership.md)。投影 `sessionWorktree` 在 rc.1 取代了 `forgeWorktree` 的名称。

### 归档失败的通知与拒绝

侧栏只对 `workspace/session-active` 一类运行中的拒绝渲染确认框，其余写入 console，用户看不到原因。因此 `archiveRemoteFor` 在远端失败时排一条 `remoteArchiveFailed` 通知，经下一个 claim 心跳带 `ui` 键显示为 toast。通知只存内存、投递一次、有上限，一串失败不会堆成多个 toast。拦截点 `installRemoteSessionArchive` 随后以 `LocalError('agent/error', …, ui: error.remoteArchiveFailed)` 拒绝，并保持影子原样可见、可重试。

### “没有远端对象”不是“远端失败”

`RemoteArchiveOutcome`（`packages/local-plugin/src/mirror/contracts.ts`）是四值：

- `archived`：远端已归档，`#deleteShadow` 已删除影子，带 `remoteSessionId`；
- `no-remote-session`：草稿没有远端会话，标 `pending.abandoned` 后删除本地影子，不转发远端调用也不报失败；
- `not-mirrored`：这个 id 不属于镜像，拦截点已交给原装 `archiveSession`；
- `failed`：远端存在但归档失败（包括断连时远调用的失败），影子保留不写任何状态，排好通知，拦截点以 `error.remoteArchiveFailed` 拒绝。

### 删除影子之后由同步重建

镜像会话不带插件持有的持久化日志：`#ensureMirrorOnce` 从快照在内存种出它，只有 `dsh-agent-loop` 打开持久化句柄，所以 `#createSession` 不写 DSH 日后能 resume 的东西（`#sessions.flush` 只派发给监听者；JSONL 后端只为它自己打开的会话持句柄，`#removeShadowArtifacts` 清理 DSH 可能为它写下的 header 目录）。门面 Agent 是 `agents.get` 对镜像的唯一答案，`#deleteShadow` 会反注册并在 detach disposer 上移除本地 Session。影子因归档成功、远端归档或删除、Restore mirror、退出而删除后，本地没有可重挂的影子；下一次同步为仍活跃的远端会话用新本地 id 从快照新建影子。没有单独重挂入口，也没有跨重启的本地归档集合。

### 插件自己的清理不走工作区归档

移除工作区、剪子代理镜像、测试隐藏、Restore mirror、远端归档或删除与进程退出时，插件一律直接 `#deleteShadow`，不通过 `workspaceRegistry.archiveSession`，不写 DSH 本地归档集合。`#deleteShadow` 先递归删除父记录指向的子影子，再清本会话；`#ensureMirrorOnce` 复用前还会核对 record 的角色与本地 header 的 `origin`/`parentSession` 是否一致，错配时先删除旧影子再新建。没有“本地-only 归档”标记：用户归档入口只服务已实体化镜像，且只在远端成功后删除影子；原生本地会话仍走 DSH 自己的归档语义。

### 启动被取消或镜像失败时的补偿

转发 start 后这一侧若取消（`AbortSignal` 已触发）或 `ensureRemoteSession` 返回空/抛错而无法建立子镜像，对已在主机上创建的子会话一律调专用的 `disposeRemoteSubagent`（能力 `subagent.control`，不是会话取消）；先清理该子会话已记录的本地影子（若有），再抛 `AbortError`（取消）或带 `cleanup` 的 `mirror/unsupported`（镜像失败；抛错时原错误在 `cause`）。dispose 失败不隐藏：warn 日志与 `cleanup: 'failed'` 让调用方知道子会话可能仍在主机上运行。

### 一个顺序陷阱

工作区可以被移除、又在移除清理的影子循环完成之前被加回来。`#retireWorkspace` 把在途工作发布到 `#retirements`（以 `hostId` 与 `anchor` 为键）；`#restoreWorkspaceBinding` 在重建绑定前 await 这条记录，恢复不会与在途清理交错而删掉新影子或写回墓碑。

### 被远端归档的镜像为什么不会自己回来

`#syncHost` 每趟读一次远端目录与旁边的 `archivedSessionIds`：归档集合里的会话直接跳过，已有顶层影子若对应会话已归档或不在活动顶层集合里就 `#deleteShadow`。取消归档后远端 id 回到普通列表，下一趟同步 seed 新本地影子；不需要也不存在本地“恢复归档”动作。`#mirrorOne` 为每个会话包一层失败边界，一次坏快照只跳过那个会话并进 `failed` 列表，目录其余部分照常镜像，趟末记一条带前五项的 warn。

### 重命名：只写远端，读回重放

`sessionController.rename` 原装直接执行会把 `session/title` 追加到本地日志副本，而远端 UI 与重建后的投影以远端日志为准。`installRemoteSessionRename`（`remote/rename.ts`）替换活实例上的 `sessionController.rename`，与归档、[files-and-terminals.md](files-and-terminals.md#2-原生文件面板为什么一层拦截就够) 的文件适配使用同一层实例替换，因为浏览器适配器看不到这次解析。

已物化镜像的标题由远端先接受，失败两侧都不写：旧标题仍在两侧，用户看到一次拒绝并可重试。

- 普通本地会话和镜像工作区里的原生草稿由原装方法处理；原生命令路径不会为空白草稿改名，也不触发镜像的远端创建。
- 已物化镜像先 `assertForwardableTitle`：调用 `@deepseek-ai/dsh-session-title` 的 `normalizeSessionTitle(title, Number.MAX_SAFE_INTEGER)` 只判断是否为空；空或纯控制字符时以 `session/title-invalid` 在本机抛出，空标题不花远端往返。接受的标题原样交给 `renameRemoteFor`，规范化与宿主 `maxTitleBytes` 截断留给宿主机；该包是 `rename.ts` 的运行时依赖。
- `renameRemoteFor` 先要求连接，再检查 `session.rename` 能力；缺能力以 `outdatedAgent('session rename')` 拒绝（`mirror/unsupported`、`error.agentOutdated`，提示重装），断连为 `host/not-connected`。两者分开，因为让用户重装一台只是掉线的机器是错误指引。随后 `#hosts.renameSession` 是唯一远端写入，返回已接受标题与本地日志当前 head 的 `seq` 作为乐观显示提示；不写本地事件。成功后的远端 `session/title` 重放更新投影。浏览器把 `rename` 拒绝作为原始 `error.message` 渲染；本机抛出的 `LocalError` 经 Host Gateway 到达时可能为 `gateway/internal` 加原始消息，而 `error.agentOutdated` 等 `ui` 键供本插件自己的通知表面使用。
- **插件空白草稿不提供改名。** DSH 空白行没有 Rename 入口，插件不新增按钮或对话框。对 `PendingBlankSession` 直接调用 `renameRemoteFor` 会以「不是远端镜像」拒绝；即使创建已在途、`remoteSessionId` 已出现，pending 草稿仍拒绝，不写草稿日志、不创建远端、不排队或等待标题。首条提示仍走既有的物化单飞。
- **原生空白草稿遵循 DSH。** `remote/rename.ts` 对未映射的本地会话交还原装 `sessionController.rename`，没有原生草稿的远端改名分支。原生草稿只由首条提示触发 `#promoteNativeDraft`：创建并挂载镜像，交接模型选择、权限预设与审批策略，再转发提示并归档原草稿。创建前仍检查连接和 `session.create`，需要交接的设置缺失能力也先拒绝；`session.rename` 不是发送首条提示的条件。
- **标题写入边界。** 本机 `installRemoteTitleServiceGuard`（`remote/title-service-guard.ts`）在 `sessionTitle` 的十个入口对镜像和镜像工作区的原生空白草稿早退：`rename`/`refresh` 不写，自动排程、fallback 与 provider 不启动；普通本地会话委托原方法。其契约检查不通过时报告 inactive，不安装本地标题服务适配器，镜像仍由下层 Session 边界保护。每个镜像 `Session` 在 `#createSession` 的 `enter` 后、`announce` 前由 `installTitleWriteGuard` 包装 `append`，非重放的 `session/title` 与 `session/title-llm-request`（单条或批量）在写入前抛错；包装装不上时不宣布、不挂载该镜像。远端重放经 `appendRemoteEvent` 的 `withRemoteTitleReplay` 取得一次性授权：授权绑定具体 `Session` 对象，不读事件载荷，保留用户、provider、fallback 原来源。

### fork：宿主机切自己的分支

fork 不是复制一份日志。DSH `session/fork`（`@deepseek-ai/dsh-api-session-controller`）读源会话前缀、用合成的 `forked` 轮次与步骤结尾封闭切口、在拥有日志的宿主机上组合源会话预设与工作区，创建子会话并只返回子 id。原装实现若在镜像上执行，会从本地重放切出 `buildForkSeed(source.events, boundary)`，得到一个有本地 seq、无远端对象、无远端预设且 cwd 是本机锚点的空子会话。

所以 `installMirroredSessionFork`（`remote/namespaces.ts`）替换活 `sessionController.fork` 并调 `forwardFork`（`packages/local-plugin/src/mirror/service.ts`）→ `POST /sessions/:id/fork`；分类表中 `session/fork` 为 `forward`（[session-adapters.md](session-adapters.md)）。

**回复的是本地 id。** 远端答回远端子会话 id 后，`forwardFork` 调 `ensureRemoteSession(hostId, childId)` 新建并挂载子镜像，返回本地 id。若子会话无法镜像（例如本机隐藏或已移除该工作区，或子镜像无法创建），已发生的远端 fork 不能报成没发生：`forwardFork` 抛 `LocalError('mirror/unsupported', …, ui: error.mirrorForkFailed)`，消息点名远端分支 id 与远端 DSH Web UI 仍可用，绝不编造本地 id。

### 边界翻译只有三种结果

三个入口里，侧栏行菜单的 fork（`ForkSessionInjected`、`menu.fork`）与 `session.fork` 快捷键按宿主自己的“最近完成轮次”切；聊天轮次页脚的“从此处分支”会带一个本地 `turn/end` 的 seq。那个 seq 属于投影编号，宿主机切的是它自己的日志：镜像会过滤远端事件（`request/header` 换成本地锚点、注入上下文丢弃）、追加本地事件（提问锚点，以及草稿复用日志中的 `local-only` 标记），两套编号不是常量偏移。

`#remoteBoundaryFor`（`packages/local-plugin/src/mirror/service.ts`）查运行时的 `remoteToLocalSeq`，有 `replayWindow` 时只考虑窗口内条目。答案：

- **`none`**：请求没有 `atSeq`，原样不传，让宿主机应用它自己的“最近完成轮次”规则。
- **`seq`，精确**：请求的本地 seq 有映射时取**最大**远端 seq，覆盖落在同一点的所有远端事件；切到最大处才会包含用户看到的一切。
- **`seq`，最近可见**：该点在本地独有（例如提问锚点或合成的压缩结束）时取映射位置不高于请求点的**最大**远端 seq，即这份投影最后展示过的远端事件。宿主机支持用合成的 `forked` 结尾封闭落在未闭合轮次内部的边界，这是它的契约，不是近似。
- **`refused`**：没有挂载的运行（运行时不存在或 `stopped`），或请求点及其下方没有窗口内映射，或窗口外请求无证明。错误为 `mirror/unsupported`（`error.mirrorUnsupported`），转发另一个编号空间的数字可能切在无关事件上或以误导的“event N does not exist”失败，所以不转发。

**草稿委托给原装实现。** 草稿镜像没有远端会话，日志属于本机（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)），所以 `forwardFork` 对非镜像或 `remoteSessionId === ''` 返回 `undefined`，原装控制器处理。DSH 会因缺少完成轮次拒绝一个空草稿的 fork，这与空本地会话相同；关键是它不会为了一个会被拒的 fork 先创建远端会话。这是有意保留的限制。

**缺 `session.fork` 的 agent 直接拒绝。** `forwardFork` 用 `outdatedAgent('fork')`（`mirror/unsupported`、`error.agentOutdated`）要求重装，不委托原装，因为委托会产生一个只能空跑的子会话。被宿主拒绝的切口经 `forkRefusalFor`（`packages/local-plugin/src/mirror/refusals.ts`）重构为带 `isDSHRemoteError` 的 RemoteError 并以原码重抛：`session/migration-required` 让侧栏提示先打开源会话完成迁移，带源会话动作；`session/fork-unavailable` 表示缺完成轮次；`session/not-found` 让陈旧镜像报告会话不在。Host Gateway 只为带该标记的错误保留码，裸协议错误会变成 `gateway/internal` 而吞掉可操作提示。`forwardFork` 对远端 `forkSession` 抛出的失败先记 warn，再按 `forkRefusalFor(error, …) ?? error` 抛出；聊天页脚自己的失败路径保持静默，本地日志记宿主与原因。

### 这三个动作的验证层次

归档、重命名、fork 遵守同一条规则：能转发就转发，不能就让这次操作失败并说明原因。验证按能证明事实的最高层区分：

| 动作 | 服务与单元层 | 无页面真主机 e2e | 真主机 + 真浏览器 |
|---|---|---|---|
| 归档 | `packages/local-plugin/test/node/session-archive.test.ts`：远端先归档后删除影子、失败保留并通知、草稿只本地删除、能力门、远端归档/取消归档对同步的影响 | — | 验收场景 `session-archive`、`session-archive-refused`、`session-unarchive`、`session-create`；清单以 `scripts/acceptance/scenarios/` 为准 |
| 重命名 | `test/node/remote-rename.test.ts`（已物化镜像远端先顺序、拒绝、能力、空标题与重建，以及 pending 草稿拒绝且不创建/不写）；`test/node/title-service-real.test.ts`（真实标题服务入口早退与写入保护）；`test/node/mirror-forge-drafts.test.ts`（Forge 与首条提示的共享物化） | — | `session-row-rename`（已物化镜像的行菜单改名到达远端日志） |
| fork | `test/node/remote-refusals.test.ts`：默认边界、本地边界翻译、不可镜像分支、缺能力拒绝、两个拒绝码过线；`mirror-subagent-start.test.ts` 等相关转发路径 | `packages/local-plugin/test-e2e/session-fork.e2e.ts`：默认边界、显式 `atSeq`、`session/fork-unavailable` 过线；V3 源会话的 `session/migration-required` 经服务层与原始线路过线（无页面路径不依赖模型，可用 `pnpm test:e2e:fork -- <ssh-target>` 单跑） | `session-fork`：`Ctrl+Shift+F` 后远端新增且仅新增一个子会话，侧栏新增并显示对应的镜像行（`ui.sessionRows` + `mirror.lookup`） |

fork 是三者中唯一有无页面真主机层的：本地切点与错误码翻译在单测，实际管道与远端新增子会话在 e2e，用户按键后的结果在验收；其中旧格式源会话的 `session/migration-required` 只在无页面真主机层证明，因为镜像读取旧格式会话可能先迁移它，浏览器侧无法稳定保持未迁移状态。归档与重命名的实际写入是一次请求，因此直接由服务层与真浏览器验收覆盖。**空白行的界面与重命名边界。** DSH 原生不提供空白草稿的 Rename 入口，插件也不覆盖这个限制：没有注入按钮、对话框或标题替换，`blank`、历史、搜索与复用语义保持 DSH 原生。已物化镜像的原生行菜单走远端先改名；插件空白草稿的直接改名请求只拒绝而不物化。

## 9. 相关页

- 上行事件流、空洞五态、只属挂载运行时的序号映射与压缩卡片重建：[session-events.md](session-events.md#5-上行事件流与序号映射)
- Remote 命名空间分类、下行提示、审批桥与提问桥、斜杠菜单：[session-adapters.md](session-adapters.md)
- 协议权威（端点、信封、错误表）：[protocol.md](protocol.md)
- 锚点与工作区三态（镜像会话的 `cwd` 从哪来）：[workspaces.md](workspaces.md)
- 改某处行为先看哪里：[architecture.md](architecture.md#6-想改某处行为看哪里)
