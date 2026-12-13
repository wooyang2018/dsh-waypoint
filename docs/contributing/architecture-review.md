# 架构评审：七条意见、上限总表与整改计划

这页写给维护者：它记录 2026-12 一次对 `dsh-waypoint` 的结构性评审的**结论**，以及每条结论对应的修改在哪个阶段、判据是什么。它不是机制页——机制在 `internals/` 里；这页回答的是「哪里有问题、为什么是问题、修成什么样算修好」。

读之前先知道这页的**有效期**：里面每个数字都是 `ea5483e` 上的实测值，带核对命令。任何写死的数字都会漂移，所以每条结论同时给出「怎么重新量一遍」。这页自己已经因此修过一次——`architecture.md` 的三处服务计数（22、23、20 个 `REQUIRED_*`）在写这页时全都对不上源码。

## 0. 七条意见的处置

七条都已处置。右列是落地的提交在 `arch-review-remediation` 分支上的主题，判据见 §8。**「处置」不等于「按原计划的形状落地」**——第 5 条就是这种情形，见下。

| # | 意见 | 处置 | 状态 |
|---|---|---|---|
| 1 | `mirror/service.ts` 太大，耦合靠手写上界守 | `mirror/record-store.ts` 拿走 `mirrors.json` 的格式；四份 seq 判定收成一个 `#projectEvent`；耦合预算随后**整体删除**（理由见 §7） | ✅ |
| 2 | 命名空间策略表是「文档 + 告警」，不是运行时判定 | `installUnclassifiedRefusals` 让未分类操作**拒绝**而不是跑本地；清单仍在 `namespace-policy.ts`，但现在有一条断言它在拒 | ✅ |
| 3 | 契约检查只对一个服务查形状 | 六张签名表接上；五个不可测的服务记进 `UNMEASURABLE_STOCK_SHAPES` 并说明原因；`patch-contract-coverage.test.ts` 两个方向都断言 | ✅ |
| 4 | 审批 / 通知挂在 500ms 心跳上 | 审批流补 `snapshot` 帧 + `#reconcile` + 上限；通知按会话领取 | ✅ |
| 5 | 两条到达路径各自判定 seq | 四份判定收成一个 `#projectEvent`，返回四态。**计划里的 `ProjectionRunner` 没有落成那个名字**：表是 `MirrorRuntime` 的字段，判定在 `#projectEvent` 里，两条驱动循环只调它；`mirror/event-projector.ts` 只留纯谓词与两次无副作用的表移动。`grep` 计数因此是 **2 而不是 1**——剩下那一处是流循环的提前退出，见 §7.2 | ✅（形状与原计划不同） |
| 6 | `MAX_CONCURRENT_POLLS` 每进程、隧道每主机 | 按主机分道的 `PollGatePool`；重复字面量上移到 protocol；`check-limit-duplication.mjs` 守它 | ✅ |
| 7 | provision / 装 Node / 重装 / `installBlocked` 状态流转 | 见 §6 的动作 × 状态表，四处不一致已修 | ✅ |

**两处与初版评审不同，记在这里而不是悄悄改掉**：

- 第 3 条原本以为「为每个适配器补 `signatures`」是纯机械工作。真做的时候发现五个服务的 stock 方法**没有可量的运行时属性**（`abstract` 成员不生成属性；另两个是普通对象组合），所以交付的是「六个可测 + 五个明确不可测 + 一个双方向断言的测试」。见 §3。
- 第 2 条原本写的是「清单改为构建期从 `typert.local.list()` 导出」。真做的时候判断这条**不该做**：构建期导出会把一份运行时事实固化进构建产物，而 `typert.local.list()` 只有进程起来之后才回答得了。改为「未分类即拒绝」，判据更硬，且不依赖任何构建期快照。

### 第 4 条的一处更正

评审的初版把审批写成「挂在一个 500ms 的浏览器心跳上」。核对代码后这句**不准确**，这里更正：

