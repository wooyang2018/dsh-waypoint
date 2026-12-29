# 远端开发线协议

这页写给要改协议、写新路由或审计信任边界的人，回答三个问题：线上到底传什么、每个错误码意味着调用方下一步该做什么、以及 `@dsh-waypoint/protocol` 的哪些导出是跨包契约。要动手操作请读 [operations.md](../usage/operations.md)；要知道哪个包负责什么请读 [architecture.md](architecture.md)。

- **状态**：协议修订版 2，由 `dsh-waypoint-agent` 与 `@dsh-waypoint/protocol` 实现
- **传输**：HTTP/1.1 走一条 SSH 本地转发；流式帧用 Server-Sent Events
- **编码**：JSON 信封；UTF-8
- **范围**：主机、工作区、会话的投影，一小块会话与工作区的写面，一个只读的远端文件系统（文本按行窗口、二进制按 base64 字节窗口），以及 PTY 终端。文件系统面**按设计**返回文件内容，终端面会把任意命令敲进远端的登录 shell。两者对任何持有 bearer token 的人都可达，所以这个 token 等价于远端主机上的 shell 访问：信任边界是 token 加 loopback 绑定，**不是**命令白名单。

## 本页导航

全文按「先看契约、再按路由查」的顺序排。第一次读建议看 §1–§5（为什么、基址、认证、信封、错误表），之后按需跳到具体路由。

