# 文件与终端

这页写给要改 `packages/local-plugin/src/remote/` 下那些适配器的人：一个镜像会话的文件树、`@` 菜单、Git 面板、变更卡片与终端，各自被哪一层拦住，为什么只需要一层，以及为什么"在浏览器里再拦一次"是错的。锚点为什么是空的，在 [workspaces.md](workspaces.md) 里。

## 本页导航

| 你想知道 | 节 |
|---|---|
| 文件面板为什么只拦一层就够 | [§1](#1-文件面板与单层拦截) · [§2](#2-原生文件面板为什么一层拦截就够) |
| Forge 面板与变更卡片的数据从哪来 | [§3](#3-审查数据forge-面板与变更卡片) |
| 终端怎么到远端 | [§4](#4-终端) |
| 这一层怎么被验证 | [§5](#5-这一层怎么被验证) |

## 1. 文件面板与单层拦截

文件操作只在**一处**被拦：Host 侧的服务实例。下面几段说明为什么只需要这一层，以及一条看着合理、实则会把拦截点搬到浏览器里的读法错在哪。

`installRemoteWorkspaceFiles` 在 `workspaceFiles` 上包住 `read` / `readBytes` / `stat` / `list` / `search` / `changes` 六个方法，并用 `mirrors.remoteFileContext(workspaceRoot)` 判断那个 cwd 是否属于某个被镜像的工作区。属于就转给 `RemoteAgentClient` 的 `file.*` 方法，返回的 `absolutePath` 再映射回本地锚点（`installRemoteWorkspaceFiles` in `packages/local-plugin/src/remote/files.ts`）。

`readBytes` 按 rc5 契约工作：无 `range` 时跨 agent 页聚合成完整文件（上限 32 MiB，超限返回 `workspace-file/too-large`，不截断）；`baseFile` 先在远端解析基础文件，再按它的目录拼相对子路径。`read` 默认 5000 行、分页组装；`search` 直接调用远端 Host 自己的 `workspaceFiles.search`（ripgrep 与原生 ignore 语义），不再保留自研 walker；`changes` 使用远端 `fs.watch` 事件流，`ready` 后只报告真实变化。

`search` 与其余方法一样列在 `REQUIRED_WORKSPACE_FILE_METHODS` 和 `WORKSPACE_FILE_METHOD_SIGNATURES` 里（`packages/local-plugin/src/remote/patch-contract.ts`）。rc.5 的 `WorkspaceFiles` 暴露 `search(scope, request, signal)`，所以它是当前契约的必选项；缺少它的 Host 会在启动契约检查里被报成 bypassed。

**浏览器侧刻意没有代理。** Host 的 Typert Gateway 是**每次调用**解析一次 Remote 方法（`prepareInvocation` 里的 `Reflect.get(receiver, method)`），所以上面那个 Host 侧适配器已经回答了每一次浏览器调用，客户端代理根本看不到这次解析；而且客户端代理只能把 base64 字符串交给 `readBytes` 的调用方，而契约承诺的是 `Uint8Array`。`host/files/*` 路由服务的是本插件自己的 `/api/dsh-waypoint` 表面（设置页的目录浏览器与预览，`packages/local-plugin/src/host-api/handler.ts`），不是一个 `workspaceFiles` shim。`packages/local-plugin/src/client/` 下没有 `remote-files.ts`，而且它也不该有。

**路径翻译**由 `resolveRemoteFileTarget` 处理两个命名空间：远端绝对路径优先（这样转写里的链接和工具卡片继续能用），然后是锚点内的相对或绝对路径，最后锚点外的远端绝对路径也仍然放行给 agent（`resolveRemoteFileTarget` in `packages/local-plugin/src/remote/remote-path.ts`）。这条规则正是"Windows 客户端能浏览 Linux 工作区"的原因。只在**本地**语法里才绝对的路径——`C:\…`、`\\server\share\…`——则回答 `undefined`，由适配器已有的"未镜像"分支从原生服务里服务。任何 POSIX 远端根都不可能含有这种路径，转发出去只会指名一个远端没有的文件，所以从本机磁盘读它是唯一能成功的答案。真正剩下的拒绝比那句提示所暗示的要窄：它覆盖**相对**路径逃出锚点这一种，那是"请求形状"规则，不是关于镜像的断言。

只在本机成立的那种情况不是假想，[session-adapters.md §5](session-adapters.md#为什么选中的文件不总是附件) 的"为什么选中的文件不总是附件"正是它的来源：桌面端输入框把一个选中的非图片文件变成一个 `@<path>` 引用，所以镜像会话的转写里按设计就带着本机的绝对路径。这些从本机磁盘读，因为任何 POSIX 远端根都装不下一个 `C:\…`。

**工作目录是同一个问题，问的是另一个服务。** `dsh-working-directory` 用 `workspace-root/change` 提交会话的有效目录，镜像像对待任何事件一样重放它，于是镜像会话的投影变成**远端**绝对路径。它的 `ensure()` 随后用 `ctx.fs` 校验那个值——本机磁盘——而 `ensure()` 站在每一个要解析 cwd 的工具、`@` 提及菜单和 `/` 技能列表的路径上，所以它们一起坏了。`installRemoteWorkingDirectory`（`packages/local-plugin/src/remote/working-directory.ts`）的答法是：对着所属主机做一次 `file.stat`，不写任何东西。原生服务会做的那次投影追加，等于给远端已经拥有的事件造第二个写者；它的"恢复"则会把一个健康的远端 cwd 改写成本地默认值。投影还是本地锚点的时候，远端会话的 cwd 只问一次（`session.snapshot`）并按投影缓存，所以热路径仍然是一次调用。

`set()` 转发给所属主机（`POST /sessions/:id/working-directory`）：那台主机用它自己的当前目录解析请求的路径、校验它、并自己追加 `workspace-root/change`——于是这次变更仍然是执行世界的事实，本地一个字都不写。草稿态镜像（还没有远端会话）和没有这条能力或路由的 agent 会被 `WORKING_DIRECTORY_REMOTE` / `WORKING_DIRECTORY_UNAVAILABLE` 拒绝，而不是退回一次本地提交；两个主机都声称拥有的路径也拒绝，而不是猜——`mirror/path-owner.ts` 的规则对每一个适配器都成立。提交后的目录立刻返回，而本地投影跟着重放的事件走；每会话快照缓存成功后即丢弃，好让这段时间里的 `ensure` 不会答旧 cwd。重放的事件还会记下它的 `(cwd, host)` 对（`noteReplayedDirectory` in `packages/local-plugin/src/mirror/attribution.ts`）：那条路径是面板给 Git runner 重新绑定的依据，也是重启后种出的投影的答案，所以记住它的主机能让一次 `/cd` 落到会话自己主机上，而不是留给 Git 和 `fs` 从字符串里再推一遍。落在所有镜像工作区之外的远端 `/cd` 也会被如实回答，但本地文件菜单跟不过去：`fs` 适配器通过工作区根来命名主机，不会凭空造一个（见 [architecture.md](architecture.md#4-被架构决定的边界)）。

那次 `file.stat` 也是为什么类型必须上协议：一次 stat 必须能回答"这个远端路径是不是目录"，否则适配器无从判断该走读取还是走列表。`RemoteFileStat.type` 是必需字段；缺少它的响应在协议校验处就被拒绝，`remote/fs.ts` 也直接报 `FS_IO_ERROR`，不再探测目录或把缺失读成 `file`。

两个决定由此而来，第二个是重构最容易弄丢的那个。**读**欠下的那次拒绝住在 `statRegular`（`packages/remote-agent/src/files.ts`），不在 `fileStat` 里：`fileStat` 会回答"这是个目录"，而对着一个目录 `createReadStream` 在 Linux 上抛 EISDIR，行读取器把不可读的流当成空流处理——于是一个目录会被读成 **0 行**，与空文件无法区分。本地适配器则把那次拒绝映射成 `FS_NOT_REGULAR_FILE` 而不是 `FS_IO_ERROR`，因为分不清"这是个目录"和"这次失败了"的调用方会去重试、或者把面板藏起来，而不是说出它发现了什么。

**`@` 菜单是同一个 cwd 问题，但由一个 provider 而不是服务来回答。** 浏览器的 `@` 源调 `ctx.remote.fileReferences.list`，解析到 Host 的 `sessionFileReferences` 服务，再从那里到组合出来的 `fileReferences` provider——`dsh-file-reference-local`，用 `node:fs` 走**本机**的树。cwd 正确在这里不够：`WorkspaceFileSearch` 从不走 `ctx.fs`，没有层可以拦，所以即使 §1 的工作目录修复到位了，那次遍历读的还是错的磁盘。`installRemoteFileReferences`（`packages/local-plugin/src/remote/file-references.ts`）替换那个服务上的 `list`，与 `packages/local-plugin/src/remote/` 里每个适配器用的是同一种实例补丁，把查询转发给拥有该会话的主机；远端跑的是它自己 Web UI 跑的那个 provider（`POST /file-references`，见 [protocol.md](protocol.md)）。本地不做任何重排、过滤或截断，返回的路径保持远端的写法——这正是选中的引用在那边仍然能解析的原因。

两条规则让它安全。一次失败的远端读会记下主机名并以具名错误拒绝，因为空菜单等于断言"这个项目没有文件"，那是假的，而且很可能被当真，列出本机文件同样错。而本地 `#resolveTextReferences` 里的 `@` 改写按**所有权优先、写法其次**判断：会话自己远端工作区里的引用来自远端菜单，在所有客户端上作为文本传递；只有工作区不认领的才交给本机磁盘（`C:\…` 与 `\\…` 随处都算，`/…` 只在非 Windows 上算）。一个**未分组**会话——它的锚点不被任何工作区覆盖——退回用那个会话自己的远端根，因为它来自的菜单搜索的正是那个目录。在 POSIX 客户端上远端路径与本地路径形状相同，所以光看写法决定不了；这条规则在提示一侧的完整表述在 [session-adapters.md §6](session-adapters.md#6--的所有权规则)。

**草稿态镜像的 `@` 菜单仍然是本地的，这不是疏忽。** 旁边的 `/` 菜单能回答草稿，因为命令登记表只需要一个**作用域**——远端租用预设的组合，不创建任何东西（[session-adapters.md §9](session-adapters.md#9-斜杠菜单与命令执行)）。文件引用 provider 不是这样：它解引用的是一个真实 Agent（一个工作目录、一个项目根），不是一个作用域键，所以那条路由按会话 id 寻址，而草稿没有 id。与其为一个不存在的会话在远端主机上凭空造一个 Agent，草稿保留本机的菜单——表现为一份错的清单，而不是空清单。**冷**会话（日志在、Agent 未绑定）是中间情形：它答 `candidates: []`，这正是远端 Web UI 显示的。

## 2. 原生文件面板为什么一层拦截就够

Host 自带右栏文件面板（`@deepseek-ai/dsh-client-ui-sidebar-files`，**Workspace files** 页面）。它通过 `remote.workspaceFiles.list(sessionId, path)` 读一个会话的树，通过 `read`/`stat`/`readBytes` 预览，通过 `search` 搜索，通过 `changes` 跟随外部变化——从不经过 `node:fs`。因为镜像会话的 cwd 是**空的本地锚点**，那个面板本来会显示一棵空树；§1 的适配器才是让它去浏览远端工作区的东西。没有任何第三方侧栏插件参与。

这个机制值得说准确，因为一种看似合理的读法会得出相反的结论，并多装一个多余的浏览器侧代理：

**Host 的 Typert Gateway 是每次调用解析一次 Remote 方法，不是挂载时解析一次。**

```ts
// prepareInvocation
const method = Reflect.get(callReceiver, implementation)
if (typeof method !== 'function') throw new TypertGatewayError('gateway/method-unavailable', …)
// invokePrepared
return await Reflect.apply(prepared.method, prepared.receiver, prepared.args)
```

`callReceiver` 是服务实例，而 `installRemoteWorkspaceFiles` 把它的实现装成**那个实例的自有属性**，对这个进程里每一个调用方都遮蔽原型。于是浏览器生成的 Remote 方法、原生侧栏树、文档预览全都到达适配器，无论浏览器里有没有打过补丁。

浏览器侧代理看不到这次解析，所以它只能增加第二个拦截点——而且是个**错的**拦截点：转发线上 JSON 会把 base64 **字符串**交给 `readBytes` 的调用方，而 `WorkspaceFileBytes.data` 按契约是 `Uint8Array`。适配器把 base64 解码成 `Buffer`，把调用留在生成路径上则让 Typert 的编解码器正确地编码那个 Buffer。

三个后果值得知道：

- **只有一层要维护。** `read`、`readBytes`、`stat`、`list`、`search`、`changes` 全在那里被替换；加一个新能力就是多一条赋值，不是再铺一条穿过浏览器的管道。
- **Host 方法被改名是静默失败，所以它被检查和上报。** `packages/local-plugin/src/remote/patch-contract.ts` 在安装时把活服务与 `REQUIRED_WORKSPACE_FILE_METHODS` 比一遍；缺一个名字就记下确切的方法名，并在设置页读的状态里把 `fileRouting` 置成 `'bypassed'`，于是症状是"路由关了"而不是"远端目录是空的"。
- **替换是可逆的。** 安装器返回一个在 `ctx.effect` 里跑的 restorer；它只删自己建的自有属性，于是原型方法重新可见，而后来某个插件装的替换不会被碰。

这个面板在本版本是只读的：不提供上传、编辑、重命名或删除，因为往锚点里写等于给远端已经拥有的字节造第二个权威。

## 3. 审查数据：Forge 面板与变更卡片

两个原生界面展示"改了什么"，它们按设计互不相干：

| 界面 | 归属 | 它回答什么问题 |
|---|---|---|
| Forge 页签里的 **Local changes** | `@deepseek-ai/dsh-experimental-client-ui-forge` | 这个分支相对它的 fork 点差在哪？ |
| 一轮对话上的 **Changed files** 卡片 | `dsh-client-ui-deliverables` over `dsh-workspace-changes` | **这一轮**改了什么？ |

两者在镜像工作区上都会退化成空，而两者都**在数据层**修好，不碰任一 UI。四个拦截点承担这件事：

### Forge 面板通过 `ctx.subprocess` 访问 Git

`gitIn()` 把每一条 Git 命令灌进 `resolveExecutable` + `spawn`，文件内容则通过 `ctx.fs` 读。所以替换这两个服务就够让面板自己的逻辑——分支检查、fork 点解析、diff、变更文件清单、暂存/取消暂存/恢复/reindex——原样跑在一个远端检出上。

- `packages/local-plugin/src/remote/subprocess.ts` 把 `cwd` 属于镜像工作区的 spec 路由给 agent 的 Git 桥。它不是通用远端 exec：非 `git` 的 `argv[0]` 会被同步拒绝；agent 接受 rc5 Forge/worktree 实际使用的读写子命令（包括 `write-tree` 与 `--literal-pathspecs`），并按 rc5 的做法清除继承的 Git 选择器环境变量，再把调用方显式覆盖叠加上去。
- `packages/local-plugin/src/remote/fs.ts` 为它自己铸造的目标（`wp-remote:` key）提供 `resolve`、`processPath`、`stat`、`lstat`、`readText`、`readBytes`、`readByteRange`、`listDir`。写操作不动：镜像会话的文件工具跑在远端主机上，把一次本地写路由过去，等于为同一批字节开出第二个互相竞争的权威。
- `packages/local-plugin/src/remote/sandbox.ts` 对镜像工作区原样返回 argv。`confine` 会把 argv 包进一个**本地**执法程序——Windows job object 启动器、macOS `sandbox-exec`、bubblewrap——它在远端主机上不存在，而且描述的是错的文件系统。结果报 `enforcement: 'partial'` 而不是声称 `'full'`，因为关于那个远端检出，什么都没被验证过。
- **Git worktree 在镜像会话上明确拒绝。** rc5 的 worktree 服务需要本地 `node` 子进程准备目录并流式读取 stdout，当前没有远端对应；`packages/local-plugin/src/remote/worktree.ts` 与客户端 Forge 守卫在创建/进入/恢复前返回本地化的 `error.mirrorWorktreeUnsupported`，不会对本地锚点产生半截写入。

**两个命名空间都必须被认出来，不能只认锚点。** 第一次检查会把 Git 打印出来的路径过一遍 `ctx.fs`，所以它一跑完，面板就在**远端**命名空间里工作：它 runner 的 `cwd` 是远端检出，每个变更文件都按相对它的路径读。只认本地锚点的拦截点因此在下一次调用就失效——`spawn` 看到一个它不认识的 POSIX `cwd`，委派给本地 provider，`resolve` 又把一条本地路径交给面板。`attributeRemotePath` in `packages/local-plugin/src/mirror/path-owner.ts` 就是回答这个的分层查找——先看认领该路径的工作区，再看最后一次解析出路径的会话，最后才看来源。`packages/local-plugin/src/remote/subprocess.ts` 直接调它（拿 `lastResolvedSession` 当会话证据），而 `packages/local-plugin/src/remote/fs.ts` 与 `packages/local-plugin/src/remote/sandbox.ts` 把同一套根路径测试与 `ownsMirroredRemotePath` 组合起来。`mirror/path-owner.ts` 与 `mirror/attribution.ts` 的模块注释写清了它们实现的规则。

### 变更卡片通过 `ctx.workspaceChanges` 读

`workspaceChanges.summary(sessionId, seq)` 是**同步**的，而 `seq` 是宣告它的那个 `workspace/changes` 事件的**本地**序号。然而记录活在远端进程里。于是：

1. 宣告到达时，镜像自己解析**远端**坐标——主机、远端会话、轮次——并在投影事件**之前** `await` `prefetchChangesSummary`。先取才让那次同步读是完整的：客户端一旦能看到这个事件，它的 summary 就已经在了。
2. 投影事件随后在 `changesTurns` 里记下 `localSeq → turn`，这正是让之后一次读能够寻址那张卡片的东西。
3. `packages/local-plugin/src/remote/workspace-changes.ts` 从这份缓存答 `summary`，用一次往返回 `diff`。

这个顺序要紧，不是附带品。`summary()` 是同步的，所以一份在事件可见**之后**才填满的缓存，会产出一张渲染为空、永远填不上的卡片。坐标是被传进去的而不是查出来的，恰恰因为 `changesTurns` 由那个必须排在**第二**的投影写入：一个先取、再在取的过程里查映射的实现，永远查不到东西。两条到达路径——快照重放与实时事件流——都 await 同一个 helper，所以一轮对话无论是在重启后被重放的、还是连着的时候产生的，都能拿到它的卡片。

等待最多每宣告轮次一次往返，上限是 `PREFETCH_TIMEOUT_MS`（5 s，`packages/local-plugin/src/remote/workspace-changes.ts`）；超时或请求失败会让宣告事件被记录为跳过并留下占位，而不是悄悄变成"没有卡片"。

缓存未命中或 Session 已释放时返回 `undefined`，对应原生的"这个 Host 不提供那份 summary"；缺少能力或预取失败则抛出错误，由到达路径把事件记为跳过。

### 跨重启行为与原生一致

`dsh-workspace-changes` 把 summary 存在提供进程的内存里（`recorder.ts` 的 `records`、`index.ts` 的 `byId`）。所以本地会话的历史在 Host 重启后丢掉变更卡片，而 `Deliverables.tsx` 对一份它已经不再提供的 summary 渲染不出卡片。远端行为一致，只除了一种严格来说**更好**的情形：

| 情形 | 本地 | 镜像 |
|---|---|---|
| 当前进程里的轮次 | ✅ | ✅ |
| 本地重启后的历史轮次 | ❌ | ❌ |
| 远端 DSH 重启后的历史轮次 | — | ❌ |
| **远端 DSH 还在跑时本地重启** | — | ✅ |

Summary 刻意不持久化。`diff` 依赖 recorder 的快照目录，那是远端重启恢复不了的，所以只持久化 summary 会产出"文件清单在、每次比较都是空"——比诚实的全有或全无更糟。

### 替换一个被提供的服务：什么可以、什么不可以

`workspaceChanges` 是用 `ctx.provide` 注册的，而 Cordis 守的是**注册槽**：

```js
// cordis/lib/index.js — reflect.set
if (impl.ctx.fiber !== this.ctx.fiber) throw new Error(`cannot set property "${name}" in multiple fibers`)
// reflect.provide
if (this.store[key]) throw new Error(`service "${name}" has been registered at <…>`)
```

两者都拒绝一个不是提供者 fiber 的插件。两者都不守**对象**：`ctx.get` 对没有 tracker 的普通对象直接返回被提供的那个值本身（`getTraceable` 原样返回它），所以一次自有属性赋值对每个消费者都可见。`packages/local-plugin/src/remote/` 里每个适配器因此都赋值属性并通过 `packages/local-plugin/src/remote/install.ts` 恢复它们，而 `packages/local-plugin/src/remote/install.ts` 在赋值**之前**先抓下属性描述符——一次朴素的 `delete` 会把一个恰好是自有属性的实现删掉，而不是恢复它。

两个后果由此而来，两个都是真的：

- **一个重新挂载的 provider 会产生新对象**，于是打在旧对象上的补丁静默失效。这就是 `summary()` 从镜像填的缓存里答、而不依赖补丁是唯一路径的原因。
- **`packages/local-plugin/test/node/cordis-service-contract.test.ts` 钉住了这个行为。** 它断言 `ctx.get` 交回同一个对象、`ctx.set` 与第二次 `ctx.provide` 被拒绝、以及一个依赖它的插件上下文能到达被补丁过的方法。一次把被提供的值包起来的 Cordis 升级会让那个测试失败，而不是悄悄把所有面板的路由关掉。

## 4. 终端

终端与文件用同一套机制：原生的 `terminal-controller` 那一行提供 `terminalController` 服务，`installRemoteTerminalController`（`packages/local-plugin/src/remote/terminal-controller.ts`）逐方法往那个服务上赋值。Host 的 Typert Gateway 是每次调用解析一次 Remote 方法，所以这次赋值能到达浏览器、Agent 和工具，不需要任何客户端代理。原生那一行是被打补丁，从不被替换或禁用：构建期 fork 客户端产物会让一次加载失败有机会让 Host 完全没有终端服务。

`installRemoteTerminalController` 每会话重定向网关的**全部终端方法**——清单是 `PATCHED_TERMINAL_METHODS` 那个字面量，不是这里的一个数字：DSH 每加一个终端方法，数字就过时一次，而 `remote-terminal-controller.test.ts` 拿这份清单和 Host 自己生成的 typert 面对比，漏一个就红。其中绝大多数映射到 `RemoteTerminals`，剩下的见[下面那张表](#每会话映射答不了的四个方法)；`RemoteTerminals`（`packages/local-plugin/src/remote/terminal.ts`）通过隧道的 `/terminals/*` 驱动远端 PTY。PTY 本身活在 agent 进程里：`packages/remote-agent/src/pty.ts` 加载 `@lydell/node-pty`（一个可选依赖，为 Linux x64/arm64 与 macOS 带预编译二进制），`RemoteTerminalManager.create` 直接 fork 登录 shell，所以没有 helper 程序、解释器或额外的控制描述符。这带来一个前提：主机平台需要有预编译二进制。没有的话，安装与会话照样工作，只有 **New terminal**（新建终端）失败，并给出一个点名平台的错误。

准入在 fork 之前。目录必须解析到某个已注册工作区或某个会话的工作目录之内（根路径从工作区注册表、活会话与会话持久化里读），显式的 `shellPath` 必须是登录 shell 或一个知名 POSIX shell。每一次打开、拒绝、退出、关闭都带着 pid、cwd 与 shell 记日志。一个 `terminalIdleTimeoutMs`（默认 30 分钟，`0` 关闭）内没有客户端输入的终端，由 agent 的清扫关掉，并发出一帧与 `close` 相同的最终 `state`。

`retain` 刻意返回一条保持打开的流：rc5 的 `TerminalWindowHold` 把一条结束了的 hold 流当成"终端不可用"。

重新接上的浏览器先被附加快照重置，然后对每一帧重放输出按其 `sequence` 校验。远端 PTY 没有本地屏幕序列化器，所以 agent 重放它那份有界输出历史，而快照点出的是最老那条重放块**紧前**的序号。在重放更旧的块时宣告最新的序号，在线上看起来是对的，却会让浏览器在终端产出过输出之后的每次重连时用 `invalidOutput` 拒绝这条流。`snapshotBaseline`（`packages/remote-agent/src/terminal.ts`）就是那条规则，它的单元测试同时覆盖了按字节上限裁过的历史与空历史。

### 委托原生方法时转发 this 而不是绑定

Gateway 不会在安装器握住的那个实例上调用被补丁的方法。`prepareInvocation` 造一个每次调用的视图——`receiverContext.extend({ invocation })`——并把方法应用到**那个**上面。原生 `attach` 是唯一读它的方法，因为终端输入是以 `this.ctx.invocation.uplink<TerminalInput>()` 到达的。

所以一个捕获成 `controller.attach.bind(controller)` 的委托会把**安装时**的上下文冻住，那里 `invocation` 读出来是 `undefined`，而本地分支——那个委派给原生方法的分支——会抛 `Terminal attachment requires a Remote invocation`。这不是只在远端发生的失败：它打到每一个会话，因为镜像会话走的是另一个分支。安装器因此保持方法不绑定，并通过 `delegate(this, …)` 调用它们，转发 Gateway 给的任何 receiver（`delegate` in `packages/local-plugin/src/remote/terminal-controller.ts`）。服务状态（`config`、`owners`、`lifetime`）仍然通过那个可追踪代理解析到同一个实例。同一个约束在收件箱替换那里另有一份，见 [sessions.md](sessions.md#队列上的两条陷阱)。

### 每会话映射答不了的四个方法

剩下四个方法需要一份朴素映射给不出的答案，每一个都靠**点名缺口**处理，而不是返回一个看起来合理的错答案：

| 方法 | 镜像行为 | 为什么 |
|---|---|---|
| `openForAgent` | 通过远端 agent 分配 PTY，并在其上返回一个 `AgentTerminal` | 在镜像工作区里干活的 Agent 不该拿到本机的一个 shell |
| `readScreen` | 以 `terminal/unavailable` 拒绝 | 屏幕是从本机 `@xterm/headless` 缓冲区渲染出来的，喂给它的是 Host 拥有的输出；远端 PTY 的帧从不进那个缓冲区，所以原生实现会返回一**空页**——而被 Agent 读成"命令什么都没打印" |
| `inspectActivity` | 返回 `unknown` | 隧道上没有等价的前台探测；`unknown` 已经在契约里，并且让保留策略偏保守，而一个假的 `idle` 会回收一个还在干活的 shell |
| `handBack` | 返回 `unavailable` | 「终端前台还是不是 shell 拥有」只在握着 PTY 的那台机器上观测得到，所以确认检查在这里跑不了。`unavailable` 是契约自己的措辞，也是保守的那一半：`returned` 会在远端什么都没确认的情况下告诉输入框 Agent 拿到了输入，`needs-confirmation` 则承诺一次永远不可能成功的重试 |

`openForAgent` 返回的 `AgentTerminal` 把有远端含义的成员接好——`id`、`info`、`write`、`close`，加上 `revision`/`changed` 这一对、`drain` 与 `inspectForeground`——并出于与 `readScreen` 相同的理由拒绝 `read`、`mark` 与 `signal`。它的 `pid` 是 `-1`，因为本机没有进程可以报（`openRemoteAgentTerminal` in `packages/local-plugin/src/remote/terminal-controller.ts`）。

`PATCHED_TERMINAL_METHODS`（`packages/local-plugin/src/remote/terminal-controller.ts`）是那份声明出来的清单，而 `packages/local-plugin/test/node/remote-terminal-controller.test.ts` 把它对着 Host 自己的 Remote 面（`@deepseek-ai/dsh-api-terminal-controller/typert`）比一遍。一个加了终端方法的 DSH 版本会让那个测试失败，而不是悄悄从本地 PTY 服务那个新方法。

## 5. 这一层怎么被验证

一个适配器可以由单元测试证明「形状对」，而它要回答的是「远端那台机器真的答得出这些字节吗」。所以每一块表面都有一个比单测贵的层：

| 表面 | 便宜层 | 真主机那一层 |
|---|---|---|
| 文件树、预览、搜索 | `test/node/remote-fs.test.ts`（适配器一层） | `files-panel-remote`：`remote.write` 在远端写一个带唯一标记的文件，然后从右侧边栏的 **Workspace files** 里读回来 |
| `@` 菜单 | `test/node/remote-file-references.test.ts`、`test/node/mirror-remote-reference.test.ts` | **没有验收场景**：候选来自远端 fixture 目录这件事只由单元测试证明，还没有一条真主机场景敲 `@` 并读到那棵远端树 |
| Git / 变更卡片 | `test/node/remote-fs.test.ts`、`test/node/remote-subprocess.test.ts`、`test/node/remote-workspace-changes.test.ts` | **没有真实主机证据**：见 [open-items.md](../contributing/open-items.md#验收覆盖的缺口) |
| 终端 | `test/node/remote-terminal-controller.test.ts` | `terminal-remote`（提示符停在远端路径、标题带 `Remote · `）与 `terminal-input`（键入 `echo WP-$((6*7))` 并读到 `WP-42`） |

终端那一行值得单独说，因为它区分了两件容易混为一谈的事：**提示符在远端**只证明 PTY 是远端的；**按键到达 PTY** 还要证明输入这条路通。一个 xterm 只转发真实按键事件，`fill` 写进它的缓冲区而 shell 永远收不到——那个失败读起来像「远端 shell 坏了」，而它其实一行输入都没发出去。所以 `terminal-input` 用 `ui.keyboard` 逐字键入，而不是 `ui.type`。

相关页：[workspaces.md](workspaces.md)（锚点为什么是空的）、[session-adapters.md](session-adapters.md)（`@` 所有权规则的唯一权威）、[protocol.md](protocol.md)（`/file-references` 与 `/terminals/*` 的线上契约）、[open-items.md](../contributing/open-items.md#验收覆盖的缺口)（没有真实主机证据的行为）。
