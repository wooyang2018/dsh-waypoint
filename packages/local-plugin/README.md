# dsh-waypoint

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)
[![npm](https://img.shields.io/npm/v/dsh-waypoint.svg)](https://www.npmjs.com/package/dsh-waypoint)
[![npm downloads](https://img.shields.io/npm/dm/dsh-waypoint.svg)](https://www.npmjs.com/package/dsh-waypoint)
[![GitHub release](https://img.shields.io/github/v/release/wooyang2018/dsh-waypoint.svg)](https://github.com/wooyang2018/dsh-waypoint/releases)
[![License](https://img.shields.io/github/license/wooyang2018/dsh-waypoint.svg)](https://github.com/wooyang2018/dsh-waypoint/blob/main/LICENSE)

**SSH remote development for DeepSeek Harness (DSH) that appears as ordinary local sessions.**

`dsh-waypoint` is a DSH plugin that turns a remote Linux or macOS host into a local workspace and
Session in the DSH Desktop UI. Add an SSH host once: the plugin provisions the remote DSH runtime
itself, mirrors its workspaces and Sessions into the local sidebar, and opens a remote Session in the
**ordinary Conversation UI** — the same transcript, composer, tool cards, stop control and session
list as a local Session. Remote terminals, files, approvals, questions, and dev servers all travel
over the same SSH tunnel.

## Quick start

1. In DSH Desktop, open **Plugins → Add plugin** and enter `dsh-waypoint` (or install the exact
   version with `dsh-waypoint@2.2.2`).
2. Restart DSH when prompted, then open **Settings → Remote development** and click **Connect** on an
   SSH host from your `~/.ssh/config`.
3. Create a workspace on that host and send a prompt. The remote Session opens in the normal
   Conversation UI; its terminal, files, and dev servers are available from the same window.

[Getting started](https://github.com/wooyang2018/dsh-waypoint/blob/main/docs/usage/getting-started.md)
walks through every click and what you should see.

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
- [What it does](#what-it-does)
- [Install](#install)
- [Use](#use)
- [FAQ](#faq)
- [Security](#security)

![Screenshot of a mirrored remote Session in the DSH Desktop Conversation UI, with the remote terminal open in the right sidebar at /tmp/waypoint-demo](https://raw.githubusercontent.com/wooyang2018/dsh-waypoint/main/packages/local-plugin/screenshots/session-terminal.png)

Creating a workspace: pick **This computer** or a connected **Remote devices** entry, then pick a source
folder with **Browse…** — the native picker for this machine, a read-only SSH browser for a remote one —
and click **Create workspace**.

![The add-workspace dialog offering a local folder or a connected remote device](https://raw.githubusercontent.com/wooyang2018/dsh-waypoint/main/packages/local-plugin/screenshots/workspace-add.png)

The same three views in the dark theme:

![A mirrored remote Session and its remote terminal in the dark theme](https://raw.githubusercontent.com/wooyang2018/dsh-waypoint/main/packages/local-plugin/screenshots/session-terminal-dark.png)

![The host list in the dark theme](https://raw.githubusercontent.com/wooyang2018/dsh-waypoint/main/packages/local-plugin/screenshots/settings-hosts-dark.png)

![The add-workspace dialog in the dark theme](https://raw.githubusercontent.com/wooyang2018/dsh-waypoint/main/packages/local-plugin/screenshots/workspace-add-dark.png)

## Supported environment

This plugin targets the official **DSH Desktop** application. Supported versions:

- [DSH Desktop](https://github.com/deepseek-ai/deepseek-harness) [`0.3.0-rc.4`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4)
- Plugin [`2.2.2`](https://www.npmjs.com/package/dsh-waypoint)
- Remote DSH [`0.3.0-rc.4`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4) (tested; new installs follow the local DSH version)
- Remote [Node.js `22.19+`](https://nodejs.org/en/download) on Linux/macOS
- No interpreter is needed for **New terminal**: the PTY is forked inside the remote agent by
  `@lydell/node-pty`, whose prebuilt binary ships with the agent (Linux x64/arm64, macOS). A platform
  without one loses only **New terminal**, and the error names it.

Other DSH GUI plugins, forks, modified clients, and non-DSH GUIs have not been tested. This release
supports the DSH 0.3 line (`0.3.0-rc.4` tested, range `>=0.3.0-rc.1 <0.4.0-0`); new remote installs
follow the local DSH runtime version by default. Pin `remoteDshVersion` to override it.

## What it does

- Durable host registry at `$DSH_HOME/waypoint/hosts.json` (mode `0600`).
- SSH discovery of the remote agent's private state file.
- **Plugin-owned provisioning**: uploads the bundled `dsh-waypoint-agent` tarball, installs `pnpm` and
  `@deepseek-ai/dsh` globally into the remote npm prefix (`npm prefix -g` unless `remoteGlobalPrefix`
  says otherwise), starts remote `dsh web` from that same command, waits for it, and connects. No
  separate installer command, and no second `dsh` on the remote machine.
- One loopback SSH tunnel per host, health checks, exponential backoff, manual reconnect.
- Default direct key mode: the resolved local key is copied into the remote service environment.
- Optional reverse SSH forward and **local model credential proxy** for key-local deployments.
- **Native session mirror**: remote workspaces/sessions become local workspaces and Sessions in the
  ordinary sidebar. A small custom Agent façade routes prompts and cancellation to the remote agent
  while the normal Conversation UI renders the mirrored events.
- **New session** on a workspace row creates the remote session, creates its local mirror, and opens
  it through `uiWorkspace.openSession` — not a popup.
- Sidebar **+** to create a workspace locally (native flow) or on a connected remote host; one dialog
  takes the destination and the source folder.
- Agent-backed remote workspace file listing/preview over the SSH tunnel.
- Remote Node.js discovery through the account's shell (nvm, Volta, fnm, Bun, asdf, mise, Nix,
  Homebrew). Provisioning never installs a runtime and refuses to proceed without one; the `⋯` menu's
  **Install remote Node.js** probes first and installs nvm plus the latest LTS only when needed,
  reporting the outcome on the card.
- Chinese / English client copy follows the DSH locale service.
- Remote agent PTY terminals for mirror Sessions over the SSH tunnel; local Sessions keep the local terminal.
- Remote approval questions bridged into the normal local approval UI.
- Model tools for every operation, switchable off by group in Settings.
- Authenticated host API at `/api/dsh-waypoint` through DSH Connection's Fetch route.

## Install

### From the DSH plugin page

After the npm package is published, use **Plugins → Add plugin** and enter:

```text
dsh-waypoint
```

The package bundles the remote agent asset. Restart DSH after the
plugin page asks for it.

If npmjs.com resolves an older `latest` tag for a newly published release, install the exact current
version instead:

```text
dsh-waypoint@2.2.2
```

Keep this pinned version in sync with each release.

### From a source checkout

```sh
cd ../..
node scripts/dev/install-local.mjs          # desktop profile
node scripts/dev/install-local.mjs --profile web
```

The installer creates one tarball and installs it, including into the reserved `desktop` profile: it
imports the CLI's own `runCli` and passes the in-process permission that the argument-parse guard looks
for, so the install is the Host's own code path rather than a reimplementation. Only the application's
runtime can read inside `app.asar`, so the script re-executes itself under it when started with plain
Node. Quit DSH before installing and reopen it afterwards — a running Host holds the plugin files open
that pnpm needs to rename.

The path the profile records is a copy at `$DSH_HOME/waypoint-dev/<profile>/dsh-waypoint.tgz`, not the
tarball the build produced: pnpm reads the recorded spec whenever it has to materialise the package
again, so a path inside a checkout would break that install as soon as the checkout or its worktree went
away. An earlier install that left such a path behind is cleared with `--repair`.

## Use

1. **Settings → Remote development**: the panel lists the hosts it found in `~/.ssh/config`.
2. Click **Connect** on the alias you want (first use installs the remote side).
3. Wait for **Connected**.
4. Use **+** in the sidebar's **Workspaces** header to create a workspace; **Browse…** opens the
   native picker for this machine and the SSH browser for a remote one.
5. Create a session from the workspace row's **New session** action, or let the create dialog open it.
   The mirrored session opens in the normal Conversation UI.
6. Continue prompting. **Workspace files** and **New terminal** follow the selected Session.

## FAQ

### What is dsh-waypoint?

`dsh-waypoint` is a plugin for DeepSeek Harness (DSH) that makes a remote Linux or macOS host feel
like a local development machine. It provisions the remote DSH runtime, mirrors remote workspaces and
Sessions into the local DSH Desktop UI, and routes remote terminals, files, and dev servers over SSH.

### Do I need to install DSH on the remote host myself?

No. With SSH access and a supported Node.js runtime (22.19+), the plugin installs the remote DSH
runtime and `dsh-waypoint-agent`, starts `dsh web`, and connects. If Node.js is missing, the host
card's **Install remote Node.js** action can install nvm and the latest LTS.

### Which local and remote systems are supported?

The local side is the official DSH Desktop application (or DSH Web with the same core version) plus
`ssh` with key or ssh-agent authentication. Remote hosts must run Linux or macOS with an SSH server;
Windows remotes are not supported.

### Where do model credentials live?

Each host chooses its own **Model source**. **Local proxy** keeps the key on this machine and forwards
model requests through the tunnel; **Remote direct** copies the resolved key into the remote DSH
environment. See [Security](#security).

### How is this different from plain SSH, VS Code Remote, or the remote DSH Web UI?

Plain SSH gives you a terminal, VS Code Remote gives you a remote editor, and the remote DSH Web UI
runs in a browser on the remote host. `dsh-waypoint` keeps the DSH Conversation UI local while the
remote DSH runtime, tools, and model calls stay on the remote host.

### How do I remove the plugin or clean up a remote process?

Remove the host from **Settings → Remote development** or uninstall the plugin from DSH's plugin
page. For a stale remote `dsh web` process, follow the cleanup order in the
[Operations guide](https://github.com/wooyang2018/dsh-waypoint/blob/main/docs/usage/operations.md).

## Boundaries

- The remote browser UI stays available: the remote agent keeps the `dsh-api-remotes` carrier enabled
  and its approval bridge registers with `prepend`, so mirrored approvals still reach the native local
  UI. Open the remote Web UI from the host card when you need it.
- Sessions over `mirrorMaxEvents` are mirrored from the first complete turn in the available tail;
  older history stays in the remote session.
- On plugin restart the mirror registry is loaded from `mirrors.json` and synced in place. Nothing is
  archived or recreated, and a Session archived before the restart stays archived. A readable record
  of a different `MIRROR_VERSION` is archived under `$DSH_HOME/waypoint/discarded/` and rebuilt from
  the remote catalogue with fresh local Session ids; damaged or unreadable records are never
  overwritten and keep mirroring paused.

## Tools

Thirteen tools, in three groups:

- hosts (6): `remote_hosts_list`, `remote_host_add`, `remote_host_connect`, `remote_host_provision`,
  `remote_host_restart`, `remote_host_auto_provision`
- workspaces (2): `remote_workspace_add`, `remote_workspaces_list`
- sessions (5): `remote_session_create`, `remote_sessions_list`, `remote_session_prompt`,
  `remote_session_snapshot`, `remote_session_cancel`

Five ask for approval before running: `remote_host_add`, `remote_host_connect`,
`remote_host_provision`, `remote_host_restart`, and `remote_host_auto_provision`. **Settings → Remote
development → Agent tools** offers one switch per group; a group switched off is omitted from the next
model request, and the switches persist to `$DSH_HOME/waypoint/preferences.json`.

## Configuration

See [`cordis.patch.yml`](cordis.patch.yml) and
[`examples/local-plugin.patch.yml`](../../examples/local-plugin.patch.yml).

## Security

The token stays local and is never returned to the browser. The browser uses DSH's authenticated
`/api` route. By default the model key is written to the remote service environment; set
`credentialProxy: true` to keep it local and inject it through the reverse-tunnel proxy. See the
[root README](../../README.md#security).
