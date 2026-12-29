# 镜像会话 fork 的真主机覆盖

状态：已批准，已实施（super-spec，Standard）。

## 1. 背景与目标

fork 是归档、重命名、fork 三者中唯一需要无页面真主机 e2e 的一层：它跨的是本地投影编号与
远端日志编号两个空间，真实切点和子会话都必须由远端 DSH 完成。现有断言却各有缺口：

- `scripts/acceptance/scenarios/session-fork.scenario.json` 在 `ui.press` 后仅用
  `session.awaitNew`、`session.list` 与 `session.snapshot` 观测**远端**目录和日志；
  没有任何步骤断言侧边栏真的出现那条新会话行。`ui.screenshot` 只是留档，不是断言。
- `packages/local-plugin/test/node/remote-refusals.test.ts` 覆盖两种拒绝码的翻译与
  `isDSHRemoteError` 标记，但 `session/migration-required` 由测试替身直接抛出；
  真实主机上从旧格式源会话到该码的路径没有证明。`session/fork-unavailable` 已有真机
  管线断言（包括服务层与原始线路）。

目标：把这两项证据补到能证明它们事实的最高层，不改变产品行为，也不把低层通过当成
高层已验证。

## 2. 范围与非目标

本次包含：

- 补强 `session-fork` 验收场景，使它断言用户按键后侧边栏出现对应的新 fork 行，
  并保持远端只新增一个子会话的既有断言。
- 扩展 `packages/local-plugin/test-e2e/session-fork.e2e.ts`，在真实主机的一次性
  DSH home 中构造旧格式（V3）源会话，证明 `sessionController.fork(...,
  { allowMigration: false })` 经远端 agent 的 HTTP 路由到达
  `RemoteHostsService.forkSession` 后仍为 `session/migration-required`。
- 更新覆盖归属文档（`docs/internals/sessions.md` §8、`docs/contributing/acceptance.md`、
  必要时 `docs/contributing/open-items.md`），明确每条事实由哪一层证明；更新
  `scripts/acceptance/scenarios.lock.json`。

本次不包含：

- 不修改 `forwardFork`、协议错误码、远端路由或 DSH 本身的迁移语义。
- 不要求 `session/migration-required` 也进入 UI 验收。旧格式源会话被镜像读取时，
  持久化层可能先完成格式迁移，导致侧栏按下 fork 时拒绝不再发生；该路径是否保持
  未迁移不属于插件行为，不能靠场景硬造。
- 不新增“让侧栏真正显示旧格式拒绝提示”的产品功能。
- 不扩展归档或重命名的 e2e；它们仍是服务层加真浏览器验收的直接写入路径。

## 3. 用户与场景

1. 用户在已展开的镜像工作区中选中一个已完成轮次的镜像会话，按 `Ctrl+Shift+F`
   （web 绑定）触发 fork。预期：远端恰好新增一个子会话，本地侧边栏新增并显示对应
   子会话行。
2. 真实主机上存在一条旧格式、尚未迁移且未运行的源会话；调用方以
   `allowMigration: false` 请求 fork。预期：不产生子会话，`session/migration-required`
   原样穿过远端 agent 和插件服务层，供浏览器分支处理。

## 4. 需求与验收

### R1 侧栏显示 fork 子会话行

Given 已验证同一构建、已跑完一轮并打开着的镜像会话；When 从侧边栏按
`Ctrl+Shift+F`；Then 远端会话列表在本场景基线之外恰好新增 1 个会话；侧边栏
显示一条与这个远端子会话对应的新 `session:` 行。

验收方式（真实主机 + 真浏览器，`session-fork` 场景）：

- 按键前记录远端会话 id 与当前已渲染的侧栏会话行集合。
- 按键后，远端基线差分仍必须恰好为 1（保留既有 `session.list` 的 `newCount: 1`）。
- 侧栏：当前渲染的 `[data-row-key^="session:"]` 中必须出现不在按键前集合里的新行；
  该行的 `data-row-key` 是 `session:<local id>`，并能在页面中可见。
- 证实这条新行对应用户状态变化，而非一个远端才有的幽灵：读取该行的本地 id，
  通过 `host/session/mirror` 查询，其 `remoteSessionId` 必须等于远端基线差分的那个
  子会话 id；新行出现等待使用场景超时（建议 90s），断言失败时必须报告侧栏读数。
- 不要求对话窗格自动切换到子会话：DSH 原生快捷键只创建并插入列表行。

### R2 `migration-required` 在真实主机管线中保持原码

