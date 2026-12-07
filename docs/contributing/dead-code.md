# 看起来像死代码但不能删的东西

这页写给准备删掉一个「搜不到引用」的符号的人，回答一个问题：这个东西真的没人用吗，如果删错了谁会发现。规则只有一条——**删之前，先在下面找到它那一条，说出仍然覆盖它的那个检查**；一条没有对应检查的删除不叫清理。

下面每一样都不是引用搜索找得到的，每一样都带着它为什么在那里的记录。

## 看起来死但不能删

- **`packages/local-plugin/src/client/env.d.ts` 没有任何 import。** 但它的 ambient `declare module '*.css'` 正是让 `RemoteDevelopmentPanel.tsx` 能 `import panelCss from './panel.css'` 的东西（`panel.css` 由插件自己的 style 标签注入）。删掉它，client 类型检查直接报 `Cannot find module './panel.css'`。**仍覆盖它的检查**：`tsc -p tsconfig.client.json`（包含 `src/client`），`pnpm typecheck` 的一部分。

- **`packages/local-plugin/src/remote/patch-contract.ts` 把每个被打补丁服务的方法名写成字符串字面量。** 所以没有任何引用搜索能把它们和 `remote/*.ts` 里的赋值、或和 Host 自己的声明连起来。这份重复就是重点：检查比对的是插件**打算**替换的东西与活服务**实际**暴露的东西，一个被悄悄从安装器里删掉的方法仍然必须让它失败。每个 adapter 在替换任何东西之前都检查自己的清单——运行时组与文件组共用 `installChecked`，命名空间、catalog、archive 与 rename 的安装器自己调 `checkPatchContract()`——于是一个发布改名了的方法，代价是一行 `dsh-waypoint: … is bypassed (…)` 日志，而不是静默的空操作。**仍覆盖它的检查**：`test/node/patch-contract-shape.test.ts`（`checkReplacementShape` 的同步/异步形状守卫）、`test/node/remote-terminal-controller.test.ts`（`PATCHED_TERMINAL_METHODS` 对 Host 生成的 typert 面）、`test/node/remote-agent-adapters.test.ts`。

- **浏览器侧刻意没有 `workspaceFiles` 代理。** Host 的 Typert Gateway 每次调用都解析一个 Remote 方法（`prepareInvocation` 里那句 `Reflect.get(receiver, method)`），所以 `remote/files.ts` 里的宿主侧 adapter 已经够得到原生树、文档预览与搜索。客户端代理观察不到那次解析，而且它只能把 base64 字符串递给 `readBytes` 的调用方，而不是契约承诺的 `Uint8Array`。`remote/files.ts` 的头注释写明了这套机制。**仍覆盖它的检查**：`test/node/remote-fs.test.ts`、`test/node/remote-file-watch.test.ts`、`test/node/host-api-root-path.test.ts`、`test/node/remote-routing-integration.test.ts` 都断言 `readBytes` 的字节形状。

- **`panel.css` 里的 `.dshwp-dot-connected` / `-connecting` / `-installing` / `-discovering` / `-error` / `-idle` 规则是运行时拼出来的**：`` `dshwp-dot-${host.phase}` ``，所以没有任何样式表文本搜索找得到它们。`src/hosts/types.ts` 里那个 phase 联合就是要跟着走的清单：它还包含 `disconnected`，那个**没有**任何规则，因此回落到一个无样式的圆点。**仍覆盖它的检查**：`test/node/discovery-panel.test.ts` 从渲染出来的节点上收集 `dshwp-dot dshwp-dot-*` 的 className 并逐个断言，`test/client/i18n.test.ts` 遍历 `HOST_PHASES` 与 `HOST_DETAILS` 去对两张 key 表。

- **`client/locale.ts` 里的 `phase.*` 与 `detail.*` 键经两张字面量映射到达**：`client/panel-host-card.tsx` 里的 `PHASE_KEYS: Record<HostView['phase'], CopyKey>` 与 `DETAIL_KEYS: Record<HostDetail, CopyKey>`，所以一个被改名的 phase 或 detail 会让 `tsc` 失败，不只是让某个测试失败。**仍覆盖它的检查**：`test/client/i18n.test.ts` 还把 `HOST_PHASES` 与 `HOST_DETAILS` 在每个 key 表上跑一遍，正是这一步抓住了「加了一个新取值但没人给它写文案」。

