# 补齐 DSH 0.4.0-rc.1 镜像适配的四个契约缺口

状态：待批准。
深度：Deep（跨 `protocol`、`remote-agent`、`local-plugin` 的 Host 与 Client 两侧；新增远端协议路由、远端原生网关桥、本地服务适配器和镜像工作区编辑对话框，涉及归档后的映射与执行主机投影）。

这页写给维护 `dsh-waypoint` 对 DSH `0.4.0-rc.1` 适配的人。它回答上一轮审计留下的四个缺口各自怎么补：
`worktreeUi` 的镜像转发、镜像工作区的 “Edit workspace” 文件夹同步、`session/searchStream` 的检索语义、
`workingDirectoryHost` 投影的归属；并给出每条的验收证据与验证层次。机制背景见
[session-adapters.md](../internals/session-adapters.md)、[workspaces.md](../internals/workspaces.md)、
[local-state-ownership.md](../internals/local-state-ownership.md)、[protocol.md](../internals/protocol.md)。

## 1. 背景与目标

`adapt-dsh-040-rc1` 已把仓库迁到 `0.4.0-rc.1`，并用 `check --probe`、全量单测、隔离本机加载和
`native3` 的 `native3-mirror-acceptance`（54 项）证明插件能加载、能力完整、镜像工作区与会话可用。
随后一次逐契约比对列出四件当时明确未实现、留给决策的事：

1. rc.1 把 worktree 生命周期从 `forgePanel` 移到新的 Session 寻址命名空间 `worktreeUi/*`，本插件把它
   标成 `refuse`，镜像会话在 rc.1 的 worktree 界面里什么都做不了（rc.5 曾通过 Forge 面板远端建树）。
2. rc.1 新增 “Edit workspace” 对话框（改名 + 管文件夹），并新增 `workspace/updateEnvironment`、
   `workspace/checkResources`；镜像工作区在本地用这个对话框改文件夹会改到本机的空锚点环境，和
   `mirrors.json` 的远端记录漂移。
3. `session/search` 变成流式的 `session/searchStream`，由新的 `sessionSearch` 服务按持久化日志建全文索引；
   镜像会话是否还会被搜到没有单独验证。
4. `workingDirectoryHost` 投影在本地策略表里归为 `local-view`，但 rc.1 的
   `workspace-root/change` 事件会携带执行主机 `{ id, cwd }`，本地重放就能折出它；镜像使用了远端
   execution host 时，镜像侧需要如实反映。

目标：

- 镜像会话在 rc.1 的原生 worktree 界面里获得与原生会话同样的远端行为；本地 `worktrees` 安全网继续
  拒绝误路由，正常路径一次也不触发。
- 镜像工作区能改名、能管理远端环境的文件夹列表与主目录（增删、设主目录、远端可用性校验），失败不写
  本地，两端不漂移。
- 镜像会话在本机会话搜索里仍能被搜到；部署不启用或索引不可用时与原生语义一致，不静默丢失。
- 镜像会话的 `workingDirectoryHost` 投影反映远端最后一次 `workspace-root/change` 选中的执行主机，
  不把本地机器的选择冒充远端；归类与事实一致。
- 以上每条都有机器可跑的验证；用户可见的行为以真实主机场景为证。

## 2. 范围与非目标

**范围**

- `@dsh-waypoint/protocol`：新的窄协议路由与信封（镜像会话的 `worktreeUi` 一元调用与 `follow` 流；
  镜像工作区的远端环境读取、更新与资源检查），及导出清单更新。
- `packages/remote-agent`：远端原生 `worktreeUi` 网关桥（仿 `NativeForgeBridge` 的 owner-peer 调用）、
  远端环境读取/更新/检查路由与能力广告。
- `packages/local-plugin`：`worktreeUi` 适配器替换（镜像转发、非镜像保留原方法）、
  `worktreeCleanup` 的归档后回执映射、镜像工作区的 Host API（读环境、更新环境、检查资源）与
  客户端编辑对话框、`workingDirectoryHost` 投影归类修正、`searchStream` 的清单与集成测试、表面
  清单与文档。
- 对应测试、`CHANGELOG.md` 的 `## Unreleased` 记录、机制文档同步。

**非目标**

- 不保留 rc.5 的 `forgePanel` worktree 兼容分支；旧 agent 缺能力时明确失败，不回退本地执行。
- 不在本地实现、补全或模拟任何 worktree 操作；不替远端做 Git 或目录操作。
- 不让 `worktreeUi` 以外的新 worktree 方法面自动获得转发；方法表是权威，逐项维护。
- 不把远端目录映射成本机可浏览的多文件夹文件树；镜像工作区的本地锚点仍是一个空目录，镜像会话的
  文件操作继续经既有文件适配器走远端。
- 不重画、分叉或替换原生 `Edit workspace` 对话框用于本地工作区；本地工作区完全走原生入口。
- 不改变 `searchStream` 的检索/排名/分页语义，不在本机为镜像另建全文索引，也不把镜像正文复制进
  本机持久化存储。
- 不把本地 `toolExecHost` 变成远端事实（rc.1 已无该键，见 5.4）。
- 不新增用户配置键；不把版本号提升为发布。
- 不改写既有已批准规格；本规格只补充四处缺口。

## 3. 用户与场景

1. **镜像新会话直接建 worktree。** 镜像工作区的未开始会话显示 worktree 开关。选分支、命名并发送首条
   消息：请求在远端原生控制器里等待并创建远端 worktree，成功后远端会话在远端 worktree 目录执行；
   本地镜像重放目录事件。
2. **失败、重试、撤回、恢复与回到项目。** 分支已存在、名称非法、创建失败时，原生卡片给出原因；停止、
   重试、撤回、恢复目录、回到项目各走远端原生实现，本地只把原生 `worktreeUi/*` 错误码原样交回界面。
3. **归档后的清理反馈。** 镜像会话归档后影子被删，原生 worktree 界面的 `worktreeCleanup` 询问仍需
   找到原宿主和远端会话，等待远端清理结束并按 `scheduled`/`retained`/`removed`/`failed` 反馈。
4. **编辑镜像工作区。** 宿主侧栏镜像工作区右键 “Edit workspace”：对话框显示远端名称与远端环境的
   文件夹列表、每个文件夹在远端的可用性；改名、增删文件夹、设主目录，保存时改名与该环境写远端，
   失败保持两端不变。添加文件夹用远端主机/目录选择。
