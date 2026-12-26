# SSE 健康时轮询降为对账频率

这页写给准备实施“SSE 实时流健康时降低 poll 频率，流异常时恢复快轮询，并把每 follower 心跳改为共享 ticker”的维护者。它回答：什么算流健康、轮询延迟怎样计算、流生命周期如何重排定时器、流健康时 pending 以什么节奏刷新，以及共享心跳怎样做到每个远端服务只有一个定时器。相关背景见[上行事件与压缩](../internals/session-events.md)与[镜像 pending 读取合并进 snapshot](2026-12-26-mirror-pending-snapshot.md)。

## 背景与目标

本地镜像目前同时维持两条长期通道：

- `#poll` 每轮读一次 snapshot，并在 `snapshot.live` 时启动 SSE 跟随（`#startStream`）。
- SSE 流持续把远端事件推给镜像；`#followStream` 只处理 `event`，对 `ready`、`heartbeat` 与 `end` 只做忽略或退出。

但 poll 定时器不会因为 SSE 健康而降频：`#schedule` 每轮都用 `pollDelayMs(runtime.pollFailures, mirrorPollMs)` 重排，默认约 1.5 秒一次。结果是每个事件会从 SSE 与快照窗口各到一次（投影层靠序号去重，但请求、序列化与重复检查的成本仍在），空闲会话也持续付出轮询成本。

远端侧，每个 `followLiveSession` follower 各自创建一个 `setInterval` 发送心跳。N 个同时跟随的 Session 就有 N 个心跳定时器，即使它们只是把各自 follower 的 cursor 推入队列。

目标是：

1. SSE 收到 `ready` 并保持打开期间，poll 退化为低频对账（兜底），不再按快轮询周期重复读快照。
2. SSE 结束、报错、出现 gap 或流退出时，立即恢复快轮询，让快照追赶兜底接管。
3. 流健康期间空闲会话的 pending 随对账 poll 刷新；本地队列变更、挂载和实时流 `turn/end` 的即时刷新不受影响。
4. 同一远端服务内所有 follower 共用一个心跳 ticker，最后一个 follower 退订时停止定时器，服务销毁时清理。

成功信号：默认配置下，流健康且轮询无失败时 poll 间隔从 1.5 秒变为 6 秒；流断开或报错后下一次 poll 回到 1.5 秒；N 个并发 follower 只产生一个心跳 interval。

## 范围与非目标

**范围**

- `local-plugin`：runtime 的流健康状态、`#startStream` / `#followStream` 生命周期联动、`#schedule` 延迟公式与重排、测试及机制文档。
- `remote-agent`：`HeartbeatTicker` 共享心跳组件、`followLiveSession` 订阅共享 ticker、`RemoteAgentService` 的持有与销毁、测试。
- 与“pending 读取合并进 snapshot”规格交叉说明 pending 刷新节奏。

**非目标**

- 不做心跳超时判定：不因“长时间未收到帧”主动判死流，也不改 `ready` 帧或新增协议字段。静默半开连接由对账 poll 兜底，默认最坏约 6 秒延迟；可观测的 `end`、gap、异常与流退出才立即恢复快轮询。
- 不改 `snapshot.live` 的既有含义，也不因流健康而停止对账 poll；快照仍负责补齐遗漏、校准位置与刷新 pending。
- 不改 assistant 流、不统一 approval / question / file-watch / schedule 等其他 SSE 的 `openSseStream` keepalive，也不改它们的心跳格式。
- 不改事件去重与投影锁逻辑；不调整 `mirrorPollMs` 配置范围、退避阶梯上限或 `PollGate` 的 2/4 上限。
- 不引入新的用户配置项；对账间隔使用固定公式。

## 用户与场景

按价值排序：

