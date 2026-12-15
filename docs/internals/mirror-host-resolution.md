# 这条路径属于哪台主机：镜像工作区路径的归属

一个镜像工作区有两个名字：**本地锚点**（一个空目录，替远端那个目录占位）和**远端绝对路径**（文件真正待的地方）。绝大多数代码只看得见第二个名字——Forge 面板、变更记录器和 worktree 服务都用 `ctx.subprocess` 带一个 `cwd` 跑 `git`，而第一次探查之后，那个 `cwd` 就是远端绝对路径。

这页讲的就是这条缝。一条远端路径**不能**标识一台主机，而这个插件不从字符串里猜主机。猜错会让整个面板消失，因为症状指向 git，而不是指向归属。

源码引用写成 `文件 → 符号`，因为行号会漂移。

## 1. 规则

**归属把主机当输入，永远不从一条路径单独推出主机。**

归属是分层的，每一层消掉一种不同的错误答案：

1. **`ungrouped` 工作区从不参与。** 它们的 `remoteRoot` 是某个会话碰巧启动时所在的目录——常常是整个 home 目录——所以它们把真实检出包在里面，却没有点名任何一个。它们仍然承载会话、仍然出现在侧栏、也仍然参与限定，但它们不回答"这是哪个检出"。
2. **精确的 `remoteRoot` 胜过包住它的那个。** `forkPoint` 原样传进规范化后的检出根，所以拥有它的那个工作区精确匹配；只有当没有精确匹配时，包住的那个根才作答。
3. **两个真实工作区之间的平局由提问的那个会话来裁定。** 两台主机可以服务同一个绝对目录。会话知道自己看的是哪一台，因为它的 `header.cwd` 是它的本地锚点，而锚点只映射到一台主机。只有最近几秒内的解析才算数（见 [§3](#3-归属仍然有歧义的时候)）：更早的一次属于另一条命令。

字符串定不下来的两种形状，在有三个来源之一能提供**来源证据**时由它解决：

- **在这里产生这个字符串的那台主机。** 调用方能拿到的每一条远端绝对路径，都是 `remote/fs.ts` 在它知道这些路径出自哪个工作区的时刻铸造出来的——要么是它被调用的那个锚点，要么是根路径匹配上的那条记录。`noteMintedRemotePath` 把这一对记下来，`mintedContextForPath` 在同一个字符串以子进程 `cwd` 的身份、不挂任何工作区再次出现时把它取回。键是路径而不是时刻，所以一次面板刷新并发发出的七条命令不会互相认领到对方的会话。
- **调用方从中解析出路径的那个工作区。** `fs.resolve(path, { cwd })` 携带调用方正在工作的目录。当那个目录位于某个工作区内、且该工作区的远端根包住这条路径时，就是那个工作区在看它自己的世界。
- **远端已经落盘的一次 `working-directory/change`。** 它的 `cwd` 已经在远端命名空间里，被重放的记录又点名了主机，所以投影记下同一对（`service.ts → #noteReplayedDirectory`）。这是唯一一条面板不经任何 `fs` 调用就给 Git runner 绑定主机的路径——一次远端 `/cd`——而重启之后，种出来的投影就是 `workingDirectory.get` 的答案。

来源证据是证据，不是权威：当字符串本身已经点名一个真实工作区时，第 1–2 层照样先决定，所以一个会话或一个生产方压不过更长的根。它只回答字符串回答不了的——一次平局，以及一条没有真实工作区点名的路径。

`packages/local-plugin/src/mirror/service.ts` 暴露了这些部件：

| 方法 | 它回答什么问题 | 需要主机吗 |
|---|---|---|
| `remoteFileContext(root)` | 哪个镜像拥有这个**本地锚点**（或它下面的一条路径） | 不需要——锚点是唯一的 |
| `remotePathClaimants(path)` | 按第 1–2 层，哪些主机认领它 | 不需要——这是平局/子集问题 |
| `hostForRemotePathOnBehalfOf(path, sessionId)` | 同上，但第 3 层可以打破平局，且会话自己的主机会回答一条只被 `ungrouped` 覆盖的路径 | 不需要 |
| `remoteContextForRemotePath(path, hostId)` | **那台主机的**哪个真实工作区镜像了这条路径 | **需要，且必填** |
| `remoteContextForSessionPath(sessionId, path)` | 同上，但对象可能是活在 `ungrouped` 记录里的会话 | **需要——会话的那台** |
| `ownsMirroredRemotePath(path)` | **有没有任何**镜像认领这条路径（只回布尔） | 不需要——从不归属 |
| `noteMintedRemotePath(path, hostId)` | 记住本进程在那台主机的世界里产生了这条远端字符串 | **需要——生产方的那台** |
| `mintedContextForPath(path)` | 那台主机覆盖这条路径的记录，含兜底记录 | **需要——生产方的那台** |

### 这个判定只跑一次

`packages/local-plugin/src/mirror/path-owner.ts` 把规则收在一个函数里：`attributeRemotePath(path, world, options)`。三个真正做归属的调用方——`remote/fs.ts`、`remote/subprocess.ts`、`remote/working-directory.ts`——翻译它的答案，而不是各自再推一遍；答案之所以是三选一，是因为三个调用方需要三个不同的出口：

| 结果 | 含义 | 谁用它 |
|---|---|---|
| `owned` | 一个工作区覆盖这条路径，主机已定 | 三者都用 |
| `tie` | 两个或更多**真实**工作区认领它，且没有任何东西裁定 | `fs` 抛 `LocalError`，git 拒绝 spawn，工作目录抛 `WORKING_DIRECTORY_UNAVAILABLE` |
| `unattributed` | 点不出任何主机；`enclosed` 说明是否仍有 `ungrouped`/真实根包住它 | `enclosed` 为真时 `fs` 与 git 记一次归属未命中；两者都退回本地服务 |

证据的**先后顺序是一个参数**，因为三个调用方确实握着不同的证据：文件接受两种来源证据且从来没有会话；git 把会话排在来源证据之前；工作目录从不查来源证据。

两条优先级是契约的一部分，由 `test/node/mirror-path-attribution.test.ts` 钉住：

- **会话只能裁定它自己在其中的平局。** 没有认领者时，会话自己的主机直接作答（第 3 层）；有两个认领者时，一个指向第三台主机的会话什么也裁定不了。
- **来源证据最后查，且压不过认领者或会话。** 认领者和会话都沉默、而仍有几个真实工作区认领这条路径时，生产方胜出——这正是让一条来自某台主机 Git 运行的 `cwd` 留在这台主机上的原因。

### 一次 spawn 怎么知道它属于哪个会话

`SubprocessSpawnSpec` 不携带会话——只有 `argv`、`cwd`、`env`、`signal` 和各类上限。所以"会话的主机"记录在**会话确实可得**的地方：Forge 为每个 Git runner（`gitIn`）调用一次 `ctx.sandboxPolicy.resolve({ session })`，`remote/sandbox-policy.ts` 就从那次会话的锚点记下 `会话 → 主机`。

那条记录是一个**会话级事实，不是一次"解析→spawn"的配对**。七条 Git 命令会在几毫秒内并发发出，所以"最近一次解析"会把命令认领到彼此的会话上。以会话为键的表没有这种竞态；spawn 时读到的唯一值是"最近解析策略的是哪个会话"，而且**只在**第 1–2 层留下真正的平局时才查它。

注意 `remote/sandbox.ts` 的 `confine` 拦截担不起这件事：在 `danger-full-access` 下 Forge 完全跳过 `confine`，而那是镜像会话的常见情况。`resolve` 是无条件调用的。

## 2. 这个 bug 实际是怎么表现出来的

Forge 面板的"本地变更"卡片用 `forkPoint()` 量分支，它的第一条命令是：

```text
git symbolic-ref --quiet --short refs/remotes/origin/HEAD
```

这次检查里其它每条命令都从**锚点**出发；只有这一条从前面命令打印出来的**远端路径**出发。于是每次刷新恰好有一次调用走了远端路径查找，也恰好有一次失败：

```text
[anchor] rev-parse --show-toplevel              exit=0
[anchor] symbolic-ref --short HEAD              exit=0
... 5 more, all exit=0 ...
[remote] symbolic-ref --short refs/remotes/origin/HEAD
         → git/unavailable: could not run git: spawn git ENOENT
```

`forkPoint()` 返回 `null`，`localChanges()` 返回 `null`，面板于是什么都不渲染。而且没有任何日志：面板自己的 `localOf()` 按设计吞掉每一个错误。

### `spawn git ENOENT` 不等于"git 失败了"

这是那条昂贵的教训。`child_process.spawn` 抛出的 `ENOENT` 意思是**进程根本没能启动**，而一个不存在的 `cwd` 会产生与找不到可执行文件完全相同的错误。这条命令从没跑起来。于是：

- `git` 装了，也在 `PATH` 上。
- 仓库没问题。
- **命令被发去的那台主机没有那个目录。**

远端路径 `/home/ops/toolbox` 被归到一台只有 `/home/ops` 的主机上，因为那台主机拥有一个 `ungrouped` 工作区、它的根就是 home 目录。Git 无法 `chdir` 进一个不存在的目录，所以它从没启动。

在这个项目里看到 `spawn git ENOENT`，先怀疑**归属**，再怀疑 git。

### 为什么一个 `ungrouped` 工作区会让它更糟

`ungrouped` 工作区是"会话从一个没有工作区覆盖的目录里启动"时的兜底；它的 `remoteRoot` 就是那整个目录。只要某台主机曾从 home 目录跑过一个会话，这条记录就以整个 home 为根，于是**每台主机**上的每个真实检出都躺在它里面。按路径前缀推的话，会先找到这条宽记录，把不相关的项目归到那台主机上。当前这版构建不创建它们——主机留在所有工作区之外的会话根本不被镜像——但已经存在的那条仍然承载它的会话、仍然出现在侧栏，所以这条排除规则正是让它不去回答一个它答不了的问题。

这就是第 1 层把它们排除在归属之外的原因。它们在其它一切事情上仍然真实——承载创建它们的会话、出现在侧栏、限定也必须认出其中的路径——它们只是从不肯回答"这是哪个检出"。

## 3. 归属仍然有歧义的时候

过了第 1–2 层，一条点不出单一主机的路径有**两个**成因，其中只有一个算平局：

1. **不同主机上的两个真实工作区共享同一个绝对目录**，比如 `/home/ops/skills`。字符串里没有任何东西能区分它们，前缀分析做多久都分不出来。`remotePathClaimants(path)` 会答出那两个主机 id。
2. **根本没有真实工作区认领它**——只有某个 `ungrouped` 根包住它，或者什么都没有。`remotePathClaimants` 答空。这**不是**平局：在这里点名多台主机，正是让调用方对一个只属于一台主机的目录、以及一个根本没人拥有的检出，都报出"不止一台镜像主机"的原因。

**来源证据存在时两个成因都能解决**，而且它是**最后**才查的——在认领者和会话之后——所以它压不过已经作答的证据。对于被几个真实工作区认领的路径，它选产生这个字符串的那台主机，这正是让一条来自某台主机 Git 运行的 `cwd` 留在这台主机上的原因。两种形状都算：

- 字符串是在这里为某台主机产生的，于是 `mintedContextForPath(path)` 想起那台主机；
- 或者调用方是对某个工作区内部的目录解析出这条路径的，而路径落在那条工作区的远端根之下——`fs.resolve(path, { cwd })` 携带的正是这个。

两种都能在没有会话的情况下消掉平局，也都能回答一条兜底路径：生产方的主机是一个输入，它的记录只确认这条路径仍在那台主机的世界里。

**然后是会话**，它裁定自己参与的平局，因为它就是为一台主机创建的，锚点指明了是哪一台。`hostForRemotePathOnBehalfOf(path, sessionId)` **只在**第 1–2 层留下平局时才查它，而且只在认领者之间选——一台第三主机上的会话，对一个那台主机并不服务的目录，什么也证明不了。这个答案只在新鲜时才可信（五秒，`LAST_RESOLVED_TTL_MS`）：Forge 解析会话策略与绑定它的 runner 是一步完成的，所以更老的 id 说的是之前解析的那个，过期的 id 裁定不了平局。

兜底路径用同样的方式、由会话自己的主机来解决：`remoteContextForSessionPath` 问那一台主机，它**有没有任何**记录覆盖这条路径，`ungrouped` 也算。这仍然是把主机当输入，而不是从字符串推出来的。

如果这些都没能点出主机——没有东西产生这个字符串，没有基目录点出一个工作区，没有会话，或者会话自己的主机并不覆盖这条路径——两个调用方的答案不同，因为两个成因里只有一个能被安全地拒绝。

**没人裁定的平局被拒绝。** `packages/local-plugin/src/remote/subprocess.ts → contextOf` 抛一个点名该目录的 `LocalError`，`remote/fs.ts → remoteOwnerOf` 在记下一次归属未命中之后也抛一个。两者都不退到：

- 另一台看起来匹配的主机；
- 本地 provider（那会对着空锚点跑）；
- 工作区映射表的迭代顺序。

对平局来说，退到本地 provider 是三者里最糟的：命令跑了，git 答"不是 git 仓库"，调用方把这读成"这不是个镜像工作区"——正是那个把面板藏起来的误读。

**无法归属的路径由本地服务，并报出来。** 对一条只被某个 `ungrouped` 根包住、又没有东西产生、也没有调用方从它解析过的路径，这里没有任何东西能说清这个字符串指的是那个远端目录，还是本机上一条真实目录——而客户端与远端可以共用同一套绝对路径布局。拒绝会让本地那一侧的读取失败；猜会让远端那一侧失败。所以 `contextOf` 让它在本地跑、并按路径告警一次，`remoteOwnerOf` 记一次归属未命中、然后让这次读取继续按未归属处理。这条告警就是"可诊断的回退"与"开启本文档的那次静默回退"之间的差别。

日志行长这样，因为它是用户唯一的线索：

```
dsh-waypoint: "/srv/proj/src" is inside a mirrored workspace but no Session attributed it to
a host; running it on this machine instead
```

那句话的两半都是承重的。*inside a mirrored workspace* 意味着这个字符串被某条记录覆盖，所以它多半是一条没能归到主机的远端路径，而不是一条普通本地路径。*running it on this machine* 是那个回退，也正是为什么之后的命令可能在一个没有该目录的客户端上以 "cannot change to …" 失败。解法是给这条路径来源证据：把那个目录作为工作区打开一次（表里随即点名它的主机），或者让一个已经知道主机的调用方用 `fs.resolve(path, { cwd })` 去解析。记下的集合是有界的，所以一条反复出现的路径会再报一次，而不是在进程整个生命期里被永久压掉。

## 4. 怎么诊断一个归属问题

从镜像已经记下的东西开始。

**归属未命中的插件记录。** 当一条属于某个镜像的路径被本地服务、而不是被远端服务时，`service.ts → noteRoutingMiss` 把 `plugin:dsh-waypoint/routing-miss` 追加进那个工作区的会话日志，每条路径一次。从会话转录里读它，它带 `operation`、`path` 和 `base`。一条没有任何主机的未命中意味着这条路径无法归属——什么也没写进任何会话，因为没有会话拥有那样一条路径。同一位置上，`contextOf` 是告警而不是记录（见 [§3](#3-归属仍然有歧义的时候)）；两者都按路径去重，所以一个轮询的面板不会重复它们。

**活的工作区表。** `~/.dsh/waypoint/mirrors.json` 的 `workspaces` 是"哪台主机认领哪个根"的基准事实。在相信任何关于归属的理论之前先读它：找那些是所问路径前缀的 `remoteRoot`，以及 `ungrouped:` 键——它们的根是整个目录。

**能解开大多数困惑的那个区分。** 把两个问题分开问：

```text
Hosts the agent:      POST /dsh-waypoint-agent/api/v1/git   {cwd, args}
```

如果这条成功，远端一侧是健康的，*代码*也没问题——剩下的是**主机把它发去了哪里**。直接调 agent 证明目的地能用；它证明不了归属，因为它整个绕过了 Host。

## 5. 本地跑绿了不能推出什么

本地会话的 Forge 面板与镜像会话不共享任何归属代码：本地路径经 `remoteFileContext` 解析然后未命中，于是原生的 provider 跑起来。一个本地工作区里卡片正确，不是镜像归属能工作的证据。

同样，用一个单主机 fixture 写的单元测试根本抓不到主机归属的 bug——那个 fixture 只有一台主机，它错无可错。所以 `packages/local-plugin/test/node/mirror-path-attribution.test.ts` 造了一份多主机目录——其中一台主机的 `ungrouped` 根包住另一台的检出——并逐层断言：精确根胜过包住它的根、`ungrouped` 根从不参与归属、平局除非会话本身是认领者之一否则被拒、过期解析裁定不了平局、而一台通过兜底记录镜像该路径的主机仍能为自己的工作作答。

相关页：[architecture.md](architecture.md)（总图与已知限制）、[files-and-terminals.md](files-and-terminals.md)（文件面板的拦截层怎么用它）、[session-adapters.md](session-adapters.md#6--的所有权规则)（`@` 一侧的同一套判断）、[workspaces.md](workspaces.md)（锚点为什么是空的）。
