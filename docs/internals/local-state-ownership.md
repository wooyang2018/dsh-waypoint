# 本地状态的所有权：影子会话自留了什么，以及它怎么和远端冲突

这页写给要给镜像会话**新增任何本地状态**、或者正在解释「这个值为什么和远端不一样」的人。它先盘点影子会话在本机到底留了多少东西——日志里的、磁盘上的、内存里的、以及有意只属于本机的——再按「谁当权威」把冲突来源归成六类，最后是新增状态时的判据和几条可选方向。

一句话结论：**影子会话不是一个副本，而是一份投影加一批本地事实，混在同一个存储里**。投影要求「可重建且与远端一致」，本地事实要求「重建不丢」，两者对同一个容器提出了相反的要求。本页大多数冲突都是这句话的推论。

代码位置按符号命名，不写行号——行号在下次重构就会变成另一段代码。

## 1. 判据：答案的主人是谁

在看具体字段之前，先固定一条判据，它是 [session-adapters.md](session-adapters.md) 已经写下、但没有推到状态层面的那条：

> **写一个事实的那台机器，就是它的主人。**

三种情况因此只有三种正确姿势：

| 事实的主人是 | 正确做法 | 错误做法的症状 |
|---|---|---|
| 远端进程（会话日志、goal、Team、job 名册） | 转发，或拒绝并说明 | 本地写一份「暂时正确」的副本，重建后消失 |
| 本地用户（置顶、工具开关、本地归档集合） | 只写本地，并明确不参与对账 | 把偏好当成事实去覆盖远端 |
| 重放即可得到（todos、plan、model、sandbox 模式） | 本地读，不写 | 出现第二个写者，两份值开始漂移 |

问题出在第四类：**看起来能从重放得到、其实是本地独有**的事实——队列、乐观消息、合成的 `turn/end`、标题 pin、插件记录。它们必须和投影住在同一个日志里，而那个日志按设计会被丢弃重建。

## 2. 状态放在四个地方

影子会话的状态分布在四层，寿命和权威性各不相同：

| 层 | 寿命 | 谁能重建 | 重建后是否等价 |
|---|---|---|---|
| 本地 Session 日志 | 进程内（内存，无持久句柄） | 本地不重建，由远端快照重新 seed | **否**：只剩「远端事件 + 一部分本地事件」 |
| `$DSH_HOME/waypoint/*.json` | 跨进程 | 由插件自己写 | 是，但可能落后于运行期 |
| 运行时表 | 进程内 | 不重建 | 否，全部归零 |
| 纯本地设计态 | 跨进程或按需 | 不需要 | 是（本就不该与远端一致） |

「本地无持久句柄」这一条是结构性的：`#createSeeded` 用 `sessions.create` 建会话，而只有 `dsh-agent-loop` 会打开持久化句柄，所以 DSH 自己的 `agents.resume()` 对镜像永远失败（`SessionPersistenceNotFoundError`）。这也是为什么插件必须是注册进 `ctx.agents` 的门面：[sessions.md](sessions.md) §8 的归档/恢复一整节都建立在这一点上。

### 2.1 本地 Session 日志

日志里同时住着两类事件，它们的差别是后面所有冲突的根：

