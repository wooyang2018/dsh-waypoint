# 镜像会话的远端命令与技能目录

这页记录的是**取舍**：镜像会话的 `/` 菜单为什么必须由远端作答，为什么适配在主机服务实例上而不是加一层客户端代理，以及剩下几处不对称为什么是刻意的。机制本身在 [session-adapters.md](../internals/session-adapters.md)，线上形状在 [protocol.md](../internals/protocol.md#6-路由) 的路由表里（`POST /catalog/commands`、`POST /catalog/skills`），为什么一个菜单需要远端在 [protocol.md §16](../internals/protocol.md#会话目录为什么一个菜单需要远端)。

## 1. 问题在哪

镜像（"影子"）会话的 `/` 菜单不能像普通会话那样由本地组合作答。原因有两层，都在远端：

- 门面 Agent 用 `createScope(ctx, this)` 创建，没有对某个预设代系调用过 `bindScopeParent`，所以 `ScopedLayers.merge` 只能看到全局层——预设级命令因此不在它的作用域里。
- Web 表面关闭了承载这些注册的主机平面行（`skill-filesystem`、`tool-skill`、`command-goal`、`plan-mode`、`command-compact`、`agent-instructions`），它们只由 agent 预设挂载。

而隧道从来不承载命令或技能：一次提示只有文本，没有上下文注入。

## 2. 决策：远端权威 + 主机平面适配器

本地主机继续拥有浏览器调用的那些 Remote 命名空间（`commands.list`、`commands.execute`、`skills.list`），但对镜像会话改为转发给远端 agent，而不是用自己那几层作答。本地不注册任何东西，也不逐命令做翻译。

| 被否决的方案 | 为什么不行 |
|---|---|
| A. 把镜像 Agent 绑定到本地预设代系 | 命令处理器通过 `invocation.agent` 生效。`/compact` 会去压缩一个空的本地上下文，`/goal` 会写本地目标状态，`/permission` 会改写本地审批策略——全部作用在错误的对象上 |
| B. 把远端描述符注册成本地作用域命令 | 名字看起来是本地函数，处理器却没有地方可跑。成本与 C 相同，还多了一个可能与远端漂移的注册表 |
| C. 只转发执行、目录留在本地 | 用户看到的症状就是菜单里缺条目；目录留在本地什么也修不了 |

**为什么插桩主机服务实例而不是加客户端代理。** Typert 网关按调用解析 Remote 方法（网关 `prepareInvocation` 里的 `Reflect.get(receiver, implementation)`），所以替换实例方法才能改变浏览器观察到的东西；客户端代理观察不到这次解析。这与 `packages/local-plugin/src/remote/files.ts` 已经记录的是同一个范式。

## 3. 两道闸门上的不对称，以及由此推出的四条例外

**列出从不物化，执行才物化。** 命令执行必须绑定一个真正的 Agent，因为它要把生命周期事件追加到 `agent.session`，所以执行一侧复用 `materializeBlank`；而列目录只用 `agentPresets.acquireScope()` 产出的作用域 key，不创建任何东西。这个不对称是刻意的：**打开 `/` 菜单不得创建远端会话**，而执行 `/goal …` 与发送第一条消息是同一件事。草稿的地址因此是 `{ agentPreset, cwd }`，已落地会话的地址是 `sessionId`。

**目录读取用租约，执行不用。** 每个作用域租约都在 `finally` 里释放（或 `await using`），于是一次目录读取不会让某个预设代系继续存活。

**远端自己写生命周期事件，本地一个都不合成。** 远端调用 `ctx.commands.execute(...)`，由它追加 `command/run` 与 `command/done`，两个事件经镜像日志回来；本地侧只负责把 `command/done.sourceEventSeq` 重映射到本地编号。

**`/export` 与 `/feedback` 在已落地的镜像上具名拒绝，而不是转发或本地运行。** 两者都作用于"这段会话自己的日志"，而镜像的日志是本地投影：`/export` 的 ZIP 路由读**持久化**日志（种子镜像没有），会以 `session not found` 失败；`/feedback` 只把 `feedback/record` 追加进内存投影，远端永远收不到、重建即丢。转发拿不到远端下载通道（客户端钩子固定读本机 `/api/session.export`），本地跑又落到一份会丢的投影上，所以指向远端 DSH 网页是唯一既诚实又能做到的动作。这个拒绝发生在能力与开关门禁**之前**——它不依赖远端能力。**草稿镜像**保持本地行为，因为它的日志确实属于本机。

**执行返回值里的 `sourceEventSeq` 原样透传。** 回放的事件必须重映射（命令节点由它渲染），但返回值上的同一个字段在本地没有按本地 seq 消费它的读者，而此刻映射通常还不存在：猜一个只会把命令节点指向无关的事件，丢掉又会抹掉"这条命令指向远端哪个事件"的信息。所以保留原值并写明它的编号空间。

## 4. 命令附件：凭据必须由接收方铸造

浏览器交给主机的是 `{ type: 'image', mediaType, data }` 或 `{ type: 'file', receiptId }`，其中 `receiptId` 是**本主机**为一次暂存铸的凭据。凭据无法跨机器，所以命令附件与提示词路径用同一个答案：把**字节**发过去，让远端用**它自己**的 `fileUploads.upload` 重新铸一个凭据，再把重塑后的 `{ type: 'file', receiptId }` 交给 `ctx.commands.execute`。`dsh-commands` 无需改动，也不需要任何拒绝码。

三个附带结论：

- **图片不先存本地。** 浏览器的图片部分已经带 base64，归一化与摘要只做一次，且发生在执行处理器的机器上。
- **上限与错误复用提示词路径**，所以命令文件与提示词文件对用户表现一致；`/commands/execute` 接受 12 MiB 请求体，与 `session-prompt` 相同而不是默认的 256 KiB。
- **显示名从暂存引用上读，不从提交内容上读。** 浏览器的文件部分只带 `receiptId`，所以名字必须从凭据所指的引用取；否则远端会把对象存成字面量 `file`。单元测试若自己传 `name`，就会掩盖这一点——测试必须提交浏览器真正提交的形状。

## 5. 边界与降级

| 条件 | 行为 |
|---|---|
| 远端缺 `session.catalog` | 三个适配器全部以 `error.agentOutdated` 拒绝，不换成本地目录 |
| 远端缺 `session.command` | `execute` 以 `error.agentOutdated` 拒绝；`/export` 仍按镜像日志归属被具名拒绝 |
| `mirrorRemoteCatalog: false` | 目录与执行全部委托；已落地镜像上的 `/export` 与 `/feedback` 仍被拒绝 |
| 目录请求被丢弃或超时 | 原样传播失败且不写缓存；菜单不会换成本地目录 |
| 执行超时 | 草稿按成功消费；结果随后经镜像日志抵达（远端继续跑） |
| 草稿的远端预设未知 | 远端答 `agent-preset/not-found`；本地委托 |
| 向不接受附件的命令发送附件 | 用 DSH 自己的文本快速失败，草稿保留 |
| 文件凭据已无法解析 | 错误结果，草稿保留 |
| 超过内联上限的文件 | 提示词路径既有的"太大"错误 |
| 镜像会话被并发归档 | 远端自己的错误码浮现（`session/not-live` 等） |

能力协商沿用既有形状：`PROTOCOL_VERSION` 不提升，两个新能力只在 agent 能服务它们时上报。

## 6. 已接受的取舍

- **菜单通过 `commands/change` 自愈。** 远端不会宣告它在会话中途安装的插件，所以适配器在远端描述符集合变化时发一次 `commands/change`；省掉它的代价仅仅是那一种场景下需要刷新页面。
- **命令附件与提示词路径共用内联上限。** 流式上传路由是另一项独立工作，超过内联上限的文件继续以既有的 UI 错误失败。
- **`/export` 与 `/feedback` 的拒绝是终态，不是过渡态。** 两条通道在镜像上的失败方式不同（404 与会话重建即丢），但结论相同：这个会话的日志不在能导出它的那台机器上。

相关页：[protocol.md](../internals/protocol.md#6-路由)（`/catalog/*` 与 `/commands/execute` 的线上契约）、[session-adapters.md §9](../internals/session-adapters.md#9-斜杠菜单与命令执行)（适配器与 `/` 菜单怎么用它）、[remote-file-references.md](remote-file-references.md)（同一套「远端权威」在 `@` 上的另一份取舍）。