Given 主机上一次性 DSH home 中有一条旧格式（V3）且未迁移、未运行（不在
`ctx.sessions` 中）的源会话；When 通过 `RemoteHostsService.forkSession(hostId,
sessionId, { allowMigration: false })` 发起请求，并再经原始 `RemoteAgentClient`
线路重复一次；Then 两次都拒绝，码都是 `session/migration-required`，且不产生子会话。

验收方式（无页面真主机 e2e，`packages/local-plugin/test-e2e/session-fork.e2e.ts`）：

- 前置：在场景创建的 `/tmp` 远端 home 中生成一条合法的 V3 会话记录；不要修改
  任何生产 `~/.dsh`。优先使用现有 DSH session-format 工具/编解码器生成物理记录，
  不手写不可校验的 JSON。源会话包含至少一个已完成轮次，使拒绝只能来自迁移门而
  不是“没有完成轮次”。
- 前置断言：通过真实远端只读路径确认该会话处于未迁移存储状态（`stat` 的
  `formatStatus === 'migration-required'`），且不在活动会话集合中。
- 调用 `RemoteHostsService.forkSession` + `allowMigration: false`；断言服务层
  抛出的 `details.remoteCode === 'session/migration-required'`。
- 再调用 `RemoteAgentClient.forkSession` + `allowMigration: false`；断言原始线路
  的 `code === 'session/migration-required'`。
- 断言该源工作区/会话列表的子会话数量没有增加，拒绝没有创建子会话。
- 保持既有默认边界、显式 `atSeq` 与 `session/fork-unavailable` 断言不变。
- 若当前 DSH 在创建/读取该旧格式会话的过程中必然先迁移，导致无法在真实主机保持
  未迁移状态，则本项不能靠假造成功；应在测试以明确诊断失败并在实现计划中返回
  设计澄清，而不是改成桩断言或删掉验收目标。

## 5. 设计

### 5.1 验收场景：从“远端有新会话”补到“用户看见新行”

保留现有 `session-fork` 的远端准备和 `session.list` / `session.snapshot` 断言；在
按键前后增加两侧栏观测，且不改变动作路径（仍由真实 `Control+Shift+F` 产生 fork）。

实现预算：

- 优先复用现有 `scripts/acceptance/verbs/` 动词语义，而不是写页面私有选择器。现有
  `ui.selected` 只能记录当前选中的行，原生 fork 不选中子会话，因此不能直接取子行
  id；需要一个**读取当前渲染的会话行集合**的观测（现有 `ui.count` 只给数量、
  `ui.attr` 只读一个目标），在 verbs 中以 `data-row-key^="session:"` 枚举
  `session:<local id>`，返回数组与新增差分。它只读 DOM，不执行 fork。
- 经插件已有 `host/session/mirror`（`mirrorFor(localSessionId)`）确认新行本地 id
  映射到远端新增 id；可用现有 `mirror.lookup` 语义或为新增行 id 增加参数化的
  读取步骤，不把映射添加到 `host/sessions` 返回形状。
- 场景按 `session.list` 记录按键前远端 ids → 按快捷键 → 等待远端新增 →
  读取侧栏新增行 → 断言新增 1 行且映射到同一个远端 id → 截图留档。
- 说明：HTML 隐藏或虚拟列表不可见不算“显示”；等待使用可见状态，失败证据需包含
  已渲染行的 `data-row-key` 列表与超时时间。

### 5.2 真机 e2e：把旧格式前置变成可复现 fixture

`packages/local-plugin/test-e2e/session-fork.e2e.ts` 已管理一次性 `/tmp/waypoint-e2e`
远端 home、部署当前构建 agent 并提供 `RemoteHostsService` 与 `RemoteAgentClient`；
在其既有“完成一轮源会话”流程之后、清理之前加入 V3 源会话夹具与拒绝断言。夹具生成
必须在一次性 home 的会话存储目录中发布，注册到该 home 的 workspace 会话目录，使
远端 agent 的 `listSessions` 和 `stat` 能看到它；不能写生产 profile，也不能借用
会先恢复/迁移源会话的写路径。

若可以通过已有的真实 DSH 命令或包在远端一次性 home 内生成 V3 记录，则优先用那条
路径并保留其失败输出；不允许在测试里把 `sessionController.fork` 换成桩，也不允许
用 `RemoteHostsService` 的替身。若旧格式记录只能在本地编码后投放到远端 home，
它仍必须由真实 `dsh web` 进程读取并作出拒绝，且生成后须先经远端 `stat` 证明仍是
`migration-required`。

evidence 分级与风险：

