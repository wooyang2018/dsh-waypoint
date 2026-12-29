# 下行适配：命名空间、桥与斜杠菜单

这页写给要改 adapter 的人：一个镜像会话的每一次写操作该不该打到远端、由谁打、打不到时说什么，以及远端的状态怎么写回本地。协议线上契约见 [protocol.md](protocol.md)；本页不重抄路由表。

## 本页导航

这页是**一个命名空间一个命名空间地**回答「这个调用该不该到远端去」。按你要改的东西查：

| 层 | 节 | 一句话 |
|---|---|---|
| 门面怎么装进去 | [§2](#2-门面注册进-agents-之后的三种结局) | 注册之后有三种结局，只有一种是「什么也不做」 |
| 分类总表 | [§3](#3-remote-命名空间分类表) | 哪些命名空间转发、哪些拒绝、哪些留本地 |
| 下行写 | [§4](#4-下行提示模型与取消) · [§5](#5-附件收据不能转发) · [§6](#6--的所有权规则) | 提示与取消、附件为什么不能转发收据、`@` 归谁 |
| 两个桥 | [§7](#7-审批桥approvalbridge) · [§8](#8-提问桥questionbridge) | 审批与提问各自的认领、重放与拒绝 |
| 呈现 | [§9](#9-斜杠菜单与命令执行) | `/` 菜单与命令执行由谁回答 |
| 表外边界 | [§10](#10-分类表之外的入口与现行边界) | 不经 Remote 命名空间的写入口、两层边界与真正限制 |
| 证明层次 | [§11](#11-各入口的观察层次) | 每一类事实由哪一层约束或观察 |

## 1. 这页回答什么问题

一个镜像会话在本地是"真的"会话——它在 `sessions` 里有记录、在侧栏有一行、在 Agent 注册表里有一个 Agent。这个真实性有两个后果，一个让人安心、一个危险：

- 安心的那个：UI 的每条既有路径都能用，因为没有任何东西被替换成"镜像专属"的实现；
- 危险的那个：本机每一个以 `Agent` 为接收者的服务都会**接受**这个 Agent，然后为一段跑在别处的对话读写这台机器的状态。

本页处理第二个后果。它分成三层，加一节表外边界：

1. **分类**（§2、§3）：哪些 Remote 命名空间该转发、哪些该拒绝、哪些本地答就是对的。
2. **下行写**（§4 到 §6）：提示、附件（含反方向的拉取）、`@` 引用这三条写路径各自的规则与理由。
3. **两个桥与呈现**（§7 到 §9）：审批、提问，最后是斜杠菜单与命令执行——最后这一节看起来是读，实际上决定了"命令在哪台机器上跑"。

最后一节（§10）列出分类表**结构上覆盖不到**的入口与边界：不经 Gateway 的进程内写入、按实例/路径改写的 host 服务，以及真正保留下来的限制。

这几条路径有一个共同的判据，先说在前面：**凡是把远端日志当成事实来写的东西，都必须打到远端；凡是在本地读一份投影就能答对的，就不该打过去。** 判据不是"这个调用看起来像读还是像写"，而是"答案的主人是谁"。`goals.get` 是读，但答案的主人已在重放里到达，所以本地答；`job.list` 是读，但名册只存在于宿主机进程，所以必须转发；`job.kill` 是写，而停一个远端作业需要拥有它的注册表，所以转发给宿主机，不在本地假装成功。这三档策略的分界不在动词上。

读这一页之前建议先看 [sessions.md](sessions.md#3-门面-agentremotemirroragent) 的门面 Agent 一节：那里解释了门面为什么存在、它实现了哪些方法，以及它为什么不绑预设。

## 2. 门面注册进 agents 之后的三种结局

把门面登记进本地 `agents` 注册表有一个容易忽略的后果：**本机每一个以 `Agent` 为接收者的 Remote 服务都会接受它**，因为 `agents.get(id) === agent` 为真，各家服务自己的 `assertLive` 式守卫因此通过。服务随后为一段跑在别处的对话读写**这台机器**的状态。只有第一种不加适配也可以接受：

- **读是对的**，因为事实是通过重放的事件日志到达的——todos、权限预设、计划模式、agent 预设、模型选择、`goals.get`；
- **读是错的或空的**，因为那个事实只存在于远端进程里——作业名册、Team 状态、Schedule；
- **写本地成功却永远到不了远端**——这是数据丢失陷阱，因为本地状态不只是"以后会丢"，它**现在就是错的**，而且会驱动行为：目标变更、Team 模式、子代理控制、消息反馈。现已适配的路径会转发给拥有该会话的宿主机，或在不能安全执行时具名拒绝；`installSurfaceEnforcement` 对策略为 `forward`/`refuse` 或寻址可证的操作提供镜像侧的 fail-closed 兜底，所以适配器缺失或失效时同样具名拒绝而不是回落原装。本地会话仍原样委托。

第三条是这一整套分类存在的理由。它特别难发现，因为没有错误、没有警告、也没有"待同步"标记——一次成功的本地写入，UI 立刻反映，用户以为事情做完了。它在几天后某次重建时才消失。

`packages/local-plugin/src/remote/surface-manifest.ts` 把这套分类**写成数据**：每个 Remote 命名空间一条，外加每个与其命名空间默认策略不同的操作一条。各 `remote/` 适配器是已分类路由的执行侧；`packages/local-plugin/src/remote/surface-enforcement.ts` 的 `installSurfaceEnforcement` 是未接管与失效态的兜底。它读取活着的 Typert 描述符的 `service`、`implementation` 与参数元数据：对 `forward`/`refuse` 端点和可证明寻址的未分类操作，只在目标会话属于镜像或无法排除镜像时 fail-closed；已证明的本地目标照常走原方法，`delegate` 与 `local-view` 不拦截。`replaceMethods` 为识别适配器认领维护认领记录，适配器正常接管时 guard 透明，适配器失效或卸载后 guard 重新生效；服务和描述符晚到、替换或卸载时按 Cordis 通知与 Typert 订阅重扫。全新命名空间仍由启动告警点名，而未分类的 Agent/会话寻址操作即使策略表未登记也会在该命名空间仍安全可判定的镜像调用上具名拒绝。

策略词只有四个（`MirroredPolicy`，`packages/local-plugin/src/remote/surface-manifest.ts`）：

| 策略 | 含义 |
|---|---|
| `delegate` | 原样调用本地实现。要么本地答案本来就对（重放的投影），要么另一个适配器拥有路由（`terminal`、`workspaceFiles`、`fileReferences`、`skills`、`commands` 等） |
| `forward` | 把操作交给拥有这个会话的宿主机，再让重放的事件更新这边 |
| `refuse` | 用一个具名失败（或一条空流）作答，而不是写一个属于远端进程的状态 |
| `local-view` | 这个值是**这台机器** UI 的偏好，所以故意留在本地 |

`packages/local-plugin/src/remote/namespaces.ts` 是各具名适配器的执行侧。**没有列出的操作保持原装行为**，除非它属于已适配命名空间下可证明寻址到 Agent/Session 的未分类操作——那类操作由 `installSurfaceEnforcement`（`packages/local-plugin/src/remote/surface-enforcement.ts`）在目标属于镜像或无法排除镜像时具名拒绝（`mirror/unsupported`，`ui` 键 `error.mirrorUnclassifiedOperation`）；已证明是本机的目标仍走原装实现。全新命名空间由启动时的 `reportUnclassifiedNamespaces` 告警点名，这正是"新命名空间是一次遗漏而不是一次决定"的原因。`MIRRORED_REFUSALS` 只登记需要具名拒绝的端点（`subagents/selectModelByUser` 在缺少专用转发端口时使用），`ENDED_STREAM_ENDPOINTS` 登记以空流结束的 `toolResults/watch`。

### 两条被测试钉住的性质

- **拒绝是一个具名错误。** 每一次拒绝都是一个 `LocalError`，码为 `mirror/unsupported`、`retryable: false`、并带自己那个来自 `messages.ts` 的 `ui` 键，所以文案点名了操作、也说清了该去哪里做。DSH 的 gateway 只把一个错误的 `message` 带过 Remote 边界，所以今天可见的拒绝文字就是那条 message；`ui` 键是客户端格式化器用来本地化的东西。
- **缺少能力的 agent 与断连宿主机以同样的方式失败。** 两者都意味着远端状态无法到达，所以两者都**拒绝**：写操作说它哪儿也没发生（`mirror/unsupported` 带既有的"重装 agent"键），读操作报告失败而不是答一个空列表。回退到原装本地实现正是这套分类要消除的分歧——一个本地目标横幅与一份自信的空名册，恰恰是用户会据以行动的两个错误答案。

### 运行时的告警与强制兜底

分类的运行期告警由 `reportUnclassifiedNamespaces`（`packages/local-plugin/src/remote/namespaces.ts`）负责：它读本机活着的 `typert` 注册表，对 Agent、Session/请求 id 与直接寻址的所有描述符，点名任何清单里没见过的命名空间——于是后续版本里出现的表面会自己报名，而不是默认落到"本地"。第二行 `uncoveredEndpoints`（`packages/local-plugin/src/remote/surface-manifest.ts`）点名的是一**个操作**，它出现在清单已覆盖的命名空间里——同一层遗漏的下一层。

强制兜底由 `installSurfaceEnforcement`（`packages/local-plugin/src/remote/surface-enforcement.ts`）执行，经 `surface-manifest.ts` 的 `host/surface-enforcement` 行由 `surface-executor.ts` 安装。它不猜服务键：`job` 解析到 `jobController`、`session` 解析到 `sessionController`、`toolResults` 解析到 `sessionToolResults`，`implementation` 别名优先于线上 `method`。它从描述符参数（lookup、参数名、JSON Schema 的身份字段）与调用实参提取目标，再问镜像注册表；`mirrors.mirrorFor` 未命中的本地目标以及已由适配器认领的槽位都透明委托。对 `forward` 失效调用与未分类端点使用 `mirror/unsupported` 具名失败（未分类带 `error.mirrorUnclassifiedOperation`）；声明拒绝走 `MIRRORED_REFUSALS`/`mirrorRefusal`；空流端点在镜像目标上返回结束的迭代器而不是抛错。描述符订阅及 `internal/service` 事件触发补扫；`replaceMethods` 的认领通知让 guard 只在没有适配器接管且槽位仍由 guard 持有时判定。

### 统一 Surface Manifest

镜像会话触碰的不止 Typert Gateway：本机 HTTP 路由、Session 投影、可选 Forge 控制器的面板方法、受管可选套件，以及进程内的标题/时间线写入边界都在分类之外。`packages/local-plugin/src/remote/surface-manifest.ts` 现在是分类与注册的唯一来源：Gateway 策略（`MIRRORED_NAMESPACE_POLICY`、`MIRRORED_METHOD_POLICY`、`MIRRORED_REFUSALS`、`ENDED_STREAM_ENDPOINTS`）、本机 HTTP 入口策略（`ENTRY_HTTP_POLICY` 与路径常量）和投影策略（`MIRRORED_PROJECTION_POLICY` 与 owner/kind）都住在该文件，不再有 `namespace-policy.ts`/`projections-policy.ts` 双表。`buildSurfaceManifest` 汇成一份可查询的行表（`surface`：`gateway`/`http`/`projection`/`forge`/`managed-bundle`/`write-boundary`/`host-service`；每行有 `policy`、说明原因或归属的 `reason`/`handler`）。Forge 行来自协议表 `FORGE_PANEL_METHODS`，受管套件行来自 `MANAGED_REMOTE_BUNDLES`，写入边界来自标题服务/标题写入/时间线守卫的必选清单。可执行 Host 适配器行的 `install` 规格（服务、契约方法/签名、告警、路由状态、effect 标签）由 `packages/local-plugin/src/remote/surface-executor.ts` 的 `installSurfaceExecutor` 统一安装；`SURFACE_HANDLERS` 里只放领域翻译实现，`index.ts` 只调用一次执行器。`manifestGaps` 报告缺行或无 handler 的行，启动时告警；`surface-manifest.test.ts` 对账各表并枚举安装树中所有真实生成描述符（Agent、Session、直接寻址）验证每个命名空间与操作都被分类。

**非 Gateway 边界的失败方向。** `installHttpGuard`（`packages/local-plugin/src/remote/http-guard.ts`）对受守路由先认证：`connection` 缺失、`admit` 抛错或认证子服务注入不可用都返回 503，被拒/非 owner 返回其 401/403，**不再**落回原装下载、编辑或打开处理器；只有认证为本地 owner 且解析出确定本地目标（本地 Session、草稿、本机路径）才 `next()` 并重放 body。畸形 URL/JSON/缺失 `sessionId` 直接给出明确 HTTP 或 RPC 400，不再交原装验证。投影方面，`host-process-only`（`plan`、`permissions`、`timeline`）在远端读取失败、旧 agent 或超时时从镜像结果中**剥离**而不是返回本地 fold，未知投影键同样剥离；`durable-replay` 与 `local-view` 仍由本地权威。Forge 面板的原生控制器缺某方法时不再 `continue` 跳过：镜像调用照常转发给远端 Host，本地调用按原装缺失方法一样抛 `TypeError`。

为什么操作级要有自己的表：命名空间级默认是一个长期邀请。`job` 转发名单、输出与 `kill`，而一个新增 `job/restart` 的版本不该因为"它的命名空间被覆盖"就继承转发。所以被适配的命名空间被**逐个操作**枚举，新出现的东西落到 `uncoveredEndpoints` 而不是落进一个默认值。只有整命名空间一种策略的才进 `MIRRORED_NAMESPACE_POLICY`，被转发或被拒绝的命名空间**故意**不出现在那里。

测试那一半钉住了本版本的 Agent 寻址清单（`HOST_REMOTE_NAMESPACES`，由 `scope.context === 'agent'` 导出），并在一个名字出现却没有策略时失败；条目数由导出的策略表本身决定，不在这里写死。

`agentPresets` 在这份清单里最容易被漏掉，因为它只在方法级出现一条（`agentPresets/select: 'forward'`）；而它的效果正是下面 §3 那句「已实体化的镜像上换 preset 转发给宿主」。

## 3. Remote 命名空间分类表

下表是分类的**人类可读版本**。行键是 Typert 的线上名字（agent 暴露的命名空间），括号里是操作级的例外；精确的分类以导出的策略表为准。线上路径、请求体、响应与能力名在 [protocol.md](protocol.md#6-路由)。

| Remote 命名空间 / 操作 | 策略 | 现行行为与边界 |
|---|---|---|
| `goals` 的变更操作 | forward | `create`（含 wire 孪生 `remoteExportCreate`）、`edit`、`pause`、`resume`、`complete`、`clear`、`block` 经 `POST /sessions/:id/goals` 在拥有该会话的宿主机上执行，追加 `goal/change`，重放更新本地横幅。调用**形状**也是契约：原装方法是同步的，所以本机拥有的会话原样答回 `GoalView`（或同步抛 `GoalError`），只有镜像返回 promise。那个 promise 在创建处挂了处理，所以一次拒绝会被记录、并且仍然到达 Gateway——绝不成为未处理的 rejection，因为 DSH 对它的回答是 `process.exit(1)`。草稿的变更先把草稿物化（`remoteSessionForCommand`），因为目标必须属于真实会话 |
| `goals/get` | delegate | 由本地重放的 `goal/change` 回答，保持同步：`dsh-tool-goal` 的 completion authority、`/goal` 命令与 round driver 的 `drivable()` 都同步调用它。它折叠出的进程内 `activation` 始终是 `disarmed`，所以本地 round driver 不会把镜像当成可驱动的第二个驱动器。宿主进程内的 `activation` 由浏览器经 `host/session/goal`（`client/mirror-goal-activation.ts` → `host-api` → `remoteGoal` → `POST /sessions/:id/goals` 的 `op: "get"`，能力 `session.goal-read`）读取，只取这一个字段，goal 本身仍来自重放；草稿的 `get` 直接答 `{ op: "get" }`。`session.goal-events`（`GET /goals/activation-events`）把宿主 `goal/activation-changed` 边沿经 `GoalActivationBridge`（`mirror/goal-activation-bridge.ts`）翻成同名的本地事件；流负责边沿、`get` 负责当前值，两者都不重放历史 |
| `job/list`、`job/follow`、`job/kill` | forward | 名册与输出流来自宿主机自己的 `jobController`（`GET /sessions/:id/jobs`、`/jobs/:jobId`）；`kill` 转给 `POST /sessions/:id/jobs/:jobId/kill`（能力 `session.job-kill`），由拥有该作业的注册表停它。本机**从不**发信号：那个 id 在这台机器上可能指向无关进程。宿主没有 `kill` 方法时不广告该能力，调用方按能力拒绝 |
| `agentTeams/setEnabled` | forward | `POST /sessions/:id/team` 在宿主机上追加 `team/mode`；草稿先物化。Team 状态属于运行该会话树的进程 |
| `subagents/prompt`、`subagents/interruptByUser` | forward | 子会话控制作用于活的远端进程状态（收件箱与当前轮次）。已物化的子会话镜像转发到拥有父会话的宿主机（`POST /sessions/:id/subagents/:childId/prompt` 与 `/interrupt`，能力 `subagent.prompt` / `subagent.interrupt`）；草稿与本地会话保持原装实现。提示文本先过共享内容规划器解析本机 `@` 引用，图片与 `file` 部件按字节转发（续写文件要求 `subagent.prompt-files`）；浏览器续写的文件部件先经插件 host-API 暂存并由服务端按原位置插回（见 §5） |
| `subagents/selectModelByUser` | forward | 子会话镜像由 `forwardSubagentModel` 走独立子会话路由 `POST /sessions/:id/subagents/:childId/model`（能力 `subagent.model-selection`），不复用普通 `sessionController.selectModel`；需要已物化的子会话镜像、父远端 id 与宿主能力，本地不写日志、只采用规范化回执。缺少转发端口时用 `MIRRORED_REFUSALS` 的具名拒绝；普通会话与草稿仍按原位处理 |
| 反馈类：`messageFeedback/put`、`messageFeedback/delete`、`sessionFeedback/record` | forward | 反馈是写入会话日志，而日志的主人是另一台机器；已物化的镜像把写发给宿主（`/sessions/:id/message-feedback`、`/message-feedback/delete`、`/feedback`，能力 `session.message-feedback`、`session.feedback`），结果联合原样回来（含 `version-conflict`、`session-not-found`）；草稿与本地会话保持原装实现。读（`messageFeedback/list`）是 `delegate`：那是“宿主机已经写下的东西”的读，本地答案是重放状态，凭透传参数猜一个更糟 |
| `toolResults/watch` | refuse（空流） | 拒绝而不是转发：镜像转写已经重放持久化的 `tool/result`，工具卡片会显示结果；这个流只用于 trajectory inspector 的实时视图，读的是跑过那个工具的进程内存里的临时 JSON 值，不持久、也不是历史。流不带着帧就结束是契约表达"没有更多活值"的方式，不是待办 |
| `session/fork` | forward | `POST /sessions/:id/fork` 让宿主机从**它的**日志里切出子会话，带上源预设与工作区；返回的远端子会话在本地 fork 作答之前就被镜像，而本地 `atSeq` 先被翻译成远端编号（[sessions.md](sessions.md#8-归档重命名与-fork)）。草稿委托原装实现 |
| `session/prompt`、`session/cancel` | delegate | 镜像自己的下行提示与取消传输走门面（§4），不经过 Gateway 的这组资源路由 |
| `session/rename` | forward | 策略标为 forward；网关仍派到本地 `sessionController`，由 `remote/rename.ts` 的实例替换分流：已物化镜像转给 `renameRemoteFor`，普通会话与镜像工作区原生草稿交给原装方法；插件空白草稿不提供改名。适配器缺失或失效时 `installSurfaceEnforcement` 对镜像拒绝，不写本地（[sessions.md](sessions.md#重命名只写远端读回重放)） |
| `session/selectModel` | forward | `installMirroredModelSelection`（`remote/namespaces.ts`）替换 `sessionController.selectModel`，镜像经 `service.ts` 的 `installSelection` 转发到 `POST /sessions/:id/model`；草稿记在 `PendingBlankSession.selection`，物化时在首条提示之前转发一次；普通本机会话原样走原装实现。回执与失败语义见 §4 |
| `session/updateQueue` | forward | `remote/session-queue.ts` 替换 `sessionController.updateQueue`：编辑器 dock 的 edit / remove / steer 都是远端 Agent 收件箱上的操作，条目 id 由远端铸出；镜像经 `applyMirrorQueueMutation` 转给 `POST /sessions/:id/queue`，成功后重读队列。非镜像会话原样委托；非文本编辑与空白编辑在过隧道前拒绝 |
| `workspace/pinSession`、`workspace/unpinSession` | local-view | 置顶顺序是用户所坐那台机器的侧栏偏好；远端用户保留他们自己的集合 |
| `workspace/archiveSession` | forward | 由 `packages/local-plugin/src/remote/archive.ts` 发往拥有该会话的宿主机；它只替换 `workspaceRegistry.archiveSession` 一个方法，远端归档成功后由镜像服务删除本地影子（不写 DSH 本地归档集合）。只向同时广告 `session.archive` 与 `session.unarchive` 的主机转发，缺任一能力时拒绝（[sessions.md](sessions.md#8-归档重命名与-fork)） |
| `workspace/unarchiveSession` | 不替换、不转发 | 影子从不进入 DSH 的本地归档集合，所以没有本地取消归档替换；侧栏取消归档只服务普通本地会话。设置页的 `unarchiveArchivedSession` 走 `POST /sessions/:id/unarchive`，成功后从远端快照新建影子；远端 UI 取消归档的会话也在下一次同步时重新出现（[sessions.md](sessions.md#8-归档重命名与-fork)） |
| `session`（除下列显式条目） | delegate | 镜像自己的提示与取消传输由 façade 承担。三个写/状态成员在策略表中显式标为 `forward`：`rename` 由 `packages/local-plugin/src/remote/rename.ts` 发往宿主机；`selectModel` 由 `installMirroredModelSelection`（`packages/local-plugin/src/remote/namespaces.ts`）转发，最终调到 `service.ts` 的 `#forwardSelection`；`updateQueue` 由 `packages/local-plugin/src/remote/session-queue.ts` 接管并转发到宿主机（队列是远端 Agent 的收件箱，条目 id 也是远端铸的）。正常时由这些适配器处理，缺失或失效时由 `installSurfaceEnforcement` 对镜像拒绝。 |
| `workspaceFiles`、`fileReferences`、`skills`、`terminal`、`directoryPicker`、`commands` | delegate | 已在别处适配：`remote/files.ts`、`remote/file-references.ts`、`remote/catalog.ts`、`remote/terminal-controller.ts`（[files-and-terminals.md](files-and-terminals.md#1-文件面板与单层拦截) 与 §9）。`commands` 的 `list` 与 `execute` 由 `remote/catalog.ts` 实例替换；`skills` 的 `list` 同理由目录适配器替换 |
| `fileUploads` | delegate | 镜像转发提示的**字节**、让远端铸自己的收据（§5），所以本地上传是正确的本地答案 |
| `userQuestions` | delegate | 提问经镜像自己的 host-API 路由到达本地卡片，本地 `answer` 会去解本进程并不持有的等待；`installMirroredUserQuestionAnswer` 对镜像把原装 `answer` 拒绝成 `mirror/unsupported`（§8） |
| `actionCards` | delegate | 卡片动作派发到产生它的那个 Agent，而门面没有处理器，所以点击会响亮地失败，而不是写本地 |
| `dynamicCordisRunner`、`pluginRecommendations` | delegate | 本机自身组合上的读与检查器动作，都不携带会话状态 |
| `sessionReferenceResolver` | delegate | 整体委托；`remoteExportCandidates` 由 `installMirroredSessionReferences` 在实例上按镜像改写（§6、§9）。引擎的线上路由 `POST /session-reference-candidates` 经 `resolveReferenceAgent` 走 `sessionController.resolveAgent`（与原生打开会话相同的路径），冷会话会被 resume 后返回候选；未知会话仍返回空候选，能力 `session.references` |
| `worktreeUi` | delegate（逐方法 forward） | rc.1 把 worktree 生命周期从 `forgePanel` 移到这个 Session 寻址命名空间；`WORKTREE_UI_METHODS` 的每个 Session 作用域方法覆盖为 `forward`，由 `remote/worktree-ui-controller.ts` 与 `RemoteWorktreeUiPanels` 经远端原生网关转发，本地 `worktrees` 安全网仍兜底（[files-and-terminals.md](files-and-terminals.md#3-审查数据forge-面板worktree-与变更卡片)、[protocol.md](protocol.md)）；表外方法保留本地原生实现 |

**表外的原生 Forge、preset 与引用解析器：** `forgePanel` 不在这张命名空间分类表里，而是由 `packages/local-plugin/src/remote/forge-controller.ts` 按 `FORGE_PANEL_METHODS` 逐方法接管：Session 作用域方法对镜像交给 `RemoteForgePanels` → 远端 agent `NativeForgeBridge` → 远端原生 `forgePanel`，非镜像原样交回原方法并保留调用时 `this`；全局或 URL 寻址方法不在表里、保留本地原生实现。`agentPresets/select` 对已实体化镜像转发给宿主（`installMirroredAgentPreset` → `forwardPreset`），草稿仍走原装实现。`sessionReferenceResolver` 整体 `delegate`，但 `remoteExportCandidates` 由 `installMirroredSessionReferences` 在实例上改写为转发给拥有该会话的宿主（`session.references`），本地会话走原装。

### `selectModel` 为什么必须转发

原装方法拿**本机**的注册表校验这次选择，然后写本机的默认模型；客户端的目录合并（`packages/local-plugin/src/client/model-catalog-merge.ts`）只在模型选择器这一处掩盖了后果，所以任何非选择器的调用者都会把选择写进本地副本。镜像会话因此把选择发往 `POST /sessions/:id/model`，重放的 `model/selection` 更新这边。

`installMirroredModelSelection` 安装前校验 `selectModel` 的形状（同步方法必须保留形状，否则替换会改变调用约定）。替换在镜像上返回转发结果，非镜像继续走原装控制器；原装方法的同步抛出语义不会被 async 包装破坏。

### `agentPresets/select` 与其它会话级入口

`agentPresets/select` 在策略表里是 `forward`。`installMirroredAgentPreset` 在镜像上调用 `forwardPreset`（`mirror/service.ts`），再经 `RemoteHostsService.selectPreset` → `POST /sessions/:id/preset`（能力 `session.preset`）交给宿主的 preset registry；成功后宿主自行追加 `agent-preset/selected` 并重放回本地，本地不写日志。宿主认为会话已开始时拒绝，并把它的原句带回界面（本地表现为 `error.mirrorAgentPresetRefused`）。**草稿**走原装实现：它的预设写在本机 header 里，由原装 `createSession` 消费，创建时由草稿记录或 preset 选定远端会话的 preset；不存在先把预设转发给宿主的路径。

`approval.setPolicy`（服务注册名是 `approval`，不是包名 `userApproval`）在镜像上由 `installMirroredApprovalPolicy` 转给 `forwardApprovalPolicy` → `POST /sessions/:id/approval`（能力 `session.approval`），由宿主记录在 agent loop 读取的地方，并把解释变更的提示写进远端对话、随重放回来。草稿把策略记在 `PendingBlankSession.approvalPolicy`，在物化时、首条提示之前交付一次。原装 setter 会把三个持久键直接写本地日志，所以草稿同样不能走原装。

`permissionPresets.set` 由 `installMirroredPermissionPreset` 把镜像的切换转成宿主机自己的 `/permission <preset>` 命令（`setPermissionPresetOnHost` → `/commands/execute`）；它不走 `approval.setPolicy`，因为原装 `set` 用裸 appender 写 `permission/preset`、`sandbox/mode`、`approval/policy` 三个键。草稿把名字记在 `PendingBlankSession.permissionPreset`，物化时与策略一起交付；宿主拒绝或未解析该行时，下一条通知解释选择器回滚的原因。

`sessionController.rename` 的镜像行为按标题归属分层：`remote/rename.ts` 对 `mirrorFor` 有记录的会话要求可转发的非空标题后调用 `renameRemoteFor`，先确认连接与 `session.rename` 能力，再写入远端并原样返回远端接受的标题；插件空白草稿（`PendingBlankSession`）被 `renameRemoteFor` 直接拒绝，不写本地、不创建远端、不排队。普通本地会话与镜像工作区的原生草稿由原装方法处理：DSH 原生不为空白行提供 Rename，插件不注入按钮、对话框或标题替换。原生草稿只在首条提示时由 `#promoteNativeDraft` 创建镜像并交接模型选择、权限预设与审批策略。

`subagents.startActivation` **不是**线上端点，所以不在策略表里；它在服务实例上由 `installMirroredSubagentControl` 拦截（`REQUIRED_SUBAGENT_METHODS`，`remote/patch-contract.ts`）。被转发的子会话命令详见 §4 与 protocol 的写面保证。

`worktrees` 的本地操作由 `remote/worktree.ts` 的 `installMirroredWorktreeRefusal` 对镜像拒绝（`mirror/unsupported`），只作为误路由安全网（方法清单以该文件的 `WORKTREE_METHODS` 为准，覆盖 rc.1 新增的 Session 寻址生命周期方法）。rc.1 的 worktree 生命周期在 Gateway 层归 `worktreeUi` 命名空间：`WORKTREE_UI_METHODS` 的每个方法由 `installRemoteWorktreeUiController` 对镜像交给 `RemoteWorktreeUiPanels` → 远端 agent `NativeWorktreeUiBridge` → 远端原生 `worktreeUi`，非镜像保持调用时 `this` 与原方法；表外方法保留本地原生实现。草稿上的 `follow`、`revisit`、`worktreeBases`、`requestWorktree` 先经与 Forge 共用的 `materializeBlank` 单飞，五个控制动作在草稿上以 `mirror/unsupported` 拒绝，`worktreeCleanup` 草稿返回 `null`。归档回执只活在内存里、宿主断开即清空（[local-state-ownership.md](local-state-ownership.md)）。

`agentPresets/select` 是否被调用也取决于宿主暴露的运行时：`installMirroredAgentPreset` 只在 `agentPresets.select` 的形状匹配时安装，否则打 warn 并保留原装方法。

## 4. 下行提示、模型与取消

`#sendPrompt`（`packages/local-plugin/src/mirror/service.ts`）是把本地输入送到远端的唯一出口：

1. 用 `promptParts` 拆出文本、图片与文件；两种附件都经本地附件服务读成 base64（`#promptContent`）。
2. 读出这条提示**已经带着的**身份 `source.rpcId`（`messageRpcId`）。客户端为每次提交铸一个 id，并靠"一条持久消息带着同一个 id 回来"来结算自己的回声气泡、回收它绑定的那次上传——所以这个 id 必须到达写那条消息的进程。
3. `POST /sessions/:id/prompt`，带 `mode`、`content` 与 `requestId`——**不带** `provider`/`model`。主机不广告 `session.prompt-identity` 时**拒绝**（`outdatedAgent('prompt identity', …)`）：缺这一项的 agent 会照常收下这条路由、静默忽略那个键、自己铸一个 id，于是客户端永远等不到自己那个 id。

这里没有第 4 步：提示**从不携带模型选择**，也不会因为某个选择被拒而重发。远端的 `promptSession` 一看到请求里写了 `provider` 与 `model` 就会自己再跑一次 `selectModel`，所以选择一旦挂在提示上，**每条消息都成了那个选择的第二个写入者**——另一台客户端改过模型、或者这台机器重启过之后，提示会把这里陈旧的那份值重新按回去。模型是会话自己的状态，只有一条路改它：`installSelection`（见下）。

这一侧**不追加任何本地节点**：远端自己的 `user/message` 就是那条消息，重放回来的才是用户看到的那个气泡。

空内容提示在镜像顶层会被当作生成续写，`#sendContinuation` 发 `{ continuation: true, requestId }`；子会话镜像没有可续写的普通轮次，空内容以 `error.mirrorSubagentContinuationEmpty` 明确拒绝（`RemoteMirrorAgent` 的 `mirror/service.ts` 分支）。

### 模型选择只有一条写路径

`installSelection`（`packages/local-plugin/src/mirror/service.ts`）是入口共用的那个操作：宿主自己的 `sessionController.selectModel`（`remote/namespaces.ts` 拦截后调用它）与客户端模型目录提交所走的 `host/session/model`（`host-api/handler.ts`）。它按状态分四支：

- **插件草稿**还没有远端会话，所以 `selectForBlank` 把选择记在 `PendingBlankSession.selection` 字段上、不追加日志，**物化时**由 `#applyDraftSelection` 在第一条提示之前转发一次，失败由 `#handOverDraftStep` 具名上报。原生镜像工作区草稿在本机是普通会话，选择在其自己的日志里，`#promoteNativeDraft` 交接时一并读出并同样在提示之前转发。标题不走这条转发：空白草稿不提供重命名，既不为标题写草稿日志，也不为改名创建远端会话（[sessions.md](sessions.md#重命名只写远端读回重放)）。
- **已物化顶层镜像**只转发，**不写本地日志**。远端把它记进自己的日志，重放回来的 `model/selection` 就是这一侧此后持有的答案。往返期间选择器显示的是 `runtime.pendingSelection`；主机的规范化回执落地时更新它，若期间已有重放的 `model/selection` 则保留重放的事实，迟到的确认不能覆盖它。`host/session/model` 与转发都返回 `SelectedModelResult`，`selected` 是宿主规范化后的选择。
- **已物化的子会话镜像**走 `forwardSubagentModel`：必须经父远端 id 调 `POST /sessions/:id/subagents/:childId/model`，调用宿主 `subagents.selectModelByUser`；`installSelection`、`sessionController.selectModel`、`subagents.selectModelByUser` 与 `host/session/model` 对子会话最终都到这里。回执校验前不清空旧状态；`subagent/model-unconfirmed` 时清除 `pendingSelection`、置 `selectionUnconfirmed` 并递增代际，`selectionFor` 返回 `undefined`，选择器显示 `error.subagentModelUnconfirmed`，不恢复旧选择也不假装仍然有效。只有后来重放的主机事实或另一次确认选择能解除不确定；本地从不把它写成 `model/selection`，也不重发提示去“补选”。

被拒的选择**不会**被记下来：主机明确没采纳的选择，这一侧也不显示成已采纳，`subagent/model-unavailable` 带 `error.subagentModelUnavailable`，`subagent/model-selection-unavailable` 带 `error.subagentModelSelectionUnavailable`（可稍后重试），顶层镜像的拒绝带 `error.modelSelectionFailed`。重试不是这里的答案——提示不携带选择，所以一次失败就是这次选择失败，重发提示不会让主机采纳它。

图片、模型选择与沙箱模式各自也有本地事件 → 远端调用的路径，而**这些都不转发本地事件本身**，理由各不相同：

- `sandbox/mode` 不转发。把任意本地追加推给主机会让这台机器最后一次重放到的值盖掉另一台客户端刚切的值。切换本身走 `setPermissionPresetOnHost`：预设是 `permission/preset`、`sandbox/mode`、`approval/policy` 三个键，而主机的 `/permission <preset>` 命令会一次写完这三个，所以转发的是那行命令，重放把三个事件带回来。
- `model/selection` 不转发（`installSelection` 已经问过主机，再转发就是一次选择发两次），只同步 Agent 的 `options`，让选择器在草稿物化交接完成前显示当前选择。

每一次那样的远端写都会 resume 另一侧的冷会话——用户做的改动是一条会话日志事实，而日志属于跑这段对话的那个进程（见 [session-events.md](session-events.md#5-上行事件流与序号映射) 里冷会话可写不可跟随的区分）。

### 配对键是那个 id，不是"看起来像"

`appendRemoteEvent`（`packages/local-plugin/src/mirror/events.ts`）唯一还要做的事，是认出"这条重放的消息是不是我刚发出去的那条"，好让发送方不必把一次成功读成用户取消。

它比的是 `source.rpcId`：一个 id 要么是这条提示的，要么不是。**这不是一次猜测。** 任何基于「看起来像」的配对都要猜远端有权改变的东西——它会重新编码图片（归一化会选 media type）、清洗显示名——所以严格的一层会漏，宽松的一层会**认领别人发的消息**：一条被取消的提示留在队列里的条目，会去认领下一个客户端随后发来的同文本消息，把它吞掉。

代价是一次往返（消息要等主机落地才出现）。换来的是另一个客户端的消息带着这一侧从未发出过的 id，于是它就是历史，照常追加。

### 一个条目活多久

`pendingUsers` 里的条目只回答一个问题——"这条提示是被接受了，还是被取消了"——所以它在发送方**拿到答案之后就不再需要**：要么回声先到、把条目标成 `echoed` 并移除，要么主机接受了它、条目被 `finally` 清掉，要么发送失败、条目在 `catch` 里移除。一个主机接受了却从未回声的提示因此不留任何东西；否则那会是一张只增不减的表，每敲一条消息就多一行。

### 取消

`cancel()` 向 `POST /sessions/:id/cancel` 发请求，只有远端接受才继续走后面的步骤——把待定条目标记为已取消、丢弃它们。一次失败的取消**保持** UI 处于 running，于是 Stop 还能再按一次。

**本地不写 `turn/end`，也不把 Agent 置为 idle。** Stop 是一个请求，不是一个关于轮次的事实：远端自己的 `turn/end` 经重放回来，才是结束。合成一个结尾会让本地日志成为第二个写入者（合成事件与真实事件同形，之后没有任何一致性检查能发现它），还需要一张表滤掉远端真正的 `turn/end`，免得同一轮关两次；而用户看到的会是一个 Stop 按钮已经消失、远端却还在跑的轮次。**让 UI 保持诚实比让 UI 立刻安静更重要**：提示气泡本来就是等主机落地才出现的，轮次结束同理。

两处随之而来。一条在途的提示被取消**不是失败**：主机收下了那条提示、也收下了取消，接下来那个轮次怎样由主机说了算，所以既不上报 `mirrorPromptFailed`、也不停止本地 Agent。`awaitingTurn` 也不会被取消清空：它记的是"转发的那条提示在等第几轮"，取消之后回来一个**更早**轮次的 `turn/end`（另一台客户端关的、或一次迟到的重读）不能被当成那一轮的结束。

### 子代理：启动、提示、模型与释放

**被转发的子会话是一个句柄，不是一个会话。** 一次启动在宿主机上创建一个 `SubagentActivation`，那个对象除身份外还有两个动词。`result` 是 DSH 的**计算出来的**契约值——最后一段非空助手内容、暂存的 `structured` 载荷、在拆卸时决定的停止原因——所以这一侧去**观察**它（`GET …/subagents/:childId`），而不是从镜像日志里折叠出来，因为镜像日志是一个滑动窗口，不是 DSH 计算的东西。`dispose` 关闭的是**那个激活**（`POST …/dispose`），不是一次会话取消，而这个区别是可见的：DSH 拒绝为已经结束的子会话取消，而关闭一个已结束的激活正是它承诺的合法释放。因为句柄活在宿主机进程里，一次重启就丢了它——此时远端答 `subagent/unknown-child`，本地侧把它转成 `subagent/receipt-lost`：DSH 对丢失捕获的契约是一个被拒绝的结果，绝不合成一个值。连接中的 agent 没有 `subagent.control` 时明确拒绝并提示重装，不用会话取消冒充关闭激活。

**启动先要求回执生命周期能力。** `forwardSubagentStart` 要求宿主同时广告 `subagent.start` 与 `subagent.receipt-lifecycle`；缺任一以 `mirror/unsupported` + `error.agentOutdated` 拒绝并提示重装，不向主机发请求。主机的回执表（`SubagentReceipts`，`packages/remote-agent/src/subagent-receipts.ts`）上限 `SUBAGENT_RECEIPT_LIMIT = 256`，合计运行中、启动中（reservation）与终态回执；只按最旧优先淘汰终态回执，运行中与启动中的句柄保留到 `result` 结算或调用方 `dispose()` 完成。表满且没有终态可淘汰时，在调用 DSH `startActivation` **之前**答 `subagent/refused`（`reason: 'RECEIPT_LIMIT_REACHED'`），不会留下没人持有句柄的运行中子会话。终态回执被淘汰后记入独立的进程内墓碑（`SUBAGENT_CLOSED_TOMBSTONE_LIMIT = 1024`，最旧先丢）：`observe` 对墓碑仍答 `unknown-child`，重复 `dispose` 仍答 `accepted: true`。主机重启或墓碑也丢失后，同样的 `unknown-child` 无法证明释放，只能按下面的失败语义报告。

**本地取消只覆盖这里的等待窗口，不穿过隧道。** DSH 的 `ActivationSpec.signal` 只在激活发布之前有效，之后由 `dispose()` 管；协议不提供取消一条在途 start 的通道，所以主机的 `startForwardedSubagent` 仍交给 DSH 一个永不 abort 的 `AbortController().signal`。本地 `forwardSubagentStart` 接受调用方自己的可选 `signal`：开始前的取消直接抛 `AbortError` 且不向主机发任何请求；已发出 start 后取消的，仍等主机答回 `childId`，再调用**专用的** `disposeRemoteSubagent(hostId, parentRemoteId, childId)`（不是 `cancelSession`），删除可能已建立的本地影子（无论取消发生在镜像完成前还是完成后），然后抛 `AbortError`。镜像无法建立时的补偿同样只走专用 dispose；`ensureRemoteSession` 返回 `undefined` 或抛错都先删除该子会话已记录的本地影子，再释放远端激活，错误以 `cause` 保留原镜像失败，`details.cleanup` 为 `'disposed'` 或 `'failed'`。dispose 失败会记 warn，取消路径的错误在 `cause.cleanup` 标 `'failed'`，绝不宣称子会话已停止。

**停止一个不再持有句柄的子会话不能报成功。** `stopForwardedSubagent` 收到 `subagent/unknown-child` 时抛本地 `subagent/release-unconfirmed`（`retryable: false`，`ui: error.subagentReleaseUnconfirmed`）：旧 agent 可能只是淘汰了一个已终态的句柄，但也可能运行中的激活真的丢了句柄，这一侧无法证明它已释放，只能提示到远端 DSH 网页检查或结束。`awaitForwardedSubagent` 对同样的 `unknown-child` 仍报 `subagent/receipt-lost`；两者都是本地插件错误码，不是协议错误码。

**子会话镜像的 Agent 门面只走子会话路由。** `RemoteMirrorAgent` 根据镜像记录是否有 `parentSessionId` 分派：子会话镜像的 `prompt(runtime, message, mode)` 调 `forwardSubagentPrompt`（不是通用 `#sendPrompt`），`cancel(runtime)` 调 `forwardSubagentInterrupt`（不是通用 `cancelSession`）；成功不追加本地事件，运行态由重放到的 `turn/end` 结束，失败只设 `runtime.lastError` 并发可见 notice（`error.mirrorSubagentInterruptFailed`）。子会话镜像没有可续写的失败普通轮次，空内容 continuation 明确拒绝（`error.mirrorSubagentContinuationEmpty`）。`installSelection`、`subagents.selectModelByUser` 和 `sessionController.selectModel` 对已物化子会话走同一段 `forwardSubagentModel` 专用转发，`host/session/model` 也由这条共同路径返回可见的规范化回执；顶层镜像的普通 `host/session/model` 同样采用宿主规范化后的回执。草稿和本地子会话不投递远端。`subagents` 的运行时代际若没有 `selectModelByUser`，适配器就不安装该项。`subagents.prompt` 的文本先解析本地 `@` 引用，产生的文件与 `file` 部件按字节转发（续写要求 `subagent.prompt-files`），图片按字节转发；父远端 id 缺失时给出具名拒绝，不猜地址。

## 5. 附件：收据不能转发

本地提示的附件在用户选中的那一刻就上传到**本机**的 `fileUploads` 服务，而提示正常引用的是由此产生的**收据**。那张收据过不了隧道：它是针对接收了那次上传的那个确切 `Session` 对象持有的授权，所以远端用自己的暂存表解析它会得到 `FILE_NOT_STAGED`。

因此 `#promptContent` 从本地存储把字节读回来，作为 `file` 部件内联发出；远端 agent 把它们收进**它自己**的存储、在提示进入它的 Agent 之前铸一张自己的收据（`RemoteAgentService.promptSession`）。

那次准入发生在 `sessionController.prompt` **之前**，而后者才是 resume 一个还没人打开的会话的那一步。所以在准入时刻，一个冷会话没有活的 Agent，而读 `ctx.agents.get()`——一次同步表查找——会答回 `undefined`，于是整条提示以 `session/not-live` 被拒绝，尽管下一步马上就要唤醒它。文本提示不受影响，因为它们在那同一步之前不需要 Agent，所以故障表现为"文字能过、文件不能过"。准入走 `fileUploads.uploadStream`，它接一个会话 id 并自己解析 Agent，未命中时经控制器注册的解析器 resume。一条路径同时服务冷会话与热会话。

同一个顺序约束对任何附件入口都成立：把附件上传交给一个先解析 Agent 再上传的实现，会让冷会话上的第一次提示永远失败。修法在**调用方**而不是被调方，因为只有调用方知道"这个会话即将被 resume"。

两个边界随之而来。没有 `session.file-attachment` 的 agent 在发出任何东西之前就被拒绝——缺少该能力的 agent 会丢掉那个部件，而本地对话已经显示消息被接受了。而提示体上限是 12 MiB（`AGENT_PROMPT_BODY_BYTES`，`packages/protocol/src/files.ts`），所以应用 base64 之后，一个内联文件最多接近 9 MiB（`MAX_FORWARDED_FILE_BYTES`，`packages/local-plugin/src/forward-limits.ts`，取 12 MiB 的四分之三）；插件自己检查这件事，所以失败点名的是那个文件，不是线上尺寸。子代理启动体与续写提示体同样复用 12 MiB 上限（`http.ts` 的 `POST_BODY_LIMITS`）。

两端必须用**同一个**上限：把它们分开写（一个按载荷字节、一个按编码字节）意味着只抬高一边会让一件提示路径仍能发送的文件在这里被无故拒绝，而那种拒绝的用户可见形式是"这个文件莫名其妙传不上去"。

### 三条路径共用一份内容规划器

顶层镜像提示（`#promptContent`）、子代理启动（`#subagentPromptParts`）与子代理续写（`#continuationContent`）都经 `planPromptContent`（`packages/local-plugin/src/mirror/content-plan.ts`）一次遍历产出线上部件：文本先交 `#resolveTextReferences` 解析本机 `@` 引用并改写为 `[名字]`，`image` 接受本地 `{attachment}` 或浏览器 `{data, mediaType}`，`file` 接受 `{attachment}`、`{data}` 与插件暂存收据 `{receiptId}`（先查暂存表，再回落本地 `fileUploads.resolve` 与附件存储）。三条路径按附件身份共享同一个 `forwarded` 去重集合，末尾统一经 `assertForwardedPromptBudget` 校验 12 MiB 预算；未知类型仍以 `mirror/unsupported` 拒绝。

能力与操作名由调用方的策略给出：顶层 `#promptContent` 用 `session.file-attachment`，启动用 `subagent.files`（图片为 `subagent.images`），续写用 `subagent.prompt-files`；能力都在读取文件字节**之前**检查，缺失时统一抛 `outdatedAgent`（`mirror/unsupported` + `error.agentOutdated`，文案点名操作名），不再有按操作各写一份的拒绝文案。

### 浏览器续写文件走插件的暂存

DSH 客户端有两处拒绝挡在浏览器续写文件之前：`Session.prompt` 对子代理地址的 `file` 部件直接返回 `subagent/attachment-invalid`（`SUBAGENT_FILE_UNSUPPORTED`），本地 `fileUploads.upload` 又以 `assertOrdinaryAgent` 拒绝为 `origin: 'subagent'` 的会话暂存上传——镜像子会话的影子正是这种会话。插件不改 DSH 的实现，只对镜像子会话接管这两步：

- `installSubagentUploadBridge`（`client/subagent-attachments.ts`）包装 `fileUpload.upload` / `uploadImage`：当 `sessions.subagentAddress(sessionId)` 存在且服务端回 `handled: true` 时，把 Blob/Uint8Array/ReadableStream 读成字节、检查 9 MiB 上限、以 base64 调 `host/subagent/attachment`，返回与 DSH 上传值同形的 `{receiptId, file | image}`。非镜像或 `handled: false` 的会话回落原方法，原生子代理保留 DSH 原拒绝。
- `installSubagentPromptBridge` 在首个 `Session` 实例出现时包装其共享原型的 `prompt`（先从 `sessions.list.getSnapshot()` 与 `binding` 找已物化实例，再包装 `retain` / `retainAgentScope` 观察后来创建的）：当 `sessions.subagentAddress(sessionId)` 存在且内容含带非空 `receiptId` 的 `file` 部件时，用同一 `requestId` 调 `host/subagent/prompt-parts` 登记每个文件的原位置，把文件部件从内容中剥掉（剥空时放 `{type: 'text', text: ''}` 占位，规划器会丢弃），再以同一 `requestId` 调原 `prompt`；原调用返回 `!ok` 或抛错时调 `host/subagent/prompt-parts/discard` 清暂存，登记本身失败则回落到原内容调原 `prompt`（响亮拒绝，不丢附件）。
- 服务端 `SubagentAttachmentStaging`（`mirror/subagent-staging.ts`）按 `(localChildId, receiptId)` 存收据、按 `(localChildId, requestId)` 存插入位置，两者都有条目上限与最旧淘汰，影子删除时一起忘掉。`stageSubagentAttachment` 只接受已物化的镜像子会话：文件走本地 `attachments.admitEncodedFile`，图片先按 `imageLimits` 校验媒体类型与字节上限再走 `attachments.saveImages`。`associateSubagentPromptParts` 校验收据仍在；`forwardSubagentPrompt` 在调 `#continuationContent` 前按登记位置把文件插回原顺序，并在 `finally` 里一次性消费该 `requestId`。

### 为什么选中的文件不总是附件

桌面应用并不上传每个被选中的文件。它的 preload 暴露一个宿主路径桥：

```js
// lib/preload-app.cjs — 只在 `dsh-app:` 协议下安装
electron.contextBridge.exposeInMainWorld("__DSH_HOST_PATHS__", {
  pathFor: (file) => electron.webUtils.getPathForFile(file),
})
```

而输入框在桥能回答时优先要路径而不是上传：

```ts
// ui-conversation/src/client/apply.ts — addFiles
const path = bridge?.pathFor(file) ?? ''
if (path === '' || (!directory && isImageMediaType(file.type))) {
  uploads.push(file)          // 图片 → 真附件
  continue
}
references.push({ source: 'reference', ref: formatFileMention({ path: relative, kind: 'file' }) })
                             // 非图片 → @ 引用，永不上传
```

所以在桌面上，**非图片文件会变成 `@<路径>` 文本而永不被暂存**，而图片仍然上传。在 `dsh web` 里桥不存在、`path` 是 `''`，每个文件都走上上传分支——这就是同一个动作在两种载体里行为不同的原因，也是这个失败无法在浏览器里复现的原因。

那段文本在本地无害、在远端无用：`relativizeToCwd` 只在路径位于工作区根之下时才剥掉根，而镜像会话的根是一个空的本地锚点，于是引用通常以绝对路径存活下来，命名着**这台**机器上的一个文件。

### 反方向：拉取远端事件引用的附件

下行附件是"本地把字节送出去"，反方向同样需要处理：远端事件引用一个附件，而它的字节只存在于远端，所以单靠一条重放的引用渲染不出任何东西。这不只是"用户在远端输入"的情形：`read_image` 把它的图片放在一个 `tool/result` 里返回，而一条 `assistant/message` 也可以携带一张。

`packages/local-plugin/src/mirror/attachments.ts` 为所有这些填上缺口：模块函数 `syncEventAttachments` 跑在**三条**到达路径上——实时流、快照重放、seed——并对每一条本地存储还没有的引用调 `POST /attachments/read`。

### 引用必须**逐字**转发

这是一条正确性要求而不是整洁要求。宿主机的附件存储会拿 `mediaType`、`bytes` 与 `width`/`height` 和它读到的对象对照，任何不一致都答 `ATTACHMENT_CORRUPT`，而 agent 只能把那个报成"附件不可读"。一份丢了字段的投影因此会让**每一张**图片都失败，而每个存储对象都是完好的——而它失败的方式像"对象被清理了"，所以它一直很安静。agent 对不完整的引用答 `request/invalid`（400），把客户端 bug 保留成一条具名警告而不是一张降级的附件。

### 闸门问的是"能不能携带"，不是"是不是那一种"

`ATTACHMENT_BEARING_EVENTS`（`packages/local-plugin/src/mirror/attachments.ts`）是 `user/message`、`assistant/message`、`tool/result` 三个，外加一张按类型取内容字段的访问表。为什么要表而不是直接读一个字段：`user/message` **本身就是**消息，`content` 在载荷上；而 `assistant/message` 与 `tool/result` 把内容放在 `message.content` 里。读错字段与"这个事件没有附件"是无法区分的。`assistant/message` 仍留在表里：代价是每条事件一次 `Array.isArray` 检查，收益是下次某个事件类型获得助手图片引用时不会成为静默遗漏。

### 三种存储方式，三个理由

| 类型 | 本地写法 | 为什么 |
|---|---|---|
| 文件 | `attachments.saveFile` | 逐字存储，所以它的 id 是字节的 sha256——重存会重现同一个引用，不需要映射表 |
| 图片 | 在 `objects/<sha256[0:2]>/<sha256>` 逐字发布 | id 是一个**已经在远端归一化过**的对象的摘要，所以 `saveImage` 会把它重新编码成不同的摘要，引用就解不开了 |

在问宿主机之前，一个对象已经在该路径上的图片会短路——这正是每次启动重放一份日志不花成本的原因。那个检查只对图片做：文件经它对象旁边的一个按名字硬链接解析，而只有存储自己知道它清洗成了什么名字，所以仅凭对象回答"已经存在"可能交回一个对话仍然打不开的引用。重存一个文件本来就是幂等的，因为存储是内容寻址的。

两种写都在发布前校验摘要，所以一次截断的传输在到达时就失败，而不是变成一个之后每次读都被判为损坏的对象。没有 `attachment.read` 的连接中宿主机被拒绝并冒泡为 `error.agentOutdated`，到达路径把那条事件记为跳过；被清理的对象仍产出 `missing`，文件卡片从引用的 `name` 与 `bytes` 画出来，图片显示占位符。

### 为什么在投影之前，以及为什么不走带报告的转发

这是一次**预取**，发生在投影之前，而那个顺序与变更卡片是同一个理由：`HistoricalImageCache` 会删掉一个失败的条目且永不重试，所以在消息可见之后才开始的字节取回，会让那张图片在这个会话余下的生命里保持空白。

取回走裸的 agent 客户端（`agentFor`），不走一个带报告的 host-service 转发。对象级失败（例如被清理的对象）仍是 `missing` 或一条警告，而不是在决定之前把 `error.agentError` 盖到主机卡片上；能力缺失是另一类事实，按过期 agent 拒绝。`packages/local-plugin/src/remote/workspace-changes.ts` 出于同样的理由走同一条路。

### 一个诱人但错误的选择

把一个字节长度不符当成投影失败记录下来：错。`#noteSkipped` 计的是**事件**而不是附件，所以一张漂移的图片会被报成"一整条无法重放的消息"——而为了标记它的图片而丢掉整条消息，比一张空白卡片更糟。不匹配只降级那一个附件（`missing`），日志保留它的事件。

## 6. `@` 的所有权规则

`#resolveTextReferences`（`packages/local-plugin/src/mirror/service.ts`）补上这个洞，而它按**所有权而不是拼写**判断：

- 一条解析到那台主机上某个镜像工作区的引用，或落在本会话自己锚点根之内的引用（`#isRemoteMenuPath`），来自远端菜单，被当作文本留下——**绝不** stat、绝不拒绝，因为只有远端能打开它。
- 其它一切都是这台机器的文件：本地读出来，经与选中附件相同的通道作为 `file` 部件转发。

同一节的所有权规则还适用于 **`@` 会话提及候选**。`sessionReferenceResolver.remoteExportCandidates` 列出的是*本机*会话索引；镜像会话在本机只有带本地 `session-<uuid>` id 的影子，选中后会编成 `@[label](dsh-session:<本地 id>)` 并作为普通提示文本到达远端，而远端 pre-step 读不到这个只在本地存在的源会话，那一轮就失败。`installMirroredSessionReferences`（`packages/local-plugin/src/remote/namespaces.ts`）因此只对镜像改写这个方法：普通本地会话与没有 Agent id 的调用照旧 delegate；镜像经 `RemoteHostsService.agentFor(hostId).sessionReferenceCandidates(remoteSessionId, query, signal)` → `POST /session-reference-candidates`（能力 `session.references`）询问拥有该会话的宿主机，候选与规范 `mention` 原样返回，不做任何翻译。草稿镜像（`remoteSessionId === ''`）、宿主未广告该能力、`hosts` 端口缺失或远端读取失败，一律回答空候选列表——**绝不回退到本地影子候选**。远端路由经 `resolveReferenceAgent`（`packages/remote-agent/src/reference-agent.ts`）优先走 `sessionController.resolveAgent`，与 rc5 原生打开会话相同地 resume 冷会话后再列出候选，只有没有 `resolveAgent` 的宿主才回退到 `ctx.agents.get`：冷会话得到与原生 UI 相同的候选，未知会话与未组合 `sessionReferenceResolver` 的 profile 都回答空列表，解析器抛错则答 `session/references-unavailable`（409）。

为什么所有权必须压过拼写：输入框对两台机器印**同一套** `@` 语法，而在 POSIX 客户端上两种拼写**完全相同**——`/data/home/u/proj/README.md` 既是一条像样的本地路径，也是一条真实的远端路径。形状本身因此分不出它们。`mirror/path-owner.ts` 与 `mirror/attribution.ts` 的模块注释记录了同一套归属判断在文件面板一侧的完整规则。

残余的含糊——一个本地文件恰好坐在与远端工作区相同的绝对路径上——判给远端，因为会话自己的工作区是更强的主张，而另一种做法是把这台机器的字节以远端的名字上传上去。菜单搜过**那个会话**自己的目录，镜像从会话的锚点知道这一点，所以会话自己的根会被直接查询；没有这一条，POSIX 客户端会拒绝一条它自己的菜单刚刚产生的提及。

三条性质让它在每条提示上跑都安全：

- **`@` 前缀是必须的**，所以含 `src/main/index.ts` 或一个裸 `C:` 的散文永远不会被读成一条请求。有一个测试钉住这一点。
- **形状测试放在最后**（`isLocalAbsolutePath`）：任何位置的盘符路径或 UNC 路径，以及——只有当这个平台是 POSIX 时——`/…`，所以 Windows 客户端永远不会把一条远端路径当成自己的。
- **它读不了的本地文件响亮地失败**：`request/invalid` 点名那条路径，而不是把远端打不开的文本发过去。宿主机缺少对应能力（顶层与文件部件看 `session.file-attachment`，子代理启动看 `subagent.files`，续写看 `subagent.prompt-files`）时在发出任何东西之前就以 `outdatedAgent` 拒绝同一条引用（`mirror/unsupported` + `error.agentOutdated`）。

重写后的文本把 `@<路径>` 换成 `[<名字>]`。路径被替换掉是对的：字节已经在提示里了，留下路径只会命名一个这台机器才有的位置，而阅读上下文（文件名）被保留下来。配对比的是 id，文本怎么变都认得出来，这也是它比文本更值得信任的原因。

同一段文本里出现了同一个文件两次时，`forwarded` 这个集合（按 `sha256:` 身份作键）保证它只被携带一次——这是纯体积考虑，因为被替换的每一处都变成同一个 `[<名字>]`。

## 7. 审批桥：ApprovalBridge

远端 agent 用一个 `{ prepend: true }` 的监听器抓住 DSH 的 `approval/request` 瀑布（`#bindApprovals`，`packages/remote-agent/src/service.ts`）——它**必须** prepend，因为 `dsh-api-remotes` 听同一个瀑布，否则会抢走这个决定，让本地 UI 永远看不到那次确认。

请求以 SSE 重放到本地，走 `GET /approvals/events`（`streamApprovals`，`packages/remote-agent/src/http.ts`），在那里它再走一遍本地 `approval/request` 瀑布，最后 `POST /approvals/answer`。本地一侧的整个机制在 `packages/local-plugin/src/mirror/approval-bridge.ts` 的 `ApprovalBridge` 类里，由 `RemoteMirrorService` 在 `packages/local-plugin/src/mirror/service.ts` 构造。它不持有镜像状态机：只需要三个派生问题——这个远端会话挂载了吗、它是镜像吗、它的工作区在本地被移除了吗——这三个以闭包形式传进来，于是这个模块拥有流、重放去重、以及那个等挂载的队列，别的一概不管。

### 流是在每个主机上一条

`ensureStream(host)`（`packages/local-plugin/src/mirror/approval-bridge.ts`）每台主机一条流，用一个 `AbortController` 记在 map 里。分发是 fire-and-forget，所以 rejection **必须**在这里捕获：没有别的东西 await 这次调用，而一次未处理的 rejection 对 Node 来说是进程退出。失败只记一条 warn，流结束时就把它从 map 里摘掉——于是下一次 `ensureStream` 会重建它，这正是重连能自己恢复的原因。

**挂载与对账都附着流。** `#mountRuntime` 与 `#syncHost`（`packages/local-plugin/src/mirror/service.ts`）都调用 `#ensureHostStreams(host)`，一次附着审批、提问与 goal activation 三条按主机唯一的流（各自的 `ensureStream` 幂等）。所以 `mirrorRemote: false` 下开在镜像工作区的草稿不需要目录对账，物化并挂载时仍会建立流；对账路径照旧，两处不重复建流。

### 没有订阅者时必须让位给 `next()`

远端的 `approval/request` 监听器在认领请求前**必须先问有没有本地流连着**（`hasApprovalSubscriber()`，由 `attachApprovalStream()` 计数，`streamApprovals` 在打开流时登记、关闭时注销）。没有订阅者就 `return next()`，把请求交回瀑布链条。审批状态与认领逻辑在 `packages/remote-agent/src/approvals.ts` 的 `ApprovalBridge` 中，`service.ts` 只负责绑定 DSH 事件并委托它。

这条不是优化，是正确性：这个监听器是 `prepend` 的，所以它一认领，链条上原本的作答者（远端浏览器那条 carrier）就再也不会被调用，而 `approvalTimeoutMs` 默认是 0（DSH 本身没有定时器），于是远端的工具调用会**一直挂着**，直到有人手动取消。没有这道门，症状就是本地插件断开时，镜像会话里第一个需要审批的工具调用挂死。提问桥有同一道门；`packages/remote-agent/test/bridge-subscribers.test.ts` 两条门都覆盖，包括"最后一个流断开后回到让位"和"同一 socket 关闭两次不会重复减"这两个边界。

重放去重是必需的：一条重连的审批流会重放待决请求，而同一个远端审批必须变成**一个**本地待决事件，不是一个重连一条。去重的键是 `hostId + sessionId + request.id`，而且在分发期间被占用（`#approvingApprovals`），所以并行重放也不会双开。

### 认领之后：两处都显示，先答者胜

那道门只回答"有没有人在听"。它挡不住的另一种错误是**独占**：桥一认领，`dsh-api-remotes`（把同一个请求转给浏览器的那条监听者）就再也不会被调用，于是这次确认只出现在一侧。镜像会话是一段跑在别处的对话的**投影**，那次待确认的决定在本地与远端都成立，而这边无从知道用户此刻在看哪个窗口——所以认领后的请求总是两侧同时显示、先答者胜；没有独占档，也不按"此刻有没有浏览器"决定是否双发。

`packages/remote-agent/src/fanout.ts` 是审批桥与提问桥共用的双发原语（`raceLocalAndRemote`），两侧只在本地委托/远端否决的判定与胜出后的清理回调上不同，它依赖三个容易被改坏的点：

- **信号必须在 `next()` 之前替换。** `dsh-api-gateway` 的 `startRemoteEvent` 从链上交给它的那个对象读 `signal`，所以把子控制器赋到 `request.signal` 上才是"远端那张卡也能被这边收回"的唯一途径。abort 父信号会取消工具调用，那是另一件事。
- **`next()` 的 rejection 必须当场挂上。** 收回卡片会让转发的事件 reject，而这次调用没有别的 await 者，一次未处理的 rejection 在 Node 里就是进程退出。
- **没有浏览器时 `next()` 暂时不会 settle，但事件不会丢。** 这不是"链条立刻 fail-closed"——Gateway 只在某个**投递**被移除之后才回退到 `next`（`receiveRemoteEventResult` 里 `deliveries.size === 0` 那一条），而零投递的 frame 没有任何投递可移除，于是那个 promise 先挂着；Gateway 把这条 pending 留在 `pendingRemoteEvents`，新的 owner Client 连上时 `openRemoteEvents` 会把它重放给该客户端（`deliverRemoteEvent`），由它作答。本地卡片若先答，`withdraw()` abort 子控制器，Gateway 的 `cancelRemoteEvent` 清掉 pending、让 `next` 拒绝并被竞速吸收，不会留一张永远撤不掉的卡。所以不需要探测浏览器是否存在。每个玩家都要注意：业务上的"有人但把请求 `delegate` 回来了"或"链条直接拒绝"是另一件事，链路给出 `unavailable`/`delegated` 时那不是"用户拒绝了"，`isRefusal` 让本地卡继续等。

反方向——浏览器先答——不需要新增协议帧：DSH 自己把决定写进远端会话日志（审批是 `approval/asked` + `approval/decided` 这对审计事件，提问是关掉那次调用的 `tool/result`），而镜像本来就在重放这两类。`#noteRemoteAnswer`（`packages/local-plugin/src/mirror/service.ts`）在重放时把 id 记进 `runtime.remoteAnswered` 并 abort 对应卡片的控制器，桥的收尾看到这个标记就**不**再向宿主机提交决定——那个决定已经存在，再发一次只会得到 `not pending`，而把 abort 报成 `cancelled` 等于告诉模型有人拒绝了一个已经有答案的问题。代价是宿主机先答时，本地卡片最多晚一个轮询或对账周期才关闭：流不健康时回退到 `mirrorPollMs`（默认 1.5s），流健康时事件由 SSE 即时到达、对账轮询默认约 6s。

本地插件侧的 `answeringClientAttached`（`packages/local-plugin/src/mirror/answering-client.ts`）问的是「本机有没有窗口能画出站点自己的卡片」，与远端浏览器是否开着是两回事：`approval/request` 与 `user-questions/request` 都是转给 owner Client 的瀑布，没有本机 Client 附着就没人作答。它读取 `typertGateway.hasLiveClient`；`REQUIRED_TYPERT_GATEWAY_METHODS` / `TYPERT_GATEWAY_SIGNATURES` 声明在 `packages/local-plugin/src/remote/patch-contract.ts`，`apply()` 在创建镜像与主机服务之前经 `assertAnsweringClientContract` 校验，缺失或形状不符直接报错；探针自身抛错按有客户端处理。没有本机 Client 时审批请求留在队列等下一次挂载冲刷，提问则委派回远端（§8）。

**重启后的旧卡片由 `snapshot` 收尾。** 远端 agent 进程重启会清空内存里的审批与提问待决表，且不会补写 `approval/decided` 或 `tool/result`；本地卡片在屏上不能靠事件重放关闭。`GET /approvals/events` 在 `ready` 与重放的 `request` 之后写 `snapshot { pending }`，两个本地桥都按它核对：提问桥的 `QuestionWaits` 与审批桥的 `#openCards` 都会 abort 不在 `pending` 里的本地卡，并把 id 记进 runtime 的 `expiredQuestions`/`expiredApprovals`，使 `#dispatch` 尾部不把它报告成人拒绝了或向远端 POST 一份会被判 `not pending` 的答复；`pending` 里仍有的卡片保持原样。浏览器先如期答复的卡片仍由 `#noteRemoteAnswer` 根据 `approval/decided`/`tool/result` 关闭。

> **plan review 走的是同一条路。** `dsh-plan-mode` 的 `EXIT_PLAN_MODE` 用 `userQuestions.ask` 带着 `intent.kind === 'plan-review'` 提问，所以提问桥的双发也覆盖计划审阅；本地门面 Agent 没有预设绑定不影响这件事，那只决定**呈现**（各自的 `dsh-client-ui-user-questions` 会把它渲染成计划面板）。

### 挂载前排队，挂载后冲刷

`#dispatch`（`packages/local-plugin/src/mirror/approval-bridge.ts`）先查运行时。没有运行时意味着两件事：

- 如果镜像记录存在、而它的工作区在本地被移除了，**直接返回**——拆掉本地镜像不该让之后的远端工具调用被拒。这个决定留给另一个客户端或远端的审批策略。
- 否则**入队**（`#enqueue`）等挂载，`flush(record)` 在运行时出现时把队列交出去。"最早一次会话同步之前审批流就已经建立"是常态，所以这条队列是主路径；挂载时附着流（见上）保证审批先到、镜像后挂时，队列把它交给刚出现的运行时。

队列有界：每会话最多 `MAX_PENDING_APPROVALS = 8` 条（`approval-bridge.ts`），超限时丢弃最旧、保留最新，重复 id 不入队。

### 可见性不是门

待决审批属于它的会话，所以它**随手**发布到那个会话上，会话列表于是报告"等待审批"。把它攒到用户碰巧打开那个会话，会让远端工具调用一直阻塞、而且哪儿都没有迹象。**绝不替用户作答。**

### 结论词汇属于谁

`outcome` 的默认值是 `unavailable`，异常也落到它。这个默认不是偷懒：`unavailable` 在 `dsh-user-approval` 的词汇里是"没有可达的作答者"，而一次本地瀑布没人应答（`async () => 'unavailable'` 这个 `next`）正是这个意思。它读起来像一次拒绝，而一次拒绝是模型能正确处理的事实——这正是审批可以"先声明再解析"的原因，也是 §8 里提问为什么不能这样做的对照。

如果运行时在等待期间被停掉了（`runtime.stopped`），答案就**不**发出去：那个镜像已经不再跟随，把结论发回一个这边不再观察的会话只会留下一条对不上的记录。代价是远端那个审批会等到它自己的超时（如果部署配置了的话）——但那比写一条本地无法核对的结论更诚实。

审批的部署超时由 `approvalTimeoutMs` 配置（默认 0，无限等待；上限 `86_400_000` ms，`packages/remote-agent/src/config.ts`）。过期、取消或过期墓碑都会让本地卡关闭而不替用户作答。

## 8. 提问桥：QuestionBridge

`ask_user_question` 需要与审批同样的处理，也用同样的方式得到它：远端 agent 给 DSH 的 `user-questions/request` 瀑布 prepend 一个监听器（`#bindQuestions`，`packages/remote-agent/src/service.ts`），经 `GET /questions/events` 重放待决集合（`streamQuestions`，`packages/remote-agent/src/http.ts`），本地侧在把结论发到 `POST /questions/answer` 之前先通过 `scopeTarget(runtime.agent, runtime.agent)` 重建瀑布。本地实现是 `packages/local-plugin/src/mirror/question-bridge.ts` 的 `QuestionBridge`，由 `packages/local-plugin/src/mirror/service.ts` 构造——`#dispatch`、`#expire`、`#reconcile` 都是它的私有方法，`service.ts` 里没有同名的东西。

为什么是重建而不是转发，是 §7 的理由再讲一遍：`dsh-api-remotes` 拥有向浏览器转发的逻辑，但只对携带其作用域 Agent 的请求生效，而那个 Agent 是本地的门面，只有这一侧能提供。换句话说，"转发"在 DSH 里是一条**走向某个浏览器**的路，而这里需要的是"走向这个进程里的一个 Agent"——两者共用同一个瀑布名字，但终点不同。

一个具体后果：`scopeTarget(runtime.agent, runtime.agent)` 把同一个门面同时当作 target 与 agent 传下去，于是瀑布上每一个监听者看到的都是那个 Agent，而不是某个客户端的作用域。这也是这一个桥与审批桥结构上的不同——审批只需要"谁作答"，提问需要"以谁的身份问"。

### 三条与审批不同的规则

**第一条：流的存在本身就是主张。** 在被认领之前，agent 检查是否有任何提问流附着（`hasQuestionSubscriber`，`packages/remote-agent/src/service.ts`）。没有的话它调 `next()`，把问题留给远端 Web UI。审批可以承受"先认领、再解析成 `unavailable`"——那读作一次拒绝——但提问会解析成**模型要据以行动的工具结果**，所以"没人在听"绝不可以变成"用户拒绝了"。

**第二条：委托是第三种结局。** `delegated` 表示没有任何本地镜像能展示这个问题（工作区被移除了，或者没有挂载的会话，或本机没有附着的 Client / 没有本地作答 provider），所以远端应当落回它自己的 UI。本地侧正是为这种情况发它而不是 `cancelled`，而远端把它直接映射到 `next()`。`QuestionBridge` 在 `#dispatch` 里发 `delegated` 的路径：工作区已被移除、本机没有附着的 Client（`answeringClientAttached`），以及本地瀑布抛 `NO_PROVIDER`（`isNoLocalAnswerer`）。后两种尤其重要：一条被转发的瀑布只由附着的所有者客户端作答，没有的话本地等待永不 settle——任何地方都不出现卡片，远端轮次被停住，那正是 `delegated` 存在要打破的状态。

**第三条：批次必须完整。** `assertCompleteBatch`（`packages/remote-agent/src/questions.ts`）要求每个问题恰好出现一次，而这只有被问的那一方能检查；gateway 校验了形状，没校验与本调用的对应关系。

### 三个更小的决定，同一个形状

- **线上没有 `wait`。** 只有 call id 过桥。一个 `timed: true` 的等待会让本地卡片挂到**这台** Host 的 `userQuestions` 服务所拥有的前台等待流上，而那个服务从没听说过一次远端调用，所以倒计时留在远端、卡片渲染成阻塞。
- **两个接缝默认都没有时钟。** `questionTimeoutMs` 与 `approvalTimeoutMs` 都默认 `0`，即无限等待，因为 `dsh-user-questions` 与 `dsh-user-approval` 都不含定时器：它们的词汇是关于**谁**作答的，不是花了多久，而 `unavailable` 的意思是"没有可达的作答者"。部署可以主动设一个上限（配置上限 `86_400_000` ms）。过期不是用户决定，线上也这么说：DSH 自己的定时等待以 `ASK_TIMED_OUT` 关闭，那正是告诉 DSH 这次调用仍可作为迟到回复被作答的信号；而一个被 `questionTimeoutMs` 限住的**阻塞式**提问报 `ASK_CANCELLED`——它没有迟到回复路径，报成超时等于承诺一个不存在的路径。两种情况下记录都被退役而不是留着，因为一张接受无人能投递的作答的卡片，比一张会自我解释的卡片更糟。审批的过期答 `unavailable`，那是它诚实的词汇。
- **过期绝不编造答案。** 返回空批次会告诉模型用户跳过了问题，而那是又一个不同的事实。

### 过期是被重放的，不是丢失的

过期是一次性的，待决记录随之删除，所以一个在窗口关闭后才重连的桥本来什么也学不到：`questionRequests()` 不再重放那个问题，而那条实时事件当时没有监听者。所以 agent 保留一个有界的墓碑（`#expired`，十五分钟与 64 条——`QUESTION_EXPIRY_TTL_MS` 与 `MAX_QUESTION_EXPIRIES`，`packages/remote-agent/src/questions.ts`），而 `streamQuestions` 在订阅之后紧接着重放 `questionExpiries()`——**先订阅**，所以这中间落地的一次过期不会丢；**后重放**，所以一次重连仍能拿到它。

镜像是 `#expire` 关闭卡片，或者在还没有客户端见过它时把它从队列里丢掉（`#dropQueued`，`packages/local-plugin/src/mirror/question-bridge.ts`）。重复是无害的：镜像忽略一个它没有卡片的 id。`#expire` 还在 abort 之前先把等待标为"已消失"（`#waits.gone`），因为 abort 路径否则会报 `cancelled`，那等于告诉模型有人拒绝了一个远端从没收到答案的问题。

**重启是墓碑覆盖不了的状态。** 墓碑表也在内存里，所以 agent 重启会把它连同待决表一起清空，而一次长于其 TTL 的断连也会把它甩在后面。在这两种状态下，下一条流既不重放 `request` 也不重放 `expired`，而上一轮流下来的卡片会等一个没人会读的答案。所以 `streamQuestions` 在重放末尾发一个 `snapshot` 帧，点名它仍然持有的 id——写在墓碑**之后**，这正是"桥离开期间关闭的窗口仍由它自己的帧关闭"的原因，带着远端那句话，而只有静默的损失才落到对账上。

镜像的 `#reconcile`（`packages/local-plugin/src/mirror/question-bridge.ts`）在把这些卡片标为消失之后中止它们，理由与过期相同。那个主机上排队的提问也随它们一起丢掉，所以之后一次冲刷不会打开一张远端无法接收答案的卡片。早于这一帧的 agent 什么也不写，镜像于是保持它原有的仅凭墓碑的行为——这条降级路径是刻意保留的，因为一个有能力检测但沉默的版本比一个明确不检测的版本更危险。

### 锚点：为什么一个定时的镜像需要一个

有两个机制只在会话日志声明了**定时**的 `ask_user_question` schema（携带 `timeout` 参数的那种）时才运行：

- DSH 的 `userQuestions` 投影会忽略每一个 `tool/call`，直到某个 `request/header` 声明了它（`if (!fold.timed) return fold`），所以没有它，折叠保持为空，任何 `continued` 行都不会出现；
- `askTimed` 只经那个 schema 可达。

而一个镜像会话几乎从不包含那个 header：seed 是一个被 `mirrorMaxEvents` 封顶的截断尾部，而 header 坐在对话的开头。逐字重放远端 header 也不是修法——一条本地 `request/header` 描述的是**这个**会话的模型能调用哪些工具，而没有任何本地模型在跑远端的工具。

所以镜像写自己的锚点（`declaresTimedQuestions` / `localQuestionHeader`，`packages/local-plugin/src/mirror/events.ts`，调用点 `packages/local-plugin/src/mirror/service.ts`）：当快照窗口证明远端问过定时问题时，一条本地 `request/header` 被种在每一条重放事件之前，**只**列 `ask_user_question`。两种情况下远端 header 都从 seed 里剥掉，理由与 `toWireEvent` 丢弃 `developer/message` 的工具变更块相同。一个完全没有 header 的窗口不是"有定时工具"的证据，所以什么也不发明——镜像保持它原有的行为。

注意 `declaresTimedQuestions` 的实现选择：它镜像 `@deepseek-ai/dsh-user-questions` 里的 `isTimedAskUserQuestionSchema` 而不是 import 它，因为本包不能对宿主 profile 拥有的某个 peer 取运行时依赖，而那条规则只是三行属性检查。**重复三行规则而不是引入一个依赖，在这里是有意的**：一个 peer 依赖会把插件的安装与宿主机 profile 的版本绑在一起。

有了锚点，远端待决的 `tool/result` 把这次调用折成 `continued`，投影发布它，本地卡片渲染出 DSH 本来就支持的状态：`waitState: 'continued'`，没有倒计时（没有截止时间时 `countdown` 按设计是 `undefined`）。

### 窗口关闭时

`askTimed` 向模型返回 `{ pending: true }` 而轮次继续，同时会话投影把这次调用保持为 `continued`。问题名义上仍可作答，但不是通过这个桥——而原因是一条 DSH 约束而不是这里的缺口：`userQuestions.answer()`（文档里的迟到回复路径）要求那个确切的活 `Agent`（`agents.get(agent.id) !== agent` 时以 `CALLER_NOT_LIVE` 拒绝），而那个实例在轮次结束时就被注销了。之后提交的答案因此到不了模型。

桥把这件事说出来而不是接受它。过期时 agent 发一个携带问题 id 的 `expired` 帧并丢掉它的记录（`QuestionBridge` 一侧见 `#expire`）；本地侧中止那张卡片的等待，于是输入框带着原因清空，而不是提供一个提交就会被拒的输入。两侧在同一瞬间忘掉这个问题，这让一次迟到的提交保持诚实：它以"不再待决"失败，而不是被静默吞掉。

**为某个主机打开定时提问故意不是一个设置。** 那一行住在一个 agent 预设里，而 profile 补丁替换整个预设的 `plugins` 列表而不是合并一行，所以支持它会让本插件在每个版本上负责镜像 DSH 的工具表。想要它的运维人员可以直接改那个预设——在关掉那台主机的自动部署之后，那正是让改动不被回滚的手段。

`intent` 两个方向都逐字复制。它命名一个**提问方**宿主选定的呈现方式，而 DSH 自己的规则是 UI 认不出的标签落回通用选项列表，所以丢掉一个未知的会让版本偏差静默地改变卡片。

## 9. 斜杠菜单与命令执行

镜像会话的 `/` 菜单由**远端** Agent 组合，原因是结构性的。浏览器经 `ctx.remote.commands.list(sessionId)` 与 `ctx.remote.skills.list` 读目录，而两者都解析到**本地** Host 服务、由作用域注册表层支撑（`@deepseek-ai/dsh-scope` 的 `ScopedLayers.merge`）。镜像门面 Agent 不加入任何预设世代（[sessions.md](sessions.md#3-门面-agentremotemirroragent)），而 Web 表面把 `command-goal`、`command-compact`、`plan-mode` 与 `skill-filesystem` 挡在 host 平面之外，只有预设能挂载它们——所以那些层对一个镜像什么也没有。

那些注册只存在于远端 Agent 的组合里，而那正是 `installRemoteCatalog`（`packages/local-plugin/src/remote/catalog.ts`）转发到的地方。适配器替换三个实例方法，而它能这样做是因为 [files-and-terminals.md](files-and-terminals.md#2-原生文件面板为什么一层拦截就够) 已经说明的理由：Typert Gateway 每次调用都解析一次 Remote 方法，所以服务实例上的一个自有属性会为每个调用者遮蔽原型实现。

| 被替换的方法 | 镜像行为 |
|---|---|
| `commands.list(agent)` | `POST /catalog/commands`，地址由 `mirrors.catalogAddressFor(sessionId)` 给出 |
| `commands.execute(agent, line, attachments, signal)` | `POST /commands/execute`，然后 settle 的 `{commandId, result}` |
| `sessionSkillCatalog.list({sessionId}, signal)` | `POST /catalog/skills` |

`commands.list` 的参数名义上是一个 `Agent`，但被读到的只有它的 `id`：这个判断是一次镜像查表，不是一次身份比较。

### 两种寻址，一个不对称

一个**已实体化**的镜像命名它的远端会话，远端从自己的观察里导出 cwd 与预设——与 `SessionSkillCatalog` 为本地答案使用的同一个来源，所以两份目录不可能对项目根产生分歧。一个**草稿**镜像命名它的预设与远端根，远端通过 `agentPresets.acquireScope` 解析那个预设的常设组合**而不创建任何东西**：打开一个 `/` 菜单不该在另一台机器上创建会话。

这种不对称只在一处不对等——**执行**。`commands.execute` 会把 `command/run`/`command/done` 生命周期追加到会话，所以 `remoteSessionForCommand`（`packages/local-plugin/src/mirror/service.ts`）先实体化草稿，那与发送它的第一条消息是同一个动作。理由是纯结构性的：菜单是纯函数式的查询，而执行是一次日志写入，而这次日志写在会话存在的那个地方。

### 执行真的发生在远端

远端跑它自己的定义并把生命周期写进它自己的日志；两个事件经 [session-events.md](session-events.md#2-前置两条流加一个-poll) 回来，由 `dsh-client-ui-chat` 的命令节点渲染，所以本地侧什么也不合成。三条本地规则随之适用：

- **`export` 对已实体化的镜像被拒绝，`feedback` 转发到宿主机。** `/export` 的浏览器那一半按**本地**会话 id 下载（对一个种出来的镜像答 `session not found`），所以 Host 侧拒绝名为 `export` 的命令，也拒绝任何 `definitionId` 为 `@deepseek-ai/dsh-session-log-export` 的改名命令；文案点名远端 DSH web UI。标题菜单的 Download 项由 `packages/local-plugin/src/client/mirror-command-refusals.ts` 拦截。`/feedback` 经 `/commands/execute` 在拥有日志的宿主机上执行，`feedback/record` 随重放回来；草稿的日志仍属于这台机器，所以两者在那里照常工作。
- **超时不等于失败。** 远端 composer 只认 `success | error`，而 `mirrorCommandTimeoutMs` 只限制等待；远端仍在运行时，`executeCommandOnHost` 记通知 `error.mirrorCommandStillRunning` 并返回 `{ kind: 'running' }`，适配器向 composer 返回成功形的占位结果以消费草稿；真正的 `command/run`/`command/done` 仍从远端日志重放。调用方取消或远端真实错误保持拒绝。
- **`sourceEventSeq` 在远端编号里**，而命令节点把它采纳为它跟随的那条事件；`command/done` 由 `remapRemoteEvent` 改写、目标未知时丢弃（`commandDoneData`，`packages/local-plugin/src/mirror/events.ts`）。`commands.execute` 的 RPC 结果同样经镜像映射转换，映射不到就不返回该字段。

两条规则共享同一个判据：**凡是指向日志位置的值，都必须翻译；翻译不了就要丢，而不是猜。**

### 附件走提示的那条路

命令附件与 §5 是同一个问题：图片已经以 base64 到达，而 `file` 是一张过不了机器的收据，所以字节旅行、远端在 `commands.execute` 看到它们之前用自己的收据重新暂存。命令路径与提示路径共用同一个 agent 体上限，这正是两者上限不能发散的原因。

### 能力判定与失败传播

这一段的行为由四个判断决定，它们按顺序发生，每个只回答一个问题，混起来读会得出错误结论。

- **主机没广告 `session.catalog`、`session.catalog-events` 或 `session.command` → 拒绝。** `addressOf` 取到地址后调 `requireCapability`，缺少任一能力就抛 `agent/unavailable`，`ui` 键是 `error.agentOutdated`，并给出重装提示。目录来源只有远端一个，不能用本地注册表补菜单。目录事件流让 preset、工作目录或远端插件变化时立即清掉本地缓存并触发 `commands/change` / `plugin-manager/changed`。`/export` 在能力门之前按日志归属判断：已实体化镜像拒绝，草稿保持本地。`/feedback` 走命令路由的转发，同样受能力门与开关约束。
- **`mirrorRemoteCatalog: false` → 委托。** `addressOf` 第一步就返回 `undefined`，三个方法走原装实现（`packages/local-plugin/src/config.ts`，默认 `true`）。这是配置意图而不是能力协商：运维人员关掉的是转发本身，所以连拒绝也不该发生。例外是 `/export`：它在 `addressOf` 之前就判过了，所以关掉开关不会让一个已实体化的镜像重新获得本地执行；`/feedback` 与其它命令一样，开关关闭时委托给本地实现。
- **没有镜像记录的会话 → 委托。** `catalogAddressFor` 答 `undefined` 时，这条会话的日志就在这台机器上，原装答案本来就是对的。**草稿不在这里。** 草稿有记录，按预设与远端根转发（`requestFor` 在没有 `remoteSessionId` 时发的就是 `agentPreset` 与 `cwd`），远端用它们解析那个预设的常设组合而不创建任何东西——打开一个 `/` 菜单不该在另一台机器上造出一个会话。
- **能力在、但读取失败 → 原样传播。** `commands.list` 与 `sessionSkillCatalog.list` 的失败不被吞掉或替换成原装方法；失败不写入缓存，菜单拿到的是远端的错误，而不是本机注册表造出的列表。`commands.execute` 同样没有回退。（远端答"准入未命中"——这条命令不存在，或那一行解析不了——是另一回事：方法返回 `undefined`，浏览器据此退化成纯文本提示。那不是回退到本地实现，而是转达远端的答案。）

目录缓存以 `definitionId`、`name`、`description`、`input.hint`、`input.attachments` 作为签名；任一展示或准入字段变化都会触发 `commands/change`。技能读取的共享请求不携带首个调用者的取消信号，冷会话在 preset 已删除或无法租用时按 rc5 回退全局 registry，未知 Session 返回 `session/not-found`。

目录读也遵循同一条规则：本机注册表是另一台机器的答案，不能替远端补一份菜单；一次失败的读取不是主机的终局，所以它不缓存，下一次打开菜单会重新请求。执行同样不落回本地，因为那样只会在错误的地方再跑一次，而用户看到的是成功。

### 客户端那一半：为什么还要一层拒绝

服务侧的拒绝覆盖"命令真的到达了服务"的情形，但 `/export` 还有一个**纯浏览器**的半边，它根本不经过服务方法：`/export` 的页面端按本地会话 id 起一次下载，标题菜单的 Download 项也走客户端自己的入口。所以客户端也装了一层（`installMirrorCommandRefusals`，`packages/local-plugin/src/client/mirror-command-refusals.ts`），拦一个触发点：

- 标题菜单的 **Download** 项与 `/export` 的下载半边。

这层用 `ctx.inject(['sessionLogDownload'], …)` 而不是硬依赖，所以一个没有组合该服务的部署不会因为插件而加载失败——拒绝是"如果你有这个入口，我拦住它"，不是"我必须先有这个入口"。它拦的入口有自己的文案，点名远端 DSH web UI，因为这条的唯一正确操作是去那台机器上做。

**为什么服务侧与客户端两侧都要有，而不是只留一侧**：只留服务侧，`sessionLogDownload.download` 会在本地读一个不存在的日志；只留客户端侧，任何绕过 UI 的调用者（脚本、另一个插件、一个后续版本的新入口）都会成功。两侧都有，且两侧的拒绝文案指向同一处，才是完整的。反馈不再属于这一节：它的写现在转发给宿主，所以对话框和裸 `/feedback` 在镜像上照常工作。

### 会话引用（`@[label](dsh-session:…)`）的候选

rc5 的 `sessionReferenceResolver.remoteExportCandidates(agent, query, signal)` 返回的候选带**远端**会话 id 与规范 mention。镜像的 `@` 菜单不能使用本地会话索引：本地影子会话的 id（`session-<uuid>`）在远端不存在，所以本地适配器 `installMirroredSessionReferences`（`packages/local-plugin/src/remote/namespaces.ts`）在镜像分支：

- 已实体化且主机广告 `session.references` → 经 remote-agent 的 `POST /session-reference-candidates` 远端路由取候选并原样透传；
- 草稿（无远端 sessionId）、旧 agent 没有该能力、或远端调用失败 → 返回空候选并记 debug 日志，**绝不回退本地候选**；
- 非镜像会话原样委托本地 resolver。

远端路由通过 `resolveReferenceAgent`（`packages/remote-agent/src/reference-agent.ts`）调用 `sessionController.resolveAgent(sessionId)`，与 rc5 原生 UI 打开会话时相同的路径；因此冷镜像的 `@` 查询会 resume 远端 Agent 并像原生打开后一样返回候选。未知会话仍返回空候选，不会报错。文件 `@` 候选（`fileReferences`）使用同一解析路径。远端不组合 resolver 或文件 provider 时分别不广告对应能力；resolver/provider 在候选查询时抛错按各自具名错误返回。

### 这一节怎么被验证

`/` 菜单链路的每一环都有一个便宜层的检查，但它们各自只证明自己那一半：

| 层 | 证明什么 | 在哪 |
|---|---|---|
| 单元 | 哪个实现作答（转发 / 委托）、能力门、开关、草稿按预设寻址、两条读失败后的拒绝传播、`/export` 的拒绝与 `/feedback` 的转发 | `test/node/remote-catalog.test.ts` |
| 单元 | 客户端那一层拒绝（Download 一个触发点，带自己的文案，以及 Feedback 对话框照常打开） | `test/client/mirror-command-refusals.test.ts` |
| 端到端（无页面） | 带附件的命令：字节过真隧道、远端铸自己的收据、三条拒绝路径 | `test-e2e/command-attachments.e2e.ts` |
| 验收（真主机 + 真浏览器） | 在镜像会话的输入框里敲 `/`，菜单里出现**只有远端才有**的命令 | `session-slash-menu` |

最后一格是这一节唯一不能由前几格替代的：前三格都从路由或服务实例进去，而「用户敲 `/` 时看到的那个菜单」是浏览器里的一次渲染。它们分开失败，所以也分开断言。


**为什么服务侧与客户端两侧都要有，而不是只留一侧**：只留服务侧，`sessionLogDownload.download` 会在本地读一个不存在的日志；只留客户端侧，任何绕过 UI 的调用者（脚本、另一个插件、一个后续版本的新入口）都会成功。两侧都有，且两侧的拒绝文案指向同一处，才是完整的。

### 镜像 Timeline 的按需确保与错误映射

本地 profile 启用了原生 `dsh-timeline` 时，连接期协调器会按 [configuration.md](../usage/configuration.md) 的受管套件策略确保远端 Timeline；若连接时未启用或稍后才就绪，转发桥也做一次按需补救。`HostTimelinePort.ensureTimeline`（`packages/local-plugin/src/index.ts` 经 `service.ensureManagedBundleOnDemand(hostId, 'timeline')` 提供）只在**已确认镜像已实体化、非草稿**的请求上、且有效 `autoProvision` 为真时调用：

- 若健康能力缺 `session.timeline`，桥先 `ensureTimeline`，返回 `ready` 后才向远端发原编辑；返回 `not-managed` 时保持原能力缺失的 `timeline/unavailable`（`details.reason: 'capability'`）。
- 若首次转发回 `ok:false, code:'timeline/unavailable'`，桥调用一次 `ensureTimeline`；`ready` 时**只重试一次**原 payload，每次仍只把 `sessionId` 替换为远端 id；其余 `ok:false` 原样返回。
- 远端台账回答 `manually-disabled` 时返回 `timeline/unavailable`，`details.reason: 'manually-disabled'` 与 `details.site: 'bundle'|'row'`，不再发送第二次编辑、不调用 setter 覆盖用户选择。`unavailable`（`native-unavailable`、`restart-required`、`transport`）各自带原因；按需路径不在请求中途重启远端，`restart-required` 结果保留到该周期，下一次显式连接由连接协调器决定是否使用新周期的一次重启。
- 协调器按连接周期对每套件最多一次按需 ensure，并发请求合流；失败后同周期重复点击不会反复调用远端。非镜像会话完全不经过这条路径，仍走本地原生 handler；草稿仍按原规则拒绝；任何失败都不回退为本地影子写。

#### mirror 的 `/permission` 目录仍然来自本地 Host

`/permission` 的**当前值**来自会话级 `permissions` 投影：`installProjectionOverlay`（`packages/local-plugin/src/remote/projection-bridge.ts`）为镜像会话把远端 Host 的 `plan`、`permissions`、`timeline` overlay 换成远端权威值（策略表 `MIRRORED_PROJECTION_POLICY`，`packages/local-plugin/src/remote/surface-manifest.ts`，`owner: 'remote-host'`、`kind: 'host-process-only'`），所以输入框里的权限标记与远端一致。**可选预设列表**仍是另一回事：rc5 的 `permissionPresets.catalog()` 是一个**进程级、不带 Session 参数**的 Remote 方法（`dsh-permission-presets/src/index.ts`），客户端 `PermissionCatalogDirectory` 是整个浏览器进程共享的一份（`dsh-client-ui-permission-presets/src/client/catalog.ts`），没有公开的服务槽可供插件按镜像 Session 替换。因此：

- 镜像会话的权限下拉仍列出**本地 Host** 的预设；远端若配置了本地没有的自定义预设，它不会出现在列表里。
- 带参的 `/permission <name>` 仍按 §9 转发到远端（`commands.execute`），远端会用自己的预设表执行或拒绝；拒绝的文案列出远端可用的名单。
- 解决要等上游提供按会话寻址的权限目录（或客户端按会话刷新的目录 API），插件不 monkeypatch 客户端私有目录。登记在 [open-items.md](../contributing/open-items.md) 的待办表。

### 镜像投影、Timeline 与远端权威表面

`installProjectionOverlay`（`packages/local-plugin/src/remote/projection-bridge.ts`）包装 `sessionController` 的 `control`、`follow` 与 `projections` 三类导出面：镜像会话把本地折叠出的 overlay key（`plan`、`permissions`、`timeline`）去掉，改从远端 `GET /sessions/:id/projections`（能力 `session.projections`，`RemoteSessionProjectionsValue`）读取；远端不可用、未连接、返回 `null` 或读失败时**剥离**这些 `host-process-only` 键以及策略表未分类的未知键（`stripUnauthoritativeMirrorKeys`），而不是把本地折叠值当成权威；只有成功读到远端 overlay 才填入。`durable-replay` 与 `local-view` 仍由本地权威。远端权威的 baseline 按本地事件游标发布，远端变化以高于本地游标的水位发出；其他 key 仍由本地重放折叠。`plan` 与 `permissions` 的 overlay 覆盖读面，提示设置仍经 §4 的预设与策略写入。`goal` 的 `activation` 不走 overlay，而是 §3 的 `host/session/goal` 与 `session.goal-events` 两路。

`POST /timeline/edit` 的转发由 `packages/local-plugin/src/remote/timeline-bridge.ts` 的 `forwardTimelineEdit` 决定：非镜像交回本地原生 handler；草稿以 `timeline/request-failed`（`details.reason: 'draft'`）拒绝、不物化也不写本地；已物化镜像只把 `sessionId` 换成远端 id，其余字段原样转发到远端 agent 的 `/timeline/edit`，返回 `RemoteTimelineEditResult` 业务联合。本地 `installMirrorTimelineStorageGate` 对本地 `timeline` 服务拒绝为镜像写（`availability(session)` 对镜像为 false），所以即便本地也组合了 Timeline，写也不会落错机器。远端没有可写 `timeline.edit` 时答 `timeline/unavailable`，存储拒绝答 `timeline/request-failed`，两者都是 HTTP 200 业务联合的一部分；`timeline/forbidden` 是 storage 报告权限不足时的原码。按需 ensure 与错误映射见本节上文。

### 镜像 Forge 面板与远端受管套件

`forgePanel` 不是命名空间分类表的一行，而是按方法表接管：`installRemoteForgeController`（`packages/local-plugin/src/remote/forge-controller.ts`）只在原生 `forgePanel` 服务存在时安装，只替换 `FORGE_PANEL_METHODS`（`packages/protocol/src/forge.ts`）中的 **Session/SessionId 作用域**方法。非镜像与非镜像路径保留原方法并保留调用时的 `this` 与参数；镜像由 `RemoteForgePanels`（`packages/local-plugin/src/remote/forge.ts`）把 call / watch 转给远端 agent 的 `/sessions/:id/forge-panel/call|watch`，远端 `NativeForgeBridge`（`packages/remote-agent/src/forge.ts`）以 owner peer 调远端原生 `forgePanel`。全局或 URL 寻址的方法不在表里，仍在本地。原生拒绝保留 `code`、`message`、`details` 并重建为 DSH Gateway 认得的 Remote 形状，浏览器照原码分支；只有 waypoint 自身故障才抛 `waypoint/forge-unavailable`，`details.reason` 是 `not-connected`、`capability-missing`、`ensure-not-ready`、`transport-failed`、`materialize-failed` 之一。草稿的首次 Forge 调用经 `remoteSessionForForgePanel` 走 `materializeBlank` 单飞（与首条提示共用同一个单飞），只在连接可用 Forge 时物化；首条提示仍走同一个 `materializeBlank` 单飞。远端与本地连接期协调见 [protocol.md](protocol.md#6-路由) 的受管套件一节与 [configuration.md](../usage/configuration.md)。

## 10. 分类表之外的入口与现行边界

这张表分类的是 **Remote 命名空间**：一个镜像会话经 Host 的 Typert Gateway 能到达什么。那不是一个镜像触碰的全部表面。门面 Agent 活在**这个**进程里，所以任何接受 `Agent` 或 `Session` 并往里写东西的服务都能被**进程内**调用，根本不经过 Gateway；还有一些服务按路径或会话 id 寻址，不经过 Agent 名字。这些入口由实例补丁、按路径边界或镜像自己的写入边界约束，不由 `MIRRORED_NAMESPACE_POLICY` 的计数覆盖。

### 进程内写入口：续写、策略与预设

- **生成续写。** `sessionController.prompt` 在内容数组为空时表示续写当前轮次。门面在顶层镜像上把空内容转成 `{ continuation: true, requestId }`（`#sendContinuation` → `POST /sessions/:id/prompt`），主机没有可续写轮次或收件箱忙时答 `session/agent-busy`，拒绝旅行到通知面而不是悄悄丢弃。子会话镜像没有普通可续写轮次，空内容具名为 `error.mirrorSubagentContinuationEmpty`。
- **审批策略。** 本地 `approval` 服务（不是 `userApproval`）的 `setPolicy` 对镜像不追加本地 `approval/policy`，而经 `POST /sessions/:id/approval` 写入宿主；原装通知经重放回来，不需要 `agent.inject`（门面把它实现成空操作）。草稿把策略收在 `PendingBlankSession.approvalPolicy`，物化时交付。
- **权限预设。** `permissionPresets.set` 的本地原装实现用裸 appender 写 `permission/preset`、`sandbox/mode`、`approval/policy` 三个键，绕过 `setPolicy` 的适配器；镜像的切换因此转发为宿主自己的 `/permission <preset>` 命令，由宿主一次写完并重放回来。草稿把名字收在 `PendingBlankSession.permissionPreset`，物化时交付。
- **工作区重命名与文件夹编辑。** `workspaceController.rename` 的原装实现会先写本机；镜像工作区的重命名因此由 `remote/workspace-rename.ts` 的实例替换转发给宿主机（`POST /workspaces/:workspaceId/rename`），本地不先改名，远端接受后由同步读回标题。rc.1 的「Edit workspace」由客户端 `installWorkspaceEditRouting` 替换 `ctx.uiWorkspace.editProject`：本地工作区保留原方法，镜像工作区打开插件对话框（`client/mirror-workspace-edit.tsx`），其读取、检查与写入走本地 Host API 的 `host/mirror/workspace/*` 路由并最终到远端 `workspace/environment` 协议（`workspace.environment` 能力）；本地环境记录、`workspace.list`/`follow` 与 `WorkspaceView.path` 不变，不占 `workspace.dialogs.directoryFlow` 槽位（[protocol.md](protocol.md)、[workspaces.md](workspaces.md)）。
- **模型选择。** 原装 `sessionController.selectModel` 以本机目录校验并写本机默认模型；已物化镜像经 `installSelection` 转发一次，草稿记在选择字段、物化时转发，提示不携带选择（§4）。

### 标题的两层写入边界

本地 `sessionTitle` 服务是真实的进程内写者：它的自动回调会在重放的用户消息、请求头或主请求上为本机 Session 安排兜底标题、写 `session/title-llm-request` 或启动 provider 生成。对镜像来说那是在为一段不归本机拥有的对话写本地标题、甚至花一次本地模型调用。因此标题只从远端重放，并有两层互相独立的边界：

**上层：`installRemoteTitleServiceGuard`（`packages/local-plugin/src/remote/title-service-guard.ts`）。** 它由 `installSurfaceExecutor` 按 `surface-manifest.ts` 的 `host/title-service` 行安装，依赖 `TitleOwnershipPort` 的 `titleOwnedSession`、`titleOwnedSessionId`、`titleOwnedNativeDraft`（由 `RemoteMirrorService` 回答：已挂载运行时或 `pendingBlanks` 的 Session、在镜像记录行中的 Session，以及镜像工作区的原生空白草稿）。在 `rename`、`refresh`、`onUserMessage`、`onRequestHeader`、`onMainRequest`、`startPending`、`startProvider`、`runProvider`、`ensureFallback`、`appendFallback` 十个入口检查并早退：`rename` 抛本地标题重命名不可用的拒绝，其余直接返回，不追加标题、不排兜底、不启动 provider 或模型调用。普通本地与非镜像草稿的 Session 委托原方法并保留原返回值与异常。服务读取归属时形状不符或抛错按 fail closed 处理（视为镜像所有）；`sessionTitle` 未组合时没有本地兜底或标题模型可挡，安装报告视为无需处理；已安装但方法缺失或形状漂移时 `checkTitleServiceContract` 返回未激活且不改动服务，`index.ts` 记录 warning 点名缺失项，不声称上层已保护。无论上层是否装得上，下层边界都独立生效。

**下层：`installTitleWriteGuard`（`packages/local-plugin/src/mirror/title-write-guard.ts`）。** `#createSession` 在 `#enterSession` 之后、`sessions.announce` 之前包装真实或夹具 Session 的 `append`；安装失败就 detach、不宣布这个 Session、不挂载。正常 detach 与 announce 失败路径都会撤销包装并释放原 Session；重复安装或不可写的 `append` 被拒绝。保护覆盖单条 `append(type, …)` 与批量 `append(entries)`：只要其中出现 `session/title` 或 `session/title-llm-request` 且没有专用授权，就在写入前抛错，日志、投影、通知均不变；普通事件及其返回值、同步异常原样透传。

**唯一放行是专用远端重放。** `appendRemoteEvent`（`packages/local-plugin/src/mirror/events.ts`）在重放这两类远端事件时调用 `withRemoteTitleReplay(session, [event.type], write)`；授权以确切的 Session 对象为键挂在模块私有 `WeakMap` 上、只对列出的标题类型生效、在 `finally` 中撤销，一次写入后失效，事件载荷或公开布尔字段无法伪造。重放保留远端 `source`（用户、provider、fallback 等原来源），不把标题改写成用户来源，也不调用本机标题服务补写一条。

**标题类型只作为远端事实被重放。** `LOCAL_WRITE_REGISTRY`（`packages/local-plugin/src/mirror/replay/local-writes.ts`）不包含 `session/title` 与 `session/title-llm-request`，因此它们也不在 `MIRROR_WRITES_TOO` 与 `MIRROR_LOCAL_APPENDS` 中；它们仍在 `events.ts` 的远端事件词汇表（`SURFACE_TYPES` 分类）里，由 `appendRemoteEvent` 的保护路径重放。`#transcriptBeyondRecord` 读的是「水位线之上有没有本机没写过的节点」；落在水位线之上的标题类型不是本机簿记，而是记录没有计入的远端内容证据，按同一判定抬高重放地板并记录缺口。seed 直接带进来的远端标题事件本来就是投影的一部分，不需要单独的标题补 pin 入口。

**改名与空白草稿。** 空白行遵循 DSH 原生语义：DSH 原生不为空白行提供 Rename，插件不注入按钮、对话框或标题替换。插件 `PendingBlankSession` 直接改名由 `renameRemoteFor` 拒绝，不写本地、不创建远端、不排队；原生镜像工作区草稿与普通本地会话由原装 `sessionController.rename` 处理；只有已物化镜像走远端先、读回重放。已物化镜像的远端先改名与两层边界是现行机制；设计记录见[镜像会话标题的单一远端权威](../specs/2026-12-27-shadow-session-title-authority.md)。

### 路径边界的 host 级服务

`desktopFiles.open` 不能用**这台** Host 的文件系统校验一条镜像路径，再把它交给这个桌面的打开器：那要么是一个点名本机并不存在的文件的 `bad-request`，要么——当那个拼写恰好存在时——另一台机器的文件。`desktopFiles.applications` 同样：给它一个本机没有的路径，或者恰巧同名的本机文件，只能得到错误的关联列表。两个方法都答同一个点名宿主机的 `RemoteError`（`gateway/bad-request`，形如 `"<path>" lives on <host>; open it there`），并且原生的 `openPath`/`revealPath`/`fileApplications` **一次都不调用**；`applications` 不以空数组作答，因为空列表会被界面读成「没有关联应用」，而不是「这个文件在另一台机器上」。

`installMirroredPathOpening`（`packages/local-plugin/src/remote/namespaces.ts`）由 `index.ts` 挂在 host 级 `desktopFiles` 服务上（`@deepseek-ai/dsh-api-workspace-files` 的 `WorkspaceFiles` 构造时挂载的 `DesktopFiles`，`open(request, signal)` 与 `applications(request, signal)` 都是两参异步 Remote）。归属判定是 `mirror/path-owner.ts` 的 `attributeRemotePath` 加 `mirroredPathWorld`：镜像锚点及其下路径由 `remoteFileContext` 判给所属主机，远端绝对路径按 `['claims','provenance']` 判给声明它的主机或产出它的主机，歧义用通用措辞 `a mirrored host`——与 `fs`/`subprocess`/`workingDirectory` 同一套规则。路径仍然本机时原样透传原方法（不复制其校验或业务逻辑）。`patch-contract.ts` 的 `REQUIRED_DESKTOP_FILE_METHODS` 与 `DESKTOP_FILE_SIGNATURES` 对照 pinned `DesktopFiles.prototype` 检查，名称缺失或形状变动时打 warn 并整体跳过安装，不抛错。`remote.directoryPicker`、`desktopFiles.canOpen`/`hostDesktop` 都是本机能力或本地选择，不是路径动作，不在这个适配器的范围里。它是**按路径寻址的 host 级**边界适配器，不进 `MIRRORED_NAMESPACE_POLICY`。

`open-in-app/open`、`/api/session.export` 与 `/api/session.markdown` 是同一层的路径/会话边界：`remote/http-guard.ts` 在 `webserver/request` 对镜像路径或已物化镜像拒绝打开、导出与复制，本地会话与草稿透传。

`commands`、`workspaceFiles`、`fileReferences`、`skills`、`terminal` 的 host/实例补丁在 [files-and-terminals.md](files-and-terminals.md#1-文件面板与单层拦截) 与 §9；它们列在命名空间表的 `delegate` 行只是因为表按线上名字登记，具体方法由各适配器接管。

### 两个桥与三个流的边界

审批桥与提问桥的完整规则见 §7、§8：每主机一条流、无订阅者让位 `next()`、认领后双端显示先答者胜、绝不代答、运行停时不发答案、`snapshot` 收尾重启后的旧卡片，以及 `MAX_PENDING_APPROVALS = 8`、`QUESTION_EXPIRY_TTL_MS = 15 * 60_000`、`MAX_QUESTION_EXPIRIES = 64`、`questionTimeoutMs`/`approvalTimeoutMs` 默认 0。`goal/activation-changed` 流按主机一条，由同一个 `#ensureHostStreams` 附着；它只转发边沿、不重放历史。

### 仍然保留的限制与未适配路径

- **权限预设目录是进程级的。** §9 的 `/permission` 当前值来自远端投影 overlay，但可选预设列表来自本地 Host；远端独有的自定义预设不出现在下拉中，带参 `/permission <name>` 由远端执行或拒绝。上游未提供按会话目录 API 前保持未适配。
- **草稿的文件引用面板保持本地。** 文件引用 provider 解引用真实 Agent 的工作目录，草稿没有远端会话 id；打开草稿的 `@` 菜单不创建远端会话，也不为此凭空造 Agent（[files-and-terminals.md](files-and-terminals.md#1-文件面板与单层拦截)）。草稿的 `/` 菜单相反，因为命令目录只需作用域（§9）。
- **`workspaceChanges` 的轮次记录器在重放的轮次上运行。** 它自己订阅 `session/event` 且没有公开接缝；对远端 cwd 的 `realpath` 每轮失败一次并记日志。没有写错状态，是接受的噪声而不是数据缺口。
- **空白草稿不能改名。** 插件空白草稿不提供重命名，原生空白行保持 DSH 语义；只有已物化镜像走远端 rename（[sessions.md](sessions.md#重命名只写远端读回重放)）。草稿的首次 Forge 调用与首条提示共用 `materializeBlank` 单飞，但不会因为改名而物化。
- **冷会话的候选读取语义。** 文件与会话 `@` 候选都经 `resolveReferenceAgent` 走 `sessionController.resolveAgent`，与 rc5 原生打开会话相同地 resume 冷 Agent 后作答；未知会话返回空候选。`session.references` 只表示宿主组合了解析器；Agent 寻址的已适配读写在能力缺失时拒绝而非回退本地；`toolResults/watch` 以空流结束；`session.goal-events` 只供边沿，当前值另取 `get`。
- **子代理没有线上启动端点。** `startActivation` 在实例上拦截；已物化子代理的 prompt/interrupt/model 走子会话路由，草稿与本地子代理走原装；缺少 `subagent.receipt-lifecycle` 的旧宿主在 start 前被拒绝（§4）。
- **原生 Forge 与受管套件是可选组合。** 只有远端组合了官方 Forge 时 `forge.panel` 才存在且面板调用被委托；waypoint 自身故障与原生拒绝的词汇分离（§9、[protocol.md](protocol.md#6-路由)）。`manually-disabled` 是用户选择，不由自动启用覆盖。

### 客户端侧的新建工作区入口

侧栏标题、空状态选择器以及每一处 `workspace.picker` 都渲染占据 `sidebar.workspaces.directoryFlow`、`conversation.hero.workspace.directoryFlow` 与 `workspace.picker.directoryFlow` 的东西，所以占据它们就覆盖了每种语言里的每个入口点；匹配按钮的**翻译后标签**只认识 DSH 八种 locale 里的两种，所以它不是主路径。点击监听器为一个插槽覆盖不了的情况留着——一个别的插件已经占了那个 rank 的组合，于是屏幕上的触发器是别人画的——它先匹配 `aria-keyshortcuts`、再匹配 `project-add` 图标、最后才是翻译后的标签；标签层会记一条 warn，因为走到它意味着两个结构性信号里有一个动了。这一条不在 Gateway 上（它完全是浏览器侧），所以任何关于 Remote 命名空间的表都不该有它。

## 11. 各入口的观察层次

上面各节写清了「代码在哪」，但**「代码在哪」不是「它被证明过」**。判据是：哪一层能观察到这个事实；单元层证明的是**服务层的决策**（转发还是拒绝、写到哪一侧），不是用户看得见的那一半，两者分开列，因为 [acceptance.md](../contributing/acceptance.md) 已经因为把前者当成后者付过一次代价。

| 入口或边界 | 单元与真实服务层 | 这一层证明什么 | 用户可见的那一半 |
|---|---|---|---|
| 续写 | `mirror-continuation.test.ts` 的 `forwards an empty prompt as a continuation instead of dropping it` | 空内容数组被转成 `continuation: true` 而不是当普通提示发出去 | 由真实主机/界面验收覆盖继续生成链路；不证明真实大模型的语义连贯性 |
| 标题 | `mirror-continuation.test.ts` 的 `replays a remote title as the only title writer, without pinning locally`；`title-service-real.test.ts` 在真实安装的 `SessionTitleService` 与 Session 上验证镜像入口早退、普通本地会话对照及写入边界 | 重放只保留远端标题（含 fallback 原来源）且本机不写标题或启动 provider；普通本地会话仍自动起标题 | 空白行遵循 DSH 原生文案与入口，不添加插件按钮或标题替换；由 DSH 原生行为与已物化改名回归约束 |
| 模型选择 | `mirrored-session-world.test.ts` 的 `forwards the pick instead of validating it against this Host`；`mirror-selection-forward.test.ts`、`mirror-selection.test.ts`、`mirror-forwarding.test.ts` 的子代理模型选择用例 | 选择经正确入口转发、采用规范化回执、本地不写、提示体不重复携带 provider/model；未确认清除旧展示且不上报虚假成功 | 正向由 `session-model-first-turn` 与 `model-catalog` 观察；子代理选择器与未确认在真实界面的表现仍属验收清单的待覆盖项 |
| 审批策略 | `mirrored-session-world.test.ts` 的 `forwards the policy so the host records it and injects its own notice`；`patch-contract-coverage.test.ts` 的 `installs against the name DSH registers, which is \`approval\`` | 策略被发往宿主机且本地一个 key 都不写；服务名按 DSH 注册的 `approval` 查 | 需要一台配好凭据、能让模型真调一个写工具的主机才能观察到完整用户路径（见 [acceptance.md](../contributing/acceptance.md)） |
| 本地作答 | `mirrored-session-world.test.ts` 的 `refuses, because the bridge that forwarded the question holds the wait` | 镜像会话的 `answer` 被拒成 `mirror/unsupported`，而不是把作答 JSON 当文本提示 steer 进去 | 提问到达本地卡片需要审批/提问凭据环境，自动化层只到单元与桥的流测试 |
| 路径打开与关联应用 | `mirrored-session-world.test.ts` 的 `opening a path through the host desktop-files service` 套件；`patch-contract-shape.test.ts` 的 `matches the pinned desktop-files service the path refusal patches`；`patch-contract-coverage.test.ts` 的 `desktopFiles (open, applications)` | 在 `desktopFiles.open`/`applications` 上，宿主路径与镜像锚点下路径被拒并点名主机、**不**调用原生打开/关联实现，本地路径与本地应用的透传不变，形状变化时整体不安装，卸载后恢复原方法 | 原生菜单/按钮点击与「本机没有窗口/应用被拉起」仍属人工验收步骤（[open-items.md](../contributing/open-items.md#人工验收需要一个人不写进代码)） |
| 斜杠菜单与命令 | `remote-catalog.test.ts`、`mirror-command-refusals.test.ts`、`test-e2e/command-attachments.e2e.ts` 与真实浏览器的 `session-slash-menu` | 转发/委托、能力门、开关、草稿按预设寻址、拒绝传播、客户端 Download 拒绝与带附件命令过隧道 | 真实浏览器菜单出现只有远端才有的命令，是前三层不能替代的浏览器渲染证据 |
| Forge 面板与 worktree UI | `remote/forge.ts`、`remote/forge-controller.ts`、`remote/worktree-ui.ts`、`remote/worktree-ui-controller.ts` 的单元及桥测试（见 `packages/local-plugin/test/node/` 与 `packages/remote-agent/test/worktree.test.ts`）；真实远端仍取决于是否组合官方 Forge 与 worktree UI | 镜像的 Session 作用域方法交给远端原生控制器，非镜像保持 `this` 与原方法；原生拒绝保形，waypoint 故障用 `waypoint/forge-unavailable` / `waypoint/worktree-unavailable`；`worktreeUi` 表内方法逐方法转发，草稿四个入口先物化、五个控制动作拒绝，归档回执内存路由 | 真实主机 owner-peer 授权、`follow` 首帧、草稿物化与归档清理时序在真实 UI 上仍待验证（[open-items.md](../contributing/open-items.md#镜像会话的原生-forge-面板与远端-worktree)） |
| 受管套件 ensure | `remote/bundle-enable.ts` 与 `bundles.ts` 的单元；连接协调器与恢复测试 | 每个显式连接周期所有受管套件共享至多一次有界重启授权、单飞、台账 `manually-disabled` 不被覆盖、`ready` 对原生服务与 `worktrees`/`timeline.edit` 的就绪判定 | 真主机重启与插件页状态属于真实环境观察；`manually-disabled` 的最终 UI 表现由原生 Plugins 页决定 |

拒绝类断言同时断言"拒绝"与"那条本地路径一次也没被调用"——只断言抛错的话，一个先写本地再抛错的实现同样能通过。`selectModel` 的替身必须写成**同步**形状，否则形状检查会判定适配器未安装，每个用例断言的其实是替身。

## 12. 相关页

- 会话的出生、门面 Agent、归档/重命名/fork：[sessions.md](sessions.md#3-门面-agentremotemirroragent)
- 镜像标题的单一远端权威与已物化镜像的远端先改名（空白行保持 DSH 原生语义）：[标题的单一远端权威](../specs/2026-12-27-shadow-session-title-authority.md)
- 上行事件流、空洞、序号映射、压缩卡片：[session-events.md](session-events.md)
- 文件面板与单层拦截、`@` 提供者、终端：[files-and-terminals.md](files-and-terminals.md#1-文件面板与单层拦截)
- 协议权威（catalog / file-references 路由、能力名）：[protocol.md](protocol.md)
- 被替换的 Host 服务总表（本页每一条适配对应的服务都列在那一节）：[architecture.md](architecture.md#3-被替换的-host-服务)
- 安装与主机连不上时的排查：[operations.md](../usage/operations.md#11-故障排查)