心跳**不是**发卡片的门。`approval-bridge.ts` 里 `#dispatch` 在会话不可见时只打一条 debug，然后**照样发**——「可见性不是门」是 `e4d76c6` 明确改成的行为，因为把卡片攒到用户打开会话会让远端工具调用一直阻塞而且哪儿都没有迹象。所以卡片会不会出现，取决于两件事，与「你有没有打开那个会话」无关：

| 环节 | 触发者 | 延迟 |
|---|---|---|
| 远端认领审批 | `#askApproval` prepend 监听器先问 `hasApprovalSubscriber()` | 无订阅者 → `next()` 让位，本次**不发** |
| 卡片发出 | 流一建立就发，与心跳无关 | 0 ms（SSE 直达） |
| 队列冲刷（会话尚未挂载时） | 只有两个触发点：`#mountRuntime` 与心跳里的 `reportVisibleSession` | 可见 ≤500 ms；页面隐藏 ≤5000 ms；失败退避 ≤8000 ms |
| 通知送达 | `takeNotices()` 挂在同一个心跳上 | 同上 |

也就是说心跳的真实代价在**两处，而不是审批的可见性**。第 4 条真正要修的是下面这两条，一个是数据丢失、一个是有界性问题。

## 1. 上限总表（第 6 条）

上限的作用域**各不相同**，把它们当成同一类数就会算错。这是本页最值得记住的一张表。

| 作用域 | 常量 | 值 | 位置 | 谁能改 |
|---|---|---|---|---|
| 每进程 | `MAX_CONCURRENT_POLLS` | 4 | `mirror/poll-gate.ts`（`PollGatePool` 的进程级车道） | 代码 |
| 每主机 | `MAX_CONCURRENT_POLLS_PER_HOST` | 2 | `mirror/poll-gate.ts`，`mirror/service.ts` 的 `#polls` 用一个 `PollGatePool` 同时施加两个界 | 代码 |
| 每主机 | `MAX_FORWARDS` | 32 | `ssh/forward.ts`（两处强制），`service.ts` 的 `publishPort` | 代码 |
| 每镜像 | `MIRROR_REPLAY_WINDOW` | 512 | `mirror/service.ts` | 代码 |
| 每客户端（浏览器） | `STEADY_MS` / `HIDDEN_MS` / `MAX_BACKOFF_MS` | 500 / 5 000 / 8 000 ms | `client/promotion-poll.ts` | 代码 |
| 每客户端（宿主侧表） | `VISIBLE_SESSION_TTL_MS` / `NOTICE_TTL_MS` / `MAX_PENDING_NOTICES` | 5 000 / 60 000 ms / 5 | `mirror/client-claim.ts` | 代码 |
| 每远端进程 | `MAX_ENTRIES` / `MAX_DIRECTORY_ENTRIES` / `MAX_PAGE` / `MAX_LINE` | 2 000 / 500 / 1 MiB / 32 KiB | `remote-agent/src/files.ts` | 代码 |
| 每会话（远端） | `MAX_QUESTION_EXPIRIES` / `QUESTION_EXPIRY_TTL_MS` | 64 / 15 min | `remote-agent/src/questions.ts` | 代码 |
| 配置项（受 schema 约束） | `mirrorPollMs` / `mirrorMaxEvents` / `healthIntervalMs` / `reconnectWindowMs` / `provisionTimeoutMs` / `maxReconnectDelayMs` | 见 `config.ts` 的 `CONFIG_DEFAULTS` 与 `Config` 的 `min`/`max` | `local-plugin/src/config.ts` | 用户 |

核对这张表：`grep -rn "^export const MAX_\|^const MAX_\|^export const [A-Z_]* = [0-9]" packages/*/src/**/*.ts`，再逐个确认它的实例化点是每进程、每主机还是每镜像。

### 1.1 曾经的错配：一个进程级的 FIFO 饿死另一台主机（已修）

