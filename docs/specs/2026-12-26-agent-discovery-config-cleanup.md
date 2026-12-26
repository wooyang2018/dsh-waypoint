# 规格：移除停机注记、`ask` 主机密钥选项与 `remoteDshVersion`

日期：2026-12-26
状态：已实施并验证（包内单测/集成与根 `pnpm install` / `pnpm build` / `pnpm typecheck` / `pnpm test` 通过；真实主机 `native3` 上 `host-restart-graceful` / `host-restart-nohup` / `host-restart-recovery` 3/3 PASS）
深度：Deep（跨 `protocol`、`remote-agent`、`local-plugin`、`installer`、`scripts`，且需要真实主机验收）

## 1. 背景与目标

`docs/usage/configuration.md` 目前把三件事写成了受支持的配置/状态语义：

1. `agent.json` 在优雅停机时写 `port: null` 与 `stoppedAt`，发现流程把它归类为独立事实 `agent/stopped`；
2. `strictHostKeyChecking` 接受 `ask`，但连接由插件在后台发起，没有人能回答提示，实测表现为挂住；
3. `remoteDshVersion` 可以钉住远端安装的 DSH 版本。

第一条是多项不一致的根源（只读代码已确认）：

- 同一个 `agent/stopped` 同时覆盖优雅停机、进程被杀后留下的旧记录、`port: null` 但没有 `stoppedAt` 的记录，以及手动重启等待超时（`RemoteHostsService.restart` 抛出的 `LocalError`）；
- 慢探测（`RemoteHostsService` 的 `runSlowProbe`）把发现阶段抛出的 `agent/stopped` 当作「主机还没回来」，只重排下一次慢探测，不触发重启，重连窗口耗尽后停止态主机不会自愈；
- `remoteStart: none` 时，`agent/stopped` 分支调用的 `RemoteProvisioner.restartRemote` 会经重启脚本先删除状态文件又不启动进程，下一次发现退化为 `agent/unavailable`，在 `autoProvision: true` 下反而进入 `ensureInstalled`，把「重启而不是重装」反转；
- `RemoteProvisioner.restartRemote` 把失败包成 `agent/unavailable`，调用处却用 `agent/stopped` 作为回退码，而 `LocalError` 保留原码，界面与分支看到的是两个码；
- `stoppedAt` 同时承担停机事实与状态文件所有权标记（`withStopped`、`stateOwnedByOther`、`describeLiveSquatter`、`dispose`），`isAgentLive` 只是文档形状判断，installer CLI 的 `discover` 直接把它当作存活结论。

目标：

- 状态文件不再写停机注记，**只在进程成功绑定监听端口时写一次**；进程是否仍在服务只由宿主机探测回答。
- 删除 `agent/stopped` 这一分支/错误码与协议里的形状判活谓词，所有调用方对同一份发现结果执行同一张恢复规则表。
- 删除 `strictHostKeyChecking: ask`，配置、类型、CLI 与文档只保留 `yes` / `no` / `accept-new`。
- 删除 `remoteDshVersion` 配置项；远端 DSH 版本只跟随本地运行时版本（手动升级与兜底常量除外）。

## 2. 范围与非目标

范围内：

- `packages/protocol/src/discovery.ts`、`packages/protocol/src/validation.ts`、`packages/protocol/src/index.ts`（及协议测试、导出清单文档）；
- `packages/remote-agent/src/state.ts`、`packages/remote-agent/src/service.ts` 及远程 agent 状态测试；
- `packages/local-plugin/src/ssh/probe.ts`、`packages/local-plugin/src/service.ts`、`packages/local-plugin/src/errors.ts`、`packages/local-plugin/src/messages.ts`、`packages/local-plugin/src/client/locale.ts`、`packages/local-plugin/src/remote/provisioner.ts`、`packages/local-plugin/src/config.ts`、本地插件 ssh 选项类型（`tunnel.ts`、`forward.ts`、`probe.ts`）、`packages/local-plugin/cordis.patch.yml` 与相关测试；
- `packages/installer/src/options.ts`、`ssh.ts`、`provision.ts`、`restart.ts`、`commands.ts` 及测试；
- `scripts/lib/dsh-version.mjs` 及三份相关测试、`scripts/acceptance/verbs/fault-verbs.mjs` 与受影响场景；
- 文档与模板：`docs/usage/configuration.md`、`docs/usage/security.md`、`docs/usage/operations.md`、`docs/internals/connection.md`、`docs/internals/protocol.md`、`docs/contributing/acceptance.md`、`docs/contributing/adapting-to-dsh-releases.md`、`README.md`、`README.zh.md`、`packages/local-plugin/README.md`、`examples/local-plugin.patch.yml`。

