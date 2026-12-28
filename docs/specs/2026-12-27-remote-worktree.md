# 规格：镜像会话的完整远端 worktree

日期：2026-12-27
状态：设计已批准，待实施
深度：Deep（跨 `protocol`、`remote-agent`、`local-plugin` 与原生 Forge/worktree 服务；新增远端协议面、连接期启用流程和草稿物化触发点）

这页写给准备实现“镜像会话与原生 Forge 面板一起使用远端 worktree”的维护者。它回答：谁拥有工作树与面板状态，新增哪几条窄协议，
本地与远端各自的边界，草稿什么时候变成真实远端 Session，远端官方套件怎样被启用，归档时真实删除了什么、反馈怎样回到界面，
以及什么证据才能说用户可见的行为成立。原生 Forge 自带的开关、进度、重试、恢复和清理界面是唯一界面，本规格不重画它们。
机制背景见[镜像会话](../internals/sessions.md)、[文件与终端](../internals/files-and-terminals.md)、[本地上行流](../internals/session-events.md)和[协议](../internals/protocol.md)。

## 1. 背景与目标

工作树、面板观察与清理状态都在运行该 Session 的原生 DSH 进程里。rc5 的两个原生服务构成一个不可拆的状态机：

- `@deepseek-ai/dsh-experimental-worktree` 的 `WorktreeService`（服务名 `worktrees`）提供 `create`、`restore`、`enter`、
  `exit`、`cleanupOf`。它用该执行世界的 `fs`、`subprocess`、`sandboxPolicy` 与 `sandbox` 运行 Git 和 `node`，默认池是
  `.agents/worktrees/`，分支和目录默认前缀 `dsh-`，写入 `plugin:worktree/created` / `plugin:worktree/entered` 与 `workspace-root/change`。
- `@deepseek-ai/dsh-experimental-client-ui-forge` 的 `ForgePanelController`（服务名 `forgePanel`，Typert namespace `forgePanel`）
  以 `@Remote({ mode: 'stream' }) follow(session, signal)` 发布 `ForgePanelState`，其中 `worktree` 携带 `editable`、`blocker`、
  `namePrefix`、`request`、`created`、`creation`、`failure`、`missing`、`restoration`、`waiting`。它在内存里持有
  `WorktreeCreations`，监听 `agent/inbox/inserted`、`agent/pre-step`、`session/event` 与 `session/disposed`：首条消息可以在 inbox
  等创建完成，失败或停止后可重试、改名、撤回或回项目，只有它写 `plugin:client-ui-forge/worktree` 的 request/cancel 记录。

镜像 Session 在本地只有影子与日志重放。它的 Agent、模型调用、工具（包括 `worktree_enter`、`worktree_exit`）、终端和 Git 都在
远端。本地 `ctx.worktrees` 挡镜像是误写本地世界的门禁；客户端 `packages/local-plugin/src/client/mirror-worktree-refusal.ts`
把原生面板的四个动作换成 toast 并返回成功，使镜像用户拿不到原生开关、进度与恢复入口。这不是功能支持，也不允许作为长期分支留下。

目标：

1. 镜像 Session 的 Forge 面板由拥有它的远端原生控制器回答；工作树建在远端，进度、阻塞与错误就是原生值。
2. 带 Forge 的本地客户端打开镜像草稿的 Forge 面板时，草稿物化成一个真实远端 Session，随后原生面板与创建流程直接生效。
3. waypoint 在已授权的连接上确保远端安装自带的官方 Forge 套件生效；不手改 profile、不旁路装包、不无限重启。
4. 归档沿用原生清理规则并真正作用在远端；影子删除后，原生归档提示仍能读到异步清理的结果。
5. 只实现这一条权威路径，不保留任何本地工作树、旧服务桥或协议降级分支。

成功信号：同一构建下，真实远端主机从镜像草稿页挂载原生 Forge 后出现唯一真实远端 Session；用户用原生开关选择来源、分支名并
发送消息，远端池内出现真实 worktree 和分支，首条消息等它就绪后在其中执行；断线不改变远端请求状态；归档后界面按原生规则
报告清除、保留或失败。全部判断来自真实主机 UI 场景，不以替身单测代替。

## 2. 范围与非目标

**范围**

- `@dsh-waypoint/protocol`：远端 Forge 调用与流的窄路线、请求/结果信封、原生方法允许清单及其运行时校验、`forge.panel` 能力名。
- `packages/remote-agent`：原生 Forge 桥、健康能力广告、`forgePanel` 请求与流的 SSE 转发、原生套件启用操作。
- `packages/local-plugin`：网关服务补丁、镜像目标解析、草稿物化接入、连接期启用协调、归档后的清理回执映射、客户端拒绝守卫及其文案/测试的移除。
- 测试、脚本门禁与在实施时随代码更新的机制文档。

**非目标**

- 不在本地实现、补全或模拟任何 worktree 操作；不把 `src/remote/fs.ts`、`subprocess.ts`、`sandbox.ts`、`gitExec` 等窄适配扩展成远端执行层。
- 不保留 rc5 之前或缺少本桥的远端 agent 的兼容路径、功能探测降级或本地工作树 fallback。对端不是同一构建或缺少所需原生服务时，结果是带原因的明确失败。
- 不重写、分叉或替换原生 Forge UI，不在客户端建第二套进度卡、分支选择器或 toast。
- 不代理跨 Session 的全局 Forge 方法与流；它们留在本地原生实现。不把 PR 审阅、变更请求或 Forge 驱动迁到远端。
- 不改变原生 worktree 的分支、未提交改动、恢复、归档、`retainOnArchive` 或继承规则。
- 不新增配置键，不代管其他 optional bundle，不启用本地未安装的 Forge UI。
- 不把原生本地草稿（cwd 后来落入镜像锚点、等待首次提示提升者）改成镜像草稿。

## 3. 用户与场景

1. **新镜像会话直接建 worktree。** 用户在一个镜像 Git 工作区新建会话，原生 Forge 的 worktree 开关在输入区出现。用户选择当前 HEAD
   或一个分支，命名或留空让原生生成，发送第一条消息。消息等待，进度显示 `fetch` / `prepare` / `checkout` 阶段，成功后在新目录执行。
2. **指定远端跟踪分支。** 用户从分支列表选 `refs/remotes/<remote>/<branch>` 并允许 fetch；原生只抓取该分支，成功后进入。失败不创建，原生产出失败卡与重试入口。
3. **失败后选择。** 分支或目录已存在、名称非法或 Git 失败时，用户看到原生命名框或失败卡，可换名、停止、重试、撤回后继续在当前检出运行。
4. **进入与退出已有 worktree。** 模型通过远端 Agent 的原生工具 `worktree_enter` 进入池内已登记工作树、`worktree_exit` 按嵌套顺序逐层返回；
   本地文件、终端、工作目录与转录跟随远端 `workspace-root/change`。
5. **远端目录被删。** 远端 worktree 目录消失后原生恢复卡出现；用户恢复，原生在远端重建真实目录或给出失败原因，留在原项目回到来源检出。
6. **归档。** 用户归档镜像会话；远端原生清理对干净、自有、无人引用的工作树真实执行 `git worktree remove`，保留分支；
   还引用、脏、继承或设置为保留的工作树被保留或失败，原生归档提示告知结果。
7. **连接与授权。** 开启自动 provision 的用户连接一台新主机，远端官方套件被启用，普通镜像与终端不因启用失败而不可用；
   未开启则该连接不写远端 profile，但远端已经启用的套件照常使用。

## 4. 一个权威：整面板 Session 作用域委托

**决策：方案 A。** 镜像 Session 的 Forge 面板由拥有它的远端原生 `forgePanel` 回答。本地不复制 `WorktreeCreations`、面板状态或 worktree
执行；本地原生服务只处理非镜像 Session，以及极窄的草稿目标解析与归档回执映射。

