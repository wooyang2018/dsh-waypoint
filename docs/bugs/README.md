# 缺陷修复任务

这些文档描述当前工作区里已经核对过的缺陷。修复时读磁盘上的代码，不要按某一次 git diff 理解范围。行号会漂，以符号和这里写的行为为准。

**先读 [fix-plan.md](fix-plan.md)。** 它记录了逐条审计结论、三项已定决策、执行批次和施工单；与任何 brief 冲突时以它为准，其第六节是勘误表。两份文件的分工是：brief 描述行为，fix-plan 描述怎么改。

每份文档交给一个 agent。不要在同一份检出里同时改同一个文件。

## 可以同时进行

| 任务 | 主要文件 | 与谁冲突 |
|---|---|---|
| [01 镜像生命周期](01-mirror-lifecycle.md) | `packages/local-plugin/src/mirror/service.ts` 的提示词、归档、队列、种子 | **不要和 04 同时改 `service.ts`** |
| [02 命令目录](02-command-catalog.md) | `packages/local-plugin/src/remote/catalog.ts` | 无 |
| [03 命名空间转发](03-namespace-forwarding.md) | `packages/local-plugin/src/remote/namespaces.ts` | 无 |
| [04 远端路径归属](04-remote-path-routing.md) | `service.ts` 的路径方法，以及 `subprocess.ts`、`fs.ts`、`working-directory.ts` | **不要和 01 同时改 `service.ts`** |
| [05 终端名册](05-terminal-roster.md) | `packages/local-plugin/src/remote/terminal.ts` | 无 |
| [06 模型目录合并](06-model-catalog-merge.md) | `packages/local-plugin/src/client/model-catalog-merge.ts` | 无 |
| [07 设置页](07-settings-panel.md) | `RemoteDevelopmentPanel.tsx`、`locale.ts`、`messages.ts`、`panel.css` | 若 02 也改文案键，不要两人同时改 `locale.ts` / `messages.ts`。02 默认只在缺少可用文案时才加键 |
| [08 定时问题流](08-question-expiry.md) | `packages/remote-agent/src/http.ts` | 无 |
| [09 文档纠错](09-docs-accuracy.md) | README、机制文档、协议注释、`AGENTS.md` | 不要改行为。01–08 若必须改注释，只改自己符号上的注释 |
| 10 过期帧墓碑 | `packages/remote-agent/src/service.ts`、`packages/remote-agent/src/http.ts`，以及 `mirror/service.ts` 的 `#expireQuestion` | **不要和 01、04、01③ 同时改 `service.ts`**。没有独立 brief，施工单见 fix-plan |
| 11 超时记录泄漏 | `packages/remote-agent/src/service.ts` | 与 08 同文件但不同函数；可与任何批次并行 |

01、04、01③、10 都要动 `mirror/service.ts`，四者严格串行。做法是做完一个、离开该文件，再做下一个；或者各自用独立 worktree，合并时只应在各自符号上相遇。01 不要改路径归属方法，04 不要改提示词、归档、队列和种子，10 只碰 `#expireQuestion` 与排队清理。

08 拆成两步：稳态帧（brief 08）与重连墓碑（10）。**两步都在本轮完成**，brief 里不再保留"已知限制"。

## 不要做的事

- 不要为这些修复升版本。
- 不要改 `lib/`。
- 不要提交，除非拿到任务的人另有明确要求。
- 仓库约定见根目录 `AGENTS.md`。测试文件用 kebab-case。
