# 影子镜像重放：分布式日志投影协议

这页写给要修改镜像会话读取路径的人：它回答“为什么重放远不是把远端事件逐条 append，以及这些特殊处理背后的统一原则是什么”。具体的事件字段表、空洞状态和测试入口见 [上行事件与压缩](session-events.md)；本地状态该不该留、冲突怎么判见 [本地状态的所有权](local-state-ownership.md)。

## 为什么不能直接回放日志

一个镜像会话同时存在三份状态：

- **远端日志**是权威事实，序号连续，但可能被截断、压缩、重启或由新版本 DSH 写出。
- **本地 DSH Session** 是只能追加的投影。它会被丢弃远端注入上下文、写入本地问题锚点、缺口记录和合成的压缩结束事件，因此本地序号与远端序号不相等。远端标题（`session/title`、`session/title-llm-request`）原样重放，本地没有 pin 或兜底标题写点。
- **`mirrors.json` 只保存工作区绑定与测试可见性**（`version`、`workspaces`、`testHidden`）；会话的 `lastSeq`、序号映射与已验证窗口只活在内存的已挂载运行时里。影子被删除或进程崩溃后，本地投影与内存表一起消失，下一次启动从远端快照重新 seed 一个新本地 id 的影子和一张新表，不存在需要对齐的磁盘进度。

所以重放的核心不是“抄事件”，而是维持一个不变量：**本地效果、记录水位、内存表格最终收敛到同一份可解释的历史，且任何异常都留下可观察证据。**

## 原理：安全优先，洞必须可见

这套协议做了几个明确的取舍：

1. **不重复优先于补齐。** DSH 的 goal 等投影是严格折叠，重复一条已经读过的历史可能永久锁死状态；因此记录落后时，`#transcriptBeyondRecord` 会把水位向前移并记一个 `record-behind` 洞，而不是再追加一遍。
2. **不覆盖用户已经读过的历史。** 远端游标回退且快照尾部也落后时，`#detectDivergence` 停止跟随并写 `diverged`，不自动替换投影。
3. **丢事件必须可见。** 事件被投影拒绝或快照跳号时，本机写 `plugin:dsh-waypoint/log-gap` 记录；设计上过滤的注入上下文才安静地记 debug。
4. **未知事件不阻断。** `eventRole` 对未分类类型按 `bookkeeping` 处理，老版本镜像遇到新版本 DSH 的新事件不会直接卡死。
5. **本地写入必须有可识别身份。** 任何本机主动追加到会话日志的事件类型都登记在 `LOCAL_WRITE_REGISTRY`（`packages/local-plugin/src/mirror/replay/local-writes.ts`），并说明它是否可能和远端同类型、崩溃后靠什么恢复。

## 决策与副作用分开

重放代码分成两层：

- **纯状态机层**：`ReplayState`（`mirror/replay/state.ts`）持有映射表、已验证窗口、backfilled 区间、跳过集、待翻译 assistant end 和压缩台账；`ReplayEngine`（`mirror/replay/engine.ts`）回答 `duplicate` / `past-gap` / `next`、映射记录、推进、跳过、采纳快照位置等决定。它不 import DSH Session、Cordis、文件系统或网络。
- **副作用编排层**：`RemoteMirrorService` 保留 `ProjectionLock`、poll/SSE 调度、附件与 workspace-changes 预取、DSH `Session.append`、记录文件保存、通知和生命周期。它执行状态机得出的决定，再把真实结果（实际本地 seq、追加失败、抓取结果）交回状态机。

这条边界让异常决策可以脱离 Cordis 单测，也避免两套 arrival path（快照轮询和实时流）各自实现一遍判断。

## 事件到达后的判定

一个远端事件经过的步骤是：

