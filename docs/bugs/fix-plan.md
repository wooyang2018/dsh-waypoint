# 缺陷修复计划（01–09 施工单 + 10–11 补充修复）

这份文件把 `01`–`09` 的任务书、本轮代码审计的结论、以及三处必须先行拍板的设计决定合成一份
可执行的施工单。**任务书（brief）仍是行为规范；与本文件冲突时以本文件为准**（第六节逐条列出
勘误）。行号会漂，以符号为准。

- 审计结论：9 份 brief 共 20 条缺陷主张，**没有一条是假 bug**；其中 6 条描述的症状或严重度不准，
  5 条修复方案不完整或明确错误。另外发现 2 条 brief 未覆盖的缺陷（10、11），按 D2 的要求
  **在本轮一并修完**，不留"已知限制"。
- 不升版本、不改 `lib/`、不提交（除另有明确要求）。

## 缺陷索引

| 编号 | 缺陷 | 严重度 | 主要文件 |
|---|---|---|---|
| 01-1 | 回显早到被当成取消 | 高 | `mirror/service.ts` |
| 01-2 | 归档拦不住正在物化的第一条提示词 | 高 | `mirror/service.ts` |
| 01-3 | 物化空窗里的队列删除打在空收件箱上 | 低 | `mirror/service.ts`、`remote/session-queue.ts` |
| 01-4 | 种子期压缩检查点用了含噪声的序号表 | 低 | `mirror/service.ts` |
| 02-1 | 缓存命中返回了整包对象 | 高 | `remote/catalog.ts` |
| 02-2 | 草稿在附件校验失败之前被物化 | 中 | `remote/catalog.ts` |
| 02-3 | 过期暂存用错了文案键 | 低（潜伏） | `remote/catalog.ts`、`client/locale.ts`、`messages.ts` |
| 03-1 | 非镜像的 `remoteExportCreate` 无限递归 | 高 | `remote/namespaces.ts` |
| 03-2 | 会话反馈的业务失败形状不合法 | 中 | `remote/namespaces.ts` |
| 04-1 | 最近一次会话盖过了更长的根 | 高 | `mirror/service.ts` |
| 04-2 | 只被 ungrouped 包住的路径被当成多主机冲突 | 高 | `mirror/service.ts` + 三个适配器 |
| 05 | 终端名册跨主机剪枝 | 高 | `remote/terminal.ts` |
| 06-1 | 远端目录失败时留下本机模型 | 中 | `client/model-catalog-merge.ts` |
| 06-2 | 后返回的旧目录盖掉新目录 | 中 | `client/model-catalog-merge.ts` |
| 07-1 | 工作区列表失败一律写成未连接 | 中 | `client/RemoteDevelopmentPanel.tsx` |
| 07-2 | 未连接的主机一直显示正在读取 | 低-中 | 同上 |
| 07-3 | 空闲的端口转发被画成错误 | 低 | 同上、`client/panel.css` |
| 08a | SSE 上没有过期的 `expired` 帧 | 中 | `remote-agent/src/http.ts` |
| 09 | 文档纠错（12 项 + 3 处遗漏） | — | 各文档 |
| **10** | **过期帧跨重连丢失（卡片永久卡住）** | 高 | `remote-agent/src/service.ts`、`http.ts`、`mirror/service.ts` |
| **11** | **超时记录泄漏 + 误报 `ASK_CANCELLED`** | 中 | `remote-agent/src/service.ts` |

---

## 一、完成标准

1. 01–08 每条缺陷都有：根因（符号 + 证据）、改动、新增测试、验收断言。
2. **10 与 11 都有实现和单测**，08 的 brief 里不再保留"已知限制"字样。
3. 09 的 12 项纠错全部落到具体句子，并补 3 处审计遗漏；机制文档补"过期帧会重放"。
4. `pnpm build && pnpm typecheck && pnpm test` 全绿，第八节的回归底线不破。
5. 不升版本、不改 `lib/`、不提交。

---

## 二、已定决策

### D1 — 04-2 的归属语义：分层保留 + 会话兜底

不要选"解析不到就静默回退本地"。顺序固定为：

1. 第 1、2 层（真实工作区：精确根优先 → 最长根唯一）有唯一答案 → 就是它（修 04-1）。
2. 有多个 claimant → 会话**只能在这个 claimant 集合里**选，否则 `undefined`。
3. 第 1、2 层无结论，且会话自己的主机**覆盖**该路径（**含 ungrouped**）→ 该主机。
4. 否则 `undefined`；`subprocess` 在**真平局**时仍然拒绝，只把文案改准。

理由：`remoteFileContext` 本来就不排除 ungrouped，"anchor 能路由、一旦 cwd 变成远端绝对路径就炸"
本身就是 bug；第 3 层的主机来自会话记录（输入），不是从路径推断，因此不破坏"ungrouped 不参与
路径归属"这条规则。若选"回退本地"，`subprocess` 就是拿远端 POSIX 路径去本地 spawn，正是
`docs/mirror-host-resolution.md` §2 用一整节讲的静默 `spawn ENOENT`。

### D2 — 08 拆成两步，两步都在本轮

- **08a 稳态帧**：`http.ts` 订阅 `onQuestionExpired` 并写 `expired` 帧。
- **10 重连墓碑**：过期时留一条有界墓碑，流打开时重放。

不在镜像端"对账"的原因：`streamQuestions` 的流是 `ready` → 一串重放 `request` → 订阅，
**没有"重放结束"标记**，镜像端只能靠 `setTimeout(0)` 猜时序，那会引入新隐患。远端的墓碑是
唯一确定性方案。

### D3 — 03-2：不加字段，改成契约合法的返回值

已从 DSH 0.2.2-rc.5 的 `app.asar` 核实（`@deepseek-ai/dsh-command-feedback/lib/typert.host.js`）：

```js
result: { mode: 'strict', typeSymbol: '…types#SessionFeedbackRecordResult',
  create: () => z.union([
    z.object({ ok: z.literal(true),  value: z.object({ recorded: z.literal(true) }) }),
    z.object({ ok: z.literal(false), error: z.object({
      code: z.literal("session-not-found"), sessionId: z.string() }) }),
  ]) }
```

失败分支的 `code` 是**字面量**，没有 `message`、没有 `ui`；客户端对话框只按 code 渲染
（`FAILURE_COPY[code] ?? 'error.generic'`）。因此：

- 现行 `code: 'mirror/unsupported'` 过不了 strict 校验，**不能**作为"必须保持的不变量"；
- 加 `message` / `ui` 是死数据，永远不会显示；
- 改为返回 `{ ok: false, error: { code: 'session-not-found', sessionId } }`：仍是业务失败
  （不抛错 → 表单不会卡在 submitting），草稿照旧保留，用户看到 core 自己那句已本地化的通用错误。

---

## 三、执行批次

