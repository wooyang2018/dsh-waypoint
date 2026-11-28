# 03 命名空间转发

严重程度：一处高，一处中。主文件是 `packages/local-plugin/src/remote/namespaces.ts`。策略表在 `packages/local-plugin/src/remote/namespace-policy.ts`，只有返回值确实要读那张表时才改它。

## 1. 非镜像的 `goals/remoteExportCreate` 无限递归

`replaceMethods` 把替换函数写回同一个服务对象。`create`、`edit`、`pause` 等在替换前放进了 `original` 并 `bind` 到原方法。`remoteExportCreate` 没有。

非镜像或没有 session id 时，`forwardGoal` 得到 `undefined`，替换函数执行 `return goals.remoteExportCreate(agent, request)`。此时这个属性已经是它自己。本地目标创建不回来，调用栈耗尽。

镜像路径能返回 `{ ref }`，所以现有测试看不出来。`packages/local-plugin/test/remote-goals.test.ts` 的「非镜像一律委托」只打了 `create` 和 `pause`。

修好之后：

- 非镜像会话调用 `remoteExportCreate` 正好进入原方法一次，并返回原方法的结果。
- 镜像会话仍返回 `{ ref }`，形状不要改。
- 用和旁边方法相同的办法保住原方法：在 `replaceMethods` 之前绑定。不要在替换函数里再读 `goals.remoteExportCreate`。

补一条非镜像 `remoteExportCreate` 委托到原方法且只调用一次的测试。

## 2. 会话反馈的业务失败没有说明

`installMirroredSessionFeedback` 对已物化镜像返回：

```ts
{ ok: false, error: { code: 'mirror/unsupported', sessionId } }
```

`MIRRORED_REFUSALS['sessionFeedback/record']` 里有 `message` 和 `ui: 'error.mirrorSessionFeedbackUnsupported'`。替换函数没有使用它们。`packages/local-plugin/test/remote-refusals.test.ts` 只锁了 `ok` 和 `code`。

这是有意的业务失败，不是抛出的 `LocalError`。注释写明：网页反馈对话框把业务失败渲染成 toast 并保留草稿；拒绝的 Remote 调用会让表单停在提交中。不要改成抛错。

草稿（`remoteSessionId === ''`）和非镜像仍调用原来的 `record`。这点和客户端 `mirror-command-refusals.ts` 一致，不要收紧。

客户端查找成功时，头部菜单自己 toast，不会走到这个方法。查找失败时对话框仍会打开，这次返回值就是唯一的拒绝。它必须带上用户能读的说明。

修好之后：

- 已物化镜像仍然得到 `ok: false` 和 `code: 'mirror/unsupported'`。
- 失败载荷里能看到策略表的 `message`（或对话框实际读取的那个字段）。先看本仓库里这个服务自己的失败形状，以及 `remote-refusals.test.ts` 的夹具，不要猜一套新的字段名。
- 草稿仍写入本地。

更新 `remote-refusals.test.ts`，把说明锁进去。不要只断言 `ok` 和 `code`。

## 不要改

- `goals` 以外的转发方法，除非绑定原方法的方式和这次修复是同一处遗漏。先搜索 `namespaces.ts` 里在替换之后又通过服务对象调用自身方法的地方。找到同类才一起修，不要顺手改拒绝文案。
- 客户端 toast。那条路径已经使用 `error.mirrorSessionFeedbackUnsupported`。

## 完成标准

`remote-goals.test.ts` 和 `remote-refusals.test.ts` 通过，并覆盖上面两条。不要提交。
