# 桌面外壳与 Web 的能力差异

这页写给两种人：要改客户端代码的人，以及要判断「这条测试到底证明了什么」的人。

插件的客户端是**同一份产物**跑在两个宿主里——DSH 桌面应用（Electron）与 DSH Web profile（浏览器）。`packages/local-plugin/package.json` 声明 `dsh.client.platform: "web"`，两边加载的是同一个 `lib/client.js`。但宿主给它的**能力面并不相同**，而且差异是**单向**的：Web 侧是普通浏览器，桌面侧在此基础上多了几个 preload 桥、少了几个浏览器行为。

这个方向决定了失败为什么难发现：**桌面侧缺的东西，在 Web 上测不出来**。全部返回 `null`，全部静默。v1.4.0 到 v1.5.0 之间 **Open remote Web UI** 在桌面端完全失效，而套件一直全绿，原因就是它跑的桩让 `window.open` 成功。

## 1. 差异表

事实全部取自安装目录里的 `resources/app.asar`（读法见 [testing.md](../contributing/testing.md)）：`lib/main.js` 是 Electron 主进程，`lib/preload-app.cjs` 是应用 preload。

| 能力 | Web profile | 桌面外壳 | 后果 |
|---|---|---|---|
| `window.open` (新窗口) | 正常，受弹窗拦截约束 | **一律被拒**：主窗口 `setWindowOpenHandler` 无差别返回 `{ action: 'deny' }` | 任何「先占窗口再导航」的形状在桌面端必然拿到 `null` |
| 外部链接 | `window.open(url, '_blank', …)` | http(s) **导航**被 `will-navigate` 拦下后交给 `shell.openExternal` | 导航是桌面端打开外部地址的**唯一**途径 |
| `location.assign(外部地址)` | 把当前页导航走（会丢掉应用） | 同上，交给系统浏览器 | 只能在外壳里用，**不能**对浏览器 profile 用 |
| `dshDesktop.browser` | 不存在（无 preload） | 主 frame 上有完整产品桥 | 判定「我在外壳里」的可靠依据 |
| `__DSH_DIRECTORY_PICKER__` | 不存在 | 存在，走原生 `dialog.showOpenDialog` | 本地目录选择在桌面端是原生对话框 |
| `uiWorkspace.pickDirectory()` | 存在，走 Host 的 `directoryPicker` | **同时存在** | 两条路都通，见 §3 |
| `navigator.clipboard` | 存在，权限由浏览器管 | 存在；主进程对**除 `media` 外的所有权限**放行 | 剪贴板可用，但见 §3 的失败静默 |
| `MutationObserver` / `Element` / DOM | 存在 | 存在（Chromium 同源） | 无差异 |
| 页面 origin | `http://127.0.0.1:<port>` | `dsh-app://app`（`standard`+`secure` 特权 scheme） | 见 §3 的同源判断 |
| CSP | 由 Host 决定 | 主进程**不注入**任何 CSP | 无差异 |

「桌面 = Web + preload 桥 − `window.open`」这句话里，减号那一项是最贵的：它是**静默**的，没有异常、没有返回值能区分「用户拦了」与「外壳拒绝」。

## 2. 判定「我在外壳里」的唯一可靠依据

```ts
const desktop = (globalThis as { dshDesktop?: { browser?: { acquire?: unknown } } }).dshDesktop
const inShell = typeof desktop?.browser?.acquire === 'function'
```

三条注意：

- **不要测 `dshDesktop` 这个全局本身**。preload 在非主 frame 上也会执行，但只暴露 `{ protocolVersion: 1 }`，没有产品桥。测 `browser.acquire` 才等价于「这是主 frame 且桥装好了」。
- **不要测 `dsh-app:` 协议**。客户端插件跑在 `dsh-app://app` 下，但把协议名硬编码进业务代码会让 Web 侧的测试更难写，而且判断的是「我是不是应用页」而非「我有没有外部打开能力」。
- **不要测 `process` / `require`**：`sandbox: true` + `contextIsolation: true`，渲染进程里都没有。

`open-browser.ts` 的 `desktopShellPresent()` 是这条判定的唯一实现，任何需要分叉的地方都应该问它，而不是各写一份。

## 3. 已经踩过或容易踩的坑

### 3.1 「先占窗口」在桌面端永远失败

v1.4.0 把「点击后跳转」改成「点击时占住空白窗口、拿到 URL 后用 `location.replace` 导航过去」，正确解决了浏览器里 await 之后 `window.open` 被拒的竞态。但桌面外壳对 `window.open` **一律 deny**，于是占窗口必然返回 `null`，整个动作退化成「关掉刚被拒绝的占位窗口」：按钮转了、停了、什么都没发生。

修法是增加第四种载体（导航），并且**只在 `desktopShellPresent()` 为真时**使用。`ForwardDelivery` 因此是 `'sidebar' | 'window' | 'external' | 'none'`。

这条对**所有**「新窗口」语义都成立，不只是设置页那个按钮：`ctrl`/`meta`/`shift` 点击与 `target=_blank` 在桌面端同样拿不到窗口，所以这类点击也必须能落到导航上，否则就是「发布了一个端口、然后什么也没打开」。

### 3.2 同源判断不能只看 origin 字符串