**`MAX_CONCURRENT_POLLS` 原本是唯一的界，而隧道是每主机一条。** 后者不成立只在一处成本上看得见：`PollGate` 是 FIFO 且每进程 4 条车道，所以一台慢主机上挂 40 个会话时，**另一台正常主机的镜像要排在它们后面**。症状是「另一台也变慢」，而不是「这一台慢」——这条症状读起来完全不像并发上限，所以它会先被误判成隧道问题。

**修法不是调大那个数字**（调大就会把隧道推向并发上限，这也正是 4 这个值的理由），而是按主机分道。`23b1bdd` 已经落成：一次轮询先取**它自己那台主机**的 `PollGate` 车道（`MAX_CONCURRENT_POLLS_PER_HOST = 2`），再取进程级的（4），两个界都保留——只按主机分会放纵无限台主机，而事件循环与远端的日志读是共享的。`poll-gate.ts` 的模块注释把两个界的理由都写在那儿了。

### 1.2 必须收敛的重复字面量（已收敛）

「两个副本今天一致、明天不一致」的两个实例，**都已在 `23b1bdd` 里收进 `@dsh-waypoint/protocol`**：

- `MAX_LISTED_ENTRIES` / `MAX_ENTRIES`（两侧都是 2 000）。`local-plugin/src/limits.ts` 现在从 protocol **再导出**它，`remote-agent/src/files.ts` 也读同一份，所以「Both read this value so the cap cannot drift」这句话终于是真的了——在此之前 agent 侧是独立字面量，注释描述的是一个尚未成立的事实。
- token 最短长度。`local-plugin/src/service.ts` 与 `remote-agent/src/auth.ts` 都 import protocol 的 `MIN_TOKEN_LENGTH`，`add()` 里不再写死 `< 16`。

守这件事的是 `scripts/check/check-limit-duplication.mjs`（在 `pretypecheck` 里）：一个名字如果在本地插件与远端 agent **两侧都**声明，就必须从 protocol 导出并由两边 import。它只比名字不比值，因为两个凑巧相等的数不是一条规则。

## 2. 命名空间分类是转写，不是判定（第 2 条）

### 2.1 三个角色，只有中间那个在决定

| 角色 | 位置 | 实际作用 |
|---|---|---|
| 分类表 —— `MIRRORED_NAMESPACE_POLICY`（16 条）+ `MIRRORED_METHOD_POLICY`（23 条） | `remote/namespace-policy.ts` | **数据**。`policyFor()` 在 `src/` 里**零个生产调用者**：只有测试调它，只有 `uncoveredEndpoints()` 用它自检覆盖率 |
| 适配器 —— `remote/namespaces.ts` 等 14 个 installer | `remote/` | **真正的路由**。每个都是手写 if：`installMirroredJobs` 自己把 `list`/`follow` 转发、把 `kill` 抛 `mirrorRefusal('job/kill')` |
| 覆盖告警 —— `reportUnclassifiedNamespaces` | `remote/namespaces.ts` | 启动时一条 `logger.warn`，然后**什么都不改** |

核对：`grep -rn "policyFor(" packages/local-plugin/src --include=*.ts | grep -v namespace-policy.ts` 应为空。

所以「表」是适配器的**事后转写**，不是它的输入。这不是今天就错，而是**明天会错**：

> DSH 新增 `job/restart`。`job` 被刻意排除在命名空间级表之外（因为它逐操作枚举），于是 `policyFor('job','restart')` 返回 `undefined` → 只打一条 warn；而 `installMirroredJobs` 的 `replaceMethods` 只点名了 `list`/`follow`/`kill`，`job/restart` **穿透到原装本地实现**直接执行。这正是 `namespace-policy.ts` 开头写的第三种结局——"写本地成功、远端永远不知道"，而且**没有任何报错**。

这不是假想：`subagents.startActivation` 就是这个形状的历史实例（它不在线上端点里，只能靠 `REQUIRED_SUBAGENT_METHODS` 在服务实例上拦）。

### 2.2 修法与判据

让未分类**不再穿透**：

