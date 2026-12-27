# 侧栏浏览器里的远端 dev server

这页写给要改端口转发、或者要解释「为什么侧栏里的 5173 打不开远端那个 dev server」的开发者：这是本插件唯一没法像文件、终端、Git 那样路由的东西，所以值得说清它为什么不行、它改用了什么办法，以及哪些入口会转发、哪些不会。

## 1. 一个只有客户端、没有 Host 对端的侧栏浏览器

`@deepseek-ai/dsh-client-ui-sidebar-browser` 是右栏的 `browser` 页签类型。它的 **Host 半边是空的**（那个包里的 `apply` 什么都不做），清单里声明 `dsh.client.platform: "web"`。**默认只有 Desktop profile 启用它**：`dsh-web-app/cordis.patch.yml` 的 `ui-sidebar-browser` 行写着 `disabled: !!js "ctx.get('profileContext')?.name !== 'desktop'"`，所以默认 Web profile 根本没有 `browser` 这个页签类型；Web profile 显式开启后，客户端半边再从 `globalThis.dshDesktop?.browser` 挑载体：没有 Desktop bridge 的 Web 用 `createIframePage` → `IframeImpl` + `IframePresentation`（沙盒 `<iframe src>`，`view/IframePresentation.ts` 的 `WEB_BROWSER_SANDBOX`），Desktop 用 `createElectronPage` → `ElectronWebViewImpl`（主进程租约下的原生 `<webview>`）。两者都在**客户端**用 `element.src` / `element.loadURL(url)` 导航。`open-browser.ts` 的 `browserTabRegistered` 与 `deliverForwardedUrl` 因此在不注册 `browser` 类型的 Web profile 里改用弹窗兜底，在 Desktop 里才可能进侧栏。

这一点要紧，因为文件与终端那两个缝（[files-and-terminals.md](files-and-terminals.md)）在这里不可用。它们是靠替换一个**Host 服务**工作的——Host 和客户端都通过 Gateway 到达那个服务（`installRemoteWorkspaceFiles` 遮蔽 `workspaceFiles`；`installRemoteTerminalController` 遮蔽 `terminalController`）。浏览器没有这样的服务：一个页面的字节是通过 HTTP 从它 URL 指的地方来的，而那个 URL 由画这个框的机器解析。没有东西可以遮蔽；`sidebarRightTabs.register` 是一个每种类型一个槽的注册表，body 按定义自己的 id 派发，所以「替换」浏览器意味着把它的整个 UI 在构建期 fork 一遍重写——这条路没有收益。

所以远端 dev server 失败的理由比「渲染器是本地的」更简单：敲进那个浏览器的 `http://localhost:5173`，在**用户**的机器上解析。修法与 **Open remote Web UI**（打开远端 Web UI）这个动作已经用的是同一个——把远端 loopback 端口发布到本地 loopback 上，让没改过的浏览器去加载它。变的是谁来要：转写里对那个地址的一次点击（`host/ports/publish` 的外部调用方只有 `link-forwarding.ts`）；目前设置页没有手输任意端口并发布的入口，Settings 卡片只列出已发布的行并允许取消发布（`panel-host-card.tsx` 的 `ForwardedRow`），**Open remote Web UI** 走的是 `host/web-url` 的 handoff，只用于远端 DSH 本身。

## 2. 转发本身

`PortForwardTunnel`（`packages/local-plugin/src/ssh/forward.ts`）在一个 `ssh -N` 子进程里带一**组** `ForwardSpec`，每一项产出一条 `-L`：

```text
-L 127.0.0.1:<local>:127.0.0.1:<remote>
```

上限是 `MAX_FORWARDS = 32`（`packages/local-plugin/src/ssh/forward.ts`），本地一侧永不绑定低于 `MIN_LOCAL_PORT = 1024` 的端口。**每个远端端口一条自己的转发**：`#forwards` 是 `Map<hostId, Map<remotePort, PortForwardTunnel>>`，所以发布第二个端口不会碰第一个，已经读过它的页面也不会掉线（`#stopForward` 只停本端口）。这条形状是刻意选的——运行中的 `ssh` 加不进一条 `-L`，而共用子进程会让每加一个端口就重启整组。`MAX_FORWARDS` 因此约束的是**每台主机的转发条数**。

两个性质是承重的，而且都不可配置：

