# 适配新的 DSH 版本

这页写给维护者，回答一个问题：把仓库钉的那个 DSH 版本往前挪一格，要按什么顺序做，每一步失败说明什么。DSH 是预发布阶段的移动靶，没有任何东西会自动升级：提交的基线加 CI 的 `DSH_TARGET` 钉住一个测过的版本，这页讲的就是这个钉子怎么挪。

机械检查与基线搬运走 `node scripts/release/adapt/adapt-dsh.mjs check <version> [--probe]` 和
`node scripts/release/adapt/adapt-dsh.mjs bump <version>`（也可用 `pnpm dsh:check`、`pnpm dsh:bump`）。
`check` 只读：报告渠道、npm 完整性、支持范围、GitHub tag、将改写的站点与残留旧版本；`--probe`
在系统临时目录建一次性 profile，核对文案、终端面和方法形状；`--compare-libs` 加比构建产物，
已在新目标上复测时用 `--compare-from <previous-version>` 指向前一版。`--compare-libs` 报告实际
比较的包数，空树或误传 package scope 目录会直接失败，不再把空集当成“无差异”。
`bump` 只就地移动声明的版本站点、workspace 钉版和三个 manifest 的 DSH devDependency，再重新生成
lockfile 并跑版本门禁。源码兼容、测试期望、`DSH_COPY`、`PATCHED_TERMINAL_METHODS`、peer 范围、
桌面外壳能力与真实主机验收仍需 agent 或维护者判断；下面各节说明它们为什么不能自动化。

## 1. 先测量，再决定

有过两个自信的错误答案，都是量错了对象：「这个版本不兼容」，以及「有个包不一样所以有活要干」。

**先看渠道。** `check` 会打印 `@deepseek-ai/dsh` 的 dist-tags。`alpha` 不是多数用户在跑的——这不改变这一线要不要适配，只改变 peer 范围该有多保守。

**跑得起来吗，插件装得进去吗？** `check <version> --probe` 在临时目录按仓库的 `overrides`、捕获工具
需要的具体服务包及其 peer 先装运行时、再装可选的插件包（`--plugin-tarball <tgz>`）；它沿用真实
profile 的前两个键，并加 `dangerouslyAllowAllBuilds` 以免一次性探针停在原生依赖的构建脚本上。一个只有插件的空目录不是测试：
npm 会编出一个没有真实 profile 会有的可选 peer 解析结果，然后报一个在跑 DSH 的机器上根本不会
发生的冲突。

```sh
node scripts/release/adapt/adapt-dsh.mjs check <new-version> --probe --plugin-tarball /path/to/dsh-waypoint-<version>.tgz
```

**变了什么？** 不是版本号暗示的东西，也不是 changelog 提到的东西——比构建产物。
`--compare-libs` 把当前目标与候选版本各装进临时目录，按包的 `lib/` 文件哈希差集报告。

```sh
node scripts/release/adapt/adapt-dsh.mjs check <new-version> --probe --compare-libs --json
# 已经搬好基线后再和前一版比：
node scripts/release/adapt/adapt-dsh.mjs check <new-version> --probe --compare-libs --compare-from <previous-version> --json
```

- **一个包不一样，不自动是我们的问题。** 比文件即可判断差异是不是我们打补丁的那一层；只有同一层 `lib/` 改变，才需要读具体方法契约。
- **`lib/` 相同是很强的「什么都不用做」证据。** 耦合点是本插件要打补丁的方法清单，不是产物形状——第 3 步那个例外除外。

## 2. 确认这个发布在 npm 上是完整的

workspace 碰到的每一个包都必须在新版本上存在，否则安装会在中途以很费解的方式失败。
`check` 和 `bump` 都会逐个核对 `pnpm-workspace.yaml` 的 `overrides` 里的所有 DSH 包；`unknown`
（网络或认证失败）不算存在。

```sh
node scripts/release/adapt/adapt-dsh.mjs check <new-version>
```

有两个 peer 不跟 DSH 一起编号。`cordis` 在 `pin-dsh-overrides.mjs` 里是 `4.2.1`，对着一个 `>=4.2.0 <4.3.0` 的 peer——DSH 的运行时依赖动了，两者一起改。`schemastery` 在这里不钉版本，但插件 peer 的是 `>=3.20.0 <4.0.0`：读新运行时实际解析到的那个，不是根 manifest 声明的，以 lockfile 为准。