1. 适配器装完后，对同一服务的每个 agent 寻址、且**未被替换**的方法装一个"具名拒绝"兜底（`mirror/unsupported` + 一条 ui 键），使默认行为从 `delegate` 变成 `refuse`；
2. `HOST_REMOTE_NAMESPACES` 这份手写清单改为**构建期从 `typert.local.list()` 导出**（启动时已经在读同一个 API），测试对导出做覆盖断言。

**唯一可证伪的判据**：一条单测模拟"宿主新增一个未分类操作"，断言它得到 `mirror/unsupported`，而不是落到本地实现。

**必须写进两个 README 的已知限制**：此后一个 DSH 新加的 agent 寻址方法会从"本地静默执行"变成"报错"。这是有意的，但它是一次可见的行为变化。

## 3. 契约检查的覆盖面（第 3 条）

- `installChecked` 支持 `signatures`，但 `index.ts` 里**只有一个服务传了**（`workspaceFiles`）。核对：`grep -c "signatures:" packages/local-plugin/src/index.ts` = 1。
- `checkStockShape` 的实现是对的：比 `Function.length` 与 `async` 关键字。这两个属性从活原型上确实读得到（`ToolsService.prototype` 上 `execute/1a`、`register/1` 这类读数可复现）。
- 缺的是**数据**：没有为每个服务写 `*_METHOD_SIGNATURES`。

一个必须提前说的约束：这些类**不在本仓库的 `node_modules` 里**（桌面 profile 只装了 `cosmokit`/`schemastery`），所以 arity 不能离线抓。`scripts/dev/capture-stock-shapes.mjs` 因此把固定版本的 peer 包装进一个临时目录再读原型。

抓取的结果把可测与不可测分成了两类，而且**不可测的那一类不是"没做"，是"没有可量的东西"**：

| 服务 | 可测？ | 依据 |
|---|---|---|
| `workspaceFiles` | 是（4/4/3/3/3，`changes` 同步） | 与既有的 `WORKSPACE_FILE_METHOD_SIGNATURES` 逐字段吻合，这也是这套抓法正确的证据 |
| `terminalController` | 是（12 个方法） | `TerminalController.prototype` 上有真实方法 |
| `sessionController` | 是（`updateQueue`/`rename`/`selectModel` 同步，`fork` async） | 同上 |
| `sessionFileReferences` / `sessionSkillCatalog` | 是 | 同上 |
| `workspaceRegistry` | 是（两个方法都同步） | 同上 |
| `fs` / `subprocess` / `sandbox` | **否** | 基类是 `abstract class`；TypeScript 的 `abstract` 成员**不生成运行时属性**，原型上读不到 |
| `workingDirectory` / `workspaceChanges` | **否** | 由 profile 组合成普通对象，没有类原型 |

还有一处是**判定本身的能力边界**，抓取时才发现：`checkStockShape` 用 `async` 关键字判断"是否返回 promise"，而 `WorkspaceRegistry.archiveSession` 是
`archiveSession(sessionId, options = {}) { return this.enqueueOperation(…) }`——一个**普通方法返回 promise**。它的 `arity` 是 1（有默认值的 `options` 不计入），而 `async` 关键字判不出来。所以那张表把 `returnsPromise` **省略**而不是写成 `false`：写 `false` 会让每一次 DSH 发布都被判成"形状变了"。这正是"省略表示无法判断"与"写成 false 表示判断过"的区别。

所以 `UNMEASURABLE_STOCK_SHAPES` 是这份清单里**承重的一半**：它让"没有签名表"不等于"忘了写"。启动时它进一条 debug 日志，`patch-contract-coverage.test.ts` 则断言三件事——被测服务覆盖它自己 `REQUIRED_*` 的每个名字、签名表里没有多余条目、每个不可测服务都带一段真实的理由。第二条抓到过一个真错：`sessionController` 的四个适配器各管一个方法，合并成一张表会让队列适配器去校验 `fork`，而 DSH 合法地改动 `fork` 时会误报队列路由失效。

## 4. 事件投递的两处缺陷（第 4 条）

