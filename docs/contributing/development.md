# 开发

这页写给在这个仓库里改代码的人，回答两件事：构建为什么必须排在类型检查前面，以及构建、检查、发布各脚本各自归在哪一格。机制本身在 [architecture.md](../internals/architecture.md)；测试工程与本地套件见下文，真实主机验收见 [acceptance.md](acceptance.md)。

## 本页导航

从「我要改一个文件」到「它在 CI 上被证明」之间的全部机械约定。

| 你要做什么 | 这节 |
|---|---|
| 先搞清楚目录为什么这样分 | [工作区布局](#工作区布局) → [由此得到的一条规则](#由此得到的一条规则) |
| 改完代码，想知道什么会自动拦住你 | [自动守卫](#自动守卫) |
| 跑构建 | [构建](#构建) |
| 找一个脚本 / 加一个脚本 | [scripts 目录](#scripts-目录) |
| 改了文档 | [文档门禁](#文档门禁)——四条约束，破一条 `pnpm typecheck` 就红 |
| 把本地构建装进 profile 试 | [把本地构建装进 profile](#把本地构建装进-profile) |
| 在这台 Windows 机器上装不上 | [Windows 上的 npm 与 pnpm](#windows-上的-npm-与-pnpm) |
| 发版前的三态判断 | [发布前的三态查询](#发布前的三态查询) |

## 工作区布局

这是一个 pnpm workspace。包之间用 `workspace:*` 互相引用，pnpm 把它链接成一条直通源目录的 junction：

```
packages/local-plugin/node_modules/@dsh-waypoint/installer -> ../../installer
```

链接解析到的是**包**，而 Node 与 TypeScript 读的仍是包的 `main` 与 `types` 字段，它们指向 `lib/`：

```json
{ "main": "lib/index.js", "types": "lib/types/index.d.ts" }
```

`lib/` 是构建产物，被 gitignore。

## 由此得到的一条规则

> 改了一个包的 `src`，在重新构建它之前，消费方看到的还是旧的东西。

省掉重建，消费方包的类型检查读到的是旧 bundle，于是报出：

```
error TS2305: Module '"@dsh-waypoint/installer"' has no exported member 'InstallerError'
```

……而那个符号在 `src` 里明明在。这条错误描述的是旧产物，不是你的改动，所以它会把你引到错的地方找。

下面两种做法都能避开：

```sh
pnpm build          # 重建全部
pnpm --filter @dsh-waypoint/installer build    # 只重建一个包
```

## 什么时候该写一个 check

`scripts/check/` 下每个脚本都是一次事故的纪念碑，而且每次事故带来的修法都是「再写一个检查，塞进 `pretypecheck` 链」。这条链每加一个检查的代价不是那 30 行，而是每个贡献者每次 `pnpm typecheck` 都多付一次全树扫描——当前有哪些检查以 `package.json` 的 `pretypecheck` 为准；生成出来的 shell 不在那条链上，`check-rendered-shell.mjs` 由 `check-rendered-shell.test.mjs` 在 `pnpm test` 里跑，CI 另有一步跑同一个脚本。所以在动手写之前，按这个顺序问：

1. **能不能让编译器说？** 联合类型到某个值的映射，写成 `Record<Union, X>`，加一个取值不写一行就是 `tsc` 报错——比测试更早、更准，而且重命名时测试要人跟着改，类型不用。范本是 `client/panel-host-card.tsx` 的 `PHASE_KEYS` 与 `client/panel-classes.ts`；反例是它之前那套「拼类名 + 用测试证明拼得全」，同一个问题被解决了两次，一次对一次错。
2. **能不能喂给真正的工具？** `check-rendered-shell.mjs` 把生成出来的 bash 交给 `bash -n` 与 shellcheck，而不是用正则猜它像不像 bash。能执行、能解析的，就别用文本匹配近似它。
3. **剩下的才写正则式 check。** 文档链接、私有成员引用、`as never`、裸 `/` 前缀——这些东西没有类型系统可依，只能按文本形态判断，那就写。但要知道它必然既漏报又误报，**文件头的例外清单就是它的漏报清单**，写清楚比写全更重要。

一条硬规则：**新 check 的模块注释第一句必须写出它防的是什么事故**，不是「校验 X 是否正确」。链上读代码的人需要先知道它为什么存在。

另一个方向同样成立：**能用类型系统表达的后果，不要退化成测试或一条「请记住」。** 第 1 条就是把后者提升成编译错误的方法。

## 自动守卫

`pnpm typecheck` 先跑 `scripts/check/check-workspace-libs.mjs`（通过 `pretypecheck` 钩子）。它把每个包已构建的 `main`/`types` 与其 `src` 下最新的文件比时间戳，不合格就带着可执行的提示停下，而不是让那条「旧产物」错误冒出来：

```
Workspace builds are out of date:
  @dsh-waypoint/installer  lib/index.js is stale
Run "pnpm build" (or build @dsh-waypoint/installer) before typechecking.
```

这个检查是时间戳启发式：它抓的是「改了但从没重建」这件真实会发生的事。它证明不了构建在语义上是最新的——那仍然由 `pnpm build` 负责。

新克隆的仓库上 **`pnpm build` 必须排在 `pnpm typecheck` 之前**，原因就在这里：包之间通过 `main`/`types` 相互引用，消费方的类型检查读的是陈旧 bundle。

## 构建

```sh
pnpm build      # 全部包，按依赖顺序
pnpm typecheck  # 旧产物守卫、scripts/ 的 checkJs、然后逐个包
pnpm test       # scripts/ 的测试，然后每个包自己的测试
pnpm verify     # build + test
```

`pnpm typecheck` 与 `pnpm test` 刻意是**根**脚本：`pnpm -r` 不含根包，所以 `pnpm -r typecheck` 会把 `scripts/` 整个跳过。CI 跑的就是根形式（`.github/workflows/ci.yml`）。

## 测试目录与工程

`packages/local-plugin/test/` 按执行世界切分：`test/node/` 放 import 闭包停在本机这一侧的用例，`test/client/` 放闭包伸到 `src/client` DOM 层的用例，`test/support/` 放两边共用的 fixture 与 harness（不放用例），`test/types/` 放依赖深层 import 需要的 ambient 声明。其余三个包各有一个 `test/` 目录。`scripts/check/check-test-projects.mjs` 在 `pretypecheck` 中检查每个 `*.test.ts` 落在正确的工程里，且工程被包自己的 `typecheck` 执行；具体包含规则写在 `AGENTS.md` 的 Test files 一段。平台跳过的用例以 `pnpm test` 每次打印的跳过原因为准，不在这里抄清单。

## 渲染出来的 shell 怎么被校验

`packages/installer` 用 TypeScript 模板字符串生成 bash。`bash -n` 这一半由 `scripts/check/check-rendered-shell.test.mjs` 在 `pnpm test` 中驱动 `check-rendered-shell.mjs` 运行，解析而不执行，能抓住未配对的 `case`、未闭合的引号与被插值掉的 `$(…)`；`shellcheck` 是第二道门，由 CI 的 `Rendered shell (shellcheck)` 步骤直接运行同一个脚本。本地 `pnpm test` 并不直接调用这个脚本：测试会报告 `shellcheck` 是否可用，装了工具时也不把它的发现当作阻塞项——只有 CI 那一步和直接执行该脚本才让 shellcheck 的发现失败。工具不可用时这一半跳过并单独打印，不等同于零发现。两道门都看不见 heredoc 与控制流语义，所以行为问题仍由安装器测试与真实主机覆盖。

## scripts 目录

构建、发布与检查工具。几乎全是普通 `.mjs`，这样包的 `build` 脚本不需要 TypeScript loader 也能跑它（两个例外是 TypeScript：`scripts/test/listen.ts` 与被它 import 的测试）；`scripts/tsconfig.json` 用 `allowJs` + `checkJs` 把整个目录纳入类型检查——不用改写成 `.ts`，而 `noUnusedLocals` 照样生效。

脚本按**你在什么时候伸手去拿它**分组。做决策的脚本旁边有一个 `*.test.mjs`，实际有哪些以 `scripts/**/*.test.mjs` 的磁盘文件为准；只负责把别的脚本串起来的没有，也没有哪个检查强制这条规则。

| 目录 | 把文件放到这里的那条规则 |
|---|---|
| `lib/` | 无副作用，且被多个脚本 import。求值时这里的任何东西都不写盘。 |
| `build/` | 产出 `lib/` 或打 tarball；也包括清理这些产物。 |
| `check/` | 读树并失败；不产出任何东西。 |
| `release/` | 产出或发布会被提交、被上传、或进 npm 的制品；适配新 DSH 版本的 `adapt/` 也在这里。 |
| `dev/` | 改这台机器：往 profile 装东西、重钉依赖版本。 |
| `test/` | 起一个真实的 DSH host，或把验收脚本需要的 DSH 模块闭包抽出来。 |
| `acceptance/` | 真实主机 harness：认证、驱动、verb 注册表（`verbs/`）、场景与 suite（[acceptance.md](acceptance.md)）。 |

`lib/`——共享模块：

| 脚本 | 做什么 |
|---|---|
| `paths.mjs` | 共享的 `repoRoot`、`posix` 与 manifest 读取 |
| `args.mjs` | 共享的 `--flag value` 解析（`run.mjs` 与 `suite.mjs`） |
| `entry.mjs` | 脚本入口判据 `isMain(import.meta.url)` |
| `source-files.mjs` | 校验脚本共用的源文件遍历 |
| `package-manager.mjs` | 解析出可 spawn 的 npm/pnpm（Windows 的 `.cmd` 问题） |
| `dsh-runtime.mjs` | 解析可 spawn 的 `dsh`——CLI，或 `ELECTRON_RUN_AS_NODE` 下的桌面应用 |
| `env-store.mjs` | 读 Windows 机器级/用户级环境变量里的值（`NPM_TOKEN` 那个场景） |
| `agent-version.mjs` | 两端 agent 打包器共同匹配的 `AGENT_VERSION` 声明，`dev-version` 会改写它 |
| `dev-version.mjs` | 两个打包器都会盖的 `-dev-<stamp>-<random>` 版本戳 |
| `dev-install.mjs` | 开发安装交给 profile 的那条按 profile 固定的暂存路径 |
| `build-verification.mjs` | 核对打好包的制品与 profile 里实际装上的那一份是不是同一个构建，不信 manifest 里的版本号 |
| `dsh-version.mjs` | 测试版 DSH 版本写在哪里的站点表、与 CI 的 `DSH_TARGET` 的比对，以及 `bump` 的就地改写 |
| `dsh-release.mjs` | 适配新 DSH 版本的纯判断（文案、支持范围、方法形状、签名表映射），可离线测试 |
| `tarball-path.mjs` | 「tarball 路径只走 stdout，别的都不走」这条契约与它的解析器 |
| `npm-pack.mjs` | 两个打包器共用的 `npm pack` 调用与 `--out` 解析 |
| `registry.mjs` | 「这个版本发了吗」的三态答案：`published` / `absent` / `unknown`（见[发布前的三态查询](#发布前的三态查询)） |

`build/`——产物：

| 脚本 | 做什么 |
|---|---|
| `build-host.mjs` | 把 host 入口打成单个自包含 ESM 文件（`--entry`、`--out`、`--cli`） |
| `build-client.mjs` | 把浏览器入口打成 `window.__ModuleLoader__` 闭包工厂制品 |
| `package-agent.mjs` | 把远端 agent 打进 `packages/local-plugin/assets/` |
| `clean.mjs` | 删除 `packages/*/lib`（`--dry-run`、`--keep-tracked`） |

`check/`——校验：

| 脚本 | 做什么 |
|---|---|
| `check-workspace-libs.mjs` | 包的 `lib/` 缺失或比 `src` 旧时失败 |
| `check-test-projects.mjs` | `local-plugin` 的 `*.test.ts` 落在 `test/node/` 与 `test/client/` 之外时失败；其余三个包缺少覆盖其 `test/` 的 `tsconfig.test.json`（或该工程未被包自己的 `typecheck` 执行）时失败 |
| `check-docs-links.mjs` | 文档里的相对链接或 `page.md#anchor` 片段解析不到时失败；`README.md`、`README.zh.md` 或 `docs/README.md` 不再链接 `docs/` 下的某页时失败；用行号指代码时失败（规则见[文档门禁](#文档门禁)） |
| `check-dsh-version.mjs` | `DSH_TARGET` 与所有必须跟着它走的站点（默认值、支持矩阵、示例、文档）有一处不一致，或某个站点的形状匹配不到时失败；站点表在 `lib/dsh-version.mjs` |
| `check-limit-duplication.mjs` | 同一个上限常量在 `local-plugin/src` 与 `remote-agent/src` 两边各声明一份时失败：应导出到 `@dsh-waypoint/protocol` 由两边共同 import |
| `check-path-decisions.mjs` | 在 `mirror/anchor-path.ts` 之外用裸 `/` 前缀判断来决定路径命名空间时失败（这条许可不再被使用时也失败） |
| `check-doc-symbols.mjs` | 文档**与源码注释**里 `` `#member` `` 形式的引用点名了一个不存在的成员时失败（链接门禁只认 markdown 链接，看不见这种写法；两处共用同一份成员集合） |
| `check-rendered-shell.mjs` | 渲染出的 bash 过不了 `bash -n` 时失败，shellcheck 有发现时也失败；挂在 `pnpm test` 的 `check-rendered-shell.test.mjs` 后面，另由 CI 的 `Rendered shell (shellcheck)` 步骤直接运行（规则见[渲染出来的 shell 怎么被校验](#渲染出来的-shell-怎么被校验)） |
| `check-type-assertions.mjs` | 生产代码里出现类型断言时失败（写死的类型谎话绕过了检查，`as const` 这类白名单除外） |
| `check-forge-surface.mjs` | 官方 Forge 包生成的 host descriptor 与协议 `FORGE_PANEL_METHODS` 的允许清单双向不一致时失败（缺包、缺 manifest 或生成制品也是失败，不算跳过） |
| `protocol-surface.mjs` | 重算 `docs/internals/protocol.md` 公布的导出清单（`protocol-surface.test.mjs` 是报警器） |

`release/`——制品：

| 脚本 | 做什么 |
|---|---|
| `release-plugin.mjs` | 打可安装的插件 tarball（`--out` 换目录）；只在 stdout 打印它的路径 |
| `adapt/adapt-dsh.mjs` | 适配新 DSH 版本：`check` 做机械检查，`bump` 搬基线；registry 检查与 probe 在 `adapt/registry-probe.mjs`，判断项留给人或 agent（见 [adapting-to-dsh-releases.md](adapting-to-dsh-releases.md)） |
| `release-preflight.mjs` | 发布前必须通过的每一项检查 |
| `release-notes.mjs` | 打印 CHANGELOG 里当前版本那一节 |
| `publish-local.mjs` | 发布到 npm，并逐个验证 tarball 可下载 |
| `screenshots.mjs` | 抓插件市场截图（手工跑；需要可达主机、活着的 agent、能用的远端模型，以及 Chromium） |
| `draw-icon.py` | 画 `packages/local-plugin/icon-180.png`（手工跑；需要 Pillow） |
| `draw-og.py` | 画 `docs/assets/og-card.png`，GitHub 社交预览图（手工跑；需要 Pillow） |

`dev/`——这台机器：

| 脚本 | 做什么 |
|---|---|
| `install-local.mjs` | 构建、打包并装进本地 profile，包括保留的 `desktop` 那个 |
| `pin-dsh-overrides.mjs` | 把所有 DSH 包重钉到一个目标版本（CI 用） |
| `capture-stock-shapes.mjs` | 把钉住的 DSH 发布装进临时目录，量出被替换方法的原型形状，产出或 `--check` 对照 `remote/patch-contract.ts` 的签名表（需要网络，手工跑） |
| `provision-host-agent.mjs` | 经 `provisionRemoteAgent` 把本 checkout 的 agent 换到测试主机上，读 `WP_PROVISION_*` 环境变量；不手改 profile |

`test/`——集成：

| 脚本 | 做什么 |
|---|---|
| `scripts/test/test-sandbox.mjs` | 构建、打包并装进一个隔离的 `DSH_HOME`，起那个 DSH Web，打印带 token 的 URL |
| `scripts/test/keep-alive.mjs` | 每个包的 `test` 脚本都会 import 的预载，好让产品故意 `unref` 的定时器仍然触发 |
| `scripts/test/extract-dsh-modules.mjs` | 从 `app.asar`（或普通 `node_modules`）里把 DSH 模块闭包抽出来给验收脚本用 |

`acceptance/`——真实主机 harness。`run.mjs` 跑一个场景，`suite.mjs` 跑全部，`env.mjs` 认证主机，`verbs/verbs.mjs`、`verbs/ui-verbs.mjs`、`verbs/forward-verbs.mjs`、`verbs/fault-verbs.mjs`、`verbs/model-fixture-verbs.mjs`、`verbs/local-model-verbs.mjs` 是 verb 注册表（共用的 `requireApi`、轮询与远端路径助手在 `verbs/verb-context.mjs`），`local-scripted-model.mjs` 是进程内的脚本化模型端点，`session-events.mjs` 读快照事件计数，`checks.mjs`/`evidence.mjs` 判定期望与引用，`redact.mjs` 把密钥挡在制品之外，`build.mjs` 让每次运行先构建打包并冻结一份制品快照，`package-contract.mjs` 检查归档的打包契约与其新鲜度，`remote-cleanup.mjs` 在结束时回收自己部署的一次性远端 home，`scenarios.lock.mjs` 计算并核对场景哈希，`drivers/host.mjs` 起一次性 host，`drivers/page.mjs` 决定页面由哪个宿主渲染，`drivers/desktop.mjs` 起一次性桌面应用（各自独立的 `DSH_HOME` 与 `--user-data-dir`），`desktop.mjs` 是那个经 DevTools 协议连窗口的连接器。`scenarios/` 放场景文件，`scenarios.lock.json` 放它们的哈希。它在 [acceptance.md](acceptance.md) 里描述，需要一台可达的 SSH 主机。

`pnpm test:scripts` 跑 `node --import tsx --test "scripts/**/*.test.mjs" "scripts/**/*.test.ts"`。引号是必须的：让 shell 看见星号在 POSIX 上可行，在 `cmd.exe` 下不行——它会把星号原样传过去，所以由 Node 自己展开。

删构建产物不总是无害的：一个 git 仍**跟踪**的 `lib/` 文件会以「删除」出现在下一次提交里。所以 `node scripts/build/clean.mjs` 在这种事要发生时会警告，`--keep-tracked` 只删未跟踪的文件，`--dry-run` 打印它打算删什么。

每个包的构建脚本用的是普通参数，不是 POSIX 的环境变量前缀：

```sh
node ../../scripts/build/build-host.mjs --entry src/bin.ts --out lib/cli.js --cli
```

这种写法在 Windows 上也成立，而 npm 用的那个 shell 并不认识 `VAR=1 command`。`scripts/build/build-host.mjs` 仍然认 `DSH_WAYPOINT_HOST_ENTRY`、`DSH_WAYPOINT_HOST_OUT` 与 `DSH_WAYPOINT_CLI`，给那些设置它们的调用方用；显式参数优先。

## 发布前的三态查询

「这个版本发了吗」有三个答案，不是两个：`published`、`absent`，以及 `unknown`——**没能问成**。`npm view` 对后两种都非零退出：`E404` 是版本真的不存在，而拒掉的代理、过期的 token、`EAI_AGAIN`、超时同样非零。谁把 `catch` 一律读成「没发布」，就会在一条晃了一下的网络上走上发布，而 npm 拒绝覆盖同名版本——报错出现在操作者已经做完那件危险事之后。空 stderr 不算 absence：命令失败了却什么都没说，是「没问到」，不是「没有」。

所以 `scripts/lib/registry.mjs` 是这条判定的唯一一份，`release-preflight.mjs` 与 `publish-local.mjs` 都从它 import，两者不会对同一次失败给出不同读法。`publish-local.mjs` 消费三态：`published` 跳过（幂等重跑）、`absent` 继续发布、`unknown` **立即中止**并原样打印 stderr，退出码是 `UNVERIFIED_EXIT`（3）——与 1 分开，因为 1 意思是「重跑一次」，而这个意思是不许自动重跑。`dist.tarball` 的查询同理：问不到就是问不到，等它自行传播只会把一个连不上的 registry 报成坏掉的发布。

## 文档门禁

`scripts/check/check-docs-links.mjs` 同样跑在 `pretypecheck` 里。完整的门禁顺序写在 `package.json` 的 `pretypecheck` 脚本里，以那里为准（本页不再抄一遍，因为新增或删掉一个 check 时这份拷贝不会跟着变）。它读树、不写盘，退出码就是结论：有问题时逐条打印 `文件:行 → 目标（原因）`，一条问题都没有时打印 `docs links: N documents, M links and anchors resolve`。

它守四条约束，任一条破了 `pnpm typecheck` 就红：

1. **`docs/` 下每个 `.md` 都必须被 `README.md`、`README.zh.md` 与 `docs/README.md` 同时链接。** 缺一页就是「新页面发出去却没人找得到」，而这正是 `AGENTS.md` 说「`README.md` 列出每一篇文档」的那句断言的机器版本。三个索引文件写在 `INDEX_DOCUMENTS` 里，别只改一边。
2. **相对链接与 `page.md#anchor` 片段必须解析。** 目标文件必须存在；带锚点时，锚点按 GitHub 的 slug 规则去对目标文件自己的标题。规则是：小写 → 去掉反引号 → 丢掉所有不是「字母/数字/空格/`_`/`-`」的字符 → 每个空格变一个 `-`。用 `\p{L}` 而不是 ASCII 是刻意的：中文标题要保留。**一个空格变一个连字符，而不是把连续空格压成一个**——标点两边的空格去掉后会留下两个空格，GitHub 的 slugger 在那里就留 `--`。所以带标点的中文标题，别凭直觉拼锚点。
3. **被链接的 markdown 必须落在扫描范围内**（`docs/` 或 `.github/`，或 `ROOT_DOCUMENTS` 白名单里的根文件）。一个没人扫的 markdown 文件没有锚点表，指向它的锚点无法验证；改写这句限制之前，那种「改了标题、链接静默通过」的漏洞就还在。
4. **不许用行号指代码。** 完整路径带行号、或只写一个裸行号的两种拼法都算错误：

   ```text
   packages/local-plugin/src/mirror/service.ts:123    ← 会被门禁拒绝
   `:123`                                             ← 同上，它指回上一个文件
   ```

   理由是它会漂：页面写下的数字没人校验，一次重构就把代码挪走而数字留下。符号名才是重构后仍然成立的东西，所以**写名字，别写数字**。`CHANGELOG.md` 豁免：历史条目描述的是那次发布时的树，改它的数字等于改历史。

扫描范围是 `ROOT_DOCUMENTS` 里的根文件（两个 README、`AGENTS.md`、`CONTRIBUTING.md`、`SECURITY.md`、`RELEASING.md`、`THIRD_PARTY_NOTICES.md`、`CHANGELOG.md`）、`docs/` 与 `.github/` 的全部 markdown，加上每个包的 `README.md`。围栏代码块里的内容是示例，不算引用——而围栏是被替换成空格而不是删掉的，所以报出来的行号就是文件里的真实行号。

四条实用推论：

- **改标题就是改 API。** 重命名一个二级标题会让所有指向它的链接同时失效，而没有任何类型检查能提前告诉你。
- **`CHANGELOG.md` 里的链接同样要能落地**：历史条目里的一条坏链接仍然指向 404。
- **中文页面之间互链时，锚点照抄目标页标题的 slug**，不要自己翻译。
- **指代码写符号名，不写行号**（第 4 条）。`#poll`、`renderSystemdUnit`、`MIRROR_VERSION` 这类名字在重构后仍然可搜到，行号不会。

## 把本地构建装进 profile

```sh
node scripts/build/package-agent.mjs             # 远端 agent，dsh-waypoint-agent-3.0.0-dev-<stamp>-<rand>.tgz
node scripts/release/release-plugin.mjs            # dsh-waypoint-3.0.0-dev-<stamp>-<rand>.tgz
node scripts/release/release-plugin.mjs --release  # dsh-waypoint-3.0.0.tgz，用于发布
node scripts/release/release-plugin.mjs --out /tmp/pack  # 打包到包目录之外
```

两个打包器默认都盖一个唯一的预发布版本，也都接受 `--release` 以保留 manifest 里的版本。`pnpm add file:….tgz` 与 `dsh plugin add ….tgz` 判断要不要换，靠的是依赖版本与登记下来的 tarball 完整性：版本号固定时，同一路径下重建的 tarball 不会动 profile 里已经解开的文件，于是插件——或远端 profile 里的那个 agent——看起来已经装好，实际还在跑上一份代码。每次构建一个新版本串，替换就是无条件的。开发构建还会删掉更旧的 `-dev-` tarball，因为每次跑都产出一个新名字。

agent 这一侧更绕，因为一个过期的 agent `cordis.patch.yml` 会在不报错的情况下改变行为：重新部署会再挂上一个同版本的 bundle，而旧 patch 继续禁着 `dsh-api-remotes`，于是远端 Web UI 起来就是 `Failed to load plugins`。给版本盖戳，才是让修好的 patch 真正到达远端 profile 的那一步；`package-agent.mjs` 还会把打进去的 bundle 里那个 `AGENT_VERSION` 字面量改写成盖过戳的版本，让 agent 报出来的就是它自己。

远端部署装的是上传上去的 tarball，永远不是注册表里的包。按版本解析的安装，在「已发布包与本地构建版本号相同」时会被判为已满足，什么都不会换。上传的包带着新鲜的开发版本号，于是每次跑的依赖 spec 都不同，替换被强制发生。

**上传路径是持久的，不是临时的**：`<remoteDshHome>/waypoint-agent/agent-package.tgz`，就在 `agent.json` 旁边。pnpm 把这条路径作为 `file:` spec 记进 profile 的 `pnpm-lock.yaml`，而这条记录活得比安装久，所以一个可回收的位置会弄坏之后每一次部署——pnpm 先解析旧 spec，在一个永远回不来的文件上 ENOENT，根本轮不到它去看这次跑刚上传的包。一个固定名字意味着永远有一个文件在，每次部署把它覆盖掉。这个目录由「报告自己绝对路径」的同一条远端命令创建，因为 `dshHome` 可能是 `~/.dsh`，只有远端 shell 能展开它。

由旧构建部署过的 profile 里仍记着一个 `/tmp/dsh-waypoint-agent-*.tgz` 路径。在远端 profile 目录里清一次，然后从主机卡片重新部署：

```sh
node -e "const f='package.json',m=require('./'+f);delete m.dependencies['dsh-waypoint-agent'];require('fs').writeFileSync(f,JSON.stringify(m,null,2)+'\\n')"
rm -f pnpm-lock.yaml
```

本地对应的情形是 `--repair` 的活：`install-local.mjs` 每次安装后都把记录读回来，发现还指着不可能回来的文件就带着那条指令停下，而不是让 pnpm 去失败。

这里刻意没有 `dsh plugin remove` 这一步。在一个装了很多插件的 profile 上，它改完 manifest 会卡在 pnpm 里（实测：九分钟无输出，被超时杀掉），留下写了一半的 `package.json`。再 `add` 一个不同的 spec 就能自然替换掉。

### 装好的 tarball 必须活得比 checkout 久

`dsh plugin add` 把它拿到的 spec 记进 profile 的 `package.json` 与 `pnpm-lock.yaml`，而 pnpm 在需要重新落盘这个包时会解析那条记录——包括插件市场发起的安装。所以一个 checkout 内的路径，恰好工作到 checkout 被删除为止。下一次开发打包自己就够了：`release-plugin.mjs` 会删掉刚写的那个旁边的旧 `-dev-` tarball，而一个已装好的 profile 正指着那个。这条约束必须存在的原因，见 `scripts/dev/install-local.mjs` 与 `tests` 对 profile tarball 记录的断言。

让它特别难认的是它不立刻失败。热的 pnpm store 不读 tarball 直接答「已经解开过」，于是 profile 继续工作——已经加载的插件也继续工作。第一次必须重新取文件的安装——换 store、profile 被拷到别的机器或重置、store 被 prune——才失败：

```
ERR_PNPM_TARBALL_READ_LOCAL_TARBALL
  Failed to read local tarball …/.agents/worktrees/<name>/packages/local-plugin/dsh-waypoint-1.2.0-dev-<stamp>-<rand>.tgz: (os error 2)
```

那条消息里没有一个字提到是哪个开发安装写下了这个路径，用户看到的是「插件市场装不上任何东西」。

所以 `scripts/dev/install-local.mjs` 把 tarball 打进一个临时目录（`--out`，事后删掉），并在安装前把构建暂存到按 profile 固定的路径：

```
<DSH_HOME>/waypoint-dev/<profile>/dsh-waypoint.tgz
```

按 profile 分，所以一个 profile 的记录永远不会被指到另一个 profile 的构建上；名字固定，所以记录在反复重建之间始终可解析——与上面远端 agent 的 `agent-package.tgz` 同一个理由。tarball 里 `-dev-<stamp>` 那个版本每次构建仍在变，而版本加完整性才是让 pnpm 替换已解开文件的东西。`scripts/test/test-sandbox.mjs` 出于同样的理由在自己的 `TEST_DSH_HOME` 下暂存。

一个早先装好的 profile 保留它记下的那个路径。如果那个文件已经没了，安装会在构建之前停下并让你用 `--repair`；`--repair` 把这条依赖从 manifest 里删掉，lockfile 其余部分不动——pnpm 会给一个 manifest 不再声明的依赖剪掉 importer 条目。在「DSH 的插件管理器拒绝 `add` 一个 profile 已经声明的包」的那个版本上（#896），`--repair` 也是唯一入口，因为它先删掉那条声明。每次安装之后脚本都把记录读回来，还指着 checkout 就失败。

tarball 路径只往 stdout 打，别的都不打，因为调用方是这么消费的：`TARBALL="$(node scripts/release/release-plugin.mjs)"`。进度全走 stderr。`scripts/dev/install-local.mjs` 与 `scripts/test/test-sandbox.mjs` 也各自把构建输出留在 stderr，同一个理由：让 pnpm 继承 stdout，会把 32 行构建日志塞到调用方正在捕获的那个路径前面。`install-local.mjs` 自己打印的是**暂存后**的路径，不是打包出来的那个，因为 profile 装的是暂存的那份。

保留的 `desktop` profile 需要一条刻意不同的安装路径：

- `dsh plugin --profile desktop …` 会被拒绝，理由是 `managed exclusively by the Electron application`。拒绝发生在启动器 `bin` 里的 `rejectElectronProfile`，在参数解析阶段；能放行它的那个开关（`manageDesktopProfile`）是导出函数 `runCli` 的进程内参数，没有任何命令行选项或环境变量能设置它。
- 但它**能**从代码到达。`runCli(options)` 是导出的，并且解构了那个开关，所以 `scripts/dev/install-local.mjs` import 它并传入 `manageDesktopProfile: true`。安装随后走 Host 自己的 `runProfilePnpm`：`package.json` 上的文件锁、兼容性预检、`pnpm add`，以及把包追加进 `dsh.profile.bundles` 的 `reconcile` 那一趟。没有任何东西被重写，也没有任何锁被绕过——那道守卫防的是第二个进程和应用的写入抢跑，而那个锁正是真正把它们串起来的东西。
- 普通 Node **读不进 `app.asar`**：对一条应用运行时读得好好的路径，`fs.existsSync` 返回 false；一个裸 Windows 路径还会被 `import` 以 `ERR_UNSUPPORTED_ESM_URL_SCHEME` 拒绝。所以脚本带着 `ELECTRON_RUN_AS_NODE=1` 用应用自己的二进制重跑自己，并通过 `file://` URL import CLI。暂存好的 tarball 通过 `DSH_INSTALL_TARBALL` 传过去——它已经打好并暂存过，好让子进程直接装它而不是再构建一遍——因为从那个运行时里 spawn pnpm 在 Windows 上会以本页下一节描述的方式失败。
- 运行中的 Host 会一直占着已加载的插件文件，而 pnpm 靠重命名目录来换包。这会表现为对某个依赖的 `EPERM`，跟正在装的插件没有关系。退出应用、安装、再打开。

`plugin_manager` 工具在会话内部驱动同一套 Host 侧安装，已经有一个会话在跑时这是对的选择。改动无法热应用时它报 `nextStep`，而不是声称成功，于是调用方能说清用户要做什么。

`dsh plugin add` 在它管理的每个 profile 上都能处理 bundle 注册，包括 `desktop`：`runProfilePnpm` 会调用同一个 `reconcile` 步骤，把新包追加进 `dsh.profile.bundles`。在 profile 目录里手写一条 `pnpm add` **不会**，那才是有时需要手工把包加进 `bundles` 的那种情形。

## Windows 上的 npm 与 pnpm

在 Windows 上，`PATH` 上的 `npm` 与 `pnpm` 是 `.cmd` shim。`child_process` 不带 shell 就 spawn 不了它们（`spawn('npm')` 给你 `ENOENT`，`spawn('npm.cmd')` 给你 `EINVAL`），而 `shell: true` 会把参数原样丢给 `cmd.exe` 而不转义。

所以构建工具在运行中的 Node 安装旁边解析真正的入口：

- npm → `node <node dir>/node_modules/npm/bin/npm-cli.js`
- pnpm → Windows 上是 `<node dir>/node_modules/pnpm/pnpm.exe`，其它平台是
  `node <node dir>/node_modules/pnpm/bin/pnpm.cjs`

这套逻辑在构建脚本（纯 JavaScript）一侧是 `scripts/lib/package-manager.mjs`，在安装器一侧是 `packages/installer/src/npm.ts`。两边都找不到入口时回落到裸命令名，所以 POSIX 系统的行为一点没变。两半各有自己的测试：`packages/installer/test/npm.test.ts` 与 `scripts/lib/package-manager.test.mjs`。

相关页：[architecture.md](../internals/architecture.md)、[acceptance.md](acceptance.md)、[adapting-to-dsh-releases.md](adapting-to-dsh-releases.md)