### 4.1 数据流

```text
浏览器原生 Forge 组件
  → 本地 Typert Gateway（每次调用重新解析方法）
  → 本地 forgePanel 控制器上的 waypoint 方法补丁
      ├─ 非镜像 Session：调用原方法，保留调用时的 this 视图
      └─ 镜像 Session：RemoteForgePanels → RemoteAgentClient 新协议
            → dsh-waypoint-agent HTTP 路由
            → NativeForgeBridge：typertGateway.invoke / stream（owner peer）
            → 远端原生 forgePanel 控制器
                → 远端 worktrees / fs / subprocess / node / Git
                → 远端 inbox、Session 日志与 workingDirectory
  ← 本地镜像事件重放 ← 远端持久化的 plugin:* 与 workspace-root/change
```

**本地补丁。** 新的 `packages/local-plugin/src/remote/forge-controller.ts` 导出 `installRemoteForgeController(ctx, controller, panels, mirrors)`，
安装时机与 [terminal-controller.ts](../../packages/local-plugin/src/remote/terminal-controller.ts) 对 `terminalController` 的替换同层：
`ctx.inject(['forgePanel'], …)`，返回恢复函数。Typert Gateway 把每个服务方法应用到带 `invocation` 的按调用视图，因此和终端补丁一样：
捕获原方法但不绑定安装期实例，本地分支用 `Reflect.apply(original, this, args)`，镜像分支不碰原方法。轨迹形参（包括末尾 `signal`）原样保留，
Gateway 的取消、结果编码和错误分类继续生效。

**允许清单。** `packages/protocol/src/forge.ts` 导出唯一的 `FORGE_PANEL_METHODS` 表：每个条目有原生方法名与类别 `call` 或 `stream`。
线字段由安装版 rc5 生成的 host descriptor 决定，表只收录**业务首参是 Session 或 SessionId 且其线字段名为 `sessionId`** 的 `@Remote` 方法；
核对过生成 descriptor 后，Source 签名的命名与生成线字段不完全一样，按线字段而不是按源码函数名分类。收录规则是：取 namespace `forgePanel` 下
`invocation.kind === 'direct'`、`parameters` 非空且首个参数 `wire === 'sessionId'` 的全部方法。按这套规则，表包含且只包含：

- 两个以 Session 设立的流：`follow(session)` 与 `changesLens(session, request)`；
- 四个首参线字段就是 `sessionId` 的一元方法：`refresh(sessionId)`、`revisit(sessionId)`、`worktreeCleanup(sessionId, revision)`、
  `reviewStage(sessionId, url)`（它们首参都是直接的 `sessionId` 字段，不是 `Session` lookup）；
- 以 Session 为首参的 worktree 动作 `requestWorktree(session, from, name)`、`cancelWorktree(session)`、`stopCreation(session)`、
  `retryWorktree(session, fetch)`、`restoreWorktree(session)`、`continueInProject(session)`、`worktreeBases(session, query)`；
  面板与本地差异 `diffBases(session, head, query)`、`track(session, url)`、`dismiss(session, url)`、`localDiff(session, scope)`、
  `localCommits(session, head, base)`、`localText(session, scope, path)`、`localWrite(session, write)`；
  带 Session 的变更请求读取与动作 `changeRequestChecks`、`changeRequestCommits`、`changeRequestDiff`、`changeRequestText`、
  `changeRequestViewed`、`setFileViewed`、`changeRequestReview`、`submitReview`、`changeRequestReviewWrite`、`markReady`、`merge`、
  `setAutoMerge`、`rerunChecks`、`requestReviews`、`reviewerCandidates`、`updateBranch`。

不在表里的原生方法（`changeRequestStates`、`reviewLists`、`reviewCount`、`reviewRefresh`、`hostReadiness`、`providerHosts`、`extensions`、
`reviewActivity`、`reviewComment`、`reviewDiff` 等首参线字段不是 `sessionId`、或根本没有参数的方法）逐字由本地原生实现处理，
补丁不安装它们的替代方法。原生新增或改名一个 Session 作用域方法时，它不在表里就不被委托，仍是本地原生行为；这是显式更新清单的维护动作，
不是运行时探测或兼容回退。仓库新增 `scripts/check/check-forge-surface.mjs` 并接入根 `package.json` 的 `pretypecheck`：
它从当前安装的 rc5 生成 descriptor 核对表中每个方法存在、类别一致、首参线字段为 `sessionId`，且没有遗漏其他 Session 作用域 `direct` 方法。
原生 Forge 包不在生成产物中时检查失败，不允许跳过。`PATCHED_TERMINAL_METHODS` 式的“表是权威、计数不写进文档”保持。

**调用身份。** 本地适配器先解析本地 Session id 属于哪种目标：非镜像则原方法；镜像且已有远端 id 则用它；镜像草稿则按第 6 节取得远端 id；
已归档镜像只在 `worktreeCleanup` 的收尾窗口按映射解析。发往远端的 `sessionId` 永远是远端 id；本地 id、本地路径和本地 worktree 标识不出本机。
只替换首个 Session 参数为线字段 `sessionId`；其余业务参数以原生线形状原样携带，不重命名、不补默认值、不转码结构化值。

### 4.2 本地不进入 Forge 工作树状态机

本地原生 `ForgePanelController` 不为镜像 Session 运行。适配器只把网关调用转给远端；本地从不调用原生 `follow` 去建立镜像 panel，
也不触发其 `WorktreeCreations`。镜像日志重放出的 `plugin:client-ui-forge/worktree`、`plugin:worktree/created`、`plugin:worktree/entered`
是远端事实的本地投影，可以供原生投影读取，但不得驱动本地原生控制器为镜像做步骤前创建、挂起 inbox、写 request/cancel 或恢复目录。
镜像的本地提示只走现有远端 `sessionController.prompt → agent.followup/steer`，只有远端原生控制器及其真正运行中的远端 Agent 才挂起和创建。

`packages/local-plugin/src/remote/worktree.ts` 的 `installMirroredWorktreeRefusal` 继续安装，职责唯一：若本地某个原生调用错误地把镜像 Session
交给本地 `ctx.worktrees`，在碰本地目录前明确拒绝。它不是用户所见的功能开关；新路径上没有正常操作应触发它，测试必须证明创建、恢复、进入、退出、
工具调用与归档期间它一次也没有被触发。删除客户端 `packages/local-plugin/src/client/mirror-worktree-refusal.ts`
以及 [client/index.tsx](../../packages/local-plugin/src/client/index.tsx) 中对 `forgeFace` 的 `installMirrorForgeWorktreeRefusal` 调用、
`error.mirrorWorktreeUnsupported` 相关文案和对应单测；不保留开关或隐藏该 UI。

### 4.3 为什么不选另外两条路

- **B：本地原生控制器继续服务镜像，再代理 worktree 子状态或改客户端。** 它要在本地重建远端内存里的挂起、阶段、失败与等待消息关系，并让本地
  `agent/pre-step` 或本地服务去创建远端事实。`follow` 快照里的面板与其他字段来自另一端，两套状态必然在断线、双窗口、重试与归档时分歧。
  即使只转发低层 Git，也要处理远端执行语义与状态机同步，范围反而更大。
- **C：只给模型工具或终端 Git 命令。** 用户得不到原生开关、分支选择、进度卡、恢复与归档反馈；模型能用工具不等于面板功能完整。

## 5. 远端桥与窄协议

### 5.1 原生桥

