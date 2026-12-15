# 侧栏浏览器里的远端 dev server

这页写给要改端口转发、或者要解释「为什么侧栏里的 5173 打不开远端那个 dev server」的开发者：这是本插件唯一没法像文件、终端、Git 那样路由的东西，所以值得说清它为什么不行、以及它改用了什么办法。

## 1. 一个只有客户端、没有 Host 对端的侧栏浏览器

`@deepseek-ai/dsh-client-ui-sidebar-browser` 是右栏的 `browser` 页签类型。它的 **Host 半边是空的**（那个包里的 `apply` 什么都不做），清单里声明 `dsh.client.platform: "web"`。客户端半边从 `globalThis.dshDesktop?.browser` 挑一个载体：Web 用 `createIframePage` → `IframeImpl` + `IframePresentation`（DSH 文档里的一个 `<iframe src>`），Desktop 用 `createElectronPage` → `ElectronWebViewImpl`（主进程租约下的原生 `<webview>`）。两者都在**客户端**用 `element.src` / `element.loadURL(url)` 导航。

这一点要紧，因为文件与终端那两个缝（[files-and-terminals.md](files-and-terminals.md)）在这里不可用。它们是靠替换一个**Host 服务**工作的——Host 和客户端都通过 Gateway 到达那个服务（`installRemoteWorkspaceFiles` 遮蔽 `workspaceFiles`；`installRemoteTerminalController` 遮蔽 `terminalController`）。浏览器没有这样的服务：一个页面的字节是通过 HTTP 从它 URL 指的地方来的，而那个 URL 由画这个框的机器解析。没有东西可以遮蔽；`sidebarRightTabs.register` 是一个每种类型一个槽的注册表，body 按定义自己的 id 派发，所以「替换」浏览器意味着把它的整个 UI 在构建期 fork 一遍重写——这条路由本仓库为终端试过、后来又删掉了，没有任何收益（[pitfalls.md](../contributing/pitfalls.md#在浏览器里替换sidebar-browser)）。

所以远端 dev server 失败的理由比「渲染器是本地的」更简单：敲进那个浏览器的 `http://localhost:5173`，在**用户**的机器上解析。修法与 **Open remote Web UI**（打开远端 Web UI）这个动作已经用的是同一个——把远端 loopback 端口发布到本地 loopback 上，让没改过的浏览器去加载它。变的是谁来要：不是设置页的一张卡片，而是转写里对那个地址的一次点击。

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

**存下来的是意图。** `HostRecord.publishedPorts` 记着「用户发布过哪些远端端口」，`isHostRecord` 逐项校验（每项必须是 1–65535 的整数）。这一条曾经反着写：那时的理由是「点击是端口被发布的唯一途径，所以一次重启没法知道用户还想要其中哪几个——持久化这一组会产出没人要、也没有 UI 能删掉的行」。前半句是真的，后半句是**当时没有建那半个 UI**，而不是建不了；代价是每次重连都丢掉全部发布行，而 `autoProvision` 在多数连接上都会重连。

现在两半都有：

- 一条 `listening` 的转发被记进 `publishedPorts`；一条失败的**不**记，否则一个本地端口被占就会变成每次重连都重建的永久行。
- 重建是**惰性**的，发生在卡片读 `forwards()` 的那一刻（`#restoreForwards`，一次两条）。不在 `#doConnect` 里做：一台记了三十个端口的主机若在连接时全部拉起，会在每次重连——包括 provision 触发的那几次——生出三十个 `ssh` 子进程。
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
3. 所有可能以「一个窗口」收场的东西都在**发布端口之前**决定，此时点击还在派发中。处理函数同步读载体——`ctx.sidebarRight` 加 `ctx.sidebarRightTabs.get('browser')`，也就是 `openTab` 会查的那次注册表查找——并问 `forwardNeedsWindow`（`packages/local-plugin/src/client/open-browser.ts`）这次点击是否必须占住一个空白窗口。要求自己一个页签的修饰键必须；任何侧栏不能证明自己会接受这个 URL 的 profile 也必须：完全没有那一栏、Web profile（那里 `ui-sidebar-browser` 是禁用的，所以那一栏存在但没有 `browser` 页签类型），或者一个在有一次打开落地之前读不到的注册表。一旦注册表报出了那种类型，它就**不**必须——这正是稳态里没有「刚建就被关掉的占位页签」的原因。
4. `publishPort` 于是成了唯一一个 `await`。它之后的交付被限制在三个忽略瞬时激活的动作：`openTab`、在被占窗口上 `location.replace`、以及端口最终没起来时的 `close`。那段代码里没有任何路径调 `window.open`——在 await 之后打开的窗口会被浏览器拒绝，而且不给出页面能观察到的错误，那正是这个设计要消灭的「点了没反应」——而 `openTab` 抛异常时会退回被占的窗口，而不是逃出处理函数。设置里的 **Open remote Web UI** 动作用的是同一个「先占后导」的形状，绕着它自己的 `host/web-url` 往返。

**Web UI 还多一跳。** 隧道使用独立的 loopback authority 之后，从本机 DSH 页面直接导航过去是 cross-site，会被 DSH 的浏览器栅栏拒绝；端口不同也仍是同一个 site。`host/web-url` 因此返回的是隧道 host 上另一个端口提供的 handoff 页（`ssh/handoff.ts`），目标路径与启动令牌放在 fragment 里，由该页的脚本 `location.replace` 到隧道 origin——同 host 文档发起的下一跳是 `same-site`。handoff 服务随每条隧道创建与停止，不缓存、不带来源、不放任意跳转；这个 URL 也用于桌面外壳的 `shell.openExternal`（外部浏览器同样经这一跳）。
5. 上面三个动作都失败之后还有一条**只在桌面外壳里**才走的第四种交付：普通导航。这条补充是必须的，因为桌面应用对 `window.open` 的回答永远是 `deny`——`lib/main.js` 里那个主窗口的 `setWindowOpenHandler` 不区分 URL 地返回 `{ action: 'deny' }`，只把 http(s) 地址转手给 `shell.openExternal`。于是「占住一个空白窗口」在应用里**必然**拿到 `null`，只靠这个句柄交付的动作在桌面端等于什么都不做：按钮转一下就恢复，没有标签页，也没有报错。这是 v1.4.0 引入先占后导之后留下的桌面端缺陷，1.5.0 之后才被发现并修掉；现在的判据是「载体在不在」，不看那个返回值（见 `packages/local-plugin/src/client/open-browser.ts`）。

同一条导航之所以能替代那个句柄，是因为主窗口的 `will-navigate` 会把任何不属于应用自身 origin 的 http(s) 地址拦下并交给 `shell.openExternal`——落点与占住的窗口本该打开的是同一个外部浏览器。它不需要瞬时激活（`location.assign` 就是一次普通导航），所以放在最后、而且只在 `desktopShellPresent()` 为真时才用：在普通浏览器（Web profile）里，同一个调用会把 DSH 页面整个换成转发地址，把应用弄丢。判定条件是「存在真实的 `dshDesktop.browser` 产品桥」，而不是「这个全局对象存在」，因为只有主 frame 才拿到完整桥，Web 侧连 preload 都没有。

两条路径共用这一层兜底：`deliverForwardedUrl`（转写里的链接）与 `RemoteDevelopmentPanel.tsx` 的 `openWebUi`。

`rewriteToLocal`（`packages/local-plugin/src/client/loopback-url.ts`）保留 scheme、路径、查询与片段，并把主机写成该转发行的 `localHost`。保留 scheme 是因为转发承载的是原始 TCP：一个 `https:` 的 dev server 保有自己的 TLS。

有一个解析细节值得说，因为它看起来像 bug 而不是：`new URL('localhost:5173')` **会成功**，并给出 scheme `localhost:` 和一个空主机，传一个 base 参数也改不了。dev server 天天打印带不上 scheme 的地址，所以 `packages/local-plugin/src/client/loopback-url.ts` 先跑一个 `host:port` 模式、补上 `http://` 再解析。那个 `\d{1,5}` 的端口尾巴是把 `mailto:` 和 `javascript:` 挡在外面的东西。

转发只在持有 SSH 连接的那台机器上有意义——也就是画浏览器的同一台机器——所以 `remote_port_forward`、`remote_ports_list`、`remote_port_forward_remove` 三个 Agent 工具不存在：由**本地**插件注册的工具永远不可能被需要那个端口的会话调用，而远端 agent 也没有创建一条的路由。点击是唯一站在那条边界正确一侧的调用方。

## 5. 值得知道的边界

| 边界 | 原因 |
|---|---|
| 一个没法复用的本地端口会打断 dev server 的绝对 URL | 页面会写出自己的 origin；对应的行用 `ports.mismatch` 告警，修法是相对路径或 `base` URL |
| Web 上 iframe 拒绝与混合内容依然生效 | 那是原生浏览器自己的策略；一次转发改变的是可达性，不是嵌入规则 |
| 内网地址永不被转发 | 每条转发的远端都是字面量 `127.0.0.1`。`0.0.0.0` 与 `[::1]` 被当作**远端自己 loopback 的别名**接受，不是当作主机 |
| 每主机最多 32 个端口 | `MAX_FORWARDS`；拒绝会点名这个上限，而不是悄悄丢掉第 33 次点击 |
| 低于 1024 的本地端口被拒绝 | `MIN_LOCAL_PORT`；一次点击根本不指定本地端口，所以这只约束规划器 |
| 无 scheme 的地址只有渲染成链接才会被转发 | 拦截器只读 `a[href]`；转写里的纯文本点不动，而改写转写 DOM 的方案被否掉了 |
| 没有自动端口发现 | 可移植地枚举监听端口需要一个新 agent 能力和一次重装；一次点击会点名端口 |
| 只有 TCP，只有远端 loopback | 那是 `-L` 能做的事；UDP 与远端内网代理不在范围内 |

相关页：[files-and-terminals.md](files-and-terminals.md)（为什么文件与终端能靠替换服务做到、这里不能）、[connection.md §4](connection.md#4-隧道一条--l代理模式下再加一条--r)（agent 隧道与这条转发的关系）、[operations.md](../usage/operations.md)（运维侧怎么用这个功能）。