| 部分 | 节 | 回答什么问题 |
|---|---|---|
| 契约底座 | [1](#1-为什么要有这个协议) · [2](#2-端点基址) · [3](#3-认证与协商) · [4](#4-信封) · [5](#5-错误表) | 为什么自造协议、连哪儿、怎么认证、帧长什么样、错误码怎么读 |
| 路由 | [6](#6-路由) | 每一条路由的方法、请求体、响应与拒绝 |
| 审批与提问 | [7](#7-审批) · [7.1](#71-提问) | 两条上行流：认领、重放、关闭、`snapshot` 收尾 |
| 投影 | [8](#8-主机身份) · [9](#9-工作区) · [10](#10-会话) | 主机、工作区、会话在线上是什么形状 |
| 执行 | [11](#11-git-桥) · [12](#12-web-url-与启动令牌) | Git 桥的白名单与能力协商、浏览器认证 URL |
| 边界 | [13](#13-写面的保证) · [16](#16-安全说明) · [17](#17-数值边界) · [18](#18-包表面契约与内部) | 写面承诺了什么、信任边界在哪、每个数值上限 |
| 会话状态 | [14](#14-镜像会话状态goalteam-模式job工作目录与待发输入) · [15](#15-工作区注册由拥有者写) | goal/Team/job/工作目录/待发输入由谁写 |

## 1. 为什么要有这个协议

另一个选项是复用 DSH 的 `/api/remote.mux`，而不是自己造一层小信封。实现选了 agent 自有的 JSON/SSE 协议，因为它的对端是可能跑着不同 DSH 版本的独立进程，而 Typert 描述符是构建期从 Host 的 TypeScript 程序生成的，把那个生成器随第三方包发布比自己维护一份版本化 JSON 契约复杂得多。本地浏览器与 Host 之间的链路仍然走 DSH Connection 的带认证 `/api` 通道。

如果哪天远端 agent 需要 Host 的业务方法、上行流或跨主机多路复用，就该重新考虑 `/api/remote.mux`。

## 2. 端点基址

```text
http://127.0.0.1:<远端端口>/dsh-waypoint-agent/api/v1
```

远端 agent 由远端 DSH 的 web host 提供服务，经本地 SSH 转发到达：

```text
127.0.0.1:<本地端口>  ──ssh -L──▶  127.0.0.1:<远端端口>
```

agent 自己不监听任何 TCP 端口。它在远端 DSH web 服务器上注册一条路由，而那个服务器必须待在 loopback 上。

## 3. 认证与协商

每个请求都必须带：

```http
Authorization: Bearer <agent-token>
x-dsh-waypoint-protocol: 2
x-dsh-waypoint-host-id: <逻辑主机 id>        # 可选，缺省为 "local"
x-dsh-waypoint-request-id: <uuid>           # 可选，回显用于追踪
```

`loopbackOnly` 为 true 时，agent 要求对端是 loopback。token 缺失或错误返回 `401`；对端不是 loopback 返回 `403`；协议修订版不受支持返回 `409` 与 `protocol/version-mismatch`。

agent 在**每个**响应上都声明自己的修订版：

```http
x-dsh-waypoint-server-protocol: 2
x-dsh-waypoint-agent-version: <AGENT_VERSION>   # dsh-waypoint-agent 包的版本
x-dsh-waypoint-request-id: <回显或生成>
```

`hostId` **不**作为响应头回显。它出现在 JSON 体里（`HostInfo`、`SessionSnapshot`），客户端按"自己拨的是哪台主机"把每台主机的缓存分开。

### 版本规则

- `PROTOCOL_VERSION = 2` 是唯一受支持的修订版。
- 不匹配是硬失败。没有静默降级。
- 客户端必须先调 `health` 并校验修订版，才能展示远端状态。
- agent 版本与 DSH 版本只是信息性的；兼容性闸门是协议修订版。

## 4. 信封

成功：

```json
{
  "ok": true,
  "protocolVersion": 2,
  "serverTime": "2026-10-18T08:23:39.352Z",
  "data": {}
}
```

失败：

```json
{
  "ok": false,
  "protocolVersion": 2,
  "serverTime": "2026-10-18T08:23:39.352Z",
  "error": {
    "code": "auth/invalid",
    "message": "invalid bearer token",
    "retryable": false,
    "details": {}
  }
}
```

## 5. 错误表

| 错误码 | HTTP | 含义 |
|---|---|---|
| `protocol/version-mismatch` | 409 | 对端的修订版缺失、格式错误或不受支持。`details: { clientVersion, serverVersion, supported }` |
| `auth/missing` | 401 | 没有 bearer token |
| `auth/invalid` | 401 | bearer token 错误 |
| `auth/forbidden` | 403 | `loopbackOnly` 为 true 而对端不是 loopback |
| `request/invalid` | 400 / 405 | 400：请求体、`limit`、游标或 host-id 头不合法。405：已知路径上用了错误方法，包括对只接受 POST 的路由发 GET |
| `request/too-large` | 413 | 请求体超过该路由上限（默认 `AGENT_REQUEST_BODY_BYTES` = 256 KiB；`session.prompt` 与 `command.execute` 是 12 MiB —— `AGENT_PROMPT_BODY_BYTES`），或冷会话扫描触及了上限。声明的 `content-length` 超限在读取前拒绝；分块体按已读字节在越过上限时停止读取 |
| `route/not-found` | 404 | 未知路径 |
| `workspace/not-found` | 404 | 该工作区 id 未在主机上注册 |
| `workspace/environment-not-found` | 404 | 该工作区默认环境 id 在主机环境存储中不存在。`details: { environmentId }`，与原生 `workspaceController.updateEnvironment` 同码 |
| `workspace/environment-resources-invalid` | 400 | 提交的文件夹列表为空、重复目录或含一个主机上不存在/非目录的新路径；`details: { resources }` 是调用方发来的整张列表，与原生 `updateEnvironment` 同码。列表未被写入 |
| `workspace/not-a-directory` | 404 | `POST /workspaces` 的路径在这台主机上存在但不是目录。`details: { path }`。不是 `request/invalid`：请求没有畸形，是那个位置放不下工作区 |
| `workspace/directory-unwritable` | 500 | 那条路径不存在、而主机也建不出它（权限或空间）。`details: { path }`。与上一条分开，因为下一步不同：一个要换路径，一个要让那个账号能在该位置写 |
| `session/not-found` | 404 | 会话既不在内存里也无法通过持久化解析出来 |
| `session/not-live` | 409 | 该会话不能作为活会话跟随或执行：`/sessions/:id/events` 与 `/sessions/:id/assistant-events` 会先经 `resolveLiveAgent` 尝试恢复冷会话，只有既不在内存里也无法恢复/加载时才答这个码。会先解析会话的写路由（`/commands/execute`、`/approval`、`/goals`、`/team`、`/queue`、`/rename`、`/working-directory` 等）在会话无法被这台主机拥有或恢复时同样答它。`POST /catalog/commands` 与 `POST /catalog/skills` 则按日志记录下来的 preset 与目录冷答，不唤醒会话 |
| `session/agent-busy` | 409 | 一次生成续跑被拒绝：没有失败的轮可续，或收件箱里已有输入、续跑会跳过它。`retryable: true` —— 那一轮结束后同一个调用就会成功。`details: { sessionId }`，消息是主机自己的句子 |
| `session/queue-item-not-found` | 404 | 队列里没有这个条目：它已经起了一个轮次，或被别人删掉了。`details: { sessionId, itemId }`。这是陈旧 dock 的普通答案，不是故障——浏览器已经按这个码分支 |
| `session/steer-unavailable` | 409 | 那个轮次不再接受 steer：条目在 `next-step` 里，或 Agent 已经不跑了。渲染与点击之间轮次结束不是用户的错 |
| `session/model-unavailable` | 400 | 选中的 provider/model 不在这台主机的目录里。`retryable: false`，`details: { provider, model }`；重发同一个选择不可能成功 |
| `session/title-invalid` | 400 | 主机的标题服务拒绝了这段文本（归一化后什么都不剩）。`details: { sessionId }`。请求体格式错误是 `request/invalid`：这个码说的是**标题**不可接受，不是请求 |
| `session/fork-unavailable` | 409 | 主机不肯切出请求的 fork：没有已完成的轮可切、`atSeq` 指向不存在的事件、或该组合没有 controller 方法。`details: { sessionId }`，消息是主机自己的句子（"no completed turn to fork from"）。请求体格式错误——`atSeq` 不是整数——是 `request/invalid` |
| `session/migration-required` | 409 | 源日志是更老的格式，而调用方未授权迁移它（`allowMigration: false`）。`details: { sessionId }`。它是自己的码而不是另一个 `fork-unavailable`：浏览器只对这一个给出"打开源会话完成迁移，然后 fork"，合并两者会把一个可操作的拒绝变成死胡同 |
| `subagent/unknown-provider` | 404 | 这台主机的组合里没有名为（`spawn`、`fork` 等）的 backend。`details: { sessionId, provider }`。有哪些 backend 是那个 profile 组合的属性，所以这个名字可以合法却仍然缺席；重试修不好 |
| `subagent/unsupported` | 501 | 这台主机完全起不了子 agent：没有 `subagents` 服务，或其运行时没有 start 方法。重新 provision agent 可修。`agent.info` 里也把它报成缺席，所以检查过能力的调用方根本不会发这个请求 |
| `subagent/refused` | 409 | 主机自己的子 agent 运行时拒绝了（深度或并发上限、重复的子会话、被替换的 provider、父会话不再活跃、子会话模型不支持图像输入、主机保留的激活回执已达上限），或撤销（teardown）无法完成。`details: { sessionId, provider?, childId?, reason? }`，消息是主机的句子，因为只有它能说清撞的是哪个限制。回执表满时 `reason` 固定为 `RECEIPT_LIMIT_REACHED`，主机在调用 `startActivation` 之前拒绝；调用方须等一个运行中的子会话结束或关闭后再重试 |
| `subagent/unknown-child` | 404 | 主机不持有那个子会话的激活，也没有它是终态的墓碑记录：它不是被这个进程启动的，或者进程重启后句柄随之消失。`details: { sessionId, childId }`。单独一个码，因为调用方的下一步与所有其他拒绝都不同——结果不可获得，所以不重试；`dispose` 收到它时，本地侧报 `subagent/release-unconfirmed`，不把"不知道"说成"已释放" |
| `subagent/not-resumable` | 409 | 被寻址的子会话不能接受续写：它是 one-shot，没有可恢复的 continuation state，或它的日志恢复失败。`details: { childSessionId }`；重发同一条消息不会成功 |
| `subagent/delivery-unavailable` | 409 | 子会话存在，但它的收件箱现在不能接收消息：正在 draining/closing 的激活、达到并发上限，或宿主机持久化失败。`details: { childSessionId }` |
| `subagent/attachment-invalid` | 400 | 图片准入失败或子会话的模型不接受图片。`details: { childSessionId }`；原因由宿主机自己的句子携带 |
| `subagent/unauthorized` | 403 | 被寻址的子会话不是路径中父会话的子会话（或不在同一条子会话树里）。`details: { childSessionId }`；协议层在调用宿主前就核对了这个关系 |
| `subagent/invalid-time-zone` | 400 | 浏览器提供的 `clientTimeZone` 既不是 UTC 也不是规范的 IANA 名称。`details: { childSessionId }`，消息是宿主机自己的句子 |
| `subagent/model-unconfirmed` | 409 | DSH 的子会话模型选择可能已经生效，但持久化未被确认。`details: { childSessionId, remoteCode? }`。不可重试，也不能假设旧模型仍有效；重新读取当前模型后再决定下一步。本地清除旧模型的 `pendingSelection`、标记不确定并报 `error.subagentModelUnconfirmed`，不恢复旧选择 |
| `subagent/model-unavailable` | 400 | 选型未通过宿主校验或对子会话不可用。`details: { childSessionId, remoteCode? }`；选择其他模型，不是成功的已选中回执 |
| `subagent/model-selection-unavailable` | 400 | 子会话正在关闭、排空或暂时无法持久化。`details: { childSessionId, remoteCode? }`；这次没有记录，稍后可重试 |
| `working-directory/invalid` | 400 | 拥有该会话的服务把路径判为不合法（空或格式错误）。请求体守卫对空字符串先答 `request/invalid`；这个码的存在是为了让服务自己的词汇原样传出去。`details: { sessionId, path }` |
| `working-directory/not-found` | 404 | 主机解析出的路径不存在，或不是目录。`details: { sessionId, path }` |
| `agent/not-ready` | 503 | agent 还没有绑定的 web 监听器。它在挂载期间抛出，所以客户端通常观察不到它作为响应出现 |
| `schedule/input-invalid` | 400 | 远端 Host 的 Schedule 规则校验拒绝了请求；`details` 保留 Host 自己的 `code`（如 `not_future`、`invalid_rule`），浏览器据此给出可操作的改正提示 |
| `schedule/target-archived` | 409 | Schedule 的目标 Session 已归档。`details: { sessionId }`；换目标或先取消归档，重试原请求不会成功 |
| `web/launch-url-unavailable` | 503 | 远端 DSH 没有通过 `webserver/entry-url` 发布启动令牌 URL。路由本身存在；调用方不打开登录页，而是报错并提示重装远端 agent |
| `workspace-file/not-found` | 404 | `files/*` 的目标不存在，或 stat 不到 |
| `workspace-file/not-regular-file` | 404 | 目标存在但是目录或其他非普通文件。`details.kind` 是 `directory` 或 `other` |
| `workspace-file/not-text` | 404 | `files/read` 解出的某一页里有 NUL 字节，所以它不是文本 |
| `workspace-file/not-directory` | 404 | 目标路径存在但不是目录（例如搜索或列举要求一个目录） |
| `workspace-file/too-large` | 413 | 目标文件或请求的读取范围超过本地/原生文件面上限。`details` 携带 `path` 与 `limit` |
| `workspace-file/outside-workspace` | 404 | 路径落在该工作区范围之外，原生文件面拒绝访问 |
| `workspace-file/search-failed` | 500 | 远端没有组合可调用的 `workspaceFiles.search`，或原生搜索服务失败且没有映射成更具体的文件错误 |
| `attachment/not-found` | 404 | `attachment.read` 指名的对象存储已经不持有。`ref` 不完整是 `request/invalid` —— 那是本插件的 bug，不是被裁掉的对象 |
| `directory/unreadable` | 404 | 一个目录列不出来：`directories?path=`，或 `files/search` 的根。搜索中某个**子树**不可读是另一回事——那次遍历仍会作答，带 `incomplete: true` |
| `git/unavailable` | 503 | 主机上启动不起 Git 可执行文件 |
| `git/rejected` | 400 | argv 里指名了被拒的选项、没有子命令，或子命令不在白名单里——这一切都发生在 spawn 之前 |
| `changes/unavailable` | 409 | 那个会话那一轮的变更摘要或比较不再（或尚不）可用 |
| `terminal/unavailable` | 409 | 终端、附件或远端会话不可用：未知/已关闭的终端、未知或已过期的 attachment、草稿镜像尚无远端会话。`POST /terminals/:id/close` 对未知 id 仍幂等接受 `{ "accepted": true }` |
| `terminal/error` | 500/429 | 原生终端控制器或控制通道失败；输入队列满时 agent 返回 429，由本地输入泵结束该 attachment |
| `terminal/limit-reached` | 409 | 远端原生控制器拒绝分配（会话或 Agent 终端配额已满）；details 携带原生的 `{ "limit": N }` |
| `session/projections-unavailable` | 409 | 远端 Host 读不了那次投影：profile 没有带 `projections` 方法的 `sessionController`，或读失败（消息是远端自己的句子，`details.sessionId` 与可选的 `details.reason` 带它自己的错误码）。远端根本没有该会话不是错误，回答是 `null` |
| `session/references-unavailable` | 409 | 远端 Host 读不了那次会话引用候选：profile 没有组合带可调用 `remoteExportCandidates` 的 `sessionReferenceResolver`，或解析器在列出候选时抛错（消息是远端自己的句子，`details.sessionId` 是**远端**会话 id）。远端的冷会话不是错误：路由通过 `sessionController.resolveAgent` 按 rc5 原生打开会话的路径 resume 它后返回候选；未知会话仍回答空候选列表 `{ "candidates": [] }` |
| `timeline/unavailable` | 409 | 远端 profile 没组合可写的 `timeline` 服务，或其服务没有可调用的 `edit` 方法。`POST /timeline/edit` 把它放在 `{ "ok": false, "error": … }` 的业务联合里以 HTTP 200 回答；本地桥在能力缺失或草稿请求发送前也能用同一个码命名条件 |
| `timeline/request-failed` | 500 | 请求到了远端 Timeline storage，被它自己的 Zod 校验、持久化要求或领域规则拒绝；消息是 Timeline 自己的句子。业务联合会话外同名的码让本地调用方能命名这个条件 |
| `timeline/forbidden` | 403 | Timeline 编辑需要调用方没有的 owner 权限；远端 `/timeline` RPC 通道对非 owner principal 回答它，bearer 鉴权的 agent 路由只在这个 storage 组合报告它时原样透传 |
| `forge/unavailable` | 503 | 远端 DSH Host 当前没有可用的原生 Forge 桥（`forgePanel`、`typertGateway` 或 owner peer 缺失），或原生 `forgePanel` 流无法打开；消息说明启用官方 Forge 套件并重启远端 DSH，或检查远端日志。原生业务拒绝不走这个码 |
| `internal` | 500 | agent 内部意外失败 |

上表就是完整的 `PROTOCOL_ERROR_CODES` 列表；客户端不认识的错误码按 `internal` 报告，所以新增一个是客户端可见的变更。

`retryable` 是提示性的。`isRetryableCode` 标记**三个**码：`agent/not-ready`、`internal`，以及 `session/agent-busy`（`packages/protocol/src/errors.ts`）。第三个是有意加进来的：远端未广告的模型一直不可用，换一个选择才可能恢复，所以 `session/model-unavailable` **不**可重试；而一次因收件箱忙被拒的续跑，在那一轮结束后就会变得可用，这正是"重试"对它的含义。该标志会一路带到本地插件供展示；本地插件并不据此分支——它的健康检查与隧道监视器在任何传输失败上安排有界重连。

## 6. 路由

读路由用 `GET`：

| 方法 | 路径 | 结果 |
|---|---|---|
| `GET` | `/health` | `HostInfo` |
| `GET` | `/host` | `HostInfo`（别名） |
| `GET` | `/workspaces` | `{ workspaces: RemoteWorkspace[] }` |
| `GET` | `/sessions` | `{ sessions: RemoteSessionSummary[] }` |
| `GET` | `/workspaces/:workspaceId/sessions/all` | `WorkspaceSessionsResult`（能力 `session.workspace-sessions`） |
| `GET` | `/workspaces/:workspaceId/sessions` | `{ sessions }`，已按该工作区过滤 |
| `GET` | `/workspaces/:workspaceId/environment` | `RemoteWorkspaceEnvironment`：`{ workspaceId, title, environment: { environmentId, resources, createdAt, updatedAt } }`；读主机 registry 的默认环境，未知工作区 `workspace/not-found`；能力 `workspace.environment` |
| `GET` | `/sessions/:sessionId?limit=N&from=M&includePending=1` | `SessionSnapshot`；带 `from` 是从该序号开始的前向一页，不带是最新一页；`includePending=1` 时支持 `session.snapshot-pending` 的主机尽力附带 `pending`，读取失败或未请求时省略该字段 |
| `GET` | `/sessions/:sessionId/events?cursor=N` | SSE；`event:` 是帧类型（`ready` / `event` / `heartbeat` / `end`） |
| `GET` | `/sessions/:sessionId/event-page?from=N&count=K` | `RemoteSessionEventPage`：`{ events, nextSeq, more }`；读取持久化日志的显式一页，`from` 缺省 0，`count` 缺省 `defaultSnapshotEvents` 并钳到 `maxSnapshotEvents`；无持久化日志答 `session/not-found`；能力 `session.event-page` |
| `GET` | `/sessions/:sessionId/assistant-events` | SSE 的 `event: assistant` 帧；只对可恢复的会话（否则 `session/not-live`） |
| `GET` | `/sessions/:sessionId/jobs` | SSE 的 `event: rows` 帧，携带完整名单（`{ "type": "rows", "jobs": [...] }`）；这条流没有自然结束 |
| `GET` | `/sessions/:sessionId/jobs/:jobId?from=N` | 单个 job 的 `event: opened` / `output` / `status` 帧；`status` 之后结束 |
| `GET` | `/web-url` | `{ path: "/?token=..." }` |
| `GET` | `/llm/catalog` | `ModelCatalogResult` —— 这台主机真正能路由到的 provider/model |
| `GET` | `/approvals/events` | SSE 先 `event: ready`，然后重放每个待决审批一帧 `event: request`，再以 `event: snapshot` 的 `{ pending: [...] }` 收尾，之后是新审批的 `request` 帧；另有 `event: heartbeat` 保活 |
| `GET` | `/questions/events` | SSE 先 `event: ready`，然后每个待决 `ask_user_question` 一帧 `event: request`，定时提问窗口关闭时一帧 `event: expired`，最后一帧 `event: snapshot` 收束重放，另有 `event: heartbeat` 保活 |
| `GET` | `/files/watch?path=...` | SSE 的 `event: file`，带 `{ kind: "ready" \| "change" }` |
| `GET` | `/directories?path=...` | `RemoteDirectoryListing` |
| `GET` | `/terminals?sessionId=…` | `{ terminals: RemoteTerminalInfo[] }`，远端原生控制器为该 Session 保留的整张名单（含远端 Agent 打开的终端） |
| `GET` | `/terminals/environment?sessionId=…` | `RemoteTerminalEnvironment`：当前远端目录与原生限制 |
| `GET` | `/terminals/shells?sessionId=…` | `RemoteTerminalShell[]`：远端发现并按优先序排列的 shell |
| `GET` | `/terminals/watch?sessionId=…` | SSE 的 `event: frame`，每帧是完整 roster 数组；原生 `watch` 的推送式名单 |
| `GET` | `/terminals/:id/retain?sessionId=…` | SSE 的 `event: frame`：首个 `{ "type": "retained" }` 后保持，取消流即释放 hold |
| `GET` | `/terminals/:id/attach?sessionId=…&attachment=…`（可选 `windowMaxBytes`、`windowFrameOverheadBytes`） | SSE 的 `event: frame`，原样转发原生 `TerminalFrame`：带真实 `screen` 的 snapshot（可含 `inputWindow`）、`output`、`state` 与 `ack`（可带 `read-only`/`not-running` refusal）。首个 `next()` 在写响应头前完成，未知终端或附件以 JSON 错误信封答 `terminal/unavailable` |
| `GET` | `/sessions/:id/pending` | `RemoteSessionPending`：队列两档与 plan 的只读投影；继续供显式刷新与旧 agent 回退使用 |
| `GET` | `/goals/activation-events` | SSE，`frame` 事件携带 `{ "type": "ready" }` 后每一条远端 `goal/activation-changed` 规范化为 `{ "type": "activation", "change": { "sessionId": "<远端会话 id>", "goal"?: { "id", "revision", "activation": "armed" \| "disarmed" } } }`；`goal` 缺席表示当前没有 goal。只读进程内 activation 边沿；能力 `session.goal-events`，远端未组合 `goals` 服务时不广告；不重放历史，客户端先用 `POST /sessions/:id/goals` 的 `op: "get"` 取当前值 |
| `GET` | `/sessions/:id/projections` | `RemoteSessionProjectionsValue`：远端 Host 的 `sessionController.projections` 原样回答（`{ "kind": "sequenced", "asOfSeq", "values" }`、`{ "kind": "migration-required", "values" }`，或远端无该会话时的 JSON `null`）。被动只读，不激活也不写会话；能力 `session.projections`。控制器没有 `projections` 方法或读失败时答 `session/projections-unavailable`（409），消息与 `details.reason` 保留远端自己的码 |
| `GET` | `/sessions/:id/subagents/:childId` | `SubagentObservation`：`{ state: "running" }`、`{ state: "settled", result: SubagentResultValue }` 或 `{ state: "failed", message }`；读取主机保留的激活，不再持有回执或墓碑时 `subagent/unknown-child`；能力 `subagent.control` |
| `GET` | `/schedule/catalog` | Host 的全部 Schedule 条目（`ScheduleCatalogEntry[]`），不激活目标 Session |
| `GET` | `/schedule/events` | SSE 的 `ready` / `changed` 帧；只表示注册表变了，不携带任务数据，另有 `event: heartbeat` 保活 |

写路由用 `POST` 加 JSON 体：

| 方法 | 路径 | 请求体 | 结果 |
|---|---|---|---|
| `POST` | `/sessions/:sessionId/jobs/:jobId/kill` | `{}` → `{ "accepted": true }`；由拥有作业的远端 `jobController.kill` 停止该作业；能力 `session.job-kill`，主机没有 `kill` 方法时不广告 |
| `POST` | `/workspaces` | `{ "path": "/abs/dir", "title"?: "…" }` | `RemoteWorkspace` |
| `POST` | `/workspaces/:workspaceId/rename` | `{ "title": "…" }` | `RenameWorkspaceResult`：`{ "workspaceId": "…", "title": "…" }` —— registry 接受的那个标题 |
| `POST` | `/workspaces/:workspaceId/environment` | `{ "resources": [{ "kind": "dir", "path": "/srv/a" }, …] }` | `RemoteEnvironmentValue`：`{ environment }`（主机存储的默认环境，新目录经主机 `realpath` 归一化）；调 `workspaceRegistry.environments.setResources`，空列表/重复目录/非目录答 `workspace/environment-resources-invalid`（`details.resources`），环境不存在答 `workspace/environment-not-found`；不改变任何 Session（下一回合采用新环境）；能力 `workspace.environment` |
| `POST` | `/workspace-resources/check` | `{ "resources": [...] }` | `RemoteEnvironmentCheckResult`：`{ unavailable: [...] }`，按输入顺序返回主机上当前不可用的目录；只读主机文件系统、不写记录，供对话框在保存前检查草稿列表；能力 `workspace.environment` |
| `POST` | `/workspaces/:workspaceId/delete` | `{}` | `DeleteWorkspaceResult`：`{ "deleted": true \| false }`；`false` 表示这个 id 早已未知，那是幂等答案而不是未命中 |
| `POST` | `/sessions` | `{ "workspaceId"?: "…", "cwd"?: "/abs/dir", "agentPreset"?: "…" }` | `CreateSessionResult` |
| `POST` | `/sessions/:id/model` | `{ "provider": "…", "model": "…", "reasoningEffort"?: "…" }` | `{ "accepted": true }`；主机路由不到时 `session/model-unavailable` |
| `POST` | `/sessions/:id/approval` | `{ "policy": "ask" \| "never" }` | `{ "accepted": true }`；冷会话会被 resume，因为策略是一条会话日志事件，agent loop 在下一步读它；能力 `session.approval` |
| `POST` | `/sessions/:id/preset` | `{ "preset": "…" }` | `AcceptedPreset`：`{ "preset": "…" }`，宿主 registry 接受并自行追加 `agent-preset/selected`；拒绝（例如会话已开始）保留宿主原句；能力 `session.preset` |
| `POST` | `/sessions/:id/prompt` | `{ "text": "…", "content"?: […], "mode"?: "queue" \| "steer", "requestId"?: "…" }` **或** `{ "continuation": true, "requestId"?: "…" }` | `{ "accepted": true }`。续跑不携带文本也不携带内容：它是 DSH 自己的"继续那个没有给出答案就结束了的轮"，没有可续的东西或已有输入排队时主机答 `session/agent-busy`。`requestId` 是**调用方自己的**提示身份，主机把它记成那条消息的 `source.rpcId`（见 [§13](#13-写面的保证) 的 `session.prompt-identity`）；不带时主机自己铸一个 |
| `POST` | `/sessions/:id/prompt` | `content` 部件形如 `[{ "type": "text", "text": "…" } \| { "type": "image", "data": "<base64>", "mediaType": "image/png", "name"?: "…" } \| { "type": "file", "data": "<base64>", "name"?: "…" }]` | `{ "accepted": true }` |
| `POST` | `/sessions/:id/cancel` | `{}` | `{ "accepted": true }` |
| `POST` | `/sessions/:id/fork` | `{ "atSeq"?: 42, "allowMigration"?: false }` | `ForkSessionResult`：`{ "sessionId": "…" }` —— **远端**子会话，调用方在回答本地 fork 之前先镜像它；主机不肯在那里切时 `session/fork-unavailable` |
| `POST` | `/sessions/:id/subagents` | `{ "provider": "fork", "label": "…", "prompt": [{ "type": "text", "text": "…" } \| { "type": "file", "data": "<base64>", "name"?: "…" } \| { "type": "image", "data": "<base64>", "mediaType": "image/png", "name"?: "…" }], "delivery": "parent" \| "caller", "name"?: "agent-1", "cwd"?: "/abs/dir", "agentPreset"?: "…", "maxDepth"?: 2, "outputSchema"?: { … } }` | `StartSubagentResult`：`{ "childId": "…", "name": "…", "messageId"?: "…" }` —— **远端**子会话，调用方在作答之前先镜像它；这台主机没组合该 backend 时 `subagent/unknown-provider`，运行时不可用或能力缺失是 `subagent/unsupported`。`file` 部件与 prompt 路由同样携带 base64 字节，主机用同一次 `fileUploads.admitForwardedFileReference`/`uploadStream` 准入，能力 `subagent.files`；`image` 部件携带 base64 与允许的 `mediaType`（`image/png`、`image/jpeg`、`image/webp`、`image/gif`），主机用 `attachments.admitPromptContent` 准入并把归一化引用交给子会话，能力为 `subagent.images`。回执表满且没有终态句柄可淘汰时在启动前答 `subagent/refused`（`reason: "RECEIPT_LIMIT_REACHED"`）；请求体上限 12 MiB（`AGENT_PROMPT_BODY_BYTES`） |
| `POST` | `/sessions/:id/subagents/:childId/dispose` | `{}` | `{ "accepted": true }` —— 是拥有它的主机上的 `activation.dispose()`，不是会话取消。对仍在表中的句柄执行 `dispose()`（终态句柄也可以）；终态回执被淘汰后只留有限的墓碑，命中墓碑仍答 `accepted: true`（无对象可释放）。撤销本身失败时 `subagent/refused`，既无句柄又无终态墓碑时 `subagent/unknown-child` |
| `POST` | `/sessions/:id/subagents/:childId/prompt` | `{ "requestId": "…", "delivery": "queue" \| "steer", "content": [{ "type": "text", "text": "…" } \| { "type": "file", "data": "<base64>", "name"?: "…" } \| { "type": "image", "data": "<base64>", "mediaType": "image/png", "name"?: "…" }], "clientTimeZone"?: "…" }` | `SubagentPromptReceipt`：`{ "messageId": "…" }`。`file` 部件由主机在自己的 `fileUploads` 上暂存（沿 `parentSession` 找到第一个 `origin !== 'subagent'` 的祖先会话，因为 `fileUploads` 拒绝子代理来源的会话），再把内容寻址引用以 `{ "type": "file", "attachment": { … } }` 交给宿主自己的 `subagents.prompt`，能力 `subagent.prompt-files`；图片由宿主自己的 `subagents.prompt` 准入。协议层先核对 `childId` 的持久父会话确实是 `:id`（不恢复冷子会话）；不符是 `subagent/unauthorized`，找不到子会话是 `subagent/not-resumable`。其余拒绝按 DSH 的码转发（`subagent/not-resumable`、`subagent/delivery-unavailable`、`subagent/attachment-invalid`、`subagent/invalid-time-zone`），取消映射为 `request/invalid`。请求体上限 12 MiB（`AGENT_PROMPT_BODY_BYTES`），能力 `subagent.prompt` |
| `POST` | `/sessions/:id/subagents/:childId/interrupt` | `{}` | `SubagentInterruptReceipt`：`{ "accepted": true }`——拥有子会话的主机上的 `subagents.interruptByUser`（同步方法的包装）。同样先核对父子关系，失败按子代理错误码转发；能力 `subagent.interrupt` |
| `POST` | `/sessions/:id/subagents/:childId/model` | `{ "provider": "…", "model": "…", "reasoningEffort"?: "…" }` | `SelectedModelResult`：`{ "selected": { "provider": "…", "model": "…", "reasoningEffort"?: "…" } }`。核对持久父会话后调用主机的 `subagents.selectModelByUser`，只在持久化确认后回答规范化的选择；能力 `subagent.model-selection`（只在运行时暴露该方法时广告）。取消的选型映射为 `request/invalid`；可能已生效但持久化未确认是 `subagent/model-unconfirmed`，选型被拒或不可用是 `subagent/model-unavailable`，暂时无法持久化是 `subagent/model-selection-unavailable`，各自的 `details` 带 `childSessionId` 与可选 `remoteCode`。普通 `session.model` 也返回规范化结果；客户端对普通 `session.model` 的旧 `{ "accepted": true }` 回执保留成功含义，并回填为请求中的选择 |
| `POST` | `/sessions/:id/archive` | `{ "stopActivity"?: true }`（默认 `true`） | `{ "accepted": true }` |
| `POST` | `/sessions/:id/unarchive` | `{}` | `{ "accepted": true }` |
| `POST` | `/sessions/:id/rename` | `{ "title": "…" }` | `RenameSessionResult`：`{ "title": "…" }` —— 主机按自己的归一化之后接受的标题 |
| `POST` | `/sessions/:id/working-directory` | `{ "path": "/abs/dir" }` | `RemoteWorkingDirectoryResult`：`{ "cwd": "…" }` —— 主机解析、校验并提交的标准目录 |
| `POST` | `/sessions/:id/message-feedback` | `RemoteMessageFeedbackPutRequest` 去掉 `sessionId`：`{ "messageId": "…", "rating": "positive" \| "negative", "note"?: "…", "category"?: "RemoteFeedbackCategory", "ifVersion": "…" \| null }` | `RemoteMessageFeedbackPutResult`：宿主自己的严格联合，`{ "ok": true, "value": item }` 或 `{ "ok": false, "error": { "code": "version-conflict", "current": item \| null } }` 等业务失败原样带回。未知字段透传。能力 `session.message-feedback` |
| `POST` | `/sessions/:id/message-feedback/delete` | `{ "messageId": "…", "ifVersion": "…" }` | `{ "ok": true, "value": { "absent": true } }` 或同样的业务失败联合。能力 `session.message-feedback` |
| `POST` | `/sessions/:id/feedback` | `{ "text"?: "…", "category"?: "…" }` | `{ "ok": true, "value": { "recorded": true } }` 或 `{ "ok": false, "error": { "code": "session-not-found", "sessionId": "…" } }`；宿主要求会话是活的，冷会话不 resume。能力 `session.feedback` |
| `POST` | `/timeline/edit` | 远端 Timeline 的 `editRequestSchema` 形状：`{ "sessionId": "…", "action": "priority" \| "annotate" \| "control" \| "delivery" \| "import" \| "remove", … }`，其中 `sessionId` 是**远端**会话 id | `RemoteTimelineEditResult`：`{ "ok": true, "value": <UserEditResult> }`（Timeline 自己的 `action` 判别联合原样带回）或 `{ "ok": false, "error": { "code", "message", "details"? } }`；两种结果都是 HTTP 200 的普通成功信封。`timeline/unavailable` 表示这台主机没有可写的 `timeline` 服务（或该服务没有可调用的 `edit`）；`timeline/request-failed` 表示远端 Timeline storage 拒绝了这次编辑，消息是它自己的句子。请求体原样透传给同进程 `ctx.get('timeline').edit(payload)`，agent 不改写 `sessionId`；能力 `session.timeline`（仅当 `timeline.edit` 是函数时才广告）。体上限 256 KiB（`AGENT_REQUEST_BODY_BYTES`） |
| `POST` | `/sessions/:id/goals` | `{ "op": "create" \| "edit" \| "pause" \| "resume" \| "complete" \| "clear" \| "block" \| "get", "objective"?, "maxGoalRounds"?, "ref"?: { "id", "revision" }, "reason"?: { "code", "message" } }` | `{ "op", "view"?: RemoteGoalView, "cleared"?: RemoteGoalRef }`；goal 服务自己的拒绝（`GOAL_*`）以 `internal` 加它的消息出现 |
| `POST` | `/sessions/:id/team` | `{ "enabled": true \| false }` | `{ "enabled": … }` |
| `POST` | `/sessions/:id/queue` | `{ "itemId": "…", "action": { "kind": "edit", "content": [{ "type": "text", "text": "…" }] } \| { "kind": "remove" } \| { "kind": "steer" } }` | `{ "accepted": true }`；条目已不在队列里是 `session/queue-item-not-found`，跑着的轮次不再收 steer 是 `session/steer-unavailable` |
| `POST` | `/attachments/read` | `{ "kind": "image", "ref": { "mediaType": "image/png", "bytes": 143563, "width": 870, "height": 627 } }` 或 `{ "kind": "file", "ref": { "name": "report.txt" } }` | `AttachmentReadResult`：`{ "data": "<base64>", "bytes", "mediaType"?, "name"? }`；缺字段是 `request/invalid`，对象被裁掉是 `attachment/not-found`（404），超过 `MAX_ATTACHMENT_READ_BYTES`（32 MiB，按引用自带的 `bytes` 先判）是 `request/too-large`（413）；能力 `attachment.read` |
| `POST` | `/catalog/commands` | `{ "sessionId": "…" }` 或 `{ "agentPreset": "…", "cwd": "/abs/dir" }`（两种形状互斥，草稿缺 `cwd` 是 `request/invalid`） | `{ commands: RemoteCommandDescriptor[] }`；能力 `session.catalog` |
| `POST` | `/catalog/skills` | 同样两种寻址形状 | `{ skills: RemoteSkillEntry[] }` |
| `GET` | `/catalog/events` | SSE，`event: frame` 事件携带 `{ "type": "ready" \| "changed" }` | 远端 Host 的 `commands/change` 与 `plugin-manager/changed` 合并后的失效通知；能力 `session.catalog-events` |
| `POST` | `/commands/execute` | `{ "sessionId": "…", "line": "/goal do X", "attachments"?: [{ "type": "image", … } \| { "type": "file", "data": "<base64>", "name"?: "…" }] }` | `{ "kind": "settled", commandId, result }` 或 `{ "kind": "unknown" }`（`unknown` 是准入未命中，不是传输错误）；带附件还要求 `session.file-attachment`；请求体上限 12 MiB（`AGENT_PROMPT_BODY_BYTES`） |
| `POST` | `/approvals/answer` | `{ "id": "…", "outcome": "allowed-once" \| "rejected" \| "cancelled" \| "unavailable" }` | `{ "accepted": true }`；`id` 非空、`outcome` 必为四值之一，否则 `request/invalid` |
| `POST` | `/questions/answer` | `{ "id": "…", "outcome": { "kind": "answer", "answers": [{ "id": "…", "selected": ["…"], "custom"?: "…" }] } \| { "kind": "delegated" } \| { "kind": "cancelled" } }` | `{ "accepted": true }`；`answer` 必须带非空 `answers`，`delegated`/`cancelled` 不得携带答案字段 |
| `POST` | `/files/stat`、`/files/list`、`/files/read`、`/files/bytes` | `{ "path": "/abs/path", "offset"?, "limit"?, "length"? }` | 文件或列表结果 |
| `POST` | `/files/search` | `{ "path": "/abs/root", "query": "…", "excludedPaths"?, "includeHidden"?, "respectGitignore"? }` | `RemoteFileSearchResult` |
| `POST` | `/file-references` | `{ "sessionId": "…", "query": "…" }` | `{ candidates: [{ "path": "…", "kind": "file" \| "directory" }] }` |
| `POST` | `/session-reference-candidates` | `{ "sessionId": "<远端会话 id>", "query"?: "<可选搜索文本>" }` | `RemoteSessionReferenceCandidatesResult`：`{ candidates: RemoteSessionReferenceCandidate[] }`，每项 `{ sessionId, label, mention, sameWorkspace, createdAt, displayTitle?, cwd? }`，由远端 `sessionReferenceResolver.remoteExportCandidates` 产生；带远端 `sessionId` 与规范 `mention`（`@[label](dsh-session:…)`）。经 `resolveReferenceAgent` 优先走 `sessionController.resolveAgent`，与 rc5 原生打开会话相同地 resume 冷会话后再作答（没有 `resolveAgent` 的宿主回退到 `ctx.agents.get`）；未知会话或解析器缺失/没有可调用 `remoteExportCandidates` 时回答空列表，解析器抛错或返回非数组时答 `session/references-unavailable`（409）。能力 `session.references` 仅当解析器带有可调用的 `remoteExportCandidates` 时广告；返回前裁剪到线上字段并丢弃不完整条目。`sessionId` 非空字符串、`query` 必须为字符串（缺省 `''`），否则 `request/invalid` |
| `POST` | `/git` | `{ "cwd": "/abs/dir", "args": ["status", "--porcelain=v2"], "env"?, "timeoutMs"? }` | `RemoteGitResult` |
| `POST` | `/workspace-changes/summary` | `{ "sessionId": "…", "turn": 3 }` | `RemoteWorkspaceChangesSummary` |
| `POST` | `/workspace-changes/diff` | `{ "sessionId": "…", "turn": 3, "index": 0 }` | `RemoteWorkspaceFileDiff` |
| `POST` | `/terminals?sessionId=…` | 原生 `TerminalCreateRequest`：`{ "id": "[A-Za-z0-9_-]{1,128}", "cols": 80, "rows": 24, "shellPath"?: "…" }` | `RemoteTerminalInfo`（含 `origin`/`control`/`error`/`agentReleased`/`sandboxMode`） |
| `POST` | `/terminals/:id/input?sessionId=…&attachment=…` | `{ "commands": TerminalInput[] }`：1–64 条原生 `write`/`resize`，每条带该 attachment 连续递增的 `sequence`，`write` 可带 `typed` | `{ "accepted": true }` 只表示已入该 attachment 的队列；接受或拒绝由同一 attachment 流上的 `ack`/`refusal` 帧表达 |
| `POST` | `/terminals/:id/rename?sessionId=…` | `{ "title": "…" }` | `{ "accepted": true }`；标题空白或超过 120 字符由原生控制器拒绝 |
| `POST` | `/terminals/:id/close?sessionId=…` | `{}` | `{ "accepted": true }`；等待远端原生控制器完成清理 |
| `POST` | `/terminals/:id/read-screen?sessionId=…` | 原生 `TerminalScreenRequest`：`{ "offset": 0, "count": 100, "maxBytes": 65536 }` | `RemoteTerminalScreenPage`：由原生 headless xterm 序列化的渲染文本 |
| `POST` | `/terminals/:id/activity?sessionId=…` | `{}` | `{ "activity": "idle" \| "busy" \| "unknown" }` |
| `POST` | `/terminals/:id/hand-back?sessionId=…` | `{ "confirmed": false \| true }` | `{ "outcome": "returned" \| "needs-confirmation" \| "unavailable" }` |
| `POST` | `/schedule/list` | `{ "active"?, "limit"?, "offset"? }` | `{ items, shown, total, limit, offset }`，按 Host 自己的排序 |
| `POST` | `/schedule/view` | `{ "id": "…" }` | `ScheduleCatalogEntry`，或 `{ id, code: "schedule_not_found" }` |
| `POST` | `/schedule/history` | `{ "id": "…", "limit": 1..100, "before"? }` | 一页递送记录，或 `schedule_not_found` / `delivery_cursor_not_found` |
| `POST` | `/schedule/create` | `ScheduleCreateRequest`：`title`、`prompt`、`timing`、可选 `target` | `ScheduleCatalogEntry`；`timing` 原样交给 Host 的 Schedule 服务校验 |
| `POST` | `/schedule/edit` | `{ "id", "action": "update", "patch", "expectedUpdatedAt"? }` 或 `{ "id", "action": "delete" }` | 更新后的条目、`{ id, deleted: true }`、`schedule_not_found` 或 `schedule_conflict` |
| `POST` | `/schedule/run` | `{ "id": "…" }` | 提交后的条目、`schedule_not_found` 或 `schedule_execution_pending` |
| `POST` | `/schedule/delete-inactive` | `{}` | `{ deleted }`：这个 Host 删掉了多少个 ended 任务 |
| `POST` | `/schedule/delivery-limits` | `{}` | `{ newSessionIntervalSeconds }` |
| `POST` | `/sessions/:sessionId/forge-panel/call` | `ForgePanelRequest`：`{ "method": "<FORGE_PANEL_METHODS 中的 call 类方法名>", "args": { … } }`；`args` 不含 `sessionId` | HTTP 200 的 `ForgePanelOutcome`：原生成功 `{ "ok": true, "value"?: … }`（原生 `void` 省略 `value`，原生 `null` 是 `{ "ok": true, "value": null }`），原生失败 `{ "ok": false, "error": { "code", "message", "details"? } }` 保留原码与原文；请求形状、未知方法、类别不符、未认证、超限或损坏响应仍是 waypoint 的普通 `RemoteProtocolError`；能力 `forge.panel`，远端原生桥不可用答 `forge/unavailable`（503） |
| `POST` | `/sessions/:sessionId/forge-panel/watch` | 同上的 `ForgePanelRequest`，但 `method` 必须是 `stream` 类（`follow`、`changesLens`） | 首帧在写响应头之前拉取：成功后是 SSE，每条 `event: frame` 的 data 是一帧原生 JSON，按 `heartbeatMs` 发 `: heartbeat` 注释保活，`no-store`；首帧前原生拒绝是 HTTP 200、`application/json` 的 `{ "ok": false, "error": { … } }`，客户端抛 `ForgePanelNativeFailure`；首帧后的原生异常、流结束或请求取消只关闭响应，不写自定义错误帧、不重试 |
| `POST` | `/sessions/:sessionId/worktree/call` | `WorktreeUiRequest`：`{ "method": "<WORKTREE_UI_METHODS 中的 call 类方法名>", "args": { … } }`；`args` 不含 `sessionId` | HTTP 200 的 `WorktreeUiOutcome`：原生成功 `{ "ok": true, "value"?: … }`（原生 `void` 省略 `value`，原生 `null` 是 `{ "ok": true, "value": null }`），原生失败 `{ "ok": false, "error": { "code", "message", "details"? } }` 保留原码与原文；请求形状、未知方法、类别不符、未认证、超限或损坏响应仍是 waypoint 的普通 `RemoteProtocolError`；能力 `session.worktree`，远端原生桥不可用答 `worktree/unavailable`（503） |
| `POST` | `/sessions/:sessionId/worktree/watch` | 同上的 `WorktreeUiRequest`，但 `method` 必须是 `stream` 类（`follow`） | 首帧在写响应头之前拉取：成功后是 SSE，每条 `event: frame` 的 data 是一帧原生 JSON，按 `heartbeatMs` 发 `: heartbeat` 注释保活，`no-store`；首帧前原生拒绝是 HTTP 200、`application/json` 的 `{ "ok": false, "error": { … } }`，客户端抛 `WorktreeUiNativeFailure`；首帧后的原生异常、流结束或请求取消只关闭响应，不写自定义错误帧、不重试 |
| `POST` | `/bundles/ensure` | `{ "bundle": "forge" \| "timeline" }`，键来自 `MANAGED_REMOTE_BUNDLES` | `ManagedBundleEnsureResult`：`{ "status": "ready", "changed" }`、`{ "status": "restart-required", "changed", "restartReason" }`、`{ "status": "manually-disabled", "changed": false, "site": "bundle"\|"row", "message" }` 或 `{ "status": "unavailable", "changed", "reason", "message" }`（`reason` 为 `manager-unavailable`、`bundle-missing`、`bundle-incompatible`、`native-failed`、`runtime-missing`、`preferences-unreadable`）。只调用远端原生 `pluginManager` 的 `listBundles` / `setBundleEnabled`（及可选只读 `listPlugins`），远端 agent 不重启自己；未知 bundle 键、包名或多余字段为 `request/invalid` |

### Schedule 的合并视图与逐任务归属

远端 Host 的 Schedule 仍是它自己的注册表：隧道路由只透传管理调用，不把任务复制进这台机器的注册表。浏览器把 `ctx.remote.schedule` 的方法在本地包一层（`packages/local-plugin/src/client/schedule-merge.ts`）：`catalog` 合并本机与所有已连接且支持 `schedule.manage` 的 Host，`create` 按目标的镜像 Session 或镜像锚点目录决定属于哪台 Host，带合成 id（`waypoint-remote-schedule:<host>:<task>`）的 view/history/edit/run 走所属 Host，普通 id 原样交给原装实现。`deleteInactive` 先清远端、成功后才清本机；`deliveryLimits` 取各注册表的最大值。合成 id 里的 Session 引用由 Host 侧路由器（`packages/local-plugin/src/remote/schedule.ts`）映射成本地镜像 id。远端任务的变化通过 agent 的 `/schedule/events` 流回到本机，转发为 `schedule/changed`，浏览器的原装管理器据此重新读取合并后的目录。

能力 `schedule.manage` 与 `schedule.events` 只在 Host 真正组合了 Schedule 服务时才被广告。缺任一能力的远端不会出现在合并结果里；对它的管理调用以 `mirror/unsupported` 拒绝，而不是伪装成本地任务。`schedule/input-invalid` 与 `schedule/target-archived` 由远端 Schedule 服务产生，经本地失败信封的 `details.remoteCode` 保留，让浏览器原装界面继续按 Host 的校验码给出改正提示。

`workspaceId` 与 `cwd` 互斥。一次提示要么带非空 `text`，要么带至少一个非文本的 `content` 部件——`image` 与 `file` 都算，且在有它们时 `text` 可以为空。提示**不携带模型选择**：`provider`/`model`/`reasoningEffort` 一旦出现在这个请求体里就会被拒（`request/invalid`），因为远端一看到它们就会再跑一次选模型，等于让每条消息重新定一次模型。模型是会话自己的状态，只由 `session-model` 路由写入。 `requestId` 必须是非空字符串：空串或非字符串会被拒绝（`request/invalid`），因为它会被记成 `source.rpcId` 然后什么也匹配不上，读起来就是"主机把这条提示弄丢了"。请求体上限默认 `AGENT_REQUEST_BODY_BYTES`（256 KiB），`session.prompt` 与 `command.execute` 是 12 MiB（`AGENT_PROMPT_BODY_BYTES`，含 base64 附件）；超限返回 `request/too-large`。未知路径返回 JSON 的 `route/not-found` 信封。

已知路径上用错方法返回 `405` 加错误码 `request/invalid`。这覆盖"对只接受 POST 的路由发 GET"、"对读路由发 POST"，以及任何不是 `GET` 或 `POST` 的方法。于是客户端可以依赖方法检查，而不必把超时当成一种可能的答案。

HTTP 写面能创建会话与工作区、提交提示、取消一轮、重命名会话与工作区注册、为原生文件树与预览读文件、为转发的附件做上传准入，以及为远端原生终端控制器代理创建、输入、resize 等操作。文件读是只读的；终端面——`POST /terminals`（让远端会话所在主机分配终端）与 `POST /terminals/:id/input` 都算——能到达远端账户的 shell，两者由同一个 bearer token 把关。终端走代理不改变 token 等价于远端 shell 的事实。本地界面的文件与终端流量走既有的 SSH 隧道，本地插件不为单次操作新开 SSH 连接。

终端路由只做原生控制器的代理，所有终端 id 都限定在远端 Session 内，因此**每条终端路由都必须带 `sessionId`（远端会话 id）查询参数**；attach/input 还必须带本地生成的 `attachment` 标识。agent 用远端 Session 的 live Agent 调 `typertGateway.invoke` / `stream`（或对 `readScreen`/`inspectActivity`/`handBack` 这些未 `@Remote` 的公开方法直调 `terminalController`），并把原生 `TerminalFrame`（含 `ack`、`refusal`、带真实 `screen` 的 `snapshot` 与 `inputWindow`）原样转发。终端创建只接受 `id`、`cols`、`rows` 与可选的 `shellPath`（见下）；工作目录由远端 Session 的当前目录决定，标题由原生控制器分配，`rename` 才改标题。

每个 attachment 对应一个原生 attachment：本地 Host 为浏览器每次 attach 生成 UUID，把浏览器 uplink 的命令按顺序批量 POST 到该 attachment；远端 agent 把它压入仅属于该 attachment 的 uplink 队列，交给原生 `attach`。原生为每条命令回 `ack`（写入/清空输入预算）或带 `refusal` 的 `ack`；第二个 attachment 建立时原生向旧流发送 `writable: false`，旧流的输入得到 `read-only` refusal。任何 input POST 失败都由本地输入泵 abort 整条 attachment，不重放未确认命令；重连使用新的 attachment 与从 1 开始的新序列。

`POST /terminals?sessionId=` 只接受原生 `TerminalCreateRequest` 的字段 `{id, cols, rows, shellPath?}`：`id` 必须匹配 `[A-Za-z0-9_-]{1,128}`，`cols`/`rows` 为整数，`shellPath` 必须来自该会话 `shells` 所发现的集合（原生控制器再次校验，拒绝为 `request/invalid` 或原生错误码）。`GET /terminals/environment` 返回当前远端目录与原生限制（`maxInputBytes`、`maxBufferedBytes`、`maxCols`、`maxRows`、`scrollback`）；`GET /terminals/watch` 与 `GET /terminals/:id/retain` 是原生流。`GET /terminals/:id/attach` 的首个 `next()` 在写响应头前完成，因此未知/已关闭终端仍以 JSON `terminal/unavailable` 报告，而不是 200 加一个非法帧；随后流内错误以关闭载体表达。

终端能力名是 **`terminal.native`**，仅当三项原生服务 `typertGateway`、`connection.browserPeer`、`terminalController` 都存在时才广告；客户端只在看到它时使用镜像终端路由，缺少时以本地化错误明确拒绝，不回退本地终端。

### 受管可选套件的维护路线与能力

受管套件的键集合是 `MANAGED_REMOTE_BUNDLES`（`forge`、`timeline`）。`POST /bundles/ensure` 只接受该集合的 `bundle` 键，不接受包名、安装 spec 或命令；结果与可用性如下。

### 镜像 Forge 面板：窄委托与原生错误保真

`FORGE_PANEL_METHODS`（`packages/protocol/src/forge.ts`）是唯一允许转发的原生 `forgePanel` 方法表，每项给出线方法名、`call` 或 `stream` 类别以及除 `sessionId` 外的线字段顺序；表的长度与完整名单以该常量为准，不写进本页。只收录业务首参在生成 descriptor 里是 `sessionId` 的方法；全局或 URL 寻址的原生方法留给本地原生实现。`callForgePanel` 与 `watchForgePanel` 只按表内方法与类别发请求，`ensureManagedBundle` 只调固定的 `/bundles/ensure` 并发送来自 `MANAGED_REMOTE_BUNDLES` 的受管键：没有通用 gateway 透传、任意 namespace、任意服务名、任意包名或任意 backend URL。

请求体是 `ForgePanelRequest`；顶层 `args` 里出现 `sessionId` 即 `request/invalid`，远端会话 id 只来自路径。信封只校验 JSON 可表示与形状（`isForgePanelRequest`、`isForgeJsonValue`），未知字段、类型与业务规则留给远端原生网关的严格 codec，结构化值原样通过。远端 `NativeForgeBridge`（`packages/remote-agent/src/forge.ts`）用 `typertGateway.invoke` / `stream` 以 `namespace: 'forgePanel'` 与该进程的 owner peer 调用原生控制器，把 `sessionId` 与其余线字段一起填入生成参数；每次调用动态读取活服务，桥不可用时路由答 `forge/unavailable`（503），能力 `forge.panel` 也不广告。流取消只中止这次 native stream 与 HTTP 响应，不触发 `cancelWorktree` 或 `stopCreation`。

原生失败是业务结果而不是 waypoint 协议错误：一元调用返回 `{ ok: false, error }`，流首帧前的拒绝返回 HTTP 200 的 JSON 拒绝（客户端抛 `ForgePanelNativeFailure`）；两条路径都进入本地 `RemoteForgePanels`（`packages/local-plugin/src/remote/forge.ts`），被重建成 DSH Gateway 认得的原生形状（`name: 'RemoteError'`、`isDSHRemoteError: true`、原 `code`、`message`、`details`），浏览器因此仍按 `forgePanel/*` 原码分支。只有不是原生调用结果的故障才由本地适配器抛出 `waypoint/forge-unavailable`（`ForgeUnavailableError`，`details.reason` 为 `not-connected`、`capability-missing`、`ensure-not-ready`、`transport-failed` 或 `materialize-failed`，并带 `details.retryable` 与当次插件 UI 语言的可操作 `message`）；它绝不冒充原生码。传输断线、坏帧与未转换的协议错误仍是协议错误。

连接期的调用方是本地 `ManagedBundleEnableCoordinator`（`packages/local-plugin/src/remote/bundle-enable.ts`）；远端 `ManagedBundleEnsurer`（`packages/remote-agent/src/bundles.ts`）的 `ready` 对 Forge 要求原生桥可调用且 `worktrees` 存活，对 Timeline 要求 `timeline.edit` 为函数。`manually-disabled` 来自远端 agent 的 `$DSH_HOME/waypoint-agent/managed-bundles.json` 台账，`site` 为 `bundle`（套件本身关闭）或 `row`（被要求的插件行关闭），`changed` 为 `false`；自动 ensure 不覆盖这一用户选择。是否调用以及 `restart-required` 时是否执行每显式连接周期至多一次的主机级有界重启，由连接协调器按该主机生效的 `autoProvision` 与 `remoteStart` 决定（[configuration.md](../usage/configuration.md)）。能力 `bundles.ensure` 只表示 agent 理解路线，不等于原生管理器可用；原生缺失在调用时返回 `manager-unavailable`。Timeline 的按需 ensure 只在本地转发 `/timeline/edit` 时触发，每周期至多一次且不重启（[session-adapters.md](session-adapters.md)）。

`/files/stat` 回答一个路径**是**什么：`type` 是 `file`、`directory` 或 `other`，`version` 是每种类型的鲜度令牌，`bytes` 只在普通文件上出现——这里不为目录定义大小，为目录报 `st_size` 会诱使调用方去分页读它。`type` 在线上是必需字段；缺少它的响应被协议校验拒绝，适配器不会探测目录或把它读成 `file`。`read` 与 `bytes` 仍以 `workspace-file/not-regular-file` 拒绝非普通文件，因为读器确实读不了目录。

### 镜像 worktree UI：窄委托与原生错误保真

rc.1 把 worktree 生命周期从 `forgePanel` 移到 Session 寻址的 `worktreeUi` 命名空间。`WORKTREE_UI_METHODS`（`packages/protocol/src/worktree.ts`）是唯一允许转发的原生 `worktreeUi` 方法表，每项给出线方法名、`call` 或 `stream` 类别以及除 `sessionId` 外的线字段顺序；表的长度与完整名单以该常量为准，不写进本页。`follow` 是唯一的流方法，`worktreeCleanup(sessionId, revision)` 的 `revision` 是除 Session 外的唯一字段；所有方法的首个线参数都是 `sessionId`，由路由从路径填入，`args` 里出现 `sessionId` 即 `request/invalid`。`callWorktreeUi` 与 `watchWorktreeUi` 只按表内方法与类别发请求，没有通用 gateway 透传、任意 namespace 或任意服务名。

请求形状校验沿用 Forge 的口径：只校验 JSON 可表示与形状（`isWorktreeUiRequest`、`isWorktreeUiJsonValue`），未知字段、类型与业务规则留给远端原生网关的严格 codec。远端 `NativeWorktreeUiBridge`（`packages/remote-agent/src/worktree.ts`）用 `typertGateway.invoke` / `stream` 以 `namespace: 'worktreeUi'` 与该进程的 owner peer 调用原生控制器，把 `sessionId` 与其余线字段一起填入生成参数；每次调用动态读取活服务，桥不可用时路由答 `worktree/unavailable`（503），能力 `session.worktree` 也不广告。流取消只中止这次 native stream 与 HTTP 响应，不改变远端 worktree 状态。

原生失败是业务结果而不是 waypoint 协议错误：一元调用返回 `{ ok: false, error }`，流首帧前的拒绝返回 HTTP 200 的 JSON 拒绝（客户端抛 `WorktreeUiNativeFailure`）；两条路径都进入本地 `RemoteWorktreeUiPanels`（`packages/local-plugin/src/remote/worktree-ui.ts`），被重建成 DSH Gateway 认得的原生形状（`name: 'RemoteError'`、`isDSHRemoteError: true`、原 `code`、`message`、`details`），浏览器因此仍按 `worktreeUi/*` 原码分支。只有不是原生调用结果的故障才由本地适配器抛出 `waypoint/worktree-unavailable`（`WorktreeUiUnavailableError`，`details.reason` 为 `not-connected`、`capability-missing` 或 `transport-failed`）；它绝不冒充原生码。传输断线、坏帧与未转换的协议错误仍是协议错误。镜像草稿上的 `follow`、`revisit`、`worktreeBases` 与 `requestWorktree` 先进入与 Forge 共用的 `materializeBlank` 单飞（`remoteSessionForWorktreeUi`），其余五个控制动作（`cancelWorktree`、`stopCreation`、`retryWorktree`、`restoreWorktree`、`continueInProject`）在草稿上以 `mirror/unsupported` 拒绝，`worktreeCleanup` 草稿返回 `null`。归档回执只活在内存里，宿主断开即清空。

`/files/search` 回答文件面板的搜索框，直接调用远端 Host 的 `workspaceFiles.search`，因此继承 rc5 的 ripgrep、ignore 文件、隐藏路径、VCS 排除与符号链接语义；agent 只提供合成的 `workspaceRoot`。结果仍带**两个独立**标志：`truncated` 表示匹配列表撞上上限，`incomplete` 表示遍历提前停下。客户端**不得**把停下的遍历渲染成"没有结果"。`/files/watch` 使用 `fs.watch` 事件流，`ready` 后只发送真实变化；`fs.watch` 无法初始化时返回 `workspace-file/watch-unsupported`。

`/file-references` 用远端自己的 `fileReferences` provider 回答 `@` 补全菜单，而它是**独立路由**而不是 `/files/search` 的一种形态，这是刻意的：搜索是一次带调用方 `includeHidden`/`respectGitignore` 开关的有界遍历，而引用查询是一个前缀查询，有自己的候选上限和逐行 `file`/`directory` 分类。把一端翻译成另一端会把 provider 的规则搬进客户端。`query` **原样**携带——查询可以为空（那是菜单的初始态），任何在此处的归一化都是在调用方的机器上决定一个远端前缀是什么意思。冷的远端会话——日志在主机上但 Agent 未绑定的那种，重启之后的常态——答 `candidates: []`，与远端 Web UI 显示的一致；没组合 provider 的主机答 `request/invalid`，因为在那里给空列表等于对一棵没人看过的树做断言。

## 7. 审批

`GET /approvals/events` 先发 `ready`，然后每个待决审批一帧 `request`，重放完成后发 `snapshot` 帧（`{ "type": "snapshot", "pending": ["…"] }`），此后才是新审批的实时 `request`。每帧携带远端会话 id、工具名、可选的调用 id/原因，以及本地化的展示文本。本地插件把它转发进本地 `approval/request` 瀑布，再把决定 POST 到 `/approvals/answer`。

**两侧同时显示不改变这条流的形状。** 宿主机在认领后把同一个请求同时交给本地桥与自己的 UI 作答者，先答者胜；这条协议仍然是"认领一个 id、答一个 id"。反方向同样只有日志一条路径：浏览器先答时，宿主机把决定写进会话日志，镜像靠重放 `approval/decided` / `tool/result` 关掉本地卡片，没有单独的下行帧。`snapshot` 的 `pending` 是宿主当前仍持有的审批 id；不在其中的本地卡片由桥关闭，不替人作答。审批只有本地流附着时才由桥认领；没有本地流时让位给 `next()`，由远端 UI 作答。

## 7.1 提问

`GET /questions/events` 是 `ask_user_question` 的对应流：`ready`，然后每个待决提问一帧 `request`，在有跟随者连上时重放。每帧携带远端会话 id、工具调用 id，以及问题本身（id、文本、可选的 detail/header/options/multi-select，以及提问主机的展示 `intent`）。

与审批相比有三处差异是承重的。

**流的存在本身就是能力。** 只有当至少一条流附着时 agent 才认领一个问题。没有跟随者时它调 `next()` 并把问题留给远端 Web UI，因为一个被认领却没人听的提问会把那一轮白白停到超时。同一条规则也解释了版本错配：老插件从不打开这条流，所以升级后的 agent 行为与之前完全一样。

**关闭的窗口是被宣告的，不是留着的。** 一个定时提问到达死线时会产生一帧 `expired`，携带该问题的 id 与原因，agent 随即丢掉它的记录。此后该问题无法再经这个桥回答：DSH 的迟到回复路径需要精确的那个活的 `Agent`，而那一轮继续之后它就被注销了。报告关闭让本地卡片能带着解释收起，而不是接受一次会被拒绝的提交。

**重放以 `snapshot` 结束。** `{ "type": "snapshot", "pending": ["…"] }` 在每次连接的重放末尾写一次，写在那之后所有重放的 `request` **和**所有重放的 `expired` 之后，并列出这台主机仍持有的问题——没有就是空数组。它存在是为了上面两种帧都表达不了的那一种状态：一个在没有任何桥附着时关掉窗口的提问，会以墓碑的形式重放，但墓碑表有界且只在内存里，所以 agent 重启就清掉它，而一次比它 TTL 更久的断连也会熬过它。此后重连的桥对该问题既看不到 `request` 也看不到 `expired`，于是它上一条流留下的卡片还在等一个没人会读的答案。一张卡片的 id 不在 `pending` 里、且没有被刚结束的重放标为 expired，恰好就是这种情况。

这条流只用协议修订版本身的门禁，每个请求仍必须满足 [§3](#3-认证与协商) 的修订版检查。读不懂该帧的旧客户端会在它上面抛 `request/invalid` 并结束自己的流（`RemoteAgentClient.followQuestions`）；明确失败比静默丢掉 `snapshot` 好。agent 由插件 provision，每当 `health.agentVersion` 不同就重装。

**一个问题 `id` 在单个 agent 进程内唯一。** 桥只用 id 指名一个问题——`expired` 与 `snapshot` 都不携带会话——因为远端的到期来源就是这样键控的：服务一侧的过期墓碑以 id 为键，经 `questionExpiries()` 暴露并以 `onQuestionExpired(id, reason)` 通知订阅者，帧无法指名一个它不知道的会话。因此每个接收方都按主机**和** id 双重作用域，绝不只看 id：一个在机器之间被复制的会话日志，或两个 SSH 别名指向同一台机器，都会给两台主机同一个 id 而双方都没错。生产者不得在第一个提问仍待决时复用 id。扩大这个作用域是一次帧变更而不是客户端修复：墓碑要携带会话、两种帧都要指名它，镜像的等待表也要按 `(host, session, id)` 键控。

**一次拒绝有三种形态。** `POST /questions/answer` 接受 `{ "id": "…", "outcome": … }`，其中 outcome 是：

| `outcome.kind` | 含义 |
|---|---|
| `answer` | `answers` 恰好给每个问题各一个答案；远端用它解析工具调用 |
| `delegated` | 没有任何镜像能展示这个问题，所以远端应回落到它自己的界面 |
| `cancelled` | 卡片被关闭或等待被中止；工具调用以取消失败 |

`delegated` 存在是因为"本地没有镜像"与"用户拒绝了"是两件不同的事。把前者报成后者等于告诉模型一个人拒绝了一个没人见过的问题。

线上**刻意没有** `wait` 字段。一个 `timed: true` 的等待会让本地客户端去附着**那台** Host 的 `userQuestions` 服务所拥有的前台等待流，而它从没听说过远端调用；因此倒计时留在远端，卡片按阻塞式渲染。

## 8. 主机身份

```ts
interface HostInfo {
  hostId: string          // 客户端给的逻辑 id（可选头）或 "local"
  hostname: string
  platform: string
  arch: string
  dshVersion: string
  agentVersion: string
  home: string            // 远端 DSH home
  loginShell?: string     // POSIX 登录 shell；老 agent 上缺席
  startedAt: string       // ISO-8601
  protocolVersion: number
  capabilities: AgentCapability[]
  workspaceCount: number
  modelBaseUrl?: string | null          // provider 基址，绝不是 key
  modelKeyConfigured?: boolean          // 远端是否已存在模型 API key
  modelKeyFingerprint?: string | null   // 那个 key 的 SHA-256，仅用于漂移检测
  modelRouteIds?: string[]              // 活 registry 实际发布的 provider id
}
```

`hostId` 是客户端侧的身份。agent 把它用在诊断与 JSON 体内的缓存隔离上，从不作为响应头回显。`modelRouteIds` 是"实际生效了什么"的读回：agent 列出它活的模型 registry 所发布的 provider id，于是客户端可以拿它和自己要求的 overlay 对比，而不必等到一次提示失败才发现 `--patch` 被拒。字段是必需的，缺少它的响应会被拒绝；空数组是合法报告，表示当前没有可比较的已发布路由。

## 9. 工作区

```ts
interface RemoteWorkspace {
  workspaceId: string
  path: string
  title: string
  sessionIds: string[]              // 计入的会话减去已归档的
  archivedSessionCount: number      // 主机归档了多少个
  createdAt: string
  updatedAt: string
}
```

这是远端 registry 的投影。会话成员资格就是远端 `ctx.workspaceRegistry` 报出来的东西；本地客户端从不按 cwd 合成成员资格——既不拿会话的 `cwd` 与工作区根比较，也不为"主机留在所有工作区之外的会话"编一个桶。

归档从不碰持久化账目，所以 `sessionIds` 保留它的位置：投影报未归档的账目，`archivedSessionCount` 报差额。字段在线上是必需的；缺少它的响应会被拒绝，而不是渲染成未报告或零。

## 10. 会话

```ts
interface RemoteSessionSummary {
  sessionId: string
  workspaceId: string | null
  cwd: string | null
  createdAt: string
  live: boolean
  eventCount: number | null
  origin?: 'subagent'      // 仅 subagent 会话出现
  parentSession?: string   // subagent 会话的父会话 id
}
```

agent 从工作区 registry 加上不在任何工作区里的持久化会话（以 `workspaceId: null` 报告）列出会话。`live` 表示该会话在远端进程内存储里。`eventCount` 来自活的存储，或持久化快照的廉价元数据。subagent 会话以 `origin: "subagent"` 与它们的 `parentSession` 报告，这样客户端能把它们挡在普通工作区列表之外。

一次列表还在旁边携带主机的归档集合，即 `archivedSessionIds`：

```ts
interface ListSessionsResult {
  sessions: RemoteSessionSummary[]          // 已归档的会话不在这里
  archivedSessionIds: string[]              // 能力：session.archive-list
}
```

这些 id 之所以要传，是因为**远端归档集合是权威**：列表本身仍把已归档会话排除在外，而插件同步时把集合里的会话视为不可镜像，并删除已有影子；从列表消失的会话同样删除影子。在远端 UI 取消归档后，该会话重新出现在列表里，下一次同步从远端快照新建影子。集合在线上是必需的；连接中的 agent 不报它时，`sessions()` 以 `error.agentOutdated` 拒绝，镜像不会把"不知道"读成"什么都没归档"。

设置页的工作区浏览使用独立的只读路由 `GET /workspaces/:workspaceId/sessions/all`（能力 `session.workspace-sessions`，旧 agent 不广告时设置页显示更新提示而不是发请求）。它按一个工作区的原始 `sessionIds` 账目返回该工作区的**全部**会话（未归档 + 远端已归档），并用 `archived` 标记状态；未归档在前、已归档在后（组内按创建时间降序）：

```ts
interface RemoteWorkspaceSession {
  sessionId: string
  title?: string          // 最新一条非空 session/title；读不到时省略
  createdAt?: string      // 持久化快照头；缺失时省略
  cwd: string | null
  origin?: 'subagent' | 'side' | 'rewind'
  parentSession?: string
  archived: boolean
}

interface WorkspaceSessionsResult {
  workspaceId: string
  path: string
  title: string
  sessions: RemoteWorkspaceSession[]
}
```

标题由远端只读地读取该会话日志里最新一条非空 `session/title`；单条标题或快照头读取失败只省略该字段。未知工作区答 `workspace/not-found`。这个端点不创建影子、不改归档状态、不参与周期对账。设置页的正常会话「归档」按钮经 host API 调 `archiveWorkspaceSession`（远端 `session.archive` 成功后再删除本地影子），已归档会话「取消归档」经 `unarchiveArchivedSession`（远端 `session.unarchive` 成功后再按需挂载影子）；两条路径都不写本地归档集合。

### 快照

```ts
interface SessionSnapshot {
  hostId: string
  sessionId: string
  cursor: number          // 下一个期望的序号
  live: boolean
  workspaceId: string | null
  cwd: string | null
  events: RemoteSessionEvent[]
  truncated: boolean
}
```

- `limit` 默认为 agent 的 `defaultSnapshotEvents`（500），且永不超过它的 `maxSnapshotEvents`（2 000）。两者都是配置键，各自以 10 000 为界，所以这里的数字是默认值而不是协议常量。
- `from`（可选，非负安全整数，按闭区间起点解释）改变取页方向。**不带 `from`** 时，快照装的是**最新**一页，更早的事件被省略且 `truncated` 为 true；`limit` 表示这一页最多包含多少条最新事件。
- **带 `from`** 时，快照装的是从 `from` 开始向后的最多 `limit` 条事件，按 seq 升序；本页之后还有事件不算截断，下一轮用新的 `from` 接着取。`cursor` 仍是整份日志末尾的下一个序号，不是本页末尾；`truncated` 只在首条返回事件的 seq 大于 `from`（请求起点已不在远端可读窗口内）时为 true。
- `from` 大于等于日志末尾时返回空 `events`、真实的 `cursor` 与 `truncated=false`；`from` 不是非负安全整数时返回 `request/invalid`。
- 消息事件在 Host 事件携带时保留 `surfaceOp` 与 `sourceEventSeqs`。原生镜像用这份元数据把远端日志重放进本地 `Session` 而不丢失界面位置。
- 冷会话经 `sessionPersistence` 读；活会话经它的内存快照读。
- `cursor` 是整份远端日志的下一个序号，不是最后一个事件的序号，也不是前向分页模式下的页尾。

快照或流里的每个事件都是这个形状：

```ts
interface RemoteSessionEvent {
  seq: number
  type: string
  time: number            // epoch 毫秒
  data: JsonValue
  // 可选的界面位置，从 Host 事件复制而来，用于原转写重放。
  surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number }
  // 这条消息引用的更早的界面事件。
  sourceEventSeqs?: number[]
}
```

Host 事件不携带 `surfaceOp` 与 `sourceEventSeqs` 时它们被省略。

### 事件流

`GET /sessions/:id/events?cursor=N` 返回 SSE。帧是带 `event:` 名的 JSON 负载：

```text
event: ready
data: {"type":"ready","hostId":"example-host","sessionId":"s-1","cursor":3,"live":true}

event: event
data: {"type":"event","cursor":4,"event":{"seq":3,"type":"turn/start","time":...,"data":{...}}}

event: heartbeat
data: {"type":"heartbeat","cursor":4,"time":...}

event: end
data: {"type":"end","cursor":4,"reason":"session-closed"}
```

规则：

- 第一帧永远是 `ready`。
- agent 从 `cursor` 起重放缺失的后缀，然后流转实时事件。
- 重复事件被过滤；一个向前的空洞以 `reason: "error"` 结束流，客户端必须重新取快照。
- 心跳让中间层不会因空闲而超时断开。
- 流是投影；附着或重放它从不执行工具调用。写只经上面那些显式 POST 路由发生。
- `cursor > session.seq` 以 `request/invalid` 拒绝；一个陈旧但合法的游标会重放。

#### 每条流的保活与缓存策略

每条 SSE 流的保活和缓存由它自己的用途决定：

| 流 | `retry:` | 保活 | 缓存 |
|---|---|---|---|
| `/sessions/:id/events`、`/sessions/:id/assistant-events` | `retry: 5000` | 无——日志本身就是心跳 | `no-store` |
| `/approvals/events`、`/questions/events` | 无 | 每 `heartbeatMs` 一帧 `event: heartbeat`，`data: {}` | `no-cache` |
| `/schedule/events` | 无 | 每 `heartbeatMs` 一帧 `event: heartbeat`，`data: {}` | `no-store` |
| `/catalog/events`、`/goals/activation-events`、`/files/watch`、`/sessions/:id/jobs`、`/sessions/:id/jobs/:jobId`、`/terminals/watch`、`/terminals/:id/retain`、`/terminals/:id/attach`、`/sessions/:sessionId/forge-panel/watch` | 无 | 每 `heartbeatMs` 一条 `: heartbeat` 注释 | `no-store` |

`heartbeatMs` 默认 15 000，可配（1 000–300 000）。这张表里的每一个间隔都来自它：`openSseStream` 的 `intervalMs` 是必填参数（自身就是心跳的流必须显式声明 `keepalive: 'none'`），新增一条流不能默默沿用硬编码值。`retry:` 只在客户端拥有重连、并且自己就会重连的地方发送；审批流与提问流不发，因为重连上来的桥必须重放并核对，而不是接着一个游标往下读。**每条路由**的每个响应——不只是流——都带 `x-content-type-options: nosniff`，并且默认带 `cache-control: no-store`。**流是唯一的例外**：`openSseStream` 会用 `cache-control: <cache>, no-transform` 覆写它，`cache` 默认 `no-cache`，所以上表里显式声明 `no-store` 的那几条流最终才带 `no-store`，审批流与提问流带的是 `no-cache`。

### 10.1 游标规则

游标是下一个期望的 `seq`。`EventCursor`（在 `@dsh-waypoint/protocol` 里）给出：

- `applied`：`seq === cursor`；
- `duplicate`：`seq < cursor`（忽略）；
- `gap`：`seq > cursor`（需要快照修复）。

本地镜像重放远端事件时用同一套游标规则。

## 11. Git 桥

`/git` 在远端主机的执行世界里跑一次 Git，好让本地 Host 的 Forge 面板能描述镜像工作区的检出，而不是描述那个空的本地锚点。它的响应形状贴近 Host 自己的 subprocess 结果，足以做一个直接替换：收集到的 stdout/stderr、退出码，以及一个由调用方映射到它自己的 `lossy` 读的 `truncated` 标志。

**它不是通用远端执行，也不是权限边界。** agent 在这台主机上已经暴露了完整 PTY，所以想跑任意命令的调用方根本不需要这条路由。白名单买到的是对**误用**的保护——不是容器化。它覆盖 Forge 面板需要的只读 plumbing，加上 worktree 服务与变更记录器需要的写操作，于是一个失误会在 spawn 之前失败，而不是产生一个令人意外的副作用。为什么它不能当权限边界，见下面各条。

- argv 按 Git 自己的方式解析：先是全局选项，然后是子命令。`-c`、`--config-env`、`--work-tree`、`--git-dir` 与 `--no-optional-locks` 可以出现在子命令之前并被转发，因为它们承载真实语义——`core.quotePath=false` 让 diff 里的路径保持 UTF-8 而不是 C 引号转义，`--work-tree` 指名 worktree `reset` 作用的那份检出。`args[0]` 必须在子命令白名单里，覆盖只读 plumbing（`status`、`diff`、`log`、`show`、`rev-parse`、`show-ref`、`for-each-ref`、`ls-files`、`merge-base`、`cat-file`、`config`、`hash-object`、`check-ref-format`，……）加上面板提供的写操作：worktree 服务与变更记录器的（`worktree`、`reset`、`add`），以及状态面板的提交/合并/分支按钮（`commit`、`merge`、`checkout`、`restore`、`clean`、`init`）。`status` 与 `diff` 会刷新 index，所以 agent 钉住 `GIT_OPTIONAL_LOCKS=0` 让那次刷新不落盘。写的那一半**不**"安全"，说它安全就是不诚实：`reset --hard` 与 `clean -fdx` 经这条路由能到真实检出，和在旁边的终端里敲一模一样。被挡在外的是一类没有面板提供的操作——发布或改写共享历史（`push`、`rebase`、`filter-branch`）以及任何 fetch。
- 这个白名单**不是安全控制**，文档里也这么写。agent 在同一台主机上已经提供完整 PTY，而一个仓库自己的 `.git/config` 就能通过一次普通 `git diff` 运行程序（`.gitattributes` 规则加 `filter.<name>.clean`），所以收窄 argv 买不到任何容器化。它存在是为了把失误变成清晰的错误而不是意外的副作用，这也正是 Host 各服务实际发送的一切都被接受的原因。
- 因此 `-c` 与 `GIT_*` 是被转发而不是被收窄。`--ext-diff`、`--textconv` 与 `--output` 在 argv 里任何位置都被拒：前两个把比较交给仓库配置的程序，第三个把结果写进文件。`--no-index` 被接受——Awesome HUD 面板用 `git diff --no-index --numstat /dev/null <path>` 数一个未跟踪文件的行数，并把它加进自己的 `check-ignore` 自检；拒绝它会让那个面板对任何含一个未跟踪文件的镜像工作区整份快照报"git status could not be read"。拒绝不是优雅的：调用是 reject 而不是回答一个退出码，所以一个没人接受的参数代价是调用面板的整个刷新。这段请当成一条"面板在镜像工作区上报 git 失败时就去复核"的断言——错误会点名那个参数，而调用方就是装着的那个面板。
- 一次调用被限两次：`timeoutMs` 钳到 30 000 ms（默认 10 000），收集输出钳到 8 MiB 并把结果的 `truncated` 标志置位。超时会杀掉子进程并把结果的 `timedOut` 置为 `true`，否则为 `false`；那是调用方区分"死线 Kill"与"请求被取消"的唯一办法——两者都以 `exitCode: null` 到达。字段是必需布尔值，缺少它的响应被协议校验拒绝。
- `env` 只丢描述**客户端**那台机器的条目（`PATH`、`HOME`、`TMPDIR`、`USERPROFILE`，……），理由是功能性的：Windows 路径对 Linux shell 没有意义，留着会让 Git 找不到自己的 helper。其余全部保留，包括 Forge 面板用来关掉仓库 diff 过滤器的 `GIT_CONFIG_KEY_n` overlay。

`/workspace-changes/summary` 与 `/workspace-changes/diff` 服务原生**变更文件**卡片。它们按**远端会话 id 加轮次**寻址，而不是按路径：摘要活在远端进程里，本地镜像在追加那个宣告事件之前先把它取回来，好让卡片首帧就有数据。摘要不持久化；`diff` 按该摘要里的文件序号按需往返。

两条路由都需要 `git.exec` / `workspace.changes` 能力。缺少能力时以 `error.agentOutdated` 拒绝；请求失败或超时让宣告事件记为跳过并留下占位，不改报成"没有卡片"。

## 12. Web URL 与启动令牌

`/web-url` 返回远端 DSH origin 上的根路径加恰好一个非空 `token`。DSH 没有发布启动链接时，路由答 `503 web/launch-url-unavailable`，不返回裸 `/`。本地插件把 origin 改写成自己的隧道，并返回一个同 host 的 handoff 地址（`ssh/handoff.ts`，目标路径与令牌在 fragment 里），由该页跳转到隧道 origin：浏览器对跨 host 的首次导航标 `Sec-Fetch-Site: cross-site`，DSH 的栅栏会在认证前拒绝，而同 host 文档发起的跳转是 `same-site`。该路径含一个短时效启动令牌；本地插件从不记录也不存储它。

## 13. 写面的保证

- 每个写路由都由与读相同的 bearer token 加 loopback 检查认证。
- `session.create` 加入一个既有工作区或一个显式的远端目录；它绝不创建远端 DSH 工作区 registry 之外的任意本地路径。
- `session.prompt` 提交文本与内容块，**不携带** `provider`/`model`：模型是会话自己的状态，由 `session.model` 单独写入。带模型字段的提示会被拒（`request/invalid`），因为远端一旦看到它们就会再跑一次选模型，等于让每条消息都重新定一次模型。文件读与终端输入是独立认证的端点；文件面是只读的，而终端面能到达主机 shell。审批走专用的审批流，本地界面的决定被 POST 回这个 agent。一次提示仍可能让远端 DSH agent 在远端 sandbox 与审批策略下用它自己的工具。
- `session.prompt-identity` 无条件广告，且**不**折进 `session.prompt`：它承诺的是主机把调用方给的 `requestId` 记成那条消息的 `source.rpcId`，而不是自己铸一个。缺少这一项时若不预先拒绝，客户端会在看到成功响应后永远等不到自己的 id 回来，回声气泡一直挂在真消息旁边；所以客户端必须在**发出提示之前**看到这一项，缺它就拒绝（`mirror/unsupported` + `error.agentOutdated`）。镜像转发时携带调用方给的同一个 id：主机把重复的 request id 当成同一次请求，这正是重发不会变成第二条提示的原因；一次模型选择被拒不会触发提示重发，因为提示不携带选择。
- bearer token 授予会话写能力、对远端账户能读的任意文件的读访问，以及在远端主机上的一个登录 shell。把它当秘密对待，把 agent 留在 loopback 上。
- `session.cancel` 只取消一个既存活会话的当前轮。
- `session.archive` 与 `session.unarchive` 是一对，本地插件只向同时广告两者的主机转发 `session.archive`。已归档会话在恢复之前不跑任何模型步骤，所以没有回头路的远端归档会把远端会话困在归档集合里。插件只替换 `workspaceRegistry.archiveSession`：远端归档成功后由镜像服务删除本地影子，不写 DSH 的本地归档集合；插件不安装 `unarchiveSession` 替换，侧栏的取消归档只服务普通本地会话。设置页工作区里的 **Archive** 按钮调 `archiveWorkspaceSession`：先请求远端 `session.archive`，成功后再删除对应本地影子（并报告 deleted/none/failed）；**Unarchive** 按钮调 `unarchiveArchivedSession`：先请求远端 `session.unarchive`，成功后再用 `ensureRemoteSession` 从远端快照新建影子；远端失败则不改本地。`session.unarchive` 只把 id 从归档集合里移除——它不授予任何新写面，且对未归档的会话是幂等的。浏览一个工作区的全部会话另需 `session.workspace-sessions`（见 §10）。
- `session.rename` 单独广告而不是成对，因为没有可配对的另一半。它的回退是**拒绝**而不是本地重命名：只写进投影的标题会被下一条重放的 `session/title` 覆盖，所以调用方会被告知"改名成功了"，然后看着它消失。本地插件因此在转发前自己单独检查这一项能力，缺它以 `mirror/unsupported` + `error.agentOutdated` 拒绝，**两侧都不写**；主机未连接是另一个答案（`host/not-connected`，可重试），两者必须分开，因为主机没有健康文档时能力查询同样答"没有"。只有已物化镜像走 `POST /sessions/:id/rename`：宿主按自己的规则归一化并接受标题，重放的 `session/title` 更新镜像；插件空白草稿不提供改名，原生空白行与普通本地会话由 DSH 原装 `rename` 处理（见 [session-adapters.md](session-adapters.md#10-分类表之外的入口与现行边界)）。
- `session.working-directory` 单独广告，它的回退是拒绝而不是本地写：拥有该会话的主机解析路径、校验它、再追加 `workspace-root/change`，而一个无法转发它的客户端必须让这次变更失败，而不是在本地提交一次。被提交的变更还会往远端对话里注入一条 `working-directory` 用户提示；镜像按模型输入丢弃本地注入，于是两侧都不显示重复气泡。
- `session.approval` 只在主机组合出一个带 `setPolicy` 的审批服务时才广告。策略是 agent loop 在下一步读的一条会话日志事实，解释这次变更的提示被注入远端对话——镜像会把它重放出来。一个把策略记在本地镜像里的做法会显示一个这台主机从未采纳的策略，而门面又会吞掉那条提示。
- `session.fork` 只在主机自己的 controller 有 `fork` 方法时广告，而路由的 `atSeq` 用的是**这台主机**的事件编号。子会话在这里创建——从这份日志切出、用源会话的 preset 组合、挂到源会话的工作区——回复是它的远端 id。持有一份镜像投影的调用方必须先翻译自己的边界再发送；一个对重放做 fork 的调用方会造出一个本机没人能跑的子会话。两种拒绝**不可**互换，因为浏览器按 `SessionForkError.rpcError.code` 分支：`session/migration-required` 会带着把该会话作为动作的"打开源会话，然后 fork"提示，而 `session/fork-unavailable` 只报告缺失的已完成轮。镜像把两者都用结构性的 `isDSHRemoteError` 标记重新抛出，因为 Host Gateway 只为那种形状保留 code。
- `subagent.start` 只在主机有 `subagents` 服务 **且** 暴露 `startActivation` 时广告。子 agent 属于拥有其父对话的进程——DSH 把它绑到活的父 Agent，用那份日志 seed 一个 `fork` 子会话，并在那个执行世界里跑子会话的工具——所以子会话在这里创建，这一侧在镜像的父会话之下镜像它。活的父 Agent 与调用方的 signal 留在本地：父会话以会话 id 旅行，这台主机通过每个会话作用域写都用的同一个 `resolveLiveAgent` 解析它，那也是唤醒冷父会话的东西。一个这个 profile 从未组合的 backend 是 `subagent/unknown-provider` 而不是笼统失败：没有重试能修它，有用的答案是"那台主机装的是另一套"。
- `subagent.files` 单独广告，**不**并入 `subagent.start`：两者回答的问题不同。提示里可以有 `file` 部件，字节与 prompt 路由走同一次 `fileUploads.uploadStream` 准入（同样沿父链选子树中第一个普通祖先会话暂存，因为 `fileUploads` 拒绝 `origin: 'subagent'` 的会话），而子会话的第一条消息是 `ContentBlock`，只能引用那次准入存下的**引用**（不是 prompt 路由引用的 receipt——receipt 是 `sessionController.prompt` 才解析的线上凭据）。只有这个独立名字能让客户端在**发送之前**拒绝该文件，而不是等 start 拒绝其中的字节。它同时要求主机有 `fileUploads`：没有那个服务就没有准入。
- `subagent.images` 同样单独广告，因为它说的是另一条准入路径：`image` 部件以 base64 与媒体类型旅行，主机把它交给 `ctx.attachments.admitPromptContent`，子会话的内容块引用那次调用铸造的**归一化**引用。两条路径不合并：文件走 `fileUploads.uploadStream` 得到内容寻址引用，图像走附件准入得到归一化引用，一个主机可以只有其中一条。没有 `attachments`（或它没有 `admitPromptContent`）的主机不广告这一项，客户端据此在发送前以 `error.agentOutdated` 拒绝。
- `subagent.control` 与 `subagent.start` 一起广告（要求主机既组合 `subagents` 服务又暴露 `startActivation`），它说的是这台主机**保留 start 创建的那个激活**。那个句柄是两个动词唯一存在的地方：`result` 是 DSH 计算出的契约值（最后一段非空 assistant 内容、一个暂存的 `structured` 负载、一个在 teardown 时决定的停止原因），`dispose` 关闭**那个激活**。两者都无法从 Session id 恢复，而会话取消不是替代品——DSH 拒绝为已经结束的子会话取消。所以结果是**被观察**的（`running` / `settled` / `failed`）而不是从镜像日志重新推导，而一个不再持有 receipt 的主机答 `subagent/unknown-child`：结果不可获得，调用方必须把它看作失败而不是一个编出来的值。
- `subagent.receipt-lifecycle` 与 `subagent.start`、`subagent.control` 一起广告（同样要求 `subagents` 服务暴露 `startActivation`）。它承诺主机的回执表**只淘汰终态句柄，并在真正启动前为运行中的激活预留容量**：总保留上限仍是 256（运行中、启动中、终态合计），已结算或已由调用方关闭的终态回执按最旧优先淘汰，运行中与启动中的句柄永不淘汰；表满且没有终态可淘汰时，`POST /sessions/:id/subagents` 在调用 DSH `startActivation` **之前**答 `subagent/refused`（`reason: 'RECEIPT_LIMIT_REACHED'`），不会先创建再丢句柄。终态句柄被淘汰后其位置记入独立的进程内墓碑（最多 1024 个，最旧先丢）：`observe` 仍答 `subagent/unknown-child`，重复 `dispose` 仍被接受，因为 DSH 对已结束激活的释放本来就是幂等空操作。主机重启会丢失整张表与墓碑，这是写进文档的事实。没有这一能力的旧 agent 在 `subagent.control` 下仍会按最旧优先淘汰运行中的句柄，所以本地插件在转发 start 前单独要求这一能力，缺失时以 `mirror/unsupported` + `error.agentOutdated` 拒绝并提示重装。
- `subagent.prompt` 与 `subagent.interrupt` 各自在 `subagents` 服务暴露对应方法时广告：一个正在运行的子会话的收件箱与当前轮次只存在于拥有它的进程里，本地提示会往本机收件箱里塞一段远端驱动的对话。转发时父会话以 id 旅行，协议层先核对父子关系，再调用宿主自己的 `prompt`/`interruptByUser`；`prompt` 的图片准入由宿主完成。`subagent.prompt-files` 只在 `subagents.prompt`、`fileUploads` 与 `attachments.admitPromptContent` 都存在时广告：续写的 `file` 部件由主机在子会话树的普通祖先会话上经 `fileUploads.uploadStream` 暂存为内容寻址引用再交给 `subagents.prompt`，因为 `subagents.prompt` 只透传引用而不暂存字节。它与 `subagent.files` 分开，因为只广告启动文件准入的旧 agent 仍会拒绝续写里的 `file` 部件。`subagents.selectModelByUser` 是用户权限入口：能力 `subagent.model-selection` 只在运行时暴露该方法时广告，与能否 prompt/interrupt 独立。主机核对父会话归属后调用它，成功回执是持久化确认后的规范化选择；`subagent/model-unconfirmed` 表示可能已生效而并非干净拒绝。旧运行时未暴露该方法也仍能接受剩余子代理控制。
- `session.message-feedback` 与 `session.feedback` 各自在 `messageFeedback`（`put`/`delete`）与 `sessionFeedback`（`record`）服务组合时广告：反馈是会话日志事实，日志的主人是宿主机。写入的结果联合原样回来（业务失败不是抛错），镜像重放 `feedback/message-put` 与 `feedback/message-delete` 时把 `data.sessionId` 改写成自己的本地会话 id，否则本地折叠会把这些记录当成别的会话的。
- `session.references` 只在远端组合了带可调用 `remoteExportCandidates` 的 `sessionReferenceResolver` 时广告。`@` 会话提及候选属于宿主机的会话索引：镜像本地索引里只有带本地 `session-<uuid>` id 的影子会话，选中一条会把本地 id 编进 `dsh-session:` 提及并发给远端，而远端 pre-step 读不到那个源会话。因此镜像经 `POST /session-reference-candidates` 用**远端**会话 id 询问拥有该会话的宿主，候选与规范 `mention` 原样返回、不做任何翻译；本地适配器对草稿镜像、未广告该能力的宿主、宿主机端口缺失或读取失败一律回答空列表，绝不回退到本地影子候选。远端路由经 `resolveReferenceAgent`（`packages/remote-agent/src/reference-agent.ts`）优先走 `sessionController.resolveAgent`，与 rc5 原生打开会话相同地 resume 冷会话后再列出候选，只有没有 `resolveAgent` 的宿主才回退到 `ctx.agents.get`；未知会话与未组合解析器的 profile 都回答 `{ "candidates": [] }`。
- `forge.panel` 只在远端同时有原生 `forgePanel` 控制器、`typertGateway` 与 `connection.browserPeer` 时广告。它表示镜像会话的 Forge 面板可以被寻址，不承诺某个工作树当前可编辑；后者由原生 `ForgePanelState.worktree` 逐次回答。实际可调用哪些方法只以 `FORGE_PANEL_METHODS` 为准，三类 Forge 路由见 §6。
- `session.worktree` 只在远端同时有原生 `worktreeUi` 控制器、`typertGateway` 与 `connection.browserPeer` 时广告。它表示镜像会话的 worktree UI 可以寻址；实际可调用哪些方法只以 `WORKTREE_UI_METHODS` 为准，两条路由见 §6。归档回执（`worktreeCleanup`）在远端归档成功后临时保留，宿主断开连接时清空，不在本地保存 worktree 清单或阶段状态。

## 14. 镜像会话状态：goal、Team 模式、job、工作目录与待发输入

五项会话作用域的事实属于跑那段对话的进程，而镜像会话只持有一份重放：当前 goal、Team 模式选择、后台 job 名单、生效的工作目录，以及**待发输入**（收件箱里的队列，加上尚未在 pre-step 提交的一次 plan 选择）。待发输入有一半（plan 的 `pending`）**从不进日志**，只在那个进程的内存里，所以它无法靠重放得到，只能读。这正是 `session.pending` 存在的理由——也是为什么它包含一条读路由而不是只有转发。其余事实在这台主机上都已作为按会话寻址的 Remote 命名空间或服务存在（`goals`、`agentTeams`、`job`、`workingDirectory`），而镜像会话的 Agent 是本地门面——所以没有这些路由，本地服务就会作答、写进本地投影，而真正在干活的那台机器什么都不知道。

| 路由 | 能力 | 远端写者 |
|---|---|---|
| `POST /sessions/:id/goals` | `session.goals` | `ctx.goals.<op>`，它会追加 `goal/change` |
| `POST /sessions/:id/goals`（`op: "get"`） | `session.goal-read` | 无写者：答的是 `ctx.goals.get(agent)` 此刻的视图，调用方只取其中的 `activation`——goal 本身的状态永远来自本地重放 |
| `GET /goals/activation-events` | `session.goal-events` | 远端 Host 的 `goal/activation-changed` 规范化为 `RemoteGoalActivationFrame`（`ready` 后每边一条 `activation`）；只转发进程内 activation，不重放历史，客户端从 `op: "get"` 取当前值。远端未组合 `goals` 服务时不广告 |
| `POST /sessions/:id/team` | `session.team` | `ctx.agentTeams.setEnabled`，它会追加 `team/mode` |
| `GET /sessions/:id/pending` | `session.pending` | 无（读）：`agent.inbox.nextTurn`/`nextStep` 与 `ctx.planMode.get(agent)` |
| `GET /sessions/:id?includePending=1` | `session.snapshot-pending` | 无（读）：snapshot 响应尽力附带 pending；失败或缺省时省略 `pending`，snapshot 本身仍成功 |
| `POST /sessions/:id/queue` | `session.queue` | `ctx.sessionController.updateQueue`，它会自己 splice 那个收件箱 |
| `GET /sessions/:id/jobs`、`GET /sessions/:id/jobs/:jobId` | `session.jobs` | `ctx.jobController.list`/`follow`，从远端 registry 流出 |
| `POST /sessions/:id/working-directory` | `session.working-directory` | `ctx.workingDirectory.set`，它会追加 `workspace-root/change` |

- **重点在写者，不在值。** 这些路由每一条都终结于一次向远端会话日志的追加；镜像像重放任何其他事件一样重放那次追加，于是本地投影、goal 横幅与 job 面板保持正确，且没有第二个写者要对账。
- **读那一条只为一个字段存在：`activation`。** 它是宿主进程内的状态，重放永远折成 `disarmed`（这是本地 round driver 不把镜像当可驱动的依据），所以横幅要判断该显示 Resume 还是 Pause，只能问宿主。它**不**读 goal 本身：goal 的状态由本地重放投影，永远不从这条路由取——那是第二读者，而两个读者不一致时没有任何东西能仲裁。它单独占 `session.goal-read` 而不是搭 `session.goals` 的便车，因为缺读能力没有诚实的回退（把 `activation` 猜成 `disarmed` 会让 Resume 按钮一直挂着），所以缺少该能力时必须明确拒绝。
- **`get` 的空答案是答案。** 宿主当前没有 goal 时答 `{ "op": "get" }`，`view` 缺席。把它当成畸形帧就把"宿主没有 goal"变成了传输失败，调用方会保留它正想替换掉的旧值。
- **目录变更由它的拥有者决定。** 主机把请求的路径相对会话自己的目录解析（相对路径在那里解析，不在这里），校验它指名一个已存在的目录，然后才提交。主机没有的路径答 `working-directory/not-found`；两侧都不写。
- **Agent 是被解析的，不是被接收的。** 每个 handler 拿一个会话 id，并通过 `sessionController.resolveAgent`（在没有它的版本上回退到 `ctx.agents.get`）解析活的 Agent，因为 goal 与 Team 服务检查的是**实例身份**，一个从线上重建的值永远满足不了。
- **队列是那条例外。** 另外四项都是「转发一次写、重放它追加的事件」；队列不行，因为它当前的状态里有一部分还没有事件可以重放。所以除 `GET /pending` 外，snapshot 还可在 `includePending=1` 时把这次远端读取合并进同一轮询；`pending` 缺省表示未请求或读取失败，不表示空队列（空队列是显式的空数组）。它有三条纪律：合并读取失败只省略字段，独立读取失败只记 debug，都不影响跟随（新鲜度可以丢，追赶不能停）；写永远不本地落（一个只在本地成功的编辑，正是它要消除的分叉）；本地的每次读取代次保证迟到的旧响应不能覆盖新答复。
- **打不开的 job 流要大声失败。** 第一帧在 SSE 头写出之前就被拉取，所以"这台主机没有 job controller"或"没有这个 job"是 JSON 失败；一条打开了又没发帧就关掉的 SSE 会读成"job 已结束"。
- **job id 是外来的。** `jobId` 指名远端 registry 里的一个 job，由被转发的名单本身携带。`job.kill` 转发到 `POST /sessions/:id/jobs/:jobId/kill`（能力 `session.job-kill`），由宿主的 `jobController` 停那个 id；本地从不对本地进程发信号。宿主没有 `kill` 方法时不广告该能力，调用方在发送前拒绝。
- **未分类的命名空间会被宣告。** 本地插件读自己的 `typert` registry，把自己分类表没覆盖的命名空间记进日志，于是一次长出新的 Remote 表面的 DSH 升级在启动时可见，而不是静默默认成本地。分类本身在 `packages/local-plugin/src/remote/surface-manifest.ts`，并按 Agent、Session/请求 id 与直接寻址全部类别检查。

## 15. 工作区注册由拥有者写

一个工作区注册是主机 registry 自己的记录：它的 `title` 与成员资格就是那台主机侧栏列出的东西。因此两种变更走线而不是本地写，各自由自己的能力把关，好让客户端在提供该动作之前就看见限制：

| 路由 | 能力 | 远端写者 |
|---|---|---|
| `POST /workspaces/:id/rename` | `workspace.rename` | `Workspace.setTitle`，registry 的持久化标题字段 |
| `POST /workspaces/:id/delete` | `workspace.delete` | `workspaceRegistry.delete`，只移除注册 |
| `GET /workspaces/:id/environment` | `workspace.environment` | 无（读）：`registry.get(id).defaultEnvironmentId` → `environments.require(...)`，答工作区标题与默认环境的资源列表 |
| `POST /workspaces/:id/environment` | `workspace.environment` | `workspaceRegistry.environments.setResources(workspace.defaultEnvironmentId, resources)`，主机上重新校验新路径并持久化 |
| `POST /workspace-resources/check` | `workspace.environment` | 无（读）：`workspaceRegistry.environments.unavailable(resources)`，只读主机文件系统 |

- **只在本地的写会被回滚。** 本地镜像行命名成 `<主机标签> · <远端标题>`，所以只写在这里的标题在下次读目录之前都与主机不一致——而如果客户端跟踪远端标题，那次读会把这一行改回去。两个答案都比拒绝更糟。
- **删除意味着注销，不是抹除。** registry 保留目录与每一份会话日志；主机自己的那些会话会在 Ungrouped 下重新出现。所以一个只镜像被归属会话的客户端必须删除它的影子与绑定（不写本地移除墓碑），而不是指望那些会话出现在某个桶里；远端以后在同一路径重新注册工作区时，下一次同步自动重新镜像。
- **未知 id 不是失败。** `{ "deleted": false }` 回答"registry 不再持有这个 id"，那正是调用方要的状态——另一个客户端可能先删了它。

**工作区的文件夹在 rc.1 归它的默认环境。** `Workspace` 实体没有 `path`，目录由 `defaultEnvironmentId` 指向的环境的第一项资源投影而来；原生 `Edit workspace` 对话框读的是**本机** `workspaces.environments` 与 `workspaces.checkResources`，因此对镜像工作区它看到的是本机空锚点。插件因此让镜像工作区的编辑走专用路由而不是原生对话框：本地 `RemoteMirrorService` 从不把远端资源列表写进本机 `workspaceRegistry.environments`（`setResources` 会对新路径做本机 `stat`，远端路径写不进去，还会给目录制造第二个写者），`workspace/follow` 与 `workspace.list` 也不做投影覆盖，所以镜像工作区的 `WorkspaceView.path` 仍是本机锚点、设置面板显示不变。宿主侧由 `RemoteHostsService.workspaceEnvironment` / `updateWorkspaceEnvironment` / `checkWorkspaceResources` 转发到上述三条路由，缺 `workspace.environment` 能力的旧 agent 以 `agent/unavailable`（`error.agentOutdated`）拒绝，绝不回落本地写或本地检查；本地 Host API 的四条 `host/mirror/workspace/*` 路由以**本地镜像工作区 id** 为入参，经 `remoteWorkspaceFor` 解析宿主与远端 id，非活动镜像直接 `request/invalid` 拒绝。客户端 `installWorkspaceEditRouting` 替换 `ctx.uiWorkspace.editProject`：本地工作区仍走原方法（原生对话框、本机选择与本机检查），镜像工作区打开插件对话框（`mirror-workspace-edit.tsx`），不占用 `workspace.dialogs.directoryFlow` 槽位，远端目录浏览复用 `pickRemoteDirectory`。对话框保存先 `rename`（若改名）再 `updateEnvironment`（若文件夹变化），无回滚：部分成功时保留已生效的改名并显示失败；错误按 `workspace/environment-resources-invalid`（含不可用路径时显示不可用提示并重标）、`workspace/environment-not-found`/`workspace/not-found`（已不存在）、其他（保存失败）分类，本地错误信封的远端原码在 `details.remoteCode`。

**创建是三条路由里唯一一条自己解析路径的**（`POST /workspaces`，`workspace-path.ts`）。DSH 的 `workspaceRegistry.create` 只接受能 `realpath` 的目录：它先 `realpathNormalize`、再 `stat().isDirectory()`，两条都不是 `RemoteProtocolError`，所以照原样转发会让"目录还不存在"落到兜底的 `internal`。这个插件每一个创建工作区的入口都写着"创建"，因此这条路由先展开 `~`、再 `mkdir -p`，把三种答案分开：目录就在那里（继续）、那里是个文件（`workspace/not-a-directory`）、主机建不出它（`workspace/directory-unwritable`）。

## 16. 安全说明

- 这条路由不受 DSH 的 `/api` 浏览器围栏保护；它有自己的 bearer token。
- `loopbackOnly` 应保持 true。一个终止认证的反向代理可以成为关掉它的理由；一个直接暴露的公网端口不行。
- 状态文件以 `0600` 原子写入。
- 协议从不携带模型凭据。
- Forge 面板的写面只有 `FORGE_PANEL_METHODS` 中列出的原生方法，worktree UI 的写面只有 `WORKTREE_UI_METHODS` 中列出的原生方法：`call` 走一元信封，`stream` 走透传 SSE，`args` 不能覆盖 `sessionId`，也没有任意 namespace / 服务名 / URL 的网关透传。`/bundles/ensure` 只协调 `MANAGED_REMOTE_BUNDLES` 登记的精确官方可选包（`forge`、`timeline`），不接受调用方指定任意包名或命令；参数校验、Session lookup 与 owner peer 权限由远端原生网关判定。关闭或断开本地订阅只中止那次订阅，不改变远端创建、请求或 worktree 状态。
- agent 的写面是会话/工作区创建、工作区注册的重命名与移除、提示、取消、归档、取消归档、重命名、agent 预设切换、goal 与 Team 模式变更、队列变更、模型选择、审批策略与权限预设（后者走 `/commands/execute` 转发 `/permission <preset>`）、子会话启动/提示/中断/模型选择/观察/释放、消息与会话反馈写入、审批与提问答复、Timeline 编辑、受管套件 ensure、转发提示的附件准入，以及终端创建/输入批次/重命名/关闭/屏幕读取/活动观察/hand-back。原生界面的文件树、预览、文件监视、工作区搜索与终端由同一套 HTTP 协议经既有 SSH 隧道服务（`/files/*`、`/files/watch`、`/files/search`、`/terminals/*`）；本地插件从不新开单次操作的 SSH 连接。`file.search` 加入能力集也是同理：早于它的 agent 必须被重装，而不是悄悄从错的轴回答面板的搜索。
- 增加一个变更动词需要在能力集里声明，并重新审视这条边界。能力名用于存在性可选的功能（例如 `session.unarchive` 作为自己的能力广告，客户端可以在远端归档之前先要求这一对）；`PROTOCOL_VERSION` 只在线上形状发生不兼容变更时递增，两端修订版必须相等。

### 附件传输：两项能力，各有各的理由

附件在两个方向上穿过这个协议，每个方向由自己的能力把关，而不是折进 `session.prompt` 或 `session.snapshot`：

| 能力 | 方向 | 为什么单独 |
|---|---|---|
| `session.file-attachment` | 本地 → 远端 | `file` 提示部件携带 base64 字节，远端必须把它准入进自己的存储。早于这一项的 agent 会静默丢掉该部件，所以客户端必须能在发送**之前**看到能力并大声拒绝 |
| `subagent.files` | 本地 → 远端 | 子 agent 的起始提示可以带 `file` 部件，用与提示路由相同的那次准入。没有它的 agent 照样广告 `subagent.start` 却会拒绝字节，所以这一项必须单独可见——客户端据此在发送前拒绝该文件 |
| `subagent.images` | 本地 → 远端 | 子 agent 的起始提示可以带 `image` 部件，由主机的 `attachments.admitPromptContent` 归一化。它与 `subagent.files` 分开，因为图像准入需要 `attachments` 的 `admitPromptContent` 而非 `fileUploads`；缺少它的 agent 同样会在 start 路由里拒绝图像 |
| `subagent.prompt-files` | 本地 → 远端 | 子 agent 的续写提示可以带 `file` 部件，用主机 `fileUploads.uploadStream` 在子树普通祖先会话上暂存后交回内容寻址引用。它与 `subagent.files` 分开，因为只广告启动文件准入的旧 agent 仍会拒绝续写里的 `file` 部件；缺少它的 agent 由客户端在发送前以 `outdatedAgent` 拒绝该文件 |
| `subagent.receipt-lifecycle` | 本地 → 远端 | 主机的激活回执表只淘汰终态句柄，并在启动前预留容量；表满时在创建子会话前拒绝（`RECEIPT_LIMIT_REACHED`）。只有 `subagent.start` + `subagent.control` 的旧 agent 仍会在不通知调用方的情况下淘汰运行中的句柄，所以转发 start 前单独要求这一能力 |
| `attachment.read` | 远端 → 本地 | 服务 `POST /attachments/read`，好让镜像会话把它重放的引用所指的字节物化出来 |

**一次暂存上传的 receipt 无法穿过这个协议。** `fileUploads` 把 receipt 暂存在收到那次上传的那个精确 `Session` 对象上，所以本地 Host 铸造的 receipt 对远端那个毫无意义：`sessionController.prompt` 经由它自己的暂存表解析 receipt，并答 `FILE_NOT_STAGED`。因此 `file` 提示部件携带的是**字节**，远端在提示进入它的 Agent 之前铸造一个自己的 receipt。

**大小。** 提示体上限 12 MiB（`AGENT_PROMPT_BODY_BYTES`），base64 占负载的 4/3，所以本地插件只转发到 9 MiB 的文件——它自己的上限是从那个常量推导出来的（`packages/local-plugin/src/forward-limits.ts` 里的 `MAX_FORWARDED_FILE_BYTES * 4 / 3 <= AGENT_PROMPT_BODY_BYTES`），而不是重写一遍，于是抬高 agent 的上限会让两端一起动。本地那道检查才是让失败点名用户文件而不是线上大小的东西。更大的文件需要一条流式上传路由，而本协议没有——提示携带的是内容，不是一次传输。

`POST /attachments/read` 接受 `{ "kind": "image" | "file", "ref": { … } }` 并返回 `{ "data": "<base64>", "bytes", "mediaType"?, "name"? }`。`kind` 决定哪个存储作答，因为两者以调用方必须尊重的方式不同：

- **file** 逐字节存储，它的 `attachmentId` 正是那些字节的 sha256，所以在本地重新发布它们会得到同一个 id。
- **image** 的 `attachmentId` 是它**归一化**之后对象的 sha256。必须在本地逐字节发布的就是这些字节；让它们走一条会重新编码的保存路径会改变摘要，重放的引用便不再解析。

引用所指的对象已不在时答 `attachment/not-found`（HTTP 404）而不是 `internal`：存储是内容寻址的，被裁掉是合法的，所以那是一个客户端可以降级的普通结果。

**读取有硬上限：`MAX_ATTACHMENT_READ_BYTES`（32 MiB）。** 这条响应在**两端**都是整块装配的——agent 把整个对象 base64 编码进一个 `data` 字段，本地侧解码成一个 `Buffer` 才能校验摘要——所以一次读取的峰值大约是对象的 4/3 再用两份，而那发生在**同时服务着每一个镜像会话的那个进程**里。超过上限的引用答 `request/too-large`（HTTP 413），并且是**在读取之前**用引用自带的 `bytes` 判定的：先读再拒绝等于已经付了这笔开销。引用没带 `bytes` 时，本地侧在解码前对编码长度再判一次，所以一个少报大小的主机也无法撑爆这一侧。

这个上限**不从 `AGENT_PROMPT_BODY_BYTES` 推导**，这和上行相反。上行问的是"一个请求最多能带多少"，而响应没有这样的预算：远端贴了一个 200 MB 的视频，那个数一点也不说明本机能扛多少。

### 会话目录：为什么一个菜单需要远端

镜像会话的 `/` 菜单由**远端** Host 回答：浏览器调 `ctx.remote.commands.list` 与 `ctx.remote.skills.list`，它们解析到由作用域 registry 层支撑的本地 Host 服务；镜像门面 Agent 刻意不带 preset 绑定，而 Web 表面把 preset 拥有的行（`command-goal`、`command-compact`、`plan-mode`、`skill-filesystem`）留在 host 平面之外，所以本地那些层里没有可显示的东西。注册只存在于远端 Agent 的组合里，本地这一侧无法复现，适配器把这两个读转发给拥有该会话的主机。

三项能力把关这个答案，它们分开是因为失败方式不同：

| 能力 | 路由 | 为什么单独 |
|---|---|---|
| `session.catalog` | `POST /catalog/commands`、`POST /catalog/skills` | 列出一堆跑不了的命令的菜单仍然可读；镜像会话上没有这条路由的 agent 被具名拒绝，而不是保留本地答案 |
| `session.catalog-events` | `GET /catalog/events` | 远端 preset、插件或命令变化需要立即清掉本地缓存并通知客户端刷新菜单 |
| `session.command` | `POST /commands/execute` | 一条 agent 跑不了的转发命令是用户已经承诺之后才发现的死胡同，所以执行单独协商 |

**寻址。** 两条目录路由都只接受一种形状：

- `{ "sessionId": "…" }` —— 一个既有的远端会话；远端读它自己的工作目录与 preset，于是命令目录与技能目录不可能对"哪些项目根在起作用"给出不同答案。
- `{ "agentPreset": "…", "cwd": "/abs/dir" }` —— 一份草稿，它的远端会话还不存在。远端为给定目录解析那个 preset 的既有组合，**不创建任何东西**，这正是让镜像对话在第一条消息之前就能显示一个填充好的菜单的原因。`cwd` 是必需的：一个目录不指名一种组合，而猜默认的那个会用一个最终会话可能并不使用的菜单作答。

两种形状同时给、或草稿缺 `cwd`，都是 `request/invalid`。

`POST /commands/execute` 需要真实的远端会话，因为 registry 会把 `command/run`/`command/done` 生命周期追加到它上面。所以草稿先物化它的远端会话——与发出第一条消息同一个动作，而调用一条命令正是这个意思。一个已经变**冷**的会话——远端重启后的常态，或一个自那以后没人提示过的会话——会在 handler 跑之前被 resume，与一次提示会 resume 它完全一样。拒绝它是"镜像的 `/permission <preset>` 能用"与"它静默什么都不做"之间的差别：本地输入框提交那一行，chip 在任何失败上回滚，而远端会话保留旧 preset，且任何地方都没说为什么。目录的**读**刻意不唤醒任何东西（它们从日志记录下来的东西冷答会话，见上），因为打开一个菜单不该唤醒任何东西；而用户要求的写必须到达拥有它的那台机器。

**结果。** 执行回答 `{ "kind": "settled", commandId, result }` 或 `{ "kind": "unknown" }`。`unknown` 不是错误：那一行没解析出来或没指名已注册命令，客户端把它报成准入失败，而不是一次跑过的命令。

`settled.result.sourceEventSeq` 是命令指向的那个权威域事件的远端 seq，它在返回值上**保持未映射**。这是刻意的：没有任何本地读者消费返回值的 seq——浏览器的命令节点读的是**被重放**的 `command/done`，而镜像会把它的负载改写成自己的编号（`packages/local-plugin/src/mirror/events.ts` 里的 `commandDoneData`）。重映射返回值只能靠猜，因为在作答的那一刻本地映射通常还不存在；丢掉它则会抹去命令引用的是哪个远端事件。被重放事件里一个无法映射的值是被丢掉而不是被猜，因为节点自己的 `seq`/`time` 仍能把它放对位置。

**附件。** `command.execute` 接受与提示相同的附件部件，理由也相同：图片已经是 base64 到达，而文件以字节穿过，并在远端用那台主机铸造的 receipt 重新暂存。命令的附件流量在 `session.command` 之外还需要 `session.file-attachment`。

### 文件引用：为什么一个菜单需要远端，以及 `@` 的一条规则

`@` 源调 `ctx.remote.fileReferences.list`，它解析到 Host 的 `fileReferences` 服务，再从那里到被组合的 `fileReferences` provider——Web 表面上是 `dsh-file-reference-local`，它用 `node:fs` 遍历**本地**目录树。镜像会话已提交的目录是远端绝对路径，所以本地那次遍历回答的是错的那台机器。`POST /file-references` 询问拥有该会话的主机；远端跑它自己 Web UI 跑的那个 provider，于是排序、忽略规则、条目预算与结果上限全部保持远端的。

| 能力 | 路由 | 为什么单独 |
|---|---|---|
| `file.references` | `POST /file-references` | 答案是一个 provider 的前缀查询，不是文件面板的有界搜索。镜像会话上没有这条路由的 agent 被具名拒绝；没有会话 id、非镜像与草稿走原装实现 |

**失败时拒绝，而不是空答或本地列表。** 一个菜单是对"存在什么"的断言，空列表意味着"这个项目没有文件"，那是对远端工作区的一个假陈述，而且是用户会据以行动的那种。一次失败的远端读记下主机并以具名错误拒绝，不列出本机文件；没组合 provider 的主机答 `request/invalid`，被映射成同一类具名拒绝，而一个真的空工程仍然是空列表。

**归属决定，而不是拼写。** 从远端菜单选的路径与本机选的路径可以是同一个字符串——`/srv/proj/README.md` 既是远端自己的路径，也是这台机器能拼出来的一个——所以本地这一侧（`RemoteMirrorService.#resolveTextReferences`）问的是哪台机器拥有这个路径，而不是解析它：

- 一个解析到该主机上某个镜像工作区、或落进会话自己锚点根的引用（`#isRemoteMenuPath`），来自远端菜单：它**作为文本**旅行，从不 stat 也从不拒绝，因为只有远端能打开它。
- 其余都是这台机器的文件：本地读出来，作为 `file` 部件发送。本地文件系统读不到的引用让提示以 `request/invalid` 失败，而不是把另一台机器的路径递给远端。
- 没有 `session.file-attachment` 时字节过不去，所以一个**不**归远端菜单所有的引用会在发送前被拒绝，而不是作为远端打不开的文本发出去。

"这台机器能否持有它"的回退测试是一个形状测试（`isLocalAbsolutePath`）：`C:\…` 与 `\\…` 在任何平台上，`/…` 只在本地平台是 POSIX 时。于是 Windows 客户端永不改写 `/…` 引用——代价是 `@` 无法从 Windows 转发一个本地 POSIX 路径，这由暂存附件覆盖。

**这个能力是编译期的，不是探测。** 一个 profile 是否挂载 `dsh-file-reference` 是那个 profile 的属性，而每次查询都问一次会让每一次击键付一个往返。所以没有 provider 的主机看起来就像一个项目为空的主机；能力的缺席与 provider 的拒绝都按各自的失败报告，而不是换成本地菜单。

## 17. 数值边界

每个客户端必须据以规划的数字，集中在一处。"可配"意味着是一个 agent 配置键；默认值是本插件 provision 出来的主机跑的值。

| 边界 | 值 | 由谁强制 |
|---|---|---|
| 请求体，任何路由 | 256 KiB（`AGENT_REQUEST_BODY_BYTES`） | agent → `request/too-large`；先检查 `content-length`，分块体在越过上限时停止读取 |
| 附件读取响应 | `MAX_ATTACHMENT_READ_BYTES` 32 MiB；超过按引用 `bytes` 在读取前答 `request/too-large` | agent |
| 受管套件 ensure 请求体 | 默认 256 KiB；`bundle` 只能是 `forge` 或 `timeline` | agent → `request/invalid` |
| 审批待挂载队列 | 每会话 `MAX_PENDING_APPROVALS = 8`，超限丢最旧、重复 id 忽略 | 本地审批桥 |
| 提问过期墓碑 | `QUESTION_EXPIRY_TTL_MS = 15 * 60_000`（15 分钟）、`MAX_QUESTION_EXPIRIES = 64` | 远端提问桥，内存中 |
| 子代理回执 / 墓碑 | `SUBAGENT_RECEIPT_LIMIT = 256`（运行中、启动中与终态合计）；`SUBAGENT_CLOSED_TOMBSTONE_LIMIT = 1024`（最旧先丢） | 远端 agent，进程内 |
| 请求体，`session.prompt`、`command.execute`、`session-subagents` 与 `session-subagent-prompt` | 12 MiB（`AGENT_PROMPT_BODY_BYTES`） | agent → `request/too-large` |
| 本地插件转发的内联 `file` 部件 | 9 MiB 负载——`AGENT_PROMPT_BODY_BYTES * 3 / 4`，即该上限在 base64 的 4/3 之下的精确界 | 本地插件，让错误点名文件 |
| `SessionSnapshot.events` | `defaultSnapshotEvents` 500，永不超过 `maxSnapshotEvents` 2 000（两者可配，≤ 10 000） | agent |
| 无 `eventCount` 元数据时的冷日志扫描 | 100 000 个事件，按 500 事件一页读 | agent → `request/too-large` |
| `files/read` | `offset` ≥ 1，`limit` 1–5 000 行（默认 5 000），单页 ≤ 1 MiB，单行 ≤ 32 KiB（用标记截断） | agent 与本地文件适配器 |
| `files/bytes` | 每请求 5 000 000 字节（`AGENT_PAGE_BYTES`）；本地完整读取上限 32 MiB，字节窗口默认 2 MiB | agent 与本地文件适配器 |
| `files/list` | 2 000 条 | agent |
| `directories` | 500 条 | agent |
| `files/search` | 由远端原生 `workspaceFiles.search` 执行并透传（rc5 默认 `maxResults` 512、`maxEntries` 100 000、`timeoutMs` 30 000、`graceMs` 3 000）；结果两个独立标志 `truncated` / `incomplete` | 远端 DSH 配置；agent 透传 |
| `/git` | `timeoutMs` 默认 10 000，钳到 ≤ 30 000；8 MiB 收集输出 | agent → `truncated` |
| 终端列表/保留/缓冲/配额 | 由远端 DSH 原生 `terminal-controller` 配置决定（0.3.0-rc.5 默认 `maxBufferedBytes` 2 MiB、`maxTerminals` 8/会话、`maxAgentTerminals` 4/会话、`unattendedTimeoutMs` 7 200 000）；waypoint 不保存终端历史或自行计数 | 远端 DSH 配置 |
| 终端几何 | 原生 `maxCols` 500、`maxRows` 200（按远端配置校验/钳制），不采用 waypoint 自定的行列范围 | 远端 DSH 配置 |
| Forge 面板 `call` / `watch` / `ensure` 请求体 | 沿用默认 POST 上限 256 KiB（`AGENT_REQUEST_BODY_BYTES`），不进入 `POST_BODY_LIMITS` 特例 | agent → `request/too-large` |
| 终端输入/队列 | 一次 `/input` 请求 1–64 条命令、编码后 ≤192 KiB（本地批量上限）；agent 侧单 attachment 队列 256 条/1 MiB，满时 429 并结束该 attachment | agent 与本地输入泵 |
| 审批 / 提问等待 | `approvalTimeoutMs` 与 `questionTimeoutMs` 为 0 —— 无限等待；各自 ≤ 86 400 000 ms | agent 配置 |
| 流保活 | `heartbeatMs` 15 000（1 000–300 000） | agent 配置 |

## 18. 包表面：契约与内部

`@dsh-waypoint/protocol` 是工作区包，不是发布包——发布流程只发 `dsh-waypoint` 与 `dsh-waypoint-agent`，而 `scripts/build/build-host.mjs` 把这个包打进 host 入口，所以打好的 tarball 安装时不依赖它。因此它的 `index.ts` 携带两类不同的导出，读法应当不同。

### 形状守卫由字段表生成

每个复合响应类型若分成两处手写——`types.ts` 里的 `interface`，和 `validation.ts` 里逐字段手写的守卫——两者之间没有任何东西连接：往 interface 加一个字段能编译通过，守卫继续接受没有该字段的载荷，而类型上写着它必然存在的调用方读到 `undefined`，症状是主机卡片少一列。

`schema-fields.ts` 里的字段表是唯一声明，守卫由它生成（`guardFromShape`）。`schema-fields.test.ts` 通过 TypeScript 编译器读出 interface 的成员，与表双向比对：表里多一个字段、少一个字段，都失败并指出方向。所以"加字段只改了 interface"会立即让测试失败。

**为什么不用 `@deepseek-ai/schemastery`。** 它已经是另外两个包的依赖，也能做这件事。但 `@dsh-waypoint/protocol` 的**运行时依赖为零**，而且被其余三个包全部引用——为了一件事把它拉进来，会进到每个消费者的 bundle 里。而这件事收缩到这些形状真正需要的，只有五种检查。词汇表因此刻意小且完备：新增一种字段种类而没有对应分支是编译错误，不是静默接受。

**故意宽松的地方写在字段上，不是写在注释里。** `hostVocabArray` 与 `stringArray` 检查完全相同，分开是因为意图不同：能力名的主机可能广告一个这个客户端从没听过的名字，严格拒绝会连带隐藏它认得的那部分能力。这个理由跟着字段走，所以下一个读者不会把它"收紧"回缺陷。

只收进了守卫是逐字段直判的类型。带跨字段规则的（以 `kind` 判别的联合、必须等于数组长度的计数）仍手写，并在 `validation.ts` 里说明为什么——把规则写成表会让它看起来像数据。

#### 请求侧为什么手写解析器

`packages/remote-agent/src/http-bodies.ts` 的 `as*` 解析器大多是**转换**而不是纯字段检查：`objectBody` 之后逐字段构造一个新对象，并执行接口表达不了的规则（`isAbsolute(path)`、不能为空的字符串、只能取几个固定值之一的模式等）。它们是手写的，因为**漂移风险在请求侧由类型检查兜住**：每个解析器的返回类型**就是** protocol 里的 interface（`asPromptRequest(value): PromptSessionRequest`），所以往接口加一个必填字段，解析器的 `return` 立刻编译不过。响应侧需要字段表，正是因为那边没有这条类型连接——守卫的返回值是 `value is X` 布尔，编译器不会核对它检查了哪些字段。

一句话：**同一个问题在请求侧已被类型系统兜住，再加一层表只会多一处要同步的地方。**

`index.ts` exports 420 symbols in total. They split into 212 contract symbols and 208 symbols that no other package consumes, of which 11 are referenced nowhere at all（下面三段的段落标记 `Import contract (… symbols)`、`Internal (… symbols)`、`Used inside … (…)`、`Referenced nowhere (…)` 是门禁解析的锚点，改文案时不要动它们）。名单里的每个名字都在上面注明的分组里逐条列出；`scripts/check/protocol-surface.mjs` 从源码树重算这些数字，增删一个导出时跑它，两者不一致会有测试失败。

> **名单的口径。** 每个导出的名字只出现在一个分组里；分组名和名字以 `scripts/check/protocol-surface.mjs` 的重算结果为准。

**Import contract (212 symbols).** 由另一个包的**生产**代码通过具名导入消费，或通过 `RemoteAgentClient` 的签名到达。改动或移除其中任何一个都是跨包变更。纯类型导入与值导入计数完全相同——`import type { Foo }` 与 `import { type Foo }` 指名同一个依赖，消费者选了哪种拼写从不决定一个名字落到哪一组。测试文件不算消费者：一个只为拼 URL 而导入路径构造器的测试并不能让它成为契约的一部分。

- 契约导出 (212): `AGENT_API_PREFIX`, `AGENT_PAGE_BYTES`, `AGENT_PROMPT_BODY_BYTES`, `AGENT_REQUEST_BODY_BYTES`, `AGENT_STREAM_BYTES`, `AcceptedPreset`, `AcceptedResult`, `AgentCapability`, `AgentDiscoveryState`, `AgentRoute`, `ApiFailure`, `ApiSuccess`, `ApprovalOutcome`, `AttachmentReadRequest`, `AttachmentReadResult`, `CreateSessionRequest`, `CreateSessionResult`, `CreateWorkspaceRequest`, `DeleteWorkspaceResult`, `EventCursor`, `FORGE_PANEL_METHODS`, `ForgePanelFailure`, `ForgePanelMethod`, `ForgePanelMethodSpec`, `ForgePanelNativeFailure`, `ForgePanelOutcome`, `ForgePanelRequest`, `ForgeWaypointUnavailableReason`, `ForkSessionRequest`, `ForkSessionResult`, `HEADER_AGENT_VERSION`, `HEADER_HOST_ID`, `HEADER_PROTOCOL_VERSION`, `HEADER_REQUEST_ID`, `HEADER_SERVER_PROTOCOL_VERSION`, `HostInfo`, `JsonValue`, `ListSessionsResult`, `ListWorkspacesResult`, `MANAGED_REMOTE_BUNDLES`, `MAX_ATTACHMENT_READ_BYTES`, `MAX_LISTED_ENTRIES`, `MIN_TOKEN_LENGTH`, `ManagedBundleEnsureRequest`, `ManagedBundleEnsureResult`, `ManagedBundleId`, `ManagedBundleUnavailableReason`, `ModelCatalogResult`, `NATIVE_TERMINAL_DEFAULT_LIMITS`, `PROTOCOL_VERSION`, `PromptContentPart`, `PromptDeliveryMode`, `PromptFilePart`, `PromptSessionRequest`, `RemoteAgentClient`, `RemoteApprovalFrame`, `RemoteApprovalPolicy`, `RemoteApprovalRequest`, `RemoteAssistantFrame`, `RemoteCatalogEventFrame`, `RemoteCatalogRequest`, `RemoteChangesDiffRequest`, `RemoteChangesSummaryRequest`, `RemoteCommandAttachment`, `RemoteCommandCatalogResult`, `RemoteCommandDescriptor`, `RemoteCommandExecuteRequest`, `RemoteCommandExecuteResult`, `RemoteCommandOutcome`, `RemoteDirectoryListing`, `RemoteEnvironment`, `RemoteEnvironmentCheckRequest`, `RemoteEnvironmentCheckResult`, `RemoteEnvironmentResource`, `RemoteEnvironmentUpdateRequest`, `RemoteEnvironmentValue`, `RemoteFeedbackCategory`, `RemoteFileBytes`, `RemoteFileEntry`, `RemoteFileListing`, `RemoteFileReferenceCandidate`, `RemoteFileReferenceRequest`, `RemoteFileReferenceResult`, `RemoteFileSearchRequest`, `RemoteFileSearchResult`, `RemoteFileStat`, `RemoteFileText`, `RemoteFileWatchFrame`, `RemoteGitRequest`, `RemoteGitResult`, `RemoteGoalActivationChanged`, `RemoteGoalActivationFrame`, `RemoteGoalBlockReason`, `RemoteGoalRef`, `RemoteGoalRequest`, `RemoteGoalResult`, `RemoteGoalView`, `RemoteJobFollowFrame`, `RemoteJobListFrame`, `RemoteMessageFeedbackDeleteRequest`, `RemoteMessageFeedbackDeleteResult`, `RemoteMessageFeedbackPutRequest`, `RemoteMessageFeedbackPutResult`, `RemoteModel`, `RemoteModelFailure`, `RemoteModelGroup`, `RemoteModelReasoning`, `RemoteProtocolError`, `RemoteQuestionAnswerItem`, `RemoteQuestionFrame`, `RemoteQuestionItem`, `RemoteQuestionOutcome`, `RemoteQuestionRequest`, `RemoteQueueMutationRequest`, `RemoteQueueMutationResult`, `RemoteQueueTextBlock`, `RemoteScheduleCreateRequest`, `RemoteScheduleDeleteInactiveResult`, `RemoteScheduleDeliveryLimits`, `RemoteScheduleEditRequest`, `RemoteScheduleEditResult`, `RemoteScheduleEntry`, `RemoteScheduleEventFrame`, `RemoteScheduleHistoryRequest`, `RemoteScheduleHistoryResult`, `RemoteScheduleListRequest`, `RemoteScheduleListResult`, `RemoteSchedulePatch`, `RemoteScheduleRunResult`, `RemoteScheduleSessionCreate`, `RemoteScheduleTarget`, `RemoteScheduleTargetRequest`, `RemoteScheduleViewRequest`, `RemoteScheduleViewResult`, `RemoteSessionEvent`, `RemoteSessionEventPage`, `RemoteSessionFeedbackRequest`, `RemoteSessionFeedbackResult`, `RemoteSessionPending`, `RemoteSessionProjectionsValue`, `RemoteSessionReferenceCandidate`, `RemoteSessionReferenceCandidatesResult`, `RemoteSessionSummary`, `RemoteSkillCatalogResult`, `RemoteSkillEntry`, `RemoteTeamModeRequest`, `RemoteTeamModeResult`, `RemoteTerminalActivity`, `RemoteTerminalCreateRequest`, `RemoteTerminalEnvironment`, `RemoteTerminalFrame`, `RemoteTerminalHandBackOutcome`, `RemoteTerminalInfo`, `RemoteTerminalInput`, `RemoteTerminalInputBatch`, `RemoteTerminalInputWindow`, `RemoteTerminalRetentionFrame`, `RemoteTerminalScreenPage`, `RemoteTerminalScreenRequest`, `RemoteTerminalShell`, `RemoteTimelineEditResult`, `RemoteWorkingDirectoryResult`, `RemoteWorkspace`, `RemoteWorkspaceChangesSummary`, `RemoteWorkspaceEnvironment`, `RemoteWorkspaceFileDiff`, `RemoteWorkspaceSession`, `RenameSessionResult`, `RenameWorkspaceRequest`, `RenameWorkspaceResult`, `SelectModelRequest`, `SelectedModel`, `SelectedModelResult`, `SessionSnapshot`, `SessionStreamFrame`, `StartSubagentRequest`, `StartSubagentResult`, `SubagentInterruptReceipt`, `SubagentObservation`, `SubagentPromptContentPart`, `SubagentPromptPart`, `SubagentPromptReceipt`, `SubagentPromptRequest`, `SubagentResultValue`, `SubagentStopReason`, `WORKTREE_UI_METHODS`, `WebUrlResult`, `WorkspaceSessionsResult`, `WorktreeUiFailure`, `WorktreeUiMethod`, `WorktreeUiMethodSpec`, `WorktreeUiNativeFailure`, `WorktreeUiOutcome`, `WorktreeUiRequest`, `WorktreeUiUnavailableReason`, `forgePanelMethod`, `isAgentDiscoveryState`, `isForgeJsonValue`, `isForgePanelRequest`, `isManagedBundleEnsureRequest`, `isRemoteCommandAttachmentList`, `isRemoteTerminalInputBatch`, `isTokenLengthAcceptable`, `isWorktreeUiJsonValue`, `isWorktreeUiRequest`, `matchAgentRoute`, `negotiateProtocol`, `parseCursorQuery`, `parseProtocolHeader`, `parseRemoteScheduleId`, `remoteScheduleId`, `worktreeUiMethod`

**Internal (208 symbols).** 从 `index.ts` 导出但没有任何其他包消费。把它们当私有的：它们不携带跨包保证，`packages/protocol/src` 之外的任何地方都不该开始导入它们，除非先提升到上面的契约里。

*Used inside `packages/protocol/src` (197).*

- 包内使用的导出 (197): `AGENT_ROUTES`, `CursorAcceptance`, `DEFAULT_REQUEST_TIMEOUT_MS`, `DISCOVERY_STATE_VERSION`, `ForgePanelWatchRefusal`, `JsonPrimitive`, `MAX_SUPPORTED_PROTOCOL_VERSION`, `MIN_SUPPORTED_PROTOCOL_VERSION`, `PROTOCOL_ERROR_CODES`, `PromptImagePart`, `ProtocolErrorCode`, `ProtocolNegotiation`, `RemoteAgentClientOptions`, `RemoteCommandInput`, `RemoteDirectoryEntry`, `RemoteFailure`, `RemoteFileSearchEntryType`, `RemoteFileSearchMatch`, `RemoteGoalActivation`, `RemoteGoalOperation`, `RemoteGoalPhase`, `RemoteJobChannel`, `RemoteJobChunk`, `RemoteJobOutput`, `RemoteJobStatus`, `RemoteJobView`, `RemoteMessageFeedbackFailure`, `RemoteMessageFeedbackItem`, `RemoteModelCatalog`, `RemoteProtocolErrorInit`, `RemoteQuestionOption`, `RemoteQueueAction`, `RemoteReasoningEffort`, `RemoteScheduleDeliveryRecord`, `RemoteScheduleHistoryPage`, `RemoteScheduleMiss`, `RemoteScheduleReceipt`, `RemoteScheduleRetention`, `RemoteSessionProjectionValues`, `RemoteTerminalActivityResult`, `RemoteTerminalHandBackResult`, `RemoteTerminalListResult`, `RemoteTerminalParty`, `RemoteTerminalSandboxMode`, `RemoteWorkingDirectoryRequest`, `RemoteWorkspaceChangedFile`, `RemoteWorkspaceDiffHunk`, `SessionSnapshotOptions`, `SessionStreamEndReason`, `SetApprovalPolicyRequest`, `SseMessage`, `WorktreeUiWatchRefusal`, `bundlesEnsurePath`, `directoryListPath`, `fileWatchPath`, `forgePanelCallPath`, `forgePanelWatchPath`, `httpStatusForCode`, `isAcceptedPreset`, `isAcceptedResult`, `isApiFailure`, `isAttachmentReadResult`, `isCreateSessionResult`, `isCursor`, `isDeleteWorkspaceResult`, `isForgePanelFailure`, `isForgePanelOutcome`, `isForgePanelWatchRefusal`, `isForkSessionResult`, `isHostInfoValue`, `isListSessionsResult`, `isListWorkspacesResult`, `isManagedBundleEnsureResult`, `isModelCatalogResult`, `isProtocolSupported`, `isRecord`, `isRemoteApprovalFrame`, `isRemoteAssistantFrame`, `isRemoteCatalogEventFrame`, `isRemoteChangesDiff`, `isRemoteChangesSummary`, `isRemoteCommandCatalogResult`, `isRemoteCommandExecuteResult`, `isRemoteDirectoryListing`, `isRemoteEnvironmentCheckResult`, `isRemoteEnvironmentValue`, `isRemoteFileBytes`, `isRemoteFileListing`, `isRemoteFileReferenceResult`, `isRemoteFileSearchResult`, `isRemoteFileStat`, `isRemoteFileText`, `isRemoteFileWatchFrame`, `isRemoteGitResult`, `isRemoteGoalActivationFrame`, `isRemoteGoalResult`, `isRemoteJobFollowFrame`, `isRemoteJobListFrame`, `isRemoteMessageFeedbackDeleteResult`, `isRemoteMessageFeedbackPutResult`, `isRemoteQuestionFrame`, `isRemoteQueueMutationResult`, `isRemoteScheduleCatalog`, `isRemoteScheduleDeleteInactive`, `isRemoteScheduleDeliveryLimits`, `isRemoteScheduleEditResult`, `isRemoteScheduleEntry`, `isRemoteScheduleEventFrame`, `isRemoteScheduleHistoryResult`, `isRemoteScheduleListResult`, `isRemoteScheduleRunResult`, `isRemoteScheduleViewResult`, `isRemoteSessionEventPage`, `isRemoteSessionFeedbackResult`, `isRemoteSessionPending`, `isRemoteSessionProjectionsValue`, `isRemoteSessionReferenceCandidatesResult`, `isRemoteSkillCatalogResult`, `isRemoteTeamModeResult`, `isRemoteTerminalActivityResult`, `isRemoteTerminalEnvironment`, `isRemoteTerminalFrame`, `isRemoteTerminalHandBackResult`, `isRemoteTerminalInfo`, `isRemoteTerminalInput`, `isRemoteTerminalListResult`, `isRemoteTerminalRetentionFrame`, `isRemoteTerminalRoster`, `isRemoteTerminalScreenPage`, `isRemoteTerminalShells`, `isRemoteTimelineEditResult`, `isRemoteWorkingDirectoryResult`, `isRemoteWorkspace`, `isRemoteWorkspaceEnvironment`, `isRenameSessionResult`, `isRenameWorkspaceResult`, `isRetryableCode`, `isSelectedModelResult`, `isSessionSnapshot`, `isSessionStreamFrame`, `isStartSubagentResult`, `isSubagentInterruptReceipt`, `isSubagentObservation`, `isSubagentPromptReceipt`, `isWebUrlResult`, `isWorkspaceSessionsResult`, `isWorktreeUiFailure`, `isWorktreeUiOutcome`, `isWorktreeUiWatchRefusal`, `parseSseStream`, `sessionArchivePath`, `sessionAssistantEventsPath`, `sessionCancelPath`, `sessionEventsPath`, `sessionFeedbackPath`, `sessionForkPath`, `sessionGoalsPath`, `sessionJobFollowPath`, `sessionJobsPath`, `sessionMessageFeedbackDeletePath`, `sessionMessageFeedbackPath`, `sessionModelPath`, `sessionPath`, `sessionPendingPath`, `sessionProjectionsPath`, `sessionPromptPath`, `sessionQueuePath`, `sessionRenamePath`, `sessionResumeQueuePath`, `sessionSubagentDisposePath`, `sessionSubagentInterruptPath`, `sessionSubagentModelPath`, `sessionSubagentPath`, `sessionSubagentPromptPath`, `sessionSubagentStartPath`, `sessionTeamPath`, `sessionUnarchivePath`, `sessionWorkingDirectoryPath`, `terminalActivityPath`, `terminalAttachPath`, `terminalClosePath`, `terminalEnvironmentPath`, `terminalHandBackPath`, `terminalInputPath`, `terminalListPath`, `terminalReadScreenPath`, `terminalRenamePath`, `terminalRetainPath`, `terminalShellsPath`, `terminalWatchPath`, `workspaceDeletePath`, `workspaceEnvironmentPath`, `workspaceRenamePath`, `workspaceResourcesCheckPath`, `workspaceSessionsPath`, `worktreeUiCallPath`, `worktreeUiWatchPath`

*Referenced nowhere (11).*

- 未引用 (11): `ApiEnvelope`, `FORGE_BUNDLE`, `ForgeEnsureResult`, `ForgeUnavailableReason`, `WORKTREE_UI_CAPABILITY`, `asManagedBundleEnsureRequest`, `isApiSuccess`, `isRemoteEnvironment`, `isRemoteScheduleMiss`, `scheduleCatalogPath`, `workspaceEnvironmentUpdatePath`

`ApiEnvelope` is 这两个里唯一一个连本包内都无人指名的：它是 `ApiSuccess<T> | ApiFailure` 的联合别名，`isApiSuccess` 则没有任何模块调用，但它作为 `isApiFailure` 守卫对的正面一半被导出，而客户端对每个请求都用后者。拆开一对守卫比留一个没人用的守卫读起来更糟，所以两个都留着。

相关页：[architecture.md](architecture.md)、[configuration.md](../usage/configuration.md)、[operations.md](../usage/operations.md)、[development.md](../contributing/development.md)、[adapting-to-dsh-releases.md](../contributing/adapting-to-dsh-releases.md)
