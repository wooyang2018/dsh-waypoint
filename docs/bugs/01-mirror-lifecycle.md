# 01 镜像生命周期

严重程度：两处高，两处中。只改这一份任务里的行为。路径归属在 [04](04-remote-path-routing.md)，不要同时改 `service.ts`。

主文件：`packages/local-plugin/src/mirror/service.ts`。

不要改这些符号：`resolveHostForRemotePath`、`hostForRemotePathOnBehalfOf`、`ownsMirroredRemotePath`、`lastResolvedSession`、`remoteContextForRemotePath`。

## 1. 成功的提示词被当成取消

`#sendPrompt` 先把 `{ localSeq: -1 }` 放进 `runtime.pendingUsers`，等远端 `promptSession` 返回后才写本地 `user/message` 并填上 `localSeq`。事件循环在 `#mountRuntime` 里已经在跑，回显可以在这次等待期间先到。

`appendRemoteEvent` 用文本和附件签名配对。命中后无论 `localSeq` 是否已经赋值，都会把条目从 `pendingUsers` 摘掉。`localSeq` 仍是 `-1` 时它不返回已有序号，而是继续把远端事件追加进日志。随后 `#sendPrompt` 发现条目不在数组里，抛 `prompt was cancelled`。`prompt()` 的 `catch` 走 `#reportPromptError`。

表现：消息已经在远端执行，界面却报失败。

修好之后：

- 回显先到时，这次发送仍算成功，不再抛 `prompt was cancelled`。
- 同一条用户消息只进日志一次。乐观写入和回显不能各留一条。
- 真正的取消（用户取消、运行时拆掉）仍然失败，并且不要把下一条本应排队的消息立刻再投递一次。

相关符号：`#sendPrompt`、`appendRemoteEvent`、`pendingUserIndex`、`prompt`。

## 2. 归档草稿拦不住正在物化的第一条提示词

`archiveRemoteFor` 在 `remoteSessionId === ''` 时调用 `#abandonBlank`。`#abandonBlank` 只从 `#pendingBlanks` 删除条目并卸掉懒代理，不等待、也不作废 `pending.materializing`。

`#materializeBlankOnce` 在 `await createSession` 之后不再看这张表，继续 `#ensureMirror` 并返回运行时代理。`LazyRemoteMirrorAgent.#deliver` 在 `#ensure()` 之后无条件 `delegate.send`。

时序：第一条消息已经发出，`createSession` 还在途中时用户归档。归档返回后物化仍完成，提示词进入刚创建的远端会话。本地行已经归档，侧边栏看不到，远端却在跑。

协议没有删除会话的路由。`#materializeBlankOnce` 附近的注释写明：`createSession` 成功之后镜像若失败，空的远端会话会留下来。这个限制保持不变。

修好之后：

- 归档一旦丢掉这份草稿，进行中的物化不得再 `#ensureMirror`，也不得把提示词送出去。
- 每个 `await` 之后都要看到这份草稿已经被放弃。
- `createSession` 若已经返回，空的远端会话可以留下；提示词不得再被投递，侧边栏也不得因此出现一个正在跑的镜像。

相关符号：`archiveRemoteFor`、`#abandonBlank`、`#materializeBlankOnce`、`LazyRemoteMirrorAgent.#deliver`。

## 3. 物化空窗里的队列删除打在空收件箱上

`#mountRuntime` 在 `#runtimes.set` 之后还有保存和按轮次预取。`migrateMirrorInbox` 要等 `#ensureMirror` 整个返回才把懒代理收件箱拷进运行时。

这期间 `runtimeForLocalSession` 已经返回新运行时。`installRemoteSessionQueue` 因此走 `applyMirrorQueueMutation`，不再碰还装着消息的懒收件箱。新收件箱是空的，删除得到 `session/queue-item-not-found`。迁移随后把原稿拷进去，`turn/end` 仍会把它发出去。

规格 `docs/specs/2026-11-27-mirror-queue-mutation.md` 要求删除之后远端不能收到该项。

修好之后：

- 在迁移完成之前，队列变更要么打在仍持有该项的懒收件箱上，要么打在已经拷入该项的运行时收件箱上。
- 用户在这个窗口里删除的项，不得在 `turn/end` 发出。
- 不要把 `runtimeForLocalSession` 提前暴露成「可以改队列」的信号，除非收件箱里已经是用户看到的那一份。

相关符号：`#mountRuntime`、`#materializeBlankOnce`、`migrateMirrorInbox`、`runtimeForLocalSession`、`applyMirrorQueueMutation`。队列替换本身在 `packages/local-plugin/src/remote/session-queue.ts`，只有迁移时序确实要从那边配合时才改它。

## 4. 种子期的压缩检查点用了含噪声的序号表

过滤条件是：检查点且 `localSpan(...) === undefined` 才丢掉。这里的 `Map` 来自完整 `seedEvents` 的下标，`agent/inbox/spliced`、注入的 `user/message`、`compaction/start` 和 `compaction/end` 都算「范围内有事件」。

真正播种时 `toSeedEvent` 用的是去掉这些噪声之后的序号表。范围内若只剩会被 `isMirrorNoise` 丢掉的事件，过滤认为放得下并保留检查点，`toSeedEvent` 的 `localSpan` 却是 `undefined`，`surfaceOp` 退化成 `append`。检查点变成普通用户气泡。实时回放用的是已经滤过噪声的 `remoteToLocalSeq`，不要把那条路径改坏。

修好之后：判断「这个窗口还放不放得下检查点」时，用和 `toSeedEvent` 相同的序号表。只覆盖噪声事件的检查点要丢掉，不要追加成用户消息。放得下真人消息的检查点仍按本地区间做 `replace`。

相关符号：种子过滤、`isMirrorNoise`、`isCompactionCheckpoint`、`localSpan`、`toSeedEvent`。

## 测试

先读再补，不要用新测试覆盖已经锁住的正确行为：

- `packages/local-plugin/test/mirror-lifecycle.test.ts`
- `packages/local-plugin/test/remote-queue.test.ts`
- `packages/local-plugin/test/session-archive.test.ts`
- `packages/local-plugin/test/lazy-session.test.ts`
- `packages/local-plugin/test/compaction-replay.test.ts`

至少要有：回显早于乐观写入仍算成功且日志只有一条；归档进行中的草稿后提示词不会送出；物化完成前删除的队列项不会被冲出；只覆盖噪声的检查点不会变成用户气泡。

## 完成标准

上述四个行为都成立，已有相关测试仍通过。不要改路径归属，不要改文档（文档纠正在 [09](09-docs-accuracy.md)）。不要提交。