5. **本地工作区编辑不变。** 本地工作区右键 “Edit workspace”：原生对话框、原生本机文件夹选择与
   原生本机检查，行为与 rc.1 原装一致。
6. **另一端改了环境。** 在另一台 DSH 改了宿主机上镜像工作区的环境后，本地下一次打开镜像
   编辑对话框显示新列表；本地注册表与锚点不变。
7. **搜索镜像会话。** 在本机会话搜索框输入只出现在某镜像会话日志里的词，结果里出现该镜像会话，点击
   能打开。
8. **镜像会话使用远端执行主机。** 远端会话在远端切成另一台执行主机后，本地镜像的会话信息显示的是
   那台远端执行主机及其目录，不显示成本机；本地不提供把镜像会话切到本机或其他执行主机的入口。

## 4. 需求与验收（Given / When / Then）

### R1 `worktreeUi` 镜像转发

- Given 本机 rc.1 组合挂载了 `worktreeUi` 服务且该会话是镜像，When 原生 worktree 界面调用
  `worktreeUi/follow`、`revisit`、`worktreeBases`、`requestWorktree`、`cancelWorktree`、
  `stopCreation`、`retryWorktree`、`restoreWorktree`、`continueInProject` 中任意一个，
  Then 适配器以远端 session id 经新协议路由调远端原生 `worktreeUi` 网关，不调用本地原方法，不读
  本地锚点做 Git；结果或 `WorktreeUiState` 帧原样回到调用方。
- Given 调用者是本地非镜像会话，When 调上述任一方法，Then 以调用时 `this` 与原始实参调用原方法，
  行为与原装一致。
- Given 镜像草稿（`startBlankSession` 建出的、还没有远端会话 id 的空白镜像）打开 worktree 界面，
  When 原生界面订阅 `follow`、调用 `revisit`/`worktreeBases`/`requestWorktree`，Then 适配器先经与
  Forge 面板共用的单飞物化草稿（`remoteSessionForForgePanel` → `materializeBlank`）取得远端会话，
  再用该远端 id 转发；物化不可用（宿主机断连、agent 缺能力、既有物化失败）时流以空流结束且不创建
  空会话，一元调用以 waypoint 的具名失败拒绝。
- Given `cancelWorktree`、`stopCreation`、`retryWorktree`、`restoreWorktree`、`continueInProject`
  被调用在草稿上（正常界面不会：这些按钮只在有请求或创建后出现），When 草稿没有远端会话 id，
  Then 不物化、以 `worktreeUi/session-started` 之外的方式明确拒绝（waypoint 具名失败，`retryable:
  false`），不作用于本地。
- Given 宿主机断开、agent 缺少能力或远端原生服务未组合，When 调任一转发的 `worktreeUi` 方法，
  Then 以与 Forge 面板同类别的 waypoint 具名失败或远端能力缺失错误拒绝（读操作报错而不是空列表，
  写操作明确未发生），不回退本地实现。
- Given 远端原生 `worktreeUi` 抛出带码的 `RemoteError`（`worktreeUi/branch-exists`、
  `worktreeUi/invalid-branch`、`worktreeUi/invalid-name`、`worktreeUi/not-a-checkout`、
  `worktreeUi/session-started`、`worktreeUi/session-busy`、`worktreeUi/not-waiting`、
  `worktreeUi/no-worktree`、`worktreeUi/restore-failed`），When 经镜像调用，Then 本地调用方收到
  同一 `code`、`message` 与 `details` 的 Remote 形状错误，原样给原生界面按码分流。
- Given 镜像会话归档后影子已删，When 原生 worktree 界面询问 `worktreeCleanup(sessionId, revision)`
  或带 revision 等待完成，Then 适配器按归档时保存的短期映射找到宿主与远端会话并转发；映射在连接
  断开或适配器卸载时清空；找不到映射时答 `null`，不猜宿主。
- Given `worktreeUi` 为镜像方法安装了转发，When 任何本地 `worktrees` 服务方法收到镜像会话，
  Then 安全网仍在实际副作用之前抛 `mirror/unsupported`，且正常转发路径一次也不触发它。
- Then `MIRRORED_NAMESPACE_POLICY` 中 `worktreeUi` 不再整命名空间 `refuse`，改为逐方法
  `MIRRORED_METHOD_POLICY`（`worktreeUi/*` 10 个方法均为 `forward`）；方法表门禁从安装的
  `dsh-client-ui-worktree` 生成描述符核对无遗漏无多余；`sessionWorktree` 投影的 `durable-replay`
  归类保持不变。

### R2 镜像工作区的文件夹同步

- Given 镜像工作区，When 打开的 “Edit workspace” 显示文件夹列表，Then 列表来自该镜像工作区宿主上
  当前默认环境的资源（主目录在前），不是本地空锚点目录。
- Given 镜像工作区，When 对话框做文件夹可用性检查，Then 检查在宿主机执行（远端
  `workspaceRegistry.environments.unavailable`，与原生 `workspaceController.checkResources` 同一
  判定），不可用标记来自远端结果；本地不对远端路径做本机 `fs`
  判定。
- Given 镜像工作区，When 保存改名，Then 经插件 Host API 的镜像改名路由（复用既有远端优先
  `renameWorkspace` + `applyRemoteTitle`）写宿主，本地行随后更新为 `<host label> · <title>`。
- Given 镜像工作区，When 保存更改后的文件夹列表，Then 以远端 `updateEnvironment(远端 environmentId,
  resources)` 为唯一写；远端接受后本地不写任何环境记录或工作区行，下次打开对话框读到的就是新
  资源（见 5.2）；远端拒绝（`workspace/environment-not-found`、
  `workspace/environment-resources-invalid`）时远端未改、本地未写，调用方收到原码错误并在对话框
  显示与原生同类的失败。
- Given 镜像工作区，When 对话框的 “Add folder” 被点击，Then 打开远端主机/目录选择（插件已有远端
  目录浏览能力），选定远端目录后加入待保存文件夹列表；不打开本机目录选择器。本地工作区的
  “Add folder” 仍打开原生本机文件夹选择。
- Given 镜像工作区，When 保存失败、取消或对话框关闭未保存，Then 本地与远端均不变；没有本地补偿
  回滚之外的写。
