# 规格：模型凭据只保留按主机的两种模式

日期：2026-12-26
状态：设计已批准，已实施；真实主机验收未执行
深度：Standard（`local-plugin` 配置、服务、客户端与测试/文档；不改协议与远端 agent）

## 1. 背景与目标

`docs/usage/configuration.md` 曾把 `credentialProxy` 与 `copyModelKey` 解释为 profile 级“种子”：
只对从未在设置里选过来源的主机生效，一旦某台主机选了来源就被覆盖。主机本身早已按
`HostRecord.modelSource: 'proxy' | 'direct'` 选择模型凭据来源，但 profile 配置层又保留了
默认来源与直连复制本地 key 的开关，带来三个后果：

- `credentialProxy` / `copyModelKey` 不是开关也不是每主机配置，而是只对部分记录生效的种子，
  语义需要单独解释；
- `direct`（远端直连）实际会把解析到的本地 key 写进远端服务环境，而卡片文案说它使用远端
  自己的 key，“远端默认”又是一个只读的第三种结果；
- 删除“种子”与“复制本地 key”两条路径后，代码里遍及模型路径的 `direct` 凭据参数和
  `modelDirect` 运行时标志都可以消失。

目标：模型凭据只保留两种按主机选择的模式，默认来源硬编码在代码中，配置键与实现都随之简化。

## 2. 范围与非目标

范围内：

- `packages/local-plugin/src/config.ts`、`hosts/types.ts`、`hosts/store.ts`、`service.ts`、
  `security-settings.ts`、`client/panel-host-card.tsx`、`client/panel-security.tsx`、
  `client/locale.ts`（仅受影响文案）；
- 本地插件单测、客户端测试、`test-e2e/` 与 `scripts/acceptance/` 中受影响的夹具/场景；
- `packages/local-plugin/cordis.patch.yml`、`examples/local-plugin.patch.yml`、`README.md`、
  `README.zh.md`、`docs/usage/configuration.md`、`operations.md`、`security.md`、
  `getting-started.md`、`packages/local-plugin/README.md`、`packages/installer/README.md`、
  `CHANGELOG.md`（Unreleased）。

非目标：

- 不改协议、远端 agent，也不改代理服务器的转发/鉴权逻辑；
- 不删除仍适用的高级调优键：`credentialProxyUpstream`、`credentialProxyRemotePort`、
  `modelCredentialRef`、`mirrorLocalProviders`、`mirrorProviderIds`；
- 不保留把本地 key 复制进远端环境的兼容路径。

## 3. 用户与场景

1. 新用户添加一台主机但不选来源：默认走本地代理；本机没有 `DEEPSEEK_API_KEY` 时连接报错，
   提示配置本机 key 或把该主机切到远端直连。
2. 运维把某台主机切到远端直连：远端只使用自己配置的模型凭据，插件不向远端写入任何
   `DEEPSEEK_BASE_URL` / `DEEPSEEK_API_KEY` 或 provider overlay。
3. 运维在 profile 里继续写 `credentialProxy`、`copyModelKey` 或 `remoteModelBaseUrl`：配置
   解析明确报 “was removed”，不静默忽略。
4. 安全设置关闭“允许向远端提供本地模型凭据”：所有主机都不再走本地代理，连接继续，远端使用
   自己的凭据。

## 4. 需求与验收

**R1 两种按主机模式。** `ModelSource` 仍为 `'proxy' | 'direct'`；`direct` 只表示远端使用自己
的凭据，插件不把本地 key 写进远端服务环境，也不发布模型 provider overlay。

**R2 默认来源硬编码。** `DEFAULT_MODEL_SOURCE = 'proxy'`，是 `HostRecord.modelSource` 缺省时
的唯一回退；`toHostView` 不再接收 profile 默认来源参数。显式选过来源的主机保持选择。

