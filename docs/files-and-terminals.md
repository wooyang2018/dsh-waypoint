# Files and terminals

## 1. Files

File operations are intercepted at two layers, because the call sites on the browser side and the host
side differ:

1. **Host side**: `installRemoteWorkspaceFiles` wraps `read/readBytes/stat/list/changes` on the
   `workspaceFiles` service and uses `mirrors.remoteFileContext(workspaceRoot)` to decide whether that
   cwd belongs to a mirrored workspace. If it does, the call is redirected to the `RemoteAgentClient`
   `file.*` methods and the returned `absolutePath` is mapped back to the local anchor
   (`installRemoteWorkspaceFiles` in `src/remote/files.ts`).
2. **There is deliberately no browser-side proxy.** An earlier version replaced
   `ctx.remote.workspaceFiles` from the browser with a proxy over the `host/files/*` routes, and it was
   wrong twice. The Host's Typert Gateway resolves a Remote method per call
   (`Reflect.get(receiver, method)` in `prepareInvocation`), so the host-side adapter above already
   answers every browser call — a client proxy cannot observe that resolution. And the proxy handed
   `readBytes` callers a base64 string where the contract promises a `Uint8Array`. The `host/files/*`
   routes remain, but they serve this plugin's own `/api/dsh-waypoint` surface (the Settings directory
   browser and preview, `host-api/handler.ts`), not a `workspaceFiles` shim. There is no
   `client/remote-files.ts` in the tree.