非目标：

- 不兼容 v1 状态文件，不保留 `stoppedAt`、`stateOwnedByOther`、`withStopped` 或 `isAgentLive`/`isAgentReachable` 的兼容层。
- 不改变手动「更新远端 DSH」按钮与 `installer` 的 `--dsh-version` CLI 选项（它们仍用于指定安装版本）。
- 不改变 `strictHostKeyChecking` 默认值 `accept-new` 与 `yes` / `no` 的语义。
- 不改变镜像、隧道、端口转发、模型凭据、`provisionTimeoutMs` 等无关行为。

## 3. 用户与场景

按价值排序：

1. 运维的远端主机经历 `systemctl restart`、宿主机重启或被 `SIGKILL` 后，插件只按「状态文件 + 宿主探测」恢复：进程或端口不在时重启/提示启动，不重装；宿主机不可达时才停在错误/等待。
2. 运维把 `autoProvision` 关掉或设 `remoteStart: none`，插件绝不执行安装或重启写入，只报告「已安装但未运行」并在主机恢复后经慢探测接上。
3. 运维在配置里写 `strictHostKeyChecking: ask` 或 `remoteDshVersion`，配置加载/`resolveConfig` 明确拒绝并说明原因。
4. 现有使用默认配置的用户升级后无感知；主机连接、会话镜像与手动升级行为不变。

## 4. 需求与验收

每条均给出 Given / When / Then 与可执行验证方式。

**R1 状态文件只在绑定监听端口后写入。**
Given 一个 v2 协议与新版远程 agent；When `RemoteAgentService.create` 成功返回；Then 状态文件是版本 2、`port` 为正整数、`url` 为字符串、无 `stoppedAt`，并在 agent 绑定端口之后才出现。When `dispose` 运行；Then 状态文件内容不被修改或删除。
验证：`packages/remote-agent/test/agent.test.ts` 中对真实 `RemoteAgentService` 的用例断言文件内容与 `dispose` 前后不变。

**R2 旧版/不可读状态文件不阻止新 agent 启动，绑定后原子覆盖。**
Given 状态文件为 v1（含 `stoppedAt` 或 `port: null`）、损坏 JSON 或其他不可解析内容；When 新版 `openState` 读取它；Then 视为无既有状态：不复用其 token、不因解析失败抛错；`describeLiveSquatter` 拿不到可解析记录时不阻断启动；`bindListener` 写入 v2 文件覆盖旧内容。
验证：`packages/remote-agent/test/agent.test.ts`、`agent-squatter.test.ts` 新增旧文件用例。

**R3 第二个活进程仍被启动闸拒绝，且只依赖探测。**
Given 状态文件记录另一个 pid，`/proc` 或注入的 probe 回答该 pid 存活且命令为 `node`/`dsh`；When 新进程启动；Then `describeLiveSquatter` 返回拒绝原因。Given 该 pid 已死、已回收为其他程序（如 `nginx`）、命令不可读或 `stoppedAt` 字段不存在；Then 不拒绝。
验证：`packages/remote-agent/test/agent-squatter.test.ts` 去掉 `stoppedAt` 用例并补齐回收 pid / 不可读命令用例。