| 事件 | 写入者 | 远端有对应物吗 | 重建后 |
|---|---|---|---|
| 远端已提交事件（`remote-surface` 与 `bookkeeping`） | 重放 | 有 | 窗口内的保留 |
| `agent/inbox/spliced`（队列行） | `createMirrorInbox` | **没有** | **丢失** |
| `model/selection` | `RemoteMirrorAgent.model.select`、`LazyRemoteMirrorAgent.model.select`、`setSelection`、`#promoteNativeDraft` | 有（先本地写，再转发） | 由远端重放恢复 |
| 乐观 `user/message` | `#sendPrompt` | 有，但 id 是本机铸的 | 由远端回声恢复（id 不同） |
| 合成 `turn/end` | `#closeTurnForCancel`、`#closeAbandonedTurn` | **没有** | 丢失；下次挂载再合成一次 |
| `session/title`（`source.kind: 'user'`） | `#pinMirroredTitle`、`#pinSeededTitle` 经 `SessionTitleService.rename` | **没有**（远端那次重命名从未发生） | 丢失，然后被重新 pin |
| `request/header`（只含 `ask_user_question` 的锚点） | `localQuestionHeader`（seed 时） | 远端有它自己的，被刻意丢弃 | 每次重建由本地重新造 |
| `plugin:dsh-waypoint/log-gap` | `#appendPlaceholder` | **没有** | 丢失 |
| `plugin:dsh-waypoint/routing-miss` | `WorkspaceAttribution` | **没有** | 丢失 |
| `plugin:*`（远端插件自己写的记录，如 `plugin:worktree/created`） | 远端 | 有 | **两条路都读不回来**（见下） |

最后一行值得单独一段，因为它的两个失败机制不同、症状却一样。

`eventRole` 把 `plugin:` 前缀整体判为 `local-only`，于是 seed 过滤器（`#buildSeedWindow` 里那条 `eventRole(event.type) !== 'local-only'`）把远端插件记录全部丢掉——**重建路径直接丢**。

实时路径看似保住了：`#appendEvent` 只按 `isMirrorNoise` 与 `spanInsideWindow` 过滤，两者对插件记录都返回 false，`appendRemoteEvent` 于是走 `session.append(type, data)`。但这一步**不是** `appendPluginRecord`：`Session.append` 产出的信封没有 `ignorable: true`，而 DSH 的 `pluginRecordOf` 明确要求 `event.ignorable === true` 才承认一条记录是插件记录（`dsh-session` 的 `#appendRecord` 是唯一会写这个标记的地方）。实测结果：

```
append()            -> plugin:worktree/created | ignorable = (absent)
pluginRecordOf(...) -> undefined
appendPluginRecord  -> plugin:worktree/created | ignorable = true
pluginRecordOf(...) -> { type: 'plugin:worktree/created', … }
```

所以远端插件记录**既不活过重建，也在实时路径上折不进任何投影**。用户看到的是 `worktree` 投影永远为空——命令实际在远端跑过、checkout 也建出来了，但「这个会话创建过哪些 worktree」在本机永远是空的，而且不报错。这不是「缓存过期」，是**这条重放路径对这类事件从来没有正确过一次**。

同一条推论也解释了为什么本插件自己的记录必须用 `appendPluginRecord`：`log-gap` 与 `routing-miss` 都走它，所以它们至少在同一次挂载内可读；只是同样不活过重建。

### 2.2 磁盘记录

| 文件 | 内容 | 谁读它 | 冲突面 |
|---|---|---|---|
| `mirrors.json` | `MirrorState`：`sessions`（`MirrorRecord`）、`workspaces`（`WorkspaceRecord`）、`testHidden` | 挂载、同步 pass、路径归属 | `lastSeq` 是重放地板；`remoteArchived` 是远端归档集合的缓存 |
| `mirror-windows.json` | `MirrorRecord.replayWindow` 的边车（最多 `MIRROR_REPLAY_WINDOW` 对） | `#restoredMapping` | 只影响 fork 边界与压缩区间；逐对校验，落后只缩小范围 |
| `hosts.json` | 主机登记与凭据 | 连接层 | 纯本地 |
| `preferences.json` | Agent 工具开关 | 每个模型步 | 纯本地 |
| `test-visibility.json` | 测试可见性 | 同步 pass | 纯本地，但会让镜像消失 |

`MirrorRecord` 的每个字段都值得单独记住，因为它们各是一个「本机对远端的断言」：

