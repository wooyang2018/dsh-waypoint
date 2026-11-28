# 06 模型目录合并

严重程度：一处高，一处中。只改 `packages/local-plugin/src/client/model-catalog-merge.ts` 和 `packages/local-plugin/test/model-catalog-merge.test.ts`。

## 1. 远端目录失败时留下本机模型

`merge` 在 `modelCatalog` 抛错时把 `catalog` 设为 `null`，`groups` 成为空数组。注释要求这时不要退回 Host 自己的 provider：空列表才是诚实的。

`withRemoteGroups(..., remoteOnly: true)` 会把分组换成空的，但 `current` 还是快照里的值。镜像会话一开始指向的是本机 provider。随后：

```ts
const withChoice = intended === null || intended === next.current
  ? next
  : { ...next, current: intended }
```

`catalog === null` 且没有记过远端选择时，`intended` 算出来是 `null`。于是 `withChoice` 保留原来的 `current`。触发器继续标着一个远端跑不了的本机模型。

`catalog === null ? remembered` 是有意的：目录没有意见时，用户已经在这里选过的远端模型可以留着。不要把这条记成「失败时一律清空 current」。

修好之后：

- 拉取失败或远端没有任何可列模型，并且这个会话没有记过远端选择：`groups` 为空，`current` 为 `null`。
- 曾经记过、且按现有注释仍应保留的远端选择：目录失败时可以继续留着。
- 目录正常返回时，现有的「优先记住的选择、其次远端默认」不要变。

`model-catalog-merge.test.ts` 里「不可达时 current 必须是 null」只覆盖了本来就是 null 的夹具。补一条当前 current 是本机 provider、目录拉取失败、结果 current 为 null 且分组为空的用例。

## 2. 后返回的旧目录盖掉新目录

每次刷新都 `void (async () => { ... })`，写入前没有序号。先发出的 `modelCatalog` 若后返回，会用旧的 `groups` 执行 `directory.store.set`。

修好之后：同一个会话只采用最后一次开始的那次合并。更早的请求即使后返回，也不得写存储。用序号或等价的「这次还是不是最新一次」判断，不要靠取消底层请求来蒙混——取消可以作为补充，但不能是唯一手段，因为已经在飞的那次仍可能落在检查之前。

补一条：两次合并重叠，慢的那次先发出、后返回，存储里留下的是快的那次的分组。

## 完成标准

`model-catalog-merge.test.ts` 通过。不要改设置页。不要提交。