**R4 协议判活谓词删除，状态形状只含 v2 字段。**
`DISCOVERY_STATE_VERSION` 与 `STATE_VERSION` 为 2；`AgentDiscoveryState` 与 `AgentState` 删除 `stoppedAt`，`port` 为 `number`，`url` 为 `string`；`isAgentDiscoveryState` 只接受 v2 形状；`isAgentLive` 与 `isAgentReachable` 从协议导出中删除。
验证：`packages/protocol/test/protocol.test.ts` 覆盖 v2 接受与 v1/null port/带 `stoppedAt` 拒绝；`docs/internals/protocol.md` 的导出清单与门禁一致。

**R5 发现返回结构化事实，不再抛 `agent/stopped`。**
宿主探针在一次 SSH 往返里回答：记录的 pid 是否存活、该 pid 的命令名（可得时）、记录的端口是否接受 TCP 连接（探测手段不可用时标记为未知）。`discoverAgent` 返回判别联合：

- `absent`：状态文件缺失或为空；
- `unreadable`：文件存在但不是合法 v2 发现文档；
- `not-running`：文档合法，但 pid 已死、命令明确不是 `node`/`dsh`，或端口探测为关闭；
- `live`：文档合法、pid 存活、命令未显示为其他程序，且端口探测为开放或未知。

SSH 调用本身失败/超时仍抛 `ssh/probe-failed`。
验证：`packages/local-plugin/test/node/agent-probe-kinds.test.ts`（由 `agent-probe-codes.test.ts` 重写）对五种结果及命令不匹配、端口未知分别断言。

**R6 连接恢复由同一张规则表决定。**
`RemoteHostsService` 处理发现结果时：

| 结果 | `autoProvision` | `remoteStart` | 动作 |
|---|---|---|---|
| `live` | 任意 | 任意 | 使用发现到的端口与 token |
| `absent` | 开 | 任意 | `ensureInstalled`；若此前 `installBlocked` 则原样失败；安装后再发现一次，非 `live` 报 `agent/not-running`（或对应错误）并重连 |
| `absent` | 关 | 任意 | 报 `agent/unavailable` 并重连，不安装 |
| `not-running` | 开 | `systemd` / `nohup` | `restartRemote`，随后重新发现；仍非 `live` 报 `agent/not-running` |
| `not-running` | 开 | `none` | 不调用 `restartRemote`、不安装、不改状态文件；报 `agent/not-running` 并重连 |
| `not-running` | 关 | 任意 | 不写远端；报 `agent/not-running` 并重连 |
| `unreadable` / `ssh/probe-failed` | 任意 | 任意 | 若已有缓存端口与 token 则按缓存连接并记 warn，否则报各自的码并重连 |

验证：新增 `packages/local-plugin/test/node/endpoint-recovery.test.ts`（或扩展现有主机恢复测试）用测试替身覆盖整张表，含 `restartRemote` 是否被调用的断言。

**R7 慢探测在主机可达时按同一策略恢复。**
Given 重连窗口已耗尽的 `waiting` 主机；When 慢探测的 `discoverAgent` 返回 `live`；Then 清空重试预算并 `connect`。When 返回 `not-running` 且 `autoProvision` 为真、`remoteStart` 不是 `none`；Then 同样清空预算并 `connect`（由 R6 规则表触发重启）。When 返回 `not-running` 且 `autoProvision` 为假或 `remoteStart: none`，或返回 `absent` 且 `autoProvision` 为假，或返回 `unreadable`；Then 不触发连接，只重排慢探测。When 发现抛 `ssh/probe-failed`；Then 同现状只重排慢探测。
验证：`packages/local-plugin/test/node/` 中慢探测/重连恢复测试，覆盖上述分支与定时器次数。

**R8 手动重启超时与重启失败不再伪装成停机或不可用。**
`LocalErrorCode` 删除 `agent/stopped`，新增 `agent/not-running` 与 `agent/restart-timeout`；`agent/restart-timeout` 映射到现有 `error.dshRestartTimeout` 文案；`error.agentStopped` 与对应文案替换为 `error.agentNotRunning`（中英文案描述「远端 Agent 已安装，但记录的进程当前未运行；启动它或点连接，不需要重装」）。`restart` 的等待超时抛 `agent/restart-timeout`。`RemoteProvisioner.restartRemote` 的失败包装改为 `LocalError('agent/error', ...)`，保留 `details.installerCode` 与 `ui: installerUi(error)`，`retryable: true`。`install/runtime-missing` 仍按现状转去 `provision`。
验证：`packages/local-plugin/test/node/` 错误码/文案/i18n 测试（`i18n.test.ts` 要求中英键对齐）与重启路径测试断言错误码、UI key、`installerCode` 透传。