`location.origin` 在桌面端是 `dsh-app://app`。`loopback-url.ts` 的 `isSameOrigin` 比较协议、主机与端口，`dsh-app:` 与 `http://127.0.0.1:<port>` 天然不同源，所以「点回本页的链接」这条拒绝在桌面端**不会触发**——但也不需要它触发：本页不在 loopback 上。真正要小心的是反过来——不要因为 origin 看起来不像 http 就假设「这里没有浏览器语义」。

### 3.3 剪贴板失败是静默的

两处写剪贴板：`session-id-copy.ts` 与 `panel-workspaces.tsx` 的 `copyPath`。桌面端主进程对非 `media` 权限一律 `callback(true)`，所以通常可用；但写失败发生在 `.catch`/第二个参数里，`panel-workspaces.tsx` 那处连提示都不给。这不是宿主差异，而是两处实现不一致：`session-id-copy` 至少会 toast 一条 `toast.sessionIdCopyFailed`。

### 3.4 目录选择有两条路，不要只测一条

`workspace-add.ts` 的 `pickLocalDirectory` 依次尝试 `__DSH_DIRECTORY_PICKER__` → `uiWorkspace.pickDirectory()` → `ctx.remote.directoryPicker`。桌面端第一条命中，Web 端第二条命中。**只对着第二条写测试的用例，永远证明不了桌面端那条路是对的**；反过来也一样。

### 3.5 可见性心跳与宿主 TTL

`promotion-poll.ts` 在页面隐藏时把间隔拉长到 `HIDDEN_MS`（5s），因为宿主的可见性窗口 `VISIBLE_SESSION_TTL_MS` 也是 5s。桌面端把窗口最小化时 `visibilityState` 会变成 `hidden`，行为与浏览器切换标签页一致——这一条**没有**差异，但它是「拉伸间隔」这个设计成立的前提，改动任一侧都要重新核对余量（现在是 10 倍：`STEADY_MS` = 500ms）。

## 4. 测试为什么测不出来，以及怎么补

### 4.1 桩太理想

现有客户端测试的 `window` 桩普遍长这样：

```ts
window: { open: () => ({ opener: {}, location: { replace() {} }, close() {} }) }
```

它模拟的是**浏览器里弹窗没被拦**的理想情况。桌面端对应的桩是 `open` 返回 `null`**且** `location.assign` 存在——两者缺一不可，只测前者会漏掉「没有第二条载体」的对照。

所以每个涉及外部打开的用例应当成组出现：

- 浏览器桩 + `open` 成功 → 交付到占住的窗口；
- 浏览器桩 + `open` 返回 `null` → **什么都不做**（导航在浏览器里会丢掉应用）；
- 外壳桩（`open` 返回 `null` + `dshDesktop.browser.acquire`）→ 落到导航。

第三组缺了，这类缺陷就永远回归不了。`link-forwarding.test.ts` 的 `a refused claim inside the desktop shell` 与 `open-web-ui.test.ts` 的同名用例是模板。

### 4.2 两套套件需要同一个宿主，两种形态

宿主桩不能各写一份，否则「桌面端是什么样」会有两个定义，而它们迟早会漂移——这正是本页要防的那类问题，只是上升了一层。`test/support/host-double.ts` 因此只定义一次，并从同一份定义导出两种形态：

- `hostSurfaces(double)` 给**加载构建产物**的套件（`open-web-ui.test.ts`）。`client-bundle-fixture.ts` 把 `lib/client.js` 求值在一个 VM 沙箱里，沙箱的全局**就是**传进去的那些值，所以宿主必须在 `loadClientBundle` 的入参里，事后写 `globalThis` 是看不见的。
- `installHostGlobals(double)` 给**直接 import 源码**或跑读 `globalThis` 的模块的套件。

这条区别本身值得记住：把宿主桩装在 `globalThis` 上却指望构建产物读到它，会让每个用例都走同一条路径——而失败长得像「用例写错了」，不像「桩没生效」。

### 4.3 断言要能被变异杀掉

「什么都没发生」是最难证明的断言：监听器根本没装上时，调用日志也是空的。本仓库的惯例是每组否定断言配一条**阳性对照**——同一份桩、只差一个字段，证明确实会动。`link-forwarding.test.ts` 的 `navigation that must stay native` 组就是按这个写法组织的，改机制时先看它。

每条新增用例都应当能回答一个问题：**删掉它保护的那行代码，它会红吗？** 本页加入时新增的用例都做了这个检查（`open-web-ui` 的桌面分支、`link-forwarding` 的修饰键分支、`workspace-add-dialog` 的桌面 picker 分支、`clipboard` 的拒绝分支，各删一行即各自变红）。


## 5. 改动客户端时的检查清单

1. 这段代码会打开地址吗？→ 先问 `desktopShellPresent()`，别假设 `window.open` 能成。
2. 它写剪贴板、选目录、读可见性吗？→ 对照 §1 的表，确认两边都有可用实现。
3. 新增的测试有没有一条**外壳桩**？只有浏览器桩的用例对桌面端没有证据力。
4. 否定断言旁边有没有阳性对照？删掉被保护的那行，它会红吗？
5. 涉及 `location.assign` 的新用法：它会不会在 Web profile 里把应用导航走？
6. 宿主桩从 `test/support/host-double.ts` 取，不要在本套件里另拼一个 `window`。

相关页：[port-forwarding.md](port-forwarding.md)（第四种载体的完整推导）、[testing.md](../contributing/testing.md)（真实主机与沙箱怎么跑）、[pitfalls.md](../contributing/pitfalls.md)（这类缺陷的历史）。