| 批次 | 任务 | 主要文件 | 约束 |
|---|---|---|---|
| 1 | 03-1、02-1、02-3、05 | `namespaces.ts`、`catalog.ts`、`locale.ts`+`messages.ts`、`terminal.ts` | 无 |
| 2 | 02-2、06-2、07-1/2/3 | `catalog.ts`、`model-catalog-merge.ts`、`RemoteDevelopmentPanel.tsx`+`locale.ts`+`panel.css` | 02-3 与 07 的词典键**串行** |
| 3 | 01-1、01-2、01-4 | `mirror/service.ts` | 与 04、10 串行 |
| 4 | 04-1、04-2 | `mirror/service.ts` + `subprocess.ts`/`fs.ts`/`working-directory.ts` + 三处夹具 | 依赖 D1 |
| 5 | 01-3 | `mirror/service.ts` + `session-queue.ts` | 与 04 串行 |
| 6 | 08a、10、11 | `remote-agent/src/http.ts`、`remote-agent/src/service.ts`、`mirror/service.ts`（仅 `#expireQuestion`）、`test/http.test.ts`、`test/user-questions.test.ts` | `#expireQuestion` 是 `service.ts` 的第四个写入者，单独做 |
| 7 | 09 | 各文档 + `AGENTS.md` | 必须晚于 01-4 |

---

## 四、逐条施工单

### B01-1 回显早到被当成取消（高）

**根因.** `#sendPrompt` 以 `localSeq: -1` 入队，`await promptSession` 返回后才检查条目是否还在；
`appendRemoteEvent` 一命中就把它从 `pendingUsers` 摘掉，`localSeq < 0` 时继续把远端事件追加进日志。
于是 `#sendPrompt` 看到条目消失，抛 `prompt was cancelled`，`#reportPromptError` 弹失败提示并把
运行时标成空闲——远端其实已经执行。

**改动.**

1. `PendingUser` 增加 `echoed?: boolean`、`cancelled?: boolean`。
2. `appendRemoteEvent`：消费到 `localSeq < 0` 的条目时置 `pending.echoed = true`（行为不变，仍 append）。
3. `#sendPrompt`：RPC 返回后先 `if (pending.echoed === true) return`（日志已有该条，**不再**补写乐观
   节点）；再判 `cancelled`；再判 `includes`；三者都不中才 append 并写 `localSeq`。
4. `cancel()`：改为先给每条打 `cancelled = true` 再清空数组。否则信息被销毁，无法区分"取消"与"回显"。

**注意.** 修好后 `#promoteNativeDraft` 不需要改：`sentMessageIds` 能正常记录，顺带消除"同一条
提示词在下一次 pre-step 重发一次"。

**测试.** `mirror-pairing.test.ts` 增加"回显先于 RPC 返回"：不抛、`user/message` 恰好一条、
`promptSession` 恰好一次。`mirror-lifecycle.test.ts` 增加"取消仍然失败"。
**必须保持** `mirror-robustness.test.ts` 里"取消路径仍留两条节点"那条绿。

**风险.** 需要夹具能控制回显与 RPC 的先后。若现有夹具没有这个钩子，需要在 `mirror-fixture.ts`
增加一个快照注入点——这是本计划唯一可能的夹具改造点。

### B01-2 归档拦不住正在物化的第一条提示词（高）

**根因.** `#abandonBlank` 只删表项并卸掉懒代理，不等待、也不作废 `materializing`；
`#materializeBlankOnce` 在 `createSession` 之后不复检；`LazyRemoteMirrorAgent.#deliver` 在
`#ensure()` 之后无条件发送。**另有第二个窗口**：写入 `#state.sessions[ref]` 之后 `mirrorFor()`
不再返回 `''`，归档走的是非草稿分支，`#abandonBlank` 根本不会被调用。

**改动.**

1. `PendingBlankSession` 增加 `abandoned?: boolean`；`#abandonBlank` 删除前先置位。
2. 新增 `#abandoning: Set<string>`；`archiveRemoteFor` 的**两个分支**都 `add(localSessionId)`，
   `finally` 删除。
3. `#materializeBlankOnce` 在 `createSession` 之后、`#ensureMirror` 之后各检查一次
   `pending.abandoned || this.#abandoning.has(localSessionId)`。命中则：不 mount、不发送，对已建
   运行时 `#stopRuntime`，并按 `dispose()` 的既有做法尽力归档远端会话。
4. `#deliver` 的 catch：`pending.abandoned` 为真时不调 `reportBlankFailure`（否则用户归档完还会
   收到一条失败提示）。

**保留.** `createSession` 已经返回的空远端会话可以留下；提示词不得再投递，侧边栏也不得因此出现
一个正在跑的镜像。

**测试.** 夹具卡住 `createSession`，归档后放行；断言 `promptSession` 未被调用、`#runtimes` 中没有
该条目、没有 notice 入队。

### B01-3 物化空窗里的队列删除（低）

**根因.** `#mountRuntime` 在 `#runtimes.set` 之后还有保存与预取，`migrateMirrorInbox` 却要等
`#ensureMirror` 整个返回才把懒收件箱拷进运行时。窗口内 `runtimeForLocalSession` 已经返回新运行时，
队列变更因此打在空收件箱上，得到 `session/queue-item-not-found`；迁移随后把原稿拷进去，`turn/end`
仍会把它发出去。

**改动（首选）.** 把迁移提前到暴露之前：`#ensureMirror` 增加可选参数 `migrateFrom`，经
`#ensureMirrorOnce` 传到 `#mountRuntime`，在 `this.#runtimes.set(...)` **之前**执行
`migrateMirrorInbox(migrateFrom, runtime.agent.inbox)`；`#materializeBlankOnce` 传入
`pending.agent.inbox` 并删掉末尾那次调用。

**备选（不推荐）.** 给 `MirrorRuntime` 加 `queueReady` 标志、`session-queue.ts` 在未就绪时回落原
方法：懒代理卸载与新 agent 注册之间存在空隙，回落会第三次踩空。

**测试.** 用钩子卡住 mount，删除队列项，断言该文本从未到达 `promptSession`。

### B01-4 种子期压缩检查点用了含噪声的序号表（低）

**根因.** 过滤用一个由**完整** `seedEvents` 建的下标表，而真正播种时 `toSeedEvent` 用的是去掉噪声
之后的表。范围内若只剩会被 `isMirrorNoise` 丢掉的事件，过滤认为放得下并保留检查点，`toSeedEvent`
却算出 `localSpan === undefined`，`surfaceOp` 退化成 `append`，检查点变成普通用户气泡。

**改动.** 先建一次表，再过滤（现表述"用和 `toSeedEvent` 相同的序号表"是循环的，不能照字面实现）：

```ts
const seedable = seedEvents.filter(e => !isMirrorNoise(e) && e.type !== 'request/header')
const seedMap  = new Map(seedable.map((e, i) => [e.seq, i]))
const filtered = seedable.filter(e =>
  !(isCompactionCheckpoint(e) && localSpan(e, seedMap) === undefined))
const withoutRemoteHeaders = filtered
const seqMap = seedMap
```

**保留.** `declaresTimedQuestions(seedEvents)` 仍用原表；实时回放路径不动（它用的是已经滤过噪声的
映射，本来就正确）。注意 `compaction/summary` **不是**噪声，含它的区间在两套表里都可放置。

**测试.** `compaction-replay.test.ts` 增加两例：区间只含噪声 → 检查点被丢弃（不出现用户气泡）；
区间含真人消息 → 仍是 `replace`。