**R9 `strictHostKeyChecking: ask` 被删除。**
配置 schema 与 `resolveConfig` 只接受 `yes` / `no` / `accept-new`；`resolveConfig({ strictHostKeyChecking: 'ask' })` 抛含 `strictHostKeyChecking` 的错误；加载 profile 时 `ask` 同样被拒绝。`ResolvedConfig`、`packages/local-plugin/src/ssh/` 与 `packages/installer/src/` 的类型联合去掉 `'ask'`；installer CLI `--strict-host-key-checking ask` 被 `parseStrict` 拒绝且错误列出合法值。
验证：`packages/local-plugin/test/node/local.test.ts` 增加 `ask` 拒绝；installer 选项/CLI 测试增加 `ask` 拒绝；`pnpm typecheck` 证明没有残留 `'ask'` 分支。注意：审批策略的 `'ask'` 是另一概念，保持不变。

**R10 `remoteDshVersion` 被删除。**
`Config` 接口、schema、`ResolvedConfig`、`resolveConfig` 不再含该键；`resolveConfig` 遇到旧键（对象自有属性）抛出「已移除」错误（与 `mirrorSessions` 同一先例），提示远端 DSH 版本跟随本地运行时；`packages/local-plugin/cordis.patch.yml` 与 `examples/local-plugin.patch.yml` 删除该键及其注释。`resolveRemoteDshVersion` 只接受本地版本与手动升级 override：非空 override 优先，其次非空本地版本，最后 `FALLBACK_REMOTE_DSH_VERSION`。安装与手动升级行为不变（升级仍传本地版本作为 override）。
验证：`packages/local-plugin/test/node/local.test.ts` 断言默认无该键且旧键报错；`provisioner.test.ts` 覆盖新签名优先级；`README.md`、`README.zh.md`、`packages/local-plugin/README.md`、`docs/usage/operations.md`、`docs/usage/configuration.md`、`examples/local-plugin.patch.yml` 不再出现该键；`scripts/lib/dsh-version.mjs` 删除三处 `remoteDshVersion` 示例检查点，三份脚本测试同步更新并通过 `pnpm test`。

**R11 文档与索引门禁保持通过。**
`docs/internals/connection.md` 的发现/四个失败表改写为「状态文件只记最后绑定结果、宿主探测判活、恢复规则表」；`docs/contributing/acceptance.md` 的 `host-restart-graceful` 行不再声称写 `stoppedAt`；`docs/contributing/adapting-to-dsh-releases.md` 的支持矩阵示例列表去掉 `remoteDshVersion`；本页登记进 `README.md`、`README.zh.md`、`docs/README.md`。
验证：`pnpm typecheck` 里的文档链接/符号/索引门禁通过。

## 5. 设计

### 5.1 状态文件：只保留运行中进程写下的最后事实

`packages/remote-agent/src/state.ts`：

- `STATE_VERSION = 2`。`AgentState` 删除 `stoppedAt`；`port: number`；`url: string`。
- `openState` 改为只回答 token 与既有记录的可用性：读取现有文件，解析成功且版本为 2 才视为既有记录（用于复用 token 与启动闸）；解析失败、版本不符或不存在都视为无既有记录，不抛错。token 选择顺序：显式配置的非空 token → 既有记录的 token → 新铸 token。
- 删除 `withStopped`、`stateOwnedByOther`；`withListener` 改为构建完整的 v2 `AgentState`（或由 `RemoteAgentService` 的 bind 路径直接构建），只在监听端口绑定成功后调用 `writeState`。
- `describeLiveSquatter` 删除「记录带 `stoppedAt` 即无占用」的分支，只保留：`state.pid === process.pid` 不拦；否则用注入的 probe 检查 pid；存活且命令匹配 `node`/`dsh`/`dsh-waypoint` 才拒绝；死亡、命令为空或明显是其他程序则不拦。

