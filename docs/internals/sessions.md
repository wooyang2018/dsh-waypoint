# 镜像会话

这页写给要改镜像会话代码的人：一个跑在远端主机上的会话，为什么在本地表现得像一个普通会话，门面 Agent 替它回答了哪些问题，以及归档、重命名、fork 为什么都先落在远端（归档成功后本地影子被删除，重命名只写远端，fork 转发并镜像返回的子会话）。镜像标题为什么只认远端日志、两层本地标题写边界与当前空白镜像行的展示见[镜像会话标题的单一远端权威](../specs/2026-12-27-shadow-session-title-authority.md)。

## 本页导航

这页讲一个远端会话怎么在本地「看起来像个普通会话」。按你要做的事跳：

| 你要做什么 | 从这节开始 |
|---|---|
| 先搞清楚镜像会话到底由什么拼成 | [§2](#2-镜像会话由三样东西拼起来)——三样东西、一条记录里存了什么 |
| 理解门面 Agent 为什么这样实现 | [§3](#3-门面-agentremotemirroragent)——收件箱、方法清单、守卫、预设 |
| 会话从哪来（入口与草稿态） | [§4](#4-会话的四种入口) |
| 重建时重放多少历史 | [§5](#5-seed-与-seedwindow-的三种取法) |
| 远端归档集合为什么是唯一权威 | [§6](#6-远端归档集合是唯一权威) |
| 为什么模型菜单不是门面答的 | [§7](#7-门面为什么不报模型) |
| 改归档 / 重命名 / fork | [§8](#8-归档重命名与-fork)——三个动作各自由哪一层证明 |

## 1. 这页回答什么问题

本地侧的一切都建立在同一个约定上：**没有第二个 UI，也没有第二个 agent loop**。远端 DSH 仍然是执行的唯一所有者，本地会话只是它已提交事件日志的一份持久投影。好处很直接：侧栏、会话组装器、输入框、工具卡片、停止按钮全部复用既有代码路径。代价落在同一处——镜像必须自己维护"远端 seq ↔ 本地 seq"的映射，任何桥不过去的空洞都会让镜像停下。

本页只讲会话这一层的形状与生命周期：一个本地会话是怎么来的，它的 Agent 是什么，seed 窗口怎么截，以及归档、重命名、fork 为什么都不是"改一个本地字段"。上行事件流、游标推进、空洞记录、压缩卡片的重建在 [session-events.md](session-events.md#5-上行事件流与序号映射)；Remote 命名空间的分类与适配在 [session-adapters.md](session-adapters.md)。

一句话概括写作动机：**这三件事看起来都像本地状态，实际上都是远端日志的事实**。把这个区别搞错的代码不会报错，它会安静地把用户的意图写进一份下次重建就消失的副本里。

## 2. 镜像会话由三样东西拼起来

一段对话要能在本地 UI 里活着，需要三个互不重叠的东西：

| 组成 | 谁提供 | 作用 |
|---|---|---|
| 本地 `Session` 对象 | `#createSession`（`packages/local-plugin/src/mirror/service.ts`）：`sessionData.create` → `Session.fromData` → `sessions.enter` → `sessions.announce` | 侧栏一行、可打开、可检索；历史来自 seed |
| 门面 Agent | `RemoteMirrorAgent`（`packages/local-plugin/src/mirror/agents.ts`） | 会话控制器、输入框、状态栏调用的每一个 Agent 方法 |
| 跟随循环 | `RemoteMirrorService`（`packages/local-plugin/src/mirror/service.ts`） | 轮询快照、跟随事件流、把远端事件写进本地日志 |

三者由 `#mountRuntime` 装配（`packages/local-plugin/src/mirror/service.ts`），由 `#stopRuntime` 或 `#deleteShadow` 拆掉。归档成功后影子被直接删除，本地不保留归档状态；恢复是在下一趟同步里从远端快照新建影子（见 §8）。

### 一条会话记录里存了什么

装配用的是一条**记录**（`MirrorRecord`，`packages/local-plugin/src/mirror/types.ts`），它只活在内存里：随本地影子一起建立，随影子删除或进程退出消失，下次启动在同步时从远端快照重新建立。

| 字段 | 作用 | 谁读它 |
|---|---|---|
| `hostId`、`remoteSessionId`、`localSessionId`、`anchor` | 身份与本地落点（锚点是一个空目录，见 [workspaces.md](workspaces.md)） | 每次挂载、每次归档路由 |
| `parentSessionId` | 仅子代理镜像：父会话的本机 id | 剪枝、删除子代 |
| `lastSeq` | 重放地板——下一页从哪里开始（只活在内存） | 跟随循环、`#poll`、`#reconcileMapping` |
| `localSeqAtLastSeq` | `lastSeq` 上次推进时本地日志多长（只活在内存） | `#transcriptBeyondRecord`（记录落后那一态） |
| `updatedAt` | 记录时间戳 | 诊断 |

远端 seq → 本地 seq 的映射与已验证窗口不属于这条记录，而是运行时的 `MirrorRuntime.replay`（`ReplayState`，`packages/local-plugin/src/mirror/replay/state.ts`）里的字段；它们同样只在内存，见 [session-events.md](session-events.md#6-序号映射表只属挂载运行时)。

`mirrors.json`（当前 `MIRROR_VERSION` 为 3）只保存 `version`、`workspaces`（工作区绑定 `WorkspaceRecord`）与 `testHidden`。会话记录、会话映射、`lastSeq` 与重放表都不进这个文件，也没有边车文件：进程重启、影子被删除或 Restore mirror 之后，下一趟同步会从远端快照重新 seed 一个新本地 id 与新记录。这里也没有远端归档标志：远端归档集合在每趟同步时读取，并立即决定不创建或删除影子。

**上面这张表只是本地状态的一部分。** 影子会话在这台机器上还留着更多东西——日志、磁盘、内存、以及**有意只属于本机**的那一类——而「哪些该随远端重建、哪些不该」是一条会反复被问到的判据（它和「这个值为什么和远端不一样」是同一个问题）。完整的盘点、两条公理、六类冲突来源，以及新增状态时该问什么，在 [local-state-ownership.md](local-state-ownership.md)；**给镜像加任何本地状态之前读那一页**，因为加错一个字段不会报错，只会在某次重建之后安静地消失。

门面的注册点同样值得记住：`ctx.agents.enter(agent)`（`packages/local-plugin/src/mirror/service.ts`）把它登记进本机 Agent 注册表，于是会话控制器、侧栏、输入框都把它当普通 Agent 用。这条注册有个容易忽略的后果——**本机每一个以 `Agent` 为接收者的 Remote 服务都会接受它**：`agents.get(id) === agent` 为真，各家服务自己的 `assertLive` 式守卫因此通过，服务随后为一段跑在别处的对话读写**这台机器**的状态。这条推论引出的三分类与拦截在 [session-adapters.md](session-adapters.md#2-门面注册进-agents-之后的三种结局)。

## 3. 门面 Agent——RemoteMirrorAgent

门面只实现 UI 真正会调用的方法，不多做一个。

| 方法 | 行为 |
|---|---|
| `status` | 跟随镜像的 `running` 标志（由远端 `turn/start` / `turn/end` 驱动），只回答 `running` 或 `idle` |
| `cancel()` | 发 `POST /sessions/:id/cancel`，只把待定条目标记为已取消并丢弃；**不写事件、不改 running**——轮次是远端的，它自己的 `turn/end` 经重放回来才是结束。队列**不动**，因为远端自己的 cancel 保留收件箱。只有远端**接受**才算数，一次失败的取消保持 UI 处于 running，让 Stop 还能再按一次 |
| `whenIdle()` | 等 `running` 变 false，用运行时自己的 waiter 列表 |
| `send` / `followup` | 一律以 `mode: 'queue'` 转发；正在运行时由远端的 `followup` 入队，空闲时由远端立刻起一个轮次。本地不排队 |
| 提示的身份 | 消息带着的 `source.rpcId` 原样转发给宿主机（`session.prompt-identity`），于是它写下的那条持久消息带着**客户端自己铸的那个 id** 回来——客户端靠它结算回声气泡、回收绑定的那次上传。本地不追加任何节点 |
| `steer` | 立即以 `mode: 'steer'` 发送，不排队 |
| `sessionController.updateQueue` | 编辑、删除、或把待发条目改成 steer，**转发**到宿主机自己的 `sessionController.updateQueue`（`PendingQueueBridge`，`packages/local-plugin/src/mirror/pending-queue.ts`）；成功后重读 pending，刷新经过 `PollGate`。条目 id 是远端铸的，所以远端能找到它 |
| `inbox` | 队列是远端 Agent 的收件箱。本地读两处：宿主机自己的 pending 应答（支持 `session.snapshot-pending` 时随每轮 `GET /sessions/:id?includePending=1` 的 snapshot 合并返回；否则在轮询车道内顺序读 `GET /sessions/:id/pending`），回落到会话 `inbox` 投影对重放出来的 `agent/inbox/spliced` 的折叠 |
| `model.current()` | 故意返回 `undefined`（见 §7） |
| `model.select()` | 转给 `installSelection`：已物化的镜像只**转发**给主机，草稿记在 `PendingBlankSession.selection` 上而不写日志（见 [session-adapters.md](session-adapters.md#模型选择只有一条写路径)） |

`inject()` 是空实现：远端上下文注入还不属于镜像协议的一部分。

`cancel()` 的"接受才算数"不是吹毛求疵：DSH 的契约里，一个已经结束的轮次本来就没有 cancel 可做，把它当成成功会让下一次 Stop 落在一个不存在的目标上。而 `send` 与 `followup` 都只是"把消息交给远端的收件箱"，`steer` 却是"插进正在跑的那个轮次"——两者在远端是两个不同的 `mode`，所以门面不能把它们揉成一个"发消息"。

`whenIdle()` 用的是运行时自己的 `waiters` 数组，而不是一次轮询：多个地方会把 `running` 置假（`turn/end` 的追加、冷轮询的背板、一次成功的取消、拆卸运行时），但它们**都经过同一个 `#setRunning`**，唤醒只发生在那里。用一个信号列表而不是等待循环，是为了让"轮次结束"这件事只有一个唤醒点——多个唤醒点迟早会有一个漏掉，而漏掉的症状是"输入框一直显示正在运行"。

### 收件箱：远端唯一的队列

队列归远端的 Agent 所有，镜像不写它。这条判据要成立，前提是「队列属于谁」回答正确：一旦队列归本插件所有，一整套自洽的理由（活过重挂载、不撒谎、两处读者一致）就会把本地队列论证成设计，而它们全部建立在那个错误前提上。

这个前提是错的，而且错得很隐蔽：`updateQueue` 当时对"为什么不转发"的回答是"远端没有这条 item 可找"。这句话是循环论证——远端没有，是因为 id 是本机铸的；id 是本机铸的，是因为队列在本机。任何一条断开，整条就塌。

现在的形状只有一句：**队列是远端 Agent 的收件箱，本地只读。**

| 操作 | 实际发生什么 |
|---|---|
| 读 `nextTurn` | 先读 `runtime.pending.queue`（宿主机最近一次合并或受门控刷新的 pending 应答，只有当前 `pendingReadGeneration` 的读取可覆盖它），没有再读 `inbox` 投影对重放 splice 的折叠 |
| 入队 | `prompt(…, 'queue')` 转发；宿主机自己的 `followup` 决定是排队还是立刻起轮次 |
| 编辑 / 删除 / 改成 steer | `PendingQueueBridge.mutate` 转发到宿主机的 `updateQueue`；本地只做两项前置校验（只收文本块、不接受未定义的动作种类） |
| 刷新 | 每轮 poll（合并在 snapshot 或旧 agent 同车道顺序读）、挂载、每次变更后、实时流 `turn/end` 后；都经过 `PollGate`。快照重放中的 `turn/end` 与冷会话结算不额外读取 |

`createMirrorInbox`（`packages/local-plugin/src/mirror/inbox.ts`）因此退化成一个**只读视图**：所有 mutator 都答 `false` / 空数组，`clear()` 是空操作。它们存在只是因为 DSH 的 `Agent` 契约要求这几个方法，而每一个都必须拒绝——写下去就是伪造一份远端没收到过的队列。`clear()` 尤其重要：DSH 的 `agent.cancel` 会清空收件箱，而远端自己的 cancel 保留它，本地照做就会删掉"用户已经写好但还没发"的唯一可见副本。

`agent/inbox/spliced` 与 `compaction/start` 都在重放一侧，理由不同：前者是队列的持久历史，按精确 splice 折叠天然幂等；后者是压缩事务的括号，重放只为让客户端的轨迹与统计折叠能渲染（见 [session-events.md](session-events.md)）。

代价要如实写下来，因为它就是这条设计的账单：

- **断连时看到的是上一次重放的队列**，没有就是空。它在联网时也成立，只是迟一个 poll。
- **入队多一次往返**。`#sendPrompt` 会等 `promptSession` 回来才继续，而队列的可见性靠随后受门控的 pending 刷新，所以感知延迟是一次 RTT，不是 `mirrorPollMs`。空闲状态下远端 Web UI 的队列或 plan 变化在下一轮 poll 可见：SSE 健康时默认对账间隔约 6 秒，否则约 1.5 秒（见[SSE 健康时轮询降为对账频率](../specs/2026-12-26-mirror-stream-poll-reconcile.md)）。
- **远端 Web UI 与本机的队列是同一份数据**，所以在远端改一条、本机一个 poll 内跟着变；反过来也一样。只有一台客户端时，两份队列也永远同步。
- **连接中的 agent 没有 `session.pending` / `session.queue`**：读在能力缺失时明确拒绝并提示重装 agent；缺少 `session.snapshot-pending` 的旧 agent 仍走同车道顺序回退。合并读取失败或响应缺 `pending` 时只记 debug、保留上一份值，不把 poll 判失败；断连时仍回落到重放投影，写直接拒绝并指名"queue edit"，而不是悄悄改一份本地副本。

### 队列上的两条陷阱

两条都长得像"优化"，但都会静默吞掉用户的操作。

**第一条：被替换的方法必须以未绑定形式捕获。** Gateway 在**每次调用**的视图上调用 Remote 方法（`receiverContext.extend({ invocation })`），因此在安装时 `controller.updateQueue.bind(controller)` 冻结下来的委托会丢掉那次调用的 invocation。正确写法是调用时 `Reflect.apply(originalUpdateQueue, this, [request])`，实现在 `packages/local-plugin/src/remote/session-queue.ts` 附近。`packages/local-plugin/src/remote/terminal-controller.ts` 用的是同一套写法，那边它守的是原装 `attach` 对每个会话都能拿到本次调用的 uplink。

**第二条：前置校验必须比转发更严格。** 转发之后最容易犯的错是"远端会拒绝的，我就不用管"——恰恰相反。远端拿到的是没有类型信息的 JSON，一个 `action.kind` 拼错的请求在它的 switch 上可能落到删除分支；一个带图片块的 edit 会让宿主把图片塞进只承载文本的队列。所以本地先拒绝这两种形状，只在确认真实意图之后才过隧道。旧的第二条陷阱是"冲刷必须重读收件箱"，它随冲刷一起消失了。

### 门面为什么只实现这些方法

`MirrorAgent` 这个接口还有几个成员（`runMaintenance`、`options`、`scope`、`ctx`），它们都在构造时一次给定，门面不做转发：`scope` 由 `createScope(agentScopeContext(ctx), this)` 造，`options` 是 `#sendPrompt` 会就地更新的那个对象（所以模型选择可以在一次提示之后被丢掉而不必重建 Agent），而 `runMaintenance` 拿到一个从不触发的 `AbortController`——维护任务在远端是远端自己的事，本地给一个空信号比伪造一个可取消的句柄更诚实。

`agentScopeContext` 取的是 DSH `AgentLoop` 服务的上下文——原生 Agent 的 scope 也从这里派生。门面因此继承与原生 Agent 相同的依赖表（`tools`、`systemPrompt`、`llm`、`sessionProjections`、`sessionData`、`agents`、`sessions`），而不是本插件较窄的 `inject` 列表；插件根 `inject` 声明 `agentLoop` 以保证首个门面创建前该服务已就绪。DSH 内置监听器会在 `agent/created` 或 `tools/change` 时读取 `agent.ctx.tools`（Timeline 会对注册表里每个 Agent 调 `agent.ctx.tools.restrict`），缺了它就会抛 `cannot get property "tools" without inject` 并否决新建会话。

**只实现 UI 会调用的方法**这条原则的判据是具体的：凡是"本地侧必须有一份答案才能渲染"的，门面要答；凡是"答案只在远端才有意义"的，门面要么返回一个诚实的空值（`model.current()`），要么把调用转给镜像服务（`send`/`steer`/`cancel`）。前者对应 `undefined`，后者对应 `#sendPrompt`。没有第三种情况——第三种会是"本地猜一个答案"，而那种答案在本页里反复出现为 bug 的来源。

### 门面与本地原生会话的守卫

门面之所以必须是一个**真的** Agent 实例，而不只是一个被注册的 id，是因为注册表里有一条守卫要检查类型（`packages/local-plugin/src/mirror/service.ts`）：当一条已经镜像的会话（或一个待实体化的草稿）被重新打开、而注册进来的 Agent 既不是 `RemoteMirrorAgent` 也不是 `LazyRemoteMirrorAgent` 时，`agent/created` 处理器直接抛错并拒绝这次 resume。

这条守卫解决的是一个具体的竞态：远端重连期间，DSH 可能先把一个**原生** Agent 装到那条会话上，而那个 Agent 会试图用本地模型跑这段对话。守卫把它变成一次明确的"等远端连上再打开"，而不是一次看起来正常的本地执行。反过来，`agent/pre-step` 里那条对称的检查让门面自己的会话直接 `next()`，不进入提升逻辑——否则一个镜像会话的每一步都会去问"这个 cwd 是不是落在某个镜像锚点下"，而答案永远是"是"，于是提升会试图提升一个已经是镜像的会话。

两条守卫合起来的意思是：**这个进程里只可能有一个 Agent 回答一条镜像会话**，而它是哪个由注册表决定，不由时序决定。

### 门面不绑预设

门面**不携带任何预设绑定**：它由 `createScope(ctx, this)` 创建，从不加入某个 `agentPresets` 世代。于是 Web 表面按 Agent 挂载的一切——`command-goal`、`command-compact`、`plan-mode`、`skill-filesystem`——都注册进了这个 Agent 的作用域链够不到的分层。这不是疏忽而是一个必须被填补的缝隙：斜杠菜单因此只能向远端要目录（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)）。

## 4. 会话的四种入口

| 入口 | 走的路径 |
|---|---|
| 工作区行上的 `+` / 全局"新建会话"（镜像工作区） | `client/routing.ts` 拦截 → `host/session/blank`（`startBlankSession`，`packages/local-plugin/src/mirror/service.ts`）→ 空本地会话 + 惰性 Agent |
| 建工作区对话框 | `client/workspace-add.ts` → `host/workspace/create` → 等本地镜像就位 → `host/session/blank` |
| 远端已经存在的会话 | `sync()` 发现它 → `#ensureMirror` 直接建映射 |
| cwd 落在镜像锚点下的原生新会话 | `agent/pre-step` 拦截 → `#promoteNativeDraft`（`packages/local-plugin/src/mirror/service.ts`）把它提升成远端会话 |

前两种是"**本地先、首次提示时才开远端**"：`startBlankSession` 立刻用 `#createSession` 建一个本地会话、装上 `LazyRemoteMirrorAgent`（`packages/local-plugin/src/mirror/agents.ts`），而远端的 `POST /sessions` 通常在第一次 `send`/`steer` 时发生（`materializeBlank` → `#materializeBlankOperation` → `#materializeBlankOnce`，`packages/local-plugin/src/mirror/service.ts`）。这让"新建会话"变成瞬时动作，而不是把一个空 UI 停在慢远端上等一次网络往返。代价是草稿态必须在本地存在一小段时间，因此凡是"草稿没有远端对象"的规则（重命名、`/` 菜单、fork）都各有一条草稿分支；其中**改名不等首条提示**，先物化并挂载远端镜像再向远端改名，首条提示复用那次物化与同一个远端 id（§8）。

第三种是"**远端先、再补本地投影**"——正是"打开一个已存在的远端工作区"那种情况。这时本地没有任何用户输入，seed 全部来自远端快照。

第四种是最微妙的一条：用户在一台**本地**工作区里新建会话，后来该工作区的 cwd 落进了某个镜像锚点。这条路径既不能简单拒绝（用户已经开始打字了），也不能不管（那些字会跑在错误的机器上）。所以它在 `agent/pre-step` 阶段被提升：网关把已产生的用户消息一并交给远端，远端会话从这些消息开始。提升是一次性的，`#promoteNativeDraft` 的注释解释了这个对象为什么必须按引用持有——提升过程中任何一次 `await` 之后，都必须重新检查它是否仍然有效，否则会提升出一个已被别的路径关掉的会话。

**带原生 Forge UI 的客户端打开镜像草稿的会话页时也会触发物化。** 本地原生 Forge 在草稿页挂载即订阅 `forgePanel.follow`，而镜像会话的 Forge 面板整面板委托给远端原生控制器。适配器在发出任何 Session 作用域的 Forge 调用前，先经 `RemoteMirrorService.remoteSessionForForgePanel`（`packages/local-plugin/src/mirror/service.ts`）进入同一个 `materializeBlank` 单飞：面板 `follow`、用户立即发送的首条提示、其他 Forge 调用与 `requestWorktree` 都加入同一个 pending 的物化承诺，最多创建一个远端 Session；本地 id 保持不变，物化完成后 `mirrorFor(localId)` 指向新的远端 id，后续调用重新读映射而不缓存旧 id。只有当前连接能提供 Forge 时才启动物化——`autoProvision` 生效值为真时要求本次连接的 ensure 结果是 `ready`，为假时要求健康能力 `forge.panel` 已广告且实际调用可用；缺能力、ensure 未就绪或未连接时抛 `waypoint/forge-unavailable`（`details.reason` 分别是 `capability-missing` / `ensure-not-ready` / `not-connected`），不创建远端 Session，也不把调用交给本地占位锚点。物化失败保留原文原因（`materialize-failed`），不写任何本地 `plugin:client-ui-forge` 或 `plugin:worktree` 记录；已创建但本地挂载失败的远端空 Session 按上文既有规则留给后续同步收养。草稿被归档时仍走 `pending.abandoned` 的既有放弃路径，不清理远端 worktree。这是批准的取舍：**未发送提示的约束不适用于打开带 Forge 的草稿页**，此后远端侧栏可看见这个空 Session；打开不带 Forge UI 的会话仍不会创建任何远端会话。原生本地草稿（在本地工作区建好、cwd 后来落进锚点、等待由 `#promoteNativeDraft` 提升者）不是 `PendingBlankSession`，不因 cwd 相同而冒充镜像草稿，也不在远端物化；提升成镜像后才有新本地 id 的 Forge 委托。

### 建会话是四步，第四步就是“可见”

本地 `Session` 的构造是四步：`sessionData.create`（写头与存储句柄）→ `Session.fromData`（表面重放 + `mode` 要求的标记）→ `sessions.enter`（进入 store，拿到 detach disposer）→ `sessions.announce`（发出 `session/created`）。四步都在 `#createSession`（`packages/local-plugin/src/mirror/service.ts`）里，因为两条路径（草稿与 seed）都走它。`#createSession` 在进入 store 之后、`announce` 之前调用 `installTitleWriteGuard` 装上镜像标题写入边界（`packages/local-plugin/src/mirror/title-write-guard.ts`）；装不上就先 detach 再抛错，不发布这个 Session，也不留下登记或运行时可挂载。

**`enter` 不等于可见，而且这个差别是安静的。** 进入 store 后会话仍是只读的：任何 `append` 都报 `cannot append before session/created completes`；而 DSH 自己的会话控制器是听 `session/created` 才发 `api-session/added` 的，所以浏览器的会话列表（以及 `sessions.retain`）压根不知道这个 id 存在。只调 `enter` 时两件事同时坏掉，而两件都不点名原因：新草稿不出现在侧栏（点开它报 `sessions.retain: unknown session`），并且第一次投影的 `append` 报错——而投影路径把它 `catch` 进日志了，所以用户看到的是一段不再增长的对话。草稿创建路径连那个 `catch` 都没有，所以新草稿是直接消失。

`announce` 失败时（`session/created` 的同步监听器抛错就是否决），`#createSession` 先撤销刚装的标题写入包装并 detach 再重抛：一个进去了但永远不会被发布的会话，既不能追加也不会出现在任何列表里，是没有路径可以清理的残留。正常 detach 同样先释放标题包装再离开 store，所以保护只覆盖镜像拥有的存活 Session，不波及普通本地会话。`session-announcement.test.ts` 钉住草稿被 announce、复用不重复 announce、seed 路径也 announce 以及否决时不留条目；`title-service-real.test.ts` 在真实 Session 上钉住先装保护再 announce、普通事件原样透传和 detach 后恢复。

客户端那一半在 `client/blank-visibility.ts`：宿主答复 `host/session/blank` 与浏览器列表收到 `api-session/added` 是**两次投递**，而 `openSession` 走 `sessions.retain`，列表还没发布这个 id 时直接抛 `unknown session`。所以 `startBlankSession` 在答复前会等一下（有界，每轮尝试先 `refresh()` 一次、再等目标 id 出现或间隔到期），而打开失败与创建失败分成两句话（`toast.openSessionFailed` / `toast.createSessionFailed`）。

### 草稿态与已实体化的镜像

前两种入口产生的是一个**草稿**：本地有 `Session`，远端还没有会话。第三、四种产生的是**已实体化的镜像**：两端都有。这个区别在后面三节里反复出现，值得先钉死。

| 规则 | 草稿 | 已实体化的镜像 |
|---|---|---|
| 提示的落点 | 第一条提示触发 `POST /sessions`，然后立即转发它 | 直接转发 |
| 归档 | 无远端对象：只本地删除草稿（`#deleteShadow`） | 先请求远端归档，成功后删除影子（§8） |
| 重命名 | 先物化并挂载远端镜像，再只向远端改名；原草稿日志不写本地标题，首条提示复用同一远端 id（§8） | 只发远端（§8） |
| `/` 菜单 | 按预设 + 远端根目录寻址，且**不创建**远端会话 | 按远端会话 id 寻址 |
| 命令执行 | 先实体化，因为 `command/run` 要进远端日志 | 直接执行 |
| fork | 委托给原装实现，得到一个"缺完成轮次"的拒绝 | 翻译边界后转发 |
| Forge 面板挂载（仅带 Forge UI 的客户端） | 首个 Session 作用域 Forge 调用触发同一条 `materializeBlank` 单飞，本地 id 不变；Forge 不可用时不创建 | 整面板直接委托给所属主机的原生 `forgePanel`；工作树与清理状态由远端回答 |

判据是"远端有没有对象"，不是"用户见过多少条消息"：一条草稿在首次物化创建成功之后就不再是草稿，即使那一次提示或标题被拒——`#materializeBlankOnce` 一旦创建成功就记下 `pending.remoteSessionId`，重试与后续改名都复用那个 id。改名本身也会先触发这次物化：成功时返回宿主接受的标题，refused 时抛出远端错误、不改本地草稿日志；挂载已完成的同一份 `pending.delegate`、runtime 与远端 id 留在原处，首条提示和下一次改名重试都用它，不再创建第二个远端会话。

### 提升为什么必须按引用持有

`#promoteNativeDraft`（`packages/local-plugin/src/mirror/service.ts`）是四种入口里唯一会在多个 `await` 之间存活的一条，因此它显式维护一个 `#promotions` 表，并在**每一个** await 之后重新检查 `isAbandonedPromotion`。三种放弃时机各有一个后果，代码对每一种都做了处理：

- 创建远端会话**期间**被放弃：远端会话已经存在、永远不会收到第一条提示，所以它被归档，而不是留着一个活着的、看不见的会话（`#stopAbandonedPromotion`）；
- 创建成功但镜像失败：远端协议没有删除会话的路由，所以那个空远端会话留着、下一次同步可能收养它，而本地原生草稿被**故意**保持完整——用户至少还能看到自己打过的字；
- 挂载期间被归档：拆掉镜像，而不是把一个侧栏显示不出来的会话交给调用者。

一次提升结束时，已发送消息的 id 记在 `sentMessageIds` 里，所以同一条消息不会被转发两次——提升可能被重试，而重复转发一条用户消息会变成对话里的两条。最后那个归档原生草稿的调用是"提升成功之后，草稿没有存在的理由"的落地：`#archivePromotedNative` 调用 `workspaceRegistry.archiveSession` 释放原草稿，好让侧栏的切换不发生在同一次渲染里。原生空白草稿也可以先改名再发首条提示：改名经 `renameNativeDraftFor` → `#renameNativeDraft` → `#prepareNativeDraft` → `#prepareNativeOnce` 创建远端会话并挂载同一个镜像记录，再向该远端 id 改名；`#prepareNativeDraft` 用 `promotion.preparing` 把并发改名与首条提示的创建收敛成一次，两者只有一次 `createSession`、一次远端改名。改名成功且没有提示在等时，`#retireRenamedNative` 打开新镜像并释放原草稿，同时保留 `promotion.finalized`、`handedOver` 等标记直到原草稿归档或释放；原草稿上的旧 native id 之后不再是可写别名，对它的改名被拒绝，提示也只会落到那个已挂载的镜像（§8）。

三个错误值得单独点出，它们都不是防御性噪声：`mirrored workspace is unavailable`（工作区被移除）、`remote promotion target changed`（锚点归属变了）、`mirrored workspace is not attached`（工作区被摘掉）。每一种都意味着不能继续，而每一种在 UI 上都必须表现为一次失败而不是一次静默：**提升失败的代价是用户那条消息没有到达任何一台机器**。

## 5. seed 与 seedWindow 的三种取法

`#ensureMirrorOnce` 拿到远端快照后，把事件映射成一组本地 `SessionEvent`，一次种下去：

```ts
const seed = filtered.map((event, index) => toSeedEvent(event, index, seqMap))
session = (await this.#createSession(localId as SessionId, {
  cwd: anchor,
  ...Number.isFinite(remoteCreatedAt) ? { createdAt: remoteCreatedAt } : {},
}, seed)).session
```

种之前有三道过滤器，目的都不是"完整"，而是让本地历史**可渲染**：

- `isInjectedContext`（`packages/local-plugin/src/mirror/events.ts`）只丢**远端注入的上下文**，而判定方式是一份**白名单**：`user/message` 的 `source.kind` 落在 `INJECTED_CONTEXT_SOURCES` 里才丢，或者结构上声明了 `form` 为 `instructions` / `catalog` / `snapshot` 才丢；`source` 缺失、`kind: 'user'`、`kind: 'compact-checkpoint'`、以及这个版本从没见过的 kind 一律保留。把远端注入的合成消息重放进本地对话，既污染提示、也可能让镜像卡在超大消息上，所以这些要丢；但**「不是人写的」不等于「不是对话」**——goal 轮次、`tool-goal`、`agent-message`、`webhook` 这些都有卡片，丢掉它们等于丢一段可见的对话。实现细节值得看一眼：`user/message` 分支先判检查点再判来源，因为检查点借用了同一个 `surfaceOp` 形状却不是注入——它共享形状而不共享含义。

  这个函数按**来源**判定，不按类型分类：`agent/inbox/spliced` 与压缩括号 `compaction/start`/`end` 都在保留一侧，理由各不相同（队列是远端事实、压缩括号是轨迹与统计面板渲染所必需，见 [session-events.md](session-events.md)）。按来源判断是刻意的——一个按类型列举的函数，正是下一个读代码的人会把新类型往里加的入口。压缩**不是**注入上下文：检查点与 `compaction/summary` 正是聊天里命令卡片渲染的来源，两者都保留。
- `toSeedEvent`（`packages/local-plugin/src/mirror/events.ts`）把替换（replacement）改成追加，只有一个例外。远端替换区间定义在远端 seq 空间里，而镜像可能裁掉了前缀、也可能跳过了事件，逐字重放会让本地表面投影指向一个已不存在的节点，甚至毒化整个表面投影。例外是"本窗口仍持有其区间的压缩检查点"：它被作为 `replace` 放在该区间在本地的交集上（`localSpan`，`packages/local-plugin/src/mirror/events.ts`），这样它才仍是替换而不是一条普通用户气泡。这个判断针对的是 `toSeedEvent` 拿到的**同一张过滤后**的表，所以一个区间只剩下被丢掉的注入上下文的检查点会被丢弃，而不是降级成 `append`——append 进来的检查点不再是替换，客户端的 `compactSource` 就不认识它了，摘要会变成一条普通用户气泡，比只有命令卡片更糟。
- `seedableInboxEvents`（`packages/local-plugin/src/mirror/events.ts`）从截断的 seed 窗口里丢掉无法从空队列按顺序折叠的 `agent/inbox/spliced`。截断可能切掉入队 splice 却留下随后的出队 splice；DSH 的 `inbox` 投影把整份 seed 当一条日志校验，出现 `start + removedCount > 队列长度` 就拒绝整个 Session。保留下来的 splice 按本地这份窗口实际能证明的队列折叠，后续仍然合法的 splice 不受影响。

当远端日志超过 `mirrorMaxEvents`（默认 2 000）时，快照只保留尾部并带 `truncated=true`，此时由 `seedWindow`（`packages/local-plugin/src/mirror/events.ts`）挑窗口，三种取法：

1. **原样全取**——快照未被截断、或首事件 seq 就是 0、或窗口里根本没有 `turn/start`。这一支是"没有证据表明窗口不完整"的默认答案，包括"窗口全是标题与噪声"这种看起来可疑但无从判断的情况。
2. **完整轮次**——从尾部第一个 `turn/start`，到它之后最后一个 `turn/end`。一个只能从中间开始折叠的轮次会让本地日志的开场轮次折不出来，所以干脆从第一个完整轮次起。
3. **半截轮次**——尾部结束在轮次中间时，从那个 `turn/start` 一直取到尾部末尾。这里是有意的取舍：看得见的半截轮次胜过空镜像。

窗口最后一个 seq 成为镜像的 `lastSeq`，它之前的一切留在远端 UI 里。也就是说 seed 不只是"取一部分"，它同时**承诺**"从这里往后我负责"，两端必须一致，否则下一趟轮询会把同一段历史再追加一遍。

三种取法里最容易读错的是第二种与第三种的分界。它不由"尾部有没有 `turn/end`"决定，而由"第一个 `turn/start` 之后**有没有** `turn/end`"决定：一个窗口可能整体结束在一个轮次中间（没有 `turn/end`），也可能结束在一个完整轮次之后但在下一条事件之前。前者走第三支，后者走第二支。两支的差别只是终点，起点永远是从第一个 `turn/start` 起——因为一个从轮次中间开始的本地日志，它的开场轮次折不出来，而"开场折不出来"在 UI 上表现为一片空白的历史加一条看不出问题的对话。

窗口的起点还有一层隐含的作用：它不是"镜像记不住更早的东西"，而是"镜像**不承诺**更早的东西"。`lastSeq` 从窗口末尾开始，所以窗口之前的事件永远不会被重放，也就不需要被存储。这条承诺的另一面是：如果某天用户希望在本地看到完整历史，需要的不是放大 `mirrorMaxEvents`，而是一条按需拉取更早页的路由——那是本版本没有的东西。

seed 还会预热附件存储，因为 seed 是**唯一**会看到这些事件的路径：`lastSeq` 一旦越过它们，再也没有东西去取它们的字节。`seedAttachments`（`packages/local-plugin/src/mirror/attachments.ts`，调用点 `packages/local-plugin/src/mirror/service.ts`）在本地会话存在之前，用**实时路径也会用的**那个 `syncEventAttachments` 走一遍同一个过滤后窗口——这也是它接 host id 而不是接 runtime 的原因：此刻还没有 runtime。共用同一个函数不是洁癖，三条到达路径（实时流、快照重放、seed）如果各写一份，它们迟早会对"这个事件能不能携带附件"给出不同答案，而那类分歧的表现是"图片偶尔永久空白"。没有这一步，重启后打开的镜像会把历史里每张图片都显示成永久空白卡片。

seed 还有一个不对称值得记住：它**不产生事件**。`sessionData.create` 直接把一组事件交进去，所以任何依赖"看见事件"的机制都不会为这个窗口运行：附件预热必须在创建之前手工走一遍，本地提问锚点也由 seed 显式加入。标题不再需要事后 pin——远端标题事件随快照一起 seed，`#createSession` 在 announce 前装好写入边界，上层 `installRemoteTitleServiceGuard` 从入口挡住本机标题服务对镜像的自动工作（[session-adapters.md](session-adapters.md#10-分类表没有覆盖的缺口)）。**seed 是一条绕过事件流的通道，能显式补上的本地副作用要自己补；标题的答案是根本不在本地造它。**

## 6. 远端归档集合是唯一权威

宿主机保留已归档会话的日志，但把它从所有分组表面上摘掉，于是 `session.list` 不再返回它。插件不维护第二份归档状态：agent 在列表**旁边**报告远端的归档集合（`archivedSessionIds`，能力 `session.archive-list`，协议上必需），每趟同步读到它之后直接决定影子的去留。

| 远端事实 | 同步动作 | 用户看到什么 |
|---|---|---|
| 会话在 `archivedSessionIds` 里 | 不镜像；已有影子经 `#deleteShadow` 删除 | 本地那一行消失；没有"远端已归档"警告，也不会在提交提示前被归档状态拒绝 |
| 会话未归档、在列表里且归属于已镜像工作区 | 需要时 `#ensureMirror` 从远端快照 seed 一个新影子 | 本地出现可用的会话，本地 id 是新铸的 |
| 会话从远端列表里消失（删除、不再归属某个已镜像工作区，或子代理被剪掉） | 已有影子经 `#deleteShadow` 删除 | 本地那一行消失 |

远端归档之后，下一趟同步就删除影子：它停止本地跟随、反注册门面 Agent、把 Session 从本地 store 与工作区会计中摘掉、删除 `$DSH_HOME/sessions/*/<localId>` 下的插件自有产物并删掉内存记录；远端那份工作与历史完全不受影响。反过来，在远端 DSH 取消归档之后，下一趟同步看到它重新出现在列表里，就按普通 seed 路径新建一个影子——旧本地 id 不会回来，因为旧影子已经不存在了。

所以本地没有"已归档的镜像"：没有归档标志、没有已归档警告、没有提示前的归档拒绝，也没有把远端归档反向传播成本地归档的动作。连接中而缺少 `archivedSessionIds` 的 agent 由 `sessions()` 以 `error.agentOutdated` 拒绝，同步不会把"不知道"当成"没归档"；断连期间已有的影子保持原样，直到重连后的下一趟同步给出结论。

### 设置页怎样浏览一个工作区的全部会话并归档/取消归档

设置页顶部的 **Workspaces** 卡片按主机分段；点击某个工作区行时，面板调用 `host/workspace/sessions` → 远端 `GET /api/workspaces/:workspaceId/sessions/all`（能力 `session.workspace-sessions`）。远端 `listWorkspaceSessions` 只读地用该工作区的原始 `sessionIds` 账目与归档集合，返回**全部**会话（未归档在前、已归档在后，各自按创建时间降序）及其 `archived` 标记、最新 `session/title`、创建时间等摘要；标题从日志尾部向前按页查找，单条读取失败只让该行省略标题。浏览不创建影子、不改远端状态，也不参与周期对账。

正常行的 **Archive** 调 `host/session/archive` → `RemoteMirrorService.archiveWorkspaceSession`：先校验连接与 `archiveSupport`，再请求远端 `session.archive`；成功后若本机有该会话的影子就删除它，结果 `ArchiveWorkspaceSessionResult.shadow` 区分 `deleted` / `none` / `failed`，**不调用**本地 `workspaceRegistry.archiveSession`。已归档行的 **Unarchive** 调 `host/session/unarchive` → `unarchiveArchivedSession`：先远端 `session.unarchive`，成功后调用 `ensureRemoteSession(hostId, remoteSessionId)` 从远端快照新建影子，结果 `UnarchiveArchivedResult.rebuild` 区分 `rebuilt` / `unavailable` / `failed`；远端失败则拒绝且不创建影子。单工作区的 **Restore mirror** 是另一条纯本地路径，不取消远端归档。

### 通知机制为什么值得复用

归档失败、重命名失败、fork 失败都用同一套机制，而不是各自造一个 toast。它由三部分组成，每一部分都对应一个必需的性质：

- 队列本身在 `ClientClaimState`（`packages/local-plugin/src/mirror/client-claim.ts`）里，`queueNotice` 把条目留在内存中，带 `NOTICE_TTL_MS`（60 秒）的过期时间；
- 投递发生在 `host/session/open/claim` 心跳上——客户端本来每秒轮询两次，所以不需要额外请求；
- `MAX_PENDING_NOTICES`（5）封顶，所以一台失败的宿主机不能淹没下一次轮询。

60 秒与 5 条这两个数字合起来表达一件事：**通知的价值集中在它刚发生的那一刻**。一条十分钟后才被看到、或者排在第 40 位的通知，用户已经不在那个上下文里了，而它挤掉的可能是唯一一条还相关的。投递一次就清空也是同一个取舍：重复投递会让用户以为是新的一次失败。

> 为什么队列在单独一个类里：这张表、可见会话表、待打开的会话表都只回答同一个心跳，而 `RemoteMirrorService` 对它们只做算术、不做判断。类的边界是"谁拥有这张表"，不是"功能叫什么名字"——把 `queueNotice` 挪出去而把 `reportVisibleSession` 带来的副作用（冲刷审批与提问）留在服务里，正是这条边界；`client-claim.ts` 的模块注释把这条取舍写全了。

## 7. 门面为什么不报模型

`RemoteMirrorAgent.model.current()` 返回 `undefined`，这是决定而不是遗漏。本地提示准入会拿这个方法返回的东西去问 `ctx.llm`，以此拒绝"给不支持图片的模型发图片"。对 `direct` 模式的宿主机，模型只存在于远端，于是解析抛 `LlmError NO_ADAPTER`——而准入会把不认识的抛出包装成 `session/agent-busy`，这就是为什么文字提示正常、任何图片提示都被判为"agent busy"的原因。这个症状特别容易误导：错误信息把问题指向"agent 忙"，而真实原因是"模型路由不在这一侧"。

返回 `undefined` 说的是契约本来就容纳的实话（"这个 Agent 不表达任何本地路由"），每一个消费方都对它做了保护——提示准入在解析之前先检查 `current !== undefined`。什么也没丢：输入框的选择器读 `modelDirectories`（由远端目录经 `installModelCatalogMerge`，`packages/local-plugin/src/client/model-catalog-merge.ts` 喂），转发路径直接读 `RemoteMirrorService.selectionFor`（`packages/local-plugin/src/mirror/service.ts`），两者都不查门面；`forwardedSelection` 为测试与诊断暴露同一个答案。

## 8. 归档、重命名与 fork

### 为什么能力成对要求，却只替换归档入口

归档一个镜像会话必须打到远端；**侧栏没有本地取消归档可做**，因为影子从不进入本地归档集合。DSH 的 `ArchivedSessionGate`（`@deepseek-ai/dsh-api-session-controller` 的 `archived-session-gate.ts`）会拒绝已归档会话的每一个 `agent/pre-step`，直到它被取消归档。所以一个只能归档、不能取消归档的主机不可接受：远端会留下一个再也不能使用的会话。插件因此只向**同时**宣告 `session.archive` 与 `session.unarchive` 的宿主转发归档（`archiveSupport`，`packages/local-plugin/src/mirror/service.ts`）。落后任一能力的 agent 对归档以 `error.remoteArchiveUnsupported` **拒绝**，不改任何状态。设置页工作区面板的 **Archive**/**Unarchive** 分别另走 `archiveWorkspaceSession` / `unarchiveArchivedSession`（§6）：只以远端归档状态为准，再删除或重建影子。

**这个答案有三个值，不是一个布尔。** `archiveSupport` 返回 `'ok' | 'not-connected' | 'unsupported'`，因为"主机连不上"与"这台 agent 不会归档"要用户做的事完全不同。`supportsAgent` 读的是运行时的 `hostInfo`，而断连会把它清空，所以残缺的布尔答案会把两种事实混在一起。`unsupported` 在拦截点直接拒绝；`not-connected` 照常走 `archiveRemoteFor`，远端调用失败后以 `error.remoteArchiveFailed` 拒绝，同时排一条通知。主机连着但远端拒绝归档也一样：影子保留、拒绝并通知。

### 拦截点在哪一层

侧栏的归档动作最终解析到 Host 的 `workspaceRegistry.archiveSession`，所以 `installRemoteSessionArchive`（`packages/local-plugin/src/remote/archive.ts`）只替换**活服务实例**上的 `archiveSession` 这一个方法——与 `packages/local-plugin/src/remote/files.ts` 记录的同一层"单层插值"，原因也一样：浏览器侧的适配器根本看不到那次解析。`unarchiveSession` **不替换**：影子从不进入本地归档集合，因此没有本地取消归档可做。`REQUIRED_WORKSPACE_REGISTRY_METHODS`（`packages/local-plugin/src/remote/patch-contract.ts`）只要求 `archiveSession`；`checkArchiveContract(registry).active` 为假时**整组不安装**（`packages/local-plugin/src/remote/archive.ts`），而不是装一个永远不被调用的替换——一个静默失效的替换比一个明确的"没装"更难诊断。

`replaceMethods` 与 `installChecked`（`packages/local-plugin/src/index.ts`）是两条不同的安装路径，区别在"谁负责检查契约"：

| 路径 | 谁检查 | 用在哪 |
|---|---|---|
| `installChecked` | 由 `index.ts` 统一 `checkPatchContract`，并上报 `active` / `bypassed` 路由状态 | 文件、子进程、沙箱、终端、工作目录这些"整组存在才装"的服务 |
| 适配器自己检查 | 每个 `install*` 开头自己 `checkXContract`，不通过就直接返回空 restorer | 归档、重命名、模型选择、审批策略这些"单方法"的替换 |

两条路径的共同点是**不通过就不装**，差别只在失败时有没有一条统一的路由状态可查。`routing` 这条记录有实际用途：`operations.md` 的故障排查里"某个适配没生效"的第一步就是看它是不是 `bypassed`。

### 归档：远端先，成功后删除影子

- **归档**：`archiveRemoteFor` 先调远端 `archiveSession`；只有远端接受之后才调 `#deleteShadow` 删除影子。这是刻意反过来的一步，因为删除影子正是让镜像无法重试、也从此看不见的动作：先删再转发，一次失败的远端归档就留下了一个"这里已经没了、那边还活着还在跑"的会话——和这一步要消除的分叉一模一样，只是换了个方向。让远端先决定，失败就只是"行还在、还能打开"，而那是事实。
- **侧栏没有"取消归档"分支。** 插件不替换 `unarchiveSession`；影子没有本地归档状态，侧栏的取消归档只服务普通本地会话。取消归档在远端 DSH UI 或设置页的 **Unarchive** 按钮完成：前者等下一趟同步新建影子，后者由 `unarchiveArchivedSession` 立即调 `ensureRemoteSession` 重建影子（§6）。

### 归档清理：远端原生删除与本地影子的延迟回执

有官方 Forge 套件的远端 DSH 自己在归档时运行原生 `WorktreeReclamation`：对**本 Session 创建、未被 fork 继承、干净、没有仍有引用的活动 Session** 的池内已登记工作树执行原生 `git worktree remove`（不带 force，保留分支），广播 `worktree/cleanup` 的 `scheduled` / `retained` / `removed` / `failed`。默认 `retainOnArchive = false`，所以归档镜像确实会删除远端干净自有工作树的目录及登记，未提交改动随之消失；脏、继承、仍被引用或设置为保留的工作树被保留或失败。waypoint 沿用原生全部条件与原生原因，不另设删除策略。

**本地影子删除后，原生清理反馈还必须到达浏览器。** 原生 Forge 客户端在归档后调用 `ctx.remote.forgePanel.worktreeCleanup(localSessionId, null)`，若答 `scheduled` 再带同一 `revision` 等待终态，并由原生提示（`workspace/archive-notice` 一类钩子）报告。此时本地会话行与影子已删除，`mirrorFor(localId)` 不再命中，所以镜像服务在远端归档确认成功、准备 `#deleteShadow` 之前，把 `{ localSessionId → hostId, remoteSessionId }` 写进内存的归档回执映射（`#forgeArchiveReceipts`，`forgeArchiveReceipt`）；适配器 `RemoteForgePanels` 对 `worktreeCleanup` 先查活动镜像，未命中时只查这张回执映射，并把请求连同**远端** id 与 `revision` 发给所属主机。原生回答（含 `null`、`scheduled` 与后续等待）原样返回，适配器不轮询本地目录、不猜清理时机、也不按影子是否存在决定能否转发。回执只服务 `worktreeCleanup` 这一个方法；主机断开（`dsh-waypoint/host-disconnected`）或适配器停用时清空对应条目，不写日志、不发远端、不持久化。传输失败时本地回 `waypoint/forge-unavailable`（`transport-failed` 或 `not-connected`），原生提示可见失败或保留原因，不能静默当成功；远端归档本身失败时仍保留本地影子并拒绝。这套清理回执与原生提示目前只有单元层证据，真实 rc5 主机的归档清理实况尚未验证（[open-items.md](../contributing/open-items.md#验收覆盖的缺口)）。

### 失败必须说出来，而不是安静地留着那一行

侧栏只对"有轮次在跑"这一类拒绝（`workspace/session-active`）渲染确认框，其余一律只 `console.warn`，所以拒绝本身到不了人眼前。因此镜像服务在远端归档失败时排一条 `remoteArchiveFailed` 通知，在下一个 `host/session/open/claim` 心跳上投递（客户端本来就每秒轮询两次），带着稳定的 `ui` 键渲染成 toast。通知只存内存、只投递一次、有上限，所以一串失败不会变成一墙 toast。

### “没有远端对象”不是“远端失败”

`archiveRemoteFor` 的回答是**四值**而不是“远端 id 或空”（`RemoteArchiveOutcome`，`packages/local-plugin/src/mirror/contracts.ts`）：

- `archived`：远端已归档，`#deleteShadow` 已删除影子；
- `no-remote-session`：草稿还没有远端会话，先标成 abandoned 再本地删除影子，不转发任何远端调用；
- `not-mirrored`：这个 id 不是镜像，拦截点已经把它交给原装 `archiveSession`；
- `failed`：远端存在但归档失败，影子原样保留、没有写任何地方，并已排好通知；拦截点据此以 `error.remoteArchiveFailed` 拒绝。

### 删除影子之后由同步重建

镜像会话不带持久化日志：`#ensureMirrorOnce` 从远端快照在**内存**里种出它，而只有 `dsh-agent-loop` 会打开持久化句柄，所以建立镜像的那次 `#createSession` 没写下任何 DSH 日后能 resume 的东西（`#sessions.flush` 只把事件派发给监听者，JSONL 后端只为它自己打开的会话持句柄）。

因此插件注册的门面 Agent 是 `agents.get` 对镜像的**唯一**答案，而影子被删除时 `#deleteShadow` 会反注册它并 detach 本地 Session。影子被删除（归档成功、远端归档或删除、Restore mirror、退出）之后，本地没有可重挂的行；下一次同步为仍然活跃的远端会话用新本地 id 从快照新建影子。没有单独的重挂入口，也没有跨重启的本地归档集合。

### 插件自己的清理不走工作区归档

移除工作区、剪掉子代理镜像、测试隐藏、Restore mirror、远端归档/删除与进程退出时，插件一律直接调用 `#deleteShadow`，不通过 `workspaceRegistry.archiveSession`，也从不写 DSH 的本地归档集合。没有"本地-only 归档"标记，因为归档入口只服务用户对一个已实体化镜像的归档，且只在远端成功后才删除影子。原生本地会话（不是影子）的归档仍走 DSH 自己的语义。

### 一个顺序陷阱

工作区可以被移除、又被更快地加回来，快过移除那趟删除影子的循环。`#retireWorkspace`（`packages/local-plugin/src/mirror/service.ts`）把在途工作发布进 `#retirements`（按主机与锚点作键），`#restoreWorkspaceBinding` 在重建绑定前 await 那条记录，避免移除的尾巴在恢复之后删掉新影子或写回旧墓碑。

### 被远端归档的镜像为什么不会自己回来

`#syncHost` 每趟读一次远端列表旁边的 `archivedSessionIds`，跳过归档集合里的会话；已有影子若对应的远端会话已归档或从列表消失，`#deleteShadow` 直接删除它。取消归档后远端的 id 回到普通列表，下一趟同步为它 seed 新的本地影子——不需要也不存在任何本地"恢复归档"动作。

### 一个会话失败不该拖垮整趟同步

每个会话都在 `#mirrorOne`（`packages/local-plugin/src/mirror/service.ts`）自己的失败边界里镜像，所以一次被拒的快照——agent 错误、毒事件、远端会话在同步中途消失——只跳过那一个会话，目录其余部分照常镜像，每趟一条警告说明跳过了什么。没有这条边界时，第一个失败会让排在它后面的每个会话在故障期间一直不挂载，而"列表里少了一半会话"看起来像对账坏了，不像一个会话坏了。

### 重命名：远端先，但本地绝不先

DSH 原生的 `sessionController.rename` 会把 `session/title` 追加到控制器持有的那个会话上；如果让它处理镜像，写的就是本地投影：名字会在下次重建时消失，远端仍是旧名，本地还可能为本机不拥有的对话启动标题兜底或模型调用。所以镜像根本不接受这条本地标题写入。

`installRemoteSessionRename`（`packages/local-plugin/src/remote/rename.ts`）替换活实例上的 `sessionController.rename`，与本节给归档、以及 [files-and-terminals.md](files-and-terminals.md#2-原生文件面板为什么一层拦截就够) 给文件记录的是同一层单层插值。重命名动作解析到那个方法，所以没有客户端适配器能看到它。对 `mirrorFor` 能解析出的镜像，它先在本地拒绝空到没有可见字符的标题（`session/title-invalid`），再把原样输入交给 `renameRemoteFor`；对解析不到镜像的本地 Session，若输入非空且 `renameNativeDraftFor` 认定它是镜像工作区里未发送的原生草稿，就交给 `#renameNativeDraft` 的远端先分支；其余普通本地会话与非镜像草稿原样委托 `originalRename`，行为不变。

**顺序与归档一致，而且都是远端先。** 归档先调远端，因为删除影子正是让镜像无法重试、也无法再被看见的动作——先删再转发会把一次失败的远端归档变成"这里已归档、那边还活着"。重命名也只在远端写入：`renameRemoteFor` 对已物化镜像或已挂载的空白草稿只向远端调用，成功后返回宿主按自己的规则归一化并接受的标题；它不向本地 Session 追加任何标题，也不改旧标题。两者的判据是同一句：**失败之后不要留下一个自称成功、却无人能修的状态**。归档的失败被如实报出来（行还在，可以再点一次），重命名的失败被如实报出来（远端拒绝或断连时抛错，不伪造本地成功）。

因此转发的那次调用就是**唯一**的写入：远端追加 `session/title`，镜像把它重放（它不被 `isInjectedContext` 丢掉，`mirror-lifecycle.test.ts` 钉住远端用户标题重放，`mirror-continuation.test.ts` 钉住远端 fallback 来源标题只以原来源重放、本地不 pin），投影从重放的远端事件收敛；已接受的返回值只是结果，不另存一份本地标题。本地写者不是靠「下一条重放覆盖」来兜底：上层 `installRemoteTitleServiceGuard` 让本机标题服务的自动回调、显式 refresh/rename 与 provider 调用对镜像早退，下层 `installTitleWriteGuard` 拒绝绕过服务的直写与批量追加，只允许 `appendRemoteEvent` 通过一次性 `withRemoteTitleReplay` 放行远端重放（[session-adapters.md](session-adapters.md#10-分类表没有覆盖的缺口)）。

**远端调用之前什么都不写，包括校验。** 标题服务会拒绝的标题必须在进隧道之前就被拒绝，但那个服务没有"只校验"的路径——`rename` 是唯一应用其规则的入口，而它同时会追加这个插值点存在就是为了避免的那条事件。插值点直接调用 `@deepseek-ai/dsh-session-title` 的 `normalizeSessionTitle`，以一个实际不设限的字节预算只判断是否为空，空则在本机抛出 `session/title-invalid`。接受的标题原样转发，规范化与按宿主 `maxTitleBytes` 截断都留给宿主；这个包因此是 `rename.ts` 的运行时必需 peer（`packages/local-plugin/package.json`）。

**插件空白草稿也先物化，再向远端改名，不再本地写标题。** 还没挂载 delegate 的 `PendingBlankSession` 改名时，`renameRemoteFor` 进入 `#renameUnstartedBlank`：它标出 `pending.renameIntent`，等待或加入 `#materializeBlankOperation` 的一次物化（`#materializeBlankOnce` 创建远端会话并挂载镜像），随后把 `pending.delegate` 与惰性 Agent 绑定到已挂载的 runtime，再通过 `#renameKnownRemote` 向同一个远端 id 发起改名。成功后返回远端接受的标题，原草稿本地日志没有任何 `session/title` 写入；`pending.renamed` 只记录远端接受过，不改本地投影。首条提示走 `materializeBlank`：若 `pending.renaming` 正在飞行，它先等那次改名结束；拒绝也继续，因为挂载已经成功的 `pending.delegate` 可直接用于发送，名字没被接受不该吞掉用户的消息；仅当物化本身没完成且没有 delegate 时才重试同一 `pending.remoteSessionId` 的物化，不另建会话。下一次改名同样复用已挂载的 `pending.delegate`、runtime 与已知远端 id；远端拒绝后这些状态都保留，只有取消或归档清理它们。首条提示等待改名，是为了不让提示抢占正在创建后挂载、即将被命名的同一远端会话；不会重放旧交接或再发一次改名。

**原生空白草稿走同一原则，释放时机保留到原草稿归档。** 镜像工作区里一条尚未有 `turn/start` 的原生草稿被改名时，`renameNativeDraftFor` 返回 `#renameNativeDraft` 的 promise：它先检查连接与 `session.rename` 能力，经 `#prepareNativeDraft` 复用或建立 `promotion.preparing`，由 `#prepareNativeOnce` 调远端创建、`#ensureMirror` 挂载得到 `promotion.mirrorLocalId`，再通过 `#renameKnownRemote` 用原远端 id 发送标题；不改原草稿的本地日志，也没有本地标题交接。成功后只要首条提示没有认领这次提升，`#retireRenamedNative` 标 `finalized` / `handedOver`、打开新镜像并异步归档原 native 草稿；这些标记保留到原草稿实际归档或被释放（`agent/disposed` 的 finalized 分支、插件 shutdown 也不把它当弃置提升去归档已命名的远端）。其后迟到的首条提示与对原草稿的并发改名共享 `renamingDone` / `preparing`，前者复用同一 runtime，只发一次提示、不改名第二次；针对已经移走的旧 native id 的改名被拒绝，不会创建第二个远端镜像。

**能力在创建远端会话之前问，失败不自作主张。** `#checkDraftCapabilities` 在 `session.create` 缺失时拒绝（`mirror/unsupported` + `error.agentOutdated`），在带改名意图（`pending.renameIntent` / `promotion.renaming`）且缺 `session.rename` 时也在任何创建之前拒绝；要交接的权限预设、审批策略缺失各自能力同样先拒绝。已连接但缺能力或主机断连时，`#renameNativeDraft` 与 `#renameKnownRemote` 在远端调用前拒绝，草稿与远端旧标题都不动。物化成功而后续改名被远端拒绝时，创建已发生的远端 id 与已挂载的 `pending.delegate` / 提升记录保留用于重试，错误回到改名调用者，本地仍没有标题；首条提示遇到同一次在飞改名的拒绝时记 warning 并在那个已挂载镜像上继续发送，名字可稍后重试。已经创建出的远端 id 不因一次标题拒绝而再建第二个。

**没有 `session.rename` 的 agent 拒绝改名，两侧都不写。** 这不是归档那种"无法恢复的远端"陷阱，而是更简单的一件事：留在本地的标题会被下一条重放的 `session/title` 覆盖，所以"改名成功"之后用户会看着名字消失。断连的主机得到的是另一个答案（`host/not-connected`，可重试），因为能力查询在主机没有健康文档时同样答"没有"——让用户去重装一台只是掉线的机器，比拒绝本身更糟。**用户在对话框里看到的是一句英文诊断，而不是本地化文案**：浏览器把 `sessionController.rename` 的失败按 `result.error.message` 原样渲染，不按码查文案（与既有的 `session/title-invalid` 相同），而插值点抛出的 `LocalError` 经 Host Gateway 到达时是 `gateway/internal` 加原始消息（Gateway 只为带结构性 `isDSHRemoteError` 标记的错误保留码）。`error.agentOutdated` 这类 `ui` 键只给本插件自己的通知表面用——草稿物化那条拒绝就走那里。

### fork：宿主机切自己的分支

fork 不是复制一份日志。DSH 的 `session/fork`（`@deepseek-ai/dsh-api-session-controller`）读源会话的前缀、用合成的 `forked` 轮次/步骤结尾封闭切口、在**拥有它的宿主机上**组合源会话的预设、在那个宿主机的 Agent 注册表里创建子会话、再把它挂到源会话的工作区上。它只返回子会话的 id。

这就是原装实现服务不了镜像的原因：它从**本地重放**里切出 `buildForkSeed(source.events, boundary)`——子会话会带着这台机器的 seq 号、背后没有远端会话、没有远端预设组合、工作目录还是这台机器的锚点。它看起来像一次成功的 fork，却永远跑不了轮次。所以 fork 走 `installMirroredSessionFork`（`packages/local-plugin/src/remote/namespaces.ts`）→ `forwardFork`（`packages/local-plugin/src/mirror/service.ts`）→ `POST /sessions/:id/fork`，分类表里 `session/fork` 是 `forward`。

**回复的是本地 id。** 宿主机答回远端子会话；`forwardFork` 调 `ensureRemoteSession(hostId, childId)`（`packages/local-plugin/src/mirror/service.ts`）并回答本地镜像的 id。客户端打开的是**那个** id，侧栏里出现的是源镜像工作区里的普通镜像行。如果直接回答远端 id，浏览器会拿到一个这台机器上无法解析的会话。万一子会话无法镜像——比如这边隐藏或已移除的工作区——fork 本身仍然发生了，所以失败会点名那个分支并说明它可以在远端 UI 里用（`error.mirrorForkFailed`）；它绝不编造一个本地 id。这里的原则是：**已经发生的事实不许被报告成没发生**，只能被报告成"在别处可用"。

### 边界翻译只有三种结果

有三个入口，只有聊天的那个会传边界：侧栏会话行菜单（`ForkSessionInjected`、`menu.fork`）和 `session.fork` 快捷键按宿主机认定的"最近完成的轮次"切；聊天轮次页脚的"从此处分支"则传一个本地 `turn/end` 的 seq。那个 seq 在**投影的**编号里是精确的，而宿主机切的是**它自己的**日志：镜像个会丢事件（`request/header` 会被换成本地锚点，注入上下文会被丢弃）也会追加本地事件（提问锚点、缺口记录与合成的 `compaction/end`；不再有标题 pin，草稿旋钮也不写草稿日志），所以两套编号不同，而且差异不是常量偏移。

`#remoteBoundaryFor`（`packages/local-plugin/src/mirror/service.ts`）经运行时的 `remoteToLocalSeq` 翻译——那张表是权威——答案只有三种，不猜：

- **精确**：请求的本地 seq 正好是远端事件落点，取其中最大者，于是一个点代表多个事件时把它们全包含进去。取最大而不是最小，是因为"从这里分支"的语义是"把这些都算进去"，少算会丢一条消息。
- **最近可见**：该点在本地独有——例如提问锚点或合成的压缩结束，正是聊天的"从此处分支"真正会产生的那种点。此时取请求点**下方**最大的远端 seq，含义是"这份投影最后展示过的远端事件"。宿主机支持这种切法：一个落在未闭合轮次内部的边界由 `buildForkSeed` 用合成的 `forked` 结尾封闭，这属于它的契约而不是降级。所以这一档是尽力而为但结果确定，不是近似。
- **拒绝**：请求点处及其下方都没有映射，或者镜像没挂载、表读不到。把另一个编号空间里的数字转发过去可能落在无关事件上，也可能以一句误导的"event N does not exist"失败，所以 fork 被拒（`mirror/unsupported`），什么都不切。没有任何 UI 路径会走到这里——它存在是为了让"表读不到"有一个诚实的出口，而不是变成一个随机切口。

**不带**边界的请求保持不带，宿主机于是套用它自己的"最近完成轮次"规则。

**草稿委托给原装实现。** 草稿镜像没有远端会话，它的日志确实是这台机器的（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)），所以 `forwardFork` 回答 `undefined`，原装控制器照常跑。实际上 DSH 会因为缺一个完成的轮次而拒绝那次 fork，这与一个空的本地会话得到的答案相同；关键在于不会为了被拒绝而先创建一个远端会话。这是一个有意保留、可以改进的限制：草稿本可以说"先发一条消息"，那只是文案改动，不是正确性改动。

**降级怎么做。** 没有 `session.fork` 的 agent 按断连宿主机处理（`error.agentOutdated`，"重装 agent"），绝不委托：委托出来的正是这一节要消灭的那个空子会话。

被拒的切口会以**两个**码之一到达，二者不可互换，因为浏览器按它们分支（`SessionForkError.rpcError.code`）：`session/migration-required` 唤起侧栏的"打开源会话完成迁移后再 fork"通知，**并把那个会话作为动作**；`session/fork-unavailable` 只在快捷键路径上报"缺一个完成的轮次"。Host Gateway 只为带结构化 `isDSHRemoteError` 标记的错误保留码，所以 `forwardFork` 把两者都按那个形状重新抛出（`forkRefusalFor`，`packages/local-plugin/src/mirror/refusals.ts`，与 `packages/local-plugin/src/remote/rename.ts` 处理被拒标题用的是同一机制），而不是重抛原始协议错误——后者会以 `gateway/internal` 到达并静默吞掉那个可操作的场景。聊天页脚自己的失败路径按 DSH 的设计保持静默（"fork 或子标题失败不改变源视图"），所以本地日志记下宿主机与原因。

### 这三个动作各自由哪一层证明

归档、重命名、fork 都遵守同一条规则（能转发就转发，不能就**让这次操作失败并说明原因**），而它们的验证也都在「机制」与「用户表面」两层上分开：

| 动作 | 单元/夹具 | 真主机无页面 | 真主机 + 真浏览器 |
|---|---|---|---|
| 归档 | `test/node/session-archive.test.ts`（远端先归档后删除影子、失败保留并通知、草稿只本地删除、能力门、远端归档/取消归档对同步的影响） | — | 验收场景清单以 `scripts/acceptance/scenarios/` 为准 |
| 重命名 | `test/node/remote-rename.test.ts`（转发、原样转发、收敛、空标题拒绝、被拒时不动本地、空白草稿先物化并复用同一远端与 delegate、并发与取消、能力与断连拒绝等）；`test/node/native-draft-title.test.ts`（原生草稿改名先创建远端、原日志无标题、首条提示复用同一镜像）；`test/node/title-service-real.test.ts`（真实标题服务入口早退与 Session 写入边界） | — | `session-row-rename`（行菜单改名，断言 `session/title` 事件来自远端日志） |
| fork | `test/node/remote-refusals.test.ts`、`mirror-subagent-start.test.ts`（边界翻译与两个拒绝码） | `test-e2e/session-fork.e2e.ts`（默认边界、显式 `atSeq`、两个拒绝码过线） | `session-fork`（`Ctrl+Shift+F`，断言远端恰好新增一个子会话） |

fork 是唯一三层都有的，因为它的失败模式恰好住在三层之间：本地切分对不对只有单测答得出，管道通不通只有 e2e 答得出，而「按了那个快捷键之后用户看到什么」只有验收答得出。另外两个不需要无页面的那一层，因为它们的实际写入就是一次请求，没有中间态可测。

**空白镜像行的重命名由独立适配层提供。** DSH 的空白行不开放行菜单或双击改名；`packages/local-plugin/src/client/mirrored-blank-title.ts` 对当前选中、`blank === true` 且宿主确认归属镜像的插件行提供本插件自己的 Rename 按钮和对话框，经 `sessions.using(...).binding.session.rename` 调用同样的远端先路径。已命名且已物化的当前行显示远端标题；未物化的插件草稿保留原生「新会话」文案但同样有重命名入口，提交后才在原本地 id 上物化并显示远端接受标题。原生工作站草稿（在镜像工作区目录直接生成、尚未经过插件）由 DSH 的菜单/快捷键入口处理；其客户端入口不在本适配层内。真实隔离主机 + Chrome 已覆盖插件草稿的焦点、Esc 恢复、成功标题和断连拒绝；已物化命名空白的重开显示、历史/搜索与首条提示复用仍有验收缺口，证据边界见[镜像会话标题的单一远端权威](../specs/2026-12-27-shadow-session-title-authority.md#验证与实施结果)。

## 9. 相关页

- 上行事件流、空洞的五态、挂在运行时内存里的序号映射与压缩卡片重建：[session-events.md](session-events.md#5-上行事件流与序号映射)
- Remote 命名空间分类、下行提示、审批桥与提问桥、斜杠菜单：[session-adapters.md](session-adapters.md)
- 协议权威（端点、信封、错误表）：[protocol.md](protocol.md)
- 锚点与工作区三态（镜像会话的 `cwd` 从哪来）：[workspaces.md](workspaces.md)
- 想改某处行为先看哪里：[architecture.md](architecture.md#6-想改某处行为看哪里)
- 镜像标题的单一远端权威、草稿物化次序、两层写入边界与当前空白镜像行的远端标题展示：[镜像会话标题的单一远端权威](../specs/2026-12-27-shadow-session-title-authority.md)
