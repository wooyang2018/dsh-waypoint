# 本地状态的所有权：影子会话自留了什么，以及它怎么和远端冲突

这页写给要给镜像会话**新增任何本地状态**、或者正在解释「这个值为什么和远端不一样」的人。它先给两条公理，再盘点影子会话在本地留下的日志、磁盘、内存与有意只属于本机的状态，逐条按公理裁决冲突来源，最后给出新增状态的判据。把状态重放到本地日志的统一原则见 [分布式日志投影协议](replay-protocol.md)，读路径与压缩重建见 [上行事件与压缩](session-events.md)。

一句话结论：**影子会话是一份远端投影加少量本地事实，二者共用一台机器上的存储，却不该共用一份日志。** 投影要求可重建并与远端一致，本地事实要求跨重建保留；同一容器无法同时满足两者。两条公理与下面每个判据都由此推出。

## 本页导航

| 你的问题 | 从这节开始 |
|---|---|
| 判据是什么 | [§1 两条公理](#1-两条公理)——写者唯一、读者唯一 |
| 某个状态该放哪 | [§2 状态放在四个地方](#2-状态放在四个地方)——日志、磁盘、内存、纯本地 |
| 重建会丢什么 | [§3 重建：seed 是一次有损投影](#3-重建seed-是一次有损投影) |
| 两边为什么不一样 | [§4 六类冲突来源](#4-冲突来源归成六类) |
| 看一个关键约束案例 | [§5 goal 锁死](#5-一个关键约束案例goal-锁死) |
| 我要新增一个状态 | [§6 新增状态时的判据](#6-新增状态时的判据) |
| 要付哪些成本 | [§7 这些取舍的代价](#7-这些取舍的代价) |

## 1. 两条公理

判据是：

> **写者唯一：只有远端进程写会话状态。**
> **读者唯一：本地只通过重放来读。**

两条公理排除不同的缺陷：

| 公理 | 排除的东西 | 违反后的症状 |
|---|---|---|
| 写者唯一 | 本地对日志的语义写入 | 重建后消失，或更糟地被读成远端历史 |
| 读者唯一 | 任何「再问一次远端」来覆盖投影的读取路径 | 两个读者不一致时无法仲裁；断连与联网行为不同 |

合起来的推论是：**日志是远端的日志，本地的一切都是可丢的派生量。** 本地事实若要跨重建保留，必须放在日志之外——本机自有记录、运行时表或本机设计态。放进日志的本地写入会随重建消失，也可能被同一条判定误读成远端事实。会话影子、序号映射与重放进度都属于不可跨重建的状态。

### 1.1 逐条裁决：现有的本地写入

本机可以追加的事件由 `LOCAL_WRITE_REGISTRY`（`packages/local-plugin/src/mirror/replay/local-writes.ts`）登记，`MIRROR_WRITES_TOO` 是其中可能与远端同类型的重叠集合。`LOCAL_ONLY_TYPES` 与 `isOwnPluginRecord` 只把 `request/header` 和本插件 `plugin:dsh-waypoint/` 命名空间判为仅在本地写。按公理逐条裁决：

| 本地写入 | 存在的原因 | 与写者唯一的关系 | 现行规则与代价 |
|---|---|---|---|
| 乐观 `user/message` | 若写入，按下回车即可显示气泡 | 违反 | **不写。** `#sendPrompt` 只把提示交给远端，看到的气泡是重放回来的持久消息；代价是感知延迟一次往返 |
| 合成 `turn/end` | 若写入，可用于取消时或挂载时关闭失去远端的轮次 | 违反 | **不写。** 轮次由远端 `turn/end` 闭合；取消后界面保持 running，直到远端自行结束并通过 `#settleColdRemote` 报告 idle |
| `model/selection` | 草稿选择需要可见；已物化选择由远端记录 | 视写点而定 | **草稿记在 `PendingBlankSession.selection`，不写日志；已物化镜像只转发。** 选择器在往返中读 `runtime.pendingSelection`，远端重放回填后清除；失败必须报出，不留本地副本 |
| `session/title`、`session/title-llm-request` | 远端日志里的标题与标题模型请求 | 写者唯一 | **不写，只重放远端事实。** 它们不在 `LOCAL_WRITE_REGISTRY`、`MIRROR_WRITES_TOO` 或 `MIRROR_LOCAL_APPENDS` 中；镜像日志里的两类事件只来自 `appendRemoteEvent` 的 `withRemoteTitleReplay` 专用重放并保留原来源。`installRemoteTitleServiceGuard` 让本机标题服务对镜像和镜像工作区的原生空白草稿入口早退，`installTitleWriteGuard` 拒绝其他直接 `Session.append`，写入边界与授权细节见 [sessions.md](sessions.md#重命名只写远端读回重放) |
| `request/header`（本地锚点） | 远端工具表描述的远端工具在本地没有调用者 | 保留的本地例外 | 只在快照声明了定时提问 schema 时由 `localQuestionHeader` 造一个只含 `ask_user_question` 的头，让本地提问投影工作；不据此推断远端工具集，`contextBreakdown.toolsTokens` 描述的是这个假头 |
| `plugin:dsh-waypoint/log-gap`、`plugin:dsh-waypoint/routing-miss` | 诊断记录，属于本插件自己的命名空间 | 保留的本地例外 | 经 `MirrorRecordWriter` 用 DSH 插件记录格式写入；只在本次进程可读，重建后丢失，远端从不接收 |
| 合成 `compaction/end` | 关闭无法在本地表示的压缩事务 | 必要的本地写入 | 见 [replay-protocol.md](replay-protocol.md#压缩事务为什么要有显式状态机)。固定错误文本是身份标记，类型与远端重叠所以也进重叠集合 |

其余写入路径按写者唯一处理：队列归远端；沙箱模式、权限预设与审批策略来自远端日志，切换走 `setPermissionPresetOnHost` 与转发；重命名和归档都远端先，标题只在远端接受后由重放更新投影。代价是提示、模型选择和队列变更各多一次往返，断连时队列停在上一次远端写下的重放结果。

队列不在这张表里。它归远端 Agent 所有：镜像重放远端写的 `agent/inbox/spliced`，用随快照合并的 pending 读取（缺少 `session.snapshot-pending` 的 agent 在同车道顺序读 `GET /sessions/:id/pending`）读远端当前队列，编辑、删除、steer 转发到远端 `sessionController.updateQueue`。机制见 [sessions.md](sessions.md#收件箱远端唯一的队列) 与 [session-events.md](session-events.md#冲刷不止一个调用者)。

### 1.2 读者唯一对 goal 折叠的直接结论

`goals.get` 在镜像上走 **`delegate`**（`goals/get` 在 `MIRRORED_NAMESPACE_POLICY` 中，折叠出的 `goal/change` 已是远端答案）。这是读者唯一：本地只读重放。goal 折叠对输入完整性的要求属于写侧重放契约（§3.2），不能靠再加一个远端读取绕过；那会引入第二个读者，并让断连时的横幅与联网时不同。

一个「从主机重新同步 goal」的动作只有在实现为**新建影子、重新 seed、再重放**时合法；直接问远端再覆盖本地就是第二个读者。

有一个写明的例外：goal 横幅的 `activation`（宿主机是否会自动继续发送轮次）只存在于运行对话的进程，重放的 `goal/change` 折成 `disarmed`，所以横幅用 `host/session/goal` 读它（`mirror-goal-activation.ts` 在浏览器侧改写 `goals.get` 的读取，失败回落原装读取）；服务器的 `GoalActivationBridge` 另经 `GET /goals/activation-events` 推送 activation 边沿，不重放历史。这不是第二个读者：重放里没有 `activation`，本地折叠不是另一份答案，读它的也只有一个消费者；goal 的 `phase`、`revision` 与状态来自本地投影。判据是：**新增一个远端读取，只有在「重放里根本没有这个事实」并且「它只服务一个消费者」时才合法。**

## 2. 状态放在四个地方

影子会话的状态分布在四层，只有日志层存在写者违规的可能：

| 层 | 寿命 | 公理地位 | 重建后是否等价 |
|---|---|---|---|
| 本地 Session 日志 | 进程内（内存投影，无镜像持有的持久句柄） | **混合层**：远端事件与少数本地写入共用一个容器（§1.1） | **否**：只余窗口内远端事件与设计上的本地写入 |
| `$DSH_HOME/waypoint/*.json` | 跨进程 | 合规：日志之外的本地自有记录 | 是，但可能落后于运行期 |
| 运行时表 | 进程内 | 合规：读者自己的状态，不是第二写者 | 否，重建时归零 |
| 本机设计态 | 跨进程或按需 | 合规：本就不与远端对账 | 是 |

本地事实要往日志外放，而不是加进第一层。镜像 Session 没有持久化句柄：`#createSeeded` 用 `#createSession` 建会话，只有 `dsh-agent-loop` 打开持久化句柄，所以 DSH 自己的 `agents.resume()` 对镜像找不到持久日志；恢复只能由新影子从远端快照重新投影。门面注册到 `ctx.agents` 因此是结构所需。

### 2.1 本地 Session 日志

本地日志同时有远端提交的事件和本机写入的事件。重建时只剩远端快照窗口内能重放的部分与本机会重新制造的少数组件：

| 事件 | 写者 | 远端有对应物吗 | 重建后 |
|---|---|---|---|
| 远端已提交事件（`remote-surface` 与 `bookkeeping`） | 重放 | 有 | 窗口内保留 |
| `agent/inbox/spliced`（队列行） | **重放**远端写的队列历史，镜像不写 | 有，就是远端 Agent 的队列 | 随窗口重放；不随窗口出现的条目可由远端 pending 读补齐 |
| `model/selection` | 只从远端重放 | 有 | 窗口内保留；草稿不写选择事件 |
| `session/title`、`session/title-llm-request` | 只从远端日志重放（原来源，经 `withRemoteTitleReplay`）；本机标题服务与直接 append 都不写 | 有（本地保存的只有重放来的远端那一份） | 窗口内由重放保留；远端没有标题时本地也没有本地兜底 |
| `request/header`（本地锚点） | `localQuestionHeader`，仅当远端快照声明定时提问 | 远端有自己那份，被有意丢弃 | 每次 seed 按远端声明重新制造 |
| `plugin:dsh-waypoint/log-gap`、`plugin:dsh-waypoint/routing-miss` | `#appendPlaceholder`、`WorkspaceAttribution` | 没有 | 丢失；诊断历史不跨重建 |
| 合成 `compaction/end` | `#suppressCompaction` | 远端有正常结束，但本机这条不是它 | 丢失；挂载时的 `CompactionLedger.fromLocalEvents` 只从仍在内存的日志恢复 |
| `plugin:*`（其他 owner，如远端 `plugin:worktree/created`） | 远端 | 有 | 窗口内可重放 |

远端插件记录重放要满足两半：`eventRole` 只把本插件自己的 `plugin:dsh-waypoint/` 当 `local-only`，其他 `plugin:` 记录归 `bookkeeping` 并按远端内容重放；seed 保留其 `ignorable: true`，实时路径以 `appendPluginRecord` 提交，DSH 的 `pluginRecordOf` 与相关投影才认它。窗口外的远 plugin 记录照例不重放，依赖它的投影保持空。

本机 `log-gap` 与 `routing-miss` 走注入的 `MirrorRecordWriter`，生产实现是 `appendPluginRecord`。写失败只降级为警告；它们不活过重建。

### 2.2 磁盘记录

| 文件 | 内容 | 谁读它 | 冲突面 |
|---|---|---|---|
| `mirrors.json` | `MirrorState`：`version`（`MIRROR_VERSION=3`）、`workspaces`（`WorkspaceRecord`：主机、远端工作区 id 与注册 id、`kind`、`fromWorkspaceId`、本地行 id、`anchor`、`remoteRoot`、本地标题、`remoteTitle`、`removed`、`updatedAt`）、`testHidden` | `MirrorRecordStore` 经 `MirrorReplayWindows`；同步、工作区与路径归属 | 只有工作区绑定与测试可见性；没有会话记录、本地/远端 id 映射、`lastSeq`、序号映射、已验证窗口或远端归档集合缓存 |
| `hosts.json` | 主机登记与凭据 | 主机存储 | 纯本地 |
| `preferences.json` | Agent 工具开关 | 每个模型步 | 纯本地 |
| `test-visibility.json` | 测试隐藏清单，读入 `#testVisibility` | 同步 pass 与路径归属 | 纯本地，会让镜像工作区与影子消失 |

**`mirrors.json` 是这些持久记录里唯一与会话有关的文件，且只到工作区绑定为止。** `MirrorReplayWindows`（`packages/local-plugin/src/mirror/replay-windows.ts`）只是一个拥有记录的包装器，把 `MirrorRecordStore`（`record-store.ts`）的 `loadRecord`、`discardRecord`、`write` 转交出去，不持有任何重放表，也没有重放边车文件。

读文件按三种结果处理。缺失文件按首次运行处理。可读 JSON 对象中 `version` 是有限数字但不等于 `MIRROR_VERSION` 时，`MirrorRecordStore.load` 报告 `kind: 'version'`；`#load` 调 `MirrorReplayWindows.discardRecord()` 把整份文件原样移进 `discarded/<ISO时间>-<随机后缀>/mirrors.json`，归档只供检查、任何构建都不读回；然后 `#retireDiscardedProjection` 只在本机移除插件自有 `stateDir/anchors` 下的旧工作区和会话产物，原生本地工作区与远端会话不动。JSON 损坏、版本不是数字，或当前版本下 `workspaces` 不是对象，都报告 `damaged`（`parseMirrorState` 对缺失或非数组的 `testHidden` 按空表读）；`#refuseRebuild` 置位，文件不覆盖，记录写入成为空操作。移动记录失败也拒绝重建。写文件经 `MirrorRecordStore.write`：单条串行链、临时文件原子替换、权限 `0600`，一次写失败不阻塞后续写入，`dispose` 等已在途的写完成。

`MirrorRecord` 只活在内存的 `#sessionTable`，是进程对远端的断言：`hostId`、`remoteSessionId`、`localSessionId`、`anchor`；仅在镜像远端子代理时有的 `parentSessionId`；`lastSeq`（上一次重放位置）；`localSeqAtLastSeq`（水位推进时本地日志的长度）；`updatedAt`（内存记录时间戳）。`lastSeq` 与 `localSeqAtLastSeq` 都在内存里，没有持久对账。`lastSeq` 推进只改内存记录，不写文件；`#saveCritical` 的调用来自挂载、工作区绑定/退役、草稿创建、测试可见性变更和删除影子等持久操作。

重放表（`remoteToLocalSeq`、`replayWindow`、`backfilledSpans`、`skippedRemoteSeqs`、`changesTurns`、`pendingAssistantEnds`、`compaction`）属于每个挂载运行时的 `MirrorRuntime.replay`（`ReplayState`），随影子删除或进程退出消失。记录里没有归档标志，远端归档集合每趟同步读取，决定不创建或删除影子。

### 2.3 运行时表

`MirrorRuntime`（`packages/local-plugin/src/mirror/types.ts`）的字段都只活在进程内，丢失等价于“这个镜像重来一次”。它们按身份、跟随生命周期、位置与重放、流式助手、待定与队列、卡片去重、收敛与终态分组：

| 表 | 作用 | 丢失或错位的后果 |
|---|---|---|
| `remoteToLocalSeq`、`replayWindow`、`backfilledSpans`、`skippedRemoteSeqs` | 序号对齐、已验证窗口、补取证明与有意跳过的 seq | fork 边界切错轮次；压缩卡无法证明或被错误放置；引用的被跳过节点被降级 |
| `record`、`session`、`agent`、`waiters`、`running`、`stopped`、`remoteLive`、`streamHealthy` | 身份、跟随与 `whenIdle` 唤醒 | 会话失去当前挂载；唤醒遗漏会让输入框停在运行中 |
| `pendingUsers` | 认出哪条远端回声是刚发出的提示，以区分已接受与被取消（`source.rpcId`，§4.4）；取消时标记 `cancelled` | 认错只影响发送方误报取消；transcript 由远端回声决定，本地不持有乐观消息 |
| `approvalCalls`、`remoteAnswered`、`expiredQuestions`、`expiredApprovals` | 审批与提问卡片 id 关联、远端已回答或已过期的去重 | 已答卡片重开，或重复作答被远端拒绝 |
| `durableAssistantSteps`、`pendingAssistantEnds`、`assistantAttempt` | token 去重与提交后换本地序号的结束帧 | 同一段输出出现两次，或结束帧指向本地不存在的 seq |
| `changesTurns` | 本地 seq → 变更卡轮次 | 变更卡为空 |
| `pendingSelection` | 往返期间显示的模型选择 | 选择器退回主机已记录的值 |
| `pending`、`pendingReadGeneration` | 主机上一次报的队列与最新读取代次 | 队列回落到重放的 `inbox` 投影；迟到响应不能覆盖新答复 |
| `diverged`、`latchedGoalNoticed`、`noiseWarned` | 终态与每运行时一次的警告/报告 | 镜像继续跟随另一段历史，或重复通知 |
| `pollFailures`、`notFoundStreak`、`lastError` | 失败分级与警告去重 | 影响是否继续跟随，不改变远端事实 |

`closedTurns` 不属于影子状态：取消不合成 `turn/end`，`mirror/recovery.ts` 与 `isClosedTurnEnd` 不维护本地关过哪一轮。

服务级的表只影响收敛过程：`#runtimes`、`#registrations`、`#sessionDetachers`、`#sessionTable`、`#state`、`#projectionLocks`、`#mirrorsInFlight`、`#pendingBlanks`、`#promotions`、`#retirements`、`#blankInFlight`、`#attachWarned`、`#polls`、`#internalWorkspaceDeletes`、`#syncQueued`、`#refuseRebuild`、`#replayWindows`。其中 `#replayWindows` 只拥有记录文件，重放表由 `MirrorRuntime.replay` 持有。

协作者的运行内表：`ApprovalBridge` 的待审批与在途审批映射、提问 bridge 的等待表、`GoalActivationBridge` 的订阅与映射、`ClientClaimState` 的 `#visibleSessions`（`VISIBLE_SESSION_TTL_MS` 5 秒）、`#notices`（`NOTICE_TTL_MS` 60 秒，上限 `MAX_PENDING_NOTICES` 5）、`#openSessions`（60 秒，上限 8）；`WorkspaceAttribution` 的 `#mintedPaths`（上限 `MINTED_PATH_LIMIT` 1024，最旧优先淘汰）、`#sessionHosts`、`#routingMisses`（上限 `ROUTING_MISS_LIMIT` 512）；`#lastResolved` 只在 `LAST_RESOLVED_TTL_MS`（5 秒）内回答最近一次 sandbox policy 解析属于哪个会话，超出即丢弃。`WorkspaceAttribution` 的读取全为只读，退役记录的副作用留在拥有它的服务里。

Forge 与受管套件的表也都只在内存里，且**不是** worktree 或面板状态的副本：`RemoteHostsService` 的 `#forgeCycles`（`ManagedBundleEnableCoordinator`，`remote/bundle-enable.ts`）只记当前连接周期各主机的 `autoProvision` 结果、各受管套件（`forge`、`timeline`）的 ensure 状态、服务端台账 `manually-disabled` 与共享的 `restartUsed`，健康 tick、自动重连（属于同一显式周期）、断开或进程退出时按周期清零或丢弃；适配器本身不缓存面板帧。面板的 `worktree`、进度、失败与 `retention` 状态不在本地，每次 `follow` 是对远端原生控制器的新订阅（[sessions.md](sessions.md) §8、[files-and-terminals.md](files-and-terminals.md#3-审查数据forge-面板worktree-与变更卡片)）。

远端 agent 的协作者同样只在远端进程内存：`packages/remote-agent/src/approvals.ts` 的 `ApprovalBridge` 维护 `#pending`、`#streams` 与事件订阅，`packages/remote-agent/src/questions.ts` 的 `QuestionBridge` 维护 `#pending`、`#expired`、`#streams`。它们不写入本地镜像日志，重启后由 DSH 当前进程的 pending 表重新认领；诊断回调不构成持久状态。

### 2.4 有意只属于本机的状态

这些不是与远端应一致的副本，排障时应先排除：

- 侧栏置顶（`workspace/pinSession`、`unpinSession` 归 `local-view`）；
- 影子的归档不由本地集合表达：移除工作区、测试隐藏、远端归档或删除、Restore mirror、剪枝都直接 `#deleteShadow`；用户归档镜像时远端成功后才删除影子，不写 DSH 本地归档集合；
- 测试可见性清单与 Agent 工具开关；
- 主机登记与模型凭据；
- 锚点目录本身（空目录）；
- 端口转发（只在内存里，重连或重启失效）；
- 终端会话归远端 DSH 原生终端控制器；本地只保存可重建的 `environment` 缓存，以及 `stateDir/owned-terminals.json` 的归属记录，供安全开关跨重启清理本插件创建的终端。
- Forge 面板与 worktree 状态由远端 DSH 的原生 `forgePanel` / `worktreeUi` 持有：waypoint 不在本地保留工作树清单、阶段、阻塞、请求或 `ForgePanelState` 快照；镜像草稿的远端物化走 `PendingBlankSession` 单飞，不产生本地 worktree 记录。与 Forge 有关的本地状态只有 `#forgeCycles` 当前连接周期状态，只活在进程内。`RemoteMirrorService.#worktreeUiArchiveReceipts` 是 rc.1 归档后 `worktreeCleanup` 的内存路由回执（本地 id → 宿主与远端 Session id），远端归档成功后才写入，宿主断开时清空，不持久化、不是 worktree 状态副本（[protocol.md](protocol.md)）。`mirrors.json` 不保存 Forge 字段；`plugin:client-ui-forge/worktree`、`plugin:worktree/created` / `entered` 是远端日志记录的重放投影。

## 3. 重建：seed 是一次有损投影

重建路径是「远端快照 → 截窗与过滤 → 引用改写 → 一次性种下」。各步丢的东西不同，规则落在 `seedWindow`、`isInjectedContext` 与 `toSeedEvent`。

### 3.1 截窗

快照最多 `mirrorMaxEvents`（默认 2 000）条。截断时 `seedWindow` 从尾部第一个 `turn/start` 开始，优先取到其后的最后一个 `turn/end`；尾部停在轮次中间就取到末尾，因为可见的半截轮次胜过空镜像。完整窗口、首事件 seq 为 0 或窗口没有 `turn/start` 时原样全取。窗口外事件永远不会重放，镜像不承诺更早历史；同一远端会话在不同时刻可能 seed 出不同的投影。更早页需另设按需拉取，放大 `mirrorMaxEvents` 只扩大单次快照，不改变不承诺更早历史的边界。

### 3.2 过滤

`isInjectedContext`（`packages/local-plugin/src/mirror/events.ts`）是重放上唯一按内容判定的过滤器，按**不为提示的来源白名单**工作：

- 只检查 `user/message`。`source` 缺失或 `source.kind === 'user'` 保留；`compact-checkpoint` 单独保留；`source.kind` 落在 `INJECTED_CONTEXT_SOURCES` 里才丢；`form` 为 `instructions`、`catalog` 或 `snapshot` 的常驻上下文丢；其他 form（`notice`、`relay`、`recall` 或未声明）与未知 `kind` 保留。
- 注入上下文包括常驻的指令、运行时快照、技能目录、时钟、tmux 上下文、重复提醒，以及一次性的技能正文、会话引用、目录变更通知；`plan-mode`、`model-selection`、`user-approval` 也在名单里，因为这些是本地投影自己维护或带活卡片的状态。
- `agent/inbox/spliced` 与 `compaction/start`/`end` 归远端 `bookkeeping`，重放不丢。前者的队列由精确 splice 折叠，后者是轨迹与统计面板的必需输入；镜像自己不压缩，重放锁不参与本地执行。

goal 的轮次计数是最需要保全的输入：远端续跑每轮追加一条 `user/message`，`source` 为 `{ kind: 'goal', goalId, revision, round }`，这是它唯一携带该计数的事件。把它丢掉，严格折叠 `@deepseek-ai/dsh-goal` 在 `goal complete`（`roundsStarted: 1`）时读到 `0`，抛出 `goal complete does not preserve the current counters and timestamps`，并把首错锁进投影的 `failure`。被过滤的事件已越过重放地板，不能靠重放一次补回；链条的现行应对见 §5。

`mirror-event-roles.test.ts` 的 `keeps every automatic turn and every injected turn trigger` 逐个断言真实自动轮次来源（goal、tool-goal、agent-message、team-message、subagent-settled、subagent-report、webhook、schedule、tool-jobs、cordis-host-runner、retry）保留，未知来源与无来源消息也保留；同文件的 `some-new-producer` 用例断言声明 `form: 'catalog'` 的未知生产者仍被丢弃。客户端按 `KNOWN_FORMS` 与 `contextProducer(source)` 把上下文折成上下文卡；镜像只丢三种常驻 form，其余交给呈现层。

### 3.3 改写与一次性

`toSeedEvent` 把普通替换改成追加，因为截断窗口可能落在替换链中间，原样 `replace` 会指向不存在的节点；只有本地交集仍非空的压缩检查点保留为 `replace`，交集为空的检查点由 `#buildSeedWindow` 丢弃，不降级。`request/header` 不来自远端重放；远端声明定时提问时由 `#createSeeded` 在 seed 最前插入本地 `localQuestionHeader`，声明前先经 `declaresTimedQuestions`。摘要的 `rawOutput` 裁为 reasoning，摘要的审计引用映射成本地序号。

seeding 是一次性创建，不发出逐事件事件，依赖事件监听器的副作用都要显式补：`seedAttachments` 在创建 Session 前按过滤后窗口预热附件；`#prefetchTurn` 在挂载后按 `seededChanges` 取变更摘要；重放目录由 `noteReplayedDirectory` 在 seed 时记录给 `workingDirectory` 回答。标题随快照 seed，本机标题服务入口与在 `#createSession` 的 announce 前装好的标题写入边界都对镜像早退。拦截与呈现规则对 seed 与实时路径一视同仁。

### 3.4 重建到底丢了什么

| 状态 | 重建后 | 后果 |
|---|---|---|
| 队列行 | 窗口内的 `agent/inbox/spliced` 随 seed 重放；窗口外只能由之后读到的远端 pending 补 | 断连时回落到重放的 `inbox` 投影，停在远端已写进日志的样子 |
| 标题 | 窗口内只重放远端 `session/title` 与 `session/title-llm-request`（原来源）；重建时由新影子的远端快照决定 | 远端没有标题时本地也没有标题；本机标题服务不补写，`rename`/`refresh` 在入口早退 |
| `plugin:dsh-waypoint/*` 诊断记录 | 消失 | 空洞和归属告警的历史不可查 |
| `actionCards.queued` / `pendingStatus` | 只按重放的 splice 与 `source.kind === 'action-cards'` 消息重算；`turn/start` 清空 calls | `queued` 等于远端写下的排队数；上一轮没结果的提案不留卡片 |
| 附件字节 | 只预热过滤后窗口内引用到的附件 | 更早窗口或未取到的图片保持空白，缓存不重试 miss |
| `request/header` | 若远端声明定时提问，重建只含 `ask_user_question` 的本地锚点；否则没有本地头 | `contextBreakdown.toolsTokens` 描述本地假头或空缺，不是远端真实工具集 |
| `worktree` 等由 `plugin:*` 投影驱动的状态 | 窗口内的远端插件记录重放并折出；窗口外为空 | 更早的 `plugin:worktree/created` 不补回 worktree |

## 4. 冲突来源，归成六类

| 类 | 违反 | 一句话 |
|---|---|---|
| 4.1 派生折叠吞了有损输入 | 读者唯一的前提 | 读者只有一个，重放却缺了输入 |
| 4.2 同一事实双写 | 写者唯一 | 本地先写一次，再转发一次 |
| 4.3 本地权威覆盖远端 | 写者唯一 | 本地把副本推成远端答案 |
| 4.4 双表示 | 基础设施 | 一个概念两种拼写，转换点超过一个 |
| 4.5 本地身份伪造 | 写者唯一 | 本地事件与远端事件或用户事件同形 |
| 4.6 缓存过期而非错误 | 读者唯一 | 读到的是一份会过期的远端副本 |

4.1 与 4.6 都在读侧，方向相反：4.1 读了全部输入却因输入缺失而折错，只能修重放；4.6 读了一份不是重放的副本，只能去掉或证明其过期只会缩小能力。4.4 不违反公理，却让违规难发现：第二个拼写就是第二条读路径的入口。

### 4.1 派生折叠吞了有损输入

投影按事实的所在分成两种读法。可由重放日志还原的值由本地折叠，`MIRRORED_PROJECTION_POLICY` 的 `durable-replay` 行是清单：`todos`、`goal`、`agentPreset`、`modelSelection`、`title`、`inbox`、`turnOutline`、`tokenUsage`、`actionCards`、`subagent` 等。其反面是仅存在于对话宿主进程或预设内单元的值：`plan`、`permissions`、`timeline`。它们由 `installProjectionOverlay`（`remote/projection-bridge.ts`）经 `session.projections` 覆盖到镜像的 `control`、`projections`、`follow` 导出面；本地折叠不参与这些键的胜出，远端值缺失时该键从本地快照移除，整个远端读取不可用时才保留本地值兜底。覆盖值与重放共享本地序号空间，不进入会话日志。本地展示或启动事实（`local-view`）既不转发也不覆盖。

各折叠对输入不完整的耐受度不同：

| 折叠 | 输入 | 不完整时 |
|---|---|---|
| `goal` | `goal/change` 与 `source.kind === 'goal'` 的 `user/message` | **严格且首错锁存**：`applyGoalProjection` 保留第一条错误并停止消费后续追加 |
| `todos` | `todo/write`，`turn/start` 清空 | 宽容，最多少一张清单 |
| `permissions` | `permission/preset`、`sandbox/mode`、`approval/policy` | 宽容，但缺值兜底见下 |
| `plan` | `plan/mode` | 宽容 |
| `turnOutline` | `turn/start` 之后第一条 `source.kind === 'user'` 的消息 | 预览空白，不报错 |
| `actionCards` | `tool/call`、`tool/result`、`agent/inbox/spliced`、`source.kind === 'action-cards'` 的消息 | `queued` 计数与 `pendingStatus` 偏移 |
| `worktree` | `plugin:worktree/created`（`ignorable: true` 的记录） | 窗口内重放；窗口外为空 |

权限与计划的状态还有一层边界：门面经 `ctx.agents.enter(agent)` 只进 store，不走 `register` 宣告，所以 `agent/created` 上的 `pinInitialPermission` 不为镜像执行，本地日志不写远端没有的 `permission/preset`。已连接且广告 `session.projections` 时，`permissions`、`plan`、`timeline` 的读面取宿主 overlay；宿主不支持或读取失败时保留本地折叠兜底。`@deepseek-ai/dsh-permission-presets` 的 `derive(state)` 在窗口缺值、且无远端 overlay 时兜底到 `state.sandbox ?? this.ctx.shell.sandboxMode`、`state.approval ?? this.ctx.approval.config.policy ?? 'ask'`，即本机部署常量；这是上游缺值的限制，本侧不用第二条读路径绕过。

### 4.2 同一事实双写

同一事实不能有第二个可写处，否则本地成功而远端未动，重放回来还会覆盖本地：

| 事实 | 写入顺序 | 写点 |
|---|---|---|
| 模型选择 | **只转发** | `installSelection` / `#forwardSelection` 发给宿主机；已物化镜像不写本地日志，草稿记 `PendingBlankSession.selection`，在首次提示前转发一次 |
| 沙箱模式与权限预设 | **只转发** | `setPermissionPresetOnHost` 把主机的 `/permission <preset>` 命令转发过去，三项事件由远端回放；草稿记 `PendingBlankSession.permissionPreset` |
| 审批策略 | **只转发** | `forwardApprovalPolicy` 写主机的策略路由；草稿记 `PendingBlankSession.approvalPolicy` |
| 重命名 | **只远端** | 仅已物化镜像走 `renameRemoteFor`，只在远端接受标题后由重放的 `session/title` 更新投影，失败两侧都不写本地来源标题；空白插件与非镜像草稿遵循 DSH 原生规则，不提供重命名，不写入标题 |
| 归档 | **远端先** | `remote/archive.ts` → `archiveRemoteFor` 先请求远端归档，成功后才 `#deleteShadow`；失败保留影子并拒绝 |
| 队列变更 | **只转发** | `applyMirrorQueueMutation` → `PendingQueueBridge.mutate` → 宿主机 `updateQueue`；`createMirrorInbox` 的 mutator 全答否，读远端后刷新 |
| 镜像工作区名称与文件夹（rc.1 Edit workspace） | **只走 Host API 转发远端** | 客户端 `installWorkspaceEditRouting` 对镜像工作区打开 `client/mirror-workspace-edit.tsx` 对话框；每次打开与检查都经 `host/mirror/workspace/*` → `RemoteHostsService` → 远端 `workspace/environment` 协议实时读取/写入。对话框只持有当前草稿列表的内存副本，关闭即弃；本地 `workspaceRegistry.environments` 与 `WorkspaceView.path` 不改，`workspace.list`/`follow` 不做环境投影，因此没有远端环境副本或本地第二写者 |
| Forge 面板与 worktree 动作 | **整面板委托远端** | `remote/forge-controller.ts` 只对镜像替换 `FORGE_PANEL_METHODS`，`remote/worktree-ui-controller.ts` 只对镜像替换 `WORKTREE_UI_METHODS`；`RemoteForgePanels` / `RemoteWorktreeUiPanels` 转发后不写本地 `plugin:*`、不调用本地 `WorktreeCreations`、不在本地写 `request/cancel` 或创建目录；本地 `remote/worktree.ts` 仅在误路由时拒绝（安全网） |

两个写表遵循同一个判据：**失败后不留下一个自称成功却无人能修的状态。** 重命名本地先写会让侧栏立刻改而远端保留原名，且本地标题会在下一次重建丢失；所以本地只重放远端 `session/title`。本机标题服务的早退是上层入口检查，`Session.append` 的专用重放授权是下层写入边界，两者都不生成标题回执。

### 4.3 本地权威覆盖远端

本地能覆盖远端的集合只剩测试可见性。隐藏一个已镜像的工作区时 `#reconcileTestHidden` 删除锚点下的影子与本地工作区行，并把 mirror 键写进 `testHidden`；远端不知情。取消隐藏只移除标记，同一趟同步按远端的目录与快照重建工作区行和影子。它只用于测试 profile，不应与生产数据混用。归档不是本地权威：远端 `archivedSessionIds` 在每趟同步读取并决定影子的存留；插件从不写 DSH 本地归档集合。

### 4.4 双表示

每个概念只能有一个转换点，否则会归错机器或编号空间：

| 概念 | 本地拼写 | 远端拼写 | 转换点 |
|---|---|---|---|
| 工作区 | 锚点（空目录） | `remoteRoot` | `remoteFileContext` / `classifyDirectory` |
| 会话 | `localSessionId` | `remoteSessionId` | `mirrorFor` / `key(hostId, remoteSessionId)` |
| 事件 | 本地 seq | 远端 seq | `remoteToLocalSeq` 与 `replayWindow` / `backfilledSpans` |
| 审批 | 卡片工具调用 id | 审计 `approval/asked` 的 id | `approvalCalls`（`approval/decided` 经它找卡片） |
| 提示 | 客户端铸的提交 id | 同一 id 写入 `source.rpcId` | `messageRpcId`；`pendingUsers` 只负责回声与取消记账 |
| 路径 | 锚点内路径 | 远端绝对路径 | `classifyDirectory` |

提示没有第二份 id 需要对齐：本地不追加乐观消息，客户端铸的 id 经 `promptSession` 作为 `requestId` 传给远端，远端写在持久 `user/message` 的 `source.rpcId` 上，重放回来是同一个 id。`messageRpcId` 从两个方向读这个字段，不是转换点。`pendingUsers` 按 id 认回声，到达即消，不能以文本或附件形状配对，否则会认领另一客户端发出的同文本消息。手工取消时它标 `cancelled`，让发送方区分取消与接受。`sandboxPolicy.resolve` 的 5 秒窗口是时间上的双表示：只在紧邻的同步调用里把会话映射成主机。

### 4.5 本地身份伪造

**标题只有远端日志一个写者。** 镜像日志里的 `session/title` 与 `session/title-llm-request` 只由 `appendRemoteEvent` 的专用远端重放写入，用户、provider、fallback 等来源原样保留，不由本机改写。它们不在 `LOCAL_WRITE_REGISTRY`、`MIRROR_WRITES_TOO` 或 `MIRROR_LOCAL_APPENDS` 中，所以出现在记录水位线之上时是远端内容证据，而不是本机伪造；其他本地写入在进入日志前就被 `installTitleWriteGuard` 拒绝，服务层入口由 `installRemoteTitleServiceGuard` 早退。授权是一次性的，以具体 Session 对象为私有键，不依赖事件载荷或类型成员资格，规则见 [sessions.md](sessions.md#重命名只写远端读回重放)。


合成 `compaction/end` 例外地有可识别标记：固定 `error` 文本 `SYNTHETIC_COMPACTION_END_ERROR` 让 `CompactionLedger.fromLocalEvents` 挂载时恢复被抑制的 `compactionId`；它仍在 `MIRROR_WRITES_TOO`，因为从合成追加到水位更新的窗口内可能崩溃。本插件两个诊断插件记录有独立命名空间，不与远端记录混淆。

### 4.6 缓存过期而非错误

保留缓存前判断：**过期会不会放大能力**。放大是让远端会拒绝的操作看起来可做（或反过来）；缩小只是答案旧一点或少一点。放大的不留，缩小的写明为什么只缩小：

| 缓存 | 位置 | 过期后的答案 | 影响 | 处置 |
|---|---|---|---|---|
| `pendingSelection` | `MirrorRuntime` | 选择器回到主机已记录的选择 | 缩小 | 保留；只在一个往返期间存活，回声、失败或运行时销毁即清 |
| `RemoteChangesCache` | `packages/local-plugin/src/remote/workspace-changes.ts` | 已取摘要过期后回到远端取或暂时无卡 | 缩小 | 保留；最多 `MAX_CACHED_SUMMARIES`（256）条，按最近写入淘汰，不阻止用户重问 |
| `reportedTruncations`、`reportedMisses` | `packages/local-plugin/src/remote/fs.ts` | 同目录截断或同一路由失败可能重报警一次 | 缩小 | 保留；上限 `REPORTED_MISS_LIMIT`（512） |
| `#routingMisses` | `WorkspaceAttribution` | 同一条归属告警可能重复记录一次 | 缩小 | 保留；上限 `ROUTING_MISS_LIMIT`（512），只用于去重 |
| `#mintedPaths` | `WorkspaceAttribution` | 刚观察到的远端路径可能找不到归属 | 缩小 | 保留；上限 `MINTED_PATH_LIMIT`（1024），随运行消失 |
| `MODEL_CATALOG_TTL_MS`（60 000 ms） | `packages/local-plugin/src/service.ts` | 模型目录在 TTL 内仍显示缓存时的 provider 列表 | 缩小 | 保留；仅在远端目录变化或过期后刷新，写入选择仍由主机校验 |
| `SSH_SCAN_TTL_MS`（30 000 ms） | `packages/local-plugin/src/service.ts` | SSH 清单可延迟一档 | 缩小 | 保留；`discover(true)` 可显式重扫 |
| 可见性与通知 TTL | `ClientClaimState` | 通知过期丢弃，可见性过期关闭 token 流 | 缩小 | 保留；丢的只是瞬时提示或订阅，不把被拒操作伪装成成功 |
| `lastResolved`（5 秒） | `WorkspaceAttribution` | 路径属主退回到静态归属规则 | 缩小 | 保留；只在 5 秒内辅助裁决同一会话的归属，过期不猜 |
| `#forgeCycles`（当前连接周期） | `remote/bundle-enable.ts`、`RemoteHostsService.#forgeCycles` | 本周期内 `forge` 或 `timeline` 的 ensure 结果可能已陈旧，例如服务端台账后来显示 `manually-disabled`；下一次显式连接或手动 Reconnect 更新，不缓存上次 `ready` | 缩小（只在连接周期内限制原生委托与套件 ensure 的可用性，不放宽原生网关权限或工作树状态） | 保留：每主机每连接周期一份，包含各套件状态与共享的 `restartUsed`；断开/移除/退出即丢弃，不落盘；卫生 tick、自动重连复用本周期；服务端 `managed-bundles.json` 台账是用户手动关闭的权威 |

远端归档集合、权限三项与队列当前值不缓存为本地权威：归档与权限每趟同步/按 overlay 策略取得，队列每次可见时向主机读并存 `runtime.pending`，断连时回落到投影（§4.7）。代价是缺数据时 UI 更空、更慢，但显示的是可证明的值。

### 4.7 本地选择记在草稿记录上，队列在断连时读投影

**（一）草稿的旋钮记在 `PendingBlankSession`，不追加进草稿日志。** 权限预设、审批策略、模型选择在草稿上都没有远端对象可写，但物化会复用草稿的这份本地日志：`#ensureMirrorOnce` 对一个仍存活的草稿经 `#teardownStalled` 交给 `#reattachExisting`，后者只在现有 Session 上重放快照后缀，既有事件不移除。若把权限或模型事件追加进草稿日志，它们会留在成为镜像的日志里，并在挂载时被 `#transcriptBeyondRecord` 当成水位线以上、本机也无法解释的远端内容，把重放地板抬到快照游标，丢失其间的远端事件（§3.2 的 latch 风险、§4.5 的伪造风险都由此放大）。

现行规则：`setPermissionPresetOnHost` 与 `forwardApprovalPolicy` 把值记在 `PendingBlankSession.permissionPreset` / `approvalPolicy` 并返回 `'draft'`；`selectForBlank` 记 `selection`。`#materializeBlankOnce` 在远端会话创建成功后、第一条提示转发之前依次调用 `#applyDraftSelection`、`#applyDraftPermission`，两项都 await，失败如实报告；标题不走这条交接：空白草稿不提供重命名，既不为标题写草稿日志，也不为改名创建远端会话；远端标题在正常对话后由重放得出。单选与空白物化只在次数上做一次，已转发同一选择时不重发。草稿要交接预设或审批及其连接/创建能力缺失时，在创建远端会话之前以 `outdatedAgent` 拒绝，避免留下无可展示对话的远端会话。适配器仅在 `'not-mirror'` 时回落原装方法。

**（二）已连接才读宿主机 pending，否则回落已重放投影。** `pendingQueues(runtime)` 先问主机相位；不是 `connected` 就答 `undefined`，把读者交给 `queuedInput(runtime.session)` 的 `inbox` 投影。`runtime.pending` 是上一次主机答复，无时间戳可证明它现在仍准，已排空的队列不能继续当当前输入；断连时的重放是主机确实写进日志的事实。代价被接受：主机已接受但还没写进日志的条目在连接恢复前不可见。实现不保存 `runtime.pendingAt` 一类快照时间。

每次发起 pending 读——合并轮询、缺少 `session.snapshot-pending` 的 agent 的同车道回退、挂载刷新、变更后刷新、实时流 `turn/end` 刷新或公开 `forwardPending`——都取得新的 `pendingReadGeneration`；`#applyPending` 只在代次仍等于当前值且运行时未脱离时写入 `runtime.pending`。早先发起而迟到返回的 poll 或刷新不能覆盖较新的答复。读到缺失或失败仅降级为 debug 并保留上一份值，读失败不影响跟随；连接中的 agent 缺少 `session.pending` 则明确拒绝（`outdatedAgent`），不把它误当断连。

## 5. 一个关键约束案例：goal 锁死

严格 goal 折叠可以说明为什么写侧少一条输入会让读侧永久失明。正常的远端序列是：

1. `goal/change` create，`roundsStarted: 0`；
2. 第 1 轮的 `user/message`，`source` 是 `{ kind: 'goal', goalId, revision, round: 1 }`，唯一能推进 `roundsStarted` 的事件；
3. `goal/change` complete，`roundsStarted: 1`。

若重放丢掉第 2 条，`applyGoalEvent` 的 `validateSnapshotTransition` 看到 `0 → 1` 跳变并抛 `goal complete does not preserve the current counters and timestamps`，`applyGoalProjection` 把首错锁进 `failure`。此后本地不再消费这个会话的任何 goal 追加，客户端横幅停在最后一个合法值，看起来正常。用户删除或编辑 goal 时用本地投影的旧 revision 转发，宿主机已到下一 revision，于是以 revision 过期拒绝；这不是 latch 造成的，是投影落后。横幅的 Resume/Pause 另需宿主机进程的 `activation`，由 `host/session/goal` 读，见 §1.2。

**现行应对分三层：**

- **写侧避免制造缺失。** `isInjectedContext` 保留 goal 轮次、其他自动轮次与未知来源，所以本地 fold 的 `roundsStarted` 正常推进，`failure` 不由过滤器制造。若宿主机自己的日志缺了那条轮次，任何过滤器都不能折出正确计数，通知会一直指向远端日志本身。
- **读侧报告，不自行修复。** 锁存属于 `@deepseek-ai/dsh-goal` 的严格折叠，本仓库无法解除。`#latchedGoal` 读 `goalProjectionState(this.#projections, runtime.session)?.failure`；`#noticeLatchedGoal` 在 `#mountRuntime` 末尾与每次成功 `#poll` 末尾调用，同一 runtime 只报一次（`latchedGoalNoticed`），记一条 warn，并排一条 `mirrorGoalLatched` 通知。报告只读本地投影，不需要远端往返；健康的镜像只花一次投影读。`current: null` 不足以判断，只有 `failure` 能区分“没有 goal”与“本地停止监听”。
- **恢复靠新影子重新 seed。** 镜像没有持久化日志，重新从远端快照投影会重新折叠：进程重启、Restore mirror、远端归档后再取消归档、测试隐藏后再显示，都在下一次同步产生新本地 id 与干净的新运行时；`latchedGoalNoticed` 属于运行时，不随新 runtime 保留。

两种无法由新影子直接解决的情形是现行代价：

- **同一进程里重挂到已有 Session。** 运行时可能已停止（例如冷轮询追平），本地 `Session` 仍在 `#sessions`。下一次同步的 `#ensureMirrorOnce` 发现存活 Session，经 `#teardownStalled` 交回 `#reattachExisting`。它不换 Session，只把快照中尚未消费的后缀再投影进既有事件序列，并建立一张新的内存映射；已存在的 `goal/change` 与已锁存的 `failure` 不会被移除。`#noticeLatchedGoal` 对这个 runtime 会再报同一个原因一次，但单纯重新打开或重挂不解除投影锁存；要清掉它需要删除影子后重新 seed 的新影子。
- **远端日志自身不完整。** 若缺少的轮次消息从未写入远端日志，重新 seed 后仍会 latch；报告持续指出这一事实，本地不能由合成事件补一个计数。

因此这个案例的一般规则是：**首错锁存会把一次缺失放大成永久缺失。** 写侧重放必须保留所有能推进严格折叠的输入，读侧遇到不可恢复的折叠故障时只报告、不悄悄丢。可执行证据：`mirror-goal-replay.test.ts` 断言完整日志折出 `roundsStarted` 1 且无 `failure`，黑掉轮次消息时仍 latch，并且报告一次时 `localSessionId` 不变。`mirror-event-roles.test.ts` 断言 goal 轮次来源不被过滤。

## 6. 新增状态时的判据

把状态放进来之前回答五个问题：

1. **它会往会话日志里写吗？** 会，就停下。日志里的本地事件需要 §1.1 那样的例外论证、可识别身份与恢复规则；持久状态去日志外。
2. **它是「问远端要」还是「重放出来」？** 默认重放。需要读远端时说明为什么这个事实不在重放里、为什么只有一个消费者，并回答 §4.6：过期是否放大能力。
3. **重建之后它该是什么？** 会话投影、身份与进度由远端快照重新推导，影子删除或进程重启得到新本地 id 与新投影；它们不该要求持久化。只有工作区绑定、标题与 `testHidden` 本地配置属于 `mirrors.json`；不要给会话加持久字段，也没有会话边车。
4. **它有几个拼写？** 两个以上必须指出唯一转换点（§4.4）。
5. **缺值时它是什么？** 空态必须是“远端没说过”，不能是“用我这台的默认”。`permissions` 的上游缺值兜底（§4.1）是现有限制，不是新状态可以效仿的判据。

配套验证放回它们能证明的层：

- `packages/local-plugin/test/node/mirror-event-roles.test.ts`：`classifies every event type this build knows` 要求 DSH 已知事件类型在角色表有答案，`has no role left for a type the mirror simply drops` 要求角色表不为“仅丢弃”单设一档；过滤、自动轮次与本地追加谓词的用例证明过滤边界。
- `packages/local-plugin/test/node/mirror-goal-replay.test.ts`：正常折叠无 latch、缺轮次仍 latch、报告一次且会话 id 不变；证明当前严格折叠约束与只报告的处置。
- `packages/local-plugin/test/node/mirror-record-writes.test.ts`：会话推进事件与轮询不改写 `mirrors.json`；记录 store 的损坏与版本测试证明文件处理规则。
- `packages/local-plugin/test/node/mirror-plugin-records.test.ts`：`the two replay paths` 把同一个远端 `plugin:worktree/created` 分别经实时流与快照 seed 重放，断言两边折出的记录逐字段相同并等于 DSH 自己的 `pluginRecordOf` 所读；这同时验证 `appendPluginRecord` 与 seed 的 `ignorable` 携带。
- `packages/local-plugin/test/node/replay-references-contract.test.ts` 与 `mirror-embedded-references.test.ts`：对照锁定 DSH 的引用重映射，并让真实 V4 载入器读取重放日志；新增引用字段或校验先使这里失败。

## 7. 这些取舍的代价

实现按两条公理收敛，代价集中在四处：

- **重放尽量无损（§3.2）。** 注入白名单之外的事件一律保留，包括远端 `plugin:*` 记录与未知来源；本地日志因此多出远端上下文节点。新增事件类型必须复核 `#transcriptBeyondRecord` 与 `MIRROR_LOCAL_APPENDS` 的边界，否则真实远端内容可能被误认成本机追加。[replay-protocol.md](replay-protocol.md#本地写入的身份) 给出豁免与识别规则。
- **写操作多一次远端往返（§1.1）。** 提示、模型选择、队列变更、重命名与归档都不在本地先写；断连时队列停在上次重放的记录，取消后界面保持 `running` 直到远端重放 `turn/end`。只允许具名本地例外：定时提问锚点、诊断记录与合成压缩结束；标题没有本地写点。
- **不可重建的状态留在日志外（§2、§4.7）。** 草稿的模型、权限与审批选择记在 `PendingBlankSession`，测试可见性记在 `testHidden`，工作区绑定记在 `mirrors.json`；会话记录、映射与重放表只在运行时内存。
- **缓存与上游缺值都有边界（§4.6）。** 保留的缓存只可能让答案旧或小；远端归档集合每趟同步重读，不缓存为权威。`permissions` 在窗口缺值时兜底到本机部署常量，是 `@deepseek-ai/dsh-permission-presets` 的限制（§4.1），本仓库不能用第二条读路径绕过。

`goals.get` 不做远端同步覆盖，恢复只走新建影子、重新 seed 与重新重放（§1.2）。唯一直接读远端的会话事实是宿主进程内、重放里不存在的 `activation`。

## 8. 相关页

- [镜像会话](sessions.md) —— 本地会话怎么诞生、门面 Agent、四种入口、归档、重命名与 fork；
- [上行事件与压缩](session-events.md) —— 主事件流、按可见性订阅的 assistant token 流与轮询、游标推进、洞的处置、内存序号映射与压缩卡片；
- [分布式日志投影协议](replay-protocol.md) —— 三方状态、不变量、`ReplayEngine` 决策、引用白名单与压缩事务；
- [会话适配器](session-adapters.md) —— 命名空间分类：转发、拒绝、留本地；
- [远端工作区](workspaces.md) —— 锚点、同步 pass、工作区状态、移除与恢复；