`packages/remote-agent/src/service.ts`：

- `RemoteAgentService.create` 读取既有状态（忽略不可读），做启动闸检查，构造服务并绑定监听端口；此前不写状态文件。
- `dispose` 不再触碰状态文件；终端等其余清理不变。

`packages/protocol/src/discovery.ts` 与 `validation.ts`：

- `DISCOVERY_STATE_VERSION = 2`；`AgentDiscoveryState` 同步删 `stoppedAt`、收窄 `port`/`url`。
- 删除 `isAgentLive`、`isAgentReachable` 及 `index.ts` 导出、`docs/internals/protocol.md` 的导出清单同步更新。
- `isAgentDiscoveryState` 仅校验 v2 形状（版本、token 长度、正整数 port、pid、时间戳、版本串、字符串 url），不再接受 `port: null` 或 `stoppedAt` 字段约束。

### 5.2 发现：宿主探测返回结构化事实

`packages/local-plugin/src/ssh/probe.ts` 保持一次 SSH 往返（`discoveryCommand` 读取状态文件）。探针输出三行事实后附文档正文：`ALIVE=0|1`、`COMM=<ps -p pid -o comm= 的输出，失败则空>`、`PORT_OPEN=0|1|unknown`。端口探测优先使用宿主上已有的 bash `/dev/tcp`（限制 1 秒），bash 或该重定向不可用时输出 `unknown`，不新增对 `ss`/`lsof`/`nc` 的依赖。`ps` 不可用时 `COMM` 为空，按「命令未知」处理。

`discoverAgent` 返回：

```ts
type DiscoveryResult =
  | { readonly kind: 'live'; readonly state: AgentDiscoveryState; readonly latencyMs: number }
  | { readonly kind: 'not-running'; readonly state: AgentDiscoveryState; readonly latencyMs: number; readonly reason: 'pid-dead' | 'command-mismatch' | 'port-closed' }
  | { readonly kind: 'unreadable'; readonly latencyMs: number; readonly reason: string }
  | { readonly kind: 'absent'; readonly latencyMs: number }
```

- `absent`：文档为空。
- `unreadable`：JSON 解析失败或 `isAgentDiscoveryState` 不通过。
- `not-running`：文档合法但 pid 不存活（`pid-dead`）、`COMM` 明确是其他程序（`command-mismatch`）、或 `PORT_OPEN=0`（`port-closed`）。`COMM` 为空（宿主机没有 `ps` 或读不到）不单独导致 `not-running`。
- `live`：其余情况（含 `PORT_OPEN=unknown`）。`COMM` 匹配同时接受 `node` / `dsh` 及其 Linux `node-MainThread` / `dsh-MainThread` 形式。
- `execFileAsync` 失败/超时仍抛 `LocalError('ssh/probe-failed', ...)`，不进入上述结果。

调用方调整：

- `packages/local-plugin/src/remote/provisioner.ts` 的基线与 `waitForAgent`：`live` 才记录基线 pid/视为就绪；非 `live` 结果在 `waitForAgent` 中视为「还没起来」并继续轮询到现有 120 秒截止。
- `packages/local-plugin/src/service.ts` 的 `discover` 包装返回 `DiscoveryResult`；`runSlowProbe` 与 `resolveAgentEndpoint` 按 5.3 消费。
- `packages/installer/src/commands.ts` 的 `commandDiscover` 不再用文档形状算 `live`：走与上述相同含义的宿主 pid/端口探测（跨 SSH 一次脚本），`discoverState` 原始 `cat` 仍供 `commandTunnel` 使用。

### 5.3 本地恢复策略：一张表、一个纯函数

在 `packages/local-plugin/src/` 新增纯函数（例如 `endpoint-policy.ts` 的 `planEndpointRecovery(input: { discovery: DiscoveryResult; autoProvision: boolean; startMode: RemoteStartMode; installBlocked?: LocalError; cached: { port: number | null; token: string | null }; installRuntimeMissing?: boolean })`），返回动作联合：`use-live`、`install`、`restart`、`use-cache`、`fail`。`RemoteHostsService` 只负责执行动作（写记录、设置运行态、安装/重启调用、调度重连）。规则严格按 R6 表与下列补充：

