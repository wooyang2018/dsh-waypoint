# 待办：还没做的事，以及各自卡在谁

这一页收两类东西，它们的共同点是**都不该写进机制页**：机制页描述的是当前实现，而这里的每一行都会变。

- **§待办** —— 本仓库改得动、但还没做的。这些行**会被认领、会被删掉**。
- **§验收覆盖的缺口** —— 一个行为**没法被机器证明**，或者今天没有被任何场景证明。这一类不会「做完」，只会**被覆盖**或**被判定为不可闭合**。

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
| 1 | 超过 `mirrorMaxEvents` 的远端会话只镜像尾部；深取历史需要一条分页读路由 | `packages/protocol/src/routes.ts` + `remote-agent/src/service.ts`（`sessionPersistence.open().read` 已在用）+ `mirror/service.ts` 的 `#buildSeedWindow` | **需要一次产品决定**：镜像承诺的时间线是「最近 N 条」还是「整个会话」？`seedWindow` 硬性要求窗口切在完整轮次边界上，深取会让挂载成本随历史增长，并让本地投影包含「窗口本来不打算显示的历史」 | 一条用例：一个有 5000 条事件、窗口 2000 的会话，深取后仍从完整轮次开始；挂载耗时与历史长度无关（或明确接受它相关并写进文档） | |
| 2 | 冷会话没有事件流，只能轮询 | `remote-agent/src/service.ts` 的 `assertCanFollow` + `mirror/service.ts` 的开流决策 | **需要一次策略决定**：什么事件触发 resume？能力已经有了——`resolveLiveAgent` 本来就会 resume 冷会话，所以这不是能不能做的问题；按挂载 resume 会让 40 行侧栏变成 40 个 agent | 一条用例：挂载 3 个冷会话产生 0 次 resume；打开其中一个恰好产生 1 次 | |
| 10 | `image` 部件在转发的子 agent 起始提示里仍被拒绝（`file` 部件已转发） | `packages/protocol/src/types.ts` 的 `SubagentPromptPart` + `remote-agent/src/service.ts` 的 `admitPromptContent` | **需要一次准入路径的决定**：`file` 走的是 `fileUploads.uploadStream` 存下的内容寻址引用，而 `image` 的内容块要 `admitPromptContent` 铸造的**归一化**引用，是另一次准入调用。要么把两条准入合成一条，要么给 image 单独一条 | 一条用例：带 image 部件的子 agent 起始提示到达远端，且子会话的第一个内容块能渲染出这张图（或明确记录「不做」并给出理由） | |
| 13 | 不支持 Windows 远端 | `packages/installer/src/script.ts`、`node.ts` 的 `uname` 闸、`StartMode` | **需要验证环境**：这不是 OS 约束，是三处我们自己的决定（bash 渲染、`uname` 白名单、`systemd|nohup|none`）。但每个字节级脚本断言都要第二份渲染器，而本机没有可重复使用的 Windows 远端 | 一台 Windows 远端被接入验收并跑通 `env-certify` 与一个 `session-prompt` 场景 | |
| 14 | 远端终端需要一个有 `node-pty` 预编译的 OS | `remote-agent/src/pty.ts` 的 `probePty` | **需要一次产品决定**：没有预编译二进制时，给出的应该是降级终端（`util-linux script` 兜底），还是一个具名的「这台主机没有终端」？现在的全有全无分支把两种答案混成了一种 | 一台无 prebuild 的 Linux 上：终端要么可用，要么以具名错误拒绝，两者之一被测试钉住 | |
| 20 | 转发命令的结果可能晚于它自己的请求超时 | `remote/catalog.ts` 的 `executeCommand` + 命令结算路径 | **需要一次失败呈现的决定**：准入与结算分离之后，handler 可以跑几分钟而超时不再抛错，「卡住」就失去信号。要定的是超过 `mirrorCommandTimeoutMs` 之后界面显示什么 | 一条用例覆盖两种情形：「handler 超过超时仍完成」与「handler 真的卡死」，且后者在界面上可区分 | |
| 21 | 压缩过的镜像只剩命令行，没有压缩卡片 | `mirror/events.ts` 的 `unplaceableCheckpoint` | 与第 1 条同一份工作：checkpoint 的 span 落空时按区间补取，而区间补取就是那条分页读 | 一条用例：checkpoint 的 span 在窗口之外时，补取后卡片仍被重建，而不是退化成命令行 | |
| 23 | ~~恰好落在镜像远端工作区里的本地路径被当成远端引用转发~~ | — | **已关闭**：`#isRemoteMenuPath` 现在先问 `mintedHostForPath`（`mirror/service.ts`），由 `mirror-menu-provenance.test.ts` 三例钉住 | — | — |
| 27 | 镜像会话拒绝子 agent 的 prompt 与 interrupt、消息反馈、会话反馈、实时工具结果（`jobs.kill` 已转发） | `remote/namespaces.ts` + `remote-agent` 的新路由 | 三项各有不同的阻塞：子会话控制需要活子会话（远端有，缺路由——最接近可做）；反馈会与镜像重放争第二个写者，需要先定谁赢；实时工具结果需要自己的有界流与合并，否则会压满唯一那条隧道 | 每项一条用例，各自独立：子会话 prompt 到达远端；反馈不在本地写第二个副本；实时工具结果流有界且可取消 | |
| 31 | ~~`schedule` 只读镜像~~ | — | **改判为仓库外**：安装的 DSH 0.2.2-rc.5 未注册任何 `schedule` 服务，远端没有可读的注册表。已移出本表，见 [architecture.md §4](../internals/architecture.md#4-被架构决定的边界) | DSH 提供 `schedule` 服务并出现在 `remoteNamespaceInventory` | — |

## 验收覆盖的缺口

假主机的替身证明不了这个插件：它只能证明插件被一个替身满足了，而 `scripts/e2e-review/` 早就找到过两个所有假件都放过的缺陷。所以下面每一行都是「今天**没有**机器证据」的行为。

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
| 远端拒绝一个它服务不了的模型，拒绝被记下而不是被吞掉 | 已覆盖（拒绝那半边） | `model-selection-refused`：码与 `uiKey` 都对，且日志里没有 `model/selection`。**「触发器停在原来那个模型上」没有**——见下面的缺口 |
| 远端终端开在远端主机上 | 已覆盖 | `terminal-remote` |
| 归档镜像会话会归档远端那个 | 已覆盖 | `session-archive` |
| 归档失败时那一行留在列表里，并说出原因 | 已覆盖 | `session-archive-refused`：断连 → 快捷键 → portal 里那句话 + 行数在 3 s 窗口内不变；重连后同一个动作成功。**不是**注入一条失败路由，见下面的缺口 |
| 断连时的取消归档失败关闭 | 已覆盖（服务层） | `session-archive-remote-first` 的 `keeps a disconnected host’s Session archived`；UI 那一半没有单独场景，因为它是同一条快捷键的反向动作 |
| 输入框里附上的文件到达远端会话 | **已覆盖，`native3` 上实测通过** | `attachment-roundtrip`：`promptCount: 1`、`eventCount: 17`、`attachmentParts: 3`。修复前同一场景停在 `eventCount: 3`、`attachmentParts: 0`；根因与两处修复见 [pitfalls.md](pitfalls.md#一个只被本地一侧证伪过的缺陷根因在选错了模型而不在转发) |
| tarball 能装进 profile 并注册成 bundle | 已覆盖 | 每个 `host`/`ui` 运行都把打好的插件装进一次性 profile，装不上就失败；`package.clean-archive` 检查制品的嵌套模块与 fork 两类问题 |
| 通过真实对话框创建远端工作区 | 已覆盖 | `workspace-create-dialog`。**原先未覆盖**，因为每个场景都走 `workspace.create` 路由 |
| 选中的模型确实随第一条提示被转发 | 已覆盖 | `session-model-first-turn`（非空 `model/selection` + `promptCount` 递增） |
| 断开的主机拒绝 `+` 且不创建本地空白 | 已覆盖 | `workspace-dialog-nohost` 证明了「没有已连接主机时对话框以 Connect a remote host… 收尾」这一半；**「断开之后点 `+`」那一半仍未覆盖**，因为一个场景只能声明一次 `noHost`，而断开是一个运行期状态 |
| 全局「新建会话」动作解析到当前远端工作区 | 已覆盖 | `new-session-global`：侧边栏顶部的 **新建会话** 在镜像工作区打开时仍走远端路径，且远端会话数不变（惰性）。**按钮的 accessible name 是「新建会话」，不是「新会话」**——后者是侧边栏顶部那个本地动作 |
| 连点两次工作区的「新建会话」仍保持远端创建惰性 | 已覆盖 | `new-session-twice`：连点两次之后 `session.list { compare: true }` 仍答 `unchanged` |
| 镜像会话里敲 `/` 出现远端命令 | 已覆盖 | `session-slash-menu`：点输入框的 **添加文件或调用指令** 打开 `/` 菜单，断言其中出现 **压缩 compact**、**目标 goal**、**下载日志 export** 三项——这些由远端 Agent 组合，本地菜单没有 |
| 审批到达本地 UI 且决定回到远端 | **场景已写好并在 `native3` 上跑过；卡在凭据，不是卡在场景** | `session-approval-card`：先 `agent.info` 断言 `session.approval` **在能力清单里**（能力名修复的直接证据），再设 `ask`、发一条要求写文件的提示、等卡片、点允许、断言远端日志有 `approval/asked` 与 `approval/decided`。`native3` 上那一轮以 `MISSING_CREDENTIAL` 结束：该主机唯一的 provider 是 `tt-switch-…`，本机代理在监听但 `dsh web` 的进程环境里没有那个变量。补它需要一台把 key 放进 `dsh web` 环境的机器 |
| 提问到达本地卡片 | **未覆盖，同上** | 同样要模型主动调 `ask_user_question`，卡在同一个凭据上 |
| 两个工作区的未发送草稿互相隔离 | 已覆盖 | `draft-isolation`：往第 0 行输入、切到第 1 行时 `ui.selected` 断言选中换了且输入框为空，切回来草稿恢复。**「切换发生」由 `aria-selected` 证明**，所以「草稿被共享」与「点击没生效」不再混为一谈 |
| 重启后创建的原生空白在第一次提示时被提拔 | **有场景，但本机报 `environment-invalid`** | `blank-promotion`：经侧边栏「新建会话」创建空白、断言远端列表不动、重启宿主、从留下的 composer 发第一条提示。它不声明 provider 门禁——`needsProvider` 随 `22101a1` 一起删除了；本机 `environment-invalid` 来自环境认证这一层 |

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

#### 点一个被转发的 dev server 链接会真的在浏览器里打开它

**用户看到的行为**：点转写中那个远端 loopback 地址（`http://localhost:5173/` 这类形状），那个端口的页面**当场**在本地打开，地址栏是本机的 `127.0.0.1:<localPort>`，而不是原生导航到一个在这台机器上什么都没有的地址。

**为什么自动化不了**：`link-forward-click` 证明的是**隧道那一半**——锚点渲染成 `target="_blank"`、`href` 精确等于远端地址、发布之后本机确实服务那个端口与深路径；它的标题自己写着 *the click itself is not proven*。缺的是**真的按下**那一次：驱动层没有「点一下但不要 `preventDefault`」这种 verb，而任何观测都必须同时看到「拦截器跑了」「导航被压下了」「发布发生了」三件事——那正是这个缺陷当初的指纹（见 [pitfalls.md](pitfalls.md#单元测试构造的事件是真实点击从不产生的那个形状)）。

试过并失败的路径：

| 尝试 | 结果 |
|---|---|
| 按 handler 的单元测试断言（构造事件、anchor 放在 `target` 上） | 真实点击从不产生这个形状：转写渲染在 shadow root 里，跨过边界的点击被 retarget 成宿主元素，handler 在第一个守卫处就返回了 |
| `page.mouse.click` 打那个锚点 | 点击确实发生了，但它真的会导航/开窗，于是断言只能「看本机有没有动作」，与下一条同病 |
| 断言本机进程数变多了 | Chrome 会把地址交给已在运行的实例然后自己退出，所以第二次投递永远读成 `none`；而且这是「证明缺席」，一个已经开着的浏览器窗口会让它永远通过 |

**人工验收怎么做**：

1. 在一台已连接主机的镜像会话里，让远端起一个 dev server（`python3 -m http.server 5173` 之类），确认转写里出现了那个地址。
2. 点它**一次**。
3. 确认页面**当场**在本地打开，且地址栏是本机的 `127.0.0.1:<localPort>`，路径与远端打印的一致。
4. 确认设置页那张主机的展开行里，该端口有一行 `listening` 的转发。
5. 回到转写里再点**同一个**链接一次，确认本机端口号**没有变**，页签照旧能读。

第 5 步是幂等那一半的人工对应物：没有它，一个每次都新开一条隧道的实现同样能通过前四步。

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

### 机器做不到、但值得记着的边界

以下每条**不是人的待办**，是 agent 还没做成的事——缺的是环境或能力，不是缺一个人去点。

- **审批到达本地卡片并把决定送回远端。** 缺的是一个**产品层**的决定，不是场景。DSH 把审批服务注册成 `approval`，而本仓库曾有九处代码查 `userApproval`；`ctx.get` 对没注册的名字答 `undefined`，于是 `#canSetApprovalPolicy()` 永远答 false、agent 从不广告 `session.approval`、`installMirroredApprovalPolicy` **静默返回空 disposer**。**已经改完**，两个方向都有断言。剩下要做的只是**在真机上跑一遍**，那需要一台配好凭据、能让模型真的调一个写工具的主机。

- **提问到达本地卡片。** 这一条试了八种假设，全部实测推翻：`mirrorRemote: false`（设成 `true` 结果相同）、能力守卫（`question.follow` 在 agent 广告的能力清单里）、路由路径（`/questions/events` 确实在已部署的包里）、agent 版本（换成 `1.5.1` 后结果相同）、本地流未连（`#syncHost` 是唯一调用者）。**当前状态是可复现的观测，不是结论**：`ask_user_question` 被调用（`tool/call` 有 1 条），`tool/result` 永远是 0，页面无卡片，主机日志无 warning。

- **重启后原生空白在第一次提示时被提拔。** 链路已经全部打通（`blank-promotion` 场景）。它在本机仍报 `environment-invalid`，但原因**不再是插件缺陷，也不再是门禁**：当初让它在**每台**主机上都失败的那个缺陷——`#createBlankSession` 在 `#defaultSelection()` 为空时硬编码回退到 `deepseek-official`——已由 `22101a1` 修掉，**同一次提交把 `needsProvider` 那道门也一起删了**。所以这一条现在是「等一台能真的答一轮的主机」，与第一条同类。

- **旧 agent 上的拒绝**（重命名缺 `session.rename`、断连拒绝、已命名草稿不物化）。harness 断言 agent 版本匹配当前构建（`agentVersion.matches ^$buildBase`）并按 `autoProvision` 装上当前构建的 agent，所以跑不出缺能力的 agent；`autoProvision: false` 的主机只能读、不能改。缺的不是一个场景文件，而是一台专用的、能被改回旧版本的主机。

- **一次被远端拒绝的模型选择**——**服务层已覆盖，UI 那一半判定为不可闭合。** 正向的一半由 `session-model-first-turn` 与 `model-catalog` 覆盖；拒绝那一半由 `model-selection-refused` 覆盖（`session.model` 指一个远端路由不了的 `provider/model`，步骤声明 `expectError: { code: … }`）。**不可闭合的是「拒绝之后用户在选择器里看到那句话」**：一条合法场景要让选择器**列出**那一行、又让远端在选中时**拒绝**它——列出要求该 `provider/model` 出现在主机 `llm.listProviders()` 里，而 `session/model-unavailable` 只在它**不在**那份列表里时才产生。两者互斥。

  **两条绕过的路都试过并失败。** 断开主机后点选择器：断连时远端目录是空的，客户端渲染自己的空态，根本没有可点的行——**断连把可选项一起拿走了**。让主机广告一个它随后拒绝的模型：那是篡改主机。

  覆盖分两层，两层都记下来是为了下次不必重试：**服务层**由 `model-selection-refused` 覆盖；**文案层**（被拒的选择在用户的语言里说出来、触发器不动）由 `packages/local-plugin/test/client/model-catalog-merge.test.ts` 的 `reports a refused pick in the user’s language and leaves the trigger alone` 覆盖。

  `ui.text` 的 `includePortals` 仍然保留并已在机制层验证过，因为它解决的是「portal 里的句子读不到」这个真实缺陷，而且它**现在有了合法场景**：`session-archive-refused` 读的那句「远端会话没能归档」就是一个 portal 里的 toast，`session-model-refused-ui` 读的是模型菜单里那句。机制层那一条是 [`ui-verbs.test.mjs`](../../scripts/acceptance/ui-verbs.test.mjs)：它用一个**真实 Chrome**页面把三件事钉住——portal 里的句子在不开选项时**读不到**、开了之后**读得到且排在 `limit` 之前**、以及 portal 不会漏进一次没要求它的读。本机没有 Chrome/Edge 时它以**可见的 skip** 说明原因，因为一个从没被执行过的 skip 与一个假的通过没有区别。

- **归档失败时那一行留在列表里**——**已覆盖，由 `session-archive-refused` 证明**，而且用的是一次真实故障。它原先被记成「判定为不可达」，理由是「远端 `archive` 返回错误而连接仍然活着」这一半走不到；那个论证只对了一半——它证明的是**那一种**失败不可达，而不是归档不会失败。真正会失败的是连接：`archiveRemoteFor` 经 `#withClient` → `#requireClient`，主机不在就是 `host/not-connected`，而用户会遇到的正是这一种。

  所以场景断的是**连接**，不是路由：把主机放下、按 `Ctrl+Alt+A`、断言 toast 里那句话与那一行**都没有变**，`host.connect` 之后同一个动作成功。前后两半缺一不可：只有拒绝那半，证明不了被拒的是连接而不是这个动作本身；只有成功那半，`session-archive` 已经覆盖了。

  **`fault.fail-route` 仍然不做，而它现在连「替代品」都不需要了。** 它要在远端 agent 里开一个「某条路由必定失败」的开关，读法只有两种：加一条谁都不用的诊断路由，或让它读一个只有测试会写、生产二进制里为测试存在的文件。两者都是为测试改产品，而且换来的是一条关于产品**产生不出来**的状态的断言。断连不同：它是真实可达性故障。

  这条路顺带修出两个真实缺陷，两个都读作「什么都没发生」：断连时 `canArchiveRemote()` 读的是被断连清空的 `hostInfo`，于是归档被拒成 `error.remoteArchiveUnsupported`（「请更新远端 agent」）且**不排通知**；取消归档更糟——同一个 `false` 被当成「agent 不支持」，于是**只取消本地归档**，远端仍归档着、仍拒绝每一步模型调用。现在两者都按 `host/not-connected` 处理：归档照常转发并带着「请检查远端连接后重试」拒绝，取消归档**失败关闭**、什么都不写。

## 这张表和别处的关系

- `internals/architecture.md` §4 收**边界**（改不动），§5 收**决定**（不改）。
- `internals/` 下其余页面描述**当前实现**，不列待办。
- `contributing/acceptance.md` 回答「怎么跑、怎么读、怎么加一个场景」；**这里**回答「哪些行为今天没有机器证据」。一条待办关闭时删行；一条覆盖缺口被覆盖时，把它从缺口列表移到覆盖归属表。
- 如果一条待办曾是一个机制页上的断言，关闭时改那里。

相关页：[acceptance.md](acceptance.md)（怎么跑验收、怎么加一个场景）、[pitfalls.md](pitfalls.md)（已经修掉的坑与明知的未做项——那些**不是**待办，别在这里重开）、[testing.md](testing.md)（每一层验证怎么跑）、[architecture.md](../internals/architecture.md)（边界与决定的出处）。
