# 上行事件流与压缩卡片

这页写给要改镜像读取路径的人：本地镜像怎么从远端把事件拉过来、序号怎么对齐、一个洞为什么必须写下来而不是跳过、序号映射表为什么只活在挂载运行时里，以及一次 `/compact` 的卡片怎么从重放证据里重建。背后的三方状态原则、崩溃窗口和版本契约先看 [分布式日志投影协议](replay-protocol.md)。

## 本页导航

改这条路径之前先建立成本模型，再动状态机。

| 你要做什么 | 节 |
|---|---|
| 先看两条流与一个 poll 的分工 | [§2](#2-前置两条流加一个-poll) |
| 改 token 流 | [§3](#3-token-流要自己的状态机) |
| 判断一次跟随贵不贵 | [§4](#4-一次跟随的成本) → [§7](#7-数值边界这条路径的成本上限) |
| 改序号映射 | [§5](#5-上行事件流与序号映射) → [§6](#6-序号映射表只属挂载运行时) |
| 查一次轮询在某个状态下走哪支 | [§8](#8-一次轮询的完整分支) |
| 改压缩卡片 | [§9](#9-压缩卡片的重建) |

## 1. 这页回答什么问题

镜像的写方向（提示、审批、命令）在 [session-adapters.md](session-adapters.md)；会话的出生（seed、门面 Agent、归档重命名 fork）在 [sessions.md](sessions.md)。本页只讲**读方向**：远端的事件怎么变成本地可渲染的历史，以及这条路径上四个必须记录的判断：

- 两条流 + 一个 poll 各自管什么（为什么不能只留一条）；
- 游标推进的规则，以及"空洞"的五种状态（只有一种是静默的）；
- 远端 seq ↔ 本地 seq 的映射表为什么只属内存里的挂载运行时、不落盘也没有边车；
- 压缩（`/compact`）的卡片为什么必须由重放证据重建，且替换区间只能取交集。

一条贯穿全页的原则先说在前面：**远端是权威，但"权威"不能意味着在不告诉用户的情况下替换掉他已经读过的对话**。本页的多数取舍都是这条原则的推论。第二条原则同样重要：**这条路径上不存在"什么都没发生"**——要么有一条事件，要么有一条解释这件事缺失的记录。

## 2. 前置：两条流加一个 poll

读路径同时有两条流加一个轮询：

| 通道 | 内容 | 用途 |
|---|---|---|
| `GET /sessions/:id/events?cursor=N` | 已提交的语义事件（SSE），首帧永远是 `ready` | 追加进本地会话、驱动轮次状态 |
| `GET /sessions/:id/assistant-events` | 进程内的密集 token 帧 | 让本地 UI 在事件提交之前就能显示流式输出；只在会话位于当前客户端的可见 claim 窗口内时订阅 |
| `GET /sessions/:id?limit=N[&from=lastSeq][&includePending=1]` | 不带 `from` 是最新一页；带 `from` 是从该序号开始的前向一页；`includePending=1` 在同一次响应附带 pending | seed、冷会话、流修复、增量追平与队列刷新 |

三者不可互相替代，理由各不相同。语义流是**唯一**能写进本地日志的东西——它承载的是已经提交的事件。token 帧不能落盘，因为它描述的是尚未成为事实的输出；重放它会让一份"提交了什么"的日志混进"某时刻渲染了什么"，而后者在一次重建之后毫无意义。快照则是**唯一**能修好一条断掉的流的通道：一条流断了之后重试同一条流只会再断一次（见 §5），而一份全新快照不依赖任何游标状态。

首帧永远是 `ready` 这一点值得记住：它让客户端能区分"流建立了但没有内容"与"流没建立"，而这两种状态在 UI 上都表现为一片空白。

## 3. token 流要自己的状态机

token 流看着像"把帧转给 UI"，实际有订阅时机与三条状态规则，每一条都对应一种可见的错。

**订阅跟着可见性走，而不是跟着 live 走。** 持久历史、`running` 与队列都由主事件流和轮询承载，assistant token 帧只是给当前屏幕看的瞬时输出；没有客户端看着一个会话时，订阅它只会白占一条隧道连接和远端的 `agent/assistant-stream` 监听。`MirrorRuntime.remoteLive` 记录最近一次挂载/轮询看到的远端 liveness，`#syncAssistantStream` 只在 `!stopped && remoteLive && isVisible(localSessionId)` 时打开唯一的 assistant 流。可见性来自 `host/session/open/claim` 心跳的 5 秒 TTL：每次 `reportVisibleSession`（包括 `visibleSessionId === undefined`）与每轮 `#poll` 都会对账一次，所以切走或关闭标签页后，流最迟在下一次心跳或下一轮对账轮询关闭。流自然结束或报错会把 `remoteLive` 置假，避免可见心跳每 500ms 重开失败流；下一次 `snapshot.live === true` 才恢复。因可见性丢失而 abort 不清 `remoteLive`，切回该会话可立即重开。多标签页下每个仍在上报的可见会话都保持自己的流。远端 `followAssistantFrames` 只订阅后续帧、不重放进行中的 attempt，因此中途可见的会话在下一步 `start` 或持久 assistant 消息之前可能看不到此前已产生的 token；这与隐藏会话原本无法展示瞬时帧的最终结果一致，不影响持久历史。

**不能转发工具调用的增量。** `tool-call-delta` 块被明确跳过（`#followAssistant`，`packages/local-plugin/src/mirror/service.ts`），因为一次真正的工具调用由"持久的助手消息 + `tool/result`"这一对来完成；转发增量片段会让第二张卡片卡在"准备中"，而持久的结算只替换第一张。

**同一轮同一不能发两遍。** 每条 `start` 帧带 `turn` 与 `step`，而这个键被记在 `durableAssistantSteps` 里。如果一个步骤已经从日志重放出来了（一次重连就会这样），`start` 只把尝试标为 `settled` 然后跳过——否则用户会看到同一段输出出现两次，一次来自流、一次来自日志。

**结束帧要等本地 seq 就位。** 一次 `committed` 的结局携带一个**远端** seq，而本地序号映射可能还没到那一条——`turn/end` 的追加与流是两条并行的路径。所以映射不到时结束帧进 `pendingAssistantEnds`，等 `#flushAssistantEnd`（`packages/local-plugin/src/mirror/service.ts`）在映射出现时补发。原样用远端 seq 发出去，客户端会跟随一条本地不存在的事件。

这三条规则的共同形状是：**流是增量的、日志是权威的，所以流必须能"等一等"权威**。一条流自己不能决定"这一步已经结束了"，它只能声明一个意图，然后由日志确认。

跟随本身是教科书式的游标推进（`#followStream`，`packages/local-plugin/src/mirror/service.ts`）：

```ts
if (event.seq < runtime.record.lastSeq) continue
if (event.seq !== runtime.record.lastSeq) {
  runtime.lastError = `remote event gap at ${event.seq}, mirror ${runtime.record.lastSeq}`
  return
}
this.#appendEvent(runtime, event)
runtime.record.lastSeq = event.seq + 1
```

三点值得注意。第一，`seq < lastSeq` 是**忽略而不是错误**：重连会重放后缀，重放是常态，把常态当异常会让日志充满噪声、并训练读者忽略真正的告警。第二，`#appendEvent` 在**推进 `lastSeq` 之前**调用，所以一次失败的追加不会让游标越过没落地的事件——这个顺序是崩溃安全的最小要求。第三，空洞不靠重试修复，流直接**结束**，修复交给下一次 `#poll` 的快照重放（`#replaySnapshot`，`packages/local-plugin/src/mirror/service.ts`）。

同一条规则在远端侧也实现过一次（`followLiveSession`，`packages/remote-agent/src/stream.ts`），那里它先订阅、再读长度，于是"快照与订阅之间被追加的那条事件"不会丢。两边实现同一条规则不是重复，而是两侧各自持有半个状态：远端持有内存里的日志，本地持有投影的游标。任何一侧单独修都不能自洽。

远端那一半的细节值得逐条对照，因为它把"空洞"这个抽象概念落成了三个具体动作：

- `const liveEnd = session.seq` 在**订阅之后**才读。顺序反过来就会丢掉那中间被追加的事件，而丢掉一条事件的后果与空洞完全相同。
- 回放区间用 `snapshotEvents(startCursor, liveEnd)`，而循环里同时判 `seq < cursor.next`（重放，跳过）与 `seq > cursor.next`（空洞，立即 `end` + `return`）。
- 活事件走同一个 `cursor.inspect`，`duplicate` 直接跳过、`gap` 结束流。**两条路径共用同一个游标对象**，所以"回放与实时之间"没有第二套判断，也就不可能有第二套分歧。

心跳帧也带 `cursor`，所以一个长时间没有事件的流仍然能让客户端确认游标没动——这与"首帧 `ready`"是同一个目的的两半：让沉默与断开可区分。远端所有 live follower 共用 `RemoteAgentService` 的一个 `HeartbeatTicker`：第一个订阅者启动唯一的 interval，每个 follower 的闭包按自己的 `cursor.next` 入队，最后一个退订时清除；其他 SSE 的 keepalive 不在这个 ticker 里。

`#appendEvent`（`packages/local-plugin/src/mirror/service.ts`）维护两件事：本地序号映射表，以及由 `turn/start`/`turn/end` 驱动的 running 标志。队列**不在**这里推进——它属于远端 Agent 的收件箱，重放的 `agent/inbox/spliced` 与 pending 读到的远端答案才是这一侧持有的全部（见 [sessions.md](sessions.md) §3）。只有来源是实时流的 `turn/end` 会额外触发一次受门控的 `#refreshPending`；快照重放里的 `turn/end` 不重复读，因为该轮 poll 已经处理过 pending。

## 4. 一次跟随的成本

一个挂载的会话便宜但不是免费，三项成本落在三个不同的地方。

**时间**：每个挂载会话一个 `setTimeout`，每次轮询结束时由 `mirrorPollDelayMs`（`packages/local-plugin/src/mirror/service.ts`）重新装填。SSE 当前流已收到 `ready` 且未结束/报错/因 gap 退出（`runtime.streamHealthy`）并且 `pollFailures === 0` 时，间隔降到 `Math.max(5_000, mirrorPollMs * 4)`（默认 6 s）作为对账兜底；否则回到 `mirrorPollMs`（默认 1.5 s），宿主机持续失败时再经 `pollDelayMs` 加倍，上限 `POLL_BACKOFF_MAX_MS`（30 s）。`#startStream` 收到 `ready` 会把 timer 重排为对账间隔，流结束/报错/gap 的 `finally` 立即重排为快轮询；已停止或已销毁的 runtime 不重排。它会自己停——一个完全追平的冷会话把 `runtime.stopped` 置位，从此不再被调度——所以侧栏里已经结束的会话在进程运行期间不产生成本。`#schedule` 是唯一装填定时器的地方，而且它复用同一个句柄：每个运行时一个定时器，而不是每个等待理由一个。否则更早的句柄会被遗弃——进程运行时看不见，但 `dispose` 只清最后一个，于是一个遗弃的定时器活得比镜像还久，在工作做完后又把进程撑住一整个轮询间隔。

**并发**：每个定时器回调若各自开一个 `snapshot` 请求，一台主机上的 N 个会话在同一瞬间就是隧道上的 N 次读；这种拥塞随后表现为超时、退避、以及一个"看起来卡住"的镜像——它其实是忙，不是坏。`#polls` 是 `PollGatePool`（`packages/local-plugin/src/mirror/poll-gate.ts`）：每台主机先过自己的 `PollGate`（上限 `MAX_CONCURRENT_POLLS_PER_HOST`，值为 2 道），再排到进程级 `PollGate` 的 `MAX_CONCURRENT_POLLS`（值为 4 道）之后。每主机 2 道防止一台慢主机上的几十个镜像占满全部进程车道、把别的主机的轮询饿死；进程级的 4 道仍限住共享的事件循环与远端日志读负载。`#schedule` 是定时器的唯一调用者，但**它并不是 `advance()` 的调用者**：`advance()` 按需把某个镜像推进到当下，只有测试会调它（`mirror-fixture.ts` 的 `poll()`，以及各镜像套件里的直接调用）。它**照样经过同一个 `PollGatePool`**。支持 `session.snapshot-pending` 的主机在 snapshot 响应里合并 pending；旧 agent 的回退 pending 读取复用同一条 poll 车道，不重新取门。挂载、队列变更和实时流 `turn/end` 的独立 pending 刷新与公开 `forwardPending` 也通过同一 `PollGatePool`，因此没有绕过车道的 pending 请求。

`PollGate.dispose()` 的语义也值得记住：一个已经在跑的任务被留着跑完（它持有真实 I/O，结果仍然有用），而一个还在排队的任务永不启动，其 promise settle 为 `undefined`。那个 `undefined` 正是 promise 类型是可选的原因：调用方是 `void` 定时器回调，在拆卸路径上凭空造一个 rejection 会变成未处理的 rejection，而在 `--unhandled-rejections=throw` 下它会在进程本该干净退出时结束它。

**内存与载荷**：一次轮询请求的 `limit` 是 `mirrorMaxEvents`（默认 2 000），但稳态请求还带 `from=lastSeq`，远端只返回尚未消费的前向增量；追平时 `events` 为空，突发超过单页时由后续轮询接着取。远端 seq → 本地 seq 的映射与已验证窗口（`remoteToLocalSeq`、`replayWindow`）是 `MirrorRuntime.replay`（`ReplayState`，`packages/local-plugin/src/mirror/replay/state.ts`）的字段，只活在本次挂载运行时的内存里；它们不写进 `mirrors.json`，也没有边车文件。`mirrors.json` 只保存工作区绑定与 `testHidden`，不承载任何会话进度。影子被删除或进程重启后，旧本地 Session 与映射一起消失，下一次同步从远端快照重新 seed 一个新本地 id 与一张新表。

因此事件路径不产生任何记录写入：`#replaySnapshot`、`#followStream` 与 `#appendEvent` 不调用 `#saveCritical`、不触碰 `mirrors.json`；`#poll` 也不会仅因为 `lastSeq` 推进而写文件。写入只发生在工作区绑定变更、挂载与退役这类真正改变持久化文档的操作上。映射只随本次挂载消费过的事件在内存里增长，并随影子删除释放。

## 5. 上行事件流与序号映射

一个洞必须写下来，而不是跳过。这里有**五**种状态，只有一种是静默的：

| 状态 | 条件 | 镜像怎么做 |
|---|---|---|
| duplicate | `seq < lastSeq` | 忽略——重连会重放后缀 |
| gap | `seq > lastSeq` | 记录这个洞，然后采纳新的序号 |
| skipped event | 本地投影拒绝了某一条事件 | 记录是哪个类型，继续走 |
| diverged | 快照的游标落在已镜像日志的后面 | 停止跟随，保留历史 |
| record behind | 对话里持有超过 `localSeqAtLastSeq` 的远端内容 | 把地板移过去，记录这个洞 |

前两态是纯序号比较；后三态只有当本地日志与远端日志被放在一起看时才出现，这也是它们容易被漏掉的原因：只看一条流，它们都不存在。

五态之所以必须分开，是因为它们的**修复方式**互不相同，把它们压成一类会导致错误的处置：

| 状态 | 能自动修复吗 | 修复者 | 再发生意味着什么 |
|---|---|---|---|
| duplicate | 是，什么也不用做 | 无 | 正常，重连的副产品 |
| gap | 是 | 下一次快照 | 协议或窗口边界的变化，不是故障 |
| skipped event | 部分：那条事件永久丢了 | 无（记录本身就是处置） | 投影与远端事件形状不再匹配，需要改代码 |
| diverged | 否 | 只有用户重新加工作区 | 同一个会话 id 下面是另一段历史 |
| record behind | 是，但代价是记一个洞 | 下一次挂载 | 一次丢失的写，或一次在别处发生的重建 |

`skipped event` 与 `record behind` 是这张表里最容易被误判的两个：前者看起来像"暂时失败、稍后重试"，但它不会被重试；后者看起来像"数据损坏"，但它其实是一次 fail-soft 写的正常后果。两者都靠记录而不是靠重试处置，这正是它们被写进日志而不是被写进一个重试队列的原因。

一个洞结束的是**流**（`#followStream`），修复是下一次快照：`#replaySnapshot` 采纳快照的序号（`#adoptSnapshotSequence`，`packages/local-plugin/src/mirror/service.ts`）并从它重建映射（`#reconcileMapping`），而不是抛出。在这里抛会让 `#poll` 永远重放同一份快照，每个 tick 报同一个空洞——一个"看起来一直在修、其实一步没走"的状态。

`#adoptSnapshotSequence` 的动作是**删掉**所有落在洞之后的映射条目：那些条目描述的节点，镜像无法证明仍在本地表面上，而洞之上的快照会重建它们。删而不是留，是让这个过程收敛而不是在两个位置之间来回振荡的原因。

被截断窗口还有一条单独的路径：如果快照带 `truncated=true`，而它的首事件 seq 已经越过 `lastSeq`（无 `from` 的尾部窗口，或 `from` 请求的起点已不在远端可读窗口内），那么中间那段从未被看见过——`#replaySnapshot` 先记一个 `gap`（从 `lastSeq` 到首事件前一位），再把地板直接移到首事件。这个分支不经过"逐条比较"，因为那段事件根本不在窗口里，一条也拿不到。

快照重放在循环开头直接跳过 `seq < lastSeq` 的已消费事件，不再为它们进入 `#projectEvent` 的投影锁或构造 `ReplayEngine`（`#replaySnapshotLocked`，`packages/local-plugin/src/mirror/service.ts`）。这条早退只负责省掉重复开销；锁内的 `incoming` 检查仍是正确性底线。旧远端忽略 `from` 而继续返回整段尾部时，重复事件也只走到一次序号比较。

### 两条到达路径由一把锁串行

`#replaySnapshot`（轮询）与 `#followStream`（SSE）是两条互相独立的异步循环，都在往同一份本地日志里投影。两者都必须在**决定某条事件还没投影之后、写 `lastSeq` 之前**去取变更摘要与附件字节，因为卡片的 `summary()` 读是同步的、图片加载器不重试一次 miss。那个 `await` 就是漏洞所在：

```
路径 A: seq=7 未投影 -> await 取摘要 -> (B 在这里投影了 7，lastSeq=8) -> A 写回 lastSeq=8? 不，A 写的是它自己的 7+1
路径 B:                  seq=7 未投影 -> 投影 -> lastSeq=8
```

两条路径都以为自己在推进，实际结果是同一条事件被投影两次、`lastSeq` 被写回更小的值，于是下一轮把已经读过的区间再读一遍。`#detectDivergence` 看不见这一类：它的判据是 `snapshot.cursor < last`，问的是**远端**日志有没有倒退，而这里是**本地**位置被写小了。

修法不是加一个标志位，而是让"决定"只有一处、并给整段投影互斥。这些表本身是 `MirrorRuntime` 的字段——远端↔本地序号表、它覆盖的已验证范围、被有意跳过的序号、每次变更公告落在哪个本地序号——移动它们的是 `mirror/service.ts` 的 `#projectEvent`、`#advancePosition`、`#skipEvent` 与 `#adoptSnapshotSequence`；`packages/local-plugin/src/mirror/event-projector.ts` 只提供纯谓词与不需要副作用的两次表移动（`extendReplayWindow`、`adoptSnapshotSequence`、`spanInsideWindow`、`markPlaced`）。`packages/local-plugin/src/mirror/projection-lock.ts` 保证同一时刻只有一个投影步骤在跑。

**锁的单位是"决定 → 取数 → 追加 → 记账"这一整段，不是一条事件。** 只锁追加是没用的：漏洞在 await 里。

锁是**每镜像一把**（按本地 Session id 键），不是全局的：两个不同会话之间除隧道外不共享状态，而隧道并发已经由 `PollGate` 限住。链式 promise 而不是等待队列，因为工作严格串行；`finally` 里释放，所以一步抛异常不会把后续调用全卡死。

两条路径现在共用同一个推进出口（`#advancePosition`）与同一个跳过出口（`#skipEvent`），这也是它们不会再对"什么算消费过了"产生分歧的原因。

### `#reconcileMapping` 只在本地日志为空时把 `lastSeq` 归零

它丢掉本地日志无法背书的映射条目，并且**只在本地日志为空这一种情况下**把 `lastSeq` 归零；其余任何时候都不下调。`lastSeq` 是重放地板，降低它就等于追加一段对话已经持有的历史，而追加是唯一无法回退的操作。

那个例外不是疏漏，而是唯一安全的方向：本地日志里一个节点都没有时，重放整个窗口不会重复任何东西，反而正是要补上的历史——这时归零比留着一个证明不了任何节点的地板更诚实。触发它的路径只有一条：`#teardownStalled` 把仍然存活的 Session 交给 `#reattachExisting`，而那份本地日志为空。正常 seed 路径上 `#createSeeded` 先追加再 mount，本地日志必然非空，走不到这个分支。

所以下面这段的"绝不"是有条件的：**在本地日志非空的前提下**绝不。

一次**什么也证明不了**的窗口（一个冷远端答回零个事件，或者整个窗口都是标题与噪声）不能被读成"`lastSeq` 没被证实"而夹到 1——下一次轮询就会把整份远端日志重新追加一遍。后果不只是重复：DSH 的 goal 折叠会锁存第一个严格错误，于是一条被重放的 `goal/change` 创建把本地目标横幅冻在 "active"，而宿主机那边目标早就完成了，之后每一次目标变更都在那边因陈旧 revision 被拒。**跳过事件可以描述成一个洞；重复事件无法描述成任何东西**，所以地板只向前走。

### `localSeqAtLastSeq` 与"记录落后"

`localSeqAtLastSeq` 是这件事的另一半：记录同时存下 `lastSeq` 上一次推进时本地日志有多长，这才让一次挂载能看出对话已经长过了记录。位置与本地日志都只活在内存，不存在一次丢失的落盘写让两者分叉；但当一个新的运行时挂到已经持有内容的本地 Session 上（例如 `#reattachExisting`）时，记录仍可能落后于已有日志。当 `#transcriptBeyondRecord`（`packages/local-plugin/src/mirror/service.ts`）发现超过那条水位线的远端内容时，地板移过它，那段区间被记为洞而不是被重放。

这一态的判据值得一提：它比较的是"本地对话里出现了远端内容"与"记录说已经在那个位置"，而不是序号——序号仍然完全一致，落后的只是记录本身。所以它不能靠比较游标发现，必须靠一条水位线。

判据里"远端内容"这个词是字面的：水位线之上、且**镜像自己也可能追加**的类型不算（`isMirrorLocalAppend`，即 `MIRROR_WRITES_TOO` 加上 `local-only`，再加上 `plugin:dsh-waypoint/` 这一条**本插件自己的**命名空间）。注意这里**不是**整个 `plugin:` 前缀：别的 owner 写的 `plugin:` 记录是远端事实，必须重放，`eventRole` 与 `isOwnPluginRecord` 在这一点上是一致的。这一半和另一半一样容易错，而且错的方向更糟——把本机自己的追加读成远端内容，地板就会被抬到快照游标，中间到达的远端事件被静默丢弃，还记下一个并不存在的洞。标题不在这张表里：镜像已不再写本地 pin、兜底标题或标题模型请求，`session/title` 与 `session/title-llm-request` 不在 `MIRROR_WRITES_TOO` / `MIRROR_LOCAL_APPENDS` 中，只从远端日志经 `appendRemoteEvent` 的专用重放（`withRemoteTitleReplay`）进入本地日志；它们出现在水位线之上就是远端内容证据，由 `#transcriptBeyondRecord` 按本判据发现，不能当作本机自己的追加放过。`compaction/end` 也在表里：无法表示远端压缩摘要时，本机会追加一条带固定错误文本的结束事件来关闭已打开的 `compaction/start`。往另一个方向错只损失一次检测：一条记录里丢掉的远端标题会被重放第二次，而重复的标题折起来还是它自己。

### 每个洞都落成一条记录

每个洞都被记下来而不是丢掉：本地会话日志里一条 `plugin:dsh-waypoint/log-gap` 记录，携带 `{ reason: 'gap' | 'event-skipped' | 'diverged' | 'record-behind', fromSeq, toSeq }`，由 `#noteGap`（`packages/local-plugin/src/mirror/service.ts`）、`#noteSkipped` 与 `#appendPlaceholder` 经注入的 `MirrorRecordWriter` 写入；写入失败时退化成一条警告。一次在一个事件上抛出的投影被记为 `event-skipped` 并带上它的类型，因为"一条静默消失的消息"与"模型从没发过那条消息"是无法区分的。

注意 `event-skipped` 的作用域是**一个事件**：本地投影拒绝一条事件不该冻结它之后的每一条。所以重放循环在每条事件上单独 try，跳过的同时把 seq 记进 `runtime.skippedRemoteSeqs`，继续走——代价是这条日志里少一条消息，收益是镜像仍然活着，而洞里写着原因。

`#noteProjection`（`packages/local-plugin/src/mirror/service.ts`）覆盖相反的失败：一条推进了 `lastSeq` 却什么也没在本地追加的事件。流水线里没有别的东西能看见它，而一个悄悄落后的镜像看起来正好与一个安静的远端一模一样——所以它是一条带事件类型与本地 seq 的警告。这两条记录合起来的意义是：**这条路径上不存在"什么都没发生"**，要么有事件，要么有一条解释。

它有三类正当的沉默，都写在它的前置检查里：被跳过的事件（`skippedRemoteSeqs` 里有它）已经由 `#noteSkipped` 报过，不重复；而被 `isInjectedContext`、`unplaceableCheckpoint` 或 `unrepresentableRemoteEvent` 丢掉的是一条**设计上**不追加的事件，所以它记 debug 而不是警告。区分"按设计被过滤"与"意外没有落地"是这条检查存在的全部价值——没有它，一个正常工作的镜像会在每次压缩后警告一次，那条警告就再也没人看了。

`#appendPlaceholder` 使用注入的 `MirrorRecordWriter`：生产实现调用 DSH 的 `appendPluginRecord`，测试夹具提供自己的写入器记录到测试日志。写入失败只退化成一条警告，不按对象形状猜测 Session 是否是测试替身。**一条丢失的洞记录不该让镜像停下**，但它也不该安静：一个连"历史有个洞"都写不下来的日志，下一次挂载会从头重放，而那次重放会再遇到同一个洞。

### 发散是唯一会让镜像停下的情况

如果远端的游标移到了已经镜像的位置**之后**（即更靠前的位置之后回退），**并且**快照自己的尾部也在它后面，那么同一个 id 下面的就是另一段历史；`#detectDivergence`（`packages/local-plugin/src/mirror/service.ts`）置位 `runtime.diverged`、中止两条流、把运行时标为停止并追加一条 `diverged` 记录。覆盖本地历史去对齐是它唯一**不能**做的事。

两个条件必须同时成立，这一点是刻意的：一个被截断的窗口合法地从很早的位置开始，但它的**尾部**仍然越过 `lastSeq`。只要求"游标在 lastSeq 之后"就会把每一次正常截断都误判成发散——那会让镜像在每次冷启动后都拒绝工作。远端重启后真的从头重放序号时，两个条件同时成立：一个诚实的中断与一次静默的历史替换之间的区别，全部落在这一条检查上。

### 三个远端失败场景要分开记

- **冷会话不能跟随。** 远端 `assertCanFollow` 只接受内存中活着的会话（`session/not-live`），所以镜像对已结束的会话只靠轮询追平，追平后由 `#settleColdRemote` 按本地 `turnBoundaryState` 的 `openTurnStartSeq` 是否为空判断：投影说没有开着的轮次才置 `running` 假并最终停掉跟随（并刷新一次收件箱）；投影说轮次还开着时保持 `running` 并记下"远端没有活日志"，不合成任何事件。没有这条，"提示被接受但远端从未开始"就会让 `running` 永远为真，镜像永远轮询、之后每条提示都排进收件箱。
- **冷会话仍然可写。** 跟随需要内存里的日志；往它追加不需要，因为远端会先 resume。镜像转发的每一次写——提示、模型选择（走 `session.model`，不走提示）、权限预设（走 `/permission <preset>` 命令，而不是本地写三个键）——因此都能到达一个 Agent 已被卸载的会话，而那正是远端重启之后的常态。这条规则适用于每一条写路径，不只是提示：`/commands/execute` 拒绝冷会话的代价是镜像权限芯片切不动预设，而症状读作"命令看起来执行了但没有效果"。
- **远端轮次中途重启会留下一个没有 `turn/end` 的轮次。** 冷会话不可能在运行，而镜像的 `running` 只由重放出来的 `turn/start` / `turn/end` 驱动，所以 `#settleColdRemote` 读本地 `turnBoundary` 投影：投影说没有开着的轮次时，把 `running` 置否并停止跟随；投影说轮次还开着时保持 running，并记下"远端没有活日志"。**两种情况都不写任何事件**——轮次是远端的，一个冷远端的 `turn/end` 早就在这份投影里。

「提示被接受但远端从未开始」会让 `running` 永远为真，但解法不是合成一个 `turn/end`——那会让本地日志成为第二个写入者：合成事件与真实事件同形，之后没有任何一致性检查能发现它；而远端真正的 `turn/end` 回来时，还得靠一张表把它滤掉，免得同一轮被关两次。留下的只有"不再报告 running"这个**报告**动作（`#settleColdRemote`），它是可逆的，也不会在追加式日志里留下一个无法撤回的断言。

轮询的失败处理也遵循同一套"什么算终于"的判断：只有 `session/not-found` 会结束跟随（而且连续两次，因为刚重启的宿主机或与写竞争的日志读会报一次然后恢复），认证与协议失败会退避后重试，因为它们是在宿主机上被修复的（重装、换 token），修好之后镜像必须自己接上。**唯一**该永久放弃的失败是"这个会话在宿主机上不存在了"。同一条失败也遵守"每种失败只报一次"：`runtime.lastError` 记着上一轮的消息，重复的降为 debug——否则一次持续故障会在每个 tick 上写一行 warn，把真正的告警埋掉。

### 冲刷不止一个调用者

队列条目可以活得比创建它的进程更久，而它被排队时所属的那个轮次可能是远端放弃的、变冷的、或者在这边关着的时候结束的——这三种情况都**没有** `turn/end` 可等。所以挂载时先对账恢复出来的队列（丢掉日志说已经投递过的行）再冲刷，而一次冷的、完全追平的轮询在停止跟随之前也会冲刷一次。少了第二个调用者，那一行就停在用户看到的样子：排着、只能通过一次拒绝来删除、永远不发。这个 bug 的形状特别隐蔽——UI 上一切正常，行就在那里，只是永远不会动。

队列本身从会话的 `inbox` 投影读出，从不来自这个进程自己持有的数组。这正是输入框底座与冲刷在重启后仍能一致的原因：投影由远端日志里持久化的 splice 事件折叠而出，新影子重新 seed 时又能读到它。日志拒绝了一次 splice 变更，就把拒绝报给客户端，而不是报告"已应用"——否则屏幕上会留一行背后空无一物的条目。

## 6. 序号映射表只属挂载运行时

有两个决策需要那张"远端 seq → 本地节点"的表：一个 fork 边界（客户端给一个本地 `turn/end`，宿主机切它自己的日志），以及一个压缩检查点（它的 `surfaceOp` 命名一段远端区间，必须变成本地边界）。它属于 `MirrorRuntime.replay`（`ReplayState`，`packages/local-plugin/src/mirror/replay/state.ts`）：seed 时由 `#buildSeedWindow` 的 `seqMap` 建立初始映射，随后每次重放由 `ReplayEngine.recordProjected` / `advance` / `skip` 推进，`replayWindow` 记录本次挂载已证明的连续范围。它随影子存活，随影子删除或进程重启一起消失。

**它不落盘，也不跨重启。** `mirrors.json`（`MIRROR_VERSION=3`）只存 `version`、`workspaces`、`testHidden`；会话 id 映射、`lastSeq`、`replayWindow` 都不在其中。没有重放表的边车文件，也没有持久窗口上限。进程重启、Restore mirror、远端归档后再取消归档、测试隐藏后再显示，都会在下一趟同步里为远端会话新建本地 id、从远端快照重新 seed 影子——旧本地日志和旧映射不再被复用，所以没有从持久记录恢复映射的机制。`#reattachExisting` 仍存在，但它服务的是存活的草稿物化，或运行时已停止而 Session 仍在 `#sessions` 里的镜像在现有 Session 上重挂：它只重放快照后缀，不从磁盘恢复任何重放表。

表只在**已挂载运行时**内被用，并且只在它证明得了的范围里作答：

- **fork**：`#remoteBoundaryFor` 从 `runtime.replay.remoteToLocalSeq` 找精确落点或"最近可见"的远端 seq；`replayWindow` 有值时只看窗口内的条目。镜像没挂载（运行时不存在或已停止）或请求点之下没有任何映射时，直接以 `mirror/unsupported` 拒绝——打开会话再试一次，而不是猜一个远端编号（`forwardFork`）。
- **压缩**：`#spanInsideWindow` 用 `runtime.replay.replayWindow`（以及补取过的 `backfilledSpans`）判断替换区间是否被本次挂载证明；窗口之外的替换被丢弃，而不是只替换本地持有的一小段（见 §9）。
- **发散的快照重对齐**：`adoptSnapshotSequence` 丢掉落在空洞之后的映射条目并重置 `replayWindow`，随后由快照重放重建，见 §5。

### 为什么是内存表而不是每次轮询重建

每次轮询都顺手用最新快照重建映射看起来更省事，但**两次轮询之间发生的事**——一次 `/compact` 或一次 fork——会落在最新快照之外；表覆盖的是本次挂载真正消费过的事件，所以它在挂载期间保留并随重放增长。它不必跨重启，因为重启后的本地日志本身也不存在：影子是内存投影，新启动会从远端快照 seed 一个全新本地 id 的新影子和一张与它配套的新表。没有持久边车，也就没有"边车落后于日志"这种状态。

按位置重建（`local[i] ↔ remote[i]`）是同一族的另一个错法：两份日志的长度与顺序从不相同，一张位置表翻译不出真实映射。

### 为什么窗口是"连续尾部"而不是"最近 N 条"

表以远端 seq 为键，所以它有意义的唯一形式是"从这个 seq 到那个 seq 之间每一条都在"。一个中间有洞的表会把一段间距翻译成另一段间距——例如远端在第 40 与第 41 条之间没有事件，而本地在第 12 与第 13 条之间也没有，于是某次 fork 边界翻译会落在一个**看起来**对应、实际不对的位置。所以运行时的窗口只取以最新条目结尾的那段连续运行；有洞或快照跳跃之后由 `adoptSnapshotSequence` 清掉并重新证明，消费方走"打不开就要求打开会话"的既有路径。

## 7. 数值边界：这条路径的成本上限

五个常量管住这条路径的全部成本，它们的取值各有理由（都在源码注释里）：

| 常量 | 值 | 位置 | 调的代价 |
|---|---|---|---|
| `mirrorPollMs` | 1 500 ms（可配 500–30 000） | `packages/local-plugin/src/config.ts` | SSE 健康且轮询无失败时降为 `max(5s, mirrorPollMs × 4)` 做对账兜底；流异常或失败时回到该基础间隔并按 `pollDelayMs` 退避（上限 30s）。`#schedule` 复用同一句柄，所以不会被遗弃的定时器累积 |
| `POLL_BACKOFF_MAX_MS` | 30 000 ms | `packages/local-plugin/src/mirror/service.ts` | 与 `mirrorPollMs` 的上限相等，所以退避后的镜像永远不比"最慢的可配轮询"更慢 |
| `MAX_CONCURRENT_POLLS` | 4 | `packages/local-plugin/src/mirror/poll-gate.ts` | 调大能更快排干队列，但会把隧道推向并发上限；调小则一次间隔排不完 |
| `MAX_CONCURRENT_POLLS_PER_HOST` | 2 | `packages/local-plugin/src/mirror/poll-gate.ts` | `PollGatePool` 的每主机车道；防止一台慢主机上的几十个镜像占满进程级 4 道、饿死别的主机 |
| `mirrorMaxEvents` | 2 000（可配 100–10 000） | `packages/local-plugin/src/config.ts` | 决定 seed 历史窗口、增量轮询单页上限与压缩补取预算；稳态只传增量，调大主要增加 seed/单页内存与突发追赶时的单次上限 |

注意 `MAX_CONCURRENT_POLLS` 是 `PollGatePool` 的**每进程**上限（4），而先于它的 `MAX_CONCURRENT_POLLS_PER_HOST`（2）是**每主机**车道：一台主机再多会话也只占两条，其余车道留给别的主机，总同时读仍不超过四条。

## 8. 一次轮询的完整分支

`#poll`（`packages/local-plugin/src/mirror/service.ts`）读起来像一段线性代码，但它对每一个可能的状态都有一条不同的出口，而这些出口正是"镜像什么时候停"的全部定义：

轮询请求先带上 `limit: mirrorMaxEvents`，并在 `lastSeq > 0` 时再带 `from: lastSeq`；`lastSeq === 0` 保持不带 `from` 的最新窗口，避免空本地日志重挂时绕开 seed/gap 边界。带 `from` 的响应是**前向**一页：`cursor` 仍是远端日志末尾，所以冷会话只有在最后一页把 `lastSeq` 推到 `cursor` 后才会命中第 4 步停止；`truncated=true` 且首页晚于 `lastSeq` 仍走上面的缺口路径，页后还有事件则继续由下一次轮询读取。

1. **本地会话不见了**（`#sessions.get` 返回 `undefined`）：把运行时标停、中止主事件流与（若打开着）assistant 流、返回——这是"这边把它删了"，远端无需知道。
2. **快照显示发散**：记一条 `diverged` 记录、标停、中止流之后返回，不重试。发散是会话状态，只活在这次挂载里，事件路径不写记录文件。
3. **重放完成**：清掉失败阶梯、`notFoundStreak` 与 `lastError`；支持 `session.snapshot-pending` 的主机在该轮快照里已带回 pending，重放后按 `pendingReadGeneration` 应用它；旧 agent 在同一条 poll 车道内顺序读一次 `/pending`。读取失败或缺省只记 debug、保留上一份值，不影响 poll 成功。`lastSeq` 与重放表只活在内存；这一轮无论是否推进位置都不写 `mirrors.json`（它只含工作区绑定与 `testHidden`），`record.updatedAt` 只作内存里的诊断时间戳。
4. **冷且已追平**（`!snapshot.live && lastSeq >= cursor`）：`#settleColdRemote` 读本地 `turnBoundaryState` 的 `openTurnStartSeq`——缺省/为 `null` 时把 `running` 置假，`running` 已为假就 `#haltRuntime` 标停并中止两条流（**这就是"侧栏里那些已结束的会话不花成本"的实现**）；`openTurnStartSeq` 为数字时保持 `running` 与主事件流，只把 `lastError` 写成「远端没有活记录等待回来」；assistant token 流因 `snapshot.live === false` 被 `#syncAssistantStream` 关闭。pending 已由本轮 poll 在上述步骤处理，这里不再额外读取。
5. **仍然是活的**：`runtime.remoteLive = true`，重建主事件流（`#startStream`）；`#syncAssistantStream` 只在会话可见时打开 assistant token 流。两者各自在 `stopped` 或已存在时不重复启动。

失败分支同样按"什么算终于"分档（见下），而每一档最后都会重新 `#schedule`，除了那个真的放弃的。

第 4 步里那句"冷且已追平就停"值得单独强调，因为它是这个模块里唯一一处"主动放弃跟随"的**正常**路径：一个已经结束的远端会话不会再产生事件，所以继续为它轮询是纯浪费，而侧栏里可能有几十个这样的会话。停止之后，一次挂载或一次用户操作会重新把它带活——`#sendPrompt` 开头就清 `stopped` 并重新调度，这也是"给一个已结束的冷会话发提示"能工作的原因。

## 9. 压缩卡片的重建

镜像会话里的 `/compact` 渲染一张压缩卡片，卡片从重放证据重建；这一节记录它的构造方式、以及什么仍然不过桥。

### 一次压缩事务在远端长什么样

`compaction-basic` 写五个事件：一个 `compaction/start` 锁、一个携带摘要文本与 token 记账的 `compaction/summary`、一条 `surfaceOp` 为 `{ op: 'replace', startSeq, endSeq }` 覆盖被压缩区间且 `source.kind` 为 `'compact-checkpoint'` 的 `user/message`，然后 `compaction/end`。聊天的命令节点通过 `compactSource` 读那条替换消息来构造卡片，而结算的 `sourceEventSeq` 指向摘要。

五个事件里有四个的用途只有"在远端成立"：锁在远端成立，替换在远端表面上成立。本地需要的是能被本地表面投影接受的形状，而不是一份远端的账。

### 什么过桥，什么不过

| 远端事件 | 本地 | 为什么 |
|---|---|---|
| `compaction/start`、`compaction/end` | 重放，作为 bookkeeping | 它们都不是 surface-eligible（`SURFACE_EVENT_TYPES` 只有消息类型），所以重放不会产生任何对话节点。`start` 确实是一把锁——DSH 从后往前扫、找没有配对 `end` 的 `start` 就抛 `busy`——但这把锁在镜像里是**惰性**的：镜像从不压缩（自动压缩挂在 `agent/pre-step`，只有 `dsh-agent-loop` 派发；`/compact` 走 `session.command` 转发到远端），没有任何调用点会撞上它。而客户端的 `trajectory-compaction` 与 `stats-compaction` 两个折叠都要求 `compaction/start` 作为 start role，丢掉它会让镜像里的压缩在轨迹与统计面板里整段消失，而聊天卡片照常显示。半对的风险也不成立：一次失败的压缩在 `catch` 里自己补 `compaction/end`，只有那个 `end` 的 append 本身失败才会留下孤立的 `start`（那是磁盘故障），而快照是连续切片、不会切在两者之间。**代价**：desktop profile 挂着 `product-analytics`，它监听 `compaction/start` 上报 `context_compression`，于是重放会让远端的压缩在本地埋点里再计一次——计数冗余，不是状态错误 |
| `agent/inbox/spliced` | 重放，作为 bookkeeping | 它是队列的持久历史，`inbox` 投影按它折叠出会话真正的待发输入。它没有锁语义，按精确 splice 折叠天然幂等，所以丢弃它并不"安全"——丢弃正是让镜像的队列变成一份本地发明的原因（[sessions.md](sessions.md) §3） |
| `compaction/summary` | 重放，`rawOutput` 缩到它的 `reasoning` 块 | `summary` 本身就是文本：默认后端把 `rawOutput` 投影到它的文本块上。它丢掉的块才是值得转发的，而只有 `reasoning` 有读者——轨迹面板从它画压缩的思考过程。没有 reasoning 存活时，`rawOutput` 与它的 `llmStreamCall` 判别字段一起丢掉，因为一条声称发生过流式调用却没有任何输出的摘要，正是格式校验器拒绝的形状 |
| 检查点的 `user/message` | 作为替换重放 | 它是真正的表面替换，不是注入。把它当注入丢掉，正是 `runtime-context.ts` 那条 `source.kind !== 'user'` 规则会做的事——而那个模块用**相同**的 `surfaceOp` 形状注入，于是同一条规则会把检查点一起抓走 |
| 注入的上下文（指令、运行时上下文、技能目录、时钟、提醒、技能正文、`@` 引用、目录变更通知） | 丢弃 | 不变。它们会污染本地提示的来源 |
| **自动回合与注入触发器**（goal 轮、tool-goal、agent-message、team-message、subagent-settled、webhook、schedule、tool-jobs、cordis-host-runner、retry…） | **重放** | 它们是**对话**，不是上下文。按"来源不是 `user` 就是注入"判断，会和此后新增的每一个生产者相反 |

第三行是这个表格里唯一起草处要小心的形状：`isInjectedContext`（`packages/local-plugin/src/mirror/events.ts`）对 `user/message` 先判检查点再判来源，因为**共享形状不等于共享含义**——`runtime-context.ts` 用相同的 `surfaceOp` 形状注入，只看来源会把检查点一起抓走。而某个具体检查点能不能**放置**是另一个问题，由持有序号映射的地方回答（`unplaceableCheckpoint`，`packages/local-plugin/src/mirror/events.ts`）。

**上表最后一条规则的代价是永久性的。** DSH 的 goal 续跑会给每一轮追加一条 `user/message`，来源是 `{ kind: 'goal', goalId, revision, round }`——不是人，而且**是**这一轮计数器的唯一载体。把它当注入丢掉，严格折叠（`@deepseek-ai/dsh-goal`）就会在声明 `roundsStarted: 1` 的 `goal complete` 上读到 `0`，抛出 `does not preserve the current counters and timestamps`，然后**latch** 进投影的 `failure`：此后这条会话的每一条 goal 事件都返回同一个状态，横幅停在冻结的相位上，用户在宿主机上的每一次变更都被当成 stale revision 拒绝，而重启不能自愈（同一份日志必然重演同一个错误）。

丢弃是不可逆的——重放水位已经越过那个 seq，机制上没有任何办法把它补回来——所以判据只能倒过来写：**只丢弃本侧会自己重建或无法渲染成回合的东西，其余一律保留，包括这个版本从没见过的来源。** 保留错误来源的代价是一张多余的卡片；丢弃一个回合的代价是一个再也不会更新的投影。

那张"丢弃"清单就是 `INJECTED_CONTEXT_SOURCES`（`packages/local-plugin/src/mirror/events.ts`）本身，它是一份显式名单而不是一条推断规则：加一个名字才会弄坏重放。它另有一条结构性半条——`ContextForm` 声明为 `instructions`/`catalog`/`snapshot` 的来源同样丢弃——于是将来新增的常驻上下文生产者自动被覆盖，而不需要有人想起来改这张表。

### latch 后的处理：报告一次

正确的输入是严格折叠不发生 latch 的前提；`applyGoalProjection` 遇到第一条折不进去的事件会锁进 `failure`，**此后任何追加都不再消费**。

关键在于：**重放输入决定折叠结果，远端日志本身是好的。** 修正过滤器后重新折叠就能干净地折过去——不需要专门的机制，因为镜像会话**不带持久化日志**（`sessions.md` §8）：重建一个影子（进程重启、Restore mirror 等）会从远端快照重新 seed、重新折叠。如果只是运行时停止、Session 仍在 `#sessions` 里被 `#teardownStalled` 交给 `#reattachExisting` 重挂，既有事件不会被移除，旧的 latch 也还在（`local-state-ownership.md` §5）。

于是这里不做两件事：

**不做"补上漏掉的事件"。** 补一条 `user/message` 或合成一条 `goal/change`，要求这一侧能说出宿主机当前的确切状态，也就是要再问一次远端——那会把本地变成同一个事实的第二个读者，两个读者不一致时没有仲裁者（`local-state-ownership.md` §1.2）。

**也不做自动重建。** 它和"用户重开会话"效果相同，却多出三个代价：换掉用户正在读的会话 id、丢掉进程内状态、多一次完整重放。用定时器去做一件用户点一下就能做、而代价由用户承担的事，是拿别人的东西换自己的方便。

所以挂载与每次 poll 只做一件事：**发现 latch 就报一次**（`#noticeLatchedGoal`，每个 runtime 一次，不是每 tick 一次）。触发点是本地可观测的，不需要任何远端读取：`goalProjectionState`（`packages/local-plugin/src/mirror/projections.ts`）里的 `failure` 一旦非空就说明折叠停了——`current: null` 既可能是"宿主没有 goal"，也可能是"这一侧停止监听了"，只有 `failure` 能分开。健康镜像的代价只是一次投影读。

摘要的裁剪在 `trimmedCompactionSummary`（`packages/local-plugin/src/mirror/events.ts`）里，它只碰 `rawOutput`；`summary`、`shadowedTokenCount`、`provider`、`model`、`usage` 原样通过，而 `shadowedSeqs`/`shadowedRange` 由 `remapEventData`（`packages/local-plugin/src/mirror/replay-references.ts`）翻译成本地编号。`text` 块被丢掉而不是留作 `summary` 的第二份副本——同一段文本存两份，读者无法判断哪一份是权威。

### 区间在本地编号里算

`remapRemoteEvent`（`packages/local-plugin/src/mirror/events.ts`）翻译 `sourceEventSeqs`，而 `localSpan` 写出替换的边界——一个远端区间对本地表面投影毫无意义。`replay-references.ts` 是 payload 内审计引用的唯一表：标题 `messageSeqs`、压缩 `shadowedRange`/`shadowedSeqs`、`image/offload.targets[].seq`、`command/done.sourceEventSeq` 与 `developer/message.headerSeq`；`remapRemoteEvent` 与 `toSeedEvent` 都调用它。`test/node/replay-references-contract.test.ts` 用 DSH 自己的 `remapV3References` 作 oracle 并检查审计类型清单，未来 DSH 新增引用字段时测试会先失败，而不是在用户日志里才暴露。

压缩事件还有一个生命周期约束：`compaction/summary` 的 shadow 区间若尚未映射，`#projectEventLocked` 会在追加它之前调用 `#backfillCompactionSpan`；种子阶段也把 summary/prune 纳入 span 合并。确实无法补全时，本机用 `compaction/end`（`error` 为固定文本、`compactionId` 相同）关闭已打开的 start，并跳过同 id 的 checkpoint 与远端 end；`CompactionLedger.fromLocalEvents` 在挂载时从本地日志的合成 end 重建被抑制的 id 与仍打开的 start，因此崩溃或重挂载不会留下半套压缩事务。

### 为什么区间是交集，而不是一对端点

远端压缩区间是远端表面的一段 span，它的端点是普通表面事件——**包括镜像不复现的那些注入消息**。要求两个端点都映射上，就会在一次压缩恰好切在注入消息上时丢掉卡片，而那是常见的边界而不是角落情况。

所以影子取在区间**之内**已映射事件之上：即这段 span 里本地日志真正持有的最小与最大本地 seq。区间的交集为空意味着镜像没复现这段历史的任何部分，只有那时才把检查点丢掉而不是追加——追加会让 `compactSource` 不再认识它，而消息节点会开始把摘要当普通用户气泡渲染，那比只有命令行更糟。

"求交集"这个选择还有一个方向性含义：交集非空但比原区间短是**正常**的，不是降级。摘要替代的是这份日志持有的那段历史，而不是远端那段；把本地区间扩到远端边界会替换掉这条日志里根本不存在的节点。这里的一般规则是：**替换只能作用于被替换对象真实存在的地方**，否则替换掉的是空集合，而"替换掉空集合"在表面投影里是一次删除。

顺序也有要求：`surfaceOp` 的重映射必须在 `localSpan` 计算之前，因为后者读的正是重映射后的映射表。

### seed 与流式的差别

一份快照窗口可能从一条替换链的中间开始，所以 `toSeedEvent`（`packages/local-plugin/src/mirror/events.ts`）把每条替换都改成追加——但检查点例外，那样它就不再是替换了。区间仍被窗口持有的检查点会被放置；区间已丢的会在 seed 前按区间补取：`#mergeCompactionSpansIntoSeed`（`packages/local-plugin/src/mirror/service.ts`）在 `#deepenSeedWindow` 之后、`#buildSeedWindow` 之前扫描检查点，对快照里缺失的远端 seq 用同一条 `session.event-page` 路由、同一份 `mirrorMaxEvents` 预算分页读全，按 seq 排序并回后重跑 `seedWindow` 的完整轮边界——边界够不到区间起点或预算不足就保留原来的丢弃，所以一次压缩很久之后才打开的镜像仍只在区间可证明时显示卡片。流式路径（`#projectEventLocked`，`packages/local-plugin/src/mirror/service.ts`）走的是活的 `/compact` 那条：检查点当前不能放置时，先在同一把投影锁内调用 `#backfillCompactionSpan` 只补缺失区间；页面必须连续覆盖整个区间，缺失、非连续、超预算、故意跳过的 seq 或抓取失败都按今天的规则丢弃检查点且不追加事件。取数成功后逐条追加时，若中途某条追加失败，已落地的连续前缀仍保留并记账（`#markPlaced` 与截到失败 seq 之前的 `backfilledSpans`），检查点本身被 `skipped` 丢弃，不放置在残缺区间上。补取成功后把整段远端区间记进 `runtime.backfilledSpans`，`spanInsideWindow`（`packages/local-plugin/src/mirror/event-projector.ts`）在 `replayWindow` 之外也接受落在已证明补取区间内的替换，且 `adoptSnapshotSequence` 会丢掉与 `nextSeq` 相交或在其后的已证明区间。`session.event-page` 是当前支持线的必需能力；连接中的 agent 不广告它时，历史补取会以 `outdatedAgent` 明确拒绝，不再静默保留被截断的快照。

两条路径的差别不是实现选择而是可达信息不同：seed 时没有运行时映射，只有快照窗口；流式时映射就是刚被这次事件推进的那张表，并且检查点之前可以先用 `#backfillCompactionSpan` 把缺失区间补进这张表。所以 seed 一侧用 `unplaceableCheckpoint` 判断"这份窗口能不能证明区间"，流式一侧用 `#spanInsideWindow` 与补取后的 `localSpan` 判断"这张表能不能证明区间在窗口内、且本地真的持有可替换的节点"。

两个路径都遵守同一条更早的规则：**先取字节，再做投影**。`#prefetchChanges` 与 `prefetchAttachments` 在 `#appendEvent` 之前跑，因为卡片的 `summary()` 读是同步的、而 `HistoricalImageCache` 对失败的条目只删不重试。一次发生在消息可见之后的取字节，会让那张图片在整个会话余下的生命里保持空白。这条顺序不是优化，它是"摘要一旦可见就已经在手边"这句话成立的原因。

### 压缩之后镜像还看得见什么

把四件事放在一起，就能回答"一次 `/compact` 之后，一个镜像会话长什么样"这个具体问题。答案取决于窗口，而窗口是三个独立判断的合取：

| 条件 | 结果 |
|---|---|
| 检查点的区间与本地日志有交集，且区间在恢复窗口之内 | 卡片：摘要替代那段历史，与远端一致 |
| 区间与本地日志无交集（窗口丢了那段历史） | 补取成功且区间在已证明范围内时是卡片；否则只有命令行 |
| 区间非空但伸到恢复窗口之外 | 补取成功且区间在已证明范围内时是卡片；否则 `#spanInsideWindow` 拒绝放置，而非只替换一部分 |
| 远端 agent 早于压缩事件支持 | 只有命令行，且永远不会出现卡片 |

第四行的降级是能力协商而不是 bug：这条路径不检查能力，而是让"远端根本不发那些事件"自然产生同样的结果——一条从没到达的事件不需要被解释。这也是为什么这里没有 `session.compaction` 之类的门：**事件的缺席本身就是协商**。

## 10. 相关页

- 会话的出生、门面 Agent、归档/重命名/fork：[sessions.md](sessions.md#3-门面-agentremotemirroragent)
- 下行提示、命名空间分类、审批桥与提问桥、斜杠菜单：[session-adapters.md](session-adapters.md)
- 协议权威（`session/not-live`、游标规则、数值边界）：[protocol.md](protocol.md#101-游标规则)
- 被架构决定的边界（本页三个"停"的后果在架构页那张表里）：[architecture.md](architecture.md#4-被架构决定的边界)