### B02-1 缓存命中返回了整包对象（高）

**根因.** 冷路径返回 `result.commands`（数组），TTL 内直接 `return cached.value`（整包
`{ commands }`）。单飞内部命中缓存返回整包、外层再读 `.commands`，那条路径是对的；要修的只是
`list` 自己那次提前返回。

**改动.** 提前返回改成 `return cached.value.commands`。**不要动缓存写入**：缓存里必须继续存整包，
另有调用方按 `.value.commands` 读它。

**注意.** 技能目录两边都返回 `{ skills }`，不要照它改命令目录。

**测试.** `remote-catalog.test.ts`：TTL 内第二次 `list` 仍能按 `.name` 读取。

### B02-2 草稿在附件校验失败之前被物化（中）

**根因.** `execute` 先调 `remoteSessionForCommand`，再调 `commandAttachments`；后者会因暂存回执
失效、agent 不收文件、文件过大、编码失败而抛错，此时草稿已经是远端会话。

**改动.** 两步对调：先 `commandAttachments`（只依赖 ctx、hostId、hosts、agent），再
`remoteSessionForCommand`。加注释说明 parts 与远端会话无关。

**保留.** "不接受附件的命令"那次预检查依赖目录缓存（冷缓存时按设计转发给远端裁决），不改。

**测试.** `remote-catalog.test.ts`：草稿 + 失效回执 → reject 且 `materialized` 为空。现有的
"keeping the draft"用例用的是已物化镜像、也只断言 `executions` 为空，不能算这条的覆盖。

### B02-3 过期暂存用错了文案键（低，潜伏）

**根因.** `resolveStagedFile` 的英文是 "re-attach it"，`ui` 键却是 `error.mirrorAttachmentUnsupported`
（中英都是"agent 过旧，请重装"）。

**改动.** 新增 `error.mirrorAttachmentRestaging`（中英词典 + `UI_TEXT_KEYS`），指向它。
这里是 host→client 的 `LocalError.ui`，所以**要**进 `UI_TEXT_KEYS`（与 07-1 的纯浏览器文案不同）。
不要复用 `error.mirrorAttachmentUnsupported` 或 `error.agentOutdated`。

**测试.** `remote-catalog.test.ts` 里"回执失效"那条改为断言 `ui.key` 是新键；`i18n.test.ts`
自动覆盖中英与 `UI_TEXT_KEYS`。

**验收.** 只断言 `ui.key`。这条路径今天**没有** `ui` 格式化器——DSH 网关只把错误的 `message`
带过 Remote 边界（见 `docs/remote-workspace-mechanism.md`），用户看到的是英文原文。所以这是潜伏
地雷，不是可见 bug；修的是未来，不是现在。

### B03-1 非镜像的 `remoteExportCreate` 无限递归（高）

**根因.** `replaceMethods` 把替换函数写回同一个服务对象；`original` 绑定了 create/edit/pause/resume/
complete/clear/block，唯独漏了 `remoteExportCreate`，而替换函数在委托时又通过服务对象调用
`goals.remoteExportCreate`——那已经是它自己。全文件仅此一处自调用（已 grep 确认）。

**改动.** `original` 增加 `remoteExportCreate: goals.remoteExportCreate.bind(goals)`，委托改成调用它。

**精确一点.** 没有 session id 时是同步递归，真会爆栈；有 id 但非镜像时前面有 `await`，是永不
settle 的微任务死循环（挂死而非失败）。触发面也比 brief 写的宽：任何非镜像会话经 web UI 建目标。

**测试.** `remote-goals.test.ts`（现有"非镜像一律委托"只打了 create 和 pause）：非镜像
`remoteExportCreate` 委派一次并返回 `{ ref }`。**必须带 timeout**，否则是挂死而不是失败。

### B03-2 会话反馈的业务失败形状不合法（中）

**根因.** 适配器返回 `{ ok: false, error: { code: 'mirror/unsupported', sessionId } }`，而这是
一个 strict 校验的结果联合，失败分支的 `code` 是字面量 `'session-not-found'`。策略表里的
`message` / `ui` 在这条通道上没有读者。

**改动.**

1. 返回值改为 `{ ok: false, error: { code: 'session-not-found', sessionId } }`。
2. 注释改写成实话：该通道只回 code，客户端按 code 渲染通用失败句，无法携带说明；并引用 core 的
   `FAILURE_COPY ?? 'error.generic'`，防止后来者用死字段"改进"。
3. **不要改成抛错**：`submitDraft` 没有 try/catch，抛出去会把表单永久卡在 submitting。

**前置.** 先对一个真实镜像手工点一次反馈，确认当前非法 code 的实际表现（通用失败提示 / 表单冻住）。
若是后者，补一条回归测试。

**测试.** `remote-refusals.test.ts` 改为断言合法形状且不抛；不要只断言 `ok` 和旧 code。

### B04-1 最近一次会话盖过了更长的根（高）

**根因.** `hostForRemotePathOnBehalfOf` 在拿到会话后，只要该主机有**任意**真实根包住路径就直接
返回这台主机，绕过了 `resolveHostForRemotePath` 的"精确根优先 / 最长根"两层。于是主机 A 的
`/data/home/user00` 会抢走主机 B 的精确根 `/data/home/user00/project`：Git 进 A，而 `fs` 只按路径
解析进 B。

**改动.** 改为"claimants 唯一 → 返回它；多 claimant → 会话**在集合内**才选；否则 `undefined`"。
抽一个私有 `#realClaimants(path)` 承载第 2 层，避免三个适配器各自重推规则。

**保留.** `remote-subprocess.test.ts` 里"平局由提问会话裁决"和"两主机同路径时拒绝"两条必须继续通过
（它们目前打桩了 `hostForRemotePathOnBehalfOf`，不受影响）。

**测试.** `mirror-remote-path.test.ts` 增加：A 的根包住 B 的精确根、会话记在 A 上，
`hostForRemotePathOnBehalfOf` 仍返回 B。

### B04-2 只被 ungrouped 包住的路径被当成多主机冲突（高）

**根因.** `resolveHostForRemotePath` 排除 ungrouped，只被 ungrouped 家目录包住时返回 `undefined`；
而三个调用方用 `ownsMirroredRemotePath`（它**包含** ungrouped）决定要不要抛"多主机"错误。于是
"只有 ungrouped 包住"和"两个真实工作区平局"被当成同一件事。

**改动.**

1. 私有 `#hostMirrorsPath(hostId, path)`：与 `remoteContextForRemotePath` 同形，但**不去**除
   ungrouped 记录。
2. 公开 `remotePathClaimants(path): string[]`：供适配器区分"平局"与"ungrouped-only"。
3. `subprocess.contextOf`：`claimants.length > 1` 才抛多主机；否则 `undefined`（ungrouped 会话由
   D1 第 3 层拿到正确主机）。
4. `fs.remoteOwnerOf`：`claimants.length > 1` 才抛；否则 `undefined` + 现有 `noteRoutingMiss`
   诊断。
5. `working-directory.workspaceOf`：改走 `hostForRemotePathOnBehalfOf(anchor, session.id)` 再用
   `#hostMirrorsPath` 取 context，否则 ungrouped 会话仍然拿不到 workspace。