- `hostId` / `remoteSessionId` / `localSessionId` / `anchor` —— 身份与落点；
- `lastSeq` —— **唯一的持久进度声明**，且它和远端日志长度之间没有对账；
- `localSeqAtLastSeq` —— 用来判断「记录落后于日志」还是「远端日志倒退」，没有它，一次失败的写盘会被读成发散；
- `remoteArchived` —— 远端归档集合的**缓存**；
- `replayWindow` —— 远端 seq → 本地 seq 的连续尾部；
- `updatedAt`。

### 2.3 运行时表

`MirrorRuntime` 里 30 多个字段全部只活在进程内，丢失即等价于「这个镜像重来一次」。按冲突风险排序：

| 表 | 作用 | 丢失/错位的后果 |
|---|---|---|
| `remoteToLocalSeq` + `replayWindow` | 序号对齐 | fork 切错轮次、压缩卡放错位置 |
| `pendingUsers` | 乐观气泡与远端回声配对（按 text / signature / shape） | 配不上则一条消息两个气泡；配错则覆盖别人的消息 |
| `skippedRemoteSeqs` | 刻意没投影的远端 seq | `sourceEventSeqs` 指向不存在的节点 |
| `closedTurns` | 本地已闭合的轮次 | 远端 `turn/end` 把同一轮关两次 |
| `approvalCalls`、`remoteAnswered`、`expiredQuestions` | 审批与提问卡片的 id 关联与去重 | 已答的卡片重开，或重复作答被远端拒绝 |
| `durableAssistantSteps`、`pendingAssistantEnds`、`assistantAttempt` | 流式输出的去重与收尾 | 同一段输出出现两次，或结束帧指向本地不存在的 seq |
| `changesTurns` | 本地 seq → 变更卡轮次 | 变更卡空 |
| `rejectedSelections` | 远端拒绝过的模型（仅显示用） | 选择器又给出不可用模型 |
| `diverged` | 远端 seq 倒退 | 终态，只有重挂载能清 |
| `persistDegraded`、`pollFailures`、`notFoundStreak` | 失败分级 | 影响是否停止跟随，不影响事实 |

服务级另有一批表，它们的共同点是**只影响收敛过程**：`#runtimes`、`#registrations`、`#projectionLocks`、`#mirrorsInFlight`、`#pendingBlanks`、`#promotions`、`#retirements`、`#archivedNotices`、`#blankInFlight`、`#attachWarned`、`#polls`、`#internalWorkspaceDeletes`、`#localOnlyArchives`、`#localOnlyUnarchives`、`#syncQueued`、`#windowsDirty`、`#refuseRebuild`。

两个协作者的表也在这里：`ApprovalBridge` 的 `#pendingApprovals` / `#approvingApprovals` / `#approvalStreams`，`QuestionWaits` 的等待表，`ClientClaimState` 的 `#visibleSessions`（5 秒 TTL）、`#notices`（60 秒 TTL，上限 5 条）、`#openSessions`（60 秒，上限 8 条），以及 `WorkspaceAttribution` 的 `#mintedPaths`（上限 1024）、`#sessionHosts`、`#routingMisses`（上限 512）、`#lastResolved`（5 秒 TTL）。`#lastResolved` 这条特别值得警惕：它把「最近一次 sandbox policy 解析」当成「马上要跑的 Git 命令属于哪个会话」，5 秒之外一概不认。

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

`isMirrorNoise` 丢掉两类：远端事务簿记（`agent/inbox/spliced`、`compaction/start`、`compaction/end`），以及 **`source.kind` 既不是 `user` 也不是 `compact-checkpoint` 的 `user/message`**。

第二条的意图是「丢弃远端注入的上下文」（`agent-instructions`、`runtime-context`、`skill-catalog`、`time-context`），但实现是「非 user 即噪声」，于是把**不是注入、而是远端事实**的消息一起丢了：`goal` 轮次准入、`tool-goal` 完成通知，以及客户端本来有 trigger 卡片的 `agent-message`、`team-message`、`subagent-settled`、`webhook`、`schedule`、`tool-jobs`。

