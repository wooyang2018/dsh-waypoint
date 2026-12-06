# The mirrored Session

## 1. Four ways a Session appears, two origins

| Entry | Path taken |
|---|---|
| Workspace row's `+` / global New Session (mirrored workspace) | `client/routing.ts` intercepts → `host/session/blank` → empty local session + lazy Agent |
| Workspace creation dialog | `client/workspace-add.ts` → `host/workspace/create` → wait for the local mirror → `host/session/blank` |
| Session that already exists remotely | `sync()` discovers it → `#ensureMirror` builds the mapping directly |
| A native new session whose cwd falls under a mirror anchor | `agent/pre-step` intercepts → `#promoteNativeDraft` promotes it to a remote session |

The first two are "**local first, remote on the first prompt**": `startBlankSession` immediately creates
a local session with `sessions.create`, mounts `LazyRemoteMirrorAgent`, and the remote `POST /sessions`
only happens on the first `send/steer` (`startBlankSession`, `#materializeBlankOnce`). That makes "new
session" instantaneous instead of parking an empty UI on a slow remote.

The third is "remote first, local projection added" — which is exactly the "open an existing remote
workspace" case.

## 2. Seeding: `sessions.create(seed)`

After `#ensureMirrorOnce` obtains the remote snapshot, it maps the events into a local `SessionEvent`
array and seeds in one go:

```ts
const seed = filtered.map((event, index) => toSeedEvent(event, index, seqMap))
session = this.#sessions.create(localId as SessionId, {
  ...seed.length === 0 ? {} : { seed },
  meta: { cwd: anchor, ...Number.isFinite(remoteCreatedAt) ? { createdAt: remoteCreatedAt } : {} },
})
```

(`#ensureMirrorOnce` in `service.ts`)

Two filters run before seeding, both so the local history is **renderable** rather than merely
"complete":

- `isMirrorNoise` drops events that have no local counterpart at all: `agent/inbox/spliced`,
  `compaction/start`, `compaction/end`, and `user/message` events whose `source.kind` is neither `user`
  nor `compact-checkpoint` (remote-injected context and skill catalogs) (`isMirrorNoise` in
  `service.ts`). Replaying a remote-injected synthetic message into the local transcript both pollutes
  prompts and can stall the mirror on oversized messages. Compaction is **not** noise: the checkpoint
  and `compaction/summary` are what the chat's command card renders from, so both are kept.
- `toSeedEvent` appends a replacement instead of replaying it, with one exception. A remote replacement
  range is defined in remote seq space, and the mirror may have trimmed a prefix or omitted events, so
  replaying it verbatim would point the local surface projection at a node that no longer exists. A
  compaction checkpoint whose span this window still holds is the exception: it is placed as `replace`
  over the local intersection of its range (`localSpan`), which is what keeps it a replacement instead
  of an ordinary user bubble. That decision is made against the same filtered table `toSeedEvent`
  receives, so a checkpoint whose range survives only as noise is dropped rather than degraded to
  `append`.

When the remote log exceeds `mirrorMaxEvents` (default 2 000) the snapshot holds only the tail with
`truncated=true`, and `seedWindow` (`src/mirror/events.ts`) picks the window in one of three ways:
everything as it arrived, when the snapshot is not truncated, starts at seq 0, or contains no
`turn/start` at all; the span from the first `turn/start` in the tail to the last `turn/end` after it;
or — when the tail ends mid-turn — that start through the end of the tail, because a visible partial turn
beats an empty mirror. The window's last seq becomes the mirror's `lastSeq`, and everything before it
stays in the remote UI.

Seeding also warms the attachment store, because the seed is the *only* path that will ever see those
events: `lastSeq` moves past them, so nothing fetches their bytes later. `#seedAttachments` walks the
same filtered window through `#syncEventAttachments` — the function the live path uses — before the
local Session exists, which is why it takes a host id instead of a runtime. Without it, a mirror opened
after a restart shows every image in its history as a permanently blank card.

### A Session the host archived: keep the row, say why it is read-only

The remote's archive set is not the local one, and the two must not be conflated. The host keeps an
archived Session's log and drops it from every grouping surface, so `session.list` no longer returns
it: the mirror cannot tell "archived" from "deleted", and the local row simply stays, looking healthy,
until the first prompt — which the host's `ArchivedSessionGate` rejects with nothing the user can act
on.

So the agent reports the set beside the list (`archivedSessionIds`, capability
`session.archive-list`), every pass refreshes `remoteArchived` on the mirror records it can reach, and
two things follow from that flag:

- **A prompt is refused locally, before anything is committed.** `#sendPrompt` raises
  `mirror/unsupported` with `error.remoteSessionArchived`, and the existing prompt-failure notice makes
  that visible as a toast. Nothing is queued, no optimistic bubble is drawn.
- **Opening the Session says so once.** `reportVisibleSession` queues a `remoteArchived` notice the
  first time that Session is the one on screen (five-minute cooldown per Session), so the heartbeat's
  twice-a-second repeat does not become a toast storm.

The local row is deliberately kept: its history is the user's, and the remote never asked for it to be
deleted. What is *not* done is reverse-propagating the remote archive into a local archive — the two
sides can disagree, and a local archive is the user's own undoable decision. An unarchive on the host
clears the flag on the next pass. An agent too old to report the set leaves the previous flags alone
and the prompt fails as before, at the host.

## 3. The custom Agent: `RemoteMirrorAgent`

A local session needs an Agent to work in the conversation UI. The plugin registers a **façade** that
implements only the methods the UI actually calls (`RemoteMirrorAgent` in `service.ts`):

