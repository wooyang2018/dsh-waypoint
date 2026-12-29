# 待办：还没做的事，以及各自卡在谁

这一页收两类东西，它们的共同点是**都不该写进机制页**：机制页描述的是当前实现，而这里的每一行都会变。

- **§待办** —— 本仓库改得动、但还没做的。这些行**会被认领、会被删掉**。
- **§验收覆盖的缺口** —— 一个行为**没法被机器证明**，或者今天没有被任何场景证明。这一类不会「做完」，只会**被覆盖**、归入人工验收，或作为外部约束移到 [architecture.md](../internals/architecture.md#4-被架构决定的边界)。

它们与另外两类不同，那两类在这一页之外：真正改不动的约束在 [architecture.md](../internals/architecture.md#4-被架构决定的边界)，评估后选择不做的是 [§5](../internals/architecture.md#5-刻意不做的决定)。四者后续动作不同——边界只能写下来，决定有理由就够了，待办会被关闭，而覆盖缺口要么变成一条能跑的场景，要么永远留在人工验收清单上。

**每一类的行数都是权威。** 不写死总数，因为总数每关闭一条就会变；要核对时数一遍表格。

## 怎么用这一页

- **认领**：改「谁」一栏，从空改成你的名字，然后开工。
- **关闭**：删掉整行，并在提交信息里引用一次「关闭判据」那条断言。判据不是「做完就好」，而是一条能写进测试的断言——做不到这一点的条目还不该进这张表。
- **阻塞**：不只是「难」，而是「某个人必须做一个决定，或某个外部条件必须成立」。把那个决定写下来，否则下一个人只能重新推一遍。
- **不要**把新发现直接加进 `internals/` 的机制页：那里描述的是当前实现，而这里的行会变。

## 待办

| # | 一句话 | 落点 | 阻塞点 | 关闭判据 | 谁 |
|---|---|---|---|---|---|
| 1 | ~~超过 `mirrorMaxEvents` 的远端会话只镜像尾部~~ | — | **已关闭**：`GET /sessions/:id/event-page` 分页读 + `#deepenSeedWindow`，窗口由配置决定而非一次回复的大小 | 两条用例：可服务的主机只被索取缺口量；老 agent 不请求任何页 | — |
| 2 | ~~冷会话没有事件流，只能轮询~~ | — | **已关闭**：`assertCanFollow` 先 resume；触发点是既有的可见性信号（`isVisible`），所以挂载不 resume、打开才 resume | 三条远端 + 三条本地用例，含「重复上报不重复开流」 | — |
| 20 | ~~转发命令的结果可能晚于它自己的请求超时~~ | — | **已关闭**：超时不再报失败，改为 `running` + 一条点名命令与秒数的通知；慢与卡死因此可区分（前者终有 `command/done`）。准入即答不可行——`commandId` 在 registry 私有的 `mintCommandId` 里，只有结算才可见 | 三条用例：超时→running+通知、真失败仍失败、用户取消仍拒绝 | — |
| 23 | ~~恰好落在镜像远端工作区里的本地路径被当成远端引用转发~~ | — | **已关闭**：`#isRemoteMenuPath` 现在先问 `mintedHostForPath`（`mirror/service.ts`），由 `mirror-menu-provenance.test.ts` 三例钉住 | — | — |
| 24 | 镜像会话的权限下拉目录仍然来自本地 Host（进程级 `permissionPresets.catalog()` 无 Session 参数，客户端目录是私有局部常量） | `dsh-permission-presets/src/index.ts`、`dsh-client-ui-permission-presets/src/client/catalog.ts` | 0.4.0-rc.1 上游仍未提供按会话寻址的目录或可替换的客户端目录服务（已核对 rc.1 包源码：`catalog()` 无参数，`PermissionCatalogDirectory` 仍是私有单例）；当前只做文档与错误提示。**2026-12-29 真机复现**：隔离的 0.4.0-rc.1 本地 Web（本仓库构建的插件）+ native3 隔离远端，远端 profile patch 注入仅存在于远端的 `custom-remote`（`sandbox: read-only`、`approval: ask`）；镜像会话的权限下拉只列出 `仅可查看` / `工作区内修改` / `完全权限` 三项（无 `custom-remote`），而同一次运行的 `/permission custom-remote` 经镜像命令桥转发到远端后返回 `preset custom-remote` 成功，证明远端有该预设、且带参切换仍可用 | 真机验收：远端配置一个本地没有的自定义 preset 时，镜像会话的 `/permission` 下拉列出远端选项，选中后远端接受；在此之前保持文档化限制与带参 `/permission <name>` 的远端告警 | — |
| 25 | ~~镜像子代理的模型选择被各入口统一拒绝~~ | — | **已关闭**：协议 `subagent.model-selection` 与专用子会话路由，经宿主 `subagents.selectModelByUser` 及持久化确认；四入口共享转发、采用规范化回执，未确认不清空为成功、不伪写本地。真实 native3 的仅宿主机支持/模型选择界面仍按下方缺口或覆盖率处理 | 路由/能力契约与四入口正例，`subagent/model-unconfirmed` 单测；证据见 `mirror-forwarding.test.ts` 与 `forwarded-control.test.ts` | — |
| 26 | ~~真实主机上「256 个仍在运行的激活不被淘汰、满载时在创建前拒绝」尚未实测~~ | — | **已关闭**：独立 native3 实跑证明 256 个真实子代理的模型响应结束而真实工具执行仍在运行，回执全为 `running`；第 257 个在创建前因 `RECEIPT_LIMIT_REACHED` 拒绝，模型请求与 catalog 都不增加；释放最老的真实执行后新启动成功，最老终态回执被淘汰只留墓碑且不会释放其他运行句柄。探针覆盖的是明确的测试 profile 上界与父权限，不改插件和安装器默认值 | `packages/local-plugin/test-e2e/subagent-pressure.e2e.ts` 的满载、模型/catalog 不增、释放取消与墓碑断言；此前长模型连接方式不适用于该主机，不当作通过 | — |
| 27 | ~~native3 的真实模型门控子代理分支尚未执行~~ | — | **已关闭**：无真实密钥默认经本机脚本端点与插件反向代理；提交 `e520e87` 的 native3 实跑通过：父会话完成一轮，fork 子会话含 `session/end-seed`，运行中停用专用 dispose 后 settled，取消传播到上游脚本响应。`SUBAGENT_START_E2E_MODEL=1`+`DEEPSEEK_API_KEY` 保留为可选真实供应商 smoke，未声称已跑 | 原生父轮次/fork seed/live dispose 实跑输出与 `subagent-start.e2e.ts` 断言 | — |
| 28 | ~~镜像父会话里连续子代理的续写与中断仍无真实界面的自动验收~~ | — | **已关闭**：真实 native3 的 `subagent-continuation-ui` 场景通过（109 项检查，0 失败）。公开主机 API 仅预置镜像父会话、一轮已完成父轮次与真实 continuable 子会话；真实浏览器从原生会话面板打开子会话并确认历史加载，输入并发送续写消息，远端持久日志证明子收到标记并开始新轮次、父未收到该标记；浏览器点原生 Stop 后只有子本轮以 `aborted` 结束，父轮次全部为 `completed`，脚本模型端点的挂起请求被取消（`active: 0`、`aborted: 1`）。父会话的已完成生命周期通知轮次允许存在，但父未被中断 | `scripts/acceptance/scenarios/subagent-continuation-ui.scenario.json` 与 native3 实跑 `verdict=pass`；`session.remote-proof`、`model.local-scripted-requests` 与真实 UI 截图 | — |

## 验收覆盖的缺口

假主机的替身证明不了这个插件：它只能证明插件被一个替身满足了；真实主机上曾当场找到两个所有假件都放过的缺陷。所以下面每一行都是「今天**没有**机器证据」的行为。

判断标准很窄：不是「麻烦」，而是**这一轮已经把能试的路径都试过并失败**。它回答的是「为什么这个行为还没进套件」，不是「谁该去做」。

**一条原则**：含 UI 交互的验收场景必须能由 agent 自己跑到结束并判定。一条需要人在中途操作才能完成的检查**不写进套件**——把它做成一个停在 `awaiting-judgement` 的场景，只会让整套永远无法报绿，而那并不是覆盖。

### 覆盖归属：今天谁证明了什么

这张表是上面那些缺口的**反面**：已经进套件的，以及进到哪一半。它只列**曾登记为缺口、后来由场景覆盖**的行为；其余已覆盖场景见 [acceptance.md 的已有场景表](acceptance.md#已有的场景)（那张表与磁盘上的场景文件由 `pnpm test` 核对，这里不重复枚举）。

| 行为 | 覆盖率 | 在哪 |
|---|---|---|
| 镜像工作区行带着插件的面板渲染出来 | 已覆盖 | `settings-page` |
| 移除镜像工作区保留远端工作区 | 已覆盖 | `workspace-remove` |
| 工作区行能解释、同步、恢复、重命名并移除注册 | 已覆盖 | `settings-workspaces` |
| 插件接受的提示到达远端日志 | 已覆盖 | `session-prompt` |
| 远端 DSH 能重启且主机恢复 | 已覆盖 | `host-restart-recovery` |
| 空白会话是惰性的：第一条提示之前没有远端会话 | 已覆盖 | `session-lazy` |
| 镜像会话的模型菜单是远端主机的目录 | 已覆盖 | `model-catalog`、`model-menu` |
| 远端拒绝一个它服务不了的模型，拒绝被记下而不是被吞掉 | 已覆盖 | `model-selection-refused`：码与 `uiKey` 都对，且日志里没有 `model/selection` |
| 被远端拒绝的模型选择在镜像会话的选择器里显示本地化提示且不记录 | **已覆盖** | `session-model-refused-ui`：先取远端目录，再用 `host.model-source` 把主机切到本地代理（目录变成只含注入的 `acceptance-local` provider），在旧目录仍显示时点一个旧的 provider/model 行；主机拒绝后 portal 里出现本地化的「远端没有采用这次模型选择」与 `mirror/model-selection-failed`，远端日志没有新的 `model/selection`。场景跑在 `/tmp/waypoint-model-refused-home2` 一次性 home 上，需要本机 `DEEPSEEK_API_KEY` 和 `ACCEPTANCE_LOCAL_MODEL_KEY`（仅用于目录，不发起调用）。触发器文案不动由 `packages/local-plugin/test/client/model-catalog-merge.test.ts` 的 `reports a refused pick in the user’s language and leaves the trigger alone` 覆盖 |
| 远端终端开在远端主机上 | 已覆盖 | `terminal-remote` |
| 归档镜像会话会归档远端那个 | 已覆盖 | `session-archive` |
| 归档失败时那一行留在列表里，并说出原因 | 已覆盖 | `session-archive-refused`：断连 → 快捷键 → portal 里那句话 + 行数在 3 s 窗口内不变；重连后同一个动作成功。**不是**注入一条失败路由 |
| 输入框里附上的文件到达远端会话 | **已覆盖** | `attachment-roundtrip`：`promptCount: 1`、`eventCount: 17`、`attachmentParts: 3` |
| tarball 能装进 profile 并注册成 bundle | 已覆盖 | 每个 `host`/`ui` 运行都把打好的插件装进一次性 profile，装不上就失败；`package.clean-archive` 检查制品的嵌套模块与 fork 两类问题 |
| 通过真实对话框创建远端工作区 | 已覆盖 | `workspace-create-dialog`。**原先未覆盖**，因为每个场景都走 `workspace.create` 路由 |
| 选中的模型确实随第一条提示被转发 | 已覆盖 | `session-model-first-turn`（非空 `model/selection` + `promptCount` 递增） |
| 断开的主机不再能当工作区目的地：侧栏 `+` 仍打开创建对话框，不提供已断开的主机，并以 Connect a remote host… 收尾；取消后没有残留对话框，重连复原 | 已覆盖 | `workspace-dialog-disconnected`：先连接着一台主机，打开对话框确认它出现在目的地列表里，经 `host.disconnect` 真实断开，再点 `+` 断言已断开的主机不在列表里、末行变 **Connect a remote host…**、取消后没有对话框，最后经 `host.connect` 复原。场景跑在自己的 `/tmp/waypoint-dialog-disconnected` 一次性远端 home 上。没有已连接主机的另一半由 `workspace-dialog-nohost` 证明 |
| 全局「新建会话」动作解析到当前远端工作区 | 已覆盖 | `new-session-global`：侧边栏顶部的 **新建会话** 在镜像工作区打开时仍走远端路径，且远端会话数不变（惰性）。**按钮的 accessible name 是「新建会话」，不是「新会话」**——后者是侧边栏顶部那个本地动作 |
| 连点两次工作区的「新建会话」仍保持远端创建惰性 | 已覆盖 | `new-session-twice`：连点两次之后 `session.list { compare: true }` 仍答 `unchanged` |
| 镜像会话里敲 `/` 出现远端命令 | 已覆盖 | `session-slash-menu`：点输入框的 **添加文件或调用指令** 打开 `/` 菜单，断言其中出现 **压缩 compact**、**目标 goal**、**下载日志 export** 三项——这些由远端 Agent 组合，本地菜单没有 |
| 审批到达本地 UI 且决定回到远端 | 已覆盖 | `session-approval-card`：脚本化模型端点（`requires.scriptedModel`，不花真实调用、不需要 `--allow-model`）返回带 `danger-full-access` 的 `bash` `tool_use`，在 `/tmp/waypoint-approval` 一次性远端 home 上运行；先 `agent.info` 断言 `session.approval` 在能力清单里，再设 `ask`、等 `approval/asked`、在卡片上点允许，断言 `approval/asked` 与 `approval/decided`、`approvalOutcome: allowed-once`、`bashCalls/bashResults: 1`、`bashErrors: 0`、`toolResultErrors: 0`。`mirrorRemote: false` 下审批流在镜像挂载时附着；之前只在目录同步里打开，草稿路径永远收不到卡片 |
| 提问到达本地卡片 | 已覆盖 | `session-question-card`：脚本化模型端点（`requires.scriptedModel`，不花真实调用、不需要 `--allow-model`）返回 `ask_user_question` 的 `tool_use`，在 `/tmp/waypoint-question` 一次性远端 home 上运行；在卡片上选第一个选项并点最后一个按钮提交，断言远端日志里那条 `tool/result` 关闭了这次提问（`questionAnswered >= 1`）、脚本化端点收到 1 次工具结果且 `toolResultErrors: 0`。两条流在镜像挂载时一起附着，`packages/local-plugin/test/node/approval-queue.test.ts` 用 `mirrorRemote: false` 的 fixture 各钉一例 |
| 两个工作区的未发送草稿互相隔离 | 已覆盖 | `draft-isolation`：往第 0 行输入、切到第 1 行时 `ui.selected` 断言选中换了且输入框为空，切回来草稿恢复。**「切换发生」由 `aria-selected` 证明**，所以「草稿被共享」与「点击没生效」不再混为一谈 |
| 镜像工作区里创建的原生空白在第一次提示时被提拔 | **已覆盖** | `blank-promotion`：在工作区行上点「新建会话」、断言远端列表不动、等对话窗格切到新空白、在它的 composer 发第一条提示；远端会话数加一，远端日志出现那条 `user/message`。场景跑在自己的 `/tmp/waypoint-blank` 一次性 home 上，`requires.model` 付那次真实调用 |
| 点转写里的远端 dev-server 链接 | 已覆盖 | `link-forward-click`：真实点击那个 `target="_blank"` 锚点，`ui.popup` 观测到本机 `127.x.y.z:<port>/deep/path` 的窗口与 `WP-LINK-OK` 正文，随后 `state.view` 确认端口已发布；同一链接再点一次，地址与转发数都不变。Web 载体用占位窗口投递 |
| 在镜像会话里提交会话反馈 | 已覆盖 | `session-feedback-ui`：经输入框的 `/` 菜单打开 **反馈**，在真实对话框里选择分类、填写详情并提交，等 portal 里的成功 toast，再以 `session.snapshot.types` 从远端的持久日志读到 `feedback/record` |
| 真实主机上的子代理 `fork` 与运行中关闭（脚本模型经反向代理，无真实密钥） | 已覆盖（独立 e2e，非每 PR 套件） | `packages/local-plugin/test-e2e/subagent-start.e2e.ts`：真实父轮次，fork seed，停止运行中子会话 settled，取消传至上游脚本端点；默认脚本模式不再跳过 |
| 镜像父会话里连续子代理的续写与中断（真实浏览器） | **已覆盖** | `subagent-continuation-ui`：公开主机 API 预置镜像父会话、已完成父轮次与真实 continuable 子会话；真实浏览器从原生会话面板打开子会话并确认历史加载，输入并发送续写消息，远端持久日志证明子收到标记并开始新轮次、父未收到该标记；浏览器点原生 Stop 后只有子本轮以 `aborted` 结束，父轮次全部为 `completed`，脚本模型端点的挂起请求被取消（`active: 0`、`aborted: 1`）。父会话的已完成生命周期通知轮次允许存在，但父未被中断 |
| 镜像会话里点输入框的**继续生成**让远端续上 | **已覆盖** | `session-continuation`：远端 loopback 上的脚本化模型端点（`model.start-scripted`）让第一轮以 `TRANSPORT` 结束（流在 `message_stop` 前关闭，`llm-pi-ai` 的分类；验收 provider 关闭自动重试以保持该失败为终态）；场景在真 UI 里等 **继续生成** 按钮出现并真实点击，远端日志出现空内容 `retry` 消息（`promptCount` 仍为 1、`continuationCount` 为 1），脚本化端点收到第二次主请求且两次都带着原始提示（`mainWithAnchor: 2`），`WP-CONTINUED-42` 显示在镜像转写里。标题请求自 rc.1 起由 `auxiliary-model` 路由决定，本场景不断言它到达脚本端点 |
| 模型真的调用 `remote_*` 工具并收到真实结果 | 已覆盖 | `agent-tools-model-tools`：本地脚本化模型链式调用 8 个非主机写工具，8 条真实结果成功回传且工作区新建可见；`agent-tools-host-approval`：模型调用 5 个主机写工具，审批卡逐一出现、允许后执行并核对状态。两条都不花真实模型调用 |
| 主机写工具的审批卡挡住模型调用 | 已覆盖 | `agent-tools-host-approval`：`remote_host_auto_provision`、`remote_host_add`、`remote_host_connect`、`remote_host_restart`、`remote_host_provision` 每个都在模型 `tool_use` 后停在 `[data-approval-key]`，点「允许一次」才执行；不点卡就不会有工具结果 |
| 关掉 Agent tools 分组后下一次模型请求里工具真的消失 | 已覆盖 | `agent-tools-model-groups`：同一本地会话里经 `agent-tools` 端点切换三组开关，逐轮断言真实主请求的 `remote_*` 工具表为 13 → 7 → 11 → 8 → 13；设置页点击本身仍由 `settings-agent-tools` 覆盖 |

有一行值得读第二遍，因为它是「只覆盖了一半」的例子：

- **`workspace-dialog-disconnected`。** 它证明的是「连接过再被手动断开」那一半：目的地列表里已断开的主机消失，末行变成 **Connect a remote host…**，不保留可提交的目的地。产品并不会把 `+` 整个拦下——这正是 [operations.md](../usage/operations.md) 写的「没有已连接主机时列表以 Connect a remote host… 结尾」。
- **`session-id-copy`。** 它证明的是那个菜单项存在，不是它的缺席；「不是镜像的那一行不提供这个项」归 `test/client/session-id-copy.test.ts` 管。

### 镜像会话的原生 Forge 面板与远端 worktree

**用户看到的行为**：装带原生 Forge UI 的 DSH 客户端，在连接了官方 Forge 套件的远端主机上打开镜像会话（或新建镜像草稿）的 Forge 面板：草稿页挂载原生面板后会物化出一个真实远端 Session；原生开关、分支名、进度卡、失败/重试/恢复入口与归档清理提示都由远端原生控制器驱动，工作树真实建在远端池内、归档按原生规则清除/保留，本地锚点不出现工作树或 Git 变异；没有 Forge 时只得到可操作失败，不退回本地工作树。

**0.4.0-rc.1 的变化**：rc.1 生成的 `forgePanel` 描述符移除了 worktree 生命周期方法（`cancelWorktree`、`continueInProject`、`retryWorktree`、`stopCreation`、`worktreeBases`、`worktreeCleanup`），并把 `requestWorktree` 收窄为只收 `sessionId`；`FORGE_PANEL_METHODS` 与 Forge 门禁改为匹配 30 方法面。worktree 生命周期在 rc.1 移到了新的 Session 寻址命名空间 `worktreeUi`：`WORKTREE_UI_METHODS` 的每个方法在 `surface-manifest.ts` 显式 `forward`，由 `worktree-ui-controller` 适配器经远端 agent 的 `NativeWorktreeUiBridge` 转给远端原生 `worktreeUi`；本地 `worktrees` 安全网仍兜底。草稿的四个入口方法先经共享 `materializeBlank` 单飞物化，五个控制动作在草稿上拒绝，归档回执只在内存里、宿主断开即清空。真实原生 UI 是否按预期工作（尤其首帧、归档清理与 owner-peer 授权）仍需下列验收证明。

**为什么今天还不能算验收通过**：实现与单测已经落地，但**真实主机 0.4.0-rc.1 的原生 Forge 与 worktree UI 尚未完整验证**；`native3` 上已跑通 `native3-mirror-acceptance`（rc.1，54 项检查 pass），它证明的是同构建部署、能力广告、路由 active、工作区与会话镜像和 export 防护，不是打开 Forge 面板或观察远端 worktree；目前没有 Forge 面板/worktree 场景、截图或验收产物可引用。单测覆盖协议表与信封、桥的路由/分类（`packages/remote-agent/test/forge.test.ts`、`test/worktree.test.ts` 配替身原生网关与 manager）、本地适配与原生失败形状、草稿单飞应走的路径、`worktreeUi` 逐方法转发、草稿控制动作拒绝、归档回执路由与本地安全网测试（`packages/local-plugin/test/node/forge-controller.test.ts`、`worktree-ui-controller.test.ts`、`worktree-ui-adapter.test.ts`、`test/node/forge.test.ts`、`test/node/remote-worktree.test.ts`、`test/node/namespace-policy.test.ts`）；它们不能证明真实原生网关对 `forgePanel` / `worktreeUi` namespace 的 owner-peer 授权、原生 `follow` 的当前首帧、`requestWorktree`/`restoreWorktree` 在 rc.1 面下的真实行为、归档清理回执与真实原生 UI 的时序、以及原生 `restart-required` / `applied` 的实况。按 [specs/2026-12-27-remote-worktree.md](../specs/2026-12-27-remote-worktree.md) §12.1 的验收矩阵（需按 rc.1 面重写，worktree 生命周期以 `worktreeUi` 为准），必须用同一构建、临时隔离 `DSH_HOME` 与受管 `nohup` 主机的真实 UI 场景逐条观察；当前 `scripts/acceptance/scenarios/` 里没有这些场景。

试过并失败的路径（或尚未试过的路径）：

| 尝试 | 结果 |
|---|---|
| 用单测或替身原生网关宣称 Forge 面板与 worktree 可用 | 不是：只证明表内方法映射、失败重建、可用性门与协调器分类；原生网关权限与原生 UI 行为未由此证明 |
| 把 `host-restart-recovery` 等既有场景当作 Forge 启用验证 | 不是：它们不调用 `/bundles/ensure`，不观察官方套件选择或原生 Forge 面板 |
| 直接跑真实主机会话 | `native3-mirror-acceptance` 已在 0.4.0-rc.1 真机上通过（54 项检查），但没有任何场景打开原生 Forge 面板或观察远端 worktree；0.4.0-rc.1 真实 UI 的 Forge 面板仍待完整验证 |

**验收怎么做**：按规格 §12 用专用临时主机与 `/tmp` 测试 Git 仓库、裸 origin，`autoProvision: true` 场景需声明并允许替换 agent 与一次有界重启；按 rc.1 面逐项覆盖套件启用/关闭授权的幂等、草稿打开面板只物化一个远端 Session、原生 Forge 面板方法、`worktreeUi` 在镜像会话上的 `requestWorktree`/`restoreWorktree` 等生命周期动作与草稿规则、归档后的 `worktreeCleanup` 回执、`worktree_enter` / `worktree_exit`、以及本地非镜像会话回归（worktree 生命周期方法已从 `forgePanel` 移入 `worktreeUi`，对应条目以 rc.1 真实描述符为准）。证据需记同一构建的两端版本、隔离 `DSH_HOME`、原生 UI 观察与远端 `git worktree list --porcelain`。

### 镜像工作区的远端文件夹编辑（rc.1 Edit workspace）

**用户看到的行为**：在侧栏镜像工作区右键 `Edit workspace`，或在 Session 面板点环境行：插件对话框显示宿主上的远端标题与默认环境文件夹（主目录在前、带远端可用性），可添加远端文件夹、设为主目录、移除、改名后保存。本地工作区仍打开原生对话框、原生本机选择与本机检查。本地环境记录、`WorkspaceView.path` 与设置面板不变。

**为什么今天还不能算验收通过**：实现与单测已落地（`packages/local-plugin/test/node/mirror-workspace-edit.test.ts` 驱动真实 `registerHostApi` 与镜像夹具；`test/client/mirror-workspace-edit-dialog.test.ts` 与 `workspace-edit-routing.test.ts` 驱动插件对话框与 `editProject` 分流；`packages/remote-agent/test/workspace-environment.test.ts` 驱动真实 `RemoteAgentService` 与 HTTP 分发、替身 registry 环境存储；`packages/protocol/test/workspaces.test.ts` 校验路由与形状），但**没有真实主机 0.4.0-rc.1 的 UI 场景证据**：未在真实浏览器观察两个入口都打开插件对话框、原生与本插件对话框视觉一致、`pickRemoteDirectory` 在镜像编辑上下文里添加远端文件夹、真实 `workspaceRegistry.environments` 的路径校验与错误重标、以及另一客户端改远端环境后下次打开即见。单测只证明替身形状下的路由、错误码映射、保存顺序与对话框行为。

**验收怎么做**：用同一构建、隔离 `DSH_HOME` 与受管 `nohup` 的临时 Git 主机，准备一个镜像工作区与两个远端目录；在真实 UI 场景里从右键菜单和 Session 面板各打开一次 `Edit workspace`，添加一个远端文件夹、改名、保存，然后断言远端 `workspace list`/环境资源与本地 `WorkspaceView.path` 变化；再从远端另一个客户端改文件夹后重新打开，确认对话框读到新列表；最后确认本地工作区仍打开原生对话框、`workspace.dialogs.directoryFlow` 槽位仍由 DSH 默认占用、`scripts/acceptance/scenarios/` 当前没有这一场景。

### 人工验收：需要一个人，不写进代码

以下每条都是「机器做不到、但人可以按步骤确认」的行为。它们**不是欠账**——试过的路径都写在这里，是为了下一个人不再试一遍。

#### 对一条远端路径点「打开」不会在本机打开它

**用户看到的行为**：对一个**远端**路径用「在文件管理器中显示 / 用默认应用打开」，本机**不打开任何东西**，而是看到一句点名宿主机的话（`"<path>" lives on <host>; open it there` 之类的形状）。

**为什么自动化不了**：适配器层已经钉住了——`mirrored-session-world.test.ts` 的 `opening a path through the host desktop-files service` 套件断言 `desktopFiles.open` 与 `desktopFiles.applications` 对宿主路径拒并点名主机、镜像锚点及其下路径同样被拒、本地路径与本地应用透传照旧、歧义主机不猜测、形状变化时不安装、卸载后恢复原方法；`patch-contract-shape.test.ts` 对真实 `DesktopFiles.prototype` 核对签名表。缺的是**入口那一步**：这个动作的触发器在 DSH 客户端里，而 `ui` verb 只认识它自己那套 role/selector；也没有一个可观测的产物能证明「本机的某个应用没有/有被要求打开一个文件」——那正是点转发链接那条已经付过代价的形状。

**现状（pinned 0.4.0-rc.1）**：路径打开由 host 级 `desktopFiles.open` / `desktopFiles.applications` 提供（`@deepseek-ai/dsh-api-workspace-files` 的 `WorkspaceFiles` 构造时挂载的 `DesktopFiles`；rc.1 包中这两个方法仍在，形状与 rc.5 相同：`open(request, signal)` 的请求含可选 `action`/`application`，`applications(request, signal)` 同签名）。本插件的 `installMirroredPathOpening` 由 `surface-executor.ts` 按 `surface-manifest.ts` 的 `host/path-opening` 行安装，替换这两个方法，因此这条在实现层已经成立、不再是一个空操作入口；剩下的只是下面的真桌面人工步骤。适配器把 `applications` 对这些路径也做成同一份点名主机的拒绝，而不是 `[]`——空列表会被界面读成「没有关联应用」而非「文件在另一台机器上」。

试过并失败的路径：

| 尝试 | 结果 |
|---|---|
| 只断言 `host/session/path` 之类路由抛错 | 那证明的是服务层拒绝，与上面的单元测试同一个层，不是用户可见的那一半 |
| 点文件面板里那条路径的右键菜单项 | 需要那个菜单项的稳定 selector；文件面板的行由 DSH 渲染，本仓库没有它的锚点，而按文本匹配会跟着八种 locale 走 |
| 断言本机没有新进程被拉起 | 这是「证明缺席」，而且一个已经开着的编辑器会让它永远通过 |

**人工验收怎么做**：

1. 打开一个镜像会话，在文件面板或转写里找到一条**远端**路径。
2. 对它点「在文件管理器中显示」或「用默认应用打开」。
3. 确认本机**没有**任何窗口/应用被拉起。
4. 确认页面上出现一句点名宿主机的话，而不是一个 `bad-request` 式的通用错误。
5. 反过来做一次：对一条**本机**路径用同一个动作，确认本机的那个应用**正常打开**。

第 5 步不能省：只验「远端被拒」的话，一个把功能整体关掉的实现同样能通过。

#### 原生文件选择（桌面端）

**用户看到的行为**：在桌面应用里，把一个非图片文件（从系统文件对话框选中，而不是从浏览器上传）放进镜像会话的输入框，它会变成一个 `@<path>` 引用；发出后远端收到的是这个文件的内容。

**为什么自动化不了**：preload 暴露了 `__DSH_HOST_PATHS__.pathFor(file)`，而它只对**由操作系统交给应用**的文件作答。`setInputFiles` 造的合成 `File` 会走上传分支——那证明的是浏览器那一半，不是 shell 那一半。所以选择必须经过原生对话框，而原生对话框没法从 Node 驱动。

试过并失败的路径（都在真机上量过）：

| 尝试 | 结果 |
|---|---|
| `page.setInputFiles` / 合成 `DataTransfer` | 走上传分支，证明不了 shell 分支 |
| `dispatchEvent('click')` 点输入框 `+` 打开的 `/` 菜单里 **文件 file** 那一行 | 行高亮，选择器不开：合成事件没有用户激活 |
| 同样的行改用 `page.mouse.click`（可信指针） | 原生 `打开` 对话框**确实弹出**（`#32770`），但文件还是得有人选 |
| `windows_computer_use` 的 click / keypress 打向那个对话框 | `HOST_INPUT_DENIED`：桌面输入不允许指向 DSH 宿主窗口 |
| 用 UIA `ValuePattern` 直接写「文件名」框 | 本机枚举不到那个 `Edit`（整棵子树遍历会超时），`NO_EDIT` |

**人工验收怎么做**。**这是人的待办，不是 agent 的**：下面每一步都由一个人在桌面窗口里点击，不由任何 agent 执行。agent 的职责到「写下这份清单并说明为什么自己做不到」为止；再往下它就会开始假装验证过了。

1. 在桌面应用里打开一个镜像到远端的会话。
2. 点输入框旁的 `+` → **文件 file** → 在系统对话框里选一个文本文件 → **打开**。
3. 确认输入框里出现的是一个 `@路径` 引用 chip，**不是**一个上传的文件卡片。
4. 发出这条消息，确认远端会话里收到的内容就是那个文件的正文。

第 3 步是关键：引用 chip 说明 preload 的桥答了话（桌面分支）；上传卡片说明它没答（浏览器分支）。

`AGENTS.md` 里有两句关于这件事的话仍然成立：agent 的桌面输入工具拒绝把 DSH host 窗口当目标（`HOST_INPUT_DENIED`），而 Windows 拒绝一个辅助进程对那个对话框调 `SetForegroundWindow`。

#### 镜像会话时间线面板与报告定时器的界面级验收

**用户看到的行为**：在浏览器里打开镜像会话的时间线面板，看到远端任务树，能通过面板控件改优先级、暂停/继续、添加一条讨论；即使本地也启用了 `@deepseek-ai/dsh-timeline`，等过一个报告间隔后本地仍无 `plugin:timeline/report|request|failure`，远端也不因本地 arm 而重复报告；PlanChip、权限当前值与时间线面板显示与远端一致。

**已经由真机脚本证明的那一半（rc5 时代）**：在 `native3` 上经插件的 `provisionRemoteAgent` 把一次性远程 `DSH_HOME`（`/tmp/waypoint-rc5-timeline-20261228/dsh-home`）provision 为当时构建，并用官方 `dsh plugin --profile web add @deepseek-ai/dsh-timeline@0.3.0-rc.5` 启用远端和本地隔离 profile 的 timeline；把一个隔离本地 Host 的 `host/session/create` 连接到该远端后：

- 经本地 `/timeline/edit` 的 import 和 priority（使用 **本地** `session-…` id）均返回 `ok:true`，远端 session JSONL 新增 `plugin:timeline/import`、`plugin:timeline/import-ready`、`plugin:timeline/priority`，且每条记录的 `data.sessionId` 是**远端** id；本地镜像 Session 的 `session.v4.jsonl.zstd` 仍只有 `session` 头记录（0 条 `plugin:timeline/*`）。
- 直接读远端 `sessionProjections(remoteId)` 返回 `timeline.trees[0] = { title: 'Real-host timeline acceptance', tasks[0].priority: 'P0' }`；本地远端投影的 `plugin:timeline/*` 记录与真实 `timeline` 面板投影的界面显示尚未在真实浏览器里核对。
- 本地也在隔离 profile 启用了 timeline，并设 `reportsEnabled: true`、`intervalMs: 60000`、`reminderIterations: 1`；等待 70 s 后远端与本地 JSONL 都未新增 `plugin:timeline/report|request|failure`（远端 `reportsEnabled` 关闭、本轮没有真实模型请求，因此只证明「本地 60 s 报告周期没有在镜像会话上产生本地报告」，不是「远端报告功能全流程」）。
- 这次试验同时抓到并修复了一个**只有真机才暴露**的缺陷：`installHttpGuard` 原先装在插件根作用域，真实 rc5 Host 的 `connection.admit()` 在 Cordis 代理上抛出 `cannot get property "connection.authentication" without inject`，`admitOwner` 吞掉后所有镜像 HTTP 请求都落回 stock 路由（单测直接调 listener 的双桩看不到）。修法是把 guard 装到同时注入 `webServer` 与 `connection.authentication` 的 child 作用域，并新增 `http-guard-wiring` 测试钉住接线形状。

**2026-12-28 追加**：本轮在一次性远端 home 上实机验证了受管 Timeline 的按需自动启用（默认关闭 → `/timeline/edit` 触发 ensure → import/priority 成功，远端 JSONL 有 `plugin:timeline/*` 且 pid 未变）以及原生 Plugins 页手动关闭/重新打开与台账联动；详见 `reports/rc5-verify.md` 与「受管官方套件的自动启用与手动关闭」条目。这些是 rc5 实测；0.4.0-rc.1 未重跑，保留为历史证据。

**仍未自动化/未在真机 UI 上验证**：浏览器里的时间线侧栏面板交互（通过按钮而不是直接 HTTP RPC）、PlanChip 与权限当前值的像素/aria 断言、远端报告定时器在有模型轮次时真正生成 report 且不重复、真机报告周期下的 `timeline/request|failure` 负向断言；以及 `open-in-app` 拒绝的 UI 提示。0.4.0-rc.1 上仍保留同一缺口：rc.1 的 `dsh-timeline` 源码中 reports/reminders/append 仍经 `storage.available(session)` 门（已核对 rc.1 包源码），但尚未在 rc.1 真机 UI 上重跑时间线场景；`native3-mirror-acceptance` 的 rc.1 通过记录不覆盖面板交互与报告定时器。

试过并失败的路径：

| 尝试 | 结果 |
|---|---|
| 仅在本地单测里安装 `installMirrorTimelineStorageGate` 并断言 `available({id: mirror})` 为 false | 证明闸门逻辑；不证明真实 dsh-timeline 的 reports/reminders 在镜像上真的不再触发 |
| 检查 rc5 源码中 reports/reminders/append 均经 `storage.available` 门 | 只读源码证据（`dsh-timeline` 的 `reports.ts`、`reminders.ts` 与 `storage.ts` 中都以 `storage.available(session)` 为闸门），不是运行证据；rc.1 包仍保留同一 `storage.available(session: Session)` 门（已核对 0.4.0-rc.1 包源码） |
| 对 `native3` 跑 `env-certify`（主 checkout 的旧 agent，`--out test-results/rc5-timeline-accept`） | 可达但退出 2 `environment-invalid`：主机 agent 与插件档案里的 agent 版本不一致；后改为在一次性 `/tmp` home 上 provision，没有动生产 `~/.dsh` 或全局 npm 前缀 |
| 对 `native3` 用当前构建的隔离本地 Host + 一次性远端 home 跑 RPC 级 timeline 导入/优先级 | 通过：见上「已经由真机脚本证明的那一半」；日志与结构化报告在 `test-results/rc5-timeline-real/`（本机，gitignored） |
| 走真实浏览器控件点时间线面板 | 本轮未写；需要 `ui` driver 的可复用侧栏控件选择器与 UIs 断言，作为下一个验收场景 |

**人工验收怎么做**：

1. 在隔离的 `DSH_HOME`（如 `node scripts/test/test-sandbox.mjs`）与一次性远端测试主机上，按上面的方式启用远端和本地 `@deepseek-ai/dsh-timeline@0.4.0-rc.1`，不要使用生产 `~/.dsh`；
2. 打开镜像会话 → 时间线面板显示远端任务树（经投影叠加）；
3. 面板改优先级、暂停/继续、加一条讨论 → 比对远端会话日志和本地镜像 Session 的 JSONL：远端有新记录、本地无 `plugin:timeline/*`；
4. 等过一个本应触发报告的间隔 → 本地仍无 `plugin:timeline/report|request|failure`，远端没有因本地 arm 产生的重复报告；
5. PlanChip、权限当前值、时间线面板显示与远端一致；再切换到一个本机会话确认本地 timeline 功能未受影响。


#### 受管官方套件的自动启用与手动关闭（真实主机证据与剩余边界）

**用户看到的行为**：`autoProvision` 生效值为真时，连接期由远端原生 `pluginManager` 确保受管官方套件（Forge；本地组合 Timeline 时也包括 Timeline）；镜像 `/timeline/edit` 在远端未启用时按需 ensure 并重试一次，而不是直接报 `timeline/unavailable`。用户经远端原生 Plugins 页手动关闭的套件保持关闭，后续请求返回 `timeline/unavailable`（`details.reason: 'manually-disabled'`）或 Forge 的 `waypoint/forge-unavailable`，不调用 setter、不重启；重新打开后恢复。

**已经由真实主机证明的部分**（`native3` 一次性 `/tmp/waypoint-rc5-managed-20261228`，rc5 0.3.0-rc.5，当时构建 agent `2.2.3-dev-20261228-055353-kgom`，隔离本地 Host；证据在 `test-results/rc5-verify/`，详见 `reports/rc5-verify.md`）。**0.4.0-rc.1 现状**：这些实测是 rc5 时代产物；rc.1 适配只重跑了 `native3-mirror-acceptance`（54 项检查 pass），未重跑受管套件的真机 UI 流程，下面这些边界在 rc.1 上仍按未验证处理：

- 首次连接 `autoProvision: true`：远端 manifest 由原生管理器选中 `@deepseek-ai/dsh-experimental-forge-bundle`，台账记 `forge.enabled=true` 与三个必需行 true；本地未组合 Timeline 时连接期不主动启用 Timeline。
- 远端 Timeline 默认关闭时，经本地 `/timeline/edit` 的 `import` 触发按需 ensure，原生选中 `@deepseek-ai/dsh-timeline` 后同一请求重试成功（`ok:true`），随后 `priority` 成功；远端 session JSONL 出现 `plugin:timeline/import`、`import-ready`、`priority`，`data.sessionId` 为远端 id；远端 DSH pid 未变（HMR `applied`，未重启）。
- 用 Playwright 操作一次性远端 DSH 原生 Web UI 的 Plugins 页：`Enable Timeline` true→false 后远端 manifest 移除 Timeline，agent 台账记 `timeline:{enabled:false, optedOut:true}`；再次连接 `autoProvision: true` 时 manifest 不变、台账保持 opt-out、镜像 `/timeline/edit` 返回 `timeline/unavailable` 且 `details:{reason:'manually-disabled', site:'bundle'}`，pid 未变。随后在原生 UI 的 Experimental plugins → More 中把 `Enable Timeline` false→true，台账清掉 `optedOut` 并记 `timeline.enabled=true`、`timeline-experimental` 行 true；再次连接后 `import` 返回 `ok:true`。
- `autoProvision: false` 且远端已启用 Timeline：连接前后远端 manifest 字节相同、台账未变，已启用的 Timeline 编辑仍成功。

**仍未在真实主机验证的边界**（由单测覆盖，不声称实机成立）：

| 边界 | 当前证据 |
|---|---|
| 本地 profile 组合 Timeline 时连接期自动启用 Timeline（本轮实际走的是按需 ensure） | 协调器单测 + 代码路径；真实主机只证了 Forge 连接期启用与 Timeline 按需启用 |
| `autoProvision: false` 且远端 Timeline 未启用时保持未启用、不调用 ensure | 单测；真实主机只证了已启用状态不被改动 |
| 原生 `restart-required` 的真实主机路径、一次有界重启预算、重启失败保留、`remoteStart: none` | 单测；本轮 Forge/Timeline 均 HMR `applied`，未触发重启 |
| 行级手动关闭（`setPluginEnabled` 关闭 `timeline-experimental` 或 Forge 必需行）的真实 UI 路径 | `ManagedBundleEnsurer` 单测；未在真实 Plugins 页逐行点击 |
| 台账损坏/不可写、旧 agent 无 `bundles.ensure` 的真实主机路径 | 单测；未单独实机重跑 |

**人工验收怎么做**：在一次性远端 home 上按 `reports/rc5-verify.md` 的脚本流程连接隔离本地 Host（0.4.0-rc.1 环境按 [adapting-to-dsh-releases.md](adapting-to-dsh-releases.md) 把版本换成 rc.1）；在远端原生 Plugins 页关闭/重新打开 Timeline 或 Forge，观察 manifest、`$DSH_HOME/waypoint-agent/managed-bundles.json` 与镜像 `/timeline/edit` 的结果；再分别用 `autoProvision: false` 与无 HMR/`remoteStart: none` 的 profile 验证负向与重启边界。


### 已闭环的五项证据核对（2026-12-28）

以下五项是 rc5 时代的实测/核对结论；0.4.0-rc.1 适配只重跑了 `native3-mirror-acceptance`（54 项检查 pass，证明同构建部署、能力广告、路由 active、工作区与会话镜像和 export 防护），没有逐项重跑下面五项，待 rc.1 真机再确认前保留为历史证据。

- **rc5 Electron 主进程 URL 策略**：解包安装版 `app.asar` 的 `lib/main.js` / `lib/preload-app.cjs`（rc5 0.3.0-rc.5）只读核对并形成结论，不再作为待验证缺口：主窗口 `setWindowOpenHandler(() => ({action:'deny'}))` 与 `will-navigate` 只允许 `dsh-app:` 同源 http，其他 http(s) 交给 `shell.openExternal`；Browser 的 Electron `<webview>` guest 走 `allowedNavigation`（http/https、无用户名密码、非应用 host），`window.open` 的主帧请求以 lease 事件送回 renderer 的 `openRequested`，同页导航/重定向由主进程校验；preload 只暴露 lease-scoped `onOpenRequested`，没有可挂接的主进程 URL 策略插件钩子。因此插件的只读 URL 结论是：普通文档链接可拦截；地址栏手输、右键在侧栏打开、`onOpenRequested` 与 webview 内部导航不转发，维持 [port-forwarding.md](../internals/port-forwarding.md) 的架构边界。本轮未运行隔离 DSH Desktop 真桌面交互；桌面层剩余 UI 证据见验收条目，而不是未决业务代码。
- **`/api/file` 真机**：rc5 一次性远端 Host 实测通过。镜像 workspace 内 18 B 文本返回 200 与完整字节；33 MiB PNG 返回 200、Content-Length 34 603 008、`image/png`，并先走 302 `v=` 版本重定向；51 MiB 文件返回 413 `file exceeds byte limit`；工作区外的远端绝对路径返回 404（本地回退语义）。行为已写入 [files-and-terminals.md](../internals/files-and-terminals.md#apifile-的远端媒体读取)。证据：`test-results/rc5-evidence/evidence.json`、`media.json`。无待办代码。
- **冷镜像 `@` 原生行为**：确认为真实产品差异并已修代码。rc5 原生 `dsh-client-ui-reference` 只在 Session 已打开时请求 `fileReferences.list` / `sessionReferenceResolver.candidates`，而打开会话会 `resolveAgent`；原本地桥只查 `ctx.agents.get()`，冷镜像返回空候选。新增 `packages/remote-agent/src/reference-agent.ts` 统一走 `sessionController.resolveAgent`（再回退 live registry），文件与会话 `@` 两条远端路由都在真实 rc5 主机上由重启后的冷 Agent 返回 2 个文件候选和 2 个会话引用候选，与热态一致。未知 Session 仍返回空候选。机制见 [session-adapters.md](../internals/session-adapters.md#6--的所有权规则)。真实 UI 的冷/热 `@` 菜单控件点击仍非自动化证据，按该节手工步骤补验。
- **`plugin:plan-mode` narration**：真实 rc5 主机 `/plan` 与 `/plan off` 均确认远端写入 `plan/mode` 和 `agent/inbox/spliced`（插入 `source:{kind:'plan-mode', form:'notice'}` 的 user message），本地镜像 shadow 只有 `session` 头记录，没有 `plugin:plan-mode` 或 `user/message` 本地副本；本地插件源码也没有 plan-mode narration 写入器。结论：远端一次写入、镜像以远端事实重放，本地不补写。真实 UI 中手动观察 PlanChip/narration 的像素级断言仍属人工 UI 验收，不改业务代码。
- **远端/本地 timeline 组合真实表现**：继续保留【未自动化/未在真机 UI 上验证】项：真实浏览器侧栏控件点击、PlanChip/权限当前值、真实模型轮次报告生成不重复、真报告周期负向断言，以及受管套件的连接期 Timeline/Forge restart-required/行级关闭真实 UI。已验证的 RPC/日志与自动启用/原生关闭行为见 [时间线条目](#镜像会话时间线面板与报告定时器的界面级验收) 和 [受管套件条目](#受管官方套件的自动启用与手动关闭真实主机证据与剩余边界)。其余按现有条目保留为验收覆盖缺口，不把未做的 UI 断言写成通过。

## 这张表和别处的关系

- `internals/architecture.md` §4 收**边界**（改不动），§5 收**决定**（不改）。
- `internals/` 下其余页面描述**当前实现**，不列待办。
- `contributing/acceptance.md` 回答「怎么跑、怎么读、怎么加一个场景」；**这里**回答「哪些行为今天没有机器证据」。一条待办关闭时删行；一条覆盖缺口被覆盖时，把它从缺口列表移到覆盖归属表。
- 相关页：[specs/2026-12-27-remote-worktree.md](../specs/2026-12-27-remote-worktree.md)（已批准设计、真实主机 UI 验收矩阵）、[files-and-terminals.md](../internals/files-and-terminals.md#5-这一层怎么被验证)、[protocol.md](../internals/protocol.md)。
- 如果一条待办曾是一个机制页上的断言，关闭时改那里。

相关页：[acceptance.md](acceptance.md)（怎么跑验收、怎么加一个场景）、[development.md](development.md)（本地测试与构建）、[architecture.md](../internals/architecture.md)（边界与决定的出处）。