**R3 三个 profile 键删除。** `credentialProxy`、`copyModelKey`、`remoteModelBaseUrl` 从
`Config` 接口、schema、`CONFIG_DEFAULTS`、`ResolvedConfig`、`resolveConfig` 返回值和
`cordis.patch.yml`/示例中删除；`resolveConfig` 遇到任一旧键（含空值）抛包含
`<key> was removed` 的错误。

**R4 代理路径不变，直连路径不再复制 key。** `proxy` 主机仍经本地代理：远端得到
`http://127.0.0.1:<credentialProxyRemotePort>` 与每主机占位 token，隧道建立反向转发，本地
代理注入真 key；本机无可用 key 时连接抛 `error.modelKeyMissing`。`direct` 主机的
`modelBaseUrl` / `modelApiKey` / `modelRoutes` 均不出现；切到 `direct` 的重启会以无模型环境
重启远端，清掉插件此前写入的环境。

**R5 运行时只有两种结果。** 删除 `HostRuntime.modelDirect` 与 `settings.remoteDefault`；
主机卡片折叠行按 `modelProxy` 显示“本地代理”，否则（已连接或提供过模型路径时）显示
“远端直连”。`allowLocalModelCredentials` 只约束本地代理；删除
`SecurityState.locked.allowLocalModelKeyCopy` 与安全面板对应提示。

**R6 文档与测试同步。** 配置表、操作/安全/入门文档、双语 README、包 README、模板与
`CHANGELOG.md` 的 Unreleased 章节描述两种模式与硬编码默认；单测覆盖 R1–R5；e2e/验收夹具
中不需要代理的场景把主机显式设为 `direct`；根命令 `pnpm build`、`pnpm typecheck`、
`pnpm test` 通过。

## 5. 设计

### 5.1 配置

`config.ts`：删除 `credentialProxy`、`copyModelKey`、`remoteModelBaseUrl` 的类型、默认值、
schema 项与 `resolveConfig` 分支；在 `resolveConfig` 开头与 `mirrorSessions` / `remoteDshVersion`
并列检查 `Object.hasOwn`，报错分别说明“按主机在设置里选来源 / 直连只用远端自己的凭据”。
保留其余五个模型凭据键不动。

`hosts/types.ts`：导出 `DEFAULT_MODEL_SOURCE: ModelSource = 'proxy'`；`HostRecord.modelSource`
仍可缺省（旧记录/从未选择），`toHostView(record, runtime, defaultAutoProvision)` 只按
`record.modelSource ?? DEFAULT_MODEL_SOURCE` 输出；`HostRuntime` 删除 `modelDirect`，
`idleRuntime()` 同步。`hosts/store.ts` 继续接受缺省/null/两值。
`AddHostInput` 与 `host/add` 增加可选 `modelSource?: 'proxy' | 'direct'`，让程序化添加与验收驱动
可以在连接前写入显式来源；UI 不传它时仍走 `DEFAULT_MODEL_SOURCE`。

### 5.2 服务与安全设置

`service.ts`：

- `defaultModelSource()` 删除；`#modelSourceFor(record)` 返回
  `record.modelSource ?? DEFAULT_MODEL_SOURCE`。
- 删除 `directModel`、`directModelAttempted`、`ensureDirectModel()`；`#modelPathFor(record)`
  返回 `{ proxy, proxyToken }`（security 关闭或 `direct` 时两者皆空；`proxy` 且代理不可用时仍
  抛 `error.modelKeyMissing`）。
- `#modelEnvironment` / `#modelProvisionOptions` / `#applyModelEnvironment` / `#runUpgrade` /
  `#doConnect` / `#resolveAgentEndpoint` / `#reconcileAgentVersion` /
  `#reconcileModelEnvironment` 去掉 `direct` 参数与 `modelDirect` 设置；`#modelEnvironment`
  只处理代理 token 与远端代理端口，否则返回空对象。
- `#applySecurityChanges` 只对 `runtime.modelProxy` 连接断开；不再有直连 key 重写分支。
- `disconnect` 清掉 `modelProxy`，断开后的主机不会继续显示本地代理。
- `#reconcileModelEnvironment` 对 `direct` 直接 `ready`，不写远端自有凭据。

