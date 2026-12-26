# 镜像 pending 读取合并进 snapshot

这页写给准备实施“把每轮 poll 的 pending 读取并入 snapshot”的维护者。它回答：协议怎样在不破坏旧客户端和旧 agent 的前提下合并两次读取、哪些刷新点保留、并发怎样受 `PollGate` 约束、旧响应怎样避免覆盖新状态，以及用什么可执行证据验收。机制背景见[镜像会话](../internals/sessions.md)与[上行事件与压缩](../internals/session-events.md)。

## 背景与目标

镜像会话的 pending 状态（`next-turn` / `next-step` 队列与尚未提交的 plan 选择）只存在于运行对话的远端进程中。当前本地镜像每完成一轮 snapshot 轮询，都会另外发起一次 `/sessions/:id/pending` 请求：

- poll 的 snapshot 在 `PollGatePool` 的车道内执行，但 pending 刷新是 fire-and-forget，不占车道，绕过了“每主机 2、每进程 4”的并发上限。
- 每轮 poll 实际发出两次 HTTP 请求；远端 `pendingState` 每次都通过 `#agentFor` / `resolveLiveAgent` 解析一次 Agent。
- `PendingQueueBridge.read` 每次通过 `hosts.list().find(...)` 线性扫描主机。
- 挂载、队列变更、冷会话结算和实时流 `turn/end` 也会触发 pending 刷新；其中冷会话结算与快照重放里的 `turn/end` 可能在同一次 poll 内制造额外读取。

目标是：

1. 支持新能力的主机每轮 poll 只用一次 HTTP 往返同时拿到 snapshot 与 pending，仍保持每轮 pending 的新鲜度。
2. 所有仍需要单独读取 pending 的路径都经过 `PollGate`，不再有绕过车道的请求。
3. pending 的每次读取都以发起顺序受保护，较早的 poll 响应不能覆盖较新的队列变更结果。
4. 主机查找按 `hostId` 达到 O(1)，不新增一份需要失效维护的缓存。

成功信号：在一台同时支持新能力的远端上，单次 poll 只观察到一次 `snapshot` 请求和零次独立 pending 读取；pending 仍能在没有新日志事件的空闲会话上反映远端队列变化；挂载、变更和实时 `turn/end` 的 pending 请求与 snapshot 共用同一组并发上限。

## 范围与非目标

**范围**

- `protocol`：`SessionSnapshot` 的可选 `pending` 字段、`SessionSnapshotOptions.includePending`、新能力 `session.snapshot-pending`、客户端查询参数拼装与响应校验。
- `remote-agent`：`snapshotSession` 在请求时合并读取 pending，保留 `GET /sessions/:id/pending` 的全部现有语义。
- `local-plugin`：轮询合并、旧 agent 顺序回退、显式刷新受门控、重复刷新消除、过期响应防护，以及 `PendingQueueBridge` 的 O(1) 主机查找。
- 对应测试与机制文档同步更新。

**非目标**

- 不新增 pending 推送流或 pending 变更事件。
- 不改变 `RemoteSessionPending` 的数据形状、队列编辑/删除/steer 的转发协议或 UI 行为。
- 不调整 `MAX_CONCURRENT_POLLS` / `MAX_CONCURRENT_POLLS_PER_HOST` 的数值，也不调整 `mirrorPollMs` 或退避策略。
- 不改变断连时回落到重放 `inbox` 投影的行为，也不改变草稿不读取远端 pending 的行为。
- 不为了合并请求而新增远端 Agent 缓存或改变 `resolveLiveAgent` 的解析规则；合并只消除额外的 HTTP 请求，不承诺消除每轮那次必需的 Agent 解析。
- 不要求同一次发布同时升级所有主机；新旧组合必须可用。

## 用户与场景

按价值排序：

