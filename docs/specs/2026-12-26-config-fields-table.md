# 规格：配置键收敛为每个包一张字段表

日期：2026-12-26
状态：设计已批准，已实施
深度：Standard（两个 `config.ts`、对应配置测试与配置文档；不改协议、不新建包、不改运行时行为）

## 1. 背景与目标

本地插件与远端 agent 各有一份配置。每个包现在用五到六处声明描述同一个键：输入接口 `Config`、
默认值表 `CONFIG_DEFAULTS`、数值范围表 `CONFIG_BOUNDS`、Cordis Loader schema、输出接口
`ResolvedConfig`、以及 `resolveConfig` 的手工映射。一个数字键要把同一行信息写六遍；非数字键
也至少出现在五处。新增或删除键没有任何编译期约束，只能靠人逐处对齐。

现状还有两处一致性缺口，已用脚本对现有源码核实：

- `packages/local-plugin/src/config.ts` 里 schema 有 30 个键，`CONFIG_DEFAULTS` 只有 25 个。
  `stateDir`、`sshConfigPath`、`remoteStateFile`、`remoteGlobalPrefix`、`mirrorProviderIds`
  的默认值仍以 `''` / `[]` 分别内联在 schema 与 `resolveConfig` 里。现有一致性测试只遍历
  `CONFIG_DEFAULTS` 与 `CONFIG_BOUNDS`，这五个键不在覆盖范围内。
- 两个枚举键 `strictHostKeyChecking` 与 `remoteStart` 在 schema 里是 `z.string()`，只有
  `resolveConfig` 拒绝非法值；实测 `Config({ strictHostKeyChecking: 'bogus' })` 通过 schema，
  `resolveConfig({ strictHostKeyChecking: 'bogus' })` 才报错。`probeTimeoutMs: NaN` 同样通过
  schema，只有 `resolveConfig` 拒绝。数值的 `.min()`/`.max()` 是唯一真正被两个入口共享的约束。

目标：每个包只保留一张字段表，每个键的类型、默认值、范围（数字或枚举取值）与可选的规范化规则
只声明一次；schema、默认值物化、`resolveConfig` 的校验与输出类型全部由这张表派生。增加或删除
一个键只需改字段表一处（以及面向使用者的文档与示例），漏掉任何环节都应成为类型错误。

## 2. 范围与非目标

范围内：

- `packages/local-plugin/src/config.ts` 与 `packages/remote-agent/src/config.ts`；
- `packages/local-plugin/test/node/local.test.ts` 与 `packages/remote-agent/test/agent.test.ts`
  的 `config` 测试块（可新增同目录下的配置字段测试文件，文件名用 kebab-case）；
- `docs/usage/configuration.md` 第 3、5 节中引用旧常量名或描述两套入口的句子；
- `docs/internals/connection.md`、`docs/internals/architecture.md` 中对 `CONFIG_DEFAULTS` 的引用；
- `docs/README.md`、`README.md`、`README.zh.md` 的规格索引条目。

非目标：

- 不改任何默认值、数值范围、枚举取值或超时语义；这些字面量从基线提交 `6df7ef8` 原样搬入字段表；
- 不把本地与远端的默认值合并到一张表或一个共享模块，不新建 workspace 包，不向
  `@dsh-waypoint/protocol` 添加配置辅助函数；
- 不改终端几何钳制（`cols` 1–240、`rows` 1–80，位于 `packages/remote-agent/src/terminal.ts`）；
- 不改远端 `defaultSnapshotEvents ≤ maxSnapshotEvents` 的相对关系，只保留它的显式实现位置；
- 不改模型来源（`packages/local-plugin/src/hosts/types.ts` 的 `DEFAULT_MODEL_SOURCE`）、
  安全能力偏好 `security.*`、Agent 工具偏好 `agentTools.*`；它们本来就不是 profile 配置键；
- 不新增配置键，不恢复任何已删除的键，不改 `cordis.patch.yml` 与 `examples/*.patch.yml` 的
  键名、顺序或默认值（键顺序必须与字段表一致，以便这些文件继续按 schema 顺序排列）。

