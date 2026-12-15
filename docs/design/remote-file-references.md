# `@` 文件引用菜单必须列出远端工程

这页记录的是**取舍**：镜像会话的 `@` 菜单为什么必须由远端作答、为什么新增一条路由而不是复用 `files/search`，以及两处看起来一致、含义却相反的 `@` 拼写靠什么区分。机制在 [files-and-terminals.md](../internals/files-and-terminals.md)，线上形状在 [protocol.md](../internals/protocol.md#6-路由) 的路由表里（`POST /file-references`），为什么一个菜单需要远端在 [protocol.md §16](../internals/protocol.md#文件引用为什么一个菜单需要远端以及--的一条规则)。

## 1. 问题在哪

镜像会话里的 `@` 要列出**远端**工程，而不是本机磁盘。有两道互相独立的门，任何一道没开都失败。

**第一道：provider 在本机的目录里检索。** 组合进来的 provider 是 `dsh-file-reference-local`，它的 `list` 先 `ctx.workingDirectory.ensure(agent)` 拿到 cwd，再用 `WorkspaceFileSearch` 直接走 `node:fs` 遍历。`WorkspaceFileSearch` **不经过 `ctx.fs`**，所以没有可拦截的点：即便 cwd 已经修成远端绝对路径（那是 `workingDirectory` 适配器的事），遍历读的仍然是本地那块磁盘。

**第二道：菜单由浏览器所连的那台主机作答。** 客户端经本地主机拥有的 Remote 命名空间访问 provider；`agent` 由线上 `sessionId` 经注册表查找解析，拿到的是**镜像门面** `RemoteMirrorAgent`，而它的 `session.header.cwd` 是空的本地锚点。

## 2. 决策：把查询转发给拥有该会话的主机

适配器替换活的 `sessionFileReferences` 实例上的 `list`——与 `src/remote/` 里其他适配器相同的自有属性插桩方式，理由也一样：Typert 网关按调用解析 Remote 方法，所以主机侧替换才是浏览器观察到的。

远端**不**重新实现检索。它用自己活的 Agent 调用组合进来的 provider，与远端 Web UI 的做法一致——于是排序、`.gitignore` 处理、条目预算与超时上限都保持远端的。

| 被否决的方案 | 为什么不行 |
|---|---|
| A. 用新的 `ctx.fs` 适配器让本地 provider 去检索远端路径 | `WorkspaceFileSearch` 直接用 `node:fs`，没有可拦截的点。要改它就得 fork 一个 profile 未必挂载的包 |
| B. 同步时把远端目录树拷到本地 | 与仓库体量成正比、立刻过期，并且给远端拥有的字节造出第二个权威 |
| C. 从远端日志里的文件引用作答 | 日志列出的是被**碰过**的东西，不是存在的东西。菜单存在的意义恰恰是命名那些从未被提到过的路径 |
| D. 对镜像会话禁用 `@` | 把一个可用的入口从用户最期待对等的地方拿掉，而远端完全能回答它 |

**为什么新增 `POST /file-references` 而不是复用 `files/search`。** 后者回答的是**文件面板**的检索：有界遍历，带 `respectGitignore`/`includeHidden` 开关，以工作区根为锚点。引用 provider 有自己的语义——前缀查询、自己的候选项上限、逐条的 `kind` 分类——而这些应该由**远端** provider 决定。把前者映射到后者意味着在本仓库里翻译查询语义，正是这套决策要规避的维护面。

## 3. 两种 `@` 拼写靠归属区分，不靠形状

用户从远端菜单选出的路径，**绝不能**被 `#resolveTextReferences` 改写——后者解析的是 `@` 前缀的**本地绝对**路径，读的是本地磁盘。

难点在于两种拼写在输入框里看起来一模一样：远端候选项是 *POSIX* 绝对路径，而 POSIX 客户端上的本地绝对路径也是。所以判据是**归属**，不是拼写：

1. 落在该会话自己的远端工作区里的路径，只可能来自远端 `@` 菜单（那是唯一产出这种路径的东西），于是原样作为文本转发，本地一个字节都不读。
2. `ungrouped` 记录（会话起于一个未被任何工作区覆盖的目录）故意不指向任何 checkout，归属查找会拒绝认领它，此时退回**该会话自己的远端根**——菜单搜的就是那个目录。
3. 工作区之外的路径才按"本机能否持有这种拼写"判定（`C:\`、`\\server\share`，以及仅当 `process.platform !== 'win32'` 时的 `/`），这也是本地兜底列表里选出的文件所需要的处理。

只按平台判据是错的，而且错得很难看：在 Linux / macOS 客户端上，菜单给出的 POSIX 路径会被当成本地文件，磁盘上没有就整条提示词被拒，碰巧有就上传本机那个文件——"`@` 列出远端工程"这条目标只在 Windows 客户端上成立。

## 4. 失败必须拒绝，不能显示本地菜单

菜单是对"存在什么"的断言。空列表意味着"这个工程没有文件"，这是关于远端工作区的错误陈述，而用户很可能据此行动。

所以一次失败的远端查询把失败**原样抛给调用方**，不显示空菜单，也不换成本地列表：本地列表描述的是另一台机器，那些路径随后在会话记录里并不存在。菜单调用方拿到的是点名主机与原因的拒绝。

同理，"主机没有引用 provider"与"一个真的空工程"在菜单上必须可区分：远端把前者答成 `request/invalid`，本地于是以 `error.agentOutdated` 拒绝；后者得到远端自己的空菜单。区分它们不需要额外往返——复用那次查询本身。

**能力缺席与调用失败是两件事，但两者都不回退到本地**：`file.references` 能力存在而调用抛错时传播主机错误；能力缺席时以 `error.agentOutdated` 拒绝。前者说明主机在试图回答，后者说明它根本不知道这件事。

## 5. 边界与已接受的取舍

| 情况 | 行为 |
|---|---|
| 远端 provider 抛错 | 传播主机错误，不显示本地列表 |
| agent 没有 `file.references` | 以 `error.agentOutdated` 拒绝 |
| 远端 cwd 已不存在 | 远端 provider 返回空列表或抛错——两者都是远端自己的行为，而"对等"就是这个意思 |
| 主机不确定 | 拒绝，绝不猜 |
| 草稿镜像（尚无远端会话） | 仍然列出本地文件 |

- **不设开关。** 本仓库每个"目录状"特性都有开关，因为陈旧的目录会静默误导；本地列表在不属于它的会话里同样是错的，所以直接拒绝而不是再引入一个回退设置。
- **草稿态镜像不能照搬 `/` 菜单那套做法。** 命令目录只把 Agent 当作 scope key（`ScopedLayers.merge(agent, …)`），而 `fileReferences.list` 真正解引用 `agent.session`（provider 会调 `workingDirectory.ensure(agent)`）。草稿没有 Session，也没有一个可以冒充它的对象，所以这条路以会话 id 寻址，而草稿没有 id；打一个菜单不应该顺手把远端会话创建出来。首次提示词之后，`@` 就转向远端。
- **冷会话答空菜单。** 日志在、Agent 未绑定的会话在这条路由上得到 `candidates: []`，这正是远端 Web UI 显示的。
- **Windows 客户端无法 `@` 本地 POSIX 路径。** §3 的规则用这一点换来了远端路径的保真；暂存附件能覆盖该场景。反方向的模糊仍在：一个本机文件恰好位于远端工作区同名的绝对路径下时，按归属判据会被当作远端路径转发——会话自己的工作区是更强的归属声明，而另一种选择是把本机字节用远端名字上传。
- **响应体是 `{ candidates: [...] }` 而不是裸数组**，只为与仓库里其他列表路由（`{ workspaces }`、`{ sessions }`、`{ commands }`）一致；候选项本身原样携带，不做映射。
- **成功路径永远不列本地文件系统**，所以远端的回答不会把本地路径泄漏进远端会话记录。失败的远端查询也不回落本地列表，见 §4。

相关页：[protocol.md](../internals/protocol.md#6-路由)（`/file-references` 的线上契约）、[session-adapters.md §6](../internals/session-adapters.md#6--的所有权规则)（`@` 所有权规则的唯一权威）、[mirror-host-resolution.md](../internals/mirror-host-resolution.md)（同一套归属判断在文件面板一侧的完整规则）、[remote-catalog-bridge.md](remote-catalog-bridge.md)（另一个「菜单必须由远端回答」的取舍）。