1. **长期打开多个镜像会话的用户**：流正常时不必要地每 1.5 秒读快照；降频后隧道与远端日志读取压力显著下降，实时事件仍由 SSE 即时到达。
2. **网络抖动或远端重启的用户**：流一旦结束或报错，下一次快轮询立即接管，快照重放补齐并尝试重开流，不会困在低频兜底里。
3. **同时跟随大量 Session 的远端主机**：心跳定时器数量从“每个 follower 一个”降为“每个服务一个”，减少空闲定时器与回调开销。
4. **维护与评审者**：延迟规则是纯函数，流健康状态有明确转换，心跳共享有独立的生命周期测试。

## 需求与验收

| 编号 | 需求 | 可执行验收 |
|---|---|---|
| R1 | 流健康且无轮询失败时使用对账频率 | 纯函数测试：`mirrorPollDelayMs(true, 0, 1500)` 为 `6000`；`mirrorPollDelayMs(true, 0, 500)` 为 `5000`（5 秒下限）；`mirrorPollDelayMs(true, 0, 30000)` 为 `120000`。 |
| R2 | 流不健康或轮询失败时使用快频率与既有退避 | 纯函数测试：`mirrorPollDelayMs(false, 0, 1500)` 为 `1500`；`mirrorPollDelayMs(true, 1, 1500)` 与 `mirrorPollDelayMs(false, 1, 1500)` 都走快轮询退避阶梯；既有 `pollDelayMs` 测试保持不变。 |
| R3 | 收到 `ready` 后立即改为慢定时器 | 本地服务测试：流打开后尚未 `ready` 时保持快周期；注入 `ready` 帧后当前定时器被重排为对账间隔（下一个到期时间符合 R1），不残留旧定时器。 |
| R4 | 流结束、报错或 gap 后立即恢复快轮询 | 本地服务测试：在慢定时器等待期间分别以 `end` 帧、抛错、gap 退出流；退出后 runtime 不再健康、旧慢定时器被清除，下一次轮询按快频率调度。 |
| R5 | 旧流退出不影响新流或停止的 runtime | 本地服务测试：旧 controller 的迟到 `ready` / `finally` 不覆盖新 controller 的健康状态或定时器；`stopped` / `disposed` 的 runtime 在流退出后不重新调度；流仍健康时手动 `advance()` 仍立即执行一轮对账。 |
| R6 | 对账轮询仍能补齐并刷新 pending | 本地服务测试：流健康期间让流漏掉事件，下一轮对账 poll 重放补齐；pending 随该轮 poll 刷新；流健康时 `turn/end` 仍触发受门控的即时 pending 刷新。 |
| R7 | 多个 follower 共用一个心跳定时器 | `HeartbeatTicker` 单测：注入假定时器，N 个订阅只安排一个 interval；每次 tick 按订阅顺序通知每个回调；同一服务下多个 `followLiveSession` 均收到 `heartbeat` 帧。 |
| R8 | 心跳生命周期无泄漏 | 单测与远端服务测试：退订一个 follower 只移除其回调；最后一个退订后定时器被清除；服务 `dispose()` 清理仍活跃的 ticker；退订后再 tick 不向已关闭队列推送；配置的 `heartbeatMs` 仍从真实 SSE 线上按周期到达。 |
| R9 | 无协议破坏 | 协议与现有流测试无需改动即通过：`ready` / `event` / `heartbeat` / `end` 帧形状不变，旧客户端与旧远端兼容。 |
| R10 | 文档与命令门禁通过 | 新增规格页出现在三个文档索引；按仓库顺序运行 `pnpm install`、`pnpm build`、`pnpm typecheck`、`pnpm test` 全绿。 |

## 设计

### 流健康状态与生命周期

`MirrorRuntime` 增加一个布尔状态 `streamHealthy`（初始 `false`），只由当前活跃的 SSE controller 生命周期驱动：

