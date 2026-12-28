# 侧栏浏览器里的远端 dev server

这页写给要改端口转发、或要解释“为什么侧栏里的 `localhost:5173` 打不开远端那个 dev server”的开发者：侧栏浏览器本身没有可替换的 Host 服务，插件改为把远端 loopback 端口经独立的 `ssh -L` 发布到本机 loopback，再由点击拦截器把转写里的远端地址改写成本机已发布的地址。哪些入口会转发、地址怎样交付到浏览器、转发意图如何持久化，以及哪些情况不在范围内，如下。

## 1. 一个只有客户端、没有 Host 对端的侧栏浏览器

`@deepseek-ai/dsh-client-ui-sidebar-browser` 是右栏的 `browser` 页签类型。它的 Host 半边是空的（该包的 `apply` 不做服务端工作），清单声明 `dsh.client.platform: "web"`。**默认只有 Desktop profile 启用它**：`dsh-web-app/cordis.patch.yml` 的 `ui-sidebar-browser` 行写着 `disabled: !!js "ctx.get('profileContext')?.name !== 'desktop'"`，所以默认 Web profile 没有 `browser` 页签类型。Web profile 显式开启后，客户端从 `globalThis.dshDesktop?.browser` 选载体：没有 Desktop 产品桥的 Web 用 `createIframePage` → `IframeImpl` + `IframePresentation`（沙盒 `<iframe src>`，`view/IframePresentation.ts` 的 `WEB_BROWSER_SANDBOX`）；Desktop 用 `createElectronPage` → `ElectronWebViewImpl`（原生 `<webview>`）。两者都在客户端用 `element.src` / `element.loadURL(url)` 导航。`packages/local-plugin/src/client/open-browser.ts` 的 `browserTabRegistered`、`forwardNeedsWindow` 与 `deliverForwardedUrl` 因此必须处理“有侧栏但没有 `browser` 类型”的 Web profile。

文件与终端用替换 Host 服务到达远端（[files-and-terminals.md](files-and-terminals.md)），这里不行：页面的字节是通过 HTTP 从 URL 指的地方来的，而 URL 由画这个框的机器解析。没有服务可遮蔽——`sidebarRightTabs.register` 是每种类型一个槽的注册表，body 按自己的 id 派发；替换浏览器等于在构建期 fork 它的 UI。所以远端 dev server 的问题不是“渲染器是本地的”，而是 `http://localhost:5173` 在**用户**机器上解析。插件把远端 loopback 端口发布到本机 loopback，让未改动的浏览器加载它。

发布入口有两类：转写里对 loopback 地址的点击（`link-forwarding.ts` 经 `host/ports/publish` 调 `service.publishPort`）与设置页每张主机卡片上已发布行的**取消发布**（`panel-host-card.tsx` 的 `ForwardedRow` → `host/ports/unpublish`）；设置页没有手输任意端口并发布的入口。**Open remote Web UI** 走 `host/web-url` 的 handoff，用于远端 DSH 本身，不是由 `publishPort` 发布的行（见 §4）。

## 2. 转发本身

`PortForwardTunnel`（`packages/local-plugin/src/ssh/forward.ts`）为每条转发启动一个 `ssh -N` 子进程，带**一个** `ForwardSpec` 和一条 `-L`：

```text
-L <bindHost>:<local>:127.0.0.1:<remote>
```

`forwardArgs` 另带 `-o ExitOnForwardFailure=yes` 与 `baseSshArgs` 的连接参数。上限 `MAX_FORWARDS = 32` 约束**每台主机**同时存活的转发条数（`#forwards` 是 `Map<hostId, Map<remotePort, PortForwardTunnel>>`，`#publishPortOnce` 在已存活数达到 32 且目标端口不在其中时抛 `LocalError` `port/invalid`）。每条转发独立子进程，发布或停止第二个端口不碰第一个，也不会让已打开页面掉线：运行中的 `ssh` 加不进 `-L`，共用子进程会让每次新增端口重启整组。

两个性质不可配置：

