# Whose directory is it? Host routing for a mirrored workspace's paths

A mirrored workspace has two names: the **local anchor** (an empty directory that stands in for the
remote one) and the **remote absolute path** (where the files actually are). Most code sees only the
second — the Forge panel, the change recorder, and the worktree service all run `git` through
`ctx.subprocess` with a `cwd`, and after the first inspection that `cwd` is the remote absolute path.

That is the seam this page is about. A remote path does **not** identify a host, and this plugin used
to guess one from the string. The guess was wrong often enough to hide a whole panel, and the way it
failed is worth recording, because the symptom pointed at git rather than at routing.

Source locations are cited as `file → symbol`, since line numbers drift.

## 1. The rule

**Routing takes the host as input. It never infers a host from a path alone.**

Attribution is layered, and each layer removes a different false answer:

1. **`ungrouped` workspaces never participate.** Their `remoteRoot` is the directory a Session
   happened to start in — often an entire home directory — so they enclose real checkouts without
   naming one. They still host Sessions, appear in the sidebar, and count for confinement.
2. **An exact `remoteRoot` beats an enclosing one.** `forkPoint` passes the canonicalized checkout
   root verbatim, so the workspace that owns it matches exactly; an enclosing root only answers when
   nothing matches exactly.
3. **A tie between two real workspaces is settled by the Session that asked.** Two hosts can serve the
   same absolute directory. The Session knows which one it is looking at, because its `header.cwd` is
   its local anchor and an anchor maps to exactly one host. Only a resolve from the last few seconds
   counts (see §3): an older one belongs to a different command.

The two shapes the string cannot settle are resolved by **provenance** when any of three sources can
supply it:

- **The host that produced the string here.** Every remote absolute path a caller can receive was
  minted by `remote/fs.ts` at a moment when it knew which workspace it came from — the anchor it was
  called from, or the record whose root it matched. `noteMintedRemotePath` keeps that pair, and
  `mintedContextForPath` recalls it when the same string arrives later as a subprocess `cwd`, with no
  workspace attached. Keyed on the path rather than on a moment in time, so the seven commands a
  panel refresh issues concurrently cannot be attributed to each other's Session.
- **The workspace the caller resolved from.** `fs.resolve(path, { cwd })` carries the directory the
  caller is working in. When that directory is inside a workspace whose remote root contains the
  path, that workspace is looking at its own world.
- **A `working-directory/change` the remote committed.** Its `cwd` is already in the remote namespace
  and the record being replayed names the host, so the projection records the same pair
  (`service.ts → #noteReplayedDirectory`). This is the one path the panel binds a runner to with no `fs`
  call in between — a remote `/cd` — and after a restart the seeded projection is what
  `workingDirectory.get` answers with.

Provenance is evidence, not authority: layers 1–2 still decide first when the string alone names one
real workspace, so a Session or a producer cannot overrule a longer root. It answers only what the
string could not — a tie, and a path no real workspace names.

`packages/local-plugin/src/mirror/service.ts` exposes the pieces:

| Method | Question it answers | Needs a host? |
|---|---|---|
| `remoteFileContext(root)` | Which mirror owns this **local anchor** (or a path below one)? | No — anchors are unique |
| `remotePathClaimants(path)` | Which hosts claim it under layers 1–2? | No — the tie/subset question |
| `hostForRemotePathOnBehalfOf(path, sessionId)` | Same, but layer 3 may break a tie, and a Session's own host answers an `ungrouped`-only path | No |
| `remoteContextForRemotePath(path, hostId)` | Which of **that host's** real workspaces mirrors this path? | **Yes, required** |
| `remoteContextForSessionPath(sessionId, path)` | The same, but for a Session that may live in an `ungrouped` record | **Yes — the Session's** |
| `ownsMirroredRemotePath(path)` | Does **any** mirror claim this path? (boolean only) | No — never routes |
| `noteMintedRemotePath(path, hostId)` | Remember that this process produced this remote string inside that host's world | **Yes — the producer's** |
| `mintedContextForPath(path)` | That host's record covering the path, catch-all records included | **Yes — the producer's** |

### The decision runs once

`packages/local-plugin/src/mirror/path-owner.ts` holds the rule as one function,
`attributeRemotePath(path, world, options)`. The three callers that route paths —
`remote/fs.ts`, `remote/subprocess.ts`, `remote/working-directory.ts` — translate its
answer instead of each re-deriving it, and the answer is three-way because the callers
need three different exits:

| Outcome | Meaning | Who uses it |
|---|---|---|
| `owned` | One workspace covers the path; the host is settled | All three |
| `tie` | Two or more **real** workspaces claim it and nothing settled them | `fs` raises a `LocalError`, git refuses the spawn, the working directory raises `WORKING_DIRECTORY_UNAVAILABLE` |
| `unattributed` | No host can be named; `enclosed` says whether an `ungrouped`/real root still encloses it | `fs` and git record a routing miss when `enclosed`; both fall back to the local service |