`packages/remote-agent/src/forge.ts` 导出 `NativeForgeBridge`，由 `RemoteAgentService` 持有。它仿
[terminal.ts](../../packages/remote-agent/src/terminal.ts) 的 `NativeTerminalBridge`：动态取 `ctx.get('typertGateway')` 与
`ctx.get('connection')?.browserPeer`，并要求原生 `ctx.get('forgePanel')` 存在。任一缺失时桥不可用、不广告能力、不虚报可调用。
原生服务的取用放在每次调用时，服务热卸载后旧闭包不能继续使用。

一元方法用 `gateway.invoke({ namespace: 'forgePanel', method, args, peer, signal })`；流用
`gateway.stream({ namespace: 'forgePanel', method, args, peer, signal })`。`args` 以远端原生 Session id 填入生成的线字段，例如 `follow` 与
`requestWorktree` 的 `sessionId`。**不直接 new 或 import 原生控制器类，不复制其函数，不自己算面板状态。** 原生网关的 Session lookup、
严格参数 codec、owner peer 权限和返回值编码就是这些调用的路径；它们是否对 Forge namespace 全部成立是本规格第 13 节的待真机证明项，
实现第一片即验证，不得用绕过网关的本地推算掩盖失败。

健康能力 `forge.panel` 由 `RemoteAgentService.hostInfo()` 条件加入 `capabilities`，条件就是 `this.forge.available()`（原生 `forgePanel`、
`typertGateway`、owner peer 均存在）。它不承诺工作树可编辑；后者由原生 `ForgePanelState.worktree` 逐次回答。完整启用检查另见第 7 节。

### 5.2 新增的协议面

`packages/protocol/src/forge.ts` 定义并由 `routes.ts`、`index.ts`、`client.ts`、`validation.ts`（如需校验函数）重新导出：

```text
ForgePanelMethod = FORGE_PANEL_METHODS 中的 name
ForgePanelRequest = { method: ForgePanelMethod; args: Readonly<Record<string, JsonValue>> }
ForgePanelFailure = { code: string; message: string; details?: JsonValue }
ForgePanelOutcome  = { ok: true; value?: JsonValue } | { ok: false; error: ForgePanelFailure }
ManagedBundleEnsureResult =
  | { status: 'ready'; changed: boolean }
  | { status: 'restart-required'; changed: boolean; restartReason: string }
  | { status: 'unavailable'; changed: boolean; reason: ForgeUnavailableReason; message: string }

ForgeUnavailableReason =
  'manager-unavailable' | 'bundle-missing' | 'bundle-incompatible' |
  'native-failed' | 'runtime-missing'
```

`args` 是不含首参的对象；顶层键 `sessionId` 保留，调用者传入即 `request/invalid`，防止用第二个 id 覆盖所属 Session。其余内容交给远端原生网关的
严格 codec 校验，错误与原生调出同形。信封只做 JSON 可表示的校验，不重新实现 Forge 的参数规则，不丢失 `null` 与 `void` 的区别：
原生返回 `undefined` 是 `{ ok: true }`，原生返回 `null` 是 `{ ok: true, value: null }`。结构化值原样通过，不解析成 waypoint 自己的领域模型。

新增三条 agent 路线，加入 `AGENT_ROUTES`、`AgentRoute` 与 `RemoteAgentClient` 方法；路径统一由 `routes.ts` 基于既有 `AGENT_API_PREFIX`
构造（前缀字面量只在 `version.ts`，不散写 `/api/...` 字符串）：

1. `POST ${AGENT_API_PREFIX}/sessions/:sessionId/forge-panel/call`，服务方法名 `callForgePanel(sessionId, request, signal): Promise<ForgePanelOutcome>`。
   请求体是 `ForgePanelRequest`，`method` 必须属于表的 `call` 类。认证、解析与限额成功后 HTTP 200 返回 `ForgePanelOutcome`：
   原生成功和原生失败都在同一信封，后者保留原生 `code`、`message`、`details`。请求形状、未知方法、方法类别不符、未认证、超限、响应损坏仍是 waypoint 的普通失败，
   沿用 `RemoteProtocolError` 的现有代码与非 2xx 处理，不伪装成原生结果。请求体使用 agent 现有默认 POST 上限，不进入 `POST_BODY_LIMITS` 特例。
2. `POST ${AGENT_API_PREFIX}/sessions/:sessionId/forge-panel/watch`，服务方法 `watchForgePanel(sessionId, request, signal): AsyncIterable<JsonValue>`。
   请求体同上，`method` 必须属于 `stream` 类。原生 stream 的第一帧在写响应头之前拉取：若第一拉成功，响应 `text/event-stream`，每条原生帧是
   `event: frame` 加 JSON 数据，心跳用 `openSseStream(res, { cache: 'no-store', intervalMs: service.config.heartbeatMs })` 的 SSE 注释，
   沿用 `parseSseStream` 丢弃注释的规则；若原生在首帧前以 `RemoteError` 拒绝，HTTP 200 以 `application/json` 返回
   `{ ok: false, error }`。首帧后原生流异常、原生流结束或请求关闭就是结束该响应，不写自定义错误帧、不重试、不转成成功终态。
   协议客户端的异步生成器识别两类 200 响应，首帧前原生失败抛出带 `code` / `message` / `details` 的 `ForgePanelNativeFailure`（或等价具名错误，由本地适配器读取），
   成功后只逐帧产出 JSON。取消 `signal` 必须中止 HTTP 请求，从而关闭 agent 响应、中止传到原生网关的 `signal`，最终释放原生 follower。
3. `POST ${AGENT_API_PREFIX}/bundles/ensure`，请求体 `{ "bundle": "forge" | "timeline" }`，服务方法 `ensureManagedBundle(bundle): Promise<ManagedBundleEnsureResult>`；本规格中 Forge 使用 `{ "bundle": "forge" }`。它是连接期由本地 waypoint 驱动的维护操作，不进入 `FORGE_PANEL_METHODS`，浏览器不直接调用原生 `pluginManager`。它只做第 7 节的远端原生查询与协调，不重启自己；受管清单、Timeline 按需 reconcile 和手动关闭台账的统一说明见 [configuration.md](../usage/configuration.md) 与 [protocol.md](../internals/protocol.md)。

客户端 `packages/protocol/src/client.ts` 为前两条提供公开方法，仍只有一个经过认证的 HTTP 通道与一套超时、取消、SSE 解码；新增的方法不暴露通用
gateway 透传、任意 URL、任意服务名或任意 backend 方法。路线都归属一个远端 Session id；`worktreeCleanup` 的归档特例是唯一允许已不在活动镜像表中的 id。

### 5.3 原生失败必须原样回到浏览器

本地 `packages/local-plugin/src/remote/forge.ts`（`RemoteForgePanels`）把 `ForgePanelOutcome` 的原生失败分支转换成 DSH Gateway 认得的原生形状：
按 [mirror/refusals.ts](../../packages/local-plugin/src/mirror/refusals.ts) 的结构标记写 `name: 'RemoteError'`、`isDSHRemoteError: true`、
原 `code`、原 `message`、原 `details` 后抛出，不 import `dsh-typert-protocol` 的值，不按 `instanceof` 判定，不改写 message，不映射到 `gateway/internal`。
Gateway 的 `rpcFailure` / `remoteErrorOf` 会把它原码交给浏览器，原生 UI 因此仍能区分 `forgePanel/branch-exists`、名称非法、会话已开始或忙、
没有等待中的尝试、恢复失败、没有 worktree 等分支并显示原生文案。流首帧前的原生失败同样转换；首帧后的中断是流结束，不是伪造的失败终态。

只有故障不是原生调用的结果时才用 waypoint 自己的词表。`RemoteForgePanels` 抛出 `code: 'waypoint/forge-unavailable'` 的原生形状错误，
`details.reason` 为以下之一，`details.retryable` 说明用户重连是否有意义，`message` 是当次插件 UI 语言下的可操作说明（缺主机连接、去重连；
未启用 Forge 套件、可查看远端 Plugins 或为本主机开启 `autoProvision` 后重连；启用已保存但远端未运行，待重启或看远端日志；草稿物化失败，保留原文原因）：

