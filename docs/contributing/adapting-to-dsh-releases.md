# 适配新的 DSH 版本

这页写给维护者，回答一个问题：把仓库钉的那个 DSH 版本往前挪一格，要按什么顺序做，每一步失败说明什么。DSH 是预发布阶段的移动靶，没有任何东西会自动升级：提交的基线加 CI 的 `DSH_TARGET` 钉住一个测过的版本，这页讲的就是这个钉子怎么挪。

## 1. 先测量，再决定

有过两个自信的错误答案，都是量错了对象：「这个版本不兼容」，以及「有个包不一样所以有活要干」。

**先看渠道。** `npm view @deepseek-ai/dsh dist-tags --json`。`alpha` 不是多数用户在跑的——这不改变这一线要不要适配，只改变 peer 范围该有多保守。

**跑得起来吗，插件装得进去吗？** 先装运行时，再装插件。一个只有插件的空目录不是测试：npm 会编出一个没有真实 profile 会有的可选 peer 解析结果，然后报一个在跑 DSH 的机器上根本不会发生的冲突。

```sh
mkdir /tmp/probe && cd /tmp/probe
printf '{"name":"profile","private":true}' > package.json
printf 'autoInstallPeers: false\nnodeLinker: hoisted\ndangerouslyAllowAllBuilds: true\n' > pnpm-workspace.yaml

pnpm add '@deepseek-ai/dsh@<new-version>'      # 真实运行时
pnpm add /path/to/dsh-waypoint-<version>.tgz   # 我们的 bundle，走 DSH 走的那条路
```

前两个键与真实 profile 一致；第三个只是别让一次性的探针在 DSH 原生依赖的 `ERR_PNPM_IGNORED_BUILDS` 上停下。

**变了什么？** 不是版本号暗示的东西，也不是 changelog 提到的东西——比构建产物：

```sh
# 包 A = 我们支持的那个发布的一份旧安装，包 B = 新的那份
for pkg in node_modules/@deepseek-ai/*; do
  n=$(basename "$pkg")
  a="old/node_modules/@deepseek-ai/$n/lib"; b="new/node_modules/@deepseek-ai/$n/lib"
  [ -d "$a" ] && [ -d "$b" ] || continue
  ha=$(find "$a" -type f -exec sha256sum {} + | sort -k2 | sha256sum)
  hb=$(find "$b" -type f -exec sha256sum {} + | sort -k2 | sha256sum)
  [ "$ha" = "$hb" ] || echo "DIFFERS: $n"
done
```

- **一个包不一样，不自动是我们的问题。** 比文件：`rc.3 → rc.5` 里唯一相关的包 `dsh-api-remotes` 只有 `client.js` 不同；它的 `lib/index.js`，也就是我们打补丁的那个服务端，逐字节相同。
- **`lib/` 相同是很强的「什么都不用做」证据。** 耦合点是本插件要打补丁的方法清单，不是产物形状——第 3 步那个例外除外。

## 2. 确认这个发布在 npm 上是完整的

workspace 碰到的每一个包都必须在新版本上存在，否则安装会在中途以很费解的方式失败。

```sh
node -e '
const { readFileSync } = require("node:fs")
const yaml = readFileSync("pnpm-workspace.yaml", "utf8")
const names = [...yaml.matchAll(/^  .(@deepseek-ai\/[a-z0-9-]+).:/gmu)]
  .map(m => m[1]).filter(n => n !== "@deepseek-ai/cordis")
console.log(names.join("\n"))
' | while read -r name; do
  npm view "$name@<new-version>" version >/dev/null 2>&1 || echo "MISSING: $name"
done
```

有两个 peer 不跟 DSH 一起编号。`cordis` 在 `pin-dsh-overrides.mjs` 里硬编码成 `4.1.0`，对着一个 `>=4.0.5 <4.2.0` 的 peer——这一线动了，两者一起改。`schemastery` 在这里不钉版本，但插件 peer 的是 `>=3.18.0 <4.0.0`：读新运行时实际解析到的那个，不是根 manifest 声明的（钉的是 `3.18.5`，lockfile 里是 `3.19.0`）。

## 3. 确认被打补丁的方法清单仍然成立

插入替换的是活着的 Host 服务实例上的方法，所以耦合点是**方法清单**，不是产物形状。`remote/patch-contract.ts` 导出方法清单，`remote/terminal-controller.ts` 拥有 `PATCHED_TERMINAL_METHODS`：