1. **打开多个镜像会话的用户**：大量会话同时轮询时，每轮不再把隧道请求量翻倍；慢主机仍被每主机车道隔离。
2. **在远端 Web UI 修改队列或 plan 的用户**：空闲镜像在下一轮 poll 仍能看到变化，不依赖本地产生新日志事件；队列编辑后的本地刷新不会被在途旧 poll 覆盖。
3. **先升级本地插件、后升级远端 agent 的用户**：旧 agent 继续用原路由工作，只是仍多一次顺序请求；新本地不会因为缺少合并能力而失去 pending。
4. **评审与排障者**：能从能力、协议测试与服务测试明确看出哪条路径发几次请求、由哪把门约束。

## 需求与验收

以下每项都必须能由具体测试或检查复现。

| 编号 | 需求 | 可执行验收 |
|---|---|---|
| R1 | 支持 `session.snapshot-pending` 的主机，每轮 poll 只发一次 snapshot 请求 | 本地服务测试：fake host 记录 `snapshot` 与 `pendingState` 调用；一轮 poll 后 `snapshot` 次数为 1 且带 `includePending: true`，`pendingState` 次数为 0，响应中的 pending 已进入 runtime 与镜像 Agent 的 inbox。 |
| R2 | 默认 snapshot 保持不变 | 协议测试与远端真实服务 HTTP 测试：`GET /sessions/:id` 不带 `includePending` 时响应无 `pending` 字段；带 `?includePending=1` 时响应通过 `isSessionSnapshot` 且 `pending` 通过 `isRemoteSessionPending`。 |
| R3 | 空闲会话仍保持每轮 pending 新鲜度 | 本地服务测试：snapshot 事件不变，只修改 fake host 的 pending 后再次 poll，镜像 Agent 的队列立即反映新内容；plan 的 `pending` 也随合并响应出现。 |
| R4 | 新能力通过能力协商启用 | 协议/远端测试：新 agent 的 `hostInfo` 同时公布 `session.pending` 与 `session.snapshot-pending`；本地测试中从能力表移除 `session.snapshot-pending` 后走旧路径，而不是发送合并参数。 |
| R5 | 旧 agent 回退不绕过门 | 本地服务测试：主机缺少 `session.snapshot-pending` 但支持 `session.pending` 时，单轮 poll 顺序调用一次 snapshot 与一次 `pendingState`，两者都在同一 `PollGate` 任务内；在门已满时不会越过并发上限。 |
| R6 | 显式刷新也受门控 | 本地服务测试：挂载、队列变更后、实时流 `turn/end` 触发的独立 pending 读取都与 poll 共用 `PollGatePool(每主机 2, 每进程 4)`；多个阻塞的刷新同时发起时，活跃的 pending 请求数不超过上限，等待者在车道释放后完成。 |
| R7 | 不产生 poll 内部的重复 pending 读取 | 本地服务测试：快照重放包含 `turn/end`、以及冷会话结算分支，都只消耗该轮 poll 自带的那一次 pending 读取，不再额外调用 `pendingState`。 |
| R8 | pending 失败只损失新鲜度 | 远端 HTTP 测试：合并请求中 `pendingState` 抛错时仍返回 200 与完整 snapshot，响应无 `pending`；本地服务测试：合并响应缺 `pending` 或独立读取抛错时 `runtime.lastError` 保持为 `null`、`pollFailures` 不递增、上一份 pending 保留、下一轮仍会重试。 |
| R9 | 旧响应不能覆盖新 pending | 本地服务测试：用延迟 promise 让旧 poll 的合并响应晚于队列变更后的刷新完成；旧响应落地后 runtime/Agent 仍保持变更后的 pending，新结果不被覆盖。 |
| R10 | 主机查找为 O(1) 且不依赖 `list()` | 服务/单测：`PendingQueueBridge.read` 通过按 id 的非抛出查找拿到主机；用一个 `list()` 会抛错而 `hostView(id)` 正常的双替身也能完成读取。 |
| R11 | 兼容断连、草稿与卸载语义 | 现有及新增测试：断连主机 `forwardPending` 仍返回 `undefined` 并显示重放投影；草稿不发起 pending 读取；被弃用/拆卸的 runtime 不写回迟到响应。 |

## 设计

### 协议