3. **Path translation**: `resolveRemoteFileTarget` handles two namespaces — a remote absolute path wins
   (so transcript links and tool cards keep working), then relative or absolute paths inside the anchor,
   and finally a remote absolute path outside the anchor is still allowed through to the agent
   (`resolveRemoteFileTarget` in `src/remote/remote-path.ts`). This rule is what lets a Windows client
   browse a Linux workspace. A path that is absolute only in the **local** syntax — `C:\…`,
   `\\server\share\…` — answers `undefined` instead, and the adapter's existing "not mirrored" branch
   serves it from the stock service. No POSIX remote root can contain such a path and forwarding it would
   name a file the remote does not have, so reading it from this machine's disk is the only answer that
   can succeed. The refusal that remains is narrower than the message once suggested: it covers a
   *relative* path that escapes the anchor, which is a request-shapedness rule rather than a statement
   about the mirror.

   The local-only case is not hypothetical, and [§4](session-mirror.md#4-downward-prompts-model-cancel)'s "Why a picked file is not always an attachment" is
   what produces it: the Desktop composer turns a picked non-image file into an `@<path>` reference, so a
   mirrored Session's transcript holds this machine's absolute paths by design. Those are read from this
   machine's disk, because no POSIX remote root can hold a `C:\…` path.

**The working directory is the same question, asked of a different service.** `dsh-working-directory`
commits a Session's effective directory with `working-directory/change`, and the mirror replays that like
any other event, so a mirrored Session's projection becomes the *remote* absolute path. Its `ensure()`
then validated that value through `ctx.fs` — this machine's disk — and `ensure()` sits on the path of
every tool that resolves a cwd, of the `@` mention menu and of the `/` skill list, which is why those
failed together. `installRemoteWorkingDirectory` (`src/remote/working-directory.ts`) answers it with one
`file.stat` on the owning host and writes nothing: the projection append the stock service performs would
be a second writer for an event the remote already owns, and its "recovery" would rewrite a healthy
remote cwd to a local default. While the projection is still the local anchor, the remote Session is
asked for its cwd once (`session.snapshot`) and kept per projection, so the warm path stays one call.
`set()` is forwarded to the owning host (`POST /sessions/:id/working-directory`): that host resolves the
requested path against its own current directory, validates it, and appends `working-directory/change`
itself — the change therefore stays a fact of the execution world, and nothing is written locally. A
draft mirror (no remote Session yet) and an agent too old to serve the route are refused with
`WORKING_DIRECTORY_REMOTE` / `WORKING_DIRECTORY_UNAVAILABLE` instead of falling back to a local commit,
and a path two hosts claim is refused instead of guessed — the rule in
[mirror-host-resolution.md](mirror-host-resolution.md) applies to every adapter. The committed directory is
returned immediately, while the local projection follows the replayed event; the per-Session snapshot
cache is dropped on success so a later `ensure` does not answer the old cwd during that window. The
replayed event also records its `(cwd, host)` pair (`#noteReplayedDirectory` in `src/mirror/service.ts`):
that path is what the panel rebinds its Git runner to, and what a restart's seeded projection answers
with, so remembering its host keeps a `/cd` into a directory two hosts serve on the Session's own host
instead of leaving Git and `fs` to re-derive it from the string. A remote `/cd` outside every mirrored
workspace is answered truthfully too, but the local file menu cannot follow it there: the `fs` adapter
names a host through its workspace roots and will not invent one (see [§3](architecture.md#3-costs-and-known-limits)).

That `file.stat` is also why the type belongs on the wire: stat-ing a directory used to be an error, so
nothing could ask a remote path whether it *was* one. `RemoteFileStat.type` is optional so an older
agent stays readable, and the adapter reads an absent value as `file` — the answer it has always given —
rather than inventing a directory out of silence.

Two decisions follow, and the second is the one a refactor loses. The refusal that a **read** owes lives
in `statRegular` (`packages/remote-agent/src/files.ts`), not in `fileStat`: `fileStat` answers a
directory, and `createReadStream` on one then yields EISDIR on Linux, which the line reader treats as an
unreadable stream — so a directory would read as **0 lines**, indistinguishable from an empty file. And
the local adapter maps that refusal to `FS_NOT_REGULAR_FILE` rather than `FS_IO_ERROR`, because a caller
that cannot tell "this is a directory" from "this failed" retries or hides the panel instead of saying
what it found.

**The `@` menu is the same cwd question, answered by a provider rather than a service.** The browser's
`@` source calls `ctx.remote.fileReferences.list`, which resolves to the Host's `sessionFileReferences`
service and from there to the composed `fileReferences` provider — `dsh-file-reference-local`, a walk of
*this* machine's tree with `node:fs`. A correct cwd is not enough here: `WorkspaceFileSearch` never goes
through `ctx.fs`, so there is no layer to intercept, and the walk would read the wrong disk even once
§1's working-directory fix is in place. `installRemoteFileReferences`
(`src/remote/file-references.ts`) replaces `list` on that service, the same instance patch every other
adapter in `src/remote/` uses, and forwards the query to the host that owns the Session; the remote runs
the provider its own Web UI runs (`POST /file-references`, see [protocol](protocol.md)). Nothing is
re-ranked, filtered or truncated locally, and the returned paths stay in the remote's spelling, which is
what makes a selected reference resolvable there.

Two rules make that safe. A failed remote read **delegates** to the stock method and logs the host,
because an empty menu would assert "this project has no files" — false, and likely acted on. And the
local `@` rewrite in `#resolveTextReferences` decides by **ownership first, spelling second**: a
reference inside the Session's own remote workspace came from the remote menu and travels as text on
every client, while only what the workspace does not claim is offered to this disk (`C:\…` and `\\…`
anywhere, `/…` off Windows). An *ungrouped* Session — whose anchor no workspace covers — falls back to
that Session's own remote root instead, because the menu it came from searched exactly that directory.
On a POSIX client the remote path and a local one are the same shape, which is why spelling alone cannot
decide it; [§4](session-mirror.md#4-downward-prompts-model-cancel) states the rule from the prompt side.

**A draft mirror's `@` menu is still local, and that is not an oversight.** The `/` menu beside it can
answer for a draft because a command registry only needs a *scope* — the remote leases the preset's
composition and creates nothing ([session-mirror.md](session-mirror.md#11-the--menu-commands-and-skills-come-from-the-remote-composition)).
A file-reference provider is not like that: it dereferences a real Agent (a working directory, a project
root) instead of a scope key, so the route is addressed by Session id and a draft has none. Rather than
invent an Agent on the remote host for a Session that does not exist, a draft keeps this machine's
menu — visible as a wrong list rather than an empty one. A *cold* Session (log present, Agent not
bound) is the middle case: it answers `candidates: []`, which is exactly what the remote Web UI shows.

## 2. The native file panel, and why one interception layer is enough

The Host ships its own right-sidebar file panel (`@deepseek-ai/dsh-client-ui-sidebar-files`, the
**Workspace files** page). It reads a Session's tree through `remote.workspaceFiles.list(sessionId,
path)`, previews through `read`/`stat`/`readBytes`, searches through `search`, and follows external
changes through `changes` — never through `node:fs`. Because a mirrored Session's cwd is the **empty
local anchor**, that panel would show an empty tree; §1's adapter is what makes it browse the remote
workspace instead. No third-party sidebar plugin takes part.

The mechanism is worth stating precisely, because a plausible reading of the code suggests the
opposite and once led this repository to ship a redundant browser-side proxy:

**The Host's Typert Gateway resolves a Remote method per call, not once at mount time.**

```ts
// prepareInvocation
const method = Reflect.get(callReceiver, implementation)
if (typeof method !== 'function') throw new TypertGatewayError('gateway/method-unavailable', …)
// invokePrepared
return await Reflect.apply(prepared.method, prepared.receiver, prepared.args)
```

`callReceiver` is the service instance, and `installRemoteWorkspaceFiles` installs its
implementations as **own properties of that instance**, shadowing the prototype for every caller in
the process. The browser's generated Remote methods, the native sidebar tree and the document preview
therefore all reach the adapter, whether or not anything is patched in the browser.

A browser-side proxy cannot observe that resolution, so it can only add a second interception point —
and it is a *wrong* one: forwarding the wire JSON hands `readBytes` callers the base64 **string** where
`WorkspaceFileBytes.data` is contractually a `Uint8Array`. The adapter decodes base64 into a `Buffer`,
and leaving the call on the generated path lets Typert's codec encode that Buffer correctly.

Three consequences the reader should know:

- **There is exactly one layer to maintain.** `read`, `readBytes`, `stat`, `list`, `search` and
  `changes` are all replaced there; a new capability is one more assignment, not a second plumbing
  path through the browser.
- **A renamed Host method is a silent failure, so it is checked and reported.** `remote/patch-contract.ts`
  compares the live service against `REQUIRED_WORKSPACE_FILE_METHODS` at install time; a missing name
  logs the exact method and sets `fileRouting: 'bypassed'` in the state the Settings page reads, so the
  symptom is "routing is off" rather than "the remote directory is empty".
- **The replacement is reversible.** The installer returns a restorer that runs inside `ctx.effect`;
  it deletes only the own properties it created, so the prototype method becomes visible again and a
  replacement installed by a later plugin is left alone.

The panel is read-only in this release: it offers no upload, edit, rename or delete, because writing
into the anchor would create a second authority for bytes the remote already owns.

## 3. Review data: the Forge panel and the change card

Two native surfaces show what changed, and they are unrelated by design:

| Surface | Owner | Question it answers |
|---|---|---|
| **Local changes** in the Forge tab | `@deepseek-ai/dsh-experimental-client-ui-forge` | What does this branch differ from its fork point by? |
| **Changed files** card on a turn | `dsh-client-ui-deliverables` over `dsh-workspace-changes` | What did *this turn* change? |

Both degrade to nothing on a mirrored workspace, and both are fixed at the **data layer**
without touching either UI. Four interception points carry it:

### The Forge panel reads Git through `ctx.subprocess`

`gitIn()` funnels every query into `resolveExecutable` + `spawn`, and reads file contents
through `ctx.fs`. Replacing those two services is therefore enough for the panel's own logic —
branch inspection, fork-point resolution, diffs, the changed-file list — to run unchanged against a
remote checkout.

- `remote/subprocess.ts` routes a spec whose `cwd` belongs to a mirrored workspace to the agent's
  Git bridge. It is deliberately **not** a general remote exec: a non-`git` `argv[0]` is refused
  synchronously, and the agent checks the subcommand against what the Host services actually send. That
  allowlist exists so the panel can read a repository without this becoming a second shell.
- `remote/fs.ts` serves `resolve`, `processPath`, `stat`, `lstat`, `readText`, `readBytes`,
  `readByteRange` and `listDir` for targets it minted itself (a `wp-remote:` key). Writes are left
  alone: a mirrored Session's file tools run on the remote host, so routing a local write would open a
  second, competing authority for the same bytes.
- `remote/sandbox.ts` returns argv unchanged for a mirrored workspace. `confine` wraps argv in a
  *local* enforcement program — a Windows job-object launcher, macOS `sandbox-exec`, bubblewrap —
  which does not exist on the remote host and would describe the wrong filesystem anyway. The result
  reports `enforcement: 'partial'` rather than claiming `'full'`, because nothing about the remote
  checkout was verified.

**Both namespaces must be recognized, not just the anchor.** The first inspection converts Git's
printed paths through `ctx.fs`, so after it runs the panel works in the *remote* namespace: its
runner's `cwd` is the remote checkout, and each changed file is read as a path relative to it. An
interception point that only recognized the local anchor therefore stops working one call later —
`spawn` sees a POSIX `cwd` it does not know and delegates to the local provider, and `resolve` hands
the panel a local path. `attributeRemotePath` in `src/mirror/path-owner.ts` is the layered lookup that
answers it — the workspace that claims the path first, then the Session that last resolved one, and only
then provenance. `remote/subprocess.ts` calls it directly (with `lastResolvedSession` as the Session
evidence), while `remote/fs.ts` and `remote/sandbox.ts` combine the same roots test with
`ownsMirroredRemotePath`. [mirror-host-resolution.md](mirror-host-resolution.md) states the rule they
implement.

### The change card reads through `ctx.workspaceChanges`

`workspaceChanges.summary(sessionId, seq)` is **synchronous**, and `seq` is the **local** sequence of
the announcing `workspace/changes` event. The record, however, lives in the remote process. So:

1. When an announcement arrives, the mirror resolves the *remote* coordinates itself — host, remote
   Session, turn — and awaits `prefetchChangesSummary` **before** projecting the event. Fetching first
   is what makes the synchronous read total: once a client can see the event, its summary is already
   present.
2. Projecting the event then records `localSeq → turn` in `changesTurns`, which is what lets a later
   read address the card at all.
3. `remote/workspace-changes.ts` answers `summary` from that cache and `diff` with a round trip.

The order matters and is not incidental. `summary()` is synchronous, so a cache that is filled *after*
the event is visible produces a card that renders empty and never fills in. The coordinates are passed
in rather than looked up precisely because `changesTurns` is written by the projection that has to come
*second*: an implementation that fetches first and looks the mapping up inside the fetch always finds
nothing. Both arrival paths — snapshot replay and the live event stream — await the same helper, so a
turn gets its card whether it was replayed after a restart or produced while attached.

Waiting costs at most one round trip per announcing turn, capped by `PREFETCH_TIMEOUT_MS`; a host that
never answers delays that event and then degrades to no card, never to a lost event.

A miss returns `undefined` — never a throw — because that is the stock "this Host does not serve that
summary" answer, which the Host turns into a 404 and the card renders as no card.

### Cross-restart behaviour is the same as native

`dsh-workspace-changes` keeps summaries in the providing process's memory (`recorder.ts`'s
`records`, `index.ts`'s `byId`). A local Session's history therefore loses its change cards when the
Host restarts, and `Deliverables.tsx` renders no card for a summary it no longer serves. The remote
behaviour matches, with one case that is strictly *better*:

| Situation | Local | Mirrored |
|---|---|---|
| Turn in the current process | ✅ | ✅ |
| Local restart, historical turn | ❌ | ❌ |
| Remote DSH restart, historical turn | — | ❌ |
| **Local restart while the remote DSH still runs** | — | ✅ |

Summaries are deliberately not persisted. `diff` depends on the recorder's snapshot directory, which a
remote restart cannot restore, so persisting the summary alone would produce "the file list is there
but every comparison is blank" — worse than the honest all-or-nothing state.

### Replacing a provided service: what is and is not allowed

`workspaceChanges` is registered with `ctx.provide`, and Cordis guards the *registration slot*:

```js
// cordis/lib/index.js — reflect.set
if (impl.ctx.fiber !== this.ctx.fiber) throw new Error(`cannot set property "${name}" in multiple fibers`)
// reflect.provide
if (this.store[key]) throw new Error(`service "${name}" has been registered at <…>`)
```

Both reject a plugin that is not the providing fiber. Neither guards the *object*: `ctx.get` returns
the provided value itself for a plain object with no tracker (`getTraceable` returns it unchanged), so
an own-property assignment is visible to every consumer. Every adapter in `src/remote/` therefore
assigns properties and restores them through `remote/install.ts`, which captures the property
descriptor **before** assigning — a plain `delete` would remove an implementation that happened to be
an own property instead of restoring it.

Two consequences follow, and both are real:

- **A provider that remounts produces a new object**, so a patch applied to the old one goes inert
  silently. This is why `summary()` answers from a cache the mirror fills rather than relying on the
  patch being the only path.
- **`test/node/cordis-service-contract.test.ts` pins the behaviour.** It asserts that `ctx.get` hands back
  the same object, that `ctx.set` and a second `ctx.provide` are rejected, and that a dependent
  plugin context reaches the patched method. A Cordis upgrade that wrapped provided values would fail
  that test instead of quietly un-routing every panel.

## 4. Terminals

Terminals use the same mechanism as files: the stock `terminal-controller` row provides the
`terminalController` service, and `installRemoteTerminalController` (`src/remote/terminal-controller.ts`)
assigns onto that service per method. The Host's Typert Gateway resolves a Remote method per call, so
the assignment reaches the browser, the Agent and the tools without any client-side proxy. The stock row
is patched, never replaced or disabled: an earlier design forked the client artifact at build time and
disabled that row, so a load failure left the Host with no terminal service at all.

`installRemoteTerminalController` redirects all twelve of the gateway's terminal methods per session
(nine onto `RemoteTerminals`, three as described below), and `RemoteTerminals` (`src/remote/terminal.ts`)
drives the remote PTY over the tunnel's `/terminals/*`. The PTY itself lives in the agent process:
`packages/remote-agent/src/pty.ts` loads `@lydell/node-pty` (an optional dependency that ships prebuilt
binaries for Linux x64/arm64 and macOS) and `RemoteTerminalManager.create` forks the login shell
directly, so no helper program, interpreter, or extra control descriptor exists. That carries a
precondition: the host's platform needs a prebuilt binary. Without one, installing and sessions still
work and only **New terminal** fails, with an error naming the platform.

Admission happens before the fork. The directory must resolve inside a registered workspace or a
Session's working directory (the roots are read from the workspace registry, live Sessions, and
session persistence), and an explicit `shellPath` must be the login shell or a well-known POSIX
shell. Every open, refusal, exit, and close is logged with the pid, cwd, and shell. A terminal with no
client input for `terminalIdleTimeoutMs` (30 minutes by default; `0` disables) is closed by the agent's
sweep, which sends the same final `state` frame a `close` does.

`retain` deliberately returns a stream that stays open: rc.2's `TerminalWindowHold` treats a finished hold
stream as "terminal unavailable".

A reattaching browser is reset by the attachment snapshot and then validates every replayed output
frame against its `sequence`. The remote PTY has no local screen serializer, so the agent replays its
bounded output history and the snapshot names the sequence immediately before the oldest replayed
chunk. Announcing the newest sequence while replaying older ones looked correct on the wire but made
the browser refuse the stream with `invalidOutput` on every reattach after the terminal had produced
output. `snapshotBaseline` in `packages/remote-agent/src/terminal.ts` is the rule, and its unit test
covers a history trimmed at the byte cap as well as an empty one.

### Delegating to a stock method: forward `this`, never `.bind`

The Gateway does not call a patched method on the instance the installer held. `prepareInvocation`
builds a per-call view — `receiverContext.extend({ invocation })` — and applies the method to *that*.
The stock `attach` is the one method that reads it, because terminal input arrives as
`this.ctx.invocation.uplink<TerminalInput>()`.

So a delegate captured as `controller.attach.bind(controller)` freezes the **install-time** context,
where `invocation` reads `undefined`, and the local branch — the branch that delegates to the stock
method — throws `Terminal attachment requires a Remote invocation`. That is not a remote-only failure:
it hits every Session, because a mirrored Session takes the other branch. The installer therefore
keeps the methods unbound and calls them through `delegate(this, …)`, forwarding whatever receiver the
Gateway supplied. Service state (`config`, `owners`, `lifetime`) still resolves to the same instance
through the traceable proxy.

### Three methods the per-Session mapping cannot answer plainly

The Host's `TerminalController` exposes twelve methods; nine map onto something the remote PTY can do
(`environment`, `shells`, `list`, `create`, `watch`, `retain`, `attach`, `rename`, `close`). The
remaining three need an answer the plain mapping cannot give, and each is handled by naming the gap
rather than returning a plausible-looking wrong answer:

| Method | Mirrored behaviour | Why |
|---|---|---|
| `openForAgent` | Allocates the PTY through the remote agent and returns an `AgentTerminal` over it | An Agent that works in a mirrored workspace must not get a shell on the local machine |
| `readScreen` | Refuses with `terminal/unavailable` | The screen is rendered from a local `@xterm/headless` buffer fed by output the Host owns; a remote PTY's frames never enter it, so the stock implementation would return an **empty page** — which an Agent reads as "the command printed nothing" |
| `inspectActivity` | Returns `unknown` | No equivalent foreground probe over the tunnel; `unknown` is already in the contract and keeps retention conservative, where a false `idle` would reclaim a shell that is still working |

The `AgentTerminal` returned by `openForAgent` wires the members with a remote meaning — `id`, `info`,
`write`, `close`, plus the `revision`/`changed` pair, `drain` and `inspectForeground` — and refuses
`read`, `mark` and `signal` for the same reason `readScreen` does. Its `pid` is `-1` because no local
process exists to report.

`PATCHED_TERMINAL_METHODS` in `src/remote/terminal-controller.ts` is the declared list, and
`test/node/remote-terminal-controller.test.ts` compares it against the Host's own Remote face
(`@deepseek-ai/dsh-api-terminal-controller/typert`). A DSH release that adds a terminal method fails
that test instead of quietly serving the new method from the local PTY.