## 3. 用户与场景

1. 维护者调整某个超时的默认值或范围：只改字段表对应条目的一行，schema 与直接调用
   `resolveConfig` 的测试/夹具同时得到新值。
2. 维护者新增一个配置键：在字段表里写一个条目，TypeScript 迫使 schema、解析结果类型与测试
   覆盖面一起包含该键；忘记给数值范围或默认值无法通过类型检查。
3. 运维写错配置：越界数字、非有限数字、非数字、非法枚举值在加载路径（schema）与
   `resolveConfig` 两处都得到带键名的拒绝；`docs/usage/configuration.md` 第 5 节只描述一套规则。
4. 运维阅读源码或文档找“这个默认值从哪来”：每个包只有一张 `CONFIG_FIELDS` 表作为权威。

## 4. 需求与验收

**R1 每包一张字段表。** 每个包的 `src/config.ts` 导出 `CONFIG_FIELDS`，键集合与顺序等于当前
schema 的键顺序。每个条目由对应类型的构造器创建，携带该字段的 schema、默认值、该类型必需的约束
（数字的 `min`/`max`，枚举的允许值列表）以及可选的逐字段规范化函数。schema 与 `resolveConfig`
不包含逐键手写的默认值、范围或校验分支。

**R2 值与行为逐项保持。** 所有默认值、范围上下限、枚举允许值、已删除键的报错文本、路径展开
规则与输出类型与改动前逐项相同；唯一收紧的是第 4 节 R5 的枚举 schema 校验与 R6 的非法字段类型
报错，二者都只影响此前无效的输入。原有显式断言（如 `resolveConfig({}).reconnect === true`、
`reconnectWindowMs === 120_000`）保留且不改期望值。

**R3 一致覆盖全部键。** 测试遍历 `CONFIG_FIELDS`，断言 schema 默认输出、`resolveConfig({})`
与字段表的键集合完全一致（本地 30 个、远端 10 个），并逐键断言默认值：schema 输出等于条目的
`defaultValue`；`resolveConfig({})` 输出等于该默认值经规范化与跨键规则后的结果（例如
`stateDir` 是 `$DSH_HOME/waypoint`、`sshConfigPath` 是 `null`、`remoteStateFile` 是按
`remoteDshHome` 拼出的发现路径）。此前未入表的五个本地默认值（`stateDir`、`sshConfigPath`、
`remoteStateFile`、`remoteGlobalPrefix`、`mirrorProviderIds`）必须在表内声明并被这条测试覆盖。

**R4 数值范围单一来源。** 每个数值键：schema 与 `resolveConfig` 都接受 `min`、`max` 与区间内
值；schema 拒绝 `min - 1`、`max + 1` 与非数字；`resolveConfig` 拒绝 `min - 1`、`max + 1`、
`NaN`、`±Infinity`、非数字，错误消息保持 `invalid <key>: <value> (expected a number between
<min> and <max>)`。`undefined` 与 `null` 回退到该键默认值，与改动前一致。

**R5 枚举在两个入口一致。** `strictHostKeyChecking` 只接受 `yes` / `no` / `accept-new`，
`remoteStart` 只接受 `systemd` / `nohup` / `none`。schema 用 `z.union(values)` 声明允许值并拒绝
其他字符串（含此前的 `ask`）；`resolveConfig` 保持 `invalid <key>: <json>` 错误格式并同样拒绝。

**R6 字段类型校验统一。** 字符串、布尔、字符串数组字段由字段表声明的类型在 `resolveConfig` 与
schema 两处校验；`resolveConfig` 收到错误类型时抛带键名的 `invalid <key>` 错误，而不是让规范化
函数抛出裸 `TypeError`。此前被 schema 接受并进入 `resolveConfig` 的有效类型输入输出不变。

**R7 跨键规则与规范化保持显式。** 通用字段表只处理单键规则；以下逻辑在 `resolveConfig` 中
保留为显式步骤，且位置与行为不变：