| 组 | 清单 |
|---|---|
| 文件、终端、运行时 | `PATCHED_TERMINAL_METHODS`、`REQUIRED_WORKSPACE_FILE_METHODS`、`REQUIRED_SUBPROCESS_METHODS`、`REQUIRED_SANDBOX_METHODS`、`REQUIRED_FS_METHODS`、`REQUIRED_WORKSPACE_CHANGES_METHODS`、`REQUIRED_WORKING_DIRECTORY_METHODS`、`REQUIRED_FILE_REFERENCE_METHODS` |
| 会话拥有的状态 | `REQUIRED_WORKSPACE_REGISTRY_METHODS`、`REQUIRED_COMMAND_METHODS`、`REQUIRED_SKILL_CATALOG_METHODS`、`REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS`、`REQUIRED_SESSION_CONTROLLER_RENAME_METHODS`、`REQUIRED_SESSION_CONTROLLER_MODEL_METHODS`、`REQUIRED_WORKSPACE_CONTROLLER_RENAME_METHODS`、`REQUIRED_SESSION_FORK_METHODS` |
| 镜像命名空间策略 | `REQUIRED_GOAL_METHODS`、`REQUIRED_AGENT_TEAM_METHODS`、`REQUIRED_JOB_CONTROLLER_METHODS`、`REQUIRED_SUBAGENT_METHODS`、`REQUIRED_MESSAGE_FEEDBACK_METHODS`、`REQUIRED_SESSION_FEEDBACK_METHODS`、`REQUIRED_TOOL_RESULT_METHODS`、`REQUIRED_AGENT_PRESET_METHODS`、`REQUIRED_APPROVAL_POLICY_METHODS`、`REQUIRED_PERMISSION_PRESET_METHODS`、`REQUIRED_USER_QUESTIONS_METHODS` |

**它们全都在运行时被强制**，经 `checkPatchContract()`，各自由 `apply()` 里自己的 adapter 调用。少一个方法不会让 Host 崩：adapter 把 `bypassed (<method>: absent)` 报进设置页读的那个状态，或报出一条 `dsh-waypoint: … is bypassed (…)` 的启动警告，那个面继续本地作答——一个说不清的空文件树就变成一个有名有姓的路由问题。`workspaceFiles` 与 `workingDirectory` 驱动 `fileRouting` / `workingDirectoryRouting`；其它每一份清单只记录而不抛，因为那些 adapter 都会降级成「原生方法作答」，日志行是那里唯一的症状。

**`PATCHED_TERMINAL_METHODS` 被检查两次。** `remote-terminal-controller.test.ts` 把这份清单与 Host 生成的 typert 面对比，于是新增的一个终端方法在那里失败，而不是静默跑在本地 PTY 上；它的 `ctx.inject` 还把同一份清单过一遍 `checkPatchContract()`，所以被改名的方法同样会被记录。测试失败时，把方法加进去并决定它能不能远端作答；永远不要把它从对比里删掉。

**`search` 不是一项要求。** 一个早于它的 Host 对其余每个文件操作都还能用，所以 `remote/files.ts` 用自己的、可追踪的恢复器把它加上，而不是列在这里——列在这里的话，一个没有它的 Host 会被报成坏的。

所以一次基线搬迁之后要一趟手工过：文件面板、一个远端终端、Forge 面板，以及在镜像会话上做一次归档/取消归档往返，而不是一次绿的单元套件。真实主机的验收 harness（`scripts/acceptance/`，见 [acceptance.md](acceptance.md)）负责场景覆盖得了的部分，它的迁移表写明它不覆盖什么。

### 3.1 文案补丁：四条字面量必须人工核对

有一处耦合无法靠方法清单发现：`client/workspace-delete-copy.ts` 会在删除工作区的模态框已经渲染之后，改写它里面的一句话。原因是 DSH 把这句话定义为 `@deepseek-ai/dsh-client-ui-workspace` 的 locale 值 `delete.desc`，而**没有任何受支持的覆盖方式**：

- 该包的 `locale/*.json` 只有 `{"meta":…}`，那句文案在打包后的字典里；
- `@deepseek-ai/dsh-client-locale/src/client/index.ts` 的 `register()` 在同一 namespace 已有该 locale 时**直接抛错**（`locale namespace "…" already has locale "…"`），它的 disposer 也只删除自己注册的那一份。