**保留.** `ownsMirroredRemotePath` 继续把 ungrouped 算进去（`remote/sandbox.ts` 的隔离依赖这一点）。
`remote-subprocess.test.ts` 里"拒绝两主机同路径"的夹具表示的是**平局**，不要把它改成"凡是 owns 就抛"。

**夹具.** 三处适配器的假实现必须补 `remotePathClaimants`（否则是 `TypeError` 而不是行为失败）；
另加一条只含 ungrouped 根的**真实 service** 用例（现有夹具已能造 `ungrouped:home`）。

### B05 终端名册跨主机剪枝（高）

**根因.** `#terminals` 是所有主机共用的一张表，记录里只有 `sessionId`；`list(sessionId)` 用**当前
主机**的 live 集合剪掉所有不在其中的 id，于是另一台主机上仍在运行的终端记录被删掉，且后面的循环
只更新幸存项、不会把它加回来。

**改动.**

1. `AgentTerminalRecord` 增加 `hostId`，在 `create` 时写入。
2. `list` 只剪 `record.hostId === context.hostId` 的记录（粒度是主机，不是"主机 + 会话"：
   `listTerminals()` 本身就是整机名册）。
3. `input` / `attach` / `rename` / `close` 用 `record.hostId` 寻址，`#context(record.sessionId)`
   只作回退（会话已关闭时它返回 `undefined`，旧写法会让终端既不可剪也不可路由）。
4. `create` 命中同 id 但不同主机时不再返回既有项——建议抛 `LocalError('request/invalid')`，
   顺手关掉"幽灵终端"这条潜在缺陷。

**测试.** 两台主机各有一个已跟踪终端，对主机 A 调用 `list` 之后，主机 B 的记录还在、并且不出现在
A 的返回值里；B 的 `input` 仍然可用。测试放在 `remote-agent-adapters.test.ts`（真正实例化
`RemoteTerminals` 的地方），不是 brief 所指的控制器测试。

### B06-1 远端目录失败时留下本机模型（中，症状改为"快照不自洽"）

**根因.** 目录失败时 `groups` 被换成空数组，但 `current` 还是快照里的本机 provider；`intended` 算出来
是 `null`，`withChoice` 因此保留原来的 `current`。发布出去的快照于是自相矛盾：`current` 非空、
`groups` 为空、`routable: false`。

**改动.** 只在 `intended === null && next.groups.length === 0` 时强制写 `current: null`。

**保留.** ①`catalog === null ? remembered` 是有意的（目录没有意见时，用户已经选过的远端模型可以
留着）；②`intended === next.current` 那个恒等判断**不能**去掉，否则 `remoteDefault` / `firstListed`
每次返回新对象，`store.set → subscribe → merge` 会自旋。

**勘误.** brief 说"触发器继续标着一个远端跑不了的本机模型"，与本模块自己的契约相反：`current`
不被任何分组拥有时渲染为"未选择"。所以这是快照自洽性问题，不是显示了假模型——高 → 中。

**测试.** `model-catalog-merge.test.ts`：`current` 是本机 provider、目录拉取失败 → 结果
`current === null` 且分组为空；另保留"记过的远端选择在失败时仍保留"。

### B06-2 后返回的旧目录盖掉新目录（中）

**根因.** 每次刷新都是 `void (async () => …)`，写入前没有序号；先发出的请求后返回，会用旧分组
执行 `store.set`。

**改动.** 每个会话一个序号：合并开始时递增，`store.set` 之前比对，不是最新一次就丢弃。
不要用取消底层请求来代替（已经在飞的那次仍可能落在检查之前），取消只能作为补充。

**测试.** `model-catalog-merge.test.ts`：用 deferred 的 `modelCatalog` 制造"先发后返"，断言存储
里留下的是快的那次分组。

### B07-1 工作区列表失败一律写成未连接（中）

**根因.** `workspaceFailures[host.id] === true` 时固定渲染 `error.hostNotConnected`，而
`loadWorkspaces` 的 catch 对任何失败都置 true，不看原因。

**改动.** 新增 locale 键 `settings.workspacesUnavailable`（中英），**只进 `locale.ts`，不进
`UI_TEXT_KEYS`**——`messages.ts` 那张表是 host/client 之间的错误码契约，面板自己的注释明确写着
把纯浏览器文案登记进去"等于把 UI-only 文案宣传成稳定错误码"。渲染分支顺序改为：非已连接 → 失败 →
读取中。

**测试.** 在 `client-workspace-loading.test.ts` 断言渲染出该键（夹具的 `t` 返回键名）。该测试读的是
构建产物 `lib/client.js`，**必须先跑构建**。

### B07-2 未连接的主机一直显示正在读取（低-中）

**根因.** `toggleHost` 在 `phase !== 'connected'` 时直接返回，不发请求，但展开块照常渲染，
`workspaces[id]` 一直是 `undefined`，于是落到"正在读取工作区…"。

**改动.** 渲染顺序前置非已连接状态，用新键 `settings.workspacesNeedConnection`（中英）；"读取中"
只在 `connected && workspaces[id] === undefined` 时显示。

**勘误.** brief 说"这次展开不会在稍后补上结果"是错的：自动加载的 effect 依赖包含 `hosts`，
主机连上后会自己补上。所以这是"主机空闲期间一直在撒谎"，不是永久卡死。

**测试.** `discovery-panel.test.ts`：断开的 host 展开后显示新键，且**不发请求**（保住已锁的
"未连接主机不发工作区请求"）。

### B07-3 空闲的端口转发被画成错误（低）

**根因.** `ForwardedRow` 把所有非 `listening` 画成错误点，而 `idle` 表示"还在等连接"，
`error === null` 时才是真正错误。

**改动.** 类别改成由阶段名拼接：`listening → connected`，其余直接用 `forward.phase`
（`error` / `idle`）。基类 `.dshwp-dot` 本身就是中性色，**不需要改 CSS**；可选加一条
`.dshwp-dot-idle` 作自文档化。不要删掉由 `host.phase` 拼出来的那些动态类。

**勘误.** 持久化的 idle 行几乎不存在（只在隧道退出到清空之间的短窗口），严重度维持低。

**测试.** `discovery-panel.test.ts`：host 视图带一条 `idleForward(...)`，断言元素上是
`dshwp-dot-idle`。

### B08a SSE 上没有过期的 `expired` 帧（中）

**根因.** `streamQuestions` 只订阅了 `onQuestionRequest`；服务端确实会发 `expired`，协议类型与校验
也接受它，镜像端也已经会消费——中间缺的就是这一句订阅。

**改动.** 增加 `onQuestionExpired` 订阅，写 `event: expired`、体为 `{ type: 'expired', id, reason }`；
在 `close()` 里与现有 `off()`、`detach()` 一起卸载。

**测试.** `http.test.ts` 的服务替身**必须**补 `onQuestionExpired`（否则现有的重放与实时两个用例
会直接 `TypeError`，不只是新用例）；新用例断言帧里的 `id`、`reason` 与发出的一致。

**可达性（勘误）.** 只有**定时等待**（带 `wait.callId`）才会走到发射点；普通阻塞提问配
`questionTimeoutMs` 走的是 B11 那条，不会发这帧。

