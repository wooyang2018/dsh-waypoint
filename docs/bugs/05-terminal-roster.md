# 05 终端名册

严重程度：高。只改 `packages/local-plugin/src/remote/terminal.ts`。`terminal-controller.ts` 只是每 1.5 秒调用一次 `list`，不要为了这个问题改轮询。

## 问题

`RemoteTerminals.list(sessionId)` 向当前会话所属主机拉取存活终端，然后：

```ts
for (const id of this.#terminals.keys()) {
  if (!liveIds.has(id)) this.#terminals.delete(id)
}
```

`#terminals` 是所有主机共用的。主机 A 的名册里没有主机 B 的 id，于是 B 上仍在运行的记录被删掉。后面的循环只更新已经还在表里的项，不会把刚删掉的远端终端加回来。

表现：B 的列表变空，`input`、`attach`、`close` 报不可用，远端 PTY 还在。

## 正确行为

一次 `list` 只能丢掉 **这一台主机、这一个会话范围里** 已经不在远端名册上的记录。另一台主机的记录保持不动。

远端仍然活着、本地也曾经跟踪过的终端，在这次刷新之后仍能 `input`。不要把别的主机的 id 再插入到当前主机的列表返回值里；返回值仍然只含这次 `sessionId` 的终端。

## 测试

看 `packages/local-plugin/test/remote-terminal-controller.test.ts` 和终端夹具。补一条：两台主机各有一个已跟踪终端，对主机 A 调用 `list` 之后，主机 B 的记录还在，并且不会出现在 A 的返回值里。

## 完成标准

上述测试通过。不要提交。
