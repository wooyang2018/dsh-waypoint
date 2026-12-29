# 真实主机上的验收运行

这页写给手上有台可达 SSH 主机的人，回答一个问题：怎么让「这个构建可不可以接受」这句话有一个能复现的答案，而不是一句自信的错觉。这页往下的一切，更便宜的层都已经覆盖过了：单元测试证明契约，`test-e2e/` 证明进程内接线。它们都没能证明的，正是发布决定真正依赖的那件事——一台**真实**远端机器，经操作者自己的 SSH 配置抵达，装着一个由本插件装上的**真实** agent，产生用户看到的行为。

```sh
# 每个场景，一张表一个退出码——要用的时候拿这个
node scripts/acceptance/suite.mjs --target <ssh-destination>

# 单个场景，带走那次运行的全部产物
node scripts/acceptance/run.mjs --target <ssh-destination> --scenario env-certify --json
node scripts/acceptance/run.mjs --target <ssh-destination> --judge test-results/acceptance/<run>/judgement.json
```

`run.mjs` 与 `suite.mjs` 默认先构建并打包当前 checkout，再开始任何主机探测：先后执行工作区的 `pnpm -r build` 与 `scripts/release/release-plugin.mjs`，把选中的插件归档连同 mtime 复制到本次产物的 `artifact/` 目录，构建输出写入 `build.log`。因此手边没有新 tarball、或源码改过而 `lib/` 还是旧的，都不再需要先手工构建。`suite.mjs` 只构建一次，所有场景共用同一份归档。`--no-build` 改用 checkout 中现有最新归档，`--plugin-spec <tgz>` 改用指定归档；两者都跳过构建，但后面的陈旧检查仍会执行。

## 本页导航

这页很长，因为「验收」这件事同时包含了运行器、驱动、场景与判定。按你手上的问题跳：