- **`packages/local-plugin/package.json` 里的 `@deepseek-ai/dsh-*` 条目刻意同时出现在 `devDependencies` 与可选的 `peerDependencies` 里。** pnpm 会本地安装一个 peer，所以运行时 import 两条路都解析得到；peer 条目是打好的插件所声明的东西，而 `scripts/release/release-plugin.mjs` 在发布时把 `devDependencies` 丢掉（`devDependencies: undefined`），`scripts/build/build-client.mjs` 用 `@deepseek-ai/*` 这个通配把整个族留在 `external` 上。

  **`peerDependencies` 有 25 条，其中 8 条是 peer-only（不在 `devDependencies` 里）**——不是 6 条，这正是本页上一版最大的错：

  | peer-only 条目 | 说明 |
  |---|---|
  | `react` | 由 workspace 根 `devDependencies` 提供 |
  | `react-dom` | 同上 |
  | `@deepseek-ai/dsh-client-ui-renderer` | 同上（workspace 根提供） |
  | `@deepseek-ai/dsh-client-ui-settings` | 同上 |
  | `@deepseek-ai/dsh-client-ui-slots` | 同上 |
  | `@deepseek-ai/dsh-tools` | 同上 |
  | `@deepseek-ai/dsh-client-connection` | 出现在**任何** `devDependencies` 里都没有，从它的 peer 条目解析；源码只有 `import type {}` 两处（`src/index.ts`、`src/host-api/handler.ts`） |
  | `@deepseek-ai/schemastery` | 由 workspace 根 `devDependencies` 提供（`3.18.5`），`src/config.ts` 里 `import z from '@deepseek-ai/schemastery'` 是**运行期**真实 import——上一版把它漏掉了 |

  复核方式：对 `peerDependencies` 与 `devDependencies` 取差集，得 8 个。一条 peer 缺失是打包 bug；一条 dev 条目缺失可能什么都不会坏——所以一次绿的 typecheck **不是**「这条 dev 条目不需要」的证据。

- **`@deepseek-ai/dsh-api-terminal-controller` 与 `@deepseek-ai/dsh-user-questions` 是仅有的两条不在 `peerDependenciesMeta.optional` 里的 `@deepseek-ai/dsh-*` peer。** `remote/terminal-controller.ts` import 控制器的类型并给它的服务打补丁，所以一个没有它的 profile 必须响亮地失败，而不是留一个没有终端服务的 Host。`mirror/service.ts` import `user-questions` 的类型（type-only），所以它的缺席弄断的是构建而不是运行时——但它同样是被要求的。**仍覆盖它的检查**：`test/node/remote-terminal-controller.test.ts` 与 `test/node/namespace-policy.test.ts` 都依赖这些包在场。

## 哪些东西其实可以删

- **`lib/` 下的构建产物**永远可以删（`node scripts/build/clean.mjs`），但注意一个 git 仍**跟踪**的 `lib/` 文件会以「删除」出现在下一次提交里——`--keep-tracked` 只删未跟踪的，`--dry-run` 打印计划。
- **`scripts/` 里某个构建脚本 `external` 清单中的 `@deepseek-ai/*` 或 `react/*` 条目**可以删，前提是你先确认它不是 import。`build/build-client.mjs` 每个模块族只留一个通配，而不是逐个列出 bundle 从不 require 的包。

## 怎么判断

删一个符号之前，按这个顺序问：

1. 它是不是靠**字符串拼接**到达的？（`` `dshwp-dot-${phase}` ``、`` `phase.${x}` ``、方法名清单）——引用搜索对这种形态天生瞎。
2. 它是不是一个**类型/声明**，只在编译期起作用？（`env.d.ts`、`import type {}`）
3. 它是不是一个**清单**，价值就在于和别处重复？（`patch-contract.ts`）
4. 上一条都没有，那再说它是死代码。

三个问题里任何一个答「是」，就回上面找到它那一条，说出覆盖它的检查；说不出来，就不删。

相关页：[development.md](development.md)、[testing.md](testing.md)、[architecture.md](../internals/architecture.md)