- 本地 `stateDir`：默认 `''`，经 `resolveLocalPath(value, resolveDshHome(env))` 得到
  `$DSH_HOME/waypoint` 或展开后的路径；
- 本地 `sshBinary`：去首尾空白，空串回退到默认值 `ssh`；
- 本地 `sshConfigPath`：去空白，空串输出 `null`，否则经 `resolveHomePath(value, env)`；
- 本地 `remoteStateFile`：去空白；为空时在通用物化之后用已解析的 `remoteDshHome` 计算
  `<remoteDshHome>/waypoint-agent/agent.json`（`joinRemotePath`），非空时保留去空白后的值；
- 本地 `remoteGlobalPrefix`：经 `parseGlobalPrefix` 规范化，抛 `UsageError` 时保持
  `remoteGlobalPrefix ...` 包装错误；
- 本地 `mirrorProviderIds`：默认 `[]`，输出为新数组（不共享默认值或输入数组引用）；
- 远端 `stateFile`：经 `resolveUserPath(value, resolveDshHome(env))`；
- 远端 `token`：去首尾空白；远端 `gitCommand`：去空白，空串回退到 `git`；
- 远端 `defaultSnapshotEvents`：先按普通数值键校验，再与已解析的 `maxSnapshotEvents` 取较小值；
- 终端几何钳制不在配置层，保持原样。

表驱动的通用步骤顺序固定为：已删除键预检 → 取 `config[key] ?? 默认值` → 按类型与约束校验 →
逐字段规范化（去空白、路径展开、枚举/前缀解析）→ 两条跨键后处理（本地 `remoteStateFile`、远端
`defaultSnapshotEvents`）。`null` 与 `undefined` 一样回退默认值，与改动前一致。

**R8 已删除键报错不变。** `mirrorSessions`、`remoteDshVersion`、`credentialProxy`、
`copyModelKey`、`remoteModelBaseUrl` 以 `Object.hasOwn` 检测并抛出与改动前相同的“was removed”
消息；检测发生在物化之前，传入 `undefined` 也照常报错。

**R9 对外符号。** `Config`（schema 值与输入类型）、`ResolvedConfig`、`resolveConfig`、
`resolveDshHome`、`resolveLocalPath`、`resolveHomePath`、`joinRemotePath`、`RemoteStartMode`
（本地）与 `resolveUserPath`、`stateDirectory`（远端）的导出名与签名保持可用。
`CONFIG_DEFAULTS` 与 `CONFIG_BOUNDS` 由 `CONFIG_FIELDS` 取代并删除；仓库内现行代码、测试与文档
只有上述位置引用它们，需一并更新（历史规格文件不改）。`src/index.ts` 的公开导出不变。

**R10 门禁不退化。** `packages/remote-agent/src/config.ts` 不得新增 `as never` 或
`as unknown as`（`scripts/check/check-type-assertions.mjs` 会检查）；若通用收集函数需要一次
普通 `as` 收窄，它只允许出现在通用辅助函数内部并附一句说明。文档链接与符号门禁通过。

验收方式：

- A1（键覆盖）：在两包的 `config` 测试块中运行字段表、schema、`resolveConfig` 三者键集合与
  默认值的断言，全部通过。
- A2（数值与枚举）：按 R4、R5 的取值集合逐键循环断言 schema 与 `resolveConfig` 两处的接受与
  拒绝，全部通过。
- A3（规范化与例外）：R7 列出的每个字段都有对应断言；原有 `local.test.ts` 与
  `agent.test.ts` 的场景保持通过；`packages/remote-agent/test/terminal.test.ts` 与
  `snapshot-session.test.ts` 不修改且通过。
- A4（类型）：增加一个字段到字段表后不补 schema 或解析代码能通过编译；删掉字段表一个条目后
  访问 `ResolvedConfig` 或 `Config` 对应键会编译失败（开发时验证，不提交临时文件）。
- A5（门禁）：按 `AGENTS.md` 顺序运行 `pnpm install`、`pnpm build`、`pnpm typecheck`、
  `pnpm test` 全部通过；`pnpm typecheck` 的 `pretypecheck` 已包含文档链接、文档符号与类型断言
  检查。