---

## 五、补充修复（本轮必做）

### B10 过期帧跨重连丢失（高）—— 墓碑重放

**现状.** 服务端 `emit('expired')` 之后就把记录删了，`questionRequests()` 只重放**未答**的问题。
断线恰好落在过期那一刻时，重连既拿不到重放的 `request`，也拿不到 `expired`——本地卡片永久开着，
而之后的回答会被 `question ... is not pending` 拒绝。

**改动.**

1. `packages/remote-agent/src/service.ts`
   - 新增 `#expiredQuestions` 映射（id → `{ id, reason, at }`）。
   - 抽一个私有 `#recordQuestionExpiry(id, reason)`：写墓碑（TTL 15 分钟、上限 64 条，插入与读取时
     都剪枝）→ 删 `#pendingQuestions` → `emit('expired', id, reason)`。现有发射点与 B11 新增的
     发射点都走它。
   - 公开 `questionExpiries(): { id: string; reason: string }[]`，与 `questionRequests()` 对称。
2. `packages/remote-agent/src/http.ts`
   - **先**订阅 `onQuestionExpired`，**再**重放 `questionExpiries()`。这个顺序关掉"重放与订阅之间"
   的窗口；镜像端对未知 id 是 no-op，所以先订阅不会有重复副作用。
3. `packages/local-plugin/src/mirror/service.ts`（只动 `#expireQuestion`）
   - 除 abort 现有 wait，还要把该 id 从**排队中**（`#pendingQuestions`，尚未派发）的列表里移除；
     否则重连后 `#flushPendingQuestions` 会派发一个已经死掉的问题，卡片出现且永远答不了。

**测试.**
- `remote-agent/test/user-questions.test.ts`：定时等待过期后 `questionExpiries()` 含该条；TTL 与
  上限的剪枝。
- `remote-agent/test/http.test.ts`：替身加 `questionExpiries`；连接即重放一条 `event: expired`。
- 镜像侧：未知 id 的过期帧是 no-op；排队中的问题被过期帧移除后不再派发。

**验收.** 断线期间过期 → 重连后卡片关闭，且重复帧不产生二次副作用（幂等）。
**边界.** 超过 TTL（15 分钟）的过期不重放；agent 进程重启后墓碑清空。这两条是明确边界，写进文档。

### B11 超时记录泄漏 + 误报 `ASK_CANCELLED`（中）

**现状.** `expired` 的发射被 `timedOut && expiredCallId !== undefined` 卡住，而 `expiredCallId`
只来自 `request.wait?.callId`——只有定时等待才有。配置了 `questionTimeoutMs` 的**阻塞**提问走定时器
分支，`expiredCallId` 是 `undefined`，于是跳过发射点，抛 `ASK_CANCELLED`（"用户没有回答"——一句假话），
并且记录被保留下来。后果是 `questionRequests()` 每次重连都重放一个永远答不了的问题，用户看到一张
僵尸卡片。

**改动.** 定时器路径也走 `#recordQuestionExpiry(...)`，然后照旧抛错；抛出的 code **保持
`ASK_CANCELLED`**（不发明新语义：DSH 的 `ASK_TIMED_OUT` 意味着允许迟回复，不适用于阻塞工具），
注释改写说明这一点。`ASK_TIMED_OUT` 分支保持不动。

**测试.** `user-questions.test.ts`（`questionTimeoutMs` 驱动的阻塞提问）：断言 reject、记录已从
`questionRequests()` 消失、`questionExpiries()` 含它。

### 并入 B05

终端 `create` 跨主机 id 撞车（命中同 id 就返回既有项、不分主机）与 B05 同根因，在 B05 第 4 步一并
关掉，不单独占一个编号。

---

## 六、对 9 份 brief 的勘误

执行这些任务时以本表为准，不要按 brief 原文的措辞实现。

| 编号 | 勘误 |
|---|---|
| 01 | ③④ 降为"低"；④ 改为"先按谓词建一次表再过滤"（原文是循环表述）；测试章节改指 `mirror-pairing.test.ts` 与 `mirror-robustness.test.ts`（brief 点名的五个文件没有一个覆盖这四条行为）；删掉符号表里的 `#expireQuestion`（属 08/10） |
| 02 | 开头"一处高，两处中，一处低"与正文三节不符，改为"高/中/低"；② 补"预检查依赖目录缓存，冷缓存照样先物化"；③ 改为"潜伏缺陷，今天没有可见症状" |
| 03 | ① 失败模式分两种（无 session id 爆栈 / 有 id 挂死），触发面是"任何非镜像会话经 web UI 建目标"；② 整条替换为 D3 |
| 04 | ① 补"会话只能在 claimant 集合内选"；② 补"需要新方法 + 三处夹具必须扩成员" |
| 05 | 文件 175 行；`close()` 是静默 no-op（不是报不可用）；剪枝粒度按主机而非"主机 + 会话"；测试改指 `remote-agent-adapters.test.ts` |
| 06 | ① 症状改为"快照自洽性缺失"，高 → 中；补"保留 `intended === next.current` 恒等判断" |
| 07 | ① 删掉 `UI_TEXT_KEYS` 要求，补"面板测试跑构建产物"；② 删"不会在稍后补上结果"；③ 收敛可达性并说明无需改 CSS |
| 08 | 可达性改写（只有 `wait.callId` 触发）；**删掉"已知限制"**，改为"由 10 覆盖"并写清串行依赖；补 SSE 帧格式 |
| 09 | 其余 11 项经代码核对**全部成立**，按 brief 执行即可；需要改的是第 6 条："本仓库文案里没有这个字符串"不成立（`scripts/dev/install-local.mjs` 里还有）。另补两处 brief 未列的遗漏：插件 README 的过时 SSH 流程、`docs/mirror-host-resolution.md` §3"只有唯一原因"是假命题（ungrouped-only 是第二个原因）。机制文档再补一句"过期帧会重放" |

**顺序.** 09 必须晚于 01-4（机制文档 §5.2 的语义随 01-4 改变），且关于"过期帧"的描述必须晚于 10。

---

## 七、公共契约变化

| 变化 | 位置 | 影响 |
|---|---|---|
| 新增 `remotePathClaimants(path): string[]` 与 `remoteContextForSessionPath(sessionId, path)` | `RemoteMirrorService` | 三个适配器 + 三处夹具；`ownsMirroredRemotePath` 与 `remoteContextForRemotePath` 语义不变 |
| `hostForRemotePathOnBehalfOf` 语义修正 | 同上 | 唯一调用点 `subprocess.contextOf` |
| 新增 `questionExpiries()`、导出的 `pruneQuestionExpiries` / `QuestionExpiry` | `RemoteAgentService`（进程内） | 仅 `http.ts` 使用；**无 wire 变更**（`expired` 帧类型已存在） |
| `#ensureMirror` 增加可选 `migrateFrom` | 内部 | 无外部影响 |
| `PendingUser` / `PendingBlankSession` / `AgentTerminalRecord` 增加字段 | 内部 | 无外部影响 |
| locale 新增 3 键 | `packages/local-plugin/src/client/locale.ts`、`packages/local-plugin/src/messages.ts` | 仅 `error.mirrorAttachmentRestaging` 进 `UI_TEXT_KEYS`；`i18n.test.ts` 自动覆盖 |

