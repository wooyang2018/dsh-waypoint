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

## 1. 四件事

| 那件事 | 是什么 | 代码入口 | 细节在哪 |
|---|---|---|---|
| 主机注册表 | 一份 `hosts.json`，记每个 SSH 目的地、连接阶段、远端事实与 bearer token | `RemoteHostsService`，`packages/local-plugin/src/service.ts` | [connection.md](connection.md) |
| SSH 隧道 | 一条常驻 `ssh -L`（本地端口 → 远端 `dsh web`），代理模式下再加一条 `ssh -R` | `packages/local-plugin/src/ssh/` | [connection.md](connection.md) |
| 镜像 | 用远端已提交事件 seed 一个本地 `Session`，再按 `mirrorPollMs` 轮询追加 | `RemoteMirrorService`，`packages/local-plugin/src/mirror/service.ts` | [sessions.md](sessions.md)、[session-events.md](session-events.md) |
| 门面 Agent | 一个实现 `Agent` 接口的类，让 DSH 把镜像会话当成可寻址的 Agent | `RemoteMirrorAgent`，`packages/local-plugin/src/mirror/agents.ts` | [sessions.md](sessions.md#3-门面-agent-remotemirroragent) |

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

边界不在一个点上。`packages/local-plugin/src/index.ts` 在 **22 个** Host 服务上替换方法，每个都过一道契约检查，这样一次重命名某个方法的 DSH 升级会被**报告**出来，而不是安静地什么都不路由。它们分四组。

| 组 | Host 服务 | 替换决定了什么 |
|---|---|---|
| 运行时路由 | `subprocess`、`fs`、`sandbox`、`sandboxPolicy`、`workspaceChanges`、`workingDirectory` | 一次调用在**本机**跑还是在**会话所属主机**跑（[files-and-terminals.md](files-and-terminals.md)） |
| 文件树与终端 | `workspaceFiles`、`sessionFileReferences`、`terminalController` | 原生文件面板、搜索、`@` 菜单与 PTY 的答案来自哪台机器（[files-and-terminals.md](files-and-terminals.md)） |
| 会话自有状态 | `sessionController`（队列、重命名、fork、模型选择、路径打开）、`workspaceRegistry`（归档与取消归档）、`commands`、`sessionSkillCatalog` | 把一次写转发给会话的拥有者，而不是本地作答（[session-adapters.md](session-adapters.md)） |
| 镜像命名空间策略 | `goals`、`agentTeams`、`jobController`、`subagents`、`messageFeedback`、`sessionFeedback`、`sessionToolResults`、`userApproval`、`userQuestions` | 逐命名空间决定转发、拒绝还是留本地（[session-adapters.md](session-adapters.md)） |

另有 `tools` 上的**注册**（不是替换）：13 个 `remote_*` 模型工具，外加一条 `tools/pre-execute` 守卫，让每个主机写操作先要一次审批（`packages/local-plugin/src/tools.ts`）。

替换可以保留原方法并委派：文件适配器对本地路径转发 `read`/`stat`，终端控制器对本地会话转给原实现。契约名单在 `packages/local-plugin/src/remote/patch-contract.ts`，20 个 `REQUIRED_*` 常量列出每组要求的每个方法，`checkPatchContract()` 拿它和活服务比对。

**谁真正调用了 `checkPatchContract`，和名单本身一样重要**：这个模块里只有 20 个常量声明，**文件名里有检查逻辑不等于文件里有调用**。逐个文件数一遍调用点：

| 文件 | 文件内调用 `checkPatchContract` 的次数 |
|---|---|
| `remote/namespaces.ts` | 11 |
| `remote/archive.ts` | 2 |
| `remote/rename.ts` | 2 |
| `remote/patch-contract.ts` | 1（函数定义本身） |
| 其余 20 个 `remote/*.ts`，含 `files.ts`、`catalog.ts`、`file-references.ts`、`workspace-changes.ts`、`subprocess.ts`、`fs.ts`、`sandbox.ts`、`session-queue.ts`、`working-directory.ts`、`terminal-controller.ts` | **0** |

没有调用的那些不是没人查，而是**查在了别处**：

- `files.ts`、`catalog.ts`、`file-references.ts`、`workspace-changes.ts`、`subprocess.ts`、`fs.ts`、`sandbox.ts`、`session-queue.ts`、`working-directory.ts`、`terminal-controller.ts` 全部由 `index.ts` 的 `installChecked` 这一个共享门代劳：它先 `checkPatchContract`、再 `logger.warn`、再安装、并把结果写进 `routing` 汇（`index.ts` 的 `installChecked`）。
- `catalog.ts` 还多一层显式检查，写在 `index.ts` 的 `ctx.inject(['commands' | 'sessionSkillCatalog'], …)` 块里（`index.ts` 内联的 `!checkPatchContract(target, methods).active`），因为它要在装配期就决定是否打日志。
- `sandbox-policy.ts` 自己判 `typeof service.resolve !== 'function'`，不走名单。
- `archive.ts` 与 `rename.ts` 各自导出一个 `checkArchiveContract` / `checkRenameContract` 薄包装，`index.ts` 在安装前调用它们再告警。

比对结果落地的地方不一样：`workspaceFiles` 与 `workingDirectory` 把结果交给 `routing` 汇，于是设置页上有 `fileRouting` / `workingDirectoryRouting` 两行；`subprocess`、`sandbox`、`fs`、`workspaceChanges` 没有这样的字段，一次重命名只会进启动日志，没有任何设置卡片显示它。[adapting-to-dsh-releases.md](../contributing/adapting-to-dsh-releases.md) 的 §3 是逐条列出这些名单的迁移清单。

## 4. 代价与已知限制

| 限制 | 直接原因 |
|---|---|
| 超过 `mirrorMaxEvents` 的远端会话只镜像尾部 | 快照的语义是"最新一页"，更早的历史留在远端界面（[sessions.md](sessions.md)） |
| 冷会话没有事件流，只能轮询 | 跟随需要内存里的日志，所以远端答 `session/not-live`；写不受影响，因为追加进会话的路由会先 resume（[session-events.md](session-events.md#5-上行事件流与序号映射)） |
| 锚点目录是空的，本地读 `fs` 看不到任何东西 | 远端内容从不落到本地磁盘 |
| `workspaceFiles` 的方法被改名会安静地关掉文件路由 | 安装步骤检查活服务并报告 `fileRouting: 'bypassed'`（[files-and-terminals.md](files-and-terminals.md)） |
| `workingDirectory` 的方法被改名会重新拿本地磁盘校验远端 cwd | 对着 `REQUIRED_WORKING_DIRECTORY_METHODS` 检查，报告 `workingDirectoryRouting: 'bypassed'`（[files-and-terminals.md](files-and-terminals.md)） |
| 比 `type` 字段更老的 agent 无法 stat 远端目录 | 该字段在协议上可选，缺失按 `file` 读，复现旧行为（[files-and-terminals.md](files-and-terminals.md)） |
| 落在所有镜像工作区之外的远端 cwd 无法从本地菜单到达 | `fs` 适配器只经由工作区根把远端路径归属到主机，拒绝猜一个；agent 自己的工具仍能在那个目录里跑（[mirror-host-resolution.md](mirror-host-resolution.md)） |
| 镜像会话的子 agent 起在主机上，主机 profile 没组合过的 backend 不可用 | 子会话属于拥有其父会话的进程——目录、seed、工具都是那个世界的——所以 start 转发而不模拟，拒绝时点名 backend（[sessions.md](sessions.md#3-门面-agent-remotemirroragent)）。它**刻意**不映射到另一个 backend：`fork` 读父会话已完成的轮，`spawn` 不读，换一个会报一次看不到对话的交接 |
| 转发出去的子会话激活握在主机进程里，主机重启就丢 | `result` 与 `dispose` 属于主机运行时返回的对象，无法从 Session id 重建。登记表有界且在内存里，缺失的 receipt 答 `subagent/unknown-child`，镜像把它报成 `subagent/receipt-lost` 而不是编一个结果（[sessions.md](sessions.md#3-门面-agent-remotemirroragent)） |
| 转发的子 agent 提示只带文本 | 附件走 prompt 路由的暂存步骤，start 路由没有这一步，所以字节被拒绝而不是被悄悄丢掉 |
| 远端 diff 与部分高级文件操作仍走原生工具结果 | 只拦截 §3 列出的服务；其余仍由本机作答 |
| 需要 SSH 可达；不做中继或 NAT 穿透 | 目前只有 `ssh -L` / `-R` |
| 不支持 Windows 远端 | bootstrap 是 POSIX bash，Node.js 也按 Linux/macOS 处理 |
| 远端终端需要一个有 `node-pty` 预编译的 OS | PTY 由 `@lydell/node-pty` 在 agent 进程里 fork，平台包里带二进制；没有解释器也没有 helper 进程 |
| 转发到不同本地端口会打断 dev server 的绝对 URL | 页面会写出自己的 origin；对应的行会告警，修法是相对 URL 或 `base`（[port-forwarding.md](port-forwarding.md)） |
| 端口转发可用，但页面仍拒绝在侧栏渲染 | 原生浏览器的 iframe 策略（`X-Frame-Options`、混合内容）不因一次转发而改变（[port-forwarding.md](port-forwarding.md)） |
| 已发布的端口在重启或重连后消失 | 集合只在内存里；下一次点击会重新发布（[port-forwarding.md](port-forwarding.md)） |
| 纯文本里的无 scheme 地址点不动 | 拦截器只读 `a[href]`，改写转写文本去补链接的方案被否掉（[port-forwarding.md](port-forwarding.md)） |

### 4.1 明知的未做项

上表是"设计如此"。下面这些是**评估过、决定不做**的，写在这里是因为它们迟早会被重新发现，而重新发现的人值得知道当初的结论和代价。

| 未做项 | 实测规模 | 为什么不做 |
|---|---|---|
| `mirror/service.ts` 的读者/写入者端口化 | `service.ts` 与 `{agents, client-claim, attribution}` 之间还留着一圈 **type-only** 环 | 拆它需要给这个类一个结构化端口，那是对公开面的改动，而不只是搬类型。类的剩余边是 `agents.ts` 为构造参数引用它——那是真依赖，不是错放的声明 |
| 三份 `agentFor` 复制（`remote/fs.ts`、`remote/files.ts`、`remote/working-directory.ts`） | 三处各一份同名 helper | 它们已经都走 `outdatedAgent` 报同一种拒绝，差异只在参数；合并需要先决定这三条路由该不该共用一个能力检查，那是行为问题不是整洁问题 |
| `remote-agent/service.ts` 的单类拆分 | 该文件仍是一个大类 + HTTP 层 | HTTP 侧已经改成 `Record<kind, …>` + `satisfies`（53 个 kind 全量回归），剩下的类是状态机本身，与 `mirror/service.ts` 同性质——按 §7 的标准，它没有可搬的独立状态 |
| `workspace-add.ts` 的手写 DOM → React | **1195 行 / 55 处手写 DOM 调用**，且 **17 个用例断言的是 DOM 结构** | 这是一个独立项目，不是待办。改成 React 会换掉那 17 个用例，做之前要先回答"值不值得"，而不是顺手排进某个批次 |
| `attachment.read` 的流式化 | 已有 **32 MiB 上限**止血 | 上限让最坏情况有界；流式化是一次协议改动，收益在极端场景 |

写这一节的理由与 §7.3 同源：**"没做"和"做不动"是两件事**，而两者在代码里长得一样。区分它们靠的是当初量过的数字，数字不写下来就会丢。
| 远端 agent 早于 `session.catalog` 时镜像的 `/` 菜单为空 | 目录按 capability 协商，老 agent 保留本地答案而不是给一个空菜单（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)） |
| 转发命令的结果可能晚于它自己的请求超时 | handler 合法地可以跑几分钟；结算仍从镜像日志回来（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)） |
| 压缩过的镜像只剩命令行，没有压缩卡片 | 只在窗口丢掉 checkpoint 的 span 或 agent 更老时发生：`isMirrorNoise` 重放 checkpoint 与摘要，放不下的卡片退化成命令行（[session-events.md](session-events.md#9-压缩卡片的重建)） |
| 远端读失败时镜像的 `@` 菜单退回本机文件 | 空菜单会断言远端项目没有文件，所以只记日志并保留本地答案（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 恰好落在镜像远端工作区里的本地路径被当成远端引用转发 | 归属先于拼写：远端菜单搜的就是那棵树，所以那里的路径算远端的；暂存附件仍可覆盖本地文件（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 落在所有镜像工作区之外的远端 `/cd` 在 POSIX 客户端被当成本地路径 | 没有工作区根认领它，就无法与本地路径区分；与文件菜单同一个边界（[mirror-host-resolution.md](mirror-host-resolution.md)） |
| 没有 `fileReferences` provider 的远端主机与空项目无法区分 | 这个能力是 agent 构建期的属性，不是运行时探测；可见的是委派式回退与它的告警（[session-adapters.md](session-adapters.md#4-下行提示模型与取消)） |
| 镜像会话的 goal、Team 模式与 job 名单路由需要较新的远端 agent | 每条路由按 capability 协商（`session.goals`、`session.team`、`session.jobs`）；老 agent 像断连主机一样被拒绝，而不是退回本地写或空名单（[sessions.md](sessions.md#3-门面-agent-remotemirroragent)） |
| 镜像会话拒绝 `jobs.kill`、子 agent 的 prompt 与 interrupt、消息反馈、会话反馈、实时工具结果 | 每一项都写远端进程拥有的状态：任务控制与子会话控制需要本版本没有的路由，反馈会写进没人对账的日志，实时工具值只存在于跑过那个工具的进程内存里（[sessions.md](sessions.md#3-门面-agent-remotemirroragent)） |
| 对镜像会话做 fork 需要较新的远端 agent | `session/fork` 按 capability 协商；老 agent 像断连主机一样被拒绝，而不是把重放切进一个没人能跑的子会话（[sessions.md](sessions.md#8-归档重命名与-fork)） |
| 被拒绝的 fork 显示通用"could not fork"而不是"打开源会话" | 镜像把 DSH 的 `session/fork-unavailable` 与 `session/migration-required` 重新抛成结构性 RemoteError，因为 Gateway 只为那种形状保留 code，侧栏的迁移动作按它分支（[sessions.md](sessions.md#8-归档重命名与-fork)） |
| 镜像会话上 `/export` 被拒绝，页头下载给出远端界面提示 | ZIP 路由读的是**持久化**日志，而 seed 出来的镜像没有，下载会答 `session not found`；导出远端自己的日志需要本版本没有的下载通道（[session-adapters.md](session-adapters.md#9-斜杠菜单与命令执行)） |
| `schedule` 不镜像，镜像的 job 名单只读 | `remote.schedule.*` 是主机全局登记表而不是会话状态，kill 一个 job 需要拥有 id 映射的路由（[sessions.md](sessions.md#3-门面-agent-remotemirroragent)） |
| 远端 job 的 `spillPaths` 指的是远端主机上的文件 | 名单帧是远端自己的投影，原样转发；本地读不到那些路径（[sessions.md](sessions.md#3-门面-agent-remotemirroragent)） |
| 在已物化的镜像会话上选 preset 只作用于本地 | 远端 preset 在它创建时就定下了；草稿上本地选择才是远端创建时用的值，所以这一项按设计留本地（[sessions.md](sessions.md#3-门面-agent-remotemirroragent)） |

## 5. 想改某处行为看哪里

| 想改的行为 | 入口 |
|---|---|
| 连接阶段、重试、凭据路径 | `packages/local-plugin/src/service.ts`（`#doConnect`、`#modelPathFor`）（[connection.md](connection.md)） |
| 远端安装与重启 | `packages/installer/src/bootstrap.ts`、`src/provision.ts`、`src/restart.ts`（[connection.md](connection.md)） |
| 工作区与会话的映射和同步 | `packages/local-plugin/src/mirror/service.ts`（`sync`、`#syncHost`、`#ensureMirrorOnce`） |
| 本地提示 → 远端 | `#sendPrompt` in `packages/local-plugin/src/mirror/service.ts`、`RemoteMirrorAgent` in `packages/local-plugin/src/mirror/agents.ts` |
| 远端事件 → 本地会话 | `#appendEvent`、`toSeedEvent`、`isMirrorNoise`、`seedWindow`（后两者在 `mirror/events.ts`） |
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

**一、为什么宁可做投影，也不做转发 UI。** 另一个显而易见的做法是把远端的 `/api` 整体代理过来，让浏览器直接对着远端 URL 跑。它被否掉的原因不在协议，在**身份**：DSH 的会话装配器、工具卡片、队列、审批桥都以本地 `Agent` 实例为键，远端会话在本地进程里根本没有这样的实例。于是所有"这个会话是什么状态"的问题都会得到一个本地答案，而那个答案是编的。镜像的解法是造一个真实的本地 `Session` 并把远端事件喂进去——代价是必须维护序号映射与空洞语义（[session-events.md](session-events.md)），收益是**下游一切都不必知道远端存在**。

**二、为什么按能力协商，而不按协议版本号卡。** `PROTOCOL_VERSION` 停在 `1`，新能力靠 `AgentCapability` 逐个协商。理由是两条失败曲线的形状不同：版本号一升，落后一个版本的 agent 会拒绝**每一次**调用，连本来能用的健康检查、列会话一起失效；而能力协商让落后的 agent 只失去那一项，其余照旧，并且客户端可以在**发出请求之前**就把那个按钮禁掉。代价是客户端必须逐项判断，写错一处就是静默降级——所以每项能力在 [protocol.md](protocol.md) 里都单列一行说明它为什么单独存在。

**三、为什么写操作能转发的转发、不能转发的明确拒绝，中间没有"先写本地"。** 归档、重命名、fork、goal、Team 模式、工作目录每一项都写远端进程拥有的状态，而远端会把这些追加进它自己的会话日志——镜像随后把那次追加当成普通事件重放回来。如果本地先写一遍，就会出现两个写者写同一个事实，且远端那一份迟一步到达并覆盖掉本地的，用户看到的是自己的操作被撤销。所以这些适配器的规则统一为：能转发就转发，不能转发就**让这次操作失败并说明原因**（例如归档这一对能力缺一个就整体留给本地），而不是写一个本地暂时正确的副本。

## 7. `mirror/service.ts` 的四个枢纽，和它们现在的入口

`service.ts` 被"按名字拆开"过七次（`inbox`、`refusals`、`queue`、几个 Agent 门面）。**更正一个流传过的说法**：那七次确实让文件从 7430 行降到 6720 行，是净减少的；让它回到 7071 行的是**同期新增的功能**（fork、问题可见性、附件、轮询退避）。所以"拆了没用"是错的，"用文件行数衡量拆分"才是错的。

真正的教训是：这些拆分动的是**方法的名字**，没动方法**够得着什么状态**。把一段代码搬到另一个文件，它仍然要 `#ctx`、`#hosts`、`#state` 才能工作，于是要么把三个依赖一路透传（等于没拆），要么回调 `service`（等于没动）。判断一次拆分是否值得，看的是**搬走的东西有没有自己的状态机和测试**——`approval-bridge.ts`、`question-bridge.ts`、`attribution.ts` 今天都能独立读懂、独立测试，那七次是成功的。

`scripts/check/check-mirror-coupling.mjs` 仍从 `pretypecheck` 跑，但**只钉枢纽**。当前：

| 枢纽 | 现在 | 允许上限 | 剩下的是谁 |
|---|---|---|---|
| `#ctx` | 4 | 4 | `constructor`、`#createBlankSession`、`#mountRuntime`（`createScope(ctx, this)` 需要真实的 composition 对象）、`#forAttachments` |
| `#hosts` | 34 | 34 | 需要 `promptSession`/`createSession`/`forkSession`/`snapshot` 等真实远端调用的方法 |
| `#state` | 2 | 2 | `#load`（整体赋值）与 `#writeRecords`（整体序列化）——它们拥有文件格式 |
| `#runtimes` | 27 | 27 | 下一次要处理的枢纽；把它当出口就是把耦合换个地方 |

四个数字都不是"当前值 + 一点余量"，是固定的上界：`DIRECT_HOLDERS` 里每一行下降时必须在 diff 里说明删掉了什么，上升就是红。

> 这四个数字在 2026-12 修正过一次。此前它们由一个有缺陷的解析器产出：**getter 与 setter 同名被合并成一个**（`#sessionRows` 等三对各丢了一半字段）、**单行成员**（`get #x(): T { return this.#y }`）的结束位置扫不到、**getter 的属性读取**（`this.#sessionRows`，无括号）完全不算调用。三个缺陷都让数字**偏小**，而"没有 problem"永远被偏小满足，所以一路绿灯。
>
> 修这三个缺陷时又引入了第四个：给单行成员加的花括号计数**从声明行开始数**，而多行签名里的**参数类型**含有花括号（`request: { atSeq?: number }`），于是 `forwardFork` 被量成 3 行（真实 78 行）、`#promoteNativeDraft` 2 行（真实 75）、`startBlankSession` 3 行（真实 27）。截断的成员不上报任何字段和调用，所以它上面的每个持有者计数都偏低——**于是 `#hosts`/`#runtimes` 一度被"修正"成了 32/26，那是第二次偏小，而不是修正**。真正的值是 34/27，也正是修复前的原始读数。
>
> 这条线索值得记：我当时拿 32/26 去论证"四个假 async 里有三个其实是真的"——结论恰好对，但依据是错的。现在正文从参数列表的 `)` 闭合处开始，`#hosts`/`#runtimes` 回到 34/27。

**为什么这些访问器不算进枢纽计数。** 一个方法写 `this.#ctx.get('attachments')` 是耦合：它为了拿一个服务而命名整个 composition，因此永远搬不走。而一个 body 就是这次查询的 getter 之所以存在，正是因为**别的方法不必再命名枢纽**。把两者算成一样，指标就对这次改动完全失明。

**为什么 `#hosts` 只降到 34 就停了。** 够到 `#hosts` 的方法里，绝大多数需要至少一次真实远端调用（`promptSession`、`archiveSession`、`snapshot`……）。给这些套一层更宽的接口只是多一层转发，耦合一点没少——这正是前七次失败的形状。降下来的那部分是只需要 `list`/`supportsAgent` 的方法，这两个问题从本地记录就能答，不碰隧道。

改这三个字段之前先读这一节，再读 `check-mirror-coupling.mjs` 里 `DIRECT_HOLDERS`、`ACCESSOR_MEMBERS`、`danglingCitations` 三处的注释——它们分别解释枢纽上界、"访问器不算持有者"，以及为什么注释里引用的成员必须存在。

**行数类预算已经拆除。** 曾经有三个预算（文件行数、单方法代码行、单方法字段可达）服务于"让文件变小"。这个目标不再成立，而它产生过实际伤害：我为了压行数删过两次注释，也让"抽一个具名步骤"和"保持方法不动"在成本上互相打架。现在只量不安判，数字照常打印给下一个决定做什么的人看。

### 7.1 长方法：它们是决策序列，不是状态大户

枢纽降下来之后，`service.ts` 里最长的四个方法**一行都没变短**。量出来的原因和我最初的判断相反：

| 方法 | 行数 | 引用枢纽的行 | 代码行 | 调用的私有兄弟方法 |
|---|---|---|---|---|
| `#mountRuntime` | 144→123 | 3 | 107→90 | 12 |
| `#sendPrompt` | 136→86 | 2 | 100→58 | 6 |
| `#poll` | 116→81 | 1 | 78→63 | 9 |
| `#syncHost` | 110→90 | 2 | 83→68 | 11 |

它们**几乎不碰枢纽**，所以"降低枢纽可达性"对它们无效；它们长是因为各自在**做一串决策**。对这类方法的正确做法是把每一步命名，不是把代码搬到别的文件——搬走会立刻需要那串兄弟方法，而每个兄弟方法才真的碰枢纽，这正是前七次失败的形状。

于是有了四个具名步骤：`#settleColdRemote`（一次冷远端轮询意味着什么）、`#forwardWithSelectionFallback`（远端不认某个选型时怎么办）、`#enterAgentScope`（注册 façade 与回收陈旧注册）、`#mirrorSubagentDag`（把子代理按父挂载到不动点）。

**这条路的代价要说明白。** 四个步骤让文件净增 72 行、让四个方法的代码行减少 79 行。净增的部分全是散文——签名、文档注释、空行。读者付一次散文的钱，之后每次读到的是更短的方法。

> **一条教训值得单独记**：这四个块里，被测试覆盖得最厚的那个（`#mirrorSubagentDag`，撤掉会让 48 个用例变红）最好搬；完全没有覆盖的那个（`#settleColdRemote`，整段删掉 2016 个测试全绿）反过来花了我最久。我原以为风险与"块的大小"相关，实际相关的是"有没有网"。

### 7.2 导航：七段横幅

这个类现在有 213 个成员、7300 余行，而分节标记一度是 **0 个**——模块注释列了一份"按文件顺序覆盖什么"的清单，文件里却没有任何东西与之对应，读者只能靠翻。

七段横幅现在标出这个类，每段说明它为什么存在、**入口方法**是哪些：

1. **Lifecycle** —— `start`、`dispose`、`syncHostNow`
2. **Path attribution** —— `remoteContextForRemotePath` 等；改动前先读 [mirror-host-resolution.md](mirror-host-resolution.md)
3. **Workspace and Session retirement** —— `remoteWorkspaceGone`、`#retireWorkspace`
4. **Prompts, questions and approvals** —— `#sendPrompt`、`prompt`、`cancel`
5. **Mounting and reconciliation** —— `#ensureWorkspace`、`#ensureMirrorOnce`
6. **Event replay and streaming** —— `#poll`、`#followStream`、`#appendEvent`
7. **Durable record** —— `#load`、`#writeRecords`

模块注释不再重复这份清单，而是指向横幅，两者因此不会漂移。这是纯加法：没有成员移动、没有行为改变、没有引入新抽象。

### 7.3 这个文件值得哪种改动

按历史证据（30 次重构的实际效果）排序：

**值得**：① 把有独立状态机的东西整个搬走（`approval-bridge`、`question-bridge`、`attribution`）；② 把同一个决策的多份副本收成一处（选型收窄 4→1、事件分类 4 表→1 表、**镜像停止 8 处→1 处**）；③ 让被引用的成员名真的存在、给文件加导航。

**不值得**：为了行数拆分；为了"更整齐"重构那些共享 24 个可变字段的核心方法。后者已经量过：`MirrorRuntime` 的字段做连通分量后是一个 24 字段的整体，删掉任意单个方法都切不开它——那是设计的结果，不是整理不够。

## 8. 这些结论怎么被验证

两层自动化覆盖远端面，哪一层都不是可省的：这里一条没有测试或场景覆盖的断言，是从代码读出来的，不是观察到的。

- `packages/local-plugin/test-e2e/` 放端到端跑法，包括 `remote-forward.e2e.ts`：它拿真实 `RemoteHostsService` 对着隔离的 `stateDir`、`autoProvision: false` 跑，并通过真实隧道驱动一个已发布端口。
- `scripts/acceptance/scenarios/` 放真机场景，当前共 **16 个**（`ls scripts/acceptance/scenarios/*.json | wc -l`）。碰到本文所述机制的是 `forward-publish`、`terminal-remote`、`attachment-roundtrip`、`session-archive`、`settings-workspaces` 与 `host-restart-recovery`；[acceptance.md](../contributing/acceptance.md) 讲一台主机在被场景使用前如何先被认证，以及为何一次判定式检查必须引用一个真实存在的产物。

`node scripts/test/test-sandbox.mjs` 是最小的可复现环境：它在一个隔离环境里构建并安装；[testing.md](../contributing/testing.md) 覆盖它之上的各层。

相关页：[connection.md](connection.md)、[workspaces.md](workspaces.md)、[sessions.md](sessions.md)、[session-events.md](session-events.md)、[session-adapters.md](session-adapters.md)、[files-and-terminals.md](files-and-terminals.md)、[port-forwarding.md](port-forwarding.md)、[model-credentials.md](model-credentials.md)、[protocol.md](protocol.md)、[configuration.md](../usage/configuration.md)、[operations.md](../usage/operations.md)
