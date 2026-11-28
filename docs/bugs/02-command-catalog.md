# 02 命令目录

严重程度：一处高，两处中，一处低。只改 `packages/local-plugin/src/remote/catalog.ts`，以及为了新文案键必须动的 `locale.ts` 和 `messages.ts`。

不要和 [07](07-settings-panel.md) 同时改 `locale.ts` 或 `messages.ts`。07 也会加工作区列表的文案键。若两份任务并行，把文案键留到后做的那一份，或者先约定键名、只由一个人写进词典。

## 1. 缓存命中返回了整包对象

`commands.list` 的冷路径返回 `result.commands`，类型是命令数组。缓存里存的是 `commandCatalog` 的整包结果。TTL 内直接 `return cached.value`，把 `{ commands }` 交了出去。

菜单会重复调用 `list`。第一次打开是数组，5 秒内下一次是对象。技能目录两边都返回 `{ skills }`，不要照那个形状改命令目录。

单飞内部若命中缓存，返回的是整包，外层再读 `.commands`。那条路径目前是对的。要修的是 `list` 自己的那次提前返回，以及任何另一条会把整包直接交给调用方的路径。

修好之后：只要 `list` 返回，调用方拿到的都是命令数组，冷启动、并发单飞、TTL 内第二次读取都一样。现有测试只覆盖了冷启动和过期后重取，补一条 TTL 内第二次 `list` 仍能按 `.name` 读取的用例。测试在 `packages/local-plugin/test/remote-catalog.test.ts`。

## 2. 草稿在附件校验失败之前被物化

不接受附件的命令会在 `remoteSessionForCommand` 之前返回错误，草稿不会被创建成远端会话。凭据失效、agent 不收文件、文件过大这些失败发生在 `commandAttachments` 里，而 `execute` 已经先调用了 `remoteSessionForCommand`。对草稿，这次调用会创建远端会话；随后抛错时会话已经存在。

修好之后：附件字节读失败或准入失败时，草稿的 `remoteSessionId` 仍为空，不得留下新的远端会话。已经物化的镜像保持现在的转发。先做完不读远端会话也能做的拒绝，再物化，再把命令送出去。

补一条测试：草稿对一个会在 `commandAttachments` 失败的提交执行命令，`materialized` 仍为空。现有 “keeping the draft” 用例用的是已物化镜像，不能当作这条的覆盖。

## 3. 过期暂存用错了文案键

`resolveStagedFile` 的英文是 “re-attach it”，`ui` 键却是 `error.mirrorAttachmentUnsupported`。这个键的中文和提示词路径都是「agent 过旧，请重装」。真正的能力不足用的是 `error.agentOutdated`。

按 `ui` 键本地化之后，用户会看到去重装，而不是重新附加。

修好之后：这条错误本地化出来的句子是重新附加文件，不是重装 agent。若没有现成的键，在 `locale.ts` 的中英词典和 `messages.ts` 的 `UI_TEXT_KEYS` 里加一对，并让 `packages/local-plugin/test/i18n.test.ts` 仍能通过。不要复用 `error.mirrorAttachmentUnsupported` 或 `error.agentOutdated`。

## 不要改

- `/export` 和 `/feedback` 只拒绝 `remoteSessionId !== ''` 的镜像。草稿仍走本地 `originalExecute`。
- 客户端 `mirror-command-refusals.ts` 不属于这份任务。

## 完成标准

三条行为都有测试锁住，`remote-catalog.test.ts` 和 `i18n.test.ts` 通过。不要提交。
