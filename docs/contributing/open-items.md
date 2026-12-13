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
| 1 | ~~超过 `mirrorMaxEvents` 的远端会话只镜像尾部~~ | — | **已关闭**：`GET /sessions/:id/event-page` 分页读 + `#deepenSeedWindow`，窗口由配置决定而非一次回复的大小 | 两条用例：可服务的主机只被索取缺口量；老 agent 不请求任何页 | — |
| 2 | ~~冷会话没有事件流，只能轮询~~ | — | **已关闭**：`assertCanFollow` 先 resume；触发点是既有的可见性信号（`isVisible`），所以挂载不 resume、打开才 resume | 三条远端 + 三条本地用例，含「重复上报不重复开流」 | — |
| 10 | `image` 部件在转发的子 agent 起始提示里仍被拒绝（`file` 部件已转发） | `packages/protocol/src/types.ts` 的 `SubagentPromptPart` + `remote-agent/src/service.ts` 的 `admitPromptContent` | **需要一次准入路径的决定**：`file` 走的是 `fileUploads.uploadStream` 存下的内容寻址引用，而 `image` 的内容块要 `admitPromptContent` 铸造的**归一化**引用，是另一次准入调用。要么把两条准入合成一条，要么给 image 单独一条 | 一条用例：带 image 部件的子 agent 起始提示到达远端，且子会话的第一个内容块能渲染出这张图（或明确记录「不做」并给出理由） | |
| 13 | 不支持 Windows 远端 | `packages/installer/src/script.ts`、`node.ts` 的 `uname` 闸、`StartMode` | **需要验证环境**：这不是 OS 约束，是三处我们自己的决定（bash 渲染、`uname` 白名单、`systemd|nohup|none`）。但每个字节级脚本断言都要第二份渲染器，而本机没有可重复使用的 Windows 远端 | 一台 Windows 远端被接入验收并跑通 `env-certify` 与一个 `session-prompt` 场景 | |
| 14 | ~~远端终端需要一个有 `node-pty` 预编译的 OS~~ | — | **已关闭（决定了不降级）**：`terminal` 能力现在按 `probePty()` 广告，缺预编译时不给按钮；本地拒绝改说「这台主机没有预编译 node-pty」而不是「重装 agent」 | 三条用例：能开时广告、不能开时不广告、其余能力不受影响 | — |
| 20 | ~~转发命令的结果可能晚于它自己的请求超时~~ | — | **已关闭**：超时不再报失败，改为 `running` + 一条点名命令与秒数的通知；慢与卡死因此可区分（前者终有 `command/done`）。准入即答不可行——`commandId` 在 registry 私有的 `mintCommandId` 里，只有结算才可见 | 三条用例：超时→running+通知、真失败仍失败、用户取消仍拒绝 | — |
| 21 | 压缩过的镜像只剩命令行，没有压缩卡片 | `mirror/events.ts` 的 `unplaceableCheckpoint` + `mirror/service.ts` 的 `#appendEvent` | **一半已就位**：分页读（第 1 条）正是「按区间补取」所需的原语，但还没有消费者——补取必须发生在 `#appendEvent` 判定可放置之前，而那时 checkpoint 的 span 还没有被查过 | 一条用例：span 落在窗口外的 checkpoint 在补取后被重建为卡片，而不是退化成命令行 | |
| 23 | ~~恰好落在镜像远端工作区里的本地路径被当成远端引用转发~~ | — | **已关闭**：`#isRemoteMenuPath` 现在先问 `mintedHostForPath`（`mirror/service.ts`），由 `mirror-menu-provenance.test.ts` 三例钉住 | — | — |
| 27 | 镜像会话拒绝子 agent 的 prompt 与 interrupt、消息反馈、会话反馈、实时工具结果（`jobs.kill` 已转发） | `remote/namespaces.ts` + `remote-agent` 的新路由 | 三项各有不同的阻塞：子会话控制需要活子会话（远端有，缺路由——最接近可做）；反馈会与镜像重放争第二个写者，需要先定谁赢；实时工具结果需要自己的有界流与合并，否则会压满唯一那条隧道 | 每项一条用例，各自独立：子会话 prompt 到达远端；反馈不在本地写第二个副本；实时工具结果流有界且可取消 | |
| 31 | ~~`schedule` 只读镜像~~ | — | **改判为仓库外**：安装的 DSH 0.2.2-rc.5 未注册任何 `schedule` 服务，远端没有可读的注册表。已移出本表，见 [architecture.md §4](../internals/architecture.md#4-被架构决定的边界) | DSH 提供 `schedule` 服务并出现在 `remoteNamespaceInventory` | — |

## 这张表和别处的关系

- `internals/architecture.md` §4 收**边界**（改不动），§5 收**决定**（不改）。
- `internals/` 下其余页面描述**当前实现**，不列待办。
- 这里的一条关闭时，删行；如果它曾是一个机制页上的断言，改那里。
