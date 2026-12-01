# Connecting to a remote host

## 1. Sequence

```mermaid
sequenceDiagram
    participant UI as Settings page
    participant S as RemoteHostsService
    participant SSH as local ssh
    participant P as RemoteProvisioner
    participant A as remote agent
    UI->>S: host/add {sshTarget}
    S->>SSH: cat <remoteDshHome>/waypoint-agent/agent.json
    alt state file missing and autoProvision
        S->>P: ensureInstalled()
        P->>SSH: scp agent tgz → <remoteDshHome>/waypoint-agent/agent-package.tgz
        P->>SSH: bash -s < bootstrap
        SSH->>A: npm i -g dsh + dsh plugin add + start dsh web
        P->>SSH: wait for agent.json naming a live pid (≤120s)
    end
    S->>SSH: ssh -N -L 127.0.0.1:p:127.0.0.1:remotePort
    S->>A: GET /health (Bearer token)
    A-->>S: HostInfo (capabilities, agentVersion, model fingerprint, route ids)
    S-->>UI: phase=connected
```

## 2. Discovery: read exactly one file

The first step of a connection is not the tunnel but endpoint discovery. `discoverAgent` runs one
**fixed** `cat` command through `execFile` to read the remote private state file, then validates its
shape with `isAgentDiscoveryState` / `isAgentLive` (`discoverAgent` in
`packages/local-plugin/src/ssh/probe.ts`). The command itself is assembled by `discoveryCommand`, and
the path comes only from plugin configuration and is quote-escaped (`discoveryCommand` in the same
file) — neither SSH-config scanning nor the state-file read ever splices user input into shell syntax.

```ts
export async function discoverAgent(target, options): Promise<DiscoveryResult> {
  // ...
  if (!isAgentDiscoveryState(parsed)) throw new LocalError('agent/unavailable', 'remote agent state file has an unexpected shape', ...)
  if (!isAgentLive(parsed)) throw new LocalError('agent/unavailable',
    'remote agent is installed but its DSH web listener is not running; start `dsh web` on the remote host', ...)
}
```

The remote agent writes the state file itself: `#bindListener` takes the real port from
`ctx.webServer.port` and then writes a `0600` file atomically (`#bindListener` in
`packages/remote-agent/src/service.ts`, `writeState` in `src/state.ts`). **The agent does not listen on
a TCP port of its own**; it registers its routes on the remote DSH web server (`registerAgentRoutes` in
`src/http.ts`), so the `port` in `agent.json` is the port of that `dsh web`. The plugin side's
`remoteStart: systemd` unit passes `--port 0` and lets the OS choose (the default in
`packages/installer/src/options.ts`), so the port can change on every restart — which is why the state
file has to record it and why the plugin has to rediscover on every connection.

## 3. When it cannot install, it says so: the bootstrap boundary

`RemoteProvisioner.ensureInstalled` uploads the bundled `dsh-waypoint-agent-<version>.tgz` to
`<remoteDshHome>/waypoint-agent/agent-package.tgz` — a fixed name inside the remote DSH home, never a
`/tmp` path, because the remote profile records that file's path in its own lockfile and a temp name
would be gone by the next `pnpm install` — and then runs the rendered bash script through stdin
(`provisionRemoteAgent` in `packages/installer/src/provision.ts`). The script does four things: resolve
the account's real shell to find Node.js, install `pnpm` and `@deepseek-ai/dsh` into the npm global
prefix, `dsh plugin --profile web add` that tarball, and finally start `dsh web` (`renderBootstrapScript`
in `packages/installer/src/bootstrap.ts`). `pnpm` is resolved in three steps (an existing real binary, an
existing corepack symlink, then an install) so a Node.js distribution's own dispatcher is not deleted;
[operations.md](operations.md) has the operator-facing detail.

Two deliberate "we do not" decisions explain the design better than the "we do" list:

- **We do not install a runtime.** Version managers (nvm/fnm/Volta) only take effect in login or
  interactive shells, so the `node` a non-interactive SSH command sees can be entirely different. So
  `nodePathPrelude` asks the account's own shell first (`-lic`, falling back to `-lc`) and puts the
  result at the front of `PATH` (`nodePathPrelude` in the same file); when nothing is found it fails
  with `exit 21` / `exit 22` plus the evidence, and the **Install remote Node.js** entry in the host's
  `⋯` menu owns that decision. That entry probes first and only installs what the probe says is
  missing, then reports the outcome as a status line on the card — the same shape as **Reinstall remote
  agent**.
