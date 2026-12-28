# 上行事件流与压缩卡片

这页写给要改镜像读取路径的人：本地镜像怎样从远端拉取事件、两条流怎样与轮询分工、序号与洞怎样记在本机，以及一次 `/compact` 的卡片在什么条件下会在本地出现。三方状态、安全不变量、重放决策与副作用的分层、引用白名单和压缩台账见 [分布式日志投影协议](replay-protocol.md)；会话出生、门面 Agent、归档、重命名与 fork 见 [sessions.md](sessions.md)；下行提示、审批、命令与命名空间分类见 [session-adapters.md](session-adapters.md)。

## 本页导航

| 你要做什么 | 节 |
|---|---|
| 看两条流与一个 poll 的分工 | [§2](#2-前置两条流加一个-poll) |
| 改 token 流 | [§3](#3-token-流要自己的状态机) |
| 判断一次跟随贵不贵 | [§4](#4-一次跟随的成本) → [§7](#7-数值边界这条路径的成本上限) |
| 改游标、洞与序号映射 | [§5](#5-上行事件流与序号映射) → [§6](#6-序号映射表只属挂载运行时) |
| 查一次轮询走哪支 | [§8](#8-一次轮询的完整分支) |
| 改压缩卡片 | [§9](#9-压缩卡片的重建) |

## 1. 这页回答什么问题

本页只讲**读方向**：远端事件怎么变成本地可渲染的历史。四个判断贯穿这条路径：

- 语义事件流、瞬时 token 流和快照各自承载什么，为什么缺一不可；
- `lastSeq` 怎样随着追加前进，五种异常分别被记成什么、由谁处置；
- 远端 seq 与本地 seq 的映射为什么只属本次挂载运行时、重启后代价是什么；
- `/compact` 的替换卡片依赖哪些本地证据，证据不足时用户看见什么。

镜像的普通事件读路径只服务日志投影；少数由远端进程独占的状态不经过 `session.event-page` 或 SSE 事件流，而是由独立适配面读取（例如 `session.projections` 的远端 overlay 与 `session.goal-events` 的激活边），见 [session-adapters.md](session-adapters.md) 与 [protocol.md](protocol.md)。

总原则很直接：**本地只呈现远端已提交的事实；未能呈现的部分要么是设计上的过滤，要么留下记录。** 这条原则的推论在 [replay-protocol.md](replay-protocol.md#原理安全优先洞必须可见)。

## 2. 前置：两条流加一个 poll

读路径有两条流加一个轮询：

| 通道 | 内容 | 用途 |
|---|---|---|
| `GET /sessions/:id/events?cursor=N` | 已提交的语义事件（SSE），首帧是 `ready` | 追加进本地会话、驱动轮次状态 |
| `GET /sessions/:id/assistant-events` | 进程内的密集 token 帧 | 在事件提交前显示流式输出；只为当前可见的会话订阅 |
| `GET /sessions/:id?limit=N[&from=lastSeq][&includePending=1]` | 不带 `from` 取最新一页；带 `from` 取该序号起的前向一页；`includePending=1` 附带 pending | seed、冷会话、流修复、增量追平与队列刷新 |

三者不能互相替代：

- 只有语义流和快照能写本地日志，因为它们只承载已提交事件；token 帧描述尚未成为事实的输出，不能落盘，重建后也没有意义。
- 快照是修复断流的通道。一条 SSE 遇到空洞就结束，重试同一条流不会跨过空洞；快照则从远端日志重新取一段，不依赖流的游标状态。
- 首帧 `ready` 把“流已建立但暂时没有内容”与“流没有建立”分开；心跳帧带来的 `cursor` 让长时间沉默与断开可区分。

## 3. token 流要自己的状态机

assistant token 帧只服务当前屏幕。持久历史、`running` 与队列由主事件流和轮询负责。

**订阅随可见性走。** `MirrorRuntime.remoteLive` 记录最近一次挂载或轮询读到的远端 liveness；`#syncAssistantStream` 仅在 `!stopped && !disposed && remoteLive && isVisible(localSessionId)` 时启动或保留唯一的 assistant 流。可见性来自 `host/session/open/claim` 心跳写入的 `ClientClaimState`：一个上报在 `VISIBLE_SESSION_TTL_MS`（5 秒）内有效，页面前台时默认每 500 ms 上报一次；页面隐藏时 `promotion-poll.ts` 把上报间隔放宽到 5 秒。`reportVisibleSession`（包括传 `undefined` 表示离开）与每轮 `#poll` 都会对账可见性，切走或关闭标签页后流最迟在下一次心跳或轮询关闭。多个仍在上报的标签页各自对应可见会话，各自保持自己的流。

assistant 流自然结束或报错时，`#followAssistant` 把 `remoteLive` 置假，使可见性心跳无法每 500ms 重开一条失败流；下一次 `snapshot.live === true` 才恢复。因可见性丢失而 abort 不清 `remoteLive`，切回该会话可直接重开。远端 `followAssistantFrames` 只订阅后续帧，不重放进行中的 attempt；中途变可见的会话在下一步 `start` 或持久 assistant 消息前可能看不到已经产生的 token，这不影响持久历史。

**工具调用增量不外发。** `#followAssistant` 显式跳过 `tool-call-delta` 块：一次真正的工具调用由持久的 `assistant/message` 与 `tool/result` 结算，转发增量会让第二张卡片一直停在准备中。

**同一回合每一步只呈现一次。** `start` 帧的 `turn` 与 `step` 记入 `durableAssistantSteps`。某一步已从日志重放出来时，后续重连到达的 `start` 把 attempt 标为 `settled` 并跳过；只有实际发出过 `start` 且尚未结算的 attempt 才继续转出 chunk。

**结束帧等本地序号。** `outcome.kind === 'committed'` 的结束帧带远端 seq；`remoteToLocalSeq` 尚未有该条时，它进入 `pendingAssistantEnds`（上限 `PENDING_ASSISTANT_ENDS_LIMIT`，64，满了淘汰最旧条目），由 `#flushAssistantEnd` 在映射出现时改写为本地 seq 再发出，见 [replay-protocol.md 的事件判定](replay-protocol.md#事件到达后的判定)。非 committed 的结局不需要本地序号，直接发出。abort 或停止运行时会清空待发结束帧。

## 4. 一次跟随的成本

一个挂载会话便宜但不是免费，成本落在时间、并发和载荷三处。

**时间。** 每个运行时一个 `setTimeout`，由 `#schedule` 复用同一个句柄，每次轮询结束按 `mirrorPollDelayMs` 重装。SSE 当前流收到 `ready` 且没有结束、报错或因 gap 退出（`runtime.streamHealthy`），并且 `pollFailures === 0` 时，间隔为 `Math.max(5_000, mirrorPollMs * 4)`（默认 6 秒）的对账兜底；否则回到 `mirrorPollMs`（默认 1.5 秒），连续失败时每个失败再翻倍，上限 `POLL_BACKOFF_MAX_MS`（30 秒）。`#startStream` 收到 `ready` 重排为对账间隔，流退出的 `finally` 立即重排为快轮询；已停止或已销毁的运行时不再重排。追平的冷会话由 `#settleColdRemote` 调 `#haltRuntime` 标停，从此不被调度，也不计成本。

**并发。** `#polls` 是 `PollGatePool`（`packages/local-plugin/src/mirror/poll-gate.ts`）：每台主机先过 `PollGate`（`MAX_CONCURRENT_POLLS_PER_HOST`，2 道），再排到进程级 `PollGate`（`MAX_CONCURRENT_POLLS`，4 道）。每主机上限防一台慢主机的镜像占满全部进程车道、饿死别的主机；进程上限约束共享的事件循环与远端日志读。`#schedule` 与 `advance()` 都走这个池；`advance()` 把某个镜像立即推进一次，是测试夹具 `poll()` 的确定性入口。挂载时的 pending 刷新、队列变更后的刷新、实时流 `turn/end` 的刷新和公开 `forwardPending` 也取同一组车道；旧 agent 的 pending 回退在已持有的 poll 车道内顺序读取，不重新取门。

`PollGate.dispose()` 让已在跑的任务做完（它持有真实 I/O），让仍排队的任务永不启动并以 `undefined` 落定。后者的调用方是 `void` 定时器回调，避免拆卸时凭空制造未处理的 rejection。

**载荷。** 请求带 `limit: mirrorMaxEvents`（默认 2 000），稳态再带 `from=lastSeq` 只取尚未消费的前向增量；追平时 `events` 为空，突发超过单页时由后续轮询继续读取。映射表、已验证窗口与补取证明只在 `MirrorRuntime.replay` 的内存里，事件路径不产生记录文件写入：`#replaySnapshot`、`#followStream`、`#appendEvent` 与 `#poll` 都不写 `mirrors.json`。该文件（`MIRROR_VERSION=3`）只保存工作区绑定与测试可见性；记录写入只发生在工作区绑定变化、挂载和退役这类持久状态操作上，见 [session-events.md §6](#6-序号映射表只属挂载运行时) 与 [local-state-ownership.md §2.2](local-state-ownership.md#22-磁盘记录)。

## 5. 上行事件流与序号映射

游标推进的一条核心顺序在 `#followStream` 之前和 `#projectEvent` 之内：**先决定是否消费，再取数、追加，最后才推进位置。** `incoming` 小于 `lastSeq` 是重复（重连重放后缀，忽略且不报错）；大于 `lastSeq` 是空洞，SSE 结束，交给下一次快照；正好等于才进入追加。`#appendEvent` 发生在 `ReplayEngine.advance` 写 `lastSeq` 之前，所以失败的追加不会让游标越过没有落地的事件。

远端侧 `followLiveSession`（`packages/remote-agent/src/stream.ts`）同样维护游标：它先订阅 `session/event`，再读 `const liveEnd = session.seq`，然后回放 `snapshotEvents(startCursor, liveEnd)`；回放与实时队列都经同一个 `EventCursor` 判断 duplicate、gap 或下一条，gap 立即以 `end` 结束。所有 live follower 共用该服务的 `HeartbeatTicker`：首个订阅者启动唯一 interval，每个 follower 在 tick 时排入带自己 `cursor.next` 的心跳帧，最后一个退订时清掉 interval；其他 SSE 的 keepalive 不共享这个 ticker。

异常有五种，只有 duplicate 是静默的：

| 状态 | 条件 | 处置 |
|---|---|---|
| duplicate | `seq < lastSeq` | 忽略；这是正常重连的后缀重放 |
| gap | `seq > lastSeq`，或截断窗口首序号越过 `lastSeq` | 本地日志写 `gap` 洞并采用新的远端序号；SSE 结束，快照重放负责修复 |
| skipped event | 本地投影拒绝一条事件，或检查点、摘要因补取失败、不可表示、同 id 已被压缩抑制而被跳过 | 记入 `skippedRemoteSeqs`，位置前进；投影拒绝同时写 `event-skipped`，压缩相关的跳过只留日志与警告，引用被跳过 seq 的后续事件标为降级 |
| diverged | 快照游标和尾部都退到本地已镜像位置之后 | 停止跟随，保留本地历史，写 `diverged`；重新加工作区才会重建 |
| record behind | 本地日志在水位线以上已有远端内容 | 挂载时把地板抬到快照游标，写 `record-behind`，不重复追加 |

gap 与 record behind 由后续快照或挂载自动收敛；skipped 的缺失内容不会重试补回；diverged 只能重建影子。下面说明实现。

### 两条到达路径由一把锁串行

`#replaySnapshot`（轮询）与 `#followStream`（SSE）是两条独立异步循环，都往同一份本地日志投影。两条路径在判断某条事件尚未投影之后、写水位之前要 `await` 取变更摘要与附件字节；另一个循环可以在这个窗口处理同一个序号，并推进水位。结果是重复追加与把 `lastSeq` 写回更小值；`#detectDivergence` 的判断是远端游标是否倒退，看不见本地位移被写小。

`ProjectionLock`（`packages/local-plugin/src/mirror/projection-lock.ts`）按本地 Session id 每镜像一把，串行整段“决定 → 取数 → 追加 → 记账”，由 `#projectionStep` 进入；锁内先重读 `stopped`、`disposed` 与 `ReplayEngine.incoming`，再加锁后不能重入。链式 promise 按到达顺序执行，`finally` 释放，所以异常不会卡死后续步骤。快照循环的外层早退和流循环预检只省开销，重复与否由锁内的决定保证。两条路径共用 `#projectEvent`、`#advancePosition` 与 `#skipEvent`；纯谓词与窗口移动在 `packages/local-plugin/src/mirror/event-projector.ts`，服务负责执行 append、取数、错误和通知。

### `#reconcileMapping` 只在本地日志为空时把 `lastSeq` 归零

`#reconcileMapping` 在挂载时从映射表删掉本地序号已不存在的条目（`localSeq > lastLocalSeq`），保留其余条目；它只在本地日志一个节点都没有时把 `lastSeq` 与 `localSeqAtLastSeq` 归零，并对空日志重建整张表。非空日志上 `lastSeq` 不下调：它是重放地板，调低就会再次追加已有历史，而追加无法撤回。

空日志这一支由存活的 `#reattachExisting` 遇到：`#teardownStalled` 把仍存活的 Session 交给它，而它重挂时重放快照。正常新 seed 的 `#createSeeded` 已把事件种进 Session，本地日志非空，不走空日志归零。空的远端窗口不能被读成“没有进度”而随便回放；重放历史可能重复创建 `goal/change`，严格 goal 折叠会锁存错误。

### `localSeqAtLastSeq` 与"记录落后"

`MirrorRecord` 同时记 `lastSeq`（远端方向）与 `localSeqAtLastSeq`（推进到那一刻时本地日志的长度）。两者都只活在一次进程生命周期内，但新的运行时可以挂到同一进程里已持有内容的本地 Session 上（草稿物化复用的 Session，或停止的运行时在现有 Session 上重挂）。这时记录可能落后于已有日志。

`#mountRuntime` 调 `#transcriptBeyondRecord` 检查水位线之后新增的本地事件：若全是镜像自己可追加的类型（`isMirrorLocalAppend`、`MIRROR_LOCAL_APPENDS`），记录仍一致；发现第一个其他节点（例如已经存在的助手消息或工具调用），说明已有远端内容不在记录里，把 `lastSeq` 抬到 `Math.max(lastSeq, snapshot.cursor)`、把水位记到当前日志长度，并写 `record-behind`。这一段本地内容的远端序号没有逐条记下，所以用洞表示不确定，镜像继续跟随，不重放。

`isMirrorLocalAppend`（`packages/local-plugin/src/mirror/events.ts`）认的是：本插件自己的 `plugin:dsh-waypoint/` 命名空间、`local-only` 类型，以及 `MIRROR_WRITES_TOO` 里的重叠类型（`request/header`、合成 `compaction/end`）；完整清单是 `LOCAL_WRITE_REGISTRY`（`packages/local-plugin/src/mirror/replay/local-writes.ts`）。其他 owner 的 `plugin:` 记录是远端事实，不回绕成“本机可写”；`user/message`、`turn/end`、`model/selection` 只由远端重放，出现在水位线以上就证明记录落后。会话标题 `session/title` 与 `session/title-llm-request` 也不在本机可写名单里，只由远端日志经 `appendRemoteEvent` → `withRemoteTitleReplay` 的私有一次性授权追加并保留原来源；`installTitleWriteGuard` 拒绝其他本地 `append`，`installRemoteTitleServiceGuard` 让本机标题服务的 rename、自动回调与 fallback 对镜像早退。判成“本机可写”的代价是可能漏掉一次重复检测；反方向错了会把水位错误抬高、静默跳过真实远端事件，所以重叠名单只收真正由本机写的类型。

### 每个洞都落成一条记录

四类 `reason`（`gap`、`event-skipped`、`diverged`、`record-behind`）的占位记录都是本地 `plugin:dsh-waypoint/log-gap`，载荷是 `{ reason, fromSeq, toSeq }`；`event-skipped` 还带被拒事件的 `eventType`。写入由 `#noteGap`、`#noteSkipped`、发散分支与 `#transcriptBeyondRecord` 的挂载分支经 `#appendPlaceholder` 调用注入的 `MirrorRecordWriter`（生产实现是 DSH 的 `appendPluginRecord`），失败只降级为警告。记录写不出不能让镜像停，但也意味着下次重建前本地不再有洞的出处。压缩补取失败、摘要不可表示或同 id 已抑制时的跳过只经 `#skipEvent` 记入 `skippedRemoteSeqs` 并前进位置，不另写 `log-gap`，原因见对应警告与投影状态。

`event-skipped` 的作用域是一个事件：投影在某条事件上抛错时只把该条记入 `skippedRemoteSeqs`，继续处理后续事件。`#noteProjection` 补上另一类现象：事件推进了水位却没有在本地增长日志。已由 `#noteSkipped` 记录的 seq、按设计被过滤的 seq 不重复报；常规过滤记 debug，收到一个未列在 `INJECTED_CONTEXT_SOURCES` 里、却声明为常驻 `form` 的 `user/message` 时每个运行时警告一次，其他未知缺口警告并带事件类型与本地序号。

### 发散是唯一会让镜像停下的情况

`#detectDivergence` 要求同时满足 `lastSeq > 0`、`snapshot.cursor < lastSeq` 且 `snapshot.events.at(-1)?.seq ?? cursor - 1` 小于 `lastSeq - 1` 时才判定发散：单个较早的游标可能是截断窗口，尾部越过 `lastSeq` 仍能证明是同一段历史。判定后记 `runtime.diverged`，中止轮询、主事件流与 assistant 流，并通过 `#haltRuntime(runtime, true)` 上报 idle；本地历史保留，写 `diverged` 占位记录。此后运行时不再接受事件；重新加工作区或重新创建影子才会从远端的另一段历史开始。

### 三个远端失败场景要分开记

- **冷会话不能跟随。** 远端 `assertCanFollow` 在会话既不在内存也无法 resume 时拒绝 `session/not-live`。冷会话的日志可从磁盘读快照，所以镜像对它们只靠轮询追平；`#settleColdRemote` 读本地 `turnBoundaryState` 的 `openTurnStartSeq` 决定 `running` 与是否停止跟随，不合成事件。
- **冷会话可写。** 远端写路径会先 `resolveLiveAgent` 恢复会话，因此提示、模型、权限与审批能到达未加载的内存状态会话；写规则在 [session-adapters.md](session-adapters.md)。
- **中途重启留下未闭合轮次。** 远端轮次在重启后没有 `turn/end`。本地 running 只由重放的 `turn/start`/`turn/end` 驱动；投影仍显示开放轮次时，`#settleColdRemote` 记 `lastError = 'remote has no live log for an open turn; waiting for it to come back'` 并保留 running 与跟随；投影说没有开放轮次且 running 为真时，`#setRunning(false)`。只要 running 已经是假，`#haltRuntime(runtime, false)` 就在这两项判断之后标停并中止流。两种情况都不写日志事件：是否 idle 是报告状态，不是追加一条与真实事件同形的结束。

轮询失败只对 `session/not-found` 停止跟随，并且需要连续 `NOT_FOUND_STOP_STREAK`（2）次；单次可能是刚重启的宿主机或读写竞争。认证、传输与协议失败增加 `pollFailures` 并退避重试，因为它们在宿主机上修复后镜像要自己接上。`runtime.lastError` 保存上一轮消息，同一个失败重复时降为 debug，只有新失败才 warn。

### 冲刷不止一个调用者

冲刷和队列归远端 Agent 所有，本机没有本地队列冲刷循环。远端自己负责在轮次和步骤边界消费队列；远端 cancel 默认保留队列，所以本地 Stop 不清空它。本机只在几个点刷新远端队列答案，供坞显示与变更校验：

- 挂载时 `#refreshPending` 读一次，失败只记 debug；
- 每轮 `#poll` 在支持 `session.snapshot-pending` 时取随快照合并的 pending；缺少该能力的旧 agent 回退到同一车道内一次 `GET /sessions/:id/pending`；
- 每次队列变更成功后刷新一次，见 `applyMirrorQueueMutation`；
- 实时流来源的 `turn/end` 追加后刷新一次；快照重放里的 `turn/end` 不重复读，该轮 poll 已处理过。

每次读都递增 `pendingReadGeneration`，只有代次仍最新的响应能写入 `runtime.pending`，早先发起但迟到返回的 poll 不能盖掉较新的变更后答复。断开时 `pendingQueues` 返回 `undefined`，读路径回落到重放的 `inbox` 投影；远端接受的条目在写进日志前不可见。离线、草稿或缺少投影服务时，`createMirrorInbox` 返回空队列；它所有 mutator 都答 `false` 或 `[]`、`clear()` 为空操作，因为写入只由拥有队列的宿主机完成。

## 6. 序号映射表只属挂载运行时

`remoteToLocalSeq` 有两个消费者：fork 把本地边界翻译为远端 seq，压缩检查点把远端替换区间翻译成本地边界。它属于 `MirrorRuntime.replay`（`ReplayState`，`packages/local-plugin/src/mirror/replay/state.ts`）：

- **seed 挂载**：`#buildSeedWindow` 从过滤后的 seed 事件建立初始 `remoteToLocalSeq`，`#createSeeded` 用它给种下事件编号，`#mountRuntime` 把这张同一对象的表交给运行时。
- **随重放增长**：`#appendEvent` 追加后由 `ReplayEngine.recordProjected` 写入远端 seq → 实际本地 seq；被跳过的事件记进 `skippedRemoteSeqs`；`changesTurns`、`pendingAssistantEnds` 和 `CompactionLedger` 同属这份 `ReplayState`。
- **窗口状态**：`ReplayState` 还声明可选 `replayWindow` 与 `backfilledSpans`。当前 `#mountRuntime` 调 `createReplayState` 时不传 `replayWindow` 或 `backfilledSpans`，所以新挂载没有预先恢复的窗口，补取证明从空列表开始。`extendReplayWindow` 只在已有窗口上连续延长（`remoteSeq === window.last + 1`）；`adoptSnapshotSequence` 丢弃映射表中 `>= nextSeq` 的条目、对应的跳过集与待发结束帧，删除不早于 `nextSeq` 结束的整段 `backfilledSpans`（`range.last < nextSeq` 才保留），并把 `replayWindow` 清回 `undefined`。完整规则见 [replay-protocol.md](replay-protocol.md#决策与副作用分开)。

映射只随本次挂载消费过的事件增长。影子被删除或进程退出时，`ReplayState` 与本地 Session 一起消失；下一次同步为活跃的远端会话新建本地 id、从远端快照重新 seed，并建立一张与它配套的新表。`mirrors.json`（`MIRROR_VERSION=3`）不保存会话 id、`lastSeq` 或映射；`MirrorReplayWindows`（`packages/local-plugin/src/mirror/replay-windows.ts`）只转交 `MirrorRecordStore` 的记录读写与归档，不持有会话进度，也没有重放表的边车文件。

`#reattachExisting` 是同一进程内的重挂，不是从磁盘恢复映射：它用于仍存活的草稿物化，或运行时已停止而本地 Session 仍在 `#sessions` 里的镜像。它用 `new Map()` 挂载运行时，再 `#replaySnapshot` 重放快照后缀；既有的本地 Session 与事件保留，不从任何持久记录重建旧表。跨重启时这条路径拿不到 Session，走的新 seed 路径。

映射表只在本次挂载能够证明的范围内作答：

- **fork**：`#remoteBoundaryFor` 遍历 `runtime.replay.remoteToLocalSeq`，窗口有值（当前正常挂载为 `undefined`）时过滤窗口外条目。请求的本地 seq 正好有映射时取最大远端 seq；本地独有点（例如提问锚点或合成的压缩结束）取其中映射位置不高于请求点的最大远端 seq；无映射、镜像没挂载或已停止、或请求点在窗口之外时拒绝 `mirror/unsupported`（`forwardFork`）。无边界请求原样不带。详见 [sessions.md](sessions.md#边界翻译只有三种结果)。
- **压缩**：`spanInsideWindow` 在 `replayWindow` 为 `undefined` 时返回 `true`；有窗口时要求替换区间落在 `window.first..window.last`，或整段落在一个已证明的 `backfilledSpans` 区间。否则先尝试补取；补取失败才丢弃，不部分放置，见 §9。
- **快照重对齐**：`adoptSnapshotSequence` 清掉洞之后的映射和过期证明，再由后续快照重放重建。

### 为什么是内存表而不是每次轮询重建

映射必须保留两次轮询之间才发生的事件：一个 `/compact` 或一次 fork 的边界要在最新快照之外仍能翻译。表覆盖的是本次挂载实际消费的事件，因此随重放增长并只在影子存活期间存在；跨重启后新影子从远端快照重新 seed 一张新表。按位置配对（`local[i] ↔ remote[i]`）不成立：投影过滤、追加本地事件，两份日志的长度与偏移都不同。窗口为连续范围时，表内每个远端 seq 都有落点；有洞后的条目被删除，不会在缺口两侧给出看似连续的错位映射。

### 为什么窗口是"连续尾部"而不是"最近 N 条"

映射以远端 seq 为键，只有连续运行的一段才能把“每个远端事件都已在本地证明”说完整。`extendReplayWindow` 只接在 `window.last` 的下一条上延长，中间出现跳号就停止增长。若一个带洞的表被当成连续的，fork 边界可能落在一个看似对应、实际已偏移的事件上。当前窗口只存在于运行时内存且有值时连续；遇到洞或快照跳跃时 `adoptSnapshotSequence` 把它清空，补取证明也删掉跨洞的范围，消费方对无法证明的点拒绝或要求重新打开会话。

## 7. 数值边界：这条路径的成本上限

| 常量 | 值 | 定义处 | 约束的代价 |
|---|---|---|---|
| `mirrorPollMs` | 1 500 ms（可配 500–30 000） | `packages/local-plugin/src/config.ts` | SSE 健康且无失败时降为 `max(5s, mirrorPollMs × 4)` 对账；异常或失败回到基础间隔并按 `pollDelayMs` 退避，上限 30 s |
| `POLL_BACKOFF_MAX_MS` | 30 000 ms | `packages/local-plugin/src/mirror/service.ts` | 退避不会比可配的最慢轮询更慢；故障主机上的每个镜像在一分钟内尝试有限次 |
| `MAX_CONCURRENT_POLLS` | 4 | `packages/local-plugin/src/mirror/poll-gate.ts` | 进程级同时读取上限；调大更快排干等待队列，但增加事件循环与远端日志读负载 |
| `MAX_CONCURRENT_POLLS_PER_HOST` | 2 | `packages/local-plugin/src/mirror/poll-gate.ts` | 每主机车道隔离：一台慢主机的积压不能占满进程的 4 道、饿死别的主机 |
| `mirrorMaxEvents` | 2 000（可配 100–10 000） | `packages/local-plugin/src/config.ts` | seed 窗口、增量轮询单页上限与压缩补取预算；调大增加 seed、单页和突发的单次载荷 |

另有 `PENDING_ASSISTANT_ENDS_LIMIT`（64）限待翻译的 assistant 结束帧；`NOT_FOUND_STOP_STREAK`（2）限判定远端会话消失的连续 `session/not-found` 次数。数值的集中配置表见 [configuration.md](../usage/configuration.md)。

## 8. 一次轮询的完整分支

`#poll`（`packages/local-plugin/src/mirror/service.ts`）先检查 `runtime.stopped || disposed`，再读取本地 Session 是否存在。有存活的本地 Session 时，若主机广告 `session.snapshot-pending` 就取一个 `pendingReadGeneration` 并让 `#hosts.snapshot` 带 `includePending=1`；快照以 `limit: this.#config.mirrorMaxEvents` 读取，`lastSeq > 0` 才带 `from: lastSeq`。`lastSeq === 0` 不带 `from`，走最新尾页，绕开 seed 与 gap 边界。带 `from` 的一页是前向增量：`cursor` 仍是远端日志末尾；追平需等最后一页把 `lastSeq` 推到 `cursor`，页后仍有事件就由下一次轮询继续取。`truncated=true` 且首页晚于 `lastSeq` 时先记一个从旧 `lastSeq` 到首页前一位的 gap，再把位置与映射重对齐到首页。

1. **本地会话不见了**（`#sessions.get` 返回 `undefined`）：`#haltRuntime(runtime, false)` 标停并中止流，不再轮询；远端不动。
2. **快照显示发散**：`#detectDivergence` 记录 `diverged`、上报 idle、写占位记录并标停；本分支直接返回。
3. **重放快照。** `#replaySnapshot` 交给锁内 `#projectEvent` 逐条投影；完成后清 `pollFailures`、`notFoundStreak`、`lastError`。合并 pending 的响应只在代次仍是最新时写入 `runtime.pending`，缺 `pending` 只记 debug，保留上一份；旧 agent 在同一 poll 车道内 `#readPendingInLane` 顺序读一次 `/pending`，读取失败也只记 debug，不影响 poll 成功。`lastSeq` 与映射只在内存变化，`record.updatedAt` 若随位置改变只是内存诊断时间戳，不写 `mirrors.json`。
4. **冷且已追平**（`!snapshot.live && lastSeq >= snapshot.cursor`）：`#settleColdRemote` 读本地 `turnBoundaryState`。`openTurnStartSeq == null` 时若 `running` 为真就 `#setRunning(false)`，随后 `#haltRuntime(runtime, false)` 标停并中止两条流；`openTurnStartSeq` 是数字时保持 `running`，只把 `lastError` 写成等待远端活日志。`snapshot.live === false` 还会让 `#syncAssistantStream` 关闭 assistant 流。
5. **仍是活的**：`runtime.remoteLive = true`，`snapshot.live && !stopped` 时 `#startStream`（已有流不重开）；`#syncAssistantStream` 只对可见会话打开 token 流。两者各自在 stopped 或 `disposed` 时不启动。
6. **每轮末尾**：位置若变则内存 `updatedAt` 更新；`#noticeLatchedGoal` 读一次投影；最后 `#schedule` 重排下一次轮询（仅 `#haltRuntime` 停下的不重排）。挂载、队列变更和实时流 `turn/end` 的独立 pending 刷新走 `#refreshPending` 与同一 `PollGatePool`。

失败分支按“什么算终于”分档：只有连续两次 `session/not-found` 才永久停止，其他失败退避后自行重试；任何非最终失败都会重排。冷且已追平是唯一正常主动停止的路径；一次新提示的 `#sendPrompt` 会清 `stopped`、`lastError` 并重新 `#schedule`，使已结束的冷会话可以被继续。冷会话等待开放轮次时保持 `running` 与调度，不伪造 `turn/end`。

## 9. 压缩卡片的重建

镜像会话里的 `/compact` 渲染一张压缩卡片。卡片不是本地重新摘要，而是从重放证据重建一条本地表面替换。压缩事务的多事件状态机与补取原则主讲在 [replay-protocol.md](replay-protocol.md#压缩事务为什么要有显式状态机)，本节说明本地何时能看见卡片以及证据不足时的结果。

### 一次压缩事务在远端长什么样

远端压缩成功会留下：`compaction/start` 事务锁；携摘要文本、`rawOutput` 与 token 记账的 `compaction/summary`；一条 `surfaceOp` 为 `{ op: 'replace', startSeq, endSeq }`、`source.kind` 为 `'compact-checkpoint'` 的 `user/message`；以及 `compaction/end`。聊天命令节点通过 `compactSource` 读这条替换消息构造卡片，`sourceEventSeqs` 指向摘要。前两者是远端账，本地需要的是能让本地表面投影接受的一次替换。

### 什么过桥，什么不过

| 远端事件 | 本地处理 | 依据 |
|---|---|---|
| `compaction/start`、`compaction/end` | 作为 `bookkeeping` 重放，不产生对话节点 | 客户端 `trajectory-compaction` 与 `stats-compaction` 需要 `start` 角色；镜像自己不压缩，这把锁在本地没有调用点。desktop profile 的 `product-analytics` 会因此把远端压缩再计入本地埋点，是冗余计数而非状态错误 |
| `agent/inbox/spliced` | 作为 `bookkeeping` 重放 | 队列的持久历史，`inbox` 投影按精确 splice 折叠；丢弃或本地改写会让镜像显示远端没有的队列 |
| `compaction/summary` | 重放；`trimmedCompactionSummary` 只保留 `rawOutput` 里的 `reasoning` 块 | 摘要文本、`shadowedTokenCount`、`provider`、`model`、`usage` 原样保留；`text` 块不复制成第二份摘要。没有 reasoning 时连 `llmStreamCall` 一起删，避免出现声称流式调用却没有输出的非法联合形状 |
| 检查点 `user/message` | 可放置时作为 `replace` 重放 | 它是真正的表面替换，不是注入；`isInjectedContext` 对 `user/message` 先认检查点再判来源，不能把共享 `surfaceOp` 形状当注入 |
| 注入上下文 | 丢弃 | 指令、运行时上下文、技能目录与正文、时钟、提醒、`@` 引用、目录变更等不为本地重建 |
| 自动轮次与注入触发器 | 重放 | goal、tool-goal、agent-message、team-message、subagent-settled、subagent-report、webhook、schedule、tool-jobs、cordis-host-runner、retry 等是对话；按“来源不是 user 就丢”会失去 goal 轮次计数与可见卡片 |

丢弃清单是 `INJECTED_CONTEXT_SOURCES`（`packages/local-plugin/src/mirror/events.ts`）加结构规则 `source.form` 为 `instructions`、`catalog` 或 `snapshot`。名单外保留，包括本版本没见过的来源；`mirror-event-roles.test.ts` 断言自动轮次、未知来源与常驻 form 的边界。白名单为什么长这样见 [replay-protocol.md](replay-protocol.md#原理安全优先洞必须可见)。

### latch 后的处理：报告一次

严格折叠如 `@deepseek-ai/dsh-goal` 遇到第一份折不进去的输入就锁进 `failure`，之后同一会话的追加不再更新投影。镜像自己的过滤器负责不制造这种输入；当折叠仍因本地可观察的 `goalProjectionState(...).failure` 停下时，挂载与每轮 `#poll` 的 `#noticeLatchedGoal` 只做一件事：每个 runtime 通过 `latchedGoalNoticed` 报一次 `mirrorGoalLatched`，不合成缺失事件、不自动重建、不换掉用户正看的会话 id。完整约束、重开与重建的差别以及仍失败的代价见 [local-state-ownership.md §5](local-state-ownership.md#5-一个关键约束案例goal-锁死)。

### 区间在本地编号里算

远端替换区间要变成本地边界才可用于本地表面。`remapRemoteEvent` 翻译信封的 `sourceEventSeqs`，payload 内同日志引用由 `replay-references.ts` 的 handler 表翻译；本机没有同一日志引用的普通数字（回合号、计数、工具参数）不动。`localSpan`（`packages/local-plugin/src/mirror/events.ts`）取远端区间内所有已映射事件的最小与最大本地 seq；这对边界是本地表面实际持有的交集。压缩摘要的 `shadowedSeqs`/`shadowedRange` 在 `remapEventData` 后成为本地编号；摘要的 `sourceEventSeqs` 才指向其摘要事件。翻译不认识的引用会让事件不可表示，见 `unrepresentableRemoteEvent`。

### 为什么区间是交集，而不是一对端点

远端压缩区间的端点是普通表面事件，也可能是镜像不复现的注入消息。要求两个远端端点都在本地映射上，会在压缩恰好跨过被过滤消息时丢掉本可呈现的卡片。因此替换范围取本地日志真正持有的最小与最大本地序号：

- 交集非空但比远端区间短是正常结果：摘要替代的是这份本地日志持有的那段历史；把范围扩到远端端点会替换本地根本不存在的节点，表面投影把这种替换当成删除。
- 交集为空表示镜像没有复现这段历史的任何节点，只有此时才丢弃检查点，不降级为 `append`。追加后的检查点不再是替换，`compactSource` 不再认识它，摘要会显示成普通用户气泡，比只有命令行更差。
- `surfaceOp` 的本地边界在计算 `localSpan` 时直接来自映射表；下发前不需要二次翻译。

### seed 与流式的差别

seed 和流式掌握的信息不同：seed 没有活动映射表，只有快照窗口与过滤后的表；流式有刚被事件推进的映射与运行时补取预算。两条路径都先取数、再投影，并共用同一张 `session.event-page` 分页路由、同一个 `mirrorMaxEvents` 预算和同一个审计引用表。

**seed。** `#ensureMirrorOnce` 先取 `#hosts.snapshot`，再依次经过 `#deepenSeedWindow`、`#mergeCompactionSpansIntoSeed`、`#buildSeedWindow` 与 `#createSeeded`：

- `#deepenSeedWindow`（`packages/local-plugin/src/mirror/service.ts`）在快照 `truncated` 且事件数少于 `mirrorMaxEvents` 时向后翻页，直到补够配置预算或远端没有更多事件；`session.event-page` 是支持线的必需能力，缺失时以 `outdatedAgent('seed history read')` 明确拒绝，不保留被截断的历史。
- `#mergeCompactionSpansIntoSeed` 在 `#buildSeedWindow` 之前扫描快照里的检查点、`compaction/summary` 与 `compaction/prune`，找出 `shadowedRange` 或检查点替换区间缺失的远端 seq；在总预算内按 run 取页、按 seq 排序合并，再让 `seedWindow` 重算完整轮次起点。若轮次边界落到区间起点之后或预算不足，继续丢弃该事件，不声称拥有残段。
- `#buildSeedWindow` 先过滤 `isInjectedContext` 与 `eventRole === 'local-only'`，再用 `seedableInboxEvents` 丢掉从空队列无法顺序折叠的 `agent/inbox/spliced`（截断窗口可能留下出队 splice 而切掉入队 splice，DSH 会把整份 seed 判为非法）。然后用 `seedMap` 判断每个检查点的 `localSpan`，交集为空就丢弃；对剩余候选判断 `unrepresentableRemoteEvent`，摘要无法表示时把该 id 加入抑制集合并过滤掉同 id 余下事件。`toSeedEvent` 把普通替换降级为 `append`，只把 `localSpan` 非空的检查点保留为 `replace`；远端 `ignorable: true` 插件记录带着标记种下。seed 不发出逐事件事件，因此附件字节由 `seedAttachments`、变更摘要预热由 `seededChanges` 与 `#prefetchTurn` 在创建或挂载之后显式补上。远端标题事件（`session/title`、`session/title-llm-request`）按普通远端事件随快照 seed，本地没有它们之外的标题写点；镜像写入由 `#createSession` 安装的 `installTitleWriteGuard` 与 `sessionTitle` 服务上的 `installRemoteTitleServiceGuard` 两层把关（[replay-protocol.md](replay-protocol.md#本地写入的身份)）。

**流式。** `#projectEventLocked` 遇到未被抑制的 `compactionId` 事件时先检查补取条件：摘要或 prune 的 `shadowedSeqs` 有缺项，或者检查点的替换区间未能解析、不在窗口/已证明范围内且不在 `backfilledSpans` 内，就在同一把投影锁内调 `#backfillCompactionSpan(runtime, event)`。补取过程：

1. `compactionSpanOf` 取远端替换区间或 `shadowedRange`；区间内若含故意跳过的 seq，直接失败。为压缩而缺的 seq 超出 `mirrorMaxEvents` 或缺失 run 无法连续覆盖整个区间时返回 `false`。
2. `#fetchRemoteSpanEvents` 按缺失的连续 run 取页。缺 `session.event-page` 时抛 `outdatedAgent('compaction history read')`；抓取失败、空页、不前进、不连续或预算不足都不返回部分结果。取完之后逐 seq 核对区间是否全部已存在或已取回。
3. 用过滤后的暂存事件计算本地交集：只留 `!isInjectedContext(event) && eventRole(event.type) !== 'local-only'` 且可表示的事件；注入上下文、本插件本地记录、不可表示的事件不会放进去。若仍没有任何可替换的本地节点，返回 `false`。随后在追加**之前**为这些事件预取变更摘要与附件；任一取数失败则整段不追加。
4. 逐条 `appendRemoteEvent` 并记账。追加中途失败时，已经落地的连续前缀保留（`#markPlaced` 更新本地水位，若在首条之后则记录从 `span.startSeq` 到失败前一条的已证明区间），返回 `false`；没有落地任何节点时不改证明。全部成功后 `#markPlaced`，`#recordBackfilledSpan` 把整段远端区间并入 `runtime.replay.backfilledSpans` 并按相接范围合并。
5. 补取返回 `false` 时，摘要走 `#suppressCompaction` 追加合成错误 `compaction/end` 并抑制同 id；其他事件直接 `#skipEvent`。检查点被 `skipped` 丢弃，不放在残缺区间上；摘要被抑制后同 id 的后续事件不再产生卡片。返回 `true` 则继续正常路径 `#appendEvent`，`remapRemoteEvent` 给出 `localSpan` 的 `replace`。`#spanAlreadyBackfilled` 防止同一已证明区间再次补取或重复追加。

两条路径的运动差别：seed 决定窗口能否证明区间并在创建 Session 前合并；流式决定本次挂载的映射能否证明区间并在锁内补进当前表。`backfilledSpans` 是只在内存的范围清单，`adoptSnapshotSequence` 只保留完全早于新位置的证明；更早的区间在外层失效时仍按普通窗口规则处理。

### 压缩之后镜像还看得见什么

卡片是否出现由本机持有的证据决定：

| 本地条件 | 结果 |
|---|---|
| 检查点区间与本地日志有交集、可表示且能被当前窗口或补取证明 | 卡片：摘要替代本地那段历史 |
| 区间与本地日志无交集 | 若补取后本地能持有可替换节点且整段在预算和连续分页内，卡片；否则只有命令行 |
| 区间非空但伸到当前证明范围之外 | 补取完整成功并在 `backfilledSpans` 内，卡片；补取失败则检查点被丢弃，不部分替换 |
| 摘要不可表示 | 本地追加固定错误文本的 `compaction/end` 关闭已打开的事务，同 id 后续事件不产生卡片 |
| 补取失败、预算不足、区间不连续或含已跳过的 seq | 当前事件被当跳过；若它是摘要，还关闭并抑制该事务；只有命令行，不部分替换 |
| 远端 agent 早于压缩事件支持 | 远端从不发这些事件，本地自然只有命令行；缺席本身就是协商，没有单独的压缩能力门 |

## 10. 相关页

- 会话出生、门面 Agent、归档/重命名/fork：[sessions.md](sessions.md#3-门面-agentremotemirroragent)
- 下行提示、命名空间分类、审批桥与提问桥、斜杠菜单：[session-adapters.md](session-adapters.md)
- 协议权威（`session/not-live`、游标规则、数值边界）：[protocol.md](protocol.md#101-游标规则)
- 被架构决定的边界：[architecture.md](architecture.md#4-被架构决定的边界)