- Given 镜像工作区改名与文件夹同时变更，先改名成功再文件夹被远端拒绝，When 保存失败，Then 改名已在
  两端生效并保持，文件夹未改；界面显示失败。
- Given 另一个 DSH 客户端改了宿主机上的镜像工作区环境，When 本地重新打开镜像的编辑对话框，
  Then 显示新资源与新主目录；本地注册表与锚点不变。
- Given 本地工作区，When 使用 “Edit workspace”，Then 原生对话框、原生本机选择与原生本机检查均
  不变。

### R3 会话搜索

- Given 本机 rc.1 组合启用了 `sessionSearch` 并已索引，When 本机会话搜索输入只出现在某个活动镜像
  会话日志里的词，Then 结果的 `items` 含该镜像的本地 session id，其 `field`/`snippet`/`highlights`
  与原生日志索引一致；该结论以真实 `sessionSearch` 服务运行（sqlite 后端、临时目录）的输出为准。
- Given 本机 `sessionSearch` 未启用或索引不可用，When 搜索，Then 与原生一致返回
  `{ type:'done', hasMore:false, available:false, complete:true }` 或以 `sessionSearch` 原生错误
  形态失败；插件不把它变成“无搜索结果”。
- Given 镜像会话被归档，When 搜索且 `archived` 为 `exclude`（默认），Then 该镜像不在结果中；
  `archived:'only'` 时按原生归档集合包含规则处理。
- Given 本机按 `sessionId` 对镜像执行 `searchSession`（单会话内搜索），Then 得到与跨会话搜索一致
  的命中。
- Then 客户端与协议不再引用已移除的 `session/search`；`session/searchStream` 在表面清单中有明确行。

### R4 `workingDirectoryHost` 投影

- Given 镜像会话重放的事件流中出现 `workspace-root/change` 且 `data.host` 非空，When 本机
  `sessionProjections.stateOf(mirrorSession, 'workingDirectoryHost')`（或客户端 `useProjection`）
  读它，Then 得到 `{ id, cwd }` 与事件里的一致，不是本地进程的 `null`/旧值。
- Given 镜像会话的重放中 `workspace-root/change` 不带 `host`（或之后的事件清除选择），Then 投影为
  `null`，本机不把本地执行主机写进镜像。
- Given 镜像会话，When 调用本机 `workingDirectory.set(agent, path, signal, host)` 或
  `setHost(agent, host, signal)` 指定与镜像宿主不同的执行主机，Then 仍以既有
  `WORKING_DIRECTORY_REMOTE` 拒绝且不写任何投影；同一宿主或无 host 的调用继续转发（已实现）。
- Given 镜像会话在远端切换执行主机后新事件被重放，When 客户端显示会话环境，Then 显示该远端执行主机
  与目录。
- Given 本地会话，Then 投影与行为完全不变。
- Then `MIRRORED_PROJECTION_POLICY.workingDirectoryHost` 为 `{ owner:'local-host', kind:'durable-replay' }`；
  归类测试同步；`toolExecHost` 按 5.4 从 rc.1 的策略与夹具中移除。

## 5. 设计

### 5.1 `worktreeUi` 的镜像转发（方案 A：原生网关桥，与 Forge 面板同一模式）

**已核对的 rc.1 事实（只读安装树）**：`@deepseek-ai/dsh-client-ui-worktree` 的 `WorktreeUiController`
在 host 侧注册 namespace `worktreeUi`，`@Remote` 方法恰为 10 个：`follow`（stream，首参 `session`）、
`revisit`、`worktreeBases(session, query)`、`requestWorktree(session, from, name)`、
`cancelWorktree(session)`、`stopCreation(session)`、`retryWorktree(session, fetch)`、
`restoreWorktree(session)`、`continueInProject(session)` 为一元方法，`worktreeCleanup(sessionId,
revision)` 首参是直接的 `sessionId` 而非 Session lookup。所有方法的取消信号是末尾 `signal` 参数，
连线字段名均为 `sessionId`（已从 `lib/typert.host.js` 逐方法核对参数来源）。`worktreeUi` 控制器自身
监听 `agent/inbox/inserted` 调 `worktrees.holdTurn`、监听 `session/event` 与
`worktree/session-changed` 刷新观察。`ForgePanelController` 在 rc.1 只剩 `requestWorktree(session)`
与 `restoreWorktree(session)` 两个 worktree 方法（`requestWorktree` 收窄为把 `from=null,name=null`
传给 `worktrees.request`），其余 worktree 生命周期方法只在 `worktreeUi`。

**决策**：沿用 Forge 面板桥的三层结构，镜像的 `worktreeUi` 调用转给拥有会话的远端原生网关，不在本地
重算任何状态。

1. **协议（`packages/protocol`）**：新增
   `worktreeUiCallPath(sessionId)` = `${sessionPath(sessionId)}/worktree/call`（POST，正文
   `{ method, args }`，`args` 是除 Session 首参外的其余业务字段）与
   `worktreeUiWatchPath(sessionId)` = `${sessionPath(sessionId)}/worktree/watch`（POST，SSE）。
   正文校验对照协议侧的 `WORKTREE_UI_METHODS` 表（方法名、`call|stream` 载体、除 Session 首参外的
   字段名；`worktreeCleanup` 的 `sessionId` 由路径提供、正文只带 `revision`）。结果信封与 Forge 相同：
   一元方法答原生成功 `{ ok:true, value? }` 或原生失败 `{ ok:false, error:{code,message,details?} }`；
   流在首帧前失败以 JSON 拒绝，首帧后失败即结束流。能力名 `session.worktree`。原生 `void` 省略
   `value` 与显式 `null` 分别保留，与 Forge 桥同一规则。
2. **远端 agent（`packages/remote-agent`）**：新增 `NativeWorktreeUiBridge`（仿 `NativeForgeBridge`：
   每次调用时取 `ctx.get('typertGateway')`、`ctx.get('worktreeUi')`、`ctx.get('connection')?.browserPeer`，
   任一缺失则不可用且不广告能力；用 `gateway.invoke/stream` 以 owner peer 调
   `namespace:'worktreeUi'`，参数填远端 `sessionId` 与其余业务字段；原生失败保留为
   `{ ok:false, error }`，非原生错误抛协议失败）。HTTP 路由与 SSE 转发仿 `forge-panel-watch`。
   `worktreeUi` 只在远端组合有该服务时广告能力；不组合时路由可达但返回确定的 waypoint 失败，不崩 boot。