- **We do not relocate the install.** The global prefix is either the configured value or whatever
  `npm prefix -g` answers; there is no third candidate (`globalPrefixPrelude` in the same file). If it
  is not writable the install fails with npm's own error instead of quietly installing somewhere else.

One write is refused before it starts rather than after it hangs. `dsh plugin add` waits on
`<profile>/package.json.lock` with no bound of its own, so a previous run whose pnpm finished but whose
process never exited would keep every later install in "installing" until the ten-minute bootstrap
timeout, saying nothing. The script therefore reads that lock first: it waits up to 60 s for a live
holder, then fails with `install/profile-locked` (`exit 29`) naming the pid, and removes a lock whose pid
is already dead.

Failures split by recoverability: transient ones go to exponential-backoff reconnect, while reasons that
would produce the same result on a retry — `install/node-missing`, `install/node-outdated`,
`install/npm-missing`, `install/profile-migrate-failed`, `install/service-still-running` — are recorded
as permanent (`PERMANENT_INSTALL_CODES` in `packages/local-plugin/src/remote/provisioner.ts`).
`install/pnpm-missing` and `install/dsh-missing` are deliberately *not* on that list: the first is
usually an existing corepack symlink and the second usually a network failure, and both clear on their
own.

A permanent failure is remembered, not re-attempted: `#resolveAgentEndpoint` stores it in
`#installBlocked`, every later connect fails fast with the original cause instead of replacing it with a
timeout, and only a reinstall clears the record (`#installBlocked` in `src/service.ts`). The same
function has one more fallback worth knowing: when discovery fails but the registry already holds a port
and token, it logs a warning and connects through the cached port rather than treating a failed `cat` as
a dead host.

## 4. The tunnel: two `-L`/`-R` forwards decide the traffic direction

The tunnel is just an `ssh -N` child process bound to an ephemeral port on `127.0.0.1`, forwarding to
the remote agent port:

```ts
return [
  ...baseSshArgs(...),                 // BatchMode, ConnectTimeout, StrictHostKeyChecking, keepalive
  '-N',
  '-o', 'ExitOnForwardFailure=yes',
  '-L', `127.0.0.1:${localPort}:127.0.0.1:${options.remotePort}`,
  ...options.reverseForward === undefined ? [] : [
    '-R', `127.0.0.1:${options.reverseForward.remotePort}:127.0.0.1:${options.reverseForward.localPort}`,
  ],
  options.target.destination,
]
```

(`tunnelArgs` in `packages/local-plugin/src/ssh/tunnel.ts`)

`-L` is the read path: hitting `http://127.0.0.1:<localPort>` from the local `RemoteAgentClient` is
hitting the remote agent. `-R` appears only in local-key-proxy mode ([model-credentials.md](model-credentials.md)). `Tunnel.start` first asks the
system for a free loopback port, then waits until it can actually connect, and additionally checks once
more that the child process is still alive — a port that accepts but whose `ssh` exited immediately is
the most common shape of a false "ready" (`Tunnel.start` in `src/ssh/tunnel.ts`).

Once the tunnel is up, `#doConnect` finishes with a health check and then does two things that only
matter after connecting. Both are gated by the host's auto-provision setting: a host the operator
maintains by hand must not be rewritten just because this profile changed, and the visible consequence
is that such a host keeps its own agent build and its own providers.

- `#reconcileAgentVersion`: if the remote agent version is **not equal** to the version this build
  bundles (not "older"), reinstall once. The comment explains why: a bundle can change behaviour
  without changing its version, and the "a bit older is fine" assumption is exactly what keeps a stale
  `cordis.patch.yml` in effect (`#reconcileAgentVersion` in `src/service.ts`).
- `#reconcileModelEnvironment`: compares the remote-reported `modelBaseUrl`, the sha256 fingerprint of
  `DEEPSEEK_API_KEY` **and** the provider ids the remote's live registry publishes
  (`modelRouteIds`) against what this profile published, then **restarts** the remote agent — the
  environment and the `--patch` overlay are read only at startup, so an install would be minutes of
  work for a host whose runtime and package are already the right ones. `#compareModelRoutes` answers
  `mismatch` only when the report disagrees with the overlay, so an older agent that reports no routes
  keeps working (`#reconcileModelEnvironment`, `#compareModelRoutes` in `src/service.ts`). The remote
  only returns the key's fingerprint, never the key itself (`hostInfo` in
  `packages/remote-agent/src/service.ts`).

