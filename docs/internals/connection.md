# 连接远端主机

这页写给要改连接链路、或者正在排查「连不上」的开发者：从一次 `host/add` 到侧栏出现一个 `connected` 主机，中间只有五件事——发现、bootstrap、隧道、健康检查、重连，而每一次失败都落在其中一件上。重启、重装、切换模型环境这三个看起来相似的动作，差别也全在这里。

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
    S->>SSH: ssh -N -L 127.0.0.1:p:127.0.0.1:remotePort
    S->>A: GET /health（Bearer token）
    A-->>S: HostInfo（capabilities、agentVersion、模型指纹、route id）
    S-->>UI: phase=connected
```

`#waitForAgent` 的截止时间是 120 s（`packages/local-plugin/src/remote/provisioner.ts`）——它是这一步「等远端自己写出证据」的上限，而不是整次部署的上限：外层脚本本身还有一个十分钟的天花板（`provisionTimeoutMs` 默认 600 000 ms，`packages/local-plugin/src/config.ts`），重启脚本里另有一个 60 s 的等待，而重启按钮在脚本返回后还会自己轮询状态文件（`restartReadyTimeoutMs`，默认 90 000 ms，每秒探一次，到点抛 `agent/unavailable`）——这是**真的第二个等待**，所以「脚本的 60 s 加按钮的 90 s」最坏是 150 s。这些数字量级不同、失效方式也不同，混起来看会把「agent 慢」和「bootstrap 卡住」当成同一件事。

## 2. 发现：只读一个文件

连接的第一步不是拉隧道，而是取端点。`discoverAgent` 用 `execFile` 跑**一条固定形状**的 `cat`，读远端那个私有状态文件，再用 `isAgentDiscoveryState` / `isAgentLive` 校验它的形状（`discoverAgent` in `packages/local-plugin/src/ssh/probe.ts`）。命令本身由 `discoveryCommand` 拼出来，路径只来自插件配置并且做了引号转义（`discoveryCommand` in 同一文件）——SSH config 扫描和状态文件读取这两条路径，都不会把用户输入拼进 shell 语法。

```ts
export async function discoverAgent(target, options): Promise<DiscoveryResult> {
  // ...
  if (!isAgentDiscoveryState(parsed)) throw new LocalError('agent/unavailable', 'remote agent state file has an unexpected shape', ...)
  if (!isAgentLive(parsed)) throw new LocalError('agent/unavailable',
    'remote agent is installed but its DSH web listener is not running; start `dsh web` on the remote host', ...)
}
```

状态文件由远端 agent 自己写：`#bindListener` 从 `ctx.webServer.port` 取真实端口，然后原子地写一个 `0600` 文件（`#bindListener` in `packages/remote-agent/src/service.ts`，`writeState` in `packages/remote-agent/src/state.ts`）。**agent 自己不监听独立的 TCP 端口**；它把路由注册到远端那个 DSH web 服务器上（`registerAgentRoutes` in `packages/remote-agent/src/http.ts`），所以 `agent.json` 里的 `port` 是那个 `dsh web` 的端口。插件侧 `remoteStart: systemd` 的 unit 传 `--port 0`，让操作系统挑端口（`packages/local-plugin/src/remote/provisioner.ts` 传 `options.port ?? 0`），于是端口每次重启都可能变——这就是状态文件必须记端口、而插件必须每次连接都重新发现的原因。

## 3. 装不了就说装不了：bootstrap 边界

`RemoteProvisioner.ensureInstalled` 把打包好的 `dsh-waypoint-agent-<version>.tgz` 传到 `<remoteDshHome>/waypoint-agent/agent-package.tgz`——远端 DSH home 里的固定名字，绝不用 `/tmp` 路径，因为远端 profile 会把那个文件的路径写进它自己的 lockfile，一个临时名字到下一次 `pnpm install` 时早就不存在了——然后把渲染好的 bash 脚本从 stdin 喂进去（`provisionRemoteAgent` in `packages/installer/src/provision.ts`）。脚本做四件事：解析账号的真实 shell 以找到 Node.js、把 `pnpm` 与 `@deepseek-ai/dsh` 装进 npm 全局前缀、用 `dsh plugin --profile web add` 装那个 tarball、最后启动 `dsh web`（`renderBootstrapScript` in `packages/installer/src/script.ts`）。

