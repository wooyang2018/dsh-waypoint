# 文件与终端

这页写给要改 `packages/local-plugin/src/remote/` 下那些适配器的人：一个镜像会话的文件树、`@` 菜单、Git 面板、变更卡片与终端，各自被哪一层拦住，为什么只需要一层，以及为什么"在浏览器里再拦一次"是错的。锚点为什么是空的，在 [workspaces.md](workspaces.md) 里。

## 本页导航

| 你想知道 | 节 |
|---|---|
| 文件面板为什么只拦一层就够 | [§1](#1-文件面板与单层拦截) · [§2](#2-原生文件面板为什么一层拦截就够) |
| Forge 面板与变更卡片的数据从哪来 | [§3](#3-审查数据forge-面板worktree-与变更卡片) |
| 终端怎么到远端 | [§4](#4-终端) |
| 这一层怎么被验证 | [§5](#5-这一层怎么被验证) |

## 1. 文件面板与单层拦截

文件操作只在**一处**被拦：Host 侧的服务实例。下面几段说明为什么只需要这一层，以及一条看着合理、实则会把拦截点搬到浏览器里的读法错在哪。

`installRemoteWorkspaceFiles` 在 `workspaceFiles` 上包住 `read` / `readBytes` / `stat` / `list` / `search` / `changes` 六个方法，并用 `mirrors.remoteFileContextForSession(sessionId)` 判断这个会话是否属于某个被镜像的工作区。会话 id 是判据而不是 `scope.workspaceRoot`：rc5 在调用前由 `workingDirectory` 投影或 `sandboxPolicy.resolve` 构造 scope，镜像重放了远端的 `workspace-root/change`，所以远端 `/cd` 之后 scope 里的根是远端绝对路径，按锚点匹配会落回本地 stock 服务。会话 id 命中镜像后，主机、`remoteRoot` 与锚点从归属表取（`RemoteMirrorService#remoteFileContextForSession`），落在远端根之内的路径映射回本地锚点；scope 根在外时，远端绝对路径仍按远端拼写放行，相对名以该远端 cwd 为窗口解析（`targetOf` in `packages/local-plugin/src/remote/files.ts`）。草稿镜像按其记录的锚点/远端根路由；非镜像会话仍走 stock。本地独有拼写（`C:\…`、`\\…`）仍由本机回答。返回的 `absolutePath` 仍是本地锚点（供资源地址与 `/api/file` 使用），而不是执行世界路径。

**跨 Gateway 的错误形状。** 这些方法在 Host 进程内是实例自有属性，浏览器经 `TypertGatewayService.invokeRpc` 直接调用它；Gateway 的 `rpcFailure` 只保留 `remoteErrorOf` 认得出的错误（`isDSHRemoteError === true` 且 `code` 为字符串），其余一律压成 `gateway/internal`。所以适配器在唯一出口 `guarded()`/`asWorkspaceFileRemoteError` 把失败归一为带该标记的 `Error`：agent 的 `workspace-file/*` 具名码原样保留且 details 归一为 rc5 声明的 `{path}` / `{path, kind}` / `{path, limit}` 形状；本地校验失败是 `gateway/bad-request`；旧 agent（`agent/unavailable`）、不可读目录等 rc5 没有专属码的原因记成 `gateway/internal` 并在 `details.remoteCode` 保留原因。流式 `changes` 中不重试的失败经同一出口抛出，因此目录节点只对 `workspace-file/watch-unsupported` 静默的分支能命中。

`readBytes` 按 rc5 契约工作：无 `range` 时跨 agent 页聚合成完整文件（上限 32 MiB，超限返回 `workspace-file/too-large`，不截断）；显式 `range` 的 `length` 不得超 `maxBytes`（2 MiB，超限同样是 `workspace-file/too-large`）；`baseFile` 先在远端解析基础文件，再按它的目录拼相对子路径（与 rc5 一样不把 `..` 限制在工作区内）。`read` 由 `readTextWindow` 从 agent 的原始字节页自切 rc5 页：行以 `\n` 结束、保留行内 `\r`、不截断超长单行、UTF-8 非法字节或页面含 NUL 以 `workspace-file/not-text` 拒绝、页面字节数超 `maxBytes` 以 `workspace-file/too-large` 拒绝，而不是短返回——agent 的 `fileRead` 做不到这些（它归一 CRLF、把非法字节换成 U+FFFD、把 32 KiB 以上单行改写成截断标记）。`search` 直接调用远端 Host 自己的 `workspaceFiles.search`（ripgrep 与原生 ignore 语义）；`changes` 使用远端 `fs.watch` 事件流，`ready` 后只报告真实变化。

**上限是 rc5 Host Config 的默认值，不是协议常量。** `read` 的 `maxLines` 5000 与 `maxBytes` 2 MiB、`readBytes` 的 `maxBytes` 2 MiB 与 `maxFileBytes` 32 MiB、`list` 的条目上限都取 rc5 `WorkspaceFiles.Config` 的默认（`DEFAULT_READ_LINES`、`DEFAULT_BYTE_WINDOW`、`MAX_COMPLETE_BYTES` in `packages/local-plugin/src/remote/files.ts`）。rc5 不在任何 Remote 方法上暴露生效配置，所以本地改过这些配置的 Host 与镜像会在边界上不一致；对齐需要远端共享配置或新路由。

**Office 预览。** rc5 文档预览对 doc/docx/xls/xlsx/ppt/pptx 调本地 Host 的 `officeKit.render`；它先用 `workspaceFiles.stat` 取 `source.absolutePath`，再用 `ctx.fs.processPath(ctx.fs.resolve(source.absolutePath))` 与它比较。适配器返回的是本地锚点，而 `remote/fs.ts` 的 `processPath` 对 `wp-remote:` target 返回远端路径，两者永不相等，于是镜像上每个 Office 预览都以 `source-changed` 失败。`installRemoteOfficeKitRefusal`（`packages/local-plugin/src/remote/files.ts`）对镜像会话的 `render` 直接拒绝（`gateway/internal` + `details.remoteCode = 'mirror/unsupported'`，文案指向远端主机/Web UI），不再运行本地渲染器给出误导性的“文件已更改”；`generation` 与本地会话不动。真正转发需要 remote-agent 新增在远端 Host 执行 `officeKit.render` 的路由（把 scope 换成远端自己的会话/根，并允许源文件超过 32 MiB），这一批没有该路由。

`search` 与其余方法一样列在 `REQUIRED_WORKSPACE_FILE_METHODS` 和 `WORKSPACE_FILE_METHOD_SIGNATURES` 里（`packages/local-plugin/src/remote/patch-contract.ts`）。rc.5 的 `WorkspaceFiles` 暴露 `search(scope, request, signal)`，所以它是当前契约的必选项；缺少它的 Host 会在启动契约检查里被报成 bypassed。

**浏览器侧刻意没有代理。** Host 的 Typert Gateway 是**每次调用**解析一次 Remote 方法（`prepareInvocation` 里的 `Reflect.get(receiver, method)`），所以上面那个 Host 侧适配器已经回答了每一次浏览器调用，客户端代理根本看不到这次解析；而且客户端代理只能把 base64 字符串交给 `readBytes` 的调用方，而契约承诺的是 `Uint8Array`。`host/files/*` 路由服务的是本插件自己的 `/api/dsh-waypoint` 表面（设置页的目录浏览器与预览，`packages/local-plugin/src/host-api/handler.ts`），不是一个 `workspaceFiles` shim。`packages/local-plugin/src/client/` 下没有 `remote-files.ts`，而且它也不该有。

**路径翻译**由 `resolveRemoteFileTarget` 处理两个命名空间：远端绝对路径优先（这样转写里的链接和工具卡片继续能用），然后是锚点内的相对或绝对路径，最后锚点外的远端绝对路径也仍然放行给 agent（`resolveRemoteFileTarget` in `packages/local-plugin/src/remote/remote-path.ts`）。这条规则正是"Windows 客户端能浏览 Linux 工作区"的原因。只在**本地**语法里才绝对的路径——`C:\…`、`\\server\share\…`——则回答 `undefined`，由适配器已有的"未镜像"分支从原生服务里服务。任何 POSIX 远端根都不可能含有这种路径，转发出去只会指名一个远端没有的文件，所以从本机磁盘读它是唯一能成功的答案。真正剩下的拒绝比那句提示所暗示的要窄：它覆盖**相对**路径逃出锚点这一种，那是"请求形状"规则，不是关于镜像的断言。

只在本机成立的那种情况不是假想，[session-adapters.md §5](session-adapters.md#为什么选中的文件不总是附件) 的"为什么选中的文件不总是附件"正是它的来源：桌面端输入框把一个选中的非图片文件变成一个 `@<path>` 引用，所以镜像会话的转写里按设计就带着本机的绝对路径。这些从本机磁盘读，因为任何 POSIX 远端根都装不下一个 `C:\…`。

**工作目录是同一个问题，问的是另一个服务。** `dsh-working-directory` 用 `workspace-root/change` 提交会话的有效目录，镜像像对待任何事件一样重放它，于是镜像会话的投影变成**远端**绝对路径。它的 `ensure()` 随后用 `ctx.fs` 校验那个值——本机磁盘——而 `ensure()` 站在每一个要解析 cwd 的工具、`@` 提及菜单和 `/` 技能列表的路径上，所以它们一起坏了。`installRemoteWorkingDirectory`（`packages/local-plugin/src/remote/working-directory.ts`）的答法是：对着所属主机做一次 `file.stat`，不写任何东西。原生服务会做的那次投影追加，等于给远端已经拥有的事件造第二个写者；它的"恢复"则会把一个健康的远端 cwd 改写成本地默认值。投影还是本地锚点的时候，远端会话的 cwd 只问一次（`session.snapshot`）并按投影缓存，所以热路径仍然是一次调用。

`set()` 转发给所属主机（`POST /sessions/:id/working-directory`）：那台主机用它自己的当前目录解析请求的路径、校验它、并自己追加 `workspace-root/change`——于是这次变更仍然是执行世界的事实，本地一个字都不写。草稿态镜像（还没有远端会话）和没有这条能力或路由的 agent 会被 `WORKING_DIRECTORY_REMOTE` / `WORKING_DIRECTORY_UNAVAILABLE` 拒绝，而不是退回一次本地提交；两个主机都声称拥有的路径也拒绝，而不是猜——`mirror/path-owner.ts` 的规则对每一个适配器都成立。提交后的目录立刻返回，而本地投影跟着重放的事件走；每会话快照缓存成功后即丢弃，好让这段时间里的 `ensure` 不会答旧 cwd。重放的事件还会记下它的 `(cwd, host)` 对（`noteReplayedDirectory` in `packages/local-plugin/src/mirror/attribution.ts`）：那条路径是面板给 Git runner 重新绑定的依据，也是重启后种出的投影的答案，所以记住它的主机能让一次 `/cd` 落到会话自己主机上，而不是留给 Git 和 `fs` 从字符串里再推一遍。落在所有镜像工作区之外的远端 `/cd` 也会被如实回答：文件面板按会话 id 路由（`mirrors.remoteFileContextForSession`），以该远端 cwd 为窗口解析相对名；`fs` 适配器没有会话 id，仍通过工作区根来命名主机，不会凭空造一个（见 [architecture.md](architecture.md#4-被架构决定的边界)）。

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

## 3. 审查数据：Forge 面板、worktree 与变更卡片

两个原生界面展示"改了什么"，它们按设计互不相干；第三个原生界面 **Forge 面板**还有一套工作树流程，它在镜像会话上整面板由拥有该会话的远端原生控制器回答：

| 界面 | 归属 | 它回答什么问题 |
|---|---|---|
| Forge 页签里的 **Local changes** | `@deepseek-ai/dsh-experimental-client-ui-forge` | 这个分支相对它的 fork 点差在哪？ |
| 一轮对话上的 **Changed files** 卡片 | `dsh-client-ui-deliverables` over `dsh-workspace-changes` | **这一轮**改了什么？ |

两者在镜像工作区上都会退化成空，而两者都**在数据层**修好，不碰任一 UI。下面三个适配点承担这件事：

### Forge 面板通过 `ctx.subprocess` 访问 Git

`gitIn()` 把每一条 Git 命令灌进 `resolveExecutable` + `spawn`，文件内容则通过 `ctx.fs` 读。所以替换这两个服务就够让面板自己的逻辑——分支检查、fork 点解析、diff、变更文件清单、暂存/取消暂存/恢复/reindex——原样跑在一个远端检出上。

- `packages/local-plugin/src/remote/subprocess.ts` 把 `cwd` 属于镜像工作区的 spec 路由给 agent 的 Git 桥。它不是通用远端 exec：非 `git` 的 `argv[0]` 会被同步拒绝；agent 接受 rc5 Forge/worktree 实际使用的读写子命令（包括 `write-tree` 与 `--literal-pathspecs`），并按 rc5 的做法清除继承的 Git 选择器环境变量，再把调用方显式覆盖叠加上去。
- `packages/local-plugin/src/remote/fs.ts` 为它自己铸造的目标（`wp-remote:` key）提供 `resolve`、`processPath`、`stat`、`lstat`、`readText`、`readBytes`、`readByteRange`、`listDir`。写操作不动：镜像会话的文件工具跑在远端主机上，把一次本地写路由过去，等于为同一批字节开出第二个互相竞争的权威。
- `packages/local-plugin/src/remote/sandbox.ts` 对镜像工作区原样返回 argv。`confine` 会把 argv 包进一个**本地**执法程序——Windows job object 启动器、macOS `sandbox-exec`、bubblewrap——它在远端主机上不存在，而且描述的是错的文件系统。结果报 `enforcement: 'partial'` 而不是声称 `'full'`，因为关于那个远端检出，什么都没被验证过。
- **镜像会话的 Forge 面板与 worktree 由远端原生 `forgePanel` 回答。** `packages/local-plugin/src/remote/forge-controller.ts` 的 `installRemoteForgeController` 在 `ctx.inject(['forgePanel'], …)` 里替换 `FORGE_PANEL_METHODS`（`packages/protocol/forge.ts`）列出的 Session 作用域原生方法。非镜像会话原样交给原方法（保留每次调用的 `this` 与调用参数）；镜像会话交给 `RemoteForgePanels`（`packages/local-plugin/src/remote/forge.ts`），经 `RemoteAgentClient` 的 `callForgePanel` / `watchForgePanel` 调远端 agent 的原生桥 `NativeForgeBridge`（`packages/remote-agent/src/forge.ts`），由它用 `typertGateway.invoke` / `stream` 以 owner peer 调远端原生 `forgePanel`。工作树因此建在远端，阶段、阻塞、失败与恢复就是原生值；全局或 URL 寻址的原生方法不在表里，仍留在本地原生实现。原生拒绝保留 `code`、`message`、`details` 回到浏览器的原生分支；只有 waypoint 自己的故障（未连接、能力缺失、ensure 未就绪、传输失败、草稿物化失败）是 `waypoint/forge-unavailable`。协议面、信封与回执映射见 [protocol.md](protocol.md)；启用协调与一次有界重启见 [operations.md](../usage/operations.md#8-镜像的原生规则)。
- **本地 worktree 服务拒绝只是安全网，不是功能开关。** `packages/local-plugin/src/remote/worktree.ts` 的 `installMirroredWorktreeRefusal` 仍在本地 `ctx.worktrees` 上安装；若某个原生或第三方调用误把镜像会话交给本地工作树服务，它在碰本地目录前拒绝（`mirror/unsupported`），不产生半截写入。正常委托路径（Forge 面板创建/进入/恢复、远端 `worktree_enter` / `worktree_exit` 工具、归档清理）不经过它；客户端曾有的 Forge 拒绝守卫与 `error.mirrorWorktreeUnsupported` 文案已移除，客户端不再拦截这些控件。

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

终端沿用文件那一套分流机制：原生的 `terminal-controller` 提供 `terminalController` 服务，`installRemoteTerminalController`（`packages/local-plugin/src/remote/terminal-controller.ts`）逐方法往那个服务上赋值。本地会话仍走 stock 实现；镜像会话交给 `RemoteTerminals`（`packages/local-plugin/src/remote/terminal.ts`）。Host 的 Typert Gateway 每次调用解析一次 Remote 方法，所以这次赋值到达浏览器、Agent 和工具，不需要任何客户端代理。

**镜像终端由远端 DSH 原生的 `terminalController` 提供。** 它在远端 DSH 进程里持有 PTY、headless xterm 屏幕、输出缓冲、配额、`retain` 窗口保持与空闲回收，原样产生 `snapshot.screen`、`output`、`state`、`ack`（可带 `read-only`/`not-running` refusal）以及 snapshot 上的 `inputWindow`。waypoint agent 的 `NativeTerminalBridge`（`packages/remote-agent/src/terminal.ts`）只做代理：

- Remote 导出的普通方法与流经进程内 `typertGateway.invoke` / `stream` 调用，`connection.browserPeer` 作为 owner peer；`watch`、`retain`、`attach` 是流，`list`/`shells`/`environment`/`create`/`rename`/`close` 是普通方法。
- `readScreen`、`inspectActivity`、`handBack` 不是 `@Remote` 导出方法，先解析远端 live Agent 再直接调 `terminalController` 上的公开方法（经 `gateway.invoke` 会得到 `gateway/invocation-unavailable`）。
- 能力名是 **`terminal.native`**，仅当 `typertGateway`、`connection.browserPeer`、`terminalController` 都存在时广告。PTY、屏幕、历史、配额、保留与空闲回收全部归远端原生控制器所有，agent 不保存终端历史或输出缓冲。
- 远端终端的保留、输入限额、列宽/scrollback、空闲回收由远端 DSH 自己的终端配置（`unattendedTimeoutMs`、`maxTerminals`、`maxAgentTerminals` 等）决定；插件不提供终端专用配置键。

### 4.1 会话映射与 attachment

本地 `RemoteTerminals` 只做路由，不持有终端登记表。每个方法先用 `mirrors.mirrorFor(localSessionId)` 得到 `{ hostId, remoteSessionId }`；草稿镜像（`remoteSessionId === ''`）以 `terminal/unavailable` 拒绝，**绝不退回本地终端**。原生名单是唯一事实源，本地 Host 重启后按会话现场查询即可。

远端 terminal id 是 Session 作用域内的，所有终端路由都带 `sessionId`（远端会话 id）查询参数；attach 与 input 还带本地生成的 `attachment` 标识。浏览器每次 attach 对应一个原生 attachment：本地控制器 patch 生成 UUID，启动输入泵读浏览器 uplink，命令**原样**携带 `sequence`/`typed` 发给 `POST /terminals/:id/input?sessionId=&attachment=`；远端 bridge 把它压入只属于该 attachment 的有界有序队列，作为原生 `attach` 的 `uplink`。原生的 `ack`/refusal 帧从同一条 attachment 的 SSE 流返回浏览器，从而释放 DSH 客户端的输入预算；snapshot 的 `inputWindow` 取本地 Gateway 的 `invocation.uplinkWindow`（经 attach 查询参数传入）。

输入泵首条命令立即发送；该 POST 在飞期间读到的后续命令按序累积，POST 返回后作为下一批发出（每批至多 64 条、编码后 192 KiB；远端队列 256 条/1 MiB）。任何 input POST 失败都会 abort 整条 attachment 并结束帧流，**不重试、不重放未确认命令**：浏览器重连时开新的 attachment，命令序列从 1 开始。

原生仍决定单写者：第二个 attachment 成为 controller 后，旧流收到 `writable:false` 的 `state`，旧流继续发送的命令得到带 `read-only` refusal 的 `ack`；旧流输出照常送达。

### 4.2 本地 Host 剩下的职责

- **`environment` 保持同步**：stock 签名是同步返回，而原生 controller 在隧道另一端。本地返回每会话缓存的原生 `TerminalEnvironment`；无缓存时合成——cwd 取会话投影的远端当前目录（若它指回本地锚点则用镜像 `remoteRoot`），limits 取每 host 已缓存的原生值，否则 DSH rc.5 默认值（64 KiB / 2 MiB / 500 / 200 / 1000）。每次调用后台触发一次 `GET /terminals/environment` 刷新缓存；创建终端本身由原生按远端 Session 当前目录完成，不依赖这份缓存。
- **`openForAgent`：远端 Agent 使用远端原生路径，本地 Host 对镜像会话拒绝误路由**。镜像会话的 Agent 终端由远端 `dsh-terminal-panel` 的 `terminal_open` 调远端 `terminalController.openForAgent()` 创建（需要远端 DSH 组合了 terminal-panel），不经过本地适配器；这些终端出现在原生 roster 中，本地界面可以列出、attach、读屏并通过 `handBack` 交回给 Agent。只有到达本地 Host 的镜像 `openForAgent` 调用会被拒绝为 `terminal/unavailable`（`details.reason = "remote-agent-terminal-unavailable"`）：`AgentTerminal` 的沙箱、同步读屏与控制权移交属于持有 PTY 的远端进程，本地不把自己变成第二个执行环境。
- **安全开关与卸载分开了**：`allowRemoteTerminal` 关闭时调用 `closeOwned()` —— abort 所有本地代理流，并关闭本插件创建的原生终端；归属集合持久化在 `stateDir/owned-terminals.json`，跨本地 Host 重启仍能清理。远端已不存在的条目会被移除，主机暂时不可达的条目保留以便后续重试；远端 DSH 自己开的终端不属于本插件，不受影响。插件卸载时 `dispose()` 只 abort 代理流、清缓存并 flush 持久化队列，不关闭原生终端。
- 能力检查只要求 `terminal.native`；缺少时明确报告远端没有原生终端服务，不回退本地或别的路由。

### 4.3 验证与兼容

进程内探针已在隔离的真实 DSH 0.3.0-rc.5 Web Host 上跑通 20 项检查（`connection.browserPeer.principal.kind === 'owner'`；`gateway.invoke` 创建/读取环境/shells/rename/close；`gateway.stream` 的 attach 收到真实序列化 snapshot、写入后收到 `ack`、resize 生效；第二 attach 使旧流 `writable:false`、旧流写入得到 `read-only` refusal 且不触达 PTY；`readScreen` 直调成功；`retain`/`watch` 可用）。单测与真机验收分别见 §5。

**协议版本为 `PROTOCOL_VERSION = 2`，两端只接受修订版 2**；版本不一致在握手阶段就返回 `protocol/version-mismatch`。终端能力仍由 `terminal.native` 标明远端是否组合了所需的三项原生服务。Linux 上的真实 PTY provider 由同一原生 controller 契约承载，由真机验收覆盖（§5）。


### `/api/file` 的远端媒体读取

rc5 的 `SessionMediaReferences` 用 `attachments.imageLimits.maxImageBytes`（默认 50 MiB）作为 `/api/file` 的字节上限，并只接受绝对路径（含 `v` 版本的 302 重定向）。本地 Host 的 [filesystem 适配器](../../packages/local-plugin/src/remote/fs.ts) 对该调用按自己的宿主归属规则解析：落在某个已镜像远端 workspace 根下的绝对路径由远端 `fileStat` / `readBytes` 取回，单次聚合上限 `MAX_ASSEMBLED_BYTES` 同样是 50 MiB；落在所有镜像根之外、且不属于本地锚点的远端绝对路径仍委托给本地 `ctx.fs`，结果与本地文件系统一致（不存在即 404），不会被误当成远端文件，也不会跨主机猜测。要在镜像会话里显示远端工作区之外的媒体，先把该目录注册为镜像 workspace。

**已核实的事实**（`reports/rc5-verify.md`、`test-results/rc5-evidence/evidence.json`）：在一次性 rc5 Host 上，镜像 workspace 内的 18 B 文本返回 200 与完整字节，33 MiB 文件一次返回 200 与 34 603 008 字节，51 MiB 文件在 `file exceeds byte limit` 处返回 413；工作区外的远端绝对路径返回 404，符合本地回退语义。`/api/file` 的 `Content-Type`、版本重定向与缓存头由 rc5 原生路由决定，插件不复制。

## 5. 这一层怎么被验证

一个适配器可以由单元测试证明「形状对」，而它要回答的是「远端那台机器真的答得出这些字节吗」。所以每一块表面都有一个比单测贵的层：

| 表面 | 便宜层 | 真主机那一层 |
|---|---|---|
| 文件树、预览、搜索 | `test/node/remote-fs.test.ts`（适配器一层） | `files-panel-remote`：`remote.write` 在远端写一个带唯一标记的文件，然后从右侧边栏的 **Workspace files** 里读回来 |
| `@` 菜单 | `test/node/remote-file-references.test.ts`、`test/node/mirror-remote-reference.test.ts` | **没有验收场景**：候选来自远端 fixture 目录这件事只由单元测试证明，还没有一条真主机场景敲 `@` 并读到那棵远端树 |
| Git / 变更卡片 | `test/node/remote-fs.test.ts`、`test/node/remote-subprocess.test.ts`、`test/node/remote-workspace-changes.test.ts` | **没有真实主机证据**：见 [open-items.md](../contributing/open-items.md#验收覆盖的缺口) |
| Forge 面板与 worktree | `test/node/forge-controller.test.ts`、`test/node/forge.test.ts`、`test/node/remote-worktree.test.ts`（本地安全网）；protocol 的 `forge-panel.test.ts` 与 remote-agent 的 `forge.test.ts`（替身原生网关与 manager） | **没有真实主机证据、验收矩阵未跑**：真实 rc5 主机的原生 Forge UI 尚未完整验证（[open-items.md](../contributing/open-items.md#验收覆盖的缺口)）。单测只证明表内方法映射、原生失败保真、草稿单飞与协调器分类；原生网关对 `forgePanel` 的 owner-peer 授权、原生 `follow` 首帧、真实创建/恢复/归档清理与 `restart-required` 实况仍需真机场景证明，不能由这些单测代替 |
| 终端 | `test/node/remote-terminal-controller.test.ts`、`test/node/remote-agent-adapters.test.ts`、remote-agent 的 `terminal.test.ts` | `terminal-remote`（提示符停在远端路径）、`terminal-input`（键入 `echo WP-$((6*7))` 并读到 `WP-42`）；探针另行验证了原生 ack、单写者与序列化快照 |

终端那一行值得单独说，因为它区分了两件容易混为一谈的事：**提示符在远端**只证明 PTY 是远端的；**按键到达 PTY** 还要证明输入这条路通。一个 xterm 只转发真实按键事件，`fill` 写进它的缓冲区而 shell 永远收不到——那个失败读起来像「远端 shell 坏了」，而它其实一行输入都没发出去。所以 `terminal-input` 用 `ui.keyboard` 逐字键入，而不是 `ui.type`。

相关页：[workspaces.md](workspaces.md)（锚点为什么是空的）、[session-adapters.md](session-adapters.md)（`@` 所有权规则的唯一权威）、[protocol.md](protocol.md)（`/file-references` 与 `/terminals/*` 的线上契约）、[open-items.md](../contributing/open-items.md#验收覆盖的缺口)（没有真实主机证据的行为）。
