# Testing

How to verify this repository's behaviour, cheapest layer first, and what each layer can and cannot
prove. Read [Running against a real host](#running-against-a-real-host) before any end-to-end run —
three failure modes there look exactly like bugs in this plugin but are not.

## Contents

- [Test workspace visibility](#test-workspace-visibility)
- [Automated suites](#automated-suites)
- [Running against a real host](#running-against-a-real-host)
- [Port forwarding](#port-forwarding)
- [Mirror regressions](#mirror-regressions)
- [Review and changes surfaces](#review-and-changes-surfaces)
- [The end-to-end scripts](#the-end-to-end-scripts)
- [Compaction in a mirrored Session](#compaction-in-a-mirrored-session)

## Test workspace visibility

This repository uses a **test-only manifest** to keep development workspaces out of the desktop
sidebar. It is not a Settings option and not an agent tool.

The manifest lives only in the test DSH home:

```text
$DSH_HOME/waypoint/test-visibility.json
```

```json
{
  "hiddenPaths": ["/tmp/dsh-waypoint-tests"],
  "hiddenWorkspaceIds": ["remote-workspace-id"]
}
```

The local plugin reads it during mirror reconciliation.

### Which form to use

- **Backend/API/protocol tests that do not need the desktop UI** — write the path under `hiddenPaths`
  before creating the remote workspace. The remote workspace and its sessions still exist; no local
  workspace or mirror session is registered, so nothing appears in the sidebar.

- **UI/end-to-end tests that must see the session** — create the workspace normally and run the test.
  Afterward add its remote workspace id (or exact path) to the manifest. The plugin archives the local
  mirror sessions and removes the local workspace row. Remote data and local session logs are retained
  for later review.

### Restore for review

Remove the path/id from the manifest. On the next sync the plugin unarchives the local mirror sessions
and recreates the local workspace from the remote log.

No UI control and no agent tool is involved. The manifest is only present in test profiles; a normal
profile has no manifest and mirrors remote workspaces normally.

## Automated suites

Never test against the primary DSH profile or a production remote `~/.dsh`. The isolated environment
builds and installs into a fresh temporary `DSH_HOME` and prints its URL:

```sh
node scripts/test/test-sandbox.mjs
```

It stays in the foreground until `Ctrl-C`: it owns the `dsh web` child it started, so an abandoned run
would keep the profile's ports and state files alive, which is the "two `dsh web` processes writing one
`agent.json`" condition [operations.md](operations.md#12-cleaning-up-leftover-processes) warns about.

Before it gets that far it does the work a run needs: `pnpm install` and `pnpm -r build`, pack the plugin
through `release-plugin.mjs --out <scratch>`, stage the tarball under the temporary DSH home, install it
into the profile, and pre-write the test-visibility manifest so the run's own workspaces never reach the
sidebar. `TEST_DSH_HOME` picks the home, `PROFILE` the profile and `PORT` the host port.

The fake-host Playwright suite that used to live in `test/playwright` is gone: it could only prove that
the plugin was satisfied by a stand-in — the same blind spot `scripts/e2e-review/` was written to close,
and that harness found two defects the fakes had passed. Its coverage moved to
[acceptance.md](acceptance.md), whose `ui` driver boots the same isolated host against a **real** SSH
destination and whose migrated table names, per behaviour, the scenario that now owns it. What is still
uncovered is stated there rather than here, because the table is the thing that changes.

### Test layout

`packages/local-plugin/test/` is split by execution world, and the directory is what `pnpm typecheck`
reads:

| Directory | Project | What belongs there |
|---|---|---|
| `test/node/` | `tsconfig.test.json` (base libraries) | tests whose import closure stays on this machine's side |
| `test/client/` | `tsconfig.test.dom.json` (the *client* config) | tests whose closure reaches `src/client`'s DOM layer |
| `test/support/` | included by the Node project | fixtures and harnesses; never a test case |
| `test/types/` | via `paths` | an ambient declaration a dependency's deep import needs |

A new test belongs where its imports put it. If the Node project reports a DOM name, the file is in
the wrong directory; giving the Node project `lib: DOM` would silence that check for every host-side
file. `test/client/` is a typecheck split, not a runtime one: those tests still execute under Node, so
a test there must not touch `document` when it runs.

`scripts/check/check-test-projects.mjs` fails `pnpm typecheck` when a `*.test.ts` lands outside
`test/node/` and `test/client/`, when no `*.test.ts` exists at all, and when a project's `include` stops
naming its world. That last one is the failure mode that let three files go untyped while both projects
stayed green.

The suite runs under `node --import tsx --test "test/**/*.test.ts"`. `tsx` is load-bearing:
`test/node/mirror-question-anchor.test.ts` imports `@deepseek-ai/dsh-user-questions/src/projection.ts`,
and Node's own type stripping refuses files under `node_modules`
(`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). `test/types/dsh-user-questions-projection.d.ts` lets
`tsc` read that import without pulling the dependency's source into the program; delete it, the `paths`
entry and the `tsx` dependency together once DSH ships a built `./projection`.

### What this machine cannot prove

A Windows development machine runs the suite with fourteen cases skipped — six in `installer`, seven
in `remote-agent` and one in `local-plugin`. That is a coverage gap of the host, not a failure: the
`verify` job runs the same files on ubuntu ([What CI runs](#what-ci-runs)), so everything below is
proven there and on any POSIX host, and a green local `pnpm test` says nothing about it.

| Group | Case | Skip reason |
|---|---|---|
| `installer` | `continues past a missing nvm installation` | `requires a POSIX shell` |
| `installer` | `asks npm for the prefix and derives the command path` | `requires a POSIX shell` |
| `installer` | `strips a CR that npm can leave in its output` | `requires a POSIX shell` |
| `installer` | `fails instead of installing into an empty prefix` | `requires a POSIX shell` |
| `installer` | `honours an explicit prefix without asking npm` | `requires a POSIX shell` |
| `installer` | `expands a tilde prefix against the remote HOME` | `requires a POSIX shell` |
| `remote-agent` | `reports a denied directory as unreadable, not missing` | `needs POSIX mode bits` |
| `remote-agent` | `classifies a non-regular file as other` | `needs a POSIX socket path` |
| `remote-agent` | `allocates a PTY, sends input, and streams output` | `requires a POSIX pty` |
| `remote-agent` | `waits for the child when a terminal is closed` | `requires a POSIX pty` |
| `remote-agent` | `serves terminal create, attach, input, list, and close` | `requires a POSIX pty` |
| `remote-agent` | `does not follow a symlink out of the workspace` | `this host cannot create symlinks without elevation` |
| `remote-agent` | `runs a login shell through the native binding` | `requires a POSIX pty` |
| `local-plugin` | `writes the file owner-read-write only` | `POSIX mode bits are not modelled on Windows` |

The installer rows run the bootstrap's shell text through a real `sh`; the remote-agent rows need a
POSIX pty, the mode bits a Windows filesystem does not enforce, a unix socket path, or the right to
create a symlink. The `local-plugin` row asserts the `0600` mode of the sidecar file the replay
window keeps, which only a filesystem that records mode bits can answer.

`pnpm test` prints each of these as a `﹣` line with the reason after a `#`, so fourteen such lines
are the expected shape of a run here — the count is the check, not their absence.

### Cases whose input is shaped by the host

The count above measures one gap: a case a platform cannot run at all. It says nothing about a case that
runs on both platforms with an input the host supplies — and that is the gap the 1.4.0 release walked
through. `mirror-subagent-start.test.ts` asserted the directory translation against `test.record.anchor`,
which is `C:\…` on a Windows machine and `/tmp/…` on CI, so the local run proved the drive-letter shape
and the ubuntu run proved the POSIX one. Both were green; the rule was broken for POSIX clients only,
and only the CI host could see it.

The rule that follows: a decision whose answer depends on the platform's spelling takes the platform as
a **parameter** instead of reading `process.platform`. `mirror-path-decisions.test.ts` proves the POSIX
anchor shape from Windows that way, and `remote-path.test.ts` / `remote-agent-adapters.test.ts` already
did it for the two path modules.

| Input source | Where | What a green run proves |
|---|---|---|
| `mkdtemp(join(tmpdir(), …))` | `test/support/mirror-fixture.ts`, and the suites built on it | the host's spelling only |
| `test.record.anchor` | `mirror-subagent-start.test.ts`, the routing cases | the host's spelling only |
| a `process.platform` branch | `mirror-routing.test.ts` (`/data/home/u/…` references) | one arm per platform; the other arm never runs |
| an injected `platform` argument | `mirror-path-decisions.test.ts`, `remote-path.test.ts` | every arm on every host |

A new case should take the last row for the decision it covers, and use a real directory for the
integration around it.

### What CI runs

Two jobs. `verify` runs on ubuntu against the current target in the workflow's `DSH_TARGET`:

1. `pnpm install --frozen-lockfile` — the committed lockfile must install cleanly. This is what a fresh
   clone gets.
2. `node scripts/dev/pin-dsh-overrides.mjs "$DSH_TARGET"` — re-pin every installed DSH package and
   peer. The script discovers packages through `pnpm list`, so it needs step 1's tree first.
3. `pnpm install --no-frozen-lockfile` — resolve the re-pinned tree; deliberately outside the lockfile.
4. Assert the resolved `@deepseek-ai/dsh-session` version equals `DSH_TARGET`, so an override that
   silently failed does not pass the job against the wrong tree.
5. `pnpm -r build`, then the **root** `pnpm typecheck` and `pnpm test`. The root forms are not
   `pnpm -r`: `-r` skips the root package, which is where `scripts/`'s `checkJs` pass and the
   `scripts/**/*.test.mjs` live (`pretypecheck` also runs the workspace-lib, test-project, docs-link
   and path-decision checks). Then the secret scan and the installable bundle.
6. Upload both tarballs as the `dsh-waypoint-<DSH_TARGET>` artifact, kept for 30 days.

`verify-macos` covers the third platform, which neither the maintainer's Windows machine nor the ubuntu
job can speak for: `pnpm install --frozen-lockfile`, `pnpm -r build`, then
`pnpm -F dsh-waypoint test` and `pnpm -F dsh-waypoint-agent test`. It re-pins nothing, uploads nothing
and runs no secret scan — it exists so a macOS-only break (a `/var` symlink, a pty prebuild) has a run
that can see it.

The jobs install into no DSH profile and call no model provider. Bumping a DSH release means changing
`DSH_TARGET` and moving the committed baseline (see
[adapting-to-dsh-releases.md](adapting-to-dsh-releases.md)).

Every package's `test` script runs with `--import ../../scripts/test/keep-alive.mjs`, `--test-force-exit`
and `--test-timeout=30000`, and the three exist together:

- the preload holds the event loop open, so a timer the product deliberately `unref`s fires in a test
  the way it does in the running agent. Without it such a test drains the loop and `node --test`
  cancels its **whole file** with "Promise resolution is still pending but the event loop has already
  resolved", which is what a red CI run against a green local one looked like;
- `--test-force-exit` is what makes holding the loop safe: the child still exits when its tests finish;
- `--test-timeout` keeps the opposite mistake honest — a promise that *never* settles fails by test
  name instead of passing for the same reason a legitimate one now does.

CI and the `Release` workflow pin Node 22.19.0, so reproducing a failure under that version takes the
same flags the scripts carry, from the package directory:

```sh
cd packages/local-plugin
npx node@22.19.0 --import tsx --import ../../scripts/test/keep-alive.mjs \
  --test-force-exit --test-timeout=30000 --test test/node/<file>.test.ts
```

## Running against a real host

Three properties of this setup defeat a naive end-to-end attempt, and all three produce failures that
look like defects in this plugin. Check them before reading any result as a code bug.

### A hand-installed remote profile breaks every resume

The agent must be installed by `provisionRemoteAgent`, which uses **pnpm**. Installing into
`~/.dsh/profiles/web` with `npm install` is not equivalent: npm materialises each `peerDependencies`
entry as a real package, and `dsh-system-prompt` then registers `deployment:persona-prefix` a second
time alongside the copy DSH core loaded.

Nothing appears broken — the profile boots, the agent answers `health`, and text prompts behave. What
fails is **every Session resume**:

```
resume failed: persona (@deepseek-ai/dsh-persona):
prompt section "deployment:persona-prefix" is already registered
```

A mirrored prompt begins on a cold Session, and a forwarded attachment is admitted only after that
resume succeeds, so the symptom reads as "attachments to a mirrored Session are refused" — pointing
at `#admitForwardedFile` rather than at the host. `POST /sessions` and any text prompt to a cold
Session fail the same way, which is the clue that it is not attachment-specific.

Confirm the profile is clean before an end-to-end run:

```sh
ls ~/.dsh/profiles/web/node_modules/@deepseek-ai/   # a pnpm profile has this absent or empty
ls ~/.dsh/profiles/web/package-lock.json            # an npm profile leaves this behind
```

If either exists, remove `node_modules` and `package-lock.json` and run `pnpm install`, or delete the
agent state file and let the Host re-provision. The plugin's `ensureInstalled` probes for this on every
connect and logs a warning naming the host, so a profile damaged this way announces itself on the next
connection rather than during a later investigation.

### The desktop app overwrites a remote agent you are testing

The desktop's `dsh-waypoint` plugin pushes **its own** bundled agent to every host it connects to, on
connection, unconditionally. The bundle it pushes is whatever tarball that profile has installed — not
what you just put on the remote. The sequence

1. build a new `dsh-waypoint-agent` tarball,
2. install it on the remote profile,
3. restart the remote DSH,
4. call the new route — it works,

silently reverts between step 3 and step 4 as soon as the desktop connects: the agent `lib/index.js`
grows back to the previously shipped size, and the new route answers `route/not-found` again.

Two fingerprints identify it:

- **The tarball staged at `$DSH_HOME/waypoint-agent/agent-package.tgz` stops carrying your version.**
  Both the CLI and the host card upload to that one fixed path — the remote profile's
  `pnpm-lock.yaml` keeps a `file:` spec for it — so there is no growing pile of names to count. Its
  mtime moves on every provision, and
  `tar -xzOf "$DSH_HOME/waypoint-agent/agent-package.tgz" package/package.json` prints the version of
  the build staged there: a version other than yours means the desktop has already overwritten it.
- **`agent.json`'s `agentVersion` returns to the old value** while `dshVersion` stays correct, and the
  file size of `node_modules/dsh-waypoint-agent/lib/index.js` is the old build's.

A connected host's profile depends on the packed asset at a fixed path
(`$DSH_HOME/waypoint-agent/agent-package.tgz`), and the plugin re-provisions that file and reinstalls
the profile whenever it reconnects. The push is a plain tarball install, so nothing on the remote
records "this was a test build". The one place a `/tmp` upload path can still turn up is a profile
provisioned by an older build, which recorded it in `pnpm-lock.yaml`; that is a stale record rather
than a sign of this overwrite, and
[development.md](development.md#installing-a-local-build-into-a-profile) has the one-time cleanup.

### The profile that matters is `desktop`

Install the **local** build into the profile the desktop app loads, so the desktop pushes the agent you
meant to test. That is the only arrangement where the pushed and tested agents agree.

```powershell
node scripts/dev/install-local.mjs                 # desktop profile
node scripts/dev/install-local.mjs --profile web   # any other profile
```

The script is the only supported way in, and the reason is narrow enough to be worth stating: `dsh
plugin --profile desktop add` is refused at argument-parse time by `rejectElectronProfile` in the
launcher, before any install begins. The flag that permits it, `manageDesktopProfile`, is an
in-process parameter of the exported `runCli`, not a CLI option or an environment variable. The script
imports that function and passes the flag, so the install runs the Host's own `runProfilePnpm` —
including the `reconcile` pass that appends the package to `dsh.profile.bundles`.

**Do not reach the same result by editing `~/.dsh/profiles/desktop/package.json` and running `pnpm
install`.** It appears equivalent and is not: a hand-edited manifest skips that `reconcile` pass, so
the package is installed but never registered as a bundle. Close the app first either way — a running
Host holds loaded plugin files open, and pnpm swaps packages by renaming directories, which surfaces
as an `EPERM` (on Windows, `os error 145`) on some unrelated dependency.

`desktop` is the profile the maintainer's app loads; the same home also holds `web` and `headless`, and
a package installed into those is invisible to the running app. The symptom of getting this wrong is
identical to the overwrite above — the plugin reports the new version while the remote keeps running an
old one — because a different profile owns the provisioning. Comparing
`~/.dsh/profiles/<name>/package.json` across them settles it in one step.

`dsh plugin add` refuses a plugin whose `engines.dsh` / `dsh.compatibility.dsh` range excludes the
CLI's own version, and tells you the exact `allow-version … --accept-risk` command. **Read that range
before granting it.** A development build against an out-of-range CLI is a real crash and data-loss
risk, not a formality — the exemption is per plugin *and* per DSH version, so it does not carry over to
the next build.

### Verify the version before reading a result

Read `agentVersion` and `pid` from `<remoteDshHome>/waypoint-agent/agent.json` and compare against what
you installed. A changed pid means something restarted the agent, which is a finding rather than a
detail. Any test result taken without this check risks describing a build that is not running.

### Isolated variant

For a scripted run that must not touch a profile at all, build an isolated home instead:

```sh
export DSH_HOME="$(mktemp -d)"
dsh plugin --profile web add "$TARBALL"
```

and write the profile patch before connecting anything:

```yaml
- id: ui-sidebar-browser
  disabled: false
- id: dsh-waypoint
  config:
    autoProvision: false
    reconnect: false
```

`autoProvision: false` is what keeps a scripted run from reinstalling the remote agent or rewriting the
remote model environment.

### Credentials come through the tunnel

A host in `proxy` mode resolves its model credentials from a proxy the *local* plugin exposes and
forwards over SSH (`http://127.0.0.1:47821` on the remote side). Starting the remote `dsh web` by hand
with `nohup` bypasses that forward, so the process gets no usable credential and every model call fails
with `no credential for provider route … DEEPSEEK_API_KEY, which is not set`.

Two checks separate this from a code bug: `curl -m 5 http://127.0.0.1:47821/` on the remote should
answer `401` (a listener that challenges) rather than `000` (connection refused, meaning no tunnel), and
the process environment should carry the host's `proxyToken`. The fix is to let the plugin connect the
host, not to inject the key by hand — a hand-started process is a different topology from the one users
run.

## Port forwarding

The forwarding path has five layers of coverage, cheapest first.

1. **`packages/local-plugin/test/node/loopback-url.test.ts`** — which addresses count. Every accept/refuse
   row is pinned, including the two that look like bugs: a scheme-less `localhost:5173` (WHATWG parses
   it as scheme `localhost:` with an empty host, so the pattern runs before the parser), and a
   non-loopback host (forwarding it would promise a hop ssh cannot make).
2. **`packages/local-plugin/test/client/link-forwarding.test.ts`** — the click. A cached mirror target hijacks
   the click, publishes, and opens the rewritten address. A **cold** cache is not a dropped click: the
   handler holds the event, asks the Host, and either forwards or replays the navigation it suppressed.
   A local Session, a non-loopback link, a link back into the DSH page, and a failed mirror lookup all
   end in the native navigation; a refused bind suppresses navigation but opens nothing. A Session
   promoted from local to mirrored starts forwarding once the poll refreshes its target.
3. **`packages/local-plugin/test-e2e/session-routing.e2e.ts`** — which Sessions are allowed to forward
   at all. The answer comes from `host/session/mirror`, so the three branches (local, mirrored, pending
   blank) are pinned against the real mirror service.
4. **`packages/local-plugin/test/node/forward-args.test.ts`** and **`forward-transport.test.ts`** — the
   `ssh -L` argv (both ends `127.0.0.1`, no caller can inject a remote host) and real bytes (HTTP plus
   a WebSocket upgrade through a stand-in forward, and a released local port on stop).
5. **`packages/local-plugin/test-e2e/remote-forward.e2e.ts`** — the only layer that exercises `ssh -L`
   against a real host, and the only one that can prove the multi-port property.

### Which Sessions forward (layer 3)

```sh
node --import tsx --test packages/local-plugin/test-e2e/session-routing.e2e.ts
```

It runs the **real** `RemoteMirrorService` over a real Cordis `Context` — only the local session and
workspace stores are stubbed — and asks the **real** `host/session/mirror` endpoint the click handler
calls. Five checks:

- a **local** Session answers `null`, so nothing is published: its `localhost:5173` is already this
  machine;
- a **mirrored** Session answers with the host id, so the caller never guesses which machine to reach;
- a **pending blank** — created against a remote workspace, first prompt not yet sent — also answers
  with its host. Its shell and files are already remote, so a dev server it starts is remote too, and
  its links must forward before any prompt materializes the remote Session;
- a real mirror record wins over a blank's empty placeholder, so the caller carries the real remote id;
- the endpoint maps a local Session to `null` and a mirrored one to its host, which is the value the
  click consumes.

Two mechanical notes for anyone extending this file: the fixture must call `mirrors.sync()` before
`startBlankSession`, because that call reads the workspace mapping `sync()` writes and otherwise
reports "mirrored workspace is not available"; and every fixture must be disposed, because a mirrored
Session owns a poll timer that keeps the runner alive.

The one thing no layer covers is the browser-side click itself, because that needs a mirrored Session in
a live GUI. `test/client/link-forwarding.test.ts` covers the handler; to confirm it end to end, click a
`http://localhost:<port>/` link in a mirrored Session and check that the page loads in the Browser tab
on that **first** click, and that the host's expanded row in Settings shows the mapping.

### Real-host forward check (layer 5)

Scripted, so it needs no profile:

```sh
node --import tsx packages/local-plugin/test-e2e/remote-forward.e2e.ts <ssh-target>
```

It builds its own isolated `stateDir` under the OS temp directory with `autoProvision: false`, so it
cannot touch a production `waypoint` state or reinstall the remote agent, and it removes the host and
the fixture when it finishes. It runs a single-socket Python dev server (HTTP plus a WebSocket handshake
on the same port, because binding two servers to one port is impossible and the whole point is that a
forward carries raw TCP) on two remote loopback ports, and asserts:

- the page arrives from this machine, with a deep path intact;
- the upgrade yields a `101` **and** its frame;
- exactly one `ssh` child per port, counted from the local process table rather than from the service's
  own map;
- **publishing a second port leaves the first page serving** — the property that motivated one child per
  port, and the one the old single-child design failed;
- republishing is idempotent: same row, no second child, open page intact;
- a busy preferred local port relocates and still serves;
- `hosts.json` gains no `forwards` key;
- `disconnect` releases every local port and clears the rows.

Passing on two real Linux x64 SSH hosts: 26 checks each.

For a manual run of the same route through a profile, copy `hosts.json` into the profile under test,
start a dev server on the remote loopback, then drive the route the click uses:

```sh
# 1. publish it through the authenticated route the click uses
curl -s "http://127.0.0.1:<port>/api/dsh-waypoint" -H 'content-type: application/json' \
  -b "$COOKIE" -d '{"endpoint":"host/ports/publish","payload":{"hostId":"<id>","remotePort":27123}}'
# 2. the page arrives here
curl -s http://127.0.0.1:27123/
```

The WebSocket half is not something `curl` can check: it needs a client that completes the upgrade and
reads a frame. `remote-forward.e2e.ts` (above) and the acceptance scenario `forward-publish` both do it;
scripting it by hand is not worth a third copy.

## Mirror regressions

After `pnpm -r build`, run the focused checks from the repository root:

```sh
pnpm --filter dsh-waypoint exec node --import tsx --test test/node/mirror-lifecycle.test.ts test/node/mirror-commands.test.ts test/node/mirror-seed-window.test.ts test/node/mirror-path-attribution.test.ts test/node/remote-catalog.test.ts test/node/client-workspace-loading.test.ts
```

The mirror fixture uses real Cordis contexts and scope disposal with in-memory remote services. It
covers model selection and forwarding, explicit choices matching deployment defaults, recorded-model
precedence, asynchronous shutdown, subagent pruning (in `mirror-lifecycle.test.ts`), the seed window's
three branches, and native resume attempted before persisted mirror mappings finish loading. Ordinary
local Agents and the remote façade remain admissible.

The client tests render the built Settings component with React's test renderer. They keep a workspace
request pending while host polling rerenders the component, then exercise completion, failure,
reopening the host, and creating a workspace while an older listing is pending. A request limit makes a
reintroduced render loop fail instead of hanging the suite.

### Local workspace removal

`workspace-removal.test.ts` covers persistent removal, restart/reconnect discovery, explicit re-add,
in-flight snapshots/polls/stream frames, unregistered session directories, subagent placement, host
isolation, and rejection before remote session creation. It asserts that local removal never cancels
remote work or deletes cached Sessions. It also covers approvals arriving during or after removal,
legacy test-hidden mappings, and explicit re-add with a new remote id at the same path.

`workspace-removal-native.test.ts` runs the published DSH workspace registry and storage domain over an
isolated in-memory backend. It exercises durable deletion, rollback of a failed delete, and a plugin
starting during a pending delete. No primary local or remote profile is used.

### The question bridge

Two seams answer a human — `approval/request` and `user-questions/request` — and both are bridged. Three
facts are worth knowing before changing either.

**`mirror-question-anchor.test.ts` asserts against DSH's own `foldUserQuestions`**, not a copy of it. A
mirrored Session seeds from a truncated tail, so the remote `request/header` that declares the timed
`ask_user_question` schema is usually absent; without it the projection ignores every `tool/call` and no
`continued` row can ever appear. The mirror therefore writes its own anchor, listing only
`ask_user_question` — a local header normally describes the tools *this* Session's model can call, and
no local model runs the remote's. The test feeds the seeded log to the real fold and expects
`state: 'continued'`, because that fold is what the anchor exists to satisfy.

**A timed question cannot show a countdown locally.** The remaining time lives in `TimedQuestionWait`
on the host that asked, reachable only through `attachWait`, which is bound to *that* process's
`userQuestions` service. A bridge sending `wait.timed` would have the local card attach to a wait stream
that has never heard of the remote call. Only the call id travels.

**An expired question stays answerable.** `askTimed` returns `{ pending: true }` and the turn moves on
while the projection keeps the call as `continued`, so the agent parks the record and delivers a late
answer through `userQuestions.answer()`, which steers a `user-question-reply` message into the
conversation. `packages/remote-agent/test/user-questions.test.ts` pins the batch-completeness rule and
the projection; the expired path itself is exercised through that same fold, since reproducing it live
needs a remote configured with `mode: timed`.

## Review and changes surfaces

`scripts/e2e-review/` answers a question the unit suite cannot: is the **real** consumer satisfied? The
adapter tests drive the adapters with fakes, so they prove a shape, never that the Forge panel's own
code is happy.

The harness imports the Forge package's `inspectCheckout`, `listBranches`, `hasBranch`, `localDiff`,
`localText`, `localChanges` and `baseBranches` from the sources shipped inside the DSH runtime on the
test host, and drives them through this plugin's real adapters against a real checkout with real pending
changes. Every service call the adapters do not claim throws, so an unrouted call fails loudly instead
of quietly producing an empty panel.

It exists because it found two defects the unit suite passed straight through:

- a repository **without** `.gitattributes` failed every diff. The panel reads that optional file
  inside `try/catch` and tolerates only `FsError` + `FS_NOT_FOUND`, while the adapter rethrew the
  protocol code `workspace-file/not-found`. Every existing test read files that exist, so the whole
  class of "absent optional file" was untested.
- `readBytes` stats the path before paging, and *that* stat was the call site which surfaced it — the
  first fix wrapped the other one.

Both are why a green unit suite is not evidence that the surface works.

```sh
node scripts/e2e-review/bundle-adapters.mjs          # writes adapters/ (git-ignored)
```

Copy `scripts/e2e-review/run.mjs` and `adapters/` to the test host, together with a copy of the Forge
sources taken **out** of `node_modules` (Node refuses to strip types for a file under it):

```sh
FORGE=<dsh>/node_modules/@deepseek-ai/dsh-experimental-client-ui-forge/src
cp "$FORGE"/*.ts ~/harness/forge-src/
```

The checkout under test needs what a normal clone provides, so every assertion has something to see:
`main` pushed to `origin` with `refs/remotes/origin/HEAD` set (`git remote set-head origin main` —
without it there is no fork point and no local-changes card), a `feature` branch that changes a tracked
file, one staged change, one unstaged change, one untracked file, and ideally a non-ASCII filename,
which is what a dropped `core.quotePath` would mangle.

Then, on the host:

```sh
WP_FORGE_SRC=~/harness/forge-src WP_REMOTE_ROOT=~/checkout WP_ANCHOR=~/anchor \
WP_AGENT_PORT=<from agent.json> WP_AGENT_TOKEN=<from agent.json> \
node --experimental-strip-types ~/harness/run.mjs
```

It prints one `PASS`/`FAIL` line per surface and exits non-zero on any failure.

This is not part of `pnpm test`: it needs a reachable host and a DSH runtime. Run
it after changing anything in `remote/fs.ts`, `remote/subprocess.ts`,
`remote/sandbox.ts` or the agent's `/git` route.

## The end-to-end scripts

`packages/local-plugin/test-e2e/` holds the runs that need more than a fixture. Each is a standalone
script, not part of `pnpm test`, and each is covered by `pnpm typecheck` through
`tsconfig.test-e2e.json`:

| Script | What only it can prove |
|---|---|
| `session-routing.e2e.ts` | which Sessions may forward a port, against the real mirror service |
| `remote-forward.e2e.ts` | one `ssh -L` per published port against a real host |
| `working-directory.e2e.ts` | a remote `/cd` reaching the owning host and the projection, with no local commit |
| `compaction-card.e2e.ts` | the client's own join of command row, summary and checkpoint |
| `command-attachments.e2e.ts` | bytes crossing a real loopback hop through the shipped command runtime |
| `session-fork.e2e.ts` | a fork cut by the host's own DSH at the boundary that was asked for, and DSH's refusal code surviving the wire |
| `cold-command.e2e.ts` | a write reaching a Session whose Agent a restart unloaded: `/commands/execute` and `/sessions/:id/sandbox` on a genuinely cold Session |
| `local-terminal-invocation.e2e.mjs` | the terminal a local Session gets, which is the branch no mirror touches |

### A cold Session, and why a write has to reach it

`packages/local-plugin/test-e2e/cold-command.e2e.ts` covers the state no fixture can produce: a Session
whose log is on the host while its Agent is not in memory. It provisions a throwaway `/tmp` DSH home,
creates a Session, **restarts that instance** (never the installer-owned production unit — the script
writes the bootstrap's own `nohup` start line instead of calling `RemoteHostsService.restart`), and then
drives the two routes a mirror's permission chip uses: `POST /commands/execute` with
`/permission workspace-write`, and `POST /sessions/:id/sandbox`. Both must answer success and leave the
knob event in the remote log; both used to answer `session/not-live`, which the chip's client swallows —
so the mirror looked like a switch that silently did nothing while the remote kept its old preset.
Run it with `node --import tsx packages/local-plugin/test-e2e/cold-command.e2e.ts <ssh-target>`.

### Session fork across the boundary, end to end

`packages/local-plugin/test-e2e/session-fork.e2e.ts` is the plumbing half of the fork
coverage; the `session-fork` [acceptance scenario](acceptance.md#scenarios-that-exist)
is the UI half. It provisions this build's agent into a throwaway `/tmp` DSH home on a
real host and then drives the exact call a mirror makes — `RemoteHostsService.forkSession`
→ `RemoteAgentClient` → `POST /sessions/:id/fork` → the host's own
`sessionController.fork` — asserting four things no fixture can:

- the agent advertises `session.fork` (it is conditional on the host's controller having
  the method),
- the default boundary cuts a child whose log carries the inherited turn **and** DSH's
  `session/end-seed` marker,
- an explicit `atSeq` is honoured: `buildForkSeed` appends `session/end-seed` at
  `boundary + 1`, which pins the cut to the requested seq rather than to "some fork",
- a boundary that names no event is refused as `session/fork-unavailable`, both through
  `RemoteHostsService` (where the wrapped `details.remoteCode` is what the mirror reads)
  and on the raw wire.

A fork needs a *completed turn*, and no fixture can produce one, so the run prompts the
host once and is gated on that cost. It needs `DEEPSEEK_API_KEY` in the invoking process
(the key is written into the throwaway remote home's environment, which the run deletes):

```sh
SESSION_FORK_E2E_MODEL=1 pnpm test:e2e:fork -- <ssh-target>
```

### Command lifecycle and catalog checks

`mirror-commands.test.ts` covers the one thing a command lifecycle needs beyond replay: `command/done`'s `sourceEventSeq` arrives in the remote numbering, and the chat command node adopts it as the event it follows, so the mirror rewrites it into its own log and drops it when the target is unknown. Its first case opens the remote log with an event the mirror does not reproduce, which makes the two numberings genuinely differ — with an identity mapping the unremapped bug would pass.

`remote-catalog.test.ts` drives the local adapter over fakes, because the decision under test is which implementation answers: forward to the host that owns the Session, or delegate. It covers a live mirror, a draft (which must not materialize a Session), an agent without the capability, the config toggle, the `/export`/`/feedback` refusal (including the draft exception and that it precedes the capability gate), and the attachment paths (image verbatim, file read from the local store, unresolvable receipt, missing capability).

### Command attachments across the boundary, end to end

`packages/local-plugin/test-e2e/command-attachments.e2e.ts` is the acceptance run for a command that
carries attachments. Every unit test in this repository stubs one side of the boundary, which is
exactly where the interesting failures hide, so this script composes the real thing on both sides and
lets the bytes cross a real loopback HTTP hop: the shipped `CommandRuntime`, the shipped
`FileUploads` staging table and `LocalAttachmentStore`, the real `installRemoteCatalog` adapter, the
real `RemoteAgentClient` and the real `POST /commands/execute` handler.

Those three packages are runtime peers rather than dev dependencies, so the suite cannot import them
from this workspace. It takes the path of a materialised DSH `node_modules`:

```sh
pnpm test:e2e:attachments
```

That runs `scripts/test/extract-dsh-modules.mjs` first and then the acceptance script. The extractor
exists because of two platform facts worth keeping in the script rather than in a habit:

- On Windows the DSH packages live inside the desktop app's `app.asar`, which `existsSync` and Node's
  own resolver treat as absent. The extractor re-executes itself under the app binary with
  `ELECTRON_RUN_AS_NODE=1`, which reads asar transparently, and copies the closure out to
  `test-results/e2e/node_modules` (git-ignored).
- The closure must follow `dependencies`, `peerDependencies` **and** `optionalDependencies`.
  `dsh-error` is a *peer* of `dsh-attachment`; following only `dependencies` produces a tree that
  resolves until the first service constructs. Platform-only packages (`@img/sharp-*`,
  `node-addon-require-builtin-*`) are legitimately absent off their platform and are skipped.

`DSH_MODULES_ROOT` points the extractor at a plain `node_modules` when the release is not packed, and
`DSH_APP_ROOT` relocates the desktop install. The file is covered by `pnpm typecheck` through
`packages/local-plugin/tsconfig.test-e2e.json`.

It proves ten properties, of which three cannot be reached any other way: a file staged on the local
host arrives as an admitted `FileBlock` whose `attachment.name` and `bytes` are correct, an image
arrives as a normalized remote image, and the receipt cited on the remote was minted by the remote
(the sender's never crosses). It also pins the refusal paths — a command that declares no
attachments, an unresolvable receipt, a body over the 12 MiB cap — and that a refused submission logs
no lifecycle at all.

The display name in that first property is the one defect this run found and the unit tests had
missed: a browser's file part carries only a receipt, so the name has to be read off the reference the
receipt names. `remote-catalog.test.ts` now submits the same shape the browser does, with no `name`.


## Compaction in a mirrored Session

`compaction-replay.test.ts` covers the two defects that made a mirrored `/compact` show a command row
with no card. Both are invisible to a test that only asserts the command ran, and one of them was
invisible even to a test that mounted a mirror against a fresh snapshot: the seed path numbers a
replacement from a freshly built map, so the translation bug only appears on the streaming path. The
suite therefore drives both:

- the seed path (fixture mounted over a log that already contains the transaction), and
- the streaming path (`mounted()` then `poll()`), which is what a live `/compact` takes.

It pins that the checkpoint and the summary land, that the remote lock does not, that the range is in
local numbering, that injected context is still dropped, and that `rawOutput` is reduced to its
`reasoning` blocks. That last one is a pairing rule, not a single field: `compaction/summary` is a
discriminated union in DSH, so dropping the output while leaving `llmStreamCall: true` behind would
describe a stream call with no output — the shape the format validator rejects. The suite asserts both
halves, in both directions (reasoning present ⇒ both stay; nothing left ⇒ both go).

`packages/local-plugin/test-e2e/compaction-card.e2e.ts` checks the join the client actually performs —
the `command/run` node, the summary its settlement cites through `sourceEventSeq`, and the checkpoint
that correlates to it — over the real projection order rather than by calling the helpers directly:

```sh
node --import tsx --test packages/local-plugin/test-e2e/compaction-card.e2e.ts
```

`test/support/mirror-fixture.ts` had to learn about surface placement for this: its `append` forwarded only
`(type, data)` and its seed mapping dropped `surfaceOp`, so every assertion about a replacement range
would have read an appended event and passed vacuously. Both now carry `surfaceOp` and
`sourceEventSeqs`, which is the shape the real `Session.append` accepts.

