# Operations guide

The normal path is: install the local plugin once, add an SSH host, and use the resulting remote
workspace/session in the ordinary DSH sidebar and Conversation UI. The plugin provisions the remote
side itself.

## 1. Install the local plugin

Quit DSH Desktop first, then run the installer. A running Host holds plugin files open, and pnpm
replaces packages by renaming directories:

```sh
cd /path/to/dsh-waypoint
node scripts/dev/install-local.mjs
```

That installs into the `desktop` profile by default. The CLI refuses that profile at argument parse
time, so the script calls the CLI's own exported `runCli` with the in-process permission that check
looks for — the same code path the running Host uses, including bundle registration and the profile
file lock. Reopen DSH afterwards.

For a DSH Web profile:

```sh
node scripts/dev/install-local.mjs --profile web
# restart the DSH Web process after the script finishes
```

The script installs dependencies, builds all packages, packs the remote agent into the local plugin, and
adds the result to the chosen profile. The desktop app may stay running during installation; restart it
afterwards to load the new bundles.

It does not install the tarball where it packed it. The profile records the path it installs from in
`package.json` and `pnpm-lock.yaml`, and pnpm reads that record whenever it has to materialise the
package again — a different or pruned store, a profile copied or reset — so the build is staged at
`$DSH_HOME/waypoint-dev/<profile>/dsh-waypoint.tgz` and the profile installs that copy. Replacing the
checkout (or deleting a worktree) therefore cannot break the plugin market later on. If an install
reports that the profile points at a missing tarball, re-run it with `--repair`.

## 2. Add a host

Open **Settings → Remote development**: the panel lists the hosts it found in `~/.ssh/config`. Click
**Connect** on the alias you want, and the plugin registers it and connects.

The plugin:

1. reads `<remoteDshHome>/waypoint-agent/agent.json` over SSH;
2. if no agent is present and `autoProvision` is true, uploads its bundled agent, installs `pnpm` and
   `@deepseek-ai/dsh` **globally** into the npm prefix (`remoteGlobalPrefix`, else `npm prefix -g`),
   adds the agent to the remote `web` profile, and starts that same `dsh` for `dsh web` on `127.0.0.1`;
3. waits for the state file and opens the loopback tunnel;
4. starts the local credential proxy and adds the reverse SSH forward when a local key resolves.

Both npm installs run on every provisioning, so the remote `dsh` is always the version this run asked
for. The prefix is never relocated: if npm cannot write it, the install fails with npm's own error.

`pnpm` is the exception, because a Node.js distribution often owns that name already. `corepack`
ships with Node.js and installs `bin/pnpm` as a **symlink** into its own dispatcher; `npm install
--global` then refuses to replace the link (`EEXIST`). Two things are unacceptable here — deleting
the link, which silently takes corepack away from every other project in the account, and reporting
`install/pnpm-missing` with only "run `rm -f`" as the fix. Provisioning therefore resolves pnpm in
three steps and only falls back to the failing install when nothing else answers:

1. `<prefix>/bin/pnpm` is a **regular file** — an earlier install put a real pnpm there. Use it.
2. `<prefix>/bin/pnpm` is a **symlink** and `corepack` is on `PATH` — run
   `corepack prepare pnpm@<remotePnpmVersion> --activate`, which fills corepack's own cache, and use
   `corepack pnpm`. The link stays exactly as it was.
3. Neither — install pnpm into the prefix as before. This is the only case that can fail with
   `EEXIST`, and its message now names both recoveries.

`corepack prepare` needs to reach a registry. On a host without one the step fails and provisioning
continues to step 3, so an air-gapped install still has a path — it just has to supply pnpm itself,
via the prefix or `remoteGlobalPrefix`.

Node.js is resolved through the account's own shell, not the bare SSH command. Version managers
(nvm, fnm, Volta) prepend their bin directory from a startup file that only logged-in/interactive
shells read, so a host with both a system Node.js and a version-managed one would otherwise have the
installer adopt the system Node — and compute a system-wide npm prefix alongside it. `doctor` shows
the resulting `node` and `global_prefix` so this is visible before an install.

### Remote Node.js

