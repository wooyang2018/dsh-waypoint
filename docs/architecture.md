# How a remote workspace works

This is the map. Four things live in the local DSH process at once: a **host registry**, an **SSH
tunnel**, a **local session mirror**, and a **custom Agent façade** mounted on the mirrored session. The
remote side runs a complete `dsh web` plus an HTTP/SSE interface provided by the `dsh-waypoint-agent`
plugin. The sidebar shows a local session; execution happens remotely.

```text
local DSH process                                     remote host
┌────────────────────────────────────────┐          ┌───────────────────────────────┐
│ workspaceRegistry.create(anchor)       │          │ dsh web (127.0.0.1:random)    │
│ sessions.create(seed=remote event log) │  ssh -L  │  └ dsh-waypoint-agent routes  │
│ agents.enter(RemoteMirrorAgent)        │◀────────▶│     /dsh-waypoint-agent/api/v1│
│ HostsApi ── /api/dsh-waypoint ──┐      │          │                               │
│                                 ▼      │  ssh -R  │ workspaces/sessions/PTY/files │
│ RemoteHostsService ── RemoteAgentClient ─────────▶│ model calls (direct or proxy) │
└────────────────────────────────────────┘          └───────────────────────────────┘
```

The point is that there is **no second UI and no second agent loop**. The remote DSH stays the owner of
execution; the local session is only a durable projection of the remote's committed event log (the
module comment in `packages/local-plugin/src/mirror/service.ts` states this as a design constraint).
The direct payoff: the sidebar, session assembler, composer, tool cards, and stop button all reuse
existing code paths.

The cost sits in the same place: the mirror has to maintain its own "remote seq ↔ local seq" mapping, and
any gap it cannot bridge stops the mirror from following.

### Where to read next

| If you want to know… | Read |
|---|---|
| how an SSH alias becomes a `connected` host, and what keeps it there | [connection.md](connection.md) |
| how a remote directory becomes a sidebar workspace | [workspaces.md](workspaces.md) |
| how a remote Session is projected into the local Conversation UI | [session-mirror.md](session-mirror.md) |
| how file, search, Git and terminal actions reach the remote machine | [files-and-terminals.md](files-and-terminals.md) |
| how clicking a loopback link opens a remote dev server here | [port-forwarding.md](port-forwarding.md) |
| which machine holds the model key, and what the remote is told | [model-credentials.md](model-credentials.md) |
| the wire contract itself — routes, envelopes, error codes, bounds | [protocol.md](protocol.md) |
| how a remote path is attributed to a host, and why a guess is refused | [mirror-host-resolution.md](mirror-host-resolution.md) |
| what to run to prove any of this | [testing.md](testing.md), [acceptance.md](acceptance.md) |

## 1. What each package owns

| Package | Runtime role | Entry point |
|---|---|---|
| `packages/local-plugin` | Host registry, tunnel, credential paths, mirror service, `/api` routes, Settings page, tools | `apply` in `src/index.ts` |
| `packages/remote-agent` | DSH plugin installed into the remote `web` profile; registers loopback HTTP/SSE routes | `apply` in `packages/remote-agent/src/index.ts` |
| `packages/protocol` | Route table, envelope validation, SSE parsing, typed client | `RemoteAgentClient` in `src/client.ts` |
| `packages/installer` | Renders and runs the remote bootstrap and restart scripts (scp + `bash -s`) | `provisionRemoteAgent` in `src/provision.ts`, `restartRemoteAgent` in `src/restart.ts` |

The local plugin's `apply` mounts everything in dependency order: it builds `RemoteHostsService` (hosts)
and `RemoteMirrorService` (mirror), then `mirrors.start()` → `service.start()` → `mirrors.sync()`, and
only after that registers the `/api` routes, the Host-service replacements, and the tools (`apply` in
`src/index.ts`). The order is deliberate: the mirror must own its relationships before the first
host-store read or connection await, otherwise the replay at startup would treat remote sessions as
ordinary sessions.

## 2. The seams this plugin replaces

There is no single seam. `packages/local-plugin/src/index.ts` replaces methods on over a dozen Host
services, each gated by a contract check so a DSH release that renames one is reported instead of
silently routing nothing. They fall into four groups:

| Group | Host service | What the replacement decides |
|---|---|---|
| Runtime routing | `subprocess`, `fs`, `sandbox`, `sandboxPolicy`, `workspaceChanges`, `workingDirectory` | whether a call runs here or on the Session's host ([files-and-terminals.md](files-and-terminals.md)) |
| File tree and terminal | `workspaceFiles`, `sessionFileReferences`, `terminalController` | the native files panel, search, `@` menu and PTY ([files-and-terminals.md](files-and-terminals.md)) |
| Session-owned state | `sessionController` (queue, archive, rename, fork), `commands`, `sessionSkillCatalog` | forwarding a write to the Session's owner instead of answering locally ([session-mirror.md](session-mirror.md)) |
| Mirrored-namespace policy | `goals`, `agentTeams`, `jobController`, `subagents`, `messageFeedback`, `sessionFeedback`, `sessionToolResults` | forward, refuse, or keep local, per namespace ([session-mirror.md](session-mirror.md#3-the-custom-agent-remotemirroragent)) |

A replacement may leave the original method in place and delegate to it: the file adapter forwards
`read`/`stat` for a local path, and the terminal controller forwards to the stock implementation for a
local Session. `remote/patch-contract.ts` names every method each group requires, and each adapter
checks its own list against the live service with `checkPatchContract()` before it replaces anything —
the runtime and file adapters through one shared gate, `installChecked` in `src/index.ts`, which
reports a missing method as a `dsh-waypoint: … is bypassed (…)` startup warning rather than a silent
no-op. Where that result is recorded is what differs: `workspaceFiles` and `workingDirectory` pass
it to a `routing` sink, which is what puts `fileRouting` / `workingDirectoryRouting` on the Settings
page, while `subprocess`, `sandbox`, `fs` and `workspaceChanges` have no such field: a rename there
reaches the startup log and nothing else; no Settings card shows it.
[adapting-to-dsh-releases.md](adapting-to-dsh-releases.md) §3 is the migration checklist that names
every list.

## 3. Costs and known limits

| Limit | Direct cause |
|---|---|
| Remote sessions over `mirrorMaxEvents` mirror only the tail | The snapshot is "the newest page"; earlier history stays in the remote UI |
| Cold sessions have no event stream, only polling | Following needs the in-memory log, so the remote answers `session/not-live`; writes are unaffected, because the routes that append to a Session resume it first ([session-mirror.md](session-mirror.md#5-upward-sse-following-seq-mapping-and-gaps)) |
| The anchor is empty, so reading `fs` locally sees nothing | Remote content never lands on local disk |
| A renamed `workspaceFiles` method would silently switch file routing off | The install step checks the live service and reports `fileRouting: 'bypassed'` ([files-and-terminals.md](files-and-terminals.md#2-the-native-file-panel-and-why-one-interception-layer-is-enough)) |
| A renamed `workingDirectory` method would validate a remote cwd against local disk again | Checked against `REQUIRED_WORKING_DIRECTORY_METHODS` and reported as `workingDirectoryRouting: 'bypassed'` ([files-and-terminals.md](files-and-terminals.md#1-files)) |
| A remote directory cannot be stat-ed through an agent older than the `type` field | The field is optional on the wire and read as `file`, which reproduces the previous behaviour ([files-and-terminals.md](files-and-terminals.md#1-files)) |
| A remote cwd outside every mirrored workspace is not reachable from the local file menu | The `fs` adapter attributes a remote path to a host through its workspace roots, so it refuses to guess one; the agent's own tools still run in that directory ([mirror-host-resolution.md](mirror-host-resolution.md)) |
| A mirrored Session's subagent starts on the host, so a backend that host's profile never composed is unavailable | The child belongs to the process that owns its parent — its directory, its seed and its tools are that world's — so the start is forwarded instead of emulated, and the refusal names the backend ([session-mirror.md](session-mirror.md#3-the-custom-agent-remotemirroragent)). It is deliberately **not** mapped onto another backend: `fork` reads the parent's completed turns and `spawn` does not, so substituting one would report a handoff that cannot see the conversation |
| A forwarded child's activation is held in the host process, so a host restart loses it | `result` and `dispose` belong to the object the host's runtime returned; nothing rebuilds them from a Session id. The registry is bounded and in-memory, and a missing receipt answers `subagent/unknown-child` — which the mirror reports as `subagent/receipt-lost` rather than inventing a result ([session-mirror.md](session-mirror.md#3-the-custom-agent-remotemirroragent)) |
| A forwarded subagent prompt carries text only | An attachment is admitted through the prompt route's upload staging; the start route has no staging step, so bytes are refused rather than silently dropped |
| Remote diffs and some advanced file actions still use the native tool results | Only the services in §2 are intercepted; everything else answers from this machine |
| SSH reachability required; no relay/NAT traversal | Only ssh `-L`/`-R` today |
| Windows remotes unsupported | The bootstrap is POSIX bash, and Node.js is handled as Linux/macOS |
| The remote terminal needs an OS with a `node-pty` prebuild | The PTY is forked in the agent process by `@lydell/node-pty`, whose platform packages carry the binaries; there is no interpreter or helper process |
| A forwarded port on a different local number breaks the dev server's absolute URLs | The page names its own origin; the row warns and the fix is a relative or base URL ([port-forwarding.md](port-forwarding.md)) |
| A remote dev server is reachable but still refuses to render in the sidebar | The stock browser's iframe policy (`X-Frame-Options`, mixed content) is unchanged by a forward ([port-forwarding.md](port-forwarding.md)) |
| A published port disappears after a restart or reconnect | The set is memory-only; the next click republishes ([port-forwarding.md](port-forwarding.md)) |
| A scheme-less address in plain text cannot be clicked | The interceptor reads `a[href]`; rewriting transcript text to add links was rejected ([port-forwarding.md](port-forwarding.md)) |
| A mirror's `/` menu is empty when the remote agent predates `session.catalog` | The catalog is negotiated by capability, so an older agent keeps the local answer instead of an empty menu ([session-mirror.md](session-mirror.md#11-the--menu-commands-and-skills-come-from-the-remote-composition)) |
| A forwarded command's result may arrive after its request reports a timeout | The handler may legitimately run for minutes; the settlement still arrives through the mirrored log ([session-mirror.md](session-mirror.md#11-the--menu-commands-and-skills-come-from-the-remote-composition)) |
| A compacted mirror shows the command row but no compaction card | Only when the window lost the checkpoint's span, or the remote agent predates it: `isMirrorNoise` replays the checkpoint and the summary, and a card that cannot be placed degrades to the command row ([session-mirror.md](session-mirror.md#9-compaction-how-the-card-is-rebuilt)) |
| A mirrored Session's `@` menu falls back to this machine's files when the remote read fails | An empty menu would assert the remote project has no files, so the failure is logged and the local answer kept ([session-mirror.md](session-mirror.md#4-downward-prompts-model-cancel)) |
| A local path that happens to live inside the mirrored remote workspace is forwarded as a remote reference | Ownership decides before spelling: the remote menu searches that tree, so a path there is the remote's. A staged attachment still covers the local file ([session-mirror.md](session-mirror.md#4-downward-prompts-model-cancel)) |
| A remote `/cd` outside every mirrored workspace is treated as a local path on a POSIX client | No workspace root claims it, so nothing distinguishes it from a local path; the same boundary the file menu has ([mirror-host-resolution.md](mirror-host-resolution.md)) |
| A remote host with no `fileReferences` provider is indistinguishable from an empty project | The capability is a property of the agent build, not a runtime probe; the delegated fallback and its warning are what stay visible ([session-mirror.md](session-mirror.md#4-downward-prompts-model-cancel)) |
| A mirrored Session's goal, Team-mode, and job-roster routing needs a current remote agent | Each route is negotiated by capability (`session.goals`, `session.team`, `session.jobs`); an older agent is refused like a disconnected host rather than falling back to a local write or an empty roster ([session-mirror.md](session-mirror.md#3-the-custom-agent-remotemirroragent)) |
| A mirrored Session refuses `jobs.kill`, subagent prompt/interrupt, message feedback, session feedback, and live tool results | Each writes state the remote process owns: task control and child-Session control need routes this version does not have, feedback would land in a log nobody reconciles, and a live tool value exists only in the memory of the process that ran the tool ([session-mirror.md](session-mirror.md#3-the-custom-agent-remotemirroragent)) |
| Forking a mirrored Session needs a current remote agent | `session/fork` is negotiated by capability; an older agent is refused like a disconnected host rather than cutting the replay into a child nothing can run ([session-mirror.md](session-mirror.md#12-fork-the-host-cuts-the-branch)) |
| A refused fork shows the generic "could not fork" notice instead of "open the source Session" | The mirror re-raises DSH's `session/fork-unavailable` and `session/migration-required` as structural RemoteErrors, because the Gateway keeps a code only for that shape and the sidebar's migration action branches on it ([session-mirror.md](session-mirror.md#12-fork-the-host-cuts-the-branch)) |
| `/export` is refused on a mirrored Session, and its header download shows the remote-UI hint | The ZIP route reads a *persisted* log, and a seeded mirror has none, so the download would answer `session not found`; exporting the remote's own log needs a download channel this version does not have ([session-mirror.md](session-mirror.md#11-the--menu-commands-and-skills-come-from-the-remote-composition)) |
| `schedule` is not mirrored, and a mirror's job roster is read-only | `remote.schedule.*` is one host-global registry rather than Session state, and killing a job needs a route that owns the id mapping ([session-mirror.md](session-mirror.md#3-the-custom-agent-remotemirroragent)) |
| A remote job's `spillPaths` name files on the remote host | The roster frame is the remote's own projection, forwarded unchanged; a local reader cannot open those paths ([session-mirror.md](session-mirror.md#3-the-custom-agent-remotemirroragent)) |
| A preset selected on a materialized mirrored Session applies locally only | The remote's preset was fixed when its Session was created, and on a draft the local selection is what the remote is created with, so this one stays local by design ([session-mirror.md](session-mirror.md#3-the-custom-agent-remotemirroragent)) |

## 4. Where to start when you want to change something

| Behaviour you want to change | Entry point |
|---|---|
| Connection phases, retry, credential path | `packages/local-plugin/src/service.ts` (`#doConnect`, `#modelPathFor`) |
| Remote installation and restart | `packages/installer/src/bootstrap.ts`, `src/provision.ts`, `src/restart.ts` ([connection.md](connection.md)) |
| Workspace/session mapping and sync | `packages/local-plugin/src/mirror/service.ts` (`sync`, `#syncHost`, `#ensureMirrorOnce`) |
| Local prompt → remote | `#sendPrompt` in `packages/local-plugin/src/mirror/service.ts`, `RemoteMirrorAgent` in `packages/local-plugin/src/mirror/agents.ts` |
| Remote events → local session | `#appendEvent`, `toSeedEvent`, `isMirrorNoise`, `seedWindow` |
| Adding a remote capability | `packages/protocol/src/routes.ts` + `packages/remote-agent/src/http.ts` + `RemoteAgentClient` |
| File/terminal routing | `src/remote/files.ts`, `src/remote/terminal-controller.ts` ([files-and-terminals.md](files-and-terminals.md)) |
| A mirrored Session's working directory | `src/remote/working-directory.ts` ([files-and-terminals.md](files-and-terminals.md#1-files)) |
| The `/` menu and command execution in a mirror | `src/remote/catalog.ts`, `packages/remote-agent/src/catalog.ts`, `catalogAddressFor` in `src/mirror/service.ts` ([session-mirror.md](session-mirror.md#11-the--menu-commands-and-skills-come-from-the-remote-composition)) |
| The `@` menu in a mirror | `src/remote/file-references.ts`, `packages/remote-agent/src/file-references.ts`, and `localPathReferences` in `src/mirror/events.ts` ([session-mirror.md](session-mirror.md#4-downward-prompts-model-cancel)) |
| Whether a goal, Team mode, job read, or feedback call is forwarded or refused in a mirror | `src/remote/namespace-policy.ts` (the classification) and `src/remote/namespaces.ts` (the adapters) ([session-mirror.md](session-mirror.md#3-the-custom-agent-remotemirroragent)) |
| Whether a mirrored command row shows a compaction card | `isCompactionCheckpoint` / `localSpan` in `src/mirror/service.ts`; the order matters — the `surfaceOp` remap comes first ([session-mirror.md](session-mirror.md#9-compaction-how-the-card-is-rebuilt)) |
| Remote dev-server ports | `src/client/link-forwarding.ts` (the click), `src/client/loopback-url.ts` (which addresses count), `publishPort` in `src/service.ts`, `host/ports/publish` in `src/host-api/` ([port-forwarding.md](port-forwarding.md)) |
| Which machine holds the model key | `#modelPathFor` in `src/service.ts`, `src/model/providers.ts`, `src/credentials/proxy.ts` ([model-credentials.md](model-credentials.md)) |
| Settings page behaviour | `src/client/RemoteDevelopmentPanel.tsx` + `src/host-api/handler.ts` |

## 5. How any of this is checked

Two automated layers cover the remote faces, and neither is optional in the sense that matters — a claim
here that no test or scenario exercises is a claim read from the code, not observed:

- `packages/local-plugin/test-e2e/` holds the end-to-end runs, including `remote-forward.e2e.ts`, which
  mounts the real `RemoteHostsService` against an isolated `stateDir` with `autoProvision: false` and
  drives one published port over a real tunnel.
- `scripts/acceptance/scenarios/` holds the real-host scenarios. `forward-publish`, `terminal-remote`,
  `attachment-roundtrip`, `session-archive`, `settings-workspaces` and `host-restart-recovery` are the
  ones that touch the mechanisms described here; [acceptance.md](acceptance.md) explains how a host is
  certified before a scenario runs and why a judged check needs a citation to an artifact.

`node scripts/test/test-sandbox.mjs` is the smallest reproduction that builds and installs into an
isolated environment; [testing.md](testing.md) covers the layers above it.