## 3. 确认被打补丁的方法清单仍然成立

插入替换的是活着的 Host 服务实例上的方法，所以耦合点是**方法清单**，不是产物形状。`remote/patch-contract.ts` 导出方法清单，`remote/terminal-controller.ts` 拥有 `PATCHED_TERMINAL_METHODS`：

| 组 | 清单 |
|---|---|
| 文件、终端、运行时 | `PATCHED_TERMINAL_METHODS`、`REQUIRED_WORKSPACE_FILE_METHODS`、`REQUIRED_DESKTOP_FILE_METHODS`、`REQUIRED_SUBPROCESS_METHODS`、`REQUIRED_SANDBOX_METHODS`、`REQUIRED_SANDBOX_POLICY_METHODS`、`REQUIRED_FS_METHODS`、`REQUIRED_WORKSPACE_CHANGES_METHODS`、`REQUIRED_WORKING_DIRECTORY_METHODS`、`REQUIRED_FILE_REFERENCE_METHODS` |
| 会话拥有的状态 | `REQUIRED_WORKSPACE_REGISTRY_METHODS`、`REQUIRED_COMMAND_METHODS`、`REQUIRED_SKILL_CATALOG_METHODS`、`REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS`、`REQUIRED_SESSION_CONTROLLER_RENAME_METHODS`、`REQUIRED_SESSION_CONTROLLER_MODEL_METHODS`、`REQUIRED_WORKSPACE_CONTROLLER_RENAME_METHODS`、`REQUIRED_SESSION_FORK_METHODS` |
| 卡片桥依赖的探针 | `REQUIRED_TYPERT_GATEWAY_METHODS` |
| 镜像命名空间策略 | `REQUIRED_GOAL_METHODS`、`REQUIRED_AGENT_TEAM_METHODS`、`REQUIRED_JOB_CONTROLLER_METHODS`、`REQUIRED_SUBAGENT_METHODS`、`REQUIRED_MESSAGE_FEEDBACK_METHODS`、`REQUIRED_SESSION_FEEDBACK_METHODS`、`REQUIRED_TOOL_RESULT_METHODS`、`REQUIRED_AGENT_PRESET_METHODS`、`REQUIRED_APPROVAL_POLICY_METHODS`、`REQUIRED_PERMISSION_PRESET_METHODS`、`REQUIRED_USER_QUESTIONS_METHODS` |

**它们全都在运行时被强制**，经 `checkPatchContract()`；安装在 `surface-executor.ts` 按 `surface-manifest.ts` 的可执行行统一进行，单方法适配器由自己的 `install*` 开头检查。少一个方法不会让 Host 崩：adapter 把 `bypassed (<method>: absent)` 报进设置页读的那个状态，或报出一条 `dsh-waypoint: … is bypassed (…)` 的启动警告，那个面继续本地作答——一个说不清的空文件树就变成一个有名有姓的路由问题。`workspaceFiles` 与 `workingDirectory` 驱动 `fileRouting` / `workingDirectoryRouting`；桌面端路径打开拒绝对宿主级的 `desktopFiles`（`REQUIRED_DESKTOP_FILE_METHODS`，安装时还对照 `DESKTOP_FILE_SIGNATURES`），路径归属观察者核对 `sandboxPolicy`（`REQUIRED_SANDBOX_POLICY_METHODS`，对照 `SANDBOX_POLICY_SIGNATURES`）；其它每一份清单只记录而不抛，因为那些 adapter 都会降级成「原生方法作答」，日志行是那里唯一的症状。

`typertGateway.hasLiveClient` 不同：`apply()` 调用 `assertAnsweringClientContract`，缺失或形状变了直接报错而不是告警，因为这个探针没有可降级的原生实现。升级 DSH 时要同时核对 `TYPERT_GATEWAY_SIGNATURES` 与 `scripts/lib/dsh-release.mjs` 的 `SIGNATURE_TABLES_BY_SERVICE`，以及 `scripts/dev/capture-stock-shapes.mjs` 的 `SERVICES` 捕获入口。`sandboxPolicy` 两张表都在；`desktopFiles` 目前有 `DESKTOP_FILE_SIGNATURES` 并安装时自行核对，但未进 `SIGNATURE_TABLES_BY_SERVICE` 与 `SERVICES`，`check --probe` 不会像其它服务那样覆盖它。