Provisioning requires Node.js 22.19+ and **never installs one**. Downloading and unpacking a runtime
is the kind of change an operator should make deliberately, and a silently chosen version is exactly
what leaves two runtimes fighting over one command. A missing or too-old runtime ends provisioning
with `exit 21`/`exit 22` and a message naming the shell it asked and the version it found.

That failure leads somewhere instead of dead-ending: the host's `⋯` menu offers **Install remote
Node.js**, which is the same action the failure message and the bootstrap script name. It is one
click with no panel — the outcome is a status line on the expanded card, exactly like **Reinstall
remote agent**:

1. it **probes first** and reports what the host actually has — a host that already satisfies the
   minimum gets "已满足…未做任何改动" and nothing is downloaded;
2. otherwise it runs the install: nvm is installed under this account, then `nvm install --lts`
   installs the current LTS. The line on the card says which version went in;
3. `PROFILE=/dev/null` is passed to nvm's installer, so **no shell startup file is modified**; making
   `nvm` available in your own interactive shell stays your choice, with the snippet the install log
   prints;
4. applying it needs **重装远端 agent**, because the running DSH still uses the previous runtime —
   the success sentence says so instead of offering a second button.

The label is deliberately "install", not "reinstall" or "manage": the installer adds a
version-managed runtime and never replaces the one the account already has, and the entry names the
result of clicking rather than the fact that it used to open a panel.

Details worth knowing:

- nvm is pinned to `v0.40.1`, installed with `git clone --depth 1 --branch` when `git` exists and via
  the official `install.sh` otherwise. Neither needs root and neither runs `curl | sh` as root.
- The install never rewrites your `nvm alias default`, so the Node.js your own shells use is
  unchanged. DSH resolves `lts/*` directly instead. Two caveats are nvm's own behaviour, not the
  plugin's: `nvm install --lts` switches the *current* version of that one non-interactive shell, and
  on a host with no nvm at all nvm itself creates a `default` alias for the first version it installs.
- The install is idempotent: on a host that already has a working `nvm` and a current LTS it reports
  `vX is already installed` and changes nothing.
- The probe refuses before downloading anything on a platform with no official Node.js build (only
  Linux and macOS), or when the host has no `git`, `curl`, or `wget`.
- After nvm has a newer Node.js, the bootstrap prefers it over an older system one, so **重新安装**
  actually switches the runtime instead of silently reusing the old `node`.
- Installing through nvm does not by itself change `remoteGlobalPrefix`: `npm prefix -g` resolves
  inside the nvm version directory, so a reinstall puts `dsh` next to the new Node.js. An explicitly
  configured `remoteGlobalPrefix` still wins.

Permanent causes stop automatic retries. A host with no Node.js, an outdated one, no npm, or a
profile that refuses migration is recorded as blocked: reconnecting does not re-upload the agent or
rerun the bootstrap, the card stays in the error state, and the retry line disappears. Transient
failures keep retrying, bounded by `provisionRetryLimit` (default 3). Either way, **重新安装** clears
the block and runs a full attempt.

The host card shows `安装中 → 正在连接 → 已连接`. If it fails, fix SSH and click **重新安装**.

## 3. Add a remote workspace

Click **+** in the sidebar's **Workspaces** header. The create dialog takes a name, a destination
(**This computer** or a connected **Remote device**), and a source folder — an existing absolute path
on that destination, typed or picked with **Browse…** — then **Create workspace**.

The plugin creates a local anchor and a mirror workspace. The remote workspace then appears in the
normal left sidebar, titled `<host label> · <remote title>`. Sessions in that remote workspace are
mirrored automatically.

### What gets mirrored, and when

A connected host is reconciled every `max(5s, mirrorPollMs × 4)` — six seconds with the default
`mirrorPollMs` of 1500 — so the sidebar fills in on its own. Three rules decide what is copied:

- **Only Sessions the host attributes to a registered workspace.** `workspaceId` is the host's own
  attribution; the plugin does not infer it from a Session's `cwd`, and a Session the host keeps
  outside every workspace is not mirrored at all (the Settings page counts Sessions per workspace, so
  there would be no row to put it in). There is deliberately no exception: the only path that could
  open an unattributed remote Session is the model-facing `remote_session_create` tool with a bare
  `cwd`, and that creates on the host without mirroring. Mirrors an earlier release created for such a
  Session are left as they are, but nothing re-mounts them.