1. `SessionSnapshot` 增加可选字段 `readonly pending?: RemoteSessionPending`。字段**缺省表示“本次未读取或读取失败”**，不表示空队列；空队列是合法的 `RemoteSessionPending`，其中两个数组为空。
2. `SessionSnapshotOptions` 增加 `readonly includePending?: boolean`。`RemoteAgentClient.snapshotSession` 仅在该值为 `true` 时附加查询参数 `includePending=1`，并与现有 `limit` 参数正确组合。
3. 远端 `GET /sessions/:id` 仅在 `includePending` 精确为 `1` 时尝试合并；参数缺省或其他值都按旧行为返回，不改变旧响应。
4. `isSessionSnapshot` 在校验原有字段之外，仅当 `pending` 存在时调用 `isRemoteSessionPending` 校验；缺省合法，字段存在但形状错误必须拒绝。
5. `AgentCapability` 增加 `'session.snapshot-pending'`。新 agent 与 `session.pending` 一起无条件公布它；它表达的是“snapshot 端点接受 `includePending=1` 并在成功时返回 `pending`”，不是“主机一定存在 pending”。

### 远端合并读取

`RemoteAgentService.snapshotSession` 接受 `includePending`（默认关），并保持原有 snapshot 计算路径：

- 只有请求要求时才读取 pending；未要求时返回体与现在完全一致。
- 读取顺序保持“先 snapshot、后 pending”，与当前本地先拿到 snapshot 再读 pending 的因果顺序一致。
- pending 读取是**尽力而为**：成功则附加 `pending: pendingState(sessionId)`；失败则记录 debug 并省略 `pending`，绝不因此让 snapshot 请求失败或返回错误。
- `pendingState` 与 `GET /sessions/:id/pending` 保留原实现，继续供旧本地、显式刷新和独立读取使用；其 Agent 解析与 plan 缺省降级语义不变。

窗口说明：合并后 pending 是服务端生成响应时的值，可能早于本地重放事件完成的时刻；下一次 poll 会继续收敛。相比一次轮询内翻倍的往返与越界并发，这是明确接受的取舍，且不削弱下一轮的新鲜度。

### 本地轮询与门控

`RemoteMirrorService.#poll` 本身始终在 `#polls.run(hostId, ...)` 车道内运行，并按主机能力分两条路径：

1. **支持新能力：** 在现有车道内调用一次 `hosts.snapshot(..., { includePending: true })`。响应到达后先完成 `#replaySnapshot`，再应用响应内的 `pending`；不再发起 `#refreshPending`。无需再获取第二把门。
2. **旧 agent 回退：** 同一车道任务内先完成现有 snapshot 与重放，再直接在**已持有的车道内**调用 `PendingQueueBridge.read`，顺序发起 `/sessions/:id/pending`。不重新 `#polls.run`，避免重入同一把门造成排队或死锁；读取失败独立捕获并只记 debug，不影响本轮 poll 结果。

所有独立 pending 读取也经过同一把门：

- 挂载时的初始刷新、队列变更成功后的等待刷新、实时流 `turn/end` 后的刷新，都通过 `RemoteMirrorService` 的受门控 helper 获取车道。
- 公开的 `forwardPending` 同样先获取对应主机的车道；轮询回退与受门控 helper 使用内部的原始读取，确保一次调用只取一次车道。
- 移除 `#poll` 末尾的 fire-and-forget 刷新，也移除 `#settleColdRemote` 中的刷新：冷/热快照的 pending 已由本轮 poll 自带；合并路径失败时仍保留旧值。
- 快照重放里的 `turn/end` 不触发独立刷新；只有实时事件流投影的 `turn/end` 才触发。实现上应把投影来源（snapshot / stream）显式传到事件追加路径，而不是用一个全局“正在重放”标志，避免并发流事件被误抑制。

刷新触发点收敛为：

| 触发点 | 是否读取 pending | 走哪条路 |
|---|---|---|
| 每轮定时/手动 poll（新能力主机） | 是，一次 | snapshot 内合并，现有 poll 车道 |
| 每轮 poll（旧 agent） | 是，一次 | 同一 poll 车道内顺序读 `/pending` |
| 挂载镜像 | 是 | 独立读取，经过 `PollGate` |
| 队列变更被接受后 | 是且等待完成 | 独立读取，经过 `PollGate`；失败不影响已接受的结果 |
| 实时流 `turn/end` | 是 | 独立读取，经过 `PollGate` |
| 快照重放中的 `turn/end` | 否 | 本轮 poll 的结果已覆盖 |
| 冷会话结算 | 否 | 本轮 poll 的结果已覆盖 |

