# dsh-waypoint

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)
[![npm](https://img.shields.io/npm/v/dsh-waypoint.svg)](https://www.npmjs.com/package/dsh-waypoint)

SSH remote development that appears as ordinary local sessions.

Add an SSH host once. The plugin provisions the remote DSH runtime itself, mirrors its workspaces and
Sessions into the local sidebar, and opens a remote Session in the **ordinary Conversation UI** — the
same transcript, composer, tool cards, stop control and session list as a local Session.

![A mirrored remote Session open in the normal Conversation UI, with its remote terminal on the right running in /tmp/waypoint-demo](https://raw.githubusercontent.com/wooyang2018/dsh-waypoint/main/packages/local-plugin/screenshots/session-terminal.png)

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
- Plugin [`2.2.0`](https://www.npmjs.com/package/dsh-waypoint)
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
dsh-waypoint@2.2.0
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
