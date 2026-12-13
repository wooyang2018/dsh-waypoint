# 测试

这页写给在这个仓库里验证行为的人，回答一个问题：从最便宜的层到真实主机，每一层能证明什么、不能证明什么。开始任何端到端运行之前，先读[在真实主机上跑](#在真实主机上跑)——那里有三种失败，长得跟本插件的 bug 一模一样。

## 本页怎么用

从最便宜的一层读到最贵的一层。判断「这个行为该在哪一层证明」时，规则是**先用能真正证明它的最高层**，不行才往下走。

| 层次 | 节 | 证明什么 |
|---|---|---|
| 单元 / 客户端 | [目录](#目录) · [自动化套件](#自动化套件) | 契约与接线，不需要主机 |
| 平台缺口 | [这台机器证明不了的东西](#这台机器证明不了的东西) | 你本地绿了但实际没跑的那些用例 |
| CI | [CI 跑什么](#ci-跑什么) | 三个 job 各守什么，以及 `scripts/` 只在 ubuntu 上有证据 |
| 真实主机 | [在真实主机上跑](#在真实主机上跑) | 跑之前必须知道的三类失败 |
| 回归 | [端口转发](#端口转发) · [镜像回归](#镜像回归) · [镜像会话里的压缩](#镜像会话里的压缩) | 几个曾经坏过、现在有专门检查的地方 |

## 目录

- [测试工作区可见性](#测试工作区可见性)
- [自动化套件](#自动化套件)
- [在真实主机上跑](#在真实主机上跑)
- [端口转发](#端口转发)
- [镜像回归](#镜像回归)
- [审查与变更面](#审查与变更面)
- [镜像会话里的压缩](#镜像会话里的压缩)

## 测试工作区可见性

这个仓库用一个**只给测试用的清单**把开发工作区挡在桌面侧边栏之外。它不是设置项，也不是 agent 工具。

清单只存在于测试用的 DSH home 里：

```text
$DSH_HOME/waypoint/test-visibility.json
```

```json
{
  "hiddenPaths": ["/tmp/dsh-waypoint-tests"],
  "hiddenWorkspaceIds": ["remote-workspace-id"]
}
```

本地插件在镜像对账时读它。

### 用哪一种写法

- **不需要桌面 UI 的后端/API/协议测试** —— 在创建远端工作区**之前**把路径写进 `hiddenPaths`。远端工作区与它的会话照旧存在，但本地不注册工作区、不注册镜像会话，于是侧边栏里什么都看不到。

- **必须看见会话的 UI/端到端测试** —— 正常创建工作区并跑测试，跑完再把它的远端工作区 id（或精确路径）加进清单。插件会把本地镜像会话归档、把本地工作区那一行移除。远端数据与本地会话日志都留着，供事后复核。

### 为了复核而恢复

把路径/id 从清单里删掉。下一轮同步时插件会取消归档本地镜像会话，并从远端日志重建本地工作区。

整个过程不涉及任何 UI 控件，也不涉及任何 agent 工具。清单只存在于测试 profile 里；正常 profile 没有这个文件，镜像远端工作区照常。

## 自动化套件

永远不要拿主 DSH profile 或生产环境的远端 `~/.dsh` 做测试。隔离环境会在一个全新的临时 `DSH_HOME` 里构建并安装，然后打印它的 URL：

```sh
node scripts/test/test-sandbox.mjs
```

它会一直占着前台直到 `Ctrl-C`：它拥有自己起的那个 `dsh web` 子进程，所以一次被丢下的运行会让该 profile 的端口与状态文件继续活着，也就是 [operations.md](../usage/operations.md) §12 警告过的「两个 `dsh web` 写同一个 `agent.json`」。

在走到那一步之前它会把一次运行该做的事做完：`pnpm install` 与 `pnpm -r build`，用 `release-plugin.mjs --out <临时目录>` 打包插件，把 tarball 暂存到临时 DSH home 下，装进 profile，并预写测试可见性清单，让这次运行自己的工作区永远到不了侧边栏。`TEST_DSH_HOME` 选 home，`PROFILE` 选 profile，`PORT` 选 host 端口。

假主机替身证明不了这个插件：它只能证明插件被一个替身满足了，而 `scripts/e2e-review/` 的 harness 当场找到两个假件全都放过的缺陷。覆盖由 [acceptance.md](acceptance.md) 承接：那边的 `ui` 驱动起同一个隔离 host，对着一台**真实**的 SSH 目标跑，其迁移表还逐条写明每个行为今天归哪个场景。仍未覆盖的部分写在那张表里，不写在这里，因为那张表才是会变的东西。

### 测试分层

`packages/local-plugin/test/` 按执行世界切分，而**目录本身**就是 `pnpm typecheck` 读的东西：

| 目录 | 工程 | 什么该放这里 |
|---|---|---|
| `test/node/` | `tsconfig.test.json`（基础 Node 库） | import 闭包停在本机这一侧的测试 |
| `test/client/` | `tsconfig.test.dom.json`（**client** 配置） | import 闭包伸到 `src/client` 那层 DOM 的测试 |
| `test/support/` | 被 Node 工程 `include` | fixture 与 harness；**永远不放测试用例** |
| `test/types/` | 通过 `paths` | 某个依赖的深层 import 需要的 ambient 声明 |

新测试的归属由它的 import 决定：如果 Node 工程报了一个 DOM 名字，那就是文件放错了目录，而不是缺一个库。给 Node 工程开 `lib: DOM` 会把这唯一一道「host 代码里不许出现 `document`」的守卫变成绿灯。`test/client/` 只是类型检查上的切分，不是运行时切分：那些测试仍然在 Node 下执行，所以放在那里的测试运行时不能碰 `document`。

`test/support/` 现在共 10 个文件，其中 6 个是 `*-fixture.ts`（`client-bundle-fixture`、`host-service-fixture`、`mirror-fixture`、`mirrored-namespace-fixture`、`session-queue-fixture`、`workspace-removal-fixture`），另外四个是两个 host 替身（`host-double.ts`、`client-bundle-guard.ts`）、一个 harness（`question-bridge-harness.ts`）与一份簿记（`archive-bookkeeping.ts`）。只有 Node 一侧 import 它们，所以它们由 `tsconfig.test.json` 按基础（Node）库检查——一个替身的形状与其服务漂移时，构建就红。

`scripts/check/check-test-projects.mjs` 在 `pnpm typecheck` 里失败的情形分两类。

`local-plugin` 是**按世界切分**的：某个 `*.test.ts` 落在 `test/node/` 与 `test/client/` 之外；一个测试文件都没有；某个工程的 `include` 不再命名它读的那个世界。最后一种是**两边都绿、无人检查**的那种失败模式。runner 的 glob 是 `test/**/*.test.ts`，与门禁同形。

其余三个库包（`protocol`、`remote-agent`、`installer`）是**单 `test/` 目录**的形状：它们各须有一个 `tsconfig.test.json`，其 program 覆盖该目录下每一个 `*.test.ts`，且该工程必须真的被包自己的 `typecheck` 脚本执行——一个没人跑过的工程和没有工程是同一种绿灯（这三包曾经只 `include: ["src"]`，代价见 [pitfalls.md](pitfalls.md#36-个测试文件从未进过任何-tsc-program)）。注意它们必须在 `include` 里同时带上 `src`：只写 `test` 会让 `src/index.ts` 的 `declare module` 增强不在程序内，于是 `ctx.webServer` 凭空不见了。

套件在 `node --import tsx --test "test/**/*.test.ts"` 下跑。`tsx` 是承重的：`test/node/mirror-question-anchor.test.ts` import 了 `@deepseek-ai/dsh-user-questions/src/projection.ts`，而 Node 自己的类型剥离拒绝 `node_modules` 下的文件（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）。`test/types/dsh-user-questions-projection.d.ts` 让 `tsc` 读得到那个 import 而不把依赖源码拉进程序；等 DSH 出了构建过的 `./projection`，再把这份声明、`paths` 条目与 `tsx` 依赖一起删。

### 这台机器证明不了的东西

Windows 开发机上跑这套件时会跳过**一批**用例（下表逐条列出，**表的行数就是权威**——不要在这句话里写一个总数，它会随平台与容器权限变，而下面那个数已经误导过一次）。这是宿主的覆盖缺口，不是失败：`verify` 这个 job 在 ubuntu 上跑同一批文件（[CI 跑什么](#ci-跑什么)），所以下面这些在那边、在任何 POSIX 主机上都得到了证明，本地一次绿的 `pnpm test` 对此什么也说明不了。

`local-plugin` 那一栏只剩一行而非整列空，因为唯一那条跳过被换掉了一半：它断言 `saveWindows` 写出的文件 mode 是 `0o600`，而在 Windows 上 `writeFile` 接受 `mode` 却不记录它，于是断言比的是平台的默认访问控制。现在 `WINDOWS_FILE_MODE` 是具名常量、`saveWindows` 连同写入返回它，每个平台断言**请求**、只有 POSIX 额外断言**实际落盘的位**——所以那一份缺口是被「断言得更准」收窄的，不是被跳过豁免掉的。

**这个计数随平台与容器权限变，不要当成固定事实。** 两个已知的变数：`remote-agent` 那一组里有 1 条的条件是「Windows **或** `process.getuid() === 0`」——root 容器里它同样跳过；`installer` 那一组里，多数用每个文件一个共享的 `const skip`，另外几条是运行期条件（一个 `bash` 缺失、一个 BSD `readlink` 缺 `-f`、一个 systemd unit 断言），在 POSIX 上全部照跑。改代码之后重算，别照抄这张表。重算的办法：跑 `pnpm test`，数那些以 `﹣` 开头、`#` 之后带跳过原因的行——那句原因就是下表最后一列。

下面这张表**在某台具体机器上实测得来**，它可能比任何一次运行都旧；行数不写进正文，正因为这两者会分叉。缺行时补上来，多行时删掉，而不是在正文里改一个总数。

| 组 | 用例 | 跳过原因 |
|---|---|---|
| `installer` | `continues past a missing nvm installation` | `requires a POSIX shell` |
| `installer` | `asks npm for the prefix and derives the command path` | `requires a POSIX shell` |
| `installer` | `strips a CR that npm can leave in its output` | `requires a POSIX shell` |
| `installer` | `fails instead of installing into an empty prefix` | `requires a POSIX shell` |
| `installer` | `honours an explicit prefix without asking npm` | `requires a POSIX shell` |
| `installer` | `expands a tilde prefix against the remote HOME` | `requires a POSIX shell` |
| `remote-agent` | `reports a denied directory as unreadable, not missing` | `needs POSIX mode bits`（root 也跳过：`root ignores the mode bits`） |
| `remote-agent` | `classifies a non-regular file as other` | `needs a POSIX socket path` |
| `remote-agent` | `allocates a PTY, sends input, and streams output` | `requires a POSIX pty` |
| `remote-agent` | `waits for the child when a terminal is closed` | `requires a POSIX pty` |
| `remote-agent` | `serves terminal create, attach, input, list, and close` | `requires a POSIX pty` |
| `remote-agent` | `does not follow a symlink out of the workspace` | `this host cannot create symlinks without elevation` |
| `remote-agent` | `runs a login shell through the native binding` | `requires a POSIX pty` |
| `local-plugin` | `writes the file owner-read-write only` | `POSIX mode bits are not modelled on Windows` |

`installer` 那几行是在真的 `sh` 里跑 bootstrap 的 shell 文本；`remote-agent` 那几行需要 POSIX pty、Windows 文件系统不强制执行的 mode bits、一个 unix socket 路径，或者造符号链接的权限；`local-plugin` 那一行断言回放窗口那个 sidecar 文件的 `0600` 权限，这只有记录 mode bits 的文件系统答得上来。

`pnpm test` 把每一条打印成一行 `﹣` 并在 `#` 之后带上原因，所以在这台机器上看到这十几行是**正常的**——行数本身是那个检查，不是它们的缺席。

### 输入形状由宿主决定的用例

上面那个计数只衡量一种缺口：某个平台根本跑不了的用例。它对「两边都能跑，但输入由宿主提供」的用例一无所知——`mirror-subagent-start.test.ts` 拿 `test.record.anchor` 断言目录翻译，而它在 Windows 机上形如 `C:\…`、在 CI 上形如 `/tmp/…`，于是本地跑证明的是盘符那一种形状，ubuntu 跑证明的是 POSIX 那一种。两边都绿，而规则只对 POSIX 客户端是坏的，只有 CI 那台机器看得见（1.4.0 那次发布就是这么过去的，复盘见 [pitfalls.md](pitfalls.md#宿主提供的输入形状让两边都绿)）。

由此得到的规则：答案取决于平台拼写的决策，把平台当作**参数**传进来，而不是去读 `process.platform`。`mirror-path-decisions.test.ts` 就是这样从 Windows 上证明 POSIX 锚点形状的，`remote-path.test.ts` 与 `remote-agent-adapters.test.ts` 早就对两个路径模块这么做了。

| 输入来源 | 在哪 | 一次绿的运行证明了什么 |
|---|---|---|
| `mkdtemp(join(tmpdir(), …))` | `test/support/mirror-fixture.ts` 以及基于它的套件 | 只有宿主的拼写 |
| `test.record.anchor` | `mirror-subagent-start.test.ts`、路由相关用例 | 只有宿主的拼写 |
| `process.platform` 分支 | `mirror-routing.test.ts`（`/data/home/u/…` 相关） | 每个平台只有一条分支被跑；另一条永远不跑 |
| 注入的 `platform` 参数 | `mirror-path-decisions.test.ts`、`remote-path.test.ts` | 每台主机上每一条分支都跑 |

新用例应当为它覆盖的决策取最后一行的写法，而围绕它的集成用真实目录。

### CI 跑什么

三个 job，各守一个平台角落。`verify` 在 ubuntu 上对着 workflow 里 `DSH_TARGET` 指定的版本跑完整链路：

1. `pnpm install --frozen-lockfile` —— 提交上去的 lockfile 必须能干净安装。新克隆拿到的就是它。
2. `node scripts/dev/pin-dsh-overrides.mjs "$DSH_TARGET"` —— 把每个已安装的 DSH 包与 peer 重钉到目标版本。脚本通过 `pnpm list` 发现包，所以它需要第 1 步的树。
3. `pnpm install --no-frozen-lockfile` —— 解析重钉后的树；刻意在 lockfile 之外。
4. 断言解析出来的 `@deepseek-ai/dsh-session` 版本等于 `DSH_TARGET`，免得一个静默失败的 override 让整个 job 在错误的树上通过。
5. `pnpm -r build`，然后跑**根**的 `pnpm typecheck` 与 `pnpm test`。根形式不是 `pnpm -r`：`-r` 跳过根包，而 `scripts/` 的 `checkJs` 与 `scripts/**/*.test.mjs` 就在根包里（`pretypecheck` 还跑 workspace-lib、测试工程、文档链接、文档符号、路径决策、类型断言与上限重复这几道门禁）。然后是渲染脚本的 shellcheck 报告、密钥扫描与可安装 bundle。
6. `node scripts/check/check-rendered-shell.mjs` 之前会先 `apt-get install shellcheck`：不依赖 runner 预装，因为一个在工具缺失时悄悄变空的报告，正是这个仓库反复被咬的那类绿灯。

#### 渲染出来的 shell 怎么被校验

`packages/installer` 是一个模板字符串生成器：约 500 行 bash 由 TypeScript 字面量拼出来。在 `script-syntax.test.ts` 与 `check-rendered-shell.mjs` 存在之前，**没有任何东西执行或甚至解析过这份产物**——六个测试文件用正则断言渲染出的*文本*，那证明某一行被写出来了，对「这份脚本是不是脚本」什么也没说。两道闸门，刻意分开：

- `bash -n` **阻断**，从 `check-rendered-shell.mjs` 跑——它由 `pnpm test` 驱动，不再挂在 `pretypecheck` 上（那个链要的是每次提交都便宜的检查，而这一项要 spawn 解析器，实测 3 秒，占了整条链的四分之三）。它解析而不执行，所以能看见模板丢了转义——不配对的 `case`、没闭合的引号、被 TypeScript 插值掉的 `$(…)`。这类错误渲染出来像像样的散文，然后在操作人员等完 SSH 与上传之后在主机上失败。
- `shellcheck` **阻断**（`SHELLCHECK_BLOCKING` 是 `true`；CI 有独立 step 装好工具再跑它，本地有工具时 `pnpm test` 一并报）。它看得见 `bash -n` 看不见的行为类问题，并且在真实 runner 上读完一次报告之后被翻成了阻断。机器上没有 `shellcheck` 时这一半会跳过而不是变红——所以「报告是空的」和「没有报告」必须能分辨，`check-rendered-shell.mjs` 把这一点单独打印出来。

**`bash -n` 的边界必须记住：它抓不到未闭合的 heredoc，也抓不到任何"问题在行为而非语法"的错误。** 那个在 `set -e` 下因 `&&` 列表返回 1 而中止整个安装脚本的缺陷，语法完全合法。`scripts/check/check-rendered-shell.test.mjs` 里有一条用例专门断言这个边界，免得下一个人把绿灯读成「脚本是对的」。

`renderSystemdUnit` 产出的是 unit 文件而不是 shell，所以它被排除在两道闸门之外：`Description=…（…）` 不是 bash 语句，喂给 `bash -n` 只会因为与安装器无关的理由失败。

7. 把两个 tarball 作为 `dsh-waypoint-<DSH_TARGET>` 制品上传，保留 30 天。

`verify-macos` 覆盖第三个平台，那是维护者的 Windows 机器与 ubuntu job 都没法代表的：`pnpm install --frozen-lockfile`、`pnpm -r build`，然后 `pnpm -F dsh-waypoint test`、`pnpm -F dsh-waypoint-agent test`，以及 `pnpm -F @dsh-waypoint/installer test`——最后这个包渲出来的 bash 就是产品，一个 GNU-only 的 flag（`sort -V`、`readlink -f`、`base64 -d`）在 ubuntu 上看不见，只在 macOS 上断。它不重钉、不上传、不跑密钥扫描。

`verify-windows` 守第四种分歧：Windows 是本仓库的开发平台，历史里的路径类缺陷都是 Windows/POSIX 之争，而它们的 Windows 分支过去只在维护者机器上跑过。它跑 `pnpm -r build` 加 `pnpm -F dsh-waypoint test` 与 `pnpm -F dsh-waypoint-agent test`。

三个 job 都不往任何 DSH profile 里装东西，也不调用任何模型 provider。只有 `verify` 跑根形式的 `pnpm typecheck` 与 `pnpm test`，所以 `scripts/` 自己的测试与 `pretypecheck` 那一串门禁只在 ubuntu 上有证据。升一次 DSH 版本意味着改 `DSH_TARGET` 并搬动提交的基线（见 [adapting-to-dsh-releases.md](adapting-to-dsh-releases.md)）。

每个包的 `test` 脚本都带着 `--import ../../scripts/test/keep-alive.mjs`、`--test-force-exit` 与 `--test-timeout=30000`，三者共存是必要的：

- 预载把事件循环撑住，于是产品故意 `unref` 的定时器在测试里像在运行中的 agent 里一样触发。没有它，这样的测试会把循环排空，而 `node --test` 会以「Promise resolution is still pending but the event loop has already resolved」取消它**整个文件**（这就是「CI 红、本地绿」的形状，见 [pitfalls.md](pitfalls.md#故意-unref-的定时器把整个文件取消)）；
- `--test-force-exit` 让「撑住循环」变得安全：测试跑完子进程照样退出；
- `--test-timeout` 让相反的错也老实——一个**永远**不 settle 的 promise 会按用例名失败，而不是和一个合法的 promise 以同样的方式通过。

CI 与 `Release` workflow 都钉 Node 22.19.0，所以要在那个版本下复现失败，从包目录带上脚本里同样的参数：

```sh
cd packages/local-plugin
npx node@22.19.0 --import tsx --import ../../scripts/test/keep-alive.mjs \
  --test-force-exit --test-timeout=30000 --test test/node/<file>.test.ts
```

## 在真实主机上跑

这套设置有三个属性会让天真的端到端尝试失败，而三者产生的失败都看起来像本插件的缺陷。在把任何结果读成代码 bug 之前先核对它们。

### 手工装的远端 profile 会让每次 resume 都失败

agent 必须由 `provisionRemoteAgent` 安装，它用的是 **pnpm**。用 `npm install` 往 `~/.dsh/profiles/web` 里装并不等价：npm 会把每一条 `peerDependencies` 落成真正的包，于是 `dsh-system-prompt` 在 DSH 核心已加载的那份之外，第二次注册 `deployment:persona-prefix`。

表面上什么都不像坏了——profile 起来了，agent 答得出 `health`，文本提示也正常。坏的是**每一次 Session resume**：

```
resume failed: persona (@deepseek-ai/dsh-persona):
prompt section "deployment:persona-prefix" is already registered
```

镜像提示是从一个冷会话开始的，而转发的附件要等那次 resume 成功才被接纳，所以症状读起来是「发给镜像会话的附件被拒」——指向 `#admitForwardedFile` 而不是主机。`POST /sessions` 与任何发往冷会话的文本提示都以同样方式失败，这是「不是附件专属问题」的线索。

端到端运行之前先确认 profile 是干净的：

```sh
ls ~/.dsh/profiles/web/node_modules/@deepseek-ai/   # pnpm profile 这里是空的或不存在
ls ~/.dsh/profiles/web/package-lock.json            # npm profile 会留下这个
```

哪一个存在，就删掉 `node_modules` 与 `package-lock.json` 再 `pnpm install`，或者删掉 agent 状态文件让 Host 重新部署。插件的 `ensureInstalled` 每次连接都会探这件事并记一条点名该主机的警告，所以这样坏掉的 profile 会在下一次连接时自己叫出来，而不是留到之后的调查里。

### 桌面应用会覆盖你正在测的远端 agent

桌面应用里的 `dsh-waypoint` 插件会把它**自己**打包的 agent 推给每一台它连上的主机，在连接时推，无条件。它推的 bundle 是那个 profile 装着的 tarball——不是刚被你放到远端的那份。于是这个序列

1. 打一个新的 `dsh-waypoint-agent` tarball，
2. 把它装到远端 profile 上，
3. 重启远端 DSH，
4. 调新路由——它工作，

会在第 3 步与第 4 步之间，随着桌面端一连上而静默回滚：agent 的 `lib/index.js` 长回之前发布时的大小，新路由又答 `route/not-found`。

两个指纹能认出它：

- **暂存在 `$DSH_HOME/waypoint-agent/agent-package.tgz` 的 tarball 不再带你的版本。** CLI 与主机卡片都往那一个固定路径上传——远端 profile 的 `pnpm-lock.yaml` 为它留着一条 `file:` spec——所以没有一堆越来越多的名字可以数。它的 mtime 每次部署都会动，而 `tar -xzOf "$DSH_HOME/waypoint-agent/agent-package.tgz" package/package.json` 打印暂存在那里的那个构建的版本：不是你的版本，说明桌面端已经覆盖过它了。
- **`agent.json` 的 `agentVersion` 回到旧值**，而 `dshVersion` 仍然正确；`node_modules/dsh-waypoint-agent/lib/index.js` 的大小是旧构建的。

这两个指纹现在的第一个是**机器判定**的：`scripts/acceptance/env.mjs` 的 `certify()` 读那个固定路径上的 tarball 版本，和这次要装的插件归档里带的那份 agent 比，不一致就把整次运行报成 `environment-invalid`，而不是让它跑完再把这个错误算成插件的缺陷。所以「先确认两端是同一个构建」不再是一条要人记住的规矩（[acceptance.md](acceptance.md#认证检查什么)），验收运行自己会拦住它；`agent.json` 与磁盘上的包对不上时，它只报 warning——写状态的是当时启动的那个进程，只有包能作准。

一台已连接主机的 profile 依赖固定路径上的那个打包资产（`$DSH_HOME/waypoint-agent/agent-package.tgz`），插件每次重连都会重新部署这个文件并重装 profile。这个推送就是一次普通的 tarball 安装，所以远端没有任何地方记录「这是一个测试构建」。唯一还会冒出 `/tmp` 上传路径的地方，是更早的构建部署出来的 profile，它把它记进了 `pnpm-lock.yaml`；那是陈旧记录而不是这次覆盖的迹象，[development.md](development.md#装好的-tarball-必须活得比-checkout-久) 有一次性的清理办法。

### 真正要紧的那个 profile 是 `desktop`

把**本地**构建装进桌面应用加载的那个 profile，桌面端才会推你本来要测的 agent。这是推送的与测试的 agent 唯一会一致的那种安排。

```powershell
node scripts/dev/install-local.mjs                 # desktop profile
node scripts/dev/install-local.mjs --profile web   # 任何其它 profile
```

这个脚本是唯一被支持的入口，理由窄到值得写下来：`dsh plugin --profile desktop add` 会被启动器里的 `rejectElectronProfile` 在参数解析阶段拒绝，安装还没开始。放行它的开关 `manageDesktopProfile` 是导出函数 `runCli` 的进程内参数，不是 CLI 选项也不是环境变量。脚本 import 那个函数并传入开关，于是安装走的是 Host 自己的 `runProfilePnpm`——包括把包追加进 `dsh.profile.bundles` 的 `reconcile` 那一趟。

**不要靠改 `~/.dsh/profiles/desktop/package.json` 再 `pnpm install` 达到同样的结果。** 它看起来等价，实际不是：手工改的 manifest 跳过 `reconcile` 那一趟，于是包装上了但从未注册成 bundle。两种做法都要先关应用——运行中的 Host 占着已加载的插件文件，而 pnpm 靠重命名目录换包，会表现为某个不相干依赖上的 `EPERM`（Windows 上是 `os error 145`）。

`desktop` 是维护者的应用加载的那个 profile；同一个 home 里还住着 `web` 与 `headless`，装进那些的包对运行中的应用不可见。弄错时的症状与上面那次覆盖**一模一样**——插件报告新版本而远端还在跑旧的——因为部署归另一个 profile 管。把几个 `~/.dsh/profiles/<name>/package.json` 一比就定了。

`dsh plugin add` 会拒绝一个 `engines.dsh` / `dsh.compatibility.dsh` 范围不含 CLI 自身版本的插件，并告诉你确切的 `allow-version … --accept-risk` 命令。**先读那个范围再批准它。** 一个对越界 CLI 的开发构建是真的崩溃与数据丢失风险，不是形式问题——这项豁免是**按插件且按 DSH 版本**给的，不会顺延到下一个构建。

### 读结果之前先核对版本

从 `<remoteDshHome>/waypoint-agent/agent.json` 读 `agentVersion` 与 `pid`，和你装的东西对一下。pid 变了意味着有东西重启了 agent，那是一个发现而不是一个细节。任何没有经过这一步核对的结果，都有描述「一个没在跑的构建」的风险。

### 隔离变体

要一次完全不碰任何 profile 的脚本化运行，就建一个隔离的 home：

```sh
export DSH_HOME="$(mktemp -d)"
dsh plugin --profile web add "$TARBALL"
```

并在连接任何东西之前写好 profile patch：

```yaml
- id: ui-sidebar-browser
  disabled: false
- id: dsh-waypoint
  config:
    autoProvision: false
    reconnect: false
```

`autoProvision: false` 是那个让脚本化运行不重装远端 agent、不改写远端模型环境的东西。

### 凭据走隧道

`proxy` 模式的主机从**本地**插件暴露、经 SSH 转发过来的代理里取它的模型凭据（远端一侧是 `http://127.0.0.1:47821`）。手工用 `nohup` 起远端 `dsh web` 会绕过那个转发，于是进程拿不到可用的凭据，每次模型调用都失败于 `no credential for provider route … DEEPSEEK_API_KEY, which is not set`。

两个检查能把这件事与代码 bug 分开：远端上 `curl -m 5 http://127.0.0.1:47821/` 应该答 `401`（一个会挑战的监听者）而不是 `000`（连接被拒，说明没有隧道），并且进程环境里应该带着主机的 `proxyToken`。修法是让插件去连主机，而不是手工注入 key——手工起的进程是另一种拓扑，不是用户跑的那个。

## 端口转发

转发路径有五个覆盖层，从便宜到贵。

1. **`packages/local-plugin/test/node/loopback-url.test.ts`** —— 哪些地址算。每一个接受/拒绝的行都被钉住,包括两个看起来像 bug 的：不带 scheme 的 `localhost:5173`（WHATWG 把它解析成 scheme `localhost:` 加空 host，所以模式匹配跑在解析器之前），以及非 loopback 主机（转发它等于承诺一次 ssh 做不到的跳）。
2. **`packages/local-plugin/test/client/link-forwarding.test.ts`** —— 那个点击。有缓存的镜像目标会劫持点击、发布、打开改写后的地址。**冷**缓存不是「点击被丢弃」：handler 扣住事件、问 Host，然后要么转发，要么把它压掉的那次导航原样重放。本地会话、非 loopback 链接、指回 DSH 页面本身的链接，以及镜像查询失败，全都落到原生导航；被拒的 bind 压下导航但什么也不打开。一个从本地提拔成镜像的会话，在轮询刷新它的目标之后开始转发。
3. **`packages/local-plugin/test/node/session-routing.test.ts`** —— 哪些会话被允许转发。答案来自 `host/session/mirror`，所以三条分支（本地、镜像、待定空白）都对着真实镜像服务钉住。它不需要任何主机，所以住在 `test/node/` 里、由 `pnpm test` 跑：写成 `test-e2e/` 的 e2e 时，`pnpm test` 的 glob 匹配不到它，于是它只在有人手工跑的时候才通过。
4. **`packages/local-plugin/test/node/forward-args.test.ts`** 与 **`forward-transport.test.ts`** —— `ssh -L` 的 argv（两端都是 `127.0.0.1`，调用方注入不了远端主机）与真实字节（经一个替身转发走 HTTP 加一次 WebSocket upgrade，停止时本地端口被释放）。
5. **`packages/local-plugin/test-e2e/remote-forward.e2e.ts`** —— 唯一对着真实主机跑 `ssh -L` 的层，也是唯一能证明多端口性质的层。

### 哪些会话会转发（第 3 层）

```sh
pnpm -F dsh-waypoint test        # 它就在 pnpm test 里
```

它在一个真实 Cordis `Context` 上跑**真实**的 `RemoteMirrorService`——只有本地会话与工作区存储是替身——并去问那个**真实**的 `host/session/mirror` 端点，也就是点击 handler 调的那个。五项检查：

- 一个**本地**会话答 `null`，于是什么都不发布：它的 `localhost:5173` 就在这台机器上；
- 一个**镜像**会话答出主机 id，于是调用方永远不用猜该去哪台机器；
- 一个**待定空白**——对着远端工作区创建、第一条提示还没发——也带主机作答。它的 shell 与文件已经在远端了，所以它起的 dev server 也在远端，链接必须在任何提示把远端会话落实下来之前就能转发；
- 真实镜像记录胜过空白的空占位，于是调用方拿到的是真正的远端 id；
- 该端点把本地会话映射成 `null`、镜像会话映射成它的主机，而这正是点击消费的那个值。

给要扩展这个文件的人两条机械提醒：fixture 必须在 `startBlankSession` 之前调 `mirrors.sync()`，因为那次调用读的是 `sync()` 写下的工作区映射，否则会报「mirrored workspace is not available」；每个 fixture 都必须 dispose，因为一个镜像会话拥有一个 poll 定时器，会把 runner 一直撑着。

没有任何一层覆盖的，是浏览器侧的那个点击本身，因为它需要一个活 GUI 里的镜像会话。`test/client/link-forwarding.test.ts` 覆盖 handler；要端到端确认，就在一个镜像会话里点一个 `http://localhost:<port>/` 链接，确认页面在**第一次**点击时就在浏览器标签里加载，并确认设置页里该主机的展开行显示出那条映射。

**「handler 由单元测试覆盖」是一句字面为真、实际为假的话，骗法值得记下来。** 如果每个用例都**构造**事件并把 anchor 直接放在 `target` 上，真实点击就从不产生那个形状——转写渲染在 shadow root 里，跨过边界的点击在 `document` 级监听器看到时已经被 retarget 成宿主元素，于是 `event.target.closest('a[href]')` 什么也找不到，handler 在第一个守卫处返回，浏览器照着 `target="_blank"` 打开了**原始**远端地址。这种缺陷能活很久，因为在真主机上量到的三条事实它全都解释得了（capture 监听器从未 `preventDefault`、window 级 **bubble** 监听器仍然触发、`host/ports/publish` 一次没被调用），而单元测试里一条都没触发。

所以这一层的说法现在是：handler 由单元测试覆盖，**包括一次 retarget 过的点击**（`a click that crosses a shadow boundary`，没有修复时它失败）。**「浏览器里那一次真实点击」没有任何一层覆盖**：`link-forward-click` 只证明锚点的 `href` 与发布出去的端口，它的标题自己写着 *the click itself is not proven*，因为驱动层没有「点一下但不要 `preventDefault`」这种 verb。所以那一半是人工验收步骤，记在 [open-items.md](open-items.md#验收覆盖的缺口) 里。

### 真实主机的转发检查（第 5 层）

脚本化，所以不需要 profile：

```sh
node --import tsx packages/local-plugin/test-e2e/remote-forward.e2e.ts <ssh-target>
```

它在操作系统临时目录下自建隔离的 `stateDir` 并带 `autoProvision: false`，所以碰不到生产的 `waypoint` 状态，也不会重装远端 agent；跑完它会把主机与 fixture 都移除。它起一个单 socket 的 Python dev server（同一端口上 HTTP 加 WebSocket 握手，因为两个服务器绑一个端口不可能，而转发的要义正是它承载原始 TCP）放在两个远端 loopback 端口上，并断言：

- 页面从这台机器到达，深路径完整；
- upgrade 得到 `101` **以及**它的帧；
- 每个端口恰好一个 `ssh` 子进程，是从本地进程表数的，不是从服务自己的映射里数的；
- **发布第二个端口之后第一个页面继续服务** —— 这正是「一个端口一个子进程」的动机，也是旧的单子进程设计失守的那条；
- 重复发布是幂等的：同一行、没有第二个子进程、已打开的页面完好；
- 首选本地端口被占时改址并且照旧服务；
- `hosts.json` 不新增 `forwards` 键；
- `disconnect` 释放每个本地端口并清空行。

在两台真实 Linux x64 SSH 主机上通过：各 26 项检查。

要走一个 profile 手工跑同一条路由，把 `hosts.json` 拷进被测 profile，在远端 loopback 起一个 dev server，然后驱动点击所用的那条路由：

```sh
# 1. 走点击所用的那条已认证路由把它发布出去
curl -s "http://127.0.0.1:<port>/api/dsh-waypoint" -H 'content-type: application/json' \
  -b "$COOKIE" -d '{"endpoint":"host/ports/publish","payload":{"hostId":"<id>","remotePort":27123}}'
# 2. 页面到达这里
curl -s http://127.0.0.1:27123/
```

WebSocket 那一半不是 `curl` 查得了的：它需要一个能完成 upgrade 并读到一帧的客户端。`remote-forward.e2e.ts`（上面那个）与验收场景 `forward-publish` 都做了；再手写第三份不值得。

## 镜像回归

`pnpm -r build` 之后，从仓库根跑这些聚焦检查：

```sh
pnpm --filter dsh-waypoint exec node --import tsx --test test/node/mirror-lifecycle.test.ts test/node/mirror-commands.test.ts test/node/mirror-seed-window.test.ts test/node/mirror-path-attribution.test.ts test/node/remote-catalog.test.ts test/node/client-workspace-loading.test.ts
```

镜像 fixture 用真实 Cordis context 与 scope dispose，远端服务是内存版。它覆盖模型选择与转发、显式选择与部署默认值相符、已记录模型的优先级、异步关闭、子 agent 剪枝（在 `mirror-lifecycle.test.ts` 里）、seed 窗口的三条分支，以及持久化的镜像映射尚未加载完时先尝试的原生 resume。普通本地 Agent 与远端门面仍然可被接纳。

客户端测试用 React 的 test renderer 渲染构建出来的 Settings 组件。它们让一个工作区请求保持 pending 同时 host 轮询触发重渲染，然后走完完成、失败、重新打开主机，以及在一个更旧的列表请求还 pending 时创建工作区。一个请求数上限让重新引入的渲染循环以失败告终而不是把套件挂住。

### 移除本地工作区

`workspace-removal.test.ts` 覆盖持久移除、重启/重连时的发现、显式重新添加、进行中的快照/轮询/流帧、未注册的会话目录、子 agent 放置、主机隔离，以及远端会话创建之前的拒绝。它断言本地移除从不取消远端工作、从不删除已缓存的会话。它还覆盖移除过程中与移除之后到达的审批、遗留的测试隐藏映射，以及在同一路径上用新远端 id 显式重新添加。

`workspace-removal-native.test.ts` 在一个隔离的内存后端上跑已发布的 DSH 工作区注册表与存储域。它走过持久删除、失败删除的回滚，以及一个插件在删除 pending 期间启动。不使用任何主本地或远端 profile。

### 命令生命周期与目录检查

`mirror-commands.test.ts` 覆盖命令生命周期在回放之外唯一需要的东西：`command/done` 的 `sourceEventSeq` 以远端编号到达，聊天命令节点把它采纳为自己跟随的事件，于是镜像把它改写成自己的日志、目标未知时丢弃。它的第一个用例用一个镜像不复现的事件打开远端日志，这让两套编号真正不同——若映射是恒等的，那个没被重映射的 bug 会照样通过。

`remote-catalog.test.ts` 在假件上驱动本地 adapter，因为被测决策是「哪个实现作答」：转发给拥有该会话的主机，还是委托。它覆盖活的镜像、草稿（不得实体化会话）、没有该能力的 agent、配置开关、`/export`/`/feedback` 的拒绝（含草稿例外，以及它先于能力门判定），还有附件那几条路径（图片原样、文件从本地存储读、收据解析不了、缺能力）。

命令侧唯一需要真实主机的那一半——字节过隧道、附件被远端当作自己的暂存件接纳——在 [acceptance.md](acceptance.md#跨边界的命令附件端到端) 的 `command-attachments.e2e.ts` 里。

### 提问桥

有两个接缝会向人提问——`approval/request` 与 `user-questions/request`——两个都桥接了。改动其中任何一个之前，有三件事实值得知道。

**`mirror-question-anchor.test.ts` 是对着 DSH 自己的 `foldUserQuestions` 断言的**，不是对着它的一份拷贝。镜像会话从一段被截断的尾部 seed，所以通常缺了那条声明定时 `ask_user_question` schema 的远端 `request/header`；少了它，投影会忽略每一个 `tool/call`，于是永远不可能出现 `continued` 行。因此镜像写自己的 anchor，只列出 `ask_user_question`——本地 header 通常描述的是**这个**会话的模型能调的工具，而没有任何本地模型在跑远端的那个。测试把 seed 过的日志喂给真实的 fold 并期望 `state: 'continued'`，因为那个 fold 正是 anchor 存在的理由。

**定时提问在本地不可能显示倒计时。** 剩余时间活在提问那台主机上的 `TimedQuestionWait` 里，只能通过 `attachWait` 到达，而它绑在**那个**进程的 `userQuestions` 服务上。一个转发 `wait.timed` 的桥会让本地卡片挂到一条从未听说过这次远端调用的等待流上。只有调用 id 过桥。

**过期的提问仍然可回答。** `askTimed` 返回 `{ pending: true }`，轮次继续，而投影把这次调用留作 `continued`，于是 agent 把记录搁着，稍后通过 `userQuestions.answer()` 送来一个迟到的答案——它把一条 `user-question-reply` 消息 steer 进对话。`packages/remote-agent/test/user-questions.test.ts` 钉住批量完整性规则与投影；过期那条路径本身是通过同一个 fold 走到的，因为真要活复现它，得有一台配了 `mode: timed` 的远端。

## 审查与变更面

`scripts/e2e-review/` 回答一个单元套件答不出的问题：**真实**的消费方满意吗？adapter 测试用假件驱动 adapter，所以它们证明的是形状，从来不是「Forge 面板自己的代码是否满意」。

这个 harness 从测试主机上 DSH 运行时里带的源码 import Forge 包的 `inspectCheckout`、`listBranches`、`hasBranch`、`localDiff`、`localText`、`localChanges` 与 `baseBranches`，并通过本插件真实的 adapter，对着一个有真实 pending 变更的真实 checkout 驱动它们。adapter 不认领的任何一次服务调用都会抛，于是没被路由的调用会大声失败，而不是安静地产出一个空面板。

它存在的理由，是它抓到了单元套件直接放过的那两个缺陷：

- 一个**没有** `.gitattributes` 的仓库，每一次 diff 都失败。面板在 `try/catch` 里读那个可选文件，且只容忍 `FsError` + `FS_NOT_FOUND`，而 adapter 重新抛的是协议码 `workspace-file/not-found`。既有的每个测试读的都是存在的文件，于是「可选文件缺失」这一整类从未被测过。
- `readBytes` 在分页之前会 stat 路径，而触发它的调用点**正是**那次 stat——第一个修法包住的是另一处。

两者都是「单元套件绿不等于该面能工作」的理由。

```sh
node scripts/e2e-review/bundle-adapters.mjs          # 写出 adapters/（已 gitignore）
```

把 `scripts/e2e-review/run.mjs` 与 `adapters/` 拷到测试主机，外加一份从 `node_modules` **里拿出来**的 Forge 源码（Node 拒绝为它下面的文件剥离类型）：

```sh
FORGE=<dsh>/node_modules/@deepseek-ai/dsh-experimental-client-ui-forge/src
cp "$FORGE"/*.ts ~/harness/forge-src/
```

被测的 checkout 需要一次正常克隆会提供的东西，好让每条断言都有东西可看：`main` 推到 `origin` 且 `refs/remotes/origin/HEAD` 设好（`git remote set-head origin main`——没有它就没有 fork 点、也就没有本地变更卡片）、一个改动了跟踪文件的 `feature` 分支、一个已暂存变更、一个未暂存变更、一个未跟踪文件，最好还有一个非 ASCII 文件名，那是一个被丢掉的 `core.quotePath` 会搞坏的东西。

然后在主机上：

```sh
WP_FORGE_SRC=~/harness/forge-src WP_REMOTE_ROOT=~/checkout WP_ANCHOR=~/anchor \
WP_AGENT_PORT=<from agent.json> WP_AGENT_TOKEN=<from agent.json> \
node --experimental-strip-types ~/harness/run.mjs
```

它每个面打印一行 `PASS`/`FAIL`，任何失败都以非零退出。

它不属于 `pnpm test`：它需要一台可达主机和一个 DSH 运行时。在动过 `remote/fs.ts`、`remote/subprocess.ts`、`remote/sandbox.ts` 或 agent 的 `/git` 路由中任何一处之后跑它。

## 镜像会话里的压缩

`compaction-replay.test.ts` 覆盖那两个让镜像 `/compact` 显示「有命令行、没卡片」的缺陷。对只断言「命令跑了」的测试来说两者都是隐形的，其中一个连「对着新快照挂一个镜像」的测试都看不见：seed 路径从一个新构建的映射出发去编号一个替换事件，所以那个翻译 bug 只在流式路径上出现。因此套件两条路都走：

- seed 路径（fixture 挂在一段已经含有该事务的日志上），以及
- 流式路径（`mounted()` 然后 `poll()`），也就是一次活的 `/compact` 走的路。

它钉住检查点与摘要落地、远端锁不落地、范围是本地编号、注入的上下文仍被丢弃，以及 `rawOutput` 被收敛到它的 `reasoning` 块。最后一条是配对规则而不是单个字段：`compaction/summary` 在 DSH 里是一个可区分联合，所以丢掉 output 而留下 `llmStreamCall: true` 会描述一次没有输出的流调用——正是格式校验器拒绝的形状。套件在双向都断言两半（有 reasoning ⇒ 两者都留；什么都不剩 ⇒ 两者都去）。

`packages/local-plugin/test/node/compaction-card.test.ts` 检查客户端真正做的那次 join——`command/run` 节点、它通过 `sourceEventSeq` 引用的摘要、以及与之相关的检查点——走的是真实投影顺序，而不是直接调 helper：

```sh
pnpm -F dsh-waypoint test        # 它就在 pnpm test 里
```

`test/support/mirror-fixture.ts` 为此得学会 surface 放置：它的 `append` 只转发 `(type, data)`，而它的 seed 映射丢掉 `surfaceOp`，于是每一条关于替换范围的断言都会读到一个追加事件而空过。两者现在都带上 `surfaceOp` 与 `sourceEventSeqs`，也就是真实 `Session.append` 接受的那个形状。

端到端脚本清单现在在 [acceptance.md](acceptance.md#端到端脚本)，那里还写着每个脚本唯一能证明的东西。

相关页：[acceptance.md](acceptance.md)、[development.md](development.md)、[dead-code.md](dead-code.md)