值得注意的是，**客户端的分类本来就有**：`dsh-client-ui-chat` 用 `KNOWN_FORMS`（`instructions` / `catalog` / `snapshot` / `notice` / `relay` / `recall`）和 `contextProducer(source)` 决定哪些消息折成上下文卡。换句话说，「该不该给人看」是呈现层的事，镜像在传输层替它做了决定。

### 3.3 改写与一次性

`toSeedEvent` 把替换降级成追加（唯一例外是窗口仍持有区间的压缩检查点），`request/header` 被换成本地锚点。seeding 本身不发出事件，所以所有依赖 `session/event` 监听器的级联都要事后补一次——`#pinSeededTitle` 就是为此存在的。

### 3.4 重建到底丢了什么

| 状态 | 重建后 | 后果 |
|---|---|---|
| 队列行（`agent/inbox/spliced`） | 消失 | 「还有三条没发」在进程重启后不见；同一进程内重挂载仍在 |
| 合成 `turn/end` | 消失 | 远端那个未闭合轮次会再被关一次（幂等，但语义上本地从未关过） |
| 标题 pin | 消失后重 pin | 日志里每次重建多一条「用户重命名」 |
| `plugin:dsh-waypoint/*` 记录 | 消失 | 空洞与归属告警的历史不再可查 |
| 远端 `plugin:*` 记录（如 `plugin:worktree/created`） | **seed 丢弃，实时路径缺 `ignorable`** | `worktree` 投影永远为空（见 §2.1） |
| goal 的 `roundsStarted` 推进事件 | 若被 §3.2 丢弃则消失 | 严格折叠在下一个 `goal/change` 上锁死 |
| `actionCards.queued` | 只按本地 splice 重算（`turn/start` 清 `calls`，`source.kind === 'action-cards'` 的消息清 `pendingStatus`） | `queued` 是纯本地计数，与远端真实排队无关；`calls` 在每轮开始时清空，所以「上一轮没拿到结果的提案」不会留下卡片 |
| 附件字节 | 只预热窗口内的 | 窗口外的图片保持空白卡片 |
| `request/header` | 由 `localQuestionHeader` 重造，只含 `ask_user_question` | `contextBreakdown.toolsTokens` 描述的是这个假头，不是远端的真实工具集 |

## 4. 冲突来源，归成六类

### 4.1 派生折叠吞了有损输入

`REPLAYED_PROJECTIONS` 把 `todos`、`permissions`、`plan`、`agentPreset`、`model` 列为「重放即正确，不要碰」，并有一个测试钉住「不给它们装适配器」。这个前提只在**重放无损**时成立，而 §3 表明重放是有损的。goal 不在那张表里（它是命名空间，逐操作转发），却踩在同一个前提上：它的 `goals.get` 走 `delegate`，理由是「`goal/change` 重放之后本地就是答案」。

各折叠对「输入不完整」的耐受度差别极大：

| 折叠 | 输入 | 不完整时 |
|---|---|---|
| `goal` | `goal/change` + `source.kind === 'goal'` 的 `user/message` | **严格且首错锁存**：`applyGoalProjection` 保留第一条错误后永久返回原状态 |
| `todos` | `todo/write`，`turn/start` 清空 | 宽容，最多少一张清单 |
| `permissions` | `permission/preset` + `sandbox/mode` + `approval/policy` | 宽容；但见下方关于 `agent/created` 的注 |
| `plan` | `plan/mode` | 宽容 |
| `turnOutline` | `turn/start` 之后第一条 `source.kind === 'user'` 的消息 | 预览空白，不报错 |
| `actionCards` | `tool/call` + `tool/result` + `agent/inbox/spliced` + `source.kind === 'action-cards'` 的消息 | `queued` 计数与 `pendingStatus` 偏移 |
| `worktree` | `plugin:worktree/created`（只认 `ignorable: true` 的记录） | 永远为空：重放路径不产生 `ignorable`，seed 路径把插件记录当 `local-only` 丢掉（见 §2.1） |