## 5. 设计

### 5.1 所有权与边界

两个包各自拥有一张 `CONFIG_FIELDS` 与一组很小的字段构造辅助函数（约 50–60 行），不共享字段
定义。本地默认值与远端默认值本来就是两个进程的所有权，合并它们只会制造第二个“统一配置中心”；
把通用辅助函数放进 `@dsh-waypoint/protocol` 会把线协议包变成配置框架，并为远端 agent 的独立
打包增加无关依赖。重复的只是与具体键无关的构造代码，任何默认值、范围、键名都不跨包重复。

### 5.2 字段描述

每个条目是一个 `Field<TInput, TOutput>`：

- `schema`：该字段的 schemastery schema（含类型、`.min()`/`.max()` 或 union 与 `.default()`）；
- `defaultValue`：同一默认值的类型化副本，供 `resolveConfig` 物化与测试读取；
- `resolve(key, value, context)`：校验并规范化一个已物化输入，返回该字段的解析后类型；错误用
  传入的 `key` 组成带键名消息。

`context` 只携带 `env: NodeJS.ProcessEnv`（用于路径展开）。字段构造器按 kind 划分：字符串、
布尔、数字、枚举、字符串数组；需要不同输出类型的字段（如 `sshConfigPath: string | null`）使用
带输出类型参数的构造器，而不是在类型上做断言。示意：

```ts
const FIELDS = {
  sshBinary: stringField('ssh', { trim: true, fallbackOnEmpty: true }),
  probeTimeoutMs: numberField(10_000, 1_000, 120_000),
  strictHostKeyChecking: enumField(['yes', 'no', 'accept-new'] as const, 'accept-new'),
  stateDir: stringField('', (value, context) => resolveLocalPath(value, resolveDshHome(context.env))),
  sshConfigPath: stringField<string | null>('', (value, context) =>
    value.trim() === '' ? null : resolveHomePath(value.trim(), context.env)),
  mirrorProviderIds: stringsField([]),
  // ...
}
```

构造器生成 schema 的规则与当前 schema 完全一致：数字 `z.number().min(min).max(max).default(v)`；
布尔 `z.boolean().default(v)`；字符串 `z.string().default(v)`；枚举 `z.union(values).default(v)`；
字符串数组 `z.array(z.string()).default([...v])`（schemastery 每次物化给出新数组，已用脚本验证）。
条目顺序即 schema 顺序。

### 5.3 类型派生

- 输入类型 `Config` 由字段表派生为所有键可选、每个键取 `TInput` 的只读对象；输出类型
  `ResolvedConfig` 由字段表派生为所有键必需、每个键取 `TOutput` 的只读对象。键级 JSDoc 移到
  字段表条目的注释里；语义说明仍在 `docs/usage/configuration.md`。
- `Config` schema 由通用 `buildSchema(CONFIG_FIELDS)` 生成，返回类型标注为 `z<Config>`，
  调用方用法与现在一致。由于 schemastery 的 `z.object` 输出对象可能在类型上保留可选性，测试里
  读取 schema 输出仍沿用现有的显式 `Record<string, unknown>` 视图；这不影响运行时默认值物化。
- 测试读取 `CONFIG_FIELDS` 的 `defaultValue` 与数字/枚举约束，不再读 `CONFIG_DEFAULTS` /
  `CONFIG_BOUNDS`。

类型可行性已用一个独立 TypeScript 原型验证（`tsc --strict --noEmit`，包含数字、字符串、
带输出类型的字符串、布尔、`as const` 枚举元组与 `resolveConfig` 返回类型）：除试验脚本里
故意写错的非法枚举字面量外没有类型错误；动态构造的 `z.object` 可赋给 `z<Config>`；
`resolveConfig` 返回映射类型的全部字段为必需。该原型只验证形状，不是生产代码。

### 5.4 解析流程

`resolveConfig(config, env)`：

1. 按现有顺序检查已删除键；
2. 遍历 `CONFIG_FIELDS`：`const input = config[key] ?? field.defaultValue`，调用
   `field.resolve(key, input, { env })` 得到已校验、已规范化的值，放进结果对象；