`not-connected`、`capability-missing`、`ensure-not-ready`、`transport-failed`、`materialize-failed`。

`waypoint/forge-unavailable` 绝不冒充原生 `forgePanel/*` 代码。传输层断线或坏帧不重写成原生失败；其他未转换的协议错误保持协议错误。

### 5.4 流、取消与重连的归属

适配器是透传层：不缓存 `ForgePanelState`，不重排序帧，不去重进度，不在本地重算 editable/created。每次 `follow` 都是对远端原生控制器的新订阅，
其首帧是此刻原生状态。取消或关闭本地订阅只中止这条流及其上游，绝不自动调用 `cancelWorktree` 或 `stopCreation`，不改变远端创建、请求、等待消息或 worktree；
改状态只来自用户显式调用的原生方法。重连后原生客户端再次 `follow` 得到最新状态，不重放 request、不重新触发创建。
本地不做自动重连循环；流断开交给原生客户端已有的流生命周期与现有本地连接恢复机制，下一次打开成功说明远端权威仍完整。
同一个镜像被多个窗口同时观察时，每条流各自订阅同一个原生控制器，状态由远端串行化。创建中的 `stopCreation` 只中止当前尝试并保留请求与等待；
`cancelWorktree` 才让等待消息可在当前检出继续；`retryWorktree` 只在原生允许的 failed/stopped 状态成功。适配器不加锁、不排队、不替原生决定先后。

## 6. 镜像草稿在 Forge 面板打开时物化

`packages/local-plugin/src/mirror/service.ts` 的 `RemoteMirrorService` 是草稿状态的唯一所有者。草稿记录在 `#pendingBlanks`
（`PendingBlankSession`，含同一 `localSessionId`、目标主机、远端工作区与锚点、可选的预设/权限），匹配由现有 `mirrorFor(localId)` 完成。
物化仍使用现有 `materializeBlank(pending)` 的单飞机制：创建唯一远端 Session、经 `#ensureMirror` 挂载并复用同一个本地 Session id，
把首次提示前应收到的选择交给远端，然后由远端 Agent 接替。Forge 路径不另建远端 Session，不绕开该机制。

**触发。** 任何为镜像草稿委托的 Session 作用域方法都必须先经镜像服务的窄入口（新增 `remoteSessionForForgePanel(localId)`，
内部复用与 `remoteSessionForCommand` 相同的物化与 `catalogAddressFor` 地址解析）取得远端 id。正常界面里 `follow` 是第一个调用：
本地原生 Forge 在草稿页挂载即订阅，所以带 Forge UI 的客户端只要打开镜像草稿的会话页就可能触发真实远端 Session 创建，即使用户尚未发消息。
这是批准的取舍：“第一条提示前不创建远端 Session”的约束不适用于草稿页挂载 Forge 的情况，远端侧栏此后可看见这个空 Session。
物化并不等待用户点工作树开关，也不因工作区不是 Git 而推迟；非 Git 时原生 `follow` 只是返回不可用的工作树状态。

**单飞与先后。** 面板 `follow`、用户立即发送的第一条提示或创建请求、其他面板方法的并发调用全部加入同一 pending 的物化承诺，
最多创建一个远端 Session。已有远端 id 的镜像不重新物化。物化成功后本地 id 不变，`mirrorFor(localId)` 解析到新的远端 id；
尚未结算的调用在拿到 id 后重查当前映射再发往远端，不缓存已失效的 id。发送顺序由现有 Lazy agent 的首次 `#deliver` 与 `materializeBlank` 规则维持：
请求 worktree 的记录是远端的 Forge 记录，必须在远端 Session 已存在后由原生控制器写入；首条消息仍只投递一次，由远端原生逻辑决定是否等待创建。

**前置能力检查。** 只有确认该主机当前连接桥可用且 Forge 授权就绪时才启动物化：`autoProvision` 生效值为真时要求本次连接的
ensure 结果为 `ready`；为假时要求健康能力 `forge.panel` 已广告且实际调用可用。缺能力、ensure 未就绪或未连接时直接抛
`waypoint/forge-unavailable`（`capability-missing` / `ensure-not-ready` / `not-connected`），不创建远端 Session，也不把调用降给本地原生面板。
检查后能力若被远端热卸载，调用失败，已经创建的远端空 Session 按现有物化失败/收养语义处理；下一条提示或下一次同步不会产生重复 Session。

**失败与归档竞态。** 物化失败时返回可重试的失败，不把工作树请求交给本地占位锚点，不在本地写任何 `plugin:client-ui-forge` 或 `plugin:worktree` 记录；
若远端 Session 已创建而本地挂载失败，沿用现有规则留下可被后续同步收养的远端会话，不声称能删除（原生没有远端删除路线）。
远端创建在途时草稿被归档，遵守 `pending.abandoned` 与现有 promotions 判定：尚未成为真实镜像的草稿走既有放弃路径，不做远端 worktree 清理；
已经创建并挂载为镜像的只能走远端归档与原生清理。Forge 适配器不绕过这些判定，不因关页面自动撤回请求。

原生本地 DSH 草稿（用户先在本地工作区建好 Session，其 cwd 后来落进镜像锚点，等待首次提示由 `#promoteNativeDraft` 提升为新的镜像 id）
不是 `PendingBlankSession`，`mirrorFor` 对该 id 不存在。本规格不把它变成镜像草稿：它由本地原生 Forge 与本地 worktree 服务按现有原生规则处理；
提升发生后它是新的本地镜像 id，之后的 Forge 调用按第 4 节委托。不得仅因 cwd 相同就把这类本地草稿冒充镜像或在远端物化。

## 7. 远端 Forge 套件由连接期操作确保启用

### 7.1 启用对象与原生所有权

远端启用的是安装自带的官方 optional bundle `@deepseek-ai/dsh-experimental-forge-bundle`。它由 `dsh-official-bundles` 随 DSH 安装，
默认不在 `web` profile 的选中集合；其 `cordis.patch.yml` 引入 worktree、tool-worktree、forge 驱动、forge-session 与 forge-panel 等行。
waypoint 不执行 `pnpm add`、不编辑远端 profile 文件、不逐个选内部行。官方包缺失、版本不兼容或平台不满足时原生状态说明不可用，waypoint 只报告。

远端 `packages/remote-agent/src/bundles.ts` 的 `ManagedBundleEnsurer.ensure('forge')` 只调用当前进程中存活的原生 `pluginManager`（namespace `pluginManager`，
来自 `@deepseek-ai/dsh-plugin-manager` 官方 bundle）公开方法：`listBundles({ names: [FORGE_BUNDLE] })`、`setBundleEnabled(name, true)` 与可选只读 `listPlugins()`。
`pluginManager` 不存在时返回 `manager-unavailable`。它依靠原生方法校验、profile 文件锁、manifest 保存和热重载，不手写 `dsh.profile.bundles`。
这是不需要 Session 的维护调用，agent 直接取存活服务；有没有浏览器 owner peer 由 Forge 桥自己的 `available()` 判断。

**判定顺序与结果。**

1. `listBundles` 中目标为未安装、非官方/不可选或不兼容、原生报错：不改写，返回 `unavailable`（`bundle-missing` / `bundle-incompatible` /
   `native-failed` 并带原消息摘要）。`enabled` 只说明 manifest 选中，不说明服务运行。