3. **本地适配器（`packages/local-plugin/src/remote/worktree-ui-controller.ts`）**：替换
   `worktreeUi` 服务实例上的 10 个方法，规则与 `forge-controller.ts` 相同：
   - 首参 Session/SessionId 经 `sessionIdOf` 取本地 id，`mirrors.mirrorFor(id)` 命中才转发；
   - 非镜像或取不到 id 时以调用时 `this` 与完整实参调原方法（含末尾 `signal`），异步方法返回
     Promise、流方法保持 async generator；原控制器缺某方法时本地调用仍按原装报错，镜像调用仍可转发；
   - 镜像一元：取远端 id → 新协议一元路由；镜像流：远端 id 后转发新协议 SSE 流；
   - 取远端 id 时，已实体化镜像直接用 `mirror.remoteSessionId`；草稿按下面第 5 条；
   - 远端失败的 `{ ok:false, error }` 在本地重建成带 `isDSHRemoteError:true` 与 `code`/`details` 的
     Error（与 Forge 的 `nativeFailure()` 同形），使 Typert Gateway 按错误码原码回到浏览器；waypoint
     自身故障用 `waypoint/worktree-unavailable`（原因 `not-connected`/`capability-missing`/
     `materialize-failed`/`transport-failed`）。
   - `worktreeCleanup` 是 SessionId 直传而非对象：本地 id 先查 `mirrors.mirrorFor`；未命中时查归档
     回执映射（下条）；仍未命中则调原方法（本地会话语义）。
   - 安装与卸载走现有 surface-executor 机制：清单新增 `worktree-ui-controller` 行（`services:
     ['worktreeUi']`，optional），由 `SURFACE_HANDLERS` 里的处理函数安装；不新增启动注入列表。
4. **归档后回执映射**：`worktreeCleanup(sessionId, revision|null)` 在原生 rc.1 中是在影子删除后由
   `workspace/archive-notice` 与 `workspace/sessions-archived` 监听器立即询问的。沿用提交 `91ea56a`
   删除的 Forge 归档回执（内存 `Map<localSessionId,{hostId,remoteSessionId}>`）形态，在镜像服务新增
   同形的 worktree 归档回执表，只在远端归档成功并删除影子（`archiveWorkspaceSession` 与
   `workspaceRegistry` 归档路径）时写入；适配器卸载或 `dsh-waypoint/host-disconnected` 时按宿主清空。
   这是路由状态，不是第二个 worktree 或归档注册表，不写磁盘。
5. **草稿规则（决定：五个动作先物化，其余拒绝）**：镜像工作区新建会话（`startBlankSession`）
   建出的空白镜像还没有远端会话 id（已核对：`#createBlankSession` 建本地 `PendingBlankSession`，
   只有 `materializeBlank` 首批创建远端会话）。rc.1 原生 `WorktreeToggle` 只在 `follow` 流给出
   `worktree.editable === true` 时显示；若 `follow` 对草稿返回空流，新镜像会话在首条消息前看不到
   worktree 开关，也无法在发送前选择 worktree——这正是 rc.5 经 Forge 面板物化的同一需求。
   因此对镜像（含草稿）调用 `follow`、`revisit`、`worktreeBases`、`requestWorktree` 时，适配器先经
   `remoteSessionForForgePanel(localSessionId)`（与 Forge 调用共用同一个 `materializeBlank` 单飞）
   取得远端 id，再转发；物化失败按 waypoint 的 `materialize-failed` 拒绝或结束流，不创建空会话，
   不触碰本地。对 `cancelWorktree`、`stopCreation`、`retryWorktree`、`restoreWorktree`、
   `continueInProject`，草稿上没有远端会话，原装位置也不会有请求或创建，故不物化，直接以
   `mirror/unsupported`（`retryable:false`，文案说明草稿尚无远端工作树）拒绝；
   `worktreeCleanup` 对草稿答 `null`。
6. **`forgePanel` 的两个残余方法**：rc.1 的 `forgePanel/requestWorktree(session)` 与
   `restoreWorktree(session)` 仍在 `FORGE_PANEL_METHODS` 表内并由现有 Forge 桥转发；不改动。新 worktree
   界面只调 `worktreeUi/*`。两份实现并存但各自有原生调用者，不是重复实现。
7. **安全网**：`remote/worktree.ts` 继续作为本地 `worktrees` 服务的拒绝守卫，不改成转发；正常路径
   在 `worktreeUi` 层已分流，本地 `worktrees` 不应收到镜像。错误文案去掉“尚未实现转发”的陈述，
   改为指向“经远端 worktree 界面操作”的说明。
8. **失败与边界**：
   - 能力检查用 `hosts.supportsAgent(hostId,'session.worktree')`；`hostInfoFor` 存在而能力缺失才报
     “reinstall agent”，宿主机不在则报断连，与 workspace rename 的区分方式相同。
   - 调用时 `this` 保留本地原方法分支（Typert Gateway 的按调用视图上 `this.ctx.invocation` 不丢）。
   - 取消：一元路由把 `signal` 传给远端请求与远端网关；SSE 流在客户端 abort 时关闭。
   - 同一 `follow` 被两名订阅者打开：原生控制器自己持有每 Session 的 watch，桥不缓存帧、不合并
     订阅者；每个订阅各开一条 SSE，断开即取消该条。
   - 方法表与生成描述符的门禁：新增 `scripts/check/check-worktree-surface.mjs`（仿
     `check-forge-surface.mjs`），从安装的 `dsh-client-ui-worktree` 生成描述符核对
     `WORKTREE_UI_METHODS` 无遗漏无多余，并在根 `pretypecheck` 运行。

**被拒绝的方案**：B) 在本地重算 worktree 状态或执行 Git，会复制远端的挂起/阶段/失败状态机，分歧面
就是 rc.5 规格已拒绝过的；C) 只给模型工具入口，用户得不到原生开关/进度/恢复/清理反馈。

