# Remote dev servers in the sidebar browser

A dev server on a remote workspace is the one thing this plugin cannot route the way it routes files,
terminals and Git, so it is worth stating why — and what it does instead.

## 1. The sidebar browser is a client renderer with no Host counterpart

`@deepseek-ai/dsh-client-ui-sidebar-browser` is the right-Sidebar `browser` tab type. Its **Host half is
empty** (`apply` in `packages/client/ui-sidebar-browser/src/index.ts`) and its manifest declares
`dsh.client.platform: "web"`. The client half picks a carrier from `globalThis.dshDesktop?.browser`:
Web uses `createIframePage` → `IframeImpl` + `IframePresentation` (an `<iframe src>` in the DSH document),
Desktop uses `createElectronPage` → `ElectronWebViewImpl` (a native `<webview>` under a main-process lease).
Both navigate with `element.src` / `element.loadURL(url)` **in the client**.

That matters because the file and terminal seams ([files-and-terminals.md](files-and-terminals.md)) are
unavailable here. Those work by
replacing a **Host service** that both the Host and the client reach through the Gateway
(`installRemoteWorkspaceFiles` shadows `workspaceFiles`; `installRemoteTerminalController` shadows
`terminalController`). The browser has no such service: a page's bytes arrive over HTTP from wherever its
URL points, and the URL is resolved by the machine that draws the frame. There is nothing to shadow;
`sidebarRightTabs.register` is a registry with one slot per kind, and the body is dispatched under the
definition's own id, so "replacing" the browser would mean reimplementing its whole UI as a build-time
fork — the approach this repository tried for terminals and then removed, for no benefit.

So a remote dev server fails for a simpler reason than "the renderer is local": `http://localhost:5173`
typed into that browser resolves on the **user's** machine. The fix is the same one the **Open remote Web
UI** action already uses — publish the remote loopback port on local loopback, and let the unmodified
browser load it. What changed is who asks for it: not a Settings card, but a click on the address in the
transcript.

## 2. The forward

`PortForwardTunnel` (`src/ssh/forward.ts`) carries a **set** of `ForwardSpec`s in one `ssh -N` child and
emits one `-L` per entry:

```text
-L 127.0.0.1:<local>:127.0.0.1:<remote>
```

The set is capped at `MAX_FORWARDS = 32` and the local side never binds below `MIN_LOCAL_PORT = 1024`.
`publishPort` always passes a one-element set, so in practice one child carries one port — and that is
the shape this feature needed. A running `ssh` cannot gain a `-L`, so carrying a whole set on one shared
child meant publishing a second port restarted the first and dropped any page already reading through
it. That was tolerable when publishing was a deliberate visit to a Settings card; it is not tolerable
when it is a click during ordinary use.

Two properties are load-bearing and neither is configurable:

- **The remote end is the literal `127.0.0.1`.** A user-supplied host would turn this into a proxy into
  the remote LAN, so no request field, tool argument or config value ever reaches that position.
- **The local end is `127.0.0.1` and the URL says so.** `-L` binds one address, and `localhost` resolves
  to `::1` first on Windows, where the forward would refuse. `forwardUrl` in `src/hosts/types.ts` therefore
  composes `http://127.0.0.1:<port>/`, and the client never builds this string itself.

