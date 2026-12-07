# 看起来像死代码但不能删的东西

这页写给准备删掉一个「搜不到引用」的符号的人，回答一个问题：这个东西真的没人用吗，如果删错了谁会发现。规则只有一条——**删之前，先在下面找到它那一条，说出仍然覆盖它的那个检查**；一条没有对应检查的删除不叫清理。

说是「检查」其实分两档，页里每条都标了是哪一档，别把后者当前者：**测试看守**（删错了会有一个具名测试变红）与**评审判断**（没有测试能证明「某样东西不存在」或「某个产物怎么来的」，只能由人记住）。标注为评审判断的条目不是欠债，它们只是诚实。

下面每一样都不是引用搜索找得到的，每一样都带着它为什么在那里的记录。

## 看起来死但不能删

- **`packages/local-plugin/src/client/env.d.ts` 没有任何 import。** 但它的 ambient `declare module '*.css'` 正是让 `RemoteDevelopmentPanel.tsx` 能 `import panelCss from './panel.css'` 的东西（`panel.css` 由插件自己的 style 标签注入）。删掉它，client 类型检查直接报 `Cannot find module './panel.css'`。**仍覆盖它的检查**：`tsc -p tsconfig.client.json`（包含 `src/client`），`pnpm typecheck` 的一部分。

- **`packages/local-plugin/src/remote/patch-contract.ts` 把每个被打补丁服务的方法名写成字符串字面量。** 所以没有任何引用搜索能把它们和 `remote/*.ts` 里的赋值、或和 Host 自己的声明连起来。这份重复就是重点，而它守的是两件不同的事，别混为一谈：

  1. **活服务面还在不在。** `checkPatchContract()` 只做 `Reflect.get(service, method)`，问的是 Host 某个发布是否改了名。改名的代价是一行 `dsh-waypoint: … is bypassed (…)` 日志，而不是静默的空操作。谁调它分两种：运行时组与文件组由 `index.ts` 的 `installChecked` 代查，`namespaces.ts`、`archive.ts`、`rename.ts` 自己调，catalog 与 file-references 由 `index.ts` 那处循环用 `REQUIRED_COMMAND_METHODS` / `REQUIRED_SKILL_CATALOG_METHODS` 驱动——**它们自己不调**。
  2. **安装器有没有真的赋值。** 上面那件事它**答不了**：删掉 `files.ts` 里一个 `readBytes` 赋值、把名字留在名单里，活服务照样暴露 `readBytes`，检查照样通过，而那个方法从此静默走本地实现——Settings 卡片还会显示 active。守这件事的是 `test/node/patch-contract-coverage.test.ts`：它用替身跑每个安装器，比对「装完之后哪些方法身份变了」与 `REQUIRED_*`，要求 `替换集 ∪ kept ∪ added === 名单`。`kept` 只用于 `subprocess.resolveExecutable`（要求在场但只换 `spawn`），`added` 只用于 `workspaceFiles.search`（老 Host 没有就新增）。**仍覆盖它的检查**：`test/node/patch-contract-coverage.test.ts`、`test/node/patch-contract-shape.test.ts`（`checkReplacementShape` 的同步/异步形状守卫）、`test/node/remote-terminal-controller.test.ts`（`PATCHED_TERMINAL_METHODS` 对 Host 生成的 typert 面）、`test/node/remote-agent-adapters.test.ts`。

- **浏览器侧刻意没有 `workspaceFiles` 代理。** Host 的 Typert Gateway 每次调用都解析一个 Remote 方法（`prepareInvocation` 里那句 `Reflect.get(receiver, method)`），所以 `remote/files.ts` 里的宿主侧 adapter 已经够得到原生树、文档预览与搜索。客户端代理观察不到那次解析，而且它只能把 base64 字符串递给 `readBytes` 的调用方，而不是契约承诺的 `Uint8Array`。`remote/files.ts` 的头注释写明了这套机制。

  这里要说实话：**「不存在代理」这件事本身没有任何测试看守**，也不可能有——删掉的是不存在的东西。真正被断言的是相邻的那一半，即宿主侧 adapter 交出来的是字节而不是线上 base64：`test/node/remote-agent-adapters.test.ts`（`instanceof Uint8Array`）与 `test/node/remote-fs.test.ts`。别把这四个名字都列上：`remote-routing-integration.test.ts` 里的 `readBytes` 只是替身桩，`host-api-root-path.test.ts` 的替身返回字符串 `data: ''`，两者都不证明字节形状。加回一个客户端代理会静默破坏行为而不触发任何测试，所以这一条是**评审判断**，不是检查。

- **`panel.css` 里的 `.dshwp-dot-connected` / `-connecting` / `-installing` / `-discovering` / `-error` / `-idle` 规则是运行时拼出来的**：`` `dshwp-dot-${host.phase}` ``，所以没有任何样式表文本搜索找得到它们。`src/hosts/types.ts` 里那个 phase 联合就是要跟着走的清单：它还包含 `disconnected`，那个**故意**没有规则，回落到基础圆点的中性色（`panel.css` 里那段注释说了原因）。端口转发的 phase 走同一个类，`listening` 在拼类名之前被改写成 `connected`，所以它借用那个颜色而不自己拥有一条规则。

  **仍覆盖它的检查**：`test/node/panel-class-coverage.test.ts` 把这件事双向锁住——`HOST_PHASES` 每个取值要么有规则、要么在允许清单里（`disconnected`，附理由，且断言它确实没有规则，避免条目变成陈旧的挡箭牌）；`panel.css` 里每条 `.dshwp-dot-*` 规则也必须能被某个联合值拼出来，phase 改名后遗留的孤儿规则会让它变红。它同时覆盖工作区三种状态的 `.dshwp-workspace-dot-*`。解析器先剥掉注释再读选择器，所以注释里提到的类名不会被当成规则。

  注意它**不**去渲染面板：`discovery-panel.test.ts` 只断言 `dot-idle` 与 `dot-error`（转发等待 vs 绑定失败），其余四个类在那里没有断言。