- **A Session archived here stays archived.** Local archival is the user's decision, so a later pass
  neither remounts the mirror nor reopens its row.
- **A workspace row removed here stays removed.** Deleting the mirrored row records a removal that is
  matched by workspace id *and* by directory, so even a registration re-created on the host at the same
  path is not mirrored until the user adds it again.

### Settings → 远程开发 → 工作区

Each row lists the remote directory, its Session counts, and its mirror state. The counts are icons —
`🗨 N` for the Sessions mirrored here and `🗄 M` for the ones the host archived — because the words that
used to spell them out (`N 个会话 · M 个已归档`) read as a total and a part of it. Hover either icon, or
read the row with a screen reader, for the full sentence (`N 个会话，另有 M 个已归档`).

| State | Meaning | Action |
|---|---|---|
| **(a dot)** | The row is in the sidebar | — |
| **本地已移除** | The user deleted this mirror earlier; no pass will bring it back | **恢复** on the row (calls the same idempotent host registration and restores the archived mirrors) |
| **待同步** | Registered on the host, not mirrored yet | **同步到本地**, or wait for the next pass |

`N` counts the Sessions the host leaves *unarchived*; the archive count is drawn beside it and never
summed into the total. An agent too old to report it shows no second icon at all rather than claiming
zero.

**同步到本地** runs one pass immediately and reports what it did — added workspaces and Sessions, plus
what it skipped (removed workspaces, locally archived Sessions, test-hidden paths). The skipped counts
are the point: a pass that adds nothing looks exactly like a pass that never ran. The line under the
button keeps the last result (`上次同步 12:03 · 新增 2 个工作区、14 个会话`), so the answer outlives the
toast.

The row's `⋯` menu offers **新建会话**, **重命名**, **复制路径**, and **删除**. Rename and delete are
disabled when the connected agent does not advertise `workspace.rename` / `workspace.delete`;
reinstall the remote agent to enable them. **恢复** is not in the menu: it sits on the removed row
itself.

### Removing a workspace registration on the host

