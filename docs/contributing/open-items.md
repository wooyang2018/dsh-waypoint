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
| 14 | ~~远端终端需要一个有 `node-pty` 预编译的 OS~~ | — | **已关闭（决定了不降级）**：`terminal` 能力现在按 `probePty()` 广告，缺预编译时不给按钮；本地拒绝改说「这台主机没有预编译 node-pty」而不是「重装 agent」 | 三条用例：能开时广告、不能开时不广告、其余能力不受影响 | — |
| 20 | ~~转发命令的结果可能晚于它自己的请求超时~~ | — | **已关闭**：超时不再报失败，改为 `running` + 一条点名命令与秒数的通知；慢与卡死因此可区分（前者终有 `command/done`）。准入即答不可行——`commandId` 在 registry 私有的 `mintCommandId` 里，只有结算才可见 | 三条用例：超时→running+通知、真失败仍失败、用户取消仍拒绝 | — |
| 23 | ~~恰好落在镜像远端工作区里的本地路径被当成远端引用转发~~ | — | **已关闭**：`#isRemoteMenuPath` 现在先问 `mintedHostForPath`（`mirror/service.ts`），由 `mirror-menu-provenance.test.ts` 三例钉住 | — | — |

## 验收覆盖的缺口

假主机的替身证明不了这个插件：它只能证明插件被一个替身满足了；本仓库曾用一个已移除的手工 Forge harness 当场找到两个所有假件都放过的缺陷。所以下面每一行都是「今天**没有**机器证据」的行为。

判断标准很窄：不是「麻烦」，而是**这一轮已经把能试的路径都试过并失败**。它回答的是「为什么这个行为还没进套件」，不是「谁该去做」。

**一条原则**：含 UI 交互的验收场景必须能由 agent 自己跑到结束并判定。一条需要人在中途操作才能完成的检查**不写进套件**——把它做成一个停在 `awaiting-judgement` 的场景，只会让整套永远无法报绿，而那并不是覆盖。

### 覆盖归属：今天谁证明了什么