- **远端一头是字面量 `127.0.0.1`。** `forwardProblem` 校验远端端口是 1–65535 的整数，`forwardArgs` 校验 `localHost` 是 IPv4 loopback 字面量或 `localhost`、`bindHost` 是 IPv4 loopback 字面量，`-L` 的远端端永远由 `forward.ts` 写成 `127.0.0.1:<remotePort>`。没有任何请求字段、工具参数或配置值能到达它，所以不会成为通往远端内网的代理。
- **本地一头是每条转发独占的 loopback authority，URL 也这么写。** 浏览器 Cookie 按 host 而不是端口分区；`service.ts` 的 `#pickForwardEndpoint` 经 `ssh/loopback.ts` 的 `allocateLoopbackEndpoint` 为每次发布分配一个随机的 `127/8` 字面量（排除 `127.0.0.1`，进程内不复用），`allocateLoopbackPort(host)` 在它上面让 OS 选一个空闲端口。`forwardUrl`（`hosts/types.ts`）从 `localHost` 与 `localPort` 拼出 `http://<localHost>:<port>/`，写进运行态的 `url`；客户端交付前用 `rewriteToLocal` 把远端地址的 host 改成这一行的 `localHost`，从不自己猜 authority。若整台机器拒绝所有 `127/8` 别名（如未配置 `lo0` alias 的 macOS），`allocateLoopbackEndpoint` 退回 `localhost` 作为浏览器 authority、`127.0.0.1` 作为实际绑定地址（`bindHost`），仍避开 DSH 自己用的 `127.0.0.1` cookie 罐，且绑定不会落到 Windows 上优先解析的 `::1`；此时该机上的全部转发共享 `localhost` 这个 authority。`MIN_LOCAL_PORT = 1024` 与 `MAX_PORT = 65535` 在 `ssh/forward.ts`。

