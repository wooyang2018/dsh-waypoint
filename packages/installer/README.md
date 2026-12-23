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

The bootstrap script:

1. detects Node.js through the account's own shell (nvm/Volta/fnm/Bun/asdf/mise/Nix/Homebrew), checks
    22.19+, and **never installs one**: a missing or too-old runtime stops with `exit 21`/`exit 22`.
   The deliberate alternative lives in the plugin, not here: the host's `⋯` menu offers **Install
   remote Node.js**, which probes first and runs `renderNodeInstallScript()` (nvm `v0.40.1` +
   `nvm install --lts`, no shell startup file touched) only when the probe says it is needed.
   `probeRemoteNode()`/`installRemoteNode()` are the programmatic form;
2. resolves the npm global prefix (`--global-prefix`, else `npm prefix -g`) and installs the pinned
   `@deepseek-ai/dsh` into it, on every run;
3. resolves `pnpm` there in three steps — an existing `bin/pnpm` that resolves inside the prefix, an
   existing corepack symlink that does not (used through `corepack prepare`), and only then an install —
   so a Node.js distribution's own dispatcher is not deleted out from under other projects;
4. asks the remote profile's lock (`profiles/<profile>/package.json.lock`) before adding anything:
   `dsh plugin add` would wait on a live holder with no bound, so the script first reclaims a holder it
   can prove is wedged — pid alive, command is a `node`/`pnpm`/`dsh` process, lock older than
   `STALE_LOCK_MINUTES`, and cumulative CPU unchanged across two samples — by stopping the lock's pid
   **and** the pid in `.plugin-manager/run.json`, because the wedge is that pnpm and only stopping the
   lock's holder leaves it in place. Anything it cannot judge it does not reclaim: it waits 60 s for a
   live holder and then fails with `exit 29` (`install/profile-locked`) naming the pid, and removes a
   lock whose pid is dead. It also runs the add itself under `timeout` (`PLUGIN_ADD_TIMEOUT_SECONDS`,
   300 s), which signals the add's process group so the pnpm goes with it; that path fails with
   `exit 32` (`install/plugin-add-timeout`) and is safe to retry. **That bound requires a real
   `timeout` on the host** (GNU coreutils, or an equivalent that signals the whole process group):
   a host without one falls back to a pass-through shim, prints `the plugin add is unbounded`, and
   keeps running — only the profile-lock reclaim above (ten-minute stale threshold, then a 60 s
   wait) remains as a backstop. Such hosts are still installable; the missing bound is a stated
   support limit, not a second code path to maintain. It also clears
   `.plugin-manager/run.json` when its pid is gone or no longer names a `node`/`pnpm` process, because
   `dsh` judges that record with `kill -0` alone and a recycled pid would block every later add;
5. proves the install by running `dsh -V` and comparing it with the requested version;
6. adds the agent tarball to the chosen remote profile;
7. starts `dsh web` on `127.0.0.1` using that same global `dsh`, via a systemd user unit or `nohup`;
8. waits for the agent state file to name a live pid and prints the port.

`renderRestartScript` is the other half and installs nothing: it rewrites the provider overlay and the
unit (or `nohup` environment) with a new model environment, deletes `agent.json` so the wait cannot read
a stale record, starts the host in the configured mode, and exits `30` (`install/runtime-missing`) when
`$DSH_BIN` is gone — only a reinstall fixes that. A model-source switch and the per-connect model
reconcile both use it; `remoteStart: none` starts nothing and therefore waits for nothing.

The provider overlay (`waypoint-agent/model-routes.json`) is written by both scripts, always, and
atomically. "Publish nothing" is the empty patch list `[]`, never a delete: the launcher names the file
as a required `--patch`, so a run that stopped between deleting it and rewriting the launcher would
leave a unit that cannot boot. A failed write stops with `exit 31` (`install/overlay-write-failed`)
before the start block, for the same reason.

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