所以升级时要人工核对 `DSH_COPY` 里的四条字面量——两种语言各一段 `claim` 与一段 `replacement`——是否仍然对得上：

```
en: 'Its sessions will appear under Ungrouped.'
zh: '其会话将显示在“未分组”下。'
```

核对方法：从已安装应用的 `app.asar` 里读 `dsh/node_modules/@deepseek-ai/dsh-client-ui-workspace/src/client/locales.ts`，看 `delete.desc` 的 `en` 与 `zh` 值。`workspace-delete-copy.test.ts` 的输入是这段真实全文，所以拼写一变测试就会红——**那是我们要的信号，不要靠改期望值把它压掉**。

同一处还依赖 DSH 用弯引号把工作区名字包起来（`“{name}”`）。若换了引号样式，模态框不会被改写，症状是镜像工作区删除了却显示"会话将进入未分组"。

## 4. 在这一线成为基线之前，不要动 peer 范围

`engines.dsh` 与每一条 `@deepseek-ai/dsh*` peer 都写着 `>=0.2.2-rc.2 <0.3.0-0`，而两个求值器对它读法不同。**DSH** 用 `includePrerelease: true`（`dsh-app-boot` 里的 `unmetRequirements`），把范围内的每个 `0.2.x` 预发布都放进来。**npm 与 pnpm** 用 semver 的默认行为：`X.Y.Z` 的预发布只有在某个比较算子正好落在同一个元组*且*带预发布标签时才被接受。

| 运行时 | DSH 的判定 | npm 的判定 |
|---|---|---|
| `0.2.2-rc.2` … `0.2.2-rc.5`、`0.2.2` | ✅ | ✅ |
| `0.2.3-alpha.1`、`0.2.3-alpha.2` | ✅ | ❌ |
| `0.3.0-rc.1`、`0.3.0` | ❌ | ❌ |

范围放宽到覆盖 `0.2.3-alpha.*` 会让事情更糟：npm 把可选范围里的每条 DSH peer 解析成**最高**匹配，于是接受那些预发布会把 `dsh-api-terminal-controller@0.2.3-alpha.2` 拉进 `0.2.2-rc.5` 的安装里，一条本来装得干净的线开始装不上。它还同时需要 Cordis `~4.2.0-alpha.1` 与 schemastery `~3.20.0-alpha.1`——三个耦合的 peer 一起来。

这个窄口径的代价是诚实的：一个 `0.2.3-alpha.*` 用户没法 `npm install` 本插件，尽管 DSH 自己的门会接受它。DSH 用 pnpm 装插件（`execa(command ?? 'pnpm')`），pnpm 对 peer 冲突只警告，所以真实安装路径不受影响。只在这一线成为被测基线时才动这个范围，而且三个 peer 一起动；`packages/local-plugin/test/node/peer-range.test.ts` 按已发布运行时逐个钉住每个求值器的判定。

## 5. 挪动目标

```sh
pnpm install --frozen-lockfile          # 提交的 lock 仍须装得干净
node scripts/dev/pin-dsh-overrides.mjs <new-version>
pnpm install --no-frozen-lockfile       # 在 lock 之外解析，和 CI 一样
```

然后 `git checkout pnpm-workspace.yaml pnpm-lock.yaml`。这就是 CI 每次做的事，所以在一个没提交的目标上绿的 CI 就是继续下去的信号。

**然后挪版本：跑这道门禁，不要靠读清单。**

```sh
node scripts/check/check-dsh-version.mjs
```

它把 `.github/workflows/ci.yml` 的 `env.DSH_TARGET` 当成唯一权威，逐个核对每个必须跟着它走的落点，失败时点名文件、行号、当前值与应有的值。它会进 `pretypecheck`，所以 `pnpm typecheck` 就会跑到。

| 类别 | 落点 | 判定 |
|---|---|---|
| 字面钉 | `installer/src/options.ts` 的默认值**与** `HELP`、`provisioner.ts` 的 `FALLBACK_REMOTE_DSH_VERSION`、`namespace-policy.ts` 里那句散文式钉版、`scripts/dev/capture-stock-shapes.mjs` 的 `DEFAULT_VERSION`、`scripts/test/provision-host-agent.mjs` 的默认值 | 必须**精确等于** |
| 支持矩阵与示例 | `README.md`、`README.zh.md`、`packages/local-plugin/README.md`、`SECURITY.md`、`CONTRIBUTING.md`、`RELEASING.md`、`examples/local-plugin.patch.yml` | 每一处**形状**（徽章标签、徽章链接的 tag、`remoteDshVersion` 示例）都必须等于，不是"文件里出现过就行" |
| 声明不扫 | `CHANGELOG.md`、`pitfalls.md`、`open-items.md`、`architecture.md`、`session-adapters.md`、本页 §4 的范围表、`peer-range.test.ts` 的 `VERSIONS`、`acceptance/env.test.mjs` | 豁免，理由写在 `EXEMPT` 里 |