### 迟到响应防护

为每个 runtime 维护一个单调递增的 pending 读取代次：

1. 每次发起 pending 读取（合并 poll 在请求 snapshot 前；回退或独立读取在请求 `/pending` 前）先取一个新代次并记在该次读取上，同时记为 runtime 的当前代次。
2. 读取成功且 runtime 仍未被卸载/替换时，只有“该读取的代次 === 当前代次”才写入 `runtime.pending`。
3. 较晚发起但先返回的队列变更刷新会占据更高代次；较早发起的 poll 即使后返回，也不能覆盖它。读取失败或字段缺省不写值，也不清除上一份值。

代次守卫与 `#detached` 检查都在 await 之后再次执行；卸载后的迟到响应直接丢弃。

### 主机查找

在 `RemoteHostsService` 增加非抛出、按 id 的 O(1) 查找（命名 `hostView(id): HostView | undefined`），直接以服务已有的 `#records` Map 取记录、以现有 runtime Map 组装视图；未知 id 返回 `undefined`，不抛出 `#requireRecord` 的错误。`PendingQueueBridge` 改为接收/调用这个按 id 查找，不再调用 `hosts.list().find(...)`。不在桥里复制主机表，避免主机增删后缓存失效。

## 边界与失败

- **能力缺失：** 连接中但缺少 `session.snapshot-pending` 的旧 agent 走顺序回退；缺少 `session.pending` 时保留现有拒绝语义（`mirror/unsupported` + `error.agentOutdated`），断开时仍回退重放投影。
- **合并响应缺 `pending`：** 对已声明能力的主机，视为本次 pending 读取不可用：记 debug、保留上一份值、不把 poll 标成失败，不在同轮再补发 `/pending`。下一轮 poll 自然重试。
- **远端 pending 读取抛错：** 远端捕获并省略字段；快照与事件仍返回。`session/not-found` 仍由 snapshot 的既有错误路径决定，不变。
- **并发顺序与竞态：** 同一 runtime 允许 poll、实时流和用户变更并发；代次保证后发起的读取胜出。`PollGate` 保证网络读取并发上限；车道内回退不得重入取门。
- **门被销毁：** 排队任务按现有契约 settle 为 `undefined`；迟到结果因 detached 或代次检查丢弃；不产生未处理 rejection。
- **挂载与变更失败：** 挂载刷新只是便利读取，失败不影响镜像挂载；队列变更已由远端接受时，刷新失败仍返回 `{ accepted: true }`，下次轮询补齐。

## 质量属性

- **性能：** 新-新组合每轮 poll 由 2 次 HTTP 往返降为 1 次；旧 agent 回退仍为 2 次但顺序执行且受门控。每次合并响应只增加 pending 队列与 plan 的小对象，不增加日志窗口上限。
- **兼容性：** 协议增量向后兼容；旧本地不传新参数、不读新字段；旧 agent 不公布新能力，新本地不发送合并参数；新本地-旧 agent 与新 agent-旧本地都可用。
- **可观测性：** pending 读取失败保持 debug 级日志且不污染 `runtime.lastError`；远端合并读取失败可按主机自身日志级别记录 debug（若宿主 logger 可用）。
- **安全与隐私：** 复用现有认证隧道与 `/sessions/:id` 读权限，不新增端点；pending 数据仍只经既有已认证连接传输。
- **一致性：** 合并响应中 snapshot 与 pending 在一次往返返回，但二者仍是同一请求内先后读取的快照，不承诺跨两个子系统的原子事务；由下一轮 poll 与代次守卫收敛。

## 依赖与假设

