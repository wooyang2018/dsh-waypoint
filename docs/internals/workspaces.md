# 本机上的远端工作区

这页写给要改工作区镜像、或者要解释「侧栏里为什么没有这一行 / 为什么它删了又回来」的开发者与运维：一个远端工作区在本机到底是什么，一次同步 pass 按什么周期跑，`active` / `removed` / `unmirrored` 三态各自意味着什么，以及恢复为什么必须是一次显式的添加。

## 1. 锚点是什么，为什么它是空的

远端工作区不是「同步」到本地磁盘的。插件把一个**空目录**注册成锚点，并记住它代表哪个远端路径：

```ts
const anchor = join(this.#config.stateDir, 'anchors', safe(host.id), safe(remote.workspaceId))
await mkdir(anchor, { recursive: true })
const title = `${host.label} · ${remote.title}`
const workspace = await this.#workspaceRegistry.create(anchor, title)
this.#state.workspaces[ref] = {
  hostId: host.id, remoteWorkspaceId: remote.workspaceId, localWorkspaceId: String(workspace.id),
  anchor, remoteRoot: remote.path, title, remoteTitle: remote.title, updatedAt: this.#clock.stamp(),
}
```

（`#ensureWorkspace` in `packages/local-plugin/src/mirror/service.ts`）

「一个远端工作区在侧栏里表现得像个本地工作区」这件事的全部魔法就在这里：`workspaceRegistry.create` 是原生调用，标题带 `<host> · <title>` 前缀好让行之间能分辨，`mirrors.json` 则把 `remoteRoot` 一并存下。锚点带来两个后果，两个都重要：

1. **它在本机是空的。** 任何用普通 `fs` 读锚点的代码看到的都是空目录，所以文件树、预览、git 这些路径必须被显式拦截（[files-and-terminals.md](files-and-terminals.md)）。README 的「已知限制」把锚点叫作元数据句柄，正是这个意思。
2. **它同时是镜像会话的 `cwd`。** 本地会话需要一条路径，工具卡片里的相对路径要对齐到它；而一个远端绝对路径要能反查回 `hostId + remoteRoot`，靠的是 `remoteFileContext`（`remoteFileContext` in `packages/local-plugin/src/mirror/service.ts`）。

这两条合起来解释了本仓库一个反复出现的形态：**锚点是一个假目录，所以每一条读它的路径都需要一个适配器**。少一个适配器，症状不是报错，而是「空」。

## 2. 一次同步 pass 做什么

`sync()` 每 `max(5s, mirrorPollMs×4)` 跑一次——默认 `mirrorPollMs` 是 1.5 s，所以默认周期是 **6 s**，那个 5 s 下限只在有人把 `mirrorPollMs` 调到 1 250 ms 以下时才生效（`setInterval` in `packages/local-plugin/src/mirror/service.ts`）。它对每个 `connected` 主机调用 `#syncHost`：先应用 test-visibility 条目，再列远端工作区并逐个 `#ensureWorkspace`、列远端会话并逐个 `#ensureMirror`，最后剪掉已经不存在的记录（`sync`、`#syncHost` in `packages/local-plugin/src/mirror/service.ts`）。

创建是跨好几个 `await` 的「先查后写」，所以按 `hostId:remoteSessionId` 用一张单飞表合并——否则周期同步和按需创建会各自建出自己的一份本地会话（`#ensureMirror`、`singleFlight` in `packages/local-plugin/src/mirror/inflight.ts`）。pass 本身串在一条 promise 链上，所以周期节拍与手动 **Sync to this machine**（同步到本机）永远不会交错。

手动同步就是同一次 pass 加一份报告。`syncHostNow` 的返回类型是 `SyncHostResult`（`packages/local-plugin/src/host-api/contract.ts`，实现在 `packages/local-plugin/src/mirror/service.ts`）：