**`PATCHED_TERMINAL_METHODS` 被检查两次。** `remote-terminal-controller.test.ts` 把这份清单与 Host 生成的 typert 面对比，于是新增的一个终端方法在那里失败，而不是静默跑在本地 PTY 上；`surface-manifest.ts` 的 `host/terminal-controller` 行把它同时列为 `methods` 和 `TERMINAL_CONTROLLER_METHOD_SIGNATURES` 的签名表，`installSurfaceExecutor` 安装前会过一遍 `checkPatchContract()` 与 `checkStockShape()`，所以被改名或形状改变的方法同样会被记录。测试失败时，把方法加进去并决定它能不能远端作答；永远不要把它从对比里删掉。

`check --probe` 也会把目标版本的 typert 面与这份清单对比，并核对已声明的方法形状；它会把声明过
但未被捕获、或捕获失败的服务标为未验证，需要 agent 或维护者判断。可测量的系统服务从具体 provider
（`dsh-fs-sandbox`、`dsh-subprocess-local`、`dsh-sandbox-local`）沿原型链取形状；`workspaceChanges`
没有类，探针执行其 `apply(ctx)` 并截获 `ctx.provide('workspaceChanges', …)` 的对象再测量方法形状。
`checks`/`sessionSkillCatalog`/`fileReferences` 与各命名空间服务都有捕获入口；只有 `fs`、`subprocess`、
`sandbox` 因可换 provider 保留名称检查并注明原因。每张签名表与 `SIGNATURE_TABLES_BY_SERVICE` 由测试
钉住；`OPTIONAL_SESSION_CONTROLLER_PATH_METHODS` 的目标版本没有这些方法时按可选跳过，存在但形状变化
才告警。运行时安装器会在替换前同时核对方法名、stock 形状与替换函数形状，不一致就不打补丁并记录
`bypassed`。

**`search` 是当前支持线的必需方法。** 目标 0.4.0-rc.1 的 `WorkspaceFiles` 暴露 `search(scope, location, request, signal)`，其中 `scope` 是 `{ sessionId, roots }`、`location` 是 `{ hostId?, path }`；它列在 `REQUIRED_WORKSPACE_FILE_METHODS` 与 `WORKSPACE_FILE_METHOD_SIGNATURES` 里（arity 4）。缺少它的 Host 会在启动契约检查里被报成 bypassed，而不是被补一个合成方法。

所以一次基线搬迁之后要一趟手工过：文件面板、一个远端终端、Forge 面板，以及在镜像会话上做一次归档往返（远端归档成功后本地影子被删除，在远端 DSH 取消归档后下一趟同步重建影子），而不是一次绿的单元套件。真实主机的验收 harness（`scripts/acceptance/`，见 [acceptance.md](acceptance.md)）负责场景覆盖得了的部分，它的迁移表写明它不覆盖什么。

### 3.1 文案补丁：四条字面量必须人工核对

有一处耦合无法靠方法清单发现：`client/workspace-delete-copy.ts` 会在删除工作区的模态框已经渲染之后，改写它里面的一句话。原因是 DSH 把这句话定义为 `@deepseek-ai/dsh-client-ui-workspace` 的 locale 值 `delete.desc`，而**没有任何受支持的覆盖方式**：

- 该包的 `locale/*.json` 只有 `{"meta":…}`，那句文案在打包后的字典里；
- `@deepseek-ai/dsh-client-locale/src/client/index.ts` 的 `register()` 在同一 namespace 已有该 locale 时**直接抛错**（`locale namespace "…" already has locale "…"`），它的 disposer 也只删除自己注册的那一份。

所以升级时要核对 `DSH_COPY` 里的四条字面量——两种语言各一段 `claim` 与一段 `replacement`——是否
仍然对得上。`check --probe` 会从目标运行时的 `locales.ts` 读 `delete.desc`，对照两条 `claim` 与
引号假设；不一致时标为需要 agent 判断，`replacement` 仍由我们决定：