**风险与证据等级**：远端原生 `worktreeUi/*` 方法是否对 owner peer 的 Gateway `invoke` 全部可调用、
`follow` 首帧与 `worktreeCleanup` 在影子删除后的真实时序，当前只有只读源码证据（生成描述符的
`invocation.kind:'direct'`、`source:'lookup'`），没有真机场景证据——列入第 10 节的未验证项与
验收场景。`worktreeUi` 与 Forge 面板共用同一 Gateway；Forge 桥已在 rc.5 有真机验证，但 rc.1 的
owner-peer 授权仍需真机证明。

### 5.2 镜像工作区的文件夹同步（方案 A：插件对话框 + Host API + 远端环境写）

**已核对的 rc.1 事实**：
- `WorkspaceController.updateEnvironment({environmentId, resources})` 在宿主端调
  `workspaceRegistry.environments.setResources`，后者对**新**路径调用 `realpathNormalize` 并
  `stat` 本机目录，对已存路径不检查。它不接收 `workspaceId`。
- 工作区的目录等于其默认环境的第一项资源；`Workspace` 实体没有 `path` getter，`WorkspaceView.path`
  由 `environments.mainDirectory(defaultEnvironmentId)` 投影而来；`updatedAt` 取工作区与环境记录
  较晚者。`EnvironmentStore.setResources` 是公开方法但只接受本机存在的目录。
- `checkResources({resources})` 只读宿主机文件系统，不写记录。
- `workspace/follow` 的 `WorkspaceFeed` 监听 `domain/changed`：`environments` 表变化发
  `environment` 帧（并为其默认环境受影响的每个工作区再发 `upsert`）；环境删除发
  `environmentRemoved`。
- 原生 `Edit workspace` 对话框（`EditProjectDialog.tsx`）是封闭 React 组件：读取本机
  `workspaces.environments`（默认环境资源），`foldersEditable` 只看全局
  `remoteAccess('workspace/updateEnvironment')` 且本地环境存在，可用性经本机
  `workspaces.checkResources`，保存时客户端依次调 `workspaces.rename` 与
  `workspaces.updateEnvironment(defaultEnvironmentId, resources)`；“Add folder” 渲染本机
  `workspace.dialogs.directoryFlow` 槽位。
- 对话框有两个打开入口：workspace 右键菜单的 `workspace.edit` provider（item id `edit`）与
  Session 面板的 `conversation.session.panel.environment.row`；**两者都调
  `ctx.uiWorkspace.editProject(workspaceId)`**（`UiWorkspaceService.editProject` 在客户端服务实例上，
  源码 `navigation.ts` 第 235 行），这是客户端重定向的唯一汇合点。桌面/Web 都有该服务。
- 插件客户端已有 `installNativeWorkspaceRouting`（替换 `uiWorkspace.startSession`/`openWorkspace`
  的实例方法，按 `api.state().mirroredWorkspaces` 判断镜像）这一先例；也有 `HostsApi` 与
  `host/workspace/*`、`host/session/blank` 等 Host API 路由，本机 `host/workspaces` 可读镜像工作区。
- `ListWorkspacesResult` 的 `RemoteWorkspace` 目前只有 `workspaceId/path/title/sessionIds/
  archivedSessionCount/createdAt/updatedAt`，没有环境资源列表或环境 id；`toWorkspaceLike` 只从
  `registry.environments.mainDirectory` 取路径。`workspaceRegistry.environments.require(id)` 是公开
  读取方法；远端 `Workspace` 实体有 `defaultEnvironmentId` 但不随现有协议发出。本项不扩展
  `RemoteWorkspace`，环境的读取走新增的专用路由（见下）。

**决策**：镜像工作区的编辑由**插件客户端自己渲染的对话框**（镜像版 “Edit workspace”）承担，
数据与写操作走**插件 Host API 的镜像环境路由**（Host 侧调远端），**不调用原生对话框**，也不让
本地注册表里的镜像环境记录承载远端路径（`setResources` 的本地 `stat` 使那不可行，且那会制造
本地第二写者）。本地工作区继续走原生对话框。

**5.2.A 客户端重定向**：插件客户端替换 `ctx.uiWorkspace.editProject`：本地工作区调原方法；镜像
工作区（按 `api.state().mirroredWorkspaces`）打开插件自己的镜像编辑对话框。右键菜单项与 Session
面板环境行因此都自动分流，不需要遮蔽槽位、不需要 DOM 改写、不需要触碰原生组件。对话框显示：
- 名称输入框（宿主上的当前远端标题，由读路由返回）；
- 远端默认环境的文件夹列表（主目录在前，标“主目录”，每项带远端可用性）；
- 每项的“设为主目录”“移除”、底部“添加文件夹”与提示文案；
- 保存/取消、保存中禁用、远端拒绝时按 `workspace/environment-resources-invalid`（含不可用路径时
  显示不可用提示并重标）、`workspace/environment-not-found`/`workspace/not-found`（显示“已不存在”）、
  其他（保存失败）三类显示，与原生文案按插件本地化词条（中/英）。

**5.2.B Host API 与远端协议**：
- 远端 agent 不挂载 `workspaceController`（已核对：`packages/remote-agent` 只直接读
  `ctx.workspaceRegistry`），所以远端环境路由直接调 registry 的公开接口，而不是转发
  `workspaceController` 方法：
  - `GET /workspaces/:id/environment`（`id` 为远端 workspace id）答 `{ workspaceId, title,
    environment: { environmentId, resources, createdAt, updatedAt } }`；`title` 取远端工作区标题，
    供对话框显示；读 `registry.get(id)` 的 `defaultEnvironmentId` 与
    `registry.environments.require(...)`；未知工作区 `workspace/not-found`；工作区没有默认环境
    （rc.1 总有）按不可能处理。
  - `POST /workspaces/:id/environment`，正文 `{ resources }`，答 `EnvironmentValue`；调
    `registry.environments.setResources(workspace.defaultEnvironmentId, resources)`，把
    `EnvironmentUnknownError`/`EnvironmentResourcesInvalidError` 分别映射为
    `workspace/environment-not-found`/`workspace/environment-resources-invalid`（含
    `details.resources`），与原生 `workspaceController.updateEnvironment` 同码同形。
  - `POST /workspace-resources/check`，正文 `{ resources }`，答 `{ unavailable }`；调远端
    `registry.environments.unavailable(resources)`。
  - 能力名 `workspace.environment`（三个路由共享；旧 agent 缺能力时本地给出明确失败）。