- **远端那一头是字面量 `127.0.0.1`。** 一个用户可给的主机名会把这里变成通往远端内网的代理，所以没有任何请求字段、工具参数或配置值能到达那个位置。
- **本地那端是每条转发自己独占的 loopback address，而且 URL 也这么写。** 浏览器 Cookie 按 host 而不是端口分区，所以每条转发由 `ssh/loopback.ts` 分配一个随机的 `127/8` 地址，`forwardUrl`（`packages/local-plugin/src/hosts/types.ts`）从 `localHost` 与该端口拼出 URL，客户端从不自己组这个字符串。`localhost` 只在整台机器拒绝所有 alias 时作为 authority，绑定地址仍是 IPv4 字面量，Windows 上不会落到 `::1`。

它是**与 agent 隧道分开的另一个子进程**（`Tunnel`，见 [connection.md §4](connection.md#4-隧道一条--l代理模式下再加一条--r)），这是刻意的：agent 隧道承载镜像跟随的事件流，为了加一条 `-L` 去重启它，会让每一个镜像会话都闪一下。

## 3. 一行一个端口，意图持久、隧道不持久

`HostRuntime.forwards`/`HostView.forwards` 是**运行时**的一半：每个已发布端口一行，带 `listening` 或 `error`，描述的是一个活着的 `ssh` 子进程，所以它一分一秒都留不下来。

**存下来的是意图。** `HostRecord.publishedPorts` 记着「用户发布过哪些远端端口」，`isHostRecord` 逐项校验（每项必须是 1–65535 的整数）。重建是惰性的：只有 `listening` 的转发才被 `#rememberPublishedPort` 记进 `publishedPorts`，一条失败的**不**记，否则一个本地端口被占就会变成每次重连都被重建的永久行。重建在读到 `state()` 快照时按连接代次触发一次（`#restoreForwards`），不在 `#doConnect` 里做，**重连本身也不重建**：`#setConnected` 只清掉 `#restoreStarted` 与该主机的 `#restoreFailures`，要等下一次 `state()` 读取才把记录里的端口拉起来；只建立连接而不读 `state()` 不会恢复任何转发。当前会读到 `service.state()` 的触发源有两类：Settings 的远程开发面板挂载后每 2.5s 轮询 `api.state()`（`RemoteDevelopmentPanel.tsx` 的 `POLL_MS`，窗口重新获得 focus 与动作后也会刷新），以及客户端每秒轮询的 `host/session/mirror` 只在命中的确实是镜像 Session 时读 `service.state()`（`host-api/handler.ts`）。失败端口按 `(hostId, port)` 抑制到重连或用户显式重试，Settings 轮询不会反复拉起坏转发。发布与取消发布按 `(hostId, port)` 串行，取消会等在途发布结束，最终不留子进程、行或记录。
- `host/ports/unpublish` 与卡片上的**取消发布**移除一个端口，同时把它从记录里删掉。这不是配套功能而是前提：一条重建出来、用户却删不掉的端口会变成永久的幽灵行，记录还会在每次重启后重新造出它。

`publishedPorts` 是**可选**字段，不是一次 schema 升级：`HostStore` 对 `HOST_STORE_VERSION` 不符是直接拒绝的，所以一个必填新字段会让每一份既有的 `hosts.json` 整个加载不了，而不是仅仅缺一个值。

`publishPort`（`packages/local-plugin/src/service.ts`）仍然是全部接口。三条拒绝发生在任何计划之前，而且是错误而不是行，因为它们没有一条在描述一个端口：`portForwarding: false`、远端端口号超出 1–65535（或低于本地端口的 1 024 下限）、主机不是 `connected`。第四条——每台主机最多 `MAX_FORWARDS` 条转发——在真正建立转发的那一步判（`#publishPortOnce`），因为只有到那里才知道这个端口是否已经有一条转发在跑。那个决定之后的一切——本地端口被占或被特权保护、`ssh` 拒绝那条 `-L`——都落进那个端口自己的行里。

它是**幂等**的：一个子进程还活着的端口原样返回它已有的行，这正是让同一个链接的第二次点击不会重启已经打开的页面正在读的那个子进程的原因。`error` 状态的行被替换而不是保留，好让下一次点击能清掉它。本地端口来自 `planLocalPort`（`packages/local-plugin/src/ssh/forward.ts`），它偏好用远端号、不行再退到临时端口；已经不存在「显式指定本地端口」的路径了，因为唯一的调用方没有办法指定。

选中的端口在 `ssh` 真正绑上之前也可能被别人抢走，因此有一次换号重试——但它**窄到只在「本地端口被别人抢了」时**发生，总尝试数封顶 `MAX_PORT_ATTEMPTS`（同为 3 次，含刚失败的那一次）。`ssh` 被拒、主机不可达、argv 有问题这三类换哪个端口都是同一句话，重试只会把一个失败复制成三份，让用户读到三个原因（`#publishPortOnce`）。

一次转发失败刻意**不是**一次主机失败——主机保持 `connected`，`PortForwardTunnel` 的退出处理只记录那一个端口的原因。agent 隧道是兄弟，不是依赖。

## 4. 什么东西到达浏览器

`host/ports/publish`（`packages/local-plugin/src/host-api/handler.ts`）回一行 `forward`，所以一次点击不用再问第二个问题就知道绑定的端口。移除是 `host/ports/unpublish`，回主机视图——卡片拿它刷新整行列表，而不是自己删掉一格。

点击路径住在 `packages/local-plugin/src/client/link-forwarding.ts`：


1. 一个捕获阶段的 `document` 点击监听器找 `a[href]`，问 `parseLoopbackUrl`（`packages/local-plugin/src/client/loopback-url.ts`）这个地址是不是一个 loopback dev server。**这一步必须跨 shadow 边界找 anchor**：转写渲染在 shadow root 里，跨过边界的点击在 `document` 级监听器看到时已经被 retarget 成宿主元素，所以 `event.target.closest('a[href]')` 什么也找不到——处理函数在第一个守卫处返回，浏览器照着 `target="_blank"` 打开**原始**远端地址，也就是 `http://127.0.0.1:<remotePort>/`，在这台机器上什么都没有。修法是读 `event.composedPath()`（`anchorFrom`）；`closest()` 保留为「事件没有路径」时的回退，那是单元测试构造事件的形状。这个缺陷的特征值得记住：产品上完全静默，而三条可观测的事实在真主机上同时出现——capture 监听器从未 `preventDefault`、window 级 **bubble** 监听器仍然触发、`host/ports/publish` 一次没被调用。
2. 它从一份**缓存**里读当前会话的镜像目标，而这份缓存每秒刷新一次（`REFRESH_MS = 1_000`，`packages/local-plugin/src/client/link-forwarding.ts`），来源是 `host/session/mirror`（对一个普通本地会话答 `null`）。缓存存在是因为 `preventDefault()` 只在事件派发期间有效，而 Host 查找是一次网络往返。缓存**冷**不是丢掉这次点击的理由：处理函数先调 `preventDefault()`、问 Host、然后要么转发、要么把被它压掉的导航重放一遍（`nativeNavigation`）。改成延后决定，会让第一次点击原生导航、只有第二次才转发——正是这个功能要消灭的那种手工重试。缓存也**不是**一次性的：一个会话可以先在本地、再被提升成镜像，所以过期的 `null` 会在下一次轮询被覆写，而不是钉死在页面整个生命期里。
3. 所有可能以「一个窗口」收场的东西都在**发布端口之前**决定，此时点击还在派发中。处理函数同步读载体——rc5 的 `ctx.sidebarRight`（含公开的 `mounted`）加 `ctx.sidebarRightTabs.get('browser')`——并问 `forwardNeedsWindow`（`packages/local-plugin/src/client/open-browser.ts`）这次点击是否必须占住空白窗口。只有要求自己页签的修饰键（`opensOwnTab`：ctrl、meta、shift、alt，与 rc5 `MarkdownAnchor` 的修饰键列表一致）才算自有页签：`newTab` 为真，必须先占窗口，侧栏不参与；Desktop 主窗口拒绝 `window.open` 时由桌面外壳的导航兜底交给外部浏览器。**普通左键一律按 rc5 的默认交付，不看锚点的 `target`**：rc5 `MarkdownAnchor` 给所有 HTTP(S) 链接写 `target="_blank" rel="noopener noreferrer"`（`dsh-client-ui-primitives/src/client/markdown/render.tsx`），但无修饰点击仍由 rc5 按默认模式处理。插件与之一致——Desktop 有 `browser` 页签类型且 `mounted` 等于点击开始时的 Session 时，发布后把改写后的 loopback URL 交给 `sidebarRight.openTab('browser', { params: { url } })`；没有 `browser` 类型（默认 Web profile）、没有侧栏、`mounted` 已变化或 `openTab` 拒绝时，退回点击时占住的占位窗口，或在 Desktop 外壳里走外部浏览器导航。插件不读取 rc5 的 `linkOpening` 设置，修饰键才是自有页签的判据。任何侧栏不能证明自己会接受 URL 的 profile 也必须占住窗口。全局的“之前成功过”不再作为证明，因为 browser 类型或 Session 都可能已经变化。
4. `publishPort` 是唯一一个 `await`。点击开始时固定 `sessionId`；交付前只读公开的 `sidebarRight.mounted`，若当前屏上 Session 已变化、没有 adopted 侧栏或类型已注销，就不调用 `openTab`，改走点击前占住的窗口 / Desktop 外部导航，两者都不可用时弹出本地化提示。行失败或被 catch 的发布也会关闭占位窗口并提示 `forward.errorUi`，不再静默。`openTab` 抛异常会退回占位窗口。

**Web UI 多一跳。** 隧道有独立的 loopback authority，从本机 DSH 页面直接导航过去是 cross-site，会被 DSH 的浏览器栅栏拒绝；端口不同也仍是同一个 site。`host/web-url` 返回隧道 host 上另一个端口提供的 handoff 页（`ssh/handoff.ts`），目标路径与启动令牌放在 fragment 里，由该页的脚本 `location.replace` 到隧道 origin——同 host 文档发起的下一跳是 `same-site`。handoff 服务随每条隧道创建与停止，不缓存、不带来源、不放任意跳转；这个 URL 也用于桌面外壳的 `shell.openExternal`。
5. 上面三个动作都失败之后还有一条**只在桌面外壳里**才走的第四种交付：普通导航。桌面应用的主窗口对 `window.open` 一律返回 `{ action: 'deny' }`，只把 http(s) 地址转手给 `shell.openExternal`，所以占位窗口在应用里必然拿到 `null`。主窗口的 `will-navigate` 会把任何不属于应用自身 origin 的 http(s) 地址拦下并交给 `shell.openExternal`——落点与占住的窗口本该打开的是同一个外部浏览器。它不需要瞬时激活（`location.assign` 就是一次普通导航），所以放在最后、而且只在 `desktopShellPresent()` 为真时才用：在普通浏览器（Web profile）里，同一个调用会把 DSH 页面整个换成转发地址，把应用弄丢。判定条件是「存在真实的 `dshDesktop.browser` 产品桥」，而不是「这个全局对象存在」，因为只有主 frame 才拿到完整桥，Web 侧连 preload 都没有（见 `packages/local-plugin/src/client/open-browser.ts`）。

两条路径共用这一层兜底：`deliverForwardedUrl`（转写里的链接）与 `RemoteDevelopmentPanel.tsx` 的 `openWebUi`。

`rewriteToLocal`（`packages/local-plugin/src/client/loopback-url.ts`）保留 scheme、路径、查询与片段，并把主机写成该转发行的 `localHost`。保留 scheme 是因为转发承载的是原始 TCP：一个 `https:` 的 dev server 保有自己的 TLS。

有一个解析细节值得说，因为它看起来像 bug 而不是：`new URL('localhost:5173')` **会成功**，并给出 scheme `localhost:` 和一个空主机，传一个 base 参数也改不了。dev server 天天打印带不上 scheme 的地址，所以 `packages/local-plugin/src/client/loopback-url.ts` 先跑一个 `host:port` 模式、补上 `http://` 再解析。那个 `\d{1,5}` 的端口尾巴是把 `mailto:` 和 `javascript:` 挡在外面的东西。

**它和 rc5 地址栏的解析规则不一样，而且不应强行统一。** rc5 的 `parseBrowserAddress`（`@deepseek-ai/dsh-client-ui-sidebar-browser/src/client/browser/url.ts`）对地址栏与 typed-open 手输的裸 `localhost:5173` 补的是 `https://`（用显式 scheme 的正则判别，见 `parseBrowserAddress`）；插件 `parseLoopbackUrl` 只面向渲染出来的 loopback 锚点，裸 `host:port` 默认按 dev server 的 `http://` 处理（`loopback-url.ts` 的 `absolutize`）。若把插件也改成 `https://`，正是无 scheme 的 dev 链接（默认是 HTTP）会转发失败；所以这里保留 `http://`。两条边界都由测试钉住：`test/node/loopback-url.test.ts` 断言裸 `localhost:5173` → `http://localhost:5173/`、显式 `https` 保持 `https`、`rewriteToLocal` 保留 scheme；rc5 那条口径是手输地址栏补 `https://`，不是插件的解析契约。

转发只在持有 SSH 连接的那台机器上有意义——也就是画浏览器的同一台机器——所以 `remote_port_forward`、`remote_ports_list`、`remote_port_forward_remove` 三个 Agent 工具不存在：由**本地**插件注册的工具永远不可能被需要那个端口的会话调用，而远端 agent 也没有创建一条的路由。点击是外部唯一站在那条边界正确一侧的调用方。

## 5. 值得知道的边界

| 边界 | 原因 |
|---|---|
| 一个没法复用的本地端口会打断 dev server 的绝对 URL | 页面会写出自己的 origin；对应的行用 `ports.mismatch` 告警，修法是相对路径或 `base` URL |
| Web 上 iframe 拒绝与混合内容依然生效 | 默认 Web profile 根本不启用 `browser` 页签类型（`ui-sidebar-browser` 仅 desktop），转发地址按 Web 弹窗交付；显式开启后的 Web 走沙盒 `<iframe>`，原生浏览器的 X-Frame-Options / CSP frame-ancestors / 混合内容策略照旧，一次转发改变的是可达性，不是嵌入规则。Desktop 用 `<webview>`，不受 iframe 嵌入限制 |
| 内网地址永不被转发 | 每条转发的远端都是字面量 `127.0.0.1`。`0.0.0.0` 与 `[::1]` 被当作**远端自己 loopback 的别名**接受，不是当作主机 |
| 每主机最多 32 个端口 | `MAX_FORWARDS`；拒绝会点名这个上限，而不是悄悄丢掉第 33 次点击 |
| 低于 1024 的本地端口被拒绝 | `MIN_LOCAL_PORT`；一次点击根本不指定本地端口，所以这只约束规划器 |
| 无 scheme 的地址只有渲染成链接才会被转发 | 拦截器只读 `a[href]`；转写里的纯文本点不动，而改写转写 DOM 的方案被否掉了 |
| 没有自动端口发现 | 可移植地枚举监听端口需要一个新 agent 能力和一次重装；一次点击会点名端口 |
| 只有 TCP，只有远端 loopback | 那是 `-L` 能做的事；UDP 与远端内网代理不在范围内 |
| 地址栏手输、右键「在侧栏打开」、`onOpenRequested` 与 Browser 内部导航不转发 | 这些入口不经过 DSH 主 `document` 的 click 捕获：地址栏手输和外部触发的打开直接调用 rc5 `BrowserController.loadUrl` 或 `openTab`、`openTabIn`；地址栏与 typed-open 会先按 rc5 `parseBrowserAddress` 解析；Browser 的 iframe / webview 是另一个文档或进程，页内点击、重定向、`window.open` 也不回到插件监听器。当前没有在这些入口上做 URL 改写，Settings 也没有可手输端口来发布的入口；落在远端 loopback 上的手输地址会在本机解析。 |
| rc5 转写里的 HTTP(S) 链接普遍 `target="_blank"` | rc5 `MarkdownAnchor` 对所有 HTTP(S) 锚点写 `target="_blank" rel="noopener noreferrer"`，但普通左键按默认交付：Desktop 有 `browser` 页签类型且侧栏承载当前 Session 时是侧栏 browser 页签，否则是窗口。插件只把 ctrl/meta/shift/alt 修饰键当自有页签，忽略 `target`：普通左键（即使带 `target="_blank"`）按侧栏优先交付，侧栏不可用或 `openTab` 拒绝时退回占位窗口 / Desktop 外部浏览器；只有修饰键进自有新窗口或外部浏览器。默认 Web profile 不注册 `browser` 类型，所以 `link-forward-click` 在 Web 驱动下仍是占位窗口弹窗成功读到 `WP-LINK-OK`；Desktop 侧栏交付由 `test/client/link-forwarding.test.ts` 证明。 |

相关页：[files-and-terminals.md](files-and-terminals.md)（为什么文件与终端能靠替换服务做到、这里不能）、[connection.md §4](connection.md#4-隧道一条--l代理模式下再加一条--r)（agent 隧道与这条转发的关系）、[operations.md](../usage/operations.md)（运维侧怎么用这个功能）。