---

## 八、验证

每条修完先跑对应测试文件；每个批次结束跑：

```sh
pnpm build && pnpm typecheck && pnpm test
```

面板测试读的是构建产物，构建必须在前。不跑 `pnpm test:e2e`（本地专用，需要 Chromium）。

**回归底线（必须保持绿）：**

- `mirror-robustness.test.ts` — 取消路径仍留两条节点。
- `remote-subprocess.test.ts` — "平局由提问会话裁决"、"两主机同路径时拒绝"。
- `mirror-remote-path.test.ts` — "ungrouped 不参与归属但不退出隔离"。
- `discovery-panel.test.ts` — 未连接主机不发工作区请求。
- `i18n.test.ts` — 中英词典等值、`UI_TEXT_KEYS` 与 `phase.*` / `detail.*` 覆盖。
- `remote-catalog.test.ts` — 并发合并与过期后重取。

---

## 九、冲突纪律

`mirror/service.ts` 有**四个**批次写入，必须严格串行，各自只碰自己的符号：

| 批次 | 任务 | 允许触碰的符号 |
|---|---|---|
| 3 | 01-1/2/4 | `#sendPrompt`、`appendRemoteEvent`、`pendingUserIndex`、`pendingUsers`、`cancel`、`archiveRemoteFor`、`#abandonBlank`、`#materializeBlankOnce`、`LazyRemoteMirrorAgent`、种子过滤 |
| 4 | 04-1/2 | 路径归属方法（`resolveHostForRemotePath`、`hostForRemotePathOnBehalfOf`、`ownsMirroredRemotePath`、`remoteContextForRemotePath`、`lastResolvedSession`）与新增的 claimants 辅助 |
| 5 | 01-3 | `#mountRuntime`、`#ensureMirror`、`migrateMirrorInbox`、`runtimeForLocalSession` |
| 6 | 10 | 仅 `#expireQuestion` 与排队清理 |

- 01 不碰路径归属，04 不碰提示词/归档/队列/种子。
- `locale.ts`：02-3（批次 1）与 07（批次 2）串行，由后做的一份统一写词典。
- 05 只动 `remote/terminal.ts`，08a 只动 `remote-agent/src/http.ts`，11 只动
  `remote-agent/src/service.ts`，可与任何批次并行。
- 09 最后做。

---

## 十、执行进度

最后更新：2026-11-29。每完成一项就补一行；证据一栏写的是**能独立复跑的断言**，不是"看起来对了"。