3. 本地执行 `remoteStateFile` 后处理（空串时用结果的 `remoteDshHome` 拼默认发现路径）；
4. 远端执行 `defaultSnapshotEvents` 后处理（与结果的 `maxSnapshotEvents` 取较小值）。

通用遍历返回的对象在辅助函数内部用一次普通 `as` 标成映射类型；这是 TypeScript 无法证明“遍历
覆盖了所有键”的唯一断点。除此之外字段表、schema 与返回类型之间没有手写映射。远端文件不得出现
`as unknown as` 或 `as never`。

### 5.5 风险与已排除项

- **风险：schema 与解析器对同一字段规则不一致。** 当前靠两个入口手写、测试漏五个键。新结构下
  两者都读同一条目的 `schema` / `resolve`，且默认值与约束只在条目里出现一次；A1/A2 覆盖全部
  键。可能性低，代价是配置校验漂移，由测试矩阵拦截。
- **风险：动态构造 schema 丢失 schemastery 的默认/错误路径行为。** 已用运行时脚本对 3.20.0
  验证：动态 `z.object` 的默认值、`$.key` 错误路径、union 拒绝非法枚举、数组默认值每次为新数组
  均成立。实现后 A1–A3 在包内测试中再次验证。
- **风险：搬移字面量时误改某个数字或规范化细节。** 所有值从同一提交逐字搬移，原有显式断言保留；
  规范化与跨键规则按 R7 逐项列出并各有断言。可能性中，代价是行为漂移，由测试和逐键 diff 审查
  拦截。
- **风险：远程包触发类型断言门禁。** `check-type-assertions.mjs` 只禁止 `as never` 与
  `as unknown as`，原型与设计只使用一次普通 `as`；门禁在 `pnpm typecheck` 的 `pretypecheck`
  运行。可能性低。
- **已排除：终端几何与快照大小钳制。** 它们在 `terminal.ts` 与快照服务中，不经过配置表；本次
  不改这些文件，原有测试继续证明。
- **已排除：模型来源与偏好键。** `DEFAULT_MODEL_SOURCE` 在 `hosts/types.ts`，`security.*` 与
  `agentTools.*` 在 `preferences.json`；不进入 `CONFIG_FIELDS`，文档第 5 节只保留一句指向。

## 6. 边界与失败

- 缺少值：`undefined` 与 `null` 都回退该键默认值并继续走规范化，与当前行为一致。
- 非法输入：数字的越界、非有限、非数字错误保持带键名的既有格式；枚举非法值在 schema 处报
  schemastery 的 `$.<key>` 错误、在 `resolveConfig` 处报 `invalid <key>: <json>`；其他类型在
  `resolveConfig` 处报带键名的 `invalid <key>`。未知键保持当前行为（schema 不声明、解析结果
  不含）。
- schema 对 `NaN` 仍较宽松（schemastery 行为），`resolveConfig` 仍拒绝；这一既有差别只保留在
  字段表数字构造器的注释与配置文档里，不引入新的 schema 级 NaN 检查。
- `parseGlobalPrefix` 抛出的 `UsageError` 仍包装成 `remoteGlobalPrefix ...` 消息，其他错误
  原样抛出。
- 数组默认值不共享引用：`mirrorProviderIds` 每次解析得到新数组，默认值也不会被调用方修改后
  污染下一次解析。

## 7. 质量属性

- 启动成本：字段表与 schema 在模块加载时构建一次，键数量为 30 与 10，开销可忽略。
- 兼容性：配置键名、默认值、范围、错误文本与公开导出不变；改动的内部导出只被本仓库测试与
  文档引用（已用全仓 grep 核实）。
- 可维护性：每个键的声明点从五到六处降为一处；新增字段的改动集中在一张表。
- 安全：不涉及新输入面、凭据或网络；枚举/数值拒绝规则保持不变或收紧。

## 8. 依赖与假设