1. `#startStream` 创建新 controller 时保持/置为不健康，直到该流收到 `ready`。重复调用在已有活跃流时不新建流，不改变状态。
2. `#followStream` 收到 `ready` 后，确认仍是当前 controller、runtime 未停止且服务未销毁，才置为健康并调用 `#schedule` 重排为对账延迟。
3. `event` 与 `heartbeat` 帧不改变健康状态；它们证明流在动，但本规格不以超时判死。
4. `end` 帧、序号 gap、`past-gap` 退出、读取异常与正常的流结束，都在当前 controller 的 `finally` 中置为不健康；`runtime.stream` 仅当仍指向该 controller 时清空。
5. 若 runtime 未停止且服务未销毁，流退出时立即调用 `#schedule` 用快频率重排；已停止或是被停止/替换的旧流不得重排。`current controller` 检查与现有 `#startStream` 的 controller 身份比较保持一致。

保持 `#followStream` 错误处理中现有的警告与 `runtime.lastError` 写入；下一次成功 poll 仍会按既有逻辑清理它，不新增错误语义。

### 轮询延迟

新增并导出纯函数：

```ts
export function mirrorPollDelayMs(
  streamHealthy: boolean,
  pollFailures: number,
  mirrorPollMs: number,
): number
```

规则：

- `streamHealthy && pollFailures === 0`：返回 `Math.max(5_000, mirrorPollMs * 4)`。默认 `mirrorPollMs = 1500` 时为 `6000`，与目录对账定时器的既有 `Math.max(5_000, mirrorPollMs * 4)` 保持一致。
- 其他情况：返回既有 `pollDelayMs(pollFailures, mirrorPollMs)`。流不健康时就是现行的快轮询与失败退避；流健康但轮询已失败时不使用慢间隔，而是回到快基线的失败阶梯，避免一次失败反而比健康对账更慢或更快地失衡。

`#schedule` 只把 `pollDelayMs(...)` 调用替换为 `mirrorPollDelayMs(runtime.streamHealthy, runtime.pollFailures, this.#config.mirrorPollMs)`。它仍然先清掉旧 timer 再设置新 timer，所以 `ready`、流退出、poll 完成三者先后触发都只会留下一个定时器。`advance()` 仍走现有 `PollGate` 立即执行一轮，不因健康状态改变语义。

`pollFailures` 的归零与递增规则不变：成功 poll 归零后，如果流仍健康，下次调度自然回到对账间隔；失败 poll 递增后按快基线退避。

### pending 刷新节奏

本规格不新增 pending 读取路径：

- 流健康时 poll 降到对账频率，因此合并在 snapshot 里的 pending 也按对账频率刷新；默认约每 6 秒一次。空闲会话在远端 Web UI 改队列或尚未提交的 plan 选择，最坏延迟为一个对账周期。
- 挂载、队列变更成功后的等待刷新、实时流 `turn/end` 的独立 pending 刷新仍按“镜像 pending 读取合并进 snapshot”规格执行，全部经过 `PollGate`，不因本规格降频。
- 真实的 `turn/end` 到达时，`#appendEvent` 仍立即触发一次受门控 pending 刷新，所以轮次结束后的队列排空不必等待对账 poll。

### 远端共享心跳 ticker

新增 `HeartbeatTicker`（建议置于 `packages/remote-agent/src/heartbeat.ts`）：

- 构造时接受 `intervalMs`；非正/非有限值抛出 `RangeError`，配置层仍负责限制配置范围。
- 提供 `subscribe(listener: () => void): () => void`；返回的退订函数幂等。
- 第一个订阅者加入时惰性创建唯一一个 `setInterval`，并 `unref()`；最后一个订阅者退订时 `clearInterval`。
- 每次 tick 遍历订阅者快照并调用回调；单个回调抛错不阻止其他回调（回调内部仍应保持简单），遍历期间退订/新增不导致重复或跳过当前快照中的回调。
- `dispose()` 清除定时器并清空订阅；之后 `subscribe()` 不登记回调、不启动定时器，直接返回一个空的退订函数。已返回的退订函数在 `dispose()` 后调用必须安全。