| 批次 | 任务 | 状态 | 落地 | 证据 |
|---|---|---|---|---|
| 1 | 03-1 | 完成 | `remote/namespaces.ts`：`original` 增 `remoteExportCreate` 绑定，委托改走它 | `remote-goals.test.ts`「delegates the wire create endpoint for a Session that is not mirrored」（带 5s 超时，旧行为是挂死） |
| 1 | 03-2 | 完成（自审补做） | `namespaces.ts` 的 `sessionFeedback.record` 改为返回契约合法的 `{ ok: false, error: { code: 'session-not-found', sessionId } }`；注释写明该通道没有 message 字段、对话框按 code 渲染通用文案 | `remote-refusals.test.ts`「refuses session-level feedback on a mirrored Session」（已反向验证：改回 `mirror/unsupported` 即变红） |
| 1 | 02-1 | 完成 | `remote/catalog.ts`：TTL 命中 `return cached.value.commands` | `remote-catalog.test.ts`「answers a second menu read inside the cache window with the same array」 |
| 1 | 02-3 | 完成 | 新键 `error.mirrorAttachmentNotStaged`（中英 + `UI_TEXT_KEYS`）；`resolveStagedFile` 换键 | `remote-catalog.test.ts`「refuses a file when no staged receipt matches」断言 `ui.key`；`i18n.test.ts` 两字典等值 |
| 1 | 05 | 完成 | `remote/terminal.ts`：记录带 `hostId`；按主机剪枝；`input/attach/rename/close/dispose` 按 `hostId` 路由；跨主机同 id 拒绝 | `remote-agent-adapters.test.ts`「prunes one host's roster without touching another host's terminals」 |
| 2 | 02-2 | 完成 | `remote/catalog.ts`：先读附件再物化 | `remote-catalog.test.ts`「does not materialize a draft when the attachment is refused」 |
| 2 | 06-1 | 完成（自审补做） | `model-catalog-merge.ts`：`intended === null` 且 `groups` 为空时强制 `current: null`（`routable` 随之为 `null`），保留 `intended === next.current` 恒等判断与"记过的远端选择"例外 | `model-catalog-merge.test.ts`「drops a local selection the remote cannot list」（已反向验证）与「keeps a remembered remote pick when the catalog has no opinion」 |
| 2 | 06-2 | 完成 | `client/model-catalog-merge.ts`：每会话序号，`store.set` 前比对，过期合并直接丢弃 | `model-catalog-merge.test.ts`「publishes only the newest merge when an older catalog read answers last」（已做反向验证：去掉守卫后该用例失败，`actual: ['old-model']`） |
| 2 | 07-1/2/3 | 完成 | `RemoteDevelopmentPanel.tsx`：Workspaces 区域改为「非已连接 → 失败 → 读取中」；新键 `settings.workspacesNeedConnection` / `settings.workspacesUnavailable`（仅 `locale.ts`）；转发圆点改为按 `forward.phase` 拼类 + `.dshwp-dot-idle` | `client-workspace-loading.test.ts`「names a failed listing…」「asks for a connection…」；`discovery-panel.test.ts`「draws a forward that is still waiting…」并扩写了两条既有用例的断言 |
| 3 | 01-1 | 完成 | `mirror/service.ts`：`PendingUser` 增 `echoed`/`cancelled`；回显命中时置 `echoed`；`#sendPrompt` 先认回显成功、再认取消；`cancel()` 清空前打标记 | `mirror-pairing.test.ts`「treats an echo that arrives before the send is acknowledged as success」与「still fails a prompt the user cancelled while its send was in flight」（已反向验证：去掉 `echoed` 分支后第一条变红） |
| 3 | 01-2 | 完成 | `PendingBlankSession` 增 `abandoned`；`archiveRemoteFor` **两个分支**都先打标记（`agent/disposed` 同样）；`#materializeBlankOnce` 在每个 await 后复检并 teardown + 归档远端；`#deliver` 的失败上报在放弃时静默 | `lazy-session.test.ts`「does not forward the first prompt of a draft archived while it was materializing」与「stops a draft archived while its mirror was mounting」（两条都已反向验证） |
| 3 | 01-4 | 完成 | `service.ts`：先用 `!isMirrorNoise && type !== 'request/header'` 建表，再用它判定检查点、并复用为 `seqMap` 的来源 | `compaction-replay.test.ts`「drops a checkpoint whose range survives only as noise」（已反向验证） |
| 4 | 04-1 | 完成 | `service.ts`：`resolveHostForRemotePath` 改为 `#realClaimants` 的唯一答案；`hostForRemotePathOnBehalfOf` 按「claimants 唯一 → 它；多 claimant → 会话须在集合内；否则会话自己的主机（含 ungrouped）」三段 | `mirror-remote-path.test.ts`「lets a longer real root win over the Session that encloses it」「does not let a Session outside a tie decide it」（已反向验证：去掉 claimants 短路后第一条变红） |
| 4 | 04-2 | 完成 | 新增 `remotePathClaimants()`（公开）与 `#contextForPathOnHost(..., includeUngrouped)`；`remoteContextForSessionPath()` 供 `working-directory` 取 ungrouped 会话的 workspace；三处适配器改为「真平局才抛」，ungrouped-only 继续并记 routing miss；三处夹具扩成员。**补做（D1 决策落地）**：subprocess 对"镜像但无法归属"的路径每路径告警一次再本地执行（原先静默回退，且注释写着"不可能到达"）；`lastResolvedSession()` 增加 5 秒新鲜度窗口，过期的解析不再参与平局裁决 | `mirror-remote-path.test.ts`「attributes a path only an ungrouped root covers…」「does not let a Session outside a tie decide it」「stops trusting a policy resolve that is no longer recent」（均已反向验证）；`remote-subprocess.test.ts`「lets a path only an ungrouped root encloses run locally…」（断言一次告警）与「does not report a path no mirror claims」（已反向验证）；`remote-fs.test.ts` 两条 |
| 5 | 01-3 | 完成 | `service.ts`：`#ensureMirror`/`#ensureMirrorOnce` 增加可选 `migrateFrom`，`#mountRuntime` 在 `this.#runtimes.set` **之前**迁移；草稿路径传 `pending.agent.inbox`，删掉末尾那次迁移。注意草稿走的是 `#ensureMirrorOnce` 的 **reuse** 分支（记录先写、会话已存在），所以两条 `#mountRuntime` 调用都要带该参数 | `lazy-session.test.ts`「moves a draft's queued message before the runtime becomes visible」：卡在 mount 之后的 prefetch，删除排队项必须成功且队列清空（已用"恢复旧顺序"的补丁反向验证，报 `queued item is no longer pending`） |
| 6 | 08a | 完成 | `remote-agent/src/http.ts`：`streamQuestions` 订阅 `onQuestionExpired` 并写 `event: expired`，`close()` 里一并卸载 | `http.test.ts`「forwards an expiry published after the stream opened」（已反向验证） |
| 6 | 10 | 完成 | `service.ts`：新增 `#expiredQuestions`、`QuestionExpiry`、`pruneQuestionExpiries`（TTL 15 分钟 / 上限 64）、`#recordQuestionExpiry`、`questionExpiries()`；`http.ts` 先订阅再重放墓碑；镜像 `#expireQuestion` 顺带清掉**尚未派发**的排队问题 | `http.test.ts`「replays an expiry so a reconnecting card can close」（已反向验证）；`question-expiry.test.ts`「drops tombstones older than the replay bound」「keeps the newest tombstones…」；`mirror-lifecycle.test.ts`「drops a queued question whose window closed before a client saw it」（已反向验证） |
| 6 | 11 | 完成 | `service.ts`：`if (timedOut)` 统一处理——阻塞提问配 `questionTimeoutMs` 也删记录、记墓碑、发帧，抛出的 code 保持 `ASK_CANCELLED`；定时等待仍是 `ASK_TIMED_OUT` | `question-expiry.test.ts`「retires a blocked question when the deployment timeout fires」（已反向验证）与「keeps the record out of the way for a timed wait that expired」「leaves no tombstone for a question that was answered」 |
| 7 | 09 | 完成 | README 中英（版本表改 1.1.4；Use 流程改为"面板发现 `~/.ssh/config` 主机 → 连接"与"创建对话框：**本机** / **远端设备** → **创建工作区**"；中文安全节补终端分配/输入与只读文件读取）、插件 README（`New session`、连接流程、重启只是加载并就地同步）、`scripts/dev/install-local.mjs` 的过期提示、机制文档（§5.2 压缩语义、门面表 `model.current()`、删掉浏览器侧代理的说法、过期帧重放、`ASK_TIMED_OUT`/`ASK_CANCELLED` 的区分）、`docs/mirror-host-resolution.md` §3（两个原因，Session 只在 claimant 之间裁决）、协议 `git.ts` 注释、`protocol/README.md` 示例、`AGENTS.md` 两条 | 扫描确认无残留（`1.1.2`、`Save and connect`、`+ 新会话`、`ASK_UNANSWERED`、`read-only allowlist`、`archived and recreated`）；根 `pnpm build`、`pnpm typecheck`、`pnpm test` 全绿 |

**当前验证状态（计划已执行完毕，2026-11-29）**：`pnpm install --frozen-lockfile`、`pnpm build`、根 `pnpm typecheck` 全通过；
根 `pnpm test` → scripts 65、installer 86（+6 skip）、remote-agent 145（+5 skip）、protocol 13、local-plugin 712，**0 failed**。
未改 `lib/`、未升版本、未提交。所有批次 1–7 完成；01-1、01-2、01-3、01-4、04-1、04-2、06-2、08a、10、11
与镜像侧的排队清理都做过反向验证——去掉修复后对应用例确实变红。
一次根测试里 `remote-agent` 的 `file-references` 冷会话用例曾在并发负载下偶发失败，隔离重跑 3 次与整轮重跑均绿。

**后续决策（2026-11-29，执行完毕后）**：`04-2` 的残留情形按"C 继续但可观测"收口——subprocess 对
"镜像但无法归属"的路径本地执行并**每路径告警一次**，同时修正了两处与实现相反的注释；`lastResolvedSession()`
加了 5 秒新鲜度窗口（另一条独立决策）。两处都有单测与反向验证。

**自审补做**：自审发现进度表本身漏了 `03-2` 与 `06-1` 两行——它们只出现在缺陷索引里，从未排进批次。
已补做并各带反向验证（`namespaces.ts` 的反馈失败改用契约合法的 `session-not-found`；模型目录在
"无选择 + 无分组"时强制 `current: null`）。此后 `local-plugin` 用例数 714。

---

## 十一、问题桥的两处作用域缺陷（2026-11-29 第二轮）

第一批七批执行完毕后做了一次"按风险而非按文件"的自审，列出七条残余风险。其中两条是真正的漏洞，
本轮修掉；其余五条不改代码，理由记在本文末尾。

### B12 等待表按裸 question id 键控（中）

**问题**：`#questionWaits` 是 `Map<questionId, AbortController>`，而隔壁的排队表是
`Map<key(hostId, sessionId), request[]>`——同一份状态，两张表作用域不一致。一个 question id 属于
**铸造它的远端**，不是属于本进程：同一份 Session 日志出现在两台主机上（拷贝、快照恢复、或两个别名
指向同一台机器）时，两张卡片会以同一个 id 并存。此时 A 主机上报的过期事件拿到的是"最后写入的那张"
控制器，于是 off 掉的是 B 的卡片；而 abort 路径只有在**该 runtime** 带墓碑时才不回 `cancelled`，
墓碑却只打在 A 的 runtime 上——结果是 B 的问题被回成 `cancelled`，远端收到 `ASK_CANCELLED`，
模型据此认为人看过并拒绝了。