- `not-running` 且 `startMode === 'none'` 时**不调用** `restartRemote`（该脚本会删除状态文件且不启动），只报 `agent/not-running`。
- `ensureInstalled` 或 `restartRemote` 之后的重新发现若不是 `live`，直接以 `agent/not-running`（或 `unreadable` 的 `agent/state-unreadable`）失败并重连，不在同一次尝试里再安装。
- 失败统一经 `markError` 记录错误自身的码（不再用回退码改写）。
- `runSlowProbe` 是否触发 `connect` 的判定也来自同一策略的只读查询（例如 `planSlowProbe(discovery, { autoProvision, startMode })` → `connect | wait`）：`live` 总是 `connect`；`not-running` 仅在 `autoProvision && startMode !== 'none'` 时 `connect`；`absent` 仅在 `autoProvision` 时 `connect`；`unreadable`、`ssh/probe-failed` 为 `wait`。

### 5.4 错误码与文案

`packages/local-plugin/src/errors.ts`：

- `LocalErrorCode`：删 `'agent/stopped'`；加 `'agent/not-running'` 与 `'agent/restart-timeout'`；两者默认 `retryable: true`（重启超时沿用原 `retryable: true`）。
- `agent/not-running` 表示「状态文件有效、记录的进程或端口当前不可用」，不再携带或消费 `stoppedAt` 语义，`details` 带 `reason`（`pid-dead`/`command-mismatch`/`port-closed`/`start-mode-none`/`auto-provision-off`）。

`packages/local-plugin/src/messages.ts` 与 `client/locale.ts`：

- `ERROR_CODE_KEYS`：`'agent/stopped' → 'error.agentStopped'` 替换为 `'agent/not-running' → 'error.agentNotRunning'`；新增 `'agent/restart-timeout' → 'error.dshRestartTimeout'`。
- `UiTextKey` 与中英 `locale.ts`：删 `error.agentStopped`，加 `error.agentNotRunning`（中文与英文文案表达「已安装但当前未运行，启动它/连接即可，不需要重装」）。

`packages/local-plugin/src/remote/provisioner.ts` 的 `restartRemote`：catch 分支改抛 `LocalError('agent/error', 'remote restart failed: …', { details: { host, installerCode }, retryable: true, cause, ui: installerUi(error) })`；`restart` 与 `resolveAgentEndpoint` 的调用方保留 `installerCodeOf` 判定 `install/runtime-missing` → `provision` 的现有行为，其余失败按原码标记。

### 5.5 `strictHostKeyChecking: ask`

- `packages/local-plugin/src/config.ts`：`ResolvedConfig.strictHostKeyChecking` 收窄为 `'yes' | 'no' | 'accept-new'`；`resolveConfig` 的枚举校验删除 `'ask'`（错误信息列出合法值）；schema 用同样的枚举（`z.string()` + 运行期校验或 `z.union([...])`，需保证 Cordis Loader 加载 profile 时同样拒绝 `ask`）。
- 类型联合同步：`packages/local-plugin/src/ssh/tunnel.ts`、`forward.ts`、`probe.ts`（`baseSshArgs` 透传）、`packages/installer/src/ssh.ts`、`options.ts`、`provision.ts`、`restart.ts` 删除 `'ask'`；`parseStrict` 只接受三个值，错误提示合法值。
- 文档：`configuration.md` 的键表与说明、`security.md` §4 删掉 `ask` 及其解释。

### 5.6 `remoteDshVersion`