这张表是上面那些缺口的**反面**：已经进套件的，以及进到哪一半。两者合起来才回答「这个行为今天有没有证据」。表里的场景名都可以在 `scripts/acceptance/scenarios/` 里找到，磁盘上的文件数是唯一权威。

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
| 被远端拒绝的模型选择在镜像会话的选择器里显示本地化提示且不记录 | **已覆盖，`native3` 上实测通过** | `session-model-refused-ui`：先取远端目录，再用 `host.model-source` 把主机切到本地代理（目录变成只含注入的 `acceptance-local` provider），在旧目录仍显示时点一个旧的 provider/model 行；主机拒绝后 portal 里出现本地化的「远端没有采用这次模型选择」与 `mirror/model-selection-failed`，远端日志没有新的 `model/selection`。场景跑在 `/tmp/waypoint-model-refused-home2` 一次性 home 上，需要本机 `DEEPSEEK_API_KEY` 和 `ACCEPTANCE_LOCAL_MODEL_KEY`（仅用于目录，不发起调用）。触发器文案不动由 `packages/local-plugin/test/client/model-catalog-merge.test.ts` 的 `reports a refused pick in the user’s language and leaves the trigger alone` 覆盖 |
| 远端终端开在远端主机上 | 已覆盖 | `terminal-remote` |
| 归档镜像会话会归档远端那个 | 已覆盖 | `session-archive` |
| 归档失败时那一行留在列表里，并说出原因 | 已覆盖 | `session-archive-refused`：断连 → 快捷键 → portal 里那句话 + 行数在 3 s 窗口内不变；重连后同一个动作成功。**不是**注入一条失败路由，见 [pitfalls.md](pitfalls.md#为测试加一条让这条路由失败的注入) |
| 断连时的取消归档失败关闭 | 已覆盖（服务层） | `session-archive-remote-first` 的 `keeps a disconnected host’s Session archived`；UI 那一半没有单独场景，因为它是同一条快捷键的反向动作 |
| 输入框里附上的文件到达远端会话 | **已覆盖，`native3` 上实测通过** | `attachment-roundtrip`：`promptCount: 1`、`eventCount: 17`、`attachmentParts: 3`。修复前同一场景停在 `eventCount: 3`、`attachmentParts: 0`；根因与两处修复见 [pitfalls.md](pitfalls.md#一个只被本地一侧证伪过的缺陷根因在选错了模型而不在转发) |
| tarball 能装进 profile 并注册成 bundle | 已覆盖 | 每个 `host`/`ui` 运行都把打好的插件装进一次性 profile，装不上就失败；`package.clean-archive` 检查制品的嵌套模块与 fork 两类问题 |
| 通过真实对话框创建远端工作区 | 已覆盖 | `workspace-create-dialog`。**原先未覆盖**，因为每个场景都走 `workspace.create` 路由 |
| 选中的模型确实随第一条提示被转发 | 已覆盖 | `session-model-first-turn`（非空 `model/selection` + `promptCount` 递增） |
| 断开的主机拒绝 `+` 且不创建本地空白 | 已覆盖 | `workspace-dialog-nohost` 证明了「没有已连接主机时对话框以 Connect a remote host… 收尾」这一半；**「断开之后点 `+`」那一半仍未覆盖**，因为一个场景只能声明一次 `noHost`，而断开是一个运行期状态 |
| 全局「新建会话」动作解析到当前远端工作区 | 已覆盖 | `new-session-global`：侧边栏顶部的 **新建会话** 在镜像工作区打开时仍走远端路径，且远端会话数不变（惰性）。**按钮的 accessible name 是「新建会话」，不是「新会话」**——后者是侧边栏顶部那个本地动作 |
| 连点两次工作区的「新建会话」仍保持远端创建惰性 | 已覆盖 | `new-session-twice`：连点两次之后 `session.list { compare: true }` 仍答 `unchanged` |
| 镜像会话里敲 `/` 出现远端命令 | 已覆盖 | `session-slash-menu`：点输入框的 **添加文件或调用指令** 打开 `/` 菜单，断言其中出现 **压缩 compact**、**目标 goal**、**下载日志 export** 三项——这些由远端 Agent 组合，本地菜单没有 |
| 审批到达本地 UI 且决定回到远端 | 已覆盖 | `session-approval-card`：先 `agent.info` 断言 `session.approval` 在能力清单里（能力名修复的直接证据），再设成 `ask`、发一条让模型以 `danger-full-access` 越出工作区执行 bash 的提示（DSH 0.3 的 workspace-write 不再对工作区内写文件询问）、等卡片、点允许、断言远端日志有 `approval/asked` 与 `approval/decided`。`mirrorRemote: false` 下审批流现在在镜像挂载时附着；之前只在目录同步里打开，草稿路径永远收不到卡片 |
| 提问到达本地卡片 | 已覆盖 | `session-question-card`：让模型用 `ask_user_question` 问一个带两个选项的问题、在卡片上选第一个选项并提交、断言远端日志里那条 `tool/result` 关闭了这次提问（`session.snapshot` 的 `questionAnswered`）。两条流在镜像挂载时一起附着，`packages/local-plugin/test/node/approval-queue.test.ts` 用 `mirrorRemote: false` 的 fixture 各钉一例。模型端点偶尔 `ECONNRESET`，重试一次即可，这不改变场景本身要证明的事实 |
| 两个工作区的未发送草稿互相隔离 | 已覆盖 | `draft-isolation`：往第 0 行输入、切到第 1 行时 `ui.selected` 断言选中换了且输入框为空，切回来草稿恢复。**「切换发生」由 `aria-selected` 证明**，所以「草稿被共享」与「点击没生效」不再混为一谈 |
| 镜像工作区里创建的原生空白在第一次提示时被提拔 | **已覆盖，`native3` 上实测通过** | `blank-promotion`：在工作区行上点「新建会话」、断言远端列表不动、等对话窗格切到新空白、在它的 composer 发第一条提示；远端会话数加一，远端日志出现那条 `user/message`。场景跑在自己的 `/tmp/waypoint-blank` 一次性 home 上，`requires.model` 付那次真实调用 |
| 点转写里的远端 dev-server 链接 | 已覆盖 | `link-forward-click`：真实点击那个 `target="_blank"` 锚点，`ui.popup` 观测到本机 `127.x.y.z:<port>/deep/path` 的窗口与 `WP-LINK-OK` 正文，随后 `state.view` 确认端口已发布；同一链接再点一次，地址与转发数都不变。Web 载体用占位窗口投递 |
| 在镜像会话里提交会话反馈 | 已覆盖 | `session-feedback-ui`：经输入框的 `/` 菜单打开 **反馈**，在真实对话框里选择分类、填写详情并提交，等 portal 里的成功 toast，再以 `session.snapshot.types` 从远端的持久日志读到 `feedback/record` |

两行值得读第二遍，因为它们是「一行覆盖了一半」的例子：

- **`workspace-dialog-nohost`。** `requires.noHost` 让驱动**一开始就不注册**主机，所以「断开之后」这个运行期状态它到不了。那个 verb 现在有了（`host.disconnect` / `host.connect`），所以这一半只差一个场景。
- **`session-id-copy`。** 它证明的是那个菜单项存在，不是它的缺席；「不是镜像的那一行不提供这个项」归 `test/client/session-id-copy.test.ts` 管。

### 人工验收：需要一个人，不写进代码

以下每条都是「机器做不到、但人可以按步骤确认」的行为。它们**不是欠账**——试过的路径都写在这里，是为了下一个人不再试一遍。

#### 镜像会话里「继续」让远端续上

**用户看到的行为**：上一轮跑完后点输入框的**继续**（或发送一个空内容的提示），远端那一轮**接着上次的话**继续输出，而不是开一个新轮次、也不是什么都没发生。

**为什么自动化不了**：服务层那一半已经钉住了——`mirror-continuation.test.ts` 断言空内容数组被转成 `continuation: true` 发往宿主机，删掉 `#sendContinuation` 那一行它会红。缺的是**看得见的那一半**：要证明远端真的续上了，得让远端的模型先跑到一个可续的状态，再观察它接着上次的上下文输出。「续写的答案接得上」没有机器可读的判据——它是内容的连续性，不是状态字段。

试过并失败的路径：

| 尝试 | 结果 |
|---|---|
| 场景里发一条空 `content` 的提示，断言远端日志出现 `turn/start` | 能过，但 `turn/start` 只说明**有一轮开始了**，不说明它接的是上一轮。一个把续写当新轮次处理的实现同样能通过 |
| 断言 `promptCount` 递增 | 同上：计数只证明「收到了什么」，不证明「接上了」 |
| 用一个空轮次当续写的对象 | 远端在没有东西可续时答 `session/agent-busy`——那是**拒绝**路径，已在服务层覆盖 |

**人工验收怎么做**：

1. 打开一个镜像会话，发一条会产生较长回答的提示，等它跑完。
2. 点输入框旁的**继续**。
3. 确认新输出**接着上一轮的思路**，而不是重新开始、也不是复述上一轮。
4. 确认远端会话的轮次计数只加一（同一轮被续上，而不是新开一轮）。

第 3 步是判据：前两步在一个把续写误当普通提示的实现里也会「看起来正常」。

#### 对一条远端路径点「打开」不会在本机打开它

**用户看到的行为**：对一个**远端**路径用「在文件管理器中显示 / 用默认应用打开」，本机**不打开任何东西**，而是看到一句点名宿主机的话（`"<path>" lives on <host>; open it there` 之类的形状）。

**为什么自动化不了**：适配层那一半已经钉住了——`mirrored-session-world.test.ts` 的四例断言宿主路径被拒、镜像锚点下的路径被拒、本地路径照旧、远端路径不给应用。缺的是**入口那一步**：这个动作的触发器在 DSH 客户端里，而 `ui` verb 只认识它自己那套 role/selector；也没有一个可观测的产物能证明「本机的某个应用被要求打开了一个文件」——那正是点转发链接那条已经付过代价的形状。

**这个判断在 DSH 0.3.0-rc.2 上要改读**：被 pin 的 release 的 `sessionController` 已经没有 `openWorkspacePath` / `workspacePathApplications`，路径打开改由 host 级 `desktopFiles.open` / `desktopFiles.applications` 提供（`@deepseek-ai/dsh-api-workspace-files`）。本插件的 `installMirroredPathOpening` 只替换上面那两个可选方法，所以在这个 release 上是空操作，也没有适配 `desktopFiles`。所以在当前构建里这条不是「缺人点一下」，而是一个尚未覆盖的产品入口：需要对 `desktopFiles` 适配（或明确决定不覆盖），再谈它的场景。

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

#### 镜像会话里连续子会话的续写与中断（界面那一半）

**用户看到的行为**：对镜像父会话下的连续子会话发一条消息并中断它，消息到达远端子会话的收件箱、中断落在远端子会话的当前轮次。

**为什么自动化不了**：服务层那一半已由单元用例钉住（`packages/local-plugin/test/node/mirror-forwarding.test.ts`：请求字段、图片字节、`file` 拒绝、宿主结果联合、旧 agent 与断连；`remote-agent/test/subagent-control.test.ts`：路由、父子核对、结果透传）。缺的是**看得见那一半**：子会话的续写入口只在打开一个连续子会话后才出现，而现有 UI 驱动没有「在子会话转写里输入并等待远端子会话的新轮次」这个 verb。反馈对话框本身已由 `session-feedback-ui` 经真实 UI 覆盖，并通过 `session.snapshot` 读远端的 `feedback/record`；这里只剩连续子会话的界面。

试过并失败的路径：

| 尝试 | 结果 |
|---|---|
| 直接调服务方法 `subagents.prompt` 并断言远端调用 | 那是单元层；`mirror-forwarding.test.ts` 已覆盖，仍不证明子会话输入框把请求送到了那个方法 |
| 用模型生成一条续写再断言远端轮次 | 需要模型凭据（`--allow-model`）；而「连续子会话」需要父会话先有完成的轮次并真的派生一个子会话，入口本身仍是 GAP |

**人工验收怎么做**：

1. 打开一个已实体化的镜像会话，在转写里打开一个**连续**子会话，向它发送一条消息；确认它收到并开始新的一轮。
2. 在该子会话运行时点停止/中断；确认远端子会话的当前轮次结束，而父会话不受影响。

## 这张表和别处的关系

- `internals/architecture.md` §4 收**边界**（改不动），§5 收**决定**（不改）。
- `internals/` 下其余页面描述**当前实现**，不列待办。
- `contributing/acceptance.md` 回答「怎么跑、怎么读、怎么加一个场景」；**这里**回答「哪些行为今天没有机器证据」。一条待办关闭时删行；一条覆盖缺口被覆盖时，把它从缺口列表移到覆盖归属表。
- 如果一条待办曾是一个机制页上的断言，关闭时改那里。

相关页：[acceptance.md](acceptance.md)（怎么跑验收、怎么加一个场景）、[development.md](development.md)（本地测试与构建）、[pitfalls.md](pitfalls.md)（已经修掉的坑与明知的未做项——那些**不是**待办，别在这里重开）、[architecture.md](../internals/architecture.md)（边界与决定的出处）。