It is a **separate child from the agent tunnel** (`Tunnel`, [§4](connection.md#4-the-tunnel-two--l-r-forwards-decide-the-traffic-direction)) on purpose: the agent tunnel carries the
event streams the mirror follows, so restarting it to add a `-L` would blip every mirrored session.

## 3. Memory-only, one row per port

`HostRuntime.forwards`/`HostView.forwards` is the only state, one row per published port with
`listening` or `error`. There is no durable counterpart: `HostRecord` carries no `forwards` field, and a
registry written by an older build keeps loading because the field is now ignored rather than validated
(`HOST_STORE_VERSION` stays `1`). The reasoning is that a click is the only way a port gets published, so
a restart cannot know which of them the user still wants — persisting the set would produce rows nobody
asked for and no UI left to remove.

`publishPort` (`src/service.ts`) is the whole surface. Four refusals happen before anything is planned and
are errors rather than rows, because none of them describes a port: `portForwarding: false`, a remote
number outside 1–65535, a host that is not `connected`, and a host already carrying `MAX_FORWARDS`
children. Everything after that decision — a busy or privileged local port, or ssh refusing the `-L` —
lands in that port's row.

It is **idempotent**: a port whose child is alive
returns its existing row untouched, which is what keeps a second click on the same link from restarting
the child the open page is reading. A row in `error` is replaced rather than kept, so the next click can
clear it. The local port comes from `planLocalPort`, which prefers the remote number and falls back to an
ephemeral one; there is no explicit-local-port path any more, because the only caller has no way to name
one.

A forward failure is deliberately not
a host failure — the host stays `connected` and `PortForwardTunnel`'s exit handler records the reason for
that port alone. The agent tunnel is a sibling, not a dependency.

## 4. What reaches the browser

`host/ports/publish` (`src/host-api/handler.ts`) answers with one `forward` row, so a click learns the
bound port without asking a second question. There is no list or remove verb: the published set is
memory-only and is rebuilt by the click that needs it.

The click path lives in `src/client/link-forwarding.ts`:

1. A capture-phase `document` click listener finds `a[href]` and asks `parseLoopbackUrl`
   (`src/client/loopback-url.ts`) whether the address is a loopback dev server.
2. It reads the current Session's mirror target from a **cache**, and the cache is refreshed every
   second from `host/session/mirror` (which answers `null` for an ordinary local Session). The cache
   exists because `preventDefault()` only counts while the event is dispatching, while the Host lookup is
   a network round trip. A **cold** cache is not a reason to drop the click: the handler calls
   `preventDefault()` first, asks the Host, and then either forwards or replays the navigation it
   suppressed (`nativeNavigation`). Deferring the decision instead would make the first click navigate
   natively and only the second one forward — the manual retry this feature exists to remove. The cache
   is also **not** one-shot: a Session can start local and be promoted to a mirror, so a stale `null` is
   overwritten on the next poll rather than pinned for the life of the page.
3. Everything that can end in a window is decided **before the port publish**, while the click is
   still being dispatched. The handler reads the carrier synchronously — `ctx.sidebarRight` plus
   `ctx.sidebarRightTabs.get('browser')`, the registry lookup `openTab` consults — and asks
   `forwardNeedsWindow` (`src/client/open-browser.ts`) whether this click must claim a blank window.
   It must for a modifier asking for a tab of its own, and for any profile whose sidebar cannot prove
   it will take the URL: no column at all, a Web profile (where `ui-sidebar-browser` is disabled, so
   the column exists with no `browser` tab type), or a registry that cannot be read before one open
   has landed. It must not once the registry reports the kind — that is what keeps the steady state
   free of a placeholder tab which is closed a moment later.
4. `publishPort` is then the only `await`. Delivery after it is limited to the three actions that
   ignore transient activation: `openTab`, `location.replace` on the claimed window, and `close` when
   the port never came up. No path calls `window.open` there — a window opened after the await is
   refused by the browser without an error the page can observe, which is exactly the "clicked and
   nothing happened" report this design removes — and a throw from `openTab` falls back to the claimed
   window instead of escaping the handler. The **Open remote Web UI** action in Settings uses the same
   claim-then-steer shape around its own `host/web-url` round trip.

`rewriteToLocal` preserves the scheme, path, query and fragment, and always spells the host
`127.0.0.1`. The scheme is preserved because a forward carries raw TCP: an `https:` dev server keeps its
TLS. The host spelling is fixed because `localhost` resolves to `::1` first on Windows, where the IPv4-only
bind would refuse it.

One parsing detail is worth stating because it looks like a bug and is not: `new URL('localhost:5173')`
**succeeds** and yields scheme `localhost:` with an empty host, and a base argument does not change that.
Dev servers print scheme-less addresses constantly, so `src/client/loopback-url.ts` runs a `host:port` pattern
first and prefixes `http://` before parsing. The `\d{1,5}` port tail is what keeps `mailto:` and
`javascript:` out.

Three agent tools used to share the same service: `remote_port_forward`, `remote_ports_list` and
`remote_port_forward_remove`. They were removed. A forward only makes sense on the machine holding the
SSH connection — the same machine that draws the browser — so a tool registered by the *local* plugin can
never be called by the Session that needs the port, and the remote agent has no route to create one
either. Clicking is the only caller that is on the right side of that boundary.

## 5. Bounds worth knowing

| Bound | Cause |
|---|---|
| A local port that cannot be reused breaks the dev server's absolute URLs | The page names its own origin; the row warns with `ports.mismatch` and the fix is a relative/base URL |
| Iframe refusal and mixed content still apply on Web | The stock browser's own policy; a forward changes reachability, not embedding rules |
| A LAN address is never forwarded | The remote end of every forward is the literal `127.0.0.1`. `0.0.0.0` and `[::1]` are accepted as *names for the remote's own loopback*, not as hosts |
| At most 32 ports per host | `MAX_FORWARDS`; the refusal names the cap instead of silently dropping the 33rd click |
| A local port below 1024 is refused | `MIN_LOCAL_PORT`; a click never names a local port at all, so this only bounds the planner |
| A scheme-less address is only forwarded if it renders as a link | The interceptor reads `a[href]`; plain text in a transcript is not clickable, and rewriting transcript DOM was rejected |
| No automatic port discovery | Enumerating listeners portably needs a new agent capability and a reinstall; a click names the port |
| TCP only, remote loopback only | That is what `-L` does; UDP and remote-LAN proxying are out of scope |
