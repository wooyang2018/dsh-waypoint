# 本机上的远端工作区

这页写给要改工作区镜像、或者要解释「侧栏里为什么没有这一行 / 为什么它删了又回来」的开发者与运维：一个远端工作区在本机到底是什么，一次同步 pass 按什么周期跑，`active` / `removed` / `unmirrored` 三态各自意味着什么，以及远端删除、本地移除与 **Restore mirror** 各自如何重建镜像。

## 1. 锚点是什么，为什么它是空的

远端工作区不是「同步」到本地磁盘的。插件把一个**空目录**注册成锚点，并记住它代表哪个远端路径：

```ts
const anchor = join(this.#config.stateDir, 'anchors', safe(host.id), safe(remote.workspaceId))
await mkdir(anchor, { recursive: true })
const title = `${host.label} · ${remote.title}`
const workspace = await this.#workspaceRegistry.create(anchor, title)
this.#workspaceRows[ref] = {
  hostId: host.id, remoteWorkspaceId: remote.workspaceId, kind: 'workspace',
  localWorkspaceId: String(workspace.id), anchor, remoteRoot: remote.path,
  title, remoteTitle: remote.title, updatedAt: this.#clock.stamp(),
}
```

（`#ensureWorkspace` in `packages/local-plugin/src/mirror/service.ts`）

「一个远端工作区在侧栏里表现得像个本地工作区」这件事的全部魔法就在这里：`workspaceRegistry.create` 是原生调用，标题带 `<host> · <title>` 前缀好让行之间能分辨，`mirrors.json` 则把 `remoteRoot` 一并存下。锚点带来两个后果，两个都重要：

1. **它在本机是空的。** 任何用普通 `fs` 读锚点的代码看到的都是空目录，所以文件树、预览、git 这些路径必须被显式拦截（[files-and-terminals.md](files-and-terminals.md)）。README 的「已知限制」把锚点叫作元数据句柄，正是这个意思。
2. **它同时是镜像会话的 `cwd`。** 本地会话需要一条路径，工具卡片里的相对路径要对齐到它；而一个远端绝对路径要能反查回 `hostId + remoteRoot`，靠的是 `remoteContextForRemotePath` 与 `hostForRemotePathOnBehalfOf`（`packages/local-plugin/src/mirror/service.ts`，路径归属规则在 `mirror/attribution.ts`）。

这两条合起来解释了本仓库一个反复出现的形态：**锚点是一个假目录，所以每一条读它的路径都需要一个适配器**。少一个适配器，症状不是报错，而是「空」。

## 2. 一次同步 pass 做什么

`sync()` 每 `max(5s, mirrorPollMs×4)` 跑一次——默认 `mirrorPollMs` 是 1.5 s，所以默认周期是 **6 s**，5 s 下限只在 `mirrorPollMs` 调到 1 250 ms 以下时生效（`setInterval` in `packages/local-plugin/src/mirror/service.ts`）。`start()` 在 `mirrorRemote` 打开时启动这个定时器。一次 pass 对每个 `connected` 主机调用 `#syncHost`：先退休已消失的本机工作区、开启主机流并重新应用 test-visibility 条目，按活跃远端工作区列表忘掉远端不再注册的本地绑定，再列远端工作区并逐个 `#ensureWorkspace`；然后列远端会话，跳过远端归档集合中的会话，只把主机归属到已镜像保留工作区的顶层会话送入 `#mirrorOne` → `#ensureMirror`，删除不再有活跃镜像工作区对应（远端归档、消失或不再归属）的顶层影子，按父会话逐层挂载子代理并剪掉多余的子代理影子（`sync`、`#syncAllHosts`、`#syncHost`、`#pruneMirroredSubagents` in `packages/local-plugin/src/mirror/service.ts`）。

创建是跨好几个 `await` 的「先查后写」，所以按 `hostId:remoteSessionId` 用一张单飞表合并——否则周期同步和按需创建会各自建出自己的一份本地会话（`#ensureMirror`、`singleFlight` in `packages/local-plugin/src/mirror/inflight.ts`）。pass 与手动 **Sync to this machine**（同步到本机）排在 `#enqueueSync` 的同一条 promise 链上，不会交错；已排队未开始的重复周期 tick 会被 `#syncQueued` 合并。

**手动同步是另一种语义。** 设置页的 **Sync to this machine** 调 `syncHostNow`，它对每个**保留工作区**（远端仍注册、没有本地 `removed` 墓碑、也不被测试可见性清单隐藏）执行一次恢复镜像：清掉该工作区当前全部影子与未发送草稿、调用 `#restoreWorkspaceBinding` 复用或建立绑定，然后跑一趟增量 `#syncHost` 从远端快照重建活动会话。跳过的只有本地已移除与测试隐藏的工作区；本地归档集合不是跳过依据。自动周期对账只做增量增删，不重置健康影子，因此已挂载会话的本地 id 只在显式重建或影子被删除后改变。

