# 文件与终端

这页写给要改 `packages/local-plugin/src/remote/` 下适配器的开发者：镜像会话的文件树、预览、`@` 菜单、Git/Forge 面板、变更卡片与终端，各自由哪个 Host 服务或远端原生控制器回答，边界的拒绝落在哪里，以及哪些行为还没有真实主机证据。锚点为什么是空的，见 [workspaces.md](workspaces.md)。

## 本页导航

| 你想知道 | 节 |
|---|---|
| 文件面板为什么只拦一层就够 | [§1](#1-文件面板与单层拦截) · [§2](#2-原生文件面板为什么一层拦截就够) |
| Forge 面板与变更卡片的数据从哪来 | [§3](#3-审查数据forge-面板worktree-与变更卡片) |
| 终端怎么到远端 | [§4](#4-终端) |
| 这一层怎么被验证 | [§5](#5-这一层怎么被验证) |

## 1. 文件面板与单层拦截

文件操作只在**一处**被拦：Host 进程里的服务实例。`installRemoteWorkspaceFiles`（`packages/local-plugin/src/remote/files.ts`）在 `workspaceFiles` 上替换 `read` / `readBytes` / `stat` / `list` / `search` / `changes` 六个方法；判据是**会话**，不是 scope 里的根路径。rc5 在调用前由 `workingDirectory` 投影或 `sandboxPolicy.resolve` 构造 scope；镜像重放远端的 `workspace-root/change` 后，scope 的根可以变成远端绝对路径。适配器先问 `mirrors.remoteFileContextForSession(scope.sessionId)`（`RemoteMirrorService#remoteFileContextForSession`）：活跃运行时、停顿但仍在会话表里的镜像记录，以及待物化的草稿镜像，都按本地会话 id 得到 `{ hostId, remoteRoot, anchor }`；只有没有会话 id 或组合没有提供这个方法时，才回退到按 `scope.workspaceRoot` 的 `mirrors.remoteFileContext` 锚点查找。非镜像会话继续走 stock 服务。

命中镜像后，`targetOf`（`remote/files.ts`）决定这次调用去远端还是留在本机：

- scope 的窗口根：草稿镜像、非 POSIX 绝对的 scope 根、或本身是某个镜像锚点的 scope 根，都归一成 `context.remoteRoot`；其余（远端 `/cd` 后的远端绝对 cwd）取 POSIX 解析后的 `scope.workspaceRoot`。相对名在这个窗口内按 `remotePath.resolve(scopeRoot, path)` 解析，窗口外则拒绝，见下。
- 路径分类用 `classifyDirectory(path, platform, mirrors)`（`mirror/anchor-path.ts`）。命中锚点（`kind: 'anchor'`）的路径先用锚点翻译成远端路径；空路径或任一语法里的绝对路径（POSIX `/…`、Windows `C:\…`、UNC `\\…`）保留原名；窗口内的相对名解析到远端窗口；窗口外的相对名抛 `workspace-file/outside-workspace`（`details: { path }`）。
- 分类结果交给 `resolveClassifiedFileTarget`（`remote/remote-path.ts`）：锚点和远端绝对路径在远端根内映射成锚点下的本地路径与 workspace 相对路径；远端根外仍交给所属主机，相对路径逃出锚点则报 `workspace-file/not-found`。返回值 `undefined` 表示只在本机成立，调用方交回原方法。

**路径命名空间只有两个。** `remote/remote-path.ts` 把主机给出的 POSIX 远端路径与本地锚点路径分开保存：`resolveClassifiedFileTarget` 接收 `classifyDirectory` 已判定的命名空间（`anchor` / `remote` / `local`），只做两套路径的算术。`classifyDirectory`（`mirror/anchor-path.ts`）先查锚点，再把无人认领的 POSIX 绝对路径归为 `remote`（`localPossible` 只表示“本机语法是否也可能写出它”：Windows 上 `/…` 不属于本地可能），其余是 `unknown`。所以在 Windows 客户端上 `C:\…`、`\\server\share\…` 由本机回答，Linux 的 `/data/…` 交给远端；在 POSIX 客户端上锚点本身也是 `/…`，必须先按工作区表匹配，不能按前缀猜。文件适配器返回给面板的 `absolutePath` 是本地锚点（供资源地址与 `/api/file` 使用），执行世界路径是 `remotePath`。该模块还导出一个只按两套命名空间、不查工作区表的 `resolveRemoteFileTarget`，供没有工作区表的纯计算使用；`remote/files.ts` 等适配器不走它。

本机路径有真实来源：桌面端输入框把选中的非图片文件变成 `@<path>` 引用（[session-adapters.md](session-adapters.md#为什么选中的文件不总是附件)），镜像转写因此会带着本机绝对路径；适配器从本机磁盘读它。

**错误跨 Gateway 的形状。** 这些方法由 Host 进程内的 `TypertGatewayService.invokeRpc` 直接调用实例自有属性。Gateway 的 `rpcFailure` 只保留 `remoteErrorOf` 认得出的错误（`isDSHRemoteError === true` 且 `code` 为字符串），其余压成 `gateway/internal`。适配器在唯一出口 `guarded()` / `asWorkspaceFileRemoteError` 把失败归一成带该标记的 `Error`：

- agent 返回的 `workspace-file/*` 具名码原样保留，`details` 归一为 rc5 声明的 `{ path }`、`{ path, kind }` 或 `{ path, limit }`；`not-regular-file` 的 `kind` 是 `directory` / `symlink` / `file` / `other`。
- 本地校验失败 `request/invalid` 变成 `gateway/bad-request`；`directory/unreadable`、`agent/unavailable` 等 rc5 没有专属码的原因变成 `gateway/internal`，并在 `details.remoteCode` 保留原码。
- 流式 `changes` 的失败也经同一翻译：`failingWatch` 返回在第一次 `next()` 才拒绝的 iterable，`watch-unsupported` 等永久失败直接结束流。

**字节与文本读取按 rc5 契约切页。** `readBytes` 无 `range` 时跨 agent 页聚合完整文件，上限 32 MiB（`MAX_COMPLETE_BYTES`），超限是 `workspace-file/too-large`，不截断；显式 `range` 的 `offset` / `length` 须为安全整数且 `length` 不超过 2 MiB（`DEFAULT_BYTE_WINDOW`），超限同样是 `too-large`。`baseFile` 先校验 `path` 是相对名（不得绝对、带 scheme 或 NUL），在远端解析基础文件并要求 `fileStat.type === 'file'`，再按基础文件目录与相对子路径解析目标；和 rc5 一样不把 `..` 限制在工作区内。`read` 由 `readTextWindow` 从 agent 原始字节页自切 rc5 页：行以 `\n` 结束、保留行内 `\r`、不截断超长单行；页面按 UTF-8 `fatal` 解码，非法字节或页面含 NUL 报 `workspace-file/not-text`；页面字节数超过 `maxBytes` 报 `workspace-file/too-large` 而不是短返回。`read` 的 `offset` 从 1 起、默认 1，`limit` 默认且最大 `DEFAULT_READ_LINES`（5000），越界是 `gateway/bad-request`；`eof` 只在到达最后一行时为真。`stat` 向所属主机做 `fileStat`，返回锚点 `absolutePath` 与远端 `version` / `bytes`。

**上限来自 rc5 Host Config 的默认值，不是协议常量。** `DEFAULT_READ_LINES`（5000 行）、`DEFAULT_BYTE_WINDOW`（2 MiB）、`MAX_COMPLETE_BYTES`（32 MiB）在 `remote/files.ts` 命名；rc5 不在任何 Remote 方法上暴露生效配置，所以本地改过这些配置的 Host 与镜像会在边界上不一致。`list` 的条目上限是两端共享的协议常量 `MAX_LISTED_ENTRIES`（2000，`protocol/src/files.ts`）：agent 的 `fileList` 截断并报告 `truncated`，适配器按同一常量返回并把 `path` 映射为 `relativePath`。

**搜索与变更跟随。** `search` 走 agent 的 `fileSearch`，在远端 Host 调它自己的 `workspaceFiles.search`（`remote-agent/src/search.ts`），沿用 ripgrep、ignore 文件、隐藏路径规则；空查询被本地拒为 `request/invalid`，具名失败按 rc5 码返回。`changes` 走 agent 的 `file.watch`，远端用 `fs.watch` 观察并在去抖后比较版本（`remote-agent/src/files.ts` 的 `watchFile`），只在 `ready` 后报告真实变化；连接失败按 2 s 起、翻倍至 30 s 重试且一次失败只告警一次，重试不可改变的失败（`auth/missing`、`auth/invalid`、`auth/forbidden`、`route/not-found`、`protocol/version-mismatch`、`request/invalid`、`workspace-file/watch-unsupported`，或 `retryable === false`）在首次报告后结束流，中止会立即取消退避计时器。方法所需能力为 `file.bytes`、`file.stat`、`file.list`、`file.search`、`file.watch`；缺失时适配器报 `agent/unavailable`（`ui.error.agentOutdated`），经出口成为 `gateway/internal` + `remoteCode`。

**Office 预览。** rc5 文档预览对 doc/docx/xls/xlsx/ppt/pptx 调本地 Host 的 `officeKit.render`；它先用 `workspaceFiles.stat` 取 `source.absolutePath`，再与 `ctx.fs.processPath(ctx.fs.resolve(source.absolutePath))` 比较。适配器返回本地锚点，而 `remote/fs.ts` 的 `processPath` 对 `wp-remote:` 目标返回远端路径，两者永不相等，镜像预览会误报 `source-changed`。`installRemoteOfficeKitRefusal`（`remote/files.ts`）对 `mirrors.mirrorFor(sessionId) !== undefined` 的 `render` 直接抛 `gateway/internal` 的 `RemoteError`：`details = { operation: 'officeKit.render', path, remoteCode: 'mirror/unsupported' }`、`ui.error.mirrorUnsupported`，文案让用户到所属主机的 DSH Web UI 预览或下载到此机；`generation` 与本地会话保留原实现。远端 agent 没有在远端执行 `officeKit.render` 的路由，预览目前不能镜像。

**桌面打开只服务本机路径。** `installMirroredPathOpening`（`remote/namespaces.ts`）替换 `desktopFiles.open` 与 `desktopFiles.applications`：路径属于镜像（锚点内先用 `remoteFileContext` 认领，其余按 `attributeRemotePath` 的 `claims` → `provenance`）时抛 `RemoteError` `gateway/bad-request`，文案 `"<path>" lives on <owner>; open it there`；两主机争用或只被镜像根包围时用通用 `a mirrored host`；本机路径交还原方法。`applications` 同样拒绝而不是给空列表。另一入口 `POST /open-in-app/open` 由 `remote/http-guard.ts` 的 `installHttpGuard` 在 `webserver/request` 上拦：命中的请求先经认证；仅已认证 owner 且路径属于镜像时回 HTTP 403 `{ code: 'forbidden', message, ui: { key: 'error.mirrorOpenInAppRemotePath', params: { host } } }`；解析出确定本机路径的请求把原请求体重放后交回 stock 路由，畸形/缺失 `app`/`path` 的 JSON 直接得到 HTTP 400，不再交原装验证。

**`@` 菜单由 host 的 `fileReferences` provider 回答，不在浏览器重排。** 浏览器的 `@` 源调 `ctx.remote.fileReferences.list`，Gateway 把它解析到 Host 的 `fileReferences` 服务实例上的实现方法 **`remoteList`**；组合出的 provider 是 `dsh-file-reference-local`，用 `node:fs` 遍历**本机**树。`installRemoteFileReferences`（`remote/file-references.ts`）替换的是 `remoteList` 而不是 `list`：Gateway 先解析并调用原型上的 `remoteList`，基类实现之后才转 `this.list`，只补 `list` 到不了线上入口。

- 无会话 id、本地会话和草稿镜像（`mirrorFor(localSessionId)` 缺省或 `remoteSessionId === ''`）交回原 `remoteList`：草稿还没有远端会话可承载 provider，保留本机候选而不是造 Agent 或给假空表。
- 已物化镜像要求 host 广告 `file.references`，否则抛 `LocalError` `agent/unavailable`、`ui.error.agentOutdated`；随后经 `hosts.agentFor(hostId).fileReferences({ sessionId: remoteSessionId, query }, signal)` 调远端 `POST /file-references`。
- 远端 `listFileReferences`（`remote-agent/src/file-references.ts`）用 `ctx.get('fileReferences').list(agent, query, signal)`，`agent` 来自 `resolveReferenceAgent`（优先 `sessionController.resolveAgent`，与 rc5 原生打开会话相同地 resume 冷会话；回退 `ctx.agents.get`）：缺 provider 抛 `request/invalid`（固定句子 `this host composes no file-reference provider`，本地按该句子映射为 `agent/unavailable` 并提示重装）；未知会话答 `{ candidates: [] }`，冷会话经 `resolveAgent` resume 后返回候选，与远端 Web UI 一致；provider 返回的行只保留非空字符串 `path` 且 `kind` 为 `file` 或 `directory`，顺序不变。远端查询失败时本地告警并抛 `LocalError` `agent/error`（`ui.error.directoryUnreadable`），不退回本地列表；项目为空时如实返回空清单。
- 本地把 `answer.candidates` 原样返回：不改路径拼写、不重排、不重筛、不截断；对每个候选调 `mirrors.noteMintedRemotePath(candidate.path, hostId)` 记下来源，供提示转发判定所有权。`file.references` 能力由 agent 的路由表声明，不在每次查询前探测 profile 是否装了 provider。

**`@` 提及在提示一侧按所有权与来源改写。** `MirrorService#resolveTextReferences`（`mirror/service.ts`）对每个 `@` 路径先问 `#isRemoteReference`：`#isRemoteMenuPath` 先看 `mintedHostForPath`（本进程远端菜单铸出的路径，哪怕落在所有镜像根之外），再看 `remoteContextForRemotePath(path, hostId)` 是否认领，再看会话自己的远端根（经 `remoteFileContext(anchor)`）；这些远端所有的引用作为文本原样发给远端。其余交给 `classifyDirectory`：`kind: 'remote'` 且 `!localPossible`（Windows 上的 `/…`）也算远端文本；`localPossible` 的 `/…`（POSIX 客户端上既可能是本机文件也可能是远端路径）若不在上述所有权里，按本机文件读取为字节并随提示转发，按 `sha256` 去重，文本中的 `@token` 换成 `[name]`；不可读的本机路径抛 `request/invalid`，目录抛 `request/invalid` 拒绝转发，host 缺 `session.file-attachment` 时抛 `outdatedAgent('file attachment', …)`。`C:\…`、`\\…` 在两种客户端上都算本机可写出的绝对路径，只有被会话远端工作区认领或是远端菜单来源时才作为文本。完整规则在 [session-adapters.md §6](session-adapters.md#6--的所有权规则)。

草稿镜像的 `@` 菜单仍是本机的：`remoteList` 对草稿交回原方法，`#resolveTextReferences` 对草稿不物化。旁边的 `/` 菜单能回答草稿是因为命令登记表只需要作用域（[session-adapters.md §9](session-adapters.md#9-斜杠菜单与命令执行)）；文件引用 provider 解引用真实 Agent 的工作目录，所以按远端会话 id 寻址。

## 2. 原生文件面板为什么一层拦截就够

Host 自带右栏文件面板（`@deepseek-ai/dsh-client-ui-sidebar-files` 的 **Workspace files** 页面）通过 `remote.workspaceFiles.list(sessionId, path)` 读树，以 `read` / `stat` / `readBytes` 预览，以 `search` 搜索，以 `changes` 跟随外部改动，不直接碰 `node:fs`。镜像会话的 cwd 是空锚点，§1 的适配器让这些调用去远端。面板只读：不提供上传、编辑、重命名或删除，往锚点写入会为远端拥有的字节造第二个权威。

这个机制只要 Host 一层，因为 **Typert Gateway 每次调用解析一次 Remote 方法**：

```ts
// prepareInvocation
const method = Reflect.get(callReceiver, implementation)
if (typeof method !== 'function') throw new TypertGatewayError('gateway/method-unavailable', …)
// invokePrepared
return await Reflect.apply(prepared.method, prepared.receiver, prepared.args)
```

`callReceiver` 是服务实例，适配器把实现装成实例的**自有属性**，覆盖原型方法，不论调用方是浏览器生成的 Remote 方法、原生侧栏树还是文档预览。浏览器侧代理看不到这次解析，只会多出第二个拦截点，而且会拿到错误的数据形状：转发线上 JSON 会把 base64 **字符串**交给 `readBytes` 调用方，而 `WorkspaceFileBytes.data` 按契约是 `Uint8Array`；适配器把 base64 解码为 `Buffer` 并留在生成路径上，由 Typert 编解码器编码。`packages/local-plugin/src/client/` 没有 `remote-files.ts`；`host/files/*` 路由是插件自己的 `/api/dsh-waypoint` 表面（设置页的目录浏览器与预览，`host-api/handler.ts`），不是 `workspaceFiles` 代理。

因此：

- **只有一层要维护。** 六个方法都在 `installRemoteWorkspaceFiles` 一次替换；加能力是改适配器，不是再铺穿过浏览器的管道。
- **契约漂移被报告。** `packages/local-plugin/src/remote/patch-contract.ts` 用 `REQUIRED_WORKSPACE_FILE_METHODS` 与 `WORKSPACE_FILE_METHOD_SIGNATURES` 检查活实例。`installSurfaceExecutor`（`remote/surface-executor.ts`）按 Surface Manifest 的 `host/workspace-files` 行先核方法名和参数个数/是否返回 Promise，失败时不安装并在设置页状态里把 `fileRouting` 置为 `'bypassed'`、记 warning；`installReplacements` 自己再做一次同样的检查，不符时返回空 restorer。`search` 是 rc5 `WorkspaceFiles` 的必选方法，缺失同样归入 `bypassed`。
- **替换可逆。** `replaceMethods` / `installReplacements`（`remote/install.ts`）在赋值前记录原属性描述符，恢复时只在当前槽仍是自己装进去的值时才恢复描述符或删除自有属性；后来的安装器或重载不会被撤销。

## 3. 审查数据：Forge 面板、worktree 与变更卡片

两个原生界面展示“改了什么”，数据通路不同：

| 界面 | 宿主组件 | 它回答什么问题 | 镜像会话由谁回答 |
|---|---|---|---|
| Forge 页签里的 **Local changes** 与工作树流程 | `@deepseek-ai/dsh-experimental-client-ui-forge` 的原生 `forgePanel` | 这个分支相对 fork 点差在哪、工作树怎样创建/恢复/清理 | 所属主机的原生 `forgePanel`，整面板委托 |
| 一轮对话上的 **Changed files** 卡片 | `dsh-client-ui-deliverables` over `dsh-workspace-changes` | **这一轮**改了什么 | `remote/workspace-changes.ts` 的摘要预取缓存 + 远端 `changesDiff` |

原生 Forge 面板还通过 `ctx.subprocess`（Git）、`ctx.fs`（文件内容）和 `ctx.sandbox` 读检出；这些适配器仍为镜像工作区上的 Git 查询与其它经由这些服务的原生/第三方表面服务，但它们不再是镜像 Forge 面板的执行路径：

- `packages/local-plugin/src/remote/subprocess.ts` 把 `cwd` 属于镜像工作区的 `spawn` spec 路由到 agent 的 Git 桥 `gitExec`。它不是通用远端 exec：只有可执行文件名是 `git` / `git.exe` 才转发，非 Git 程序在本地以 `request/invalid` 拒绝（`details: { cwd, program }`）。`cwd` 用 `classifyDirectory` 认锚点，否则按 `attributeRemotePath` 的 `claims` → `session` → `provenance` 规则（`sessionId` 取 `mirrors.lastResolvedSession()`）定主机；两主机争用抛 `request/invalid`，无人能归属的镜像路径报告后由本机执行。环境只转发 `GIT_*` 与 `LC_ALL`，经 `git.exec` 发给 agent；agent 的 `runGit`（`remote-agent/src/git.ts`）再按子命令白名单（含 `write-tree`、`worktree`、`add`、`restore`、`reset` 等）和参数拒绝 `--ext-diff` / `--textconv` / `--output`，转发 `--no-optional-locks`、`--literal-pathspecs`、`-c`、`--work-tree`、`--git-dir` 等全局选项，清除继承的 Git 选择器环境，在宿主环境上叠加 `GIT_*` 覆盖（过滤客户端 `HOME`/`PATH` 等本机路径变量）并加防交互/防锁前缀。它不是权限边界：远端 agent 本身有终端，仓库配置也可能在普通 Git 查询里执行外部程序。
- `packages/local-plugin/src/remote/fs.ts` 为自己铸造的 `wp-remote:` 目标（host id + 远端路径）提供 `resolve`、`processPath`、`stat`、`lstat`、`readText`、`readBytes`、`readByteRange`、`listDir`；写操作不替换。远端 `processPath` 返回远端路径，供 Forge 对 Git 输出的 `--show-toplevel` / git dir 规范化。读失败映射成 `FsError`：`workspace-file/not-found` → `FS_NOT_FOUND`，`workspace-file/not-regular-file` → `FS_NOT_REGULAR_FILE`，缺 `type` 的 stat 报 `FS_IO_ERROR`；聚合上限 `MAX_ASSEMBLED_BYTES` 为 50 MiB，超限 `FS_TOO_LARGE`。
- `packages/local-plugin/src/remote/sandbox.ts` 的 `installRemoteConfine` 对属于镜像工作区的 `policy.workspaceRoot` 原样返回 argv，并以 `enforcement: 'partial'` 说明本机包装器没有在远端执行，也不声称远端检出被本机策略验证过。本地包装器（Windows job object、macOS `sandbox-exec`、bubblewrap 等）在远端不存在，发过去只会启动失败。仅 Git 走这条路径，远端子命令白名单不变。

### Forge 面板由远端原生控制器回答

**镜像会话的 Forge 面板与工作树整体委托给所属主机的原生 `forgePanel`，本地不运行 Forge 的 `WorktreeCreations` 状态机。**

- `packages/local-plugin/src/remote/forge-controller.ts` 的 `installRemoteForgeController` 由 `surface-executor.ts` 按 `surface-manifest.ts` 的 `host/forge-controller` 行安装，替换 `FORGE_PANEL_METHODS`（`packages/protocol/src/forge.ts`）列出的 Session 作用域原生方法（`PATCHED_FORGE_METHODS`）。非镜像会话以 `Reflect.apply` 交回原方法，保留每次调用的 `this` 与完整参数；镜像会话由 `RemoteForgePanels`（`packages/local-plugin/src/remote/forge.ts`）的 `call` / `watch` 处理，表中只有 `follow` 与 `changesLens` 是流。全局或 URL 寻址的原生方法不在表里，仍走本地原生实现。原生控制器在某个组合里缺表内方法时也照样安装转发：镜像调用仍交给远端 Host，本地调用按原装缺失方法一样抛 `TypeError`。
- 本地 `RemoteForgePanels` 只做路由，不计算检出、worktree 或 editable 状态，也不缓存面板帧：一次调用是携带远端 `sessionId` 的 `callForgePanel` / `watchForgePanel` 请求。agent 的 `NativeForgeBridge`（`packages/remote-agent/src/forge.ts`）用 `typertGateway.invoke` / `stream` 以 `connection.browserPeer` 为 owner peer 调远端原生 `forgePanel`（`namespace: 'forgePanel'`，`sessionId` 写在生成 wire 字段里）。能力 `forge.panel` 只在 `typertGateway`、`forgePanel` 与 `connection.browserPeer` 三者都存在时由 `available()` 广告；服务每次调用重新解析，热移除后不会通过过期引用调用。
- 原生拒绝（`ok: false` 或流在首帧前被拒）保留 `code`、`message`、`details`，本地重建为带 `isDSHRemoteError` 标记的 `Error` 交回浏览器分支；流已经开始输出后的失败只结束迭代，不再合成错误帧，由原生客户端按自己的规则重开。waypoint 自己的故障才使用 `waypoint/forge-unavailable`（`ForgeUnavailableError`），`details.reason` 为 `not-connected`、`capability-missing`、`ensure-not-ready`、`transport-failed`、`materialize-failed` 之一；调用方取消保持 `gateway/cancelled`，其它非 `internal` 的 `RemoteProtocolError` 保留自己的码。
- 是否 owns 一次调用由 `RemoteForgePanels.owns(localSessionId, method)` 决定：活跃镜像拥有其全部表内方法。rc.1 移除了 `worktreeCleanup` 等 worktree 生命周期方法与归档回执映射，不再有活动镜像缺失时按回执继续转发的特例；远端 DSH 自己在归档时执行原生 `WorktreeReclamation`，见 [sessions.md](sessions.md) 的归档清理一节。
- 可用性门在发出任何调用前检查 `hosts.forgeAvailability(hostId)`：`autoProvision` 下以连接期 `ManagedBundleEnableCoordinator`（`remote/bundle-enable.ts`，`RemoteHostsService` 的 `#forgeCycles`）的 ensure 结果为准；未托管时只要求健康文档广告 `forge.panel`。`not-connected`、`capability-missing`、`ensure-not-ready` 都在复制或转发前以 `waypoint/forge-unavailable` 拒绝；套件启用、一次有界重启与 `/bundles/ensure` 协议见 [protocol.md](protocol.md)、[operations.md](../usage/operations.md#8-镜像的原生规则) 与 [connection.md](connection.md)。
- **草稿的首次 Forge 调用只触发一次共享物化。** `RemoteMirrorService.remoteSessionForForgePanel`（`mirror/service.ts`）对没有远端 id 的镜像草稿调用同一个 `materializeBlank` 单飞，与首条提示和其它并发调用共用一次远端 `POST /sessions`；完成后重新读映射，不缓存旧 id，本地 id 不变，也不写本地 `plugin:client-ui-forge` / `plugin:worktree` 记录。只有当前连接能提供 Forge 时才会物化。带原生 Forge UI 的客户端打开草稿页即会订阅 `forgePanel.follow`，因此**打开这样的草稿页就可能物化一个空远端 Session**（之后在远端侧栏可见）；不带 Forge UI 的客户端打开草稿不创建远端会话。细节见 [sessions.md](sessions.md)。
- **本地 `ctx.worktrees` 的拒绝只是安全网。** `packages/local-plugin/src/remote/worktree.ts` 的 `installMirroredWorktreeRefusal` 替换本地 `worktrees` 上存在的方法（清单以该文件的 `WORKTREE_METHODS` 为准，覆盖 rc.5 的生命周期方法与 rc.1 的 Session 寻址生命周期方法；`cleanupOf` 以 sessionId 字符串寻址）：若某个原生或第三方调用误把镜像会话交给本地工作树服务，它在碰本地目录前抛 `LocalError` `mirror/unsupported`（`ui.error.mirrorUnsupported`），不写半截状态。rc.1 的镜像 worktree 生命周期调用在 Gateway 层由 `surface-manifest.ts` 的 `worktreeUi` 方法表（`WORKTREE_UI_METHODS`，每个方法显式 `forward`）交给 `remote/worktree-ui-controller.ts` 与 `RemoteWorktreeUiPanels`，经远端 agent 的 `NativeWorktreeUiBridge` 转发给远端原生 `worktreeUi`；不会走到本地 `worktrees` 服务，这条安全网是兜底，不是功能开关。用法见 `docs/internals/protocol.md` 的镜像 worktree UI 小节；真实主机 UI 覆盖仍是 [open-items.md](../contributing/open-items.md#镜像会话的原生-forge-面板与远端-worktree) 的待验证项。

**路径归属同时认锚点和远端命名空间。** Git 首次检查后，面板的 runner `cwd` 与变更文件都是远端绝对路径：`remote/subprocess.ts` 用 `classifyDirectory` 认锚点、再以 `attributeRemotePath`（`mirror/path-owner.ts`）的 `claims` / `session` / `provenance` 分层找主机；`remote/fs.ts` 与 `remote/sandbox.ts` 用同一套根路径测试与 `ownsMirroredRemotePath`。`remote/sandbox-policy.ts` 记录 `sandboxPolicy.resolve` 看到的镜像锚点，作为 `lastResolvedSession` 的证据。一个路径永远不反向决定主机：远端路径要么被恰好一个真实工作区认领，要么由已知会话或本进程的来源记录归属；真正争用才拒绝。规则细节在 [architecture.md](architecture.md#4-被架构决定的边界)。

### 变更卡片通过 `ctx.workspaceChanges` 读

`workspaceChanges.summary(sessionId, seq)` 是**同步**的，`seq` 是宣告它的 `workspace/changes` 事件的**本地**序号；记录本身只在远端进程。`installRemoteWorkspaceChanges`（`remote/workspace-changes.ts`）替换 `summary` 与 `diff`：

1. 宣告到达时，镜像按远端事件解析**远端**坐标（主机、远端会话、轮次），在投影事件**之前** `await prefetchChangesSummary`；实时跟随路径 `#followStream`、快照重放路径都先取摘要，种子挂载后还对 `built.seededChanges` 逐轮次预取（`runBounded` 限并发）。这样客户端一见到事件，同步 `summary()` 已有答案。
2. 投影随后把 `localSeq → turn` 写入 `changesTurns`；失败或超时的宣告不投影，事件记录为 skipped 并留占位，不会渲染一张永不填充的空卡。
3. 适配器从共享的 `RemoteChangesCache`（`MAX_CACHED_SUMMARIES = 256`，按 `(sessionId, turn)` 键控）同步回答 `summary`，用一次 `changesDiff` 往返回答 `diff`（保留调用方 `signal`，取消抛回）。

`prefetchChangesSummary` 单次预取上限 `PREFETCH_TIMEOUT_MS = 5_000` ms（`remote/workspace-changes.ts`），超时 abort 远端请求；缓存已有同一轮则不再请求；host 缺 `workspace.changes` 时抛 `outdatedAgent`，失败也向上传播由到达路径记为跳过。`summary` / `diff` 缺少该能力时同样抛 `outdatedAgent`；`changesEvent` 找不到运行时或轮次时交回原实现；缓存未命中或会话已释放返回 `undefined`，即原生的“这个 Host 不提供这份 summary”。`diff` 的 `cwd` 使用远端工作目录，卡片打开文件时由远端路径适配器解析。

### 跨重启行为与原生一致

`dsh-workspace-changes` 把 summary 存在提供进程的内存里（recorder 的 `records` 与按 id 的索引）。因此：

| 情形 | 本地会话 | 镜像会话 |
|---|---|---|
| 当前进程里的轮次 | ✅ | ✅ |
| 本地 Host 重启后的历史轮次 | ❌ | ❌ |
| 远端 DSH 重启后的历史轮次 | — | ❌ |
| **远端 DSH 仍在运行时本地 Host 重启** | — | ✅（新镜像重新 seed 后按远端摘要预取） |

summary 不持久化：`diff` 依赖 recorder 的快照目录，远端重启后它不可恢复，只持久化 summary 会留下“文件清单在、每次比较为空”的不一致。

### 替换一个被提供的服务：什么可以、什么不可以

`workspaceChanges` 等设备服务用 `ctx.provide` 注册，Cordis 守的是**注册槽**而不是对象：`reflect.set` 拒绝由非提供者 fiber 设置属性，`reflect.provide` 拒绝重复注册；但 `ctx.get` 对没有 tracker 的普通对象直接返回被提供的值本身，所以对对象自有属性的赋值对所有消费者可见。`remote/install.ts` 的 `replaceMethods` 因此读 `Symbol.for('cordis.original')` 后的原始服务对象，保存描述符再赋值，恢复时只撤销自己安装的值并记录适配器认领；`installReplacements` 先核对整套方法名和形状，不符时整体不安装（`installSurfaceExecutor` 的 `spec.routing` 在失败与卸载时把路由状态记成 `bypassed`）。

两个后果：

- 重新挂载的 provider 产生新对象，打在旧对象上的补丁不会跟过去；`workspaceChanges.summary()` 从镜像自己持有的缓存回答，不依赖补丁是唯一路径。
- `packages/local-plugin/test/node/cordis-service-contract.test.ts` 钉住 `ctx.get` 返回同一对象、`ctx.set` 与重复 `ctx.provide` 被拒绝，以及依赖它的插件能到达补丁过的方法；Cordis 若中断这个契约，该测试先失败。

## 4. 终端

终端沿用文件的实例补丁机制：原生 `terminal-controller` 提供 `terminalController` 服务，`installRemoteTerminalController`（`packages/local-plugin/src/remote/terminal-controller.ts`）替换 `PATCHED_TERMINAL_METHODS` 列出的方法：`environment`、`shells`、`list`、`create`、`openForAgent`、`readScreen`、`inspectActivity`、`watch`、`retain`、`attach`、`rename`、`handBack`、`close`。非镜像调用用 `Reflect.apply` 交回捕获的原方法并保留调用时 `this`（Gateway 的每次调用视图带着 `ctx.invocation`，stock `attach` 要读它的 `uplink`）；镜像调用交给 `RemoteTerminals`（`packages/local-plugin/src/remote/terminal.ts`）。Host 的 Typert Gateway 每次调用解析一次，因此这层替换同时到达浏览器、Agent 与工具。

**镜像终端由远端 DSH 原生的 `terminalController` 提供。** PTY、headless xterm 屏幕、输出缓冲、配额、`retain` 窗口保持、空闲回收与 `ack` / refusal 都在远端进程里产生；帧以原生形状 `snapshot.screen`、`output`、`state`、`ack`（可带 `read-only` / `not-running` refusal）到达。waypoint agent 的 `NativeTerminalBridge`（`packages/remote-agent/src/terminal.ts`）只代理：

- Remote 导出的方法与流经进程内 `typertGateway.invoke` / `stream` 调 `namespace: 'terminal'`，`connection.browserPeer` 作为 owner peer；`watch`、`retain`、`attach` 是流，`list`、`shells`、`environment`、`create`、`rename`、`close` 是普通调用。
- `readScreen`、`inspectActivity`、`handBack` 不是 `@Remote` 导出方法：先用远端 `resolveAgent(remoteSessionId)` 解析 live Agent，再直接调 `terminalController` 上的公开方法（经 Gateway 会得到 `gateway/invocation-unavailable`）。
- 能力名是 **`terminal.native`**，仅当 `typertGateway`、`connection.browserPeer`、`terminalController` 三者都存在时由 `NativeTerminalBridge.available()` 广告。本地 `RemoteHostsService.supportsAgent` 在 `allowRemoteTerminal` 关闭时对 `terminal.native` 返回 `false`。agent 不保存终端历史、输出缓冲或 PTY。
- 保留、输入限额、列宽/scrollback、空闲回收由远端 DSH 的终端配置（如 `unattendedTimeoutMs`、`maxTerminals`、`maxAgentTerminals`）决定；插件不增加终端专用配置键。
- 原生错误经 `mapNativeError` 翻译：保留 `terminal/unavailable`、`session/not-found`、`session/not-live`、`terminal/limit-reached` 的码与 `details`，其它变成 `terminal/error`；本地 `translateError` 再把 `terminal/unavailable`、`terminal/limit-reached`（保留数值 `details.limit`）包成本地 `LocalError`（`retryable: false`），其它原样传递。

### 4.1 会话映射与 attachment

本地 `RemoteTerminals` 只做路由，不保存终端登记表。每个操作先由 `mirrors.mirrorFor(localSessionId)` 得到 `{ hostId, remoteSessionId }`；草稿镜像（`remoteSessionId === ''`）对需要远端终端的操作以 `terminal/unavailable` 拒绝，不退回本地终端；`environment` 对草稿走本地合成。安全开关 `allowRemoteTerminal` 关闭时：`list` / `shells` / `watch` / `retain` 返回空结果，写操作与 `create` / `attach` / `input` / `readScreen` / `inspectActivity` / `handBack` 以 `LocalError` `terminal/disabled`（`ui.error.remoteTerminalDisabled`）拒绝。远端原生名单是唯一事实源。

远端 terminal id 是 Session 作用域内的；协议路由都带远端 `sessionId`，attach 与 input 还带本地生成的 `attachment` id。浏览器每次 attach 对应一个原生 attachment：本地控制器 patch 用 `randomUUID()` 生成本地 attachment id，启动输入泵读 Gateway 的 `invocation.uplink()` 命令流，并把命令的 `sequence` / `typed` 等字段原样发给远端 `terminalInput`；远端 `NativeTerminalBridge.attach` 为这个 attachment 建一个只属于它的有序 `TerminalInputQueue`，作为原生 `terminal/attach` 的 `uplink`。原生的 `ack` / refusal 帧从同一条 attachment 的 SSE 流回到浏览器，释放 DSH 客户端的输入预算。snapshot 的 `inputWindow` 是本地 Gateway 的 `invocation.uplinkWindow` 经 attach 查询参数传过去的值；未提供时 bridge 用 `DEFAULT_UPLINK_WINDOW = { maxBytes: 256 * 1024, frameOverheadBytes: 64 }`。

输入泵首条命令立即发送；该 POST 在飞期间读到的后续命令按序累积，POST 返回后作为下一批发送：每批最多 `MAX_INPUT_BATCH_COMMANDS = 64` 条、编码后 `MAX_INPUT_BATCH_BYTES = 192 KiB`（单条命令本身超过也直接报错），远端队列上限 `MAX_ATTACHMENT_QUEUE_COMMANDS = 256` 条与 `MAX_ATTACHMENT_QUEUE_BYTES = 1 MiB`，超限以 `terminal/error`（HTTP 429）拒绝；attachment 不存在、会话或终端不匹配、队列已关闭答 `terminal/unavailable`；同一 `attachmentId` 重复 attach 被拒为 `request/invalid`。输入 HTTP 2xx 只表示已入队，原生接受与否由同一 attachment 流上的 `ack` 告知。任何 input POST 失败都会 abort 整条 attachment 并结束帧流，**不重试、不重放未确认命令**：浏览器重连时新建 attachment（新 UUID），命令序列从 1 重新开始。

单写者由原生控制器决定：第二个 attachment 成为 controller 后，旧流收到 `writable: false` 的 `state`，旧流继续发送的命令得到带 `read-only` refusal 的 `ack`，旧流输出仍照常到达。原生保留 `retain` 窗口的流式帧原样转发；流中止或浏览器取消时本地代理的 `AbortController` 与远端流都被取消。

### 4.2 本地 Host 剩下的职责

- **`environment` 保持同步。** stock 签名是同步返回，而原生 controller 在隧道另一端。`RemoteTerminals.environment` 返回每会话缓存的原生 `TerminalEnvironment`；无缓存时本地合成：cwd 优先取会话投影 `workingDirectory.get` 中不是锚点的值，否则已缓存环境的 cwd，再否则取 `remoteFileContext(header.cwd)` 的 `remoteRoot`（或 `/`）；limits 取每 host 已缓存的原生值（`#knownLimits`），未观察过时用协议常量 `NATIVE_TERMINAL_DEFAULT_LIMITS`（`maxInputBytes` 64 KiB、`maxBufferedBytes` 2 MiB、`maxCols` 500、`maxRows` 200、`scrollback` 1000）。每次调用后台触发一次 `terminalEnvironment`（`GET /terminals/environment`）刷新该会话缓存与 host limits，同一会话已有刷新在飞时不重复发起，失败只记 debug。创建终端本身由原生控制器按远端 Session 当前目录完成，不依赖这份缓存。
- **`openForAgent`：远端 Agent 用远端原生路径，本地 Host 拒绝镜像误路由。** 镜像会话的 Agent 终端由远端 `dsh-terminal-panel` 的 `terminal_open` 调远端 `terminalController.openForAgent()` 创建（需要远端 DSH 组合了 terminal-panel），不经过本地适配器；这些终端出现在原生 roster 中，本地界面可以列出、attach、读屏并通过 `handBack` 交回给 Agent。到达本地 `openForAgent` 的镜像调用直接以被拒绝的 Promise 返回 `Error`（`code: 'terminal/unavailable'`、`details: { reason: 'remote-agent-terminal-unavailable' }`）；原生 `AgentTerminal` 的沙箱、同步读屏与输入控制移交属于持有 PTY 的远端进程，本地不变成第二个执行环境。
- **安全开关与卸载分开。** `allowRemoteTerminal` 关闭时（`dsh-waypoint/security-changed` 或 `start()` 发现策略已关）调用 `RemoteTerminals.closeOwned()`：abort 本地全部活跃代理流，对记录的每个本插件创建的原生终端调所属 host 的 `closeTerminal`，随后 flush 持久化队列。归属集合持久化在 `stateDir/owned-terminals.json`（`OwnedTerminalStore`，`remote/owned-terminals.ts`；键为 hostId、remoteSessionId、terminalId，写入串行且原子，缺失或损坏的文件按空集并告警），跨本地 Host 重启仍能清理；`create` 记入、用户正常 `close` 移除。远端已不存在的条目（`terminal/unavailable`）会被移除；host 暂时不可达等其它失败保留记录以便后续重试。远端 DSH 自己开的终端（包括其 Agent 终端）不属于本插件，不受影响。插件卸载时 `dispose()` 只 abort 本地代理流、清 environment/limits/refreshing 缓存并 flush 持久化队列，不关闭任何远端原生终端；agent 的 `NativeTerminalBridge.dispose()` 只关闭并 abort 它代理的 attachment 流与队列，原生终端保留。
- **能力检查只要求 `terminal.native`。** 缺失时 `RemoteTerminals.#client` 抛 `LocalError` `agent/unavailable`（`ui.error.remoteTerminalUnavailable`），文案说明远端没有原生终端服务，不回退本地或别的路由。

### 4.3 验证与兼容

另有进程内探针在隔离的真实 DSH 0.3.0-rc.5 Web Host 上验证原生终端桥的 20 项行为：`connection.browserPeer.principal.kind === 'owner'`；`gateway.invoke` 创建终端、读 environment、shells、rename、close；`gateway.stream` 的 attach 收到真实序列化 snapshot、写入后收到 `ack`、resize 生效；第二个 attach 使旧流 `writable: false`，旧流写入得到 `read-only` refusal 且不触达 PTY；`readScreen` 直调成功；`retain` / `watch` 可用。单测与真机验收见 §5；该进程内探针不等于真实主机的全部原生 UI 验证。

**协议版本为 `PROTOCOL_VERSION = 2`，两端只接受修订版 2**（`MIN_SUPPORTED_PROTOCOL_VERSION` / `MAX_SUPPORTED_PROTOCOL_VERSION`）；版本不一致在握手阶段返回 `protocol/version-mismatch`。终端能力由 `terminal.native` 标明远端同时组合了原生网关、owner peer 与 `terminalController`；Linux 上的真实 PTY provider 由同一原生 controller 契约承载，由真机验收覆盖（§5）。


### `/api/file` 的远端媒体读取

rc5 的 `SessionMediaReferences` 用 `attachments.imageLimits.maxImageBytes`（默认 50 MiB）作为 `/api/file` 的字节上限，并只接受绝对路径（含 `v` 版本的 302 重定向）。本地 Host 的 [filesystem 适配器](../../packages/local-plugin/src/remote/fs.ts) 对该调用按自己的宿主归属规则解析：落在某个已镜像远端 workspace 根下的绝对路径由远端 `fileStat` / `readBytes` 取回，单次聚合上限 `MAX_ASSEMBLED_BYTES` 同样是 50 MiB；落在所有镜像根之外、且不属于本地锚点的远端绝对路径仍委托给本地 `ctx.fs`，结果与本地文件系统一致（不存在即 404），不会被误当成远端文件，也不会跨主机猜测。要在镜像会话里显示远端工作区之外的媒体，先把该目录注册为镜像 workspace。

**已核实的事实**（`reports/rc5-verify.md`、`test-results/rc5-evidence/evidence.json`）：在一次性 rc5 Host 上，镜像 workspace 内的 18 B 文本返回 200 与完整字节，33 MiB 文件一次返回 200 与 34 603 008 字节，51 MiB 文件在 `file exceeds byte limit` 处返回 413；工作区外的远端绝对路径返回 404，符合本地回退语义。`/api/file` 的 `Content-Type`、版本重定向与缓存头由 rc5 原生路由决定，插件不复制。

## 5. 这一层怎么被验证

适配器单测证明“形状与路由对”，真主机场景证明“远端那台机器真的答得出这些字节”。各表面的覆盖如下：

| 表面 | 单测/替身层 | 真主机层与缺口 |
|---|---|---|
| 文件树、预览、搜索、watch | `test/node/remote-workspace-files-rc5.test.ts`（会话路由、页面语义、`workspace-file/*` 码、Office 拒绝）、`test/node/remote-workspace-bytes.test.ts`（分页聚合与 `baseFile`）、`test/node/remote-file-watch.test.ts`（重试、永久失败、ready）、`test/node/remote-fs.test.ts`（`ctx.fs` 读适配） | `files-panel-remote`：`remote.write` 在远端写带唯一标记的文件，在右侧边栏 **Workspace files** 列出并打开读回正文。`/api/file` 的远端媒体读取与 50 MiB 边界尚未在真实 Host 请求级验证（[open-items.md](../contributing/open-items.md#验收覆盖的缺口)） |
| `@` 菜单与提及 | `test/node/remote-file-references.test.ts`、`test/node/mirror-remote-reference.test.ts`、`test/client/` 中引用测试；`packages/remote-agent/test/file-references.test.ts`、`packages/remote-agent/test/session-references.test.ts`（远端路由、过滤与冷会话 resume） | **没有验收场景**：候选来自远端 fixture 目录、冷会话经 `resolveAgent` resume 后返回候选、未知会话返回空候选，以及 POSIX 客户端远端路径所有权只由单测证明，还没有真主机场景敲 `@` 并对照远端树（见 [open-items.md](../contributing/open-items.md#验收覆盖的缺口)） |
| Git 与变更卡片 | `test/node/remote-subprocess.test.ts`、`remote-fs.test.ts`、`remote-workspace-changes.test.ts`、`workspace-changes` 预取与超时用例、`remote-routing-integration.test.ts` | **没有真实主机验收证据**：变更卡片时序、远端 Git 读取和路径归属只在服务与替身层验证，见 [open-items.md](../contributing/open-items.md#验收覆盖的缺口) |
| Forge 面板与 worktree UI | `test/node/forge-controller.test.ts`、`forge.test.ts`、`remote-worktree.test.ts`（本地安全网）、`worktree-ui-controller.test.ts`、`worktree-ui-adapter.test.ts`、`mirror-forge-drafts.test.ts`（草稿单飞）、`namespace-policy.test.ts`；`packages/protocol/test/forge-panel.test.ts`、`packages/remote-agent/test/forge.test.ts`、`worktree.test.ts`（替身原生网关与 manager） | **没有真实主机证据、验收矩阵未跑**：单测只证明表内方法映射、原生失败保真、草稿单飞、草稿控制动作拒绝、归档回执路由与协调器分类；真实 0.4.0-rc.1 主机的 owner-peer 授权、原生 `follow` 首帧、`worktreeUi` 生命周期行为、`restart-required` 实况仍需真机场景（[open-items.md](../contributing/open-items.md#镜像会话的原生-forge-面板与远端-worktree)） |
| 终端 | `test/node/remote-terminal-controller.test.ts`（路由、本地 `openForAgent` 拒绝、批处理、输入失败不重放）、`remote-agent-adapters.test.ts`、`owned-terminals.test.ts`；`packages/remote-agent/test/terminal.test.ts`、`terminal-capability.test.ts` | `terminal-remote`（提示符停在远端路径）、`terminal-input`（`ui.keyboard` 逐字键入 `pwd` 与 `echo WP-$((6*7))` 并读到 `WP-42`）、`terminal-reconnect`（重载页面后由原生 snapshot 恢复屏幕）；另有进程内探针验证原生 ack、单写者与序列化快照（§4.3）。真实主机的 Agent 终端 `openForAgent`/`handBack` 与归档/多终端配额仍以原生控制器的行为为准 |

终端的提示符在远端只证明 PTY 在远端；按键到达 PTY 还要证明输入路径通。xterm 只转发真实按键事件，`fill` 写进缓冲区而 shell 收不到，因此 `terminal-input` 用 `ui.keyboard` 逐字键入。

相关页：[workspaces.md](workspaces.md)（空锚点）、[session-adapters.md](session-adapters.md)（`@` 所有权规则的唯一权威、命名空间分类）、[protocol.md](protocol.md)（`/file-references`、`/terminals/*`、`/forge-panel/*` 与错误表）、[open-items.md](../contributing/open-items.md#验收覆盖的缺口)（没有真实主机证据的行为）。