**删除** (the row's last menu entry) asks the host to drop the registration, then retires the local
mirror. DSH's semantics for removing a workspace from the list apply to the host side: **the directory
and every session log are kept**, and those Sessions show under Ungrouped in the remote DSH. Because
this plugin mirrors only attributed Sessions, the local side does not recreate them under a new bucket:
the row is removed, its mirror bindings are dropped, and the local rows those bindings named are
archived out of the sidebar.
**恢复** (or adding the directory again) re-seeds fresh projections from the remote logs — the remote
is the source of truth, so nothing of the mirror's local state is needed to bring it back.

Deleting the mirror row from the sidebar (the native workspace delete) is a different decision: that is
"hide this locally", and it archives the mirrored Sessions while keeping their bindings, so re-adding
reuses the existing local history — the delete dialog's description says so.

## 4. Use the ordinary Conversation UI

The create flow opens the remote Session for you; later, use the workspace row's **New session**
action. Both use this remote path. The Settings page has no new-session button of its own; it manages
hosts and workspaces. The plugin:

1. creates the remote session;
2. creates a local mirror Session and registers the custom Agent façade;
3. opens that local Session through `uiWorkspace.openSession`.

From there, the normal composer and transcript are used. The remote DSH executes the turn and the
local mirror appends its committed events, so tool cards, usage, follow-ups, and stop behave like a
local session. A second prompt on the same session resumes the remote agent and restarts the mirror
poll.

The sidebar **Workspaces** header **+** opens a small chooser:

- the **+** button opens one create dialog;
- the destination switcher offers **本机** and connected **远端设备**;
- **添加** uses the native system picker for **本机** and a read-only SSH folder browser for remote
  directories. The remote browser never writes to the remote host;
- creating a remote workspace creates its first remote Session, waits for the local mirror, and opens
  it; a local workspace is registered through the normal local workspace registry.

The **Workspace files** and **New terminal** panels are Session-scoped:

- local Session: stock local workspace files and local PTY;
- remote mirror Session: agent-backed remote file listing/preview and an agent PTY in the remote workspace, both over the existing SSH tunnel. Older agents must be reinstalled; file/terminal actions fail with a Reinstall instruction rather than opening extra SSH connections.

The install script adds no profile row and replaces none: the stock `terminal-controller` row keeps
providing the terminal service, and the plugin patches that service per Session. This is profile-local;
`app.asar` is untouched.

The Settings page is for host/workspace management only; the remote conversation is not a drawer or
iframe.

## Preview a remote dev server

The right-sidebar browser renders pages on this machine, so a remote dev server needs one loopback hop
before it is reachable. There is no port card and no manual step: in a Session mirrored from a remote
host, click a loopback address in the transcript.

1. On the remote host, start the server bound to its loopback — `npm run dev` with Vite's default is
   already `localhost:5173`.
2. Click the address the agent printed. The plugin publishes that port on local loopback and opens the
   page in the Browser tab beside the conversation.

Recognized addresses carry an explicit port and a loopback host: `127.0.0.1`, `localhost`, `[::1]`, or
`0.0.0.0`, as `http://…` or as a bare `localhost:5173`. A non-loopback address is left to the browser:
every forward's remote end is the literal `127.0.0.1`, so a LAN address cannot be served. A link back
into the DSH page itself is never forwarded either.

What the host's expanded row in Settings shows while ports are published:

| State | Meaning |
|---|---|
| A dot and `remote → local` | The `ssh -L` child for that port is listening; the remote service may still be starting |
| `Failed` with a message | That port only. A busy local port, a privileged port, or ssh refusing the `-L`; the host itself stays connected |
| Nothing | No port is published. A host reconnect or a DSH restart clears the set |

Three limits are worth knowing before debugging:

- When the two port numbers differ, the row warns: pages whose absolute URLs name the remote port will
  not resolve. Fix the dev server's `base`/`origin`, or free the original number locally and click again.
- Published ports are memory-only, so a restart or reconnect loses them. Clicking the link again
  republishes; there is no record to clean up.
- The stock browser's iframe policy still applies. A host sending `X-Frame-Options: DENY` will not render
  inside the sidebar; use **Open in system browser** for those.

There is no agent tool for publishing a port. A forward only makes sense on the machine holding the SSH
connection, which is the one drawing the browser, so the tool could never reach the Session that needs
it. Set `portForwarding: false` in the plugin config to disable the feature entirely.

## Test/CI workspace visibility

Test workspaces use `$DSH_HOME/waypoint/test-visibility.json` (hidden paths/ids), never a Settings
control or agent tool. The manifest is read during mirror sync. See [testing.md](testing.md) for the
two supported flows: hidden-at-creation for backend tests and visible-then-hidden for UI tests.

## Model credentials

The source is chosen **per host** in **Settings → 远程开发**, on the host card under **模型来源**.
The collapsed row states the live result as **Local proxy**, **Remote direct**, or **Remote default**.
`credentialProxy` is only a profile-wide seed for hosts that have never chosen.

Direct mode (**远端直连**):

- local plugin resolves `DEEPSEEK_API_KEY` from the local DSH credential store;
- provisioning writes `DEEPSEEK_BASE_URL=https://api.deepseek.com/anthropic` and the real key into the
  remote `dsh web` systemd/nohup environment;
- the remote DSH calls DeepSeek directly; the key is present on the remote host.

Use direct mode on a trusted remote account. A host with no explicit choice inherits
`credentialProxy: false` / `copyModelKey: true`, which seeds direct.

Proxy mode (**本地代理**):

- remote DSH starts with `DEEPSEEK_BASE_URL=http://127.0.0.1:47821` and a per-host placeholder token;
- the tunnel adds `-R 127.0.0.1:47821:127.0.0.1:<local-proxy-port>`;
- the local proxy validates that token, injects the real key, and forwards to
  `credentialProxyUpstream`.

Proxy mode also publishes this machine's provider list. Each local `llm-pi-ai` provider is projected
with its own `api`, models and compatibility settings, reachable at `<proxy>/p/<provider-id>`; the
bootstrap writes that projection to `$DSH_HOME/waypoint-agent/model-routes.json` and passes it to
`dsh web` as `--patch`. The remote therefore offers the models that can actually answer, and each one
reaches its own configured endpoint with its own key. Nothing is translated between protocols. A
provider with no `apiKeyEnv` has no key to forward and is skipped with a warning rather than given an
invented one. Because a patch layer replaces the row's whole `config`, a proxied host stops offering
providers configured on the remote itself; set `mirrorLocalProviders: false` to keep them, or
`mirrorProviderIds` to publish a subset.

To confirm the overlay took effect, compare what the host reports in `modelRouteIds` against the ids in
that file. A host that reports nothing predates the field and keeps working without it.

Switch a host to proxy in that card, or seed new hosts with `credentialProxy: true`. The proxy is one
loopback server that validates a per-host token, so several hosts can share it while each keeps its
own source; a direct host never receives the proxy token and a proxy host never receives the key.
Switching a host's source restarts its remote DSH. If no local key resolves, the plugin still
connects and the row reads **Remote default**: configure remote credentials or copy a key into the
remote environment manually.

## Native mirror rules

- The mirror is a local `Session` seeded from the remote committed event log. The remote session
  remains the execution owner.
- Local prompts are delivered to the remote agent. The optimistic local submission is settled by
  reusing its message identity when the remote `user/message` event arrives, so the transcript does
  not show a duplicate pending message.
- The local `model/selection` event is forwarded with the next prompt; the remote session selects that
  model before prompting.
- The mirror polls the remote log at `mirrorPollMs`, appends only contiguous events, and stops when a
  cold remote session is fully caught up. A new prompt restarts it.
- Remote sessions longer than `mirrorMaxEvents` are mirrored from the first complete turn in the
  available tail; older history stays in the remote session. Increase the limit to mirror further
  back, or work on the remote host directly.
- Archiving a mirrored Session archives its remote Session too, and unarchiving restores it. Both
  directions need the agent to advertise `session.archive` and `session.unarchive`; without the pair the
  plugin archives locally only, because a remote archived without a way back cannot run a model step.
- An archived mirror is never recreated. Reconciliation skips any Session whose mirror is archived, so a
  restart leaves it archived and nothing is deleted — unarchiving still restores the conversation.

## Configuration

Local plugin profile override:

```yaml
- id: dsh-waypoint
  config:
    stateDir: ''                    # $DSH_HOME/waypoint
    sshBinary: ssh
    scpBinary: ''                   # empty pairs scp with sshBinary
    sshConfigPath: ''               # empty means ~/.ssh/config
    remoteStateFile: ''             # <remoteDshHome>/waypoint-agent/agent.json
    probeTimeoutMs: 10000
    connectTimeoutMs: 15000
    healthIntervalMs: 15000
    reconnect: true
    maxReconnectDelayMs: 30000
    # Automatic reconnect attempts before the card stops and waits for a person.
    provisionRetryLimit: 3
    strictHostKeyChecking: accept-new

    autoProvision: true
    remoteDshHome: ~/.dsh
    # npm global prefix owning pnpm and dsh; empty asks `npm prefix -g`.
    remoteGlobalPrefix: ''
    # remoteDshVersion: 0.2.2-rc.5  # pin a remote DSH version; omit to follow the local one
    remotePnpmVersion: 11.21.0
    remoteStart: systemd            # systemd | nohup | none
    provisionTimeoutMs: 600000

    # Profile-wide seed for hosts that never chose; a per-host choice wins.
    credentialProxy: false
    copyModelKey: true
    remoteModelBaseUrl: https://api.deepseek.com/anthropic

    # Proxy mode endpoint (seed via credentialProxy, or per host in Settings):
    credentialProxyUpstream: https://api.deepseek.com/anthropic
    credentialProxyRemotePort: 47821
    modelCredentialRef: DEEPSEEK_API_KEY

    # Proxy mode also publishes this machine's provider list on the remote, so a
    # mirrored Session can pick any model this machine can run. Set false to
    # leave the remote's own catalog alone; mirrorProviderIds narrows the set.
    mirrorLocalProviders: true
    mirrorProviderIds: []

    mirrorSessions: true
    mirrorPollMs: 1500
    mirrorMaxEvents: 2000

    # Answer a mirrored Session's `/` menu and command execution from its host.
    # Set false to leave the menu to this machine's own composition; the
    # timeout bounds one forwarded command, which may run for minutes.
    mirrorRemoteCatalog: true
    mirrorCommandTimeoutMs: 120000
```

Remote agent override:

```yaml
- id: dsh-waypoint-agent
  config:
    stateFile: ''
    token: ''
    loopbackOnly: true
    defaultSnapshotEvents: 500
    maxSnapshotEvents: 2000
    heartbeatMs: 15000
    terminalIdleTimeoutMs: 1800000
```

## Manual installer (debugging only)

```sh
node packages/installer/lib/cli.js plan --target user@host
node packages/installer/lib/cli.js doctor --target user@host
node packages/installer/lib/cli.js discover --target user@host
node packages/installer/lib/cli.js install --target user@host --start nohup
node packages/installer/lib/cli.js install --target user@host --global-prefix ~/npm-global
```

`doctor` reports the node and prefix it resolves (through the account's login shell, so nvm/fnm/Volta
answer), whether npm can write the two paths it actually writes (`global_modules_writable` for
`<prefix>/lib/node_modules`, `global_bin_writable` for `<prefix>/bin`), the installed `dsh` version read
by running `dsh -V`, whether your login shell can find that command (`login_path_has_dsh`), and how
many `dsh web` processes are running.

`global_modules_writable=yes` with `global_bin_writable=no` is the awkward case: npm installs the
package but cannot create `<prefix>/bin/dsh`, which is exactly the prefix to override with
`remoteGlobalPrefix`.

The normal plugin flow calls the same provisioning library.

## Updating

- Local plugin: quit DSH, run `node scripts/dev/install-local.mjs`, reopen. The script installs into the
  `desktop` profile itself.
- Remote agent: click **重新安装** on the host card.
- Remote DSH: when the host card reports that the remote runtime is older than the local one,
  click **Update remote DSH**. The host remains usable while the update is pending; the plugin
  replaces the runtime, restarts the remote service, and reconnects.
- Restart without reinstalling: **重启远端 DSH** (agent tool `remote_host_restart`) restarts the
  installer-owned systemd user unit, waits for the state file, and reconnects. It preserves installed
  remote plugins and does not overwrite the remote profile. Only a `systemd` deployment has that unit;
  a `nohup` deployment uses **重新安装** or a manual restart instead.
- New hosts follow the local DSH version unless `remoteDshVersion` pins one. An existing host is never
  upgraded automatically.
- Because `dsh` lives in the npm global prefix, anything that replaces it takes effect on the next
  restart: a manual `npm i -g @deepseek-ai/dsh@…` runs that version until the next provisioning pins the
  target version again.
- If a remote restart changes the port, the tunnel drops and the plugin reconnects, which re-runs
  discovery by itself; **Restart remote DSH** or **Reinstall remote agent** does the same on demand.

## Cleaning up leftover processes

A host can end up with more than one `dsh web` for one `DSH_HOME`: an older installer left a
`nohup` child behind, a pre-rename `dsh-remote-agent.service` is still enabled beside the current
unit, or a killed install never recorded its pid. Every one of those processes writes
`$DSH_HOME/waypoint-agent/agent.json`, so the cleanup order matters more than the kill.

**Stop the owner, then clear the state. Never the other way round.**

1. Stop whatever supervises the process, not the process:

   ```sh
   systemctl --user disable --now dsh-remote-agent.service   # a unit an older release installed
   ```

   `disable --now` is deliberate: `stop` alone leaves the unit in `default.target.wants`, so it
   comes back at the next login. A unit with `Restart=always` respawns a killed process within
   seconds, with the unit's own environment — so `kill` on a supervised process changes nothing and
   only adds a fresh state write.

2. For a `nohup` deployment, stop the pid the current install recorded:

   ```sh
   kill "$(cat "$DSH_HOME/waypoint-agent/web.pid")"
   ```

   That file names the process this installation started. `pkill -f "dsh web"` instead matches every
   DSH host on the machine — other accounts, other profiles, and the one you meant to keep.

3. Expect the stopped process to have written its own epitaph. Every `dsh web` writes
   `{"port": null, "stoppedAt": …}` to the shared `agent.json` when it exits, so after a cleanup
   that file can describe a still-running host as stopped, and the next discovery reports
   *"remote agent is installed but its DSH web listener is not running"*. Delete the file and let the
   next connect re-provision — the supported remedy — or, when the surviving process is healthy,
   rewrite `port`, `pid` and `startedAt` from it and drop `stoppedAt`, which is what it would have
   written itself. The record is metadata the plugin reads; a clobbered one turns a working agent
   into a host the plugin believes is down.

4. Verify one process per home before moving on:

   ```sh
   pgrep -af "dsh web"                              # one line per DSH_HOME
   cat "$DSH_HOME/waypoint-agent/agent.json"        # pid alive, port listening, no stoppedAt
   curl -s -H "authorization: Bearer $TOKEN" \
     "http://127.0.0.1:$PORT/dsh-waypoint-agent/api/v1/health"
   ```

   `doctor` counts the same processes as `dsh_web_processes`.

## Switching over from the upstream `dsh-remote` bundle

`dsh-waypoint` is a fork, and the rename changed every identity DSH persists. Nothing is migrated
automatically, and the two bundles must not be installed side by side — both would register a
**Remote development** Settings section and both would answer for the same SSH hosts.

1. Remove the upstream bundle from the profile:

   ```sh
   dsh plugin --profile <desktop|web> remove dsh-remote-local-plugin
   ```

2. Move the host registry, which is where tokens and host records live:

   ```sh
   mv "$DSH_HOME/remote" "$DSH_HOME/waypoint"
   ```

   Do this only while DSH is closed. Skipping it is safe but leaves the list empty, and every host
   re-provisioning afterwards starts from scratch.

3. Clean up the old service on each remote host. The new agent installs as
   `dsh-waypoint-agent.service` and writes to `$DSH_HOME/waypoint-agent`, so the old unit would keep
   running a second agent against the same remote DSH:

   ```sh
   systemctl --user disable --now dsh-remote-agent.service
   rm -f ~/.config/systemd/user/dsh-remote-agent.service
   # nohup deployments: stop the process recorded in the old state directory
   kill "$(cat "$DSH_HOME/remote-agent/web.pid")" 2>/dev/null || true
   ```

   The installer also strips a leftover upstream dependency from the remote profile on its next run,
   but it cannot stop a unit it no longer owns. The order in that block matters: a stopped `dsh web`
   writes `stoppedAt` into the shared state file, so stopping the unit before touching the state is
   what keeps the surviving agent visible — see [Cleaning up leftover
   processes](#cleaning-up-leftover-processes).

4. Reinstall the plugin version you want and click **Reinstall remote agent** (`重新安装`) on each
   host; the reinstall re-runs discovery and picks up the new port and token.

An old remote agent answers the old protocol and the new plugin will refuse it as a version
mismatch; **重新安装** on the host card is the fix, and it is the same action used for any agent
upgrade.

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| `等待远端 dsh web 就绪…` | The remote DSH web host did not write its state file. | Check `systemctl --user status dsh-waypoint-agent` and `~/.dsh/waypoint-agent/web.log`. Node.js is discovered through the account's shell and never installed by provisioning; the card's `⋯` → **Install remote Node.js** action installs nvm plus the latest LTS when you want it. Reinstall if the bootstrap failed |
| Install stops saying Node.js was not found, and the card stops retrying | Provisioning never installs a runtime, and a permanent cause no longer loops | Use `⋯` → **Install remote Node.js** (probes first, then nvm + latest LTS, no shell files touched), then **重新安装**. Or install Node.js 22.19+ yourself in that account and reinstall |
| The Node.js install fails with an unsupported-platform message | The remote is Windows, or its CPU architecture has no official Node.js build | Install Node.js 22.19+ on the remote manually; only Linux and macOS can be provisioned automatically |
| The Node.js install fails saying it needs git, curl, or wget | None of the three exists on the remote | Install one of them (curl is usually enough) and run the action again |
| The remote still reports the old Node.js after installing | The running DSH was started with the previous runtime | Click **重新安装** on the card; the bootstrap now prefers the nvm Node.js over an older system one |
| Install never finishes | SSH auth is interactive or remote lacks Node/npm | `ssh -o BatchMode=yes host true`; run `doctor`; inspect the card |
| `remote agent state file was not found` | Auto-provision disabled or remote start failed | Click **重新安装**; inspect `$DSH_HOME/waypoint-agent/web.log` |
| `does not accept POST` | Remote agent older than local plugin | Click **重新安装** |
| Remote workspace not in sidebar | Either never added, or its mirror row was deleted earlier (that removal is sticky) | Open Settings → Remote development → Workspaces and look at the row's state: **本地已移除** means click **恢复** on that row; **待同步** means **同步到本地**. A Session the host keeps outside every workspace is not mirrored at all |
| Settings row says 本地已移除 but the sidebar keeps showing it | Different host or directory spelling | State is matched per host by workspace id and by directory; check the host card the row belongs to |
| Sending a message in a mirrored Session is refused with "远端会话已归档" | The host archived that Session; this side keeps the row and its history | Unarchive it in the remote DSH, then send again — the next pass clears the warning |
| Native session has no reply | No local key copied and remote has no credentials | Check **模型来源**; either switch the host to **本地代理** or configure credentials on the remote DSH |
| `DeepSeek Messages request failed (404)` | Proxy upstream points at the wrong provider root/path | Set `credentialProxyUpstream: https://api.deepseek.com/anthropic`; the fixed proxy preserves the `/anthropic` prefix and tolerates it already being on the request path; reinstall the local plugin |
| Approval appears locally but remote tool still fails | The decision was delivered but the tool failed remotely | Inspect the remote tool result |
| `dsh-waypoint: question stream <host> failed: …` | That host's agent cannot serve the question bridge — usually an agent older than it, or a tunnel that reaches the host but not its agent | Reconnect that host: the connect pass replaces an agent whose version differs. The line is logged once per distinct failure and again only after the stream has delivered a frame, so a repeat at the `warn` level means the failure changed |
| Archived mirror comes back after a restart | The remote agent predates `session.unarchive`, so the plugin archived locally only | Reinstall the remote agent so the archive pair is advertised; the mirror then stays archived |
| Tunnel drops after sleep | SSH reset | Plugin reconnects on its own; or click **Connect** |
| Install fails while naming the npm global prefix | npm cannot write `<prefix>/lib/node_modules` or `<prefix>/bin` for this account, or `npm prefix -g` printed nothing | Set `remoteGlobalPrefix` to a directory you own (e.g. `~/npm-global`) and retry. There is deliberately no fallback install location. `doctor` distinguishes the two write targets |
| `dsh` missing in the operator's own shell | The global prefix is not on that shell's `PATH` | Add the `export PATH=…` line the install log printed to that shell's startup file yourself; the installer never edits them |
| Remote DSH stops starting after a Node.js version switch | nvm/Volta moved the global prefix, so the unit's baked-in `dsh` path is gone | Click **重新安装**; `doctor` shows `global_dsh` and `login_path_has_dsh` |
| Agent port jumps / host reconnects repeatedly | Two `dsh web` processes writing one `agent.json` | Keep one per `DSH_HOME`; `doctor` reports `dsh_web_processes`. Stop the supervising unit before killing anything, then clear the state — [Cleaning up leftover processes](#cleaning-up-leftover-processes) has the order that does not wedge the host |
| Log says `"…" is inside a mirrored workspace but no Session attributed it to a host; running it on this machine instead` | A Git command was pointed at a path that some mirrored record covers, but nothing in this process can name its host — the string was neither produced by a remote adapter nor resolved from a workspace, and no Session was recent | The command then ran against this machine, so a changed-files card may be empty or the command may fail with "cannot change to …". Open that directory as a workspace once (the table then names its host) and retry; the warning is per path, and the bounded memory means it comes back if the path keeps appearing. See [mirror-host-resolution.md](mirror-host-resolution.md#3-when-routing-is-still-ambiguous) |

### Logs

- Local plugin: DSH process stderr / desktop logs.
- Remote systemd: `journalctl --user -u dsh-waypoint-agent -f`.
- Remote nohup: `$DSH_HOME/waypoint-agent/web.log`.
- Local host registry: `$DSH_HOME/waypoint/hosts.json` (contains tokens; do not paste).
- Mirror map: `$DSH_HOME/waypoint/mirrors.json` (contains local/remote session ids).
- Remote state: `$DSH_HOME/waypoint-agent/agent.json` (contains a token; do not paste).

## Security checklist

- [ ] Remote DSH listens on `127.0.0.1` only.
- [ ] Tunnel binds `127.0.0.1` only.
- [ ] Host keys are verified or intentionally TOFU.
- [ ] Agent token and `hosts.json` are `0600`.
- [ ] `loopbackOnly` remains true unless a trusted authenticating proxy fronts the agent.
- [ ] The real model key is proxied, not copied to the remote host.
- [ ] Only trusted remote accounts are used; the remote DSH has their privileges.