关于 `permissions` 还有一条容易漏的，而且它比「宽容」更严重：门面是用 `ctx.agents.enter(agent)` 注册的，而 `enter` **不**发出 `agent/created`（只有 `register` 会 `announce`）。因此 DSH 里所有「创建时 pin 一次」的逻辑（`permission-presets` 的 `pinInitialPermission`）不会在镜像上运行。好处是本地不会写伪造的 `permission/preset`；代价是**一旦窗口里没有 `permission/preset` 与 `approval/policy` 这两条事件，`derive` 会用 `this.ctx.shell.sandboxMode` 和 `this.ctx.approval.config.policy` 兜底——那是本机的部署默认，不是远端那个**。于是同一个镜像会话在两台客户端上可以显示不同的权限预设，而这既不是缓存过期也不是远端变化，是本地折叠在用一个属于本机的常量补了一个属于远端的空位。

### 4.2 同一事实双写

「先本地写、再转发」的路径不只一条，失败时的形状却都一样：本地看起来成功了，远端没动，重放回来还会把本地改回去。

| 事实 | 顺序 | 本地写点 |
|---|---|---|
| 模型选择 | 本地先 | `setSelection` → `installSelection` 再转发 |
| 沙箱模式 | 本地先 | 任意 `sandbox/mode` 追加都会经 `#onLocalSessionEvent` 转发 |
| 审批策略 | 转发，本地不写 | `installMirroredApprovalPolicy` 直接返回 `undefined` |
| 重命名 | **远端先**（刻意反向） | 远端成功后由重放的 `session/title` 更新本地 |
| 归档 / 取消归档 | 本地先，失败可被同步 pass 修复 | `remote/archive.ts` |
| 队列变更 | 只本地（远端队列不镜像） | `createMirrorInbox` |
| 标题 pin | 只本地 | `#pinMirroredTitle` |

两条反向顺序各自有明确理由，都写在对应适配器里：归档是 fail-open（隐藏一行、可修复），重命名没有修复路径（本地写了就永久分叉）。值得记住的是**「顺序」本身就是一条契约**：新增一条双写路径时，必须显式选一边先写，并写清另一边的失败如何被发现。

### 4.3 本地权威覆盖远端

三处本地会把「我这边的值」推给远端：

- **挂载时对齐沙箱模式**：`#mountRuntime` 里若 `#localSandboxMode` 与 `latestRemoteSandboxMode` 不同，就把本地值推给远端。理由是本地投影是用户刚设的那个；代价是**另一台客户端刚改过的远端设置会被这台机器悄悄改回去**。
- **插件自己的归档**：`#localOnlyArchives` 覆盖的归档不会到远端，于是本地归档集合严格包含远端归档集合，这是永久分叉，不是缓存。
- **测试可见性**：隐藏一个已镜像的工作区会归档本地行；远端毫不知情。

### 4.4 双表示

镜像里几乎每个概念都有两个拼写，转换点如果超过一个就会归错机器：

| 概念 | 本地拼写 | 远端拼写 | 唯一转换点 |
|---|---|---|---|
| 工作区 | 锚点（空目录） | `remoteRoot` | `remoteFileContext` |
| 会话 | `localSessionId` | `remoteSessionId` | `mirrorFor` / `key(hostId, remoteSessionId)` |
| 事件 | 本地 seq | 远端 seq | `remoteToLocalSeq` + `replayWindow` |
| 审批 id | 卡片用 tool call id | 审计用 `approval/asked` 的 id | `approvalCalls` |
| 提示 | 本机铸的消息 id | 远端回显的 id | `pendingUserIndex` |
| 路径 | 锚点内路径 | 远端绝对路径 | `classifyDirectory` |