- `packages/local-plugin/src/config.ts`：从 `Config` 接口、`Config` schema、`ResolvedConfig` 与 `resolveConfig` 返回值删除 `remoteDshVersion`；在 `resolveConfig` 开头与 `mirrorSessions` 检测并列增加：若 `Object.hasOwn(config, 'remoteDshVersion')` 抛出 `remoteDshVersion was removed; the remote DSH version follows the local runtime`。
- `packages/local-plugin/cordis.patch.yml` 与 `examples/local-plugin.patch.yml` 删除 `remoteDshVersion: ''` 及模板头/行内注释里对它的说明。
- `packages/local-plugin/src/remote/provisioner.ts`：`resolveRemoteDshVersion(localDshVersion, override?)` 去掉 configured 参数：override 非空优先 → 本地版本非空 → `FALLBACK_REMOTE_DSH_VERSION`。`ensureInstalled` 与 `restartRemote` 的调用同步；手动升级路径仍以 `options.dshVersion = localVersion` 传入。
- 文档/脚本：`README.md`、`README.zh.md`、`packages/local-plugin/README.md`、`docs/usage/operations.md`、`docs/usage/configuration.md`、`docs/contributing/adapting-to-dsh-releases.md` 删除钉版本说明；`scripts/lib/dsh-version.mjs` 的 `MENTION_SITES` 删除 README.md、README.zh.md、examples/local-plugin.patch.yml 三处 `remoteDshVersion` 检查点；`scripts/lib/dsh-version.test.mjs`、`scripts/check/check-dsh-version.test.mjs`、`scripts/lib/dsh-release.test.mjs` 的 fixture 与断言改为不再包含该键（其余版本检查如徽章、`FALLBACK_REMOTE_DSH_VERSION`、`DSH_TARGET` 等保持不变）。

## 6. 边界与失败

- **并发/所有权**：退出不再写状态文件，两个进程互相覆盖「停机记录」的路径消失；活进程仍由启动闸在 `openState` 后、绑定前拒绝。安装脚本的 `systemd restart`/nohup 停止逻辑不变，旧进程先退出再起新进程。
- **升级瞬间**：旧 v1 文件对新 agent 不可解析，`openState` 视为空并新铸 token；旧进程若仍活着且文件可解析为 v2 才会被启动闸看见。混合版本不承诺可用（非目标）；同一构建在两侧的既有验收门禁继续生效。
- **端口探测不可用**：`PORT_OPEN=unknown` 不算 `not-running`，由随后的隧道与 `/health` 验证端口；此时若 pid 存活但端口实际不可用，连接以 `host/connect-failed` 失败并按现有重连退避重试（与今天一致，不在本轮新增自动重启）。
- **重启脚本失败**：`restartRemote` 统一抛 `agent/error` 并带 `installerCode`；`install/runtime-missing` 仍触发重装，其余标记错误并按窗口重连。
- **手册主机/`none` 模式**：插件不做安装或重启写入，只报告 `agent/not-running`；慢探测不触发自动连接，避免每 30 秒打一轮无效连接；操作者启动后下一次慢探测发现 `live` 并接入。
- **旧配置**：`strictHostKeyChecking: ask` 在加载或 `resolveConfig` 被拒绝；`remoteDshVersion` 被明确报错移除（直接调用 `resolveConfig`），不静默改写用户配置。

## 7. 质量属性

- **安全**：主机密钥仍只有 `accept-new`（默认）、`yes`、`no`；删除后台无法回答的 `ask` 不降低默认防护。状态文件仍为 0600 原子写，token 校验不变。
- **兼容性**：不保留 v1 状态文件兼容（用户已确认）；协议导出变化会更新协议导出门禁与文档清单。
- **可观测性**：`agent/not-running` 的 `details.reason` 区分 pid-dead / command-mismatch / port-closed / start-mode-none / auto-provision-off；`agent/restart-timeout` 与 `agent/error` 保留原有 installerCode 线索。
- **性能**：发现仍为一次 SSH 往返（脚本内多两条命令）；不增加后台轮询频率。

## 8. 依赖与假设

- 远端主机满足现有 installer 的 bash 前提（bootstrap 脚本已用 `bash -s`），`kill -0`、`sed` 可用；`ps` 与 bash `/dev/tcp` 允许不可用并降级为 `unknown`。
- 真实主机验收需要一台可 SSH 的测试主机与已认证的同一构建；由操作者授权后执行。
- 手动升级按钮仍以本地运行时版本为目标；本地版本不可读时 upgrade 仍报 `error.dshVersionUnknown`（现状不变）。