`pnpm` 的解析分三步（已存在的真实二进制、已存在的 corepack 符号链接、最后才是安装），这样不会把一个 Node.js 发行版自带的 dispatcher 删掉；`pnpmResolutionPrelude` 里那句注释说清了为什么单看链接存在不算数：npm 把 pnpm 装成指进 `<prefix>/lib/node_modules/pnpm` 的符号链接，而 corepack 的 shim 解析到 Node.js 安装目录里去，两者必须靠 `readlink -f` 的结果区分。

两条「我们不做」的决定，比「我们做」的清单更能解释这个设计：

- **我们不装运行时。** 版本管理器（nvm/fnm/Volta）只在登录或交互 shell 里生效，所以一条非交互 SSH 命令看到的 `node` 可能完全是另一个。于是 `nodePathPrelude` 先问账号自己的 shell（`-lic`，退到 `-lc`），把结果放到 `PATH` 最前面（`nodePathPrelude` in 同一文件）；一个都找不到时以 `exit 21` / `exit 22` 加证据失败，而**Install remote Node.js**（装远端 Node.js）这个决定归主机 `⋯` 菜单里的同名条目。那个条目也是先探测、只装探测说缺的东西，然后把结果作为卡片上的一行状态报出来——形状与 **Reinstall remote agent**（重装远端 Agent）一致。运行时的安装步骤本身在 [operations.md](../usage/operations.md) 的「Remote Node.js」一节，这里不重复。
- **我们不搬安装位置。** 全局前缀要么是配置值，要么是 `npm prefix -g` 的答案，没有第三个候选（`globalPrefixPrelude` in 同一文件）。不可写就让 npm 用自己的错误失败，而不是悄悄装到别处。

有一处写入是在开始之前就被拒绝、而不是挂住之后才超时的。`dsh plugin add` 会等 `<profile>/package.json.lock`，自己没有任何上限，所以上一次运行只要 pnpm 完了而进程没退出，之后每一次安装都会卡在「安装中」直到十分钟的 bootstrap 超时，而且一句话都不说。脚本因此先读那把锁：为活着的持有者等最多 60 s，然后以 `install/profile-locked`（`exit 29`）失败并点名那个 pid，pid 已经死掉的锁则直接删掉。

失败按可恢复性分流：暂时性的走指数退避重连，而「重试还会得到同样结果」的那些记为永久失败。**那张表在这里不抄一遍**——它此前抄成五项，其中 `install/profile-migrate-failed` 随 `2e75e7c` 删掉 profile 迁移之后就不存在了，于是这一页在描述一个已不存在的码。名单在 `PERMANENT_INSTALL_CODES`（`packages/local-plugin/src/remote/provisioner.ts`）；要判断某个码在不在里面，`grep` 那个常量。两条**故意不在**表上的仍然值得一提：`install/pnpm-missing` 与 `install/dsh-missing`——前者通常只是一个已有的 corepack 符号链接，后者通常是网络问题，两者都会自己好转。

永久失败是被记住的，不是被重试的：`#resolveAgentEndpoint` 把它存进 `#installBlocked`，之后每次连接都以原始原因快速失败，而不是把它替换成一个超时（`#installBlocked` in `packages/local-plugin/src/service.ts`）。清掉它的只有两个动作，因为只有这两个能改变那条失败所描述的事实：**重装**（`provision`）与**成功的远端 Node.js 安装**（`installNode` 成功后，那条阻塞描述的旧运行时已经不在了）。**`connect`、`refresh` 与 `restart` 都不清**——所以"修好远端再点重连"不会让这条记录消失，卡片上仍然报原来那条原因。这是刻意的（重连不该假设远端变了），但它意味着排障顺序是「先重装或先装 Node.js」，而不是「先重连」。同一个函数还有一个值得知道的兜底：发现失败但注册表里已经存着端口和 token 时，它记一条 warn 并走缓存端口去连接，而不是把一个失败的 `cat` 当成主机已死。

## 4. 隧道：一条 -L，代理模式下再加一条 -R

隧道就是一个 `ssh -N` 子进程，绑定在 `127.0.0.1` 上一个临时端口，转发到远端 agent 端口：

```ts
return [
  ...baseSshArgs(...),                 // BatchMode、ConnectTimeout、StrictHostKeyChecking、keepalive
  '-N',
  '-o', 'ExitOnForwardFailure=yes',
  '-L', `127.0.0.1:${localPort}:127.0.0.1:${options.remotePort}`,
  ...options.reverseForward === undefined ? [] : [
    '-R', `127.0.0.1:${options.reverseForward.remotePort}:127.0.0.1:${options.reverseForward.localPort}`,
  ],
  options.target.destination,
]
```