- R2 的真实主机可达性是本次最大风险：DSH 可能在冷会话读取时迁移旧格式存储。已查
  到持久化合同把 `formatStatus` 暴露为 `current` 或 `migration-required`，且
  `sessionController.fork` 只在源会话未运行且 `allowMigration === false` 时返回
  该码；但“镜像 seeding 是否在此前把源会话迁移成 current”**未证明**。所以 R2 的
  前置检查必须是断言，而不是假设；不能证明时按 §4 R2 的失败路径返回澄清。
- 镜像启动时会对已有远端会话执行 snapshot seeding；若夹具在场景启动前发布，可能先
  被镜像读取并发起迁移。实现计划需把夹具发布安排在不会先触发该读取的时点（例如
  首次同步之后、fork 拒绝之前），由 §4 的前置断言判定是否成立。

## 6. 边界与失败

- `session-fork` 场景继续声明 `requires.fault: true`，因为一次性远端 home 的启动
  是既有前提；不新增故障注入。
- 侧栏没有新增行、行不可见、或 `mirrorFor` 映射到别的远端 id，都是产品/验收失败，
  不能用“远端已有新会话”掩盖。
- 拒绝路径的失败分为三类并分别保留证据：源会话不是 `migration-required`（夹具/
  环境失败）、源会话仍被迁移后成功 fork（前提被破坏）、拒绝码被线路/服务层改写
  （产品失败）。三类不得合并成布尔“fork 被拒绝”。
- e2e 仍不得在失败后遗留 `/tmp` 远端 home；沿用现有 finally 清理。

## 7. 质量属性

- 隐私：夹具与日志只落在一次性 `/tmp` home；不读取或复制任何生产 `~/.dsh`。
- 兼容性：断言必须是现有 DSH 0.4.0-rc.1 契约可解释的行为；若需要内部格式工具，
  它只用于测试夹具，不引入生产依赖或改变支持范围。
- 确定性：侧栏观测以渲染的 `data-row-key` 与会话映射为准，不依赖会话标题、位置
  或 locale。

## 8. 依赖与假设

- 现有真实主机验收环境、`autoProvision` 与同构建认证可运行。
- 旧格式源会话可以合法地存在于一次性远端 DSH home 中并保持 `migration-required`
  直至调用；**未证明，列为 R2 前置验证项**。
- 远端 `sessionController.fork` 对 `allowMigration: false` 的拒绝语义与
  `RemoteAgentService.forkForwardedSession` 的错误保留逻辑如当前代码所述。

## 9. 方案决策

选定方案：在原有验收场景上补侧栏可见行断言；在原有 e2e 脚本上增加仅用于真主机的
V3 源会话拒绝断言；不改产品代码。

被拒绝方案：

- 只用单测或替身再验证 `migration-required`：无法证明真实持久化层、远端路由与
  `dsh web` 进程组合下仍发出该码，且正是现有缺口。
- 直接把 `migration-required` 加进 UI 场景要求出现提示：镜像读取旧格式源会话时
  可能先迁移，不能在场景内可靠保持前端可见的未迁移状态；这会把测试前提变成不可控的
  竞态，也超出“补真机覆盖”范围。
- 在 `host/sessions` 返回里加入本地 id 映射：扩大了产品接口，只为一处验收服务；
  应通过已有的 mirror 查询与渲染行 `data-row-key` 建立关联。

## 10. 测试与发布验证

实现完成后按仓库顺序运行 `pnpm install`、`pnpm build`、`pnpm typecheck`、`pnpm test`；
这些是回归门槛，不代替下面的真实产物证据。

- R1：更新后的 `session-fork` 场景在真实主机运行，退出码为 0，并且产物包含
  `newCount: 1` 与侧栏新增行/映射断言均为 pass；用 `--json` 或运行目录中的
  `verdict.json` 保存证据。场景清单更新后用
  `node scripts/acceptance/scenarios.lock.mjs --update` 更新锁。
- R2：真实主机运行
  `SESSION_FORK_E2E_MODEL=1 pnpm test:e2e:fork -- <ssh-target>`（使用本机可用且已授权
  的测试主机；测试脚本会在一次性 `/tmp` home 中部署当前构建 agent），输出中必须
  同时出现服务层和原始线路的 `session/migration-required` PASS，以及未新增子会话的
  断言；保存终端输出。
- 若 R2 旧格式夹具无法在真实主机保持 `migration-required`，记为未验证项与证据缺口，
  按 §4 R2 返回设计澄清，不声称已覆盖。
- 既有的 `session/fork-unavailable` 真机断言与默认边界、显式 `atSeq` 断言仍须通过。
