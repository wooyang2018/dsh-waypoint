# 待办：还没做的事，以及各自卡在谁

这一页收的是**本仓库改得动、但还没做**的东西。它不是限制清单——真正改不动的约束在 [architecture.md](../internals/architecture.md#4-被架构决定的边界)，我们评估后选择不做的是 [§5](../internals/architecture.md#5-刻意不做的决定)。三者的区别是后续动作不同：边界只能写下来，决定有理由就够了，而这一页的每一行都会**被认领、会被关闭**。

**这一页的行数就是权威。** 不写死总数，因为总数每关闭一条就会变；要核对时数一遍表格。

## 怎么用这一页

- **认领**：改「谁」一栏，从空改成你的名字，然后开工。
- **关闭**：删掉整行，并在提交信息里引用一次「关闭判据」那条断言。判据不是「做完就好」，而是一条能写进测试的断言——做不到这一点的条目还不该进这张表。
- **阻塞**：不只是「难」，而是「某个人必须做一个决定，或某个外部条件必须成立」。把那个决定写下来，否则下一个人只能重新推一遍。
- **不要**把新发现直接加进 `internals/` 的机制页：那里描述的是当前实现，而这里的行会变。

| # | 一句话 | 落点 | 阻塞点 | 关闭判据 | 谁 |
|---|---|---|---|---|---|
| 1 | 超过 `mirrorMaxEvents` 的远端会话只镜像尾部；深取历史需要一条分页读路由 | `packages/protocol/src/routes.ts` + `remote-agent/src/service.ts`（`sessionPersistence.open().read` 已在用）+ `mirror/service.ts` 的 `#buildSeedWindow` | **需要一次产品决定**：镜像承诺的时间线是「最近 N 条」还是「整个会话」？`seedWindow` 硬性要求窗口切在完整轮次边界上，深取会让挂载成本随历史增长，并让本地投影包含「窗口本来不打算显示的历史」 | 一条用例：一个有 5000 条事件、窗口 2000 的会话，深取后仍从完整轮次开始；挂载耗时与历史长度无关（或明确接受它相关并写进文档） | |
| 2 | 冷会话没有事件流，只能轮询 | `remote-agent/src/service.ts` 的 `assertCanFollow` + `mirror/service.ts` 的开流决策 | **需要一次策略决定**：什么事件触发 resume？能力已经有了——`resolveLiveAgent` 本来就会 resume 冷会话，所以这不是能不能做的问题；按挂载 resume 会让 40 行侧栏变成 40 个 agent | 一条用例：挂载 3 个冷会话产生 0 次 resume；打开其中一个恰好产生 1 次 | |
| 10 | `image` 部件在转发的子 agent 起始提示里仍被拒绝（`file` 部件已转发） | `packages/protocol/src/types.ts` 的 `SubagentPromptPart` + `remote-agent/src/service.ts` 的 `admitPromptContent` | **需要一次准入路径的决定**：`file` 走的是 `fileUploads.uploadStream` 存下的内容寻址引用，而 `image` 的内容块要 `admitPromptContent` 铸造的**归一化**引用，是另一次准入调用。要么把两条准入合成一条，要么给 image 单独一条 | 一条用例：带 image 部件的子 agent 起始提示到达远端，且子会话的第一个内容块能渲染出这张图（或明确记录「不做」并给出理由） | |
| 13 | 不支持 Windows 远端 | `packages/installer/src/script.ts`、`node.ts` 的 `uname` 闸、`StartMode` | **需要验证环境**：这不是 OS 约束，是三处我们自己的决定（bash 渲染、`uname` 白名单、`systemd|nohup|none`）。但每个字节级脚本断言都要第二份渲染器，而本机没有可重复使用的 Windows 远端 | 一台 Windows 远端被接入验收并跑通 `env-certify` 与一个 `session-prompt` 场景 | |
| 14 | 远端终端需要一个有 `node-pty` 预编译的 OS | `remote-agent/src/pty.ts` 的 `probePty` | **需要一次产品决定**：没有预编译二进制时，给出的应该是降级终端（`util-linux script` 兜底），还是一个具名的「这台主机没有终端」？现在的全有全无分支把两种答案混成了一种 | 一台无 prebuild 的 Linux 上：终端要么可用，要么以具名错误拒绝，两者之一被测试钉住 | |
| 20 | 转发命令的结果可能晚于它自己的请求超时 | `remote/catalog.ts` 的 `executeCommand` + 命令结算路径 | **需要一次失败呈现的决定**：准入与结算分离之后，handler 可以跑几分钟而超时不再抛错，「卡住」就失去信号。要定的是超过 `mirrorCommandTimeoutMs` 之后界面显示什么 | 一条用例覆盖两种情形：「handler 超过超时仍完成」与「handler 真的卡死」，且后者在界面上可区分 | |
| 21 | 压缩过的镜像只剩命令行，没有压缩卡片 | `mirror/events.ts` 的 `unplaceableCheckpoint` | 与第 1 条同一份工作：checkpoint 的 span 落空时按区间补取，而区间补取就是那条分页读 | 一条用例：checkpoint 的 span 在窗口之外时，补取后卡片仍被重建，而不是退化成命令行 | |
| 23 | ~~恰好落在镜像远端工作区里的本地路径被当成远端引用转发~~ | — | **已关闭**：`#isRemoteMenuPath` 现在先问 `mintedHostForPath`（`mirror/service.ts`），由 `mirror-menu-provenance.test.ts` 三例钉住 | — | — |
| 27 | 镜像会话拒绝子 agent 的 prompt 与 interrupt、消息反馈、会话反馈、实时工具结果（`jobs.kill` 已转发） | `remote/namespaces.ts` + `remote-agent` 的新路由 | 三项各有不同的阻塞：子会话控制需要活子会话（远端有，缺路由——最接近可做）；反馈会与镜像重放争第二个写者，需要先定谁赢；实时工具结果需要自己的有界流与合并，否则会压满唯一那条隧道 | 每项一条用例，各自独立：子会话 prompt 到达远端；反馈不在本地写第二个副本；实时工具结果流有界且可取消 | |
| 31 | ~~`schedule` 只读镜像~~ | — | **改判为仓库外**：安装的 DSH 0.2.2-rc.5 未注册任何 `schedule` 服务，远端没有可读的注册表。已移出本表，见 [architecture.md §4](../internals/architecture.md#4-被架构决定的边界) | DSH 提供 `schedule` 服务并出现在 `remoteNamespaceInventory` | — |

## 这张表和别处的关系

- `internals/architecture.md` §4 收**边界**（改不动），§5 收**决定**（不改）。
- `internals/` 下其余页面描述**当前实现**，不列待办。
- 这里的一条关闭时，删行；如果它曾是一个机制页上的断言，改那里。