### 4.1 审批队列没有对账机制

`question-bridge.ts` 有三件套，`approval-bridge.ts` **三件都没有**：

| 机制 | question-bridge | approval-bridge |
|---|---|---|
| `snapshot` 帧 → `#reconcile`（按远端 pending 集合关掉本地卡片） | 有 | **无** |
| 过期墓碑（`QUESTION_EXPIRY_TTL_MS` / `MAX_QUESTION_EXPIRIES`） | 有 | **无** |
| 队列条数上限 | — | **无**（`#pendingApprovals` 无界） |

后果：一条排进 `#pendingApprovals` 的审批，如果远端已经不再 pending（远端 UI 先答了、或宿主重启丢了内存表），它**永远留在队里**；下一次 flush 会为它再开一张卡，而这张卡的答案会被远端以 `not pending` 拒绝。核对：`grep -c "#reconcile\|expir" packages/local-plugin/src/mirror/approval-bridge.ts` = 0。

### 4.2 通知会在取走时被销毁

`takeNotices()` 是**取空**语义（`this.#notices = []`），而客户端只显示 `notice.localSessionId === 当前会话` 的那几条，其余 `continue` 丢弃。于是当用户在会话 A 时，属于会话 B 的"远端已归档/归档失败/重命名失败"会在**取走的那一刻**永久消失，`NOTICE_TTL_MS` 与 `MAX_PENDING_NOTICES` 都还没机会生效。

判据见 S4。**不动心跳本身**：500 ms 相对 `VISIBLE_SESSION_TTL_MS = 5 000` 是 10 倍裕度，这个比值是对的。

## 5. seq 判定的四份副本（第 5 条）

「这条 seq 该不该消费」目前写在四个地方：

```
replaySnapshot   锁内，截断窗口内的事件
replaySnapshot   采纳新序号之后的复检
followStream     锁外预检
followStream     锁内复检
```

`#advancePosition` / `#skipEvent` / `#adoptSnapshotSequence` / `#projectionStep` 已经统一了**决定之后做什么**；没统一的是**决定本身**。锁保证互斥，不保证这四份会一起改——而 `session-events.md` 的五态表把每一种的修复方式写得完全不同（duplicate 忽略、gap 交给下一次快照、diverged 停、record-behind 抬地板），改错一份不会报错。

核对：`grep -c "event.seq < runtime.record.lastSeq" packages/local-plugin/src/mirror/service.ts` = 4。

## 6. 主机状态机（第 7 条）

现状是 7 个 `HostPhase`（`idle`/`discovering`/`installing`/`connecting`/`connected`/`disconnected`/`error`）× 29 个 `HostDetail` × 一张 10 个动作的菜单，但**没有任何一处把「动作 → 谁清什么」写全**。核出来的四条不一致：

| # | 现象 | 位置 | 为什么是缺陷 |
|---|---|---|---|
| 1 | `disconnect()` 不清 `detail`、不清 `retry` | `service.ts` 的 `disconnect` | 卡片先渲染 `host.retry !== null`，所以断开的卡片会继续显示"retrying, attempt N"，其次显示上一次的 `installing`/`checkingAgent`。而 `#scheduleReconnect` 的放弃分支**同时**清这两个字段——作者知道该清，是 disconnect 漏了 |
| 2 | `restart()` 失败不安排重连 | `service.ts` 的 `restart` catch | `provision`/`upgrade`/`#applyModelEnvironment` 的 catch 都有 `#scheduleReconnect`；`restart` 只有 `#markError` + `throw`。一次重启失败的主机会停在 `error` 等用户手动点 |
| 3 | `installBlocked` 只被两个动作清除 | `service.ts` | 清它的是 `provision` 与成功的 `installNode`；`connect`/`refresh`/`restart` 都不清。这是刻意（重连不该假设远端变了），但卡片上没说"因上次永久失败而暂停"，于是"修好远端再点重连"看起来像重连没生效 |
| 4 | 文档与代码漂移 | `connection.md` | 曾把已删除的 `install/profile-migrate-failed` 列为永久失败码；也已修 |