1. 在投影锁内重读位置，`ReplayEngine.incoming()` 判断重复、缺口或下一条。
2. 按 `eventRole`、`isInjectedContext`、`unrepresentableRemoteEvent`、`unplaceableCheckpoint` 和压缩 ledger 决定追加、跳过还是请求补全。
3. `replay-references.ts` 把 payload 内审计过的同日志引用翻译成本地序号；`remapRemoteEvent`/`toSeedEvent` 都走这层。
4. 需要外部数据的卡片先在 append 前预取附件和 change summary，因为客户端渲染是同步的。
5. DSH `append` 返回真实本地序号，`ReplayEngine.recordProjected()` 写映射和 `workspace/changes` turn 索引；若同步本地写入（例如本地提问锚点或合成的压缩结束）也追加了事件，不会让远端事件映射到别人的序号。标题重放只在 `appendRemoteEvent` 经 `withRemoteTitleReplay` 的一次专用授权内追加，不产生第二条本地标题。
6. 成功后 `advance()` 推进水位并延长已验证窗口；失败则 `skip()` 记住该 seq 并记录洞，后续引用它的事件会降级而不是指向错误事件。

## 压缩事务为什么要有显式状态机

DSH 要求成功的压缩有 start、summary、end；而镜像可能因为窗口截断无法找回 summary 的 shadow 历史。这个决定横跨多条事件，因此由 `CompactionLedger`（`mirror/replay/compaction.ts`）显式管理：

- `compaction/start` 打开一条 active 事务，记录 `compactionId`、`sourceCommandId`、`turn`。
- `compaction/summary`、`compaction/prune`、checkpoint 在落盘前触发缺失 span 的补全；补全失败、预算不足或分页不连续时不会写入半张卡。
- summary 完全无法表示时，用固定 `error` 文本的合成 `compaction/end` 关闭已打开的 start，并把该 id 加进 `suppressed`；同 id 的 checkpoint 和远端 end 随后跳过。
- 挂载时 `CompactionLedger.fromLocalEvents()` 用同一套 reducer 扫描本地日志，恢复打开的 start 和合成 end 留下的 suppressed id，所以崩溃或重挂载不需要额外的持久化字段。
- 合成 `compaction/end` 被登记在 `MIRROR_WRITES_TOO`：即使追加后、水位保存前崩溃，`#transcriptBeyondRecord` 也不会把它误判成远端内容。

## DSH 版本的变化如何暴露

DSH 只审计明确列出的字段是当前日志引用；turn 数、token 数、工具参数中的数字不能被通用地重写。`replay-references.ts` 的 handler 表是唯一白名单，`replay-references-contract.test.ts` 用锁定版本 DSH 自己的 `remapV3References` 作 oracle，并检查上游审计 switch 中每种事件类型都有本机 handler。未来 DSH 新增引用字段或校验时，契约测试会先失败，而不是等用户打开会话时报 `SessionFormatError`；生成日志还会再过一遍真实 `restoreReleasedV4Artifact`。

## 新增本地状态或事件的检查表

- 这个状态是工作区级本地配置、可从远端快照重建的会话投影，还是纯会话级临时态？只有工作区绑定与测试可见性进 `mirrors.json`；会话记录、`lastSeq`、序号映射与重放表只在内存，随影子重建从远端快照重新推导（`MirrorRecord` 不是持久文档的一部分）；可重建的折叠放账本/reducer，临时态不能参与恢复判断。
- 本机是否会 append 这个事件类型？若是，登记到 `LOCAL_WRITE_REGISTRY`，说明恢复依据和与远端重叠的代价，并让 `MIRROR_LOCAL_APPENDS` 从注册表派生。
- 它是否携带同日志序号？若是，更新 `replay-references.ts` 的 handler 表与契约用例，不用启发式扫描全部数字。
- 它是否影响压缩生命周期？若是，通过 `CompactionLedger` 或同一个事件 reducer 表达，不在 service 里新增平行的 `active/suppressed` 字段。
- 本地效果与内存水位之间崩溃或重建会怎样？补一个故障注入用例，证明同一进程内的重放/重挂载不会重复、遗漏或把本机写入当远端内容；跨进程重启的正确性由重新 seed 新影子保证（不恢复旧本地身份或重放表）。

## 相关页

[architecture.md](architecture.md) · [sessions.md](sessions.md) · [session-events.md](session-events.md) · [local-state-ownership.md](local-state-ownership.md) · [workspaces.md](workspaces.md)