`syncHostNow` 的返回类型是 `SyncHostResult`（`packages/local-plugin/src/host-api/contract.ts` 的 `SyncHostResult`，实现在 `packages/local-plugin/src/mirror/service.ts`）：

```ts
export interface SyncHostResult {
  readonly workspaces: number          // 同步后镜像持有的、在本地注册表中仍有行的保留工作区数
  readonly sessions: number            // 同步后本地 Session 存储中仍存在的顶层镜像会话数
  readonly rebuiltWorkspaces: number   // 本次成功重建、且本地 workspace 行存在的保留工作区数
  readonly rebuiltSessions: number     // 本次新建且仍存在的顶层影子数
  readonly skipped: {
    readonly removedWorkspaces: number  // 用户删掉本地镜像的工作区
    readonly hiddenWorkspaces: number   // 被测试可见性清单挡掉的工作区
  }
}
```

`syncHostNow` 在重置之前按 `isWorkspaceRemoved` 与 `isTestHidden` 把跳过项分别计入 `skipped.removedWorkspaces` 与 `skipped.hiddenWorkspaces`。一次手动同步重建已有镜像而不是统计新增，所以用 `rebuiltWorkspaces` / `rebuiltSessions`：`rebuiltWorkspaces` 只数本轮后本地 `workspaceRegistry.get(localWorkspaceId)` 仍存在的工作区；`rebuiltSessions` 数本轮在重建锚点上新出现、且仍存在于本地 `ctx.sessions` 的顶层影子。`restoreWorkspaceMirror` 也是同一返回形状，但只恢复一个工作区，`skipped` 两项均为 0。设置页把这份报告留在按钮下面；周期 pass 不出声。

`skipped` 说明为什么没有重建：没有它，「0 个」无法区分「健康的没有新东西」和「顽固的已移除」。

一次失败不会沉掉一整个主机：`#syncHost` 接住某一个 `#ensureWorkspace` 或某一个 `#mirrorOne` 的 rejection 后继续跑，每个 pass 记一行日志，而不是每次重试记一行。手动同步在清影子阶段也按工作区隔离失败：一个工作区绑定失败只记 warn，其余工作区继续重建，失败工作区不计入 `rebuiltWorkspaces`。

## 3. 哪些会话被镜像，哪些不被镜像

**只有当主机把顶层会话归属到某个已镜像工作区时，它才会被镜像。** `mirrorPlacement`（`mirror/subagent-identity.ts`）把每个远端摘要归为 `subagent`、`top-level` 或 `none`；周期对账对 `top-level` 只用 `summary.workspaceId` 在已镜像工作区表中查目标，`cwd` 从不被用来推断工作区。跑在工作区子目录里的会话在主机上仍然属于那个工作区；未被归属的顶层会话（`workspaceId` 为 null，远端侧显示在 Ungrouped）不镜像：没有本地兜底桶，也不会为它们创建或保留影子。`ensureRemoteSession` 的兜底查询（`#ensureMirrorFor`）对 `subagent` 回到镜像父会话的锚点，对 `none` 返回 `undefined`。`host/session/create` 带裸 `cwd` 没有 UI 调用方；面向模型的 `remote_session_create` 工具在主机上创建但不镜像。已有影子对应的远端顶层会话如果失去归属（远端归档、删除、取消归属或工作区不再保留），下一趟周期同步会删除它。

子代理会话按 `origin === 'subagent'` 这一唯一事实分类（`mirror/subagent-identity.ts` 的 `mirrorPlacement`）：即使主机的工作区注册表把它的 id 记在某个 `sessionIds` 里，它也永远不成为顶层镜像，只挂在已镜像父会话的锚点下，忽略自己的 `workspaceId`。同步与按需 `#ensureMirrorFor` 共用这一分类；远端 `listSessions` 也把带 `origin: 'subagent'` 的行的 `workspaceId` 规范为 `null`，带 `workspaceId` 过滤的列表则跳过子代理。畸形（`origin: 'subagent'` 但无 `parentSession`）的摘要不建影子，已有影子由 prune 删除。`#mirrorSubagentDag` 用远端 id 到摘要的映射沿父链走到未处理的最上层祖先，再从那里向下按拓扑顺序一次收敛任意深度链，不依赖摘要返回顺序；成环、缺父或父摘要本身不是子代理的链不安装，并记 warn。每个已存在的记录都会重新校验角色与本地 header。`#pruneMirroredSubagents` 删除远端不再报告为本子代理、锚点已移除、或 `parentSessionId` 在当前主机找不到对应本地记录的子代理影子；父被删除时 `#deleteShadow` 另会递归删除其子代。