```
en: 'Its sessions will appear under Ungrouped.'
zh: '其会话将显示在“未分组”下。'
```

核对来源是 `dsh-client-ui-workspace/src/client/locales.ts` 的 `delete.desc`（`en` 与 `zh` 值），
已安装应用里它在 `app.asar` 的同一路径下。`workspace-delete-copy.test.ts` 的输入是这段真实全文，
所以拼写一变测试就会红——**那是我们要的信号，不要靠改期望值把它压掉**。

同一处还依赖 DSH 用弯引号把工作区名字包起来（`“{name}”`）。若换了引号样式，模态框不会被改写，症状是镜像工作区删除了却显示"会话将进入未分组"。

## 4. 支持范围：只跟随 0.4

`engines.dsh`、`dsh.compatibility.dsh` 与每一条 `@deepseek-ai/dsh*` peer 都写着同一个单段范围：

    >=0.4.0-rc.1 <0.5.0-0

DSH 用 `includePrerelease: true`（`dsh-app-boot` 里的 `unmetRequirements`）；npm 与 pnpm 用 semver 的默认行为，`0.4.0-rc.*` 只有在比较算子落在同一元组且带预发布标签时才被接受，所以下界写成 `0.4.0-rc.1`，更早的次版本线（0.2.x、0.3.x）被明确拒绝。移动基线时同时移动三个耦合 peer（`cordis`、`schemastery` 和 DSH 版本线），`packages/local-plugin/test/node/peer-range.test.ts` 逐条钉住两个求值器对目标的判定，也钉住 `cordis`（`>=4.3.0 <4.4.0`）与 `schemastery`（`>=3.21.0 <4.0.0`）在两个 manifest 里的默认范围及接受/拒绝版本。

支持范围的下界就是当前基线 0.4.0-rc.1；本仓库不再为 0.3 线保留旧 Host 回退或旧事件分支。`.github/workflows/ci.yml` 的 `DSH_TARGET` 固定在 0.4.0-rc.1，`scripts/dev/capture-stock-shapes.mjs <version>` 可以按指定 rc 包出形状表作对照。

## 5. 挪动目标

```sh
node scripts/release/adapt/adapt-dsh.mjs check <new-version> --probe
node scripts/release/adapt/adapt-dsh.mjs bump <new-version> --dry-run
```

`check` 不改 checkout，回答「这个目标在现有树上会出什么问题」；`bump --dry-run` 列出将改写的站点。
CI 的临时试钉仍由 `scripts/dev/pin-dsh-overrides.mjs` 完成：它从已安装的树重建 `overrides`，
可能增删成员，所以只用于 CI，不用来搬提交的基线。

**然后挪版本：跑这道门禁，不要靠读清单。**

```sh
node scripts/release/adapt/adapt-dsh.mjs bump <new-version>
node scripts/check/check-dsh-version.mjs
```

`bump` 改完声明站点与钉版后删除并重新生成 `pnpm-lock.yaml`，核对新版本出现、旧版本为 `0`，然后
再跑版本门禁；它不改源码、测试期望或 peer 范围。门禁把 `.github/workflows/ci.yml` 的
`env.DSH_TARGET` 当成唯一权威，逐个核对每个必须跟着它走的落点，失败时点名文件、行号、当前值与
应有的值。它会进 `pretypecheck`，所以 `pnpm typecheck` 就会跑到。

| 类别 | 落点 | 判定 |
|---|---|---|
| 字面钉 | `installer/src/options.ts` 的默认值**与** `HELP`、`provisioner.ts` 的 `FALLBACK_REMOTE_DSH_VERSION`、`surface-manifest.ts` 里的散文式钉版、`scripts/dev/capture-stock-shapes.mjs` 的 `DEFAULT_VERSION`、`scripts/dev/provision-host-agent.mjs` 的默认值 | 必须**精确等于** |
| 支持矩阵与示例 | `README.md`、`README.zh.md`、`packages/local-plugin/README.md`、`SECURITY.md`、`CONTRIBUTING.md`、`RELEASING.md`、`examples/local-plugin.patch.yml` | 每一处**形状**（徽章标签、徽章链接的 tag）都必须等于，不是"文件里出现过就行" |
| 声明不扫 | `CHANGELOG.md`（已发布段落记录了当时版本） | 豁免，理由写在 `EXEMPT` 里 |