```ts
export interface SyncHostResult {
  readonly workspaces: number          // pass 之后这个主机的工作区数
  readonly addedWorkspaces: number
  readonly sessions: number            // pass 之后顶层镜像会话数
  readonly addedSessions: number
  readonly skipped: {
    readonly removedWorkspaces: number  // 用户删掉本地镜像的工作区
    readonly archivedSessions: number   // 用户本地归档掉的镜像会话
    readonly hiddenWorkspaces: number   // 被测试可见性清单挡掉的工作区
  }
}
```

**`removedWorkspaces` / `archivedSessions` / `hiddenWorkspaces` 三个计数在 `skipped` 里面，不在顶层**；而且它们来自 `SyncPassStats` —— 那是 `packages/local-plugin/src/mirror/service.ts` 定义的一个**私有**接口，只是 pass 内部累加用的形状，不是公开返回值。设置页把这份报告留在按钮下面，因为这个问题通常在 toast 早就消失之后才被问起。周期 pass 是不出声的——一次什么都没加的 pass，和一次根本没跑过的 pass 长得一模一样，这就是那个按钮存在的理由。

`skipped` 不是装饰：一次「加了 0 个」如果不说明为什么，用户就没法区分「健康的没有新东西」和「顽固的已移除」。

一次失败不会沉掉一整个主机：`#syncHost` 接住某一个 `#ensureWorkspace` 或某一个 `#mirrorOne` 的 rejection 后继续跑，每个 pass 记一行日志，而不是每次重试记一行。

## 3. 哪些会话被镜像，哪些不被镜像

**只有当主机把这个会话归属到某个已注册工作区时，它才会被镜像。** 目标只用 `summary.workspaceId` 查；`cwd` 从不被用来猜。跑在工作区子目录里的会话在主机上仍然属于那个工作区，而主机保留在所有工作区之外的会话在这里谁也不属于——设置页按工作区统计会话，而侧栏没有一行可以放一个无归属的会话。`#ensureMirrorFor` 唯一的兜底分支是给**子代理**会话的（挂到父会话的锚点上，见下），对无归属的普通会话没有：应用里没有任何路径会创建它（`host/session/create` 带一个裸 `cwd` 没有 UI 调用方，面向模型的 `remote_session_create` 工具在主机上创建但不镜像），所以这条规则只有一个形状，没有兼容分支。

子代理会话挂到父会话的锚点上，父会话已经消失的子代理由 `#pruneMirroredSubagents` 剪掉，而不是留成一条孤儿行。

## 4. 移除、恢复与三态

**移除是有粘性的。** 删掉一条镜像行会在工作区记录上写 `removed`；`isWorkspaceRemoved` 同时按 workspace id **和** `remoteRoot` 匹配，所以在主机上同一个目录重新注册出来的工作区仍然是未镜像状态。唯一的回头路是一次显式添加，它会触发 `dsh-waypoint/workspace-added` 并跑 `#restoreWorkspace`（清标记、取消归档镜像、复用它们的锚点与历史）。

`mirrorState()` 把三种结果投影成三个值（`mirrorState` in `packages/local-plugin/src/mirror/service.ts`，类型 `MirrorWorkspaceState` in `packages/local-plugin/src/host-api/contract.ts`），好让设置页提供恢复动作，而不是让用户自己得出「同步坏了」的结论：

| 状态 | 含义 | 是怎么来的 | 设置页该给什么动作 |
|---|---|---|---|
| `active` | 本地锚点已注册，自动镜像在做 | 记录存在、有 `localWorkspaceId`、没有 `removed` 标记 | 无需动作；可以直接点移除 |
| `removed` | 用户删过这一行，且不会自己回来 | 记录上有 `removed` 标记，或没有记录但 `isWorkspaceRemoved` 按 id 或 `remoteRoot` 命中 | **显式添加**（走 `#restoreWorkspace`），这不是一次同步能修的 |
| `unmirrored` | 能镜但还没镜 | 有记录但 `localWorkspaceId` 还是 `undefined`（本轮还没建出行），或压根没有记录 | 等下一次 pass，或点同步；若宿主侧也没这个工作区，那就不该出现 |

三态表本身就是这张卡片的规格：`removed` 是唯一一个**靠同步永远修不好**的状态，这也是它必须被单独区分出来的唯一原因。

