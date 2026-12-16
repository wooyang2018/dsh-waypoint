# 本地状态的所有权：影子会话自留了什么，以及它怎么和远端冲突

这页写给要给镜像会话**新增任何本地状态**、或者正在解释「这个值为什么和远端不一样」的人。它先给两条公理，再盘点影子会话在本机到底留了多少东西——日志里的、磁盘上的、内存里的、以及有意只属于本机的——逐条按公理裁决，然后按裁决把冲突来源归成六类，最后是新增状态时的判据。

一句话结论：**影子会话不是一个副本，而是一份投影加一批本地事实，混在同一个存储里**。投影要求「可重建且与远端一致」，本地事实要求「重建不丢」，两者对同一个容器提出了相反的要求。本页大多数冲突都是这句话的推论，而两条公理是它该有的形状。

代码位置按符号命名，不写行号——行号在下次重构就会变成另一段代码。

## 本页导航

这页回答一个问题：**一个影子会话在这台机器上还留了什么，以及那是否允许。** 按你的问题跳：

| 你的问题 | 从这节开始 |
|---|---|
| 判据是什么 | [§1 两条公理](#1-两条公理)——读者唯一、写入侧唯一 |
| 某个状态该放哪 | [§2 状态放在四个地方](#2-状态放在四个地方)——日志、磁盘、内存、纯本地 |
| 重建会丢什么 | [§3 重建：seed 是一次有损投影](#3-重建seed-是一次有损投影) |
| 两边为什么不一样 | [§4 六类冲突来源](#4-冲突来源归成六类) |
| 想看一个真实案例 | [§5 goal 锁死](#5-一个已实证的案例goal-锁死已修复) |
| 我要新增一个状态 | [§6 新增状态时的判据](#6-新增状态时的判据)——五个问题 |
| 现在付的代价 | [§7 当前实现](#7-当前实现以及它付的代价) |

**什么时候该读这一页**：你要给镜像会话**新增任何本地状态**（一个字段、一张表、一个 sidecar 文件），或者正在解释「这个值和远端不一致」。前者读 §6 那五个问题，后者从 §4 找它属于哪一类冲突。只是想知道镜像怎么工作，读 [sessions.md](sessions.md) 就够——那一页讲的是投影，这一页讲投影之外还剩下什么。

## 1. 两条公理

先固定判据。它比「谁写谁拥有」更严格，因为这个仓库已经在「谁写谁拥有」上失败过：那条判据允许每个写者拥有自己写的东西，于是每一处「这次先本地写一下」都能自证合理，而它们的和正是现在这个混合存储。

> **写者唯一：只有远端进程写会话状态。**
> **读者唯一：本地只通过重放来读。**

两条各自排除一整类缺陷，而且排除方式不对称：

| 公理 | 排除的东西 | 违反后的症状 |
|---|---|---|
| 写者唯一 | 本地对日志的任何语义写入 | 重建后消失（本地写的不在远端）；更糟时被读成远端历史 |
| 读者唯一 | 任何「再问一次远端」的读取路径 | 两个读者不一致时无法判断谁对；断连与联网时行为不同 |

合起来的推论很干脆：**日志是远端的日志，本地的一切都必须是可丢的派生量**。因此任何本地事实若要活过重建，就必须放在日志**之外**——磁盘边车、运行时表——因为放进日志就等于伪造远端历史，而伪造出来的东西会在下一次重建时被同一条规则删掉。

### 1.1 逐条裁决：现有的本地写入

源码里这些例外是被写下来过的：`MIRROR_WRITES_TOO` 列出「镜像也可能自己追加」的类型，`LOCAL_ONLY_TYPES` 列出「本地副本才是权威」的一个，`plugin:` 前缀自成一批。按公理逐条裁决：

| 本地写入 | 为什么存在 | 违反 | 按公理它该去哪 |
|---|---|---|---|
| `user/message`（乐观） | 按下回车立刻见到气泡，不等一次往返 | 写者唯一 | **不写**：`#sendPrompt` 不追加任何本地节点，看到的那个气泡就是重放缓存的远端那条。代价是一次往返的等待，已明确接受 |
| `turn/end`（合成） | 本地取消，或挂载时回收一个远端不再闭合的轮次 | 写者唯一 | 不写，让轮次保持打开直到远端闭合。副作用：取消后 UI 会显示仍在运行，直到远端真的结束 |
| `model/selection` | 先本地写再转发（§4.2） | 写者唯一 | **只有草稿写它**：已物化的镜像只由 `installSelection` 转发一次，本地由远端重放读回；往返期间选择器读 `runtime.pendingSelection`。草稿还没有远端会话可写，物化时转发一次后再由重放接替。失败必须报错，而不是留在本地 |
| `session/title`（pin） | `titleService.rename` 是唯一会 pin 标题的入口，镜像借它把标题写进日志 | 写者唯一（且伪装成 `source.kind: 'user'`） | **保留，但归类为本机自己的追加。** 重命名本身一律远端先、本地只读重放；pin 不是重命名，它是让本机标题服务对镜像收手的唯一手段——DSH 的 `onUserMessage` 与 `ensureFallback` 只在当前标题是用户来源时收手，而 `rename` 是唯一写出那种标题的入口。删掉它，远端还没有标题的镜像就会在本机得到一条兜底标题，装了 `all-prompts` 时每次提示还会为本机不拥有的对话花一次模型调用。代价是每次挂载或远端标题变化多一条文本恒等于远端当前标题的本地事件；它必须留在 `MIRROR_WRITES_TOO` 里，否则会被 `#transcriptBeyondRecord` 读成远端内容而抬高重放地板 |
| `request/header`（本地锚点） | 远端工具表在本地没有意义，本地模型不会打那些调用 | **写者唯一；保留的两行之一，理由最强** | 承认例外并把它关小：只写 `ask_user_question` 一个工具，绝不让它参与任何「远端有什么工具」的推断。当前 `contextBreakdown.toolsTokens` 正被它污染（§3.4） |
| `plugin:dsh-waypoint/log-gap`、`plugin:dsh-waypoint/routing-miss` | 诊断记录，自己的命名空间 | 写者唯一，危害最小 | 应移出会话日志另存；留着就要说明「只在本次挂载内可见」 |

上面六行里，两行是**刻意保留**的，而且理由不同：`request/header` 是「本地根本没有远端对应物」的那一种——远端那份描述的是它的模型能调什么工具，重放过来只会让本机声称拥有调不到的工具；`session/title` pin 不是重命名，而是让本机标题服务对一段不归本机拥有的对话收手的唯一手段，删掉它，DSH 自己的标题服务会写标题、并在装了 `all-prompts` 时为本机不拥有的对话花一次模型调用（完整论证在 [session-adapters.md](session-adapters.md) §10 缺口二）。

诊断记录那一行（`plugin:dsh-waypoint/*`）不是会话事实：它留在本插件自己的命名空间里，危害最小，代价是「只在本次挂载内可见」（§2.1）。

其余四行没有本地写可留：队列、乐观提示、合成 `turn/end`、挂载时对齐沙箱模式都已消掉，`model/selection` 只剩草稿那一半——而草稿那一半也不再写日志，改为记在草稿记录上、物化时转发一次（§4.7）。代价写在「副作用」一列里：那才是这个设计真正要付的成本，而现在的实现把它换成了一次往返，而不是一个不会自己暴露的混合存储。

队列**不在这张表里**：它归远端 Agent 所有，镜像重放远端写的 `agent/inbox/spliced`，用 `GET /sessions/:id/pending` 读远端当前的队列，编辑/删除/steer 转发到远端的 `sessionController.updateQueue`（见 [sessions.md](sessions.md) §3）。沙箱模式也不在：它是远端日志里的事实，本地投影只是本机对上次重放结果的折叠，切换走 `setPermissionPresetOnHost`。

### 1.2 读者唯一对 goal 那条缺陷的直接结论

这条公理最反直觉的推论，是它排除掉一个看起来更干净的修法。

`goals.get` 在镜像上走 **`delegate`**（`goals/get` 在 `MIRRORED_NAMESPACE_POLICY` 里是 `delegate`，因为折叠出来的 `goal/change` 已经是远端的答案），**符合读者唯一**：本地只通过重放来读。goal 锁死的根因不是「读错了地方」，而是**重放丢了一条事件**（§3.2），也就是写侧的问题。所以修法不是再加一个远端读取（那是第二个读者），而是让重放无损——§7 的第一优先。把 `goals.get` 改成转发看起来更干净，实际却违反读者唯一，并且让断连时的横幅行为与联网时不同。

同理，一个「从主机重新同步 goal」的按钮只有在实现为**重新 seed、再重放一次**时才合法；实现为「问一次远端、把答案盖在本地」就变成第二个读者，正是这条公理排除的东西。

这条规则有一个**写明的例外**，不是偷偷加的：goal 横幅的 `activation` 字段确实走 `host/session/goal` 从主机读（[sessions.md](sessions.md) §6、`mirror-goal-activation.ts`、`#latchedGoal` 旁边那个 `remoteGoal`）。它不违反读者唯一的原因是**没有第二个读者**——`activation` 是进程局部状态，重放里根本不存在，所以本地那份不是「另一份答案」，而是「没有答案」。读到它的也只有一个消费者（横幅的 Resume/Pause），而且读失败时回落到原装读取，不会产生两份互相矛盾的真相。判据因此可以补一句：**加一个远端读取，只有在「重放里根本没有这个事实」并且「它只服务一个消费者」时才合法**；`goals.get` 的两条都不满足——它读的 `phase`/`revision` 就是日志里的事实，而 mutation 也读同一份投影。

## 2. 状态放在四个地方

影子会话的状态分布在四层。第三列现在同时是**公理合规性**的答案：只有第一层存在违规可能，后三层都是日志之外的容身处，因此按写者唯一天然合规。

| 层 | 寿命 | 公理地位 | 重建后是否等价 |
|---|---|---|---|
| 本地 Session 日志 | 进程内（内存，无持久句柄） | **混音层**：远端事件与本地写入共用一个容器（§1.1） | **否**：只剩「远端事件 + 一部分本地写入」 |
| `$DSH_HOME/waypoint/*.json` | 跨进程 | 合规：日志之外，本地自有 | 是，但可能落后于运行期 |
| 运行时表 | 进程内 | 合规：读者自己的缓存，不是第二写者 | 否，全部归零 |
| 纯本地设计态 | 跨进程或按需 | 合规：本就不与远端对账 | 是 |

这也给出改造的方向：本地事实必须往第二、三层搬，而不是继续加进第一层。

「本地无持久句柄」这一条是结构性的：`#createSeeded` 用 `#createSession` 建会话，而只有 `dsh-agent-loop` 会打开持久化句柄，所以 DSH 自己的 `agents.resume()` 对镜像永远失败（`SessionPersistenceNotFoundError`）。这也是为什么插件必须是注册进 `ctx.agents` 的门面：[sessions.md](sessions.md) §8 的归档/恢复一整节都建立在这一点上。

### 2.1 本地 Session 日志

日志里同时住着远端提交的事件和本机自己追加的事件，这个混杂就是后面所有冲突的根。下表按「谁写的」列出每一类，以及重建时它会怎样：

| 事件 | 写入者 | 远端有对应物吗 | 重建后 |
|---|---|---|---|
| 远端已提交事件（`remote-surface` 与 `bookkeeping`） | 重放 | 有 | 窗口内的保留 |
| `agent/inbox/spliced`（队列行） | **重放**（远端写的那些），镜像不写，见 §3.4 | 有（远端 Agent 自己的队列就是它） | 由重放恢复；新增条目要等远端写下一条 splice，或由 pending 读补上 |
| `model/selection` | 已物化的镜像**不写**，只转发；草稿也**不写日志**，记在草稿记录上 | 草稿没有，已物化没有 | 草稿的由物化时的转发接替；已物化的由远端重放恢复 |
| ~~乐观 `user/message`~~ | 已移除 | — | — |
| ~~合成 `turn/end`~~ | 已移除（本地取消不再合成轮次收尾，见 [pitfalls.md](../contributing/pitfalls.md)） | — | — |
| `session/title`（`source.kind: 'user'`） | `#pinMirroredTitle`、`#pinSeededTitle` 经 `SessionTitleService.rename` | **没有**（远端那次重命名从未发生） | 丢失，然后被重新 pin |
| `request/header`（只含 `ask_user_question` 的锚点） | `localQuestionHeader`（seed 时） | 远端有它自己的，被刻意丢弃 | 每次重建由本地重新造 |
| `plugin:dsh-waypoint/log-gap` | `#appendPlaceholder` | **没有** | 丢失 |
| `plugin:dsh-waypoint/routing-miss` | `WorkspaceAttribution` | **没有** | 丢失 |
| `plugin:*`（远端插件自己写的记录，如 `plugin:worktree/created`） | 远端 | 有 | 读得回来（见下），但只在窗口内——窗口外的历史照例丢掉 |

最后一行曾经同时坏在美国两条路径上，而现在两条都修好了——记住修复的形状，因为它决定了什么仍然会丢。

**故障的形状**：`eventRole` 曾把 `plugin:` 前缀**整体**判为 `local-only`，于是 seed 过滤器（`#buildSeedWindow` 里那条 `eventRole(event.type) !== 'local-only'`）把远端插件记录全部丢掉，重建路径**直接丢**。实时路径看似保住了，但 `appendRemoteEvent` 当时走的是 `session.append(type, data)`，而 `Session.append` 产出的信封没有 `ignorable: true`；DSH 的 `pluginRecordOf` 明确要求 `event.ignorable === true` 才承认一条记录是插件记录，所以那条记录在实时路径上也折不进任何投影。用户看到的是 `worktree` 投影为空——命令实际在远端跑过、checkout 也建出来了，但「这个会话创建过哪些 worktree」在本机是空的，而且不报错。

**现在两条都落在正确的一侧**：

- `eventRole`（`packages/local-plugin/src/mirror/events.ts`）只把**本插件自己的** `plugin:dsh-waypoint/` 判为 `local-only`，别的 owner 写的 `plugin:` 记录落 `bookkeeping` 并重放。seed 过滤器因此保留远端插件记录。
- `toSeedEvent` 把 `ignorable: true` 带到 seed 上，`appendRemoteEvent` 对带标记的事件走 `commitPluginRecord`，于是 DSH 读得懂它是一条记录。

**剩下的仍然是窗口**：`mirrorMaxEvents` 之外的历史照例丢掉，所以一条早于窗口的 `plugin:worktree/created` 不会把 worktree 投影补回来。这是窗口本身的性质，不是这类事件的特例。

同一条推论也解释了为什么本插件自己的记录必须用 `appendPluginRecord`：`log-gap` 与 `routing-miss` 都走它，所以它们至少在同一次挂载内可读；只是同样不活过重建。

### 2.2 磁盘记录

| 文件 | 内容 | 谁读它 | 冲突面 |
|---|---|---|---|
| `mirrors.json` | `MirrorState`：`version`、`sessions`（`MirrorRecord`）、`workspaces`（`WorkspaceRecord`）、`testHidden` | 挂载、同步 pass、路径归属 | `lastSeq` 是重放地板；`remoteArchived` 是远端归档集合的缓存 |
| `mirror-windows.json` | `MirrorRecord.replayWindow` 的边车（最多 `MIRROR_REPLAY_WINDOW` 对） | `#restoredMapping` | 只影响 fork 边界与压缩区间；逐对校验，落后只缩小范围 |
| `hosts.json` | 主机登记与凭据 | 连接层 | 纯本地 |
| `preferences.json` | Agent 工具开关 | 每个模型步 | 纯本地 |
| `test-visibility.json` | 测试可见性 | 同步 pass | 纯本地，但会让镜像消失 |

`MirrorRecord` 的每个字段都值得单独记住，因为它们各是一个「本机对远端的断言」：

- `hostId` / `remoteSessionId` / `localSessionId` / `anchor` —— 身份与落点；
- `remoteWorkspaceId` —— 把会话放回哪一行；`parentSessionId` 只在镜像一个远端子代理时存在，它让「这个会话是谁的子会话」不必再问远端；
- `lastSeq` —— **唯一的持久进度声明**，且它和远端日志长度之间没有对账；
- `localSeqAtLastSeq` —— 用来判断「记录落后于日志」还是「远端日志倒退」，没有它，一次失败的写盘会被读成发散；
- `remoteArchived` —— 远端归档集合的**缓存**；
- `replayWindow` —— 远端 seq → 本地 seq 的连续尾部；
- `updatedAt`。

### 2.3 运行时表

`MirrorRuntime` 的字段全部只活在进程内，丢失即等价于「这个镜像重来一次」。它们在 `packages/local-plugin/src/mirror/types.ts` 里按身份、跟随生命周期、位置与重放、流式助手、待定与队列、卡片去重、收敛与终态分组声明；下表按冲突风险排序：

| 表 | 作用 | 丢失/错位的后果 |
|---|---|---|
| `remoteToLocalSeq` + `replayWindow` | 序号对齐 | fork 切错轮次、压缩卡放错位置 |
| `pendingUsers` | 认出哪条远端回声是刚发出的提示，以区分「已接受」与「被取消」（按 `source.rpcId`，见 §4.4） | 认错只会让发送方误报一次取消；不影响 transcript，因为本地不再持有那条消息 |
| `skippedRemoteSeqs` | 刻意没投影的远端 seq | `sourceEventSeqs` 指向不存在的节点 |
| `approvalCalls`、`remoteAnswered`、`expiredQuestions` | 审批与提问卡片的 id 关联与去重 | 已答的卡片重开，或重复作答被远端拒绝 |
| `durableAssistantSteps`、`pendingAssistantEnds`、`assistantAttempt` | 流式输出的去重与收尾 | 同一段输出出现两次，或结束帧指向本地不存在的 seq |
| `changesTurns` | 本地 seq → 变更卡轮次 | 变更卡空 |
| `pendingSelection` | 已在飞行中的模型选择（往返期间显示用） | 选择器退回主机已记录的那个模型 |
| `pending` | 宿主机上一次报的队列（只在已连接时被读，见 §4.7） | 队列回落到重放的 `inbox` 投影 |
| `diverged` | 远端 seq 倒退 | 终态，只有重挂载能清 |
| `persistDegraded`、`pollFailures`、`notFoundStreak` | 失败分级 | 影响是否停止跟随，不影响事实 |

`closedTurns` 不在这张表里，因为它已经不存在：取消不再合成 `turn/end`，于是没有「本地关过哪一轮」需要记住（`mirror/recovery.ts` 与 `isClosedTurnEnd` 一并删除）。远端自己的 `turn/end` 就是结束，同一轮被关两次这件事也随之失去了含义。

服务级另有一批表，它们的共同点是**只影响收敛过程**：`#runtimes`、`#registrations`、`#projectionLocks`、`#mirrorsInFlight`、`#pendingBlanks`、`#promotions`、`#retirements`、`#archivedNotices`、`#blankInFlight`、`#attachWarned`、`#polls`、`#internalWorkspaceDeletes`、`#localOnlyArchives`、`#localOnlyUnarchives`、`#syncQueued`、`#windowsDirty`、`#refuseRebuild`。

两个协作者的表也在这里：`ApprovalBridge` 的 `#pendingApprovals` / `#approvingApprovals` / `#approvalStreams`，`QuestionWaits` 的等待表，`ClientClaimState` 的 `#visibleSessions`（5 秒 TTL）、`#notices`（60 秒 TTL，上限 5 条）、`#openSessions`（60 秒，上限 8 条），以及 `WorkspaceAttribution` 的 `#mintedPaths`（上限 1024）、`#sessionHosts`、`#routingMisses`（上限 512）、`#lastResolved`（5 秒 TTL）。`#lastResolved` 这条特别值得警惕：它把「最近一次 sandbox policy 解析」当成「马上要跑的 Git 命令属于哪个会话」，5 秒之外一概不认。

审计时还要把远端 agent 的协作者放在这里：`packages/remote-agent/src/approvals.ts` 的 `ApprovalBridge` 维护 `#pending`、`#streams` 和事件订阅，`questions.ts` 的 `QuestionBridge` 维护 `#pending`、`#expired`、`#streams`；它们都只活在远端进程内，不写入本地镜像日志，重启后由 DSH 当前进程重新认领。它们的 `#log` 只是诊断回调，不作为持久状态。

### 2.4 有意只属于本机的状态

这组不是 bug，但排障时要能一眼排除，否则会被误读成「两边不一致」：

- 侧栏置顶（`workspace/pinSession`、`unpinSession` 是 `local-view`）；
- 本地归档集合（插件自己的清理走 `#localOnlyArchives` / `#localOnlyUnarchives`，**绝不通知远端**）；
- 测试可见性清单；
- Agent 工具开关；
- 主机登记与模型凭据；
- 锚点目录本身（一个空目录）；
- 端口转发（只在内存里，重启即失效）；
- 终端会话。

## 3. 重建：seed 是一次有损投影

重建路径是「远端快照 → 截窗 → 过滤 → 改写 → 一次性种下」。四步都丢东西，而且丢的东西**不写在同一条规则里**，所以任何一步变化都会换一种症状。

### 3.1 截窗

快照最多 `mirrorMaxEvents`（默认 2 000）条，截断时 `seedWindow` 会切到某个完整轮次。窗口之外的事件**永远不会被重放**——镜像不承诺更早的历史。所以「重建结果」不是远端会话的时间函数：同一会话今天重建窗口是 1—2000，下周可能是 800—2799，两次折叠出来的本地投影理论上可以不同。对严格折叠（见 §4.1）而言，这就是「重启两次，一次成功、一次锁死」。

### 3.2 过滤

`isInjectedContext` 是重放上**唯一剩下的**内容相关过滤器，而它是一个**白名单**：`user/message` 的 `source.kind` 落在 `INJECTED_CONTEXT_SOURCES` 里才丢，或者结构上声明了 `form` 为 `instructions` / `catalog` / `snapshot` 才丢；`source` 缺失、`kind: 'user'`、`kind: 'compact-checkpoint'`、以及这个版本从没见过的 kind 一律保留。`agent/inbox/spliced` 与压缩括号 `compaction/start`/`end` 都在重放一侧——前者是队列的持久历史（见 [sessions.md](sessions.md) §3），后者是轨迹与统计面板渲染压缩所必需（见 [session-events.md](session-events.md)）。

它曾经叫 `isMirrorNoise`，规则是「`source.kind` 既不是 `user` 也不是 `compact-checkpoint` 就是注入」；那个名字下还丢过两个**类型层面**的类，`agent/inbox/spliced` 与压缩括号 `compaction/start`/`end`。三类丢弃后来全都反转为保留——队列行是队列的持久历史（见 [sessions.md](sessions.md) §3），压缩括号是轨迹与统计面板渲染压缩所必需（见 [session-events.md](session-events.md)），所以现在的角色表里不再有「丢弃」这个答案（`mirror-event-roles.test.ts` 的 `has no role left for a type the mirror simply drops` 钉住了这一点）。

不可恢复的那个是 goal 的轮次计数。这条排除规则在写下时与当时存在的每一个生产者都一致，**与以后新增的每一个都相反**，而 goal 正好属于后者：DSH 的续跑为每一轮追加一条 `user/message`，`source` 是 `{ kind: 'goal', goalId, revision, round }`，而**这是唯一携带该计数的事件**。把它丢掉，严格折叠（`@deepseek-ai/dsh-goal`）就在声明 `roundsStarted: 1` 的 `goal complete` 上读到 `0`，抛 `goal complete does not preserve the current counters and timestamps`，并把首错锁进投影的 `failure`。丢掉的那条事件**补不回来**：重放地板已经越过它的 seq，机制上没有任何「重放一次」能把它取回，所以这一类错误的代价是永久性的；而保留一条不必保留的事件的代价只是一张用户能看见的多余卡片。这条链的完整复盘见 §5。

同一份名单还承担「哪些来源是本地视图」的判断：`plan-mode`、`model-selection`、`user-approval` 在 `INJECTED_CONTEXT_SOURCES` 里，因为本侧从投影里写自己那份、或者已经用一张活卡片代替了它，重放一条只会复制 Host 已经跟踪的状态。

白名单的完整性与「新增一个 source kind 不再自动变成新 bug」这两件事由两个测试钉住：`mirror-event-roles.test.ts` 的 `keeps every automatic turn and every injected turn trigger` 逐个断言十一条真实触发来源（`goal`、`tool-goal`、`agent-message`、`team-message`、`subagent-settled`、`subagent-report`、`webhook`、`schedule`、`tool-jobs`、`cordis-host-runner`、`retry`）都**不**被丢，并断言一个不认识的来源也保留；同一条结构性半条由 `keeps injected remote context out but lets a real prompt through` 里那个 `{ kind: 'some-new-producer', form: 'catalog' }` 的用例钉住。

值得注意的是，**客户端的分类本来就有**：`dsh-client-ui-chat` 用 `KNOWN_FORMS`（`instructions` / `catalog` / `snapshot` / `notice` / `relay` / `recall`）和 `contextProducer(source)` 决定哪些消息折成上下文卡。镜像现在只丢那三个「常驻上下文」的 form，其余交给呈现层——这与之前「在传输层替客户端做决定」正好相反。

### 3.3 改写与一次性

`toSeedEvent` 把替换降级成追加（唯一例外是窗口仍持有区间的压缩检查点），`request/header` 被换成本地锚点。seeding 本身不发出事件，所以所有依赖 `session/event` 监听器的级联都要事后补一次——`#pinSeededTitle` 就是为此存在的。

### 3.4 重建到底丢了什么

| 状态 | 重建后 | 后果 |
|---|---|---|
| 队列行 | 窗口内重放保留，窗口外靠 `session.pending` 补齐 | 断连时回落到重放出来的 `inbox` 投影，也就是停在上一次主机写下的样子（见 [sessions.md](sessions.md) §3） |
| 标题 pin | 消失后重 pin | 日志里每次重建多一条「用户重命名」 |
| `plugin:dsh-waypoint/*` 记录 | 消失 | 空洞与归属告警的历史不再可查 |
| `actionCards.queued` | 只按重放的 splice 重算（`turn/start` 清 `calls`，`source.kind === 'action-cards'` 的消息清 `pendingStatus`） | `queued` 折的是重放的 `agent/inbox/spliced`，因此它就是远端主机写下的排队数；`calls` 在每轮开始时清空，所以「上一轮没拿到结果的提案」不会留下卡片 |
| 附件字节 | 只预热窗口内的 | 窗口外的图片保持空白卡片 |
| `request/header` | 由 `localQuestionHeader` 重造，只含 `ask_user_question` | `contextBreakdown.toolsTokens` 描述的是这个假头，不是远端的真实工具集 |

## 4. 冲突来源，归成六类

六类不是并列的清单，它们各自是那两条公理的一个违反面。先给归并，再逐类展开：

| 类 | 违反了哪条 | 一句话 |
|---|---|---|
| 4.1 派生折叠吞了有损输入 | 读者唯一的前提 | 读者只有一个，但它读的那份重放是残缺的 |
| 4.2 同一事实双写 | 写者唯一 | 本地先写一次，再转发一次 |
| 4.3 本地权威覆盖远端 | 写者唯一 | 本地把自己那份推成远端那份 |
| 4.4 双表示 | 都不是（是基础设施） | 同一个概念两个拼写，转换点超过一个 |
| 4.5 本地身份伪造 | 写者唯一 | 本地事件伪装成远端事件或用户事件 |
| 4.6 缓存过期而非错误 | 读者唯一 | 读到的是一份缓存的远端数据，而不是重放 |

4.1 与 4.6 都落在读侧，但方向相反：4.1 是**读了完全部输入却读错**（输入本身缺），4.6 是**读了一份不是重放的副本**。前者只能靠修重放，后者只能靠删副本。4.4 不违反公理，却让违反变得难以发现——一个概念的第二个拼写就是第二条读路径的入口。

### 4.1 派生折叠吞了有损输入

`REPLAYED_PROJECTIONS` 把 `todos`、`permissions`、`plan`、`agentPreset`、`model` 列为「重放即正确，不要碰」，并有一个测试钉住「不给它们装适配器」。按读者唯一这条公理，这张表是对的：本地不该有第二个读者。它唯一的隐含前提是**重放无损**，而 §3 表明重放有损。所以缺陷不在表里，在重放；任何「给这几个投影补一个远端读取」的修法都是在把前提错误换成公理错误。

goal 不在那张表里（它是一个命名空间，其中 `get` 委托、其余七个操作转发），但它踩在同一个前提上：`goals.get` 走 `delegate`、读本地重放，按公理是对的（§1.2）。它坏在写侧的 §3.2。

各折叠对「输入不完整」的耐受度差别极大：

| 折叠 | 输入 | 不完整时 |
|---|---|---|
| `goal` | `goal/change` + `source.kind === 'goal'` 的 `user/message` | **严格且首错锁存**：`applyGoalProjection` 保留第一条错误后永久返回原状态 |
| `todos` | `todo/write`，`turn/start` 清空 | 宽容，最多少一张清单 |
| `permissions` | `permission/preset` + `sandbox/mode` + `approval/policy` | 宽容；但见下方关于 `agent/created` 的注 |
| `plan` | `plan/mode` | 宽容 |
| `turnOutline` | `turn/start` 之后第一条 `source.kind === 'user'` 的消息 | 预览空白，不报错 |
| `actionCards` | `tool/call` + `tool/result` + `agent/inbox/spliced` + `source.kind === 'action-cards'` 的消息 | `queued` 计数与 `pendingStatus` 偏移 |
| `worktree` | `plugin:worktree/created`（只认 `ignorable: true` 的记录） | 窗口内可重放（重放与 seed 都已保留远端插件记录，见 §2.1）；窗口外照例丢掉 |

关于 `permissions` 还有一条容易漏的，而且它比「宽容」更严重：门面是用 `ctx.agents.enter(agent)` 注册的，而 `enter` **不**发出 `agent/created`（只有 `register` 会 `announce`；`dsh-agent` 的 `enter` 只把条目放进 `store`，`agent/disposed` 也只在 `announced` 之后才发）。因此 DSH 里所有「创建时 pin 一次」的逻辑（`permission-presets` 的 `pinInitialPermission`，挂在 `ctx.on('agent/created', …)` 上）不会在镜像上运行。按写者唯一，这是**对的**：那一 pin 会往本地日志写伪造的 `permission/preset`，跳过它等于尊重公理。

代价落在读侧，而这一半**不在本仓库里**：`dsh-permission-presets` 的 `derive(state)` 是 `state.sandbox ?? this.ctx.shell.sandboxMode`、`state.approval ?? this.ctx.approval.config.policy ?? 'ask'`，于是当窗口里既没有 `permission/preset` 也没有 `approval/policy` 时，兜底的是**这台机器的**部署常量，不是远端的答案。同一个镜像在两台客户端上因此可以显示不同的权限预设。这是 §4.6 的一种：读者唯一，但缺值时的兜底不是「没有」，而是一个属于本机的常量；正确的空态是「远端没说过」。

**上游限制：缺值兜底用的是本机常量。** 上一条的读侧一半无法在这里修好，只能记为限制。`derive` 属于 `@deepseek-ai/dsh-permission-presets`，不在这个仓库里；镜像能做的只有「让窗口里总有那两条事件」（让宿主机写它们），而预热窗口之外的会话、以及一个从未被钉过的冷会话，都可能没有。只要 `derive` 用 `ctx.shell.sandboxMode` 与 `ctx.approval.config.policy` 兜底，缺值的镜像就仍然会显示本机的部署默认。

按本页的判据（§6 第 5 条），这是**已知违规**而不是可接受的设计：它让一个本地常量冒充远端事实。绕过它的唯一形状是在本侧造一个「远端没说过」的空态，而那需要在呈现层直接读投影、不经过 `derive`——那是另一条读路径，也就是 §1 排除的第二个读者。所以它留在这里，等上游把兜底改成可表达「未知」的值。在此之前，「同一个镜像在两台客户端上预设不同」这条现象应当按限制读，不该按 bug 读。

### 4.2 同一事实双写

「先本地写、再转发」的路径不只一条，失败时的形状却都一样：本地看起来成功了，远端没动，重放回来还会把本地改回去。按写者唯一，这张表里凡是有两处可写的地方，它的「顺序」本身就不该存在——状态没有第二份可写的地方。**现在表里已经没有一行是「本地先」的**，所以这张表存在的意义变成了历史：它点名的七条路径逐条裁决完之后，只剩标题 pin 还是真正的本地写。

| 事实 | 顺序 | 本地写点 |
|---|---|---|
| 模型选择 | **只转发** | `installSelection`：已物化的镜像不写本地；草稿记在 `PendingBlankSession.selection` 字段上，物化时转发一次 |
| 沙箱模式与权限预设 | **只转发** | 切换走 `setPermissionPresetOnHost`，把主机的 `/permission <preset>` 命令转发过去；本地 `sandbox/mode` 追加不转发 |
| 审批策略 | 转发，本地不写 | `installMirroredApprovalPolicy` 直接返回 `undefined` |
| 重命名 | **远端先**（刻意反向） | 远端成功后由重放的 `session/title` 更新本地 |
| 归档 / 取消归档 | **远端先**（两个方向都是） | `remote/archive.ts`：远端成功之后才写本地；失败保留行并拒绝 |
| 队列变更 | **只转发** | 同一条 `createMirrorInbox`：读宿主机，mutator 一律答 `false` / `[]`；编辑/删除/steer 走 `applyMirrorQueueMutation` → `PendingQueueBridge.mutate` → 宿主机自己的 `sessionController.updateQueue` |
| 标题 pin | 只本地 | `#pinMirroredTitle` |

两条反向顺序各自有明确理由，都写在对应适配器里：归档先藏起一行，而藏起来正是让镜像无法重试的动作，所以它和重命名一样只能远端先；重命名则是没有修复路径（本地写了就永久分叉）。按写者唯一，这两个理由其实指向同一个结论——**「顺序」只是缓解手段，真正的说法是「这件事有没有本地副本」**：重命名与归档都没有本地副本，所以它们天然合规，远端失败时保留原样而不是在本地先写一半。新增一条路径时，正确的问题不是「先写哪边」，而是「为什么需要两个写者」。

模型选择走完这一步之后，这一列里它已经没有本地副本可写了；沙箱模式与权限预设也随着预设切换改走主机命令而清空。**这张表现在没有「本地先」的行了。** 数一遍，七行是：三行纯转发（模型选择、审批策略、队列变更——前两者本地不写，队列的写点全在宿主机）、两行刻意远端先（重命名、归档/取消归档）、一行只本地（标题 pin），余下一行是沙箱模式，它是「已按公理消掉」的占位而不是一种现行做法。所以「先写哪边」这个问题在表里已经没有一行还需要答案；这张表现在的用途只有两个：记录这七条路径各自被裁决成了什么，以及给下一个想加第八行的人看前七行的答案。

### 4.3 本地权威覆盖远端

两处本地会把「我这边的值」推给远端，即把本地当写者。已经消掉的三处是：挂载时对齐沙箱模式（§1.1）、任意本地 `sandbox/mode` 追加的转发（现在切换走主机自己的 `/permission <preset>`）、以及归档前先写本地那一半。剩下这两条都不是"把本地值推上去"，而是"本地有一份远端不知道的集合"：

- **插件自己的归档**：`#localOnlyArchives` 覆盖的归档不会到远端，于是本地归档集合严格包含远端归档集合，这是永久分叉，不是缓存。这是有意为之的本地视图（§2.4），代价是它必须永远不和远端集合做等值比较——一旦做比较就会得出"远端多算了一行"的错误结论。
- **测试可见性**：隐藏一个已镜像的工作区会归档本地行；远端毫不知情。只应存在于测试，前提是它从不与生产数据混在一个 profile 里。

### 4.4 双表示

镜像里几乎每个概念都有两个拼写，转换点如果超过一个就会归错机器：

| 概念 | 本地拼写 | 远端拼写 | 唯一转换点 |
|---|---|---|---|
| 工作区 | 锚点（空目录） | `remoteRoot` | `remoteFileContext` |
| 会话 | `localSessionId` | `remoteSessionId` | `mirrorFor` / `key(hostId, remoteSessionId)` |
| 事件 | 本地 seq | 远端 seq | `remoteToLocalSeq` + `replayWindow` |
| 审批 id | 卡片用 tool call id | 审计用 `approval/asked` 的 id | `approvalCalls` |
| 提示 | 客户端铸的提交 id | 同一份 id，由远端写进 `source.rpcId` | `messageRpcId`（本地这边只剩 `pendingUsers` 记账） |
| 路径 | 锚点内路径 | 远端绝对路径 | `classifyDirectory` |

`sandboxPolicy.resolve` 的那 5 秒窗口是一种**时间上的双表示**：它把「会话」映射成「主机」，只在紧邻的同步调用里有效。

「提示」那一行是这一节里唯一被彻底删掉的一处双表示，值得说明它为什么不再算两个拼写。本地不再追加乐观副本，于是**没有第二个 id 需要对齐**：消息在客户端铸 id，`promptSession` 把它作为 `requestId` 转给远端，远端把它记成那条 `user/message` 的 `source.rpcId`，重放回来时还是同一个 id。`messageRpcId` 只是从两个方向读同一个字段，不是转换点；`pendingUsers` 里那个 `rpcId` 只回答「这条回声是不是我刚发的」，回声到达即消。它之前是三层相似度（text / attachment signature / attachment shape），每一层都是对「远端有权改什么」的猜测，而猜错的形态是**认领另一个客户端发的同文本消息**。

### 4.5 本地身份伪造

只剩**一种**本地事件在日志里「假装」成别的东西：标题 pin 写成 `source.kind: 'user'`，于是日志里它与一次真实的重命名不可区分。另外两种都已经不存在——乐观 `user/message` 随本地副本一起删除，合成 `turn/end` 随 `closedTurns` 一起删除。

伪造本身是必要的（`titleService.rename` 是唯一会 pin 标题的入口，而 DSH 的 `onUserMessage` 与 `ensureFallback` 只在用户来源的标题上收手）。要求是：**伪造的事件必须能在一个地方被识别出来**，否则重建时只能靠「类型分类」猜该不该保留——§3.2 的 bug 正是这个猜法的产物。

而这一条现在**并没有完全做到**，得直说：pin 的识别方式是 `MIRROR_WRITES_TOO` 里的**类型成员资格**，也就是本页正在批评的那种「按类型猜」。`MIRROR_WRITES_TOO` 里的 `session/title` 与 `session/title-llm-request` 同时是远端也会写的类型，所以 `#transcriptBeyondRecord` 只能说「这条可能是本机写的」——它把两个方向都放过了：漏报一次（远端写的一条被当成镜像自己的追加）是可以接受的代价，而这正是当前实现唯一能给出的答案。真正的形状是让 pin 带上一个只有本机能写的标记（`plugin:` 命名空间，或 `surface` 元数据里的位），那样识别不靠类型；在没有那个标记之前，这张表就是「一处」，但它是「会员名册」而不是「身份证」。

### 4.6 缓存过期而非错误

最后一类不会报错，只会给出偏旧或偏小的答案。判据只有一条：**过期会不会放大能力**。「放大」指它让远端本来会拒绝的操作看起来可以（或反过来），「缩小」指它只是少给一点东西。放大的一律删掉；缩小的保留，但必须在这里写明为什么是缩小，否则下一个读代码的人无法判断它是否还安全。

| 缓存 | 位置 | 过期后的答案 | 放大还是缩小 | 处置 |
|---|---|---|---|---|
| `remoteArchived` | `mirrors.json` 的 `MirrorRecord` | 远端已归档的会话被显示成可写，提示在本地放行、到远端才被 `ArchivedSessionGate` 拒 | **放大** | 保留，但收紧到最小：只在 agent 真的报了归档集合（`session.archive-list`）时才写，agent 不报就一个标志都不动。这样"过期"只能是"上一次远端说的"，而不是"本机的猜测" |
| `permission/preset`、`sandbox/mode`、`approval/policy` | 重放事件（本机不写） | 不适用：没有本地副本 | — | 已按 §4.2 消掉；切换走主机自己的 `/permission <preset>` |
| `pendingSelection` | `MirrorRuntime` | 选择器退回主机已记录的那个模型 | 缩小 | 保留。只活在一次往返里，回显或失败即清 |
| `RemoteChangesCache` | `remote/workspace-changes.ts` | 变更卡重新问远端，或短暂显示空卡 | 缩小 | 保留（上限 256 条 LRU）。它缓存的是"远端某轮改了什么"，过期只会少一张卡，不会让一个被拒的操作看起来成功 |
| `reportedTruncations` | `remote/fs.ts` | 同一个目录的"列表被截断"警告可能重复一次 | 缩小 | **已加上限**（`REPORTED_MISS_LIMIT`，与旁边的 miss 集同款）。之前无上限：面板停在一个持续变化的树上会一条路径一个条目地长下去 |
| `reportedMisses` / `#routingMisses` | `remote/fs.ts`、`remote/routing` | 同一条路由失败可能重复记一次 debug | 缩小 | 保留，已有上限 |
| `#mintedPaths` | `WorkspaceAttribution` | 一次 `@` 引用找不到它刚观察到的远端路径 | 缩小 | 保留，随 runtime 消失 |
| `mirror-windows.json` | 边车 | 重放窗口变窄，更早的历史要重新 seed | 缩小 | 保留。窗口窄的代价是"多读一次快照"，不是"多出一个假答案" |
| `MODEL_CATALOG_TTL_MS`（60s） | `service.ts` | 模型目录晚 60 秒才反映远端的 provider 变化 | 缩小 | 保留。Settings 页几秒一刷，而这个目录只在远端凭据变化时才变 |
| `SSH_SCAN_TTL_MS`（30s） | `service.ts` | SSH 清单晚 30 秒 | 缩小 | 保留，且面板有显式 rescan |
| 可见性与通知 TTL | `mirror/client-claim.ts` | 一条通知过期未投递就丢 | 缩小 | 保留：丢一条提示，不会让某个操作看起来成功 |

**为什么这张表比一眼看上去重要**：每一条"保留"都是一次判断，而判断会被后来的人推翻或误用。写清"为什么是缩小"是唯一让它可复核的方式——一条写不出理由的缓存，按 §7 的第三优先就该删掉。

### 4.7 修本页主题时定下的两条规则

这两条不是缓存判断，而是「新增本地状态」这道题在本页自己身上给出的两个答案。它们各自拒绝了一种看起来很自然的放法。

**（一）草稿的旋钮记在草稿对象上，不追加进草稿的日志。**

权限预设、审批策略、模型选择在草稿上都没有远端可写——远端会话还没创建。自然的做法是写进草稿自己的日志，因为那是「本机唯一的一份」；但**物化可能复用那份日志**：草稿被归档再恢复时，`#teardownStalled` 会把仍然活在 `#sessions` 里的那个 `Session` 交回给 `#reattachExisting`，而后者只在它上面重放快照后缀，一条既有事件都不会被移除。于是一条本地追加会留在变成镜像的那份日志里，并成为 `#transcriptBeyondRecord` 眼里的「水位线之上、本机没写过的节点」——远端从没写过的 `permission/preset` 或 `model/selection` 被读成远端内容，重放地板被抬到 `snapshot.cursor`，中间到达的远端事件被静默丢弃（`#transcriptBeyondRecord` 的修复分支正是 `record.lastSeq = Math.max(record.lastSeq, snapshot.cursor)`）。pin 被漏在 `MIRROR_WRITES_TOO` 之外时是同一个故障。所以正确的位置是草稿对象本身（`PendingBlankSession` 上的字段），物化时**一次**转发，之后由重放接替。

**三个旋钮现在都记在 `PendingBlankSession` 上，物化时各转发一次。** 它们曾经一个都没有这样做，而三种坏法各不相同——记下来是因为每一种都在代码里看起来更省事：

- **权限预设**曾走过最危险的那条：适配器对草稿答 `false`，落到原装 `permissionPresets.set`，后者用裸 appender 往**草稿的日志**里写 `permission/preset`、`sandbox/mode`、`approval/policy` 三个键。物化时那份日志被 `#reattachExisting` 复用，于是这三个键成了镜像日志的开头，正是本节开头描述的那个故障。
- **审批策略**曾经最安静：`forwardApprovalPolicy` 对草稿返回 `false` 而不抛错，适配器于是返回 `undefined`——既没写本地、也没转发，选择被**静默丢弃**，没有故障也没有效果。
- **模型选择**曾经是最接近正确的那个，但它写的是草稿日志，所以仍需 `MIRROR_WRITES_TOO` 兜着（§2.1）。

现在 `setPermissionPresetOnHost` 与 `forwardApprovalPolicy` 都把值记在 `PendingBlankSession` 的 `permissionPreset` / `approvalPolicy` 字段上并返回 `'draft'`，`selectForBlank` 记 `selection`；适配器只在 `'not-mirror'` 时回落到原装方法。这条规则值得写在这里，是因为它一旦丢了，下一个人会重新把三个键 JSON 进草稿日志——那在三份代码里都看起来更省事。

**（二）队列坞只在已连接时读宿主机，否则回落到重放的 `inbox` 投影。**

`pendingQueues(runtime)` 先看主机相位，不是 `connected` 就答 `undefined`，把读者交给 `queuedInput`。理由是 `runtime.pending` 是「主机上一次的答复」，而这一侧无法判断它有多旧：一台主机已经排空的队列会继续被渲染成当前输入，且没有任何迹象表明那只是一份快照。重放是诚实的回落——它是主机真正写进日志的那一份。代价被接受：一条主机已接受、但还没落进它日志的条目，在连接恢复前不可见。

现在的实现正是这样：`pendingQueues` 以 `#hostPhase(...) !== 'connected'` 开头返回 `undefined`，而 `runtime.pendingAt`——记录「这份副本读到什么时候」的字段——连同 `types.ts` 里的声明一起删掉了。它唯一的下游用途是判断副本有多旧，而现在的规则是「不必判断，干脆不用它」。这是「删掉一个状态」而不是「修好一个状态」，所以它同时也是 §1 的一次应用。

## 5. 一个已实证的案例：goal 锁死（已修复）

这条链值得完整走一遍，因为它的因果形状比结论更有用：**写入侧只错了一处（丢一条事件），读取侧却永久失明。** 它已经修好，修法就是 §3.2 的白名单，所以这一节现在是过去时。

当时的日志是这三条：

1. 远端追加 `goal/change` create（`roundsStarted: 0`）；
2. 远端追加第 1 轮的 `user/message`，`source` 是 `{ kind: 'goal', goalId, revision, round: 1 }`——**这是唯一能推进 `roundsStarted` 的事件**；
3. 远端追加 `goal/change` complete（`roundsStarted: 1`）。

镜像在第 2 步把它当噪声丢掉，于是本地折叠看到的是 `0 → 1` 的跳变，`applyGoalEvent` 的 `validateSnapshotTransition` 抛 `goal complete does not preserve the current counters and timestamps`，`applyGoalProjection` 把这个错误锁进 `failure`；DSH 的 goal 访问从此拒绝这份投影，而客户端视图仍停在上一个合法值。当时用户能观察到的三件事：

- 横幅停在最后一个合法值（它看起来完全正常，这正是它难以被发现的原因），而首错锁存意味着这个会话之后**所有** `goal/change` 本地都不再折叠；
- 横幅上的编辑/清除用本地投影的 revision 转发，远端已经是下一个 revision，于是 `GOAL_STALE_REVISION`。这条与锁存无关，它是**投影落后**的后果：本地停在旧 revision，远端只认新的。
- 暂停按钮的语义由 `phase` + `activation` 决定，而 `activation` 只存在于跑这段对话的那个进程里：重放的 `goal/change` 一律折成 `disarmed`。所以横幅的 Resume/Pause 必须经 `host/session/goal` 读宿主机的视图；这条读路径与锁存无关，它是另一件事的修复（[sessions.md](sessions.md) §6 的 `remoteGoal`/`installMirrorGoalActivation`）。

远端一切正常，本地永久失明。当时记下的出路是「重建镜像」，而重建会再遇到同一条规则——除非窗口已经不含那条事件。这个「唯一的出路反而不可靠」才是当时最糟的部分。

**是什么关掉了它。** 三步，各自对应本页的一节：

- **写侧**：`isInjectedContext` 从排除规则改成白名单（§3.2），所以那条 goal 轮次现在会被重放，`roundsStarted` 折得出来，`failure` 根本不会被置上。这是修复本身。
- **读侧**：锁存仍然是锁存——它是 `@deepseek-ai/dsh-goal` 的严格折叠，这个仓库改不了它。能做的是**把它报告出来**：`#latchedGoal` 读投影的 `failure`，`#noticeLatchedGoal` 在挂载与每次 poll 后各查一次，一旦非空就发一条 `mirrorGoalLatched` 通知并置 `runtime.latchedGoalNoticed`，所以一个不变的状况只报一次而不是每个 tick 报一次。
- **恢复**：不是插件去重建。镜像会话没有持久化日志，所以**重新打开这个会话**就会从主机快照重新 seed，而修正后的过滤器让它这一次折得干净。插件侧没有任何按引用替换会话的动作——`mirror-goal-replay.test.ts` 的 `is reported once and left alone, because reopening the Session is the recovery` 同时断言「报了一次」和「`localSessionId` 没变」。

**剩下的代价，要如实写。** 恢复能成立的前提是**那次重开会重新 seed**，而不是复用还在内存里的那份日志。两种情形因此分开：

- **进程已经重启过**（或本地 Session 已不在 `#sessions` 里）：镜像日志本来就是内存的，重开时 `#ensureMirrorOnce` 手里没有可复用的 Session，于是从远端快照重新种一遍，而修正后的过滤器让这次折叠干净。这是绝大多数情形——用户看到横幅冻结，重启应用是最自然的动作。
- **同一个进程里**只是归档再恢复：`#teardownStalled` 会把仍然活在 `#sessions` 里的那个 Session 交回给 `#reattachExisting`，后者只在它上面重放快照的**后缀**，既有的事件一条都不会被移除。于是那份旧的 latch 留在投影里，`#noticeLatchedGoal` 会继续报同一个原因，而重开这一次不解决它。

真正无法修复的是第三种：主机自己那份日志缺了那条轮次（不是本侧过滤器丢的，是远端根本没写）。这时重放什么版本都不会折出正确的计数，通知会一直报，而正确的结果是让用户知道「远端那份日志本身不完整」。

这条链的形态值得记住，因为它不是 goal 专有的：**一个为「保护」而设的机制（首错锁存），把一次残缺放大成了永久残缺。** 按读者唯一，放大在这里是多余的——读者本来只有一个，一次读不全就该在下次读全时恢复，而不是把「我读不懂了」记成终态。

## 6. 新增状态时的判据

写到这里，判据可以具体化成五个问题。前两条直接来自公理，任何一条答不上来，就不要把状态放进来。

1. **它会往会话日志里写吗？** 会，就停下。唯一允许的是 `request/header` 那种「本地根本没有远端对应物」的锚点（§1.1）。要持久，去日志外面。
2. **它是「问远端要」还是「重放出来」？** 只允许后者。任何缓存远端答案的路径都必须能回答「这份缓存过期时会不会放大能力」，回答不了就不要让它决定 UI。
3. **重建之后它该是什么？** 如果答案是「和现在一样」，它需要一条持久化路径（`mirrors.json` 或它自己的边车），不能只活在内存日志里。
4. **它有几个拼写？** 两个以上就必须指出唯一的转换点（§4.4）。
5. **缺值时它是什么？** 空态必须是「远端没说过」，不能是「用我这台的默认」（§4.1 的 `permissions`）。这条最容易被写成兜底，而兜底正是本地冒充远端的入口。

配套的回归检查，按投入从低到高。前三条已经落地，最后一条还开着：

- **已落地**：`packages/local-plugin/test/node/mirror-event-roles.test.ts` —— `classifies every event type this build knows` 要求 DSH 已知的每个事件类型都在角色表里有答案，`has no role left for a type the mirror simply drops` 要求表里不再有「丢弃」这一档。两条合起来正是原先那条待办：不允许任何来源落进「非 user 即噪声」的兜底。
- **已落地**：`packages/local-plugin/test/node/mirror-goal-replay.test.ts` —— `folds create, its round and its completion without latching` 断言本地折叠无 `failure`、`roundsStarted` 为 1、横幅跟到 complete；`latches when the round message is missing, which is what the old filter produced` 用同一份日志去掉那条轮次，断言它**仍然**锁死（没有这一半，将来某个「什么都保留」的过滤器会让这个文件继续通过却什么也证明不了）；`is reported once and left alone, because reopening the Session is the recovery` 钉住报告与「不换会话」两件事。
- **已落地**：`packages/local-plugin/test/node/mirror-plugin-records.test.ts` —— `the two replay paths` 一组把同一个 `plugin:worktree/created` 分别走实时流与快照 seed，再断言两边折出的记录逐字段相同、且都等于 DSH 自己的读者（`pluginRecordOf`）认得的那一条。两条路（`commitPluginRecord` 与带上 `ignorable` 的 `toSeedEvent`）任一退化都会让它变红。
- **还开着**：一条「重建两次结果相同」的性质测试：同一份远端日志跑两次 `#buildSeedWindow` + 折叠，投影必须逐字段相等。

## 7. 当前实现，以及它付的代价

两条公理不给选项，只给判据。实现已经按它们收敛到下面这个形状；四段各写「现在是什么」和「这笔设计的成本」，因为成本才是复核时该看的东西。

**重放尽力无损（写侧，对应 §3.2 与 §4.1）。**
`isInjectedContext` 用 `INJECTED_CONTEXT_SOURCES` 显式列举注入来源，名单外的一律保留，注入上下文交给客户端隐藏（它本来就会）。这样 goal 轮次、trigger 卡片与 `turnOutline` 预览都拿得到输入，并且「DSH 新增一个 source kind」不会自动变成新 bug。代价是本地日志多出节点，所以 `#transcriptBeyondRecord` / `MIRROR_LOCAL_APPENDS` 的判定必须跟着复核——这是本仓库自己记录过的漂移方向。

远端 `plugin:*` 记录同样无损：`eventRole` 只把**本插件自己的** `plugin:dsh-waypoint/` 当作 `local-only`，其余 `plugin:` 类型按远端 bookkeeping 重放；`ignorable` 随线上传输并带到 seed，实时路径改用 `appendPluginRecord` 提交，于是 `pluginRecordOf` 认得出它。副作用落在方向相反的那一半——`MIRROR_LOCAL_APPENDS` 不再包含远端记录，所以 `#transcriptBeyondRecord` 现在会**发现**日志里的远端插件记录，而不是把它当成自己的簿记。`MIRROR_WRITES_TOO` 也在白名单那次改动里失去了 `user/message` 与 `turn/end`，这条判定因此更严格。

**本地写入留在日志之外（写侧，对应 §1.1 的表）。**
队列读远端（`session.pending` / `session.queue`，见 [sessions.md](sessions.md) §3）；`#sendPrompt` 不追加本地节点；取消不合成 `turn/end`；`model/selection` 只转发；重命名与归档一律远端先，能力缺失就拒绝而不是本地改一半；标题 pin 是写明的唯一豁免（理由见 §1.1 那一行）。代价要正面承认：入队、提示、模型选择各多一次往返；断连时队列回落到重放的 `inbox` 投影（§4.7）；取消之后 UI 会显示「仍在运行」直到远端真的结束。

草稿的三种选择——权限预设、审批策略、模型——同样不在日志里，而是记在草稿记录上、物化时各转发一次（§4.7）。理由是那段日志会被物化**复用**成镜像的 transcript，任何本地写都会变成远端没写过的事实，而 `#transcriptBeyondRecord` 会把它读成远端内容。

**读侧不留副本（对应 §4.6）。**
`RemoteChangesCache`、`remoteArchived` 这类缓存逐个回答过「过期会不会放大能力」，答案落成 §4.6 那张表：没有一项被判为「放大到必须删」，`remoteArchived` 只在远端报了归档集合时才写，`reportedTruncations` 有上限。代价：缺数据时 UI 更空、更慢，但每次显示的都是真的。

`permissions` 的缺值兜底是这条规则唯一的例外，而且不在本仓库：`derive` 用本机 `ctx.shell.sandboxMode` 与 `ctx.approval.config.policy` 顶上（§4.1 的「上游限制」）。按本页判据它是已知违规，不是可接受的设计。

**不新增远端读取。**
把 `goals.get` 改成转发、加一个「从主机重新同步」按钮直接问远端——两者都违反读者唯一（§1.2）。合法的恢复动作只有一个形状：**重新 seed、再重放**。它慢，但它不引入第二个读者，也不需要回答「两份答案不一致时谁对」。

**结构性配套（上面每一条都依赖它）：**
- **本地事件必须可识别**：要么进 `plugin:` 命名空间，要么在 `surface` 元数据里带标记。判定「重建时该不该留」不能靠猜类型语义——goal 那个 bug 就是猜法的产物。
- **本地事实必须有日志之外的容身处**：否则移出日志无处可放。草稿的三项选择就落在草稿记录上，而不是它的日志里。
- **空态必须能表达「远端没说过」**：拿本机默认替代它是本地冒充远端最隐蔽的一种。

## 8. 一处已同步改写过的邻页句子

[sessions.md](sessions.md) 曾经在讲队列时写「它活过重启」，而同一页又写「镜像会话不带持久化日志」。两句不能同时为真：本地日志没有持久句柄，所以任何只活在那份日志里的东西都不活进程重启。那句已经改掉了，而这里值得记一笔的是**它现在为什么又不构成矛盾**：队列行不再由镜像写，`agent/inbox/spliced` 是远端自己写的历史（[sessions.md](sessions.md) §3「收件箱：远端唯一的队列」），所以队列在进程重启后仍然存在——不是本地日志记住了它，而是重新挂载时远端快照里就有它。换句话说，**它的持久性来自远端，而不是来自本地那层存储**；本地那份（`runtime.pending` 与 `inbox` 投影）仍然随进程消失，只是消失之后还能再读到。

这也是本页判据的一次正面例子：一个状态之所以能活过重启，是因为它被放在「远端」这一侧，而不是因为本地把它偷偷写进了日志。

## 9. 相关页

- [镜像会话](sessions.md) —— 本地会话怎么诞生、门面 Agent、四种入口、归档/重命名/fork；
- [上行事件与压缩](session-events.md) —— 两条流加一个 poll、游标推进、空洞的五种状态、序号映射为什么落盘；
- [会话适配器](session-adapters.md) —— 命名空间分类：什么转发、什么拒绝、什么留本地；
- [远端工作区](workspaces.md) —— 锚点、同步 pass、三种状态、移除与恢复；
- [踩坑记录与历史决策](../contributing/pitfalls.md) —— 已经修掉的相关坑，以及被否掉的替代方案。