## 4. 移除、恢复与三态

设置页把工作区放在主机卡下方的一张顶层 **Workspaces** 卡片里（`WorkspacesCard` in `client/panel-workspaces.tsx`），按主机分段；主机卡本身只呈现主机级状态，工作区列表与恢复动作都在 **Workspaces** 卡片。点击某个工作区行会在行下方展开该工作区的全部会话（未归档在前、已归档在后并以灰色标记）；活动行提供 **Archive**（远端归档成功后删除影子），已归档行提供 **Unarchive**（远端取消归档成功后经 `ensureRemoteSession` 重建影子）。展开面板按需调用 `host/workspace/sessions`（远端 `GET /workspaces/:workspaceId/sessions/all`），只读且不参与周期对账；同一主机分段内一次只展开一个工作区。

**本地移除是有粘性的。** 从侧栏删掉一条镜像行会在工作区绑定记录上写 `removed` 墓碑，并删除该工作区的影子与本地行；`isWorkspaceRemoved` 同时按 workspace id **和** `remoteRoot` 匹配，所以在主机上同一个目录重新注册出来的工作区仍然是未镜像状态，自动同步不会把它带回来。回头路是显式恢复：设置页的 **Restore mirror** 调 `restoreWorkspaceMirror`（`packages/local-plugin/src/mirror/service.ts`），或再次添加那个目录触发 `dsh-waypoint/workspace-added` 并跑 `#restoreWorkspace`。两者共用 `#restoreWorkspaceBinding`：清墓碑、按路径必要时重绑新的远端 workspace id、复用锚点，删除该锚点现有影子，然后从远端快照重新 seed 全新影子；本地未发送的草稿与视图状态被丢弃。

`mirrorState()` 把三种结果投影成三个值（`mirrorState` in `packages/local-plugin/src/mirror/service.ts`，类型 `MirrorWorkspaceState` in `packages/local-plugin/src/host-api/contract.ts`），好让设置页提供恢复动作，而不是让用户自己得出「同步坏了」的结论：

| 状态 | 含义 | 是怎么来的 | 设置页该给什么动作 |
|---|---|---|---|
| `active` | 本地锚点已注册，自动镜像在做 | 记录存在、有 `localWorkspaceId`、没有 `removed` 标记 | 可以直接点移除；也可以点 **Restore mirror**（丢弃本地投影与未发送草稿，从远端重新拉取） |
| `removed` | 用户删过这一行，且不会自己回来 | 记录上有 `removed` 标记，或没有记录但 `isWorkspaceRemoved` 按 id 或 `remoteRoot` 命中 | **Restore mirror**（走 `restoreWorkspaceMirror` / `#restoreWorkspace`）或显式重新添加；这不是一次同步能修的 |
| `unmirrored` | 能镜但还没镜 | 有记录但 `localWorkspaceId` 还是 `undefined`（本轮还没建出行），或压根没有记录 | 等下一次 pass，或点同步；若宿主侧也没这个工作区，那就不该出现 |

三态表本身就是这张卡片的规格：`removed` 是唯一一个**靠同步永远修不好**的状态，这也是它必须被单独区分出来的唯一原因。**Restore mirror** 在设置页的 `active` 行与 `removed` 行都有：点击 `active` 行会先展开内联确认，说明本地未发送草稿、置顶等视图状态会被丢弃而远端不受影响；点击 `removed` 行直接恢复。界面等待该工作区的行变成 `active` 且带本地工作区 id，成功后给成功 toast；行未刷新到 `active` 时给滞后 toast，失败则在列表上方显示错误 banner。

## 5. 主机侧的删除不是本地决定

在主机上删掉注册会保留目录与所有会话日志，并把那些会话在那边挪进 Ungrouped。既然无归属会话不被镜像，同步看到远端工作区注册消失时（或设置页 **Delete** 调用 `remoteWorkspaceGone` 时）会把本地镜像整个忘掉：该锚点下的全部影子被删除，本地工作区行通过内部路径删除，绑定记录也一起删掉，**不写 `removed` 墓碑**。因此之后在远端用同一路径重新注册工作区，下一趟同步会自动重新镜像，不需要本地显式恢复。

