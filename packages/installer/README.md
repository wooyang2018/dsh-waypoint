# @dsh-waypoint/installer

`dsh-waypoint-install` bootstraps `dsh-waypoint-agent` on an SSH host. The local plugin calls the same
provisioning library automatically; the CLI is for manual diagnostics.

```sh
node packages/installer/lib/cli.js install --target user@host
node packages/installer/lib/cli.js plan --target user@host
node packages/installer/lib/cli.js doctor --target user@host
node packages/installer/lib/cli.js discover --target user@host
node packages/installer/lib/cli.js tunnel --target user@host
node packages/installer/lib/cli.js pack
```

The agent package is uploaded over the same configured `ssh` binary as every other step (`cat >` to a
sibling temp file, then `mv -f`), and the bootstrap script is piped to `bash -s`. There is no `scp`
binary, no `--scp` flag and no SFTP probe.

The bootstrap script:

1. detects Node.js through the account's own login shell (`-lic`, falling back to `-lc`) or nvm, checks
   22.19+, and **never installs one**: a missing or too-old runtime stops with `exit 21`/`exit 22`.
   The deliberate alternative lives in the plugin: the host's `⋯` menu offers **Install remote Node.js**,
   which probes first (`probeRemoteNode()`) and only when needed runs `renderNodeInstallScript()`
   (`installRemoteNode()`): nvm `v0.40.1` through its official `install.sh` (curl or wget, no git
   required, no shell startup file touched) and `nvm install --lts`;
2. resolves the npm global prefix (`--global-prefix`, else `npm prefix -g`) and installs the pinned
   `@deepseek-ai/dsh` into it, on every run;
3. resolves `pnpm` there in two steps: `<prefix>/bin/pnpm --version` succeeds → use it; otherwise an
   existing symlink at that path with `corepack` available → `corepack prepare pnpm@<version>
   --activate` and use `corepack pnpm`, leaving the link alone; otherwise `npm install --global pnpm`;
4. bounds its own `dsh plugin add` with `timeout` (`PLUGIN_ADD_TIMEOUT_SECONDS`, 300 s), which signals
   the add's process group so pnpm goes with it. Before the add, the profile lock
   (`profiles/<profile>/package.json.lock`) is checked: a lock whose pid is gone is removed; a live or
   unreadable holder fails immediately with `exit 29` (`install/profile-locked`) naming the pid — the
   installer neither waits for nor stops another process. `.plugin-manager/run.json` is removed when
   its pid is gone or `ps` shows it is no longer `node`/`pnpm`/`dsh`, and kept when `ps` cannot tell;
5. proves the install by running `dsh -V` and comparing it with the requested version;
6. adds the agent tarball to the chosen remote profile;
7. resolves the deployment once — `systemd` when a user manager is reachable, otherwise `nohup`
   before starting anything — and records requested/actual modes in `waypoint-agent/deployment`;
   only that one launcher runs (a failed systemd start exits, never falls through to nohup);
8. waits for the agent state file to name a live pid and prints the port (nothing is waited for when
   the recorded deployment is `none`).

The bootstrap and restart scripts share one failure taxonomy: `exit 21` (Node missing), `22` (out of
date), `23` (no npm), `24` (`install/failed`, generic — the stderr lines name the cause: an unwritable
prefix, pnpm or dsh install failure, overlay write failure, add timeout, unknown mode, or a failed
switch between deployments), `29` (`install/profile-locked`) and `30` (`install/runtime-missing`).
Only 21–23, 29 and 30 change plugin behaviour (stop retrying, or fall back to reinstall); the local
plugin maps localized text only for those and for Node provisioning failures.

`renderRestartScript` is the other half and installs nothing: it rewrites the provider overlay and the
unit (or `nohup` environment) with a new model environment, reads the recorded deployment (recognising
an older install's active unit or `web.pid` when no record exists), stops the previous path before
switching modes (refusing to start when it will not stop), deletes `agent.json` so the wait cannot read
a stale record, starts the host in the recorded/requested mode, and exits `30`
(`install/runtime-missing`) when `$DSH_BIN` is gone — only a reinstall fixes that. A model-source switch
and the per-connect model reconcile both use it; an actual deployment of `none` starts nothing and
therefore waits for nothing.

The provider overlay (`waypoint-agent/model-routes.json`) is written by both scripts, always, and
atomically. "Publish nothing" is the empty patch list `[]`, never a delete: the launcher names the file
as a required `--patch`, so a run that stopped between deleting it and rewriting the launcher would
leave a unit that cannot boot. A failed write stops with `exit 24` (`install/failed`; stderr names the
overlay) before the start block, for the same reason.

There is no fallback prefix: an unwritable `npm prefix -g` fails the install with npm's own error rather
than placing `dsh` where the operator will not look. Nothing is installed outside that prefix and the
remote profile.

The installer itself never resolves credentials. The local plugin owns that decision and has two
modes:

**Direct (default).** `copyModelKey: true` / `credentialProxy: false`. The plugin resolves
`DEEPSEEK_API_KEY` from the local credential store and provisioning writes it into the remote
`dsh web` environment (`Environment="DEEPSEEK_API_KEY=…"` in the systemd user unit, or the `nohup`
environment). The remote host then calls the provider directly, so **the key is present on the
remote host**. Use this on a remote account you trust.

**Proxy.** `credentialProxy: true` / `copyModelKey: false`. The key never leaves the local machine.
The remote host is started with `DEEPSEEK_BASE_URL=http://127.0.0.1:47821` and a placeholder key,
and the tunnel adds a reverse forward
`-R 127.0.0.1:47821:127.0.0.1:<local proxy port>`. The local proxy injects the real key and
forwards to `credentialProxyUpstream`.

When running the CLI by hand, no model flags exist: the remote host keeps whatever credentials it
already has, so configure them there first. See
[`docs/usage/operations.md`](../../docs/usage/operations.md) for the full comparison and troubleshooting.