`security-settings.ts`：`resolveSecurityState(settings, { portForwarding })` 删除
`copyModelKey` 入参、`locked.allowLocalModelKeyCopy` 与对应注释；
`allowLocalModelCredentials` 直接取 `settings.allowLocalModelCredentials`。
`panel-security.tsx` 删除锁定提示分支，文案仅保留端口转发锁定。

### 5.3 客户端

`panel-host-card.tsx` 的 `credentialFact`：未连接且无 `modelProxy` 时不显示；`modelProxy` 显示
`settings.localProxy`；否则显示 `settings.direct`。`locale.ts` 删除 `settings.remoteDefault`
的中英文键；`settings.modelSourceHelp` 明确“默认本地代理；远端直连使用远端自己的凭据”。

### 5.4 迁移

旧 profile 键被明确拒绝；用户删掉旧键后在主机卡片按主机选择。显式 `direct` 主机不再收到本地
key（下一次重装/重启以无模型环境重写 unit/nohup）；未选过来源的旧主机按新默认走 `proxy`，
本机无 key 时首次连接报错，可配置 key 或切到 `direct`。

## 6. 边界与失败

- 本机无 `DEEPSEEK_API_KEY` 且主机为 `proxy`：连接报错（用户确认的选择），不静默降级；
  `allowLocalModelCredentials: false` 时安全开关优先，连接继续、远端用自己的凭据。
- 切到 `direct` 的 `#applyModelEnvironment` 以空模型选项重启远端；若远端从未安装走现有
  `install/runtime-missing → provision` 分支。
- 旧主机记录缺少 `modelSource` 视为 `proxy`；显式 `direct`/`proxy` 不变。

## 7. 测试与发布验证

- 单测：`local.test.ts` 断言三个旧键被拒、默认配置不再含三键、`toHostView` 默认 `proxy`；
  `model-source.test.ts` 覆盖缺省/null 回退 `proxy`；`model-source-switch.test.ts` 断言
  direct 切换的重启不含 `modelBaseUrl`/`modelApiKey`/`modelRoutes`，proxy 仍含占位 token 与
  代理 URL；`security-settings.test.ts`/`security-controls.test.ts`/`security-panel.test.ts`
  去掉 `copyModelKey` 入参与 locked 字段；客户端面板测试删除 `modelDirect`/remoteDefault。
- 夹具：`test-e2e/*`、`scripts/acceptance/drivers/host.mjs` 与场景中删掉已移除的 `pluginConfig`
  键；需要远端自有凭据、不走本机代理的场景把主机显式设为 `direct`（`service.add` 或 `host/add`
  的可选 `modelSource`）。验收脚本化模型统一改为进程内 `localScriptedModel`：远端会话经本地
  代理使用本机脚本化 provider（补充 `warmup`、`partial` 与 `toolResultRequests` 事实），不再
  依赖被删除的本地 key 复制与 `remoteModelBaseUrl`。driver 新增 `hostModelSource`。
- 全量门禁：根命令依次 `pnpm install`、`pnpm build`、`pnpm typecheck`、`pnpm test`。
- 真实主机 acceptance 需要可达测试主机；当前环境不可用时不执行并在交付中明确标为未验证缺口。

实施证据（2026-12-26）：根 `pnpm install`、`pnpm build`、`pnpm typecheck`、`pnpm test` 全部通过；
`local.test.ts` 断言三个旧键被 `resolveConfig` 拒绝，`model-source.test.ts` 断言缺省回退 `proxy`，
`model-source-switch.test.ts` 覆盖 direct 重启不含 `modelBaseUrl`/`modelApiKey`/`modelRoutes`、
proxy 仍发送占位 token、以及默认 proxy 缺 key 的连接错误；`security-controls.test.ts` 覆盖关闭
本地模型凭据只停止代理并断开代理主机。真实主机 acceptance 未运行（当前环境无可达测试主机）。