**修法**：`#questionWaits` 改为 `Map<hostId, Map<questionId, { controller, runtime }>>`，配套
`#openQuestionWait` / `#takeQuestionWait` / `#questionWaitIds` 三个私有 helper；
`#expireQuestion` 抽出的 `#dropQueuedQuestion` 也按 `(hostId, request.sessionId)` 精确匹配，
不再只比 id（旧写法会把另一台主机队列里的同 id 问题一起清掉）。休眠标记（`expiredQuestions`）现在
只打在**卡片自己的 runtime** 上：旧写法给该主机的每个 runtime 都写一份，而那些副本不会被任何代码
消费，长会话里就是一个只增不减的集合。

**证据**：`question-wait-host-scope.test.ts`「keeps the other host's card open when one host expires
the same question id」——两 host 各 mirror 同一 remote Session，同 id 各开一张卡，对 A 推 `expired`：
A 的卡关闭、`questionOutcomes` 为空、B 的卡仍可作答且回答记在 B 名下。
**已反向验证**：把 helper 的键换回裸 id，该用例变红（红点即"B 的卡没关，A 的卡关了"）。
同文件「closes the card and reports nothing when its own window shuts」钉住单主机路径。

### B13 墓碑跨重启丢失（中）—— `snapshot` 帧对账

**问题**：过期墓碑（`#expiredQuestions`，15 分钟 / 64 条）与待答表一样在内存里。agent 重启即清空，
断连超过 TTL 也会把它熬掉。这两种状态下，重连的流既不会重放 `request`（记录已删），也不会重放
`expired`（墓碑没了），上一轮留下的卡片就永远停在"等待回答"，用户提交只会拿到 `not pending`。

**修法**：新增流帧 `{ "type": "snapshot", "pending": ["…"] }`，**每条流一次，写在重放（含墓碑
重放）之后**，列出本主机仍持有的问题 id；镜像侧的 `#reconcileQuestions` 据此关闭"不在列表里、且没
被墓碑关过"的卡片——先 `#markQuestionGone` 再 abort，因为 abort 路径否则会回 `cancelled`
（那是"人拒绝了"，与"远端不知道它了"是两件事）。该主机排队中的同 id 问题一并丢弃。

**为什么是独立帧而不是给 `ready` 加字段**：`ready` 在重放**之前**发出，对账会先于墓碑发生——一个
"在快照之前就过期"的问题会先被对账用通用原因关掉，随后到达的墓碑因找不到卡片而只做排队清理，远端
给出的那句话连同 `#expireQuestion` 的 `info` 日志一起丢失。独立帧把"重放覆盖了什么"显式化，过期
仍由墓碑关闭、原因与日志都保留，对账只处理真正静默丢失的那些。

**兼容代价（已知并接受）**：`protocol/src/client.ts` 对未知帧 `throw`，所以"旧客户端 × 新 agent"
会让该主机的实时问题桥中断（重放过的旧问题仍每轮送达，新问题收不到），直到
`#reconcileAgentVersion` 在下次连接把 agent 装回本版本。反向组合（新客户端 × 旧 agent）无感：旧
agent 不写这帧，镜像保持墓碑-only 行为。协议版本不 bump（`ask`/`answer` 形状未变）。

**证据**：协议侧 `protocol.test.ts`「skips question-stream heartbeats…」断言帧序
`ready → request → snapshot` 且 `pending` 内容正确，「question snapshot frame」三条守卫用例
（空列表合法、缺 `pending` 非法、非字符串非法）；agent 侧 `http.test.ts`「closes the replay with a
snapshot naming what this host still holds」与「sends an empty snapshot when this host holds nothing」
（后者把待答表清空以模拟重启）；镜像侧同文件五条：静默关闭、仍在名册时不动、排队项丢弃、不跨主机、
墓碑顺序优先。
**已反向验证**：删掉 agent 的 `write('snapshot', …)` → agent 两条变红；删掉镜像的 `snapshot`
分支 → 镜像三条变红。两处都已还原并重跑全绿。

### B14 告警去重集合无上界（低）

**问题**：`subprocess.ts` 的 `reportedUnattributed` 只增不删。同层新引入的 provenance 证据表已有
`MINTED_PATH_LIMIT = 1024` 的写法，留一个永久 Set 属不一致。**修法**：
`REPORTED_UNATTRIBUTABLE_LIMIT = 256`，按"最近报告"顺序淘汰最旧的一条；被淘汰的路径再出现时会再
告警一次（告警不该被永久压制）。**证据**：`remote-subprocess.test.ts` 在同一条用例里追加 400 个
不同路径后断言旧路径重新报告；**已反向验证**（去掉淘汰逻辑即红）。

### 残余风险与不修的理由

| 风险 | 现状 | 为什么不改 |
|---|---|---|
| ungrouped 包住 + 无归属 → 本地执行 | provenance 工作已收窄：只剩"没人生产过这个字符串 + 无 `base` + 无 Session 证据" | 拒绝会误伤同构的本地路径（客户机与远端可能共享绝对路径）；客户端目前没有"这条路径属于远端"的信号。现以 `warn` 每路径一次 + `docs/operations.md` 故障表 + `mirror-host-resolution.md` §3 的日志样例兜底可诊断性 |
| 5 秒新鲜度窗口 | 保留 5s | 过期值参与平局裁决的代价是"在错主机上跑 git"，比"卡片消失 + 明确报错"更贵。窗口只影响真平局（唯一 claimant 不需要 Session） |
| `#questionWaits` 的对账只对新 agent 生效 | 文档已写明 | 要覆盖旧 agent 只能靠写盘墓碑，会引入跨版本过期语义与清理问题；重启后"静默丢失"本身已被 `snapshot` 覆盖 |
| 混合版本下实时桥中断 | 文档已写明（`docs/protocol.md` §Questions） | 见 B13；修法需要双侧版本协商 + 第二套"按版本发帧"分支，收益只覆盖"同机两 profile"开发机场景 |
| `test/` 不在 `pnpm typecheck` | 仓库级取舍，AGENTS.md 已写 | 纳入会把 `src/client` 经 fixture 拉进来、撞 DOM 类型；类型敏感断言放 `test-e2e/` |
| `file-references` 冷会话用例偶发 | 本轮 24 个进程并发跑该文件 24 次 = **0 失败** | 未复现，无法定性；复发时需保留断言文本（CI 对该文件加 `--test-force-exit` 并留存日志），不据此改测试 |
| 解析器对未知帧 `throw` | 保留 | 那是 fail-loud 策略；改成跳过只对**未来**的帧有用（救不了已发布的客户端），属另一条独立取舍 |

**当前验证状态（第二轮，2026-11-29）**：`pnpm build`、根 `pnpm typecheck` 全通过；根 `pnpm test` →
scripts 93、protocol 68、installer 92（86 + 6 skip）、remote-agent 152（147 + 5 skip）、local-plugin 728，
**0 failed**。三处反向验证（等待表作用域、`snapshot` 的 agent/镜像两侧、告警表上界）均确认"去掉修复
即变红"，被改文件已逐一还原并重跑全绿。未改 `lib/`、未升版本、未提交。