**Restore mirror 是纯本地、单工作区的操作。** `restoreWorkspaceMirror(hostId, workspaceId)` 先校验主机 `connected`、镜像开关打开且远端工作区仍在远端列表里，然后清墓碑、按路径必要时重绑新远端 id、复用锚点、必要时重建本地 workspace 行；它只删除**该工作区**当前的全部影子与未发送草稿，再跑增量 `#syncHost` 从远端快照重新 seed，同一主机其他工作区的健康影子与本地 id 保持不变。它不调用全量 `syncHostNow`，不写远端工作区、不归档或取消归档、不取消远端会话：远端已归档的会话保持不出现，远端正在运行的轮次继续，新影子按快照跟随。它不复用旧本地日志或旧本地身份——远端快照是唯一历史来源。

工作区的身份就是 `(hostId, remoteWorkspaceId)` 这一对。

## 6. 远端重命名与本地重命名

`remoteTitle` 是漂移报警器：镜像创建时写一次，通过本插件做重命名之后写一次，而 `#ensureWorkspace` 只在**远端**标题变了时才调 `#retitleWorkspace`。所以用户手工改过的本地标题不会被一次目录读取覆盖。会话标题走另一条边界：工作区标题由本机 `workspaceController` 适配器转发后写回本地行，会话标题只来自远端日志（[sessions.md](sessions.md)）。

**rc.1 的「Edit workspace」对镜像工作区改为远端文件夹同步。** 原生对话框读本机 `workspaces.environments` 与 `workspaces.checkResources`，对镜像工作区只能看到本机空锚点，所以插件客户端替换 `ctx.uiWorkspace.editProject`：本地工作区仍走原方法，镜像工作区打开插件自己的对话框（`packages/local-plugin/src/client/mirror-workspace-edit.tsx`）。对话框每次打开都经本地 Host API `host/mirror/workspace/environment` 从所属主机实时读标题与默认环境，文件夹检查、改名与更新也走同一组 `host/mirror/workspace/*` 路由（入参是本地工作区 id，宿主侧经 `remoteWorkspaceFor` 解析远端 id），最终调远端协议的三条 `workspace/environment` 路由。**本地不保存远端环境副本**：镜像工作区的默认环境仍是本机空锚点，`WorkspaceView.path` 与设置面板显示不变，`workspace.list`/`follow` 不做环境投影覆盖。保存先改名再更新文件夹，无回滚；不占用 `workspace.dialogs.directoryFlow` 槽位，远端「添加文件夹」复用 `pickRemoteDirectory`。协议与错误映射见 [protocol.md](protocol.md)，Host API 路由与 `local-state-ownership.md` 的本地状态表见该页。

## 7. 测试可见性条目

`$DSH_HOME/waypoint/test-visibility.json` 是让一次测试把它的临时工作区挡在侧栏之外的唯一办法，而它在**每一个 pass** 都重新应用，不只在创建时：`#reconcileTestHidden`（`packages/local-plugin/src/mirror/service.ts`）把每条记录的 `remoteRoot` 与工作区 id 对着清单匹配，命中时删除该锚点下的影子、移除本地工作区行、把记录记进 `state.testHidden`，并计入 `hiddenWorkspaces`。删掉条目后下一次 pass 只清掉 `testHidden` 标记，并重建那一行、从远端快照 seed 新影子。本地被隐藏的是影子与行；远端数据不动，取消隐藏后仍能从远端重新得到历史。

清单的两种写法取决于测试要不要看见侧栏：后端、API 与协议测试在创建远端工作区**之前**把路径写进 `hiddenPaths`，本地因此不注册工作区和镜像会话；需要点击界面的测试先正常创建并运行，结束后再按远端工作区 id 或精确路径写进清单，下一轮同步会删除本地影子并移除本地行。清单只存在于测试 profile，正常 profile 没有这个文件，也没有对应的设置项或 agent 工具。

## 8. 不再指向任何东西的记录

会话映射、重放表与进程内记录只在内存里，不写 `mirrors.json`；重启后没有持久映射可恢复，下一趟同步按远端目录重新 seed 新本地 id。运行期间的 `#pruneDetachedSessions` 只做内存剪枝：本地 mirror Session 已不在 `ctx.sessions` 里时，对它调用 `#deleteShadow` 清掉影子与内存映射（本地镜像不保留可恢复的持久会话存档）。被剪掉的是当前进程的内存记录，不是任何持久历史；`mirrors.json` 长期保存的是工作区绑定——锚点、标题、远端路径、移除墓碑与测试可见性。

相关页：[files-and-terminals.md](files-and-terminals.md)（锚点为空带来的那层拦截）、[sessions.md](sessions.md)（镜像会话本身的生命周期）、[operations.md](../usage/operations.md)（运维侧的添加与移除步骤）。