- 依赖 `@deepseek-ai/schemastery` 3.20.0 的 `z.object`、`z.union`、`z.number().min().max()`、
  `z.array()` 与 `.default()` 现有语义；已通过临时脚本验证。
- 假设 `CONFIG_DEFAULTS` 与 `CONFIG_BOUNDS` 不是已发布包对外 API：全仓引用只有两个
  `config.ts`、两份配置测试与配置/内部文档；实现时先跑 grep 确认再删除。
- 实现放在独立 worktree（改动跨 `local-plugin`、`remote-agent`、文档；基线 `6df7ef8`），
  完成后按仓库流程验证与提交；不在主检出直接改生产代码。
- 不需要真实主机验收：本次不改变任何可观察的产品行为或线上协议，配置校验可由包内 schema 与
  `resolveConfig` 单元测试直接证明。

## 9. 方案决策

选定：**每包一张字段表，schema 与解析均由表派生**（用户在 2026-12-26 选择方案 1）。

- 拒绝“最小清理”：只需补五个默认值与 helper，改动小，但每个键仍出现四到五处，新增键的遗漏
  只能靠测试发现。
- 拒绝“只改文档”：代码里的重复与两套入口仍在，文档只能继续解释例外。
- 拒绝“新建共享配置包 / 放进 protocol”：只省约 50 行通用构造代码，却引入新的打包依赖与
  线协议之外的导出面。
- 拒绝“解析器直接读 schema 的 `meta`”：依赖 schemastery 内部元数据与错误文案，字段的解析后
  类型仍需手写，不能消除映射。

## 10. 测试与发布验证

测试改动：

- `packages/local-plugin/test/node/local.test.ts` 的 `config` 块改为遍历 `CONFIG_FIELDS`：
  A1 键集合与默认值、A2 数值与枚举两入口矩阵、R7 的本地规范化与跨键断言、R8 已删除键断言、
  schema 拒绝非法枚举与越界数字；保留现有显式断言。
- `packages/remote-agent/test/agent.test.ts` 的 `config` 块做同样改写，覆盖远端 `stateFile`、
  `token`、`gitCommand` 规范化与 `defaultSnapshotEvents` 夹取。
- 不修改 `packages/remote-agent/test/terminal.test.ts`、`snapshot-session.test.ts`、
  `user-questions.test.ts`；它们继续证明未改动的行为（终端钳制、快照边界、无限等待默认值）。

验证命令（实现完成后按顺序执行）：

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

`pnpm typecheck` 的 `pretypecheck` 会运行文档链接、文档符号、类型断言工作区库检查等门禁；
`pnpm test` 包含两个包与 `scripts/` 的测试。目标包可先单独运行
`pnpm --filter dsh-waypoint test` 与 `pnpm --filter dsh-waypoint-agent test` 快速迭代。

回滚：纯源码与文档重构，无数据迁移或状态格式变化；回退提交即可恢复旧表结构。

## 11. 实施结果与未验证项

- 已实施：两个 `config.ts` 各收敛为 `CONFIG_FIELDS` 表、按 kind 的构造器与
  `materialize`/`buildSchema`；`CONFIG_DEFAULTS` 与 `CONFIG_BOUNDS` 已删除，文档引用已更新。
  本地测试覆盖 30 个键、远端覆盖 10 个键，包括此前未入表的五个默认值、两条跨键规则、
  数字与枚举的两入口矩阵，以及错误类型与已删除键。
- 已执行 `pnpm install`、`pnpm build`、`pnpm typecheck`、`pnpm test`，全部通过：
  `scripts/` 488 项（跳过 3）、`protocol` 150 项、`installer` 136 项（跳过 11）、
  `remote-agent` 443 项（跳过 7）、`local-plugin` 1552 项，均 `fail 0`；`pretypecheck`
  包含的文档链接、文档符号、类型断言与限值重复检查均通过。
- 无真实主机验收：本次不改变可观察的产品行为或线上协议，行为等价由包内 schema 与
  `resolveConfig` 单元测试直接证明。
- 规格范围内无剩余未验证项。实施过程中未发现真实 profile 的合法配置被枚举收紧拒绝。