`sandboxPolicy.resolve` 的那 5 秒窗口是一种**时间上的双表示**：它把「会话」映射成「主机」，只在紧邻的同步调用里有效。

### 4.5 本地身份伪造

三种本地事件在日志里「假装」成别的东西：

- 乐观 `user/message` 用本机铸的 id，于是 fork、分支、消息反馈这些按 id 引用节点的路径可能对不上远端；
- 标题 pin 写成 `source.kind: 'user'`，日志里与一次真实重命名不可区分；
- 合成 `turn/end` 用 `aborted` / `disposed`，与远端真实结束同形。

伪造本身有时是必要的（`titleService.rename` 是唯一会 pin 标题的入口）。要求是：**伪造的事件必须能在一个地方被识别出来**，否则重建时只能靠「类型分类」猜该不该保留——§3.2 的 bug 正是这个猜法的产物。

### 4.6 缓存过期而非错误

最后一类不会报错，只会给出偏旧或偏小的答案，多数是安全降级：`mirror-windows.json` 落后、`remoteArchived` 落后、`RemoteChangesCache`（上限 256）、`rejectedSelections`（随 runtime 消失）、`#mintedPaths`、`#routingMisses`、可见性与通知 TTL、`CATALOG_TTL_MS`。

它们的判据是「过期会不会缩小能力、会不会**扩大**能力」。缩小（少一个可选模型、少一张卡）可以接受；扩大（把远端能接受的操作误判成不能，或反过来）必须修。

## 5. 一个已实证的案例：goal 锁死

这条链值得完整走一遍，因为它同时用到 §3.2、§4.1 和 §4.3。

1. 远端追加 `goal/change` create（`roundsStarted: 0`）；
2. 远端追加第 1 轮的 `user/message`，`source` 是 `{ kind: 'goal', goalId, revision, round: 1 }`——**这是唯一能推进 `roundsStarted` 的事件**；
3. 远端追加 `goal/change` complete（`roundsStarted: 1`）。

镜像在第 2 步把它当噪声丢掉，于是本地折叠看到的是 `0 → 1` 的跳变，`applyGoalChange` 的 `validateSnapshotTransition` 抛错，`applyGoalProjection` 把这个错误锁进 `failure`。此后：

- 横幅停在最后一个合法值（`phase: active`），按钮语义由 `phase` + `activation` 决定，而 `activation` 只能由 `goals.get` 提供——它在 `failure` 非空时直接抛错，所以暂停按钮永远出不来；
- 横幅上的编辑/清除用本地投影的 revision 转发，远端已经是下一个 revision，于是 `GOAL_STALE_REVISION`；
- 由于首错锁存，这个会话之后**所有** `goal/change` 本地都不再折叠。

远端一切正常，本地永久失明。唯一的出路是重建镜像，而重建会再遇到同一条规则——除非窗口已经不含那条事件。

## 6. 新增状态时的判据

写到这里，判据可以具体化成五个问题。任何一条答不上来，就不要把状态放进来。

1. **它能不能由远端推导？** 能，就别存本地；不能，就必须承认它是本地事实并给它明确的寿命。
2. **重建之后它该是什么？** 如果答案是「和现在一样」，它需要一条持久化路径（`mirrors.json` 或它自己的边车），不能只活在内存日志里。
3. **谁会写它？** 两个写者就必须有一个明确的顺序和一个失败可见性方案（§4.2）。
4. **它有几个拼写？** 两个以上就必须指出唯一的转换点（§4.4）。
5. **它是缩小还是扩大能力？** 过期后放大能力的状态必须能自证新鲜（时间戳 + 校验），否则宁可拒绝。

配套的回归检查，按投入从低到高：