2. 目标已启用、`NativeForgeBridge.available()` 为真、原生 `ctx.get('worktrees')` 已存在，且台账没有被用户手动关闭的记录：返回 `{ status: 'ready', changed: false }`。
   这是每次连接重入的幂等快路，不调用 `setBundleEnabled`，不写 manifest，不触发重载。若用户经原生 Plugins 页把 Forge 套件或必需行（`forge-session`、`forge-panel`、`worktree`）关闭，远端台账记 opt-out，之后返回 `{ status: 'manually-disabled', changed: false, site, message }` 且不再调用 setter；用户重新打开后下一次核对回到 `ready`。台账位置与丢失/损坏边界见 [configuration.md](../usage/configuration.md)。
3. 否则调用一次原生 `setBundleEnabled(name, true)`，让原生代码决定是否需要选择、保存或重载；已选中但服务未活时同样交给它协调。
   原生抛错或 `ChangeResult.application` 为 `failed`、`cancelled`、`overridden` 时返回 `unavailable`，`reason: 'native-failed'`，
   `changed` 取原生 `changed`，`message` 取原原因，不吞掉也不自行保存 profile。
4. 原生结果 `application: 'restart-required'`：返回 `{ status: 'restart-required', changed, restartReason }`，原因为原生
   `restartReason`/`pending` 给出的原因（如无 HMR）。agent 不重启自己；由本地连接协调器按 7.2 决定是否有界重启。
5. 原生结果 `applied`：原生可能已经热注册，也可能有延迟或只返回了警告。agent 在原生完成后检查存活服务；仍缺 `forgePanel`、Forge 桥或
   `worktrees`，且原生没有给出 `restart-required` 时返回 `runtime-missing`，不自行重启、不改写额外文件。`ready` 的必要条件是 Forge 桥
   `available()` 且 `worktrees` 存活，不只检查 manifest 的 `enabled`。

### 7.2 本地连接协调与一次有界重启

本地协调在 `RemoteDevelopmentService` 的连接路径中实现（可抽成 `packages/local-plugin/src/remote/forge-enable.ts` 并由 service 调用），
时机在现有 `#doConnect` 完成 health、`#reconcileAgentVersion` 与 `#reconcileModelEnvironment` 之后、报告连接成功之前。每个主机的授权取实际生效的
`#autoProvisionFor(record)`（主机记录覆盖全局），不是只看全局键。

**`autoProvision` 生效值为真时**，每次连接都执行一次 Forge 的 `/bundles/ensure` 检查；默认关闭且未被用户手动关闭的套件会被确保启用；若用户已在远端原生 Plugins 页把 Forge 关闭（或关闭其必需行），远端台账返回 `manually-disabled`，本连接**不会**重新启用它，也不重启。

- `ready`：记该主机本连接周期 Forge 处于可用状态，普通连接照常。已启用且运行良好的幂等快路不写、不重启。
- `restart-required`：套件的原生协调已保存状态。只有现有方式确实能自动启动或重启远端（`remoteStart` 为 `systemd` 或 `nohup`）时，
  才使用既有远端重启路径执行；`remoteStart: 'none'` 不代为启动，直接视为不可用并把“重启已保存的远端 DSH，然后重连”的原因显示给用户。
  可自动重启时，记录 `restartAuthorization: { reason, savedChanged, native }` 并触发一次既有重启与重连。授权按**连接周期**计：周期从用户显式连接/重连、
  或首次 provision 连接开始；由同一次自动重启或同一连接故障引发的自动重连仍属于该周期。周期内已用掉唯一一次自动重启后，再次得到
  `restart-required` 或重启后仍不可用就停止，结果为不可用，不向重启循环提供下一次授权。用户之后手动 Reconnect 或下一次显式 connect 是新周期，可再试一次。
  readiness 定时器、普通 health tick、流重连与部分 HMR 事件不调用 ensure、不形成新周期。
- `unavailable`：记录原因，不再次自动重启，不重装 agent，不清洗远端 profile。例如 `bundle-missing`、`native-failed`、`runtime-missing`、
  `manager-unavailable` 或 `restart-required` 但无法重启。原因是可操作的：套件缺失/不兼容、原生应用失败摘要、服务未运行需看远端日志等。

`manually-disabled` 与 `unavailable` 一样只限制本连接的镜像 Forge 委托，不使 host 连接失败；Forge 委托返回 `waypoint/forge-unavailable`，message 说明是用户关闭还是原生原因。

以上任一非 `ready` 结果都**不使 host 连接失败**：普通镜像、文件、终端与其他工具继续用。它们的后果只是本连接镜像的 Forge 委托不可用：
`follow` 和其他被委托方法回 `waypoint/forge-unavailable`，`details.reason: 'ensure-not-ready'`，message 说明刚才的原因，提示重连会再次尝试。
check 失败时不物化草稿。新连接的 ensure 重新核对，不缓存上次 ready；若前次失败但本次原生已可用，即恢复。

**`autoProvision` 生效值为假时**，协调器不调用 `/bundles/ensure`、不写远端台账或 manifest、不触发任何因受管套件而起的重启，也不卸载或改变已有选中。
镜像委托只由健康能力 `forge.panel` 与实际调用决定：远端已启用且原生运行的 Forge、worktree 与工具照常可用；未启用时调用得到
`waypoint/forge-unavailable`，message 告诉用户远端未启用 Forge 或没有可用配置，可考虑在远端启用或为该主机开启自动 provision 后重连。
远端已有但只保存未生效（正在等外部重启）的状态也按此：不自动重启，调用失败并说明。

不新增配置键、主机卡开关或远端 profile 记录。Forge 状态只活在本次连接内；连接断开时连同归档回执映射一起清理。启用结果永久留在远端 profile，
因此远端自己的 Web UI 也会看到该官方套件选中的普通结果；waypoint 不撤销它。

## 8. 失败、并发与恢复的边界

- 原生值就是结果。所有失败以第 5.3 节回原码；本地不把失败吞成成功，不把 `requestWorktree` 的校验或冲突移到本地，不预判创建成功。
- 远端原生串行化多处并发与重入；本地唯一额外的串行化是草稿物化单飞。两个窗口看到同一原生进度，不各自建 worktree 或 Session。
- 创建使用源仓库的 HEAD、本地 commit/branch/tag 或指定的远端跟踪分支。未提交的源改动留在原检出，不复制进新工作树；只有 `fetch: true` 且来源是
  `refs/remotes/<remote>/<branch>` 才只抓取那个分支，不带 tags，失败不创建。已有同名分支或目录失败由原生报告，waypoint 不自动改名重试。
- 原生失败可能保留已分配的新分支或目录，原生不自动清洗；本规格不添加清理。原生 `restore` 在分支仍在时检出它，分支消失时在记录的
  `baseCommit` 重建分支，返回原生 `branchRecreated` 语义；它**不恢复未提交改动**，可能丢失这些内容，这是原生恢复的后果，不是本规格的 bug。
- `stopCreation` 保留请求与等待，`retryWorktree` 在 failed/stopped 后使用原生 fetch 选项重试，`cancelWorktree` 撤回请求和失败尝试，
  `continueInProject` 回到来源检出；前置条件不满足时原生拒绝，waypoint 不重发其他动作。
- 断线不结束远端 Agent 或原生维护创建，不改变远端事实。重连后状态来自新的 `follow`；没有本地缓存能报告过期完成。流断开后适配器不自行重试；
  原生客户端重开订阅或用户重连才重新观察。远端外部删除目录时缺目录由原生状态判断与恢复，waypoint 不轮询本地目录冒充远端。
- 日志重放受现有窗口与同步规则限制；`plugin:worktree/created`、`plugin:worktree/entered` 与 `workspace-root/change` 在重放窗口内驱动现有工作目录、
  文件与终端路由。窗口外的历史本地投影可能缺少这些记录，但本地不是 worktree 权威；原生 `follow` 的当前状态仍回答面板，工具与目录在远端真实执行。
  不为此新增第二份 worktree 登记或跨历史扫描。
