# 真实主机上的验收运行

这页写给手上有台可达 SSH 主机的人，回答一个问题：怎么让「这个构建可不可以接受」这句话有一个能复现的答案，而不是一句自信的错觉。这页往下的一切，更便宜的层都已经覆盖过了：单元测试证明契约，`test-e2e/` 证明进程内接线。它们都没能证明的，正是发布决定真正依赖的那件事——一台**真实**远端机器，经操作者自己的 SSH 配置抵达，装着一个由本插件装上的**真实** agent，产生用户看到的行为。

```sh
# 每个场景，一张表一个退出码——要用的时候拿这个
node scripts/acceptance/suite.mjs --target <ssh-destination>

# 单个场景，带走那次运行的全部产物
node scripts/acceptance/run.mjs --target <ssh-destination> --scenario env-certify --json
node scripts/acceptance/run.mjs --target <ssh-destination> --judge test-results/acceptance/<run>/judgement.json
```

## 本页导航

这页很长（15 节），因为「验收」这件事同时包含了运行器、驱动、场景、判定与人工兜底。按你手上的问题跳：

| 你要做什么 | 从这节开始 |
|---|---|
| 第一次跑，先确认这台机器配得上跑验收 | [为什么环境必须先被认证](#为什么环境必须先被认证) → [认证检查什么](#认证检查什么) |
| 读懂一次运行的输出与退出码 | [退出码](#退出码) |
| 知道一个场景到底能证明什么 | [驱动](#驱动) → [覆盖归属](#覆盖归属) |
| 写一个新场景 | [写一个场景](#写一个场景) → [场景锁](#场景锁) |
| 判断某个行为该不该写成自动判定 | [判定检查，以及它们为什么有界](#判定检查以及它们为什么有界) |
| 找不到自动化路径，只能人工确认 | [尚未找到自动化路径的其它行为](#尚未找到自动化路径的其它行为) |
| 跑整个套件 / 跑桌面载体 | [整个套件](#整个套件) → [桌面载体](#桌面载体) |

## 为什么环境必须先被认证

有三种状态会让每一个结果失去意义，同时看起来像插件的缺陷，而每一种都只记在 [testing.md](testing.md#在真实主机上跑) 里当作一段要人自己记住的散文：

| 状态 | 症状 |
|---|---|
| profile 是用 `npm install` 装的 | 每次会话 **resume** 都失败：`prompt section "deployment:persona-prefix" is already registered` |
| 两个 `dsh web` 共用一个 `DSH_HOME` | `agent.json` 记着一个主人刚退出的端口；主机「反复掉线」 |
| 磁盘上有 `systemd --user` unit 但没有 user bus | 部署已经静默回落到了 `nohup`，那个 unit 不是真正在跑的东西——重启必须按 `nohup` 走 |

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
| profile 里没有 `node_modules/@deepseek-ai`，没有 `package-lock.json` | 上面说的 npm 安装损伤 |
| 每个 `DSH_HOME` 至多一个 `dsh web` | 两个会互相覆盖同一个 `agent.json` |
| 当场景声明 `requires.singleProcess` 时，**整台主机**上至多一个 `dsh web` | 另一个 `DSH_HOME` 里的第二个进程通常就是操作者自己的 agent，所以按 home 判是默认；而一个会重启远端、或在一个客户端管着另一个 home 时读某个 home 的场景，分不清是谁答的 |
| 当场景声明 `requires.agent` 时，`agent.json` 存在且它的 `pid` 活着 | 陈旧的状态文件是上一条的残渣。`port > 0` 由 `agent.state` verb 检查，不由认证检查 |
| 主机上的 `waypoint-agent/agent-package.tgz` 就是这次要装的插件归档里带的 agent | 一次运行测量的是一个构建。插件来自 checkout，agent 却是另一个 DSH 客户端最后推上去的那份时，两半之间的协议漂移会在报告它的那一半读成产品缺陷——而它看起来完全正常 |

报告但不阻塞的：缺 `systemd --user` bus（部署是 `nohup`）、`/tmp` 空间偏低，以及——只要进程列表是空的——压根没有 `dsh web` 在跑。

`python3` **不在**上面这张表里，但它同样是阻塞的，而且不随场景声明变化：harness 自己要用它读 `agent.json`、调 agent 的路由、重启主机，而 `run.mjs` 在 `certify()` 之前就已经调用 `readAgentState`。所以缺它时读到的是空 pid，`requires.agent` 会把那句报成「agent.json records pid 0, which is not running」——一个不存在的缺陷的确定诊断。这就是它没有 `requires.python3` 这个开关的原因：它不是场景的需要，是这个 harness 的需要。

最后一行有四件事要说清，因为这正是它比看上去更值得标准化成一道门：

- **判的是包，不是 `agent.json`。** 状态文件记的是「装的时候是什么」，另一个客户端重连会把它改写；磁盘上那个 tarball 才是它对账时推的构建。所以两处都读，但只有包作准——`agent.json` 与它对不上只报 warning（那正是 testing.md 里「桌面应用覆盖了你正在测的 agent」的指纹）。
- **期望值取自这次要装的**插件**归档，不是 `assets/` 目录。** 驱动装的是最新的 `packages/local-plugin/*.tgz`，插件推给主机的是**那个归档里**的 agent（`package/assets/dsh-waypoint-agent-*.tgz` 那个条目），版本从条目名读——名字就是记录，`package-agent.mjs` 在写文件前已经把 manifest 与 `AGENT_VERSION` 都对过一遍。`assets/` 不是权威：`pnpm build` 会刷新它，而只有 `release-plugin.mjs` 才把插件重新打一遍，所以「重 build 但没重打包」的 checkout 带的是**上一份** agent——拿 `assets/` 去比，恰好会把这种构建判成干净的。
- **期望值由 `run.mjs` 补上，不写进 44 个场景文件。** `requires.agentVersion` 由运行器填入，理由和 `env-certify` 存在一样：一个环境事实属于这次运行，而不属于碰巧注意到它的那个场景。场景自己写 `agentVersion` 仍然优先（钉一个旧构建是它唯一合法的用法，且会以 `scenarios.lock.json` 的 diff 出现在评审里），写 `false` 则是给「测部署本身」的场景留的退出。
- **`pluginConfig.autoProvision: true` 是唯一的例外，而且不是图方便。** 那种运行按设计会在连接时把 agent 对账成这个构建，所以旧包不是它将测量的事实，而是它将替换的事实，于是报 warning。其余形状一律拒绝——包括 harness 默认的 `autoProvision: false`：那里这一趟什么都不装，旧 agent 会旧到底。
- **产物里找得到它。** 每次运行的 verdict 都带一条 `package.agent-build` 检查（宿主版本对 checkout 版本），跟 `package.clean-archive` / `package.fresh-archive` 并列；checkout 没跑过 `pnpm build` 时它是 `skipped` 而不是 `pass`，因为「没有产物」不是「产物一致」。同一条比较在 `env-certify` 里还有一份 `env.certify` 步的 `core.agent-build`，所以那台主机能不能用，一次 `--scenario env-certify` 就答完了。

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

`scripts/acceptance/drivers/host.mjs` 是 `host`/`ui` 的启动路径：一个一次性 `DSH_HOME`、刚打好的插件、临时 SSH 配置里的一个 `Host` 块（这样一张主机截图不会带上操作者全部别名），以及 `autoProvision: false` / `copyModelKey: false`，远端因此从不被碰。

**agent 不是被部署的，所以它必须是当前的。** 一个走能力门控控件的场景（`settings-workspaces` 重命名并移除远端工作区）需要一台用同一份 checkout 构建的远端 agent；换一个旧的，那些菜单项按设计是禁用的，场景会在点击处失败。与其假设，`settings-workspaces` 通过 `agent.info` 断言它用到的那几项能力，于是旧 agent 会以那条检查失败，而不是一个莫名其妙的点击超时。

版本这一半现在是**认证的一部分**，不再只靠这句话：`certify()` 比对主机上 `$DSH_HOME/waypoint-agent/agent-package.tgz` 的版本与这次要装的插件归档里带的那份 agent，不一致就报 `environment-invalid`（[认证检查什么](#认证检查什么)）。所以一个旧 agent 首先是一台配不上跑验收的主机，而不是一个失败的点击——两者要分开报，正是整页的前提。

它刻意**不**设 `autoProvision: true`：当另一个 DSH 客户端管着同一台主机时，那个客户端重连会把 agent 对账回自己的 bundle，重启远端 `dsh web` 并在场景中途把这次运行的隧道丢掉。事先部署那台主机（被支持的入口是 `node scripts/dev/install-local.mjs`，绝不是手工放一个包——见 [testing.md](testing.md#在真实主机上跑)），或者在运行期间让另一个客户端保持断开。声明 `autoProvision: true` 的场景走的是同一次对账：它按设计会把 agent 换成这个构建，所以那里旧包只报 warning。

## 已有的场景

| 场景 | 驱动 | 证明什么 |
|---|---|---|
| `env-certify` | `agent` | 这台主机到底能不能用：SSH、工具链、pnpm 管的 profile、一个 `dsh web`、活着的 agent 状态、**agent 包是不是这个构建**、能力清单 |
| `session-create` | `host` | 远端工作区与会话被创建，插件把会话投影到本地，镜像查询与远端返回的 id 一致 |
| `session-prompt` | `host` | 一次被接受的提示到达远端日志。`requires.model`，所以它在主机上花掉一次真实模型调用，没有 `--allow-model` 就被拒 |
| `workspace-remove` | `ui` | 通过侧边栏自己的菜单移除一个镜像工作区，会丢掉本地镜像而远端工作区留着，也就是 README 说的那条契约 |
| `settings-page` | `ui` | 远程开发面板渲染出已连接的主机：主机行数恰好一行、错误元素数为零、`state` 报 `connected`，外加一张截图。**没有判定检查**——原先那条「这行是不是绿的」被换成了三个精确断言，理由见上一节 |
| `settings-workspaces` | `ui` | 工作区行从设置页管理：在侧边栏移除过的镜像显示 **Removed here** 圆点，并以 **Restore mirror** 作为第一个菜单项；**Sync to this machine** 把它这一趟的报告留在按钮下方；就地输入的重命名到达 host 注册表；**Delete**（含就地确认）移除注册，而侧边栏那次删除是本地决定。状态经 `host/workspaces` 断言，点击经面板 |
| `model-catalog` | `host` | 镜像会话的模型菜单是**远端**主机的目录，而一次选择被记下却不创建远端会话 |
| `model-selection-refused` | `host` | 远端**拒绝**一个它服务不了的模型：`host/session/model` 以 `agent/error` / `remoteCode: session/model-unavailable` 抛错、客户端要渲染的 `uiKey` 是 `error.modelSelectionFailed`，而拒绝之后远端日志里**没有** `model/selection`、`promptCount` 仍是 0——被拒绝的选择不被记下。这是驱动层 `expectError` 的第一个用例 |
| `forward-publish` | `host` | 远端 loopback 上的 dev server 被发布到本机：页面带着完整路径到达、WebSocket upgrade 完成**并且**帧到达、重复发布复用同一个本地端口（`sameAsPrevious`）而不是开第二条隧道。三条分开断言是因为它们分开失败：深路径说明请求没被改写；**帧**而不仅是 `101` 说明 socket 在握手之后没被终止或改写（那是 HMR 客户端体验到的「页面加载了但永远不更新」）；幂等说明一次落了两次的点击不会留下第二个 `ssh` 子进程。这是唯一一个负载造不了假的场景，所以它驱动真实的 `ssh -L`；远端那侧是一个单 socket 的 Python fixture（`remote.serve-fixture`），因为两个服务器绑一个端口不可能，而转发的要义正是它承载 dev server 所说的一切协议 |
| `host-card-details` | `ui` | 展开主机卡片后读到用户看得见的那几行：**本地隧道**、**模型来源**、**自动部署**，`aria-expanded` 为真，转发端口区为空，且 `state` 报 `fileRouting` 与 `workingDirectoryRouting` 都是 `active` |
| `host-disconnect` | `ui` | 点 **断开**：`state` 报 `connected: false` / `forwardCount: 0`；再点 **连接**：回到 `connected`，远端 agent 仍活着 |
| `harness-smoke` | `ui` | 这一轮新增的 verb 在真主机上答得出来：`state.view`、`ui.count`、`ui.attr` 各自给出卡片与对话框需要的观测 |
| `workspace-dialog-nohost` | `ui` | `requires.noHost`：没有已连接主机时侧栏 `+` 仍打开创建对话框，目的地列表以 **Connect a remote host…** 收尾，取消后对话框数为零 |
| `host-restart-recovery` | `host` | 远端 `dsh web` 在一个已连接主机底下被杀掉并重启；插件重新发现新端口并回到 `connected`。**它跑在自己的一次性远端 home 上**（`remoteDshHome` 指到 `/tmp`，`agent: false` 让第一次 `host.wait-connected` 去部署）：每台可达测试主机上的生产 `~/.dsh` 都由一个桌面客户端管着，它在故障杀掉 agent 之后立刻按自己的 bundle 重连，故障场景在那上面测不了重启 |
| `host-restart-graceful` | `host` | 同一个恢复走**优雅停机**这条路：`SIGTERM` 让 agent 写下 `port: null` / `stoppedAt` 的退出注记，插件把它读成 `agent/stopped` 并**重启**远端，而不是当成没装过而重装。`agentVersionUnchanged` 与 `pidChanged` 一起断言：进程换了、构建没换。同样跑在自己的一次性 home 上 |
| `session-lazy` | `host` | 对一个镜像工作区打开空白会话只在本地创建会话、远端什么都不建，而镜像查询已经把它归属到它的主机——这正是「第一条消息还不存在时 dev server 链接就能转发」的原因 |
| `terminal-remote` | `ui` | 在镜像会话里打开的终端是**远端**主机上的 shell：面板标题是 `Remote ·`，提示符停在远端工作区路径上 |
| `session-archive` | `ui` | 对一个**已展开工作区里、轮次已结束的**镜像会话按 `Ctrl+Alt+A`，把它从**远端**列表移到归档集合，也就是 [sessions.md](../internals/sessions.md#8-归档重命名与-fork) §8 那条「本地到远端」的归档承诺。行按 `row: "created"`（`data-row-key`）定位，展开按 `aria-expanded="false"` 命中本场景自己的路径——两处都曾是「随便第一行」，在会话多于一个的工作区里会归档别人的会话 |
| `session-archive-refused` | `ui` | 断连时按 `Ctrl+Alt+A`：那句「远端会话没能归档」到达页面（`ui.text` + `includePortals`，因为它是一条 portal 里的 toast），而那一行**没有变**（`ui.count` 的 `stableFor`）；`host.connect` 之后同一个动作成功，`session.list` 里那一条消失。失败那一半用**真实断连**造，不用注入一条会失败的路由——理由见[尚未找到自动化路径的其它行为](#尚未找到自动化路径的其它行为)。它也钉住了「拒绝之后 `session.list` 仍列着它」，即那次失败**没有**打到远端 |
| `session-id-copy` | `ui` | 镜像会话的行菜单在 DSH 自己的 **Copy Session ID** 旁提供 **Copy remote Session ID**，两个不是同一个 id：新项把 host 的 `session.create` id 放进剪贴板，原生项放本地镜像的。`mirrorRemote: false` 让其它每一行都不进侧边栏，而一次提示才让这个会话有行——日志里没有轮的会话不列，所以这个场景声明 `requires.model` |
| `session-fork` | `ui` | `Ctrl+Shift+F`（web 绑定；桌面载体是 `Ctrl+Alt+F`）从侧边栏 fork 打开着的镜像会话，**远端**目录恰好新增一个种子来自源前缀的子会话，侧边栏显示它那一行。跑在 `/tmp/waypoint-acceptance` 一次性 home 上，因为 fork 路由只存在于本构建的 agent 里；本地的切分、边界翻译与两个拒绝码由 `remote-refusals.test.ts` / `agent.test.ts` 的单元测试钉住，真实主机那一半由 `test-e2e/session-fork.e2e.ts` 钉住 |
| `attachment-roundtrip` | `ui` | 拖到镜像会话输入框上的文件以文件分片出现在远端日志里——字节过了隧道，而远端引用的收据是它自己的 |
| `model-menu` | `ui` | 镜像会话输入框里的模型菜单把**远端**主机的模型作为可选行提供，选一个仍然不创建远端会话 |
| `host-menu` | `ui` | 卡片 `⋯` 菜单提供 **安装远端 Node.js** 与 **重装远端 Agent**；点 **删除主机** 一次只把条目改成「确认移除？」而主机仍在（两次点击才真的删），Escape 关掉菜单后主机还在 |
| `host-node-probe` | `ui` | 点 **安装远端 Node.js** 在一台已满足的主机上只探测：卡片写出「已满足要求」，agent pid 不变。这一条会撞上设置页的重挂载缺陷（见下），`ui.ensure` 与 `ui.text` 的 `reopen` 就是为它写的 |
| `host-restart-nohup` | `ui` | 在 `nohup` 部署（本机宿主没有 `systemd --user` bus）上点 **重启远端 DSH**：卡片的错误行**不**出现，主机回到 `connected`，`agent.json` 的 pid **变了**而健康检查仍然 200——即那个按钮真的重启了这台主机，而不是像从前那样拒绝并让人去重装。它替换了 `host-restart-refusal`，后者记录的正是被修掉的那条行为 |
| `settings-agent-tools` | `ui` | 关掉一个工具分组后 `state` 报该组为 `false`、面板文案变「已关闭」；再打开复原。开关本身不可按（`input[role=switch]` 被 1×1 透明覆盖），所以用 `ui.press` + Space |
| `settings-model-source-arm` | `ui` | 点「本地代理」只**武装**确认条、不重启远端；取消后 `state.modelSource` 不变。确认按钮永不点：应用它会重写远端环境 |
| `settings-remove-host-refused` | `ui` | 菜单删除经两次点击后主机从 `state` 消失、面板进空态。它在自己的运行里是最后一步，因为它移除了那个一次性 profile 的主机 |
| `workspace-create-dialog` | `ui` | 侧栏 **+** 打开插件的创建对话框，填名字、选远端设备、填远端路径、点创建，侧栏出现 `<主机> · <标题>` 行且远端注册存在——这是迁移表里「通过真实对话框创建」那一行 |
| `session-row-rename` | `ui` | 行菜单 **重命名** → 对话框 → 确认，然后断言 `session.snapshot.title` 等于新标题——那个事件只存在于**远端**日志，所以它证明重命名被转发而不是本地写 |
| `session-unarchive` | `ui` | `Ctrl+Alt+A` 归档后远端列表把它移进归档集合，再从行菜单取消归档把它移回来。每一步都用 `session.list` 的 `until` 等写入落地。**轮次必须已结束**（等 `turn/end`，不只是 `user/message`）：一个正在运行的会话按归档不会归档，主机会留着它 |
| `session-stop` | `ui` | 发一条长任务 → 点 **停止** → 远端日志出现 `turn/end`、`promptCount` 为 1、错误元素数为 0——即输入框回到空闲而不是卡在 running |
| `session-multiturn` | `ui` | 连发两条提示，`session.snapshot.promptCount` 恰好 2：既不是 0（没发出去）也不是 3/4（乐观回声重复） |
| `session-goal-counts` | `ui` | `/goal` 之后，转写里的 goal 续轮数**不少于**最后一次 `goal/change` 声称的轮次数（`goalRoundsShort: false`），且确实收到了轮次（`goalRounds >= 1`）。断言的是这个**方向**，不是某一轮的具体数字——那由模型决定。`goalRoundsStarted` 取自最后一次 `goal/change`，创建时为 0，所以不能拿它跟累计轮次比 |
| `session-goal-rounds` | `ui` | 「goal 的自动轮次能到达镜像转写」：日志里有 `goal/change`、有 goal 源的消息、且没有声称超出转写，于是折叠器不会冻结 |
| `session-model-first-turn` | `ui` | 菜单选一个模型、再发一条提示后，日志里有非空的 `model/selection` 且 `promptCount` 增加——菜单选择真的随轮次走了，而不只是一条本地偏好 |
| `files-panel-remote` | `ui` | `remote.write` 在远端写一个带唯一标记的文件，右侧边栏的 **Workspace files** 列出它、打开后读到那个标记——面板读的是远端磁盘，不是本地空锚点 |
| `terminal-input` | `ui` | 在远端终端里用 `ui.keyboard` 逐字键入 `echo WP-$((6*7))` 并回车，面板出现 `WP-42`。`terminal-remote` 只证明提示符在远端，这一条证明**按键到达了远端 PTY**——xterm 只转发真实按键，`fill` 永远到不了 |
| `link-forward-click` | `ui` | 转写里那个远端 loopback 地址被渲染成 `target="_blank"` 的锚点、`href` 精确等于远端地址；同一端口经 `host/ports/publish` 发布后在本机服务 fixture 的内容与深路径。**点击那一半仍未证明**，见下：这一条的标题写明了它只管隧道那一半 |
| `blank-promotion` | `ui` | 侧栏 **New session** 建的空白会话是**本地**的：它扛过一次远端重启，并在第一条提示时被提升成镜像会话。`mirrorRemote: false` 让其余每一行都不进侧栏，`requires.model` 付那次真实调用 |
| `desktop-carriers` | `desktop` | 桌面外壳把一个外部地址交给系统浏览器，而浏览器载体在那里是 `window.open`——两个宿主的载体面不同，且差异是**单向**的（桌面缺的东西在 Web 上测不出来） |
| `draft-isolation` | `ui` | 一条没发出去的草稿属于**一个**会话：切走时它被隐藏，切回来时它还在。`requires.model` 因为要先把会话做出来 |
| `new-session-global` | `ui` | 侧栏**全局** New session 落到镜像工作区上，并且保持远端惰性——远端什么都不建 |
| `new-session-twice` | `ui` | 在工作区行上连点两次「新建会话」后，主机上仍然什么都没有。这一条的可见面就是**惰性本身**，所以它不需要模型 |
| `permission-preset` | `ui` | 在镜像会话里换权限预设，变更到达**执行它的那台主机**，而不是只改本地设置 |
| `session-slash-menu` | `ui` | 镜像会话里的 `/` 菜单是**主机的**目录，不是这台机器的 |
## 故障

`host-restart-recovery` 是第一个故意改动主机的场景，并且它明说了这一点：`requires.fault` 让 `run.identity-stable` 报 `skipped` 而不是失败，因为 agent 的 pid **本来就该**变。

重启会保留它继承的环境（`/proc/<pid>/environ`，含模型 key）并把它重放进新进程。一次丢掉了它的重启会让远端答不出提示，之后每个场景都会因为一个那个故障从未造成的原因失败。

这个场景最初撞出三件事，而**它们现在都在代码里**，因为三件都属于产品行为而不是验收方法——把一个产品缺陷写成验收页上的特例，代价是下一次没人知道那张页才算数：

- **重连预算以时间计，不以次数计。** `reconnectWindowMs`（默认 120 000 ms）量的是**一段故障**从第一次失败起持续多久；原先那个次数上限（`provisionRetryLimit`）已连同它一起删掉。规则连同它的理由在 `packages/local-plugin/src/reconnect-policy.ts`，用例在 `reconnect-policy.test.ts`。旧规则是 3 次尝试加 1 s / 2 s / 4 s 退避（约七秒），比一次冷启动 `dsh web` 还短，所以从重启里回来的主机会在它等的那个进程绑上端口之前就放弃。
- **「已安装但没在跑」是单独的事实。** `discoverAgent` 现在分开抛 `agent/unavailable`（没装）、`agent/stopped`（装了，但没在听）和 `agent/state-unreadable`（撕裂读）；连接路径按**事实**分支，只有「没装」才走重装，`agent/stopped` 走重启。这条修的是 `SIGTERM` 之后一次完整 `npm install` 的误触发——那个本场景当初靠刻意 `SIGKILL` 绕开的 bug。`agent/stopped` 的判据里有一条是**主机自己**确认 pid 还活着（`isAgentReachable` in `packages/protocol/src/discovery.ts`）：被信号杀死的进程来不及写 `stoppedAt`，`agent.json` 会一直声称有个监听者，只看文档形状的判断会把它当成活的，于是把整个重连预算花在一个没人听的端口上。
- **窗口用尽不等于放弃。** 预算用完时主机进 `waiting`（不是 `error`），并挂一个低频探测（`maxReconnectDelayMs`，默认 30 s）只问 discovery 一次；主机回来就自动接上。同时**第二个 `dsh web` 起不来了**：`packages/remote-agent/src/state.ts` 的 `describeLiveSquatter` 在启动时发现同一 `DSH_HOME` 上已有活着的 `dsh`/`node` 就以具名原因拒绝启动。

这一节现在只剩验收层自己的规则：

- **故障场景必须声明 `requires.fault`**，否则收尾的 `run.identity-stable` 会把它自己的重启判成失败。
- **「故障」有两种，一种不需要 `requires.fault`。** 重启/停掉远端进程会改变 agent 的 pid，所以 `host-restart-*` 报 `skipped`；而 `host.disconnect` / `host.connect` 只动**本机那次运行自己的隧道**，远端进程与它的状态文件不变，`run.identity-stable` 于是仍然有效。把两者混为一谈会让人给断连场景也挂上 `requires.fault`，等于关掉了它在失败时最该有的那条检查。
- **它需要一台没有别的东西在管的主机。** 另一个开着 `autoProvision` 的客户端会跟故障抢同一台主机，把 agent 重装成它自己的构建——那是 `certify` 的 `agentVersion` 门禁要拦的，不是这个场景能等的。写这个 verb 的时候它真发生过，所以 `fault.restart-remote` 重启后会数一次本 home 上的进程。那个计数现在是**观察者**而不是机制：agent 自己启动时会拒绝当第二个（`describeLiveSquatter`），等待因此从十二秒缩到三秒。
- **所以两个重启场景用自己的一次性远端 home**（`remoteDshHome` 指到 `/tmp`，`agent: false` 让第一次 `host.wait-connected` 去部署）。每台可达测试主机上的生产 `~/.dsh` 都由一个桌面客户端管着，它在故障杀掉 agent 之后立刻按自己的 bundle 重连——故障场景在那上面测不了重启。**给故障场景挑一台专用主机，或者像这两个场景这样自带 home；不要靠生产 home。**

## 转发

`forward-publish` 是唯一一个负载造不了假的场景，所以它端到端驱动真实的 `ssh -L`。三条性质分开断言，因为它们分开失败：

- **页面到达这里**，从 `http://127.0.0.1:<localPort>` 且深路径完整——这台机器上没别的东西应答那个端口；
- **WebSocket upgrade 完成且帧到达**——单一个 `101` 只证明握手过了，帧才证明 socket 之后没被终止或改写，而那是 HMR 客户端体验到的「页面加载了但永远不更新」；
- **重复发布是幂等的**——同一个本地端口回来，于是一次落了两次的点击不会漏掉一个 `ssh` 子进程。

这三条各自的产品保障都在代码里，所以它们不是在测一个没有被设计的行为：端口选择优先用远端同号、撞号才换临时端口（`planLocalPort` in `packages/local-plugin/src/ssh/forward.ts`），撞号重试与规划重试都封顶在 `MAX_PORT_ATTEMPTS = 3` 且只对「本地端口被别人抢了」重试（`#publishPortOnce` in `packages/local-plugin/src/service.ts`）；幂等有两道——已 `listening` 且子进程还在就直接返回，并发发布再套一层 `singleFlight`（`publishPort` in 同一文件）；WebSocket 那一半没有产品代码可加，转发是裸 TCP，`ssh -L` 不解析 HTTP，帧能否到达完全由隧道决定。

远端一侧是一个单 socket 的 Python fixture（`remote.serve-fixture`），因为两个服务器绑一个端口不可能，而转发的要义正是它承载 dev server 所说的一切协议。它需要 `python3`——这个场景声明了，终端那个场景没有声明——并且场景结束前它被停掉，好让下一次运行不继承一个被占的端口。

三件是 `ui` 驱动吃了亏才学会的，记在这里，因为每一件当时都表现为「控件不存在」而不是一个 UI 细节。**这三条是驱动契约，不是产品缺陷**——产品不知道测试怎么点它，所以它们住在 `scripts/acceptance/ui-verbs.mjs` 和这一页，只有这两个地方：

- **侧边栏控件是悬停才出现的。** 一行的动作按钮只在悬停那一行时存在，所以一个不带 `ui.hover` 的点击什么也找不到。
- **用无障碍名，不是文本。** 这些按钮带 `aria-label` 而几乎没有文本，所以 `hasText` 过滤器匹配不到任何东西；管用的是 `getByRole(role, { name })`。
- **遮罩会叠。** 一张欢迎卡片压在一个预览提示上，关掉一个另一个还在盖着页面。所以 `ui.dismiss-overlays` 循环到某一趟什么都没关为止。

每次运行都以**场景不写**的检查收尾。它们不属于任何一个场景，所以连 `agent` 驱动的运行也会跑前两项（它们不需要主机）：

- **`package.clean-archive`** —— 打好的插件里没有嵌套的 `node_modules/`，也不夹带一个 terminal-controller fork。这是被删掉的 `install.spec.ts` 钉住的打包性质，搬到了每次运行本来就在测量的地方：制品。
- **`package.fresh-archive`** —— 那个 tarball 比本 checkout 新。驱动装的是 `packages/local-plugin` 里最新的 tarball，所以跳过 `pnpm build` 的运行测的是一个更旧的插件；不检查这一条，一个已删掉的功能还能「通过」。
- **`run.identity-stable`** —— 远端 agent 还是这次运行测量的那个构建。一次连接可能重装一个版本不同的 agent，而桌面应用每次连接都推自己的 bundle，所以 pid 变了意味着下一次运行会测到别的东西。声明了 `requires.fault` 的场景把它报成 `skipped`：pid 本来就该变。
- **`run.process-hygiene`** —— 这次运行没在**它自己的** `DSH_HOME` 上多留一个 `dsh web`。声明了 `remoteDshHome` 的场景按那个 home 计数（首次部署从一个进程变成两个是该有的，不是泄漏）；没声明的仍按主机总数前后比较。这条现在是**兜底**，不是唯一防线：agent 自己启动时会读 `agent.json` 里的 pid，存活且仍是 `node`/`dsh` 就以具名错误拒绝启动（`describeLiveSquatter` in `packages/remote-agent/src/state.ts`）。所以走到这一步还能在同一 home 上数出第二个，说明它是在那道闸看见之前起的——或者闸被绕过了。

场景的远端工作区都在 `/tmp` 下，`workspace.create` 先按路径查已有注册、命中就复用，所以反复运行不会堆注册条目。**没有一个权威的路径清单可以抄**：每个场景自己声明它的路径，所以问「用的是哪个路径」时，`grep -rh '"/tmp/' scripts/acceptance/scenarios/` 才是答案，而这一页列一份名单只会再次过时。会话不被删除：运行报告它们的 id，而不是删掉自己没创建的数据。

## 写一个场景

场景是数据，不是脚本，所以同一个文件可以换个主机重放而不改一行。`env-certify` 一个文件讲完整个想法：

```json
{
  "id": "env-certify",
  "title": "A real SSH host is certifiable for acceptance runs",
  "requires": { "dshVersion": "0.2.2-rc.5", "agent": true },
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
    { "verb": "agent.health", "expect": { "httpStatus": 200, "ok": true, "protocolVersion": 1 } }
  ]
}
```

- `requires` 是认证输入，也是全部词汇：`dshVersion`、`agent`、`singleProcess`、`driver`、`model`、`fault`、`noHost`、`agentVersion`，以及 `pluginConfig`（场景需要的插件设置，由驱动施加到一次性 profile 上）。没声明的要求不会被检查——这就是为什么一个要花一次模型调用的场景必须写 `model: true`，才能在没有 `--allow-model` 时被拒。`agentVersion` 通常**不写**：`run.mjs` 从最新打出的 agent 填它，理由见[认证检查什么](#认证检查什么)最后一条。`python3` 曾经也在这里，现在不再是：harness 缺了它什么都做不了，所以它是每个运行的条件而不是某个场景的条件。
- `requires.noHost` 让驱动**不注册**那台 SSH 主机，于是只有「加主机之前」才存在的状态可达：空的发现列表、创建对话框结尾的 **Connect a remote host…**、一个没有任何镜像记录的一次性 home。它是 `requires` 而不是一步，因为驱动要一次性决定，而不是让场景去撤销一次自己没要求的 `host/add`。声明它的场景里 `hostApi.hostId` 是空串而不是抛错，于是需要主机的 verb 以自己的措辞失败，而不是报在驱动上。
- `requires.pluginConfig.remoteDshHome` 换掉这次运行跟**哪个** agent 说话：`/tmp` 下的一个绝对路径会让插件在那边部署并使用一次性 home，而不是操作者的 `~/.dsh`，认证与每个 `agent.state` 步都读那个 home。当场景需要一个主机上并没有在跑的构建时用它——否则对象就是操作者自己的 agent，而一个往它里面装的场景没法跑两次而不被察觉。那个 home 必须在运行**之前**存在且是当前的（认证发生在驱动启动之前）；场景里的 `autoProvision` 只是不让连接时的对账变成一次安装。
- `steps` 就是运行：`verb`、可选 `args`、可选 `expect`。
- `expectError`（在一步上）声明**这一步必须失败**。`{ code: "…" }` 比较错误自己的码，`{ message: "…" }` 是消息子串，`{}` 只要求「抛了」。四个方向都断言：对得上 → 通过；对不上 → 失败；**该抛而没抛 → 失败**；同一段里再写 `expect` → 场景校验直接拒绝（抛出的步骤没有观测可比）。用它来表达一次**被拒绝**的操作——例如 `session.model` 指一个远端路由不了的 `provider/model`。不要用它来表达环境故障：那是 `requires` 或 `environment-invalid` 的事。
- `expect` 的键命名一个**观测**并比较它。支持四种比较形式：字面量（或标记）表示相等，`{ min: n }` 表示下界，`{ matches: "…" }` 表示正则，`{ includes: [...] }` 表示包含。有五个标记——`$manifest`、`$build`、`$buildBase`、`$dshTarget`、`$target`——它们在更长的字符串里也会展开，这正是 `^$buildBase` 有用的原因。更丰富的 DSL 被否决了：一个能表达任意逻辑的场景格式是没人读的格式。把 `includes` 放在 `expect` 顶层的旧形式已退役，并会明确失败。
  **没有嵌套对象**：`{ "host": { "connected": true } }` 会以 `unsupported expectation` 失败。需要子字段时让 verb 把它拍平成一个观测（`state.view` 就是为此把主机行摊成 `connected`、`forwardCount`、`modelSource` 等平铺键），而不是让场景去表达一次嵌套比较。
- `expectError` 把一步的**抛错**当成被测行为，用同一套比较形式去比较四个平铺观测：`code`（本侧分类，例如 plugin 的 `agent/error`）、`remoteCode`（远端放到线上的码，例如 `session/model-unavailable`）、`message`、`uiKey`（浏览器真正渲染的那个 key）。它与 `expect` 互斥——一步要么返回观测、要么抛错，两个都写会被记成场景失败而不是让其中一个悄悄失效。
  两条假通过被堵在这里：**声明了 `expectError` 却正常返回**的步骤记成失败（否则「它不再拒绝了」这个缺陷会以「什么都没比较」通过），而**没有 `expectError` 的步骤抛错**仍然和从前一样记成场景失败并中止。写在 `code` 上的是本侧分类，光有它分不出「主机拒绝了这个模型」与「传输断了」，所以断言拒绝要连同 `remoteCode` 一起写。
- `judged`（顶层）声明只有读者能决定的检查。它一直开着，直到一份判定文件回答它，这就是未判定的运行以 3 而非 0 退出的原因。**能写成精确断言就别用 `judged`**，理由见下一节。

verb 住在四个合并成一张表的注册表里：[`verbs.mjs`](../../scripts/acceptance/verbs.mjs)（环境、agent、`state`、工作区、会话、提示、附件）、`ui-verbs.mjs`（点击、计数、属性、键入、拖放、弹窗、截图）、`forward-verbs.mjs`（已发布端口的检查）与 `fault-verbs.mjs`（故意重启或杀掉远端）。两个注册表抢同一个 verb 名时 `verbs.test.mjs` 会失败。

### 断言「用户看得见」的那几个 verb

写 `ui` 场景时最常缺的不是点击而是**观测**，所以这几个是专门补上来的：

| verb | 回答什么 | 什么时候非它不可 |
|---|---|---|
| `state.view` | 插件自己的 `state` 文档，摊平成 `connected`、`phase`、`forwardCount`、`modelSource`、`agentToolsHosts`、`fileRouting` 等键 | 一次点击改变了某件事，而像素上读不出来（开关状态、阶段、路由是否被绕过） |
| `ui.count` | 按 role/selector 数可见元素 | 断言**缺失**：拒绝时不该出现的对话框（`count: 0`）、不该增长的列表。等「隐藏」会在同类第二个元素出现时假通过，等「什么都没发生」会立刻通过 |
| `ui.attr` | 一个元素的某个属性或文本 | 控件把状态放在 `aria-expanded` / `aria-pressed` / `title` 里，屏幕上只是一颗图钉 |
| `ui.popup` | 点击之后**打开了什么**：新窗口/页签的 URL 与正文 | 转发链接那一跳。先 `waitForEvent('popup')` 再点击，顺序反了就会丢一次已经发生的投递 |
| `ui.keyboard` | 逐字键入（可带回车） | 终端：xterm 只转发真实按键，`fill` 写进它的缓冲区而 PTY 永远收不到，症状读起来像「远端 shell 坏了」 |
| `remote.write` | 在主机上写一个 fixture 文件 | 断言远端文件面板真的在读**远端**磁盘，而不是本地锚点 |

一次运行把产物写进 `test-results/acceptance/<run>/`：`env.json`（认证过的事实）、`agent-state.json`、每一步一个 `stepN-<verb>.json`、`verdict.json` 与 `checks.json`，以及驱动暂存任何东西用的 `scratch.json`。`--out` 换目录；`--json` 把判定文档打到 stdout。

### 写一个场景时踩过的事情

这些都在真主机上量出来的，写在这里是因为每一次都先被读成了「控件不存在」。**它们是驱动契约，不是产品缺陷**——产品不知道测试怎么点它，所以它们只住在 `scripts/acceptance/ui-verbs.mjs` 和这一页：

- **侧边栏控件是悬停才出现的。** 一行的动作按钮只在悬停那一行时存在，所以一个不带 `ui.hover` 的点击什么也找不到。
- **遮罩会叠。** 一张欢迎卡片压在一个预览提示上，关掉一个另一个还在盖着页面。所以 `ui.dismiss-overlays` 循环到某一趟什么都没关为止。
- **创建对话框的输入框按 `id` 寻址，不按 class。** `dshwp-workspace-add-dialog-name` / `-path` 是 `id`，它们的 class 是共享的 `dshwp-workspace-add-dialog-control`。按 class 会打到错的节点。两个输入框都有 `<label for>` 给的 accessible name，所以 `role=textbox` 加名字更稳。
- **用无障碍名，不是文本——但有些行压根没有名字。** 侧边栏那些按钮带 `aria-label` 而几乎没有文本，所以 `hasText` 过滤器匹配不到任何东西，管用的是 `getByRole(role, { name })`。反过来的情况同样存在：对话框的目的地行、文件面板的文件行都是只带 `<span>` 文本的按钮，没有 `aria-label`、没有 `role=treeitem`，只能用 CSS（文件面板还得靠 `li[data-files-entry="file"][data-files-path="…"]`），场景里要说明这一点。一个没打标签的控件对 role+name 寻址是不可达的，这是 `## 这一层不做什么` 里的那条规则。
- **模型菜单是两层。** 输入框的模型按钮先给 `menuitem`（模型 / 推理等级），选「模型」之后才有 `menuitemradio` 行。`model-menu` 已经把这两步按顺序写下来了。
- **`session.snapshot.userMessageCount` 数的是 `user/message` 事件，不是提示。** DSH 每轮会注入三条 `<system-reminder>` 用户消息，于是一条提示答 4、两条答 6。要断言「两条提示」用 `promptCount`，它按 `data.source.kind` 过滤（`user` 是用户打的，`system` 是注入的提醒）。这个差是在真机上量到的：`promptCount: 1, userMessageCount: 4`。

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
| 终端是不是远端的 shell？ | 面板文本含远端路径，标题含 `Remote · ` | `ui.text` |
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

## 尚未找到自动化路径的其它行为

这一节列出**今天没有自动化覆盖**的行为，以及各自缺的是什么。判断标准很窄：不是「麻烦」，而是「这一轮已经把能试的路径都试过并失败」。

**一条原则**：含 UI 交互的验收场景必须能由 agent 自己跑到结束并判定。一条需要人在中途操作才能完成的检查**不写进套件**——把它做成一个停在 `awaiting-judgement` 的场景，只会让整套永远无法报绿，而那并不是覆盖。

### 镜像会话里「继续」让远端续上——人工验收，不写进代码

**用户看到的行为**：在一个镜像到远端的会话里，上一轮跑完后点输入框的**继续**（或发送一个空内容的提示），远端那一轮的模型**接着上次的话**继续输出，而不是开一个新轮次、也不是什么都没发生。

**为什么自动化不了**：服务层那一半已经钉住了——`mirror-continuation.test.ts` 断言空内容数组被转成 `continuation: true` 发往宿主机，删掉 `#sendContinuation` 那一行它会红。缺的是**看得见的那一半**：要证明远端真的续上了，得让远端的模型先跑到一个可续的状态，再观察它接着上次的上下文输出。这需要一个会说话、且能停在半途的模型，以及一次真实的轮次；场景驱动的 `/api` 层只能观察事件序列，而「续写的答案接得上」没有机器可读的判据——它是内容的连续性，不是状态字段。

试过并失败的路径：

| 尝试 | 结果 |
|---|---|
| 场景里发一条空 `content` 的提示，断言远端日志出现 `turn/start` | 能过，但 `turn/start` 只说明**有一轮开始了**，不说明它接的是上一轮。一个把续写当新轮次处理的实现同样能通过，所以这是假通过 |
| 断言 `promptCount` 递增 | 同上：计数只证明"收到了什么"，不证明"接上了" |
| 用一个空轮次当续写的对象 | 远端在没有东西可续时答 `session/agent-busy`——那是**拒绝**路径，已在服务层覆盖，证明不了成功路径 |

**人工验收怎么做**（直接操作应用，不跑任何脚本）：

1. 打开一个镜像会话，发一条会产生较长回答的提示，等它跑完。
2. 点输入框旁的**继续**。
3. 确认新输出**接着上一轮的思路**，而不是重新开始、也不是复述上一轮。
4. 确认远端会话的轮次计数只加一（同一轮被续上，而不是新开一轮）。

第 3 步是判据：前两步在一个把续写误当普通提示的实现里也会"看起来正常"。

### 对一条远端路径点「打开」不会在本机打开它——人工验收，不写进代码

**用户看到的行为**：在一个镜像会话里，对一条**远端**路径用「在文件管理器中显示 / 用默认应用打开」，本机**不打开任何东西**，而是看到一句点名宿主机的话（`"<path>" lives on <host>; open it there` 之类的形状）。

**为什么自动化不了**：适配层那一半已经钉住了——`mirrored-session-world.test.ts` 的四例断言宿主路径被拒、镜像锚点下的路径被拒、本地路径照旧、远端路径不给应用，删掉 `installMirroredPathOpening` 会让四例都红。缺的是**入口那一步**：这个动作的触发器在 DSH 客户端里，而场景驱动的 `ui` verb 只认识它自己那套 role/selector；它至今没有任何 verb 去点「打开路径」那种菜单项，也没有一个可观测的产物能证明"本机的某个应用被要求打开了一个文件"——那正是 `link-forward-click` 那条已经付过代价的形状（点一下，看本机有没有真的动作）。

试过并失败的路径：

| 尝试 | 结果 |
|---|---|
| 只断言 `host/session/path` 之类路由抛错 | 那证明的是服务层拒绝，与上面的单元测试同一个层，不是用户可见的那一半 |
| 点文件面板里那条路径的右键菜单项 | 需要先找到那个菜单项的稳定 selector；文件面板的行由 DSH 渲染，本仓库没有它的锚点，而按文本匹配会跟着八种 locale 走 |
| 断言本机没有新进程被拉起 | 这是"证明缺席"，`acceptance.md` 已把它列为假通过的写法；而且一个已经开着的编辑器会让它永远通过 |

**人工验收怎么做**（直接操作应用，不跑任何脚本）：

1. 打开一个镜像会话，在文件面板或转写里找到一条**远端**路径。
2. 对它点「在文件管理器中显示」或「用默认应用打开」。
3. 确认本机**没有**任何窗口/应用被拉起。
4. 确认页面上出现一句点名宿主机的话，而不是一个 `bad-request` 式的通用错误。
5. 反过来做一次：对一条**本机**路径用同一个动作，确认本机的那个应用**正常打开**——这一半证明适配器没有把所有路径一起拒掉。

第 5 步不能省：只验「远端被拒」的话，一个把功能整体关掉的实现同样能通过。

### 原生文件选择（桌面端）——人工验收，不写进代码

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

**人工验收怎么做**（直接操作应用，不跑任何脚本）。**这是人的待办，不是 agent 的**：下面每一步都由一个人在桌面窗口里点击，不由任何 agent 执行，也不需要跑任何脚本。agent 的职责到「写下这份清单并说明为什么自己做不到」为止；再往下它就会开始假装验证过了。

1. 在桌面应用里打开一个镜像到远端的会话。
2. 点输入框旁的 `+` → **文件 file** → 在系统对话框里选一个文本文件 → **打开**。
3. 确认输入框里出现的是一个 `@路径` 引用 chip，**不是**一个上传的文件卡片。
4. 发出这条消息，确认远端会话里收到的内容就是那个文件的正文。

第 3 步是关键：引用 chip 说明 preload 的桥答了话（桌面分支）；上传卡片说明它没答（浏览器分支）。

`AGENTS.md` 里有两句关于这件事的话仍然成立：agent 的桌面输入工具拒绝把 DSH host 窗口当目标（`HOST_INPUT_DENIED`），而 Windows 拒绝一个辅助进程对那个对话框调 `SetForegroundWindow`。

### 其它

以下每一项**不是人的待办**，是 agent 还没做成的事——缺的是环境或能力，不是缺一个人去点。写在这里是为了让「没覆盖」有名字，而不是把它们混进上面那份人的清单。

- **审批到达本地卡片并把决定送回远端。** 缺的是一个**产品层**的决定，不是场景。DSH 0.2.2-rc.5 把审批服务注册成 `approval`（`declare module '@deepseek-ai/cordis' { interface Context { approval: ApprovalService } }`），而本仓库曾有九处代码查 `userApproval`；`ctx.get` 对没注册的名字答 `undefined`，于是 `#canSetApprovalPolicy()` 永远答 false、agent 从不广告 `session.approval`、`installMirroredApprovalPolicy` **静默返回空 disposer**。**已经改完**：服务名统一为 `approval`，两个方向都有断言（`patch-contract-coverage.test.ts` 的「a service name this repository has to guess right」、`agent.test.ts` 的同类用例），各自验过在旧名字下会红。peer 区间不需要动——`0.2.2-rc.2` 与 `0.2.2-rc.5` 两端都只注册 `approval`，所以整个支持范围原本都够不到，这不是一次基线迁移。剩下要做的只是**在真机上跑一遍**，那需要一台配好凭据、能让模型真的调一个写工具的主机。

- **提问到达本地卡片。** 这一条试了八种假设，全部实测推翻：`mirrorRemote: false`（设成 `true` 结果相同）、能力守卫（`question.follow` 在 agent 广告的能力清单里）、路由路径（`/questions/events` 确实在已部署的包里）、agent 版本（换成 `1.5.1` 后结果相同）、本地流未连（`#syncHost` 是唯一调用者，`syncHostNow` 在镜像关闭时直接抛错——但镜像打开后卡片仍不出现）。**当前状态是可复现的观测，不是结论**：`ask_user_question` 被调用（`tool/call` 有 1 条），`tool/result` 永远是 0，页面无卡片，主机日志无 warning。

- **重启后原生空白在第一次提示时被提拔。** 链路已经全部打通（`blank-promotion` 场景，见场景表）。它在本机仍报 `environment-invalid`，但原因**不再是插件缺陷，也不再是门禁**：当初让它在**每台**主机上都失败的那个缺陷——`#createBlankSession` 在 `#defaultSelection()` 为空时硬编码回退到 `deepseek-official`——已由 `22101a1` 修掉（本机默认 → 主机目录 `default` → `UNSTATED_SELECTION` 三档，最后一档让远端跑自己的路由），**同一次提交把 `needsProvider` 这道门也一起删了**：那道门存在的唯一理由是抓这个回退，回退没了它就没有可认证的对象。所以这一条现在的状态是「等一台能真的答一轮的主机」，与第一条（审批）同类；它不再声明任何 provider 门禁。

- **旧 agent 上的拒绝**（重命名缺 `session.rename`、断连拒绝、已命名草稿不物化）。harness 断言 agent 版本匹配当前构建（`agentVersion.matches ^$buildBase`）并按 `autoProvision` 装上当前构建的 agent，所以跑不出缺能力的 agent；`autoProvision: false` 的主机只能读、不能改。缺的不是一个场景文件，而是一台专用的、能被改回旧版本的主机。

- **一次被远端拒绝的模型选择**——已覆盖，见 `model-selection-refused`。正向的一半（远端确实收下了选择，`session.snapshot` 的 `selectionSeq` 增长且 `promptCount` 仍为 0）由 `session-model-first-turn` 与 `model-catalog` 覆盖；反过来的那一半——客户端**真的收到一个它渲染得出的拒绝**——曾经没有路径，而现在由驱动层的 `expectError` 补上。留在这里的是那段历史里仍然成立的部分，以及**没有**被这条能力解决的那一截：

  | 尝试 | 结果 |
  |---|---|
  | `ui.text` / `ui.attr` 读选择器的瞬时提示 | 读不到。DSH 的 `Toast` 渲染在 composer 卡片的 portal 里，`ui.*` 的 role/selector 只解析主文档；portal 是兄弟节点，按选择器找它就是找不到。**读法已补**：`ui.text` 现在接受 `includePortals: true`，把非 `<body>` 的顶层根**排在 `limit` 之前**读——只把它追加到 body 文本后面是不够的，composer 页面的 body 在任何可见文案之前就有几千字节脚本，一个 `limit` 会把追加的那段整个截掉，而读到的人只会说「屏幕上没有这句话」 |
  | 断言 `host/session/model` 抛错 | **已解决。** `run.mjs` 原来把抛出的步骤一律记为场景失败，所以「预期内的拒绝」没有写法；现在步骤可以声明 `expectError: { code?, message? }`，抛错即通过、抛错内容不符仍失败、**该抛而没有抛也算失败**。`session.model` 接受任意 `provider/model`，所以一条不存在的模型就足以触发远端拒绝，不需要注入故障 |
  | 让远端目录广告一个它装不了的模型 | 需要一台能改 provider 表的主机，且目录的 `models` 由远端 agent 自己报；场景声明 `autoProvision: false` 时改不了它，声明 `true` 会让远端 `dsh web` 重启一次 |
  | 断开主机再点选择 | 断连时拒绝发生在 `#requireConnectedHost`，路径与"远端拒绝"不同，证明不了后者 |

  结论：**服务层那一半已覆盖，UI 那一半判定为不可闭合。** `session.model` 指一个远端路由不了的 `provider/model`、步骤声明 `expectError: { code: … }`，这一半由 `model-selection-refused` 覆盖（见覆盖归属表）。剩下的是「拒绝之后用户在**选择器**里看到那句话」，而它需要一件互相矛盾的事，见下。

**判定为不可闭合，两条互斥的路都试过。** 一条合法场景要让选择器里**列出**那一行、又让远端在选中时**拒绝**它：列出要求该 `provider/model` 出现在主机 `llm.listProviders()` 里，而 `session/model-unavailable` 只在它**不在**那份列表里时才产生。

  2026-12-13 在 `native3` 上试过绕过这个互斥性的第二条路——**断开主机后点选择器**，让拒绝来自连接层（`#requireConnectedHost` 抛 `host/not-connected`，带 `ui: error.hostNotConnected`，而 selector 的 `catch` 会把它渲染成 toast）。前半段成立：菜单打开了、子菜单也打开了。**但断连时远端目录是空的**，客户端于是渲染自己的空态「暂无可用模型」，根本没有可点的行。**断连把可选项一起拿走了，而不是留下一个会被拒的选项**——所以这一轮没有留下场景文件，`session-model-refused-ui` 已删除。

  现在的覆盖分两层，两层都记在这里是为了下次不必重试：**服务层**——远端拒绝一个它服务不了的模型、拒绝不被记下——由 `model-selection-refused` 覆盖；**文案层**——被拒的选择在用户的语言里说出来、触发器不动——由 `packages/local-plugin/test/client/model-catalog-merge.test.ts` 的 `reports a refused pick in the user’s language and leaves the trigger alone` 覆盖。剩下的只有「那句话出现在**选择器**里」，而要造出它只能让主机报一个它随后拒绝的模型，那是篡改主机。

   `ui.text` 的 `includePortals` 仍然保留并已在机制层验证过（见上表第一行），因为它解决的是「portal 里的句子读不到」这个真实缺陷。它**现在有了合法场景**：`session-archive-refused` 读的那句「远端会话没能归档」就是一个 portal 里的 toast，所以这个选项不再只是留着备用。机制层那一条是 [`ui-verbs.test.mjs`](../../scripts/acceptance/ui-verbs.test.mjs)：它用一个**真实 Chrome**页面（`findChromium()` 起的那一个，不是 DOM 替身）把三件事钉住——portal 里的句子在不开选项时**读不到**、开了之后**读得到且排在 `limit` 之前**（把实现改回「追加到 body 之后」，这条会红）、以及 portal 不会漏进一次没要求它的读。本机没有 Chrome/Edge 时它以**可见的 skip** 说明原因，而不是假装通过——`launch()` 的两个失败分支各有一条用例覆盖，因为一个从没被执行过的 skip 与一个假的通过没有区别。

- **归档失败时那一行留在列表里**——**已覆盖，由 `session-archive-refused` 证明**，而且用的是一次真实故障。

  这条原先被记成「判定为不可达」，理由是「远端 `archive` 返回错误而连接仍然活着」这一半走不到：`RemoteAgentClient.archiveSession(sessionId, stopActivity = true)` 的 `stopActivity` 默认为真，远端路由把它读成「停掉活动再归档」，于是 `WorkspaceActiveSessionError` 永远不会出现。那个论证只对了一半——它证明的是**那一种**失败不可达，而不是归档不会失败。真正会失败的是连接：`archiveRemoteFor` 经 `#withClient` → `#requireClient`，主机不在就是 `host/not-connected`，而用户会遇到的正是这一种。

  所以场景断的是**连接**，不是路由：`host.disconnect`（`fault-verbs.mjs`）把主机放下，按 `Ctrl+Alt+A`，断言 toast 里那句话（`ui.text` + `includePortals`，因为 DSH 把 toast 渲染在 `body` 之外的 portal 里）与那一行**都没有变**（`ui.count` 的 `stableFor`），`host.connect` 之后同一个动作成功、`session.list` 里那一条消失。前后两半缺一不可：只有拒绝那半，证明不了被拒的是连接而不是这个动作本身；只有成功那半，`session-archive` 已经覆盖了。

  **`fault.fail-route` 仍然不做，而它现在连「替代品」都不需要了。** 它要在远端 agent 里开一个「某条路由必定失败」的开关，读法只有两种：加一条谁都不用的诊断路由（协议面永久多一个名字与一份校验），或让它读一个只有测试会写、生产二进制里为测试存在的文件。两者都是为测试改产品，而且换来的是一条关于产品**产生不出来**的状态的断言。断连不同：它是真实可达性故障，产品侧不需要为它多一条路，而它触发的拒绝链条是产品自己写的——拦截器把 `not-connected` 与 `unsupported` 分开（`ArchiveSupport`），镜像服务排一条 `remoteArchiveFailed` 通知，客户端在 `host/session/open/claim` 心跳上把它渲染成 toast。

  这条路顺带修出两个真实缺陷，两个都读作「什么都没发生」：断连时 `canArchiveRemote()` 读的是被断连清空的 `hostInfo`，于是归档被拒成 `error.remoteArchiveUnsupported`（「请更新远端 agent」）且**不排通知**；取消归档更糟——同一个 `false` 被当成「agent 不支持」，于是**只取消本地归档**，远端仍归档着、仍拒绝每一步模型调用，正是 `sessions.md` §8 明令禁止的「恢复了但已经死掉」。现在两者都按 `host/not-connected` 处理：归档照常转发并带着「请检查远端连接后重试」拒绝，取消归档**失败关闭**、什么都不写。`session-archive-remote-first` 的三条用例钉住这三件事，每一条都验过在旧行为下变红。

  `ui.count` 的 `stableFor`（窗口内反复测量，任何变化即失败）是这一条能成立的前提：读得再准，也需要一个真实事件可以等，而这里的真实事件就是「归档被拒了」。**写下这些是为了下一个人不再把同一套论证重跑一遍，也不再去做那条注入。**

## 覆盖归属

假主机的替身证明不了这个插件：它只能证明插件被一个替身满足了，而 `scripts/e2e-review/` 早就找到过两个所有假件都放过的缺陷。这张表列出这些行为，以及**今天**由谁覆盖——不是计划中的。

| 行为 | 覆盖率 | 在哪 |
|---|---|---|
| 镜像工作区行带着插件的面板渲染出来 | 已覆盖 | `settings-page` |
| 移除镜像工作区保留远端工作区 | 已覆盖 | `workspace-remove` |
| 工作区行能解释、同步、恢复、重命名并移除注册 | 已覆盖 | `settings-workspaces` |
| 插件接受的提示到达远端日志 | 已覆盖 | `session-prompt` |
| 远端 DSH 能重启且主机恢复 | 已覆盖 | `host-restart-recovery` |
| 空白会话是惰性的：第一条提示之前没有远端会话 | 已覆盖 | `session-lazy` |
| 镜像会话的模型菜单是远端主机的目录 | 已覆盖 | `model-catalog`、`model-menu` |
| 远端拒绝一个它服务不了的模型，拒绝被记下而不是被吞掉 | 已覆盖（拒绝那半边） | `model-selection-refused`：码与 `uiKey` 都对，且日志里没有 `model/selection`。**「触发器停在原来那个模型上」没有**——见「尚未找到自动化路径的其它行为」 |
| 远端终端开在远端主机上 | 已覆盖 | `terminal-remote` |
| 归档镜像会话会归档远端那个 | 已覆盖 | `session-archive` |
| 归档失败时那一行留在列表里，并说出原因 | 已覆盖 | `session-archive-refused`：断连 → 快捷键 → portal 里那句话 + 行数在 3 s 窗口内不变；重连后同一个动作成功。**不是**注入一条失败路由，见上文 |
| 断连时的取消归档失败关闭 | 已覆盖（服务层） | `session-archive-remote-first` 的 `keeps a disconnected host’s Session archived`；UI 那一半没有单独场景，因为它是同一条快捷键的反向动作 |
| 输入框里附上的文件到达远端会话 | **已覆盖，`native3` 上实测通过** | `attachment-roundtrip`：`promptCount: 1`、`eventCount: 17`、`attachmentParts: 3`，`session.await` 等到了 `user/message`。修复前同一场景停在 `eventCount: 3`、`attachmentParts: 0`——两处代码都以为对方已经定下了草稿的模型路由，于是回落到本机默认并被主机拒绝。修复是 `e533ea5`，在 `native3` 上验证过（`attachment-roundtrip` 与 `blank-promotion` 都通过），单测是 `the selection a draft was opened under`。**被推翻的两条假设**与被自己仪器否证的那一条记在「交接」一节 |
| tarball 能装进 profile 并注册成 bundle | 已覆盖 | 每个 `host`/`ui` 运行都把打好的插件装进一次性 profile，装不上就失败；`package.clean-archive` 检查制品的嵌套模块与 fork 两类问题 |
| 通过真实对话框创建远端工作区 | 已覆盖 | `workspace-create-dialog`。**原先未覆盖**，因为每个场景都走 `workspace.create` 路由 |
| 选中的模型确实随第一条提示被转发 | 已覆盖 | `session-model-first-turn`（非空 `model/selection` + `promptCount` 递增） |
| 断开的主机拒绝 `+` 且不创建本地空白 | 已覆盖 | `workspace-dialog-nohost` 证明了「没有已连接主机时对话框以 Connect a remote host… 收尾」这一半；**「断开之后点 `+`」那一半仍未覆盖**，因为一个场景只能声明一次 `noHost`，而断开是一个运行期状态 |
| 全局「新建会话」动作解析到当前远端工作区 | 已覆盖 | `new-session-global`：侧边栏顶部的 **新建会话** 在镜像工作区打开时仍走远端路径，且远端会话数不变（惰性）。**按钮的 accessible name 是「新建会话」，不是「新会话」**——后者是侧边栏顶部那个本地动作 |
| 连点两次工作区的「新建会话」仍保持远端创建惰性 | 已覆盖 | `new-session-twice`：连点两次之后 `session.list { compare: true }` 仍答 `unchanged` |
| 镜像会话里敲 `/` 出现远端命令 | 已覆盖 | `session-slash-menu`：点输入框的 **添加文件或调用指令** 打开 `/` 菜单，断言其中出现 **压缩 compact**、**目标 goal**、**下载日志 export** 三项——这些由远端 Agent 组合，本地菜单没有 |
| 审批到达本地 UI 且决定回到远端 | **场景已写好并在 `native3` 上跑过；卡在凭据，不是卡在场景** | 新增 `session-approval-card`：先 `agent.info` 断言 `session.approval` **在能力清单里**（`native3` 实测 49 项，含 `session.approval`、`approval.follow`、`approval.answer`——这条正是审批服务名修复的直接证据），再设 `ask`、发一条要求写文件的提示、等卡片、点允许、断言远端日志有 `approval/asked` 与 `approval/decided`。`native3` 上的结果是**提示到达了远端而那一轮以 `MISSING_CREDENTIAL` 结束**：`llm-deepseek: no API key for provider route "deepseek-official"`。根因已查到最底层——该主机唯一的 provider 是 `tt-switch-50bd93b4-…`（`apiKeyEnv: TT_SWITCH_DEEPSEEK_HARNESS_…_API_KEY`），本机 TT Switch 代理在 `127.0.0.1:15721` **确实在监听**，但 `dsh web` 的进程环境里**没有那个变量**，所以没有任何路由可用。补它需要一台把 key 放进 `dsh web` 环境的机器，不是补一个 verb |
| 提问到达本地卡片 | **未覆盖，同上** | 同样要模型主动调 `ask_user_question`，卡在同一个凭据上 |
| 两个工作区的未发送草稿互相隔离 | 已覆盖 | `draft-isolation`：往第 0 行输入 `DRAFT-ONLY-IN-A`，切到第 1 行时 `ui.selected` 断言选中确实换了、输入框为空，切回第 0 行时草稿恢复。**「切换发生」由 `aria-selected` 证明**，所以「草稿被共享」与「点击没生效」不再混为一谈——这正是它第一次没被提交的原因 |
| 重启后创建的原生空白在第一次提示时被提拔 | **有场景，但本机报 `environment-invalid`** | `blank-promotion`：经侧边栏「新建会话」创建空白、断言远端列表不动、重启宿主、从留下的 composer 发第一条提示。链路已全部打通（为此修了四个驱动缺陷，见该 commit）。如今它只缺一台能真的答一轮的主机：当初那条硬编码 `deepseek-official` 的回退已由 `22101a1` 修掉（见下一节）。**注意它不声明 provider 门禁**——`needsProvider` 随那修复一起被删除了；本机 `environment-invalid` 来自环境认证这一层，不是插件在编一个 provider |

`workspace-dialog-nohost` 那一行值得读第二遍，因为它是「一行覆盖了一半」的例子：`requires.noHost` 让驱动**一开始就不注册**主机，所以「断开之后」这个运行期状态它到不了。那个 verb 现在有了（`host.disconnect` / `host.connect`，住在 `fault-verbs.mjs` 里），所以这一半只差一个场景：`workspace-dialog-nohost` 仍然只声明 `noHost`，两条路都还没有合并进一个场景。

两条断言花了整整一轮试行、值得留着：

- **归档作用于打开着的会话。** `Ctrl+Alt+A` 是会话自己的菜单宣传的快捷键，所以 `session-archive` 打开会话、发那个快捷键、然后问**远端**它是否还列着这个 id。更早的探针点了一行的动作按钮并数行数；侧边栏在两次读之间重渲染了，于是它产出了一个自信的错误答案——修的是断言，不是产品。
- **附件是拖放进来的。** DOM 里的 `input[type="file"]`（另一个面）与 `+`（`/` 命令菜单）都不产生附件；`ui.drop` 造一个真的 `DataTransfer` 并派发鼠标会派发的那些事件。而这个探针断言的会话是**它自己**造成的，办法是在发送前后 diff 会话列表，因为「工作区里最新的会话」在任何被用过的宿主上都是别人的。

### 交接：这一轮做到哪里，下一轮从哪里开始

**这份不是给人的待办**（那是上一节）。它是给下一个接手验收的人或 agent 的现场记录：哪些是已确认的产品缺陷、哪些是环境问题、以及重跑时要注意什么。

#### 已确认的产品缺陷（需要产品决定，不是补场景）

前三条是这一轮整理时的状态。第一条**已在代码侧修掉**，留在表里是为了记住它长什么样，而不是因为它还开着；第二条同理；第三条仍开，但根因范围已缩小。

| 缺陷 | 位置 | 证据 |
|---|---|---|
| 审批服务名不匹配 | **已修**：九处 `userApproval` 全部改为 `approval`（`remote-agent/src/service.ts` 两处、`local-plugin/src/remote/namespaces.ts`、`local-plugin/src/index.ts`、三个测试夹具） | DSH 注册的是 `approval`（在 `app.asar` 里解出 `dsh-user-approval/src/index.ts`：`interface Context { approval: ApprovalService }`；npm 上 `0.2.2-rc.2` 与 `rc.5` 两端都只注册它，零个 `userApproval`）。原来的后果是 `#canSetApprovalPolicy()` 恒 false → agent 不公布 `session.approval` → `installMirroredApprovalPolicy` 静默返回空 disposer。两个方向都有断言，且都验过在旧名字下会红 |
| 空白会话的首条提示回退到硬编码 provider | **已修**（`22101a1`）：`#blankSelection` 现在是三档——本机 default-model 服务、**主机的**目录 `default`、最后 `UNSTATED_SELECTION`（一个不转发任何东西的占位，让远端跑自己的默认）。同一次提交把 harness 的 `needsProvider` 门禁也删了，因为那道门只为此回退而存在 | 当初一次一次性 profile 不组合 default-model 服务，而这台主机唯一凭据是 `tt-switch-…`，那一轮以 `llm-deepseek: no API key for provider route "deepseek-official"` 结束 |
| 附件提示本地显示成功但远端从未收到 | `mirror/service.ts` 的 `LazyRemoteMirrorAgent` 路径：`agents.ts` 的 `#deliver` → `service.ts` 的 `#materializeBlankOnce` | 截图证明附件 chip 与文案都在本地转写里；远端会话日志**只有 3 个事件**（`permission/preset`、`sandbox/mode`、`approval/policy`），`promptCount: 0`。本地与远端日志**都没有 error/warn**。在 `#sendPrompt` 周围加的探针**一行都没打印**。**服务侧那一半已被单独证伪为缺陷来源**，见下一节 |

#### 附件那条缺陷的根因（本轮定位，「探针为什么一行都没打印」的答案）

**走错的分支。** 场景点的是工作区行上的 `+`，它拿到的是一份 `LazyRemoteMirrorAgent` 草稿。而 `agent/pre-step` 上的提拔钩子第一行就写：

```ts
if (agent instanceof RemoteMirrorAgent || agent instanceof LazyRemoteMirrorAgent) return next()
```

也就是说 `#promoteNativeDraft` 对草稿**根本不会被调用**——它是「原生会话被拖进镜像工作区」那条路的处理器。这解释了上一轮那个「探针一行都没打印」的观测：不是代码没执行，是那段代码在正确执行中被绕过了。

**上一版把根因写在已经删除的代码上。** 这一节曾断言草稿的首条提示「把消息交给远端镜像的队列，**不经过** `#sendPrompt`」，并据此把待查的问题写成「`#mountRuntime` 搬队列与 `#deliver` 之间的竞态」。那个队列搬迁在 `e62dfab`（「让拥有该会话的宿主机拥有它的队列」）里**整段删除了**，而这节写于它之后一天。今天 `LazyRemoteMirrorAgent.send` → `#deliver` → `delegate.send` → `prompt` → `#sendPrompt` 是唯一路径，`#sendPrompt` 在草稿的首条提示上**一定会被调用**——`draft-attachment-forward.test.ts` 直接钉住了这一点。

**服务侧已证明是对的。** `test/node/draft-attachment-forward.test.ts` 从草稿 `send()` 一条带 `file` 分片的提示，断言到达 `promptSession` 的内容里有那个分片、字节一致、显示名来自暂存引用，且文本分片与它并存。用例本身验过能抓到真缺陷：把 `#promptContent` 里 `forwardFilePart` 那一行改成丢弃，它立刻变红。

**所以剩下的缺口在别处，而且不在本仓库里。** 这一轮没有停在本侧读代码，而是把 DSH 客户端自己的 `app.asar` 解出来读了那条路，**并在 `native3` 上真跑了四次**（2026-12-12）。结论分两半，一半被推翻、一半被坐实。

**被推翻的一半：拖放没有被拒。** 原以为门在 `canAcceptDrop`——`InputBar.tsx` 里写死

```ts
canAcceptDrop = !uploadDenied && (subagent === null || continuable)
  && !locked && !machineBusy && addFiles !== undefined
```
`uploadDenied = useAccess('fileUploads/upload') === false`。真跑之后这条假设是**错的**：`composer-with-attachment.png` 里附件卡片就在输入框内（`attachment.txt · TXT 82B`），`ui.text` 也读到了它。也就是说 `useAccess('fileUploads/upload')` 对镜像门面 Agent **不是 `false`**——否则 `canAcceptDrop` 为假、`addFiles` 根本不跑、卡片不会出现。**这个悬念到此为止：那门是开的。**

**被坐实的一半：文件进了输入框，提示没发出去。** 同一次运行里：

| 步 | 观测 |
|---|---|
| `step13` 拖放 | `dropped: true` |
| `step14` 读页面 | `contains: true`，卡片与文件名都在 |
| `step18` 远端列表 | 新会话**出现了** |
| `step19` 远端日志 | 只有 `permission/preset`、`sandbox/mode`、`approval/policy`，**没有 `user/message`** |
| `step20` 快照 | `eventCount: 3`、`attachmentParts: 0`、`promptCount: 0` |
| 全程日志 | **没有任何插件 warn** |

而 `#deliver` 失败会走 `reportBlankFailure` → `this.#log.warn(...)`。**没有 warn 说明 `#deliver` 没抛错，提示也没被提交** —— 失败发生在客户端提交那一刻之前，不是转发路径。

**已修复。根因是「草稿打开时用的模型选择」与「物化时转发的选择」不是同一个。** 这一条跑了五轮才落地，中途我说过两个错结论（`sendSession` 抛错、`canAcceptDrop` 为假），三次都被下一次实测推翻——过程记在下面，因为那两次错法的形状比结论更有用。

**真正的机制。** `#createBlankSession` 调 `#blankSelection(host.id)` 拿一个选择，把结果交给 `LazyRemoteMirrorAgent` 的 `options`，**却没有写进 `PendingBlankSession.selection`**。于是物化时 `selectionForBlank` 读到 `undefined`，回落到 `this.#defaultSelection()`——**这台机器**的默认模型。把它转发给主机，主机答：

```
LocalError: remote agent: model deepseek-official/deepseek-flash is not available on this remote host
```

这条拒绝发生在 `#applyDraftSelection` 里，而它排在 `#applyDraftPermission` **之前**，所以整条物化在这里中断：远端已有三个权限事件（那是 `#mountRuntime` 写的），提示从未被转发。而 `#deliver` 的 rejection 走 `#reportBlank` → `reportBlankFailure`，那条 warn 在默认日志级别下不可见——**两侧都没有可读的证据**，这就是它活过几轮的原因。

**两处修复**（`packages/local-plugin/src/mirror/service.ts`）：

1. `#createBlankSession` 把 `#blankSelection` 的结果记进 `pending.selection`（`UNSTATED_SELECTION` 除外——它是「不转发」的占位，存下来会发一对空的 provider/model）。
2. `#blankSelection` 的**顺序反了**，一并调整：现在先问主机自己的目录，本机默认只作为兜底。这个值不是显示用的默认值，而是一个**要发给主机、由主机校验**的选择，所以主机才是唯一权威。先问本机等于让一台机器替另一台决定它能跑什么。

**判据**（`native3`，2026-12-13）：

| | 修复前 | 修复后 |
|---|---|---|
| `promptCount` | 0 | **1** |
| `eventCount` | 3 | **17** |
| `attachmentParts` | 0 | **3** |
| `session.await` 等到 `user/message` | 否 | **是** |

单测两层：`lazy-session.test.ts` 的 `the selection a draft was opened under` 断言草稿带的是**主机报的**路由（验过把修复撤掉时变红）；`mirror-draft-handoff.test.ts` 与 `remote-rename.test.ts` 的顺序断言各多了一句 `selection:`——选择现在排在 preset/approval/prompt 之前，因为它必须在提示之前落地，和那两个的理由相同。

**两个错结论值得留着，因为它们的形状会重演：**

- **「`sendSession` 抛错并被静默吞掉」** —— 我在 DSH 的客户端源码里读到一处 `throw`，就把它当成了根因。**被自己新增的浏览器控制台采集当场否证**（`browser-console.json` 为空）。教训是：读到一个能解释症状的代码分支，不等于它被执行了。
- **「`canAcceptDrop` 是假」** —— 我一路追到 `useAccess('fileUploads/upload')`，推断它拒绝拖放。真机截图显示附件卡片就在输入框里，**门是开的**。同一类错误：把「一条能解释症状的路径」当成了「唯一路径」。

还有一条方法论上的：前两次诊断运行实际装的是**昨天打的 tarball**——我跑了 `pnpm build` 却没重跑 `release-plugin.mjs`，于是探针一行都没出现而我以为是「路径没走到」。现在每次真机运行前都确认 tarball 的 mtime 晚于源码。

**这轮同时补了一件本该早有的观测**：harness 过去完全不看浏览器控制台，于是客户端异常在这份产物里是**零证据**。现在 `drivers/page.mjs` 采 `console.error`、`console.warning`、`pageerror`、`requestfailed`（有界 300 条），`run.mjs` 把它们写成 `browser-console.json`。

**`ui.drop` 的断言曾经帮着掩盖它**，这一轮一起改了：它过去只断言三个 drag 事件被派发，那个值在拖放**被忽略**时同样为真。现在它读附件卡片（见该 verb 的注释：`data-composer-chip` 只由 Lexical 的行内 chip 写，附件卡片是编辑器外的兄弟元素，所以曾经读它是错的——第一次改就踩了这个坑，`intake: false` 撞在一张有明显卡片的截图上，这正是「断言也要用真机验」的又一个例子）。

#### 已修好的（本轮）

| 提交 | 问题 |
|---|---|
| `5affb79` | `newestSourceMtime` 把 `assets/` 当源码，而那是构建产物目录，导致插件 tarball 永远显示过期 |
| `5cda126` | `fault.restart-remote` 用 `kill -9` 后只 `sleep 2`，不验证旧进程是否真的终止 |
| `1fd7ca2` | `fault.restart-remote` 启动新进程后**不写 `web.pid`**，于是下一次安装杀掉一个早已不存在的 pid 并启动第二个进程 —— 两个 `dsh web` 共用一个 `DSH_HOME`，后续所有 `ui` 场景报 `environment-invalid` |
| `131ff05` | `ui.open-web-ui` **真的启动外部浏览器**来证明「交付到了外部载体」。`shell.openExternal` 会在操作者自己已登录的 Chrome 里打开一个验收用的 loopback 地址，那个地址随本次运行结束失效，标签页对着死掉的 `127.0.0.1` 一直重试——花的是操作者的账户，实测一次点击让 Chrome 进程数 52→60。现在只断言渲染进程的 `Page.frameRequestedNavigation`，一次浏览器都不起 |
| `55b001b` | `permission-preset` 断言了一个不存在的菜单角色（`menuitemradio`，实测为无 role 的普通 `<button>`），并断言 `promptCount: 0`，而同一场景第 7 步就发过一条提示。两条都是断言写错，产品本身是好的 |

#### 重跑时请注意

- **一个 `dsh web` 一个 home。** 出问题先跑：
  ```sh
  ssh <host> 'for p in $(pgrep -f "dsh web"); do echo "$p $(tr "\0" "\n" < /proc/$p/environ | sed -n "s/^DSH_HOME=//p")"; done'
  ```
  两个进程共用主 home 时，`env.certify` 会明确报出来。
- **tarball 必须比 `src` 新。** 跑之前 `pnpm build && node scripts/release/release-plugin.mjs`。`package.fresh-archive` 现在只比较 `src` 与 `package.json`（`assets/` 是产物，已排除）。
- **远端 agent 要是这个 checkout 的构建。** `agent.json` 的 `agentVersion` 与实际运行进程可能不同：安装器重启后会写新的，但如果别的客户端把 profile 重装回它自己的版本，运行中的进程就是旧的而 `agent.json` 仍写着新的。两边都读一次。
- **`autoProvision` 要关。** 主机的 `autoProvision: true` 会让别的客户端在重连时把 agent 换回它自己的构建。这份工作里它被重置过至少两次。

#### 最近一次全量（未跑完，被中止）

`test-results/acceptance/m5`，43/44 完成时中止。非通过的四项：

- `attachment-roundtrip` —— 当时只能记成「缺口在场景或浏览器那一段」；**此后已定位并修复**（根因是草稿模型选择未随记录交出去，见「交接」一节），本轮 `native3` 上通过
- `blank-promotion` —— `environment-invalid`，**当时**是 `needsProvider` 门禁（该门禁此后已随 `22101a1` 删除，见上）
- `permission-preset` —— UI 等待超时（`menuitemradio`）
- `settings-workspaces` —— 运行中报 `agent/unavailable`，主机在那一轮变得不可用

后两条在更早的运行里是绿的，中止前的判断是主机状态问题而非断言问题，**但没有单独复验**，交接时请当作待确认。

#### 本轮重跑（`test-results/acceptance/rerun2`，44/44 跑完）

`40/44 pass, 3 fail, 1 environment-invalid`。与上一轮相比的两处变化，都是把「主机状态」和「断言写错」分开的结果：

- `permission-preset` **单独复验后确认不是主机问题**，是两条断言写错，已修（`55b001b`），现在 50/50 通过。
- `settings-workspaces` 单独看只剩 1 条 `agent/unavailable`，其余 72 条通过——上一轮那 3 条失败确实源自主机在运行中变得不可用。
- `desktop-carriers` 通过，并且**不再启动外部浏览器**（`131ff05`）。

剩余两项：

- `blank-promotion` —— `environment-invalid`，**当时**是 `needsProvider` 门禁（该门禁此后已随 `22101a1` 删除，见上）。
- `attachment-roundtrip` —— 当时仍失败；**此后已修复并通过**（见「交接」一节）

## 整个套件

```sh
node scripts/acceptance/suite.mjs --target <host>
node scripts/acceptance/suite.mjs --target <host> --allow-model --judge-dir .e2e/judgements
node scripts/acceptance/suite.mjs --target <host> --only env-certify,session-lazy
node scripts/acceptance/suite.mjs --target <host> --skip forward-publish --out test-results/suite
```

**手工一条一条跑**是这个套件不再采用的形状：一个被问「这个构建可不可接受？」的 agent，需要的是一条命令、一个退出码、一张表。**场景数写在磁盘上，不写在这句话里**——`ls scripts/acceptance/scenarios/*.json | wc -l` 是唯一权威。`scenarios.lock.json` 为每个场景文件记一个哈希，`scenarios.test.mjs` 用 `scenarioDrift()` 比对三件事：**改过**（哈希变了）、**新增**（lock 里没有）、**删除**（lock 里有而磁盘上没有）。所以加一个场景却忘了 `--update` 会让套件红——但没有任何断言要求「lock 的项数等于磁盘文件数」，那一条是 `scenarioDrift()` 三分法的结果，不是一次独立的计数检查。把数字写死在这句话里，它会在场景增加之后变成一句读起来很像事实的错话——所以这句话不复述这个数字。

每个场景仍然跑在**自己的进程、自己的一次性 host home** 里，所以没有场景能依赖另一个的顺序——那正是一个套件开始因为错误的原因通过的方式。套件把 `suite.json` 写在逐场景产物旁并打印一张矩阵；它的退出码是其中最差的判定（`fail` > `environment-invalid` > `inconclusive` > `pass`）。`awaiting-judgement`（4）被折进 3：矩阵已经写明哪些行是开着的，所以套件进程永远不返回 4。一个每一行都是 `skipped` 的套件——整个列表被排除，或不允许花任何一次模型调用——同样返回 3：什么都没被认证，就没有判定可以报成通过。

`--target` 之外的开关：

- `--allow-model` 让 `requires.model` 场景跑。没有它那些被报成 `skipped (needs --allow-model)` 而不是静默省略，好让一个缩水的套件是可见的。
- `--judge-dir <dir>` 给判定检查闭环：一个以 `inconclusive` 结束的场景，用 `<dir>/<scenario>.json` 经人手工也走同一条 `--resume` 路径重算。没有它，一次套件运行永远不可能绿，因为判定检查按设计没有自动答案。
- `--only a,b` / `--skip c` 按场景 id 收窄或排除；`--out <dir>` 挪产物，`--json` 把矩阵打成 JSON。每一行的判定是从它自己的 `verdict.json` 读回来的，不是从子进程退出码推出来的。

### 每次运行都跑的检查

有**五项检查不写在任何场景里**：它们是运行本身的性质，不是某个场景的断言。前三项在步骤之前跑，后两项在之后；前两项不需要主机，所以连 `agent` 驱动的运行也会跑它们。

- **`package.clean-archive`** —— 打好的插件里没有嵌套的 `node_modules/`，也不夹带一个 terminal-controller fork。这是被删掉的 `install.spec.ts` 钉住的打包性质，搬到了每次运行本来就在测量的地方：制品。
- **`package.fresh-archive`** —— 那个 tarball 比本 checkout 新。驱动装的是 `packages/local-plugin` 里最新的 tarball，所以跳过 `pnpm build` 的运行测的是一个更旧的插件；不检查这一条，一个已删掉的功能还能「通过」。
- **`package.agent-build`** —— 主机上的 `waypoint-agent/agent-package.tgz` 就是本 checkout 打出来的那个构建。`agent.json` 记的是「装过什么」而不是「正在跑什么」，另一个客户端重连时会改写它；只有部署的那个包说了算。这一项与 `certify` 里的 `agentVersion` 门禁是一件事的两端：门禁拒绝不匹配的环境，这一项把结论写进每一份 verdict。
- **`run.identity-stable`** —— 远端 agent 还是这次运行测量的那个构建。一次连接可能重装一个版本不同的 agent，而桌面应用每次连接都推自己的 bundle，所以 pid 变了意味着下一次运行会测到别的东西。声明了 `requires.fault` 的场景把它报成 `skipped`：pid 本来就该变。
- **`run.process-hygiene`** —— 这次运行没在主机上多留一个 `dsh web`。这条现在是**兜底**，不是唯一防线：agent 自己启动时会读 `agent.json` 里的 pid，存活且仍是 `node`/`dsh` 就以具名错误拒绝启动（`describeLiveSquatter` in `packages/remote-agent/src/state.ts`）。所以走到这一步还能数出第二个，说明它是在那道闸看见之前起的——或者闸被绕过了。

### 运行时留下的东西

场景的远端工作区都在 `/tmp` 下，`workspace.create` 先按路径查已有注册、命中就复用，所以反复运行不会堆注册条目。**没有一个权威的路径清单可以抄**：每个场景自己声明它的路径，所以问「用的是哪个路径」时，`grep -rh '"/tmp/' scripts/acceptance/scenarios/` 才是答案，而这一页列一份名单只会再次过时。会话不被删除：运行报告它们的 id，而不是删掉自己没创建的数据。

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

### `ui.open-web-ui`：一个只有桌面能回答的问题

**Open remote Web UI** 解析出一个隧道地址，然后必须把它送到某处，而两个载体的答案不同：浏览器开一个窗口（Playwright 看得见），桌面外壳**拒绝每一个 `window.open`** 并把 http(s) 导航转成 `shell.openExternal`（本进程看不见）。

所以这个 verb 断言**每个载体可观测的后果**，而不是「出现了标签页」：`desktop` 要求发出了一次带正确 URL 的导航，`web` 要求一个弹窗且**禁止**导航。两个方向都断言，因为「另一个载体不该被用到」正是缺陷的形状——桌面端在修好之前，那个动作既没弹窗也没导航，只是安静地什么都不做。

**这个 verb 不启动任何浏览器，这是修正而不是简化。** 之前它靠「点击后 OS 浏览器进程数有没有变」来判断投递，于是 `shell.openExternal` 会在操作者自己的机器上打开**他自己已登录的 Chrome**，指向一个 loopback 地址——那个地址随本次运行的隧道拆除而失效，标签页会一直对着死掉的 `127.0.0.1` 重试，花的是操作者的账户。这个计数本身也更弱：Chrome 会把地址交给已在运行的实例然后退出，第二次投递因此被读成 `none`。

**第二只仪器是 CDP，现在也是唯一的。** 渲染进程的 `Page.frameRequestedNavigation` 在客户端**请示**导航时触发，发生在主进程 `will-navigate` 取消它之前，带着完整地址——这是本进程能看到那个 URL 的最后一刻。`Page.enable` 打开它。所以 `desktop` 那一侧断言两件分开的事：地址被请示过（`core.carrier`），并且应用**没有**跟过去（`core.not-navigated`，页面没关、也没有一次被应用的导航）——后者正是「送到了别的载体上」的反面。

`launchedExternalBrowser` 报告的是这个 verb **要求**了什么（`external` 是外壳的投递归属，由那次被请示的导航作证），而不是它真的起了什么进程。真去开一个外部浏览器是刻意不做的：它花的是操作者的账户，而且那个地址在本次运行结束后就不再可用，任何自动化断言都只能观察到「一个死掉的标签页」。

### 原生文件选择：不写进代码，人工验收

桌面端把一个**被操作系统交给应用**的非图片文件变成 `@<path>` 引用而不是上传，preload 暴露的 `__DSH_HOST_PATHS__.pathFor(file)` 只对那种文件作答。这条路径**没有自动化场景**，理由和人工验收步骤写在
[尚未找到自动化路径的其它行为](#尚未找到自动化路径的其它行为) 一节：把它做成一个停在 `awaiting-judgement` 的场景，只会让整套永远无法报绿。

`ui.composer` 这个 verb 仍然存在，因为它断言的是**结果**而不是**怎么选**：它读输入框里有没有一个 `data-composer-chip="reference"` 标记、以及有没有任何非 `reference` 的 chip（上传分支）。两半都要看，因为单独任一半都能因为错误的原因成立——那条引用在编辑器文本里不是字面的 `@`，它渲染成装饰 chip，所以 `innerText` 里永远不含它，从文本猜会把一个正确的引用判成上传。

## 这一层不做什么

- **它不能在 CI 里跑。** 它需要一台可达主机，而一旦场景声明 `requires.model` 还需要一个模型 key；两者本地托管是刻意的，和它替代掉的那个套件一样。
- **桌面载体是两命令检查，不是场景。** 原生文件对话框没法从这个 harness 驱动（见上），所以选择由人完成。
- **只有一种故障存在。** `host-restart-recovery` 重启远端 `dsh web`；隧道被丢与端口被占还没有被注入。
- **有一批行为没有自动化覆盖**，逐条列在[尚未找到自动化路径的其它行为](#尚未找到自动化路径的其它行为)，每条都写明了试过哪些路径、各自失败在哪。**项数不写在这里**（数那一节的列表是唯一权威）——它们缺的是环境或驱动能力，不是缺一个人去点，而其中一条的理由这一轮变了（见该节：`expectError` 已补上，故障注入评估后不做）。
- **一个没有无障碍名的控件是不可达的。** 每个 `ui` verb 都按 role 加无障碍名解析（CSS 选择器是逃生口），所以一个没打标签的按钮会以「找不到」失败，而不是一次点错。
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
| `cold-command.e2e.ts` | 一个写操作到达「agent 被重启卸载」的会话：在一个真正冷的会话上 `POST /commands/execute` |
| `local-terminal-invocation.e2e.mjs` | 本地会话拿到的那个终端，也就是镜像从不碰的那条分支 |

`session-routing` 与 `compaction-card` 不在这一层，因为两者都不需要主机：fixture 已经回答了每一次远端调用。它们住在 `test/node/`，由 `pnpm test` 在三个 CI job 里跑。这个目录只留给**真的**需要一台机器的东西——`pnpm test` 的 glob 不匹配 `*.e2e.ts`，所以留在这里就是永不在 CI 里跑。

`testing.md` 里的第 5 层就是上表第一行，其余几层（`loopback-url`、`link-forwarding`、`forward-args`、`forward-transport`）留在那里，因为它们是单元层的检查。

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

### 子 agent 启动，端到端

`packages/local-plugin/test-e2e/subagent-start.e2e.ts` 是「转发子 agent」这条路上唯一对着真实主机跑的一端。单元测试在每条边界的某一侧打桩，而这个特性的失败模式恰好住在那里：一个哪里都不存在的子 agent，或者一个在这里但目录错的子 agent。这次运行把真实零件装配起来——`RemoteHostsService.startRemoteSubagent` → `RemoteAgentClient.startSubagent` → `POST /sessions/:id/subagents` → `RemoteAgentService.startSubagent` → `ctx.subagents.startActivation` → 子 agent 被 `GET /sessions` 列出——然后再走一遍那次 start 创建的句柄：`observeSubagent` 与 `disposeSubagent`。

只有真实主机答得出的三个问题都在下面问到：装上的 agent 是否宣传 `subagent.start` 与 `subagent.control`；那台主机的 profile 是否装配了调用方点名的后端（尤其是 `fork`）；以及关掉一个**已完成**的子 agent 是否就是 `dispose()` 承诺的那种合法释放——而一次会话取消恰恰不是。

纯管道不需要模型调用：一个 `spawn` 子 agent 在它第一步跑之前就被创建了，而「没有已完成轮的 `fork`」能把「后端缺失」（`subagent/unknown-provider`）与「后端拒绝」（别的任何东西）分开。需要完成过父轮的用例——一个真的 `fork` 子 agent、关掉一个**正在跑**的——以 `SUBAGENT_START_E2E_MODEL=1` 加 `DEEPSEEK_API_KEY` 为条件，也就是「目标上花掉几次模型调用可以接受」的声明。

它刻意是隔离的：主机在同一个进程内添加与移除，远端那一侧——一次性的全局 npm 前缀、一次性 DSH home、一个 `nohup` 起的 `dsh web`——住在 `/tmp/waypoint-e2e` 下并在结束时删除。

```sh
node --import tsx packages/local-plugin/test-e2e/subagent-start.e2e.ts <ssh-target>
SUBAGENT_START_E2E_MODEL=1 DEEPSEEK_API_KEY=… node --import tsx packages/local-plugin/test-e2e/subagent-start.e2e.ts <ssh-target>
```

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

相关页：[testing.md](testing.md)、[development.md](development.md)、[operations.md](../usage/operations.md)、[dead-code.md](dead-code.md)