- **`client/locale.ts` 里的 `phase.*` 与 `detail.*` 键经两张字面量映射到达**：`client/panel-host-card.tsx` 里的 `PHASE_KEYS: Record<HostView['phase'], CopyKey>` 与 `DETAIL_KEYS: Record<HostDetail, CopyKey>`，所以一个被改名的 phase 或 detail 会让 `tsc` 失败，不只是让某个测试失败。**仍覆盖它的检查**：`test/client/i18n.test.ts` 还把 `HOST_PHASES` 与 `HOST_DETAILS` 在每个 key 表上跑一遍，正是这一步抓住了「加了一个新取值但没人给它写文案」。

- **`packages/local-plugin/package.json` 里的 `@deepseek-ai/dsh-*` 条目刻意同时出现在 `devDependencies` 与可选的 `peerDependencies` 里。** pnpm 会本地安装一个 peer，所以运行时 import 两条路都解析得到；peer 条目是打好的插件所声明的东西，而 `scripts/release/release-plugin.mjs` 在发布时把 `devDependencies` 丢掉（`devDependencies: undefined`），`scripts/build/build-client.mjs` 用 `@deepseek-ai/*` 这个通配把整个族留在 `external` 上。

  peer-only 的条目（不在本包 `devDependencies` 里）是下面这 8 条。**这张表由 `test/node/peer-partition.test.ts` 钉住**，不是靠人数：

  | peer-only 条目 | 说明 |
  |---|---|
  | `react` | 由 workspace 根 `devDependencies` 提供 |
  | `react-dom` | 同上 |
  | `@deepseek-ai/dsh-client-ui-renderer` | 同上（workspace 根提供） |
  | `@deepseek-ai/dsh-client-ui-settings` | 同上 |
  | `@deepseek-ai/dsh-client-ui-slots` | 同上 |
  | `@deepseek-ai/dsh-tools` | 同上 |
  | `@deepseek-ai/schemastery` | 由 workspace 根 `devDependencies` 提供，而 `src/config.ts` 里 `import z from '@deepseek-ai/schemastery'` 是**运行期**真实 import |
  | `@deepseek-ai/dsh-client-connection` | 出现在**任何** `devDependencies` 里都没有，从它的 peer 条目解析；源码只有 `import type {}` 两处（`src/index.ts`、`src/host-api/handler.ts`） |

  为什么这里写集合而不是条数：本页上一版写「6 条」，实际是 8 条，还漏了 `schemastery` 是运行期依赖。数字是个没人会重算的事实，所以它会安静地腐掉；集合现在有测试，加一条 peer 就必须在测试里声明它从哪里解析，否则变红。

  一条 peer 缺失是打包 bug；一条 dev 条目缺失可能什么都不会坏——所以一次绿的 typecheck **不是**「这条 dev 条目不需要」的证据。

- **`packages/local-plugin/test/types/dsh-user-questions-projection.d.ts` 没有任何 import。** 它唯一的引用是 `tsconfig.test.json` 里的一条 `paths`：把 `@deepseek-ai/dsh-user-questions/src/projection.ts` 映射到这份声明。`test/node/mirror-question-anchor.test.ts` 在运行时要 import 那个深层路径（`tsx` 负责剥类型），而 `tsc` 不能把 `node_modules` 里的源码拉进自己的 program。删掉这个文件，Node 侧的 `tsc -p tsconfig.test.json` 立刻失败。**仍覆盖它的检查**：`tsc -p tsconfig.test.json`，`pnpm typecheck` 的一部分。等 DSH 发布构建好的 `./projection` 之后，这个文件和那条 `paths` 一起删——只删一个会让另一半悬空。

- **`scripts/release/draw-icon.py` 没有被任何东西 import。** 它按手写脚本运行，产出被 git 跟踪的 `packages/local-plugin/icon-180.png`——插件市场的磁贴，市场条目按 URL 引用它、包里也发它。脚本是「这张图怎么来的」的唯一记录，所以改它要重跑，不要直接改 PNG，否则两者漂移后没人说得清哪个是权威。见 `AGENTS.md` 的「Committed assets and the scripts that produce them」。**仍覆盖它的检查**：无。这是一条必须靠人记住的条目，不是测试。

- **`@deepseek-ai/dsh-api-terminal-controller` 与 `@deepseek-ai/dsh-user-questions` 是仅有的两条不在 `peerDependenciesMeta.optional` 里的 `@deepseek-ai/dsh-*` peer。** `remote/terminal-controller.ts` import 控制器的类型并给它的服务打补丁，所以一个没有它的 profile 必须响亮地失败，而不是留一个没有终端服务的 Host。`mirror/service.ts` import `user-questions` 的类型（type-only），所以它的缺席弄断的是构建而不是运行时——但它同样是被要求的。**仍覆盖它的检查**：`test/node/peer-partition.test.ts` 把这两条钉成一张声明出来的清单（多一条或换一条都会变红），`test/node/remote-terminal-controller.test.ts` 则依赖控制器在现场。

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