## 9. 方案决策

- **选定 C：移除 `stoppedAt` / `port: null` 停机注记，宿主探测判活，所有权改用探测，不兼容旧状态文件。**（用户确认）
- 拒绝 A（保留 `stoppedAt` 给所有权，仅移除错误码）：仍保留停机注记这一双关事实，所有权与停机语义继续耦合。
- 拒绝 B（保留 `agent/stopped`，只修路径）：旧错误码继续混合多种事实，只是把不一致搬到更小的分支里。
- `strictHostKeyChecking: ask` 旧配置按非法值拒绝（不静默回退），与其它非法枚举处理一致。
- `remoteDshVersion` 旧配置报「已移除」错误（沿用 `mirrorSessions` 先例）；保留 installer `--dsh-version` CLI。

## 10. 与测试、发布验证

证据等级说明：设计结论来自只读源码核对（只读代码）；以下测试为实施阶段必须补齐并实际运行。

1. **包内单测/集成**（`pnpm test`，在 `pnpm build` 与 `pnpm typecheck` 之后）：
   - `packages/remote-agent/test/agent.test.ts`、`agent-state-ownership.test.ts`、`agent-squatter.test.ts`；
   - `packages/protocol/test/protocol.test.ts`；
   - `packages/local-plugin/test/node/agent-probe-kinds.test.ts`（重写自 `agent-probe-codes.test.ts`）、`endpoint-recovery.test.ts`（新增）、`local.test.ts`、`provisioner.test.ts`、`i18n.test.ts`；
   - `packages/installer/test/installer.test.ts`（或选项测试）覆盖 `ask` 拒绝与 `commandDiscover` 的 `live` 事实；
   - `scripts/lib/dsh-version.test.mjs`、`scripts/check/check-dsh-version.test.mjs`、`scripts/lib/dsh-release.test.mjs`。
2. **全量门禁**：依次 `pnpm install`、`pnpm build`、`pnpm typecheck`、`pnpm test`（根命令，含文档链接/符号/索引与协议导出门禁）。
3. **真实主机验收**（不能由单测替代；未执行前视为未验证）：`node scripts/acceptance/suite.mjs --target <ssh-alias>`，至少覆盖 `host-restart-graceful`（SIGTERM 后判定 `not-running` 并重启，断言 `pidChanged` 与 `agentVersionUnchanged`）、`host-restart-nohup`、`host-restart-recovery`。`scripts/acceptance/verbs/fault-verbs.mjs` 中仍打印/断言 `stoppedAt` 的字段随新状态格式更新（优雅停机后文件保留最后绑定记录，pid 已死，不再写 `stoppedAt`），相关场景的 hash 锁随预期更新为可审阅 diff。

## 11. 实施切片与交接

1. **切片 1（可独立验证）**：协议 discovery v2 + `remote-agent` 状态只写 bind、`dispose` 不写、`openState` 忽略旧文件、启动闸去 `stoppedAt` + 对应单测。先满足 R1–R4；依赖 `pnpm build` 后 typecheck。
2. **切片 2**：`probe.ts` 的宿主事实与 `DiscoveryResult` + 本地规则表（`planEndpointRecovery` / 慢探测查询）+ 新错误码文案 + 调用方改造（provisioner、installer `commandDiscover`、service）+ R5–R8 测试。
3. **切片 3**：删除 `strictHostKeyChecking: ask` 与 `remoteDshVersion`（配置、类型、CLI、脚本、README/模板/文档、测试）+ 本规格页与三份索引登记；跑根 `pnpm build` / `pnpm typecheck` / `pnpm test`。
4. **切片 4**：真实主机 acceptance（需测试主机）与 `fault-verbs.mjs`/场景更新；在真实主机上确认 `host-restart-graceful` 走重启而非安装、慢探测能在窗口耗尽后接回停止态主机。
5. 实现完成后，将 `docs/internals/connection.md`、`docs/usage/configuration.md` 的机制描述与本页对齐；本页登记索引的要求保证 `check-docs-links` 通过。