- 原生 `enter` 只进入池内已登记工作树、不写 Git；`exit` 按记录逐层返回；它们通过远端 `workingDirectory.set` 与 `workspace-root/change` 生效。
  归因 TTL、误写拒绝与快照回放按现有文件/终端机制执行，由真机验收覆盖。

## 9. 归档清理的真实删除与延迟回执

**归档仍是远端事实优先。** [remote/archive.ts](../../packages/local-plugin/src/remote/archive.ts) 对镜像先归档远端 Session，远端成功才删本地影子。
原生 rc5 的 `WorktreeReclamation` 在 `workspaceRegistry`、`sessionQuery`、`sessions`、`workingDirectory` 存在时安装；收到归档后对**本 Session 创建且
未 fork 继承、干净、没有仍引用它的活动 Session** 的池内已登记 worktree 运行原生 `git worktree remove`（不带 force，不删除分支），广播
`worktree/cleanup` 的 `scheduled` / `retained` / `removed` / `failed`。默认 `retainOnArchive = false`。这意味着归档镜像确实会删除远端干净自有工作树目录
及其登记，用户在该目录中未提交的改动无了；保留分支不等于保留工作树。实现沿用原生全部条件、远端 `Plugins` 或 Forge 面板对 `retainOnArchive` 的设置及原生原因，
不自行决定“镜像不删”或其他不同策略；脏工作树、继承、仍被引用或设置为保留时保留，部分失败报告失败。

**本地影子的删除不删除原生反馈。** 原生 Forge 客户端在浏览器侧监听 `workspace/archive-notice`、`workspace/sessions-archived` 等生命周期钩子，
调用 `ctx.remote.forgePanel.worktreeCleanup(sessionId, null)`，若为 `scheduled` 再带同一 `revision` 等待直到终态，并通过原生
`workspace/archive-followup-failed` / `workspace/archive-followup-settled` 等提示报告。镜像归档成功后本地 Session 行已删除，直接查 `mirrorFor(localId)`
会落到非镜像或未知。因此适配器必须保留**归档清理回执映射**：

- 本地归档路径在远端归档已确认成功、准备移除影子时，把 `{ localSessionId → hostId, remoteSessionId }` 原子交给当前订阅的 Forge 适配器/连接状态；
  影子与活动镜像映射随后按原流程删除。映射不进入会话日志、不发送给远端、不持久化到磁盘。
- `worktreeCleanup(localId, revision)` 查活动镜像失败后查这张表；把 `worktreeCleanup` 与原生 id 一起发往 owning host 的原生控制器。
  原生控制器对已归档 Session 的回答原样返回，包括 `null`、异步 `scheduled` 与带 `revision` 的后续等待。适配器不轮询本地、不猜清理时机、不合成结果，
  也不按影子是否存在决定能否转发；`revision` 与 `sessionId` 同属一次查询，不丢失或改写。
- 条目在该主机连接断开或适配器停用时清除。未断开期间保留到注入对象销毁，因为原生客户端可能重开归档提示或另一个窗口稍后再问。它是回执路由，不是 worktree 状态；
  只有 `worktreeCleanup` 在归档后使用它。活动镜像 Session 仍走活动映射。无原生清理服务时原生回答 `null`；传输失败时本地回 `waypoint/forge-unavailable`
  （`transport-failed` / `not-connected`），原生钩子的 catch 不把失败说成清除成功。
- 用户可见的清理结果由原生钩子产出。验收打开真实原生界面确认镜像归档确实触发它们；若镜像归档未触发某个原生钩子，修正归档集成的发布方式让原生钩子收到，
  不另做一套 toast 或“清理已安排”假象。影子删除后若等待请求失败，必须能看到可操作失败/保留原因，不能静默当成功。归档本身失败仍必须失败并保留本地镜像。

## 10. 安全边界

- 新路线与现有 agent HTTP API 同源，使用同一认证令牌、主机归属检查、协议版本门与请求体限额；不新增旁路端口、未经认证的 SSE 或浏览器到远端的直接连接。
  Forge 原生调用用 agent 已持有的 owner peer 与原生网关的权限判定，本地适配器不自行扩大可访问 Session。
- 只允许 `FORGE_PANEL_METHODS` 中的名称与类别；路线首参为单个镜像的远端 id；禁止顶层 `sessionId` 参数覆盖、任意 namespace、任意原生服务或任意 URL。
  `/bundles/ensure` 只协调 `MANAGED_REMOTE_BUNDLES` 登记的精确受管键；不接受调用者指定任意包名、安装或命令。
- 两类用户数据不混写：原生结果与失败只流经新信封；本地不把远端内容写 `plugin:*`，不把本地 Session 记录发给远端原生控制器来“模拟”远端日志。
- 日志只记主机 id、方法名、阶段与原生错误码/消息摘要，不记认证令牌、私钥、完整 prompt 或结构化 Forge 请求体；SSE 响应不缓存（`no-store`）。
  敏感内容由原生 Forge 自己的可见性规则约束，waypoint 不新增持久副本。
- 不把本地 `fs`、`subprocess`、沙箱或 `gitExec` 变成通用代理。`installMirroredWorktreeRefusal` 与本地 Forge 适配器不写任何路径或 Git 配置。

## 11. 实施改动落点

以下按子系统列出职责与现成接入点；未列的文件不为此改动。测试与相关机制文档随同一变更更新；拒绝文案与过时描述同时改写，使页面只描述最终实现。

| 子系统 | 改动与落点 |
|---|---|
| `protocol` | 新增 `src/forge.ts`（方法表、信封类型与运行时校验、`ForgePanelNativeFailure` 或等价错误）；`routes.ts` 加三条路线与解析；`client.ts` 加 `callForgePanel`、`watchForgePanel` 与 ensure 调用；`hostInfo` 能力类型加入 `forge.panel`；协议导出清单随生成检查更新。 |
| `remote-agent` | 新增 `src/forge.ts`（`NativeForgeBridge`）与 `src/bundles.ts`（`ManagedBundleEnsurer`、原生结果分类与手动关闭台账）；`service.ts` 持有桥与 ensurer、实现路线与能力广告；`http.ts` 处理 JSON 信封与首拉先于响应头的帧流；不改 `POST_BODY_LIMITS` 默认上限，不扩 `remote/fs` 类似适配。 |
| 本地适配 | 新增 `remote/forge.ts`（`RemoteForgePanels`：调协议客户端、可用性、原生失败形状与 `waypoint/forge-unavailable`）；新增 `remote/forge-controller.ts`（`installRemoteForgeController` 方法补丁）；`index.ts` 安装并在注销时恢复；`mirror/service.ts` 加 `remoteSessionForForgePanel` 并复用 `materializeBlank`；`remote/archive.ts` 交回执映射。 |
| 连接启用 | 新增 `remote/bundle-enable.ts`（统一 `ManagedBundleEnableCoordinator`；`remote/forge-enable.ts` 仅作旧类名兼容导出）：连接成功前按主机 `autoProvision` 调 `/bundles/ensure`、维护本连接周期各受管套件共用的一次重启授权、保存仅限本连接的 Forge 结果与原因并尊重远端 `manually-disabled` 台账；`service.ts` 的 `#doConnect`、现有远端重启路径与显式/自动重连入口配合，使重启、断线和 health tick 的周期归属正确。不改 SSH 发现、安装器或远端 unit 生成。 |
| 移除拒绝 | 删除 `client/mirror-worktree-refusal.ts`、其在 `client/index.tsx` 的 `forgeFace` 安装与 `client/locale.ts` 的相关键；移除 `client/` 对应测试。保留并更名/注释 `remote/worktree.ts` 的服务端安全网职责，测试断言其正常路径不触发。 |
| 原生服务侧不改 | 不改 rc5 官方 Forge、worktree、tool-worktree、plugin-manager 或 HMR 源码/包；不增加对它们内部类的复制或 fork。 |
| 测试与工具 | 新协议与桥单测、`packages/local-plugin/test/node/` 的适配/物化/启用/归档测试、更新替身与测试删除；新 `scripts/check/check-forge-surface.mjs` 与测试，接根 `pretypecheck`；真实主机场景按第 12 节新增或扩展 `scripts/acceptance/scenarios/` 与驱动。 |
| 文档 | 改掉 [files-and-terminals.md](../internals/files-and-terminals.md) 中镜像 worktree 被拒绝的论述；在 [protocol.md](../internals/protocol.md) 写三条路线、信封与错误表并让导出/路线门禁通过；同步 [architecture.md](../internals/architecture.md)、[sessions.md](../internals/sessions.md)、[local-state-ownership.md](../internals/local-state-ownership.md)、[session-adapters.md](../internals/session-adapters.md)、[usage/operations.md](../usage/operations.md) 与配置说明中涉及的现状；页面只描述最终实现。 |

