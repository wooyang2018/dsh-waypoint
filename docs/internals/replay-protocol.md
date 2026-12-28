# 影子镜像重放：分布式日志投影协议

这页写给要修改镜像会话读取路径、设计恢复机制或评审重放改动的人。它回答：远端日志怎样成为本地 DSH Session 的一份投影，哪些不变量不能破坏，重放决策与副作用在哪里分开，以及哪些改动要登记本地写入、引用白名单和压缩台账。读路径的通道、游标与洞的五种状态在 [上行事件与压缩](session-events.md)；镜像状态的所有权与新增状态判据在 [本地状态的所有权](local-state-ownership.md)；会话的出生、归档、重命名与 fork 在 [sessions.md](sessions.md)。

## 为什么不能直接回放日志

一个镜像会话同时存在三方状态：

- **远端日志是唯一事实。** 它由拥有会话的远端 DSH 进程提交，序号连续，但可能被截断、压缩、重启换号，或由更新版本的 DSH 写出。
- **本地 DSH Session 是本地投影。** 它只能追加，却与远端使用不同的编号：投影会过滤远端注入上下文、改写本地锚点、记录空洞，并在必要时合成一条压缩结束事件。同一条远端事件也可能落在同一个本地序号上，或没有对应节点。
- **本地没有第三份可恢复的进度。** `mirrors.json`（`MIRROR_VERSION=3`）只保存工作区绑定与测试可见性；会话记录、`lastSeq`、序号映射和已验证窗口只活在当前挂载运行时的内存里。影子被删除或进程退出后，下一次同步从远端快照重新 seed 新本地 id 的影子和新表，不恢复旧投影，也没有需要对齐的磁盘游标。

重放的核心不是把事件复制过来，而是维持一个不变量：**本地最终呈现的是远端已提交日志的一份可解释投影，而没能呈现的部分必须有可观察的记录。**

## 原理：安全优先，洞必须可见

这套协议接受以下取舍：

1. **不重复优先于补齐。** 追加是唯一不能撤回的操作，而且 DSH 的 goal 等投影会锁存第一条错误。记录落后于已经呈现的本地内容时，`#transcriptBeyondRecord` 把水位抬到快照游标并记 `record-behind`，不把已有内容再追加一次。
2. **不覆盖用户已经读过的历史。** 远端游标落后，并且快照尾部也在当前镜像位置之后回退时，`#detectDivergence` 停止跟随并写 `diverged`，不把本地投影换成另一段历史。
3. **缺失必须可见。** 本地投影拒绝一条事件时记录 `event-skipped`，快照跳过一段时记录 `gap`。按设计被过滤的注入上下文不写洞；本机主动追加的另几类事件则必须登记身份，见下文。
4. **未知类型继续重放。** `eventRole` 对没有分类的事件返回 `bookkeeping`，并按远端事件追加，不把它们当成表面节点，也不当成镜像自己写的。
5. **本地写入只是一份封闭清单。** `LOCAL_WRITE_REGISTRY`（`packages/local-plugin/src/mirror/replay/local-writes.ts`）登记本机可以追加的每一种事件类型，并注明写者、恢复方式、是否与远端同类型重叠以及理由。`MIRROR_WRITES_TOO` 从其中 `overlapRemote` 的条目派生，名字只写在这一处。

## 决策与副作用分开

重放代码分两层：

- **纯状态机层。** `ReplayState`（`packages/local-plugin/src/mirror/replay/state.ts`）持有挂载记录 `MirrorRecord` 与本次挂载的映射表 `remoteToLocalSeq`、已验证窗口 `replayWindow`、补取证明 `backfilledSpans`、跳过集 `skippedRemoteSeqs`、变更卡轮次索引 `changesTurns`、待翻译的 assistant 结束帧 `pendingAssistantEnds` 和压缩台账 `compaction`。它不引用 DSH Session、Cordis、文件系统或网络。
- **纯决策。** `ReplayEngine`（`packages/local-plugin/src/mirror/replay/engine.ts`）用 `incoming(remoteSeq)` 回答 `next`、`duplicate` 或 `past-gap`；`recordProjected` 写入实际落点与 `workspace/changes` 的轮次映射；`advance` 与 `skip` 延长连续窗口、移位置并记水位；`adoptSnapshot` 按快照重对齐；`restoreCompaction` 从本地事件重建台账。它对取消、发射通知、定时器或 append 一无所知。
- **副作用编排层。** `RemoteMirrorService`（`packages/local-plugin/src/mirror/service.ts`）保留 `ProjectionLock`（每个本地会话一把，见 `packages/local-plugin/src/mirror/projection-lock.ts`）、轮询与 SSE 调度、变更摘要和附件预取、DSH `Session.append`、记录文件写入、通知和生命周期。它执行状态机的决定，再把实际结果交回状态机：真正的本地序号、是否追加了节点、附件取数是否成功，以及已经回放到哪一条。