（`tunnelArgs` in `packages/local-plugin/src/ssh/tunnel.ts`）

`-L` 是读路径：从本地 `RemoteAgentClient` 打 `http://127.0.0.1:<localPort>`，打到的就是远端 agent。`-R` 只在本地 key 代理模式下出现（见 [model-credentials.md](model-credentials.md)）。`Tunnel.start` 先向系统要一个空闲 loopback 端口，再等到真的能连上，并且额外确认一次子进程还活着——一个「能接受连接但 `ssh` 立刻退出」的端口，正是假「就绪」最常见的形状（`Tunnel.start` in `packages/local-plugin/src/ssh/tunnel.ts`，默认重试 3 次）。

隧道起来之后，`#doConnect` 用一次健康检查收尾，然后做两件只在连接之后才有意义的事。两件都受主机的自动部署开关约束：运维手工维护的主机不该因为本 profile 变了就被改写，可见的后果是这类主机保留自己的 agent 构建和自己的 provider。

- **`#reconcileAgentVersion`**：远端 agent 版本与本构建打包的版本**不相等**（不是「更旧」）时重装一次。注释写了理由：一个 bundle 可以改行为而不改版本，而「稍微旧一点没关系」这个假设正是让过期的 `cordis.patch.yml` 一直生效的原因（`#reconcileAgentVersion` in `packages/local-plugin/src/service.ts`）。
- **`#reconcileModelEnvironment`**：把远端报告的 `modelBaseUrl`、`DEEPSEEK_API_KEY` 的 sha256 指纹，以及远端活注册表公布的 provider id（`modelRouteIds`）与本 profile 公布的做比较，不一致就**重启**远端 agent——环境变量和 `--patch` overlay 只在启动时读，所以对一个运行时和包都还对的主机做安装，是白花几分钟。`#compareModelRoutes` 只在报告与 overlay 不一致时回答 `mismatch`，所以一个不报 route 的老 agent 仍然能用（`#reconcileModelEnvironment`、`#compareModelRoutes` in `packages/local-plugin/src/service.ts`）。远端只回 key 的指纹，从不回 key 本身（`hostInfo` in `packages/remote-agent/src/service.ts`）。

两者都由 `#agentReconciled` / `#modelReconciled` 限制成每个连接周期各一次，所以健康检查的心跳不可能把对账变成重装循环。

## 5. 连接维持：健康检查、重连上限与降级边界

`connected` 不是终态；三样东西维持它，或者把它拉下来。

**健康检查定时器**每 `healthIntervalMs`（默认 15 s）问一次 `GET /health` 并把答案重新应用一遍，所以远端的能力或 provider 变化不用重连就能到卡片上（`#healthCheck`、`#startHealthTimer` in `packages/local-plugin/src/service.ts`）。一次失败会停掉隧道、丢掉 client、把主机标成 `agent/unavailable`；它**只**为传输层失败安排重连，因为同样的 token 和同样的构建对一次拒绝的回答每次都一样——重试 `auth/invalid`、`auth/forbidden`、`protocol/version-mismatch` 只会烧掉重试预算，再把真正的原因埋进后面的超时里（`isUnretryableAgentFailure` in `packages/local-plugin/src/service.ts`，那份名单里还有 `auth/missing`）。

**自己退出的隧道**是最常见的故障：SSH 子进程死了，或者远端 `dsh web` 没了。`#onTunnelExit` 清掉 client 和隧道、停掉每一个已发布的端口（给一个已经断开的主机留一条转发，会让本地端口一直被占、页面一直打不开）、把 `phase` 设成 `'error'` 并带上 `ssh/tunnel-failed`，然后安排重连。

**重连本身是有界的。** 延迟是 `min(1000 · 2^(n-1), maxReconnectDelayMs)`，指数部分封顶在 10 次以免溢出（默认上限 30 s），连接成功时计数清零，`provisionRetryLimit` 次（默认 3）之后循环停下、卡片等人介入，而不是永远在倒数（`#scheduleReconnect` in `packages/local-plugin/src/service.ts`）。`reconnect` 为 false、用户手工断开、主机被永久安装失败挡住，这三种情况直接跳过。卡片上那行「retrying, attempt N, in about M seconds」来自同一条记录。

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

相关页：[model-credentials.md](model-credentials.md)（key 落在哪台机器）、[workspaces.md](workspaces.md)（连接成功后侧栏才有的那些行）、[operations.md](../usage/operations.md)（运维视角的步骤与故障表）、[protocol.md](protocol.md)（`/health` 与版本规则的权威）。