## 12. 测试与证据

层级沿用仓库规则：真实主机 rc5 的原生 UI 场景是用户可见行为的最终证据；真实主机无页面端到端验证传输与授权；针对真实本地服务/原生桥配替身传输的单测验证路由、
状态分类与并发边界；纯替身只能验证信封和映射这类不依赖主机的部分。低层通过不声称高层成立。

**真实主机要求。** 每次运行本地插件与远端 agent 是同一构建（验收 `certify` 的同一构建规则），远端是安装的真实 rc5 `dsh web`，
使用临时隔离 `DSH_HOME` 与 `/tmp` 中的测试 Git 仓库、裸 origin/工作目录，`remoteStart: nohup`（有外部监督），不碰生产 profile。
需要 `autoProvision: true` 的场景用专用主机并声明 `requires.pluginConfig.autoProvision: true`，允许替换 agent 和一次自动重启。
测试模型用现有脚本化本地 provider，工具结果、文件与终端通过真实远端执行。不手改任何 `~/.dsh`。真实主机不可达时在交付中明确标为未验证缺口，不能以单测替代。

### 12.1 真实主机 UI 验收矩阵

| # | 场景与操作 | 必须观察到的证据 | 证明的规则 |
|---|---|---|---|
| A1 | 全新临时 `web` profile，`autoProvision: true` 连接 | 远端原生 `pluginManager.listBundles` 显示官方 Forge bundle 选中；Forge/工作树服务存活；manifest 经原生保存；记录是否重启及其次数。断开重连同周期/新周期幂等，不再写与重启。用户在远端原生 Plugins 关闭套件后，下一次重连得到 `manually-disabled`、不调用 setter、不重启，原生页重新打开后才恢复 `ready`。 | §7.1–7.2 启用、幂等与每次连接确保、一次授权 |
| A2 | `autoProvision: false`，远端未启用；以及远端已启用运行后关闭自动 provision | 前者远端 manifest 字节不变、无重启、普通镜像/终端正常，镜像 Forge 显示明确未启用原因且不创建远端草稿；后者已启用的原生 worktree/面板照常使用，原生关闭不被 waypoint 重新打开或卸载。 | §7.2 授权边界，无本地 fallback |
| A3 | 远端原生明确报 `restart-required` 的路径（无 HMR 或真实返回该结果），开启 `autoProvision`；另测 `remoteStart: 'none'` 与重启后仍失败 | 仅对受管启动执行一次重启，同一连接周期自动重连不再重启，第二次仍不可用显示原因；`none` 不执行重启只提示；重启后可用时正常委托。 | §7.1–7.2 有界重启、周期与失败 |
| B1 | 真实 SSH 主机上镜像一个临时 Git 仓库，新建镜像草稿仅打开会话页让原生 Forge 挂载，不发送提示；随后输入一条提示 | 打开即出现唯一真实远端 Session 且本地 Session id 不变、本地无新文件/目录/Git 记录；提示只投递一次、仍归属同一远端 Session；若远端不可用/无能力，不物化并看到可操作失败。 | §6 物化触发、单飞与能力前置 |
| B2 | 草稿面板打开与立即输入提示/点工作树开关并发、再关页重开；物化中归档草稿 | 最多一个远端 Session、一条用户消息；关页/重开不重复物化或创建；既有归档/放弃与收养规则仍成立，无 waypoint 写的本地 `plugin:*`。 | §6 并发与归档竞态 |
| C1 | 在草稿页用原生 Forge 开关：当前 HEAD、指定新分支名、远端跟踪分支允许 fetch 与不允许 fetch；检查真实目录和分支 | 原生开关、命名框、阶段卡真实出现并由原生状态驱动；远端只在池内创建约定分支与目录；源未提交改动未复制且保留；不允许 fetch 时远端跟踪来源结果真实遵从原生；本地锚点无 worktree、无 Git 变异。 | §4–5、§8 原生值、执行地点与远端授权 |
| C2 | 创建时产生失败：已有同名分支/目录、非法名称、Git 失败（只读池或有效替代），再停止/重试/换名/撤回 | 原生失败类型与文案可见、不假装成功；首条消息在创建期间等待、失败/停止后不丢不重复；原生重试、改名、撤回与离开行为正确，唯一原生控制器记录正确；正常路径本地安全网零触发。 | §5.3、§8 错误保真、挂起与并发、移除拒绝 |
| D1 | 在远端 worktree 中由模型调用原生 `worktree_enter` 进入已有登记子 worktree，再 `worktree_exit` 逐层返回；调用 `continueInProject` | 模型工具结果来自远端；文件读写、终端 cwd 与 Forge 面板指向正确远端目录；嵌套退出按原生顺序；来源仓库根恢复后面板状态一致；本地无 worktree 操作。 | §8 进入退出、工具与本地投影 |
| D2 | 远端删除已登记工作树目录后，在同一原生面板用恢复卡；分别覆盖分支仍在和分支已删除；恢复前写入未提交文件 | 分支仍在时真实远端目录恢复；分支消失时在记录的 base 提交重建同名分支；未提交内容按原生未恢复并可从界面/错误得知；原生恢复失败显示原码或原因；留在原项目仍工作。 | §8 恢复与真实丢失风险 |
| E1 | 归档一个干净、本 Session 创建、无其他活动引用、`retainOnArchive` 默认的镜像 worktree 会话；观察真实远端 | 先确认远端归档成功再见证本地影子删除；远端 worktree 目录与登记真实删除、分支保留；原生清理通知链显示 scheduled 到终态 removed/无操作；本地 id 已不在活动映射仍能查到回执。 | §9 原生清理、影子后回执 |
| E2 | 同 E1，工作树未提交改动、fork 继承、仍被另一个活动 Session 引用、远端 `retainOnArchive=true`、原生清理失败（只读/权限或有效替代），以及远端归档尚未完成/失败 | 各条件真实保留或失败，不误删；原生归档提示显示保留/失败或成功，没有使用本地假清理；异步 scheduled 后失败/保留仍能通知；远端归档失败时本地影子保留且可见失败。 | §9 保留条件与延迟反馈 |
| F1 | 真实 UI 在 C1/D1 的创建过程中断开隧道再恢复、双窗口同时跟随并重复点击、关闭面板再打开；原生删除后的恢复流首帧 | 远端创建继续且只有一个；重连后原生显示当前真实状态，request/行不重放不重复建；断开流不撤回/停止远端；首帧失败、取消和 owner peer 授权错误按原生/waypoint 边界显示，无本地伪进度。 | §5.4 流、取消、重连与并发 |
| F2 | 同一本地桌面回归普通原生本地 Session 的本地 worktree 全流程 | 本地不与远端混淆，仍由本地原生服务执行，原方法保留按调用 `this`；部署此构建后证据与未改路径一致。 | §4.1 非镜像保持原生 |