| 你要做什么 | 从这节开始 |
|---|---|
| 第一次跑，先确认这台机器配得上跑验收 | [为什么环境必须先被认证](#为什么环境必须先被认证) → [认证检查什么](#认证检查什么) |
| 读懂一次运行的输出与退出码 | [退出码](#退出码) |
| 知道一个场景到底能证明什么 | [驱动](#驱动) → [场景表](#已有的场景) |
| 写一个新场景 | [写一个场景](#写一个场景) → [场景锁](#场景锁) |
| 判断某个行为该不该写成自动判定 | [判定检查，以及它们为什么有界](#判定检查以及它们为什么有界) |
| 想知道某个行为今天有没有证据 | [open-items.md](open-items.md#验收覆盖的缺口)（覆盖归属 + 缺口 + 人工验收步骤） |
| 跑整个套件 / 跑桌面载体 | [整个套件](#整个套件) → [桌面载体](#桌面载体) |

## 为什么环境必须先被认证

有三种状态会让每一个结果失去意义，同时看起来像插件的缺陷：

| 状态 | 症状 |
|---|---|
| profile 是用 `npm install` 装的 | 每次会话 **resume** 都失败：`prompt section "deployment:persona-prefix" is already registered` |
| 两个 `dsh web` 共用一个 `DSH_HOME` | `agent.json` 记着一个主人刚退出的端口；主机「反复掉线」 |
| 磁盘上有 `systemd --user` unit 但没有 user bus | 实际部署是 `nohup`（安装开始时就选定并记录在 `$DSH_HOME/waypoint-agent/deployment`），那个 unit 不是真正在跑的东西——重启按记录的 `nohup` 走 |

这一层最早开发时对着的那台主机同时处在其中两种状态：三个 `dsh web` 进程，以及一份刚被将死进程覆盖成 `port: null` 的 `agent.json`。所以认证不是讲究——它在每个场景之前都跑，它的失败被报成 `environment-invalid` 而不是一个失败的检查。

## 退出码

自动化运行必须能区分「产品坏了」与「这台机器答不了这个问题」，因为把后者报成前者正是套件失去可信度的方式。

| 码 | 判定 | 含义 |
|---|---|---|
| 0 | `pass` | 每个精确检查都成立，且每个判定检查都有证据作答 |
| 1 | `fail` | 至少一个检查证明了产品是错的 |
| 2 | `environment-invalid` | 认证拒绝了主机、SSH 从未应答，或场景自己的前提没满足（一个 `requires.model` 场景没有 `--allow-model`） |
| 3 | `inconclusive` | 一个判定检查仍然悬着，或答案被拒 |
| 4 | `awaiting-judgement` | 保留码：今天没有任何场景会停在它上面 |

`--force` 越过失败的认证继续，这对自己诊断认证本身有用，别的用途没有。

## 认证检查什么

主机事实来自一次 `bash -s` 探测，走操作者自己的 SSH 配置；agent 的状态来自第二条命令，因为 `agent.json` 是经一个从不看它 token 的白名单读的。两者都由 [`scripts/acceptance/env.mjs`](../../scripts/acceptance/env.mjs) 里的 `certify()` 判定：

| 事实 | 为什么它阻塞 |
|---|---|
| **登录 shell** PATH 上的 `node`，主版本 22 或更高 | 版本管理器只在那种 shell 里作答，安装器问的也是同一个 shell。这道门比的是**主**版本，所以一台 22.0 的主机通过，尽管安装器要 22.19 |
| 登录 shell PATH 上的 `dsh`，且是目标版本 | 这次运行测量的是一个构建，换一个 `dsh` 就是测另一个产品 |
| `python3` 在主机上 | harness 自己用它读 `agent.json`、调 agent 的路由、重启主机，而 `run.mjs` 在 `certify()` **之前**就已经调用了 `readAgentState`。缺它时那次读拿到空 pid，`requires.agent` 会把它报成「agent.json records pid 0, which is not running」——一个不存在的缺陷的确定诊断。它没有 `requires.python3` 这个开关，因为它不是某个场景的需要，是这个 harness 的需要 |
| profile 里没有 `node_modules/@deepseek-ai`，没有 `package-lock.json` | 上面说的 npm 安装损伤 |
| 每个 `DSH_HOME` 至多一个 `dsh web` | 两个会互相覆盖同一个 `agent.json` |
| 当场景声明 `requires.singleProcess` 时，**整台主机**上至多一个 `dsh web` | 另一个 `DSH_HOME` 里的第二个进程通常就是操作者自己的 agent，所以按 home 判是默认；而一个会重启远端、或在一个客户端管着另一个 home 时读某个 home 的场景，分不清是谁答的 |
| 当场景声明 `requires.agent` 时，`agent.json` 存在且它的 `pid` 活着 | 陈旧的状态文件是上一条的残渣。`port > 0` 由 `agent.state` verb 检查，不由认证检查 |
| 主机上的 `waypoint-agent/agent-package.tgz` 就是这次要装的插件归档里带的 agent | 一次运行测量的是一个构建。插件来自 checkout，agent 却是另一个 DSH 客户端最后推上去的那份时，两半之间的协议漂移会在报告它的那一半读成产品缺陷——而它看起来完全正常 |

报告但不阻塞的：缺 `systemd --user` bus（部署是 `nohup`）、`/tmp` 空间偏低、进程列表为空时压根没有 `dsh web` 在跑，以及 `agent.json` 记着一个与磁盘上那个包不同的构建。

最后一行判的是**包**，不是 `agent.json`：状态文件记的是「装的时候是什么」，另一个客户端重连会把它改写，所以两处都读而只有包作准。期望值取自这次要装的**插件归档**——运行器把本次构建的归档快照传给驱动，插件推给主机的是那个归档里的 agent 条目，版本从条目名读——而不是 `packages/local-plugin/assets/`：`pnpm build` 会刷新后者，只有 `release-plugin.mjs` 才把插件重新打一遍，所以「重 build 但没重打包」的 checkout 带的是上一份 agent，拿 `assets/` 去比恰好会把这种构建判成干净的。

`requires.agentVersion` 由 `run.mjs` 从那个归档填入，不写进场景文件。场景自己写它只为钉一个旧构建（会以 `scenarios.lock.json` 的 diff 进评审），写 `false` 是「测部署本身」的退出，而 `pluginConfig.autoProvision: true` 把旧包降级成 warning：那种运行按设计会在连接时把 agent 对账成这个构建，所以旧包不是它将测量的事实，而是它将替换的事实。

**镜像会话 Forge 面板 / 远端 worktree 的真实验收缺口。** 当前场景清单没有任何一条观察原生 Forge 面板或远端 worktree。`native3-mirror-acceptance` 在真实主机上部署本构建并断言了 `forge.panel` 能力存在，但没有打开原生 Forge 面板、没有创建或清理远端 worktree。规格 [2026-12-27-remote-worktree.md](../specs/2026-12-27-remote-worktree.md) §12.1 的 A1–F2 矩阵（官方套件启用与 `autoProvision` 授权、原生 `restart-required` 的一次有界重启、草稿打开面板的单飞物化、原生开关/失败/恢复、远端模型工具进入退出、目录删除后恢复、归档真实删除与影子删除后的原生清理提示）仍**待真实主机 rc5 原生 UI 完整验证**；目前只有单元层证据（协议信封、桥与适配器替身、本地安全网）。单元测试通过不代表真实网关授权、原生 `follow` 首帧、原生重启实况或用户可见清理结果成立；证据状态与验收步骤见 [open-items.md](open-items.md#验收覆盖的缺口)。

这四处判据的守卫在 `scripts/acceptance/env.test.mjs`，这一页不再复述。

## 驱动

场景说做什么，驱动说谁在做。三个都实现了，各证明不同的一半：

| 驱动 | 是什么 | 能证明什么 |
|---|---|---|
| `agent` | 远端 agent 自己的路由，在主机上调用 | 安装、身份、能力协商 |
| `host` | 装了本插件的一个隔离 `dsh web`，从一个无头 Chromium 页面经 `/api/dsh-waypoint` 驱动 | 镜像、工作区注册表、会话控制器——每一次调用都走 `page.evaluate`，所以不涉及像素，结果是确定性的 |
| `ui` | 同一个 host 加真实点击 | 只有像素能显示的：卡片、toast、对话框、dev server 的点击 |

`host` 驱动仍然需要 Chromium，这一点很容易被假设成不需要：它从主机自己 origin 上的一个页面发出每次 API 调用，因为 `/api` 路由是 cookie 认证的。所以 `findChromium()` 在一台没有 Chrome 或 Edge 的机器上会带着明确信息让运行失败。

四个环境变量覆盖驱动自动发现的东西。它们存在，是为了让一台不匹配默认值的机器不必去改脚本：

| 变量 | 覆盖什么 |
|---|---|
| `DSH_WAYPOINT_E2E_CHROME` | `findChromium()` 启动的浏览器：Chrome 或 Edge 在一个不在候选列表里的路径上 |
| `DSH_WAYPOINT_E2E_DSH_CLI` | `findDshCli()` 起一次性 host 用的 `dsh` 启动器，针对列表之外的安装（便携版、第二份拷贝） |
| `DSH_WAYPOINT_E2E_KEEP_HOME` | `1` 让运行结束后保留一次性 `DSH_HOME` 而不是删掉，以便事后检查 host 日志、装好的插件与 profile。那个目录是系统临时目录下 `dsh-waypoint-acceptance-*` 那个 |
| `DSH_WAYPOINT_DESKTOP_ENDPOINT` | `connectDesktop()` 连接的 DevTools 端点，当桌面载体起在 `9222` 之外的端口时用（[桌面载体](#桌面载体)） |

`scripts/acceptance/drivers/host.mjs` 是 `host`/`ui` 的启动路径：一个一次性 `DSH_HOME`、刚打好的插件、临时 SSH 配置里的一个 `Host` 块（这样一张主机截图不会带上操作者全部别名），以及 `autoProvision: false`；驱动通过 `host/add` 把主机加为 `modelSource: 'direct'`，远端因此从不被插件写入模型环境。声明 `requires.localScriptedModel: true` 的场景把主机加为 `proxy`，远端 DSH 经本地代理使用本机脚本化 provider。

脚本化模型集中在进程内的 [`local-scripted-model.mjs`](../../scripts/acceptance/local-scripted-model.mjs)（Node，不依赖本机 Python）。场景声明 `requires.localScriptedModel: true` 后，[`host.mjs`](../../scripts/acceptance/drivers/host.mjs) 在启动一次性本地 DSH 前于本机 loopback 启动它，把 `acceptance-scripted` provider 写入一次性 profile 的 `llm-pi-ai` 并把 `agent-default-model` 指向它，子进程环境只拿占位 key；`fixtureModelEnv` 防止继承的真实 key 被脚本使用。`localScriptedProvider` 给这个验收 provider 显式写入 `retryPolicy: { mode: 'normal', maxRetries: 0 }`：DSH 默认组合 `dsh-llm-retry`，rc.1 的 `llm-pi-ai` 把“在 `message_stop` 前结束的流”归为 `TRANSPORT`，而它在默认可重试码表里；不关闭重试，`partial` 测试的首轮失败会被自动重试成一次普通完成，UI 永远不会出现「继续生成」。`model.start-local-scripted` 用有序的 `toolCalls` 武装端点：主请求按顺序返回 `tool_use`（`toolUse: true` 是单次调用的简写，`toolCommand` 会变成 `{ command }` 输入，此时必须显式给 `toolName`，`bash` 的省略描述场景就写 `"toolName": "bash"`；未给 `toolName` 时简写默认是 `remote_hosts_list`，而 `toolCommand` 简写缺 `toolName` 会直接报错），匹配的 `tool_result` 回来后才发下一个，全部结束后返回最终文本；`warmup: true` 让第一条主请求先得到普通完成，`partial: "…"` 让第一条主请求只流出一段文本就断开（没有终止事件，适配器在 rc.1 把它归类为 `TRANSPORT`）。`{{hostId}}`、`{{workspaceId}}`、`{{sessionId}}` 从前序步骤记录的 `scratch` 解析。

`model.local-scripted-requests` 返回结构化事实：`remoteTools`（最近主请求里排序后的 `remote_*` 名字）、`toolCalls`、`toolResults`、`toolResultRequests`（同 `toolResults` 的别名）、`toolResultErrors`、`resultsMatchingExpected`、`expectedResultCount`、`mainRequests`、`titleRequests`、`unknownRequests`、`listingRequests`（对 `GET /v1/models`、`GET /models` 的只读目录探测数）和 `unknownRoutes`（去重后的 `METHOD path`，不含 query、请求头或正文）。它不记录请求头、密钥、提示正文或完整工具结果，不花真实模型调用，也不需要 `--allow-model`；HTTP 服务随 `host.close()` 和启动失败路径关闭。`session-question-card`、`session-approval-card`、`session-continuation` 与 `bash-omitted-description` 都经本地代理走这条路径；本地 Host 的 `remote_*` 工具场景直接用本机 provider，不经过远端。

`run.mjs` 在 `autoProvision: true` 且 `remoteDshHome` 位于 `/tmp/waypoint-*` 时把该根目录视为本次运行的一次性远端 home：运行结束（包括失败）后，`remote-cleanup.mjs` 只停止 `DSH_HOME` 在该根下的 `dsh web` 进程，以及命令行指向该根下目录的故障替身（`fault.wedge-plugin-lock` 的 `pnpm`），TERM 后必要时 KILL，再删除该根。`autoProvision: false` 的预置 home（例如 `link-forward-click`、`session-feedback-ui`）不属于本次运行，绝不被清理。清理结果写进 `run.log`（`stopped=`/`remaining=`/`removed=`）。

**driver 既不安装也不对账，所以它不能假设 agent 有某个能力。** 走能力门控控件的场景（`settings-workspaces` 重命名并移除远端注册）于是用 `agent.info` 断言它用到的那几项：旧 agent 以那条检查失败，而不是一个莫名其妙的点击超时。能力名只住在场景文件里，改动因此必须出现在 `scenarios.lock.json` 的 diff 里。

版本那一半不靠场景自觉：`certify()` 在任何一步之前比对主机上的 agent 包与这次要装的插件归档，不一致就是 `environment-invalid`（[认证检查什么](#认证检查什么)；判据由 `scripts/acceptance/env.test.mjs` 守卫），所以一个旧 agent 首先是一台配不上跑验收的主机，而不是一个失败的点击。也正因如此，driver 刻意**不**开 `autoProvision: true`：另一个 DSH 客户端管着同一台主机时，那次对账会把远端重启、把这一趟的隧道带走。要一台当前的 agent，就先按受支持的入口部署它——见 [development.md](development.md#把本地构建装进-profile)，不是手工放一个包。

## 已有的场景

| 场景 | 驱动 | 证明什么 |
|---|---|---|
| `env-certify` | `agent` | 这台主机到底能不能用：SSH、工具链、pnpm 管的 profile、一个 `dsh web`、活着的 agent 状态、**agent 包是不是这个构建**、能力清单 |
| `session-create` | `host` | 远端工作区与会话被创建，插件把会话投影到本地，镜像查询与远端返回的 id 一致 |
| `native3-mirror-acceptance` | `ui` | 在 `native3` 的隔离 `/tmp` 远端 home 上以 `autoProvision` 部署本构建 agent，证明两端同构建、健康且声明了场景用到的能力（含 `forge.panel`、`session.projections`、`session.references` 等）、`fileRouting` 与 `workingDirectoryRouting` 为 `active`、远端工作区和会话进入镜像、`mirror.lookup` 与创建 id 一致；并经真实 HTTP 请求验证未认证 export 返回 401、认证 owner 对镜像会话的 export 返回 403 `mirror/unsupported`。它不打开原生 Forge 面板、不创建远端 worktree，Forge/worktree 的真实验收缺口仍然存在 |
| `session-prompt` | `host` | 一次被接受的提示到达远端日志。`requires.model`，所以它在主机上花掉一次真实模型调用，没有 `--allow-model` 就被拒 |
| `workspace-remove` | `ui` | 通过侧边栏自己的菜单移除一个镜像工作区，会丢掉本地镜像而远端工作区留着，也就是 README 说的那条契约 |
| `settings-page` | `ui` | 远程开发面板渲染出已连接的主机：主机行数恰好一行、错误元素数为零、`state` 报 `connected`，外加一张截图。**没有判定检查**——原先那条「这行是不是绿的」被换成了三个精确断言，理由见上一节 |
| `settings-workspaces` | `ui` | 主机卡下方的独立 **Workspaces** 卡片按主机分段管理工作区：在侧边栏移除过的镜像显示 **Removed here** 圆点，并以 **Restore mirror** 作为第一个菜单项；**Sync to this machine** 经内联确认后把它这一趟的重建报告留在按钮下方；就地输入的重命名到达 host 注册表；**Delete**（含就地确认）移除注册，而侧边栏那次删除是本地决定。状态经 `host/workspaces` 断言，点击经面板 |
| `settings-workspace-sessions` | `ui` | 在设置页 **Workspaces** 卡片中点击工作区行展开全部会话：未归档正常、已归档灰色带标记；正常行点 **Archive** 后远端归档集合包含它且行变灰，已归档行点 **Unarchive** 后远端取消归档、行恢复正常且侧栏出现新的镜像会话行。场景断言远端能力含 `session.workspace-sessions`，并用 `session.list` 等归档往返落地 |
| `model-catalog` | `host` | 镜像会话的模型菜单是**远端**主机的目录，而一次选择被记下却不创建远端会话 |
| `model-selection-refused` | `host` | 远端**拒绝**一个它服务不了的模型：`host/session/model` 以 `agent/error` / `remoteCode: session/model-unavailable` 抛错、客户端要渲染的 `uiKey` 是 `error.modelSelectionFailed`，而拒绝之后远端日志里**没有** `model/selection`、`promptCount` 仍是 0——被拒绝的选择不被记下。这是驱动层 `expectError` 的第一个用例 |
| `forward-publish` | `host` | 远端 loopback 上的 dev server 被发布到本机：页面带着完整路径到达、WebSocket upgrade 完成**并且**帧到达、重复发布复用同一个本地端口（`sameAsPrevious`）而不是开第二条隧道。三条分开断言是因为它们分开失败：深路径说明请求没被改写；**帧**而不仅是 `101` 说明 socket 在握手之后没被终止或改写（那是 HMR 客户端体验到的「页面加载了但永远不更新」）；幂等说明一次落了两次的点击不会留下第二个 `ssh` 子进程。这是唯一一个负载造不了假的场景，所以它驱动真实的 `ssh -L`；远端那侧是一个单 socket 的 Python fixture（`remote.serve-fixture`），因为两个服务器绑一个端口不可能，而转发的要义正是它承载 dev server 所说的一切协议 |
| `host-card-details` | `ui` | 展开主机卡片后读到用户看得见的那几行：**本地隧道**、**模型来源**、**自动部署**，`aria-expanded` 为真，转发端口区为空，且 `state` 报 `fileRouting` 与 `workingDirectoryRouting` 都是 `active` |
| `host-disconnect` | `ui` | 点 **断开**：`state` 报 `connected: false` / `forwardCount: 0`；再点 **连接**：回到 `connected`，远端 agent 仍活着 |
| `harness-smoke` | `ui` | 这一轮新增的 verb 在真主机上答得出来：`state.view`、`ui.count`、`ui.attr` 各自给出卡片与对话框需要的观测 |
| `workspace-dialog-nohost` | `ui` | `requires.noHost`：没有已连接主机时侧栏 `+` 仍打开创建对话框，目的地列表以 **Connect a remote host…** 收尾，取消后对话框数为零 |
| `workspace-dialog-disconnected` | `ui` | 先有已连接主机并在目的地列表里看见它，再经 `host.disconnect` 真实断开：点 `+` 仍打开创建对话框，已断开的主机不在目的地列表里，末行是 **Connect a remote host…**，取消后对话框数为零；`host.connect` 后主机回到 `connected`。场景跑在自己的 `/tmp/waypoint-dialog-disconnected` 一次性远端 home 上（`autoProvision` 自建当前构建的 agent，结束后回收） |
| `host-restart-recovery` | `host` | 远端 `dsh web` 在一个已连接主机底下被杀掉并重启；插件重新发现新端口并回到 `connected`。**它跑在自己的一次性远端 home 上**（`remoteDshHome` 指到 `/tmp`，`agent: false` 让第一次 `host.wait-connected` 去部署）：每台可达测试主机上的生产 `~/.dsh` 都由一个桌面客户端管着，它在故障杀掉 agent 之后立刻按自己的 bundle 重连，故障场景在那上面测不了重启 |
| `host-restart-graceful` | `host` | 同一个恢复走**优雅停机**这条路：`SIGTERM` 后 agent 不再改写状态文件，记录仍指向已死的 pid；宿主机探针报告 `not-running`（pid-dead），插件**重启**远端而不是当成没装过而重装。`agentVersionUnchanged` 与 `pidChanged` 一起断言：进程换了、构建没换。同样跑在自己的一次性 home 上 |
| `session-lazy` | `host` | 对一个镜像工作区打开空白会话只在本地创建会话、远端什么都不建，而镜像查询已经把它归属到它的主机——这正是「第一条消息还不存在时 dev server 链接就能转发」的原因 |
| `terminal-remote` | `ui` | 在镜像会话里打开的终端是**远端**主机上的 shell：原生的终端帧由远端控制器提供，提示符停在远端工作区路径上 |
| `session-archive` | `ui` | 对一个**已展开工作区里、轮次已结束的**镜像会话按 `Ctrl+Alt+A`，把它从**远端**列表移到归档集合，也就是 [sessions.md](../internals/sessions.md#8-归档重命名与-fork) §8 那条「本地到远端」的归档承诺。行按 `row: "created"`（`data-row-key`）定位，展开按 `aria-expanded="false"` 命中本场景自己的路径——两处都曾是「随便第一行」，在会话多于一个的工作区里会归档别人的会话 |
| `session-archive-refused` | `ui` | 断连时按 `Ctrl+Alt+A`：那句「远端会话没能归档」到达页面（`ui.text` + `includePortals`，因为它是一条 portal 里的 toast），而那一行**没有变**（`ui.count` 的 `stableFor`）；`host.connect` 之后同一个动作成功，`session.list` 里那一条消失。失败那一半用**真实断连**造，不用注入一条会失败的路由——理由见[open-items.md](open-items.md#验收覆盖的缺口)。它也钉住了「拒绝之后 `session.list` 仍列着它」，即那次失败**没有**打到远端 |
| `session-id-copy` | `ui` | 镜像会话的行菜单在 DSH 自己的 **Copy Session ID** 旁提供 **Copy remote Session ID**，两个不是同一个 id：新项把 host 的 `session.create` id 放进剪贴板，原生项放本地镜像的。`mirrorRemote: false` 让其它每一行都不进侧边栏，而一次提示才让这个会话有行——日志里没有轮的会话不列，所以这个场景声明 `requires.model` |
| `session-fork` | `ui` | `Ctrl+Shift+F`（web 绑定；桌面载体是 `Ctrl+Alt+F`）从侧边栏 fork 打开着的镜像会话，**远端**目录恰好新增一个种子来自源前缀的子会话，侧边栏新增并显示对应的镜像行（`ui.sessionRows` 记录按键前可见行，按键后断言新增恰好 1 行，`mirror.lookup` 确认该行映射到远端新增 id）。跑在 `/tmp/waypoint-acceptance` 一次性 home 上，因为 fork 路由只存在于本构建的 agent 里；本地的切分、边界翻译与两个拒绝码由 `remote-refusals.test.ts` / `agent.test.ts` 的单元测试钉住，真实主机那一半由 `test-e2e/session-fork.e2e.ts` 钉住（含模型无关的 V3 源会话 `session/migration-required` 检查） |
| `attachment-roundtrip` | `ui` | 拖到镜像会话输入框上的文件以文件分片出现在远端日志里——字节过了隧道，而远端引用的收据是它自己的 |
| `model-menu` | `ui` | 镜像会话输入框里的模型菜单把**远端**主机的模型作为可选行提供，选一个仍然不创建远端会话。这个菜单是**两层**：模型按钮先给 `menuitem`（模型 / 推理等级），点「模型」之后才有 `menuitemradio` 行，所以场景按这个顺序写，跳一步就只剩一个空菜单 |
| `host-menu` | `ui` | 卡片 `⋯` 菜单提供 **安装远端 Node.js** 与 **重装远端 Agent**；点 **删除主机** 一次只把条目改成「确认移除？」而主机仍在（两次点击才真的删），Escape 关掉菜单后主机还在 |
| `host-node-probe` | `ui` | 点 **安装远端 Node.js** 在一台已满足的主机上只探测：卡片写出「已满足要求」，agent pid 不变。这一条会撞上设置页的重挂载缺陷（见下），`ui.ensure` 与 `ui.text` 的 `reopen` 就是为它写的 |
| `host-restart-nohup` | `ui` | 在 `nohup` 部署（本机宿主没有 `systemd --user` bus）上点 **重启远端 DSH**：卡片的错误行**不**出现，主机回到 `connected`，`agent.json` 的 pid **变了**而健康检查仍然 200——即那个按钮真的重启了这台主机，而不是像从前那样拒绝并让人去重装。它替换了 `host-restart-refusal`，后者记录的正是被修掉的那条行为 |
| `settings-agent-tools` | `ui` | 关掉一个工具分组后 `state` 报该组为 `false`、面板文案变「已关闭」；再打开复原。开关本身不可按（`input[role=switch]` 被 1×1 透明覆盖），所以用 `ui.press` + Space |
| `agent-tools-model-tools` | `ui` | 本地脚本化模型（`requires.localScriptedModel`，不花真实调用、不需要 `--allow-model`）在一个本地会话里依次调用 8 个非主机写 `remote_*` 工具：`remote_hosts_list`、`remote_workspaces_list`、`remote_workspace_add`、`remote_sessions_list`、`remote_session_snapshot`、`remote_session_create`、`remote_session_prompt`、`remote_session_cancel`。每条 `tool_use` 的结果都以 `is_error: false` 回到模型且包含各自的真实标记（主机别名、工作区/新路径、协议字段）；9 次主请求与 8 次工具结果都由端点记录；回合结束后 `workspace.list` 能看到工具新建的远端工作区。主机/会话/工作区在一次性远端 home `/tmp/waypoint-agent-tools-model` 上 |
| `agent-tools-host-approval` | `ui` | 本地脚本化模型逐个调用 5 个主机写工具（`remote_host_auto_provision`、`remote_host_add`、`remote_host_connect`、`remote_host_restart`、`remote_host_provision`）：每次 `[data-approval-key]` 审批卡都出现、点「允许一次」后才执行并收到成功结果。断言 `autoProvision` 被关掉、dummy 主机被登记（`hostCount` 从 1 变 2 且 `hostLabels` 含 `wp-tool-dummy`），以及连接/重启/重装后主机回到 `connected`、远端 agent 仍是 `$buildBase` 构建。跑在一次性远端 home `/tmp/waypoint-agent-tools-approval` 上并声明 `fault: true` |
| `agent-tools-model-groups` | `ui` | 同一个本地会话连续发多轮提示，端点每轮 arm 一个普通回复；断言真实模型请求的 `remote_*` 工具表：全开 13 个 → 经插件端点关掉 hosts 后 7 个（工作区 2 + 会话 5）→ 恢复 hosts、关 workspaces 后 11 个（主机 6 + 会话 5）→ 恢复 workspaces、关 sessions 后 8 个（主机 6 + 工作区 2）→ 恢复 sessions 后回到 13 个。设置页点击仍由 `settings-agent-tools` 覆盖；`agent-tools.set` 只证明开关对模型请求载荷的作用 |
| `settings-model-source-arm` | `ui` | 点「本地代理」只**武装**确认条、不重启远端；取消后 `state.modelSource` 不变。确认按钮永不点：应用它会重写远端环境 |
| `settings-remove-host-refused` | `ui` | 菜单删除经两次点击后主机从 `state` 消失、面板进空态。它在自己的运行里是最后一步，因为它移除了那个一次性 profile 的主机 |
| `workspace-create-dialog` | `ui` | 侧栏 **+** 打开插件的创建对话框，填名字、选远端设备、填远端路径、点创建，侧栏出现 `<主机> · <标题>` 行且远端注册存在——这是迁移表里「通过真实对话框创建」那一行 |
| `session-row-rename` | `ui` | 行菜单 **重命名** → 对话框 → 确认，然后断言 `session.snapshot.title` 等于新标题——那个事件只存在于**远端**日志，所以它证明重命名被转发而不是本地写 |
| `session-unarchive` | `ui` | `Ctrl+Alt+A` 归档后远端列表把它移进归档集合，本地影子被删除、侧栏行消失；随后用 `session.remote-unarchive` 经远端自己的 API 取消归档（等同于在远端 Web UI 操作），下一趟同步从远端快照新建影子，侧栏行重新出现。每一步都用 `session.list` 的 `until` 等写入落地。**轮次必须已结束**（等 `turn/end`，不只是 `user/message`）：一个正在运行的会话按归档不会归档，主机会留着它 |
| `session-stop` | `ui` | 发一条长任务 → 点 **停止** → 远端日志出现 `turn/end`、`promptCount` 为 1、错误元素数为 0——即输入框回到空闲而不是卡在 running |
| `session-multiturn` | `host` | 连发两条提示，`session.snapshot.promptCount` 恰好 2：既不是 0（没发出去）也不是 3/4（乐观回声重复） |
| `session-goal-counts` | `host` | `/goal` 之后，转写里的 goal 续轮数**不少于**最后一次 `goal/change` 声称的轮次数（`goalRoundsShort: false`），且确实收到了轮次（`goalRounds >= 1`）。断言的是这个**方向**，不是某一轮的具体数字——那由模型决定。`goalRoundsStarted` 取自最后一次 `goal/change`，创建时为 0，所以不能拿它跟累计轮次比 |
| `session-goal-rounds` | `host` | 「goal 的自动轮次能到达镜像转写」：日志里有 `goal/change`、有 goal 源的消息、且没有声称超出转写，于是折叠器不会冻结 |
| `session-model-first-turn` | `ui` | 菜单选一个模型、再发一条提示后，日志里有非空的 `model/selection` 且 `promptCount` 增加——菜单选择真的随轮次走了，而不只是一条本地偏好 |
| `files-panel-remote` | `ui` | `remote.write` 在远端写一个带唯一标记的文件，右侧边栏的 **Workspace files** 列出它、打开后读到那个标记——面板读的是远端磁盘，不是本地空锚点 |
| `terminal-input` | `ui` | 在远端终端里用 `ui.keyboard` 逐字键入 `echo WP-$((6*7))` 并回车，面板出现 `WP-42`。`terminal-remote` 只证明提示符在远端，这一条证明**按键到达了远端 PTY**——xterm 只转发真实按键，`fill` 永远到不了 |
| `terminal-reconnect` | `ui` | 在远端原生终端里运行产生 `WP-42` 的命令后按 F5 重载页面并重新等待 xterm，`WP-42` 仍从原生序列化快照恢复——证明浏览器重连后拿到的不是空白屏幕 |
| `link-forward-click` | `ui` | 转写里那个远端 loopback 地址被渲染成 `target="_blank"` 的锚点、`href` 精确等于远端地址；普通左键（不把 `target="_blank"` 当自有页签请求）经 `ui.popup` 打开本机改写地址 `127.x.y.z:<port>/deep/path` 的页面并读到 `WP-LINK-OK` 正文，同一端口经 `host/ports/publish` 发布后在本机服务 fixture 的内容与深路径；再点同一链接一次，弹窗地址不变（`sameAsPrevious`）且转发数仍是一。`ui` 驱动是 Web 载体、默认不注册 `browser` 类型，所以这里以占位窗口投递；Desktop 有 `browser` 类型时的侧栏交付目前由 `packages/local-plugin/test/client/link-forwarding.test.ts` 单测证明，桌面壳的外部交给 `ui.open-web-ui` 证明 |
| `blank-promotion` | `ui` | 在工作区行上点 **新建会话** 建的空白会话是**本地**的：远端会话数不变，对话窗格切到新空白；在空白的 composer 里发第一条提示后，远端会话数加一，远端日志里出现那条 `user/message`。场景跑在自己的 `/tmp/waypoint-blank` 一次性 home 上（模型凭据从远端复制到该 home），`requires.model` 付那次真实调用 |
| `desktop-carriers` | `desktop` | 桌面外壳把一个外部地址交给系统浏览器，而浏览器载体在那里是 `window.open`——两个宿主的载体面不同，且差异是**单向**的（桌面缺的东西在 Web 上测不出来） |
| `web-carriers` | `ui` | Web 载体经隔离的 loopback authority 打开远端 Web UI 并保持登录，即使共享的 `127.0.0.1` cookie 罐很大；断言 `carrier: web`、`delivered: window`、`carriesToken`、`dedicatedLoopback`、`loaded` 与 `busySeen`，并与 `desktop-carriers` 成对 |
| `draft-isolation` | `ui` | 一条没发出去的草稿属于**一个**会话：切走时它被隐藏，切回来时它还在。`requires.model` 因为要先把会话做出来 |
| `new-session-global` | `ui` | 侧栏**全局** New session 落到镜像工作区上，并且保持远端惰性——远端什么都不建 |
| `new-session-twice` | `ui` | 在工作区行上连点两次「新建会话」后，主机上仍然什么都没有。这一条的可见面就是**惰性本身**，所以它不需要模型 |
| `permission-preset` | `ui` | 在镜像会话里换权限预设，变更到达**执行它的那台主机**，而不是只改本地设置 |
| `session-slash-menu` | `ui` | 镜像会话里的 `/` 菜单是**主机的**目录，不是这台机器的 |
| `session-question-card` | `ui` | 脚本化模型端点（`requires.localScriptedModel`，经本地代理，不花真实调用、不需要 `--allow-model`）第一轮返回 `ask_user_question` 的 `tool_use`，在 `/tmp/waypoint-question` 一次性远端 home 上经 `session.prompt` 发出；真 UI 在 `[data-question-key]` 卡片上选第一个选项并点最后一个按钮提交，断言远端日志里关闭那次调用的 `tool/result`（`questionAnswered >= 1`）、脚本化端点收到 1 次工具结果且 `toolResultErrors: 0`、镜像转写显示 `WP-QUESTION-ANSWERED`。`session.snapshot.questionAnswered` 数的是「`tool/call` 里名字是 `ask_user_question`、其 `toolCallId` 在 `tool/result` 里出现」的对数，所以它不会被别的工具结果冒充 |
| `session-approval-card` | `ui` | 脚本化模型端点（`requires.localScriptedModel`，经本地代理，不花真实调用、不需要 `--allow-model`）第一轮返回 `bash` 的 `tool_use`，命令带 `sandbox_permissions: danger-full-access`，在 `/tmp/waypoint-approval` 一次性远端 home 上运行；先 `agent.info` 断言 `session.approval` 在能力清单里，再设 `ask`、等 `approval/asked`、在 `[data-approval-key]` 卡片上点最后一个按钮允许，断言 `approval/asked` 与 `approval/decided`、`approvalOutcome: allowed-once`、`bashCalls/bashResults: 1`、`bashErrors: 0`、`toolResultErrors: 0`，镜像转写显示 `WP-APPROVAL-DONE`。DSH 0.3 的 workspace-write 不再对工作区内写文件询问，所以脚本化命令必须是越沙箱的那一种；`mirrorRemote: false` 下审批流改为在镜像挂载时附着（见 [session-adapters.md](../internals/session-adapters.md) §7） |
| `session-model-refused-ui` | `ui` | 走人的那条路：先取远端目录并用 `host.model-source` 把主机切到本地代理（目录换成本地注入的 `acceptance-local` provider），在旧目录行仍可选时从真实选择器点旧 provider/model；远端拒绝后 portal 里出现本地化的「远端没有采用这次模型选择」与 `mirror/model-selection-failed`，远端日志没有新的 `model/selection`。它是 `ui.text` 的 `includePortals` 真实用例之一（DSH 把 toast 挂在 `body` 之外的 portal 里），也与 `model-selection-refused` 互补。场景跑在自己的 `/tmp/waypoint-model-refused-home2` 一次性 home 上，需要本机 `DEEPSEEK_API_KEY` 与 `ACCEPTANCE_LOCAL_MODEL_KEY`，本地宿主 profile 由 `requires.localModelConfig` 注入目录；不发起模型调用 |
| `session-feedback-ui` | `ui` | 在镜像会话里经输入框的 `/` 菜单打开 **反馈**，在真实对话框里选择分类、填写详情并提交；portal 里的成功 toast 出现后，`session.snapshot.types` 从**远端**持久日志读到 `feedback/record`，所以消息确实写在了宿主机而不是本地投影。这条不需要判定检查 |
| `subagent-continuation-ui` | `ui` | 仅用公开主机 API 预置一个真实镜像父会话及其一轮已完成父轮次，再预置一个真实 continuable 子会话（预置不算被测）。真实浏览器从原生会话面板的子代理活动入口打开该子会话，确认历史已加载，输入并发送续写消息；远端持久日志证明子收到标记并开始新轮次、父未收到该标记。浏览器点当前子的原生停止按钮，断言只有子本轮以中断结束、父的轮次全部为已完成（允许子生命周期通知带来的已完成轮次），且脚本模型端点的挂起请求被取消 |
| `subagent-continuation-file` | `ui` | 与 `subagent-continuation-ui` 相同的真实镜像父会话与预置 continuable 子会话，浏览器打开该子会话后分两次续写：第一次用 `ui.drop` 把 `scripts/acceptance/fixtures/attachment.txt` 拖到输入框发送，第二次输入带 `$repoRoot` 本机绝对路径的 `@` 引用发送。每次 `session.remote-proof` 断言远端子持久日志收到该条标记、父未收到，且 `sentinelAttachmentParts` 至少为 1——被丢弃的文件与本机 `@` 引用都真的变成了远端消息里的附件，而不是被结构性拒绝 |
| `session-continuation` | `ui` | 镜像会话里点输入框的 **继续生成** 让远端续上：本机脚本化模型端点（经本地代理）让第一轮以 `TRANSPORT` 失败（流在 `message_stop` 前结束，`llm-pi-ai` 的分类）并留下可续状态，真 UI 等按钮出现并点击；远端日志出现空内容 `retry` 消息（`promptCount` 仍为 1、`continuationCount` 为 1），脚本化端点收到带着原始提示的第二次主请求（`mainWithAnchor: 2`），`WP-CONTINUED-42` 显示在镜像转写里。不花真实模型调用，也不需要 `--allow-model`。标题请求自 rc.1 起由 `auxiliary-model` 路由决定，本场景不断言它到达脚本端点 |
| `bash-omitted-description` | `ui` | rc.4 的 Bash 工具在执行时允许省略 `description`：同一个本机脚本化模型端点（经本地代理）第一轮返回不含 `description` 的 `tool_use`（命令 `printf WP-BASH-OMITTED-OK`），远端日志的 `tool/call` 参数确实缺该字段、`tool/result` 成功且不是参数校验错误，第二轮根据工具结果回复 `WP-BASH-OMITTED-DONE`，镜像转写真实渲染该回复并留截图。不花真实模型调用，也不需要 `--allow-model` |

## 写一个场景

场景是数据，不是脚本，所以同一个文件可以换个主机重放而不改一行。`env-certify` 一个文件讲完整个想法：

```json
{
  "id": "env-certify",
  "title": "A real SSH host is certifiable for acceptance runs",
  "requires": { "agent": true },
  "steps": [
    { "verb": "env.certify" },
    {
      "verb": "agent.state",
      "expect": {
        "present": true,
        "pidAlive": true,
        "port": { "min": 1 },
        "agentVersion": { "matches": "^$buildBase" },
        "dshVersion": "$dshTarget"
      }
    },
    { "verb": "agent.health", "expect": { "httpStatus": 200, "ok": true, "protocolVersion": 2 } }
  ]
}
```

- `requires` 是认证输入，也是全部词汇：`dshVersion`、`agent`、`singleProcess`、`driver`、`model`、`scriptedModel`、`localScriptedModel`、`fault`、`noHost`、`agentVersion`，以及 `pluginConfig`（场景需要的插件设置，由驱动施加到一次性 profile 上）。没声明的要求不会被检查——这就是为什么一个要花一次模型调用的场景必须写 `model: true`，才能在没有 `--allow-model` 时被拒；`localScriptedModel: true` 表示对话打在本机进程内的脚本化模型端点上（本地 Host 直接调用，远端会话经本地代理调用），不花真实调用。`scriptedModel` 仍是远端 `model-fixture-verbs.mjs` 端点的词汇，当前场景都不再使用它。
- `requires.noHost` 让驱动**不注册**那台 SSH 主机，于是只有「加主机之前」才存在的状态可达：空的发现列表、创建对话框结尾的 **Connect a remote host…**、一个没有任何镜像记录的一次性 home。它是 `requires` 而不是一步，因为驱动要一次性决定，而不是让场景去撤销一次自己没要求的 `host/add`。声明它的场景里 `hostApi.hostId` 是空串而不是抛错，于是需要主机的 verb 以自己的措辞失败，而不是报在驱动上。
- `requires.pluginConfig.remoteDshHome` 换掉这次运行跟**哪个** agent 说话：`/tmp` 下的一个绝对路径会让插件在那边部署并使用一次性 home，而不是操作者的 `~/.dsh`，认证与每个 `agent.state` 步都读那个 home。`autoProvision: true` 时这个 home 可以尚不存在，第一次连接由插件按本构建部署（`host.wait-connected` 给足 600 s 的冷部署预算）；`autoProvision: false` 时 home 必须在运行**之前**存在且是当前的（认证发生在驱动启动之前），场景里的 `autoProvision` 只是不让连接时的对账变成一次安装。需要真实模型调用的场景还要先把远端凭据与 provider 配置复制进这个 home（本地代理或远端直连都由远端 DSH 自己的配置决定）；`localScriptedModel: true` 的场景不依赖远端模型凭据，主机以 proxy 加入并让远端使用本机脚本化 provider。`autoProvision: true` 且 home 在 `/tmp/waypoint-*` 下时，运行结束会清理这个一次性根（见[驱动](#驱动)）。
- `requires.localModelConfig` 把本地 provider profiles 注入驱动的一次性 profile 的 `llm-pi-ai` 行，只用于让模型来源切换场景的 proxy 目录不同于主机的旧目录；它不传给插件。
- `steps` 就是运行：`verb`、可选 `args`、可选 `expect`。
- `expectError`（在一步上）声明**这一步必须失败**。`{ code: "…" }` 比较错误自己的码，`{ message: "…" }` 是消息子串，`{}` 只要求「抛了」。四个方向都断言：对得上 → 通过；对不上 → 失败；**该抛而没抛 → 失败**；同一段里再写 `expect` → 场景校验直接拒绝（抛出的步骤没有观测可比）。用它来表达一次**被拒绝**的操作——例如 `session.model` 指一个远端路由不了的 `provider/model`。不要用它来表达环境故障：那是 `requires` 或 `environment-invalid` 的事。
- `expect` 的键命名一个**观测**并比较它。支持四种比较形式：字面量（或标记）表示相等，`{ min: n }` 表示下界，`{ matches: "…" }` 表示正则，`{ includes: [...] }` 表示包含。有六个标记——`$manifest`、`$build`、`$buildBase`、`$dshTarget`、`$target`、`$repoRoot`（本机 checkout 根目录的绝对路径，给需要输入本机 `@` 文件引用的场景）——它们在更长的字符串里也会展开，这正是 `^$buildBase` 有用的原因。更丰富的 DSL 被否决了：一个能表达任意逻辑的场景格式是没人读的格式。把 `includes` 放在 `expect` 顶层的旧形式已退役，并会明确失败。
  **没有嵌套对象**：`{ "host": { "connected": true } }` 会以 `unsupported expectation` 失败。需要子字段时让 verb 把它拍平成一个观测（`state.view` 就是为此把主机行摊成 `connected`、`forwardCount`、`modelSource` 等平铺键），而不是让场景去表达一次嵌套比较。
- `expectError` 把一步的**抛错**当成被测行为，用同一套比较形式去比较四个平铺观测：`code`（本侧分类，例如 plugin 的 `agent/error`）、`remoteCode`（远端放到线上的码，例如 `session/model-unavailable`）、`message`、`uiKey`（浏览器真正渲染的那个 key）。它与 `expect` 互斥——一步要么返回观测、要么抛错，两个都写会被记成场景失败而不是让其中一个悄悄失效。
  两条假通过被堵在这里：**声明了 `expectError` 却正常返回**的步骤记成失败（否则「它不再拒绝了」这个缺陷会以「什么都没比较」通过），而**没有 `expectError` 的步骤抛错**仍然和从前一样记成场景失败并中止。写在 `code` 上的是本侧分类，光有它分不出「主机拒绝了这个模型」与「传输断了」，所以断言拒绝要连同 `remoteCode` 一起写。
- `judged`（顶层）声明只有读者能决定的检查。它一直开着，直到一份判定文件回答它，这就是未判定的运行以 3 而非 0 退出的原因。**能写成精确断言就别用 `judged`**，理由见下一节。

verb 住在五个合并成一张表的注册表里：[`verbs.mjs`](../../scripts/acceptance/verbs/verbs.mjs)（环境、agent、`state`、工作区、会话、提示、附件）、`ui-verbs.mjs`（点击、计数、属性、键入、拖放、弹窗、截图）、`forward-verbs.mjs`（已发布端口的检查）、`fault-verbs.mjs`（故意重启或杀掉远端）与 `model-fixture-verbs.mjs`（远端 loopback 上的脚本化模型端点与请求计数）。两个注册表抢同一个 verb 名时 `verbs.test.mjs` 会失败。

### 断言「用户看得见」的那几个 verb

写 `ui` 场景时最常缺的不是点击而是**观测**，所以这几个是专门补上来的：

| verb | 回答什么 | 什么时候非它不可 |
|---|---|---|
| `state.view` | 插件自己的 `state` 文档，摊平成 `connected`、`phase`、`forwardCount`、`modelSource`、`agentToolsHosts`、`fileRouting` 等键 | 一次点击改变了某件事，而像素上读不出来（开关状态、阶段、路由是否被绕过） |
| `ui.count` | 按 role/selector 数可见元素 | 断言**缺失**：拒绝时不该出现的对话框（`count: 0`）、不该增长的列表。等「隐藏」会在同类第二个元素出现时假通过，等「什么都没发生」会立刻通过 |
| `ui.attr` | 一个元素的某个属性或文本 | 控件把状态放在 `aria-expanded` / `aria-pressed` / `title` 里，屏幕上只是一颗图钉 |
| `ui.popup` | 点击之后**打开了什么**：新窗口/页签的 URL 与正文（并等待占位窗口被改写、正文按 `contains` 出现）；`sameAsPrevious` 报告是否落到上次的地址 | 转发链接那一跳。先 `waitForEvent('popup')` 再点击，顺序反了就会丢一次已经发生的投递 |
| `ui.keyboard` | 逐字键入（可带回车） | 终端：xterm 只转发真实按键，`fill` 写进它的缓冲区而 PTY 永远收不到，症状读起来像「远端 shell 坏了」 |
| `remote.write` | 在主机上写一个 fixture 文件 | 断言远端文件面板真的在读**远端**磁盘，而不是本地锚点 |

**要在提示上断言，数 `promptCount`，不是 `userMessageCount`。** 后者数每一条 `user/message` 事件，其中包含 DSH 一轮注入的 `<system-reminder>` 用户消息（数量随 DSH 版本变）；`promptCount` 按 `data.source.kind` 过滤（`user` 是用户打的，`system` 是注入的提醒），这才是「发了两条提示」的意思。这个差是在真机上量到的：`promptCount: 1, userMessageCount: 4`。两个字段都来自 `session.snapshot`，定义与理由在 [`session-events.mjs`](../../scripts/acceptance/session-events.mjs) 的 `countPrompts`，注入提醒与真实提示的区分由 `session-events.test.mjs` 的用例钉住。

一次运行把产物写进 `test-results/acceptance/<run>/`：`env.json`（认证过的事实）、`agent-state.json`、每一步一个 `stepN-<verb>.json`、`verdict.json` 与 `checks.json`，以及驱动暂存任何东西用的 `scratch.json`。`--out` 换目录；`--json` 把判定文档打到 stdout。

### 写 `ui` 场景时最容易读错的三件事

每一件当初都表现为「控件不存在」，而不是一个 UI 细节。**这三条是驱动契约，不是产品缺陷**——产品不知道测试怎么点它，所以它们住在 `scripts/acceptance/verbs/ui-verbs.mjs` 和这一节，只有这两个地方：

- **侧边栏控件是悬停才出现的。** 一行的动作按钮只在悬停那一行时存在，所以一个不带 `ui.hover` 的点击什么也找不到。
- **用无障碍名，不是文本。** 这些按钮带 `aria-label` 而几乎没有文本，所以 `hasText` 过滤器匹配不到任何东西；管用的是 `getByRole(role, { name })`。
- **遮罩会叠，而且每个 profile 都是新的。** 一张欢迎卡片压在一个预览提示上，关掉一个另一个还在盖着页面。所以 `ui.dismiss-overlays` 循环到某一趟什么都没关为止；又因为每个 profile 都是全新的 `DSH_HOME`，这些首次运行界面**每一次**都在，于是 `scenarios.test.mjs` 拒绝一个把别的 `ui.*` 步写在它前面的场景——这条规则是可执行的门禁，不是一条要记住的规矩。

## 判定检查，以及它们为什么有界

模型可以回答一个判定检查，而答案集合是封闭的：`met`、`not met`、`cannot tell`。三条规则让它不至于变成一个坏产品上的绿套件：

- **没有证据的 `met` 被拒。** 一个什么都不引用的答案被降级成 `inconclusive`，该检查 id 被报成已拒。
- **引用的东西必须存在。** 一条引用是运行目录内的一条路径，可以带一个事件指针（`step7-session-await.json#seq=41`）。一次运行从未产出的文件、日志从未到达的序号、绝对路径或 URL，都会带着原因被拒。于是该检查是 `inconclusive`，永远不是通过——一个听起来对、引用的却是不存在的截图的答案，正是自信编造的形状。
- **失败优先于悬而未决。** 一个可证明的缺陷不会因为还有东西没人判定就被软化。

前两条由 [`checks.test.mjs`](../../scripts/acceptance/checks.test.mjs) 与 [`evidence.test.mjs`](../../scripts/acceptance/evidence.test.mjs) 钉住。

### 判定是最后手段，不是省事的写法

一个 `judged` 检查未被回答时落成 `inconclusive`，整趟运行以 **3** 退出——也就是说**带判定检查的场景永远不可能让套件返回 0**，无论产品多正确。它是为「只有人看得出」留的出口，而「只有人看得出」比直觉上少得多。（`awaiting-judgement` / 退出码 4 现在是一条保留的枚举值：没有任何场景会让一次运行停在它上面，`run.mjs` 自己的注释也这么写。）

原先的六条判定检查里，五条被换成了精确断言，因为产品本来就在发布那个事实，只是测试没读它：

| 原先的判定问题 | 现在断言什么 | 靠哪个观测 |
|---|---|---|
| 那一行是不是绿的、有没有错误文本？ | `.dshwp-host-row` 数 1、`.dshwp-host-error` 数 0、`state` 报 `connected` | `ui.count`、`state.view` |
| 模型菜单里是不是远端模型？ | `[role="menuitemradio"]` 出现且文本含 provider 名 | `ui.wait` + `ui.text` |
| 终端是不是远端的 shell？ | 面板文本含远端路径（`pwd` 的输出） | `ui.text` |
| 重复发布是不是同一个端口？ | `sameAsPrevious`（`forward.publish` 一直在算，只是没人读） | `forward.publish` |
| 带修饰键的投递有没有被丢掉？ | 渲染进程的 `Page.frameRequestedNavigation` 请示了带 token 的地址，且页面没有跟过去 | `ui.open-web-ui` 的 CDP 观测（不启动浏览器） |

最后一条值得说清为什么需要新仪器：desktop 外壳拒绝每一个 `window.open`，并在 `will-navigate` 里取消 http(s) 导航，所以这个动作用的是「浏览器进程数变多了」——而 Chrome 会把地址交给已经在跑的实例然后自己退出，于是**第二次投递永远读成 `none`**。实测：一个中止请求的 route 下，`Page.frameRequestedNavigation` 会带着完整地址触发而页面不跟过去，正是同样的取消形状。

这五条换完之后套件里**一条判定检查都不剩**，所以「全绿」第一次成为一个机器能给出的答案。

## 场景锁

场景声明「通过」是什么意思，这使它成为一次运行变红时最便宜的可改对象——而一个被要求「让套件通过」的 agent 会找到那处改动。`scripts/acceptance/scenarios.lock.json` 为每个场景文件记一个哈希：

```sh
node scripts/acceptance/scenarios.lock.mjs            # 报告漂移，退出 1
node scripts/acceptance/scenarios.lock.mjs --update    # 复核之后重写
```

锁与文件不一致时 `scenarios.test.mjs` 失败，所以期望的改动不可能悄悄落地。它跑在 `pnpm test` 里，也就是说 CI 不接主机也检查它。

一份判定文件是从 check id 到答案的扁平映射。引用是运行目录内的路径，而 `ui.screenshot` 是扁平写出的（`--name` 决定文件名），所以引用长这样：

```json
{ "settings.host-row": { "answer": "met", "evidence": ["settings-page.png"] } }
```

## 密钥永远不进产物

这条规则是在它被违反之后写的。harness 试行期间，对远端 systemd unit 的一次 `head` 打印出了 `Environment="DEEPSEEK_API_KEY=sk-…"`，对 `web.log` 的一次 `tail` 打印出了 Web UI 的 `?token=…` 启动 URL——两者都是「agent 在跑吗」的常见问法。

两个机制按这个顺序回答它：

1. **白名单。** 证据按命名字段收集。`env.mjs` 里的 `readAgentState` 命名它返回的字段，所以 `agent.json` 里的 bearer token 压根不被读；agent 自己的路由由主机上的一个 Python 进程调用，所以这台机器上不需要 token。
2. **脱敏**（[`redact.mjs`](../../scripts/acceptance/redact.mjs)）作用于一切被打印或持久化的东西，包括按 key 名——`{ "token": "…" }` 一旦被解构看起来就是个普通词，所以 key 本身即是证据。

## 没有自动化路径的行为在哪里

哪些行为今天没有机器证据、各自试过哪些路、以及需要人按步骤确认的那几条，全部搬到 [open-items.md](open-items.md#验收覆盖的缺口) 的「验收覆盖的缺口」一节。这一页只留**怎么跑、怎么读、怎么加一个场景**——那两样东西的寿命不同：「已覆盖什么」每跑一轮都会变，而一条命令不变。

## 整个套件

```sh
node scripts/acceptance/suite.mjs --target <host>
node scripts/acceptance/suite.mjs --target <host> --allow-model --judge-dir .e2e/judgements
node scripts/acceptance/suite.mjs --target <host> --only env-certify,session-lazy
node scripts/acceptance/suite.mjs --target <host> --skip forward-publish --out test-results/suite
```

**手工一条一条跑**是这个套件不再采用的形状：一个被问「这个构建可不可接受？」的 agent，需要的是一条命令、一个退出码、一张表。**场景数写在磁盘上，不写在这句话里**——`ls scripts/acceptance/scenarios/*.json | wc -l` 是唯一权威。`scenarios.lock.json` 为每个场景文件记一个哈希，`scenarios.test.mjs` 用 `scenarioDrift()` 比对三件事：**改过**（哈希变了）、**新增**（lock 里没有）、**删除**（lock 里有而磁盘上没有）。所以加一个场景却忘了 `--update` 会让套件红——但没有任何断言要求「lock 的项数等于磁盘文件数」，那一条是 `scenarioDrift()` 三分法的结果，不是一次独立的计数检查。把数字写死在这句话里，它会在场景增加之后变成一句读起来很像事实的错话——所以这句话不复述这个数字。

同一份测试还核对上面的[已有场景表](#已有的场景)与磁盘：每个 `.scenario.json` 必须有一行，表的 driver 列必须与场景的 `requires.driver`（缺省为 `agent`）一致。新增场景、改了驱动、或删场景时忘了改表，`pnpm test` 就会点名。

每个场景仍然跑在**自己的进程、自己的一次性 host home** 里，所以没有场景能依赖另一个的顺序——那正是一个套件开始因为错误的原因通过的方式。套件把 `suite.json` 写在逐场景产物旁并打印一张矩阵；它的退出码是其中最差的判定（`fail` > `environment-invalid` > `inconclusive` > `pass`）。`awaiting-judgement`（4）被折进 3：矩阵已经写明哪些行是开着的，所以套件进程永远不返回 4。一个每一行都是 `skipped` 的套件——整个列表被排除，或不允许花任何一次模型调用——同样返回 3：什么都没被认证，就没有判定可以报成通过。

`--target` 之外的开关：

- `--allow-model` 让 `requires.model` 场景跑。没有它那些被报成 `skipped (needs --allow-model)` 而不是静默省略，好让一个缩水的套件是可见的。
- `--judge-dir <dir>` 给判定检查闭环：一个以 `inconclusive` 结束的场景，用 `<dir>/<scenario>.json` 经人手工也走同一条 `--resume` 路径重算。没有它，一次套件运行永远不可能绿，因为判定检查按设计没有自动答案。
- `--only a,b` / `--skip c` 按场景 id 收窄或排除；`--out <dir>` 挪产物，`--json` 把矩阵打成 JSON。每一行的判定是从它自己的 `verdict.json` 读回来的，不是从子进程退出码推出来的。

### 每次运行都跑的检查

有**五项检查不写在任何场景里**：它们是运行本身的性质，不是某个场景的断言。`package.clean-archive` 与 `package.fresh-archive` 只读这次构建出的归档，不需要主机，连 `agent` 驱动的运行也会跑它们；`package.agent-build` 读主机上的部署包，`run.identity-stable` 与 `run.process-hygiene` 在步骤之后判。`package.agent-build` 的唯一例外是声明了 `autoProvision` 且预检发现包会被替换：那时它在运行结束后对着这次装好的包判，而不是跳过。每项的实际时机以 `scripts/acceptance/run.mjs` 里的检查名为准。

- **`package.clean-archive`** —— 打好的插件里没有嵌套的 `node_modules/`，也不夹带一个 terminal-controller fork。这是被删掉的 `install.spec.ts` 钉住的打包性质，搬到了每次运行本来就在测量的地方：制品。
- **`package.fresh-archive`** —— 归档比全部工作区源码新，各包 `lib/` 不陈旧，且归档里的 agent 就是 `packages/local-plugin/assets/` 当前构建的那一个。`run.mjs` 默认先构建再检查；用 `--no-build` 或 `--plugin-spec` 跳过构建时，这一项仍会判出陈旧或混用的归档。
- **`package.agent-build`** —— 主机上的 `waypoint-agent/agent-package.tgz` 就是本 checkout 打出来的那个构建。`agent.json` 记的是「装过什么」而不是「正在跑什么」，另一个客户端重连时会改写它；只有部署的那个包说了算。这一项与 `certify` 里的 `agentVersion` 门禁是一件事的两端：门禁拒绝不匹配的环境，这一项把结论写进每一份 verdict。checkout 没跑过 `pnpm build` 时它是 `skipped` 而不是 `pass`，因为「没有产物」不是「产物一致」。声明 `autoProvision: true` 且预检读到的包不是本构建时，预检那一份正是这次连接要替换掉的：这一项不报 `skipped`，而是等场景跑完后比对这次实际装好的包（`<before> -> <installed> after provisioning`）；`env.certify` 步的 `core.agent-build` 同样在步骤执行时重读已部署的包，所以那台主机能不能用，一次 `--scenario env-certify` 就答完了。
- **`run.identity-stable`** —— 远端 agent 还是这次运行测量的那个构建。一次连接可能重装一个版本不同的 agent，而桌面应用每次连接都推自己的 bundle，所以 pid 变了意味着下一次运行会测到别的东西。声明了 `requires.fault` 的场景把它报成 `skipped`：pid 本来就该变。
  **但故障有两种，只有一种要声明 `requires.fault`。** 重启或停掉远端进程会改变 agent 的 pid，那是 `host-restart-*` 与 `session-fork`；而 `host.disconnect` / `host.connect` 只动**本机这次运行自己的隧道**，远端进程与它的状态文件都不变，这一条于是仍然有效——`session-archive-refused` 就靠它证明断连那次归档确实没打到远端。给断连场景也挂上 `requires.fault`，等于关掉了这一条在它失败时最该抓的那个东西。
- **`run.process-hygiene`** —— 这次运行没在**它自己的** `DSH_HOME` 上多留一个 `dsh web`。声明了 `remoteDshHome` 的场景按那个 home 计数（首次部署从一个进程变成两个是该有的，不是泄漏）；没声明的仍按主机总数前后比较。这条现在是**兜底**，不是唯一防线：agent 自己启动时会读 `agent.json` 里的 pid，存活且仍是 `node`/`dsh` 就以具名错误拒绝启动（`describeLiveSquatter` in `packages/remote-agent/src/state.ts`）。所以走到这一步还能在同一 home 上数出第二个，说明它是在那道闸看见之前起的——或者闸被绕过了。检查之后，`run.mjs` 再按上面的规则清理 `autoProvision: true` 的一次性根。

### 运行时留下的东西

场景的远端工作区都在 `/tmp` 下，`workspace.create` 先按路径查已有注册、命中就复用，所以反复运行不会堆注册条目。**没有一个权威的路径清单可以抄**：每个场景自己声明它的路径，所以问「用的是哪个路径」时，`grep -rh '"/tmp/' scripts/acceptance/scenarios/` 才是答案，而这一页列一份名单只会再次过时。会话不被删除：运行报告它们的 id，而不是删掉自己没创建的数据。

`autoProvision: true` 且 `remoteDshHome` 在 `/tmp/waypoint-*` 下的运行由 `run.mjs` 在结束时清理：`remote-cleanup.mjs` 只停止 `DSH_HOME` 在该根下的 `dsh web` 进程和命令行指向该根下目录的故障替身，再删除该根；`autoProvision: false` 的预置 home 不动。清理是尽力而为，结果写进 `run.log`；`run.process-hygiene` 仍会在清理前检查本次运行有没有多留 `dsh web`。

## 桌面载体

`--driver desktop` 把一个场景跑在**真实的 DSH 桌面应用**里，而不是 Chrome。它存在的理由是一个事实：两个宿主的能力面不同，而差异是**单向**的——桌面缺的东西在 Web 上测不出来，失败又全是静默的。能力表在 [adapting-to-dsh-releases.md §7](adapting-to-dsh-releases.md)（每次挪基线要对 `app.asar` 重核）。

和其它 driver 一样，它挂同一份插件、连同一台真实主机，只换渲染页面的载体：

```sh
node scripts/acceptance/run.mjs --target <alias> --driver desktop --scenario desktop-carriers
```

### 隔离，以及为什么它不是可选的

[`drivers/desktop.mjs`](../../scripts/acceptance/drivers/desktop.mjs) 自己起一个应用，不连操作者正在用的那个。两个身份各自独立：

- **`DSH_HOME`** 决定加载哪个 profile。`resolveDesktopPaths` 把它放在 `$DSH_HOME/profiles/desktop`，所以新的 home 就是新的 profile，插件可以装进去而不碰操作者的。
- **`--user-data-dir`** 决定这是哪个应用实例。`claimDesktopSingleInstance` 用的是 `requestSingleInstanceLock()`，它按 Electron 的 user-data 目录区分；不带这个 flag，新进程会抢不到锁并立刻退出。

两条都实测过：与正在运行的应用并存的隔离实例会报 `DevTools listening on ws://127.0.0.1:<port>`、打印自己的 `dsh web:` URL，另一个不受影响。

插件经**受支持的路径**进入那个 profile：`dsh plugin --profile desktop add` 在参数解析阶段就被拒，所以 driver 跑 `scripts/dev/install-local.mjs`（它 import 了导出函数 `runCli` 并传 `manageDesktopProfile`），把 `DSH_HOME` 指向临时 home、`DSH_INSTALL_TARBALL` 指向待测构建——那是脚本自己文档化的移交方式。

### `ui.open-web-ui`：两个载体如何交付同 host handoff

**Open remote Web UI** 解析出隧道 host 上的 handoff 地址，再把它送到载体：浏览器开一个窗口（Playwright 看得见），桌面外壳**拒绝每一个 `window.open`** 并把 http(s) 导航转成 `shell.openExternal`（本进程看不见）。

两边各有一个场景证明自己那一半：`desktop-carriers` 走桌面载体，`web-carriers` 走浏览器载体并覆盖共享 `127.0.0.1` cookie 罐很大时的行为；它们跑在同一对一次性远端目录上，不能并行。

所以这个 verb 断言**每个载体可观测的后果**：`desktop` 要求发出一次带正确 URL 的导航，`web` 要求一个弹窗且**禁止**导航。载体只通过既定的 UI 动作触发，不启动外部浏览器；`desktop` 侧用 CDP 的 `Page.frameRequestedNavigation` 读渲染进程请示的地址，并断言应用本身没有跟过去（`core.carrier`、`core.not-navigated`）。

`web` 侧等弹窗落在 DSH 上，读它的文案与标题：`loaded` 只接受真实应用界面，拒绝跨站栅栏的 `forbidden` 和远端登录页；`navigationChain` 记录经过的 origin+path，证明先到同 host 的 handoff 页，再由令牌换取到根路径 `/`。令牌只在 handoff 页的 fragment 与换取请求里，最终地址不带查询。

`launchedExternalBrowser` 报告的是这个 verb **要求**了什么（`external` 是外壳的投递归属，由那次被请示的导航作证），而不是它真的起了什么进程。真去开一个外部浏览器是刻意不做的：它花的是操作者的账户，而且那个地址在本次运行结束后就不再可用，任何自动化断言都只能观察到「一个死掉的标签页」。

### 原生文件选择：不写进代码，人工验收

桌面端把一个**被操作系统交给应用**的非图片文件变成 `@<path>` 引用而不是上传，preload 暴露的 `__DSH_HOST_PATHS__.pathFor(file)` 只对那种文件作答。这条路径**没有自动化场景**，理由和人工验收步骤写在
[open-items.md](open-items.md#验收覆盖的缺口) 一节：把它做成一个停在 `awaiting-judgement` 的场景，只会让整套永远无法报绿。

`ui.composer` 这个 verb 仍然存在，因为它断言的是**结果**而不是**怎么选**：它读输入框里有没有一个 `data-composer-chip="reference"` 标记、以及有没有任何非 `reference` 的 chip（上传分支）。两半都要看，因为单独任一半都能因为错误的原因成立——那条引用在编辑器文本里不是字面的 `@`，它渲染成装饰 chip，所以 `innerText` 里永远不含它，从文本猜会把一个正确的引用判成上传。

## 这一层不做什么

- **它不能在 CI 里跑。** 它需要一台可达主机，而一旦场景声明 `requires.model` 还需要一个模型 key；两者本地托管是刻意的，和它替代掉的那个套件一样。
- **桌面载体是两命令检查，不是场景。** 原生文件对话框没法从这个 harness 驱动（见上），所以选择由人完成。
- **被注入的故障只有一类。** 重启或停掉远端 `dsh web` 有场景（`host-restart-recovery`、`host-restart-graceful`、`host-restart-nohup`），而隧道被丢、本地端口被占这两类还没有被注入过——`forward-*` 只证明转发本身，不证明那两条路。**不数场景条数**（数磁盘上的文件是唯一权威）。
- **有一批行为没有自动化覆盖**，逐条列在[open-items.md](open-items.md#验收覆盖的缺口)，每条都写明了试过哪些路径、各自失败在哪。**项数不写在这里**（数那一节的列表是唯一权威）——它们缺的是环境或驱动能力，不是缺一个人去点，而其中一条的理由这一轮变了（见该节：`expectError` 已补上，故障注入评估后不做）。
- **有名字的控件按无障碍名寻址，没名字的只能按 CSS。** 每个 `ui` verb 默认按 role 加无障碍名解析（`args.selector` 是逃生口），所以一个没打标签的按钮会以「找不到」失败，而不是一次点错。反过来，有些行**压根没有名字**：插件自己的创建对话框把目的地渲染成只带 `<span>` 文本的 `<button>`，没有 `aria-label`、也没有 `role=treeitem`，于是场景按 class 选它。文件面板的行是 DSH 自己渲染的，所以那里连 class 都不是本仓库的：`files-panel-remote` 按 `li[data-files-entry="file"]` 加行文本选，**这条选择器没有任何检查在守**（`scenarios.test.mjs` 只核对 `dshwp-` 前缀的 class，因为只有那些是本仓库渲染的）。改到这类行时先照实跑一遍，别从名字上推断。
- **`session-id-copy` 证明的是那个菜单项，不是它的缺席。** 「不是镜像的那一行不提供这个项」那一半停在接缝上：空白行压根没有右键目标，也没有任何 verb 能造出一个本地工作区、让它的 `+` 产出一个可供右键的普通本地会话。它的 `null`（本地）与空 id（草稿）两个答案归 `test/client/session-id-copy.test.ts` 管。
- **没有轮次的会话没有行。** 侧边栏只在一个会话的日志里有内容之后才列它，所以任何要右键一个会话的 `ui` 场景都必须先发一条提示并声明 `requires.model`——`session-id-copy` 与 `session-archive` 都付了那次调用。

## 端到端脚本

`packages/local-plugin/test-e2e/` 装那些比 fixture 要求更多东西的运行——具体要求是一台可达的主机或一套真实的 profile。每一个都是独立脚本，不属于 `pnpm test`，而每一个都经 `tsconfig.test-e2e.json` 被 `pnpm typecheck` 覆盖：

| 脚本 | 只有它能证明的东西 |
|---|---|
| `remote-forward.e2e.ts` | 每个已发布端口一个 `ssh -L`，对着真实主机 |
| `working-directory.e2e.ts` | 一个远端 `/cd` 到达拥有它的主机与投影，且不产生本地提交 |
| `command-attachments.e2e.ts` | 字节经真实 loopback 跳、走已发布的命令运行时 |
| `session-fork.e2e.ts` | 由主机自己的 DSH 在要求的边界切出的 fork，以及 DSH 的拒绝码活着过线 |
| `subagent-start.e2e.ts` | 一个会话转发的子 agent 在主机上真的存在、落在正确的目录，且 `dispose()` 关掉一个**已完成**的子 agent 是合法的释放 |
| `subagent-pressure.e2e.ts` | 单独在一次性 native3 上验证 256 个真实运行子代理保有回执、创建前容量拒绝、运行释放与终态淘汰墓碑（不是每 PR 套件） |
| `cold-command.e2e.ts` | 一个写操作到达「agent 被重启卸载」的会话：在一个真正冷的会话上 `POST /commands/execute` |
| `local-terminal-invocation.e2e.mjs` | 本地会话拿到的那个终端，也就是镜像从不碰的那条分支 |

`session-routing` 与 `compaction-card` 不在这一层，因为两者都不需要主机：fixture 已经回答了每一次远端调用。它们住在 `test/node/`，由 `pnpm test` 在三个 CI job 里跑。这个目录只留给**真的**需要一台机器的东西——`pnpm test` 的 glob 不匹配 `*.e2e.ts`，所以留在这里就是永不在 CI 里跑。

上表第一行 `remote-forward.e2e.ts` 是端口转发的端到端检查；`loopback-url`、`link-forwarding`、`forward-args`、`forward-transport` 是单元层的检查。

### 冷会话，以及为什么一个写必须能到达它

`packages/local-plugin/test-e2e/cold-command.e2e.ts` 覆盖 fixture 造不出的状态：会话日志在主机上，而它的 Agent 不在内存里。它部署一个一次性 `/tmp` DSH home，创建一个会话，**重启那个实例**（绝不是安装器拥有的生产 unit——脚本写的是 bootstrap 自己的 `nohup` 启动行，而不是调 `RemoteHostsService.restart`），然后驱动镜像权限芯片用的那条路由：带 `/permission workspace-write` 的 `POST /commands/execute`。它必须答成功并在远端日志里留下新的权限预设与那条 `command/done`；答 `session/not-live` 会被芯片的客户端吞掉——于是镜像看起来像一个静默什么都不做的开关，而远端保持旧预设。用 `node --import tsx packages/local-plugin/test-e2e/cold-command.e2e.ts <ssh-target>` 跑它。

### 跨边界的会话 fork，端到端

`packages/local-plugin/test-e2e/session-fork.e2e.ts` 是 fork 覆盖里管管道的那一半；`session-fork` [验收场景](#已有的场景) 是 UI 那一半。它把本构建的 agent 部署进主机上的一个一次性 `/tmp` DSH home，然后驱动镜像会做的那次确切调用——`RemoteHostsService.forkSession` → `RemoteAgentClient` → `POST /sessions/:id/fork` → 主机自己的 `sessionController.fork`——断言四件 fixture 做不到的事：

- agent 宣传 `session.fork`（这是条件于主机的控制器有没有那个方法的），
- 默认边界切出的子会话日志既带着继承来的轮 **也**带着 DSH 的 `session/end-seed` 标记，
- 显式的 `atSeq` 被尊重：`buildForkSeed` 在 `boundary + 1` 追加 `session/end-seed`，把切点钉在要求的 seq 上而不是「某个 fork」上，
- 一个不命名任何事件的边界被拒成 `session/fork-unavailable`，既经 `RemoteHostsService`（那里被包起来的 `details.remoteCode` 才是镜像读的）也经原始线路。

一次 fork 需要一轮**已完成的**轮次，而没有任何 fixture 造得出它，所以这次运行会向主机发一次提示，并以那笔开销为门。它需要调用进程里有 `DEEPSEEK_API_KEY`（key 被写进一次性的远端 home 环境，那个 home 运行结束就删）：

```sh
SESSION_FORK_E2E_MODEL=1 pnpm test:e2e:fork -- <ssh-target>
```

V3 源会话的 `session/migration-required` 检查不花模型调用，也不要求上述变量：

```sh
pnpm test:e2e:fork -- <ssh-target>
```

### 子 agent 启动，端到端

`packages/local-plugin/test-e2e/subagent-start.e2e.ts` 是「转发子 agent」这条路上唯一对着真实主机跑的一端。单元测试在每条边界的某一侧打桩，而这个特性的失败模式恰好住在那里：一个哪里都不存在的子 agent，或者一个在这里但目录错的子 agent。这次运行把真实零件装配起来——`RemoteHostsService.startRemoteSubagent` → `RemoteAgentClient.startSubagent` → `POST /sessions/:id/subagents` → `RemoteAgentService.startSubagent` → `ctx.subagents.startActivation` → 子 agent 被 `GET /sessions` 列出——然后再走一遍那次 start 创建的句柄：`observeSubagent` 与 `disposeSubagent`。

只有真实主机答得出的三个问题都在下面问到：装上的 agent 是否宣传 `subagent.start`、`subagent.control` 与 `subagent.receipt-lifecycle`；那台主机的 profile 是否装配了调用方点名的后端（尤其是 `fork`）；以及关掉一个**已完成**的子 agent 是否就是 `dispose()` 承诺的那种合法释放——而一次会话取消恰恰不是。

纯管道不需要模型调用：一个 `spawn` 子 agent 在它第一步跑之前就被创建了，而「没有已完成轮的 `fork`」能把「后端缺失」（`subagent/unknown-provider`）与「后端拒绝」（别的任何东西）分开。需要完成过父轮的用例——一个真的 `fork` 子 agent、关掉一个**正在跑**的——以 `SUBAGENT_START_E2E_MODEL=1` 加 `DEEPSEEK_API_KEY` 为条件，也就是「目标上花掉几次模型调用可以接受」的声明。

它刻意是隔离的：主机在同一个进程内添加与移除，远端那一侧——一次性的全局 npm 前缀、一次性 DSH home、一个 `nohup` 起的 `dsh web`——住在 `/tmp/waypoint-e2e` 下并在结束时删除。

```sh
node --import tsx packages/local-plugin/test-e2e/subagent-start.e2e.ts <ssh-target>
SUBAGENT_START_E2E_MODEL=1 DEEPSEEK_API_KEY=… node --import tsx packages/local-plugin/test-e2e/subagent-start.e2e.ts <ssh-target>
```

### 运行中回执、创建前容量拒绝与墓碑，端到端

`packages/local-plugin/test-e2e/subagent-pressure.e2e.ts` 验证真实主机上保有 256 个仍在运行的激活时回执不淘汰、再启动在创建前拒绝、释放最老的真实执行后可再启动，以及替换成功后的终态淘汰和墓碑。它不属于每 PR 套件，也绝不是 `pnpm test` 的一部分。

探针从正常的 `RemoteHostsService.connect/provision` 装这个 checkout 构建的 agent；只在一次性的 `/tmp/waypoint-pressure-*` profile 里，以测试自有的 `ProbeProvisioner` overlay 将上界调到 260，不改安装器默认值或插件 256。每个真实子代理拿到短脚本 bash 调用，模型 HTTP 响应已经完成而子代理的真实 `sleep` 仍阻塞。native3 没有 workspace-write 沙盒，测试先在一次性父会话经 `POST /commands/execute` 执行原生 `/permission danger-full-access`，只影响这个无文件改动的隔离测试父会话；DSH 创建子代理时会把父会话的明确权限投影给子代理。它不是生产推荐预设，也不回答子代理的审批或物化权限。

```sh
node --import tsx packages/local-plugin/test-e2e/subagent-pressure.e2e.ts <ssh-target>
```

不需要真实模型密钥，脚本模型流只经本插件反向代理与临时请求计数。若该机 npm 默认镜像确实返回截断元数据，可带 `WP_PRESSURE_NPM_SOURCE=public` 仅对探针的一次插件安装换测试 npm 源和独立缓存。这个开关只经由测试自己的 SSH wrapper 替代本次编排里的 `npm` 调用，不写宿主用户的 npm 配置，不改变持久 DSH 的运行环境，也不会手装 DSH。安装仍由 `RemoteProvisioner` 走正常插件编排，不手装 DSH。成功输出包括满载专属拒绝 `RECEIPT_LIMIT_REACHED`、工具进程与 catalog 不增、释放使真实执行取消、重复释放墓碑不误伤别的运行句柄；结束时只清理该次探针的 PID、测试工具和执行根目录。
### 跨边界的命令附件，端到端

`packages/local-plugin/test-e2e/command-attachments.e2e.ts` 是「带附件的命令」的验收运行。这个仓库里每个单元测试都在边界的某一侧打桩，而有趣的失败恰好藏在那里，所以这个脚本把两边都装配成真的，并让字节过一跳真实的 loopback HTTP：已发布的 `CommandRuntime`、已发布的 `FileUploads` 暂存表与 `LocalAttachmentStore`、真实的 `installRemoteCatalog` adapter、真实的 `RemoteAgentClient`，以及真实的 `POST /commands/execute` handler。

那三个包是运行时 peer 而不是 dev 依赖，所以套件没法从这个 workspace import 它们。它取一份已落盘的 DSH `node_modules` 的路径：

```sh
pnpm test:e2e:attachments
```

这会先跑 `scripts/test/extract-dsh-modules.mjs`，再跑验收脚本。那个抽取器存在，是因为两条值得留在脚本里而不是留在习惯里的平台事实：

- 在 Windows 上 DSH 包住在桌面应用的 `app.asar` 里，而 `existsSync` 与 Node 自己的解析器都把它当成不存在。抽取器带着 `ELECTRON_RUN_AS_NODE=1` 用应用二进制重跑自己（它透明地读 asar），并把闭包拷到 `test-results/e2e/node_modules`（已 gitignore）。
- 闭包必须顺着 `dependencies`、`peerDependencies` **以及** `optionalDependencies` 走。`dsh-error` 是 `dsh-attachment` 的**peer**；只顺 `dependencies` 得到的树会解析到第一个服务构造时才断。仅限平台的包（`@img/sharp-*`、`node-addon-require-builtin-*`）在非其平台上合理地缺席，会被跳过。

`DSH_MODULES_ROOT` 让抽取器指向一份普通 `node_modules`（当那个发布没有被打包时），`DSH_APP_ROOT` 重定位桌面安装。这个文件经 `packages/local-plugin/tsconfig.test-e2e.json` 被 `pnpm typecheck` 覆盖。

它证明十条性质，其中三条没有别的办法到达：一个在本机暂存的文件以被接纳的 `FileBlock` 到达，其 `attachment.name` 与 `bytes` 都对；一张图片以规范化后的远端图片到达；远端引用的收据是远端铸的（发送方的从不跨过去）。它还钉住拒绝路径——一条声明不带附件的命令、一个解析不了的收据、一个超过 12 MiB 上限的 body——以及一次被拒的提交压根不记任何生命周期。

第一条里的显示名是这条路径最容易漏的一处：浏览器的 file part 只带收据，所以名字必须从收据命名的那条引用上读。`remote-catalog.test.ts` 提交浏览器提交的同一形状，没有 `name`。

相关页：[development.md](development.md)、[operations.md](../usage/operations.md)