### 6.1 动作 × 状态表

`—` 表示该动作不碰这一项；「清」= 置空/置默认；「置」= 写一个新值。

| 动作 | phase | detail | error / errorCode | retry | hostInfo | node | installBlocked | forwards |
|---|---|---|---|---|---|---|---|---|
| `add` | → discovering | — | — | — | — | — | — | — |
| `connect`（成功） | → connected | 清 | 清 | 清 | 置 | — | — | — |
| `connect`（失败） | → error | 保留（说明哪个阶段失败） | 置 | 清 | 清 | — | 永久失败则置 | 全清 |
| `disconnect` | → disconnected | **清** | 清 | **清** | 清 | — | — | 全清 |
| `refresh`（端口/token 变） | 走 `connect` | — | — | — | — | — | — | — |
| `provision` | → installing | 置 preparing | 清 | 清 | 清 | — | **清** | 清 |
| `upgrade` | → installing | 置 dshUpdating | 清 | 清 | — | — | — | — |
| `restart` | → connecting | 置 restarting | 清 | 清 | 清 | — | — | 清 |
| `restart`（失败） | → error | 保留 | 置 | **应清且应安排重连** | 清 | — | — | 清 |
| `setModelSource` | 走 `#applyModelEnvironment` | 置 reconcilingModel | 清 | 清 | 清 | — | — | 清 |
| `installNode`（成功） | 不动 | 不动 | 不动 | 不动 | 不动 | 置 installed | **清** | — |
| `installNode`（失败） | 不动 | 不动 | 不动 | 不动 | 不动 | 置 failed | — | — |
| 健康检查失败 | → error | 保留 | 置；`isUnretryableAgentFailure` 为真则不重连 | 清 | 清 | — | — | 全清 |
| 隧道自行退出 | → error | 置 reconnecting | 置 | 清 | — | — | — | 全清 |

加粗的四格是第 6 节那四条缺陷要改的地方。

## 7. `mirror/service.ts` 的两刀（第 1 条）

实测（`ea5483e`）：7783 行、223 个成员、43 个私有字段。七段横幅的行数：

| 段 | 行数 |
|---|---|
| 1 Lifecycle | 482 |
| 2 Path attribution | 349 |
| 3 Retirement | 594 |
| 4 Prompts / questions / approvals | 1 532 |
| 5 Mounting and reconciliation | 2 671 |
| 6 Event replay and streaming | 572 |
| 7 Durable record | 271 |

### 7.1 第一刀：`MirrorRecordStore`

Durable record 是最干净的一刀。它的依赖我逐个量过：`#config`、`#log`、`#state`、`#sessionRows`、`#saveQueue`、`#windowsDirty`、`#windowsWrite`、`#refuseRebuild`，外加 `#runtimes` **仅**出现在 `#rememberReplayWindows`。

关键事实：**`#state` 在全类里只被 `#load` 与 `#writeRecords` 两个人命名**（`grep` 可验），也就是文件格式的所有者本来就只有它俩。抽出去之后 `#state` 从枢纽表里消失（2 → 0），`#runtimes` 也不再被持久化代码引用。构造入参：`stateDir`、`clock`、以及一个 `readWindows()` 回调（替掉 `#sessionRows`）。

**现在核对这条判据**：`grep -n "this\.#state\b" packages/local-plugin/src/mirror/service.ts` 应当只剩表访问器那几行（`#sessionRows` / `#workspaceRows` / `#hiddenRows` / `#document` 的 getter 与 setter），加上字段声明本身。文件格式在 `mirror/record-store.ts` 里。

### 7.2 第二刀：判定收成一处（原计划叫 `ProjectionRunner`）

把第 5 节那四份判定收成一个判定，内部包住投影锁。`#poll` 与 `#followStream` 退化成两个驱动循环，只调它。落地后 `grep -c "event.seq < runtime.record.lastSeq"` 应为 1。

**实际落地的形状与这段计划有两处不同，记在这里而不是悄悄改掉：**