- 本地 Host API（`host-api/handler.ts` 与 `client/api.ts`）新增四条路由，入参一律用**本地**镜像
  工作区 id（宿主侧经 `mirrors.remoteWorkspaceFor` 解析到宿主与远端 workspace id），客户端全程
  不需要知道远端 id：
  - `host/mirror/workspace/rename`：`{ localWorkspaceId, title }`，调 `hosts.renameWorkspace` 后
    `mirrors.applyRemoteTitle`。
  - `host/mirror/workspace/environment`（读）：`{ localWorkspaceId }`，调远端环境读路由，返回
    `{ title, environment }`。
  - `host/mirror/workspace/environment/update`：`{ localWorkspaceId, resources }`，调远端环境写
    路由，返回 `{ environment }`。
  - `host/mirror/workspace/environment/check`：`{ localWorkspaceId, resources }`，用 `resources`
    （对话框当前草稿列表）转发远端 `checkResources`，返回 `{ unavailable }`；这样用户加入的新目录
    在保存前可查。
  四条路由在镜像记录不活动（`remoteWorkspaceFor` 返回 `undefined`）、宿主机未连接或 agent 缺
  `workspace.environment` 能力时都以具名失败拒绝，不回落本地写或本地检查。
- **本地镜像环境记录不写远端数据**：本地工作区行与 `WorkspaceView` 来自本地 `workspaceRegistry`
  与原生 `workspace/follow`，镜像工作区的默认环境仍是本机空锚点；本地
  `environments.setResources` 会对新路径做本机 `stat`，远端路径也写不进去。**决策**：本地不镜像
  远端环境的资源列表，不新增本地副本、不改写本地环境记录，也不在 `workspace.list`/`follow` 上
  对镜像环境做投影覆盖。**每次打开镜像编辑对话框、每次检查都从宿主实时读取**（读路由见上），
  所以另一客户端改了远端环境后下次打开即见，且只有一个事实所在（宿主），没有本地第二写者。
  因此 `workspace/follow` 与 `workspace.list` 无需补丁，`WorkspaceView.path` 对镜像仍是本地锚点，
  `host/workspaces` 与设置面板的显示不变。

**5.2.C 入口与本地分支**：`uiWorkspace.editProject` 的替换按
`api.state().mirroredWorkspaces` 判定；本地工作区调原方法（原生对话框、原生本机选择、本机检查）。
镜像工作区打开插件对话框。`Edit workspace` 两个原生入口都经 `editProject`，所以无需修改菜单
provider 或槽位；客户端的 Session 面板环境行也经同一方法，分流一致。插件的镜像对话框使用自己的
远端目录浏览（复用 `api.listDirectories(hostId, path)` 或既有工作区添加对话框的远端目录浏览
组件），不使用 `workspace.dialogs.directoryFlow` 槽位。**因此不占用第 4 个目录流槽位**；原生
`workspace.dialogs.directoryFlow` 仍由 rc.1 默认的 `dsh-host-directory-picker-auto` 占用，服务
本地工作区对话框的本机 “Add folder”。这同时回答“第 4 个槽位是否要占”：不占。

**5.2.D 保存语义**：对话框保存先 `rename`（若名称改变）再 `updateEnvironment`（若文件夹改变），
与原生一致；两个写之间无回滚，部分成功时保留已生效的改名并显示失败。文件夹校验由远端
`updateEnvironment` 做最终判定；保存前的“检查”只是提示。远端 `updateEnvironment` 不改变任何
会话：远端会话在下一回合采用新环境（rc.1 语义）；本地镜像不需要额外写。
**边界**：同一镜像工作区在两个客户端同时改文件夹时后写覆盖（与原生一致）。远端工作区被删除后，
`remoteWorkspaceFor` 返回 `undefined`，对话框的读写路由拒绝为未找到（与原生 `gone` 显示一致），
不再回落本地写。

**被拒绝的方案**：B) 让原生对话框显示本地锚点、只把 `updateEnvironment` 转发远端——列表会错；
C) 把远端目录写进本地环境记录（调用或绕过 `setResources`）——制造本地第二写者，且本地校验与
会话创建路径会被远端路径污染；D) 文件夹只读/隐藏编辑入口——用户已选“同步远端文件夹”。
**风险**：插件对话框与原生对话框的视觉/交互一致性需手工贴近（文案、禁用态、错误行）；这是
UI 复刻，不是写逻辑复刻。作为代价，原生对话框新增的文件夹管理细节（未来版本）不会自动获得。

### 5.3 `session/searchStream` 的镜像语义（决定：沿用本机搜索，不需要额外桥）

**已核对的事实**：rc.1 删除了 `session/search`，新增流式 `session/searchStream`；
`SessionController.searchStream` 委托 `ctx.sessionSearch`（`SqliteSessionSearch` 从
`ctx.sessionPersistence` 读历史并 buffer 实时 `session/event`，索引源 `PersistenceSource`）。
镜像影子会话经本插件 `#createSession` → `sessionData.create` 建出：rc.1 的
`PersistedSessionDataService.createData` 会调用 `persistence.create(header, …)` 取得写句柄；
`ReadonlyPersistedSessionData.flush()` 把 seed 写入句柄；实时事件由 jsonl 持久层的
`session/event` 监听器写入同一句柄（`writers` 表在 `adopt` 时登记写句柄），本插件在
`#createSeeded` 与 `#createBlankSession` 都 `flush(session)`。因此镜像的影子被持久化层登记并可被
搜索索引读到——**镜像会在 rc.1 的会话搜索里被索引**。归档/删除时 `#deleteShadow` 调
`#removeShadowArtifacts` 删除持久化的影子目录，并通知持久层释放句柄；已归档的远端会话不出现在
镜像列表里。`SessionController.searchStream` 在 rc.1 还会按 `remoteAccess.allows` 过滤，owner
全部可见。

**决策**：不新建远程搜索桥、不复制镜像正文。保留本机 `sessionSearch` 对镜像影子的索引。
- 它由本地 Host 对全部本地与镜像会话执行，属于原生 `session` 命名空间下的读操作，因此保持
  `delegate` 语义，不转发给宿主。为了让“search 已从 `search` 变成 `searchStream`”成为显式
  决定，在 `MIRRORED_METHOD_POLICY` 增加 `'session/searchStream': 'delegate'` 并写注释说明它读的是
  本机持久化影子，不转发。
