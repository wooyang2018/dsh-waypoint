# 远端工作区的整体架构

这页写给刚接手本仓库的开发者，回答两个问题：一个远端目录怎么变成侧栏里的本地工作区，以及想改一处行为该从哪个包下手。连接的握手细节、镜像算法、文件与终端的拦截各有专页，这里只给地图。

这个插件同时把四样东西放进**本地** DSH 进程：主机注册表、SSH 隧道、本地会话镜像、以及挂在镜像会话上的门面 Agent。远端跑一个完整的 `dsh web`，外加 `dsh-waypoint-agent` 插件注册的 HTTP/SSE 路由。侧栏看到的是本地会话，真正执行的是远端。

```text
本地 DSH 进程                                      远端主机
┌──────────────────────────────────────┐        ┌────────────────────────────────┐
│ workspaceRegistry.create(锚点)        │        │ dsh web (127.0.0.1:随机端口)    │
│ sessions.create(seed=远端事件日志)     │ ssh -L │  └ dsh-waypoint-agent 路由      │
│ agents.enter(RemoteMirrorAgent)       │◀──────▶│     /dsh-waypoint-agent/api/v1  │
│ HostsApi ── /api/dsh-waypoint ──┐     │        │                                │
│                                 ▼     │ ssh -R │ workspaces/sessions/PTY/files  │
│ RemoteHostsService ── RemoteAgentClient ──────▶│ 模型调用（直连或经本机代理）     │
└──────────────────────────────────────┘        └────────────────────────────────┘
```

关键在于：**没有第二个界面，也没有第二个 agent loop**。远端 DSH 始终是执行的拥有者，本地会话只是远端已提交事件日志的一份持久化投影（`packages/local-plugin/src/mirror/service.ts` 的模块注释把它写成一条设计约束）。直接收益是侧栏、会话装配器、输入框、工具卡片、停止按钮全部复用既有代码路径。

代价也落在同一处：镜像必须自己维护"远端 seq ↔ 本地 seq"的映射，任何一处它接不上的空洞都会让跟随停下。

## 本页导航

这是机制地图的入口页：先看总图与四件事，再按「想改什么」跳出去。