`RemoteAgentService` 在构造时用 `config.heartbeatMs` 创建一个 ticker，作为服务级资源持有；`dispose()` 中先清理 ticker。`followSession` 把该 ticker 传给 `followLiveSession`。`FollowOptions` 用共享 ticker 取代逐 follower 的 `heartbeatMs`（或等价接口），`followLiveSession` 在启动时：

```ts
const unsubscribe = options.heartbeat.subscribe(() => {
  queue.push({ type: 'heartbeat', cursor: cursor.next, time: Date.now() })
})
```

并在 `finally` 中先退订，再清理监听并把队列关闭，确保 ticker 不会再向已关闭队列推送。多个 follower 使用各自闭包里的 `cursor.next`，共享的是定时器而不是心跳内容。`openSseStream` 与其他流保持不变。

为便于单测，ticker 的定时器调度器可作为可选构造参数注入（默认全局 `setInterval` / `clearInterval`），测试用假调度器断言定时器数量，不替换进程全局定时器。

## 边界与失败

- **流始终未 `ready`：** 健康保持 `false`，按快周期轮询；每次 poll 仍按 `snapshot.live` 幂等尝试开流。连接失败后在下一次快周期重试。
- **流在慢定时器等待期间断开：** 流 `finally` 清除慢 timer 并以快周期重设，下一次 poll 尽快补齐。
- **静默半开连接：** 不主动判死，健康可能仍为 `true`；对账 poll 仍按 R1 周期运行并可通过快照补齐事件。最坏事件延迟受对账间隔约束；若实现中 `mirrorPollMs` 很大，对账间隔按公式相应放大。这是本规格显式接受的边界。
- **慢 timer 尚未到期时手动 poll：** `advance()` 照常执行并走 `PollGate`；poll 完成后 `#schedule` 按当时健康状态重排，旧 timer 被清除。
- **流健康时轮询失败：** 该轮进入既有失败处理并递增 `pollFailures`；下一次用快基线退避调度，不继续放大慢间隔。
- **`ready` 与旧 controller 竞争：** 旧流的 `ready` 或 `finally` 发现 controller 不是当前值就忽略，绝不清掉新流的健康状态或定时器。
- **停止/卸载：** `#haltRuntime`、`#stopRuntime`、`#teardownStalled` 与 dispose 的行为不变；流 `finally` 发现 runtime 已停止或服务已销毁时不重排、不写流状态。远端 ticker 在服务销毁后不再触发任何 follower 回调。
- **队列已关闭/慢消费者：** `AsyncQueue.push` 的容量与关闭语义不变；共享 ticker 不改变每 follower 的队列上限与推送频率。

## 质量属性

- **性能：** 默认配置下，流健康且无失败时 poll 频率由约 0.67 次/秒降到约 0.17 次/秒（约降低 75%），且 pending 合并后每次仍只有一次 HTTP 请求；心跳定时器数量从 O(followers) 降为 O(1)/服务。
- **延迟：** 实时事件仍由 SSE 即时到达；对账兜底约 6 秒一次；流异常后下一次 poll 恢复快周期。空闲 pending 在流健康时最坏延迟一个对账周期。
- **兼容性：** 不改任何线上帧形状或端点；共享心跳仍发送既有 `{ type: 'heartbeat', cursor, time }` 帧，旧客户端无需变更。对账公式与流状态是本地行为，可独立于远端共享 ticker 发布。
- **可靠性与资源：** 定时器在最后一个订阅者离开或服务销毁时清除；`unref()` 保留，不阻止进程退出；旧流异步收尾不能复活已停止 runtime 的 timer。
- **可测试性：** 延迟规则是纯函数；流健康通过帧与可观察调度测试；ticker 通过注入调度器测试，不依赖脆弱的全局定时器篡改或长时间等待。

## 依赖与假设