| Method | Behaviour |
|---|---|
| `status` | Follows the mirror's `running` flag (driven by remote `turn/start` / `turn/end`) |
| `cancel()` | Sends `POST /sessions/:id/cancel` and acts only when the remote accepts it: marks the optimistic entries cancelled, drops them, closes the turn locally, then reports not-running. A failed cancel leaves the UI running so Stop can be pressed again |
| `whenIdle()` | Waits for `running` to become false |
| `send/followup` | Sends immediately when idle; while running it queues into the local inbox and flushes on `turn/end` |
| `steer` | Sends immediately with `mode: 'steer'` |
| `sessionController.updateQueue` | Edits, removes or steers an item still waiting in this façade's inbox (`applyMirrorQueueMutation`); the `turn/end` flush re-reads that inbox, so the remote receives whatever the user left queued |
| `inbox` | **The queue is the Session's own `agent/inbox/spliced` events**, read through the Host's `inbox` projection (`RemoteMirrorService.queuedInput`) — the same fold the composer's dock renders. A mount restores it from the log and delivers what is still pending; a row the log already delivered is dropped instead of sent again |
| `model.current()` | Returns `undefined` on purpose: this Session runs on the remote Host, so the façade has no local route to report (see [Why a mirror's Agent reports no model](#why-a-mirrors-agent-reports-no-model)) |
| `model.select()` | Appends the local `model/selection` event; the event bridge forwards the choice remotely |

Two hazards live in that queue, and both look like improvements:

- **The replaced method must be captured unbound.** The Gateway invokes a Remote method on a per-call
  view (`receiverContext.extend({ invocation })`), so `controller.updateQueue.bind(controller)` frozen at
  install time loses the invocation; the delegate is therefore called as
  `Reflect.apply(originalUpdateQueue, this, [request])`. `remote/terminal-controller.ts` documents the
  same trap, where it made the stock `attach` throw for every session.
- **The `turn/end` flush must re-read the inbox.** Capturing the next queued message when it is enqueued
  is the obvious optimisation, and it silently discards an edit, a removal or a steer that arrived while
  the turn ran: the item the user mutated is no longer the object the flush would send. The flush reads
  `inbox.nextTurn[0]` at the moment the turn ends — which is also why the mutation has to land in *this*
  inbox rather than in whatever queue the stock method would resolve.

`ctx.agents.enter(agent)` registers it in the local Agent registry (`#mountRuntime`), so the session
controller, sidebar, and composer treat it as an ordinary Agent. `inject()` is an empty implementation —
remote context injection is not part of the mirror protocol yet.

The façade also carries **no preset binding**: it is created with `createScope(ctx, this)` and never
joins an `agentPresets` generation. Everything the Web surface mounts per Agent — `command-goal`,
`command-compact`, `plan-mode`, `skill-filesystem` — is therefore registered into scoped layers this
Agent's scope chain does not reach, which is what §11 exists to fill.

### Which Remote namespaces a mirrored Session may use

Registering the façade in the local `agents` registry has a consequence that is easy to miss: **every
`Agent`-addressed Remote service in this Host accepts it**, and `agents.get(id) === agent` is true, so
each service's own `assertLive`-style guard passes. The service then reads and writes *this* machine's
state for a conversation that runs elsewhere. There are three possible outcomes, and only the first is
tolerable:

- the read is right, because the fact arrived in the replayed event log (todos, permission presets,
  plan mode, agent preset, model selection, `goals.get`);
- the read is wrong or empty, because the fact exists only in the remote process (the job roster, Team
  state, Schedule);
- the write **succeeds locally and never reaches the remote** — a data-loss trap, because the local
  state is not merely lost at the next rebuild, it is wrong right now and drives behaviour (goal
  mutations, Team mode, subagent control, message feedback).

`packages/local-plugin/src/remote/namespace-policy.ts` is the classification, as data: one entry per
Remote namespace, plus an entry per operation whose policy differs from its namespace's default.
`packages/local-plugin/src/remote/namespaces.ts` is the enforcement. Anything not listed keeps its
stock behaviour, which is what makes a new namespace an omission rather than a decision.

| Namespace (`namespace/method` for an override) | Policy | What that means |
|---|---|---|
| `goals` | forward | `POST /sessions/:id/goals` runs the operation on the owning host, which appends `goal/change`; the replay updates the local banner. `goals.get` stays a projection read, and `goals.remoteExportCreate` (the wire twin of `create`) forwards like any other mutation. The call *shape* is part of the contract: the stock methods are synchronous, so a Session this Host owns answers with the stock `GoalView` (or throws `GoalError` synchronously), and only a mirrored Session yields a promise. That promise is handled where it is created, so a refusal is logged and still reaches the Gateway — never an unhandled rejection, which DSH answers with `process.exit(1)` |
| `job` | forward | `GET /sessions/:id/jobs` streams the owning host's own roster (`list`), and `GET /sessions/:id/jobs/:jobId` its output (`follow`) |
| `job/kill` | refuse | Stopping a job needs the registry that owns it; carried ids are the remote's, and this version has no remote-id route for task control |
| `agentTeams` | forward | `POST /sessions/:id/team` appends `team/mode` on the owning host |
| `subagents/prompt`, `subagents/interruptByUser` | refuse | Child-Session control acts on live remote process state; a local prompt would fill this process's inbox for a conversation the remote drives |
| `messageFeedback/put`, `messageFeedback/delete` | refuse | Feedback is written into the Session log, whose owner is the other machine. A local record would exist nowhere else |
| `messageFeedback/list` | delegate | A read of what the host already wrote; the local answer is the replayed state, and inventing one would be worse |
| `sessionFeedback/record` | refuse | Session-level feedback is another log write on the owning machine |
| `toolResults/watch` | refuse (empty stream) | Live tool values are held in the memory of the process that ran the tool. The stream ends without a frame, which is the contract's way of saying "no more live values" |
| `session/fork` | forward | `POST /sessions/:id/fork` makes the owning host cut the child out of **its** log, with the source preset and workspace; the returned remote child is mirrored before the local fork answers, and a local `atSeq` is translated into the remote numbering first ([§12](#12-fork-the-host-cuts-the-branch)) |
| `workspace/pinSession`, `workspace/unpinSession` | local view | Pin order is a sidebar preference of the machine the user sits at; the remote user keeps their own set |
| `workspace/archiveSession`, `workspace/unarchiveSession` | forward | Sent to the owning host by `remote/archive.ts`, which replaces the registry's methods so the sidebar's own button routes; a host that can archive must also unarchive, or the mirror could never restore it |
| `session` (except `fork`) | delegate | The mirror's own transport for prompts and cancel. Two members differ and are adapted elsewhere rather than forwarded here: `rename` is sent to the owning host by `remote/rename.ts`, and `selectModel` stays local — the client's directory merge commits a pick through `POST /sessions/:id/model`, while the service method itself still checks *this* Host's model catalog ([limited-routing audit](session-mirror.md#the-gaps-this-table-does-not-cover)) |
| `terminal`, `workspaceFiles`, `fileReferences`, `skills`, `directoryPicker` | delegate | Adapted elsewhere ([§1](files-and-terminals.md#1-files), [§2](files-and-terminals.md#2-the-native-file-panel-and-why-one-interception-layer-is-enough), §11) or local by nature |
| `commands` | delegate | Forwarded by `remote/catalog.ts`, which replaces `list` and `execute` itself |
| `fileUploads` | delegate | The mirror forwards a prompt's *bytes* and lets the remote mint its own receipt, so a local upload is the right local answer |
| `userQuestions` | delegate | Questions reach the local card through the mirror's own host-API route; a local `answer` would resolve a wait this process does not hold |
| `actionCards` | delegate | A card action dispatches into the Agent that produced the card; the façade has no handler, so a click fails loudly |
| `agentPresets` | delegate | A draft chooses the preset the remote Session is created with, so it must stay local. A materialized mirror does not silently diverge: DSH's own registry refuses with `agent-preset/locked` once the Session has started a turn |
| `dynamicCordisRunner`, `sessionReferenceResolver`, `pluginRecommendations` | delegate | Agent-scoped reads and inspector actions on *this* Host's own composition; none of them carries Session state |
| `schedule` | delegate | Deliberately not adapted: `remote.schedule.*` is one host-global registry rather than Session-addressed state |

One entry is absent on purpose: `subagents.startActivation` is **not a wire endpoint** (the
`subagents` Remote face is `prompt` and `interruptByUser`), so a start cannot arrive through the
Gateway at all — the caller holds the live parent Agent in this process. It is intercepted on the
service instance instead, and `REQUIRED_SUBAGENT_METHODS` is where that intent is recorded; a
`forward` row here would claim a surface the Host does not expose.

**A forwarded child is a handle, not a Session.** A start creates a `SubagentActivation` on the host,
and that object has two verbs besides its identity. `result` is DSH's *computed* contract value — the
last non-empty assistant content, a staged `structured` payload, a stop reason decided at teardown —
so this side observes it (`GET …/subagents/:childId`) instead of folding it out of the mirrored log,
which is a sliding window and not what DSH computed. `dispose` closes *that activation*
(`POST …/dispose`); it is not a Session cancel, and the difference is visible: DSH refuses a cancel
for a child that already finished, while closing a finished activation is the legal release it
promises. Because the handle lives in the host process, a restart loses it — the answer is then
`subagent/unknown-child`, which the local side turns into `subagent/receipt-lost`: DSH's contract for
a lost capture is a rejected result, never a synthesized value. Only an agent that predates
`subagent.control` still falls back to a Session cancel, and only because such a host has no
activation to close.

Two properties of this table are load-bearing and both are tested:

- **A refusal is a named error.** Each one is a `LocalError` with the code `mirror/unsupported`,
  `retryable: false`, and its own `ui` key from `messages.ts`, so the text names the operation and says
  where to do it instead. A refusal a user cannot act on would be no better than the silent write it
  replaces. (DSH's gateway carries only an error's `message` across the Remote boundary, so the visible
  rejection today is that message; the `ui` key is what a client-side formatter localizes.)
- **An older agent and a disconnected host fail the same way.** Both mean the remote's state cannot be
  reached, so both **reject**: a write says the operation did not happen anywhere (`mirror/unsupported`
  with the existing "reinstall the agent" key), and a read reports the failure instead of answering an
  empty list. An earlier draft let an older agent fall back to the stock local implementation, which is
  the very divergence this classification exists to remove — a local goal banner and a confidently empty
  roster are exactly what a user would act on.

The runtime half of the classification is a warn line: `reportUnclassifiedNamespaces` reads this Host's
live `typert` registry, keeps the descriptors whose receiver is an Agent, and names any namespace the
table has never seen — so an Agent-addressed surface that appears in a later release announces itself
instead of defaulting to "local". A second line, `uncoveredEndpoints`, names an *operation* that appears
inside a namespace this table does cover, which is the same omission one level down. Session-addressed
and Client-only namespaces are not reported: they
cannot reach a mirror through the façade, and listing them would bury the one line that matters. The
test half pins the release's Agent-addressed inventory (`HOST_REMOTE_NAMESPACES`, derived from
`scope.context === 'agent'`) and fails when a name appears there without a policy.

### The gaps this table does not cover

This table classifies the **Remote namespaces**: what a mirrored Session reaches through the Host's
Typert Gateway. That is not the whole surface a mirror touches. The façade Agent lives in this
process, so any service that takes an `Agent` or `Session` and writes to it can be called *in
process*, without ever passing the Gateway — and a table of wire names can neither route those calls
nor prove them routed. A 2026-12 audit driven by the `subagents.startActivation` defect (a handoff
child was created locally, inherited the empty anchor, and died in `workingDirectory.set`) found the
surfaces below. The first four are closed by adapters in `remote/namespaces.ts` and the mirror; the
last two are recorded decisions.

- **A generation continuation now reaches the host.** `sessionController.prompt` treats an empty
  content array as "continue the current turn" (`dsh-api-session-controller/src/commands.ts`), and the
  mirror façade used to drop a message with no prompt parts. It forwards `continuation: true` instead,
  and the host answers `session/agent-busy` when there is nothing to continue — the refusal travels to
  the notice surface, because a retry that cannot happen has to say why.
- **`sessionTitle` no longer writes for a mirrored Session.** Its `session/event` listener fires on
  every replayed `user/message`; with no title recorded yet it appends `session/title` to *this*
  machine's log, and with a provider registered (the desktop composes one) it starts a generation
  through the *replayed* remote route. The mirror pins every title it sees — the replayed one and the
  fallback the service itself writes — with `sessionTitle.rename`, which is the service's own way to
  stand down: both paths short-circuit on a user-sourced title. The cost is one extra local
  `session/title` event per remote title change, discarded when the projection is rebuilt.
- **`sessionController.selectModel` is forwarded.** The stock method validated the pick against *this*
  Host's registry and then wrote this Host's default model; the client's directory merge hid that for
  the model picker only. A mirrored Session now sends the selection to `POST /sessions/:id/model`, and
  the replayed `model/selection` updates this side.
- **`userApproval.setPolicy` is forwarded.** It used to append `approval/policy` here and queue a
  notice with `agent.inject`, which the façade performs as a no-op. `POST /sessions/:id/approval`
  records it where the agent loop reads it, and the replayed event carries both the policy and its
  notice back.
- **`userQuestions.answer` is refused for a mirror.** A local answer validates its
  batch against this side's replayed copy of the question and then steers its reply
  into the façade — and that reply is an ordinary text prompt to the transport, so the
  host receives the answer JSON as a *user message* while its own question stays open,
  and the caller is told it succeeded. The bridge that forwarded the question
  (`hosts.answerQuestion` against the host's `/questions/answer`) is the only channel
  the host acts on.
- **The native file-manager family is refused for a host path.** `openWorkspacePath` verified a remote
  path through this Host's filesystem and handed it to this desktop's opener: either a `bad-request`
  naming a file this machine does not have, or — when the spelling happened to exist — the wrong
  machine's file. It now answers with a refusal naming the host, and `workspacePathApplications`
  offers no applications for such a path.
- **`workspaceChanges`' turn recorder still runs on replayed turns.** It subscribes to `session/event`
  itself and has no public seam; its `realpath` of the remote cwd fails once per turn and is logged.
  Nothing is written wrongly, so this is accepted noise rather than a defect.
- **On the client, the add-workspace entry now goes through DSH's directory-flow slots.** The sidebar
  header, the empty-state picker and every `workspace.picker` occurrence render whatever occupies
  `sidebar.workspaces.directoryFlow`, `conversation.hero.workspace.directoryFlow` and
  `workspace.picker.directoryFlow`, so occupying them covers every entry point in every language. The
  previous interception matched the button's translated label, which only ever knew two of DSH's eight
  locales. The click listener survives for one case the slot cannot cover — a composition where another
  plugin already holds the rank, so the trigger on screen was drawn by something else — and it matches
  `aria-keyshortcuts` first, then the `project-add` icon, then the translated label; the label layer
  logs a warning, because reaching it means one of the two structural signals moved.

## 4. Downward: prompts, model, cancel

`#sendPrompt` is the single exit that carries local input to the remote (`#sendPrompt` in `service.ts`):

1. Split text, images, and files with `promptParts`; both attachment kinds are read through the local
   attachments service as base64 (`#promptContent`).
2. Check the current `provider/model` against the remote model catalog and drop the selection first if
   it is not routable (`#selectionUnavailable`).
3. `POST /sessions/:id/prompt` with `mode`, `selection`, and `content`.
4. If the remote answers `session/model-unavailable`, **resend once without the selection** and
   remember that choice as unusable (the retry branch of `#sendPrompt`, `isSelectionRejection`).
5. On success, append the optimistic local user message to the session and record its `localSeq` (the
   tail of `#sendPrompt`).

Step 5 is what prevents a duplicated bubble: the replayed remote `user/message` consumes `pendingUsers`
and reuses the position of that local message instead of appending another (`appendRemoteEvent`).
Images, model selection, and sandbox mode each have their own local-event → remote-call bypass as well
(`#onLocalSessionEvent`). Each of those remote writes resumes a cold Session on the other side (see
[§5](#5-upward-sse-following-seq-mapping-and-gaps)), because the change the user made is a Session-log
fact and the log belongs to the process that runs the conversation.

That pairing key is **text plus an attachment signature**. A prompt carrying only an image or only a
file forwards `text: ''`, so comparing text alone left its entry unmatched and the replayed echo was
appended — one image, two bubbles. `attachmentSignature` describes each non-text part as
`type:mediaType:name`, in order, and both sides compute it with the same function: the forward side
over what `#promptContent` returned, the echo side over the replayed `content`. Only the kind, the
media type and the display name travel; a local attachment id and the bytes never do. The old
`text !== ''` guard could not simply be dropped — an empty entry would then claim the first empty-text
remote message whatever it carried, which is worse than the duplicate it fixed.

Text still decides when it is present: the exact match (`text` and signature) is tried first, then text
alone for a non-empty prompt. The remote may legitimately re-encode an image during prompt admission
(normalization chooses the media type) or sanitize a display name, and one drifted part must not turn
an ordinary `text + image` prompt into the duplicate bubble this matching exists to remove.

A bare attachment prompt has no text to fall back on, so a third tier compares the **ordered kinds**
of the non-text parts (`image`/`file`, media type and name excluded). Re-encoding hits it the same way
— the returned media type may differ — and without this tier one image becomes two bubbles. The kind
tier requires an identical kind sequence, so an image still cannot claim a file, and the empty-text
guard from the paragraph above still keeps an empty queue from claiming the first empty message.

### Attachments, and why a receipt cannot be forwarded

A local prompt's attachments are uploaded to this Host's `fileUploads` service the moment the user
picks them, and the resulting *receipt* is what a prompt normally cites. That receipt cannot cross the
tunnel: it is authority held against the exact `Session` object that received the upload, so the remote
resolves it through its own staging table and answers `FILE_NOT_STAGED`. `#promptContent` therefore
reads the bytes back from the local store and sends them inline as a `file` part; the remote agent
admits them into *its* store and mints a receipt of its own before the prompt enters its Agent
(`RemoteAgentService.promptSession`).

That admission happens *before* `sessionController.prompt`, which is the step that resumes a Session
nobody has opened yet. So at admit time a cold Session has no live Agent, and reading `ctx.agents.get()`
— a synchronous table lookup — answered `undefined`. The agent refused the whole prompt as
`session/not-live`, although the very next step would have woken it. Text prompts were unaffected
because they need no Agent until that same step, so "text works, files do not" read as an attachment
bug when it was a resolution-order one. Admission now goes through `fileUploads.uploadStream`, which
takes a Session id and resolves the Agent itself, resuming on a miss through the controller's
registered resolver. One path serves cold and warm Sessions alike.

Two bounds follow. An agent without `session.file-attachment` is refused before anything is sent — an
older agent would drop the part, and the local transcript would already show the message as accepted.
And a prompt body is capped at 12 MiB, so an inline file tops out just under 9 MiB once base64 is
applied; the plugin checks that itself so the failure names the file, not the wire size.

### Why a picked file is not always an attachment

The Desktop application does not upload every picked file. Its preload exposes a host-path bridge:

```js
// lib/preload-app.cjs — installed only under the `dsh-app:` protocol
electron.contextBridge.exposeInMainWorld("__DSH_HOST_PATHS__", {
  pathFor: (file) => electron.webUtils.getPathForFile(file),
})
```

and the composer prefers a path over an upload whenever that bridge answers:

```ts
// ui-conversation/src/client/apply.ts — addFiles
const path = bridge?.pathFor(file) ?? ''
if (path === '' || (!directory && isImageMediaType(file.type))) {
  uploads.push(file)          // image → real attachment
  continue
}
references.push({ source: 'reference', ref: formatFileMention({ path: relative, kind: 'file' }) })
                             // non-image → @ reference, never uploaded
```

So on the Desktop, **a non-image file becomes `@<path>` text and is never staged**, while an image
still uploads. In `dsh web` the bridge is absent, `path` is `''`, and every file takes the upload
branch — which is why the same action behaves differently in the two carriers, and why this failure
cannot be reproduced in a browser.

That text is harmless locally and useless remotely: `relativizeToCwd` strips the workspace root only
when the path is under it, and a mirrored Session's root is an empty local anchor, so the reference
usually survives as an absolute path naming a file on *this* machine.

`#resolveTextReferences` closes that gap, and it decides by **ownership rather than spelling**: a
reference that resolves to a mirrored workspace on that host, or that lies inside this Session's own
anchor root (`#isRemoteMenuPath`), came from the remote menu and is left as text — never stat-ed, never
refused, because only the remote can open it. Everything else is this machine's file: it is read
locally and forwarded as a `file` part, the same channel a picked attachment uses.

Three properties make it safe to run on every prompt:

- **The `@` prefix is required**, so prose containing `src/main/index.ts` or a bare `C:` is never read
  as a request. A test pins that.
- **The shape test comes last** (`isLocalAbsolutePath`): a drive-letter or UNC path anywhere, and `/…`
  only where this platform is POSIX — so a Windows client never mistakes a remote path for one of its
  own.
- **A local file it cannot read fails loudly**: `request/invalid` naming the path, rather than text the
  remote cannot open. A host without `session.file-attachment` refuses the same reference before
  anything is sent.

The rewritten text replaces `@<path>` with `[<name>]`, and `#sendPrompt` records that rewritten text on
the pending entry — the remote echoes it, and pairing is by text, so keeping the original there would
append the echo as a second bubble.

### How a refused prompt becomes visible

Raising an error is not the same as reporting one, and the difference cost a debugging round: a prompt
the mirror refused produced **no visible reaction at all**. The failure travelled

```text
#reportPromptError → ctx.emit('agent/error', …)
  → session-controller relays it → emit('api-session/error', …)
  → client Session.handleAgentError() → this.lastAgentError = message
  → ✗ no component renders lastAgentError
```

so a correct refusal looked like a message that simply vanished. (`promptError`, the neighbouring
field, *is* rendered by `InputBar`; `lastAgentError` is written and never read.)

The visible channel is the notice queue that the archive-failure path already used. `#queueNotice`
holds an entry in memory, `host/session/open/claim` hands it to the next heartbeat, and the page turns
it into a toast. `MirrorPromptFailedNotice` joins it carrying a `UiText` reference, so the client
localizes with the same `formatUiText` it uses for RPC failures and the `{path}` parameter survives the
trip — one mechanism instead of a bespoke kind per cause.

Every notice names its `localSessionId`, and the client shows one only while that Session is still the
one on screen. A prompt failure belongs to the conversation the user was in; reporting it against a
different transcript would blame the wrong thing, and interrupting someone who has moved on is not
worth it either.

A cause with no `LocalError.ui` — a dropped tunnel, a refused request — falls back to one generic
sentence. Raw host messages are never rendered: `messages.ts` states why, and the client owns the
wording.

### Why a mirror's Agent reports no model

`RemoteMirrorAgent.model.current()` returns `undefined`, and that is deliberate rather than an
omission. Local prompt admission asks `ctx.llm` about whatever that method returns in order to reject an
image prompt for a model without image input. For a `direct`-mode host the model exists only on the
remote, so resolution threw `LlmError NO_ADAPTER` — and admission wraps an unrecognized throw as
`session/agent-busy`, which is why a text prompt worked while any image prompt was rejected as "agent
busy". Returning `undefined` states the truth the contract already accommodates ("this Agent expresses
no local route"), and every consumer guards for it.

Nothing is lost by it. The composer's selectors read `modelDirectories`, which is fed by the remote
catalog through `installModelCatalogMerge`, and the forward path reads `RemoteMirrorService.selectionFor`
directly. Neither consults the Agent façade, so the model menu and the forwarded selection are
unaffected; `forwardedSelection` exposes the same answer for tests and diagnostics.

### The other direction: pulling an attachment a remote event references

A remote attachment arrives as a durable reference — `{ attachmentId: 'sha256:<64 hex>', mediaType,
bytes, width, height }` for an image, `{ attachmentId, name, bytes }` for a file — whose bytes live
only on the remote host, so a replayed reference alone cannot render anything. This is not only the
case of a user typing into the remote Session: `read_image` returns its picture inside a `tool/result`,
and an `assistant/message` may carry one later. `remote/attachments.ts` fills the gap for all of them:
`#syncEventAttachments` runs on **all three** arrival paths — the live stream, the snapshot replay and
the seed — and calls `POST /attachments/read` for each reference the local store does not already hold.

The reference is forwarded **exactly as the log carries it**, never rebuilt from a field list. That is a
correctness requirement rather than tidiness: the host's attachment store compares `mediaType`, `bytes`
and `width`/`height` against the object it reads and answers any disagreement with `ATTACHMENT_CORRUPT`,
which the agent can only report as an unreadable attachment. A projection that drops a field therefore
fails **every** image while every stored object is intact, and it fails in the shape of "the object was
pruned", which is why it stays quiet. The agent now refuses an incomplete reference with
`request/invalid` (400) instead, keeping a client bug a named warning rather than a degraded attachment.

What it looks at is `ATTACHMENT_BEARING_EVENTS` (`user/message`, `assistant/message`, `tool/result`)
plus a per-type accessor for the field that type keeps its blocks in, because the gate has to ask "can
this event carry a reference?" rather than "is it the one type that does today". The two spellings are
not interchangeable: a `user/message` *is* the message and keeps `content` on the payload, while an
`assistant/message` and a `tool/result` keep theirs under `message.content`. The old single-type gate is
why every remote `read_image` card stayed permanently blank — the same empty picture this module was
first written to fix, reached through a second door.

It is a prefetch, before the projection, and that ordering is load-bearing for the same reason it is for
the changed-files card: `HistoricalImageCache` deletes a failed entry and never retries, so a byte fetch
that started after the message became visible would leave that image blank for the life of the Session.

The pull reads through the raw agent client (`agentFor`), not through a reporting host-service forward.
This call is best-effort by design — every failure degrades to `missing` or a warning — and a reporting
forward would stamp `error.agentError` onto the host card before that decision, leaving a healthy host
showing a red line about an attachment nobody asked for. `remote/workspace-changes.ts` takes the same
route for the same reason.

The two kinds are stored differently on purpose:

| Kind | Local write | Why |
|---|---|---|
| file | `attachments.saveFile` | stored verbatim, so its id is the sha256 of the bytes — re-saving reproduces the very same reference, with no mapping table |
| image | verbatim publish at `objects/<sha256[0:2]>/<sha256>` | the id is the digest of an object that was *already* normalized remotely, so `saveImage` would re-encode it into a different digest and the reference would stop resolving |

Before asking the host, an image whose object is already at that path short-circuits — which is what
makes replaying a log on every launch cost nothing. That check is images only: a file resolves through a
per-name hard link beside its object, and only the store knows the name it sanitized, so answering
"already present" from the object alone could hand back a reference the transcript still cannot open.
Re-saving a file is idempotent anyway, because the store is content-addressed.

Both writes verify the digest before publishing, so a truncated transfer fails on arrival instead of
becoming an object that every later read rejects as corrupt. A host without `attachment.read` yields
`unsupported`, and a pruned object yields `missing`; either way the file card still draws from the
reference's `name` and `bytes`, and only the image degrades to a placeholder.

**The whole reference is the unit, and the wire says so.** Sending the fields a projection happened to
carry is not the same object: a reference that omits `width`/`height` is rejected by the host's
attachment store with `Stored attachment metadata does not match its reference.` even though the bytes
match. Measured on a real host against a stored 870×627 PNG (143 563 bytes, agent `1.2.0-dev`, DSH
`0.2.2-rc.5`): the incomplete reference answered `404` — the shape of a pruned object, while every byte
was intact — the complete one answered `200`, the bytes landed locally with a digest equal to the
reference id, and a second call answered `present`. So the reference travels **exactly as the log
carries it**, and the agent refuses an incomplete one with `request/invalid` before looking anything up
— a client bug must not read as "the object was pruned".

The tempting alternative is to treat a byte-length mismatch as a projection failure and record it: it is
wrong. `#noteSkipped` counts *events*, not attachments, so one drifted image would be reported as a
whole message that could not be replayed — and dropping the message to flag its image is worse than one
blank card. A mismatch degrades that attachment alone (`missing`) and the log keeps its event.

## 5. Upward: SSE following, seq mapping, and gaps

The read path has two streams at once plus one poll:

| Channel | Content | Purpose |
|---|---|---|
| `GET /sessions/:id/events?cursor=N` | Committed semantic events (SSE), first frame always `ready` | Appends into the local session, drives turn state |
| `GET /sessions/:id/assistant-events` | In-process dense token frames | Gives the local UI streaming output before commit |
| `GET /sessions/:id?limit=N` | Newest page | Cold sessions, stream repair, catch-up |

Following is textbook cursor advancement (`#followStream`):

```ts
if (event.seq < runtime.record.lastSeq) continue
if (event.seq !== runtime.record.lastSeq) {
  runtime.lastError = `remote event gap at ${event.seq}, mirror ${runtime.record.lastSeq}`
  return
}
this.#appendEvent(runtime, event)
runtime.record.lastSeq = event.seq + 1
```

A gap is not repaired by retrying; the stream **ends** and repair is handed to the next `#poll`'s
snapshot replay (`#replaySnapshot`). The same rule is implemented once on the remote side too
(`followLiveSession` in `packages/remote-agent/src/stream.ts`), where it subscribes before reading the
length so nothing appended in the window between snapshot and subscription is lost.

`#appendEvent` maintains three things (`#appendEvent` in `service.ts`): the local seq mapping table, the
running flag driven by `turn/start`/`turn/end`, and when the next queued prompt in the inbox is
released. A remote turn that ends as `aborted` clears the inbox; otherwise `#drainInbox` sends the next
queued input.

The drain is not the only caller. A queue item can outlive the process that created it, and the turn it
was queued during may be one the remote abandoned, one that went cold, or one that finished while this
side was closed — cases with no `turn/end` left to wait for. A mount reconciles the restored queue first
(dropping rows the log says were already delivered) and drains it, and a cold, fully-caught-up poll
drains it before it stops following. Without that second caller the row stayed exactly as the user saw
it: queued, deletable only through a refusal, and never sent.

The queue itself is read from the Session's `inbox` projection, never from an array owned by this
process. That is what makes the dock and the flush agree across a restart: the projection is folded from
the persisted splice events, so it is the only copy that outlives the process. A mutation whose splice the
log refuses is refused to the client rather than reported as applied, because the row would otherwise
stay on screen with nothing behind it.

### A hole in the log is written down, not skipped

Four states are distinguished, and only one of them is silent:

| State | Condition | What the mirror does |
|---|---|---|
| duplicate | `seq < lastSeq` | ignore — a reconnect replays the suffix |
| gap | `seq > lastSeq` | record the hole, then adopt the new sequence |
| skipped event | the local projection rejected one event | record which type, keep going |
| diverged | the snapshot's cursor is behind the mirrored log | stop following, keep the history |
| record behind | the transcript holds remote content past `localSeqAtLastSeq` | move the floor past it, record the hole |

A gap ends the **stream** (`#followStream`), and the repair is the next snapshot: `#replaySnapshot`
adopts the snapshot's sequence (`#adoptSnapshotSequence`) and rebuilds the seq mapping from it
(`#reconcileMapping`) rather than throwing. Throwing here used to make `#poll` replay the same snapshot
forever, reporting the same gap on every tick.

`#reconcileMapping` drops mapping entries the local log cannot vouch for, and deliberately **never**
lowers `lastSeq`. It used to, on the reasoning that a record claiming more progress than the mapping
could explain had recorded progress it never persisted — but `lastSeq` is the replay floor, so lowering
it appends history the transcript already holds, and appending is the one operation with no way back. A
window that proves *nothing* (a cold remote answering with no events, or one whose whole window is
headers and noise) was read as proof that `lastSeq` was unjustified, clamped it to 1, and the next poll
re-appended the entire remote log. Because DSH's goal fold latches its first strict error, a replayed
`goal/change` create then froze the local goal banner at "active" while the host had completed the goal,
and every later goal mutation was rejected there as a stale revision. Skipping events can be described
as a hole; duplicating them cannot be described at all, so the floor only ever moves forward.

`localSeqAtLastSeq` is the other half of that: the record also stores how long the local log was when
`lastSeq` last advanced, which is what lets a mount see that the transcript has grown past the record.
`#save()` is fail-soft, so a lost write leaves the two behind a log that kept going; when
`#transcriptBeyondRecord` finds remote content above that watermark, the floor moves past it and the
range is recorded as a hole instead of being replayed.

### The remote→local table is kept, not rebuilt

Two decisions need the table that maps a remote seq to its local node: a fork boundary (the client
names a local `turn/end`, the host cuts its own log) and a compaction checkpoint (whose `surfaceOp`
names a remote span that has to become local bounds). A re-attach has no runtime, so it used to rebuild
the table positionally — `local[i] ↔ remote[i]` over the same snapshot — which is only right while both
logs have the same length and order. They never do, and the failure is silent: the replacement deletes
the wrong history, or the fork lands on an unrelated event.

Records therefore carry the contiguous tail of the table they built (`replayWindow`,
`MIRROR_REPLAY_WINDOW` entries). Its durable home is the `mirror-windows.json` sidecar
(`windows-store.ts`), written by `#requestWindowsSave` through one in-flight write and one
trailing write that folds a burst — so unlike `lastSeq`, which stays in `mirrors.json` and is
written with the event that advanced it, the table can lag behind the log. That lag is safe for the
reason the rest of this section gives: the table is a claim to be checked before use, never a fact
taken on trust.

`#restoredMapping` accepts it only after checking each pair against both logs — the remote event type
at that remote seq, and the local event type at the local seq it claims — and shrinks it to what the
snapshot window can still prove. One mismatch discards the whole table.

A restored table covers a range, not the whole log, and every consumer respects that: `runtime.replayWindow`
makes `#spanInsideWindow` drop a replacement whose span reaches outside it (the intersection rule would
otherwise replace only part of a compacted span, leaving the messages visible beside their summary), and
`#remoteBoundaryFor` refuses a cut below it rather than approximating one. Dropping a checkpoint and
refusing a fork are both worse than working, and both far better than silently rewriting the wrong
messages.

Every hole is recorded rather than lost: a `plugin:dsh-waypoint/log-gap` record in the local Session log
carrying `{ reason: 'gap' | 'event-skipped' | 'diverged' | 'record-behind', fromSeq, toSeq }`, written by
`#noteGap`, `#noteSkipped` and `#appendPlaceholder` (which falls back to a warning when a test double
cannot take a plugin record). A projection that throws on one event is recorded as `event-skipped` with
its type, because a message that silently vanished is indistinguishable from a model that never sent
one.

`#noteProjection` covers the opposite failure: an event that advanced `lastSeq` without appending
anything locally. Nothing else in the pipeline can see that, and a mirror that quietly falls behind
looks exactly like a quiet remote — so it is a warning with the event type and the local seq.

Divergence is the one case that stops the mirror. If the remote's cursor moved behind what was already
mirrored **and** the snapshot's own tail is behind it too, the log is a different history under the same
id; `#detectDivergence` sets `runtime.diverged`, aborts both streams, marks the runtime stopped and
appends a `diverged` record. Overwriting local history to match is the one thing it must not do.

Two remote-failure cases are worth remembering separately:

- **A cold session cannot be followed.** The remote `assertCanFollow` only accepts a session that is
  live in memory (`session/not-live`), so the mirror catches up on a finished session by polling only and
  stops once it is caught up (`#poll`).
- **A cold session can still be written.** Following needs the in-memory log; appending to it does not,
  because the remote resumes first. Every write the mirror forwards — a prompt, a model selection, a
  sandbox mode, a command such as `/permission <preset>` — therefore reaches a Session whose Agent was
  unloaded, which is the ordinary state after a remote restart. This distinction was learned the hard
  way: `/commands/execute` and `/sessions/:id/sandbox` used to refuse cold Sessions while their sibling
  writes resumed them, so switching a mirrored Session's permission preset did nothing on either side
  (the local composer had already submitted the line, and the remote never ran it).
- **A remote restart mid-turn leaves a turn with no `turn/end`.** `#closeAbandonedTurn` synthesizes an
  `aborted/disposed` `turn/end` from the local `turnBoundary` projection; without it the mirror would
  believe it is running forever, and every later prompt would queue into the inbox without following
  again (`#closeAbandonedTurn` in `service.ts`, `abandonedTurnEnd` in `src/mirror/recovery.ts`).

### What one mirror costs to follow

A mounted Session is cheap but not free, and its three costs are bounded in three different places.

**Time**: one `setTimeout` per mounted Session, re-armed from the end of every poll at `mirrorPollMs`
(1.5 s by default; `pollDelayMs` doubles it while a host keeps failing, up to half a minute). It stops on
its own — a cold Session that is fully caught up sets `runtime.stopped` and is never scheduled again — so
finished Sessions in a sidebar cost nothing while the process runs.

**Concurrency**: every timer callback used to open its own `snapshot` request, so N Sessions on one host
were N reads at the same instant down one SSH tunnel; the congestion then showed up as timeouts, backoff,
and a mirror that looked stuck rather than busy. `PollGate` (`packages/local-plugin/src/mirror/poll-gate.ts`)
queues them FIFO behind a process-wide ceiling, `MAX_CONCURRENT_POLLS` (4). The limit is per process and
not per host: the tunnel is per host, but the event loop and the remote's own log reads are shared, and
four lanes drain a queue of dozens well inside one interval. `#schedule` is the only caller, so `advance()`
— the on-demand path `sync()` and the tests use — deliberately runs outside the queue.

**Memory**: a poll's snapshot is one page of at most `mirrorMaxEvents` (default 2 000), and the replay
table — the only part of a record that grows — does not live in `mirrors.json`. It is written to the
`mirror-windows.json` sidecar (`packages/local-plugin/src/mirror/windows-store.ts`), at most
`MIRROR_REPLAY_WINDOW` (512) pairs per Session. A stale or missing sidecar is safe by construction: it
only shrinks the span `#restoredMapping` can prove, and a range it cannot prove is refused with "open the
Session and try again" rather than guessed. `lastSeq` stays in `mirrors.json`, written with the event that
advanced it, so how far the mirror has got never depends on the sidecar.

## 6. Approvals: the prompt is local, the decision goes back

The remote agent catches DSH's `approval/request` waterfall with `{ prepend: true }`
(`#bindApprovals` in `packages/remote-agent/src/service.ts`) — it must prepend, because
`dsh-api-remotes` listens to the same waterfall and would otherwise claim the decision, leaving the
local UI never seeing the confirmation. The request is replayed to the local side as SSE on
`GET /approvals/events`, where it runs through the local `approval/request` waterfall again, and finally
`POST /approvals/answer` (`#ensureApprovalStream` in `service.ts`, `streamApprovals` in
`packages/remote-agent/src/http.ts`).

One easily misread detail: **it only prompts while the user is looking at that session.** The plugin
uses the client's 500 ms `host/session/open/claim` request as a visibility heartbeat (the poll in
`apply` in `packages/local-plugin/src/client/index.tsx`), and the server keeps a 5-second window
(`VISIBLE_SESSION_TTL_MS`, `reportVisibleSession` in `service.ts`); while the session is not visible the
request is queued and dispatched once it is opened. This is not laziness — it avoids dumping a dozen
historical approvals onto the screen after one reconnect.

## 7. Questions: the same bridge, one different decision

`ask_user_question` needs the same treatment as an approval and gets it the same way: the remote
agent prepends a listener to DSH's `user-questions/request` waterfall (`#bindQuestions`), replays the
pending set over `GET /questions/events`, and the local side rebuilds the waterfall through
`scopeTarget(runtime.agent, runtime.agent)` before posting the outcome to `POST /questions/answer`
(`#ensureQuestionStream` / `#dispatchQuestion` in `service.ts`, `streamQuestions` in
`packages/remote-agent/src/http.ts`). Why the rebuild rather than a forward is §6's reason twice
over: `dsh-api-remotes` owns the forwarding to a browser, but only for a request carrying its scoped
Agent, and that Agent is the local façade, which only this side can supply.

Two rules have no approval analogue.

**The stream's existence is the claim.** Before claiming, the agent checks whether any question
stream is attached (`hasQuestionSubscriber`). Without one it calls `next()` and the remote Web UI
answers as it always did. An approval can afford to claim and resolve `unavailable` — that reads as a
refusal — but a question resolves into a **tool result the model acts on**, so "nobody was listening"
must never become "the user declined".

**Delegation is a third outcome.** `delegated` says no local mirror can show this question (the
workspace was removed, or no Session is mounted), so the remote should fall through to its own UI.
The local side sends it instead of `cancelled` for exactly that case, and the remote maps it straight
to `next()`.

Three smaller decisions follow from the same shape:

- **No `wait` on the wire.** Only the call id travels. A `timed: true` wait would have the local card
  attach to a foreground wait stream owned by *this* Host's `userQuestions` service, which has never
  heard of a remote call, so the countdown stays remote and the card renders as blocking.
- **Neither seam has a clock by default.** `questionTimeoutMs` and `approvalTimeoutMs` both default to
  `0`, meaning wait indefinitely, because neither `dsh-user-questions` nor `dsh-user-approval` contains
  a timer: their vocabulary is about *who* answered, not how long they took, and `unavailable` means
  "no answerer was reachable". A deployment may opt into a bound. An expiry is not a user decision, and
  the wire says so: DSH's own timed wait closes with `ASK_TIMED_OUT`, which is what tells DSH the call
  may still be answered as a late reply, while a *blocking* ask that `questionTimeoutMs` bounded reports
  `ASK_CANCELLED` — it has no late-reply path, and reporting it as timed out would promise one. Either
  way the record is retired rather than kept, because a card that accepts an answer nobody can deliver
  is worse than one that explains itself. An approval's expiry answers `unavailable`, which is the
  truthful vocabulary for it.
- **An expiry never fabricates an answer.** Returning an empty batch would tell the model the user
  skipped the question, which is a different fact again.

**An expiry is replayed, not lost.** The expiry is one-shot and the pending record is deleted with it,
so a bridge that reconnects after the window closed would otherwise learn nothing: `questionRequests()`
no longer replays the question, and the live event had no listener. The agent therefore keeps a bounded
tombstone (`#expiredQuestions`, fifteen minutes and 64 entries) and `streamQuestions` replays
`questionExpiries()` right after subscribing — subscribed first so an expiry landing in between is not
lost, replayed second so a reconnect still gets it. The mirror's `#expireQuestion` then closes the card,
or drops the question from its queue when no client has seen it yet. A duplicate is inert: the mirror
ignores an id it has no card for.

**A restart is the state the tombstone cannot cover.** The tombstone map is in memory too, so an agent
restart empties it together with the pending table, and a disconnect longer than its TTL outlives it.
In both states the next stream replays neither a `request` nor an `expired` for that question, and a
card left over from the previous stream waits for an answer nobody will read. So `streamQuestions` ends
its replay with a `snapshot` frame naming the ids it still holds — written **after** the tombstones,
which is why a window that closed while the bridge was away is still closed by its own frame, with the
remote's sentence, and only the silent losses reach the reconciliation. The mirror's
`#reconcileQuestions` aborts those cards after marking them gone, for the same reason an expiry does:
the abort path reports `cancelled` otherwise, which tells the model a human declined a question the
remote never got an answer for. Queued questions for that host are dropped with them, so a later flush
does not open a card the remote cannot accept. An agent that predates the frame writes none, and the
mirror keeps the tombstone-only behaviour it had.
- **A partial batch is rejected.** `assertCompleteBatch` requires each question exactly once, which
  only the owner of the asked questions can check; the gateway validated the shape, not the
  correspondence to this call.

### The anchor, and why a timed mirror needs one

Two mechanisms only run if the Session log declares the **timed** `ask_user_question` schema — one
that carries a `timeout` parameter:

- DSH's `userQuestions` projection ignores every `tool/call` until a `request/header` declares it
  (`if (!fold.timed) return fold`), so without it the fold stays empty and no `continued` row ever
  appears.
- `askTimed` is only reachable through that schema.

A mirrored Session almost never contains that header: the seed is a truncated tail capped by
`mirrorMaxEvents`, while the header sits at the start of the conversation. Replaying the remote
header verbatim is not the fix either — a local `request/header` describes the tools *this* Session's
model can call, and no local model runs the remote's tools.

So the mirror writes its own anchor (`declaresTimedQuestions` / `localQuestionHeader` in
`src/mirror/service.ts`): when the snapshot window proves the remote asked timed questions, one local
`request/header` is seeded ahead of every replayed event, listing **only** `ask_user_question`. Remote
headers are stripped from the seed in both cases, for the same reason `toWireEvent` drops
`developer/message` tool-change blocks. A window with no header at all is not evidence of a timed
tool, so nothing is invented — the mirror simply keeps its previous behaviour.

With the anchor in place, the remote's pending `tool/result` folds the call to `continued`, the
projection publishes it, and the local card renders the state DSH already supports: `waitState:
'continued'`, no countdown (`countdown` is `undefined` without a deadline, by design).

### When the window closes

`askTimed` returns `{ pending: true }` to the model and the turn continues, while the Session projection
keeps the call as `continued`. The question is nominally still answerable, but not through this bridge,
and the reason is a DSH constraint rather than a gap here: `userQuestions.answer()` — the documented
late-reply path — requires the exact live `Agent` that asked (`agents.get(agent.id) !== agent` rejects
it with `CALLER_NOT_LIVE`), and that instance is unregistered once the turn ends. An answer submitted
afterwards therefore cannot reach the model.

The bridge says so instead of accepting it. On expiry the agent emits an `expired` frame carrying the
question id and drops its record; the local side aborts that card's wait, so the composer clears with
the reason rather than offering an input whose submission would be rejected. Both sides forget the
question at the same moment, which keeps a late submission honest: it fails as `not pending` instead of
being silently swallowed.

Verified against a real host by configuring its `tool-ask-user` row with `mode: timed, timeout: 15`:
the tool result becomes `{ pending: true }`, the turn completes, and the local card closes. Answering
inside the window still delivers normally — the only difference is the `callId` the request carries,
which the blocking schema never supplies.

Turning that on for a host is deliberately not a setting. The row lives inside an agent preset, and a
profile patch replaces a preset's whole `plugins` list rather than merging one row, so supporting it
would make this plugin responsible for mirroring DSH's tool table on every release. A host whose
operator wants it can edit that preset directly — after turning off automatic deployment for that host,
which is what keeps the edit from being reverted.

`intent` is copied verbatim in both directions. It names a presentation the *asking* host chose, and
DSH's own rule is that a tag a UI does not recognise falls back to the generic option list, so
dropping an unknown one would make version skew silently change the card.

## 8. Archive: one decision, two logs

Archiving a mirrored Session has to reach the remote Session, and restoring it has to come back the
same way. Both halves are installed together, for a reason that is easy to miss.

**Why one direction alone is a bug.** DSH's `ArchivedSessionGate`
(`@deepseek-ai/dsh-api-session-controller`, `archived-session-gate.ts`) rejects every `agent/pre-step`
of an archived Session until it is unarchived. A remote archived by a plugin that cannot restore it
would therefore leave a mirror that opens fine, shows its history, and silently refuses to answer —
the worst possible outcome, because nothing tells the user why. So the plugin only forwards an archive
to a host whose agent advertises **both** `session.archive` and `session.unarchive`
(`canArchiveRemote` in `src/mirror/service.ts`). An agent one feature behind keeps the pre-fix
behaviour: archive locally only.

**Where the interception sits.** The sidebar's Archive/Unarchive actions resolve through the Host's
`workspaceRegistry.archiveSession` / `unarchiveSession`, so `installRemoteSessionArchive`
(`src/remote/archive.ts`) replaces those two methods on the live service instance — the same one-layer
interposition `remote/files.ts` documents, and for the same reason: a browser-side adapter cannot see
that resolution. Ordering differs per direction on purpose:

- **Archive**: local write first, then the remote. DSH itself archives before stopping, and the
  sidebar must be consistent even if the remote call fails.
- **Unarchive**: remote first, then the local, and the mirror's façade last. If the remote cannot be
  restored the local Session stays archived and the action reports an error — never a
  restored-but-dead conversation.

That ordering makes the two directions fail in opposite ways, deliberately. Archiving is
**fail-open**: a failed remote archive still leaves the row hidden, and the sync pass keeps it from
coming back. Unarchiving is **fail-closed**, for the reason above. Because fail-open would otherwise be
silent, a failed remote archive is queued as a `remoteArchiveFailed` notice and delivered on the next
`host/session/open/claim` heartbeat, which the client already polls twice a second; the client renders
it as a toast naming the consequence (the remote Session is still running and still listed). Notices are
memory-only, delivered once, and capped, so a burst of failures cannot become a wall of toasts — and
nothing retries the archive afterwards, which is exactly why the user has to be told.

**Restoring has to restore the Agent too.** A mirrored Session carries no persisted log: `#ensureMirrorOnce`
seeds it in memory from the remote snapshot, and only `dsh-agent-loop` ever opens a persistence handle, so
the `sessions.create` that builds a mirror writes nothing DSH could resume later (`#sessions.flush` only
dispatches to listeners, and the JSONL backend holds a handle only for Sessions it opened itself). The
façade Agent this plugin registers is therefore the *only* thing that answers `agents.get` for a mirror —
and archiving detaches it (`#stopRuntime`, before the remote call). So unarchiving calls `remountMirror`
before it resolves, and `reportVisibleSession` retries the mount whenever a client switches to a mirror
that has none — the one repair path that does not run inside `#syncHost`, so a pass that dies elsewhere
cannot starve it. Without it, the restored row opens onto `resume failed … SessionPersistenceNotFoundError`,
which reads like lost history and is not.

**Distinguishing the plugin's own archive work.** The plugin archives and unarchives local Sessions for
its own cleanup — a removed workspace, a pruned subagent mirror, a test-hidden mirror, an abandoned
promotion, and the unarchive sweep a workspace re-add performs — and none of that may touch the remote.
`stopActivity` cannot express the difference: `#archive` always passes `true`, so a flag read at the
interposer could not tell the two apart. The intent travels as a marker instead: `#archive` and the
restore path register the id in `#localOnlyArchives` / `#localOnlyUnarchives` for the duration of the
call, and the interposer reads `isLocalOnlyArchive` / `isLocalOnlyUnarchive` synchronously.

**One ordering hazard worth naming.** A workspace can be removed and re-added faster than the removal's
archive loop finishes. The removal's archive then lands *after* the re-add's unarchive and leaves the
restored mirrors archived, so they never remount — a bug that only appears once both directions exist.
`#retireWorkspace` publishes its in-flight work in `#retirements`, keyed by host and anchor, and
`#restoreWorkspace` awaits that entry before unarchiving.

**Why an archived mirror does not come back.** The remote catalog still lists an archived Session, so
reconciliation would rebuild its projection on every launch. `#syncHost` reads
`workspaceRegistry.archivedSessionIds` once per pass and skips any Session whose mirror record points at
an archived local Session (`#archivedMirror`). Nothing is deleted: the record and the in-memory
projection stay, so unarchiving restores the conversation, and old records archived before this
behaviour existed need no migration — they are simply left alone. What a restored record does need is
its Agent (above), because there is no log to rebuild it from.

**One failing Session does not stop the pass.** Each Session is mirrored inside `#mirrorOne`'s own
failure boundary, so a rejected snapshot — an archived remote, an agent error, a poison event — skips
that Session and leaves the rest of the catalog mirrored, with one warning per pass naming what was
skipped. Without that boundary the first failure left every Session listed after it unmounted for as
long as it stayed broken.

## 9. Compaction: how the card is rebuilt

`/compact` in a mirrored Session used to render its command row and no compaction card. The card is
now rebuilt from replayed evidence; this section records what had to change and what still does not
cross.

**What a compaction transaction looks like remotely.** `compaction-basic` writes five events: a
`compaction/start` lock, a `compaction/summary` carrying the summary text and token accounting, a
`user/message` whose `surfaceOp` is `{ op: 'replace', startSeq, endSeq }` covering the compacted span
and whose `source.kind` is `'compact-checkpoint'`, then `compaction/end`. The chat command node reads
that replacement message through `compactSource` to build the card, and the settlement's
`sourceEventSeq` points at the summary.

**What crosses, and what does not.**

| Remote event | Local | Why |
|---|---|---|
| `compaction/start`, `compaction/end` | dropped | They are the *remote* compaction lock. A local copy would imply a transaction this log cannot run. |
| `compaction/summary` | replayed, `rawOutput` reduced to its `reasoning` blocks | `summary` already *is* the text: the default backend projects `rawOutput` onto its text blocks. The blocks it drops are the ones worth forwarding, and only `reasoning` has a reader — the trajectory panel draws the compaction's thinking from it. When no reasoning survives, `rawOutput` and its `llmStreamCall` discriminator both go, because a summary claiming a stream call with no output is the shape the format validator rejects. |
| the checkpoint `user/message` | replayed as a replacement | It is a real surface replacement, not injection. The old rule — `source.kind !== 'user'` ⇒ drop — was written for `runtime-context.ts`, which injects with the *same* `surfaceOp` shape, and it caught the checkpoint with it. |
| injected context (instructions, runtime context, skill catalog) | dropped | Unchanged. They would corrupt the local prompts' provenance. |

**The span is computed in local numbering.** `remapRemoteEvent` translates `sourceEventSeqs`, and
`localSpan` writes the replacement's bounds — a remote range means nothing to a local surface
projection.

**Why the span is an intersection, not an endpoint pair.** A remote compaction range is a span of the
remote surface, and its endpoints are ordinary surface events — including the injected messages a
mirror does not reproduce. Requiring both endpoints to be mapped would drop the card whenever a
compaction happened to cut at one, which is a common boundary rather than a corner case. So the shadow
is taken over the mapped events *inside* the range. A disjoint range means the mirror holds none of
that history, and only then is the checkpoint dropped rather than appended — appending it would make
`compactSource` stop recognising it while the message node started rendering the summary as an ordinary
user bubble, which is worse than the command row alone.

**Seed versus streaming.** A snapshot window may start in the middle of a replacement chain, so
`toSeedEvent` appends every replacement — except a checkpoint, which would then stop being a
replacement. A checkpoint whose span the window still holds is placed; one whose span it lost is
dropped, so a mirror opened long after the compaction shows the command row. The streaming path
(`#appendEvent`) is the one a live `/compact` takes, and it places the checkpoint from the runtime's map.

## 10. Rename: the title belongs to the Session that owns it

`sessionController.rename` appends `session/title` to the Session the controller holds, and for a mirror
that is the local copy: the sidebar changes at once, the remote Web UI keeps the old name, and the rename
survives only until the local log is rebuilt — re-adding the workspace, a pruned mirror, or another
machine all bring the remote's title back. Nothing looks wrong, which is why it goes unnoticed: the
projection really does change.

`installRemoteSessionRename` (`src/remote/rename.ts`) replaces `sessionController.rename` on the live
instance, the same one-layer interposition §8 describes for archiving and [§2](files-and-terminals.md#2-the-native-file-panel-and-why-one-interception-layer-is-enough) for files. The rename
action resolves through that method, so no client adapter could see it.

**The order is the reverse of archive, deliberately.** Archiving writes locally first because hiding a row
is fail-open — the sync pass keeps an archived mirror from coming back even when the remote call failed.
A rename has no such repair: a local write is exactly what makes the sidebar change, so writing first
would leave two logs permanently disagreeing after a refusal, and the local title is the copy that gets
lost anyway. Renaming is cheap to retry and hides nothing, so there is no reason to prefer local
consistency over an honest failure. The forwarded call is therefore the only write: the remote appends
`session/title`, the mirror replays it (it is not in `isMirrorNoise`, and `mirror-lifecycle.test.ts` pins
that), and the projection converges from the event. A second local writer would be overwritten by the
next replayed event, so the rename would silently revert.

**Nothing is written locally before the remote call, including validation.** A title the title service
would refuse has to be refused before it enters the tunnel, but the service exposes no validate-only
path — `rename` is the only entry that applies its rules and it also appends the event this interposer
exists to avoid. The emptiness rule is therefore copied into the interposer, with a TODO naming its
eventual replacement. The byte cap is *not* copied: the service truncates to it rather than rejecting, and
the cap is configuration the plugin cannot read off the service, so any local copy would be a guess that
disagreed with the host. Over-long titles travel unchanged and are truncated where they are stored. The
refusal is raised as `session/title-invalid` with a structurally-built Remote failure, so the browser
reports the same code and sentence whether the refusal came from this machine or the host.

**Drafts are the exception, and they are local on purpose.** A blank mirror has no remote Session until
the first prompt, so there is nothing to rename there and the local write is correct. `#materializeBlankOnce`
then hands the title over once the Session exists — after creation, before the first prompt is forwarded —
so the name the user typed survives into the conversation. That hand-off is best effort: a refused title
must not cost the user the message that created the Session. It is not silent either: the failure queues
a `mirrorRenameFailed` notice, because what the refused rename lost is the *pin*, and the sidebar name
will drift back once the remote auto-titles the Session.

**An agent without `session.rename` keeps the pre-fix behaviour** and logs it at debug. Unlike archive,
this fallback is not a refusal: an archived remote without a way back cannot run a model step, while a
title that stays local costs only the name's persistence.

## 11. The `/` menu: commands and skills come from the remote composition

A mirrored Session's `/` menu is composed by the **remote** Agent, and the reason is structural. The
browser reads the catalog through `ctx.remote.commands.list(sessionId)` and `ctx.remote.skills.list`,
both of which resolve to **local** Host services backed by scoped registry layers
(`ScopedLayers.merge` in `@deepseek-ai/dsh-scope`). A mirror façade Agent joins no preset generation
(§3), and the Web surface keeps `command-goal`, `command-compact`, `plan-mode` and `skill-filesystem`
off the host plane so only a preset mounts them — so those layers hold nothing for a mirror.

The registrations exist only inside the remote Agent's composition, which is exactly what
`installRemoteCatalog` (`src/remote/catalog.ts`) forwards to. The adapter replaces three instance
methods, and it can do so for the reason [§2](files-and-terminals.md#2-the-native-file-panel-and-why-one-interception-layer-is-enough) already states: the Typert Gateway resolves a Remote
method per call, so an own property on the service instance shadows the prototype implementation for
every caller.

| Patched method | Mirror behaviour |
|---|---|
| `commands.list(agent)` | `POST /catalog/commands` for the address `mirrors.catalogAddressFor(sessionId)` returns |
| `commands.execute(agent, line, attachments, signal)` | `POST /commands/execute`, then the settled `{commandId, result}` |
| `sessionSkillCatalog.list({sessionId}, signal)` | `POST /catalog/skills` |

`commands.list`'s parameter is nominally an `Agent`, but only its `id` is read: the decision is a mirror
lookup, not an identity comparison.

**Two addressing modes, and one asymmetry.** A materialized mirror names its remote Session, and the
remote derives the cwd and preset from its own observation — the same source `SessionSkillCatalog` uses
for the local answer, so the two catalogs cannot disagree about project roots. A **draft** mirror names
its preset and the remote root instead, and the remote resolves that preset's standing composition
through `agentPresets.acquireScope` *without creating anything*: opening a `/` menu must not create a
Session on the other machine. Execution is the exception — `commands.execute` appends the
`command/run`/`command/done` lifecycle to the Session, so `remoteSessionForCommand` materializes the
draft first, which is the same act as sending its first message.

**Execution really happens remotely.** The remote runs its own definition and writes the lifecycle into
its own log; both events return through §5 and `dsh-client-ui-chat`'s command node renders them, so
the local side synthesizes nothing. Two local rules apply:

- `export` and `feedback` are refused for a **materialized** mirror. Both act on the Session log,
  and this side's copy is a projection with no persisted log behind it: `/export`'s browser half
  downloads by the **local** session id from a route that reads persistence (`session not found` for
  a seeded mirror), and a `feedback/record` here would never reach the remote and would vanish on
  the next rebuild. The refusal names the remote DSH web UI; the browser half also intercepts the
  header menu's Download and Feedback items and the bare `/feedback` dialog. A draft's log is still
  this machine's, so both keep working there.
- A `command/done`'s `sourceEventSeq` is in the *remote* numbering, and the command node adopts it as
  the event it follows, so `remapRemoteEvent` rewrites it into this log and drops it when the target is
  unknown (`commandDoneData` in `mirror/service.ts`). Passing it through unchanged made a command cite
  whatever local event happened to carry that seq.

**Attachments take the prompt's route.** A command attachment is the same problem §4 describes: an
image already arrives as base64, while a `file` is a receipt that cannot cross machines, so the bytes
travel and the remote re-stages them with its own receipt before `commands.execute` sees them.

**What degrades, and how.** A remote agent without `session.catalog` leaves all three methods
answering locally — the old behaviour, not an empty menu or an error. Without `session.command`,
execution delegates, so every command except `/export` and `/feedback` degrades to plain-text prompt
behaviour; those two are still refused before the capability gate, because the wrong log is a local
fact rather than a negotiation. `mirrorRemoteCatalog: false` disables forwarding entirely, with the
same exception. A failed catalog read also falls back rather than turning a discovery surface into
an error popup.

## 12. Fork: the host cuts the branch

A fork is not a copy of a log. DSH's `session/fork`
(`@deepseek-ai/dsh-api-session-controller`) reads the source prefix, closes the cut with synthetic
`forked` turn/step endings, composes the **source Session's preset on the host that owns it**, creates
the child in that host's Agent registry, and attaches it to the source Session's workspace. It returns
only the child's id.

That is why the stock implementation cannot serve a mirror. It cuts `buildForkSeed(source.events,
boundary)` out of the *local replay*: the child would carry this machine's seq numbers, no remote
Session behind them, no remote preset composition, and this machine's anchor as its working directory.
It would look like a successful fork and could never run a turn. `session/fork` was therefore refused
until the route existed; it now travels (`installMirroredSessionFork` → `forwardFork` →
`POST /sessions/:id/fork`), and `session/fork` is `forward` in the policy table.

**The reply is a local id.** The host answers with the remote child; `forwardFork` calls
`ensureRemoteSession(hostId, childId)` and answers the local mirror's id. The client opens *that* id
(`ctx.uiWorkspace.openSession` in `dsh-client-ui-chat`), and the sidebar row is the ordinary mirrored
row in the source's mirrored workspace. Answering the remote id instead would hand the browser a
Session nothing on this machine can resolve. If the child cannot be mirrored — a workspace this side
hides or has removed — the fork has still happened, so the failure names the branch and says it is
available in the remote UI (`error.mirrorForkFailed`); it never invents a local id.

**The boundary needs translating, exactly.** Three entry points exist and only the chat's passes a
boundary: the sidebar's session-row menu (`ForkSessionInjected`, `menu.fork`) and the `session.fork`
shortcut fork at whatever the host considers the latest completed turn, while the chat turn footer
("branch from here") passes the seq of a local `turn/end`. That seq is exact **in the projection's
numbering**, and the host cuts **its own** log: mirror seeds drop events (`request/header`, mirror
noise such as `agent/inbox/spliced`) and inject local ones (the question anchor, optimistic queue
messages), so the numbers differ. `#remoteBoundaryFor` translates through the runtime's
`remoteToLocalSeq`, which is the authority, and the answer is determined — no guessing:

- **Exact** — the requested local seq is where remote events landed: the largest of them answers, so
  a point standing for several events includes all of them.
- **Last visible** — the point is local-only, which one real path produces: the synthetic `turn/end`
  `mirror/recovery.ts` writes when the host abandoned a turn. The greatest remote seq positioned
  *below* the request answers, i.e. "the last remote event this projection had shown". The host
  supports that cut: a boundary inside an open turn is closed with synthetic `forked` closers by
  `buildForkSeed`, which is part of its contract rather than a degradation.
- **Refuse** — nothing is mapped at or below the request, or the mirror is not mounted so the table
  cannot be read. Forwarding a number from another numbering space could land on an unrelated event
  or fail with a misleading "event N does not exist", so the fork is refused
  (`mirror/unsupported`) and nothing is cut. No UI path reaches this.

A request with **no** boundary stays without one, so the host applies its own "latest completed turn"
rule.

**A draft delegates.** A draft mirror has no remote Session, and its log is genuinely this machine's
(§4, §11), so `forwardFork` answers `undefined` and the stock controller runs. In practice DSH refuses
that fork for want of a completed turn, which is the same answer a local empty Session gets; the point
is that no remote Session is created merely to be refused. This is a deliberate, optional-to-improve
limitation: a draft could say "send one message first" instead, and that would be a copy change, not a
correctness one.

**What degrades, and how.** An agent without `session.fork` is refused like a disconnected host
(`error.agentOutdated`, "reinstall the agent"), never delegated: the delegation is the empty child this
section exists to remove.

A refused cut arrives as one of **two** codes, and they are not interchangeable because the browser
branches on them (`SessionForkError.rpcError.code`): `session/migration-required` raises the sidebar's
"open the source Session to finish migrating, then fork" notice **with that Session as an action**,
while `session/fork-unavailable` only reports the missing completed turn in the shortcut path. The
Host Gateway keeps a code only for an error carrying the structured `isDSHRemoteError` marker, so
`forwardFork` re-raises both in that shape (`forkRefusalFor`, the same mechanism `remote/rename.ts`
uses for a rejected title) instead of rethrowing the raw protocol error, which would arrive as
`gateway/internal` and silently swallow the actionable case. The chat footer's own failure path stays
silent by DSH's design ("fork or child-title failure leaves the source view unchanged"), so the local
log records the host and the reason.
