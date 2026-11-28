# 04 远端路径归属

严重程度：两处高。规范是 `docs/mirror-host-resolution.md` 第 1 节，不要另写一套规则。

和 [01](01-mirror-lifecycle.md) 不要同时改 `packages/local-plugin/src/mirror/service.ts`。这份任务只动路径方法：`resolveHostForRemotePath`、`hostForRemotePathOnBehalfOf`、`ownsMirroredRemotePath`、`remoteContextForRemotePath`、`lastResolvedSession`，以及下面三个调用方。不要改 `#sendPrompt`、`appendRemoteEvent`、`#abandonBlank`、`#materializeBlankOnce`、`migrateMirrorInbox` 和种子过滤。

## 规则

1. `ungrouped` 工作区不参与「这条远端路径属于哪台主机」。它们的根常常是整个家目录。
2. 精确的 `remoteRoot` 优先于包住它的更短根。没有精确根时，才用最长的那个真实根。
3. 会话只用来打破两个真实工作区的平局。`docs/mirror-host-resolution.md` 写明：最近一次沙箱策略解析出的会话 **只** 在第 1、2 层无法决定时才查阅。
4. `ownsMirroredRemotePath` 把 `ungrouped` 算进去，是给隔离用的。`packages/local-plugin/src/remote/sandbox.ts` 依赖这一点。不要把它改成「只认真实工作区」，否则隔离会漏掉家目录下的路径。

## 1. 最近一次会话盖过了更长的根

`subprocess.ts` 的 `contextOf` 在没有会话参数时调用 `lastResolvedSession()`，再把结果传给 `hostForRemotePathOnBehalfOf`。

`hostForRemotePathOnBehalfOf` 只要这个会话的主机有一个真实工作区包住路径，就直接返回这台主机，不再走 `resolveHostForRemotePath`。

因此主机 A 的真实根是 `/data/home/user00`、主机 B 的真实根是 `/data/home/user00/project` 时，路径 `/data/home/user00/project` 单独问 `resolveHostForRemotePath` 得到 B。若最近会话属于 A，Git 进 A。`fs.ts` 的 `remoteOwnerOf` 只调用 `resolveHostForRemotePath`，同一条路径的文件读取进 B。

修好之后：

- 第 1、2 层已经能确定唯一主机时，`hostForRemotePathOnBehalfOf` 返回那台主机，即使用户最近的会话属于另一台只是包住该路径的主机。
- 两个真实工作区精确同路径、`resolveHostForRemotePath` 无法决定时，会话仍然可以打破平局。`remote-subprocess.test.ts` 里 “routes a tied cwd to the Session that asked for it” 必须保持通过。
- 没有平局、也没有会话时，行为与 `resolveHostForRemotePath` 相同。

在 `packages/local-plugin/test/mirror-remote-path.test.ts` 加一条：A 的根包住 B 的精确根，会话记在 A 上，`hostForRemotePathOnBehalfOf` 仍返回 B。

## 2. 只被 ungrouped 包住的路径被当成多主机冲突

`resolveHostForRemotePath` 排除 `ungrouped`。只被 ungrouped 家目录包住时，它返回 `undefined`。`mirror-remote-path.test.ts` 的 “keeps ungrouped workspaces out of attribution but not out of confinement” 已经锁住这一点，并且锁住 `ownsMirroredRemotePath` 仍为 true。

下面三处在「解析不到主机」时用 `ownsMirroredRemotePath` 决定要不要抛「more than one mirrored host」：

- `packages/local-plugin/src/remote/subprocess.ts` 的 `contextOf`
- `packages/local-plugin/src/remote/fs.ts` 的 `remoteOwnerOf`
- `packages/local-plugin/src/remote/working-directory.ts` 的 `workspaceOf`

`owns` 为 true 既表示两个真实主机会平局，也表示只有 ungrouped 包住它。调用方把这两种都抛出去。会话自己的锚点仍可由 `remoteFileContext` 路由；一旦 cwd 变成这条远端路径，Git、文件读取和 `workingDirectory.ensure` 就失败。

修好之后：

- 只有 ungrouped 包住的路径：Git 和 `fs` 不要抛多主机错误。它们应像「没有真实工作区认领」那样继续，而不是送到一台猜出来的主机。
- 两个真实工作区平局、会话也打破不了：仍然抛错，并且不要落到本地执行。`remote-subprocess.test.ts` 的 “refuses a cwd that two hosts both serve” 必须保持通过。那个夹具把 `ownsMirroredRemotePath` 设为 true 且解析结果为 `undefined`，它表示的是平局，不是 ungrouped。改判断条件时不要把这个夹具的含义改成「凡是 owns 就抛」。
- `sandbox.ts` 的隔离仍把 ungrouped 路径视为镜像路径。

用真实的 `RemoteMirrorService` 夹具补一条只含 ungrouped 根的路径：`subprocess` 不抛多主机，`fs` 的归属判断也不抛。平局用例继续抛。

## 完成标准

`mirror-remote-path.test.ts`、`remote-subprocess.test.ts`、`remote-fs.test.ts`、`remote-working-directory.test.ts` 通过。隔离对 ungrouped 的认定不变。不要提交。