| 你想知道 | 节 |
|---|---|
| 一个远端目录怎么变成本地工作区 | 本文开头那张图 + [§1 四件事](#1-四件事) |
| 哪个包负责什么 | [§2](#2-每个包拥有什么) |
| 插件替换了 DSH 的哪些服务 | [§3](#3-被替换的-host-服务) |
| 这套设计的代价与已知限制 | [§4](#4-代价与已知限制) |
| **我要改 X，该看哪一页** | [§5](#5-想改某处行为看哪里)——这张表是整页的出口 |
| 三条贯穿全局的取舍 | [§6](#6-三条贯穿全局的取舍) |
| 最大的那个类怎么读 | [§7](#7-mirrorservicets-的四个枢纽) |
| 这些结论怎么被验证 | [§8](#8-这些结论怎么被验证) |

## 1. 四件事

| 那件事 | 是什么 | 代码入口 | 细节在哪 |
|---|---|---|---|
| 主机注册表 | 一份 `hosts.json`，记每个 SSH 目的地、连接阶段、远端事实与 bearer token | `RemoteHostsService`，`packages/local-plugin/src/service.ts` | [connection.md](connection.md) |
| SSH 隧道 | 一条常驻 `ssh -L`（本地端口 → 远端 `dsh web`），代理模式下再加一条 `ssh -R` | `packages/local-plugin/src/ssh/` | [connection.md](connection.md) |
| 镜像 | 用远端已提交事件 seed 一个本地 `Session`，再按 `mirrorPollMs` 轮询追加 | `RemoteMirrorService`，`packages/local-plugin/src/mirror/service.ts` | [sessions.md](sessions.md)、[session-events.md](session-events.md) |
| 门面 Agent | 一个实现 `Agent` 接口的类，让 DSH 把镜像会话当成可寻址的 Agent | `RemoteMirrorAgent`，`packages/local-plugin/src/mirror/agents.ts` | [sessions.md](sessions.md#3-门面-agentremotemirroragent) |

`apply` 按依赖顺序挂载这些：先构造 `RemoteHostsService` 与 `RemoteMirrorService`，再 `mirrors.start()` → `service.start()` → `mirrors.sync()`，最后才注册 `/api` 路由、Host 服务替换与模型工具（`packages/local-plugin/src/index.ts` 的 `apply`）。顺序是刻意的：镜像必须在第一次读主机库或第一次 `await` 连接之前就拥有自己的关系表，否则启动时的重放会把远端会话当成本地会话处理。

## 2. 每个包拥有什么

| 包 | 运行时角色 | 入口 |
|---|---|---|
| `packages/local-plugin` | 主机注册表、隧道、凭据路径、镜像服务、`/api` 路由、设置页、模型工具 | `packages/local-plugin/src/index.ts` 的 `apply` |
| `packages/remote-agent` | 装进远端 `web` profile 的 DSH 插件，注册 loopback HTTP/SSE 路由 | `packages/remote-agent/src/index.ts` 的 `apply` |
| `packages/protocol` | 路由表、信封校验、SSE 解析、带类型客户端 | `packages/protocol/src/client.ts` 的 `RemoteAgentClient` |
| `packages/installer` | 生成并执行远端 bootstrap 与重启脚本（scp + `bash -s`） | `packages/installer/src/provision.ts` 的 `provisionRemoteAgent`、`src/restart.ts` 的 `restartRemoteAgent` |

`packages/protocol` 不是发布包：发布流程只发 `dsh-waypoint` 与 `dsh-waypoint-agent`，`scripts/build/build-host.mjs` 把它打进 host 入口，所以打好的 tarball 不依赖它。[protocol.md](protocol.md) 的导出清单是它的公开面的权威描述。

## 3. 被替换的 Host 服务

边界不在一个点上。`packages/local-plugin/src/index.ts` 在 **24 个** Host 服务上替换方法，**绝大多数**都过一道契约检查，这样一次重命名某个方法的 DSH 升级会被**报告**出来，而不是安静地什么都不路由（两个例外写在下面）。它们分四组。

那个数字和这份名单**只在这里写一次**，其余页面链接过来——它此前在三处各写一遍（22、23、20 个 `REQUIRED_*`），而三处都不对。要核对时不要相信这份表：`grep -o "ctx.get('[a-zA-Z]*')" packages/local-plugin/src/remote/*.ts | sort -u` 加上 `index.ts` 里那两张表才是答案。

| 组 | Host 服务 | 替换决定了什么 |
|---|---|---|
| 运行时路由 | `subprocess`、`fs`、`sandbox`、`sandboxPolicy`、`workspaceChanges`、`workingDirectory` | 一次调用在**本机**跑还是在**会话所属主机**跑（[files-and-terminals.md](files-and-terminals.md)） |
| 文件树与终端 | `workspaceFiles`、`sessionFileReferences`、`terminalController` | 原生文件面板、搜索、`@` 菜单与 PTY 的答案来自哪台机器（[files-and-terminals.md](files-and-terminals.md)） |
| 会话自有状态 | `sessionController`（队列、重命名、fork、模型选择、路径打开）、`workspaceRegistry`（归档与取消归档）、`workspaceController`（工作区重命名）、`commands`、`sessionSkillCatalog` | 把一次写转发给会话的拥有者，而不是本地作答（[session-adapters.md](session-adapters.md)） |
| 镜像命名空间策略 | `goals`、`agentTeams`、`jobController`、`subagents`、`messageFeedback`、`sessionFeedback`、`sessionToolResults`、`agentPresets`、`permissionPresets`、`approval`、`userQuestions` | 逐命名空间决定转发、拒绝还是留本地（[session-adapters.md](session-adapters.md)）。`approval` 是 `dsh-user-approval` 注册服务时用的名字，与包名不同 |

另有 `tools` 上的**注册**（不是替换）：13 个 `remote_*` 模型工具，外加一条 `tools/pre-execute` 守卫，让每个主机写操作先要一次审批（`packages/local-plugin/src/tools.ts`）。

替换可以保留原方法并委派：文件适配器对本地路径转发 `read`/`stat`，终端控制器对本地会话转给原实现。契约名单在 `packages/local-plugin/src/remote/patch-contract.ts`，每个 `REQUIRED_*` 常量列出某组适配要求活服务暴露的每个方法，`checkPatchContract()` 拿它和活服务比对。常量的**个数不写在这里**：`grep -c "^export const REQUIRED" packages/local-plugin/src/remote/patch-contract.ts` 是唯一权威，因为每加一个适配器它就会变，而写死的数字不会。

每个适配器是否还按 `signatures` 校验形状，见 `UNMEASURABLE_STOCK_SHAPES`——五个服务的方法没有可量的运行时属性，那一半只有名字检查。

**谁真正调用了 `checkPatchContract`，和名单本身一样重要**：**文件名里有检查逻辑不等于文件里有调用**。逐个文件数一遍调用点：

| 文件 | 文件内调用 `checkPatchContract` 的次数 |
|---|---|
| `remote/namespaces.ts` | 12 |
| `remote/archive.ts` | 1 |
| `remote/rename.ts` | 1 |
| `remote/workspace-rename.ts` | 1 |
| `remote/patch-contract.ts` | 1（函数定义本身） |
| 其余 `remote/*.ts`，含 `files.ts`、`catalog.ts`、`file-references.ts`、`workspace-changes.ts`、`subprocess.ts`、`fs.ts`、`sandbox.ts`、`session-queue.ts`、`working-directory.ts`、`terminal-controller.ts` | **0** |

（每一行的数字同样会变，`grep -c "checkPatchContract(" packages/local-plugin/src/remote/*.ts` 是核对它的方式。）

没有调用的那些不是没人查，而是**查在了别处**：

- `files.ts`、`catalog.ts`、`file-references.ts`、`workspace-changes.ts`、`subprocess.ts`、`fs.ts`、`sandbox.ts`、`session-queue.ts`、`working-directory.ts`、`terminal-controller.ts` 全部由 `index.ts` 的 `installChecked` 这一个共享门代劳：它先 `checkPatchContract`、再 `logger.warn`、再安装、并把结果写进 `routing` 汇（`index.ts` 的 `installChecked`）。
- `catalog.ts` 还多一层显式检查，写在 `index.ts` 的 `ctx.inject(['commands' | 'sessionSkillCatalog'], …)` 块里（`index.ts` 内联的 `!checkPatchContract(target, methods).active`），因为它要在装配期就决定是否打日志。
- `sandbox-policy.ts` 自己判 `typeof service.resolve !== 'function'`，不走名单。
- `tools` 只有**注册**，完全没有契约检查——它是本页唯一一个「替换表里有、契约检查里没有」的服务。
- `archive.ts` 与 `rename.ts` 各自导出一个 `checkArchiveContract` / `checkRenameContract` 薄包装，`index.ts` 在安装前调用它们再告警。

比对结果落地的地方不一样：`workspaceFiles` 与 `workingDirectory` 把结果交给 `routing` 汇，于是设置页上有 `fileRouting` / `workingDirectoryRouting` 两行；`subprocess`、`sandbox`、`fs`、`workspaceChanges` 没有这样的字段，一次重命名只会进启动日志，没有任何设置卡片显示它。[adapting-to-dsh-releases.md](../contributing/adapting-to-dsh-releases.md) 的 §3 是逐条列出这些名单的迁移清单。

## 4. 代价与已知限制

| 限制 | 直接原因 |
|---|---|
| 超过 `mirrorMaxEvents` 的远端会话只镜像尾部 | 快照的语义是"最新一页"，更早的历史留在远端界面（[sessions.md](sessions.md)） |
| 冷会话没有事件流，只能轮询 | 跟随需要内存里的日志，所以远端答 `session/not-live`；写不受影响，因为追加进会话的路由会先 resume（[session-events.md](session-events.md#5-上行事件流与序号映射)） |
| 锚点目录是空的，本地读 `fs` 看不到任何东西 | 远端内容从不落到本地磁盘 |
| `workspaceFiles` 的方法被改名会关掉文件路由，但**不是安静的** | 安装步骤先 `checkPatchContract`，不通过就告警并把 `fileRouting: 'bypassed'` 写进 routing 汇，设置卡片上会显示这一行（[files-and-terminals.md](files-and-terminals.md)） |
| `workingDirectory` 的方法被改名会重新拿本地磁盘校验远端 cwd | 对着 `REQUIRED_WORKING_DIRECTORY_METHODS` 检查，报告 `workingDirectoryRouting: 'bypassed'`（[files-and-terminals.md](files-and-terminals.md)） |
| 比 `type` 字段更老的 agent 把远端目录报成普通文件 | 该字段在协议上可选，缺它时本地适配器答 `result.type ?? 'file'`——**不是报错，而是目录看起来像文件**。今天的 agent 已经对目录答 `directory`（`fileStat` 专门为此不再抛错），所以这一条只对旧 agent 成立 |
| 落在所有镜像工作区之外的远端 cwd 无法从本地菜单到达 | `fs` 适配器只经由工作区根把远端路径归属到主机，拒绝猜一个；agent 自己的工具仍能在那个目录里跑（[mirror-host-resolution.md](mirror-host-resolution.md)） |
| 镜像会话的子 agent 起在主机上，主机 profile 没组合过的 backend 不可用 | 子会话属于拥有其父会话的进程——目录、seed、工具都是那个世界的——所以 start 转发而不模拟，拒绝时点名 backend（[sessions.md](sessions.md#3-门面-agentremotemirroragent)）。它**刻意**不映射到另一个 backend：`fork` 读父会话已完成的轮，`spawn` 不读，换一个会报一次看不到对话的交接 |
| 转发出去的子会话激活握在主机进程里，主机重启就丢 | `result` 与 `dispose` 属于主机运行时返回的对象，无法从 Session id 重建。登记表有界且在内存里，缺失的 receipt 答 `subagent/unknown-child`，镜像把它报成 `subagent/receipt-lost` 而不是编一个结果（[sessions.md](sessions.md#3-门面-agentremotemirroragent)） |
| 转发的子 agent 起始提示不带图像 | `file` 部件已经转发（与 prompt 路由同一次 `fileUploads.uploadStream` 准入，主机把字节存成自己的引用）；`image` 仍被拒绝，因为它的内容块引用的是 `admitPromptContent` 铸造的**归一化**引用，而不是这次共用的准入 |
| 未被 §3 列出的服务仍由本机作答 | 只拦截那张表里的服务。`tools` 只有注册、没有替换；`ctx.fs` **刻意只改读方法**（写仍落在本机那一侧，见 `packages/local-plugin/src/remote/fs.ts` 的 `replaceMethods`），因为写远端文件得走远端的路径校验，而那不是一次 `fs` 调用能表达的。**远端 diff 已经在表内**：改动卡片与 diff 走 `workspaceChanges` 的 `summary`/`diff` 转发到主机（`REQUIRED_WORKSPACE_CHANGES_METHODS`） |
| 需要 SSH 可达；不做中继或 NAT 穿透 | 目前只有 `ssh -L` / `-R` |
| 不支持 Windows 远端 | bootstrap 是 POSIX bash，Node.js 也按 Linux/macOS 处理 |
| 远端终端需要一个有 `node-pty` 预编译的 OS | PTY 由 `@lydell/node-pty` 在 agent 进程里 fork，平台包里带二进制；没有解释器也没有 helper 进程 |
| 转发到不同本地端口会打断 dev server 的绝对 URL | 页面会写出自己的 origin；对应的行会告警，修法是相对 URL 或 `base`（[port-forwarding.md](port-forwarding.md)） |
| 端口转发可用，但页面仍拒绝在侧栏渲染 | 原生浏览器的 iframe 策略（`X-Frame-Options`、混合内容）不因一次转发而改变（[port-forwarding.md](port-forwarding.md)） |
| 已发布的端口在重启或重连后消失 | 集合只在内存里；下一次点击会重新发布（[port-forwarding.md](port-forwarding.md)） |
| 纯文本里的无 scheme 地址点不动 | 拦截器只读 `a[href]`，改写转写文本去补链接的方案被否掉（[port-forwarding.md](port-forwarding.md)） |
| 远端 agent 早于 `session.catalog` 时镜像的 `/` 菜单是**具名拒绝**，不是空菜单 | 目录按 capability 协商，缺它时 `requireCapability` 抛 `agent/unavailable` 并指向"重装 agent"，绝不回落到本机 catalog——本机那份描述的是这台机器的登记表，把它显示在远端会话下正是这套分类要消除的分歧（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)） |
| 转发命令的结果可能晚于它自己的请求超时 | handler 合法地可以跑几分钟；结算仍从镜像日志回来（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)） |
| 压缩过的镜像只剩命令行，没有压缩卡片 | 只在窗口丢掉 checkpoint 的 span 或 agent 更老时发生：`isInjectedContext` 之外的事件都重放，包括压缩括号，放不下的卡片退化成命令行（[session-events.md](session-events.md#9-压缩卡片的重建)） |
| 远端读失败时镜像的 `@` 菜单退回本机文件 | 空菜单会断言远端项目没有文件，所以只记日志并保留本地答案（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 恰好落在镜像远端工作区里的本地路径被当成远端引用转发 | 归属先于拼写：远端菜单搜的就是那棵树，所以那里的路径算远端的；暂存附件仍可覆盖本地文件（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 落在所有镜像工作区之外的远端 `/cd` 在 POSIX 客户端被当成本地路径 | 没有工作区根认领它，就无法与本地路径区分；与文件菜单同一个边界（[mirror-host-resolution.md](mirror-host-resolution.md)） |
| 远端缺 `fileReferences` provider 时 `@` 菜单是**具名拒绝**，不是本机列表 | 远端对这种组合答 `request/invalid`；适配器据那句固定文案把它与『读失败』分开，给 `agent/unavailable` + 『重装 agent』的文案——一个永远不会服务这个菜单的组合，值得说的是原因而不是一个别的列表（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 镜像会话的 goal、Team 模式与 job 名单路由需要较新的远端 agent | 每条路由按 capability 协商（`session.goals`、`session.team`、`session.jobs`）；老 agent 像断连主机一样被拒绝，而不是退回本地写或空名单（[sessions.md](sessions.md#3-门面-agentremotemirroragent)） |
| 镜像会话拒绝子 agent 的 prompt 与 interrupt、消息反馈、会话反馈、实时工具结果（`jobs.kill` 已转发） | 每一项都写远端进程拥有的状态，且各有不同的理由：子会话控制与实时工具值只存在于跑过那个工具的进程内存里，反馈会写进没人对账的日志。`jobs.kill` 曾经也在这里，但那条理由是「本版本没有相应路由」——那只是没做，已经补上（[sessions.md](sessions.md#3-门面-agentremotemirroragent)） |
| 对镜像会话做 fork 需要较新的远端 agent | `session/fork` 按 capability 协商；老 agent 像断连主机一样被拒绝，而不是把重放切进一个没人能跑的子会话（[sessions.md](sessions.md#8-归档重命名与-fork)） |
| 被拒绝的 fork 显示通用"could not fork"而不是"打开源会话" | 镜像把 DSH 的 `session/fork-unavailable` 与 `session/migration-required` 重新抛成结构性 RemoteError，因为 Gateway 只为那种形状保留 code，侧栏的迁移动作按它分支（[sessions.md](sessions.md#8-归档重命名与-fork)） |
| 镜像会话上 `/export` 被拒绝，页头下载给出远端界面提示 | ZIP 路由读的是**持久化**日志，而 seed 出来的镜像没有，下载会答 `session not found`；导出远端自己的日志需要本版本没有的下载通道（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)） |
| `schedule` 不镜像，镜像的 job 名单只读 | `remote.schedule.*` 是主机全局登记表而不是会话状态，kill 一个 job 需要拥有 id 映射的路由（[sessions.md](sessions.md#3-门面-agentremotemirroragent)） |
| 远端 job 的 `spillPaths` 指的是远端主机上的文件 | 名单帧是远端自己的投影，原样转发；本地读不到那些路径（[sessions.md](sessions.md#3-门面-agentremotemirroragent)） |
| 在已物化的镜像会话上选 preset 被**转发**给宿主，宿主的拒绝原样回到界面 | `agent-preset/selected` 是宿主日志的事实，远端注册表会重组 Agent 并追加它；会话已开始过一轮时它答 `agent-preset/locked`，那句话就是用户要读的答案。本地不写任何节点；草稿仍走原装方法，由 `createSession` 消费（[sessions.md](sessions.md#3-门面-agentremotemirroragent)） |

「评估过、决定不做」的那几项——`mirror/service.ts` 的端口化、三份 `agentFor` 的合并、`remote-agent/service.ts` 的单类拆分、`workspace-add.ts` 的手写 DOM、`attachment.read` 的流式化——连同当时量过的规模与不做的理由，记在 [pitfalls.md](../contributing/pitfalls.md#明知的未做项)。

**这张表有多少行不写在这里**，因为行数会随每一次得到结论的代价变化，而写死一个数会让它安静地过期——这一页已经因此错过一次：`5e54560` 修掉一行之后，说明句里那个读数还停在旧值上。要核对时数一遍：

```sh
sed -n '/^## 4\. 代价与已知限制/,/^## 5\./p' docs/internals/architecture.md | grep '^| ' | grep -v '^| 限制 ' | wc -l
```

`grep '^| '` 会连表头一起数进来，所以后面那个 `grep -v` 是必需的——少了它，你数出的行里会多出两列表头，而那个数没有意义（它把表头当成了一条限制）。

### 4.1 这 33 条各自的处置

上表把两类东西写在了同一个形状里：**约束**（本仓库改不动）与**决定**（我们选了不做）。读者从「已知限制」四个字里分不出它们，而后续动作完全不同——前者只能写文档，后者是一张待办。下表给每一条一个处置，行号是上表从上往下数的第几行（表头不算）。

**为什么「需要一条协议」不构成理由。** 这条隧道两端都是本仓库的代码（`packages/protocol` 的路由表、`packages/remote-agent`、`packages/local-plugin`），`provisionRemoteAgent` 成对部署它们，每条路由都过 `AgentCapability` 协商。所以「加一条路由」等于「加一条我们自己的路由」，旧 agent 按能力降级。把它当成不可逾越的边界，是把第三方 API 的规则套在了自己的线上——上一轮复核正是这么错的。

**但「路由在我们手里」不等于「消费方在我们手里」。** 有几条卡在 DSH 客户端或运行时才注册的服务上（第 30 行的 `sessionLogDownload` 在已安装依赖里根本不存在），这些如实归为「仓库外」，而不是继续乐观。

| # | 处置 | 落点与代价 |
|---|---|---|
| 1 | **待办·中** 加一条分页读：`GET /sessions/:id/events?from=&count=`，`sessionPersistence.open().read` 已在用 | 挂载成本随历史增长；`seedWindow` 的「切在轮次边界」必须保留 |
| 2 | **待办·中** `assertCanFollow` 先 `resolveLiveSession`（复用 `resolveAgent` 的 resume）再跟随；本地按**需**开流 | 必须按需，否则 40 行侧栏 = 40 个 agent |
| 3 | **不做** 物化镜像（读穿缓存）是一个独立项目 | 同一份字节两个写者；所有 `remote/` 适配器变缓存 |
| 4 | **仓库外** 方法名在 `@deepseek-ai/*` 包里 | 检测已可观测（`fileRouting: 'bypassed'`） |
| 5 | **仓库外** 同上 | `workingDirectoryRouting: 'bypassed'` |
| 6 | **已修** 缺 `type` 时先 `file.list` 探测：列得出是目录，列不出退回 `file` | `remote/fs.ts` 的 `probeDirectory`；`remote-fs.test.ts` 两例，撤掉即红 |
| 7 | **已修** `fs` 的 `order` 补 `session` + `lastResolvedSession()` | `remote/fs.ts`；`remote-fs.test.ts` 两例，撤掉即红 |
| 8 | **不做** 远端 profile 由我们写，但为每个 subagent backend 预组合会破坏远端启动 | 与 `reconcileModelEnvironment` 同一类风险 |
| 9 | **仓库外** `result`/`dispose` 是重启后已销毁的活对象 | 近似折叠是**另一个事实**，代码明说不编 |
| 10 | **已修（一半）** 子 agent 的起始提示带 `file` part，复用 prompt 路由的 `fileUploads.uploadStream` 准入；本机读本地存储、按 `MAX_FORWARDED_FILE_BYTES` 限长，主机把字节存成自己铸的引用 | `subagentPromptParts`（本地）、`#admitForwardedFileReference` 与 `#stageForwardedFile`（主机）、`subagent.files` 能力；`mirror-subagent-attachments.test.ts` 四例 + `subagent-attachments.test.ts` 四例，撤掉任一端的准入即红。`image` part 仍拒绝：它要 `admitPromptContent` 铸造的归一化引用，不是这次共用的准入 |
| 11 | **不做** `ctx.fs` 只改读是有意的 | 写远端要冲突规则；与第 3 条绑一起才有意义 |
| 12 | **仓库外（表述已改）** 自建中继要本仓库发不出去的基础设施；**跳板机是支持的**——`sshBaseArgs` 只注入 `-o`、目标是别名，用户 ssh config 的 `ProxyJump` 会被尊重 | 见上表修订后的措辞 |
| 13 | **待办·大，但一半是决定** Windows 远端不是 OS 约束，是 bash 渲染 + `uname` 闸 + `StartMode` 三处我们的决定 | 每个字节级脚本断言都要第二份渲染器 |
| 14 | **待办·中，一半在仓库外** 预编译平台集在 `@lydell/node-pty`；「加载不了就整台主机没终端」是 `probePty()` 的全有全无分支 | 可选：`util-linux script` 兜底，或明说降级的 pipe 模式 |
| 15 | **仓库外（表述已改）** 页面自己写出的 origin 是字节事实 | `planLocalPort` 已优先沿用远端号，只在本地被占时才换号 |
| 16 | **不做** 浏览器策略，且不做响应头剥离代理 | 剥离响应头 = 插件 MITM 且仍失混合内容与 framebusting；正确解法早已存在：`ForwardDelivery` 的载体回退 |
| 17 | **已修** 发布意图记进 `HostRecord.publishedPorts`，卡片读行时惰性重建（一次两条）；新增 `host/ports/unpublish` 与卡片上的「取消发布」 | `service.ts` 的 `#rememberPublishedPort`/`#restoreForwards`/`unpublishPort`；`mirror-published-ports.test.ts` 四例 |
| 18 | **不做** 通用链接化已被 `pitfalls.md` 否掉；窄版（只为 `127.0.0.1:port` 加链接）收益不抵重渲染与选中/复制的破坏 | — |
| 19 | **仓库外** 老 agent 的能力集；`autoProvision` 默认会重装自愈 | 拒绝是正确行为 |
| 20 | **待办·中** 命令「准入即答 + 结果走重放事件」，不再阻塞到 handler 结算 | 每个命令表面换形状；超时不再抛也会掩盖真卡死 |
| 21 | **待办·中** 与第 1 条共用分页读：checkpoint 的 span 落空时按区间补取 | seed 多一次往返；本地表面出现窗口本不打算显示的历史 |
| 22 | **已修** 远端读失败不再退回本机列表，答 `agent/error` 并点名主机；远端答「空」仍是空列表 | `remote/file-references.ts`；`remote-file-references.test.ts` 两例，撤掉即红 |
| 23 | **待办·小** `#isRemoteMenuPath` 前加一道 `mintedHostForPath` 判别 | 与第 27 行的反向情形互换，并让菜单来源变成可见结果的依赖 |
| 24 | **已修（随 7）** `fs` 与 `subprocess` 都已传会话证据；`working-directory` 用快照兜底 | 残余：POSIX 上本机同名文件仍按本机优先，这是有意的 |
| 25 | **已修** 远端答「没有 provider」→ 具名拒绝 `agent/unavailable` +「重装 agent」 | 同第 22 条的落点 |
| 26 | **仓库外** 能力协商；`autoProvision` 自愈 | — |
| 27 | **部分已修** `jobs.kill` 已转发作 `session.job-kill`（远端注册表自己停，本机从不发信号）；剩余三项各自待办 | 子 agent prompt/interrupt 需活子会话（有，缺路由）；反馈会与镜像重放争第二个写者；实时工具结果需要自己的有界流与合并，否则会压满唯一那条隧道 |
| 28 | **仓库外** `session.fork` 按能力协商 | — |
| 29 | **不做** 两个可操作 code 已由 `mirror/refusals.ts` 保留；残余是 DSH 自己的文案表，仓库外的部分是它，仓库内的部分不值一个补丁 | — |
| 30 | **仓库外** `sessionLogDownload` 不在依赖里（运行时注册），`ui.*` 只解析主文档 | — |
| 31 | **待办·中** 只读：`remote.schedule.list`（host 级）+ 设置页一段 | 第一个非按会话寻址的镜像面，需要 UI 归属 |
| 32 | **已修正为协议注解** `spillPaths` 无任何本地消费点，它不是功能缺陷 | 见上表 |
| 33 | **已修** `POST /sessions/:id/preset` + `session.preset` 能力；本地不再替宿主判断，拒绝原样带回 | `remote-agent` 的 `selectForwardedPreset`、`mirror/service.ts` 的 `forwardPreset`、`namespaces.ts` 的适配器；`mirror-agent-preset.test.ts` 五例，撤掉转发即红 |

**第 7 与第 24 条为什么能一条改掉一整类**：路径归属的第三层（「会话自己主机上的任何路径」）早就实现了（`mirror/path-owner.ts` 的 `session` 分支、`remoteContextForSessionPath`），`remote/subprocess.ts` 与 `remote/working-directory.ts` 都在用，**只有 `remote/fs.ts` 的 `order` 里没有 `session`**。DSH 的 `fs.resolve(path, opts: { cwd?, signal? })` 签名里没有会话，所以 `fs` 只能靠带 TTL 的 `lastResolvedSession()` 间接拿到——这是可用的近似而不是精确答案，把它写成「一行参数」会高估它。

**第 17 条为什么必须同时给「取消发布」**：`#doConnect` 的旧注释自己写着「重连不知道用户还要哪些」。把意图记下来回答了那个问题，但一条重建出来、用户却删不掉的端口会变成永久的幽灵行，记录还会在每次重启后重新造出它。所以移除入口与持久化是同一件事的两半。

**这张表回答「这道墙是不是真的」，不排期。** 真要做时，行号就是入口；四组「已修」由 `test/node/` 的用例守着，撤掉代码即红。

## 5. 想改某处行为看哪里

| 想改的行为 | 入口 |
|---|---|
| 连接阶段、重试、凭据路径 | `packages/local-plugin/src/service.ts`（`#doConnect`、`#modelPathFor`）（[connection.md](connection.md)） |
| 远端安装与重启 | `packages/installer/src/provision.ts`、`src/provision.ts`、`src/restart.ts`（[connection.md](connection.md)） |
| 工作区与会话的映射和同步 | `packages/local-plugin/src/mirror/service.ts`（`sync`、`#syncHost`、`#ensureMirrorOnce`） |
| 本地提示 → 远端 | `#sendPrompt` in `packages/local-plugin/src/mirror/service.ts`、`RemoteMirrorAgent` in `packages/local-plugin/src/mirror/agents.ts` |
| 远端事件 → 本地会话 | `#appendEvent`、`toSeedEvent`、`isInjectedContext`、`seedWindow`（后两者在 `mirror/events.ts`） |
| 新增一项远端能力 | `packages/protocol/src/routes.ts` + `packages/remote-agent/src/http.ts` + `RemoteAgentClient`（[protocol.md](protocol.md)） |
| 文件与终端路由 | `src/remote/files.ts`、`src/remote/terminal-controller.ts`（[files-and-terminals.md](files-and-terminals.md)） |
| 镜像会话的工作目录 | `src/remote/working-directory.ts`（[files-and-terminals.md](files-and-terminals.md)） |
| 镜像里的 `/` 菜单与命令执行 | `src/remote/catalog.ts`、`packages/remote-agent/src/catalog.ts`、`catalogAddressFor` in `src/mirror/service.ts`（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)） |
| 镜像里的 `@` 菜单 | `src/remote/file-references.ts`、`packages/remote-agent/src/file-references.ts`、`localPathReferences` in `src/mirror/events.ts`（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 镜像里 goal、Team 模式、job 读取或反馈该转发还是拒绝 | `src/remote/namespace-policy.ts`（分类）与 `src/remote/namespaces.ts`（适配器）（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 镜像的命令行要不要显示压缩卡片 | `isCompactionCheckpoint` / `localSpan` in `src/mirror/service.ts`；顺序要紧——先做 `surfaceOp` 重映射（[session-events.md](session-events.md#9-压缩卡片的重建)） |
| 远端 dev server 端口 | `src/client/link-forwarding.ts`（点击）、`src/client/loopback-url.ts`（哪些地址算）、`publishPort` in `src/service.ts`、`host/ports/publish` in `src/host-api/`（[port-forwarding.md](port-forwarding.md)） |
| 哪台机器持有模型 key | `#modelPathFor` in `src/service.ts`、`src/model/providers.ts`、`src/credentials/proxy.ts`（[model-credentials.md](model-credentials.md)） |
| 设置页行为 | `src/client/RemoteDevelopmentPanel.tsx` + `src/host-api/handler.ts` |
| 启动时的默认值 | `packages/local-plugin/src/config.ts` 的 `CONFIG_DEFAULTS`（[configuration.md](../usage/configuration.md)） |

## 6. 三条贯穿全局的取舍

上表逐条列了限制，但只有三条取舍真正决定了这套结构长什么样。读代码时如果某处看起来"绕"，八成是这三条之一在起作用。

**一、为什么宁可做投影，也不做转发 UI。** 把远端的 `/api` 整体代理过来、让浏览器直接对着远端 URL 跑，看起来最省事，但它过不了**身份**这一关：DSH 的会话装配器、工具卡片、队列、审批桥都以本地 `Agent` 实例为键，远端会话在本地进程里根本没有这样的实例。于是所有"这个会话是什么状态"的问题都会得到一个本地答案，而那个答案是编的。镜像的解法是造一个真实的本地 `Session` 并把远端事件喂进去——代价是必须维护序号映射与空洞语义（[session-events.md](session-events.md)），收益是**下游一切都不必知道远端存在**。代理方案被否掉的完整经过见 [pitfalls.md](../contributing/pitfalls.md#把远端-api-整体代理过来)。

**二、为什么按能力协商，而不按协议版本号卡。** `PROTOCOL_VERSION` 停在 `1`，新能力靠 `AgentCapability` 逐个协商。理由是两条失败曲线的形状不同：版本号一升，落后一个版本的 agent 会拒绝**每一次**调用，连本来能用的健康检查、列会话一起失效；而能力协商让落后的 agent 只失去那一项，其余照旧，并且客户端可以在**发出请求之前**就把那个按钮禁掉。代价是客户端必须逐项判断，写错一处就是静默降级——所以每项能力在 [protocol.md](protocol.md) 里都单列一行说明它为什么单独存在。

**三、为什么写操作能转发的转发、不能转发的明确拒绝，中间没有"先写本地"。** 归档、重命名、fork、goal、Team 模式、权限预设、模型选择每一项都写远端进程拥有的状态，而远端会把这些追加进它自己的会话日志——镜像随后把那次追加当成普通事件重放回来。如果本地先写一遍，就会出现两个写者写同一个事实，且远端那一份迟一步到达并覆盖掉本地的，用户看到的是自己的操作被撤销。所以这些适配器的规则统一为：能转发就转发，不能转发就**让这次操作失败并说明原因**，而不是写一个本地暂时正确的副本。归档这一对能力缺一个时也不例外——从前它"整体留给本地"，那让这一台机器看不见一个远端仍活着的会话，现在它拒绝。

## 7. `mirror/service.ts` 的四个枢纽

这个类绕不开四个私有字段，值得知道它们各自为什么存在——不是因为有一个检查在数它们（**那个检查已经删除了**，理由见 [pitfalls.md](../contributing/pitfalls.md#计量类预算全部拆除)），而是因为你要改动这个类时，这四个字段决定了哪些方法搬得走。

| 枢纽 | 剩下的是谁 |
|---|---|
| `#ctx` | `constructor`、`#createBlankSession`、`#mountRuntime`（`createScope(ctx, this)` 需要真实的 composition 对象）、`#forAttachments` |
| `#hosts` | 需要 `promptSession`/`createSession`/`forkSession`/`snapshot` 等真实远端调用的方法——这类没有本地答案 |
| `#state` | 表访问器（`#sessionRows`/`#workspaceRows`/`#hiddenRows`/`#document`）；文件格式本身在 `mirror/record-store.ts` |
| `#runtimes` | 下一次要处理的枢纽；把它当出口就是把耦合换个地方 |

**为什么这些访问器不算耦合。** 一个方法写 `this.#ctx.get('attachments')` 是耦合：它为了拿一个服务而命名整个 composition，因此永远搬不走。而一个 body 就是这次查询的 getter 之所以存在，正是因为**别的方法不必再命名枢纽**。若把两者算成一样，任何缩小耦合的改动都会被指标判为无效——这正是那个预算最终被删掉的原因之一。

**为什么 `#hosts` 降不下去。** 够到 `#hosts` 的方法里，绝大多数需要至少一次真实远端调用（`promptSession`、`archiveSession`、`snapshot`……）。给这些套一层更宽的接口只是多一层转发，耦合一点没少。降下来的那部分是只需要 `list`/`supportsAgent` 的方法，这两个问题从本地记录就能答，不碰隧道。

**这个类的形状现在由什么约束。** 不靠度量，靠三样东西：文件里的七段分节横幅（见下）、`mirror/` 下各模块的职责说明，以及**判断一次拆分是否值得看「搬走的东西有没有自己的状态机和测试」**——`approval-bridge.ts`、`question-bridge.ts`、`attribution.ts` 都能独立读懂、独立测试，按名字拆的那七次里成功的就是它们。

注释里引用的成员必须真实存在，这件事仍有机器看守：`` `#member` `` 形式的引用由 `scripts/check/check-doc-symbols.mjs` 校验，与 `docs/` 里的引用共用同一份成员集合。

### 7.1 长方法：它们是决策序列，不是状态大户

`service.ts` 里最长的四个方法之所以长，原因不是它们抓住的状态多：

| 方法 | 行数 | 引用枢纽的行 | 代码行 | 调用的私有兄弟方法 |
|---|---|---|---|---|
| `#mountRuntime` | 123 | 3 | 90 | 12 |
| `#sendPrompt` | 86 | 2 | 58 | 6 |
| `#poll` | 81 | 1 | 63 | 9 |
| `#syncHost` | 90 | 2 | 68 | 11 |

它们**几乎不碰枢纽**，所以"降低枢纽可达性"对它们无效；它们长是因为各自在**做一串决策**。对这类方法的正确做法是把每一步命名，不是把代码搬到别的文件——搬走会立刻需要那串兄弟方法，而每个兄弟方法才真的碰枢纽。

于是有了三个具名步骤：`#settleColdRemote`（一次冷远端轮询意味着什么）、`#enterAgentScope`（注册 façade 与回收陈旧注册）、`#mirrorSubagentDag`（把子代理按父挂载到不动点）。模型选择不在这份名单里：它只走 `installSelection` 一条路，提示不携带选择，所以「远端不认这个选型」直接变成一个报给用户的失败（见 [session-adapters.md](session-adapters.md#模型选择只有一条写路径)）。

**这条路的代价要说明白。** 净增的部分全是散文——签名、文档注释、空行。读者付一次散文的钱，之后每次读到的是更短的方法。拆与不拆的判据（以及"有没有网"比"块有多大"更决定风险）记在 [pitfalls.md](../contributing/pitfalls.md#风险与块的大小无关)。

### 7.2 导航：七段横幅

这个类有 227 个成员、8 110 行，所以它靠七段横幅定位。两个数字会随着改动漂移，核对时用 `grep -c` 而不是这句——曾经有一个检查每次 `pnpm typecheck` 都打印实测值，但那个检查已经删除了（[pitfalls.md](../contributing/pitfalls.md#计量类预算全部拆除)）。每段说明它为什么存在、**入口方法**是哪些：

1. **Lifecycle** —— `start`、`dispose`、`syncHostNow`
2. **Path attribution** —— `remoteContextForRemotePath` 等；改动前先读 [mirror-host-resolution.md](mirror-host-resolution.md)
3. **Workspace and Session retirement** —— `remoteWorkspaceGone`、`#retireWorkspace`
4. **Prompts, questions and approvals** —— `#sendPrompt`、`prompt`、`cancel`
5. **Mounting and reconciliation** —— `#ensureWorkspace`、`#ensureMirrorOnce`
6. **Event replay and streaming** —— `#poll`、`#followStream`、`#appendEvent`
7. **Durable record** —— `#load`、`#writeRecords`

模块注释指向横幅而不是重复那份清单，所以两者不会漂移。这在代码上是纯加法：没有成员移动、没有行为改变、没有引入新抽象。

### 7.3 这个文件值得哪种改动

**值得**：① 把有独立状态机的东西整个搬走（`approval-bridge`、`question-bridge`、`attribution`）；② 把同一个决策的多份副本收成一处（选型收窄 4→1、事件分类 4 表→1 表、**镜像停止 8 处→1 处**）；③ 让被引用的成员名真的存在、给文件加导航。

**不值得**：为了行数拆分；为了"更整齐"重构那些共享 24 个可变字段的核心方法。后者已经量过：`MirrorRuntime` 的字段做连通分量后是一个 24 字段的整体，删掉任意单个方法都切不开它——那是设计的结果，不是整理不够。这两个结论来自 30 次重构的实际效果，过程记在 [pitfalls.md](../contributing/pitfalls.md#结构与度量mirrorservicets)。

## 8. 这些结论怎么被验证

两层自动化覆盖远端面，哪一层都不是可省的：这里一条没有测试或场景覆盖的断言，是从代码读出来的，不是观察到的。

- `packages/local-plugin/test-e2e/` 放端到端跑法，包括 `remote-forward.e2e.ts`：它拿真实 `RemoteHostsService` 对着隔离的 `stateDir`、`autoProvision: false` 跑，并通过真实隧道驱动一个已发布端口。
- `scripts/acceptance/scenarios/` 放真机场景。**数量不写在这里**——`ls scripts/acceptance/scenarios/*.json | wc -l` 是唯一权威，`scenarios.lock.json` 锁的项数与它相等，`scenarios.test.mjs` 当场比对；把数字写死在这里，它会在场景增加之后变成一句读起来很像事实的错话。碰到本文所述机制的是 `forward-publish`、`terminal-remote`、`attachment-roundtrip`、`session-archive`、`settings-workspaces`、`host-restart-recovery` 与 `host-card-details`；[acceptance.md](../contributing/acceptance.md) 讲一台主机在被场景使用前如何先被认证、为何一次判定式检查必须引用一个真实存在的产物，以及**哪些行为确实需要人**——那份清单也在那一页，因为它是会变的东西。

两层之外还有第三个判据，它不跑代码但会拦住一类错误：**一条断言引用的产物必须存在**。判定检查的引用、`run.identity-stable` 的 pid 比对、以及 `run.process-hygiene` 的进程数，都是这个形状——它们回答的不是「产品对不对」，而是「这一趟测的是不是一个东西」。

`node scripts/test/test-sandbox.mjs` 是最小的可复现环境：它在一个隔离环境里构建并安装；[testing.md](../contributing/testing.md) 覆盖它之上的各层。

相关页：[connection.md](connection.md)、[workspaces.md](workspaces.md)、[sessions.md](sessions.md)、[session-events.md](session-events.md)、[session-adapters.md](session-adapters.md)、[files-and-terminals.md](files-and-terminals.md)、[port-forwarding.md](port-forwarding.md)、[model-credentials.md](model-credentials.md)、[protocol.md](protocol.md)、[configuration.md](../usage/configuration.md)、[operations.md](../usage/operations.md)