第三类为什么豁免：它们记的是**在某个发布上量到的事实**（改了就成篡改历史），或者按已发布运行时逐条钉住判定（`peer-range.test.ts` 的表必须留着 0.2.2 的条目，它断言的是范围而不是基线）。所以门禁是**显式站点表**，不是"grep 旧版本号"——后者会永久红，一周内就会被关掉。

两种结构性失败同样是**硬失败**，别嫌它吵：站点文件不存在（清单与磁盘漂移），或某个站点的正则匹配不到（那一行被重写，于是这个钉**静默地不再被检查**）。后者正是这道门禁存在的理由：0.3.0-rc.1 那次搬迁，支持矩阵、一个脚本的 `DEFAULT_VERSION`、以及清单本身全都还写着 0.2.2-rc.5，每一处都是靠人眼读散文发现的。

> `docs/usage/operations.md` 曾被列在这份清单里，但它其实没有字面版本钉，已从站点表移除。

有三个测试断言了版本，必须跟着改：`packages/installer/test/installer.test.ts`（解析出来的默认值）、`packages/local-plugin/test/node/provisioner.test.ts`（`FALLBACK_REMOTE_DSH_VERSION`）、`packages/local-plugin/test/node/peer-range.test.ts`（支持的元组，在次版本线移动时）。`packages/installer/test/errors.test.ts`、`packages/installer/test/progress-needles.test.ts`、`packages/local-plugin/test/node/host-discovery.test.ts`、`packages/local-plugin/test-e2e/remote-forward.e2e.ts` 与 `scripts/acceptance/drivers/host.mjs` 只需要保持一致，不必改数字。

```sh
pnpm build && pnpm typecheck && pnpm test && node scripts/release/release-plugin.mjs
```

根形式很重要：`pnpm -r` 跳过根包，所以 `-r typecheck` 从不跑旧产物守卫，`-r test` 从不跑 `scripts/**/*.test.mjs`。

每一种兼容性失败都在点名哪里动了：

- **类型检查在某个 DSH 类型上失败。** 插件直接消费 DSH 的 client 与 session 类型。改调用点；不要放宽类型或加一个 cast。
- **某个 client bundle 测试失败。** `client-bundle.test.ts` 钉住原生 UI 调的注册面：`settings.section` 的 id、locale、order，以及它注入的 `api.state`。
- **某个验收场景失败。** 对你控制的主机跑 `node scripts/acceptance/suite.mjs --target <ssh-alias>`；这个 harness 只在本地跑，和它替代掉的那个套件一样。一个 `environment-invalid` 判定（退出码 2）意味着主机是问题、不是这个发布——先读它的 `problems` 列表。
- **远端审批不再到达本地 UI。** `cordis.patch.yml` 让 `dsh-api-remotes` 保持启用，而审批桥以 `{ prepend: true }` 注册以赢下 `approval/request` 那条 waterfall；那个顺序是第一个嫌疑。

## 6. 搬动提交的基线

`pnpm-workspace.yaml` 与 `pnpm-lock.yaml` 承载基线。三个陷阱：

- **就地改字符串；不要让脚本重建清单。** `pin-dsh-overrides.mjs` 从**已安装的树**重写 `overrides`，所以跑它可能增删条目。查找替换能保住成员固定——确认数量没变（今天 72：71 个 `@deepseek-ai/dsh-*` 加 `cordis`）。
- **`pnpm install --lockfile-only` 不会重新解析。** 它报 `Already up to date` 并把旧版本留在 lockfile 里，于是 `--frozen-lockfile` 对着一个陈旧的树通过。删掉 `pnpm-lock.yaml` 重新生成，然后确认 `grep -c '<new-version>' pnpm-lock.yaml` 非零、旧版本为 `0`。
- **漏掉一个 manifest，lockfile 就会留着旧版本。** 一条残留条目意味着某个 `package.json` 还声明着它：`git grep -n '<old-version>' -- '*package.json'`。

