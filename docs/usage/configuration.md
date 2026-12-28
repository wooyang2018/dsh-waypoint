# 配置参考

这页写给要改默认值、为某台主机放宽某个超时、或排障时想知道"这个数字从哪来"的运维与排障者。它回答一个问题：**每个配置键的默认值是什么、它控制什么、什么时候才该改它**。键名、默认值与取值范围都来自 `packages/local-plugin/src/config.ts` 与 `packages/remote-agent/src/config.ts` 各自的 `CONFIG_FIELDS` 字段表；schema 与 `resolveConfig` 都由那张表生成，这页是它的中文说明。

操作步骤见 [operations.md](operations.md)，凭据落在哪台机器的取舍见 [security.md](security.md)。

## 本页导航

**这是一张查表页，不是读一遍的页。** 你多半只想知道某一个键是什么。

| 你要做的事 | 节 |
|---|---|
| 先搞清楚一个键到底该写在哪一层 | [§1](#1-配置为什么有两个层级) |
| 查本地插件的键 | [§2](#2-本地插件)——按路径 / 连接 / 部署 / 凭据 / 镜像 / 转发 / 偏好分组 |
| 查远端 agent 的键 | [§3](#3-远端-agent) |
| 想知道**哪些键真的会被改** | [§4](#4-常改与不该改)——按被改到的频率排，先看这张 |
| 默认值从哪来、为什么是这个数 | [§5](#5-默认值从哪来) |

## 1. 配置为什么有两个层级

一次远端开发涉及**两个** DSH 进程，各自读自己的配置，谁也不读对方的：

```text
本地 DSH 进程                             远端主机
┌──────────────────────────┐            ┌───────────────────────────┐
│ dsh-waypoint             │            │ dsh-waypoint-agent        │
│ 本地配置                  │  隧道      │ 远端配置                   │
│ · 怎么连、怎么装          │            │ · 绑定地址、令牌            │
│ · 镜像哪些会话、多久轮询   │            │ · 快照多大、心跳多快        │
│ · key 放哪              │            │ · 等人类回答多久            │
└──────────────────────────┘            └───────────────────────────┘
```

这条分界不是整理癖，而是**所有权**：远端 agent 无法读本地 profile 的配置，本地插件也无法在远端进程启动的那一刻改它的 schema。所以每个键都必须落在**读它的那个进程**里，没有"统一配置中心"这个选项。

由此产生三条实践规则：

1. **一个键只在一个层级存在。** 想改"镜像多少事件"只能改本地；想改"心跳多久一次"只能改远端。两边都没有同名键，所以不存在"改错了地方"这种模糊失败——改错了就是没生效。
2. **改本地配置要重启 DSH，改远端配置要重装 agent。** 本地 schema 由 profile 加载时校验；远端 schema 由远端进程启动时读，而远端进程由 provision 安装的 patch 层提供配置。**Reinstall remote agent** 是让远端配置变更生效的方式。
3. **远端那些键在多数部署里不该被改。** 默认值是本插件 provision 出来的主机所用的值；它们存在的理由是"某些部署需要不同的值"，不是"你应该自己调"。

本地配置写在 profile 的插件条目里：

```yaml
- id: dsh-waypoint
  config:
    mirrorMaxEvents: 5000
```

远端配置写在远端 profile 的同一位置，键名是 `dsh-waypoint-agent`。可按原样抄的两份模板在 `examples/local-plugin.patch.yml` 与 `examples/remote-agent.patch.yml`——它们按 schema 顺序列出全部键。

一个 `~` 开头的路径在这里的展开规则值得注意：`stateDir` 的前导 `~` 与相对路径按 **`DSH_HOME`** 展开，不是按操作系统 home，所以 `~/.dsh/remote` 会变成 `<DSH_HOME>/.dsh/remote`，要指到真正的家目录得用绝对路径。`sshConfigPath` 的 `~` 按操作系统 home 展开，相对路径则钉在 `<DSH_HOME>`；`remoteStateFile` 与 `remoteDshHome` 是远端表达式，不做本地展开——原样送到远端 shell，由那边展开。

## 2. 本地插件

### 2.1 路径与可执行文件

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `stateDir` | `''` → `$DSH_HOME/waypoint` | 本地状态目录：`hosts.json`、`mirrors.json`（只存工作区绑定）、`preferences.json`、`test-visibility.json` 都在这儿 | 多个 DSH profile 共用一份主机记录时；或要把状态放到加密卷上 |
| `sshBinary` | `ssh` | SSH 可执行文件 | PATH 上的 `ssh` 是包装脚本、或需要指定绝对路径时 |
| `sshConfigPath` | `''` → `~/.ssh/config` | 发现流程扫描的 SSH 客户端配置 | 用 `Include` 拆分配置、或想只扫一份精简列表时 |
| `remoteStateFile` | `''` → `<remoteDshHome>/waypoint-agent/agent.json` | 远端发现文档的路径 | 远端 `DSH_HOME` 与默认不同、却又不便改 `remoteDshHome` 时 |

`stateDir` 值得一个警告：它同时是**凭据**位置。`hosts.json` 里有每台主机的 bearer token，默认 `0600`。把这个目录放进任何被同步或被版本控制的地方都等于泄露令牌。

### 2.2 连接与时序

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `probeTimeoutMs` | `10000`（1 000–120 000） | 单次 SSH 探测（读 `agent.json`、`ssh -V` 之类）的超时 | 高延迟链路（跨洲、跳板机）上探测稳定超时时 |
| `connectTimeoutMs` | `15000`（1 000–120 000） | 一次连接的总体超时 | 同上；比 `probeTimeoutMs` 更该调的那个 |
| `healthIntervalMs` | `15000`（2 000–600 000） | 健康检查间隔 | 想更快发现断连；或反过来，减轻对主机的打扰 |
| `reconnect` | `true` | 传输失败后是否自动重连 | 只在确实要手动掌控连接时关掉。关掉后隧道一断就停在断开态 |
| `maxReconnectDelayMs` | `30000`（1 000–600 000） | 重连退避的上限；窗口用尽后的低频探测也用它当间隔 | 主机启动很慢时调大，减少无效尝试 |
| `reconnectWindowMs` | `120000`（0–3 600 000） | **一段故障**允许持续多久之后停止自动重连。从第一次失败开始计时，不是从上次健康开始——所以几次小抖动不会累加成一次放弃。`0` = 永不放弃 | 一台你预期会重启、但重启要一两分钟的主机 |
| `strictHostKeyChecking` | `accept-new` | `yes` / `no` / `accept-new` | 见 [security.md](security.md) §4：严格校验用 `yes` 加准备好的 `known_hosts` |

`reconnectWindowMs` 量的是**一段故障**的长度，因为那才是运维知道的事：「这台机器重启要一分钟」是一句关于时钟的话，而一分钟里能塞几次尝试取决于每次尝试本身多慢。

窗口用尽**不等于放弃**：主机进 `waiting`（不是 `error`），插件此后只按 `maxReconnectDelayMs` 低频探测一次 discovery，主机一回来就自动接上。点 **Connect** 仍然立即尝试。

状态文件只在远端 agent 绑定监听端口后写一次：记录 pid、端口与版本，进程退出或被杀都不会改写它。连接时由宿主机探针回答 pid 是否存活、命令是否像 `node`/`dsh`、记录的端口能否连上。探针报告 `not-running`（pid 已死、命令不匹配或端口连不上）时，`autoProvision` 为真且 `remoteStart` 不是 `none` 就**重启**远端；`autoProvision` 为假或 `remoteStart: none` 时只把错误报出来并安排重连。状态文件缺失（`absent`）且 `autoProvision` 为真时才安装。任何情况下都不会把「已安装但未运行」当成「这台主机没装过」而跑一次完整的 `npm install`。

`strictHostKeyChecking` 不再接受 `ask`：连接在后台起，没有人会回答那个交互式提示，它只会表现为挂住；写入 `ask` 会被配置校验拒绝。

### 2.3 部署（provisioning）

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `autoProvision` | `true` | 发现不到 agent 时是否自己装 DSH 与 agent；发现已安装但未运行时是否自动重启。**它同时是该主机连接期是否由插件代为启用受管官方可选套件的授权**：生效值为真时每次新连接调用远端 agent 的 `/bundles/ensure`，由原生 `pluginManager` 启用安装自带的受管套件（Forge；本地 profile 组合 Timeline 时也包括 Timeline）。原生回答 `restart-required` 时按 `remoteStart` 每显式连接周期最多自动重启一次，预算由所有受管套件共用。为假时不调用 ensure、不写远端 profile、不触发因套件而起的重启 | 一台必须人工维护的主机：关掉它，插件只连不管（不装也不重启，也不代为启用受管套件）。这是“人工维护”的受支持做法；远端已启用的套件仍照常使用 |
| `remoteDshHome` | `~/.dsh` | 远端 DSH home | 远端用独立的 home（测试环境、多账户）时 |
| `remoteGlobalPrefix` | `''` → `npm prefix -g` | 拥有 `dsh` 与 `pnpm` 的 npm 全局前缀 | npm 写不了默认前缀时，设为你拥有的目录（如 `~/npm-global`）。**没有回退位置** |
| `remotePnpmVersion` | `11.21.0` | 装到远端的 pnpm 版本 | pnpm 上游有影响你工作流的变更时；一般不必动 |
| `remoteInstallProxy` | `''` → 读账户登录 shell 的 `HTTPS_PROXY`/`HTTP_PROXY` | 从远端可达的 npm/DSH 下载代理 | 远端只能经代理出网，且代理不在登录 shell 环境里时 |
| `remoteInstallNoProxy` | `127.0.0.1,localhost` | 逗号分隔的代理 bypass 列表 | 远端还要经代理访问别的内网地址时（一般不会） |
| `remoteStart` | `systemd` | `systemd` / `nohup` / `none` | 没有 systemd user session 的主机用 `nohup`；被别的机制监督时用 `none`。`systemd` 与 `nohup` 也允许连接期受管套件启用遇到原生 `restart-required` 时使用既有重启路径执行一次有界重启；`none` 不代为启动或重启，只报告需手动重启的原因 |
| `provisionTimeoutMs` | `600000`（60 000–1 800 000） | `ensureInstalled` 一次调用的总预算：目录准备、上传、bootstrap 脚本与等待 agent 就绪共用同一个截止时刻 | 极慢链路上首次装 DSH 时调大（默认预算同时覆盖安装脚本与等待 agent 两段）；调大它不如修网络 |

`remoteStart` 的三个值差别很实际：

- `systemd` 装一个 `dsh-waypoint-agent.service` 用户单元，于是 `journalctl --user -u dsh-waypoint-agent` 是日志来源、进程由系统监督（`Restart=always` 会在几秒内重启被 kill 的进程）。主机上没有可达的 systemd user manager 时（容器最常见），**安装开始时**就选定 `nohup` 并记录实际部署，不再在 unit 启动失败后再降级。
- `nohup` 写 `web.pid` 并靠它管理，日志进 `$DSH_HOME/waypoint-agent/web.log`。
- `none` 表示谁也不启动，插件只负责把 agent 装好。

安装与重启都选定一次部署方式，并把请求模式与实际模式记录在 `$DSH_HOME/waypoint-agent/deployment`（`renderDeploymentSelect` in `packages/installer/src/deployment.ts`）。**Restart remote DSH** 按记录（或旧安装的活跃单元/`web.pid`）重启，不重新探测；请求从 `systemd` 改为 `nohup`（或反向）时，重启会先停止原路径并确认它停下，停不下就失败，不会同时起两个 `dsh web`。`none` 下没有可重启的进程——那种部署由别的机制监督，安装/重启都不等待状态文件；若记录显示主机本来由 systemd 或 nohup 监督而后改为 `none`，会先停掉它再报告未启动。

`autoProvision: false` 的语义常被读反：它不是“不装任何东西”，而是“发现不到或发现未运行时都不自动安装/重启”。一次已经成功的安装仍然会被手动 **Reinstall remote agent** 替换——那个按钮是显式的。

### 受管官方套件启用与连接周期

waypoint 只为显式登记的**受管可选套件**代为确保远端启用。它们都由远端安装的 DSH 自带，打包在官方 `OPTIONAL_BUNDLES` 中，默认不在 `web` profile 的选中集合里；**没有新增配置键**，是否授权自动启用只看该主机生效的 `autoProvision`（主机记录覆盖全局）。协议里的 `MANAGED_REMOTE_BUNDLES`（`packages/protocol/src/bundles.ts`）是唯一的受管清单：

| 受管键 | 官方套件 | 何时由 waypoint 确保 |
|---|---|---|
| `forge` | `@deepseek-ai/dsh-experimental-forge-bundle` | `autoProvision` 生效值为真时，每次显式连接与自动重连尝试在健康、agent 版本与模型环境对账之后、报告连接前检查；Forge 使用手动关闭优先的原生台账 |
| `timeline` | `@deepseek-ai/dsh-timeline` | 同上，且**仅当本地 Host 当前组合了 `timeline` 服务**（用户本地启用了时间线 UI）；此外本地镜像会话经 `/timeline/edit` 转发时，缺 `session.timeline` 能力或远端报 `timeline/unavailable` 会触发一次按需 reconcile，成功后仅重试原编辑一次；按需路径不重启远端 |

其余 `OPTIONAL_BUNDLES` 与按需目录（语音/朗读/自动审查/分享、Office 帧转发、会话搜索、Ralph、终端、徽章、会话标题、翻译、inspector、插件市场、tool-worktree、auto-resume、connectors、exec-host 等）**不自动启用**：它们有独立产品面、云额度、模型副作用或平台限制，未被 waypoint 配置或请求隐式打开。新增受管套件只能是显式代码与测试改动；协议路线不接受任意包名、安装或卸载。

**原生所有权与手动关闭。** 远端 agent 的 `ManagedBundleEnsurer`（`packages/remote-agent/src/bundles.ts`）每次动态读取存活的原生 `pluginManager`，只调用 `listBundles({ names: [name] })`、`setBundleEnabled(name, true)` 与可选的 `listPlugins()`；它不手改 `dsh.profile.bundles`、不在远端 `pnpm add`、不调用 `setPluginEnabled`。原生管理器负责校验、文件锁、保存和热重载。由于原生 `listBundles()` 只报当前 `enabled`、无法区分“默认关闭”与“被用户关闭”，远端 agent 在 `$DSH_HOME/waypoint-agent/managed-bundles.json`（原子写、0600、随 `agent.json` 同目录）维护受管套件上次观察到的选中状态与用户的主动关闭，并跟随原生 `plugin-manager/changed` 事件：

- 用户经远端原生 Plugins 页把某受管套件从已启用关掉，或把其必需插件行关掉 → 台账记上主动关闭；之后每次 ensure 直接返回 `manually-disabled`（`site: 'bundle'` 或 `'row'`），**不调用 `setBundleEnabled`、不写 profile、不重启**；本地 Timeline 编辑以 `timeline/unavailable`（`details.reason: 'manually-disabled'`）返回，Forge 以 `waypoint/forge-unavailable` 返回可操作原因。用户重新在原生页打开后，下一次核对见其已启用，回到 `ready`。waypoint 自己 in-flight 的写入不会被观察器误当成用户关闭。
- 若 agent 重启后看到台账里上次为已启用、原生现在未选中，也视为用户曾关闭，返回 `manually-disabled`；默认从未启用的套件没有该记录，才可由授权确保。
- **边界**：若 `$DSH_HOME/waypoint-agent` 台账被删除/重装，或有人完全在 agent 未运行时手改远端 profile，原生 manifest 本身不再保留“曾被手动关闭”的证据，下一次有授权的连接可能再次启用；要绝对禁止自动改动，请把该主机的 `autoProvision` 设为 `false`。台账损坏或无法保存时返回 `unavailable`（`preferences-unreadable`），在确认能持久记录选择之前不调用 setter。

**判定顺序与结果。** 一次 ensure 依次：(1) 台账 opt-out 检查；(2) `listBundles`，套件缺失或原生已报不兼容/不支持/不可安装时返回 `unavailable`（`manager-unavailable`、`bundle-missing`、`bundle-incompatible`、`native-failed`）；(3) 已 `enabled` 且对应服务就绪（Forge：原生面板桥三服务 + `worktrees`；Timeline：`timeline.edit` 为函数）时直接 `ready`，不调用 setter、不写 manifest、不重启；已启用但必需行被用户关闭时返回 `manually-disabled`；未就绪但已选中则交给原生 setter 协调重载；(4) 未启用且未 opt-out 时调用一次原生 `setBundleEnabled(name, true)`，`failed`/`cancelled`/`overridden`/非法结果映射为具名 `unavailable`，`restart-required` 原样携带原生原因，`applied` 后立即检查就绪，服务仍缺返回 `runtime-missing`；(5) 写回台账中实际选中状态。

**本地连接协调与一次有界重启。** `ManagedBundleEnableCoordinator`（`packages/local-plugin/src/remote/bundle-enable.ts`；`remote/forge-enable.ts` 仅保留旧类名兼容导出）在每次连接尝试按固定顺序 `forge` → `timeline`（仅本地组合 timeline 时）调用协议客户端 `ensureManagedBundle`。`ready` 直接继续；`unavailable` 与 `manually-disabled` 只限制相应功能，**不使整台主机连接失败**，普通镜像、文件、终端仍可用。`restart-required` 且 `remoteStart` 为 `systemd`/`nohup` 时使用既有远端重启路径执行一次自动重启；预算按**显式连接周期**且**所有受管套件共用一次**：一次显式 Connect/Reconnect 或首次 provision 开启新周期，该重启后的自动重连、连接故障引发的自动重连与同周期后续套件的 `restart-required` 都不能再重启，仅返回 `blockedBy: 'used'`；脚本失败记 `blockedBy: 'failed'` 并保留失败信息到本周期结束。`remoteStart: 'none'` 不代为重启，返回 `blockedBy: 'none'`；health tick 不调用 ensure；断开/移除主机清除本地周期与结果。按需 Timeline 路径见 `ensureOnDemand`：每周期每套件最多一次、并发请求合流，遇 `restart-required` 不在用户请求中途重启，只返回 `timeline/unavailable` 并保留原因供下次显式连接重试。

`autoProvision` 生效值为假时，协调器不调用 `/bundles/ensure`、不写远端台账或 manifest、不触发因受管套件而起的重启，也不卸载或关闭远端已有选择；已启用并运行的套件照常可用。Timeline 在本地无原生 UI 组合时不会被连接期自动启用；这不妨碍远端已有 Timeline 与镜像投影，也不改动用户本地 profile。

### 2.4 模型凭据

模型凭据有两种**按主机**选择的模式，在主机卡片的 **Model source**（**模型来源**）里切换：

- **本地代理（Local proxy，默认）**：本机 key 只留在本机，远端经反向 SSH 隧道回来取。
- **远端直连（Remote direct）**：远端 DSH 只用自己配置的模型凭据；插件不把本地 key 写进远端，也不发布 provider overlay。

从未选过来源的主机使用代码常量 `DEFAULT_MODEL_SOURCE`（`hosts/types.ts`，值为 `'proxy'`）。
profile 配置里没有“默认来源”键：旧的 `credentialProxy`、`copyModelKey`、`remoteModelBaseUrl`
已被删除，出现时 `resolveConfig` 会明确报错。本地没有可用的 `DEEPSEEK_API_KEY` 时，选择本地代理的
主机连接会报 `error.modelKeyMissing`，可以配置本机 key 或把该主机切到远端直连。

以下键只调优**保留下来的路径**：

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `credentialProxyUpstream` | `https://api.deepseek.com/anthropic` | 代理模式下默认（无 provider 前缀）路由转发的上游；启用 `mirrorLocalProviders` 时其余本地 provider 各走自己的上游 | 同上；`404` 时先查它 |
| `credentialProxyRemotePort` | `47821`（1–65 535） | 远端接收反向转发的 loopback 端口 | 与远端已有服务撞端口时 |
| `modelCredentialRef` | `DEEPSEEK_API_KEY` | 在本地 DSH 凭据存储里解析的引用名 | 用别的环境变量名存放 key 时 |
| `mirrorLocalProviders` | `true` | 代理模式下把本机 provider 列表投影到远端 | 想让远端保留它自己配的 provider 时关掉 |
| `mirrorProviderIds` | `[]` | 只发布这些 provider id；空表示全部可用的。仅代理模式且 `mirrorLocalProviders` 为真时生效；解析不出凭据的 provider 会被跳过并记诊断 | 本地 provider 很多、只想给远端几个时 |

`mirrorLocalProviders` 的副作用是真实的：因为一层 patch 会替换该行整个 `config`，被代理的主机会**不再**提供远端本机配置的 provider。要保留它们就把这个键设为 `false`；要只发布一个子集就用 `mirrorProviderIds`（只对代理模式生效）。详见 [operations.md](operations.md#7-模型的凭据落点)。

### 2.5 镜像

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `mirrorRemote` | `true` | 是否镜像远端工作区**与**会话进本地侧栏。关掉时连定时对账与手动同步都不跑 | 只想让侧栏完全看不到这台远端的任何行时关掉。**它没有「只要工作区行、不要会话」的粒度**——那是两个需求，而代码只有一个开关。配置旧的 `mirrorSessions` 名称会报错并提示改用 `mirrorRemote` |
| `mirrorPollMs` | `1500`（500–30 000） | 镜像事件日志的轮询基础间隔。SSE 健康且没有失败时降为对账频率 `max(5s, mirrorPollMs × 4)`（默认 6s）；流结束、报错、gap 或某次 poll 失败时回到 `mirrorPollMs`，连续失败逐次翻倍、上限 30s。目录对账定时器也用 `max(5s, mirrorPollMs × 4)` | 想让断流/失败时更快重试就降低（稳态下限仍是 5s）；想减轻主机负担就上调，对账和失败重试都会变慢。这些定时器只在 `mirrorRemote` 为真时存在 |
| `mirrorMaxEvents` | `2000`（100–10 000） | 新建镜像的历史窗口，也是增量轮询的单页上限与压缩补取预算 | 长会话的 seed 历史落在窗口外，或突发追赶时希望每页取更多时上调。该值会原样作为 `limit` 发给远端快照路由，所以不要超过远端的 `maxSnapshotEvents`（默认 2000）；两端要一起上调。稳态轮询只读 `lastSeq` 之后的增量，追平时不返回事件。**上限是 10 000，不是无限** |
| `mirrorRemoteCatalog` | `true` | 镜像会话的 `/` 菜单与命令执行由远端作答 | 想对比原生行为，或某台主机不该收到命令流量时关掉 |
| `mirrorCommandTimeoutMs` | `120000`（1 000–1 800 000） | 单条转发命令的请求超时 | 有长跑命令（构建、测试套件）时上调 |

`mirrorMaxEvents` 同时决定三件事：新建镜像时从远端重放多少历史、增量轮询每页最多请求多少条事件、压缩区间补取的预算。作为历史窗口时它不是本地日志的截断值：超过窗口的远端会话仍从可用尾部里第一个完整轮开始镜像，更早的历史留在远端，所以提高这个键是往更早处镜像的唯一办法。作为轮询页大小时，本地请求会带 `from=lastSeq`，远端只返回尚未消费的增量；一次突发超过该页时由后续轮询接着取，不会因为长会话或调大上限而每轮重传整段历史。**远端有独立的天花板**：快照请求的 `limit` 超过远端 `maxSnapshotEvents` 会被远端以 `request/invalid` 拒绝，所以调大 `mirrorMaxEvents` 时要同步调大远端的 `maxSnapshotEvents`，或保持前者不大于后者。上限 10 000 意味着首次 seed 能看到的远端尾巴有限，更早的历史仍留在远端。

`mirrorCommandTimeoutMs` 超时**不**意味着命令没跑：handler 可能合法地跑几分钟，结算仍会从镜像日志回来。所以一次超时之后不要重发同一条命令——去看日志。

### 2.6 端口转发

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `portForwarding` | `true` | 端口转发的 profile 配置层硬开关；必须与设置页安全能力偏好 `allowPortForwarding` 同时为真才生效 | 完全不想要这个功能时关掉。设置页无法覆盖它；profile 里为真时，设置页的 `allowPortForwarding` 还能在不改 profile 的情况下单独关掉。没有对应的 agent 工具 |

### 2.7 安全能力偏好

以下三个开关不在 profile YAML 里，而是由设置页“远程开发 → 安全能力”写入 `$DSH_HOME/waypoint/preferences.json` 的 `security` 段，保存后立即生效。它们默认都为 `true`，保持原有行为；关闭只约束本机插件通过远端 Agent 的行为，不代表移除了远端能力。

| 偏好键（`security.*`） | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `allowPortForwarding` | `true` | 是否允许发布远端 loopback 端口以打开 dev server 或远端 Web UI | 不需要逐端口转发时关闭；必须与 `portForwarding` 同时为真才生效 |
| `allowRemoteTerminal` | `true` | 是否允许在镜像会话中创建、输入和 attach 远端原生终端 | 不需要远端交互式终端时关闭；会结束本进程创建的远端终端并拒绝后续创建/输入/attach，本机终端与远端 DSH 自己开的终端不受影响 |
| `allowLocalModelCredentials` | `true` | 是否允许运行本地模型代理，用本机 key 为远端请求作答 | 不希望本机 key 被远端请求使用时关闭；关闭后会停止本地代理并断开正在使用代理的主机，所有主机改为使用自己的模型凭据 |

`portForwarding: false` 是配置层的硬约束，设置页无法绕过它。`allowLocalModelCredentials: false` 时，主机即使之前选过 Local proxy，连接也会继续但不再走本地代理，改用远端自身凭据；远端没有自有凭据时模型调用会失败。

### 2.8 Agent 工具开关

以下三个开关同样不在 profile YAML 里，由设置页“远程开发 → Agent tools”写入 `$DSH_HOME/waypoint/preferences.json` 的 `agentTools` 段，默认都为 `true`，保存后在下一次模型请求生效。它们决定是否向模型注册该组 `remote_*` 工具；关闭只影响模型可见的工具面，不修改主机、工作区或会话。工具名单以 `packages/local-plugin/src/agent-tools.ts` 的 `AGENT_TOOL_GROUPS` 为准。

| 偏好键（`agentTools.*`） | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `hosts` | `true` | 主机工具组：列出、添加、连接、部署、自动部署与重启主机 | 不想让模型管理主机时关闭 |
| `workspaces` | `true` | 工作区工具组：列出与添加远端工作区 | 不想让模型枚举或创建远端工作区时关闭 |
| `sessions` | `true` | 会话工具组：列出、快照、创建、发送提示与取消远端会话 | 不想让模型读取或操作远端会话时关闭 |

## 3. 远端 agent

这些键写在远端 profile 的 `dsh-waypoint-agent` 条目下。**改它们需要重装远端 agent**，因为远端进程启动时才读这份配置。

### 3.1 状态与绑定

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `stateFile` | `''` → `$DSH_HOME/waypoint-agent/agent.json` | 发现文档（含令牌、端口、活跃性元数据） | 与本地 `remoteStateFile` 配对改 |
| `token` | `''` → 复用或新铸 | 固定的 bearer 令牌 | 一般**不要**设。让插件铸一个，它自己会把令牌给本地 |
| `loopbackOnly` | `true` | 拒绝非 loopback 的对端 | 只有在一个会认证的可信反向代理后面才可以关。**不要**在没有代理时关掉 |

`token` 与 `loopbackOnly` 构成协议侧的全部认证。手动设一个固定令牌的诱惑在于"可预测"，但它会把一个高熵凭据变成一个可能被猜到或被写在别处的字符串，且插件本来就会在 `hosts.json` 里记它。

### 3.2 快照与心跳

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `defaultSnapshotEvents` | `500`（1–10 000） | 调用方不指定大小时的快照事件数 | 想默认看得更远时上调，代价是每次快照更大 |
| `maxSnapshotEvents` | `2000`（1–10 000） | 快照请求的硬上限 | 与上面一起上调；单次快照再大也不超过它 |
| `heartbeatMs` | `15000`（1 000–300 000） | SSE 心跳/保活间隔；会话跟随流由进程内共享的 `HeartbeatTicker` 驱动（同一 agent 进程的多个 follower 共用一个 interval），其余 SSE 的保活计时器也读同一个配置值 | 中间有会掐空闲连接的代理时降低；想减少噪声时提高 |

`defaultSnapshotEvents` 是 HTTP 调用方省略 `limit` 时的默认页大小；`maxSnapshotEvents` 是一次回复的硬上限，也是 `eventPage` 显式取页的单页上限。HTTP 快照路由只接受 `1..maxSnapshotEvents` 的 `limit`，超过会以 `request/invalid` 拒绝；直接调用服务层的 `snapshotSession` 则把更大的 `limit` 钳到 `maxSnapshotEvents`。它们并不等于 `mirrorMaxEvents`——后者是**本地**在 seed、增量轮询与压缩补取时请求的单次页大小，前者是**远端**在调用方没说要多少时给多少；所以本地的 `mirrorMaxEvents` 不能超过远端的 `maxSnapshotEvents`（见 §2.5）。只要不超过这个天花板，突发超过单页时后续轮询会从新的 `from` 接着取，seed/压缩补取则交给 `eventPage` 分页，不会丢掉中间事件。

### 3.3 人机交互的等待

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `questionTimeoutMs` | `0`（0–86 400 000） | 桥接的 `ask_user_question` 等本地界面多久；`0` 表示无限等 | 需要一个“没人回答就别等了”的护栏时。这个部署级超时会让阻塞式提问以 `ASK_CANCELLED` 失败（它没有迟到回复路径）；DSH 自己的定时等待仍以 `ASK_TIMED_OUT` 关闭，两者都不会伪造一个用户答案 |
| `approvalTimeoutMs` | `0`（0–86 400 000） | 桥接的审批等多久才答 `unavailable`；`0` 表示无限等 | 同上的护栏 |

审批与提问**始终**两侧显示、先答者胜：镜像的本地卡片和远端 Web UI 的卡片都描述同一次待确认的决定，这里不判断用户此刻在看哪一个窗口。没有浏览器连着时请求仍然交给远端瀑布并由 Gateway 留待新的 owner Client 重放，本地卡片照常可以先答。

两个默认值都是 0，也就是**无限等**：阻塞的 `ask_user_question` 是对 answerer 瀑布的一个 `await`，默认不替人决定“你等太久了”。DSH 自己在带 `wait` 的定时询问上以 `ASK_TIMED_OUT` 撤销，桥会原样保留这个码（调用仍可作为迟到回复作答），并把过期记录退役为有界 tombstone，避免重连后留下一张无法交付答案的卡片。

要设就设，只是要知道后果：`approvalTimeoutMs` 超时会答 `unavailable`，而 `unavailable` 在 DSH 里的含义是“没有可达的回答者”——那是一个与“还没人回答”不同的事实；`questionTimeoutMs` 超时则让这个部署限住的阻塞式提问以 `ASK_CANCELLED` 失败（它没有迟到回复路径），与 DSH 自己的 `ASK_TIMED_OUT` 区分开。

### 3.4 终端与 Git

镜像会话的终端由**远端 DSH 自己的原生 `terminal-controller`** 提供（waypoint agent 只做代理）。终端保留、窗口 hold（`retain`）、空闲回收与配额由远端 DSH 的终端配置决定（0.3.0-rc.5 默认 `unattendedTimeoutMs` 2 小时、`maxTerminals` 8/会话、`maxAgentTerminals` 4/会话）；插件没有终端专用配置键。

| 键 | 默认值 | 作用 | 何时改 |
|---|---|---|---|
| `gitCommand` | `git` | 远端 Git 桥执行读写子命令的可执行文件，在**主机的**执行世界里解析 | 远端 PATH 上的 `git` 是包装脚本、或要用某个特定构建时 |

## 4. 常改与不该改

按"实际会被改到的频率"排，而不是按键的顺序：

| 场景 | 键 | 备注 |
|---|---|---|
| 一台主机反复断连 | `reconnectWindowMs`、`maxReconnectDelayMs` | 见 §2.2 |
| 想在镜像里看得更远 | `mirrorMaxEvents` | 上限 10 000，且不要超过远端 `maxSnapshotEvents`（两端一起上调）；更早的历史只能去远端看 |
| 镜像更新太慢 | `mirrorPollMs`（降低） | 只在断流/轮询失败时回到这个基础间隔；SSE 健康时的对账下限是 5s（`max(5s, ×4)`） |
| 镜像更新太费 | `mirrorPollMs`（上调） | 对账间隔与断流后的基础重试都会变慢；失败退避上限固定 30s |
| npm 前缀写不进去 | `remoteGlobalPrefix` | 没有回退位置 |
| 远端没有 systemd | `remoteStart: nohup` | 默认 `systemd` 在安装开始时也会选 `nohup` 并记录；重启按记录走，只是没有 systemd 的日志与自动拉起 |
| key 不想上远端 | 主机卡片的 **Model source** | 选择 **Local proxy**（也是从未选过来源的主机的默认值）；远端直连从不接收本地 key |
| 远端菜单是空的 | `mirrorRemoteCatalog` | 先确认 agent 广告 `session.catalog` |
| 长跑命令总是超时 | `mirrorCommandTimeoutMs` | 超时不代表命令没跑 |

**不该轻易改的**：`token`（让插件铸）、`loopbackOnly`（关掉就是把 shell 暴露在网络上）、`strictHostKeyChecking: no`（等于关掉中间人防护）、`stateFile` 与 `remoteStateFile` 的单边改动（两边必须配得上）。这几个键的共同点是：改错的代价不是"没生效"，而是"没发现自己在裸奔"。

## 5. 默认值从哪来

`packages/local-plugin/src/config.ts` 与 `packages/remote-agent/src/config.ts` 各有一张 `CONFIG_FIELDS` 字段表，是本地与远端默认值、数值范围与枚举取值的**唯一**声明处。每个键在表里只出现一次，声明类型、默认值、约束与可选的规范化规则；Cordis Loader 的 schema 与 `resolveConfig` 都由这张表派生，两个入口不再各自维护一遍字面量。测试遍历表的全部键，对比 schema、`resolveConfig({})` 与表三者。

数值超出单键范围的输入会被拒绝而不是钳制：schema 拒绝越界值与非数字，`resolveConfig` 还会拒绝 `NaN`、`±Infinity` 与非数字，并带键名抛错（schema 自身对 `NaN` 较宽松，加载路径经 `resolveConfig` 仍会拒绝）。枚举键同样在 schema 与 `resolveConfig` 两处拒绝列表之外的值。

模型来源不走 profile 配置：从未选过来源的主机回退到 `packages/local-plugin/src/hosts/types.ts` 的 `DEFAULT_MODEL_SOURCE`（`'proxy'`），profile 里不存在对应的“默认来源”键；详见 §2.4。

数字不会被拒绝的例外只剩一处：远端 `defaultSnapshotEvents` 大于 `maxSnapshotEvents` 时取二者较小值，那是两个键之间的关系，不是单键范围。终端几何与输入限额由远端原生终端控制器定义与校验。

相关页：[operations.md](operations.md)、[security.md](security.md)、[architecture.md](../internals/architecture.md)、[connection.md](../internals/connection.md)、[sessions.md](../internals/sessions.md)、[session-events.md](../internals/session-events.md)、[port-forwarding.md](../internals/port-forwarding.md)、[protocol.md](../internals/protocol.md)