两套到达路径（快照轮询和 SSE）共用同一个决策入口与推进出口，不各自保存判断。`#projectEvent` 的整个“决定 → 取数 → 追加 → 记账”段由 `ProjectionLock` 串行，因为取摘要和字节的 await 期间另一条路径可能已经消费同一个序号。锁的粒度、每个镜像一把和异常释放见 [session-events.md](session-events.md#两条到达路径由一把锁串行)。

## 事件到达后的判定

一条远端事件走完的步骤：

1. 在投影锁内用 `ReplayEngine.incoming` 重读位置。小于当前位置是 `duplicate`，跳过且不报错；大于当前位置是 `past-gap`，不回滚、不原地重试，由调用方记录洞并采用快照编号。
2. 检查压缩台账：已抑制事务 id 的事件直接跳过。需要补取区间时，在追加前调用 `#backfillCompactionSpan`，详见下文。
3. 用 `eventRole` 判角色。`remote-surface` 带着 `surfaceOp` 追加为表面节点；`bookkeeping` 作为非表面事件追加；`local-only`（`request/header` 与本插件 `plugin:dsh-waypoint/` 记录）不进入 seed 或补取集合，`request/header` 由本地锚点替代。远端自己的 `plugin:` 记录归 `bookkeeping`，并用带 `ignorable: true` 的写者提交为 DSH 认识的插件记录。
4. 对 `user/message` 先判来源和结构。`isInjectedContext` 只丢注入来源与 `instructions` / `catalog` / `snapshot` 这类常驻上下文，其余保留，包括未知来源与自动轮次。压缩检查点单独处理，不被当注入上下文丢弃。
5. `remapRemoteEvent`（`packages/local-plugin/src/mirror/events.ts`）翻译事件信封的 `sourceEventSeqs`，并经 `replay-references.ts` 翻译 payload 内同日志引用；`surfaceOp` 用本地交集 `localSpan` 重写。无法表示的摘要或裁剪按压缩台账处理。
6. 需要外部数据的卡片在 append 前预取附件与变更摘要，因为客户端对它们的读取是同步的，而附件缓存不重试 miss。
7. `appendRemoteEvent` 追加事件。它先用 `source.rpcId` 把一个刚发出的提示标为已回声，然后调用 DSH 的 append 或记录写者。之后 `ReplayEngine.recordProjected` 写入真实本地序号，并让等待该远端序号的 assistant 结束帧补发，改用本地编号；本地闭环事件可能让实际落点与位置增量不同，所以记的是 append 实际给出的本地序号。
8. 成功则 `advance`：延长连续已验证窗口、`lastSeq` 与 `localSeqAtLastSeq`。投影抛错时先由 `#noteSkipped` 写 `event-skipped` 日志记录，再 `skip`：把 seq 记入 `skippedRemoteSeqs`、删除该 seq 的待发结束帧、同样推进位置和窗口。压缩相关的跳过（补取失败、摘要不可表示、同 id 已抑制）只走 `skip` 与对应警告，不写 `log-gap`。后续引用一个被跳过 seq 的事件不会拿到可用的本地编号；摘要裁剪或降级会标出 `mirrorDegraded`（`replace-unmapped` 或 `event-skipped`）。

推进前的取数失败同样走 `skip`，并写 `event-skipped` 洞记录；该记录的写入失败只降级为警告。按设计过滤、没有追加节点的事件走 `#noteProjection`：列出的来源或按常驻上下文结构过滤的消息记 debug，未列出来源却声明常驻 `form` 而被丢掉的消息每个运行时警告一次，其他没有增长的事件警告。

## 本地写入的身份

本地日志里可能由本机追加的类型只有 `LOCAL_WRITE_REGISTRY`（`packages/local-plugin/src/mirror/replay/local-writes.ts`）登记的四种，每一种都带写者、恢复依据、是否与远端重叠和理由：

- **`request/header`**：镜像自己的锚点，只声明 `ask_user_question`，不表达远端工具表；它与远端同名，所以标为重叠，写入与恢复按类型容忍（远端 header 在重放时被丢弃）。
- **`compaction/end`**：无法表示的远端摘要不追加，而用带固定错误文本 `SYNTHETIC_COMPACTION_END_ERROR` 的合成 `compaction/end` 关闭已打开的事务；恢复靠日志标记而不是类型猜测，它同样与远端重叠，因为崩溃可能发生在合成追加与记水位之间。
- **`plugin:dsh-waypoint/log-gap` 与 `plugin:dsh-waypoint/routing-miss`**：本插件命名空间下的诊断插件记录，`overlapRemote` 为 false，只由本机写、按插件记录恢复。

标题类型 `session/title` 与 `session/title-llm-request` **不在** `LOCAL_WRITE_REGISTRY`、`MIRROR_WRITES_TOO` 或 `MIRROR_LOCAL_APPENDS` 中，本地没有写点。远端的这两类事件只由 `appendRemoteEvent` 经 `withRemoteTitleReplay`（`packages/local-plugin/src/mirror/title-write-guard.ts`）的私有一次性授权追加，并保留原 `source`；授权凭 Session 对象本身发放、在回调的 `finally` 中撤销。`installTitleWriteGuard` 包装镜像 Session 的两种 `append` 形式，拒绝授权之外的本地标题写入；`installRemoteTitleServiceGuard`（`packages/local-plugin/src/remote/title-service-guard.ts`）在本机 `sessionTitle` 服务的 rename、自动回调和 fallback 上对镜像早退，避免它们产生无意义的本地追加或辅助请求。因此水位线以上出现标题事件是远端重放内容的证据，而不是本机噪声。

`MIRROR_LOCAL_APPENDS`（`packages/local-plugin/src/mirror/events.ts`）是 `MIRROR_WRITES_TOO` 与角色为 `local-only` 的已知类型的并集；`isMirrorLocalAppend(type)` 在其上再认本插件自己的 `plugin:dsh-waypoint/` 命名空间，其他 owner 的 `plugin:` 记录是远端事实。它告诉 `#transcriptBeyondRecord` 哪些内容可能是本机追加的；远端 `plugin:` 记录与只由远端产生的 `user/message`、`turn/end`、`model/selection` 都不在内，因此不会被误当本地内容抬水位。

## 压缩事务为什么要有显式状态机

DSH 要求成功的压缩按 `start`、`summary`、`end` 闭合，而镜像可能因窗口截断或引用不可表示而拿不到可放置的摘要。决定跨多条事件，由 `CompactionLedger`（`packages/local-plugin/src/mirror/replay/compaction.ts`）显式管理：

- 可放置的 `compaction/start` 打开一个 `active` 事务，记录 `compactionId`、可选的 `sourceCommandId` 和 `turn`；`compaction/end` 清除同一个 id 的 `active`。括号本身不产生对话节点，客户端轨迹与统计折叠需要它们；镜像自己不执行压缩，自动压缩走远端循环，`/compact` 是转发命令。一个可观察代价：desktop profile 的 `product-analytics` 会为重放的 `start` 再记一次 `context_compression`，属于本地埋点冗余，不是投影状态错误。
- `compaction/summary` 或 `compaction/prune` 的 `shadowedSeqs` 有尚未映射的序号，或者压缩检查点的替换区间在表里未解析、不在已验证窗口内时，先在 append 前补取缺失区间。
- 补取整段成功后，已取事件按顺序追加；每条落点先更新映射表。`recordProjected` 在追加后记账，`#markPlaced` 留下本地水位，整段的已证明范围记进 `backfilledSpans`，相邻或相接的范围会合并。若中途一条 append 失败，已经落地的连续前缀保留并记账，只把失败 seq 之前的部分记成已证明区间；检查点本身被当跳过，不放在残缺区间上。
- 摘要完全无法表示时，`#suppressCompaction` 用固定错误文本的合成 `compaction/end` 关闭仍打开的 `start`，同时把该 id 记进 `suppressed`；同 id 的检查点与后续远端事件随后被跳过，不产生半张卡。没有 `start` 可关时，只抑制检查点与同 id 后续事件，不追加结束。
- `CompactionLedger.fromLocalEvents()` 用同一个 `observe` reducer 扫描挂载时的本地日志，从合成 `end` 的固定标记恢复 `suppressed` id，也保留仍打开的 `start`。挂载恢复不需要持久化压缩状态字段；它是同一份内存日志的折叠。

补取页面必须是连续的：缺失、非连续、超过预算、包含故意跳过的 seq 或抓取失败都不写入任何事件。`session.event-page` 是支持线的必需能力；连接中的 agent 不具备它时，历史读取用 `outdatedAgent` 明确拒绝。逐段预算和实证见 [session-events.md](session-events.md#seed-与流式的差别)。

## DSH 版本的变化如何暴露

DSH 只把明确审计的字段当作同一日志内的序号引用；回合编号、token 数与工具参数里的普通数字不能被通用改写。`replay-references.ts` 的 `DATA_REFERENCE_HANDLERS` 是 payload 审计字段的唯一白名单，覆盖标题 `messageSeqs`、压缩 `shadowedRange`/`shadowedSeqs`、`image/offload.targets[].seq`、`command/done.sourceEventSeq`，以及 `developer/message` 的远端 header 引用剥离。信封层的 `surfaceOp` 与 `sourceEventSeqs` 由 `remapRemoteEvent` 处理，和这张表合起来构成当前重放契约。

测试 `replay-references-contract.test.ts` 对锁定 DSH 的 `remapV3References` 逐类型比较 payload、`surfaceOp` 与 `sourceEventSeqs`，并检查上游审计 switch 的每个事件类型在本机都有 handler。测试辅助 `assertValidV4LocalLog`（`packages/local-plugin/test/support/v4-validator.ts`）把重放或 seed 后的日志再交给真实 `restoreReleasedV4Artifact` 校验；`mirror-embedded-references.test.ts` 在两类路径上调用它。升级 DSH 时先让契约失败，而不是等用户打开会话才遇到 `SessionFormatError`。

## 新增本地状态或事件的检查表

下列问题中任何一个的“不”分支都意味着这次改动不应合入：

- **它属于哪一层？** 可跨重启的本地配置属于 `mirrors.json` 的工作区绑定或测试可见性；会话记录、位置、序号映射、已验证窗口和临时态只在挂载运行时的内存里。跨进程不靠恢复旧表，而靠新影子从远端快照重新推导；不要增加会话持久字段或会话边车。可重建的折叠放台账或 reducer，临时态不能参与恢复判断。
- **它会不会往本地日志追加事件？** 若会，登记到 `LOCAL_WRITE_REGISTRY`，说明恢复依据和与远端重叠的代价；从注册表派生名单，不另写副本。
- **它是否携带同一日志的序号引用？** 若是，更新 `replay-references.ts` 的 handler 表与契约用例；不扫描所有数字，不根据形状猜测引用。
- **它是否影响压缩生命周期？** 若是，通过 `CompactionLedger` 或同一个事件 reducer 表达，不在 service 里另开平行的 `active` / `suppressed` 集合。
- **本地效果与内存水位在崩溃或重挂载时怎样？** 同一进程里重放、快照与实时流竞态、重挂载不能重复、遗漏或把本机写入当远端内容；故障注入用例要能证明补取中断、追加失败与跳过之后位置正确。跨进程重启的正确性由新影子重新 seed 证明，不恢复旧本地身份或旧表。
- **重建后它该是什么？** 如果它需要活过重启，它就不是会话投影的一部分。放到日志之外的本地记录或本机设计态，并回答代价；如果它是远端事实，就不要保留本地副本。

## 相关页

[architecture.md](architecture.md) · [sessions.md](sessions.md) · [session-events.md](session-events.md) · [local-state-ownership.md](local-state-ownership.md) · [workspaces.md](workspaces.md)