- 协议与客户端不再引用 `session/search`；`packages/protocol` 的会话路由表以 `searchStream` 为准
  核对（该表已随 rc.1 适配更新；本项确认无残留）。
- 测试（真实服务层）：在临时 `DSH_HOME` 与 `SqliteSessionSearch` 后端下，建一个镜像会话（带
  含已知正文的远端快照或事件）并 flush，调用真实 `sessionController.searchStream` 断言命中该
  本地镜像 id；`available:false` 情况断言 `done{available:false}`；归档后 `archived:'exclude'`
  不返回它。若今后 rc.1 的索引源改为不读影子，这一测试会失败，而不是静默丢失。
- 边界：`session/searchStream` 的 `continuation`/`seen` 完全由原生服务处理，本插件不改排序。
  搜索输入在插件客户端只由原生搜索框发 `searchStream`，不经过插件。

### 5.4 `workingDirectoryHost` 的归属与 `toolExecHost` 的清理

**已核对的事实**：rc.5 与 rc.1 的 `WorkingDirectoryService` 都注册 `workingDirectoryHost` 投影，
`apply` 仅在 `workspace-root/change` 且事件带 `host` 时折成 `{id,cwd}`；无 `host` 则 `null`。
本地插件 `remote/working-directory.ts` 已实现 `set(agent,path,signal?,host?)` 的远端转发与
`setHost` 拒绝；镜像重放的事件保留 `workspace-root/change` 的原始 data（`remapEventData` 对该类型
没有 handler，原样透传）。所以 `workingDirectoryHost` 是**事件的纯函数**，不是本机启动状态；
把它标成 `local-view` 是错误归类。

**决策**：把 `MIRRORED_PROJECTION_POLICY.workingDirectoryHost` 从 `{owner:'local-host',
kind:'local-view'}` 改为 `{owner:'local-host', kind:'durable-replay'}`，理由写明：它由重放的
`workspace-root/change{host}` 纯折叠；本机不向镜像写它。不加入 overlay（不新增远端读）。测试：
投影策略测试中该键的归类断言；一条重放测试：带 `host` 的 `workspace-root/change` 事件使镜像的
本地 `workingDirectoryHost` 投影为非空，随后不带 `host` 的事件使其为 `null`（优先用真实
`WorkingDirectoryService` + 真实 `SessionProjections` 在临时 home 下运行）。

**`toolExecHost`**：rc.1 不再有 `dsh-tool-exec-host`（旧包职责并入 `dsh-exec-host-policy`），
`toolExecHost` 投影键不再由 rc.1 运行时注册。处理：从 `MIRRORED_PROJECTION_POLICY` 删除该行、
从 `projection-bridge.test.ts` 的 `RC5_PROJECTION_KEYS` 删除它（该表应随 rc.1 实际注册键
更新）；只在文档中记录它属于 rc.5 已移除的键。若有检查要求策略表列出所有安装描述符的键，已确认
rc.1 的已注册投影不含它。该删除不影响本地会话（本地会话不依赖镜像策略表）。

**边界**：`workingDirectory.host(session)` 是纯读投影；不需要替换适配器。若真实重放路径不折
`host`（例如镜像事件被过滤掉 `host` 字段），则需在镜像事件翻译处保留该字段——实施时以真实
`sessionProjections.stateOf` 在被镜像重放后的值确认（见 10）。

## 6. 边界与失败

- `worktreeUi`：宿主机断连→`not-connected`（不物化草稿）；agent 缺 `session.worktree`→reinstall
  提示；远端原生服务未组合→`waypoint/worktree-unavailable`；原生拒绝原码；流首帧前失败为 JSON
  错误、首帧后失败为结束流（与 Forge 桥相同）。
- 归档回执只活在内存与连接期间；重连后旧回执丢失，`worktreeCleanup` 答 `null`（原生语义“无
  cleanup 尝试”），不猜宿主。
- 镜像环境写入：远端拒绝时本地不变；改名已成功则保持。并发：另一客户端改同一宿主环境时，本地
  下次打开对话框从远端读到的就是新值；不合并两个写。
- 编辑器检查路径归属无需判定：检查只针对该镜像工作区的宿主，未发生本地检查。
- `searchStream`：本机索引不可用/禁用时原生 `available:false` 语义不变；插件不做远端查询、不加超时。
- `workingDirectoryHost`：本地会话 `setHost`/`set` 行为不变；镜像的不同宿主选择仍拒绝。

## 7. 质量属性

- **安全**：远端路由全部经 SSH tunnel 与现有 session 级认证；新增路由不绕过既有认证/能力检查；
  `worktreeUi` 的远端原生网关调用只用 owner peer（与 Forge 桥同一模式）。不在本地执行任何远端
  worktree/git/文件操作。新增环境路由只对已连接宿主经 `agentFor` 发请求，不把远端路径交给本机
  文件系统。镜像编辑对话框的写只到宿主。
- **隐私**：不把镜像正文复制进本机持久化存储（5.3 沿用既有影子持久化，新增不写第二份）；归档回执
  只存 id。
- **性能**：`follow` 每订阅一条 SSE；镜像编辑器打开/保存/检查各一次远端往返，无轮询；`searchStream`
  完全走原生本机索引。
- **兼容性**：只支持 0.4 line；旧 agent 缺 `workspace.environment`/`session.worktree` 能力时明确
  失败不回退。`RemoteWorkspace` 新增字段可选，旧 agent 不发送时本地不当作空。
- **可观测性**：新增适配器沿用 `ctx.logger.warn` 报告活跃/不活跃；镜像环境读/写失败记 warn 并在
  对话框显示。

## 8. 依赖与假设

- DSH 0.4.0-rc.1 安装树：`dsh-client-ui-worktree`（`worktreeUi` 10 个 `@Remote` 方法，参数来源与
  wire 字段已核对）、`dsh-experimental-client-ui-forge`（`forgePanel` 只剩 `requestWorktree`/
  `restoreWorktree` 两个 worktree 方法）、`dsh-api-workspace-controller`（`updateEnvironment`、
  `checkResources`、`follow` 的 `environment` 帧）、`dsh-workspace`（`environments.setResources` 对
  新路径 `stat`）、`dsh-session-search-sqlite`（索引源为 `ctx.sessionPersistence`）、
  `dsh-session-data-persisted`（`persistence.create` 写句柄与 `flush`）、`dsh-working-directory`
  （`workingDirectoryHost` 投影的 `apply`）、`dsh-client-ui-workspace`（`EditProjectDialog` 与
  `UiWorkspaceService.editProject`）。
