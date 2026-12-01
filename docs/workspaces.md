# Remote workspaces on this machine

A remote workspace is not "synced" to local disk. The plugin registers an **empty local directory** as an
anchor and remembers which remote path it stands for:

```ts
const anchor = join(this.#config.stateDir, 'anchors', safe(host.id), safe(remote.workspaceId))
await mkdir(anchor, { recursive: true })
const title = `${host.label} · ${remote.title}`
const workspace = await this.#workspaceRegistry.create(anchor, title)
this.#state.workspaces[ref] = {
  hostId: host.id, remoteWorkspaceId: remote.workspaceId, localWorkspaceId: String(workspace.id),
  anchor, remoteRoot: remote.path, title, remoteTitle: remote.title, updatedAt: new Date().toISOString(),
}
```

(`#ensureWorkspace` in `packages/local-plugin/src/mirror/service.ts`)

That is the whole magic behind "a remote workspace behaves like a local one in the sidebar":
`workspaceRegistry.create` is native, the title carries a `<host> · <title>` prefix so rows stay
distinguishable, and `mirrors.json` stores `remoteRoot` alongside. The anchor has two consequences, both
important:

1. **It is empty locally.** Any code that reads the anchor with plain `fs` sees an empty directory, so
   the file tree, previews, git, and similar paths have to be intercepted explicitly
   ([files-and-terminals.md](files-and-terminals.md)). The README's "Known limits" calls the anchor a
   metadata handle for exactly this reason.
2. **It is also the mirrored session's `cwd`.** A local session needs a path, and relative paths in tool
   cards are aligned against it; a remote absolute path is mapped back to `hostId + remoteRoot` through
   `remoteFileContext` (`remoteFileContext` in `src/mirror/service.ts`).

## 1. What a sync pass does

`sync()` runs every `max(5s, mirrorPollMs×4)` and calls `#syncHost` for each `connected` host: apply the
test-visibility entries, list the remote workspaces and `#ensureWorkspace` them, list the remote sessions
and `#ensureMirror` them, then prune what no longer exists (`sync` and `#syncHost` in
`src/mirror/service.ts`).

Creation is check-then-act across several awaits, so it is coalesced per `hostId:remoteSessionId` with a
single-flight table — otherwise the periodic sync and an on-demand creation would each build their own
local session (`#ensureMirror`, `singleFlight` in `src/mirror/inflight.ts`). The pass itself is
serialized on a promise chain, so the periodic tick and a manual **Sync to this machine** never
interleave.

A manual sync is the same pass with a report: `syncHostNow` returns `SyncPassStats`
(`removedWorkspaces`, `archivedSessions`, `hiddenWorkspaces`) and the Settings page leaves the counts
under the button, because the question is asked minutes after a toast would have gone. The periodic pass
has no voice — a pass that added nothing looks exactly like a pass that never ran, which is what the
button exists for.

One failure does not sink a host: `#syncHost` catches a rejection from one `#ensureWorkspace` or one
`#mirrorOne` and continues, logging one line per pass rather than one per retry.

## 2. Which Sessions are mirrored, and which are not

**A Session is mirrored only when the host attributes it to a registered workspace.** The target is
looked up by `summary.workspaceId` alone; `cwd` is never used to guess. A Session that runs in a
subdirectory of a workspace still belongs to that workspace on the host, and a Session the host keeps
outside every workspace belongs nowhere here — the Settings page counts Sessions per workspace, and this
sidebar has no row to put an unattributed one in. `#ensureMirrorFor` has no fallback for one: no path in
the app creates it (`host/session/create` with a bare `cwd` has no UI caller, and the model-facing
`remote_session_create` tool creates on the host without mirroring), so the rule has one shape and no
compatibility branch.

Subagent Sessions attach to their parent's anchor, and a subagent whose parent no longer exists is pruned
by `#pruneMirroredSubagents` rather than left as an orphan row.

## 3. Removing, restoring, and the three states

**Removal is sticky.** Deleting a mirror row records `removed` on the workspace record;
`isWorkspaceRemoved` matches by workspace id *and* by `remoteRoot`, so a registration re-created on the
host at the same directory stays unmirrored. The only way back is an explicit add, which fires
`dsh-waypoint/workspace-added` and runs `#restoreWorkspace` (clear the flag, unarchive the mirrors, reuse
their anchors and histories). `mirrorState()` projects those three outcomes — `active`, `removed`,
`unmirrored` — so the Settings page can offer the recovery instead of leaving the user to conclude the
sync is broken.

## 4. A removal on the host is not a local decision

Removing the registration on the host keeps the directory and every Session log, and moves those
Sessions to Ungrouped there. Since unattributed Sessions are not mirrored, `remoteWorkspaceGone` retires
the local mirror instead: the row is deleted through the internal path (so the native-removal handler
does not run), the mirror bindings are dropped, the local rows they named are archived out of the sidebar
(DSH has no Session delete), and `removed` is persisted so a later catalog cannot resurrect the
registration. A later **Restore mirror** re-seeds fresh projections from the remote logs — the remote is
the source of truth, so no mirror state is needed to restore one. That is deliberately unlike a sidebar
deletion, which keeps the bindings so re-adding reuses the existing local history.

Workspace identity is the `(hostId, remoteWorkspaceId)` pair.

## 5. A remote rename reaches the local title, and a local rename stays

`remoteTitle` on the record is the drift alarm: it is written when the mirror is created and after a
rename performed through this plugin, and `#ensureWorkspace` calls `#retitleWorkspace` only when the
*remote* title changed. A title a user edited locally is therefore never clobbered by a catalog read.
Records written before the field existed have none, so a local rename of such a row survives until it is
renamed here — which records the remote title and re-arms the check.

## 6. Test-visibility entries

`$DSH_HOME/waypoint/test-visibility.json` is the one way a test keeps its throwaway workspace out of the
sidebar, and it is applied on every pass rather than only at creation: `#reconcileTestHidden` matches
each record's `remoteRoot` and workspace id against the manifest, archives the local Session rows of a
matching workspace, retires the local workspace row itself, remembers the record in `state.testHidden`,
and counts it in `hiddenWorkspaces`. Removing the entry unarchives the Sessions and lets the next pass
rebuild the row — the data is hidden, never deleted, so a reviewer can still open it.

## 7. Records that no longer match anything

`#pruneDetachedSessions` drops session mappings whose local Session no longer exists, but a pass where
*every* mapping misses is confirmed against the on-disk archive first: a registry that has not been
hydrated yet looks identical to "the user deleted everything", and deleting the bindings on that
misreading would lose the history the bindings point at. Pruned records are the only ones this service
forgets; everything else about a workspace — anchor, title, remote path — is durable in
`mirrors.json`.
