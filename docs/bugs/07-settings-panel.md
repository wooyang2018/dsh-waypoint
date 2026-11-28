# 07 设置页

严重程度：两处中，一处低。主文件是 `packages/local-plugin/src/client/RemoteDevelopmentPanel.tsx`。文案要同时改 `locale.ts` 的中英词典和 `messages.ts` 的 `UI_TEXT_KEYS`。

不要和 [02](02-command-catalog.md) 同时改 `locale.ts` 或 `messages.ts`。

## 1. 工作区列表失败一律写成未连接

展开区域里，`workspaceFailures[host.id] === true` 时固定显示 `error.hostNotConnected`（「远端主机未连接」）。

`loadWorkspaces` 的 `catch` 对任何失败都把这个标记设为 true，不看原因。自动加载只在 `phase === 'connected'` 时发起。主机卡片仍显示已连接，工作区区域却写成未连接。

修好之后：已连接主机的列表失败使用新的文案，说明这次没有读到工作区，而不是主机未连接。中英都要有，并登记进 `UI_TEXT_KEYS`。`error.hostNotConnected` 仍只表示主机阶段不是已连接。

`packages/local-plugin/test/i18n.test.ts` 要能看到新键。面板测试若已有工作区失败夹具，把断言从「未连接」改成新句子；没有就加一条。

## 2. 未连接的主机一直显示正在读取

`toggleHost` 在 `phase !== 'connected'` 时直接返回，不会调用 `loadWorkspaces`。展开块仍然渲染。`workspaces[id]` 一直是 `undefined`，于是走到 `settings.readingWorkspaces`（「正在读取工作区…」）。

自动加载效果同样要求 `phase === 'connected'`，所以这次展开不会在稍后补上结果。

修好之后：未连接（以及发现中、安装中、连接中、已断开、异常）的主机展开后，不要无限停在「正在读取工作区…」。用该主阶段已有的 `phase.*` 文案，或一句明确的「连接之后才能列出工作区」。已连接且请求尚在飞行时，才显示正在读取。

## 3. 空闲的端口转发被画成错误

`hosts/types.ts` 的 `idleForward`：`error === null` 时 `phase` 是 `idle`，表示还在等连接。`error` 非空时才是 `error`。

`ForwardedRow` 把所有非 `listening` 都画成 `dshwp-dot-error`。空闲转发看起来像绑定失败。

修好之后：

- `listening` 仍是连接成功的点。
- `error` 仍是错误点。
- `idle` 使用不是错误的点。`panel.css` 里主机阶段的 `dshwp-dot-*` 是按 `dshwp-dot-${host.phase}` 拼出来的，搜索样式表找不到全部规则；改的时候对照 `hosts/types.ts` 的 phase 联合，不要删掉那些动态类。转发这一行可以单独用一个已有的中性类，或为 `idle` 补一条规则。

## 完成标准

新文案键中英都在，面板三种状态和点的颜色与上面一致。`i18n.test.ts` 通过。不要提交。