The evidence order is an argument, because the callers genuinely hold different
evidence: files accept both provenance kinds and never have a Session; git puts the
Session before provenance; the working directory never consults provenance. That order
used to be implicit in each caller's branch shape — which is how the three drifted.

Two precedences are part of the contract and are pinned by
`test/node/mirror-path-attribution.test.ts`:

- **Session settles only a tie it is part of.** With no claimants, the Session's own
  host answers outright (layer 3); with two claimants, a Session naming a third host
  settles nothing.
- **Provenance is consulted last and cannot overrule a claimant or a Session.** When
  claims and Session are silent and several real workspaces still claim the path, the
  producer wins — which is what keeps a `cwd` that came out of one host's Git run on
  that host.

### How a spawn learns which Session it belongs to

`SubprocessSpawnSpec` carries no Session — only `argv`, `cwd`, `env`, `signal`, and limits. So the
Session's host is captured where a Session *is* available: Forge calls
`ctx.sandboxPolicy.resolve({ session })` once per Git runner (`gitIn`), and
`remote/sandbox-policy.ts` records `session → host` from that Session's anchor there.

That record is a Session-level fact, **not** a resolve-to-spawn pairing. Seven Git commands are
issued concurrently within milliseconds of each other, so "the most recent resolve" would attribute
commands to each other's Sessions. A Session-keyed map has no such race; the only value read at spawn
time is "which Session resolved a policy most recently", and it is consulted **only** when layers 1–2
left a genuine tie.

Note that `remote/sandbox.ts`'s `confine` interception cannot carry this: Forge skips `confine`
entirely under `danger-full-access`, which is the common case for a mirrored Session. `resolve` is
called unconditionally.

## 2. How the bug actually presented

The Forge panel's "local changes" card measures the branch with `forkPoint()`, whose first command is:

```text
git symbolic-ref --quiet --short refs/remotes/origin/HEAD
```

Every other command in the inspection starts from the **anchor**; this one starts from the **remote
path** that the earlier commands printed. So exactly one call in each refresh took the remote-path
lookup, and exactly one call failed:

```text
[anchor] rev-parse --show-toplevel              exit=0
[anchor] symbolic-ref --short HEAD              exit=0
... 5 more, all exit=0 ...
[remote] symbolic-ref --short refs/remotes/origin/HEAD
         → git/unavailable: could not run git: spawn git ENOENT
```

`forkPoint()` returned `null`, `localChanges()` returned `null`, and the panel rendered no card at
all. Nothing was logged: the panel's own `localOf()` swallows every error by design.

### `spawn git ENOENT` does not mean "git failed"

This is the expensive lesson. `ENOENT` from `child_process.spawn` means the **process could not be
started**, and a missing `cwd` produces exactly the same error as a missing executable. The command
never ran. So:

- `git` was installed and on `PATH`.
- The repository was fine.
- The **host the command was sent to did not have that directory**.

The remote path `/home/ops/toolbox` was routed to a host that only had `/home/ops`, because that
host owned an `ungrouped` workspace whose root was the home directory. Git cannot `chdir` into a directory that does not exist, so it never started.

If you see `spawn git ENOENT` in this project, suspect **routing** before suspecting git.

### Why an `ungrouped` workspace makes it worse

An `ungrouped` workspace is the catch-all for a Session that began in a directory no workspace
covered; its `remoteRoot` is that entire directory. Such a record is rooted at a whole home directory
whenever a host ran one Session from there, and every real checkout on **every** host lies inside it.
Path-prefix inference would then find that broad record first and attribute unrelated projects to that
host. This build does not create them — a Session the host leaves outside every workspace is not
mirrored at all — but an existing one still hosts its Sessions and still appears in the sidebar, so
the exclusion is what keeps it from answering a question it cannot answer.

That is why layer 1 excludes them from attribution. They are still real for everything else — they
host the Sessions that created them, they appear in the sidebar, and confinement must still recognise
a path inside one — they simply never answer "which checkout is this".

## 3. When routing is still ambiguous

After layers 1–2, a path that names no single host has **two** causes, and only one of them is a tie:

1. **Two real workspaces on different hosts share the same absolute directory**, for example
   `/home/ops/skills`. Nothing in the string distinguishes them, and no amount of prefix
   analysis ever will. `remotePathClaimants(path)` answers both host ids.
2. **No real workspace claims it at all** — only an `ungrouped` root encloses it, or nothing does.
   `remotePathClaimants` answers nothing. This is *not* a tie: naming several hosts here is what made
   the callers report "more than one mirrored host" for a directory that only one host had, and for one
   that no checkout had.

**Provenance settles both causes when it exists**, and it is consulted **last** — after the claims and
after the Session — so it cannot overrule evidence that already answered. On a path several real
workspaces claim, it picks the host that produced the string, which is what keeps a `cwd` that came out
of one host's Git run on that host. Either shape counts:

- the string was produced here for one host, so `mintedContextForPath(path)` recalls that host;
- or the caller resolved the path against a directory inside one workspace, and the path falls under
  that workspace's remote root — `fs.resolve(path, { cwd })` carries exactly that.

Both make a tie disappear without a Session, and both answer a catch-all path: the producer's host is
an input, and its record only confirms the path is still inside that host's world.

**Then the Session**, which settles a tie it is part of because it was created for one host and its
anchor identifies which. `hostForRemotePathOnBehalfOf(path, sessionId)` consults it **only when layers
1–2 left a tie**, and only to choose among the claimants — a Session on a third host proves nothing
about a directory that host does not serve. The answer is trusted only while it is fresh (five seconds,
`LAST_RESOLVED_TTL_MS`): Forge resolves a Session's policy and binds its runner in one step, so an older
id names whoever resolved before it, and a stale one cannot settle a tie.

A catch-all path is settled the same way, by the Session's own host: `remoteContextForSessionPath` asks
that one host whether *any* of its records covers the path, `ungrouped` included. That is still the host
as an input, not an inference from the string.

If none of these identify a host — nothing produced the string, no base names a workspace, no Session,
or the Session's own host does not cover the path — the two callers answer differently, because only one
of the two causes can be refused safely.

**A tie nothing settles is refused.** `packages/local-plugin/src/remote/subprocess.ts → contextOf` raises
a `LocalError` naming the directory, and `remote/fs.ts → remoteOwnerOf` raises one too after recording a
routing miss. Neither falls back to:

- another host that plausibly matches,
- the local provider (which would run against the empty anchor),
- iteration order of the workspace map.

Falling back to the local provider is the worst of the three for a tie: the command runs, git answers
"not a git repository", and the caller reads that as "this is not a mirrored workspace" — the exact
misreading that hid the panel.

**An unattributable path is served locally and reported.** For a path only an `ungrouped` root encloses
that nothing produced and no caller resolved from, nothing here can say whether the string names that
remote directory or a real directory on this machine, and a client and a remote can share an absolute
layout. Refusing would fail the local reading; guessing would fail the remote one. So `contextOf` serves
it locally and warns once per path, and `remoteOwnerOf` records a routing miss and lets the read continue
as unattributed. The warning is the difference between a diagnosable fallback and the silent one that
started this document.

What the log line looks like, because it is the only sign a user gets:

```
dsh-waypoint: "/srv/proj/src" is inside a mirrored workspace but no Session attributed it to
a host; running it on this machine instead
```

Both halves of that sentence are load-bearing. *Inside a mirrored workspace* means the string is covered
by some record, so it is probably a remote path that could not be attributed rather than an ordinary
local one. *Running it on this machine* is the fallback, and it is why the command afterwards may fail
with "cannot change to …" on a client that does not have that directory. The cure is to give the path
provenance: open that directory as a workspace once (the table then names its host), or let a caller
that already knows the host resolve it with `fs.resolve(path, { cwd })`. The remembered set is bounded,
so a path that keeps reappearing is reported again rather than suppressed for the life of the process.

## 4. How to diagnose a routing problem

Start with what the mirror already records.

**The routing-miss plugin record.** When a path that belongs to some mirror is served locally instead,
`service.ts → noteRoutingMiss` appends `plugin:dsh-waypoint/routing-miss` to that workspace's Session
log, once per path. Read it from the Session transcript; it carries `operation`, `path`, and `base`.
A miss with no host attributed means the path could not be attributed — nothing was written to any
Session, because no Session owns a path like that. `contextOf`, in the same position, warns instead of
recording (see §3); both are per path, so a polling panel does not repeat them.

**The live workspace table.** `~/.dsh/waypoint/mirrors.json` → `workspaces` is the ground truth for
"which host claims which root". Before believing any theory about routing, read it: look for
`remoteRoot` entries that are prefixes of the path in question, and for `ungrouped:` keys, whose
roots are whole directories.

**The distinction that resolves most confusion.** Ask the two questions separately:

```text
Hosts the agent:      POST /dsh-waypoint-agent/api/v1/git   {cwd, args}
```

If that succeeds, the remote side is healthy and the *code* is fine — what remains is *where the Host
sent it*. A direct agent call proves the destination works; it proves nothing about routing, because
it bypasses the Host entirely.

## 5. What not to conclude from a green local run

A local Session's Forge panel shares no routing code with a mirrored one: local paths resolve through
`remoteFileContext` and miss, so the stock provider runs. A correct card in a local workspace is not
evidence that mirrored routing works.

Likewise, a unit test with a single-host fixture cannot catch a host-attribution bug at all — the
fixture has only one host to be wrong about. `packages/local-plugin/test/node/mirror-path-attribution.test.ts`
therefore builds a multi-host catalog — including one host whose `ungrouped` root encloses another's
checkout — and asserts the layers separately: an exact root beats an enclosing one, an `ungrouped` root
never attributes, a tie refuses unless the Session is one of the claimants, a stale resolve cannot settle
one, and a Session whose host mirrors the path through a catch-all can still answer for its own work.