证据记录包括场景标识、同一构建的两端版本、远端 DSH_HOME 为临时目录、原生 UI 截图/页面观察与原生工具输出、远端 `git worktree list --porcelain` 与分支库查询、
清理状态与 `plugin:*` 归属。敏感值不入库。矩阵中每个“是否观察到”的最终层是上述场景，不能由第 12.2 节替代。

### 12.2 可执行检查与单测

- `protocol`：`FORGE_PANEL_METHODS` 不含全局方法；`sessionId` 保留键拒绝；call/stream 类别错配拒绝；`undefined` 与 `null` 区分；坏 JSON/坏信封/坏帧拒绝；
  原生失败三字段完整；SSE 注释被丢、原生帧原样；取消传入信号。生成的导出检查和新增 `check-forge-surface.mjs` 全绿。
- `remote-agent`：用真实桥逻辑与替身原生网关和 manager 验证 `available()` 的三项条件、每次调用动态取服务、invoke/stream 的 namespace/peer/args/signal、
  首拉失败转信封而首帧后失败只关流、取消只中止订阅、ensure 的 fast path 不调用 setter、未启用/已选中未活走 setter、`applied` 后缺服务为 `runtime-missing`、
  `restart-required` 不自行重启、原生失败分类不吞错。真实网关与原生 controller 的调用只在真实主机层证明。
- `local-plugin`（真实本地服务/适配器加替身传输）：非镜像保留原方法调用 `this` 与原样返回；镜像不触原方法；每个表项按 wire 映射到远端 id，归档映射只服务 cleanup；
  原生失败重建为 Gateway 认可的原生形状，不改 code/message/details；只有 waypoint 自身故障用 `waypoint/forge-unavailable`。
- 草稿并发测试在镜像服务真实单飞逻辑上通过受控物化延迟观察 `follow` 与首条提示/归档同时发生；证明只创建一个远端 Session、同 id、失败不落到本地占位锚点。
  启用协调器单测覆盖按主机覆盖全局、每次连接重查、自动重连沿用已消耗授权、手动 Reconnect 新周期、`none`、连接失败时仍保留普通连通与原因。
  归档映射测试证明影子删除后 `worktreeCleanup(local, null)` 与 `revision` 都发往原远端 id，断开清空，不用本地目录推断。
- 删除后的测试清单：客户端不再安装拒绝守卫也不含相关 locale 键；服务端 `installMirroredWorktreeRefusal` 的替身测试保留为安全网但正常委托路径断言未调用它；
  移除声称“镜像 worktree 有部分支持”或“拒绝是最终功能”的旧期望。
- 文档门禁：`node scripts/check/check-docs-links.mjs`（三索引都列出本规格与实施后页面）、`check-doc-symbols.mjs`、协议导出清单测试；实施验收按 AGENTS 顺序
  `pnpm install`、`pnpm build`、`pnpm typecheck`、`pnpm test`。本规格落盘只运行文档相关门禁，不声称代码测试已运行。

## 13. 依赖、假设、待证明项与未决

**已作出的决定。** 方案 A 的整面板 Session 作用域委托；镜像草稿随 Forge 面板挂载物化；`autoProvision` 生效值为真时每连接确保远端受管官方可选套件（Forge 与按条件时的 Timeline）且每连接周期所有受管套件共用最多一次有界自动重启；手动关闭优先，见统一策略 [configuration.md](../usage/configuration.md)；
保留原生归档清理真实删除并回传结果。用户还要求此实现彻底、只描述最终实现，不保留兼容分支或历史叙述。

**依赖与假设。**

1. 本地与远端由同一仓库构建、安装与部署；远端 DSH 是 rc5 或本规格适配的当前发布，Forge、worktree 与 plugin-manager 是安装自带的官方包，不自装或 fork。
   不承诺任意旧 DSH 或任意未来 rc 的签名不变；原生签名变化由 `check-forge-surface` 与真机验收暴露，更新表是显式适配。
2. 原生 Forge 面板及 worktree 工具已经在远端经 `sessionController.prompt` 运行：`@Remote` 直接方法由 owner peer 走原生网关可被调用，生成线字段与 Session lookup 能解析，
   原生 `follow` 在拥有该 Session 的进程给出正确首帧；原生 `WorktreeCreations`、归档 `WorktreeReclamation` 已按源码实现并保持启用。
3. `dsh web` 的正常 profile 组合启用原生 `pluginManager` 与 `hmr`，`pluginManager.setBundleEnabled` 的 `ChangeResult.application` 准确描述保存与热应用；
   HMR 是否立即注册全部服务、何时必须重启由第 7 节两个分支处理，不假设总能热加载。
4. 原生 `workspace-root/change` 与工作目录已有路由让远端 worktree cwd 的本地文件、终端、终端归属和转录跟随；若真实主机暴露某条路由只在锚点解析，
   实现必须按远端真实 cwd 修正该路由并以验收证实，不在本规格另设本地执行。
5. 镜像归档会触发原生客户端现有的归档通知与 `worktreeCleanup` 钩子，或有单一集成点可使其触发；这是真实主机验证项，失败时修集成，不加第二套通知。

**待真实主机证明，不能写成已成立。** 本规格的证据仅来自 rc5 安装源码的只读核对与现有仓库单测/适配代码；没有运行真实主机、rc5 Web UI 或 HMR，也没有新增实现测试。
首批必须实测：真实安装版 `web` profile 在首次连接时的 bundle 选择、`applied` 与 `restart-required` 的实况及重启后存活；`forgePanel` 的 Session lookup 与所有表内方法通过
`NativeTerminalBridge` 同形的 owner-peer `invoke/stream` 可调用、取消释放、原生错误穿过我们的信封后 Gateway 仍认；镜像草稿 `follow` 触发的物化真实只留一个会话；
工作树 cwd 在本地文件/终端路由的完整归因；真实归档钩子调用与产物清理时点。在完成这些之前，交付只能写“待实施/待验收”，不能称功能已支持。

**未决**：无（0 项）。错误文案的具体中英文句子由实现的 locale 资源决定术语合法性，不改变上面的语义；原生清理实现细节与原生同步规则不重新设计。

## 14. 实施切片与完成定义

首个可独立验证的垂直切片是**只读委托 + 启用生命周期**：协议 `forge.ts`、三条路线、agent 桥与 `forge.panel` 能力、本地 `remote/forge.ts`、`remote/forge-controller.ts`
安装（先接 `follow` 的透传，允许清单/其余方法随切片二补齐）、连接期 ensure 与一次授权、客户端拒绝移除。用真实主机 A1–A3 与只读 B1/F1 `follow` 证明原生网关授权、
流首帧、取消与启用实况，不改动任何工作树。它不依赖草稿物化或清理映射，能最早推翻第 13 节假设 2–3（此时用已有真实镜像 Session 测只读流）。

第二片是**草稿物化与全部 Session 作用域工作树动作**：物化入口与单飞竞态、原生 C/D/F1 场景，证明真实创建、等待、重试、恢复及 cwd 跟随。第三片是**归档回执与文档、全量回归**：
影子后清理查询、E1–E2 与本地回归 F2、删尽过时拒绝文档与断言并运行 AGENTS 全部门禁。

完成定义：真实主机证据覆盖第 12.1 节全部矩阵并有可复查记录，第 12.2 节检查通过，机制文档只描述最终实现，仓库中不存在镜像 worktree 的本地执行、兼容回退或客户端拒绝伪装成功路径，
四项批准行为全部由原生 UI 可观察。未运行的真实主机矩阵是未完成项，不以单测或设计已批准代替。