## 5. 主机侧的删除不是本地决定

在主机上删掉注册会保留目录与所有会话日志，并把那些会话在那边挪进 Ungrouped。既然无归属会话不被镜像，`remoteWorkspaceGone` 就把本地镜像退役掉：行通过内部路径删除（这样原生的删除处理不会跑）、镜像绑定被丢掉、它们命名的本地行被移出侧栏（DSH 没有「删除会话」，归档是移出侧栏的手段），并把 `removed` 持久化，好让之后的一次目录读取无法复活一个没被重新添加的注册。之后再点 **Restore mirror**（恢复镜像）会**复用原来的锚点与本地历史**（`#restoreWorkspace` 清掉 `removed`、就地取消本地归档，然后交给下一趟同步决定重新挂载什么），而不是重新 seed 一份投影——删除只退役了绑定，会话日志一直留在远端，本地那几行也还在。这一点刻意不同于侧栏删除：侧栏删除保留绑定，好让重新添加能复用已有的本地历史。

工作区的身份就是 `(hostId, remoteWorkspaceId)` 这一对。

## 6. 远端重命名与本地重命名

记录上的 `remoteTitle` 是漂移报警器：镜像创建时写一次，通过本插件做重命名之后写一次，而 `#ensureWorkspace` 只在**远端**标题变了时才调 `#retitleWorkspace`。所以用户手工改过的本地标题永远不会被一次目录读取覆盖。缺少这个字段的记录（在它存在之前写下的那批）没有这个报警器，所以那一行的本地重命名会一直活到用户在本地再改一次——那一次会记下远端标题并把这项检查重新武装起来。

## 7. 测试可见性条目

`$DSH_HOME/waypoint/test-visibility.json` 是让一次测试把它的临时工作区挡在侧栏之外的唯一办法，而它在**每一个 pass** 都重新应用，不只在创建时：`#reconcileTestHidden`（`packages/local-plugin/src/mirror/service.ts`）把每条记录的 `remoteRoot` 与工作区 id 对着清单匹配，归档命中工作区的本地会话行、退役本地工作区行本身、把记录记进 `state.testHidden`，并计入 `hiddenWorkspaces`。删掉条目会取消归档那些会话并让下一次 pass 重建那一行——数据只是被藏起来，从不被删掉，所以审查者仍然能打开它。

清单的两种写法取决于测试要不要看见侧栏：后端、API 与协议测试在创建远端工作区**之前**把路径写进 `hiddenPaths`，本地因此不注册工作区和镜像会话；需要点击界面的测试先正常创建并运行，结束后再按远端工作区 id 或精确路径写进清单，下一轮同步会归档本地会话并移除本地行。清单只存在于测试 profile，正常 profile 没有这个文件，也没有对应的设置项或 agent 工具。

## 8. 不再指向任何东西的记录

`#pruneDetachedSessions` 丢掉本地会话已经不存在的会话映射。内存里的 `ctx.sessions` 只含当前已加载的会话，所以对每一条内存未命中的映射，它都会先确认 DSH 的持久会话存档中也没有这个名字的 Session 目录（`#persistedSessionIdsOnDisk`）：未加载但仍在磁盘上的映射保留，磁盘读不到时一个也不剪；真正从内存和磁盘都消失的才移除，再把结果写回 `mirrors.json`。全部未命中和部分未命中都按同一规则处理，避免把未 hydrate 的注册表误读成用户删除了全部会话。若冷映射的旧本地 id 已被 DSH 持久文件占据、又没有可复用的活动 Session，重新 seed 会给它一个新本地 id 并在本机归档旧投影；远端绑定仍以原键保留。被剪掉的记录是这个服务唯一会忘掉的东西；工作区其余的一切——锚点、标题、远端路径——都在 `mirrors.json` 里长期保留。

相关页：[files-and-terminals.md](files-and-terminals.md)（锚点为空带来的那层拦截）、[sessions.md](sessions.md)（镜像会话本身的生命周期）、[operations.md](../usage/operations.md)（运维侧的添加与移除步骤）。