- **名字。** 没有 `ProjectionRunner` 这个类。表是 `MirrorRuntime` 的字段，判定本身在 `#projectEvent`（`mirror/service.ts`）。计划里那个名字描述的是一个「包住锁的执行器」，而实际需要独立的是**互斥**——`ProjectionLock` 提供它，锁与副作用留在 service 里，因为 `appendRemoteEvent` 改一个 `Session`、`#prefetchChanges` 要够到主机、`#appendEvent` 还驱动运行状态机，那些是副作用与控制流而不是投影记账。（这段当初还写过一个 `ProjectionTables` 类来「拥有」表，它从未被生产代码调用——service 另有一份实现，且两者对映射表的写入责任不同。该类已在结构优化中删除，见 `dead-code.md`。）
- **计数是 2，不是 1。** 第二处不是漏改的副本，而是 `#followStream` 在一次循环里对「这条已经在锁外被判定为重复」的提前退出（原注释：*The outer check is an early exit only*）。删掉它会让每一次重放都去占一条车道和一把锁，只为被告知自己是重复的——那是拿性能换一句判据的字面真理。判据因此改成它能真正担保的那句话：**决定只有一处（`#projectEvent` 内，锁内重读位置），流上那一处是已注明的提前退出，不参与判定**。改判据的理由写在这里，因为不然下一个人会以为判据被迁就了。

### 7.3 不做的事

`Mounting` 那 2 671 行里 `#mountRuntime`/`#ensureMirrorOnce` 共享 24 个可变字段，删任意单个方法都切不开——这条在 `architecture.md` §7.3 已经量过（30 次重构的实际效果），本计划不重开。同样不做的：`mirror/service.ts` 的端口化、三份 `agentFor` 的合并。

## 8. 阶段与判据

每阶段结束时 `pnpm build && pnpm typecheck && pnpm test` 全绿。枢纽的收缩用阶段判据里那句话核对（例如 S6 的「`#state` 的读者只剩表访问器」），不再有一套自动预算——它已按 [pitfalls.md](pitfalls.md#计量类预算全部拆除) 的理由删除。

| 阶段 | 内容 | 判据 |
|---|---|---|
| S1 | 本页 + 三处文档漂移 | `check-docs-links`、`check-doc-symbols` 绿；三处数字与源码一致 |
| S2 | 本页的上限表 + 重复字面量收敛 + 按主机分道的 `PollGate` | ✅ `23b1bdd`。`check-limit-duplication.mjs` 有单测；"慢主机不饿死另一台"由 `PollGatePool` 的分道与它的用例钉住，见 §1.1 |
| S3 | 为每个适配器补 `signatures` | 断言"每个 `REQUIRED_*` 都有同名 signatures 条目"；故意改错 arity 时红 |
| S4 | 审批队列补对账；通知按会话领取 | 两条新单测：远端不再 pending 时队列被关；跨会话通知不丢 |
| S5 | 未分类命名为拒绝 | 模拟未分类操作得到 `mirror/unsupported` 的单测 |
| S6 | 两刀 + 枢纽收缩 | `#state` 的读者只剩表访问器；决定只有一处（`#projectEvent` 内），`grep` 计到 2 是因为流上有一处已注明的提前退出，见 §7.2 |
| S7 | 第 6 节的四处不一致 | `restart` 失败进入重试的用例；断开卡片不显示 retry |

## 9. 这些结论怎么被验证

与 `architecture.md` §8 同一套判据，不再重复。这里只说本页特有的两条：

- **本页的每条结论都给出了重新量一遍的命令**，所以它不是一份需要信任的文档，而是一份可以核对的主张。数字过时的时候，命令仍然是对的。
- 第 2、5 条改的是**默认行为**，它们的证据必须是单测（`test/node/`），不是验收场景：一条"未分类操作被拒绝"的断言，用假宿主就能写严；而它一旦进了真机场景，就变成了只有一台能装旧 agent 的机器才能跑的东西。