- 给 `mirror-event-roles` 的 exhaustiveness 测试补一条：**任何非 `user` 用途的 `user/message` 来源都必须在表里有显式分类**，不允许落进「非 user 即噪声」的兜底；
- 一条 replay fixture：`goal create → goal 轮次 user/message → goal complete`，断言本地折叠无 `failure`、`roundsStarted` 为 1、横幅跟到 complete；
- 一条 fixture：把 `plugin:worktree/created` 分别走实时路径与 seed 路径，断言两条路折出来的 `worktree` 投影相同——按现在的代码它们同样为空，所以这条测试同时也钉住了「远端插件记录读不回来」这个已知缺口，修好它时测试会要求一起改；
- 一条「重建两次结果相同」的性质测试：同一份远端日志跑两次 `#buildSeedWindow` + 折叠，投影必须逐字段相等。

## 7. 解决方向的三条路

取舍不同，可以并行，但必须先选一条作为主方向。

**A. 状态整体改为转发。**
让 `goals.get` 一类的读取对镜像走远端，横幅只显示远端真值；本地投影退化为历史用途。
彻底消除双权威，`activation` 这类「只存在于远端进程」的字段也顺带正确。代价是每次刷新一次往返，断连时横幅不可用（需要明确的空态）。

**B. 保留本地投影，改成「宽容折叠 + 显式降级」。**
严格折叠出错时不再永久锁存，而是把值标记为 stale 并提供一次「从主机重新同步」；读失败降级为空态而不是永久失明。
改动小、可恢复、离线可用。代价是多一个用户可见状态，且 stale 期间按钮语义要重新定义。

**C. 过滤规则改成「语义白名单」。**
`user/message` 只丢明确不携带会话语义的来源，注入上下文交给客户端隐藏（它本来就会）。
同时修掉 goal、trigger 卡片、turnOutline 三处，并让「DSH 新增一个 source kind」不再自动变成新 bug。代价是本地日志多出节点，需要复核 `#transcriptBeyondRecord` / `MIRROR_LOCAL_APPENDS` 的判定仍然成立。

配套的**结构性**改动，三条路都需要：

- **让本地事件可识别**：本地追加的事件要么用 `plugin:` 命名空间（像 `log-gap` / `routing-miss` 那样），要么在 `surface` 元数据里带一个标记。判定「这条重建时该不该留」不应该靠猜测类型语义。
- **给本地事实一条持久化路径**：队列、pin 这类必须活过重建的东西，需要和 `mirrors.json` 一起落盘，或者明确承认它们只活一次重挂载并在 UI 上说明。现在的文档两处说法互相矛盾（见 §8）。
- **把 `plugin:*` 的往返补齐**：远端插件记录要在实时路径上用 `appendPluginRecord` 重放（否则 `pluginRecordOf` 永不承认它），seed 路径则要停止把它们当 `local-only` 丢掉。两条都要修，只修一条会变成「有时能读到、重建后消失」，比现在更难解释。

## 8. 与本页相关的一处文档修正

[sessions.md](sessions.md) §5「收件箱与投影的关系」原文写「它活过重启」，同一页 §8 又写「镜像会话不带持久化日志」。两句不能同时为真：队列行是本地 `agent/inbox/spliced`，而镜像日志没有持久句柄，所以队列**活过一次重挂载，不活进程重启**。这页按代码行为记录，`sessions.md` 的那句已同步改写。

## 9. 相关页

- [镜像会话](sessions.md) —— 本地会话怎么诞生、门面 Agent、四种入口、归档/重命名/fork；
- [上行事件与压缩](session-events.md) —— 两条流加一个 poll、游标推进、空洞的五种状态、序号映射为什么落盘；
- [会话适配器](session-adapters.md) —— 命名空间分类：什么转发、什么拒绝、什么留本地；
- [远端工作区](workspaces.md) —— 锚点、同步 pass、三种状态、移除与恢复；
- [镜像路径的主机归属](mirror-host-resolution.md) —— 为什么一个远端路径不能反推主机；
- [踩坑记录与历史决策](../contributing/pitfalls.md) —— 已经修掉的相关坑，以及被否掉的替代方案。
