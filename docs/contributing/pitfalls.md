# 踩坑记录与历史决策

这页收三类东西：**已经修掉的坑**、**量过又推翻的结论**、**被否掉的替代方案**。`internals/` 下的机制页只写当前实现——读一页就知道系统现在长什么样，不需要先读一遍它是怎么长成这样的。动某处之前先在这里查一眼：它可能已经被人试过，代价写在下面。

每条尽量给四样：**当时看到什么**（症状）、**根因**、**现在守在哪**（代码位置或门禁）、**谁在守**（测试或检查）。缺最后一项的条目仍然成立，但它靠的是注释与下一个读它的人，改到相关代码时更要留意。

## 本页怎么读

下面每条都尽量给四样：**当时看到什么**（症状）、**根因**、**现在守在哪**（代码位置或门禁）、**谁在守**（测试或检查）。带着目的读更快：

| 你正要动的东西 | 先看这组 |
|---|---|
| 写或改一个单元测试 | [测试与 CI](#测试与-ci) |
| 打包、升版本、发版 | [打包与发布](#打包与发布) |
| 连接、部署、远端 agent | [连接与安装](#连接与安装) |
| 镜像的读路径（事件、轮询、压缩） | [读取方向：远端事件到本地会话](#读取方向远端事件到本地会话) |
| 镜像的写路径（提示、队列、审批） | [写入方向](#写入方向) |
| `mirror/service.ts` 的规模与拆分 | [结构与度量](#结构与度量mirrorservicets) |
| 想用一种「更干净」的替代方案 | [被否掉的替代方案](#被否掉的替代方案)——它可能就在这里 |
| 想加一个明知的未做项 | [明知的未做项](#明知的未做项) |

## 测试与 CI

### 单元测试构造的事件，是真实点击从不产生的那个形状

`link-forwarding.test.ts` 当时有二十多个用例覆盖「点一个 loopback 链接会怎样」，全部通过，而那个功能在真实转写里**从未工作过**。原因是每个用例都自己造事件，并把 anchor 直接放进 `target`：

```ts
const anchor = new StubElement({ href })
const event = { …, target: anchor, preventDefault() {…} }
```

真实点击从不产生这个形状。转写渲染在 shadow root 里，而跨过边界的点击在 `document` 级监听器看到时已经被 **retarget** 成宿主元素——`event.target.closest('a[href]')` 找的是宿主的祖先链，永远找不到那个 anchor。处理函数在第一个守卫处返回，浏览器照着 `target="_blank"` 打开**原始**远端地址 `http://127.0.0.1:<remotePort>/`，在这台机器上什么都没有，而界面上没有任何错误。

**它是怎么被找到的**，因为没有一条单元测试可能找到它。当时的做法是在真浏览器里点一下，然后看三条可观测的事实是否在同一时刻出现——

- capture 阶段的监听器从未 `preventDefault`；
- window 级的 **bubble** 监听器**仍然触发了**（如果 `stopImmediatePropagation` 跑过，它不可能触发）；
- `host/ports/publish` 一次也没被调用（`publishPort` 是唯一的 `await`，没被调用说明 `open()` 压根没进）。

**那条一次性探针后来有了场景。** `link-forward-click` 最初只证明**隧道那一半**——锚点渲染成 `target="_blank"`、`href` 精确等于远端地址、发布之后本机确实服务那个端口；现在 `ui.popup` 在点击前等待弹窗，并读取占位窗口被改写到本机地址之后的 URL 与正文，所以上面要求的三条观测（拦截器跑了、导航被压下改写成当地地址、发布发生了）都由同一个真实点击证明，重复点击的地址稳定性由 `sameAsPrevious` 与 `state.view.forwardCount` 断言。这一条不再是人工验收项。

而 `host/session/mirror` 在九次轮询里对同一个 id 一致地答出了主机，所以不是缓存里那个 `null`。四条候选死掉三条之后剩下的那个，就是「处理函数没跑」。

**点击在真机上还是没跑：Cordis 的 `inject` 闸。** 场景把真实点击喂进页面之后，弹窗里仍然是原始的 `127.0.0.1:<port>`，同时浏览器报 `cannot get property "sidebarRight" without inject`。处理函数在 `preventDefault()` 之前调用 `readCarrier`，那里按属性读 `ctx.sidebarRight`；`sidebarRight` 不在这个插件的 `inject` 列表里，Cordis 对未注入服务的属性读取直接抛，而测试里的上下文只是个普通对象，从不抛。改成 `ctx.get('sidebarRight')` / `ctx.get('sidebarRightTabs')`，并把替身的直接属性读取也做成会抛的 getter（`link-forwarding.test.ts`）。

**现在的规则**：一个需要「事件从哪来」的用例，必须有一个**retarget 过**的分支——`a click that crosses a shadow boundary` 交给事件一个 `composedPath()`，其中第一个元素是 anchor 而 `target` 是宿主。它在修复前失败、修复后通过（`82ef1f4`）。上下文替身同样要保留 Cordis 的 `inject` 契约：未注入服务的属性读取会抛，只有 `ctx.get(...)` 返回 `undefined`。这条规则比「多点一测」更具体：**替身要复现的是被观测对象的形状，不是它最方便的那个形状**。

### 镜像门面的 ctx 少了 tools，DSH 的 Timeline 监听器否决了新建会话

**当时看到什么**：在装有 `@deepseek-ai/dsh-timeline` 的桌面 profile 里，点「新会话」或页面初始恢复会话时报 `gateway/internal: failed to create session: Error: cannot get property "tools" without inject`；只装 dsh-waypoint 的隔离沙箱里新建会话正常。

**根因**：DSH 0.3 的 Timeline 在 `agent/created` 与 `tools/change` 时遍历 `ctx.agents.list()`，对每个它拥有的 Agent 调 `agent.ctx.tools.restrict({ deny: [...] })`。镜像门面（`RemoteMirrorAgent` / `LazyRemoteMirrorAgent`）的 `ctx` 由 `createScope(ctx, this)` 从插件根上下文派生，继承的是插件的 `inject` 依赖表；根 `inject` 没有 `tools`，于是 Cordis 的属性读取直接抛错，`agent/created` 的串行监听器失败否决了会话创建。

**现在守在哪**：`packages/local-plugin/src/mirror/agents.ts` 的 `agentScopeContext` 从 DSH `AgentLoop` 服务的上下文派生门面 scope——原生 Agent 的 scope 也从这里派生，因此门面自动继承 DSH Agent 运行时的完整依赖表（`tools`、`systemPrompt`、`llm`、`sessionProjections`、`sessionData`、`agents`、`sessions`），不再需要在插件根 `inject` 里逐项追着 DSH 内置监听器补服务；`packages/local-plugin/src/index.ts` 的根 `inject` 声明 `agentLoop` 以保证该服务在首个门面创建前就绪。`packages/local-plugin/test/node/mirror-facade-agent-scope.test.ts` 用真实 Cordis 上下文复现 `agent.ctx.tools.restrict` 的读取。

**谁在守**：该 node 测试；真实宿主验证在隔离 repro profile（启用 Timeline 与 computer-use-win）里新建会话成功。

### 一个没有判定检查的套件才可能返回 0

`acceptance.md` 的判定机制设计得对：没有证据的 `met` 被拒、引用的产物必须存在、失败优先于悬而未决。问题不在机制，在**用法**——六条判定检查里，四条问的是产品已经在发布的事实（那行是不是绿的、菜单里有没有行、终端在不在远端、重复发布是不是同一个端口），而每一条都让整趟运行停在 `awaiting-judgement`，`suite.mjs` 把 4 折进 3，于是**带判定检查的场景永远不可能让套件返回 0**。

**现在的规则**：判定是最后手段，写之前先问「产品把这件事发布成什么可观测的形态」。五条被换成精确断言之后，「全绿」第一次成为一个机器能给出的答案；余下那条原生文件选择的场景后来被**整个删除**（连同 `gate` 与 `keep-alive` 那套「停下等人」的语义；`--resume` 本身留着，它现在只用于把一份判定折进已经跑完的运行），因为它需要人在中途操作，而那不叫覆盖——见 [open-items.md](open-items.md#验收覆盖的缺口) 的「人工验收」一节，那里现在写的是**人工验收步骤**，不是代码。核对现状：`scripts/acceptance/scenarios/` 里没有任何场景声明 `judged`、`gate` 或 `manual`，[acceptance.md](acceptance.md) 也把 `awaiting-judgement` / 退出码 4 记为保留枚举。

### 需要人中途操作的检查，不要写成场景

这条是上面那个删除的完整理由，值得单独记。`desktop-attachment`（该场景文件现已删除）曾经声明 `"gate": "keep-alive"`：运行停在那一步、把桌面应用留着、由人在系统文件对话框里选一个文件，再 `--resume` 跑 gate 之后的断言。它从未在无人值守的情况下通过过——**每一次套件运行都是 `awaiting-judgement`**，而 `suite.mjs` 折出来的结论永远低于绿。

那条路径本身也是坏的，三处同时，且都只在真机上暴露：

- 子进程的 stdout/stderr 接在本进程持有的 `createWriteStream` 上，`finish()` 的 `process.exit` 之后子进程下一次写入就 EPIPE，应用自己退出；
- Windows 上子进程没有 `detached`，于是它随父进程一起被杀；
- `--resume` 里根本没有步循环——gate 之后的步在结构上无法执行，而 `resume.json` 也没记下重新附着所需的 endpoint。

三处都修好、探针证明应用能在父进程退出八秒后仍答 `/json/version` 之后，结论仍然是把这条场景删掉：能力可以修，**「等人」这件事修不掉**。

**现在的规则**：一条需要人在中途操作的检查，**一行代码都不写**——不留场景、不留 `manual` 标记、不留 `gate` 语义。它归入 [open-items.md](open-items.md#验收覆盖的缺口) 的「人工验收」一节，写成用户直接操作界面的人工验收步骤。两个 `desktop` 修复作为孤立的好改动留下，理由见 `drivers/desktop.mjs`：shell 把地址交给系统浏览器之后，一次运行要重新附着一个新窗口，两处都需要。

### 一条写了两遍而没人执行的规矩

「一次验收运行必须在隧道两端测量同一个构建」曾写在 `AGENTS.md` 里，而**没有任何东西执行它**，所以它成立的时长恰好等于操作者下一次重读那一页之前。它的失败是静默的而不是红的：插件来自本 checkout，agent 却是另一个 DSH 客户端最后推上去的那份，于是两半之间的协议漂移在报告它的那一半读成产品缺陷——而那个运行看起来完全正常。

**根因**：它当时是一条**偏好**，不是一条**判据**。「先确认两端是同一个构建」没有说清比较哪两个文件，所以谁也写不出代码；而最容易想到的那个文件（`agent.json`）恰好是错的。

**四处容易实现反的选择**，每一处都是这条门禁今天取的那个形状：

- **判包，不判 `agent.json`。** 状态文件记的是「装的时候是什么」，另一个客户端重连会把它改写；磁盘上那个 tarball 才是它对账时推的构建。两处都读，但只有包作准，状态文件对不上只报 warning。
- **期望值取自插件归档，不是 `assets/` 目录。** 驱动装的是最新的 `packages/local-plugin/*.tgz`，插件推给主机的是**那个归档里**的 agent 条目，版本从条目名读。`assets/` 会随 `pnpm build` 刷新，而只有 `release-plugin.mjs` 才把插件重新打一遍，所以「重 build 但没重打包」的 checkout 带的是上一份 agent——拿 `assets/` 去比，恰好会把这种构建判成干净的。
- **由运行器填，不写进场景文件。** 一个环境事实属于**这次运行**，而不属于碰巧注意到它的那个场景；写进每个场景，等于让同一个常量在几十个文件里各自漂移。场景自己写仍然优先（钉一个旧构建是它唯一合法的用法，且会以 `scenarios.lock.json` 的 diff 进评审），写 `false` 是「测部署本身」的退出。
- **`autoProvision: true` 降级为 warning，而其余形状一律拒绝。** 那种运行按设计会在连接时把 agent 对账成这个构建，所以旧包不是它将测量的事实，而是它将替换的事实；保留拒绝会让唯一能自愈的形状变得不可用。harness 默认的 `autoProvision: false` 不在此列：那里这一趟什么都不装，旧 agent 会旧到底。

**现在守在哪**：`certify()`（`scripts/acceptance/env.mjs`）在**任何步骤跑之前**拒绝不匹配的主机，`bundledAgentIn`（`scripts/acceptance/package-contract.mjs`）负责从归档条目读出期望值；`run.mjs` 把它填进 `requires.agentVersion`，并在每份 verdict 里留下 `package.agent-build`（checkout 没有产物时是 `skipped` 而不是 `pass`——「没有产物」不是「产物一致」），`env-certify` 场景另有一份 `env.certify` 步的 `core.agent-build`。

**谁在守**：`scripts/acceptance/env.test.mjs` 逐个形状钉住（包不同 → 拒绝；没有归档 → 拒绝而不是空比较；从未装过 → 拒绝；归档读不出 → 拒绝而不是比较；`agent.json` 不同 → 只 warning；`autoProvision: true` → warning；默认值仍然拒绝；场景没声明就完全不比），`package-contract.test.mjs` 钉住「归档优先于 `assets/`」与「名字就是版本记录」，`scenarios.test.mjs` 钉住任何场景改动都会出现在锁的 diff 里。

### 宿主提供的输入形状让两边都绿

1.4.0 那次发布是这么过去的：`mirror-subagent-start.test.ts` 拿 `test.record.anchor` 断言目录翻译，而它在 Windows 机上形如 `C:\…`、在 CI 上形如 `/tmp/…`，于是本地跑证明的是盘符那一种形状，ubuntu 跑证明的是 POSIX 那一种。两边都绿，而规则只对 POSIX 客户端是坏的，只有 CI 那台机器看得见。

**根因**：答案取决于平台拼写，测试却从宿主读拼写。**现在的规则**：把平台当**参数**传进来，不读 `process.platform`。`mirror-path-decisions.test.ts` 就是这样从 Windows 上证明 POSIX 锚点形状的，`remote-path.test.ts` 与 `remote-agent-adapters.test.ts` 早就对两个路径模块这么做。

### 36 个测试文件从未进过任何 `tsc` program

`protocol`、`remote-agent`、`installer` 三个库包此前都只 `include: ["src"]`，测试靠 `tsx` 在运行时剥类型。补上各自 `tsconfig.test.json` 的当天就暴露出 6 处夹具漂移（漏传 `pnpmVersion`、给 `renderSystemdUnit` 传它不接受的字段、三处未使用的 import）。

**现在的规则**：`local-plugin` 按世界分成 `tsconfig.test.json`（`include: ["test/node", "test/support"]`，继承 Node 基础库、无 DOM）与 `tsconfig.test.dom.json`；`protocol`、`remote-agent`、`installer` 三个库包各有一个 `tsconfig.test.json`，现在都在 `include` 里同时带上 `src` 与 `test`，且都被各自 `package.json` 的 `typecheck` 脚本执行——一个没人跑过的工程和没有工程是同一种绿灯。库包的 `include` 必须带 `src`，否则 `src/index.ts` 的 `declare module` 增强不在程序内，`ctx.webServer` 会凭空不见。**门禁实际守到哪**：`scripts/check/check-test-projects.mjs` 从 `pretypecheck` 守 `local-plugin` 的两个世界（目录归属、`include`/`exclude`/`files`、工程被执行），并对三个库包检查 `tsconfig.test.json` 存在、覆盖 `test/` 下每个 `*.test.ts`、且被 `typecheck` 执行；它**不检查**库包的 `include` 是否仍带 `src`，`check-test-projects.test.mjs` 也没有 `simpleModeProblems` 的用例。这一半目前靠配置本身与评审，是待加固的守卫缺口（见文末「核对遗留」）。

### 一个没人调用的类，三份文档写着它承重，三个单测全绿

**看到的**：`mirror/event-projector.ts` 里的 `ProjectionTables` 声称是「`lastSeq` 唯一前进的地方」，而生产侧对它零引用，service 另有 `#advancePosition`、`#skipEvent`、`#adoptSnapshotSequence` 三份实现，且责任不同：类在自己内部写 `remoteToLocalSeq`，service 则在 `#appendEvent` 里写，位置推进在追加之后。

**根因**：三份机制文档把它写成承重结构，加上三个单测全绿，于是没有人删。测试证明的是一个不被调用的类能正确移动表，而不是这套机制正确。

**现在守在哪**：`mirror-projection-lock.test.ts` 从事件计数与持久化位置断言行为，从不经过这个类。类已在 `6b2c78c` 删除。

**谁在守**：`test/node/mirror-projection-lock.test.ts`。

### 故意 `unref` 的定时器把整个文件取消

预载 `keep-alive.mjs` 之前，产品故意 `unref` 的定时器在测试里从不触发，事件循环被排空，`node --test` 以「Promise resolution is still pending but the event loop has already resolved」取消**整个文件**——那就是「CI 红、本地绿」当时的样子。

**现在的规则**：每个包的 `test` 脚本同时带 `--import …/keep-alive.mjs`、`--test-force-exit` 与 `--test-timeout=30000`，三者共存才安全：撑住循环、跑完照样退出、永不 settle 的 promise 按用例名失败。

### 手工装的远端 profile 让每次 resume 都失败

验收运行会在认证阶段拒绝手装痕迹，规则与症状见 [acceptance.md](acceptance.md#为什么环境必须先被认证)；这里只记它变成规则的那一句：agent 只经 pnpm 由 `provisionRemoteAgent` 安装，`ensureInstalled` 每次连接探测 `node_modules/@deepseek-ai/` 与 `package-lock.json` 这类手装痕迹并告警点名主机。解析与探针纯函数有 `hand-installed-profile.test.ts` 钉住；`#warnAboutHandInstalledProfile` 在 `ensureInstalled` 里真正发 warn 的那一步没有独立行为用例，只有代码路径。


### 把 `lib` 的 `DOM` 开给 Node 工程

`test/node/` 与 `test/client/` 是按世界切的类型工程。给 Node 那侧开 `lib: DOM` 能立刻让一个放错目录的文件变绿，同时把这唯一一道「host 代码里不许出现 `document`」的守卫关掉。

**现在的规则**：目录就是归属——Node 工程报了一个 DOM 名字，说明文件放错了目录。`check-test-projects.mjs` 拒绝落在两个目录之外、以及不再命名它所读世界的工程。

### 折叠的工作区分组里没有会话行，而选择器不会告诉你

一个场景只有在会话行**存在于文档里**时才能点它，而侧边栏把会话行渲染在展开的工作区分组内。折叠的分组里一行都没有。症状不是「找不到元素」那么清楚——`data-row-key` 是文档级选择器，所以只要**别的**分组开着，`ui.wait { row: "created" }` 就会成功，随后那次点击落空，`Ctrl+Alt+A` 于是作用在侧边栏当时选中的那个会话上。

这条花了三轮才定位，因为每一步单独看都「成功」：展开报 `clicked: true`、等行报 `appeared: true`、点击报 `clicked: true`、按键后出现「会话已归档」的提示、归档集合也确实从 7 变成 8。**唯一不对的是归档的不是这个场景创建的会话。**

三条一起修才成立：

- **展开按状态寻址**，不按名字：`[role="treeitem"][aria-expanded="false"]:has-text("<本场景自己的路径>")`。用 `:has-text("dsh-waypoint-")` 会匹配主目录里遗留的每一个测试工作区，`.first()` 展开的是「碰巧先渲染的那个」。
- **`Ctrl+Alt+A` 需要选区先跟上**。DOM 里行的 `aria-selected` 是即时更新的，应用自己的选中状态晚一帧。点击后立刻按键会归档「上一次选中的」，加一步截图（它换一轮帧）就稳定归档目标。探针里显式等 1.2 秒也是同样的效果。
- **被判归档的会话必须空闲**。一个正在运行的会话按归档不会归档——主机留着它。截图里看得见：转写写着「深度探索中，用时 1 秒…」、按钮是停止而不是发送。原来的 `session.await` 只等 `user/message`，那是主机**接受提示**那一刻写的，比模型答完早一整个轮次；要等 `turn/end`。

### 目标的轮次数字由模型决定，断言只能是方向性的

`session-goal-counts` 与 `session-goal-rounds` 会发 `/goal … Stop after one round.`，然后等 `turn/end`——到那时那一轮**已经跑完**。可第二步的断言是 `goalRounds: 0`、`goalRoundsStarted: 0`、`goalPhase: "active"`，也就是「刚创建、什么都没发生」。

四次运行里 `goalRounds` 是 1, 1, 2, 1。数字会动，因为它数的是**模型自己决定跑了几轮**，而那不是本仓库控制的东西。`goalRoundsStarted` 也不是同一个量：它取自**最后一次** `goal/change`，创建那一刻就是 0，无论之后跑了多少轮——实测 `goalRounds: 2, goalRoundsStarted: 0, phase: "active"`。断言 `goalRoundsStarted >= 1` 是在向主机索要一个它从不声称的字段。

这两个场景要证明的是标题里那句话，而它是**方向性**的：一次 `goal/change` 不得声称超过转写实际持有的 goal 源消息数。那就是 `goalRoundsShort: false`，它在每一次运行里都成立，包括那些因为写死数字而失败的行。于是断言改成 `goalRounds: { min: 1 }`（让不变量非空）+ `goalRoundsShort: false`，pause 那半段接受 `create|complete|pause`——一个自己跑完的目标不能暂停，`/goal pause` 会答「not valid for the current state」。

### 一个断言写对了样子，却比不出东西

`fault.restart-remote` 结束前会数一遍主机上的 `dsh web` 进程，看有没有**别人**在同一个 `DSH_HOME` 上又起了一个，`core.exclusive` 就把那个数断言成 0。这条检查的意义写得很清楚（另一个开着 `autoProvision` 的客户端看见主机死了会起它自己的），文档也专门讲了一段，审计时读起来毫无问题。

它从没失败过，因为比较写错了对象：它把每个进程的 `DSH_HOME` 和一个叫 `$DSH_HOME` 的变量比，而那段 `bash -s` 只设置了 `WP_HOME`。变量名眼熟——插件自己就用 `DSH_HOME`——所以写的时候看不出问题；运行时另一边是空字符串，**每个**进程都和它不相等，于是重复数恒为 0，任何主机上都报「独占」。

**现在的规则**：这类"只能通过它自己的产物才能验证"的检查，在不进真主机的层上钉住它**生成的文本**，而不是钉住它的语义。`scripts/acceptance/verbs/fault-verbs.test.mjs` 就是为此存在的：它 import `restartRemoteScript()`、断言比较的是 `$WP_HOME`、且 `$DSH_HOME` 不再出现在那条比较里。这是唯一不需要两台互相配合的客户端就能防住它的形状——一个语义级测试无论如何写都得先有两台真主机，而它会在那之前一直绿。**残留条件**：`restartRemoteScript()` 的重复扫描靠 `pgrep -f "dsh web"` 加读 `/proc/$q/environ` 取 `DSH_HOME`，脚本没有平台分支；macOS 没有 `/proc`，在 macOS 真主机上跑 `fault.restart-remote` 时该计数会再次恒为 0。当前因 agent 的 `describeLiveSquatter` 已拒绝同 home 的第二进程，这个检查降为观察者；若支持 macOS 验收宿主，需要改用 `ps eww`/`lsof` 之类的读法。

**同一类错误的第二种形状**：检查本身对，但**读它的人**不存在。`forward.publish` 一直在算 `sameAsPrevious`，场景却没人断言它，于是"重复发布幂等"这条性质在文档里成立、在 verdict 里不存在。判据是一样的：主张要能在某一条 check 里被指出来，否则它只是散文。

### 一个只被本地一侧证伪过的缺陷，根因在「选错了模型」而不在转发

验收跑到过一条症状：附件 chip 与说明文案都在本地转写里，远端会话却**一个提示也没收到**。这条走了五轮，中途被两个错结论耽误过，两个的形状都值得留着。

**当时看到什么。** 场景点工作区行上的 `+` 拿到一份 `LazyRemoteMirrorAgent` 草稿，拖进一个文件、发送。本地一切正常；远端会话日志只有三个事件（`permission/preset`、`sandbox/mode`、`approval/policy`），`promptCount: 0`、`attachmentParts: 0`，而**本地与远端都没有一条 error 或 warn**。在 `#sendPrompt` 周围加的探针**一行都没打印**。

**两条弯路，都是「读到一个能解释症状的分支，就当成它被执行了」。**

- **「`sendSession` 抛错并被静默吞掉」** —— 在 DSH 客户端源码里读到一处 `throw` 就当成了根因。被自己新增的浏览器控制台采集当场否证：`browser-console.json` 是空的。
- **「`canAcceptDrop` 为假」** —— 一路追到 `useAccess('fileUploads/upload')`，推断它拒绝拖放。真机截图显示附件卡片就在输入框里（`attachment.txt · TXT 82B`），**那门是开的**。

探针为什么一行都没打印，答案也不是「代码没执行」：`agent/pre-step` 上的提拔钩子第一行就把 `RemoteMirrorAgent` 与 `LazyRemoteMirrorAgent` 直接 `return next()`，所以 `#promoteNativeDraft` 对草稿**根本不会被调用**——它是「原生会话被拖进镜像工作区」那条路的处理器。那段代码在正确执行中被绕过了。

**根因。** `#createBlankSession` 调 `#blankSelection(host.id)` 拿到一个选择，交给草稿的 `options`，**却没有写进 `PendingBlankSession.selection`**。物化时 `selectionForBlank` 读到 `undefined`，回落到 `this.#defaultSelection()`——**这台机器**的默认模型。把它转发给主机，主机拒绝：

```
LocalError: remote agent: model deepseek-official/deepseek-flash is not available on this remote host
```

这条拒绝发生在 `#applyDraftSelection` 里，而它排在 `#applyDraftPermission` **之前**，于是整条物化在这里中断；`#deliver` 的 rejection 走 `#reportBlank` → `reportBlankFailure`，那条 warn 在默认日志级别下不可见，**两侧都没有可读的证据**——这就是它活过几轮的原因。

**现在的规则。** 两处一起改（`mirror/service.ts`）：`#createBlankSession` 把选择记进 `pending.selection`（`UNSTATED_SELECTION` 除外，它是「不转发」的占位）；`#blankSelection` 的**顺序**反过来——先问**主机自己的**目录，本机默认只作兜底。这个值不是显示用的默认值，而是一个要发给主机、由主机校验的选择，所以主机才是唯一权威：先问本机，等于让一台机器替另一台决定它能跑什么。

**谁在守。** `lazy-session.test.ts` 的 `the selection a draft was opened under` 断言草稿带的是**主机报的**路由（撤掉修复时变红）；`mirror-draft-handoff.test.ts` 与 `remote-rename.test.ts` 的顺序断言各多了一句 `selection:`。修复当时的真机判据（历史实测）在 `native3` 上量到 `promptCount 0→1`、`eventCount 3→17`、`attachmentParts 0→3`；当前 `attachment-roundtrip` 场景只断言 `session.await` 找到消息与 `attachmentParts: { min: 1 }`，没有把 17/3 写死，也不再断言 `promptCount: 1`。

**这一轮顺带补了两件观测。** harness 过去完全不看浏览器控制台，于是客户端异常在产物里是**零证据**；`drivers/page.mjs` 现在采 `console.error`、`console.warning`、`pageerror`、`requestfailed`（有界 300 条），`run.mjs` 写成 `browser-console.json`。`ui.drop` 过去只断言三个 drag 事件被派发，那个值在拖放**被忽略**时同样为真；它现在读附件卡片（`data-composer-chip` 只由 Lexical 的行内 chip 写，附件卡片是编辑器外的兄弟元素，所以早先按它去找是错的）。

**还有一条方法论上的**：前两次诊断运行实际装的是**前一天打的 tarball**——跑了 `pnpm build` 却没重跑 `release-plugin.mjs`，于是探针一行都没出现，而当时读成了「路径没走到」。每次真机运行前确认 tarball 的 mtime 晚于源码，这条现在是 `package.fresh-archive` 检查。

### 一次验收运行的现场记录（2026-12，两轮）

这一条不是规则，是**交接记录**：一次套件跑完之后，哪些是产品缺陷、哪些是主机状态，以及重跑时容易踩什么。它会被下一次运行覆盖，所以只留结论，不留过程。

**已修的两条产品缺陷**（都留在这里是为了记住形状，不是因为还开着）：

| 缺陷 | 位置 | 证据 |
|---|---|---|
| 审批服务名写成 `userApproval` | 九处全部改为 `approval`（`remote-agent/src/service.ts` 两处、`local-plugin/src/remote/namespaces.ts`、`local-plugin/src/index.ts`、三个测试夹具） | DSH 注册的是 `approval`：`#canSetApprovalPolicy()` 曾恒为 false，于是 agent 不公布 `session.approval`、`installMirroredApprovalPolicy` 静默返回空 disposer。两个方向都有断言，都验过在旧名字下会红 |
| 空白会话的首条提示回退到硬编码 provider | `#blankSelection`（`22101a1`） | 同一次提交把 harness 的 `needsProvider` 门禁也删了——那道门只为此回退而存在 |

**重跑时的四条**：一个 `dsh web` 一个 home（`env.certify` 会明确报出来）；tarball 必须比 `src` 新；远端 agent 要是这个 checkout 的构建；`autoProvision` 要关。前三条各有自己的检查，第四条是操作者的事——另一个客户端重连会把 agent 换回它自己的构建。

**两轮的数字，别当成对照**：`m5` 在 43/44 时中止（`permission-preset` 等三条后来确认是断言写错或主机不可用）；`rerun2` 44/44 跑完、`40 pass / 3 fail / 1 environment-invalid`。剩下的两项都不是插件的缺陷：`blank-promotion` 是环境认证这一层的 `environment-invalid`，`attachment-roundtrip` 是上面那条已修的问题。**把这两个数字写在这里是为了让下一次不必重读日志，不是为了让你据此判断今天的代码**——要判断就跑一遍。

## 打包与发布

### 装好的 tarball 必须活得比 checkout 久

`dsh plugin add` 把它拿到的 spec 记进 profile 的 `package.json`，pnpm 在需要重新落盘这个包时会解析那条记录。一个指向 checkout 的路径恰好工作到 checkout 被删除为止，然后每一次重新取文件的安装都以 `ERR_PNPM_TARBALL_READ_LOCAL_TARBALL` 失败——用户看到的是**插件市场什么都装不上**，而原因是一个早就被删掉的目录。

它特别难认，因为热的 pnpm store 不读 tarball 直接答「已经解开过」，于是 profile 继续工作，直到换 store、profile 被拷走或重置、或 store 被 prune。

**现在的规则**：`scripts/dev/install-local.mjs` 把 tarball 暂存进 `$DSH_HOME/waypoint-dev/<profile>/dsh-waypoint.tgz` 再装，`--repair` 清掉一条已经坏掉的记录。手改 `~/.dsh/profiles/<name>/package.json` 再 `pnpm install` 走不到 `reconcile` 那一趟，所以它不是替代做法。

### `pnpm install --lockfile-only` 不重新解析

它报 `Already up to date` 并把旧版本留在 lockfile 里，于是 `--frozen-lockfile` 对着一个陈旧的树通过。

**现在的规则**：升基线时删掉 `pnpm-lock.yaml` 重新生成，然后确认新版本计数非零、旧版本为 `0`。`scripts/dev/pin-dsh-overrides.mjs` 只重写 `overrides` 且从已装树重建，所以移动基线时要就地改版本号，别靠跑它。

### 三态查询：把「问不到」读成「没发布」

`npm view` 对 `absent` 与 `unknown` 都非零退出。谁把 `catch` 一律读成「还没发布」，就会在一条晃了一下的网络上走上发布，而 npm 拒绝覆盖同名版本——报错出现在操作者已经做完那件危险事之后。`dist.tarball` 的查询犯过同一个错：一个连不上的 registry 被等满十分钟，最后被报成坏掉的发布。

**现在的规则**：`scripts/lib/registry.mjs` 是这条判定的唯一一份，`release-preflight.mjs` 与 `publish-local.mjs` 都从它 import。空 stderr 不算 absence：命令失败了却什么都没说，是「没问到」。**两个消费者目前并不对称**：`publish-local.mjs` 走三态接口（`readRegistryVersion` / `readRegistryTarball`），`unknown` **立即中止**并原样打印 stderr，退出码 `UNVERIFIED_EXIT`（3）——与 1 分开，因为 1 意思是「重跑一次」，而 3 的意思是不许自动重跑；`release-preflight.mjs` 仍自建 `execFileSync` 查询并直接返回旧的二元 `{ published, failure }` 形状（`classifyViewFailure`），`unknown` 会打印 FAIL 并以通用退出码 1 结束，不会放行发布，但与这里的「退出 3」口径不一致。这一半是待改的 API 残留。

### 依赖范围只随被测的 0.3 线移动

依赖范围是 `>=0.3.0-rc.1 <0.4.0-0`。放宽到旧线或相邻预发布会让 npm 把可选 peer 解析到另一条线的最高版本，与当前安装树不兼容；同时移动 DSH、Cordis 与 schemastery 三个耦合 peer。

**现在的规则**：只支持 0.3 线。`peer-range.test.ts` 对两个 manifest 的 DSH 范围（`engines.dsh`、`dsh.compatibility.dsh` 与所有 `@deepseek-ai/dsh*` peer，统一为 `>=0.3.0-rc.1 <0.4.0-0`）在两个求值器下逐条钉住接受与拒绝的版本；它**不覆盖**同一句要求里另外两个耦合 peer 的范围字符串——`@deepseek-ai/cordis`（`>=4.2.0 <4.3.0`）与 `@deepseek-ai/schemastery`（`>=3.20.0 <4.0.0`）。当前两个范围本身一致，但这部分的守卫弱于文字。

### 页面用行号指代码

这条约束上线前实测过 `docs/internals/` 的 57 处引用：38 处已经不再指向旁边那个符号名，其中一处偏了 168 行、落在了一个 `}` 上。

**现在的规则**：写符号名，不写行号，`check-docs-links.mjs` 从 `pretypecheck` 拒绝带数字的引用，`CHANGELOG.md` 豁免（历史条目描述的是那次发布时的树，改它的数字等于改历史）。**守卫的覆盖面比规则窄**：`LINE_CITATION` 的正则要求 `.<ext>:123` 形状的完整路径引用，裸 `:123` 并不匹配；[development.md](development.md) 的「文档门禁」却宣称两种拼法都拒绝。当前 `docs/` 下没有实际的裸行号引用，属门禁缺口加文档夸大，需扩正则补测试或收回文档。

## 连接与安装

### profile 锁没有上限

`dsh plugin add` 会等 `<profile>/package.json.lock`，自己没有任何上限。于是上一次运行只要 pnpm 完了而进程没退出，之后每一次安装都会卡在「安装中」直到十分钟的 bootstrap 超时，而且一句话都不说。三台主机同时这样过：native1 1 小时 09 分、devcloud 1 小时 16 分、native2 20 小时 16 分，全部停在 `agent/unavailable`。抢锁的从来不是锁文件里那个 pid——锁记的是 `dsh plugin` 的 pid，真正不动的是它的 `pnpm add` 子进程（全线程 `epoll_wait`、零 TCP、`pnpm.log` 为 0 字节），所以只杀锁的 pid 修不好任何事。

**现在的规则**：两件事。其一，在宿主有真实 `timeout` 时，`dsh plugin add` 跑在 `timeout` 里（`PLUGIN_ADD_TIMEOUT_SECONDS`，300 s），它把子进程放进独立进程组、按组发信号，于是 pnpm 随 add 一起结束，不再有跑得比监督者更久的安装；超时以 `install/plugin-add-timeout`（`exit 32`）失败并说明可以重试。**已接受的支持边界**：宿主没有真实 `timeout` 时 `prelude.ts` 定义的 shim 只是直接执行命令，`script.ts` 只打印一句 `the plugin add is unbounded` 后照常调用，300 s 上限在这类宿主上失效，只剩下面回收与 60 s 报告兜底。这里刻意不再为它加 `setsid` 看门狗或第二条进程组管理分支：这类宿主仍可安装，缺少有界终止这件事写在 `packages/installer/README.md` 与 `docs/usage/operations.md` 里作为条件性保证，不为此再维护一套代码。其二，已经卡住的主机靠回收：锁的 pid 活着、命令是包管理器、锁比 `STALE_LOCK_MINUTES`（10 分钟）更老、且两次采样累计 CPU 没有变化时，停掉锁的 pid **和** `run.json` 里那个 pnpm，然后才删锁；任何一项判断不出来就不回收，退回等 60 s 后以 `install/profile-locked`（`exit 29`）点名 pid。逻辑在 `packages/installer/src/profile-lock.ts`。

**谁在守**：`packages/installer/test/profile-lock.test.ts` 在真实进程上证明「停掉的持有者被回收、在烧 CPU 的不动、新锁不动、不是包管理器的不动」；`host-plugin-lock-reclaim` 场景用真机证明一台被卡住的主机在连接时自己回到 `connected`。注意这份真实进程测试组需要 POSIX shell，在 Windows 本机上整组跳过；无真实 `timeout` 的宿主，其「有界终止」也没有测试能证明。

### 一次失败的 `cat` 不等于主机已死

发现阶段失败时，注册表里可能已经存着端口和 token。把这个失败当成主机已经不可用，会让一台好的主机在一次瞬时 SSH 错误之后要求用户重装。

**现在的规则**：`#resolveAgentEndpoint` 记一条 warn 并走缓存端口去连接；只有「重试还会得到同样结果」的安装失败才被记成永久失败，之后每次连接都以原始原因快速失败。精确说有两份名单：`PERMANENT_INSTALL_CODES`（Node/npm 缺失或不满足、服务停不下）与 `PERMANENT_NODE_CODES`（平台不支持、无下载器、校验失败），由 `isPermanentInstallFailure` 合并判断；健康检查路径是否停止自动重连另由 `isUnretryableAgentFailure`（鉴权、协议版本不匹配）决定。真实 SSH 抖动下「发现失败后走缓存端口」的效果没有单测，属于真机项。

### 重连预算按次数计时，而重启按秒发生

一台主机重启之后卡片停在错误态、再也不自己回来。当时的解释是「这台机器太慢」，于是把它记成一条运维注意事项：把 `provisionRetryLimit` 调大。

**根因**是那个预算量错了对象。`provisionRetryLimit: 3` 配 1 s / 2 s / 4 s 指数退避，总量约**七秒**；而一个冷启动的远端 `dsh web` 要十秒左右才写出它的状态文件。预算在那个它等的进程绑上端口之前就已经用完，于是每一次正常重启都落在「放弃」这一侧，而按次数的上限还在说「你只试了三次」。运维知道的事是「这台机器重启要一分钟」——一句关于时钟的话——而一分钟里能塞几次尝试取决于每次尝试本身多慢，所以次数不是任何人真正持有的那个量。

**现在守在哪**：预算换成 `reconnectWindowMs`（默认 120 000 ms），从**一段故障的第一次失败**起算，所以几次小抖动不会累加成一次放弃；逻辑在 `packages/local-plugin/src/reconnect-policy.ts`，`decideReconnect` 不再设尝试次数上界。窗口用完也不再是死胡同：主机进 `waiting` 并挂一个低频探测，回来就自己接上。**仍在树里的一处残留**：`packages/local-plugin/cordis.patch.yml` 的插件 bundle 配置块仍写着 `provisionRetryLimit: 3` 和「Automatic reconnect attempts…」的注释；[config.ts](../../packages/local-plugin/src/config.ts) 的 `Config` schema 已无此键且非严格（实测 `Config({ provisionRetryLimit: 3 })` 会静默保留它，`resolveConfig` 的结果里没有它，`reconnectWindowMs` 正常为 120 000）。它不影响行为，但是一份死配置，与「整个删掉了」矛盾，应删除该键与注释。

**谁在守**：`packages/local-plugin/test/node/reconnect-policy.test.ts` 钉住延迟、窗口起点、`windowMs=0` 不限与「没有次数上限」；`local.test.ts` 的默认值断言检查 `reconnectWindowMs` 为 120000 且解析结果不含 `provisionRetryLimit`——但这些测试并不读取 `cordis.patch.yml`，所以上面那处残留不会被它们报出来。

**留给验收层的一课**：`scripts/acceptance/scenarios/` 里曾有两个场景为补偿这个预算而设 `provisionRetryLimit: 8`。它们随预算改名一起删掉了——新预算按时间计，8 次这个补丁反而会把 120 s 错误地缩短。一个场景里的数字如果是在补偿产品缺陷，缺陷修好之后它不会自己变干净，只会变成一个更难解释的余数。
### 状态文件的形状不证明监听者还活着

`isAgentLive` 只读文档：`port !== null` 且没有 `stoppedAt`，就回答「有监听者」。这个判断在一台真实主机上把整个重连预算花在了一个死端口上——`agent.json` 记着 `port: 40023, pid: 749387`，而那个 pid 早已不存在、机器上没有任何 `dsh web`。被信号杀死的进程没有机会回头改写自己的状态文件，所以文件会**永久**描述一个已经不存在的监听者。

**为什么当初看着对**：`withStopped` 确实会写 `port: null` + `stoppedAt`，那是正常退出的样子。于是「有注记 = 已停」被当成完整判据，而它只覆盖了进程能自己走完关闭路径的那一半。

**被推翻的第二条假设**（同一次排查）：优雅停机**必然**留下那条注记。也不是。`dispose()` 挂在 Cordis 的 effect 上，`SIGTERM` 未必走到它——实测 `port: 39927, stoppedAt: <none>`，进程照死不误。所以停机有两种形态，两种都必须能恢复。

**现在的规则**：形状与存活分开。`isAgentLive` 保持只读文档（它判断不了别的），`isAgentReachable(state, alive)` 要求**主机自己**用 `kill -0` 回答 pid 还在不在，探针（`discoveryWithLivenessCommand`，`packages/local-plugin/src/ssh/probe.ts`）把答案作为 `ALIVE=` 行带回并据此报 `agent/stopped`——那是「装了但没在跑」，走重启而不是重装。相关文档已略滞后：[connection.md](../internals/connection.md) 的发现伪代码仍写 `!isAgentLive(parsed)`，`packages/protocol/src/discovery.ts` 的 JSDoc 引用了不存在的 `agentStatePidAlive`，实际是 `isAgentReachable(parsed, pidAlive)`。

**谁在守**：`test/node/agent-probe-codes.test.ts` 钉住两个谓词的差别；`host-restart-graceful` 在真机上跑**没有注记**的那一种形态，并断言 `pidChanged` 且 `agentVersionUnchanged`（换了进程、没换构建）。

### 另一个 DSH 客户端会在故障场景里抢同一台主机

不是代码缺陷，是这类测试的固有性质，但踩了两次：故障杀掉 agent 之后，一台开着 `autoProvision` 的桌面客户端会立刻按**它自己的** bundle 重连，把主机拉起来又改回去。于是一次「重启恢复了没有」的测量，量到的是客户端的行为。`native3` 的生产 `~/.dsh` 就是这样，换一台主机也没用——每台可达测试主机都跑着生产 home。

**现在的规则**：重启类场景自带一次性远端 home（`remoteDshHome` 指向 `/tmp`，`agent: false` 让第一次 `host.wait-connected` 去部署），不要靠生产 home；agent 自己也拒绝在同一 `DSH_HOME` 上当第二个进程（`describeLiveSquatter`），所以「两个进程一个 `agent.json`」现在起不来，而不是事后数出来。

**留给验收层的一课**：这类冲突不会表现为一条清楚的错误，而是表现为**假绿或假红**——`host.wait-connected` 曾在停机后 8 ms 就报 `connected`，因为它信了缓存的相位。所以那个 verb 现在要三样：相位是 `connected`、本地隧道端口在、以及主机上的 `/health` 真的答 200。

## 读取方向：远端事件到本地会话

### 按位置重建序号映射

有两个决策要那张「远端 seq → 本地节点」的表：一个 fork 边界，一个压缩检查点。一次重新挂载没有运行时，所以它过去按位置重建这张表——`local[i] ↔ remote[i]`，套在同一份快照上——而那只有在两份日志长度与顺序都相同时才对。它们从来不相等，而失败是静默的：替换删掉了错误的历史，或者 fork 落在一个无关事件上。两者都不报错，都只是「结果不对」。

**现在的规则**：表随记录持久化（`mirror-windows.json` 边车），恢复时把每一对与**两份**日志核对——那个远端 seq 上的远端事件类型，以及它声称的本地 seq 上的本地事件类型——并缩到快照窗口仍能证明的部分。一处不匹配就丢弃整张表，因为一处错误意味着序列假设本身就错了。

### 每次轮询都重建映射

「既然每次轮询都拿到快照，那就每次重建」的失败点在**两次轮询之间**：一次 `/compact` 或一次 fork 可能落在两次快照之间，而那时重建出来的表只覆盖刚刚那份快照，证明不了那个区间——代价是一次丢失的压缩卡片或一次被拒的 fork。

**现在的规则**：持久化的表覆盖「镜像真正见过的事件」，那比「最近一次快照」更接近这两类决策需要的范围；够不到的范围由既有的「打开会话再试一次」路径拒绝，绝不近似。

### 事件 data 里的序号也要随镜像翻译

打开镜像会话时，网关报 `SessionFormatError: title messageSeqs must name an earlier event`，工作区直接加载失败。日志本身并不缺内容：远端日志的标题事件在 `data.messageSeqs` 里记着远端 `user/message` 的 seq，镜像丢弃注入上下文、又在本机追加标题 pin 之后，本地序号已经整体错位；回放只翻译了 `surfaceOp`、`sourceEventSeqs` 与 `command/done.sourceEventSeq`，这些写在 payload 里的同日志引用被原样留下，于是标题引用了无关事件或它自己。同一类引用还在 `compaction/summary`、`compaction/prune` 的 `shadowedRange`/`shadowedSeqs` 与 `image/offload` 的 `targets[].seq` 里；压缩补全如果先于 shadow 区间落盘，也会把远端编号写进本地摘要。

**现在的规则**：`remapRemoteEvent` 与 `toSeedEvent` 共用 `mirror/replay-references.ts` 的 `remapEventData`，按 DSH V4 审计清单翻译 payload 内的引用：标题 `messageSeqs`、压缩 shadow 范围与序列、图片卸载目标、`command/done.sourceEventSeq`，并防御性剥离 `developer/message.headerSeq`；映射后失去必需引用的事件（非用户标题、标题请求、无目标的卸载）整条丢弃，不写半套引用。压缩的 summary/prune 若引用尚未落盘的 shadow 区间，由 `#projectEventLocked` 在追加前触发 `#backfillCompactionSpan`，种子阶段也把 summary/prune 纳入 span 合并；确实无法补全的 summary 用带固定错误文本的 `compaction/end` 关闭已打开的 start，并跳过同一 `compactionId` 的 checkpoint/end，种子则过滤整个事务。`compaction/end` 因此进入 `MIRROR_WRITES_TOO`，`CompactionLedger.fromLocalEvents` 在重挂载时从合成 end 恢复被抑制的事务与仍打开的 start。`appendRemoteEvent` 返回 `Session.append` 的实际序号，标题 pin 等同步本地追加不再让远端事件的映射偏移。本机 7 个已受损日志用标题请求中保存的原始提示文本反推本地映射，备份在 `~/.dsh/repairs/` 后只改审计字段，修复后以真实 V4 校验重扫为零。

**谁在守**：`test/node/replay-references-contract.test.ts` 以锁定的 `@deepseek-ai/dsh-session-format-v3-to-v4` 的 `remapV3References` 为 oracle，并检查上游审计 switch 里的每种事件类型都有本机处理器；未来 DSH 新增引用字段时这里先失败。`test/node/mirror-embedded-references.test.ts` 覆盖种子/实时/补全标题引用、部分与全部映射缺失、不可表示事件丢弃、图片卸载目标、压缩事务失败关闭与重挂载状态，并用真实 `restoreReleasedV4Artifact` 校验生成日志；`test/node/compaction-backfill.test.ts` 与 `test/node/compaction-replay.test.ts` 守住补全顺序、精确映射和压缩引用。末句那 7 个已受损日志的备份与重扫是一次性维修记录，仓库里没有对应脚本可复核；`appendRemoteEvent` 能否从真实 DSH 的 `Session.append` 拿到数值序号由运行时决定，单测替身证明不了，需真机。

### 共享形状不等于共享含义

`runtime-context.ts` 用 `source.kind !== 'user'` 规则丢掉注入的上下文，而压缩检查点是一条 `source.kind === 'user'` 的 `user/message`，用的是**相同**的 `surfaceOp` 形状。那条规则抓错了对象，于是一次压缩之后压缩卡片消失。

**现在的规则**：`isInjectedContext` 对 `user/message` 先判是不是检查点、再判来源；某个具体检查点能不能**放置**由持有序号映射的地方回答（`unplaceableCheckpoint`）。

### 排除法写的过滤器，会把严格折叠永久冻住

同一行 `source.kind !== 'user'` 还做了第二件事，而它坏得更彻底：它把「不是人发出的」当成了「注入的上下文」。这条判据和它写成时存在的每个生产者都一致，和此后新增的每一个都相反——而 DSH 的 goal 续跑恰恰新增了一个：每一轮追加一条 `user/message`，来源是 `{ kind: 'goal', round }`，**是**那一轮计数器的唯一载体。

丢掉它之后，`goal complete` 带着 `roundsStarted: 1` 落到一个还读着 `0` 的折叠上，抛出 `does not preserve the current counters and timestamps`，`applyGoalProjection` 把这条错误 latch 进 `failure`，此后**每条** goal 事件都返回同一个状态。冻结下来的值完全正常，所以界面上没有任何东西说它坏了：横幅停在当时那个相位，宿主早已完成，用户的每一次编辑都被宿主机当成 stale revision 拒绝，重启也不自愈（同一份日志必然重演同一个错误）。丢弃是不可逆的——重放水位已经越过那个 seq。

**它是怎么被找到的**：拿一份真实的远端日志跑仓库自己的 `isMirrorNoise`，看到 `28 user/message DROPPED src=goal`，再把被丢掉的那条放回去，「本地第 33 条事件」正好对上缓存文件里的报错字符串。三条独立的证据（seq、错误文本、`roundsStarted`）指向同一个丢事件。

**现在的规则**：过滤器写成**名单**而不是排除法。`INJECTED_CONTEXT_SOURCES` 列出本侧会自己重建或无法渲染成回合的来源，**其余一律保留，包括这个版本从没见过的**；再加一条结构性的半规则（`ContextForm` 声明为 `instructions`/`catalog`/`snapshot` 的同样丢弃）覆盖将来新增的常驻上下文。不对称是有意的：多保留一个来源的代价是一张能看见的卡片，丢掉一个回合的代价是一条再也不会更新的投影。附带一条：被丢掉的 `user/message` 现在按**会话**报一次 warn（`runtime.noiseWarned`），因为「按设计过滤」的 debug 正是第一次发生后什么都看不见的原因。**测试覆盖略窄于声明**：名单现在有 13 项，`mirror-event-roles.test.ts` 逐名断言了其中 4 项（其余靠整体规则与 11 个触发来源的反向断言间接覆盖），每会话一次的 warn 没有专门用例。

### 乐观写入会把一个渲染问题变成一整套对账问题

镜像曾经在按下回车时先把用户消息写进本地日志，等远端回声再来认领它。理由很正当——不想让用户等一次往返——而代价不是「多一条本地事件」，是**同一份事实有了两个写者**，然后整条补偿链都得建起来：先按文本配对，文本为空（只带图片的提示）时按附件签名配对，远端重编码图片后签名对不上，再加一层更松的「形状」配对；被取消或拒绝的条目会留在队列里，于是下一条别人的消息可能被它认领；`turn/start` 在发送途中到达时，本地顺序变成「提示在外、回合在内」，`turnOutline` 因此永远读不到预览。

这一整条链里没有任何一环可以单独修好，因为它们全都在补偿第一个决定。**现在的规则**：`#sendPrompt` 转发完就结束，什么都不追加；用户看到的气泡就是重放里远端那条，位置也是远端写的位置。代价是一次往返的等待——已明确接受，因为另一个选择是长期维护一套永远会出新的失效模式的对账逻辑。写这条是因为「乐观更新」通常被当成纯收益的性能优化，而在这里它换走的是唯一数据源这条性质。

### 一个只能追加的折叠，修不了自己

上一条留下一个更麻烦的问题：已经坏在用户机器上的日志，重放必然重现同一个错误，而**没有一条追加能修好它**——折叠已经 latch，后续事件全部返回同一个状态。

这里有两个很自然的错误答案，两个都先被实现了：

**一是让本地去问远端"你现在是什么 goal"，再合成事件补进日志。** 看起来只是恢复，实际让本地变成了同一事实的第二个读者：两份答案不一致时没有仲裁者，横幅在联网与断线时行为还不同。

**二是把"重建"挂到定时器上。** 更隐蔽，因为每一步单看都对。真正的问题不是不收敛，而是**它根本没有必要**：镜像会话不带持久化日志，重开会话就是从远端快照重新 seed；而根因在我们这边的过滤器，远端日志是好的，所以修好的过滤器重新折一遍就干净了。也就是说"修复"已经存在、只要用户点一下，而自动重建用定时器做成同一件事，代价却是换掉用户正在读的会话、丢掉进程内状态、多一次完整重放——拿别人的东西换自己的方便。

**现在的规则**：一条只能追加的折叠，自愈路径只有"换一份日志重新折"；而换日志这件事，如果用户点一下就能做到，就不要自动做。**发现异常可以自动，动手要看代价由谁承担。**

### 冷会话可写不可跟随

`/commands/execute` 曾经拒绝冷会话，而它那些同为写的兄弟路由会 resume。于是切换镜像会话的权限预设时远端不生效：本地输入框已经把那一行提交了，远端从没跑过它——症状是「命令看起来执行了但没有效果」，而根源是本该一致的两条准入规则不一致。

**现在的规则**：跟随需要内存里的日志（冷会话答 `session/not-live`），写入不需要，因为追加进会话的路由会先 resume。冷会话是远端重启之后的常态，所以每一条写路径都必须能到达它。

### 续写请求被静默丢掉

`sessionController.prompt` 把空的内容数组当成「继续当前轮次」，而门面曾经丢掉没有提示部件的消息。用户按下继续，输入框里什么都没发生，再点一次，还是什么都没发生。

**现在的规则**：转发 `continuation: true`；宿主机在没有东西可续时答 `session/agent-busy`，拒绝旅行到通知表面，因为一次无法发生的重试必须说出原因。

### 子会话曾在本地创建

一次 2026-12 的审计由一个真实缺陷驱动：一个交接出来的子会话在本地创建、继承了空锚点、死在 `workingDirectory.set` 里。整张分类表漏掉它的原因是：那张表只覆盖**命名空间**，而门面 Agent 活在本进程里，任何接受 `Agent` 或 `Session` 并往里写东西的服务都能被**进程内**调用，根本不经过 Gateway。

**现在的规则**：`subagents.start` 转发到拥有父会话的主机，注册表只保留一个句柄（`result` 观察、`dispose` 关闭）；`HOST_REMOTE_NAMESPACES` 由 `scope.context === 'agent'` 导出，名字出现却没有策略时测试失败。

## 写入方向

### 一条瀑布只分发一次，所以「认领」等于「独占」

`approval/request` 与 `user-questions/request` 是 Cordis 的 **waterfall**：第一个 settle 的监听者否决后面全部。镜像的桥用 `{ prepend: true }` 抢在最前面，于是它一认领，`dsh-api-remotes`（把同一个请求转给浏览器的那条）就再也不会被调用——这一次确认只出现在一侧，而打开远端 Web UI 的人什么也看不到。

这个错误的形状值得记住：它不报错、不告警，卡片在该出现的那一侧正常出现，只有**另一侧**是空的，而那一侧恰好是用户正在看的时候才会被发现。

**现在的规则**：没有 `dualAnswer` 配置、没有 `local` 独占档，也不按「此刻有没有浏览器」（`typertGateway.hasLiveClient()`）决定是否双发——那个探测及其自动回退已整体删除（`remoteUiAttached`、`fanOut` 字段都不在了）。本地订阅者门通过后，审批桥与提问桥**一律**认领本地卡片并**一律**调用 `next()` 把请求交给 `dsh-api-remotes`；无论远端现在是零个、一个还是随后才会连接 owner Client，两侧各有一张卡、先答者胜（`packages/remote-agent/src/fanout.ts` 的 `raceLocalAndRemote`）。三个承重细节：`request.signal` 必须在 `next()` **之前**换成子控制器（Gateway 从那上面读，abort 它才是"收回远端那张卡"而不是"取消工具调用"）；`next()` 的 rejection 要当场挂 handler（收回就是 emit rejection，未处理即进程退出）；而**没有 owner Client 时 `next()` 暂时不 settle**——Gateway 把 pending 事件留在 `pendingRemoteEvents`，新 owner 连上时 `openRemoteEvents` 重放给它；本地先答时 `withdraw()` abort 子控制器，`cancelRemoteEvent` 清掉 pending 并让 `next` 拒绝，所以挂起的远端半边不会卡死本地、也不会在浏览器里留下永不可撤的旧卡。Gate 只回答「本地有没有人在听」；远端 fail-closed（`unavailable`/`NO_PROVIDER`/`delegated`）不是决定，本地卡继续等。

**重启之后由 `snapshot` 收尾。** 重启清空远端内存里的审批与提问待决表，且不补写决定事件：提问桥的 `#reconcile` 用重连后的 `snapshot {pending}` 关掉已不在列表的开屏卡片，并把 id 记进 `expiredQuestions` 以免误报 `cancelled`；审批桥的 `#reconcile` 原先只管排队条目，在屏卡片没有等价收尾，现在 `#openCards` 也按同一 `snapshot` 核对，被遗忘的卡片 abort 并把 id 记进 `expiredApprovals`，`#dispatch` 尾部静默跳过 POST。`noteAnswered`（浏览器先答，靠重放 `approval/decided`/`tool/result` 关闭）不受影响。

### 「没人可答」与「对方把请求退回来」是两件事

前者（零投递）让 `next()` 永久挂起；后者（有浏览器但点了 delegate、或它的 carrier 掉了）会真的 resolve 成 `unavailable`。把它当决定，就等于用"没有可达的作答者"去否决一个真人正在看的卡片。`fanout.ts` 的 `isRefusal` 只覆盖后者——写这条是为了记住：**这两个状态在代码里长得几乎一样，在因果上完全不同。**

### 瀑布里的 `next()` 只能调一次，所以双发要在 `await` 之前启动远端半边

`Promise.race` 的写法会诱导人先 `await` 本地答案、再决定要不要问远端。那条路在 Cordis 里直接抛 `next() called multiple times`：continuation 是一次性的。

**现在的规则**：远端半边在任何 `await` 之前启动（`raceLocalAndRemote` 在构造 race 时立即启动 `next()`），本地答案随后只是与它赛跑；`delegated` 这种"本地不收，交给远端"的结局在双发下不能再调一次 `next()`，而要等**已经开始的那次**远端的答案。


### 被替换的方法不能 `bind`

Gateway 在**每次调用**的视图上调用 Remote 方法（`receiverContext.extend({ invocation })`），所以安装时 `controller.updateQueue.bind(controller)` 冻结下来的委托会丢掉那次调用的 invocation。

在 `terminal-controller.ts` 里同一个坑让原装的 `attach` 对每个会话都抛错——`Terminal attachment requires a Remote invocation`——而它是一个「受影响的会话全都不能用」级别的故障，却只在你已经写了一条自认为无害的 `.bind()` 之后才会出现。

**现在的规则**：调用时 `Reflect.apply(original, this, …)`，或用 `delegate(this, …)` 转发 Gateway 给的 receiver。两处代码都写着这条注释，`remote-terminal-controller.test.ts` 对着 Host 自己的 Remote 面核对方法清单。

### 冲刷不能在入队时抓「下一条」

在入队那一刻抓住「下一条待发消息」是显而易见的优化，而它会静默丢弃轮次运行期间到达的一次编辑、一次删除、或一次改 steer：用户改过的对象已经不是冲刷将要发送的那个对象了。

**现在的规则**：冲刷在轮次结束的瞬间重读 `inbox.nextTurn[0]`；队列本身从会话的 `inbox` 投影折出，从不来自本进程持有的数组，所以改动必须落在**这个**收件箱里。

### 镜像写队列，是让一个本地发明活成了设计

镜像曾经自己写队列：每次入队、编辑、删除都往本地日志追一条 `agent/inbox/spliced`，`turn/end` 时再把这个本地队列冲刷到远端。理由一整套都自洽——活过重挂载、不撒谎、两处读者一致——而它们全部建立在同一个前提上：队列归本插件所有。

这个前提是错的。队列是远端 Agent 的收件箱，那个进程铸 id、决定 steer 还允不允许、并拥有投递之后删掉条目的那条 splice。镜像一旦自己铸 id，就必须自己回答「远端没有这条」和「远端已经不认这条了」之间的区别，而那是一个只能猜的问题。

**现在的规则**：镜像不写 `agent/inbox/spliced`。它重放远端写的那些，用 `GET /sessions/:id/pending` 读远端**当前**的队列（比投影更新，因为投影只到上一次重放），编辑/删除/steer 转发到远端的 `sessionController.updateQueue`。代价是断连时队列停在最后一次读到的样子。

### 本地合成 `turn/end`，留下一个撤不回的断言

「提示被接受但远端从未开始」会让 `running` 永远为真，于是本地合成一个 `aborted/disposed` 的 `turn/end`（`abandonedTurnEnd`，已删除的 `packages/local-plugin/src/mirror/recovery.ts`）。问题不是它没解决真问题，是解法让本地日志成了第二个写入者：合成事件与真实事件同形，`#restoredMapping` 的成对检查认不出它，之后没有任何一致性检查能发现它。远端真正的 `turn/end` 回来时，还得靠一张 `closedTurns` 表把它滤掉，免得同一轮被关两次。

**现在的规则**：一条都不写。留下的只有「不再报告 running」这个**报告**动作（`#settleColdRemote`）——它是可逆的，也不会在追加式日志里留下一个无法撤回的断言。代价是取消之后 UI 会显示仍在运行，直到远端真的结束。

### 按名字判断「这条事件该不该丢」，会永久冻住严格折叠

过滤器曾经叫 `isMirrorNoise`，按**类型**判断：先丢 `agent/inbox/spliced`，再丢压缩括号 `compaction/start`/`end`，最后是「`user/message` 的来源不是 `user` 就丢掉」。三次都是同一个错误形状：一条规则的清单，写它的时候恰好覆盖了当时存在的每个生产者，而此后新增的每个生产者都与它相反。

最贵的一次代价是 goal：DSH 的 goal 续写追加一条 `source.kind: 'goal'` 的 `user/message`，它是那个 goal 的轮次计数器唯一的载体。丢掉它，严格折叠在看到 `goal complete` 声明 `roundsStarted: 1` 而自己数到 0 时 latch 住 `failure`，此后整个会话的 goal 投影都不再更新——而重放地板已经越过那条事件，一条追加事件撤不回它。

**现在的规则**：`INJECTED_CONTEXT_SOURCES` 显式列举注入来源，**名单外的一律保留**，包括本版本没见过的；再加一条结构性半规则（`ContextForm` 声明为 `instructions`/`catalog`/`snapshot` 的同样丢弃）。不对称是有意的：多保留一个来源的代价是一张能看见的卡片，丢掉一个回合的代价是一条再也不会更新的投影。`agent/inbox/spliced` 与压缩括号都在保留一侧，理由各不相同（队列是远端事实、压缩括号是轨迹与统计面板渲染所必需）。
### 附件准入发生在 resume 之前

本地附件在用户选中那一刻就上传到本机的 `fileUploads`，提示引用的是那张收据——而收据过不了隧道。转发字节的那条路曾经先解析 Agent 再上传，于是在一个冷会话上 `ctx.agents.get()` 答 `undefined`，整条提示以 `session/not-live` 被拒绝；文本提示不受影响，因为它们在注入前不需要 Agent，于是「文字能过、文件不能过」读起来像一个附件 bug，实际是解析顺序。

**现在的规则**：准入走 `fileUploads.uploadStream`，它接一个会话 id 并自己解析 Agent，未命中时经控制器注册的解析器 resume。同一个坑的另一个入口是「先解析 Agent 再上传」的实现——修法在**调用方**，因为只有调用方知道这个会话即将被 resume。

### 客户端补丁掩盖服务层缺陷

原装 `selectModel` 拿本机的注册表校验选择、然后写本机的默认模型。客户端的目录合并只在模型选择器这一处掩盖了后果，所以任何非选择器调用者都会把选择写进本地副本——而一个只修在选择器里的补丁对它们全部失效。

**现在的规则**：镜像会话把选择发往 `POST /sessions/:id/model`，重放的 `model/selection` 更新这边；`checkPatchContract(controller, ['selectModel'])` 在方法缺失时整组不安装并记 warn，免得一个静默失效的替换让 bug 原样回来。

### 旧 agent 回退到原装本地实现

早期草稿在远端 agent 太旧时回退到原装本地实现。那是这套分类存在要消除的分歧：一个本地目标横幅与一份自信的空名册，恰恰是用户会据以行动的两个错误答案。

**现在的规则**：旧 agent 与断连宿主机以同样的方式失败——写操作说它哪儿也没发生（`mirror/unsupported` 带「重装 agent」键），读操作报告失败而不是答一个空列表。

### 审批队列曾经没有对账，通知会在取走时被销毁

这是同一个心跳上挂着的两处缺陷，两者都读作「什么都没发生」。从一份已删除的评审归档里并过来，因为两处的形状都会重演。

**审批队列缺三件套。** `question-bridge.ts` 有 `snapshot` 帧 → `#reconcile`（按远端 pending 集合关掉本地卡片）、过期墓碑（`QUESTION_EXPIRY_TTL_MS` / `MAX_QUESTION_EXPIRIES`）与队列条数上限；`approval-bridge.ts` **三件都没有**，于是排进 `#pendingApprovals` 的一条审批，如果远端已经不再 pending（远端 UI 先答了、或宿主重启丢了内存表），它会**永远留在队里**——下一次 flush 再为它开一张卡，而这张卡的答案会被远端以 `not pending` 拒绝。`grep -c "#reconcile\|expir" approval-bridge.ts` 曾经是 0。

**通知在取走的那一刻消失。** `takeNotices()` 是**取空**语义（`this.#notices = []`），而客户端只显示 `notice.localSessionId === 当前会话` 的那几条，其余 `continue` 丢弃。于是用户在会话 A 时，属于会话 B 的「远端已归档 / 归档失败 / 重命名失败」会在**取走的那一刻**永久消失，`NOTICE_TTL_MS` 与 `MAX_PENDING_NOTICES` 根本来不及生效。

**现在的规则**：审批流补 `snapshot` 帧 + `#reconcile` + 上限；通知按会话领取。**不动心跳本身**——500 ms 相对 `VISIBLE_SESSION_TTL_MS = 5 000` 是十倍裕度，那个比值是对的，错的是把队列与通知挂在「取走即销毁」的语义上。

### 一个进程级的 FIFO 会让另一台主机看起来也变慢

轮询曾经只有一道界（`MAX_CONCURRENT_POLLS = 4`，每进程），而隧道是每主机一条。`PollGate` 是 FIFO，所以一台慢主机上挂几十个会话时，**另一台正常主机的镜像要排在它们后面**。症状是「另一台也变慢」，而不是「这一台慢」——这条症状读起来完全不像并发上限，所以它会先被误判成隧道问题。

**修法不是调大那个数字**（调大就会把隧道推向并发上限，而这正是 4 这个值的理由），是按主机分道：`23b1bdd` 落成 `PollGatePool`，一次轮询先取**它自己那台主机**的车道（`MAX_CONCURRENT_POLLS_PER_HOST = 2`），再取进程级的（4）。两个界都保留——只按主机分会放纵无限台主机，而事件循环与远端的日志读是共享的。**现在的数值与作用域表在 [connection.md §7.2](../internals/connection.md#72-数值上限各自的作用域)**。

同一批改动还收敛了两处「两个副本今天一致、明天不一致」的字面量：目录条目上限（现在叫 `MAX_LISTED_ENTRIES`，旧名 `MAX_ENTRIES` 已不存在）与 token 最短长度（`MIN_TOKEN_LENGTH`），都上移到 `@dsh-waypoint/protocol`，由 `scripts/check/check-limit-duplication.mjs` 守（在 `pretypecheck` 里：一个名字若在本地插件与远端 agent 两侧都声明，就必须从 protocol 导出并由两边 import）。它只比较两侧同名的整数字面量 `const` 是否重复，值不同时只在报错里附一句 `— and they disagree`，不会因为「值不同」而放行；两个凑巧相等的数不是一条规则。旁证：`docs/internals/session-events.md` 仍把并发写成只有进程级 FIFO `MAX_CONCURRENT_POLLS=4`，`docs/internals/connection.md` 的上限表仍列 `MAX_ENTRIES`——两处都是内部页漂移，实现以代码为准。

## 结构与度量：`mirror/service.ts`

### 七次「按名字拆分」

`service.ts` 被按名字拆开过七次（`inbox`、`refusals`、`queue`、几个 Agent 门面），文件从 7430 行降到 6720 行，同期新增的功能（fork、问题可见性、附件、轮询退避）又把它推回 7071 行；写这条时的 7782 行如今（2026-12-21，HEAD `4d3db4aa`）已经是约 9745 行。于是流传过一个说法叫「拆了没用」——**那句话是错的**，「用文件行数衡量拆分」才是错的。行数至今还在涨，这恰好是这条论点的证据：涨的不是拆分没做，是功能在加。

真正的教训是：那些拆分动的是**方法的名字**，没动方法**够得着什么状态**。把一段代码搬到另一个文件，它仍然要 `#ctx`、`#hosts`、`#state` 才能工作，于是要么把三个依赖一路透传（等于没拆），要么回调 `service`（等于没动）。

**现在的规则**：判断一次拆分是否值得，看**搬走的东西有没有自己的状态机和测试**——`approval-bridge.ts`、`question-bridge.ts`、`attribution.ts` 都能独立读懂、独立测试，那七次里成功的就是它们。

### 耦合计数连续两次偏小

2026-12 之前那四个数字由一个有缺陷的解析器产出，三个缺陷都让数字**偏小**：getter 与 setter 同名被合并成一个（`#sessionRows` 等三对各丢了一半字段）、单行成员（`get #x(): T { return this.#y }`）的结束位置扫不到、getter 的属性读取（`this.#sessionRows`，无括号）完全不算调用。而「没有 problem」永远被偏小满足，所以一路绿灯。

修这三个缺陷时又引入了第四个：给单行成员加的花括号计数**从声明行开始数**，而多行签名里的参数类型含有花括号（`request: { atSeq?: number }`），于是 `forwardFork` 被量成 3 行（真实 78 行）、`#promoteNativeDraft` 2 行（真实 75）、`startBlankSession` 3 行（真实 27）。截断的成员不上报任何字段和调用，所以它上面的每个持有者计数都偏低——**`#hosts`/`#runtimes` 一度被「修正」成 32/26，那是第二次偏小，而不是修正**。

同期还有一条方法论上的代价：有人拿 32/26 去论证「四个假 async 里有三个其实是真的」——结论恰好对，但依据是错的。

**现在的规则**：这个计数**已经删掉了**，连同 `check-mirror-coupling.mjs` 整个文件。上面那段历史就是理由：四次修正、四次读数变化，每次都由「正则解析 TypeScript」这个手段造成，而每一次偏小都满足「没有 problem」，绿灯因此毫无信息量。

还有第二条独立理由，与解析器无关：那是一个**上界等于读数**的门禁。当预算被追平到实测值，任何一次合法的新增都会变红，然后人就抬高数字——它守的不是不变式，是当前状态，而每次改动都变成一次预算谈判。2026-12 的两次上涨（31→32，理由写在原注释里）证明了这个循环。

**留下的东西**：`danglingCitations` 那半——注释里 `` `#member` `` 引用是否指向真实成员——搬进了 `check-doc-symbols.mjs`，与文档引用共用同一个成员集合。搬过去之后它立刻报了 9 条真实遗留：`#save()` 改成 `#saveCritical()` 之后，`service.ts` 与 `windows-store.ts` 里有 6 处注释还在说旧名；另外 `#flush`、`#dispatchQuestion`、`#flushApprovalBatches`、`#deliverQueued`、`#recordQuestionExpiry` 各一处。**原实现一条都没报**，因为它只扫 `service.ts` 的类体，而这 9 条里有 7 条在类体之外或无关于那个类。

那条教训与本节正面相关：一个检查的覆盖面边界（哪个文件、哪个类体）和被检查的事实的真实分布，是两件必须分别核对的事。原实现两者不重合，所以它的绿灯什么也不证明。

### 计量类预算全部拆除

曾经有四个预算服务于「让文件变小」或「让耦合变小」：文件行数、单方法代码行、单方法字段可达，以及四个枢纽字段的持有者上界（`DIRECT_HOLDERS`）。它们都拆掉了，理由分两批：

- **三个行数类预算**的目标不成立，而且产生过实际伤害：为了压行数删过两次注释，也让「抽一个具名步骤」和「保持方法不动」在成本上互相打架。
- **枢纽持有者上界**死在上一节记的那件事上：它是用正则解析 TypeScript 算出来的，四次修正四次改数，且每次都偏小；同时它上界等于读数，任何合法新增都会变红。

**现在的规则**：`scripts/check/` 里没有任何一个检查在量「这个东西有多少」。度量仍然可以照常打印给人看，但不参与判定——一个没有退出码的数字是信息，一个有退出码的数字会变成目标。

这个类现在的形状约束由别的东西承担：分节横幅（见下）、`mirror/` 下每个文件的职责说明，以及「搬走的东西有没有自己的状态机和测试」这条判断。

### 一个路径永远推不出主机，而 `spawn git ENOENT` 不是 git 失败

**看到的**：Forge 面板的本地变更卡片每次刷新都静默消失。日志里唯一一句是 `git/unavailable: could not run git: spawn git ENOENT`，而 git 装在 PATH 上、仓库也正常。

**根因**：`child_process.spawn` 的 ENOENT 意思是进程根本没启动，不存在的 `cwd` 会产生同一个错误。那条命令的 `cwd` 是远端路径，而被一条 `ungrouped` 的 home 根挡住之后，它被归到了另一台根本没有该目录的主机上；git 无法 `chdir`，从未启动。`ungrouped` 的 `remoteRoot` 常常是整个 home，所以它会把每台主机的每个检出都包在里面，但它从不肯回答「这是哪个检出」。

**现在的规则**：主机是输入，永远不从一条路径反推。`attributeRemotePath`（`mirror/path-owner.ts`）只看认领者、会话与来源证据，按 `order` 参数排优先级，平局在无人裁定时拒绝而不是退到本地 provider。猜错的那次把整个面板藏了起来。

**谁在守**：`test/node/mirror-path-attribution.test.ts` 把 `attributeRemotePath` 当策略表逐例钉住（10 个用例、字面量世界），`test/node/mirror-routing.test.ts` 的 `remote path resolution` 套件则造一份多主机目录（一台主机的 home 根包住另一台的检出）逐层断言：包住的是 `ungrouped` 不算认领、精确根胜过包住它的根、不属于认领者的会话裁定不了平局、过期解析裁定不了平局、兜底记录仍然能为自己的工作作答。

### 风险与块的大小无关

把四个具名步骤（`#settleColdRemote`、`#forwardWithSelectionFallback`、`#enterAgentScope`、`#mirrorSubagentDag`）搬出来时，被测试覆盖得最厚的那个（`#mirrorSubagentDag`，撤掉会让 48 个用例变红）最好搬；完全没有覆盖的那个（`#settleColdRemote`，整段删掉 2016 个测试全绿）反过来花的时间最久。原以为风险与「块的大小」相关，实际相关的是「有没有网」。

`#forwardWithSelectionFallback` 后来整段删掉了（提示不再携带模型选择），这补上了同一条经验的另一半：**覆盖得薄的地方也可能是"这个前提本身要没了"的地方**。它的用例全都在测「选择被拒之后怎么重发」，于是没有一条会提示"选择本就不该挂在提示上"。

**现在的规则**：动一个方法之前先问「撤掉它有没有用例会红」，而不是先看它多长。

### 文件里没有任何分节标记

这个类一度有 213 个成员、7300 余行，而分节标记是 **0 个**——模块注释列了一份「按文件顺序覆盖什么」的清单，文件里却没有任何东西与之对应，读者只能靠翻。现在它按那七段打了分节横幅，所以这条坑的形态是「分节标记可以是 0 个」而不是「现在仍是 0 个」；成员数与行数继续长，那才是它仍然值得记着的原因。

**现在的规则**：七段横幅标出这个类（`packages/local-plugin/src/mirror/service.ts` 里的 Lifecycle、Path attribution、Workspace and Session retirement、Prompts/questions/approvals、Mounting and reconciliation、Event replay and streaming、Durable record），模块注释只列七段段名、不再重列每段的入口方法清单，入口以横幅为准，两者因此不会漂移。行数继续长（核对时约 9745 行），成员数也不再是当年的 213。

### 一次「冷启动竞态」其实是一次上一轮运行留下的改名

`settings-workspaces` 升级到 0.3 之后第一次跑，在 `ui.wait` 等侧栏 `treeitem` 名为
`dsh-waypoint-workspaces` 上超时六十秒；紧接着同一条场景在同样的构建上连跑两次全过。看起来像页面首次加载的竞态。

**看到的**：那次失败里 `step5` 报 `created: false`（复用了既有注册），而两次通过的运行都是
`created: true`。`step13` 读到的 `title` 是 `renamed-by-acceptance`——上一轮某次没跑完的运行把名字改掉、
没来得及删掉工作区就中断了。侧栏那一行的 accessible name 就是 title，所以断言找的是目录名，屏幕上坐着的是
别人的名字，等多久都不会出现。

**根因**：`workspace.create` 的两条路径产出了不同的行名。新建时 Host 用目录名命名，复用时不碰 title，
于是「在某路径建一个工作区」这句话的含义取决于该路径之前有没有被注册过。场景后面每一步都按那个名字找行。

**现在守在哪**：`workspace.create` 的复用分支用 `requirePathBasename` 把 title 恢复成 Host 会用的那个名字，
`host/workspace/rename` 只在这一处不同的时候才调用。

**教训**：同一场景在同一构建上「一次失败、两次通过」，先比的不是时序，而是**两次运行读到的状态是否相同**。
这里能一眼分出来，是因为 `workspace.create` 已经把 `created` 如实报进了 observations——一个区分
「新建」与「复用」的字段，比任何时间戳都有用。

## 被否掉的替代方案

这些不是待办，是想过、量过、决定不做的。写在这里是因为它们迟早会被重新发现。

### 镜像会话的菜单不能从本地预设拿

镜像门面 Agent 从 DSH 的 AgentLoop 服务上下文派生 scope（`createScope(agentScopeContext(ctx), this)`；早先的写法 `createScope(ctx, this)` 是旧符号，后来为补 `agent.ctx.tools` 而改了），从不加入某个预设世代；Web 表面又把承载命令与技能注册的主机平面行（`skill-filesystem`、`tool-skill`、`command-goal`、`plan-mode`、`command-compact`、`agent-instructions`）留在预设里。于是本地作用域层对镜像是空的，三个看似更省事的替代方案都不成立：

- **把镜像 Agent 绑定到本地预设代系。** 命令处理器通过 `invocation.agent` 生效：`/compact` 会去压缩一个空的本地上下文，`/goal` 会写本地目标状态，`/permission` 会改写本地审批策略——全部作用在错误的对象上。
- **把远端描述符注册成本地作用域命令。** 名字看起来是本地函数，处理器却没有地方能跑；还多出一份可能与远端漂移的注册表。
- **只转发执行、目录留在本地。** 用户看到的症状就是菜单里缺条目，目录留在本地什么也修不了。

**为什么不加客户端代理。** Typert 网关按调用解析 Remote 方法（`prepareInvocation` 里的 `Reflect.get(receiver, implementation)`），插桩主机服务实例才会改变浏览器观察到的东西；客户端代理观察不到这次解析。现行做法与降级规则在 [session-adapters.md](../internals/session-adapters.md#9-斜杠菜单与命令执行)，线上形状在 [protocol.md](../internals/protocol.md#6-路由)。

### `@` 菜单必须由拥有会话的主机作答

`@` provider 在**本机**用 `node:fs` 遍历目录树，而且 `WorkspaceFileSearch` 不经过 `ctx.fs`，所以即使 cwd 被修成远端路径，那次遍历读的仍是错的那台机器；浏览器连的主机又按线上 `sessionId` 解析到镜像门面，而门面的 `session.header.cwd` 是本地锚点。四个替代方案都被否掉：用新的 `ctx.fs` 适配器让本地 provider 检索远端路径（没有可拦截的点）；同步远端目录树到本地（体积成正比、立刻过期、造出第二个权威）；从远端日志里的文件引用作答（日志只列被碰过的东西，而菜单要命名的正是那些从未被提到过的路径）；对镜像会话禁用 `@`。

**为什么新增 `POST /file-references` 而不是复用 `files/search`。** 后者是文件面板的有界遍历，带 `respectGitignore`/`includeHidden` 开关（现由 `packages/remote-agent/src/search.ts` 消费）；引用查询是前缀查询，有自己的候选项上限和逐条的 `kind` 分类。把一端翻译成另一端会把 provider 的规则搬进客户端。现行规则在 [session-adapters.md §6](../internals/session-adapters.md#6--的所有权规则) 与 [protocol.md](../internals/protocol.md)，适配器的模块注释在 `remote/file-references.ts`。现状核对：`POST /file-references` 路由、`HOST_REMOTE_NAMESPACES` 条目与 `remote/file-references.ts` 适配器都在，本地侧有 12 个用例的 `remote-file-references.test.ts`；此前 DSH 预设里那六行的归属未由本仓库单独证明，属上游事实。


### 把远端 `/api` 整体代理过来

让浏览器直接对着远端 URL 跑，看起来最省事。它被否掉的原因不在协议，在**身份**：DSH 的会话装配器、工具卡片、队列、审批桥都以本地 `Agent` 实例为键，远端会话在本地进程里根本没有这样的实例，于是所有「这个会话是什么状态」的问题都会得到一个本地答案，而那个答案是编的。现在的投影方案见 [architecture.md](../internals/architecture.md#7-三条贯穿全局的取舍)。

### 浏览器侧再拦一层文件代理

一个看似合理的读法会得出「还要在浏览器里代理一次」的结论，于是多装一个多余的代理。它看不到 Gateway 的解析，只能增加第二个**错的**拦截点：转发线上 JSON 会把 base64 **字符串**交给 `readBytes` 的调用方，而契约承诺的是 `Uint8Array`。Host 侧一层就够，理由在 [files-and-terminals.md](../internals/files-and-terminals.md#2-原生文件面板为什么一层拦截就够)。

### 构建期 fork 客户端产物

早先的一个设计在构建期 fork 客户端产物并禁用终端那一行，代价是一次加载失败就让 Host 完全没有终端服务。现在那一行只是被打补丁，从不被替换或禁用。

### 改写转写 DOM

把纯文本里没有 scheme 的地址变成可点链接，要改写转写 DOM。方案被否掉了：拦截器只读 `a[href]`，转写里的纯文本点不动，这是一条写进 [port-forwarding.md](../internals/port-forwarding.md#5-值得知道的边界) 的边界。

### 在浏览器里「替换」sidebar-browser

`sidebarRightTabs.register` 是一个每种类型一个槽的注册表，body 按定义自己的 id 派发，所以「替换」浏览器意味着把它的整个 UI 在构建期 fork 一遍重写。这条路由本仓库为终端试过、后来又删掉了，没有任何收益。端口转发才是绕开它的那个办法（[port-forwarding.md](../internals/port-forwarding.md)）。

### 同一个能力在两个宿主上失败方式不同，而测试只认识其中一个

除 `window.open` 之外，还有三处差异容易在同一份代码里被当成「通用」的：

- **剪贴板**：两处写剪贴板曾分叉——`session-id-copy` 失败会 toast，`panel-workspaces` 的 `copyPath` 把 rejection 交给空函数体，于是同一失败下菜单项一个会解释、一个像死的。现在共用 `client/clipboard.ts` 的 `copyText`，两个调用方都用它。
- **目录选择**：`pickLocalDirectory` 依次试 `__DSH_DIRECTORY_PICKER__` → `uiWorkspace.pickDirectory` → `remote.directoryPicker`。桌面端命中第一条，Web 端命中第二条；**现状更新**：测试已不只覆盖第二条——`workspace-add-dialog.test.ts` 的 `choosing a local folder` 套件现在分别用注入了桌面桥的与未注入的上下文驱动前两级（以及取消与失败上报），删掉桌面桥分支会变红。**仍缺**：第三级 `remote.directoryPicker` 没有测试驱动（`grep directoryPicker` 在测试里只出现在一句注释中），且本仓库装到的 DSH 包中看不到桌面 preload 是否仍提供 `__DSH_DIRECTORY_PICKER__`，那是上游事实。
- **可见性**：`promotion-poll.ts` 的 `HIDDEN_MS`（5s）贴着宿主 `VISIBLE_SESSION_TTL_MS`（5s），`STEADY_MS` 留了 10 倍余量（本地常量仍是 500 / 5 000 / 8 000 ms）。这一条**没有**差异（最小化也是 `hidden`），但宿主那侧的值不在本仓库源码里，改任一侧都要重核余量。

三者的共同教训是：**「在浏览器里成立」不是证据**。测试桩必须能表达两个宿主，`packages/local-plugin/test/support/host-double.ts` 是这条的唯一实现（沙箱形态给加载构建产物的套件，全局形态给 import 源码的），端到端那一侧是 `--driver desktop`。

### 请求侧也生成字段表

响应侧的守卫由 `schema-fields.ts` 的字段表生成，因为那边没有类型连接（守卫的返回值是一个布尔 `value is X`）。请求侧不这么做：`as*` 解析器的返回类型**就是** protocol 里的 interface，往接口加一个必填字段，解析器立刻编译不过。同一个问题在请求侧已被类型系统兜住，再加一层表只会多一处要同步的地方。核对现状仍成立：字段表只被响应守卫使用，请求解析仍是 `http-bodies.ts` 里的手写 `as*`；个别 `as*` 返回内联结构与原始类型（如 `asWorkspaceRequest`、`asPresetRequest`），同样由返回注解约束，不需要字段表。

### 为测试加一条「让这条路由失败」的注入

`acceptance.md` 的归档失败那一条卡了很久，缺的能力被写成「驱动层能让某条路由失败」。实现它需要在远端 agent 里开一个开关，而那个开关只有两种读法：**加一条诊断路由**（协议面新增一条谁也不用的路由，永久占一个名字与一份校验），或**读一个只有测试会写的文件**（生产二进制里为测试存在的旁路，且它自己的存在就是一条「有人能关掉它」的线索）。两者都是为测试改产品。

代价不止于此：**它换来的仍然是一条假通过。** 那条断言要证明的是「归档失败时那一行仍在列表里」，而侧栏行在失败时没有任何视觉变化，所以「仍在」只能靠「没有变化」来读——`acceptance.md` 已把这种写法列为假通过。注入只让这条假通过更容易触发，不会让它变成证明。

**结局（2026-12-13）：注入没做，缺口被一条真实故障合上了，而结论推翻了一半。** 前半句仍然成立——注入不该做；但「先要有能证明缺席的读」不是全部答案：`ui.count` 的 `stableFor` 确实补上了那个读，可真正缺的是**一个会真实发生的失败**。归档失败不需要伪造：`archiveRemoteFor` 经 `#withClient` → `#requireClient`，**主机不在就是失败**，而用户遇到的正是这一种。`host.disconnect` / `host.connect`（`scripts/acceptance/verbs/fault-verbs.mjs`）把主机放下再拉起，`Ctrl+Alt+A` 于是得到一个真实的 `host/not-connected`，那条 toast 是产品自己排的。所以判据要改成两条：**真实故障优先**，其次是**能证明缺席的读**；两者都在时，注入既没有必要也没有价值。`session-model-refused-ui` 起初也想靠断连制造拒绝，但断连会把可选项一起拿走；它现在改为在模型目录被 `host.model-source` 换掉后点旧目录里的行，见 `acceptance.md` 的场景表。

**这条注入的代价还多了一项，是这次才知道的：它会让「两个事实被压成一个」的缺陷继续隐形。** 断连时 `canArchiveRemote()` 读的是被断连清空的 `hostInfo`，于是「主机连不上」被答成「agent 不支持归档」：归档被拒成了「请更新远端 agent」且不排通知，取消归档更糟——它把同一个 `false` 当成「这台 agent 不会恢复」，于是**只取消本地归档**，远端仍归档、仍拒绝每一步模型步骤。一个只会返回「失败」的注入永远走不到这个分叉，因为它不区分失败的种类。修法是把答案做成三态（`ArchiveSupport = 'ok' | 'not-connected' | 'unsupported'`），而仿真主机也必须跟着诚实：`supportsAgent` 在断连时答 `false`，`hostInfoFor` 答 `undefined`。

## 明知的未做项

这一节原本在 [architecture.md](../internals/architecture.md) 的 §4.1。它是「评估过、决定不做」的记录，与上面那些被否掉的方案同类，所以并到这里。**「没做」和「做不动」是两件事**，而两者在代码里长得一样——区分它们靠的是当时量过的数字，数字不写下来就会丢。

**这张表有多少行不写在这里**：下面的表就是权威（核对时是 7 行；行数会随每一次「评估过」变化，写死的数会在下次加一行时安静地过期）。

`mirror/service.ts` 还有三处**评估过、决定不动**的地方，从一份已删除的评审归档里并进来：它的**端口化**（只剩一条 type-only 边，运行时被擦除，而拆成结构化端口要多维护一份约十个成员的第二份声明）；`Mounting` 那一段里 **`#mountRuntime`/`#ensureMirrorOnce` 的拆分**（两者共享 24 个可变字段，删任意单个方法都切不开——`architecture.md` §8.3 量过三十次重构的实际效果；审时时 `Mounting` 这一段两位横幅之间约 3400 行，写这条时是 2671 行）；以及三份 `agentFor` 的**合并**（不成问题的是它们并不都走 `outdatedAgent`：三份各抛自己那一层的错，三个不同 code、三个不同类层级，所以能合的只是文案函数——合并前要先决定那三条路由该不该共用一次能力检查，那是行为问题不是整洁问题）。

| 未做项 | 实测规模 | 为什么不做 |
|---|---|---|
| `mirrorSessions` 的**粒度** | 一个键，两个使用者（`start()` 的总开关与 `syncHostNow()` 的拒绝） | 名字已改成 `mirrorRemote`，因为它管的是**整套远端投影**：关掉它，工作区行、定时对账与手动同步一起停。旧名曾作为弃用别名保留，后来为只保留当前实现而移除；`resolveConfig` 现在显式拒绝该键并提示改用 `mirrorRemote`，避免非严格 schema 静默丢掉旧配置。**「只要工作区行、不要会话」仍然做不到**，那需要把 `#syncHost` 里会话镜像那半单独门控，属于新功能而非改名 |
| `mirror/service.ts` 的读者/写入者端口化 | 只剩 **一条** type-only 边：`import type { RemoteMirrorService } from './service.ts'`（`mirror/agents.ts`，构造参数用）。`client-claim.ts` 与 `attribution.ts` 已经改成从 `types.ts` 取 `MirrorClock`，不再指回 `service.ts` | 两条理由中的一条已经不成立，另一条仍然成立。**不成立的那条**是「那是对公开面的改动」：`contracts.ts` 里的端口不在包入口里（入口导出标准插件字段 `name`、`inject`，以及 `Config`、`LocalConfig`、`RemoteHostsService`、`HOST_API_PATH`、`apply`），所以端口化不是公开面变更。**成立的那条**是代价与收益：类型边在运行时被擦除，零成本；而拆成结构化端口要多维护一份第二份声明（现有 `contracts.ts` 的端口大小从 `ClientClaimPort` 的 3 个到 `ForwardingPort` 的 20 个方法不等，**没有恰好 10 个成员的那个端口**，旧数字只是约数），且 `SessionLaunchPort` 也已经带着 `installSelection` |
| 三份 `agentFor` 复制（`remote/fs.ts`、`remote/files.ts`、`remote/working-directory.ts`） | 三处各一份同名 helper，调用点 6 / 6 / 3 | **它们并没有都走 `outdatedAgent`**，这条曾经写反过：三份各自抛自己那一层的错——`FsError('FS_IO_ERROR')`、`LocalError('agent/unavailable')`、`RemoteWorkingDirectoryError('WORKING_DIRECTORY_UNAVAILABLE')`，三个不同 code、三个不同类层级；`files.ts` 那份连 `hostId` 都不进消息。所以能合的不是这三份 helper，而是三份共用的那一个文案函数，因为**抛什么是各适配器的返回契约**，不是风格。合并前要先决定这三条路由该不该共用一个能力检查，那是行为问题不是整洁问题 |
| `remote-agent/service.ts` 的单类拆分 | 写这条时 2730 行、71 个方法（48 public / 23 private）；审时（`4d3db4aa`）实测约 3638 行、86 个方法（56 非 `#` 含 1 个静态工厂 / 30 个 `#` 私有）加 2 个访问器，**零行 HTTP** | 这条的实测规模曾经写错过：HTTP 侧早已独立成 `http.ts`（审时 1408 行，`AGENT_HANDLERS` 用 `entry(...)` 逐 kind 列出、`satisfies Readonly<Record<AgentRoute['kind'], RouteHandlers>>` 与 `AgentRoute` 的 72 个 kind 一一对应；旧数字 1158 行 / 54 个 kind 已过期），所以那个文件里没有一行分发器；六个有独立状态的东西（`fanout`、`state`、`queue`、`pty`、`terminal`、`stream`）也已经搬走。剩下的是状态机本身，与 `mirror/service.ts` 同性质——按 [architecture.md](../internals/architecture.md#83-这个文件值得哪种改动) 的标准，它没有可搬的独立状态。数字会继续涨，理由看增长不改结论 |
| `workspace-add.ts` 的手写 DOM → React | **1221 行 / 55 处 `document.*`**（审时复核一致）；写这条时另有 74 处元素方法调用与 67 处属性写入，审时按点号计数是 **82 处**具名元素方法调用（剔除 `pick`/`bind`）与 **90 处**属性写入（另有 2 处 `style.*=`）；相关三个套件（`workspace-add-dialog` 21 + `workspace-add-cancel` 3 + `workspace-flow` 15）共 39 个用例；「只有 7 个直接断言 DOM 结构」与现行测试不符——单看 `workspace-add-dialog.test.ts` 前半就有多处 role/aria/disabled/节点摘除断言，这个数字口径过时 | 这是一个独立项目，不是待办。改成 React 会把 `test/client/fake-dom.ts` 那套替身整套换掉，做之前要先回答「值不值得」，而不是顺手排进某个批次。旧数字（1195 行、17 个用例、74/67、7 个 DOM 断言）都已过期或被重新计数改正；面积本身（手写 DOM、1221 行）没变，理由不变 |
| `remote-agent` 三处 SSE 缓冲上限 `2_048` 合并成一个常量 | `AsyncQueue` 构造器的默认参数、`followLiveSession` 与 `followAssistantFrames` 各自传值 | 三个值相同不是一条规则：它们分别是「任意流的默认容量」与两条具体流的容量，改一条流只该动那一条。`check-limit-duplication.mjs` 只比较**两侧同名**的 `const`，这三个都在 agent 一侧且不进它的视野，所以没有检查会因为这次合并而变绿——合并唯一的收益是少两个字面量，代价是把局部改动放大成全局改动 |
| `attachment.read` 的流式化 | 已有 **32 MiB 上限**止血（`MAX_ATTACHMENT_READ_BYTES`，两侧各拒绝一次），但整份缓冲仍在内存里：读满 → `Buffer.concat` → `toString('base64')` ≈ 32 MiB + 43 MiB | 上限让最坏情况有界；流式化是一次协议改动，收益在极端场景。**可复用的先例已经存在**——文件侧的分页读（`AGENT_PAGE_BYTES = 5_000_000`）与 SSE 分帧，所以「一次协议改动」比当年估的略轻，但今天没有超过 32 MiB 的附件需求，仍然不做 |

## 核对遗留（2026-12-21，HEAD `4d3db4aa`）

这一节是逐条重审本页之后仍待处理的事项，不是新踩的坑；修掉一条就从这里删掉对应行。本页的历史数字/符号没有在标题和正文里逐处改写，只有仍在误导当前判断的地方在对应条目里加了「核对」「现状」一句；以这里和代码为准。

| 事项 | 现状与影响 | 建议 |
|---|---|---|
| **审批双发按请求探测，提问只在启动时探测一次**（详见[写入方向](#一条瀑布只分发一次所以认领等于独占)） | `packages/remote-agent/src/approvals.ts` 的 `#fanOut` 是 `boolean \| (() => boolean)` 并每次 `ask()` 经 `#dualUiEnabled()` 求值；`packages/remote-agent/src/questions.ts` 的 `#fanOut` 仍是构造时冻结的 `boolean`，而 `RemoteAgentService.create` 传给它的是启动瞬间求值的 `remoteUiAttached(ctx)`。`dualAnswer: both` 下，远端 agent 启动后才连上的远端 Web UI 看不到提问卡片（审批正常）；启动时有浏览器、之后断开的情况则下一次提问仍会走 `next()` 并因零投递挂起。现有 `dual-answer.test.ts` 只覆盖 `fanOut: true` 的静态值 | 把 `QuestionBridge` 的 `fanOut` 选项改成 `boolean \| (() => boolean)`，在每次 `ask()` 通过订阅者门后求值一次为局部值（同一请求内不二次求值），并补测试：函数从 false→true 后下一次提问双发、true→false 后只走本地不调 `next()`；静态值行为不变 |
| **`cordis.patch.yml` 仍写已删除的 `provisionRetryLimit: 3`**（详见[重连预算](#重连预算按次数计时而重启按秒发生)） | 插件 bundle 配置里的死键；[config.ts](../../packages/local-plugin/src/config.ts) 的 schema 非严格，实测静默保留该键但 `resolveConfig` 结果里没有它，`reconnectWindowMs` 正常；不改变行为，但误导调参者并与「整个删掉了」矛盾；`local.test.ts` 的默认值断言不读此文件 | 删除 `packages/local-plugin/cordis.patch.yml` 的键和那三行注释；或让 `resolveConfig` 拒绝未知旧键 |
| **无真实 `timeout` 的宿主上 `dsh plugin add` 的 300 s 上限失效**（详见[profile 锁](#profile-锁没有上限)） | `packages/installer/src/prelude.ts` 在找不到 `timeout` 时定义 shim；`packages/installer/src/script.ts` 只打印 `the plugin add is unbounded` 后照常执行，不会把 pnpm 放进进程组按组终止。只剩 `profile-lock.ts` 的 10 分钟回收与 60 s 报告兜底 | 明确支持范围并在文档写明条件性保证，或在无 `timeout` 时用 `setsid` + 看门狗执行有界终止 |
| **镜像会话的路径打开入口在 pinned DSH 上是空操作**（[open-items.md](open-items.md#人工验收需要一个人不写进代码) 已登记） | 安装的 `dsh-api-session-controller` 已没有 `openWorkspacePath`/`workspacePathApplications`；`packages/local-plugin/src/remote/namespaces.ts` 的 `installMirroredPathOpening` 什么都不替换；0.3.0-rc.4 的 `@deepseek-ai/dsh-api-workspace-files` 提供 host 级 `desktopFiles.open`/`applications`，本插件源码里 `desktopFiles` 零命中 | 适配 `desktopFiles` 的镜像路径拒绝，或明确决定不覆盖并同步内部页 |
| **`release-preflight` 仍用旧二元 API**（详见[三态查询](#三态查询把问不到读成没发布)） | `scripts/release/release-preflight.mjs` 的 `registryProblem` 与查询仍返回 `{published, failure}`；`unknown` 打 FAIL 后以 exit 1 退出，不放行但不同于 `publish-local.mjs` 的 `UNVERIFIED_EXIT`（3）。`scripts/lib/registry.mjs` 本身三态齐全，测试也分在两边 | 改用 `readRegistryVersion` 并让 unknown 走 `UNVERIFIED_EXIT` |
| **文档门禁不拦裸 `:123` 引用**（详见[页面用行号指代码](#页面用行号指代码)） | `scripts/check/check-docs-links.mjs` 的 `LINE_CITATION` 只匹配 `.<ext>:123`；`docs/contributing/development.md` 的「文档门禁」说两种拼法都拦。当前 `docs/` 未见实际裸行号引用 | 扩正则并加测试，或收回文档里的承诺 |
| **三库包测试工程「`include` 带 `src`」没有门禁**（详见[测试工程](#36-个测试文件从未进过任何-tsc-program)） | `scripts/check/check-test-projects.mjs` 的 `simpleModeProblems` 只查库包测试工程存在、覆盖 `test/` 且被 `typecheck` 执行；不查 `include` 是否还含 `src`；`check-test-projects.test.mjs` 对该函数零用例。三包当前配置正确（`include: ["src","test"]`） | 在 `simpleModeProblems` 检查解析出的 `fileNames` 覆盖 `src/` 源文件，并补测试 |
| **`@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` 的耦合 peer 没进 `peer-range.test.ts`**（详见[依赖范围](#依赖范围只随被测的-03-线移动)） | 测试只聚合 `@deepseek-ai/dsh*` 的 peer；`cordis`（`>=4.2.0 <4.3.0`）与 `schemastery`（`>=3.20.0 <4.0.0`）的范围字符串当前一致但没有守卫 | 把这两个耦合 peer 纳入一致的默认范围/拒绝测试，或收回「三个耦合 peer 都逐条钉住」的说法 |
| **目录选择的第三级 `remote.directoryPicker` 无测试**（详见[两个宿主](#同一个能力在两个宿主上失败方式不同而测试只认识其中一个)） | `packages/local-plugin/test/client/workspace-add-dialog.test.ts` 的 `choosing a local folder` 已覆盖桌面桥（`__DSH_DIRECTORY_PICKER__`）与 `uiWorkspace.pickDirectory` 两级；没有驱动 `remote.directoryPicker` 的用例。宿主 preload 是否仍装桌面桥本仓库看不到 | 补一例 `remote.directoryPicker` 驱动；上游桥存在性需真桌面核实 |
| **`fault.restart-remote` 的重复进程扫描在 macOS 上会恒为 0**（详见[断言](#一个断言写对了样子却比不出东西)） | `scripts/acceptance/verbs/fault-verbs.mjs` 的 `restartRemoteScript()` 用 `pgrep -f "dsh web"` 加读 `/proc/$q/environ` 取 `DSH_HOME`，无平台分支；macOS 没有 `/proc`。现因 `describeLiveSquatter` 已拒第二进程，这个检查只是观察者 | 若支持 macOS 验收宿主，改用 `ps eww`/`lsof` 的读法 |
| **真主机/真模型/真浏览器验收未在本次复跑** | 本地 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm typecheck`、`pnpm test` 全部 exit 0：2671 通过、20 跳过（本机 Windows 无 POSIX shell/PTY/符号链接权限，与 Linux `timeout`/systemd 相关）、0 失败。跳过项里含 `profile-lock.test.ts` 的真实进程组与若干 `remote-agent` PTY 用例；`scripts/acceptance/` 各场景需要可达 SSH 主机，从不进 CI | 在真主机上跑 `node scripts/acceptance/suite.mjs --target <alias>`；本页涉及的真机数字与场景结论只作为历史/静态核对 |

**与此相关但不属于本页历史条目的文档漂移**（内部机制页，供另行修正）：[session-events.md](../internals/session-events.md) 仍把轮询并发写成只有进程级 FIFO `MAX_CONCURRENT_POLLS`（未提 `PollGatePool` 的每主机 2 道），并把冷且追平分支写成「无论 `turnBoundary` 怎么说都置假 running、然后冲刷收件箱」（现行 `#settleColdRemote` 按 `openTurnStartSeq` 判断且只 `#refreshPending` 读远端、不写日志）；[connection.md](../internals/connection.md) 的发现伪代码仍用 `!isAgentLive(parsed)`（实际 `isAgentReachable(parsed, pidAlive)`），上限表仍列不存在的 `MAX_ENTRIES`（实为 `MAX_LISTED_ENTRIES`，且它是两端共享常量）；[discovery.ts](../../packages/protocol/src/discovery.ts) 的 JSDoc 引用了不存在的 `agentStatePidAlive`；若干源码注释仍指向已删除的 `docs/contributing/testing.md` 或写着 `fileUploads.upload`（实为 `uploadStream`）。

相关页：[development.md](development.md)（构建、打包与文档门禁）、[acceptance.md](acceptance.md)（真实主机验收怎么跑）。
