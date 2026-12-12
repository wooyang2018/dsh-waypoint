# 模型凭据：两条路，按主机选

这页写给要改模型凭据路径的开发者，以及要判断「key 到底落在哪台机器上」的运维：一句话回答——每个主机在**远端直连**与**本地代理**之间二选一，两条路在每次连接时都会被对账，而换一条路是一次**重启**，不是一次重装。

默认是**远端直连**：本机解析出来的 key 被写进远端 `dsh web` 的启动环境——systemd unit 里一行 `Environment="DEEPSEEK_API_KEY=..."`（以 `chmod 600` 写入），或 nohup 下的一个内联环境变量（`renderSystemdUnit` in `packages/installer/src/unit.ts`；`renderNohup` in `packages/installer/src/script.ts`）。远端随后直接调 `https://api.deepseek.com/anthropic`。

可选的路径是**本地代理**：远端只收到一个按主机区分的占位 token 加一个内部地址，隧道加一条 `-R`，而本地的 `ModelCredentialProxy` 校验那个 token、注入真 key、转发上游（`ModelCredentialProxy` in `packages/local-plugin/src/credentials/proxy.ts`，`#modelPathFor` in `packages/local-plugin/src/service.ts`）。代理是一个 loopback 服务器，多个主机可以共用，靠按主机的 token 区分，所以直连的主机永远收不到代理 token，代理的主机永远收不到真 key。

**per-host 的选择覆盖 profile 级的 seed。** `HostRecord.modelSource` 为 `null`（或缺失）时，有效来源落在 `credentialProxy` 这个 profile 级开关上：`#modelSourceFor` 就是 `record.modelSource ?? this.#defaultModelSource()`，而后者是 `this.config.credentialProxy ? 'proxy' : 'direct'`（`packages/local-plugin/src/service.ts`）。所以改 profile 的默认值只影响那些没自己选过的主机，一只主机点过 **Model source** 之后就再也不受 profile 变化影响——这也是为什么排障时先看主机记录上的 `modelSource`，而不是先看配置。

两条路在每次连接时都由 `#reconcileModelEnvironment` 保持一致（[connection.md §6](connection.md#6-重启与重装的差别)），而切换一次来源是**重启**，不是安装：`setModelSource` 存下选择并调 `#applyModelEnvironment`，后者停掉传输、把新环境与 overlay 交给 `RemoteProvisioner.restartRemote`——运行时和 agent 包都是主机已有的那些，所以 `npm install` 加 `dsh plugin add` 会是几分钟的工作，还多一次卡在远端 profile 锁上的机会。唯一的例外是一个从来没装过的主机：那里重启会报 `install/runtime-missing`，切换退回一次完整部署而不是走进死路（`setModelSource`、`#applyModelEnvironment` in `packages/local-plugin/src/service.ts`）。

代理模式还有一个前置检查值得记住：`setModelSource('proxy')` 在持久化**之前**先解析本机 key，没有 key 就直接拒绝（`error.modelKeyMissing`），否则会把主机留在一个指向起不来的代理的状态里，之后每次连接都失败。

## 1. 代理模式公布本机的 provider 列表

代理模式让远端的 provider 列表与本机一致。一个只从 `DEEPSEEK_BASE_URL` 推出来的合成 provider 会把镜像会话的模型选择限死在那一个上；现在远端提供的是本机在跑的那些 provider。

三样东西让这件事成立，而它们没有一个在"翻译"请求：

1. **路由表。** `ModelCredentialProxy` 接收的是 `routes` 而不是单一上游。id 为空的那条是兜底路由，把 DeepSeek 的行为逐字节保住；有 id 的路由回答 `/p/<id>/…`，剥掉前缀，把剩下那截接到**那条路由自己的**上游 base path 上，用**那条路由自己的** key。一个不认识的 `/p/<id>` 是一个到不了任何上游的 `404`——把一个 provider 的流量发到另一个的端点上，会记到错的账号、返回另一家的答案。
2. **投影。** `projectProviders`（`packages/local-plugin/src/model/providers.ts`）复制每个本地 `llm-pi-ai` profile，并且只重写两个字段：`baseURL` → `<proxy>/p/<id>`，`apiKeyEnv` → 远端已经持有的那个占位符。`api`、`models`、`compat`、`headers`、`reasoning`、`cacheRetention`、`modelOverrides` 一个都不动。因为方言和端点都是 provider 被配置时的那些，代理转发的是字节而不是解释它们。
3. **overlay。** 投影被渲染成一份 `--patch` overlay（`renderModelOverlay`，`packages/local-plugin/src/model/providers.ts`），由 bootstrap 的 prelude 写到 `$DSH_HOME/waypoint-agent/model-routes.json`（`renderModelRoutesBlock` in `packages/installer/src/prelude.ts`，由 `packages/installer/src/script.ts` 调用）；systemd unit 与 nohup 启动器把它传给 `dsh web`。它**整块替换** `llm-pi-ai` 那一行的 `config`——patch 层是替换而不是合并——所以一个被代理的主机提供的正是本机的列表，而 `agent-default-model` 在同一份 overlay 里被重写，因为原来的默认模型可能已经不存在了。

   **这个文件永远存在，"不发布"写成空 patch 列表 `[]`，而不是删掉它。** 启动器把路径当作必需的 `--patch` 传给 `dsh web`，而 `dsh` 对命名了的 overlay 是强制的：文件缺失就中止启动。所以「删掉它」必须和「重写启动器」在同一时刻发生，而脚本做不到——删除发生在开头，启动器写到结尾，中间任何一次失败（npm、profile 锁、超时）都会留下「unit 点名一个已经不存在的文件」的状态，`Restart=always` 再把它放大成每 3 秒一次的启动失败。写入改用临时文件加 `mv`，被中断时留下的是上一份 overlay，而不是半截 JSON。

两个细节是刻意的。overlay 是 **JSON**，它是 YAML 1.2 的子集、因此是一份合法的 patch 列表：手拼 YAML 就得转义 provider 显示名（常常带空格、中文和 `·`）、模型描述和任意 `headers`，而第一个漏掉的 case 会悄悄弄坏一个 provider，而不是响亮地失败。它以 **base64** 传到主机，所以运维写的文本里没有一个字节会被读成 shell 语法。

远端通过 `HostInfo.modelRouteIds` 报告实际生效了什么，那是从它活着的 `llm` 注册表读的，不是从它启动时拿到的 overlay 读的。`#compareModelRoutes` 把那份报告与已公布的 overlay 点名的 id 比较，所以一次被拒绝或被忽略的 `--patch` 会表现为一组不同的 id，而不是表现为之后某次提示失败。报告缺失或为空意味着"这个 agent 不报告路由"，永远不强制重装——这正是让更老的 agent 继续能用的原因。已认证的远端 Web UI 保有自己的模型选择器——被代理主机的 `--patch` overlay 替换它的 provider 列表，和替换镜像会话用的那一份完全一样。

两条边界由这个形状直接推出。没有 `apiKeyEnv` 的 provider（OAuth 或云端元数据认证）没有本地 key 可转发，会被跳过并留一条诊断，而不是给它编一个。而因为 patch 层整行替换，一个被代理的主机不再提供在远端自己配置的 provider；`mirrorLocalProviders: false` 恢复旧行为，`mirrorProviderIds` 收窄集合。

相关页：[connection.md](connection.md)（每次连接的对账与重启路径）、[configuration.md](../usage/configuration.md)（`credentialProxy`、`credentialProxyUpstream`、`mirrorLocalProviders` 等键的默认值）、[operations.md](../usage/operations.md)（运维侧在哪点这个开关）。