- 新旧两端都要部署本次实现才能启用合并路径；仅升级一端时按上述兼容路径运行，旧本地仍保留旧行为（其独立 pending 请求仍可能绕过旧代码的门，直到旧本地升级）。
- `RemoteHostsService.#records` 是主机记录的唯一内存表，查询它不会触发额外 I/O 或连接。
- `session.snapshot-pending` 只在主机同时具备 snapshot 与 pending 两条读路径的新 agent 上公布；其他条件能力不得依赖它。
- 测试双替身（`mirror-fixture.ts`、HTTP 测试的 fake service）必须随新能力与新主机查找方法同步，否则类型检查/服务测试应失败。

## 方案决策

- **选定：能力协商的 snapshot 合并 + 显式刷新受门控。** 既消除新-新组合的请求翻倍，又保留空闲会话每轮 pending 新鲜度，并让旧 agent 有一条受门控的顺序回退。
- **拒绝：只把独立 pending 请求塞进 `PollGate`。** 改动更小，但往返仍翻倍，远端每轮仍多一次路由与响应序列化，未解决主诉。
- **拒绝：只在有事件落盘或 `turn/end` 时刷新。** 空闲会话在远端 UI 改队列或产生未提交 plan 选择时可能没有任何本地事件，本地会长时间显示旧队列；不符合 R3。
- **拒绝：在 `PendingQueueBridge` 内再建一份 `Map` 缓存。** 需要随主机增删/重连维护失效；`RemoteHostsService` 已有权威 Map，暴露 O(1) 查询即可。
- **拒绝：始终在 snapshot 中包含 pending、不设开关/能力。** 会让种子读取和工具调用等非轮询调用也承担 Agent 解析与负载，且无法与旧 agent 区分“未读取”和“读取失败”。

## 测试与发布验证

### 测试分层

1. **协议层（`packages/protocol/test`）：** `isSessionSnapshot` 接受无 `pending` 与合法 `pending`、拒绝错误 `pending`；客户端对 `includePending` 与 `limit` 的 URL 组合；导出与能力类型检查。
2. **真实远端服务 HTTP 层（`packages/remote-agent/test`）：** 用真实 `RemoteAgentService` 与 `handleAgentRequest` 验证默认无 pending、`includePending=1` 一次请求同时得到事件与 pending、pending 抛错仍返回 200/snapshot、能力公布。
3. **本地镜像服务层（`packages/local-plugin/test/node`）：** 经真实 `RemoteMirrorService` 与受约束的 fake transport 验证 R1、R3、R5–R11；计数请求、观察并发峰值、用 deferred 控制响应顺序；覆盖 tick 之外实际调用的 `advance`/挂载/变更/实时流入口。
4. **轮询门本身（`mirror-poll-gate.test.ts`）：** 保留并扩展门契约测试；服务层证明“所有 pending 网络读取确实走了门”，不只依赖门单测自证。

### 命令

按仓库要求顺序执行：

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

文档门禁随 `pnpm typecheck` 运行；新增本规格页后必须同时出现在三个文档索引中。

### 验证缺口与实施后补齐

- 规格阶段只做了只读源码调查，没有运行上述测试，也没有真实主机请求计数数据。
- 实施必须让上述自动化测试真实失败过再通过（至少针对请求计数、门控与代次顺序各一条）；单元测试通过不替代真实远端 HTTP 服务测试。
- 如果条件允许，在一台认证为同一构建的真实主机上用代理/日志统计一轮 poll 的 `/sessions` 路径请求数，作为新-新组合一次往返的运行证据；若不能运行真实主机，必须在交付说明中明确该证据缺口，不得用“测试绿”替代。

## 与其他规格的关系

流健康时 poll 的频率由[SSE 健康时轮询降为对账频率](2026-12-26-mirror-stream-poll-reconcile.md)规定：SSE 收到 `ready` 并保持健康且轮询无失败时，poll 默认从约 1.5 秒降为约 6 秒的对账频率；本规格的“每轮 poll 刷新 pending”仍然成立，因此流健康时合并在 snapshot 里的 pending 也按约 6 秒对账周期刷新。挂载、队列变更后的等待刷新与实时流 `turn/end` 的受门控即时刷新不受该降频影响。

## 批准记录

- 2026-12-26：用户选择并批准“推荐：snapshot 合并 + 受门控刷新 + O(1) 主机查找”。