- 假设 A1（已从源码求证，仍以运行测试确认）：镜像影子会话经 `sessionData.create`/`flush` 写入
  持久化，因而被 `SqliteSessionSearch` 索引。若运行测试相反，R3 的验收即失败，需要返回规格澄清
  而不是静默改语义。
- 假设 A2：`uiWorkspace.editProject` 的实例方法可被插件客户端替换（与既有
  `installNativeWorkspaceRouting` 对 `startSession`/`openWorkspace` 的替换同一机制）；`api.state()
  的 `mirroredWorkspaces` 在对话框需要判定时可用。均为现有插件已用模式，风险低。
- 外部依赖：native3 真实主机（隔离 `/tmp` home）用于真机验收；本机 DSH 0.4.0-rc.1 隔离 profile 用于
  UI 验证。

## 9. 方案决策

1. `worktreeUi`：A 原生网关桥（与 Forge 面板同一模式）；拒绝本地重算/仅模型工具。草稿对
   `follow`/`revisit`/`worktreeBases`/`requestWorktree` 先物化（与 Forge 的草稿单飞共用）；
   `worktreeCleanup` 走归档回执映射。
2. 镜像工作区文件夹：A 插件自己的镜像编辑对话框 + Host API 镜像环境路由（实时读/写远端），
   替换 `uiWorkspace.editProject` 分流；不占第 4 个目录流槽位；不把远端路径写进本地注册表；
   拒绝原生对话框 + 转发、本地投影、只读/隐藏入口。
3. `searchStream`：沿用本机 `sessionSearch` 对镜像影子的索引，不新建桥、不复制正文；策略登记
   `delegate` 并用真实 sqlite 后端集成测试钉住。
4. `workingDirectoryHost`：归类改为 `durable-replay`，靠重放折出远端 host；不新增转发路由；
   `toolExecHost` 从 rc.1 策略与夹具中删除。

## 10. 测试与发布验证

**验证层次（按仓库规则，可用更高层就不用低层）**：

- `worktreeUi`：单元层（`packages/local-plugin/test/node/`）测试适配器与真实协议客户端到 loopback
  agent（仿 `forge.test.ts`）；远端桥测试（`packages/remote-agent/test/`）用替身原生网关验证
  owner-peer 调用、首个 `follow` 帧、原码失败重建、SSE 首帧前拒绝、草稿物化与物化失败。**用户
  可见的开关/创建/恢复/清理必须在真实主机 UI 场景里证明**：在 `scripts/acceptance/scenarios/`
  新增（或扩展）worktree UI 场景，经 native3 临时主机与 `/tmp` 测试 Git 仓库、裸 origin，断言远端
  `git worktree list --porcelain` 出现真实 worktree、远端工作目录变化、界面状态一致；
  `session.remote-proof` 记录两端同构建。
- 镜像工作区编辑：单测验证 `editProject` 分流（镜像→插件对话框，非镜像→原方法）、Host API 环境
  读/写/检查的远端调用与错误透传、旧 agent 缺能力时的具名失败；客户端层测镜像对话框的
  错误映射与文件夹增删/设主目录；真机 UI 场景：打开镜像工作区 “Edit workspace”，添加一个远端
  存在的文件夹并设为主目录、保存；在远端 DSH 侧确认环境资源改变、本地重新打开编辑器仍显示；
  添加不存在路径得到远端拒绝文案；同时验证本地工作区对话框的 “Add folder” 仍走本机选择。证据含
  远端环境读取输出。
- 搜索：以真实 `SqliteSessionSearch` + 持久化（临时 `DSH_HOME`）跑 R3 的集成检查；`available:
  false` 的原生语义不变；归档排除。
- `workingDirectoryHost`：真实 `WorkingDirectoryService` + 真实 `SessionProjections` 在临时 home
  下重放带/不带 `host` 的 `workspace-root/change` 后读投影；再经镜像事件重放路径（用镜像替身产生
  远端事件）确认本地 `stateOf` 值；客户端投影策略测试同步归类并断言 `toolExecHost` 已移除。

**门禁**：`pnpm build`、`pnpm typecheck`、`pnpm test`（含新增测试与清单一致性）；新方法表门禁
脚本（仿 `check-forge-surface.mjs`）在 `pretypecheck` 运行；`node scripts/release/adapt/adapt-dsh.mjs
check 0.4.0-rc.1 --probe` 仍无阻塞；重新打包后跑 native3 场景（隔离主目录、两端同构建认证）。

**未验证项与证据缺口（当前已识别）**：
- rc.1 owner-peer 对 `worktreeUi` 网关调用的授权与真实首帧/`worktreeCleanup` 时序：只有只读源码
  证据，未在真实主机上跑。
- 镜像影子会话在 rc.1 搜索索引中的实际可见性：源码链条已求通（`sessionData.create` 写句柄、
  `flush`、`session/event` 监听），未以真实 sqlite 后端运行为证。
- 草稿上 `follow` 触发物化后，原生 `WorktreeToggle` 在真实 UI 中出现的时序（流首帧晚于组件挂载）
  未验证。
- 镜像 `workingDirectoryHost` 经镜像重放路径的实际折出（而非仅真实服务直接重放）：未验证。
- 插件镜像对话框与原生对话框的视觉与交互一致性：未在真实 UI 对比。

以上未验证项在实施计划里是第一件事（原型或最小探针），而不是实现完成后再补。

## 11. 非本轮（保留为明确非目标）

- `worktreeUi` 以外的 rc.1 worktree 方法面转发（方法表若新增需按同一流程加行）。
- 把远端环境目录映射为本机可浏览的文件树，或把远端路径写进本地注册表/侧栏显示。
- 为镜像会话建立本机第二份正文/索引。
- 在 `forgePanel` 中恢复 rc.1 已移除的 worktree 生命周期方法。
- 镜像工作区的设置/归档/删除的路径显示改远端路径。