它是**与 agent 隧道分开的另一个子进程**（`Tunnel`，见 [connection.md §4](connection.md#4-隧道一条--l代理模式下再加一条--r)）。agent 隧道承载镜像跟随的事件流，为了加一条 `-L` 去重启它会让每个镜像会话闪断。

## 3. 一行一个端口，意图持久、隧道不持久

`HostRuntime.forwards` / `HostView.forwards` 是**运行时**的一半：每个已发布远端端口一行 `PortForwardRuntime`（`{ remotePort, localHost, localPort, url, phase, error, errorUi }`），`phase` 为 `'listening'`（有存活子进程）、`'error'`（失败，`error` 是原始诊断、`errorUi` 是本地化原因）或 `'idle'`（尚未绑定/等待重连）。行只描述活着的子进程，不持久化。

**存下来的是意图。** `HostRecord.publishedPorts` 记用户发布过的远端端口，`isHostRecord`（`hosts/store.ts`）逐项校验为 1–65535 的整数，该字段**可选**：字段缺失等同空列表，旧 `hosts.json` 照常加载，`HOST_STORE_VERSION` 不因此改变。只有 `phase === 'listening'` 的发布才由 `#rememberPublishedPort` 写入（写经同一串行队列，排序、去重），失败不写；`unpublishPort` / `#forgetPublishedPort` 从记录中删除，停止子进程（`#stopForward`），移除行，返回主机视图 `HostView`。`host/ports/unpublish` 在 `host-api/handler.ts` 直接返回该视图；卡片拿它刷新整行列表，而不是自己删掉一格。没有取消发布，重建出的行会变成用户无法移除、每次重启又回来的端口。

重建是**惰性**的：`state()` 在 `allowPortForwarding` 生效时对每个已连接且有记录的主机调用 `#restoreForwards(id)`，按当前连接代次每主机最多启动一轮（`#restoreStarted`），只尝试记录里未被 `#restoreFailures` 抑制的端口，对有需要恢复的端口按记录顺序逐个 `publishPort`；`#doConnect` 不恢复，`#setConnected` 只清 `#restoreStarted` 与该主机的 `#restoreFailures`，因此只连接而不读 `state()` 不会恢复转发。会触发 `service.state()` 的入口：`host/session/mirror` 在 `handler.ts` 命中镜像会话时调用 `service.state().hosts.find(...)`；以及浏览器 `api.state()`（Host 的 `state` handler 调 `service.state()`），由设置页 `RemoteDevelopmentPanel` 挂载后按 `POLL_MS = 2_500` ms 轮询、窗口重新获得焦点时也会刷新。恢复期间每个端口失败只影响该行，异常被捕获并记 debug；`phase !== 'listening'` 的端口加入 `#restoreFailures`。失败端口按 `(hostId, port)` 抑制到重连或用户显式重试：轮询不会反复拉起坏转发，而用户点击或显式 `publishPort` 会先清掉该键的抑制再尝试。发布与取消发布按 `(hostId, port)` 串行（`#serializeForward` 的 `#forwardOps` promise 链）：取消会等在途发布结束后停子进程、删记录、删行，最终不留子进程、行或记录；并发的同端口发布只有一个真正执行，后到者拿到同一行。

`publishPort(id, remotePort)`（`packages/local-plugin/src/service.ts`）的行为：

- 在任何创建之前先拒绝：服务已 dispose（`internal`）、`allowPortForwarding` 未启用（`port/disabled`）、记录不存在、远端端口不合法（`port/invalid`，`forwardProblem`）、主机不是 `connected`（`host/not-connected`）。这些是抛出的错误而不是行，不产生绑定尝试。
- 串行区间内再次核对上述状态；已 `listening` 且子进程仍在表里的端口原样返回该行（幂等，不重启已打开页面正在读的子进程）。`error` 行会被替换：`#publishPortOnce` 先 `#stopForward` 旧的（不存在的）子进程再重新规划。
- 每主机 `MAX_FORWARDS = 32` 在 `#publishPortOnce` 内检查，因为只有到那里才知道该端口是替换还是新增。
- 此后的一切失败——规划不到本地端口、`ssh` 拒绝 `-L`、子进程在就绪前退出——都落进该端口自己的 `error` 行（`#forwardFailure`），`publishPort` 返回该行而不是抛异常；只有前面的策略/参数/连接错误会抛。`#onForwardExit` 处理运行中自行退出的子进程：只在该子进程仍是该端口的当前 owner 时才清行并置 `error`（忽略已被后续发布替换的旧子进程退出），把 `(hostId, port)` 加进 `#restoreFailures`，记 warn，主机保持 `connected`。转发失败不是主机失败，agent 隧道是兄弟不是依赖。`#stopForwards` 在手动/健康断开、host 被删除、`dispose()` 或安全开关关闭时停止该主机全部子进程并清行（`dispose` 与断开后记录里的意图保留，供下次惰性重建；安全开关关闭时还清空 `#restoreStarted` / `#restoreFailures`，重新开启后由 `state()` 再次惰性重建）。
- 本地端口来自 `planLocalPort`（`ssh/forward.ts`）：优先探测远端同号在本机 `bindHost` 上是否空闲（`portIsFree`），空闲就用它，否则用 `allocateLoopbackPort` 取临时端口。没有显式指定本地端口的入口。规划与 `ssh` 实际绑定之间不是原子的：探测端口后会释放，别人可能抢走；`PortForwardTunnel.start` 只在 `ssh` stderr 含 `Address already in use` 或 `cannot listen to port`（`LOCAL_BIND_REFUSALS`）时把错误标记为 `LocalError` `details.localPortInUse = true`，`localPortWasTaken` 只认这个标记。`#publishPortOnce` 对这种情况换端口重试，最多 `MAX_PORT_ATTEMPTS = 3` 次总尝试（含刚失败的一次），已失败的端口记入 `taken` 不再被优先选中；`ssh` 被拒、主机不可达、argv 错误或其它 stderr（包括 `Could not request forward` 这种也涵盖远端拒绝的措辞）不重试，直接形成该端口的 `error` 行。

## 4. 什么东西到达浏览器

`host/ports/publish`（`host-api/handler.ts`）回 `{ forward }`（一行 `PortForwardRuntime`），一次点击不用再问第二个问题就知道绑定的端口与本机 authority。点击路径在 `packages/local-plugin/src/client/link-forwarding.ts`：

1. 一个捕获阶段、挂在 `document` 上的 `click` 监听器处理主键（`button === 0`）且尚未 `defaultPrevented` 的点击。监听器先读每轮（`REFRESH_MS = 1_000` ms 定时器）刷新的安全快照 `api.security()`：其 `effective.allowPortForwarding` 为假时不拦截（初始值乐观允许；Host 不可达时保留上一次答案，`publishPort` 在点击路径上再执行同一策略）。anchor 由 `anchorFrom` 从 `event.composedPath()` 中找到第一个 `matches('a[href]')` 的 `Element` 得到——转写渲染在 shadow root 里，点击跨过边界到 `document` 时 `event.target` 已被重定向到宿主元素，`target.closest()` 找不到里面的 anchor；`closest()` 只在事件没有路径时作回退。`href` 交给 `parseLoopbackUrl`（`client/loopback-url.ts`），不是 loopback 目标或指向当前页面自身 origin（`isSameOrigin`）则放行原生导航。
2. 会话身份来自当前侧栏承载的会话（`ctx.get('sidebarRight').mounted.getSnapshot()`，经 `sidebarRightTabs` 与 `sidebarRight` 的非注入查找；Cordis 对未注入服务的属性读取会抛错，`ctx.get` 不会）。每个会话的镜像目标（`hostId` 或 `null`）缓存于 `targets`，由定时器按当前可见会话调用 `api.sessionMirror(sessionId)` 刷新，并在同一会话的并发请求间共享在飞 promise；`host/session/mirror` 对本地会话答 `null`，Host 不可达时保留已缓存答案而不覆盖成错误的 `null`。缓存条数超过 32 且当前会话不在其中时清空旧条目。只有镜像会话（`known` 为 `hostId`）才转发；本地会话的 `localhost:5173` 是本机服务，`known === null` 时直接让浏览器原生处理。若当前会话首次还未知（`known === undefined`），监听器先 `preventDefault()` 并 `stopImmediatePropagation()`，问 `sessionMirror`：结果是本地则重放原生导航（普通点击 `location.assign(href)`，并关掉为转发预占的窗口；带修饰键则按新标签交付 `deliverNewTab`），是镜像则继续发布。这使可见会话的第一次点击就转发，而不是第一次原生导航、第二次才生效；查询失败按 `targets` 里的旧答案或 `null` 处理。镜像目标缓存不是一次性的：本地会话后来被提升为镜像，下一次轮询覆写 `null`，后续点击开始转发。
3. 所有可能以**窗口**收场的东西在**发布端口之前**、仍在事件派发期决定。处理函数同步从 `ctx.get('sidebarRight')` 与 `ctx.get('sidebarRightTabs')` 读载体（`ForwardCarrier`：`sidebar`、`tabs`、`newTab`、`expectedSessionId`），并问 `forwardNeedsWindow`（`client/open-browser.ts`），为真时立刻 `claimForwardWindow()` 预占空白窗口（`window.open('', '_blank')` 不带 `noopener` 才能拿到句柄，随后立即把 `opener` 置空；浏览器拒绝则 `held` 为 `null`）。`forwardNeedsWindow` 为真恰好三种情况：`newTab` 为真；或 `sidebarCanOpen(sidebar)` 为假；或 `browserTabRegistered(tabs)` 为假（没有 `sidebarRightTabs.get` 或 `get('browser')` 为 `undefined`，抛错也按未注册处理）。即只有要求自己页签的修饰键或无法证明有 `browser` 类型的载体才占窗。
4. **`newTab` 只来自修饰键。** `opensOwnTab(event)` 是 `event.ctrlKey || event.metaKey || event.shiftKey || event.altKey`，与 rc5 `MarkdownAnchor` 保留原生新标签手势的修饰键列表一致。`target` 不参与判断：rc5 `MarkdownAnchor` 给每个 HTTP(S) 链接写 `target="_blank" rel="noopener noreferrer"`，但无修饰点击仍走 rc5 的默认交付；把一个 `_blank` 当作自有页签会让普通转写链接全部绕过侧栏。`newTab` 为真时 `deliverNewTab` 只认预占窗口：把窗口 `location.replace(url)`，成功即返 `'window'`；不能驱动（未预占、被用户关闭、抛错）时先 `discardClaimedWindow`，再仅在 `desktopShellPresent()` 为真时 `navigateToShell(url)`（`location.assign`，桌面外壳的 `will-navigate` 把非应用 origin 的 http(s) 导航交给 `shell.openExternal`，返 `'external'`）；否则返 `'none'`。Desktop 主窗口的 `setWindowOpenHandler` 对所有 URL 返回 `{ action: 'deny' }`，修饰键点击的预占在那是 `null`，于是走外壳外部导航。
5. `open()` 里唯一的 `await` 是 `api.publishPort(hostId, remotePort)`。点击开始时已把当时的会话 id 固定进 `carrier.expectedSessionId`。拿到行后：若 `forward.phase !== 'listening'`、`localPort === null` 或 `localHost === null`，关闭预占窗口并弹出本地化提示 `forward.errorUi`（缺省 `error.portForwardFailed`）；否则 `rewriteToLocal(url, forward.localHost, forward.localPort)` 改写地址，调用 `deliverForwardedUrl({ url, carrier, held })`，返回 `'none'` 时提示 `toast.portForwardNotOpened`（转发已建立但当前页面没有接收窗口）。`publishPort` 抛错（被拒、策略已变、连接已断）时同样关闭预占窗口并提示 `localizedError(t, error, t('error.portForwardFailed'))`，不静默失败，也不把用户送回本机远端端口。
6. `deliverForwardedUrl` 是发布后的唯一交付决定，全部同步、不含任何需要瞬时激活的动作：`newTab` 走 `deliverNewTab`；否则若 `sidebarCanOpen`，再读**当前**公开的 `sidebar.mounted?.getSnapshot()`，等于点击时的 `expectedSessionId` 才 `try { sidebar.openTab('browser', { params: { url } }) }`，成功后关闭预占窗口并返 `'sidebar'`；`openTab` 抛错、`mounted` 已变为别的会话或 `undefined`、或没有可用的侧栏面，都落到 `deliverNewTab({ url, held })`。因此：Desktop 有 `browser` 类型且侧栏 `mounted` 始终是点击时的会话时，普通左键直接进侧栏 `browser` 页签、不弹窗（此时 `forwardNeedsWindow` 为假，`held` 为 `undefined`，回退无窗口可用）；没有 `browser` 类型（默认 Web）或没有侧栏时点击时已占窗，侧栏不接收就由预占窗口承载；Desktop 拒绝 `openTab` 或会话在发布期间切换、且点击时因注册表报告了 `browser` 类型而未占窗时，由桌面外壳导航兜底到外部浏览器；既无窗口也无外壳时返 `'none'` 并提示。只有修饰键才会跳过侧栏；普通左键即使锚点带 `target="_blank"` 也按上述侧栏优先的默认交付。插件不读取 rc5 的 `linkOpening` 设置。

**自己占的窗口必须自己关。** 发布失败、`openTab` 成功后把地址交给侧栏、或 `steerClaimedWindow` 失败后转外部导航之前，都会 `discardClaimedWindow(held)`；关闭已关闭的窗口吞掉异常。`deliverNewTab` 还承载设置页 **Open remote Web UI**：`RemoteDevelopmentPanel` 的 `openWebUi` 在 `allowPortForwarding` 关闭时直接返回，否则点击时先 `claimForwardWindow()`，`await api.webUrl(host.id)` 后交给 `deliverNewTab`（先预占窗口，无句柄时走桌面外壳外部导航），失败时关窗并提示 `settings.openWebUiFailed`。

**Web UI 多一跳。** 隧道有独立的 loopback authority，从本机 DSH 页面直接导航过去是 cross-site，会被 DSH 的浏览器栅栏拒绝；端口不同也仍是同一个 site。`host/web-url` 校验 `allowPortForwarding` 与主机已连接，取远端 `webUrl()` 返回的根路径与启动令牌，返回 `#handoffFor(id, tunnel)` 为该隧道创建的 `LoopbackHandoff`（`ssh/handoff.ts`）的 `entryUrl(path)`。handoff 页由隧道同一 loopback host 上的另一个 OS 分配端口（`server.listen(0, bindHost)`）提供，`entryUrl` 把根路径与唯一的非空 `token` 放进 fragment（`http://<tunnelHost>:<port>/handoff#<path>`），页面脚本只接受同一 `allowedOrigin`、根路径、单个非空 `token` 的目标并 `location.replace` 到隧道 origin——同 host 文档发起的下一跳是 `same-site`。响应带 `cache-control: no-store` 与 `referrer-policy: no-referrer`，只服务 `GET`/`HEAD /handoff`，不读取请求提供的目标、不缓存、不存服务端状态，也不开放任意跳转；handoff 监听器随所属隧道的创建、替换、断开或 `dispose()` 停止。这个 URL 同时用于桌面外壳的 `shell.openExternal` 交付。

**地址解析与改写。** `parseLoopbackUrl`（`client/loopback-url.ts`）先对无 scheme 的 `host:port`（正则 `BARE_HOST_PORT`，端口 `\d{1,5}` 也是把 `mailto:` / `javascript:` 挡在外面的边界）补上 `http://`，因为 `new URL('localhost:5173')` 会成功解析成 scheme `localhost:` 且主机为空，带 base 参数也改不了；随后只接受 `http:` / `https:`，主机归一后是 `localhost`、`0.0.0.0`、`::1` 或 `127/8` 字面量之一，且必须带非空、1–65535 的显式端口（默认 80/443 的网页地址不是 dev server）。相对路径与页内锚点没有 host 和端口，不认；非 loopback 主机（如 `192.168.x.x`）不认，因为远端端永远只拨 `127.0.0.1`，提前拒绝让限制可见。`rewriteToLocal` 只改 `hostname` 与 `port`（为 `forward.localHost` 与 `forward.localPort`），保留 scheme（转发承载原始 TCP，`https:` dev server 保留自己的 TLS）、路径、查询与 fragment。**它和 rc5 地址栏的解析规则不同且有意保留**：`parseBrowserAddress`（`@deepseek-ai/dsh-client-ui-sidebar-browser/src/client/browser/url.ts`）对地址栏或 typed-open 手输的裸 `localhost:5173` 补 `https://`；插件只面向渲染出的 dev 锚点，裸 `host:port` 默认 `http://`，显式 `https://` 保持 TLS。`test/node/loopback-url.test.ts` 钉住这两种结果。

转发只在持有 SSH 连接、也即画浏览器的同一台机器上有意义，所以不注册 `remote_port_forward`、`remote_ports_list`、`remote_port_forward_remove` 一类 Agent 工具：本地插件注册的工具不会被持有端口的远端会话调用，远端 agent 也没有创建转发的路由；点击与设置页是这条边界的调用方。

## 5. 值得知道的边界

| 边界 | 原因 |
|---|---|
| 本地端口与远端不同会打断写死远端号的绝对 URL | 页面会写出自己的 origin；对应行在本地端口不同于远端端口时以 `ports.mismatch` 告警，需让 dev server 用相对路径或设置 `base` / `origin` |
| Web 上 iframe 拒绝与混合内容策略照旧 | 默认 Web profile 不启用 `browser` 页签类型（`ui-sidebar-browser` 仅 desktop），转发地址按占位窗口交付；显式开启后的 Web 用沙盒 `<iframe>`，X-Frame-Options / CSP `frame-ancestors` / 混合内容策略仍生效。Desktop 用 `<webview>`，不受 iframe 嵌入限制 |
| 内网地址永不被转发 | 每条转发的远端都是字面量 `127.0.0.1`。`0.0.0.0` 与 `[::1]` 被当作**远端自己 loopback 的别名**接受，不是当作可指定主机 |
| 每主机最多 32 条转发 | `MAX_FORWARDS`；超出在 `#publishPortOnce` 抛 `port/invalid` 并点名上限 |
| 低于 1024 的本地端口从不绑定 | `MIN_LOCAL_PORT`；`forwardProblem` 校验可选本地端口，`planLocalPort` 只用 >=1024 的端口或 OS 分配的临时端口 |
| 无 scheme 的地址只有渲染成链接才会被转发 | 捕获监听器只读 `a[href]`；转写里的纯文本不可点击，改写转写 DOM 不在实现内 |
| 没有自动端口发现 | 没有列出远端监听端口的 agent 能力；一次点击或一个已发布行只点名一个已知端口 |
| 只有 TCP，只有远端 loopback | 那是 `-L` 能做的事；UDP 与远端内网代理不在范围内 |
| 地址栏手输、右键“在侧栏打开”、`onOpenRequested` 与 Browser 内部导航不转发 | 这些入口不经过 DSH 主 `document` 的 click 捕获：地址栏手输与外部触发的打开直接调用 rc5 `BrowserController.loadUrl` 或 `openTab` / `openTabIn`；Browser 的 iframe / webview 是另一个文档或进程，页内点击、重定向、`window.open` 也不回到插件监听器。落在远端 loopback 上的手输地址会在本机解析；Settings 也没有手输端口发布入口 |
| rc5 转写里的 HTTP(S) 链接普遍带 `target="_blank"` | 插件按 `opensOwnTab` 只把 ctrl/meta/shift/alt 当自有页签请求，普通左键忽略 `target`：Desktop 注册了 `browser` 类型且侧栏承载点击时的会话就进侧栏 `browser` 页签，否则按占位窗口 / Desktop 外部浏览器交付。默认 Web profile 不注册 `browser` 类型，因此 `link-forward-click` 在 Web 驱动下占位窗口交付并读到 `WP-LINK-OK`；Desktop 侧栏交付与回退由 `test/client/link-forwarding.test.ts` 证明 |

相关页：[files-and-terminals.md](files-and-terminals.md)（文件与终端靠替换 Host 服务到达远端，这里不能）、[connection.md §4](connection.md#4-隧道一条--l代理模式下再加一条--r)（agent 隧道与转发子进程的关系）、[operations.md](../usage/operations.md#5-预览远端-dev-server)（运维侧用法）、[open-items.md](../contributing/open-items.md#验收覆盖的缺口)（真实 Electron 主进程 URL 策略等未验证项）。
