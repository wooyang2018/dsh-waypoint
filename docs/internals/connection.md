# 连接远端主机

这页写给要改连接链路、或者正在排查「连不上」的开发者：从一次 `host/add` 到侧栏出现一个 `connected` 主机，中间只有五件事——发现、bootstrap、隧道、健康检查、重连，而每一次失败都落在其中一件上。重启、重装、切换模型环境这三个看起来相似的动作，差别也全在这里；连上之后状态字段怎么流转、每道上限管多大范围，见 §7。

## 本页导航

| 你要做什么 | 从这节开始 |
|---|---|
| 看一遍从 `host/add` 到 `connected` 的全过程 | [1. 连接序列](#1-连接序列) |
| 搞清「装了但没在跑」为什么是单独的事实 | [2. 发现：只读一个文件](#2-发现只读一个文件) |
| 装不上时到底发生了什么 | [3. 装不了就说装不了：bootstrap 边界](#3-装不了就说装不了bootstrap-边界) |
| 隧道为什么是一条 `-L`，什么时候多一条 `-R` | [4. 隧道](#4-隧道一条--l代理模式下再加一条--r) |
| 主机掉线之后它怎么自己回来 | [5. 连接维持](#5-连接维持健康检查重连上限与降级边界) |
| 分辨重启 / 重装 / 切模型环境 | [6. 重启与重装的差别](#6-重启与重装的差别) |
| 卡片上的字段谁负责清、某个上限管多大范围 | [7. 主机状态机](#7-主机状态机哪个动作清什么以及每道上限管多大范围) |

## 1. 连接序列

```mermaid
sequenceDiagram
    participant UI as 设置页
    participant S as RemoteHostsService
    participant SSH as 本机 ssh
    participant P as RemoteProvisioner
    participant A as 远端 agent
    UI->>S: host/add {sshTarget}
    S->>SSH: cat <remoteDshHome>/waypoint-agent/agent.json
    alt 状态文件缺失且 autoProvision
        S->>P: ensureInstalled()
        P->>SSH: scp agent tgz → <remoteDshHome>/waypoint-agent/agent-package.tgz
        P->>SSH: bash -s < bootstrap
        SSH->>A: 装 pnpm 与 @deepseek-ai/dsh + dsh plugin add + 启动 dsh web
        P->>SSH: 等 agent.json 报出一个活着的 pid（≤120s）
    end
    S->>SSH: ssh -N -L <dedicated 127/8 host>:p:127.0.0.1:remotePort
    S->>A: GET /health（Bearer token）
    A-->>S: HostInfo（capabilities、agentVersion、模型指纹、route id）
    S-->>UI: phase=connected
```

`#waitForAgent` 的截止时间是 120 s（`packages/local-plugin/src/remote/provisioner.ts`）——它是这一步「等远端自己写出证据」的上限，而不是整次部署的上限：外层脚本本身还有一个十分钟的天花板（`provisionTimeoutMs` 默认 600 000 ms，`packages/local-plugin/src/config.ts`），重启脚本里另有一个 60 s 的等待，而重启按钮在脚本返回后还会自己轮询状态文件（`restartReadyTimeoutMs`，默认 90 000 ms，每秒探一次，到点抛 `agent/stopped`）——这是**真的第二个等待**，所以「脚本的 60 s 加按钮的 90 s」最坏是 150 s。这些数字量级不同、失效方式也不同，混起来看会把「agent 慢」和「bootstrap 卡住」当成同一件事。

## 2. 发现：只读一个文件

连接的第一步不是拉隧道，而是取端点。`discoverAgent` 用 `execFile` 跑**一条固定形状**的 `cat`，读远端那个私有状态文件，再用 `isAgentDiscoveryState` / `isAgentLive` 校验它的形状（`discoverAgent` in `packages/local-plugin/src/ssh/probe.ts`）。命令本身由 `discoveryCommand` 拼出来，路径只来自插件配置并且做了引号转义（`discoveryCommand` in 同一文件）——SSH config 扫描和状态文件读取这两条路径，都不会把用户输入拼进 shell 语法。

```ts
export async function discoverAgent(target, options): Promise<DiscoveryResult> {
  // ...
  if (!isAgentDiscoveryState(parsed)) throw new LocalError('agent/state-unreadable', 'remote agent state file has an unexpected shape', ...)
  if (!isAgentLive(parsed)) throw new LocalError('agent/stopped',
    'remote agent is installed but its DSH web listener is not running; start `dsh web` on the remote host', ...)
}
```

**四个失败是四件事，所以是四个码。** 这里曾经全部抛 `agent/unavailable`，而连接路径按码分支：`autoProvision` 打开且码是 `agent/unavailable` 就去跑完整的 `ensureInstalled`。于是**一次优雅停机**——`systemctl restart`，或主机重启——走的正是这条路：将死的进程在退出路上写下 `port: null` 和 `stoppedAt`（`withStopped` in `packages/remote-agent/src/state.ts`），发现过程如实报告「装了但没在听」，却被当成「这台主机没装过」，换来一次几分钟的 `npm install` 加一次远端重启。那条路径现在按**事实**分：

| 事实 | 码 | `#resolveAgentEndpoint` 的动作 |
|---|---|---|
| 状态文件不存在 | `agent/unavailable` | 真的没装：`ensureInstalled`（受 `#installBlocked` 约束） |
| 装了，`port: null` / `stoppedAt` | `agent/stopped` | **重启**远端（`restartRemote`），不装；`autoProvision: false` 的主机连这个写都不做，只报错重连 |
| JSON 读不动、形状不对 | `agent/state-unreadable` | 撕裂读，交给下一次探测；不装 |
| SSH 本身失败 | `ssh/probe-failed` | 有缓存端口就用缓存端口，否则报错重连 |

这个分类是 `host-restart-graceful` 覆盖的：同一个恢复走 `SIGTERM` 那条路，断言进程换了而构建没换（`pidChanged` 且 `agentVersionUnchanged`），所以它证明的是重启而不是重装。

状态文件由远端 agent 自己写：`#bindListener` 从 `ctx.webServer.port` 取真实端口，然后原子地写一个 `0600` 文件（`#bindListener` in `packages/remote-agent/src/service.ts`，`writeState` in `packages/remote-agent/src/state.ts`）。

**写这个文件的前提是「它现在是我的」。** 退出路上的 `dispose` 也是写者，而两个进程先后写同一个 `agent.json` 时，先退出的那个会把**还活着**的那个写成 `port: null` + 自己的 `stoppedAt`：发现过程于是如实报告「装了但没在听」，而客户端拨的那个端口其实还在听——这就是主机「反复掉线」的那条。所以 `dispose` 在写之前先读一次文件，只有记录的 pid 是自己、或者记录已经写明主人停机，才写自己的结局；一个记着**别人**且没有 `stoppedAt` 的文件属于那个仍在运行的主人，原样留着（`stateOwnedByOther` in `packages/remote-agent/src/state.ts`）。这与启动闸 `describeLiveSquatter` 是同一件事的两半：那道闸让第二个进程起不来，这一条让先来的那个不去抹掉后来者的记录。`agent-state-ownership.test.ts` 用一个真实的 `RemoteAgentService` 钉住两侧——别人的活记录不动，自己的记录照常写 `stoppedAt`。**agent 自己不监听独立的 TCP 端口**；它把路由注册到远端那个 DSH web 服务器上（`registerAgentRoutes` in `packages/remote-agent/src/http.ts`），所以 `agent.json` 里的 `port` 是那个 `dsh web` 的端口。插件侧 `remoteStart: systemd` 的 unit 传 `--port 0`，让操作系统挑端口（`packages/local-plugin/src/remote/provisioner.ts` 传 `options.port ?? 0`），于是端口每次重启都可能变——这就是状态文件必须记端口、而插件必须每次连接都重新发现的原因。

## 3. 装不了就说装不了：bootstrap 边界

`RemoteProvisioner.ensureInstalled` 把打包好的 `dsh-waypoint-agent-<version>.tgz` 传到 `<remoteDshHome>/waypoint-agent/agent-package.tgz`——远端 DSH home 里的固定名字，绝不用 `/tmp` 路径，因为远端 profile 会把那个文件的路径写进它自己的 lockfile，一个临时名字到下一次 `pnpm install` 时早就不存在了——然后把渲染好的 bash 脚本从 stdin 喂进去（`provisionRemoteAgent` in `packages/installer/src/provision.ts`）。脚本做四件事：解析账号的真实 shell 以找到 Node.js、把 `pnpm` 与 `@deepseek-ai/dsh` 装进 npm 全局前缀、用 `dsh plugin --profile web add` 装那个 tarball、最后启动 `dsh web`（`renderBootstrapScript` in `packages/installer/src/script.ts`）。

`pnpm` 的解析分三步（已存在的真实二进制、已存在的 corepack 符号链接、最后才是安装），这样不会把一个 Node.js 发行版自带的 dispatcher 删掉；`pnpmResolutionPrelude` 里那句注释说清了为什么单看链接存在不算数：npm 把 pnpm 装成指进 `<prefix>/lib/node_modules/pnpm` 的符号链接，而 corepack 的 shim 解析到 Node.js 安装目录里去，两者必须靠 `readlink -f` 的结果区分。

两条「我们不做」的决定，比「我们做」的清单更能解释这个设计：

- **我们不装运行时。** 版本管理器（nvm/fnm/Volta）只在登录或交互 shell 里生效，所以一条非交互 SSH 命令看到的 `node` 可能完全是另一个。于是 `nodePathPrelude` 先问账号自己的 shell（`-lic`，退到 `-lc`），把结果放到 `PATH` 最前面（`nodePathPrelude` in 同一文件）；一个都找不到时以 `exit 21` / `exit 22` 加证据失败，而**Install remote Node.js**（装远端 Node.js）这个决定归主机 `⋯` 菜单里的同名条目。那个条目也是先探测、只装探测说缺的东西，然后把结果作为卡片上的一行状态报出来——形状与 **Reinstall remote agent**（重装远端 Agent）一致。运行时的安装步骤本身在 [operations.md](../usage/operations.md) 的「Remote Node.js」一节，这里不重复。
- **我们不搬安装位置。** 全局前缀要么是配置值，要么是 `npm prefix -g` 的答案，没有第三个候选（`globalPrefixPrelude` in 同一文件）。不可写就让 npm 用自己的错误失败，而不是悄悄装到别处。

有一处写入是在开始之前就被拒绝、而不是挂住之后才超时的。`dsh plugin add` 会等 `<profile>/package.json.lock`，自己没有任何上限，所以上一次运行只要 pnpm 完了而进程没退出，之后每一次安装都会卡在「安装中」直到十分钟的 bootstrap 超时，而且一句话都不说。脚本因此做两件事：add 本身跑在 `timeout` 里（`PLUGIN_ADD_TIMEOUT_SECONDS`，300 s，按进程组发信号，所以 pnpm 随它一起结束，超时是 `install/plugin-add-timeout`，`exit 32`）；而在 add 之前先看那把锁——持有者活着、命令是包管理器、锁比 10 分钟更老、且两次 CPU 采样没有变化时才判定为死锁并回收（锁的 pid 与 `run.json` 里那个 pnpm 一起停掉），否则为它等最多 60 s 后以 `install/profile-locked`（`exit 29`）失败并点名那个 pid，pid 已经死掉的锁则直接删掉（`renderProfileLockGuard` in `packages/installer/src/profile-lock.ts`）。

失败按可恢复性分流：暂时性的走指数退避重连，而「重试还会得到同样结果」的那些记为永久失败。**那张表在这里不抄一遍**——它此前抄成五项，其中 `install/profile-migrate-failed` 随 `2e75e7c` 删掉 profile 迁移之后就不存在了，于是这一页在描述一个已不存在的码。名单在 `PERMANENT_INSTALL_CODES`（`packages/local-plugin/src/remote/provisioner.ts`）；要判断某个码在不在里面，`grep` 那个常量。两条**故意不在**表上的仍然值得一提：`install/pnpm-missing` 与 `install/dsh-missing`——前者通常只是一个已有的 corepack 符号链接，后者通常是网络问题，两者都会自己好转。

永久失败是被记住的，不是被重试的：`#resolveAgentEndpoint` 把它存进 `#installBlocked`，之后每次连接都以原始原因快速失败，而不是把它替换成一个超时（`#installBlocked` in `packages/local-plugin/src/service.ts`）。清掉它的只有两个动作，因为只有这两个能改变那条失败所描述的事实：**重装**（`provision`）与**成功的远端 Node.js 安装**（`installNode` 成功后，那条阻塞描述的旧运行时已经不在了）。**`connect`、`refresh` 与 `restart` 都不清**——所以"修好远端再点重连"不会让这条记录消失，卡片上仍然报原来那条原因。这是刻意的（重连不该假设远端变了），但它意味着排障顺序是「先重装或先装 Node.js」，而不是「先重连」。同一个函数还有一个值得知道的兜底：发现失败但注册表里已经存着端口和 token 时，它记一条 warn 并走缓存端口去连接，而不是把一个失败的 `cat` 当成主机已死。

## 4. 隧道：一条 -L，代理模式下再加一条 -R

隧道就是一个 `ssh -N` 子进程，绑定在一个属于这条隧道的 `127/8` loopback address 上（由 `ssh/loopback.ts` 分配；整台机器拒绝所有 alias 时 authority 退回 `localhost`，绑定地址仍是 IPv4 字面量），转发到远端 agent 端口：

```ts
return [
  ...baseSshArgs(...),                 // BatchMode、ConnectTimeout、StrictHostKeyChecking、keepalive
  '-N',
  '-o', 'ExitOnForwardFailure=yes',
  '-L', `${localHost}:${localPort}:127.0.0.1:${options.remotePort}`,
  ...options.reverseForward === undefined ? [] : [
    '-R', `127.0.0.1:${options.reverseForward.remotePort}:127.0.0.1:${options.reverseForward.localPort}`,
  ],
  options.target.destination,
]
```

（`tunnelArgs` in `packages/local-plugin/src/ssh/tunnel.ts`）

`-L` 是读路径：从本地 `RemoteAgentClient` 打 `http://<localHost>:<localPort>`，打到的就是远端 agent。每个端点用独立 host 而不是只在 `127.0.0.1` 上换端口，因为浏览器 Cookie 按 host 而不是端口分区——共用 `127.0.0.1` 会让每个历史隧道的 `dsh-auth-*` Cookie 累积到超过 Node 的请求头上限，先得到 431（[pitfalls.md](../contributing/pitfalls.md#cookie-不按端口隔离所以每个本地端点要独占一个-authority)）。`-R` 只在本地 key 代理模式下出现（见 [model-credentials.md](model-credentials.md)）。`Tunnel.start` 先向系统要一个空闲 loopback 端口，再等到真的能连上，并且额外确认一次子进程还活着——一个「能接受连接但 `ssh` 立刻退出」的端口，正是假「就绪」最常见的形状（`Tunnel.start` in `packages/local-plugin/src/ssh/tunnel.ts`，默认重试 3 次）。

`Tunnel` 还暴露 `localHost`（浏览器 authority）与 `bindHost`（`ssh -L` 实际绑的 IPv4 字面量）；两者只在整台机器拒绝所有 alias、authority 退回 `localhost` 时不同。**Open remote Web UI** 的入口先落在同 host 的 handoff 页上（`ssh/handoff.ts`，一个随隧道启动、随隧道停止的 loopback HTTP 服务），由该文档 `location.replace` 到 `http://<localHost>:<localPort>/?token=…`：浏览器按 initiator 标 `Sec-Fetch-Site`，从本机 `127.0.0.1` 页面直开是 `cross-site`，会被 DSH 的栅栏在认证前拒绝；同 host 文档发起的跳转是 `same-site`。令牌只放在 handoff URL 的 fragment 里，不经过 helper 的请求。详见 [pitfalls.md](../contributing/pitfalls.md#独立的-loopback-authority-让入口变成-cross-site)。

隧道起来之后，`#doConnect` 用一次健康检查收尾，然后做两件只在连接之后才有意义的事。两件都受主机的自动部署开关约束：运维手工维护的主机不该因为本 profile 变了就被改写，可见的后果是这类主机保留自己的 agent 构建和自己的 provider。

- **`#reconcileAgentVersion`**：远端 agent 版本与本构建打包的版本**不相等**（不是「更旧」）时，或者 health 的 capabilities 明确缺少 `web.launch-token` 时，重装一次（`agentReconcileNeeded` in `packages/local-plugin/src/remote/provisioner.ts`）。注释写了理由：一个 bundle 可以改行为而不改版本，而「稍微旧一点没关系」这个假设正是让过期的 `cordis.patch.yml` 一直生效的原因（`#reconcileAgentVersion` in `packages/local-plugin/src/service.ts`）。
- **`#reconcileModelEnvironment`**：把远端报告的 `modelBaseUrl`、`DEEPSEEK_API_KEY` 的 sha256 指纹，以及远端活注册表公布的 provider id（`modelRouteIds`）与本 profile 公布的做比较，不一致就**重启**远端 agent——环境变量和 `--patch` overlay 只在启动时读，所以对一个运行时和包都还对的主机做安装，是白花几分钟。`#compareModelRoutes` 只在报告与 overlay 不一致时回答 `mismatch`，所以一个不报 route 的老 agent 仍然能用（`#reconcileModelEnvironment`、`#compareModelRoutes` in `packages/local-plugin/src/service.ts`）。远端只回 key 的指纹，从不回 key 本身（`hostInfo` in `packages/remote-agent/src/service.ts`）。

两者都由 `#agentReconciled` / `#modelReconciled` 限制成每个连接周期各一次，所以健康检查的心跳不可能把对账变成重装循环。

## 5. 连接维持：健康检查、重连上限与降级边界

`connected` 不是终态；三样东西维持它，或者把它拉下来。

**健康检查定时器**每 `healthIntervalMs`（默认 15 s）问一次 `GET /health` 并把答案重新应用一遍，所以远端的能力或 provider 变化不用重连就能到卡片上（`#healthCheck`、`#startHealthTimer` in `packages/local-plugin/src/service.ts`）。一次失败会停掉隧道、丢掉 client、把主机标成 `agent/unavailable`；它**只**为传输层失败安排重连，因为同样的 token 和同样的构建对一次拒绝的回答每次都一样——重试 `auth/invalid`、`auth/forbidden`、`protocol/version-mismatch` 只会烧掉重试预算，再把真正的原因埋进后面的超时里（`isUnretryableAgentFailure` in `packages/local-plugin/src/service.ts`，那份名单里还有 `auth/missing`）。

**自己退出的隧道**是最常见的故障：SSH 子进程死了，或者远端 `dsh web` 没了。`#onTunnelExit` 清掉 client 和隧道、停掉每一个已发布的端口（给一个已经断开的主机留一条转发，会让本地端口一直被占、页面一直打不开）、把 `phase` 设成 `'error'` 并带上 `ssh/tunnel-failed`，然后安排重连。

**重连本身是有界的，而界是时间不是次数。** 规则在 `decideReconnect`（`packages/local-plugin/src/reconnect-policy.ts`），是纯函数，用例在 `reconnect-policy.test.ts`：延迟仍是 `min(1000 · 2^(n-1), maxReconnectDelayMs)`（指数封顶 10 次以免溢出，默认上限 30 s），但停止的条件是**一段故障**持续超过 `reconnectWindowMs`（默认 120 s）。计时的起点是这段故障的**第一次失败**，不是上次健康——所以一台抖动一下午、一次都没连上的主机是**一段**故障，几次小抖动不会累加成一次放弃。次数上限（`provisionRetryLimit`）随这次改动一起删掉了：它表达不了「够不够一次重启」，留着只会把一个更短的预算带到修好之后。

为什么改了单位：次数表达不了「够不够一次重启」。3 次加 1 s / 2 s / 4 s 退避是约七秒，而一台冷启动的远端 `dsh web` 要十秒左右——预算在它等的那个进程绑上端口之前就打完了。这个数字是从真机上量出来的，`host-restart-recovery` 当时靠把 `provisionRetryLimit` 调到 8 绕过去。

窗口用尽**不等于放弃**：主机进 `waiting`，并挂一个按 `maxReconnectDelayMs` 触发的低频探测，只跑 discovery，不安装、不计预算；主机回来就自动 `connect`。这条探测是「放弃」和「再也不注意主机回来」之间的差别，而只有前者是有意的。`reconnect` 为 false、用户手工断开、主机被永久安装失败挡住，这三种情况仍然直接跳过。

三条降级边界值得单独记住：

- **协议版本是硬门**：`PROTOCOL_VERSION = 1`，不匹配就返回 `409 protocol/version-mismatch`，没有静默降级（`PROTOCOL_VERSION` in `packages/protocol/src/version.ts`，协商块在 `packages/remote-agent/src/http.ts`）。这与 [protocol.md](protocol.md) 的「版本规则」一节一致。
- **agent 版本是「不同就换」**，见 §4。**DSH 运行时版本只告警**：远端更旧时主机卡片提供 **update remote DSH**（更新远端 DSH），由用户决定（`dshUpdateFor` in `packages/local-plugin/src/version.ts`）。
- **镜像记录会被清理**：本地会话已经不存在的映射在同步时丢掉，但一次「全部未命中」的 pass 会先对着磁盘上的归档确认一遍，免得一个还没 hydrate 的注册表被误读成「所有东西都消失了」（`#pruneDetachedSessions` in `packages/local-plugin/src/mirror/service.ts`）。

## 6. 重启与重装的差别

三个动作看起来可以互换，其实不行。

- **重启远端 DSH**（`remote_host_restart`，以及卡片上的重启控件）与**应用模型环境**走同一条安装器重启脚本：`renderRestartScript` 重写 provider overlay 与 systemd unit 或 `nohup` 环境、删掉 `agent.json`（这样等待过程读不到过期的那个）、按 `remoteStart` 的模式启动主机（`systemd`、`nohup`，或 `none`——它什么都不启动，因此也什么都不等），等到状态文件报出一个活着的 pid 才返回，并在 `$DSH_BIN` 缺失时 `exit 30`，因为运行时被删掉了、只有重装能修（`restartRemoteAgent` in `packages/installer/src/restart.ts`，由 `RemoteProvisioner.restartRemote` 调用）。重启按钮另带上本次的模型环境与 overlay，因为这两样只在进程启动时读。

  重启**不假设 systemd**：`remoteStart: systemd` 的脚本先试 `systemctl --user`，`daemon-reload` 不通就自己降级成 `nohup` 启动——容器里没有 systemd user manager，安装路径早就走过这条降级，主机实际是个 `nohup` 部署。所以重启按钮在这种主机上也真的能用，不再需要用重装去重启一个一直在跑着的进程。
- **重装**（`remote_host_provision`）是唯一会跑 `npm install` 和 `dsh plugin add` 的路径。它是**版本**差异需要的动作，也是重启路径报 `install/runtime-missing` 时卡片提供的动作。

三者共享一个顺序约束：都先让远端写出新的状态文件，再让本地重新发现端点。端点（端口 + token）不是本地能算出来的东西，见 §2。

## 7. 主机状态机：哪个动作清什么，以及每道上限管多大范围

两件事都是**当前实现**，放在一起因为它们都回答「谁负责把卡片恢复成一致的」。前者是状态字段，后者是数值上限。

### 7.1 动作 × 状态

卡片上有十个动作，七个 `HostPhase`、二十九个 `HostDetail`，而每一格该清还是该置并不显然——漏清一格，卡片就会在断开后继续显示「retrying, attempt N」。这张表就是那件事的完整答案。

`—` 表示该动作不碰这一项；「清」= 置空/置默认；「置」= 写一个新值。

| 动作 | phase | detail | error / errorCode | retry | hostInfo | node | installBlocked | forwards |
|---|---|---|---|---|---|---|---|---|
| `add` | → discovering | — | — | — | — | — | — | — |
| `connect`（成功） | → connected | 清 | 清 | 清 | 置 | — | — | — |
| `connect`（失败） | → error | 保留（说明哪个阶段失败） | 置 | 清 | 清 | — | 永久失败则置 | 全清 |
| `disconnect` | → disconnected | 清 | 清 | 清 | 清 | — | — | 全清 |
| `refresh`（端口/token 变） | 走 `connect` | — | — | — | — | — | — | — |
| `provision` | → installing | 置 preparing | 清 | 清 | 清 | — | 清 | 清 |
| `upgrade` | → installing | 置 dshUpdating | 清 | 清 | — | — | — | — |
| `restart` | → connecting | 置 restarting | 清 | 清 | 清 | — | — | 清 |
| `restart`（失败） | → error | 保留 | 置 | 清 | 清 | — | — | 清 |
| `setModelSource` | 走 `#applyModelEnvironment` | 置 reconcilingModel | 清 | 清 | 清 | — | — | 清 |
| `installNode`（成功） | 不动 | 不动 | 不动 | 不动 | 不动 | 置 installed | 清 | — |
| `installNode`（失败） | 不动 | 不动 | 不动 | 不动 | 不动 | 置 failed | — | — |
| 健康检查失败 | → error | 保留 | 置；`isUnretryableAgentFailure` 为真则不重连 | 清 | 清 | — | — | 全清 |
| 隧道自行退出 | → error | 置 reconnecting | 置 | 清 | — | — | — | 全清 |

两格值得单独说明，因为它们曾经是缺陷的形状：

- **`disconnect` 清 `detail` 与 `retry`。** 这两项描述的都是「在途或已排期的工作」，而断开的主机两样都没有。留着它们，卡片会先渲染 `retry`（「retrying, attempt N」）、再渲染上一次的 `installing`/`checkingAgent`——一个已经断开的卡片看起来正在忙。
- **`restart`（失败）清字段**，并且**安排重连**。其余三个会在跟主机说话时失败的动作（`provision`、`upgrade`、`#applyModelEnvironment`）的 catch 都有 `#scheduleReconnect`；`restart` 曾经只有 `#markError` + `throw`，于是一次瞬时失败会把主机停在 `error` 等用户再点一次——而「不用再点一次」正是这个按钮存在的理由。永久原因（`install/runtime-missing` 转去重装）在它之前已经排除，`#scheduleReconnect` 自己也会在 `#installBlocked` 时拒绝。

### 7.2 数值上限各自的作用域

上限的作用域**各不相同**，把它们当成同一类数就会算错——把进程级的当成每主机的，会得出「这两台互不影响」的错误结论。

| 作用域 | 常量 | 值 | 位置 | 谁能改 |
|---|---|---|---|---|
| 每进程 | `MAX_CONCURRENT_POLLS` | 4 | `mirror/poll-gate.ts`（`PollGatePool` 的进程级车道） | 代码 |
| 每主机 | `MAX_CONCURRENT_POLLS_PER_HOST` | 2 | `mirror/poll-gate.ts`，`mirror/service.ts` 的 `#polls` 用一个 `PollGatePool` 同时施加两个界 | 代码 |
| 每主机 | `MAX_FORWARDS` | 32 | `ssh/forward.ts`（两处强制），`service.ts` 的 `publishPort` | 代码 |
| 每镜像 | `MIRROR_REPLAY_WINDOW` | 512 | `mirror/service.ts` | 代码 |
| 每客户端（浏览器） | `STEADY_MS` / `HIDDEN_MS` / `MAX_BACKOFF_MS` | 500 / 5 000 / 8 000 ms | `client/promotion-poll.ts` | 代码 |
| 每客户端（宿主侧表） | `VISIBLE_SESSION_TTL_MS` / `NOTICE_TTL_MS` / `MAX_PENDING_NOTICES` | 5 000 / 60 000 ms / 5 | `mirror/client-claim.ts` | 代码 |
| 每远端进程 | `MAX_ENTRIES` / `MAX_DIRECTORY_ENTRIES` / `MAX_PAGE` / `MAX_LINE` | 2 000 / 500 / 1 MiB / 32 KiB | `remote-agent/src/files.ts` | 代码 |
| 每会话（远端） | `MAX_QUESTION_EXPIRIES` / `QUESTION_EXPIRY_TTL_MS` | 64 / 15 min | `remote-agent/src/questions.ts` | 代码 |
| 配置项（受 schema 约束） | `mirrorPollMs` / `mirrorMaxEvents` / `healthIntervalMs` / `reconnectWindowMs` / `provisionTimeoutMs` / `maxReconnectDelayMs` | 见 `config.ts` 的 `CONFIG_DEFAULTS` 与 `Config` 的 `min`/`max` | `local-plugin/src/config.ts` | 用户 |

**轮询那两个界是有来历的**：拿掉每主机那个，一台慢主机上挂几十个会话时，另一台正常主机的镜像要排在它们后面，症状是「另一台也变慢」——读起来完全不像并发上限，所以会被误判成隧道问题。只按主机分而不留进程级那个也不行：事件循环与远端的日志读是共享的，无限台主机各自 poll 会压满它。

核对这两张表：`grep -rn "^export const MAX_\|^const MAX_\|^export const [A-Z_]* = [0-9]" packages/*/src/**/*.ts` 重取数值，再逐个确认它属于哪一行；状态表按 `#setRuntime` 的调用点逐个数。

相关页：[model-credentials.md](model-credentials.md)（key 落在哪台机器）、[workspaces.md](workspaces.md)（连接成功后侧栏才有的那些行）、[operations.md](../usage/operations.md)（运维视角的步骤与故障表）、[protocol.md](protocol.md)（`/health` 与版本规则的权威）。
