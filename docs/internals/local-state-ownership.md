# 本地状态的所有权：影子会话自留了什么，以及它怎么和远端冲突

这页写给要给镜像会话**新增任何本地状态**、或者正在解释「这个值为什么和远端不一样」的人。它先给两条公理，再盘点影子会话在本机到底留了多少东西——日志里的、磁盘上的、内存里的、以及有意只属于本机的——逐条按公理裁决，然后按裁决把冲突来源归成六类，最后是新增状态时的判据。把这些状态投影回本地日志的统一原则见 [分布式日志投影协议](replay-protocol.md)。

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
| 看一个关键约束案例 | [§5 goal 锁死](#5-一个关键约束案例goal-锁死) |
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

合起来的推论很干脆：**日志是远端的日志，本地的一切都必须是可丢的派生量**。因此任何本地事实若要活过重建，就必须放在日志**之外**——磁盘记录（当前只有工作区绑定与测试可见性）或运行时表——因为放进日志就等于伪造远端历史，而伪造出来的东西会在下一次重建时被同一条规则删掉。会话的影子、映射与进度都不属于可活过重建的状态：它们只在内存里，重启或影子删除后由远端快照重新 seed 一个新本地 id。

### 1.1 逐条裁决：现有的本地写入

源码里这些例外是被写下来过的：`MIRROR_WRITES_TOO` 列出「镜像也可能自己追加」的类型，`LOCAL_ONLY_TYPES` 列出「本地副本才是权威」的一个，`plugin:` 前缀自成一批。按公理逐条裁决：

| 本地写入 | 为什么存在 | 违反 | 按公理它该去哪 |
|---|---|---|---|
| `user/message`（乐观） | 按下回车立刻见到气泡，不等一次往返 | 写者唯一 | **不写**：`#sendPrompt` 不追加任何本地节点，看到的那个气泡就是重放缓存的远端那条。代价是一次往返的等待，已明确接受 |
| `turn/end`（合成） | 本地取消，或挂载时回收一个远端不再闭合的轮次 | 写者唯一 | 不写，让轮次保持打开直到远端闭合。副作用：取消后 UI 会显示仍在运行，直到远端真的结束 |
| `model/selection` | 草稿记录在 `PendingBlankSession` 上 | 写者唯一 | **只由草稿记录**：已物化的镜像只由 `installSelection` 转发一次，本地由远端重放读回；往返期间选择器读 `runtime.pendingSelection`。草稿还没有远端会话可写，物化时转发一次后再由重放接替。失败必须报错，而不是留在本地 |
| `session/title`、`session/title-llm-request` | 远端日志里的标题与标题模型请求 | 违反写者唯一——因此本地**没有**这类写入 | **不写，只重放远端事实。** 镜像日志里的 `session/title` 只来自 `appendRemoteEvent` 的专用远端重放（`withRemoteTitleReplay` 放行原来源）；本机没有 pin、兜底标题或标题模型请求。`installRemoteTitleServiceGuard` 让本机 `sessionTitle` 对镜像与镜像工作区的原生空白草稿在入口早退，`installTitleWriteGuard` 让镜像 `Session.append` 拒绝非专用重放的标题写入。草稿改名先物化远端并挂载、再由远端接受标题；原草稿日志不出现本地标题。`session/title` 与 `session/title-llm-request` 不在 `LOCAL_WRITE_REGISTRY`、`MIRROR_WRITES_TOO` 或 `MIRROR_LOCAL_APPENDS` 中，仍作为已知远端事件类型被重放；它们出现在镜像记录水位线之上就是远端内容证据，由 `#transcriptBeyondRecord` 发现，而不是被当成镜像自己的追加放过 |
| `request/header`（本地锚点） | 远端工具表在本地没有意义，本地模型不会打那些调用 | **写者唯一；保留的本地日志例外，理由最强** | 承认例外并把它关小：只写 `ask_user_question` 一个工具，绝不让它参与任何「远端有什么工具」的推断。当前 `contextBreakdown.toolsTokens` 正被它污染（§3.4） |
| `plugin:dsh-waypoint/log-gap`、`plugin:dsh-waypoint/routing-miss` | 诊断记录，自己的命名空间 | 写者唯一，危害最小 | 应移出会话日志另存；留着就要说明「只在本次挂载内可见」 |

上面六行里，只有 `request/header` 是**刻意保留的日志例外**：它是「本地根本没有远端对应物」的那一种——远端那份描述的是它的模型能调什么工具，重放过来只会让本机声称拥有调不到的工具。标题不在保留之列：本地既没有 pin 也没有兜底写入，标题只从远端日志重放；本机标题服务的入口早退与 Session 的写入边界共同保证它不能为镜像写标题（[session-adapters.md](session-adapters.md) §10 缺口二）。

诊断记录那一行（`plugin:dsh-waypoint/*`）不是会话事实：它留在本插件自己的命名空间里，危害最小，代价是「只在本次挂载内可见」（§2.1）。

其余条目按写者唯一收敛：乐观提示与合成 `turn/end` 不写本地日志，队列归远端，挂载时不对齐沙箱模式；`model/selection` 只剩草稿那一半，记在草稿记录上、物化时转发一次（§4.7）。代价写在「副作用」一列里：设计用一次往返换掉一个不会自己暴露的混合存储。

队列**不在这张表里**：它归远端 Agent 所有，镜像重放远端写的 `agent/inbox/spliced`，用合并进 snapshot 的 pending 读取（旧 agent 回退到 `GET /sessions/:id/pending`）读远端当前的队列，编辑/删除/steer 转发到远端的 `sessionController.updateQueue`（见 [sessions.md](sessions.md) §3）。沙箱模式也不在：它是远端日志里的事实，本地投影只是本机对上次重放结果的折叠，切换走 `setPermissionPresetOnHost`。

### 1.2 读者唯一对 goal 折叠的直接结论

这条公理最反直觉的推论，是它排除掉一个看起来更干净的修法。

`goals.get` 在镜像上走 **`delegate`**（`goals/get` 在 `MIRRORED_NAMESPACE_POLICY` 里是 `delegate`，因为折叠出来的 `goal/change` 已经是远端的答案），**符合读者唯一**：本地只通过重放来读。goal 折叠对输入完整性的要求属于写侧重放契约（§3.2），不能靠再加一个远端读取来绕过——那会引入第二个读者，并让断连时的横幅行为与联网时不同。

同理，一个「从主机重新同步 goal」的按钮只有在实现为**重新 seed、再重放一次**时才合法；实现为「问一次远端、把答案盖在本地」就变成第二个读者，正是这条公理排除的东西。

这条规则有一个**写明的例外**，不是偷偷加的：goal 横幅的 `activation` 字段确实走 `host/session/goal` 从主机读（[session-adapters.md](session-adapters.md) 的 `goals` 条目、`mirror-goal-activation.ts`、`#latchedGoal` 旁边那个 `remoteGoal`）。它不违反读者唯一的原因是**没有第二个读者**——`activation` 是进程局部状态，重放里根本不存在，所以本地那份不是「另一份答案」，而是「没有答案」。读到它的也只有一个消费者（横幅的 Resume/Pause），而且读失败时回落到原装读取，不会产生两份互相矛盾的真相。判据因此可以补一句：**加一个远端读取，只有在「重放里根本没有这个事实」并且「它只服务一个消费者」时才合法**；`goals.get` 的两条都不满足——它读的 `phase`/`revision` 就是日志里的事实，而 mutation 也读同一份投影。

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
| `agent/inbox/spliced`（队列行） | **重放**（远端写的那些），镜像不写，见 §3.4 | 有（远端 Agent 自己的队列就是它） | 由重放恢复；新增条目要等远端写下一条 splice，或由随 snapshot 合并/受门控刷新的 pending 读补上 |
| `model/selection` | 已物化的镜像**不写**，只转发；草稿也**不写日志**，记在草稿记录上 | 草稿没有，已物化没有 | 草稿的由物化时的转发接替；已物化的由远端重放恢复 |
| `session/title`、`session/title-llm-request` | 只重放远端的标题与标题模型请求（`appendRemoteEvent` 经专用 `withRemoteTitleReplay` 放行原来源）；本机标题服务与 `Session.append` 都不写 | **有**（本地保存的只有重放来的远端那一份） | 窗口内由重放保留；远端没有标题时本地也没有本地兜底；旧本地 pin 不迁移、不转发 |
| `request/header`（只含 `ask_user_question` 的锚点） | `localQuestionHeader`（seed 时） | 远端有它自己的，被刻意丢弃 | 每次重建由本地重新造 |
| `plugin:dsh-waypoint/log-gap` | `#appendPlaceholder` | **没有** | 丢失 |
| `plugin:dsh-waypoint/routing-miss` | `WorkspaceAttribution` | **没有** | 丢失 |
| `plugin:*`（远端插件自己写的记录，如 `plugin:worktree/created`） | 远端 | 有 | 读得回来（见下），但只在窗口内——窗口外的历史照例丢掉 |

远端插件记录的重放必须同时满足两半：

- `eventRole`（`packages/local-plugin/src/mirror/events.ts`）只把**本插件自己的** `plugin:dsh-waypoint/` 判为 `local-only`，别的 owner 写的 `plugin:` 记录落 `bookkeeping` 并重放。seed 过滤器因此保留远端插件记录。
- `toSeedEvent` 把 `ignorable: true` 带到 seed 上，`appendRemoteEvent` 对带标记的事件走 `MirrorRecordWriter` / `commitPluginRecord`，于是 DSH 的 `pluginRecordOf` 读得懂它是一条记录。

**剩下的仍然是窗口**：`mirrorMaxEvents` 之外的历史照例丢掉，所以一条早于窗口的 `plugin:worktree/created` 不会把 worktree 投影补回来。这是窗口本身的性质，不是这类事件的特例。

同一条推论也解释了为什么本插件自己的记录必须走 `appendPluginRecord`（经注入的 `MirrorRecordWriter`）：`log-gap` 与 `routing-miss` 都走它，所以它们至少在同一次挂载内可读；只是同样不活过重建。

### 2.2 磁盘记录

| 文件 | 内容 | 谁读它 | 冲突面 |
|---|---|---|---|
| `mirrors.json` | `MirrorState`：`version`（当前 `MIRROR_VERSION=3`）、`workspaces`（`WorkspaceRecord`：锚点、本地行、工作区行标题、远端路径/注册 id 与本地移除墓碑）、`testHidden` | `#load`/保存、同步 pass、工作区与路径归属 | 只有工作区绑定与测试可见性；不含会话记录、会话标题、本地/远端会话 id 映射、会话进度或重放表，也不缓存远端归档集合 |
| `hosts.json` | 主机登记与凭据 | 连接层 | 纯本地 |
| `preferences.json` | Agent 工具开关 | 每个模型步 | 纯本地 |
| `test-visibility.json` | 测试可见性 | 同步 pass | 纯本地，但会让镜像消失 |

版本不匹配时，`#load` 经 `MirrorReplayWindows.discardRecord` 只把可读且版本号不同于 `MIRROR_VERSION` 的整份 `mirrors.json` 移入 `discarded/<时间>-<后缀>/`，然后以当前版本的空状态从远端重新 seed，旧本地身份不会沿用。归档只供检查，任何构建都不读回；JSON 损坏、版本字段不是数字或当前版本形状不完整仍是损坏，保持拒绝且不覆盖。丢弃之后 `#retireDiscardedProjection` 只在本机移除 `stateDir/anchors` 下的旧投影与注册行，原生本地工作区和远端会话不动（`packages/local-plugin/src/mirror/record-store.ts`、`packages/local-plugin/src/mirror/service.ts`）。

`MirrorRecord` 只活在内存里（`#sessionTable`），不写进 `mirrors.json`；它的字段是当前进程对远端的断言：

- `hostId` / `remoteSessionId` / `localSessionId` / `anchor` —— 身份与落点；
- `parentSessionId` —— 只在镜像一个远端子代理时存在，它让「这个会话是谁的子会话」不必再问远端；
- `lastSeq` —— 当前内存投影的重放地板，和远端日志长度之间没有持久对账；
- `localSeqAtLastSeq` —— 当前本地日志的水位线，用来判断「记录落后于日志」还是「远端日志倒退」；
- `updatedAt`。

重放表（`remoteToLocalSeq`、`replayWindow`、`backfilledSpans` 等）属于每个挂载运行时的 `MirrorRuntime.replay`（`ReplayState`），同样只在内存，随影子删除或进程退出消失。记录里没有归档缓存：远端归档集合在每趟同步读取后立即决定删除或跳过影子。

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
| `pending` | 宿主机上一次报的队列（只在已连接时被读，见 §4.7）；`pendingReadGeneration` 只让最新发起的读取写入它 | 队列回落到重放的 `inbox` 投影 |
| `diverged` | 远端 seq 倒退 | 终态，只有重挂载能清 |
| `pollFailures`、`notFoundStreak` | 失败分级 | 影响是否停止跟随，不影响事实 |

`closedTurns` 不在这张表里：取消不合成 `turn/end`，`mirror/recovery.ts` 与 `isClosedTurnEnd` 不维护本地关过哪一轮。远端自己的 `turn/end` 就是结束。

服务级另有一批表，它们的共同点是**只影响收敛过程**：`#runtimes`、`#registrations`、`#projectionLocks`、`#mirrorsInFlight`、`#pendingBlanks`、`#promotions`、`#retirements`、`#blankInFlight`、`#attachWarned`、`#polls`、`#internalWorkspaceDeletes`、`#syncQueued`、`#refuseRebuild`；重放表的可变状态由每个运行时的 `MirrorRuntime.replay`（`ReplayState`）持有，随影子挂载/删除而建立/释放。服务上的 `#replayWindows` 现在只是 `mirrors.json` 记录文件的拥有者（`MirrorReplayWindows`，`packages/local-plugin/src/mirror/replay-windows.ts`），不持有也不持久化任何重放表。

两个协作者的表也在这里：`ApprovalBridge` 的 `#pendingApprovals` / `#approvingApprovals` / `#approvalStreams`，`QuestionWaits` 的等待表，`ClientClaimState` 的 `#visibleSessions`（5 秒 TTL）、`#notices`（60 秒 TTL，上限 5 条）、`#openSessions`（60 秒，上限 8 条），以及 `WorkspaceAttribution` 的 `#mintedPaths`（上限 1024）、`#sessionHosts`、`#routingMisses`（上限 512）、`#lastResolved`（5 秒 TTL）。`#lastResolved` 这条特别值得警惕：它把「最近一次 sandbox policy 解析」当成「马上要跑的 Git 命令属于哪个会话」，5 秒之外一概不认。

Forge 相关的三张表也都只在内存里，且**不是** worktree 或面板状态的副本：镜像服务的 `#forgeArchiveReceipts` 只保存「本地会话 id → 所属主机与远端 id」的延迟回执路由，远端归档已确认、准备删除影子前原子写入，只服务归档后的 `worktreeCleanup` 这一个查询，主机断开（`dsh-waypoint/host-disconnected`）或适配器停用时清空，不写日志、不发远端、不落盘；`RemoteHostsService` 的 `#forgeCycles`（`ForgeEnableCoordinator`）只记当前连接周期各主机的 `autoProvision` 结果、`restartUsed` 与不可用原因，健康 tick、自动重连（属于同一显式周期）、断开或进程退出时按周期清零或丢弃；适配器本身不缓存面板帧。面板的 `worktree`、进度、失败与 `retention` 状态不在本地，每次 `follow` 是对远端原生控制器的新订阅（[sessions.md](sessions.md) §8、[files-and-terminals.md](files-and-terminals.md#3-审查数据forge-面板worktree-与变更卡片)）。

审计时还要把远端 agent 的协作者放在这里：`packages/remote-agent/src/approvals.ts` 的 `ApprovalBridge` 维护 `#pending`、`#streams` 和事件订阅，`questions.ts` 的 `QuestionBridge` 维护 `#pending`、`#expired`、`#streams`；它们都只活在远端进程内，不写入本地镜像日志，重启后由 DSH 当前进程重新认领。它们的 `#log` 只是诊断回调，不作为持久状态。

### 2.4 有意只属于本机的状态

这组不是 bug，但排障时要能一眼排除，否则会被误读成「两边不一致」：

- 侧栏置顶（`workspace/pinSession`、`unpinSession` 是 `local-view`）；
- 影子不进入 DSH 的本地归档集合：插件自己的清理（移除工作区、测试隐藏、远端归档/删除、Restore mirror、剪枝）一律直接删除影子，用户归档镜像时远端成功后也删除影子而不是写本地归档；
- 测试可见性清单；
- Agent 工具开关；
- 主机登记与模型凭据；
- 锚点目录本身（一个空目录）；
- 端口转发（只在内存里，重启即失效）；
- 终端会话由远端 DSH 的原生终端控制器持有；本地只保存可重建的 `environment` 缓存，以及 `stateDir/owned-terminals.json` 中“本插件创建过哪些终端”的归属记录（供安全开关跨重启清理）。
- Forge 面板与 worktree 状态由远端 DSH 的原生 `forgePanel` / `worktrees` 持有：waypoint 不在本地保留工作树清单、阶段、阻塞、请求或 `ForgePanelState` 快照；镜像草稿的远端物化仍走 `PendingBlankSession` 单飞，不新增本地 worktree 记录。本地唯一与 Forge 有关的表是上节的 `#forgeArchiveReceipts` 延迟回执路由与 `#forgeCycles` 当前连接周期状态，二者都只活在进程内。`mirrors.json` 不因 Forge 增加字段；`plugin:client-ui-forge/worktree`、`plugin:worktree/created` / `entered` 仍是远端日志记录的重放投影。

## 3. 重建：seed 是一次有损投影

重建路径是「远端快照 → 截窗 → 过滤 → 改写 → 一次性种下」。四步都丢东西，而且丢的东西**不写在同一条规则里**，所以任何一步变化都会换一种症状。

### 3.1 截窗

快照最多 `mirrorMaxEvents`（默认 2 000）条，截断时 `seedWindow` 会切到某个完整轮次。窗口之外的事件**永远不会被重放**——镜像不承诺更早的历史。所以「重建结果」不是远端会话的时间函数：同一会话不同时刻的窗口可能不同，对严格折叠（见 §4.1）而言，两次折叠出来的本地投影理论上可以不同。

### 3.2 过滤

`isInjectedContext` 是重放上**唯一剩下的**内容相关过滤器，而它是一个**白名单**：`user/message` 的 `source.kind` 落在 `INJECTED_CONTEXT_SOURCES` 里才丢，或者结构上声明了 `form` 为 `instructions` / `catalog` / `snapshot` 才丢；`source` 缺失、`kind: 'user'`、`kind: 'compact-checkpoint'`、以及这个版本从没见过的 kind 一律保留。`agent/inbox/spliced` 与压缩括号 `compaction/start`/`end` 都在重放一侧——前者是队列的持久历史（见 [sessions.md](sessions.md) §3），后者是轨迹与统计面板渲染压缩所必需（见 [session-events.md](session-events.md)）。

最需要严格保全的是 goal 的轮次计数：DSH 的续跑为每一轮追加一条 `user/message`，`source` 是 `{ kind: 'goal', goalId, revision, round }`，而**这是唯一携带该计数的事件**。把它丢掉，严格折叠（`@deepseek-ai/dsh-goal`）就在声明 `roundsStarted: 1` 的 `goal complete` 上读到 `0`，抛 `goal complete does not preserve the current counters and timestamps`，并把首错锁进投影的 `failure`。丢掉的那条事件**补不回来**：重放地板已经越过它的 seq，机制上没有任何「重放一次」能把它取回。这条链的约束见 §5。

同一份名单还承担「哪些来源是本地视图」的判断：`plan-mode`、`model-selection`、`user-approval` 在 `INJECTED_CONTEXT_SOURCES` 里，因为本侧从投影里写自己那份、或者已经用一张活卡片代替了它，重放一条只会复制 Host 已经跟踪的状态。

白名单的完整性与「新增一个 source kind 不再自动变成新 bug」这两件事由两个测试钉住：`mirror-event-roles.test.ts` 的 `keeps every automatic turn and every injected turn trigger` 逐个断言十一条真实触发来源（`goal`、`tool-goal`、`agent-message`、`team-message`、`subagent-settled`、`subagent-report`、`webhook`、`schedule`、`tool-jobs`、`cordis-host-runner`、`retry`）都**不**被丢，并断言一个不认识的来源也保留；同一条结构性半条由 `keeps injected remote context out but lets a real prompt through` 里那个 `{ kind: 'some-new-producer', form: 'catalog' }` 的用例钉住。

值得注意的是，**客户端的分类本来就有**：`dsh-client-ui-chat` 用 `KNOWN_FORMS`（`instructions` / `catalog` / `snapshot` / `notice` / `relay` / `recall`）和 `contextProducer(source)` 决定哪些消息折成上下文卡。镜像只丢那三个「常驻上下文」的 form，其余交给呈现层。

### 3.3 改写与一次性

`toSeedEvent` 把替换降级成追加（唯一例外是窗口仍持有区间的压缩检查点），`request/header` 被换成本地锚点。seeding 本身不发出事件，所以依赖 `session/event` 的级联不会为这个窗口运行；附件预热与本地提问锚点因此在创建前手工走一遍，标题则没有事后补的 pin：远端标题事件随快照 seed，`#createSession` 在 `announce` 前装好标题写入边界，本机标题服务由 `installRemoteTitleServiceGuard` 在入口挡在镜像之外。

### 3.4 重建到底丢了什么

| 状态 | 重建后 | 后果 |
|---|---|---|
| 队列行 | 窗口内重放保留，窗口外靠 `session.pending` 补齐 | 断连时回落到重放出来的 `inbox` 投影，也就是停在上一次主机写下的样子（见 [sessions.md](sessions.md) §3） |
| 标题 | 只保留窗口内重放的远端 `session/title` 与 `session/title-llm-request`（原来源） | 重建后只剩远端标题；本地没有 pin 或兜底标题，远端没标题时投影也没有标题 |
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

「先本地写、再转发」会让本地看起来成功而远端未动，重放回来还会把本地改回去。按写者唯一，同一事实没有第二份可写的地方。下表列出当前各写入路径的裁决：

| 事实 | 顺序 | 本地写点 |
|---|---|---|
| 模型选择 | **只转发** | `installSelection`：已物化的镜像不写本地；草稿记在 `PendingBlankSession.selection` 字段上，物化时转发一次 |
| 沙箱模式与权限预设 | **只转发** | 切换走 `setPermissionPresetOnHost`，把主机的 `/permission <preset>` 命令转发过去；本地 `sandbox/mode` 追加不转发 |
| 审批策略 | 转发，本地不写 | `installMirroredApprovalPolicy` 直接返回 `undefined` |
| 重命名 | **远端先**（刻意反向） | 远端成功后由重放的 `session/title` 更新本地 |
| 归档 | **远端先** | `remote/archive.ts`：远端成功之后由 `archiveRemoteFor` 调 `#deleteShadow` 删除影子，不写 DSH 的本地归档集合；失败保留影子并拒绝 |
| 队列变更 | **只转发** | 同一条 `createMirrorInbox`：读宿主机，mutator 一律答 `false` / `[]`；编辑/删除/steer 走 `applyMirrorQueueMutation` → `PendingQueueBridge.mutate` → 宿主机自己的 `sessionController.updateQueue` |
| Forge 面板与 worktree 动作 | **整面板委托远端** | `remote/forge-controller.ts` 只对镜像替换 `FORGE_PANEL_METHODS`；`RemoteForgePanels` 转发后不写本地 `plugin:*`、不调用本地 `WorktreeCreations`、不在本地写 `request/cancel` 或创建目录；本地 `remote/worktree.ts` 仅在误路由时拒绝（安全网） |
| 归档后的 worktree 清理回执 | **只转发** | `#forgeArchiveReceipts` 只做 id 路由；`worktreeCleanup(localId, revision)` 发往原远端 id，原生结论原样回来，不在本地猜清理时机或合成结果 |
| 标题 | **只远端** | 已物化镜像走 `renameRemoteFor`，插件空白草稿经 `#renameUnstartedBlank` 先物化远端并挂载，原生草稿经 `renameNativeDraftFor` → `#renameNativeDraft` 先物化再改名；三者都只在远端接受标题后由重放的 `session/title` 更新投影，本地没有标题写点 |

归档先调远端，因为删除影子正是让镜像无法重试的动作；重命名本地先写会造成两份日志永久分叉，所以两者都只能远端先。真正的判据不是「先写哪边」，而是「这件事有没有本地副本」；新增路径时先问为什么需要两个写者。

当前表里没有「本地先」路径：模型选择、审批策略和队列变更之间，模型选择与审批策略不写本地，队列的写点全在宿主机；重命名与归档刻意远端先（归档成功后删除影子）；取消归档不由插件转发，在远端 DSH 操作后由同步新建影子。标题也没有本地写例外：本机标题服务不写，`Session.append` 只放行专用远端重放。

### 4.3 本地权威覆盖远端

需要识别的本地集合只剩一种：

- **测试可见性**：隐藏一个已镜像的工作区会删除它的影子并移除本地行，记进 `testHidden`；远端毫不知情。取消隐藏后下一趟同步从远端快照重建工作区行与新影子。它只应存在于测试，前提是它从不与生产数据混在一个 profile 里。

本地不再有插件自己的归档集合：任何镜像清理都删除影子，不写 DSH 的本地 `archivedSessionIds`；远端归档集合是唯一权威。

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

标题没有第二个本地拼写：草稿不保存标题，已物化镜像的日志里只有重放来的远端事件；本机标题服务由 `installRemoteTitleServiceGuard` 拦在镜像与镜像工作区的原生空白草稿之外，写入边界只让 `appendRemoteEvent` 用一次性私有授权重放远端标题并保留原来源。

「提示」那一行没有双表示：本地不追加乐观副本，所以**没有第二个 id 需要对齐**；消息在客户端铸 id，`promptSession` 把它作为 `requestId` 转给远端，远端把它记成那条 `user/message` 的 `source.rpcId`，重放回来时还是同一个 id。`messageRpcId` 只是从两个方向读同一个字段，不是转换点；`pendingUsers` 里那个 `rpcId` 只回答「这条回声是不是我刚发的」，回声到达即消。不能改用文本或附件形状猜测配对，因为那会**认领另一个客户端发的同文本消息**。

### 4.5 本地身份伪造

**当前已经没有伪造型的本地标题写入。** 本地 pin 及把标题写成 `source.kind: 'user'` 的第二写者都已移除；镜像日志里的 `session/title` 与 `session/title-llm-request` 只由 `appendRemoteEvent` 的专用远端重放写入，用户、provider、fallback 等来源原样保留，不由本机改写。

识别也不再靠「类型成员资格猜是不是本机写的」：`session/title` 与 `session/title-llm-request` 不在 `LOCAL_WRITE_REGISTRY`（因此也不在 `MIRROR_WRITES_TOO`、`MIRROR_LOCAL_APPENDS`）里，但仍留在已知会话事件词汇中并由重放重述。它们出现在镜像记录水位线之上，就是记录没有计入的远端内容，由 `#transcriptBeyondRecord` 发现并处理；本机绕过标题服务直接往镜像 Session 写这两类事件，则在进入日志前被 `installTitleWriteGuard` 拒绝。`withRemoteTitleReplay` 的授权挂在确切 Session 对象上、只在 `appendRemoteEvent` 的一次写入期间有效，事件载荷不能伪造。

`compaction/end` 仍留在 `MIRROR_WRITES_TOO`：本机合成的结束事件带固定 `error` 文本，`CompactionLedger.fromLocalEvents` 挂载时据此恢复被抑制的 `compactionId`；它留在这张表里，是因为崩溃可能发生在合成追加之后、记录水位保存之前。

### 4.6 缓存过期而非错误

最后一类不会报错，只会给出偏旧或偏小的答案。判据只有一条：**过期会不会放大能力**。「放大」指它让远端本来会拒绝的操作看起来可以（或反过来），「缩小」指它只是少给一点东西。放大的一律删掉；缩小的保留，但必须在这里写明为什么是缩小，否则下一个读代码的人无法判断它是否还安全。

| 缓存 | 位置 | 过期后的答案 | 放大还是缩小 | 处置 |
|---|---|---|---|---|
| `permission/preset`、`sandbox/mode`、`approval/policy` | 重放事件（本机不写） | 不适用：没有本地副本 | — | 已按 §4.2 消掉；切换走主机自己的 `/permission <preset>` |
| `pendingSelection` | `MirrorRuntime` | 选择器退回主机已记录的那个模型 | 缩小 | 保留。只活在一次往返里，回显或失败即清 |
| `RemoteChangesCache` | `remote/workspace-changes.ts` | 变更卡重新问远端，或短暂显示空卡 | 缩小 | 保留（上限 256 条 LRU）。它缓存的是"远端某轮改了什么"，过期只会少一张卡，不会让一个被拒的操作看起来成功 |
| `reportedTruncations` | `remote/fs.ts` | 同一个目录的"列表被截断"警告可能重复一次 | 缩小 | 保留，上限为 `REPORTED_MISS_LIMIT`，与旁边的 miss 集同款 |
| `reportedMisses` / `#routingMisses` | `remote/fs.ts`、`remote/routing` | 同一条路由失败可能重复记一次 debug | 缩小 | 保留，已有上限 |
| `#mintedPaths` | `WorkspaceAttribution` | 一次 `@` 引用找不到它刚观察到的远端路径 | 缩小 | 保留，随 runtime 消失 |
| `MODEL_CATALOG_TTL_MS`（60s） | `service.ts` | 模型目录晚 60 秒才反映远端的 provider 变化 | 缩小 | 保留。Settings 页几秒一刷，而这个目录只在远端凭据变化时才变 |
| `SSH_SCAN_TTL_MS`（30s） | `service.ts` | SSH 清单晚 30 秒 | 缩小 | 保留，且面板有显式 rescan |
| 可见性与通知 TTL | `mirror/client-claim.ts` | 一条通知过期未投递就丢 | 缩小 | 保留：丢一条提示，不会让某个操作看起来成功 |
| `#forgeCycles`（当前连接周期） | `remote/forge-enable.ts`、`RemoteHostsService.#forgeCycles` | 本周期 Forge ensure 结果可能已陈旧；下一次显式连接或手动 Reconnect 重新 ensure，不缓存上次 `ready` | 缩小（只在连接周期内限制 Forge 委托的可用性，不放宽原生网关权限或工作树状态） | 保留：每主机每连接周期一份，断开/移除/退出即丢弃，不落盘；卫生 tick / 自动重连复用本周期 |
| `#forgeArchiveReceipts`（延迟回执映射） | `mirror/service.ts` | 影子已删，本地不再能解析该归档会话的远端 id | 不适用（不是缓存答案，只路由一次清理查询） | 保留：只含归档确认后的 id 映射，只服务 `worktreeCleanup`，随断开或适配器停用清空，不落盘 |

**为什么这张表比一眼看上去重要**：每一条"保留"都是一次判断，而判断会被后来的人推翻或误用。写清"为什么是缩小"是唯一让它可复核的方式——一条写不出理由的缓存，按 §7 的第三优先就该删掉。

### 4.7 修本页主题时定下的两条规则

这两条不是缓存判断，而是「新增本地状态」这道题在本页自己身上给出的两个答案。它们各自拒绝了一种看起来很自然的放法。

**（一）草稿的旋钮记在草稿对象上，不追加进草稿的日志。**

权限预设、审批策略、模型选择在草稿上都没有远端可写——远端会话还没创建。自然的做法是写进草稿自己的日志，因为那是「本机唯一的一份」；但**物化会复用那份日志**：`#ensureMirrorOnce` 对一个仍然存活的草稿走 `#teardownStalled` → `#reattachExisting`，把那个 `Session` 接到现有日志上，只重放快照后缀，一条既有事件都不会被移除。（`#reattachExisting` 仍存在，用于这种存活的草稿物化，或运行时已停止而 Session 仍在 `#sessions` 里的镜像在现有 Session 上重挂；它不是从持久记录恢复，也不重放任何保存下来的重放表。）于是一条本地追加会留在变成镜像的那份日志里，并成为 `#transcriptBeyondRecord` 眼里的「水位线之上、本机没写过的节点」——远端从没写过的 `permission/preset` 或 `model/selection` 被读成远端内容，重放地板被抬到 `snapshot.cursor`，中间到达的远端事件被静默丢弃（`#transcriptBeyondRecord` 的修复分支正是 `record.lastSeq = Math.max(record.lastSeq, snapshot.cursor)`）。所以正确的位置是草稿对象本身（`PendingBlankSession` 上的字段），物化时**一次**转发，之后由重放接替。标题同理不在草稿日志里写：`session/title` 与 `session/title-llm-request` 已从 `LOCAL_WRITE_REGISTRY` 与 `MIRROR_WRITES_TOO` 移除，草稿改名先物化远端并直接在远端重命名，不会在随后被复用的本地日志里留下本地标题。

**三个旋钮都记在 `PendingBlankSession` 上，物化时各转发一次。** `setPermissionPresetOnHost` 与 `forwardApprovalPolicy` 把值记在 `PendingBlankSession` 的 `permissionPreset` / `approvalPolicy` 字段上并返回 `'draft'`，`selectForBlank` 记 `selection`；适配器只在 `'not-mirror'` 时回落到原装方法。这一规则防止权限预设、审批策略和模型选择被写进会被 `#reattachExisting` 复用的草稿日志。

**（二）队列坞只在已连接时读宿主机，否则回落到重放的 `inbox` 投影。**

`pendingQueues(runtime)` 先看主机相位，不是 `connected` 就答 `undefined`，把读者交给 `queuedInput`。理由是 `runtime.pending` 是「主机上一次的答复」，而这一侧无法判断它有多旧：一台主机已经排空的队列会继续被渲染成当前输入，且没有任何迹象表明那只是一份快照。重放是诚实的回落——它是主机真正写进日志的那一份。代价被接受：一条主机已接受、但还没落进它日志的条目，在连接恢复前不可见。

实现上 `pendingQueues` 以 `#hostPhase(...) !== 'connected'` 开头返回 `undefined`，因此不需要保存 `runtime.pendingAt` 一类的副本时间；连接时用 `runtime.pending`，断连时用重放投影。

每次发起 pending 读取（合并轮询、旧 agent 回退或独立刷新）都会取得新的 `pendingReadGeneration`；响应返回时只有代次仍等于当前值的读取才能写入 `runtime.pending`，因此队列变更或实时流 `turn/end` 的较新答复不会被较早 poll 的迟到响应覆盖。

## 5. 一个关键约束案例：goal 锁死

这条链说明了为什么写侧重放丢了事件会让读侧永久失明。关键输入是这三条：

1. 远端追加 `goal/change` create（`roundsStarted: 0`）；
2. 远端追加第 1 轮的 `user/message`，`source` 是 `{ kind: 'goal', goalId, revision, round: 1 }`——**这是唯一能推进 `roundsStarted` 的事件**；
3. 远端追加 `goal/change` complete（`roundsStarted: 1`）。

如果重放丢掉第 2 步，本地折叠看到的是 `0 → 1` 的跳变，`applyGoalEvent` 的 `validateSnapshotTransition` 抛 `goal complete does not preserve the current counters and timestamps`，`applyGoalProjection` 把这个错误锁进 `failure`；DSH 的 goal 访问从此拒绝这份投影，而客户端视图仍停在上一个合法值。用户能观察到的三件事：

- 横幅停在最后一个合法值（它看起来完全正常，这正是它难以被发现的原因），而首错锁存意味着这个会话之后**所有** `goal/change` 本地都不再折叠；
- 横幅上的编辑/清除用本地投影的 revision 转发，远端已经是下一个 revision，于是 `GOAL_STALE_REVISION`。这条与锁存无关，它是**投影落后**的后果：本地停在旧 revision，远端只认新的。
- 暂停按钮的语义由 `phase` + `activation` 决定，而 `activation` 只存在于跑这段对话的那个进程里：重放的 `goal/change` 一律折成 `disarmed`。所以横幅的 Resume/Pause 必须经 `host/session/goal` 读宿主机的视图；这条读路径与锁存无关，它是另一件事的修复（[session-adapters.md](session-adapters.md) 的 `goals` 条目与 `mirror-goal-activation.ts`）。

远端一切正常而本地永久失明；重建镜像也会再遇到同一条规则，除非窗口已经不含那条事件。

**当前实现如何避免它。** 三步，各自对应本页的一节：

- **写侧**：`isInjectedContext` 使用白名单（§3.2），所以那条 goal 轮次会被重放，`roundsStarted` 折得出来，`failure` 不会被置上。
- **读侧**：锁存仍然是锁存——它是 `@deepseek-ai/dsh-goal` 的严格折叠，这个仓库改不了它。能做的是**把它报告出来**：`#latchedGoal` 读投影的 `failure`，`#noticeLatchedGoal` 在挂载与每次 poll 后各查一次，一旦非空就发一条 `mirrorGoalLatched` 通知并置 `runtime.latchedGoalNoticed`，所以一个不变的状况只报一次而不是每个 tick 报一次。
- **恢复**：不是插件去重建。镜像会话没有持久化日志，所以恢复靠**新建一个影子**：进程重启、Restore mirror、远端归档后由远端取消归档、测试隐藏后再显示，都会让下一趟同步从远端快照重新 seed、重新折叠，修正后的过滤器让这一次折得干净。插件侧没有任何按引用替换会话的动作——`mirror-goal-replay.test.ts` 的 `is reported once and left alone, because reopening the Session is the recovery` 同时断言「报了一次」和「`localSessionId` 没变」。

**剩下的代价，要如实写。** 恢复能成立的前提是**那份日志确实被重新 seed**，而不是复用还在内存里的那份日志。两种情形因此分开：

- **进程已经重启过**（或影子已被删除：远端归档后再取消归档、Restore mirror、测试隐藏后再显示等）：镜像日志本来就是内存的，`#ensureMirrorOnce` 手里没有可复用的本地 Session，于是从远端快照重新种出一个新本地 id 的新影子，修正后的过滤器让这次折叠干净。这是绝大多数情形——用户看到横幅冻结，重启应用或 Restore mirror 是最自然的动作。
- **同一个进程里运行时已停止、而 Session 仍在 `#sessions` 里**：例如一次冷轮询把运行时标停，之后同一会话又被同步到。`#teardownStalled` 会把那个仍然存活的 `Session` 交回给 `#reattachExisting`，后者只在它上面重放快照的**后缀**，既有的事件一条都不会被移除（它服务的是存活的草稿物化/停止的运行时在现有 Session 上重挂，不从磁盘恢复任何东西）。于是那份旧的 latch 留在投影里，`#noticeLatchedGoal` 会继续报同一个原因，而单纯重开这一次不解决它；需要的是一个新影子。

真正无法修复的是第三种：主机自己那份日志缺了那条轮次（不是本侧过滤器丢的，是远端根本没写）。这时重放什么版本都不会折出正确的计数，通知会一直报，而正确的结果是让用户知道「远端那份日志本身不完整」。

这条约束不是 goal 专有的：**首错锁存会把一次残缺放大成永久残缺**，所以写侧重放必须保留所有能推进严格折叠的事件，并在投影故障时报告出来，而不是静默吞掉。

## 6. 新增状态时的判据

写到这里，判据可以具体化成五个问题。前两条直接来自公理，任何一条答不上来，就不要把状态放进来。

1. **它会往会话日志里写吗？** 会，就停下。唯一允许的是 `request/header` 那种「本地根本没有远端对应物」的锚点（§1.1）。要持久，去日志外面。
2. **它是「问远端要」还是「重放出来」？** 只允许后者。任何缓存远端答案的路径都必须能回答「这份缓存过期时会不会放大能力」，回答不了就不要让它决定 UI。
3. **重建之后它该是什么？** 会话投影、身份与进度都由远端快照重新推导，影子删除或进程重启后得到新本地 id 与重新 seed 的投影；它们不该要求持久化。只有工作区绑定、工作区行标题与 `testHidden` 这类本地配置属于 `mirrors.json`，它不持久化会话标题；不要给会话加持久字段，也没有会话边车。
4. **它有几个拼写？** 两个以上就必须指出唯一的转换点（§4.4）。
5. **缺值时它是什么？** 空态必须是「远端没说过」，不能是「用我这台的默认」（§4.1 的 `permissions`）。这条最容易被写成兜底，而兜底正是本地冒充远端的入口。

配套的回归检查：

- `packages/local-plugin/test/node/mirror-event-roles.test.ts`：`classifies every event type this build knows` 要求 DSH 已知的每个事件类型都在角色表里有答案，`has no role left for a type the mirror simply drops` 要求表里没有「丢弃」这一档。
- `packages/local-plugin/test/node/mirror-goal-replay.test.ts`：`folds create, its round and its completion without latching` 断言本地折叠无 `failure`、`roundsStarted` 为 1、横幅跟到 complete；`latches when the round message is missing, which is what the old filter produced` 用同一份日志去掉那条轮次，断言它**仍然**锁死；`is reported once and left alone, because reopening the Session is the recovery` 钉住报告与「不换会话」两件事。
- `packages/local-plugin/test/node/mirror-plugin-records.test.ts`：`the two replay paths` 一组把同一个 `plugin:worktree/created` 分别走实时流与快照 seed，再断言两边折出的记录逐字段相同、且都等于 DSH 自己的读者（`pluginRecordOf`）认得的那一条。两条路（`commitPluginRecord` 与带上 `ignorable` 的 `toSeedEvent`）任一退化都会让它变红。
- 尚未落地的性质测试：同一份远端日志跑两次 `#buildSeedWindow` + 折叠，投影必须逐字段相等。

## 7. 当前实现，以及它付的代价

两条公理不给选项，只给判据。实现已经按它们收敛到下面这个形状；四段各写「现在是什么」和「这笔设计的成本」，因为成本才是复核时该看的东西。

**重放尽力无损（写侧，对应 §3.2 与 §4.1）。**
`isInjectedContext` 用 `INJECTED_CONTEXT_SOURCES` 显式列举注入来源，名单外的一律保留，注入上下文交给客户端隐藏（它本来就会）。这样 goal 轮次、trigger 卡片与 `turnOutline` 预览都拿得到输入，并且「DSH 新增一个 source kind」不会自动变成新 bug。代价是本地日志多出节点，所以 `#transcriptBeyondRecord` / `MIRROR_LOCAL_APPENDS` 的判定必须跟着复核——这是本仓库自己记录过的漂移方向。

远端 `plugin:*` 记录同样无损：`eventRole` 只把**本插件自己的** `plugin:dsh-waypoint/` 当作 `local-only`，其余 `plugin:` 类型按远端 bookkeeping 重放；`ignorable` 随线上传输并带到 seed，实时路径改用 `appendPluginRecord` 提交，于是 `pluginRecordOf` 认得出它。副作用落在方向相反的那一半——`MIRROR_LOCAL_APPENDS` 不再包含远端记录，所以 `#transcriptBeyondRecord` 现在会**发现**日志里的远端插件记录，而不是把它当成自己的簿记。`MIRROR_WRITES_TOO` 也失去了 `user/message`、`turn/end` 以及 `session/title`、`session/title-llm-request`，这条判定因此更严格：标题类型出现在水位线之上不再被当作本机写入放过，而是按远端内容证据处理。

**本地写入留在日志之外（写侧，对应 §1.1 的表）。**
队列读远端（随 poll snapshot 合并或受门控的 `session.pending` / `session.queue`，见 [sessions.md](sessions.md) §3）；`#sendPrompt` 不追加本地节点；取消不合成 `turn/end`；`model/selection` 只转发；重命名与归档一律远端先（归档成功后由 `#deleteShadow` 删除影子，不写本地归档集合），能力缺失就拒绝而不是本地改一半；标题也没有本地写点：重命名一律远端权威，草稿先物化远端并挂载再改名，原草稿日志不出现标题。代价要正面承认：入队、提示、模型选择各多一次往返；断连时队列回落到重放的 `inbox` 投影（§4.7）；取消之后 UI 会显示「仍在运行」直到远端真的结束。

草稿的三种选择——权限预设、审批策略、模型——同样不在日志里，而是记在草稿记录上、物化时各转发一次（§4.7）。理由是那段日志会被物化**复用**成镜像的 transcript，任何本地写都会变成远端没写过的事实，而 `#transcriptBeyondRecord` 会把它读成远端内容。

**读侧不留副本（对应 §4.6）。**
`RemoteChangesCache`、`pendingSelection`、`reportedTruncations` 这类缓存逐个回答过「过期会不会放大能力」，答案落成 §4.6 那张表：没有一项被判为「放大到必须删」，`reportedTruncations` 有上限。远端归档集合不再缓存：每趟同步读到 `archivedSessionIds` 就立即决定不创建或删除影子。代价：缺数据时 UI 更空、更慢，但每次显示的都是真的。

`permissions` 的缺值兜底是这条规则唯一的例外，而且不在本仓库：`derive` 用本机 `ctx.shell.sandboxMode` 与 `ctx.approval.config.policy` 顶上（§4.1 的「上游限制」）。按本页判据它是已知违规，不是可接受的设计。

**不新增远端读取。**
把 `goals.get` 改成转发、加一个「从主机重新同步」按钮直接问远端——两者都违反读者唯一（§1.2）。合法的恢复动作只有一个形状：**重新 seed、再重放**。它慢，但它不引入第二个读者，也不需要回答「两份答案不一致时谁对」。

**结构性配套（上面每一条都依赖它）：**
- **本地事件必须可识别**：要么进 `plugin:` 命名空间，要么在 `surface` 元数据里带标记。判定「重建时该不该留」不能靠猜类型语义——goal 那个 bug 就是猜法的产物。
- **本地事实必须有日志之外的容身处**：否则移出日志无处可放。草稿的三项选择就落在草稿记录上，而不是它的日志里。
- **空态必须能表达「远端没说过」**：拿本机默认替代它是本地冒充远端最隐蔽的一种。

## 8. 重启后的队列来自远端

镜像会话不带持久化日志，所以任何只活在那份日志里的东西都不活进程重启。队列行由远端写入，`agent/inbox/spliced` 是远端自己写的历史（[sessions.md](sessions.md) §3「收件箱：远端唯一的队列」），重新挂载时远端快照就能恢复它。**它的持久性来自远端，而不是来自本地那层存储**；本地那份（`runtime.pending` 与 `inbox` 投影）仍然随进程消失，但之后能再读到。

## 9. 相关页

- [镜像会话](sessions.md) —— 本地会话怎么诞生、门面 Agent、四种入口、归档/重命名/fork；
- [上行事件与压缩](session-events.md) —— 主事件流、按可见性订阅的 assistant token 流与一个 poll、游标推进、空洞的五种状态、序号映射为什么只在挂载运行时内存里；
- [会话适配器](session-adapters.md) —— 命名空间分类：什么转发、什么拒绝、什么留本地；
- [远端工作区](workspaces.md) —— 锚点、同步 pass、三种状态、移除与恢复；