Both are limited to once per connection cycle by `#agentReconciled` / `#modelReconciled`, so a health
check heartbeat cannot turn the reconciliation into a reinstall loop.

## 5. Versions, reconnects, and degradation boundaries

- **The protocol version is a hard gate**: `PROTOCOL_VERSION = 1`, and a mismatch returns
  `409 protocol/version-mismatch` with no silent downgrade (`PROTOCOL_VERSION` in
  `packages/protocol/src/version.ts`, the negotiation block in `packages/remote-agent/src/http.ts`). This
  matches "Version rules" in [protocol.md](protocol.md).
- **The agent version is "different means replace"**, see §4. **The DSH runtime version only warns**:
  when the remote is older the host card offers **update remote DSH** and the user decides
  (`dshUpdateFor` in `src/version.ts`).
- **Reconnects are bounded**: exponential backoff (from 1 s up to `maxReconnectDelayMs`), and after
  `provisionRetryLimit` (default 3) attempts the host stops in an error state and waits for a person; a
  permanent install failure does not even enter backoff (`#scheduleReconnect` in `src/service.ts`).
- **Mirror records are collected**: mappings whose local session no longer exists are dropped during
  sync, but a one-off all-miss pass is confirmed against the on-disk archive first, so a not-yet-hydrated
  registry is not mistaken for "everything disappeared" (`#pruneDetachedSessions` in
  `src/mirror/service.ts`).

## 6. Keeping it connected

`connected` is not a terminal state; three things keep it true or take it down.

**The health timer** asks `GET /health` every `healthIntervalMs` (15 s) and re-applies the answer, so a
capability or provider change on the remote reaches the card without a reconnect (`#healthCheck`,
`#startHealthTimer` in `src/service.ts`). A failed check stops the tunnel, drops the client and marks the
host `agent/unavailable`; it schedules a reconnect **only** for a transport-level failure, because the
same token and the same build answer a rejection identically every time — retrying
`auth/invalid`, `auth/forbidden` or `protocol/version-mismatch` just burned the retry budget and buried
the real cause under later timeouts (`isUnretryableAgentFailure` in `src/service.ts`).

**A tunnel that exits on its own** is the common failure: the SSH child dies, or the remote `dsh web`
goes away. `#onTunnelExit` clears the client and the tunnel, stops every published port (a forward for a
host that is no longer connected would keep a local port bound and a page that cannot load), sets
`phase: 'error'` with `ssh/tunnel-failed`, and schedules a reconnect.

**The reconnect itself is bounded.** The delay is `min(1000 · 2^(n-1), maxReconnectDelayMs)`, the counter
resets on a successful connect, and after `provisionRetryLimit` attempts (default 3) the loop stops and
the card waits for a person instead of counting down forever (`#scheduleReconnect` in `src/service.ts`).
It is skipped entirely when `reconnect` is false, when the user disconnected by hand, and when the host
is blocked by a permanent install failure. The retry line the card shows — "retrying, attempt N, in
about M seconds" — comes from the same record.

## 7. Restarting, versus reinstalling

Two actions look interchangeable and are not.

- **Restart the remote DSH** (`remote_host_restart`, and the card's restart control) runs
  `systemctl --user restart dsh-waypoint-agent.service` over SSH (`restartRemoteAgent` in
  `src/remote/restart.ts`) and then waits up to 90 s for a state file naming a live pid before
  reconnecting. It preserves the installed runtime and the agent package, and it refuses with a message
  when the unit is not there — a `nohup` deployment has no service definition to restart.
- **Applying a model environment** restarts through the installer instead, because there is no unit to
  assume: `renderRestartScript` rewrites the provider overlay and the systemd unit or `nohup`
  environment, deletes `agent.json` so the wait cannot read a stale one, starts the host in the
  configured mode (`systemd`, `nohup`, or `none` — which starts nothing and therefore waits for
  nothing), and exits `30` when `$DSH_BIN` is missing because only a reinstall can fix a removed
  runtime (`restartRemoteAgent` in `packages/installer/src/restart.ts`, called by
  `RemoteProvisioner.restartRemote`).
- **Reinstall** (`remote_host_provision`) is the only path that runs `npm install` and `dsh plugin add`.
  It is what a *version* difference needs, and what the host card offers when the restart path reports
  `install/runtime-missing`.