脚本只重写 `overrides`，所以 `minimumReleaseAgeExclude` 会留着旧字符串——两份清单都要扫一遍，并同步 `devDependencies` 里的钉版，它们在安装时会被 override 掉，但会误导下一个读的人。然后 `pnpm install --frozen-lockfile` 和 [§5](#5-挪动目标) 的那条链。

## 7. 重新确认桌面外壳的能力面

客户端是**同一份产物**跑在两个宿主里：DSH Web profile（普通浏览器）与 DSH Desktop（Electron 外壳）。`packages/local-plugin/package.json` 声明 `dsh.client.platform: "web"`，两边加载的是同一个 `lib/client.js`，但宿主给的**能力面不同**，而且差异是单向的：桌面侧缺的东西在 Web 上测不出来，失败又全是静默的。

这些事实住在 **`resources/app.asar` 里，不在本仓库**，所以每次挪基线都要重新核对一遍，不能靠记忆：

| 能力 | Web profile | 桌面外壳 | 怎么核对 |
|---|---|---|---|
| `window.open` 新窗口 | 正常 | **一律被拒** | `lib/main.js` 里主窗口的 `setWindowOpenHandler` 是否仍无差别返回 `{ action: 'deny' }` |
| 外部链接 | `window.open` | http(s) **导航**被 `will-navigate` 拦下后交给 `shell.openExternal` | 同一个 `createWindow` 里的 `will-navigate` 分支 |
| `location.assign(外部地址)` | 把应用导航走 | 交给系统浏览器 | 同上 |
| `dshDesktop.browser` | 不存在（无 preload） | 主 frame 上有完整产品桥 | `lib/preload-app.cjs` 里 `exposeInMainWorld("dshDesktop", …)` 的条件 |
| `__DSH_DIRECTORY_PICKER__` | 不存在 | 存在，走原生 `dialog.showOpenDialog` | preload 的 expose 列表 |
| `navigator.clipboard` | 浏览器权限 | 主进程对**除 `media` 外全部放行** | `installMicrophonePermissions` 里 `permission !== "media"` 的分支 |
| 页面 origin | `http://127.0.0.1:<port>` | `dsh-app://app` | `registerSchemesAsPrivileged` 的 privileges |
| CSP | Host 决定 | 主进程**不注入** | 搜 `Content-Security-Policy` 应无命中 |

读 `app.asar` 要经应用自己的二进制（普通 Node 打不开）：`ELECTRON_RUN_AS_NODE=1 "./DeepSeek Harness.exe" -e "…"`。

判定「我在外壳里」的**唯一**可靠依据是 `dshDesktop.browser.acquire` 存在，不是全局本身（non-main frame 只有一个 `{ protocolVersion }`）、不是协议名、不是 `process`（`sandbox` + `contextIsolation` 全开）。实现在 `packages/local-plugin/src/client/open-browser.ts` 的 `desktopShellPresent`。

两处不随 DSH 版本变、因此写在这里的结论：

- **一个被拒绝的句柄不等于没有载体。** 桌面端 `window.open` 必然返回 `null`，把返回值当成「能不能打开」的答案会让动作退化成「关掉刚被拒绝的占位窗口」——按钮转了、停了、什么都没发生。这是 v1.4.0 引入「先占后导」后、直到 v1.5.0 之后才被用户发现的缺陷。
- **测试桩必须能表达两个宿主。** 只测「弹窗没被拦的浏览器」的桩，对桌面端零证据力。`packages/local-plugin/test/support/host-double.ts` 是这条的唯一实现；端到端那一侧是 `scripts/acceptance/drivers/desktop.mjs` 与 `--driver desktop`。

## 8. 记下来

把一个版本升级提交进 README 之前，先确认 `releases/tag/dsh-v<version>` 答 `200`——支持表里出现过的那个 404 正是这类查找替换带来的。不要为了适配本身去升插件版本（见 [AGENTS.md](../../AGENTS.md)）。把这个搬迁记在发布说明写的地方：新条目写进 `## Unreleased`，发布时整节改名为 `## <version>`，因为 `release-notes.mjs` 精确匹配那个标题。

这一页只写可执行的动作，不记版本之间的对照数字：CHANGELOG 留着每次发布的摘要。

相关页：[development.md](development.md)、[testing.md](testing.md)、[acceptance.md](acceptance.md)、[protocol.md](../internals/protocol.md)、[pitfalls.md](pitfalls.md)
