# 08 定时问题的过期帧

严重程度：中。只改问题流的写出端和它的测试。镜像端已经会消费这帧，不要改 `mirror/service.ts`，除非你证实它读的字段和协议类型不一致。

## 问题

定时问题的窗口在远端关闭时，`packages/remote-agent/src/service.ts` 发出 `expired`（`onQuestionExpired` / `#questionEvents.emit('expired', id, reason)`）。协议类型 `RemoteQuestionFrame` 里有：

```ts
{ readonly type: 'expired'; readonly id: string; readonly reason: string }
```

`packages/protocol/src/validation.ts` 的 `isRemoteQuestionFrame` 接受它。本地镜像在 `frame.type === 'expired'` 时调用 `#expireQuestion`。

`packages/remote-agent/src/http.ts` 的 `streamQuestions` 只订阅了 `onQuestionRequest`。这条 SSE 上不会出现 `event: expired`。卡片一直开着，之后的回答会被拒绝。

默认超时是 0，普通阻塞提问不走这条路径。配置了 `questionTimeoutMs`、或以 `ASK_TIMED_OUT` 结束的等待会走到。

## 正确行为

流打开期间，服务发出过期时，SSE 写出一帧，JSON 体就是上面的 `RemoteQuestionFrame`。事件名与现有的 `ready`、`request` 一样，用 `write` 的第一个参数，并让体里的 `type` 为 `expired`。

连接关闭时卸下这个监听，和现有的 `off()` 放在一起，避免泄漏。

不要在超时为 0 的普通问题上发 `expired`。

## 测试

`packages/remote-agent/test/http.test.ts` 的服务替身目前只有 `onQuestionRequest`。补上 `onQuestionExpired`，并断言流里出现过期帧，且 `id`、`reason` 与发出的参数一致。现有的重放和实时 `request` 用例必须保持通过。

## 完成标准

新测试通过，镜像端无需修改就能按 `type`、`id`、`reason` 读到这帧。不要提交。