门禁是**显式站点表**，不是"grep 旧版本号"；两种结构性失败同样是**硬失败**：站点文件不存在（清单与磁盘漂移），或某个站点的正则匹配不到（那一行被重写，于是这个钉静默地不再被检查）。

> `docs/usage/operations.md` 曾被列在这份清单里，但它其实没有字面版本钉，已从站点表移除。

有三个测试断言了版本，必须跟着改：`packages/installer/test/installer.test.ts`（解析出来的默认值）、`packages/local-plugin/test/node/provisioner.test.ts`（`FALLBACK_REMOTE_DSH_VERSION`）、`packages/local-plugin/test/node/peer-range.test.ts`（支持的元组，在次版本线移动时）。`packages/installer/test/errors.test.ts`、`packages/installer/test/progress-needles.test.ts`、`packages/local-plugin/test/node/host-discovery.test.ts`、`packages/local-plugin/test-e2e/remote-forward.e2e.ts` 与 `scripts/acceptance/drivers/host.mjs` 只需要保持一致，不必改数字。

如果新发布带新的 session 格式迁移包或新增同日志引用字段，`packages/local-plugin/test/node/replay-references-contract.test.ts` 会以该版本的 `remapV3References`/审计 switch 为 oracle 失败：把 `packages/local-plugin/src/mirror/replay-references.ts` 的引用表和对应真实 V4 校验用例一起更新，不要退回“把所有数字都重映射”的通用遍历。版本门禁与这份契约测试都通过后，再按下面的顺序验证。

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

`pnpm-workspace.yaml` 与 `pnpm-lock.yaml` 承载基线。`bump` 固化三件事：

- **就地改字符串，不重建清单。** 它只替换匹配形状里的版本号，`overrides` 与
  `minimumReleaseAgeExclude` 的成员集合和 `cordis` 不变。
- **删除 `pnpm-lock.yaml` 后重新解析。** `pnpm install --lockfile-only` 报 `Already up to date` 并
  留下旧版本。`bump` 删除后运行 `pnpm install --no-frozen-lockfile`，再核对新版本出现、旧版本为 `0`、
  `@deepseek-ai/dsh-session` 解析到新版本。
- **`pnpm-workspace.yaml` 与三个 manifest 一起改。** `bump` 改 CI、声明站点、workspace 两份版本清单和
  根/插件/agent 的 DSH devDependency；其余仍含旧版本的文件在结果里列出来供 agent 审阅。

任何待改文件有未提交改动时 `bump` 拒绝覆盖。它不改 `CHANGELOG.md`，也不处理 [§5](#5-挪动目标)
的验证、测试期望和 [§7](#7-重新确认桌面外壳的能力面) 的桌面核对；完成后运行那条验证链。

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

- **一个被拒绝的句柄不等于没有载体。** 桌面端 `window.open` 必然返回 `null`，把返回值当成「能不能打开」的答案会让动作退化成「关掉刚被拒绝的占位窗口」——按钮转了、停了、什么都没发生。**测试桩必须能表达两个宿主。** 只测「弹窗没被拦的浏览器」的桩，对桌面端零证据力。`packages/local-plugin/test/support/host-double.ts` 是这条的唯一实现；端到端那一侧是 `scripts/acceptance/drivers/desktop.mjs` 与 `--driver desktop`。

## 8. 记下来

把一个版本升级提交进 README 之前，先确认 `releases/tag/dsh-v<version>` 答 `200`——支持表里出现过的那个 404 正是这类查找替换带来的。不要为了适配本身去升插件版本（见 [AGENTS.md](../../AGENTS.md)）。把这个搬迁记在发布说明写的地方：新条目写进 `## Unreleased`，发布时整节改名为 `## <version>`，因为 `release-notes.mjs` 精确匹配那个标题。

这一页只写可执行的动作，不记版本之间的对照数字：CHANGELOG 留着每次发布的摘要。

相关页：[development.md](development.md)、[acceptance.md](acceptance.md)、[protocol.md](../internals/protocol.md)