- 远端 `heartbeatMs` 仍由现有配置提供且默认 15 秒；本规格只共享调用它的定时器，不改变心跳周期。
- SSE 客户端会在连接建立后收到 `ready` 作为第一帧；`#followStream` 能区分 `ready`、`event`、`heartbeat`、`end`，且 controller 在 `#startStream` 生命周期内可识别。
- “镜像 pending 读取合并进 snapshot”规格是 pending 刷新节奏说明的前提；两份规格可独立实施，若 #3 先落地，当前每轮 poll 的 pending 刷新同样随 poll 降频，之后 #2 合并后请求数进一步减半。
- 这些测试不需要真实远端主机；共享 ticker 的真实心跳仍由现有 wire-level 测试验证配置传递。

## 方案决策

- **选定：简单流生命周期判定 + 对账 poll + 每服务共享 ticker。** 直接覆盖用户提出的“流健康降频、断开/报错恢复快轮询、共享心跳”，不引入协议变更。
- **拒绝：心跳超时判死流。** 更早发现半开连接，但需要把 `heartbeatMs` 或心跳期限带进流协议/能力协商，扩大范围；对账 poll 已经把静默故障的最坏延迟限定在可接受范围。
- **拒绝：流健康时完全停止轮询。** 一旦静默半开或漏掉事件就没有兜底；且 pending 合并后失去刷新。保留低频对账才同时满足补漏与 pending 新鲜度。
- **拒绝：流健康时额外保留 1.5 秒 pending-only 轮询。** 可保持 pending 旧延迟，但每镜像多一条周期请求，抵消大部分节流收益；用户确认接受空闲 pending 最坏延迟一个对账周期，本地变更与 `turn/end` 仍即时刷新。
- **拒绝：在 `followLiveSession` 内用模块级全局 ticker。** 多个 `RemoteAgentService` 实例可能配置不同 `heartbeatMs`，测试与销毁也互相干扰；由服务实例持有并注入 follower 才能正确隔离与清理。
- **拒绝：给所有 SSE 流统一共享 ticker。** 其他流的 keepalive 形态与载荷不同（注释 vs `event: heartbeat`），共享它们不是本次问题且会扩大改动面。

## 测试与发布验证

### 测试分层

1. **纯函数单测（本地）：** 覆盖 `mirrorPollDelayMs` 的默认 6 秒、5 秒下限、大配置值、流不健康、轮询失败与既有退避关系。
2. **本地镜像服务测试（`packages/local-plugin/test/node`）：** 驱动真实 `RemoteMirrorService` 与受控 fake stream/transport，验证 R3–R6；需要可控定时器时使用注入或测试夹具提供的调度/时间缝，不让测试真实等待 6 秒。
3. **远端 ticker 单测（`packages/remote-agent/test`）：** 注入假调度器验证 R7–R8 的单一定时器、广播、退订幂等、最后退订清理、`dispose`、回调异常隔离与配置错误。
4. **真实远端服务 HTTP/wire 测试：** `heartbeat-config.test.ts` 及新增或扩展的 session 流测试，验证配置的 `heartbeatMs` 仍以 `heartbeat` 帧到达，多个 follower 共用 ticker 后行为不变。

### 命令

按仓库要求顺序执行：

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

新增规格页必须同时出现在三个文档索引中，文档门禁随 `pnpm typecheck` 运行。

### 验证缺口与实施后补齐

- 规格阶段只做了只读源码调查，未运行上述测试，也没有真实主机上的请求计数或定时器数量测量。
- 实施必须至少证明：健康时延迟从 1.5 秒变为 6 秒、流异常后立即回快、旧流完成不复活 timer、N 个 follower 只创建一个心跳 interval；这些证据不能只靠编译通过或自我报告。
- 建议在实施后用真实远端日志或代理计数对照一轮空闲会话在流健康前后的 `/sessions` 请求数；若无法运行真实主机，交付说明必须明确这一证据缺口。

## 批准记录

- 2026-12-26：用户批准“流健康按 `ready` 后保持、`end`/报错/gap 恢复快轮询”，并批准“流健康时 pending 跟随对账 poll，本地变更与实时 `turn/end` 仍即时刷新”。
