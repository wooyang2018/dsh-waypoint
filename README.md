# dsh-waypoint

[![CI](https://github.com/wooyang2018/dsh-waypoint/actions/workflows/ci.yml/badge.svg)](https://github.com/wooyang2018/dsh-waypoint/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-waypoint.svg)](https://www.npmjs.com/package/dsh-waypoint)
[![npm downloads](https://img.shields.io/npm/dm/dsh-waypoint.svg)](https://www.npmjs.com/package/dsh-waypoint)
[![GitHub release](https://img.shields.io/github/v/release/wooyang2018/dsh-waypoint.svg)](https://github.com/wooyang2018/dsh-waypoint/releases)
[![License](https://img.shields.io/github/license/wooyang2018/dsh-waypoint.svg)](LICENSE)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

English | [Chinese](README.zh.md)

**SSH remote development for DeepSeek Harness (DSH) that behaves like a local session.**

`dsh-waypoint` is a DSH plugin that turns a remote Linux or macOS host into a local workspace and
Session in the DSH Desktop UI. Add an SSH host once: the plugin provisions the remote DSH runtime
itself, mirrors remote workspaces and Sessions into the local sidebar, and opens a remote Session in
the **ordinary Conversation UI** — the same transcript, composer, tool cards, stop control, and
session list as a local Session. Remote terminals, files, approvals, questions, and dev servers all
travel over the same SSH tunnel.

## Quick start

1. In DSH Desktop, open **Plugins → Add plugin** and enter `dsh-waypoint` (or install the exact
   version with `dsh-waypoint@3.0.1`).
2. Restart DSH when prompted, then open **Settings → Remote development** and click **Connect** on an
   SSH host from your `~/.ssh/config`.
3. Create a workspace on that host and send a prompt. The remote Session opens in the normal
   Conversation UI; its terminal, files, and dev servers are available from the same window.

[Getting started](docs/usage/getting-started.md) walks through every click and what you should see.

![Screenshot of a mirrored remote Session in the DSH Desktop Conversation UI, with the remote terminal open in the right sidebar at /tmp/waypoint-demo](https://raw.githubusercontent.com/wooyang2018/dsh-waypoint/main/packages/local-plugin/screenshots/session-terminal.png)

## Why dsh-waypoint

- **A real local Conversation UI for remote Sessions.** The remote DSH runs the turn; the local
  sidebar, transcript, composer, tool cards, stop control, and session list stay the ones you already
  use.
- **No manual remote setup.** The plugin installs the remote DSH runtime and `dsh-waypoint-agent`
  over SSH, starts `dsh web`, and keeps the tunnel healthy.
- **One tunnel for the whole remote workflow.** Terminals, workspace files, `@` references, dev-server
  previews, approvals, and `ask_user_question` cards all cross the same authenticated SSH tunnel.
- **Your model key, your choice.** Use the local credential proxy to keep the key on this machine, or
  copy it to the remote host for direct model calls.

## Who is it for

- Developers who keep a **remote GPU workstation or cloud dev machine** and want the DSH experience
  on their laptop.
- Teams running **DeepSeek Harness on a shared Linux or macOS host** who want remote workspaces and
  Sessions in the local desktop UI.
- Home-lab and self-hosted users who already manage hosts in `~/.ssh/config` and want remote
  terminals, files, and dev servers without a second client.
- Anyone comparing **plain SSH**, **VS Code Remote**, and the **remote DSH Web UI** who wants the
  remote agent's work to appear in the local DSH Conversation UI.

## How it compares

| | Plain SSH | VS Code Remote | Remote DSH Web UI | dsh-waypoint |
|---|---|---|---|---|
| Where you work | Local terminal | Local editor | Remote browser | Local DSH Desktop Conversation UI |
| Remote DSH runtime | Install manually | Not applicable | Install manually | Provisioned by the plugin over SSH |
| Workspaces and Sessions | Terminal paths only | Editor folders | Remote DSH UI | Mirrored into the local sidebar and Conversation UI |
| Terminal, files, dev server | Manual SSH and port forwarding | Built into the editor | On the remote host | Native panels over one SSH tunnel |
| Approvals and questions | Terminal prompts | Not applicable | Remote browser | Local approval and question cards |

These are different tools rather than a strict ranking: VS Code Remote is editor-first, plain SSH is
terminal-first, and the remote DSH Web UI is browser-first. `dsh-waypoint` is for keeping the DSH
Conversation UI local while the runtime and tools stay on the remote host.

## Contents

- [Quick start](#quick-start)
- [Why dsh-waypoint](#why-dsh-waypoint)
- [Who is it for](#who-is-it-for)
- [How it compares](#how-it-compares)
- [Supported environment](#supported-environment)
- [What works now](#what-works-now)
- [Install](#install)
- [Use](#use)
- [Documentation](#documentation)

```text
Local DSH                                           Remote host
┌────────────────────────────────────────┐          ┌──────────────────────────────────┐
│ normal sidebar + Conversation UI       │          │ dsh web (installed by plugin)    │
│  local mirror Session + Agent façade   │          │ dsh-waypoint-agent               │
│  host registry / auto provisioning     │          │  workspace/session write         │
│  direct key or local key proxy         │          │  remote tools + model calls      │
│  authenticated /api route              │          │                                  │
└────────────────────────────────────────┘          └──────────────────────────────────┘
```

## Supported environment

This plugin is developed for the **official DSH Desktop application**. Supported DSH versions:

| Component | Version |
|---|---|
| [DSH Desktop / official client](https://github.com/deepseek-ai/deepseek-harness) | [**0.4.0-rc.1**](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1) (tested) |
| Plugin | [**3.0.1**](https://www.npmjs.com/package/dsh-waypoint) |
| Remote DSH runtime | [**0.4.0-rc.1**](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1) (tested; new installs follow the local DSH version) |
| Remote Node.js | [**22.19+**](https://nodejs.org/en/download) (one-click nvm + latest LTS install from the host card) |
| Remote OS | Linux or macOS |

Only the official DSH Desktop client is a verified GUI target. Other DSH GUI plugins, community forks,
modified clients, and non-DSH GUIs have **not** been tested. This release supports the DSH 0.3 line
(`>=0.3.0-rc.5 <0.4.0-0`); earlier minor lines are refused by the package's dependency range. New
remote installs follow the local DSH runtime version.

## What works now

Everything below works against a real SSH host, with no client fork:

- Plugin-owned remote provisioning over SSH, including the local development build
  (`scripts/dev/install-local.mjs`)
- Host registry, discovery, SSH tunnel, health, reconnect
- Remote workspaces appear as normal local workspaces
- Remote sessions appear in the normal sidebar, and open in the normal Conversation UI
- Localized UI follows the DSH language (zh / en)
- Prompts, stop, transcripts, tool cards, usage
- Per-host model key source (local proxy or remote direct)
- Remote model catalog, offered in the model menu for mirrored Sessions
- Restart the remote DSH without reinstalling (a `systemd` unit or a `nohup` launch, whichever the host actually runs)
- Open the remote DSH Web UI through the tunnel
- Remote file tree and file previews, agent-backed over the SSH tunnel
- Remote workspace search from the native file panel, by name or workspace-relative path
- Remote terminal per Session — local Sessions keep the local PTY, remote Sessions use the remote
  agent's PTY over the SSH tunnel
- Remote dev servers in the right-sidebar browser, through loopback port forwards (see below)
- Agent tools for host/workspace/session operations, switchable off by group
- Approval prompts bridged into the local UI
- `ask_user_question` cards bridged into the local UI too, so a remote agent that needs a decision
  does not stall waiting for an answer that only ever appeared in the remote Web UI
- Native Forge panel and remote worktrees on mirrored Sessions, delegated to the remote DSH's own
  `forgePanel` controller, with connection-time enabling of the installed official Forge bundle when
  the host's effective `autoProvision` is on and native archive-time worktree cleanup (unit-tested;
  real-host rc5 UI acceptance is still pending — see [open-items.md](docs/contributing/open-items.md#验收覆盖的缺口))

> Remote file and terminal operations require the agent-backed API. If the connected remote agent is
> older, file/terminal actions fail with a Reinstall instruction instead of opening extra SSH
> connections.

## Requirements

**Local:** official [DSH Desktop](https://github.com/deepseek-ai/deepseek-harness) or DSH Web with the
same core version, plus `ssh` with key or ssh-agent auth.

**Remote:** Linux or macOS with an SSH server. [Node.js 22.19+](https://nodejs.org/en/download) is
discovered through the account's own shell, so PATH, nvm, Volta, fnm, Bun, asdf, mise, Nix, and
Homebrew all answer. Provisioning does **not** install a runtime on its own: picking a version is your
decision, and a second one on the machine is how two runtimes end up fighting over one command. A
missing or too-old Node.js stops the install with a message naming what it found. When you want the
plugin to do it, the host's `⋯` menu offers **Install remote Node.js**: one click, which checks the host
first, installs nvm and the latest LTS (`nvm install --lts`) only if it is needed, never touches a shell
startup file, and reports the outcome as a line on the card. Windows remotes are not supported.

Mirrored terminals are served by the remote DSH instance's own native `terminal-controller`; the waypoint agent is a thin proxy (`terminal.native`). PTY availability, shell discovery, screen buffers, quotas, `retain` holds and idle reclamation belong to the remote DSH terminal configuration; a terminal opens in the remote Session's current directory. A remote without the native terminal services advertises no mirror terminal capability and refuses terminal operations clearly instead of falling back to a local shell.

`pnpm` and `@deepseek-ai/dsh` are installed **globally**, into the prefix `npm prefix -g` reports, so the
`dsh` the plugin starts and the `dsh` you type yourself are the same file and the same version. Override
the prefix with `remoteGlobalPrefix` when npm's answer is not the one you want; there is no fallback
location, because a silently relocated `dsh` is exactly the divergence this removes. If that prefix is
not on your login shell's `PATH`, the install log prints the one `export PATH=…` line to add — the
installer never edits your shell startup files. A prefix npm cannot write fails the install with npm's
own error instead of installing somewhere else; note that npm writes `<prefix>/lib/node_modules` and
`<prefix>/bin`, so a machine can have one writable and not the other, which is what the installer's
`doctor` subcommand is for (`node packages/installer/lib/cli.js doctor --target <host>`).

If the remote host needs a proxy, set `remoteInstallProxy` to a URL that is reachable **from the remote
host**, for example `http://127.0.0.1:17890` when a port forward serves the proxy there. The installer
exports `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `npm_config_*` for the bootstrap. When the option
is empty, it uses the account's actual login shell (bash, zsh, fish, and other common shells) and its
login/interactive startup files to read `HTTPS_PROXY`/`HTTP_PROXY`. The same proxy is written into the
remote systemd unit (or inherited by the `nohup` process), so remote model requests use it as well, not
just the installer.

## Install

### From the DSH plugin page

Open **Plugins → Add plugin** and enter:

```text
dsh-waypoint
```

The package is published on [npm](https://www.npmjs.com/package/dsh-waypoint); DSH installs the bundle
from the registry. The package includes the remote agent asset, so there is nothing else to install.
Restart DSH when the plugin page asks for it; **Settings → Remote development** then appears.

If npmjs.com still resolves an older `latest` tag for a newly published release, install the exact
current version instead:

```text
dsh-waypoint@3.0.1
```

### From a source checkout

For development, clone the repository and run the installer:

```sh
cd /path/to/dsh-waypoint
pnpm install
pnpm -r build
node scripts/dev/install-local.mjs
```

The script builds the workspace, creates a single plugin tarball, and installs it — into the `desktop`
profile by default:

```sh
node scripts/dev/install-local.mjs              # desktop profile
node scripts/dev/install-local.mjs --profile web
```

Two things it does that a hand install does not: it stages the tarball under the profile's own DSH home
so removing the checkout cannot break the installed plugin, and it runs the CLI's own `runCli` (with the
in-process permission the reserved `desktop` profile requires) so bundle registration and the profile
lock behave exactly as in the running app. A running DSH holds plugin files open, so quit it before
installing, then reopen it to load the new bundles. A broken record left by an earlier install is
cleared with `--repair`. [docs/contributing/development.md](docs/contributing/development.md) has the detail.

## Use

1. In **Settings → Remote development**, the panel lists the hosts it found in `~/.ssh/config`. Click
   **Connect** on the alias you want; the plugin registers it and connects.
2. On first use the plugin discovers or installs the remote agent, starts remote `dsh web`, and opens
   the loopback tunnel. It also applies a model key source: hosts that never chose one use the local
   proxy, so the key stays on this machine. The card shows **Installing → Connecting → Connected**
   and the row reads **Local proxy**; switch **Model source** to **Remote direct** if that host has
   its own credentials.
3. In the sidebar **Workspaces** header, click **+**. The create dialog takes a name, a destination
   (**This computer** or a connected **Remote devices** entry), and a source folder — pick it with
   **Browse…** — then **Create workspace**. With no connected host the list offers **Connect a remote
   host…**, which opens **Settings → Remote development**.
4. The create flow opens a remote Session, creates a local mirror, and **opens it in the ordinary
   Conversation UI**. The workspace row's **New session** action uses the same remote path.
5. Type in the usual composer. The remote DSH runs the turn; the local transcript updates live. Tool
   calls, usage, stop, and multi-turn follow-ups behave like a local session.
6. The **Workspace files** and **New terminal** panels follow the selected Session: local Sessions
   use the local machine, remote mirror Sessions use the remote workspace.

The Settings page is host and workspace management. The conversation is not a popup.

## Model credentials

**The choice is per host.** Each host card has a **Model source** switch with two values (**Local
proxy** / **Remote direct**), and the collapsed row states the live result as **Local proxy** or
**Remote direct**:

- **Local proxy** — keeps the key on this machine. The remote DSH gets
  `DEEPSEEK_BASE_URL=http://127.0.0.1:47821` and a per-host placeholder key; the SSH tunnel adds
  `-R 127.0.0.1:47821:127.0.0.1:<local-proxy-port>`; the local proxy validates that token, injects the
  real key and forwards to `credentialProxyUpstream`. It also publishes this machine's provider list, so
  a mirrored Session can pick any model this machine can run.
- **Remote direct** — the remote DSH uses only its own configured credentials. The plugin does not
  write `DEEPSEEK_BASE_URL` or `DEEPSEEK_API_KEY`, copy the local key, or publish a provider overlay.

Switching a host's source restarts its remote DSH, so the switch asks for confirmation on the card
before it applies. There is no profile-wide seed: a host that never chose uses the code default
`DEFAULT_MODEL_SOURCE = 'proxy'` (`packages/local-plugin/src/hosts/types.ts`). The old
`credentialProxy`, `copyModelKey`, and `remoteModelBaseUrl` profile keys were removed and are rejected
by `resolveConfig`.

If no local key resolves, connecting a **Local proxy** host fails with `error.modelKeyMissing`:
configure `DEEPSEEK_API_KEY` on this machine or switch that host to **Remote direct**.
[docs/usage/operations.md](docs/usage/operations.md) has the operator steps.

## Agent tools

| Tool | Purpose |
|---|---|
| `remote_hosts_list` | Hosts, phases, remote facts |
| `remote_host_add` | Add an SSH host and start provisioning |
| `remote_host_connect` | Connect/reconnect/refresh |
| `remote_host_provision` | Force reinstall/restart and reconnect |
| `remote_host_restart` | Restart the remote DSH service without reinstalling |
| `remote_host_auto_provision` | Turn automatic install/update of a host on or off |
| `remote_workspace_add` | Register a remote directory |
| `remote_workspaces_list` | List remote workspaces |
| `remote_session_create` | Create a remote session |
| `remote_sessions_list` | List remote sessions |
| `remote_session_prompt` | Send a prompt |
| `remote_session_snapshot` | Read a transcript page |
| `remote_session_cancel` | Cancel the active turn |

`remote_host_add`, `remote_host_connect`, `remote_host_provision`, `remote_host_restart`, and
`remote_host_auto_provision` ask for approval before they run. The first four may open an SSH
connection, and in direct-key mode provisioning copies the local model key into the remote service
environment; `remote_host_auto_provision` writes nothing itself, but it decides whether every later
connect may reinstall that host, so approving it approves a standing change in what this plugin does
to a machine. `remote_host_restart` works on both deployments: it restarts the systemd user unit
where there is a reachable user manager and re-runs the nohup launch where there is not, and either
way installs nothing.

The whole family is optional per group. **Settings → Remote development → Agent tools** lists the
tools and offers one switch each for hosts (6), workspaces (2) and sessions (5); every group is on by
default. A group switched off is omitted from the next model request in this profile, so it costs no
context (all thirteen are about 1.5k tokens), and an open conversation shows DSH's own "tools
updated" note as the set changes. Mirrored Sessions, the Settings page and host operations do not
depend on the tools. Workspace and session tools take a `hostId`; turning the host group off leaves
them usable only with a `hostId` already present in the conversation, and the card says so.

There is deliberately no tool for publishing a port. A forward only makes sense for the machine
holding the SSH connection, which is the one drawing the browser, so it is initiated by a click rather
than by an agent.

### Previewing a remote dev server

The right-sidebar browser renders pages on **your** machine, so `http://localhost:5173` typed into it
looks for a server here, not on the remote host. In a Session mirrored from a remote host, **clicking a
loopback address in the transcript** is all it takes: the plugin publishes that port on local loopback
and opens the page in the Browser tab beside the conversation.

Recognized addresses are `127.0.0.1`, `localhost`, `[::1]`, and `0.0.0.0`, with an explicit port, as
`http://…` or as a bare `localhost:5173`. A link to a non-loopback host is left alone — the remote end
of every forward is the literal `127.0.0.1`, so a `192.168.x.x` address cannot be served.

The same port number is preferred, so a dev server's own absolute links keep working. When that number
is already taken here, an ephemeral port is used and the host's row in Settings warns that absolute URLs
naming the original port will break — serve relative paths or set the dev server's base/origin. HMR
works because the forward carries raw TCP, WebSocket included.

Which ports you published is recorded on the host, so a reconnect rebuilds them — lazily, when the
host's expanded row in Settings is shown, not all at once on connect. The tunnels themselves cannot
survive (a forward is an `ssh` child), and a rebuilt port may land on a different local number if the
original is now busy. Each row carries a **Stop publishing** action; without one a rebuilt port would
be permanent. [docs/internals/port-forwarding.md](docs/internals/port-forwarding.md) explains the
mechanism and the bounds.

## Removing a local remote workspace

Removing a mirrored workspace from the local sidebar pauses its local synchronization. The remote
workspace, files, running sessions, and remote session history are retained; the plugin deletes the
local shadow Sessions and keeps a local tombstone, so catalog refreshes, reconnection, and plugin
restarts do not add the row back.

To resume, use **Settings → Remote development → ⋯ → Restore mirror**, or **Add workspace** with the
same remote device and directory. The plugin clears the tombstone, reuses the anchor, and rebuilds
the mirror from the remote snapshots: unsent local drafts and local view state are discarded, while
remote sessions (including archived ones) and running turns are unaffected. **Restore mirror** is also
offered on an active row to discard the local projection and pull it again. Creating a session from a
removed workspace requires restoring it first; discovering it in the remote catalog alone does not
resume synchronization.

Deleting the workspace registration from the host is different: the local row, its shadow Sessions,
and its binding are removed without a tombstone, and registering the same directory again mirrors it
automatically on the next sync. Archiving a mirrored Session asks the host to archive it and then
deletes the local shadow; archived remote Sessions stay absent, and unarchiving one in the remote DSH
UI lets the next sync seed a fresh shadow. Settings puts workspaces in a top-level **Workspaces** card
below the Hosts card, grouped by host. Clicking a workspace row expands every Session of that
workspace: active Sessions are normal, while remote-archived Sessions are gray and tagged
**Archived**. Active rows offer **Archive** (remote archive, then delete the local shadow); archived
rows offer **Unarchive** (remote unarchive, then rebuild a shadow when mirrorable). Browsing alone
creates no local shadow and never writes the local archive set.

The Settings page tells you when a row is in that state: **Settings → Remote development** lists each
remote registration with a state dot — **Synced**, **Removed here**, or **Pending** — and a `⋯` menu
offering **Restore mirror**, **New session**, **Rename**, **Copy path** and **Delete** (a removed row
offers **Restore mirror** and **Copy path**; restoring a Synced row asks for inline confirmation
before discarding local drafts and view state). A manual **Sync to this machine** first asks for
confirmation, then rebuilds the mirror of every workspace that is not removed locally or hidden
(discarding unsent drafts and local view state), and reports what it rebuilt and skipped (only removed
and hidden workspaces); automatic reconciliation stays incremental. The session counts are two icons
beside the path — the ones mirrored here and the ones the host archived — never folded into one total.
[docs/internals/workspaces.md](docs/internals/workspaces.md) has the mechanism.

## Security

- SSH is the transport; tunnels bind `127.0.0.1` only.
- Host keys default to TOFU (`accept-new`); use `yes` with a prepared `known_hosts` for strict checks.
- The remote agent is loopback-only and bearer-authenticated. That token is equivalent to shell access on
  the remote account: the agent allocates terminals, runs Git, executes forwarded commands
  (`/commands/execute` runs a command line through the remote command registry), admits attachment bytes,
  and reads any file the account can read. Prompts can make the remote DSH use its own tools under the
  remote sandbox and approval policy.
- A mirrored terminal is a native terminal on the remote DSH Host, reached through the same
  bearer-token boundary; access checks, shell discovery, retention and quotas are the remote terminal
  controller's own. The agent only proxies requests and keeps no terminal history; the local Host
  refuses locally-initiated Agent terminals for mirrored Sessions (the remote Agent's own terminals
  remain native, listable and attachable).
- Hosts default to **Local proxy**, so the model key stays on this machine and model traffic reaches
  it through the reverse SSH tunnel. Proxy requests require a per-host token, so unrelated local users
  on the remote host cannot reuse the tunneled credential endpoint. **Remote direct** never receives
  the local key; that host uses its own configured credentials.
- Browser requests use DSH Connection's authenticated `/api` Fetch route. Tokens/credentials are stored
  in `0600` files and never returned to the browser.
- File-tree, preview, directory-picker, and terminal traffic use the remote agent API inside the
  authenticated SSH tunnel; no additional SSH connection is opened per file or terminal operation.
- Only connect trusted remote accounts; the remote DSH has that account's privileges.

## Configuration

The common settings, as a profile override:

```yaml
- id: dsh-waypoint
  config:
    autoProvision: true
    remoteDshHome: ~/.dsh
    # npm globals (pnpm and @deepseek-ai/dsh) go into this prefix; empty asks `npm prefix -g`.
    remoteGlobalPrefix: ''
    remotePnpmVersion: 11.21.0
    # Remote-visible proxy for npm and DSH downloads. Empty means inspect the remote login shell.
    remoteInstallProxy: ''
    remoteStart: systemd          # systemd | nohup | none
    # Model source is chosen per host; unchosen hosts use the local proxy.
    credentialProxyUpstream: https://api.deepseek.com/anthropic

    mirrorRemote: true
    mirrorPollMs: 1500
    mirrorMaxEvents: 2000
    mirrorRemoteCatalog: true
    portForwarding: true
```

`docs/usage/operations.md` lists every key with its default — including the reconnect and timeout knobs, the
install proxy bypass list, `mirrorLocalProviders`/`mirrorProviderIds`, and the remote agent's own
`questionTimeoutMs` and `approvalTimeoutMs`. The schema in
`packages/local-plugin/src/config.ts` is the authority.

## Known limits

- The complete remote DSH browser UI is a diagnostic surface, not the primary flow. The remote agent
  keeps `dsh-api-remotes` enabled so that surface keeps booting, and its approval bridge registers
  with `prepend` so mirrored approvals still reach the native local UI; use the host card's
  **Open remote Web UI** action when you need the remote browser (for example to install remote
  plugins).
- The local workspace anchor is a metadata handle. File listing, preview, terminal and the
  changed-files card (including per-file diffs) are routed to the remote workspace. Some advanced file
  actions still use the native session's own tool results, and this plugin never writes through
  `ctx.fs`: writes land on the machine that made the call.
- A DSH release that renames a method the file adapter replaces turns that routing off; Settings →
  Remote development then reports `fileRouting` / `workingDirectoryRouting` as bypassed instead of
  showing an unexplained empty tree.
- A remote session longer than `mirrorMaxEvents` is mirrored from the first complete turn in the
  available tail; older history stays in the remote session. Increase the limit to mirror further
  back, or open the session on the remote host to read the rest.
- Forge worktrees on mirrored Sessions are owned by the remote DSH and its installed official
  `@deepseek-ai/dsh-experimental-forge-bundle`; the plugin does not create or simulate them locally.
  With the host's effective `autoProvision` on, each connection asks the remote native plugin manager
  to enable that bundle, with at most one bounded automatic restart per explicit connection cycle
  when the native answer is `restart-required` and `remoteStart` is `systemd` or `nohup` (with
  `none` it only reports the manual step). With it off the plugin never writes the remote profile;
  an already enabled bundle keeps working. Opening a mirrored draft's Session with a native Forge UI
  materializes that draft into one real remote Session even before the first message, provided Forge
  is available on the current connection; otherwise the call fails as `waypoint/forge-unavailable`
  without creating anything. Archiving a mirrored Session follows the remote native cleanup rules:
  a clean, owned, unreferenced worktree is really removed and its branch is kept; a dirty, inherited,
  referenced or retained one is kept or fails, and the native notice reports which. Real-host rc5
  verification of this surface is not complete yet; [docs/contributing/open-items.md](docs/contributing/open-items.md#验收覆盖的缺口)
  lists the pending matrix.
- An attachment sent from a mirrored session crosses the tunnel inline and is capped at about 9 MB per
  file. Larger files need to be placed in the remote workspace and referenced by path. Attachments a
  remote user sends are copied into the local attachment store when the mirror replays them; if the
  remote object has since been pruned, a file card still shows its name and size while an image renders
  as a placeholder.
- In the Desktop application a picked non-image file becomes an `@path` reference rather than an
  upload, so a mirrored session receives text naming a file only your machine has. The plugin resolves
  such a reference against the local filesystem and forwards the file itself; when it cannot (a missing
  path, a directory, an oversized file, or a remote agent too old to accept one) it reports that
  instead of sending a path the remote cannot open. `dsh web` is unaffected: there every picked file is
  uploaded directly.
- A forwarded dev-server port is published at `http://127.0.0.1:<port>/`; the sidebar browser's
  iframe policy (`X-Frame-Options`, mixed content) still applies, so a host that refuses to be
  embedded needs its own header change or a normal browser tab. When the local port differs from the
  remote one, pages whose absolute URLs name the remote port will not resolve.
- Windows remotes and relay/NAT traversal are not supported.

## Troubleshooting

| Symptom | Action |
|---|---|
| **Installing** never finishes / **Still waiting for remote DSH Web…** | Check `ssh -o BatchMode=yes my-host true`. Provisioning detects Node.js through your shell and never installs one itself, so a missing or too-old Node.js ends the install with an explicit message. Use `⋯` → **Install remote Node.js**, then **Reinstall remote agent** |
| A model call fails right after switching **Model source** | The switch restarts the remote DSH; wait for **Connected**. A 404 from the proxy means `credentialProxyUpstream` must be `https://api.deepseek.com/anthropic` |
| Native session has no reply | Check the host row's **Local proxy / Remote direct / Remote default** state; configure remote credentials or switch to the local proxy |
| Remote terminal opens a local shell | Expected for local Sessions; mirrored Sessions use the remote DSH native terminal (title assigned by it). If a *mirrored* Session gets a local shell, an agent older than the terminal contract is connected — reinstall it |
| The host stops reconnecting after a remote restart | Automatic reconnects stop once one outage has lasted `reconnectWindowMs` (default two minutes), which is sized for a reboot plus a cold start. The host then shows **Waiting for host** and a slow probe keeps watching it, so it reconnects on its own when it comes back; **Connect** retries at once, and `reconnectWindowMs` (`0` = never stop) is the setting to raise on a host whose restarts are slower than that |
| Remote workspace not in the sidebar | **Settings → Remote development** shows the row's state: **Removed here** → `⋯` → **Restore mirror**; **Pending** → **Sync to this machine** |
| Remote agent port jumps around or the host keeps disconnecting | Two `dsh web` processes are writing the same `agent.json`. Run one per `DSH_HOME`; `doctor` reports `dsh_web_processes`. See the troubleshooting table in [docs/usage/operations.md](docs/usage/operations.md) |
| `dsh` not found in your own shell after installing | The install log printed the `export PATH=…` line to add to your shell startup. The installer does not edit those files itself |

Remote logs: `journalctl --user -u dsh-waypoint-agent -f` or `$DSH_HOME/waypoint-agent/web.log`. The full
symptom table — npm prefix, profile lock, runtime missing, Node.js install, port forwarding, question
bridge — is in [docs/usage/operations.md](docs/usage/operations.md).

## Verify

```sh
pnpm verify
```

The suite covers protocol/SSE/cursor/write contracts, installer rendering, proxy forwarding, the mirror
state machine, and the client bundle. The real-host layers — the end-to-end runs and the acceptance
harness — never run in CI: [docs/contributing/acceptance.md](docs/contributing/acceptance.md) describes
what they cover and how a host is certified before a scenario may run.

```sh
node scripts/acceptance/suite.mjs --target <ssh-alias> --allow-model --judge-dir .e2e/judgements
```

Most of the scenarios drive real clicks in a real browser, against a real SSH host in a throwaway
`DSH_HOME`: the host card and Settings panel, workspace creation through the actual
dialog, mirrored Session rows (rename, archive, stop, fork, two turns), the remote file panel
and terminal, forwarded dev-server links, attachments, the `/` menu, and the model menu. The count lives
on disk, not in this sentence: `ls scripts/acceptance/scenarios/*.scenario.json | wc -l`. The checks
that need a person are listed in [the human-only list](docs/contributing/open-items.md#验收覆盖的缺口),
each with its manual steps and why no automation exists.

## Documentation

The pages under `docs/` are written in Chinese; [docs/README.md](docs/README.md) is their index, with a
one-line summary per page, three entry points (install, change code, troubleshoot), and the same
reader-facing directories used here, plus approved designs under `docs/specs/`. This list names every
page so the repository needs only one place to look.

**`docs/usage/` — getting started and operating**

- [Getting started](docs/usage/getting-started.md) — install the plugin, add a host, create a workspace, send
  the first prompt
- [Operations guide](docs/usage/operations.md) — the operator's steps: add a host, add a workspace, use a
  mirrored Session, preview a dev server, update, and the troubleshooting table
- [Configuration reference](docs/usage/configuration.md) — every local plugin and remote agent key with its
  default, what it does, and when to change it
- [Security](docs/usage/security.md) — the threat model, where credentials land, host keys, and the hardening
  checklist

**`docs/internals/` — how it works**

- [How a remote workspace works](docs/internals/architecture.md) — the map of the mechanism: what each package
  owns, which Host services this plugin replaces, and where to start when changing something
- [Connecting to a remote host](docs/internals/connection.md) — discovery, the bootstrap boundary, the tunnel,
  keep-up, and restart versus reinstall
- [Remote workspaces](docs/internals/workspaces.md) — what an anchor is, the sync pass, the three states, and
  removal versus restore
- [The mirrored Session](docs/internals/sessions.md) — how a local Session is born, the façade Agent, seeding,
  archive, rename and fork
- [Upward events and compaction](docs/internals/session-events.md) — the two streams and one poll, sequence
  mapping, gaps, and how a compaction card is rebuilt
- [Replay protocol](docs/internals/replay-protocol.md) — the technical philosophy of mirror replay:
  three-way state ownership, crash windows, local-write identity, compaction transactions, and
  the DSH version contract
- [Session adapters](docs/internals/session-adapters.md) — the remote namespace classification, downward
  prompts, approvals, questions, and the host-answered `/` menu
- [Files and terminals](docs/internals/files-and-terminals.md) — how file listing, search, Git, the `@` menu and
  the PTY reach the remote machine
- [Port forwarding](docs/internals/port-forwarding.md) — how clicking a loopback link opens a remote dev server
- [Wire protocol](docs/internals/protocol.md) — routes, envelopes, the error table, bounds, and the
  machine-checked export inventory
- [Local state ownership](docs/internals/local-state-ownership.md) — what a mirrored Session keeps on this
  machine (log, records, runtime tables, deliberately local state), what a rebuild loses, the six ways that
  state can disagree with the host, and the questions to answer before adding more

**`docs/contributing/` — contributing and releasing**

- [Development](docs/contributing/development.md) — workspace layout, build and local test commands, and the
  documentation gate
- [Acceptance runs](docs/contributing/acceptance.md) — certifying a real host before a run, and why an
  environment failure must not be reported as a product failure
- [Adapting to a new DSH release](docs/contributing/adapting-to-dsh-releases.md) — moving the tested DSH release,
  including the desktop shell's capability table, re-checked against `app.asar` on every baseline move
- [Open items](docs/contributing/open-items.md) — what is still not done, what each item turns on, and the
  assertion that closes it. Separate from the internals pages on purpose: a limitation is permanent, a decision is
  argued once, and these rows get claimed and closed
- [Releasing](RELEASING.md)
- [Security policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)

**`docs/specs/` — approved designs**

- [Mirror pending reads in one snapshot](docs/specs/2026-12-26-mirror-pending-snapshot.md) — approved design for merging pending input into the poll snapshot, keeping explicit reads under `PollGate`, and looking hosts up by id
- [Remote authority for mirrored Session titles](docs/specs/2026-12-27-shadow-session-title-authority.md) — making remote logs the only writer of a mirrored title, keeping DSH-native blank drafts without custom rename UI, and forwarding rename only for materialized mirrors
- [Slower polling while SSE is healthy](docs/specs/2026-12-26-mirror-stream-poll-reconcile.md) — approved design for reconciliation-cadence polling with fast fallback on stream failure, and one shared heartbeat ticker per remote service
- [Agent discovery and config cleanup](docs/specs/2026-12-26-agent-discovery-config-cleanup.md) — approved design for removing the state stop note and `agent/stopped`, dropping `strictHostKeyChecking: ask`, and deleting `remoteDshVersion`
- [Model credentials as two per-host modes](docs/specs/2026-12-26-simplify-model-credential-modes.md) — approved design for removing the `credentialProxy`, `copyModelKey`, and `remoteModelBaseUrl` profile keys, dropping local-key copying, and defaulting unchosen hosts to the local proxy in code
- [Config keys as one field table per package](docs/specs/2026-12-26-config-fields-table.md) — approved design for deriving schema, defaults, bounds, and `resolveConfig` from one `CONFIG_FIELDS` table in each package
- [Complete remote worktrees for mirrored sessions](docs/specs/2026-12-27-remote-worktree.md) — approved design for delegating a mirrored Session's entire Forge panel to the owning host, materializing a draft when Forge mounts, enabling the official remote bundle per authorized connection with one bounded restart, and preserving native archive cleanup with real deletions and follow-up results
- [Adapting to DSH 0.4.0-rc.1](docs/specs/2026-12-28-adapt-dsh-040-rc1.md) — supporting only the 0.4 line, moving cordis/schemastery and the WorkspaceFiles/WorkingDirectory contracts, verified on this machine and native3
- [Closing the 0.4.0-rc.1 mirror gaps](docs/specs/2026-12-29-mirror-rc1-gaps.md) — forwarding mirrored `worktreeUi` through a remote native bridge, editing mirrored workspace folders through a plugin Host API, keeping local full-text search over mirror shadows, and folding `workingDirectoryHost` from the replayed log
- [Real-host coverage for mirrored Session forks](docs/specs/2026-12-29-fork-real-host-coverage.md) — proving the user-visible sidebar row after a fork in real-host acceptance and `session/migration-required` through a real host with a V3 source Session


## Packages

| Package | Role |
|---|---|
| [`@dsh-waypoint/protocol`](packages/protocol) | Wire types, surface metadata, cursor, SSE, typed client |
| [`dsh-waypoint`](packages/local-plugin) | Provisioning, tunnel, proxy, **native session mirror**, tools, Settings |
| [`dsh-waypoint-agent`](packages/remote-agent) | Remote host plugin for workspaces, sessions, prompts, SSE |
| [`@dsh-waypoint/installer`](packages/installer) | Bootstrap library/CLI used by the plugin |

## License

MIT. See [LICENSE](LICENSE).

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
