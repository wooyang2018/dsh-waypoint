/**
 * Wire value shapes. Everything here is JSON-safe and free of DSH imports so
 * the same declarations can be consumed by the host plugin, the installer,
 * tests, and (type-only) the browser bundle.
 *
 * @module @dsh-waypoint/protocol/types
 */

import type { RemoteGoalActivation, RemoteSessionPending } from './session-state.ts'

/** JSON primitive. */
export type JsonPrimitive = string | number | boolean | null

/** JSON value accepted by the wire protocol. */
export type JsonValue = JsonPrimitive | JsonValue[] | { readonly [key: string]: JsonValue }

/** Capability names advertised by an agent during health negotiation. */
export type AgentCapability =
  | 'health'
  | 'host.info'
  | 'workspace.list'
  | 'workspace.create'
  /**
   * The agent serves `/workspaces/:id/rename`, writing the remote workspace
   * title.
   *
   * A refusal rather than a local fallback: the title belongs to the remote
   * registry, so renaming only the local mirror would leave the two sides
   * disagreeing while the Settings row claimed the rename happened. An agent
   * without it keeps the pre-change behaviour (no rename action at all).
   */
  | 'workspace.rename'
  /**
   * The agent serves `/workspaces/:id/delete`, removing the registration.
   *
   * Its own capability so the Settings page can disable the action before the
   * user confirms a deletion that could never be delivered. The remote keeps
   * the directory and every session log; only the registration goes.
   */
  | 'workspace.delete'
  /**
   * The agent serves the rc.1 environment routes below `/workspaces`:
   *
   * - `GET /workspaces/:id/environment` reads the workspace's default
   *   environment;
   * - `POST /workspaces/:id/environment` replaces its resource list through the
   *   Host's own `workspaceRegistry.environments.setResources`;
   * - `POST /workspace-resources/check` reports which of a draft list are
   *   unavailable on the Host.
   *
   * A mirrored workspace's directories live only on its Host, so a client that
   * cannot forward them must refuse rather than write them into this machine's
   * local environment record (which would `stat` remote paths locally).
   */
  | 'workspace.environment'
  /** The agent serves the Schedule management routes for the Host's registry. */
  | 'schedule.manage'
  /** The agent streams Schedule invalidation frames for the Host's registry. */
  | 'schedule.events'
  | 'session.list'
  | 'session.snapshot'
  | 'session.follow'
  | 'session.create'
  /**
   * The agent serves `/sessions/:id/fork`, cutting a child Session on its own
   * host.
   *
   * A fork is not a copy of a log: DSH cuts the child out of the source event
   * prefix **on the process that owns the log**, composes the source preset
   * there, and attaches the child to the source Session's workspace. A client
   * that forked its local replay instead would produce a Session with no remote
   * counterpart, no remote preset composition, and the client's own anchor as
   * its working directory. So the route is forwarded rather than emulated, and
   * the mirrored child is created from the host's own answer.
   */
  | 'session.fork'
  /**
   * The agent serves `/sessions/:id/subagents`, starting a subagent on the host
   * that owns the Session.
   *
   * A subagent belongs to the process that owns the parent conversation: DSH
   * binds it to the live parent Agent, seeds a `fork` child from that log, and
   * runs the child's tools in that execution world. A child created locally
   * under a mirrored parent therefore has no remote Session, a directory the
   * local side cannot write to, and none of the tools that make the parent's
   * workspace real — so the only honest answer is to start it where the parent
   * runs. Advertised only when the host's own `subagents` service can start one.
   */
  | 'subagent.start'
  /**
   * The agent keeps the activation a start created, so it can be observed and
   * closed by the side that owns the parent Session.
   *
   * A `SubagentActivation` has two verbs besides its identity — `result` and
   * `dispose` — and neither can be emulated: `result` is DSH's own computed
   * contract value (last non-empty assistant content, staged `structured`, a
   * teardown-decided stop reason), and `dispose` closes **that activation**, not
   * the Session's current turn. A host without this capability can still start a
   * child, but the caller has to fall back to the Session primitives it does have.
   * Advertised with `subagent.start`: both need the same runtime.
   */
  | 'subagent.control'
  /**
   * The agent keeps forwarded activations without evicting a running one.
   *
   * A host with only `subagent.control` keeps a bounded handle table with
   * oldest-first eviction, including handles whose run has not settled. Such a
   * host cannot promise that a handle it returned is still releaseable later, so
   * a client that starts forwarded subagents requires this capability and
   * reports an older agent as outdated instead of inheriting silent loss.
   */
  | 'subagent.receipt-lifecycle'
  /**
   * The agent's `POST /sessions/:id/subagents` admits `file` prompt parts.
   *
   * Its own name rather than part of `subagent.start`, because the two answer
   * different questions. An agent one release behind has the start route and
   * refuses the bytes inside it, and it advertises `subagent.start` either way —
   * so a client that could not see this one would send a start whose file the
   * host rejects, after the local transcript had already accepted the child.
   * Seeing it is what lets the client refuse the file *before* sending, which is
   * the same pre-flight `session.file-attachment` exists for on the prompt route.
   */
  | 'subagent.files'
  /**
   * The agent's `POST /sessions/:id/subagents` admits `image` prompt parts.
   *
   * Separate from `subagent.files` because image admission is a different fact:
   * a file's bytes go through `fileUploads.uploadStream` and arrive as a
   * content-addressed reference, while an image goes through
   * `attachments.admitPromptContent` and arrives as a normalized reference. A
   * host can have one path without the other. An agent one release behind has
   * the start route and refuses the image inside it, and it advertises
   * `subagent.start` either way — so a client that could not see this one would
   * send a start whose image the host rejects, after the local transcript had
   * already accepted the child. Seeing it is what lets the client refuse the
   * image *before* sending.
  */
  | 'subagent.images'
  /**
   * The agent serves `/sessions/:id/subagents/:childId/prompt`, delivering a
   * browser-authored message to a continuable child on the host that owns it.
   *
   * A forwarded prompt is not a local inbox write: the child's queue lives in
   * the remote process, and its model runs in that execution world. Advertised
   * only when the host's own `subagents` service can prompt a child.
   */
  | 'subagent.prompt'
  /**
   * The agent's `/sessions/:id/subagents/:childId/prompt` admits `file` parts.
   *
   * Separate from `subagent.files`, which names the start route: an agent one
   * release behind advertises start-file admission and still refuses a file on
   * a continuation, so a client that could not see this one would stage bytes
   * locally and then have the host reject the prompt after the user submitted
   * it. Seeing it lets the client refuse the file *before* sending.
   */
  | 'subagent.prompt-files'
  /**
   * The agent serves `/sessions/:id/subagents/:childId/interrupt`, cancelling a
   * running child's turn on the host that owns it.
   *
   * A child's live turn is remote process state: an interrupt issued here would
   * land on nothing on that machine. Advertised only when the host's
   * `subagents` service can interrupt a child.
   */
  | 'subagent.interrupt'
  /**
   * The agent serves `POST /sessions/:id/subagents/:childId/model`, recording a
   * user-selected model on the durable child. Advertised separately because a
   * runtime can prompt a child without exposing the user-authority model pick.
   */
  | 'subagent.model-selection'
  /**
   * The agent serves `/sessions/:id/message-feedback`, writing per-message
   * feedback into the remote Session log.
   *
   * Feedback is a Session-log fact; on a mirror that log belongs to the host, so
   * the write has to travel or be refused. Advertised only when the host's
   * `messageFeedback` service composes the write.
   */
  | 'session.message-feedback'
  /**
   * The agent serves `/sessions/:id/feedback`, recording Session-level feedback
   * in the remote Session log.
   *
   * Advertised only when the host's `sessionFeedback` service composes `record`.
  */
  | 'session.feedback'
  | 'session.prompt'
  /**
   * The agent records a prompt's caller-supplied `requestId` as the durable
   * message's `source.rpcId`, instead of minting its own.
   *
   * Deliberately not part of `session.prompt`: an agent that predates this
   * accepts the route and the unknown key alike, silently mints an id of its own,
   * and the caller then never sees its own id come back — so a client that could
   * not see this capability would send a prompt whose echo it can never settle.
   * The two failures look nothing alike, which is the whole reason they are two
   * names.
   */
  | 'session.prompt-identity'
  | 'session.cancel'
  /**
   * The agent's snapshot route accepts `includePending=1` and returns the
   * Session's pending input beside the event page when that best-effort read
   * succeeds.
   *
   * Advertised with `session.pending`: an agent that predates the honoured
   * query parameter ignores it and returns a snapshot without `pending`, so a
   * client must not treat its omission as an empty queue.
   */
  | 'session.snapshot-pending'
  | 'session.archive'
  | 'session.unarchive'
  /**
   * `GET /sessions` also reports the host's archive set.
   *
   * Without it a mirror cannot tell "archived on the host" from "deleted on the
   * host", so a session the remote archived stays locally usable right up to the
   * first prompt, which the remote then rejects with nothing the user can act on.
   * The lists themselves still leave archived sessions out; only the ids travel.
   */
  | 'session.archive-list'
  /**
   * The agent serves the on-demand list of every Session in one workspace,
   * including archived ones, with titles and creation times.
   *
   * `session.archive-list` only travels ids beside the active list; turning
   * those ids into browsable rows needs the title and creation time, which this
   * endpoint reads lazily per workspace. It is a capability of its own so an
   * older agent is told to update instead of answering 404 or an empty list.
   */
  | 'session.workspace-sessions'
  /**
   * The agent serves `/sessions/:id/rename`, which writes the remote
   * `session/title`.
   *
   * Its own capability, and not part of a pair like archive/unarchive, because
   * there is nothing to pair it with. The fallback is a refusal, not a local
   * rename: a title written only into the projection is a name the next replayed
   * `session/title` overwrites, so the caller would be told the rename happened
   * and then watch it disappear. A client must therefore be able to see this
   * capability before offering the action, and refuse when it is absent.
   */
  | 'session.rename'
  | 'approval.follow'
  | 'approval.answer'
  | 'question.follow'
  | 'question.answer'
  | 'web.url'
  | 'file.stat'
  | 'file.list'
  | 'file.read'
  | 'file.bytes'
  | 'file.watch'
  | 'file.search'
  /**
   * The agent serves `/file-references`, the remote `@` completion menu.
   *
   * Its own capability rather than part of `file.search`, because the two answer
   * different questions from different providers: search is the file panel's
   * bounded walk over a workspace root, while a reference query is the Host's
   * `fileReferences` provider answering a prefix. A mirrored Session without
   * this capability is refused; the local menu would list files from the wrong
   * machine.
   */
  | 'file.references'
  | 'directory.list'
  | 'git.exec'
  | 'workspace.changes'
  | 'llm.catalog'
  /**
   * The agent forwards mirror terminals to its own DSH Host's native
   * `terminalController`: frames include native acknowledgements, screen
   * snapshots, quotas and retention. Advertised only when the three native
   * services (`typertGateway`, `connection.browserPeer`, `terminalController`)
   * are present in that DSH Host.
   */
  | 'terminal.native'
  /**
   * The agent forwards a mirrored Session's Forge panel to its own DSH Host's
   * native `forgePanel` controller. Advertised only when `typertGateway`,
   * `connection.browserPeer` and the native `forgePanel` service exist in that
   * DSH Host. It says the panel can be addressed, not that a worktree is
   * editable today.
   */
  | 'forge.panel'
  /**
   * The agent forwards a mirrored Session's worktree lifecycle to its own DSH
   * Host's native `worktreeUi` controller. rc.1 moved these methods out of
   * `forgePanel` into this Session-addressed namespace. Advertised only when
   * `typertGateway`, `connection.browserPeer` and the native `worktreeUi`
   * service exist in that DSH Host.
   */
  | 'session.worktree'
  /** Accepts POST /bundles/ensure for the managed optional bundles; native availability is answered per call. */
  | 'bundles.ensure'
  /**
   * The agent admits prompt `file` parts into its own attachment store.
   *
   * Advertised separately from `session.unarchive` rather than folded into
   * `session.prompt`: a client must be able to refuse *before* sending, because
   * an agent without the field would silently drop the part — the exact failure this
   * capability exists to end. A file's bytes cross the tunnel either way, so a
   * client that cannot see this capability must fail loudly instead.
   */
  | 'session.file-attachment'
  /**
   * The agent serves `/attachments/read` for durable attachment references.
   *
   * What makes a mirrored Session show the attachments a remote user sent. The
   * reference is content-addressed and therefore portable, but the bytes are
   * not: without this route the local transcript can only render the metadata.
   */
  | 'attachment.read'
  /**
   * The agent serves `/catalog/commands` and `/catalog/skills`.
   *
   * What makes a mirrored Session's `/` menu show the composition the remote
   * Session actually runs. The catalogs are per-Session answers — the remote
   * reads its own scoped layers, which the local side cannot reproduce — so a
   * connected agent without this capability is refused rather than served this
   * machine's catalog.
   */
  | 'session.catalog'
  /** The agent streams Host-level command/skill catalog invalidation frames. */
  | 'session.catalog-events'
  /**
   * The agent serves `/commands/execute`.
   *
   * Advertised separately from `session.catalog` because the two fail
   * differently: a menu that lists commands it cannot run is still readable,
   * while a command forwarded to an agent that never implemented the route
   * would fail after the user had committed to it. A mirrored Session without
   * this capability is refused instead of executing locally.
   */
  | 'session.command'
  /**
   * The agent serves `/sessions/:id/goals`, appending goal changes itself.
   *
   * A goal is durable Session state owned by the process that runs the
   * conversation; a local append drives this side's banner and continuation while
   * the remote knows nothing. A mirrored Session without this capability is
   * refused rather than written locally.
   */
  | 'session.goals'
  /**
   * The agent serves `POST /sessions/:id/goals` with `op: "get"`, answering the
   * goal its own goal service currently holds for the Session.
   *
   * Its own capability, not a silent sibling of `session.goals`, because the two
   * fail in opposite directions. `session.goals` gates a write; reconciliation
   * has no local fallback at all, because the whole point of asking the host is
   * that this side's answer is not trusted. An agent without `get` must make
   * reconciliation say it could not reach an authority rather than re-reading
   * the frozen projection and reporting everything fine.
   */
  | 'session.goal-read'
  /**
   * The agent serves `GET /goals/activation-events`, streaming live
   * process-local goal activation edges for every mirrored Session.
   *
   * Goal activation is not a durable Session fact: a replayed goal/change folds
   * to disarmed. The stream exists so a mirror can forward the owning Host's
   * armed/disarmed edges to its own GoalBar between reads.
   */
  | 'session.goal-events'
  /**
   * The agent serves `/sessions/:id/jobs`, projecting its own job registry.
   *
   * Separate from `session.goals` because the two fail differently: a roster is a
   * read. A mirrored Session without this capability is refused rather than
   * reporting this machine's empty list.
   */
  | 'session.jobs'
  /**
   * The agent serves `/sessions/:id/team`, appending `team/mode` itself.
   *
   * The same reasoning as `session.goals`: Team mode is a Session-log fact whose
   * writer is the process running the tree, and a local toggle would leave the
   * remote's Team machinery untouched while this side's UI claimed otherwise.
   */
  | 'session.team'
  /**
   * The agent serves `/sessions/:id/pending`, reporting what the Session has
   * accepted but not yet acted on.
   *
   * Two subjects travel together because they are one question. The queue is the
   * input this process holds before a turn starts, and the plan selection is the
   * mode change it holds before the next accepted pre-step; both live only in the
   * process that runs the conversation, so a mirror that reads them from its own
   * log is reading a copy it may never have written.
   *
   * A connected agent without this capability is refused; a disconnected host
   * falls back to the replayed projections, which is the last queue the host
   * committed to its log.
   */
  | 'session.pending'
  /**
   * The agent serves `POST /sessions/:id/queue`, editing the queue it owns.
   *
   * The write half of `session.pending`: the item id is the host's own, so the
   * edit, the removal and the steer all have to land there. Its own capability
   * because the failure modes differ — without this capability a queue edit is
   * refused, while a missing pending read is also refused by name.
   */
  | 'session.queue'
  /**
   * The agent serves `/sessions/:id/working-directory`, committing a new
   * directory on the host that runs the Session.
   *
   * A working directory is a fact of the execution world: the process that
   * runs the Agent commits `workspace-root/change`, and the mirror replays
   * it. Its own capability because the fallback is a refusal rather than the
   * pre-fix behaviour: a local commit would rewrite this side's projection
   * while the remote Agent keeps executing elsewhere, so an agent that
   * predates this route must fail the change loudly.
   */
  | 'session.working-directory'
  /**
   * The agent serves `/sessions/:id/approval`, recording a new approval policy on
   * the Session that owns it.
   *
   * The policy is a Session-log fact the agent loop reads on its next step, and
   * the notice explaining the change is injected into the remote conversation.
   * A local record would show this machine a policy the host never adopted while
   * the no-op façade swallowed the notice, so the change is forwarded and an
   * agent that predates the route refuses it.
   */
  | 'session.approval'
  /**
   * The agent serves `/sessions/:id/preset`, switching the agent preset of the
   * Session that owns it.
   *
   * A preset is a Session-log fact (`agent-preset/selected`) that the host's own
   * registry appends when it recomposes the Agent, and DSH itself refuses a switch
   * on a Session that has already started (`agent-preset/locked`). Forwarding is
   * therefore the only honest route: a local write would append a node the host
   * never wrote, and a local refusal would hide the real reason ("this Session has
   * already started") behind "this mirror does not support it".
   */
  | 'session.preset'
  /**
   * The agent serves `/sessions/:id/event-page`, reading an explicit page of a
   * Session's durable log by position.
   *
   * Separate from session.snapshot because the two answer different questions: a
   * snapshot is the newest window and is bounded by one reply, while a page reaches
   * wherever the caller names. A mirror widens a truncated seed with it, and
   * re-places a compaction span that fell outside the window.
   */
  | 'session.event-page'
  /**
   * The agent serves `/sessions/:id/jobs/:jobId/kill`, stopping one background job
   * on the host that owns it.
   *
   * A job lives in the remote process's registry: its id names a child that
   * process started, and `spillPaths` name files on that disk. Nothing local can
   * stop it, so a mirror either forwards the kill or refuses it — and refusing was
   * wrong once the host had a route, because "this job cannot be stopped" is what
   * the user reads.
   */
  | 'session.job-kill'
  /**
   * The agent serves `GET /sessions/:sessionId/projections`, reading the remote
   * Host's Session projection registry without activating the Session.
   *
   * Projections such as `timeline`, `plan` and `permissions` are folded on the
   * process that runs the conversation. A mirrored Session's local fold sees only
   * the replayed window (and the local id it was given), so a client that must
   * show the host's exact values asks the host when this capability is present;
   * an agent that predates the route does not advertise it.
   */
  | 'session.projections'
  /**
   * The agent serves `POST /timeline/edit`, applying user edits to the remote
   * Host's active Timeline storage.
   *
   * The Timeline panel's RPC channel exists only on the remote Host's web server,
   * so edits made against a mirrored Session must travel through this route to
   * land on the process that owns the Timeline projection. Advertised only when
   * the remote profile composes a `timeline` service with a callable `edit`
   * method; an agent without it refuses the edit instead of writing locally.
   */
  | 'session.timeline'
  /**
   * The agent serves `POST /session-reference-candidates`, asking the remote
   * `sessionReferenceResolver` for `@` session mention candidates.
   *
   * The resolver lives on the Host that owns the Session and lists that Host's
   * session index. A mirrored Session's local index holds shadow Sessions with
   * local ids, and a mention built from one of those names a session that does
   * not exist on the remote. Advertised only when the remote profile composes a
   * `sessionReferenceResolver` with a callable `remoteExportCandidates`.
   */
  | 'session.references'

/** Identity and environment of the remote DSH host serving the agent API. */
export interface HostInfo {
  /** Logical host id supplied by the local registry; falls back to a local slug. */
  readonly hostId: string
  /** Remote hostname (`os.hostname()`). */
  readonly hostname: string
  /** Node platform, for example `linux` or `darwin`. */
  readonly platform: string
  /** Node architecture, for example `arm64`. */
  readonly arch: string
  /** DSH runtime version known to the agent. */
  readonly dshVersion: string
  /** Remote agent package version. */
  readonly agentVersion: string
  /** Agent home directory used for state and diagnostics. */
  readonly home: string
  /** POSIX login shell of the account running the agent; absent when the host cannot report it. */
  readonly loginShell?: string
  /** ISO-8601 instant at which the agent plugin started. */
  readonly startedAt: string
  /** Protocol revision advertised by this agent. */
  readonly protocolVersion: number
  /** Capability set the client may rely on. */
  readonly capabilities: readonly AgentCapability[]
  /** Number of registered remote workspaces at the instant of the call. */
  readonly workspaceCount: number
  /** Provider base URL configured for the remote DSH, without the key. */
  readonly modelBaseUrl?: string | null
  /** Whether a model API key is present in the remote process environment. */
  readonly modelKeyConfigured?: boolean
  /** SHA-256 of the configured model key, used only to detect drift; never the key itself. */
  readonly modelKeyFingerprint?: string | null
  /**
   * Provider routes this host can currently resolve, as its own registry reports
   * them.
   *
   * The local plugin compares this against the list it published: a host whose
   * overlay did not take effect (an older `dsh web`, a hand-edited profile)
   * reports a different set, which is what a missing provider looks like before
   * a prompt fails.
   */
  readonly modelRouteIds: readonly string[]
}

/** Closed approval outcomes understood by the remote and local approval seams. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** One approval question raised by a remote tool call. */
export interface RemoteApprovalRequest {
  readonly id: string
  readonly sessionId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: Readonly<Record<string, string>>
}

/** Approval stream frame: ready, then one request per pending decision. */
export type RemoteApprovalFrame =
  | { readonly type: 'ready' }
  | { readonly type: 'request'; readonly request: RemoteApprovalRequest }
  /**
   * End of a stream's replay: the approvals this host still holds.
   *
   * The counterpart of the question stream's `snapshot`, and it exists for the same
   * state neither the replay nor the answers can express: after the host restarts,
   * its pending table is empty, so a reconnecting bridge would keep showing a card
   * for an approval nothing on that machine can receive an answer for. Without this
   * frame the local queue is append-only and a stale entry survives every later
   * replay, reopening a card whose answer the host rejects as `not pending`.
   */
  | { readonly type: 'snapshot'; readonly pending: readonly string[] }

/** One selectable answer offered to the user. */
export interface RemoteQuestionOption {
  readonly label: string
  readonly description?: string
}

/**
 * One question in a request.
 *
 * `intent` travels unchanged. It names a presentation the asking host declared
 * (`plan-review`, `approval`), and a local renderer that does not know the tag
 * falls back to the generic option list — which is DSH's own rule for these
 * tags, so the bridge never has to interpret or validate one.
 */
export interface RemoteQuestionItem {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly RemoteQuestionOption[]
  readonly multiSelect?: boolean
  readonly intent?: Readonly<Record<string, JsonValue>>
}

/**
 * One `ask_user_question` call waiting for a human.
 *
 * `id` is minted by the remote agent and stable for the life of the wait: a
 * reconnecting stream replays the same id, which is what lets the local side
 * dispatch one card per question rather than one per replay.
 *
 * `callId` is the remote tool call, forwarded so the local card can be keyed by
 * it. There is deliberately no `wait` field: the `timed` variant would have the
 * local client attach to a foreground wait stream that belongs to *this* Host's
 * `userQuestions` service, which has never heard of a remote call. See
 * `docs/internals/session-adapters.md` — the countdown stays on the remote.
 */
export interface RemoteQuestionRequest {
  readonly id: string
  readonly sessionId: string
  readonly callId?: string
  readonly questions: readonly RemoteQuestionItem[]
}

/**
 * Question stream frame: `ready`, the replay, then a `snapshot` that closes it.
 *
 * A `request` carries one pending question; `expired` reports that one question's
 * foreground window closed on the remote. The local card must stop offering an
 * answer at that point: the remote turn has already continued, and a submission
 * afterwards cannot reach the model — DSH's late-reply channel requires the exact
 * live Agent that asked, which is unregistered by then. Closing the card is the
 * only honest option, so the frame exists rather than leaving a card that accepts
 * answers nobody will receive.
 *
 * `snapshot` is sent once per stream, **after** the replay including the expiry
 * tombstones, and names the questions the sender still holds. It exists because
 * neither frame above can say "I no longer have this one at all": a question whose
 * window shut while no bridge was attached is replayed as a tombstone, but
 * tombstones are bounded and kept in memory, so a restart loses them and a
 * disconnect longer than their TTL outlives them. A bridge that reconnects after
 * either sees no `request` and no `expired` for that question, and a card left over
 * from the previous stream waits for an answer nobody will read. An open card whose
 * id is absent from `pending`, and that was not expired by the replay that just
 * ended, is exactly that case.
 *
 * The value is a list rather than a count because the receiver has to know *which*
 * cards to close. It is empty — not omitted — when nothing is outstanding: a
 * restart is the case the frame exists for, and it is the case where the list is
 * empty.
 *
 * A receiver that does not know the type must not treat it as an error: it is an
 * addition to a stream this protocol has already versioned, and the client that
 * predates it ends its stream instead (see `docs/internals/protocol.md`).
 */
export type RemoteQuestionFrame =
  | { readonly type: 'ready' }
  | { readonly type: 'request'; readonly request: RemoteQuestionRequest }
  | { readonly type: 'expired'; readonly id: string; readonly reason: string }
  | { readonly type: 'snapshot'; readonly pending: readonly string[] }

/** One answered question, as the asking host will hand it to the model. */
export interface RemoteQuestionAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/**
 * What the local side decided about one remote question.
 *
 * `delegated` is not a failure: it reports that no local mirror could take the
 * question (the workspace is gone, or no Session was mounted), so the remote
 * must fall through to its own browser UI. It exists because a bridge that
 * claims a question and then has nobody to answer it hangs the remote turn.
 */
export type RemoteQuestionOutcome =
  | { readonly kind: 'answer'; readonly answers: readonly RemoteQuestionAnswerItem[] }
  | { readonly kind: 'delegated' }
  | { readonly kind: 'cancelled' }

/** One workspace projected from `ctx.workspaceRegistry`. */
export interface RemoteWorkspace {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  /**
   * Sessions this workspace accounts for, minus the host's archived ones.
   *
   * Archived sessions keep their slot in the remote registry, so this list is
   * what a *grouping* surface shows, not the whole account. `archivedSessionCount`
   * carries the difference.
   */
  readonly sessionIds: readonly string[]
  /** How many of this workspace's sessions the host has archived. */
  readonly archivedSessionCount: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** One session summary projected from the live store or session persistence. */
export interface RemoteSessionSummary {
  readonly sessionId: string
  readonly workspaceId: string | null
  readonly cwd: string | null
  /** ISO-8601 creation instant. */
  readonly createdAt: string
  /** True when the session is live in the remote process. */
  readonly live: boolean
  /** Persisted logical event count when cheaply available. */
  readonly eventCount: number | null
  /**
   * DSH session origin; a session that is not a person's own work.
   *
   * DSH widened this from `'subagent'` to `'subagent' | 'side' | 'rewind'`. The value
   * is carried through unchanged: the plugin's own decisions are about whether a
   * session belongs to a workspace, not about which non-user kind it is, so the union
   * is kept whole here and enumerated rather than flattened to `string` — a value DSH
   * adds later should break this build, not pass through unnoticed.
   */
  readonly origin?: 'subagent' | 'side' | 'rewind'
  /** Parent session for a subagent session. */
  readonly parentSession?: string
}

/** One persisted DSH session event, reduced to its JSON-safe frame fields. */
export interface RemoteSessionEvent {
  readonly seq: number
  readonly type: string
  readonly time: number
  readonly data: JsonValue
  /** Surface placement, copied from the Host event for native transcript replay. */
  readonly surfaceOp?: 'append' | {
    readonly op: 'replace'
    readonly startSeq: number
    readonly endSeq: number
  }
  /** Earlier surface events cited by this message. */
  readonly sourceEventSeqs?: readonly number[]
  /**
   * The Host event's `ignorable` marker, copied for a mirror that replays records.
   *
   * DSH sets this on the events a reader may safely skip when it does not
   * recognize the type — in practice the experimental `plugin:` records, and
   * `appendPluginRecord` is the only writer that sets it. A mirror that re-appends
   * such an event with a bare `session.append` produces an envelope without the
   * marker, which DSH's `pluginRecordOf` then refuses to read as a record: the
   * conversation looks replayed while every projection folded from those records
   * stays permanently empty. The marker therefore has to travel, and it is the
   * only field whose absence changes how the *rest* of the log is interpreted.
   */
  readonly ignorable?: true
}

/** Snapshot returned before a live event stream is opened. */
export interface SessionSnapshot {
  readonly hostId: string
  readonly sessionId: string
  /** Next sequence number the client should expect. */
  readonly cursor: number
  readonly live: boolean
  readonly workspaceId: string | null
  readonly cwd: string | null
  readonly events: readonly RemoteSessionEvent[]
  /** True when older events were omitted to respect the request limit. */
  readonly truncated: boolean
  /**
   * The Session's pending input when the caller asked for it and the host's
   * best-effort read succeeded.
   *
   * Absence means "not requested or unavailable", not an empty queue. An empty
   * queue is a present `RemoteSessionPending` with empty arrays.
   */
  readonly pending?: RemoteSessionPending
}

/** Reason a session stream ended. */
export type SessionStreamEndReason =
  | 'session-closed'
  | 'server-shutdown'
  | 'client-abort'
  | 'error'

/** Frame streamed over SSE by `session.follow`. */
export type SessionStreamFrame =
  | {
    readonly type: 'ready'
    readonly hostId: string
    readonly sessionId: string
    readonly cursor: number
    readonly live: boolean
  }
  | {
    readonly type: 'event'
    readonly cursor: number
    readonly event: RemoteSessionEvent
  }
  | {
    readonly type: 'heartbeat'
    readonly cursor: number
    readonly time: number
  }
  | {
    readonly type: 'end'
    /**
     * Next sequence number the client should expect, or `null` when this stream
     * cannot say where it stands.
     *
     * `null` is not "closed at zero": the outer request handler closes a stream
     * that failed after its headers were sent, and at that point the position it
     * knows belongs to whatever the stream was opened at — not to what the stream
     * reached. A client must treat `null` as "re-read the snapshot" rather than
     * as a cursor of 0, which on a Session at seq 900 would replay the whole log.
     */
    readonly cursor: number | null
    readonly reason: SessionStreamEndReason
  }

/** Result of `workspace.list`. */
export interface ListWorkspacesResult {
  readonly workspaces: readonly RemoteWorkspace[]
}

/** Result of `session.list`. */
export interface ListSessionsResult {
  readonly sessions: readonly RemoteSessionSummary[]
  /**
   * The host's archive set, as ids.
   *
   * `sessions` above leaves archived sessions out — that is what keeps them out
   * of the sidebar — but a mirror that already holds one needs to know it is
   * archived rather than gone, because the host will reject its next prompt.
   */
  readonly archivedSessionIds: readonly string[]
}

/** One Session in the Settings workspace browser, without ever mounting a shadow. */
export interface RemoteWorkspaceSession {
  readonly sessionId: string
  /** Latest non-empty `session/title`; omitted when no title could be read. */
  readonly title?: string
  /** Creation time from the persisted header (ISO-8601); omitted when unavailable. */
  readonly createdAt?: string
  readonly cwd: string | null
  readonly origin?: 'subagent' | 'side' | 'rewind'
  readonly parentSession?: string
  /** Whether the host's archive set contains this Session right now. */
  readonly archived: boolean
}

/** Result of the on-demand listing of every Session in one workspace. */
export interface WorkspaceSessionsResult {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  /** Active Sessions first, then archived; each group newest first. */
  readonly sessions: readonly RemoteWorkspaceSession[]
}

/**
 * A relative URL that authenticates a browser against the remote DSH Web UI.
 * The path names the root with exactly one non-empty launch token.
 */
export interface WebUrlResult {
  readonly path: string
}

/** One reasoning-effort choice advertised for a remote model. */
export interface RemoteReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Reasoning metadata for one remote model. */
export interface RemoteModelReasoning {
  readonly efforts: readonly RemoteReasoningEffort[]
  readonly defaultEffort?: string
}

/** One model the remote host can actually run. */
export interface RemoteModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: RemoteModelReasoning
  readonly badge?: string
}

/** One provider group in the remote model catalog. */
export interface RemoteModelGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly RemoteModel[]
}

/** A provider whose catalog could not be read on the remote host. */
export interface RemoteModelFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/**
 * The remote host's routable model catalog.
 *
 * Mirrors what the remote DSH offers its own model selector. A local mirror
 * Session uses it to avoid forwarding a selection the host cannot serve.
 */
export interface RemoteModelCatalog {
  readonly default: { readonly provider: string; readonly model: string }
  readonly routableProviders: readonly string[]
  readonly groups: readonly RemoteModelGroup[]
  readonly failures: readonly RemoteModelFailure[]
}

/** Result of `llm.catalog`. */
export type ModelCatalogResult = RemoteModelCatalog

/** Successful response envelope. */
export interface ApiSuccess<T> {
  readonly ok: true
  readonly protocolVersion: number
  readonly serverTime: string
  readonly data: T
}

/** Machine-readable failure body. */
export interface RemoteFailure {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly details?: JsonValue
}

/** Failed response envelope. */
export interface ApiFailure {
  readonly ok: false
  readonly protocolVersion: number
  readonly serverTime: string
  readonly error: RemoteFailure
}

/** Every JSON response from the agent uses one of these envelopes. */
export type ApiEnvelope<T> = ApiSuccess<T> | ApiFailure

/** Request to register a remote workspace. */
export interface CreateWorkspaceRequest {
  /** Absolute remote directory path. */
  readonly path: string
  /** Optional display title. */
  readonly title?: string
}

/**
 * Request to rename one remote workspace registration.
 *
 * The title lives in the remote registry — the record the Settings page lists and
 * the sidebar mirror is named after — so the write has to happen on the host that
 * owns it. A local rename would be overwritten by the next catalog read.
 */
export interface RenameWorkspaceRequest {
  /** New display title; the host trims it and rejects an empty result. */
  readonly title: string
}

/**
 * One directory resource of a saved remote environment (rc.1).
 *
 * Mirrors `@deepseek-ai/dsh-workspace`'s `DirectoryResource`, kept as a plain
 * wire shape so the protocol package stays dependency-free. `path` is the
 * physical absolute directory the Host stores (its `realpath`), except for a
 * submission where it may be any fully qualified spelling: the Host resolves a
 * new entry itself.
 */
export interface RemoteEnvironmentResource {
  readonly kind: 'dir'
  readonly path: string
}

/** One saved environment of a remote workspace, projected for browser consumers. */
export interface RemoteEnvironment {
  readonly environmentId: string
  /** Ordered directories; the first is the main directory, where new Sessions start. */
  readonly resources: readonly RemoteEnvironmentResource[]
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * One workspace's title and default environment, read on demand for “Edit
 * workspace”.
 *
 * The environment is not carried by `RemoteWorkspace`: the local mirror never
 * keeps a copy of the remote resource list (writing it into the local registry
 * would have that registry `stat` remote paths on this machine). This answer is
 * read from the owning Host every time the dialog opens or a check runs.
 */
export interface RemoteWorkspaceEnvironment {
  readonly workspaceId: string
  readonly title: string
  readonly environment: RemoteEnvironment
}

/** Request that replaces one workspace's directory resource list (main directory first). */
export interface RemoteEnvironmentUpdateRequest {
  readonly resources: readonly RemoteEnvironmentResource[]
}

/** Availability answer for a draft resource list, in the given order. */
export interface RemoteEnvironmentCheckRequest {
  readonly resources: readonly RemoteEnvironmentResource[]
}

export interface RemoteEnvironmentCheckResult {
  readonly unavailable: readonly RemoteEnvironmentResource[]
}

/** Result of replacing one environment's resource list: the stored environment. */
export interface RemoteEnvironmentValue {
  readonly environment: RemoteEnvironment
}

/** Title the remote workspace registry accepted for a rename. */
export interface RenameWorkspaceResult {
  readonly workspaceId: string
  /** Accepted title, after the host's own normalization. */
  readonly title: string
}

/**
 * Outcome of removing one workspace registration on the host.
 *
 * `false` means the id was already unknown, which the registry treats as an
 * idempotent no-op rather than an error: a registration removed from another
 * client in the meantime has still reached the state the caller asked for.
 * Neither outcome touches the directory or any session log.
 */
export interface DeleteWorkspaceResult {
  readonly deleted: boolean
}

/** Request to create a remote session. */
export interface CreateSessionRequest {
  /** Existing remote workspace to join; exclusive with `cwd`. */
  readonly workspaceId?: string
  /** Directory for an ungrouped session; exclusive with `workspaceId`. */
  readonly cwd?: string
  /** Optional agent preset name. */
  readonly agentPreset?: string
}

/** Created or reused remote session. */
export interface CreateSessionResult {
  readonly sessionId: string
  readonly agentPreset?: string
}

/**
 * Request to fork one remote Session.
 *
 * The fields mirror DSH's `SessionForkRequest` exactly, because the host applies
 * its own rules: `atSeq` is an inclusive source-event boundary in the **owner's**
 * numbering (omitting it selects the host's latest completed-turn prefix), and
 * `allowMigration: false` asks the host to refuse rather than migrate the source
 * log as a side effect of forking it.
 */
export interface ForkSessionRequest {
  /**
   * Inclusive source event seq to cut after, in the remote Session's numbering.
   *
   * A mirrored client holds a *projection* of that log, so a value copied from
   * its own seq numbers is not this: the mirror translates the caller's local
   * boundary back into remote seqs before forwarding.
   */
  readonly atSeq?: number
  /** False makes the host refuse a source that needs migration; defaults to true. */
  readonly allowMigration?: boolean
}

/** Identity of a Session a host just forked. */
export interface ForkSessionResult {
  /** New remote Session id, which the local side mirrors before it answers. */
  readonly sessionId: string
}

/**
 * One block of a subagent's first prompt: text, a file's bytes, or an image.
 *
 * A file part carries the payload {@link PromptFilePart} carries — canonical
 * base64 and an optional display name — for the reason stated there: a receipt
 * is authority one Host minted against the exact `Session` it staged the upload
 * for, so it cannot cross machines, and the remote re-stages these bytes and
 * cites what its own admission stored.
 *
 * This route refused bytes outright until the start route grew that admission
 * step. It has one now, shared with the prompt route, which is why a `file` part
 * survives here instead of being turned away. An image travels too: its content
 * block needs a *normalized* reference, which the host mints through
 * `attachments.admitPromptContent` rather than the file admission call — a
 * separate path advertised as `subagent.images`.
 */
export type SubagentPromptPart =
  | { readonly type: 'text'; readonly text: string }
  | PromptImagePart
  | PromptFilePart

/**
 * Request to start one subagent under a remote Session.
 *
 * The live parent Agent never crosses the wire: the host resolves that Session
 * itself, which is also what lets it seed a `fork` child from its own log. The
 * fields are the serializable half of DSH's `SubagentActivationSpec`; `parent`
 * and `signal` stay on the calling side, and `cwd` arrives already translated
 * into the remote namespace because a local anchor means nothing there.
 */
export interface StartSubagentRequest {
  /** Registered backend name on the host (`spawn`, `fork`, …). */
  readonly provider: string
  /** Short label retained in the child's catalog entry. */
  readonly label: string
  /** Ordered content delivered as the child's first user message. */
  readonly prompt: readonly SubagentPromptPart[]
  /**
   * DSH's own delivery policy: `parent` notifies the model that spawned the
   * child, `caller` returns the result to the caller alone.
   */
  readonly delivery: 'parent' | 'caller'
  /** Requested model-facing name, unique among the parent's children. */
  readonly name?: string
  /** Initial child directory, in the remote (POSIX) namespace. */
  readonly cwd?: string
  /** Independent preset id, for a backend that supports one. */
  readonly agentPreset?: string
  /** Optional absolute delegation-depth cap for the child. */
  readonly maxDepth?: number
  /** Object-rooted JSON Schema the child submits its structured result against. */
  readonly outputSchema?: Record<string, unknown>
}

/** Identity of a subagent a host just started. */
export interface StartSubagentResult {
  /** Remote Session id of the child, which the local side mirrors before it answers. */
  readonly childId: string
  /** Model-facing name the host assigned, for display only. */
  readonly name: string
  /**
   * Inbox message id of the child's first prompt, when the backend has one.
   *
   * Absent for an external backend. Present here because the child is started by
   * this host's own in-process runtime, which is also why the local activation can
   * answer with an id the caller could address.
   */
  readonly messageId?: string
}

/** Why one forwarded child's run ended, in DSH's own vocabulary. */
export type SubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'

/**
 * What DSH's activation reports once its teardown settled.
 *
 * `output` is passed through unvalidated in shape: DSH's content-block union grows
 * with releases, and a closed union here would make an older client reject a newer
 * host's perfectly valid answer. `structured` is the child's staged structured
 * result, which exists only when the caller asked for a schema.
 */
export interface SubagentResultValue {
  readonly output: readonly unknown[]
  readonly stopReason: SubagentStopReason
  readonly structured?: unknown
}

/**
 * One observation of a forwarded child's activation.
 *
 * `running` means the host still holds the activation and its run has not settled;
 * it is not "the child is speaking", which the mirrored log already answers.
 * `failed` reports a teardown that lost the result: DSH rejects the activation's
 * `result` when it cannot capture one, and this host passes that rejection on
 * rather than inventing a value for it.
 */
export type SubagentObservation =
  | { readonly state: 'running' }
  | { readonly state: 'settled'; readonly result: SubagentResultValue }
  | { readonly state: 'failed'; readonly message: string }

/**
 * One block of a subagent continuation prompt: text, a file's bytes, or an
 * image.
 *
 * Text and image parts are what DSH's `SubagentPromptRequest` accepts directly:
 * the host admits image parts into its own attachment store, so a durable
 * reference never crosses the wire. A `file` part carries the same payload
 * {@link PromptFilePart} carries — canonical base64 and an optional display
 * name — because a receipt is authority one Host minted against the exact
 * `Session` it staged the upload for and cannot cross machines. The host admits
 * these bytes into its own attachment store first and then presents the
 * resulting content-addressed reference to DSH's `subagents.prompt`, which
 * passes `{ type: 'file', attachment }` through `admitPromptContent` into the
 * child's inbox; that admission is advertised as `subagent.prompt-files`.
 */
export type SubagentPromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | PromptImagePart
  | PromptFilePart

/**
 * Request to deliver one message to a continuable subagent.
 *
 * The fields mirror DSH's `SubagentPromptRequest` minus `childSessionId`, which
 * the route's path carries. `requestId` is the caller's own identity persisted
 * on the accepted message, and `delivery` chooses whether the message queues a
 * later turn or targets the nearest step.
 */
export interface SubagentPromptRequest {
  readonly requestId: string
  readonly delivery: 'queue' | 'steer'
  readonly content: readonly SubagentPromptContentPart[]
  /** Optional browser zone sampled for this exact human prompt. */
  readonly clientTimeZone?: string
}

/** Inbox identity returned once a child accepts one message. */
export interface SubagentPromptReceipt {
  readonly messageId: string
}

/** Uniform acknowledgement that one interrupt request was admitted. */
export interface SubagentInterruptReceipt {
  readonly accepted: true
}

/** A host-normalized model choice confirmed by the owning process. */
export interface SelectedModel {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Receipt for a model pick, carrying the host's normalized choice. */
export interface SelectedModelResult {
  readonly selected: SelectedModel
}

/** Feedback category ids; durable log vocabulary shared with DSH. */
export type RemoteFeedbackCategory =
  | 'task-result'
  | 'instruction-following'
  | 'product-interaction'
  | 'service-stability'
  | 'resource-cost'
  | 'security-privacy-permission'
  | 'other'

/**
 * Request to create or replace per-message feedback on a remote Session.
 *
 * `ifVersion` is an opaque compare-and-set token; `null` requires that no item
 * exists yet. The host validates the item; this type only frames it.
 */
export interface RemoteMessageFeedbackPutRequest {
  readonly messageId: string
  readonly rating: 'positive' | 'negative'
  readonly note?: string
  readonly category?: RemoteFeedbackCategory
  readonly ifVersion: string | null
}

/** Request to delete per-message feedback after observing its current version. */
export interface RemoteMessageFeedbackDeleteRequest {
  readonly messageId: string
  readonly ifVersion: string
}

/** One current per-message feedback value. */
export interface RemoteMessageFeedbackItem {
  readonly messageId: string
  readonly rating: 'positive' | 'negative'
  readonly note?: string
  readonly category?: RemoteFeedbackCategory
  readonly version: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** A business failure of a message-feedback operation, in DSH's own vocabulary. */
export interface RemoteMessageFeedbackFailure {
  readonly code:
    | 'session-not-found'
    | 'target-not-found'
    | 'version-conflict'
    | 'note-blank'
    | 'note-too-large'
  readonly sessionId?: string
  readonly messageId?: string
  /** Present on `version-conflict`: the authoritative item, or null when none exists. */
  readonly current?: RemoteMessageFeedbackItem | null
  /** Present on `note-too-large`. */
  readonly maxBytes?: number
  readonly actualBytes?: number
}

/** Result returned by the forwarded message-feedback `put`. */
export type RemoteMessageFeedbackPutResult =
  | { readonly ok: true; readonly value: RemoteMessageFeedbackItem }
  | { readonly ok: false; readonly error: RemoteMessageFeedbackFailure }

/** Result returned by the forwarded message-feedback `delete`. */
export type RemoteMessageFeedbackDeleteResult =
  | { readonly ok: true; readonly value: { readonly absent: true } }
  | { readonly ok: false; readonly error: RemoteMessageFeedbackFailure }

/** Request to record Session-level feedback on a remote Session. */
export interface RemoteSessionFeedbackRequest {
  readonly text?: string
  readonly category?: RemoteFeedbackCategory
}

/** Result returned by the forwarded Session-feedback `record`. */
export type RemoteSessionFeedbackResult =
  | { readonly ok: true; readonly value: { readonly recorded: true } }
  | { readonly ok: false; readonly error: { readonly code: 'session-not-found'; readonly sessionId: string } }

/** Delivery mode for a remote prompt. */
export type PromptDeliveryMode = 'queue' | 'steer'

/** Request to select the model/reasoning effort for one remote session. */
export interface SelectModelRequest {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** DSH's approval policy for one Session. */
export type RemoteApprovalPolicy = 'ask' | 'never'

/** Request to change one Session's approval policy on the host that owns it. */
export interface SetApprovalPolicyRequest {
  readonly policy: RemoteApprovalPolicy
}

/** One image part forwarded with a remote prompt. */
export interface PromptImagePart {
  readonly type: 'image'
  readonly data: string
  readonly mediaType: string
  readonly name?: string
}

/**
 * One verbatim file part forwarded with a remote prompt.
 *
 * Carries the bytes rather than a receipt on purpose. A staged-upload receipt
 * is authority minted by one Host and held against the exact `Session` object
 * that received the upload, so it cannot cross machines: the remote resolves
 * receipts against its own staging table and would answer `FILE_NOT_STAGED`.
 * The remote therefore admits these bytes into its own attachment store and
 * mints a receipt of its own before the prompt enters its Agent.
 */
export interface PromptFilePart {
  readonly type: 'file'
  /** Canonical base64 of the exact file bytes. */
  readonly data: string
  /** Optional display name; never interpreted as a path. */
  readonly name?: string
}

/** Ordered prompt content sent to a remote session. */
export type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | PromptImagePart
  | PromptFilePart

/** Request to send a prompt to a remote session. */
export interface PromptSessionRequest {
  /**
   * Prompt text. Required unless {@link continuation} is set: a continuation
   * carries no text at all, which is exactly what DSH's own empty-content prompt
   * means.
   */
  readonly text?: string
  /** Ordered content; when omitted the agent uses `text` alone. */
  readonly content?: readonly PromptContentPart[]
  readonly mode?: PromptDeliveryMode
  /**
   * The identity the *caller* gave this prompt, carried to the host that writes
   * the durable message.
   *
   * A client mints one id per submission and settles its own echo when a durable
   * `user/message` — or an inbox row — carries that id as `source.rpcId`. A
   * mirrored Session forwards the prompt to the process that owns the log, so the
   * id has to travel with it: the host writes `source.rpcId` from whatever it is
   * given, and one minted here instead would leave the client's echo unsettled
   * forever (a second bubble next to the real one) and the staged uploads the
   * client bound to that id never retired. Absent means "nobody is waiting for
   * an echo", which is the shape a plain route caller sends.
   */
  readonly requestId?: string
  /**
   * Continue the turn that ended without a usable answer, exactly as DSH's own
   * empty-content prompt does.
   *
   * A continuation carries no text and no content: the host replays its own
   * "generation continuation" path against the Session, which refuses when there
   * is nothing to continue or the inbox already holds input. The mirror needs this
   * as a distinct request because its normal path drops a message with no parts —
   * a drop that reads to the user as a retry button doing nothing.
   */
  readonly continuation?: true
}

/** Accepted prompt/cancel receipt. */
export interface AcceptedResult {
  readonly accepted: true
}

/**
 * Receipt for an agent-preset switch the host committed.
 *
 * Carries the id the *host's* registry resolved rather than the one the caller
 * asked for, for the same reason a rename receipt carries the remote's title:
 * the host may normalize or resolve an alias, and echoing the request would show
 * the caller a value no log contains.
 */
export interface AcceptedPreset {
  readonly preset: string
}

/**
 * Title one remote Session accepted for a rename.
 *
 * Carries the title as the *remote* normalized it, because that is the text the
 * remote logs and therefore the text the mirror will replay. Returning it lets a
 * caller show the accepted label immediately instead of waiting a poll interval
 * for the event — and without inventing a title the remote never stored, which
 * is what returning the caller's own string would do as soon as the two differ
 * (a whitespace-collapsed or truncated title).
 *
 * The durable event position is deliberately absent: the remote's seq numbers a
 * different log, so the caller reports its own head instead.
 */
export interface RenameSessionResult {
  /** Accepted title, normalized by the remote Session's title service. */
  readonly title: string
}

/** Options accepted by `session.snapshot`. */
export interface SessionSnapshotOptions {
  /**
   * Maximum number of events in this page. Defaults to 500; capped by the agent.
   *
   * Without `from` the page is the newest window. With `from` it is the first
   * page starting at that sequence number and moving forward.
   */
  readonly limit?: number
  /**
   * First sequence number to include, inclusive.
   *
   * Omitted keeps the historical behaviour: the newest page of the log. When
   * present, the snapshot is the first page at or after this position instead,
   * so a caller that already consumed everything below it can advance by
   * polling page by page. `truncated` is true when the first returned event is
   * later than this position, meaning the requested start is no longer
   * available on the host.
   */
  readonly from?: number
  /**
   * Ask the agent to also read the Session's pending input in this round trip.
   *
   * Only agents advertising `session.snapshot-pending` honour this; the response
   * then carries `pending` when that read succeeds and omits it otherwise.
   */
  readonly includePending?: boolean
}

/**
 * One explicit page of a Session's durable log.
 *
 * The live stream and the snapshot both answer "what is recent". Neither can reach
 * further back than the newest window, because the stream follows from a position
 * and the snapshot is bounded by one reply. A deeper seed and a compaction span
 * that fell outside the window both need "give me what is between these two
 * positions", which is what this page is.
 */
export interface RemoteSessionEventPage {
  /** Events in this page, in remote sequence order. */
  readonly events: readonly RemoteSessionEvent[]
  /** The sequence number the next page starts at. */
  readonly nextSeq: number
  /** Whether the log continues past this page. */
  readonly more: boolean
}

/**
 * Request one durable attachment's bytes by reference.
 *
 * The reference travels as JSON because it is what the remote Session log
 * carries; the agent reads the object it names and returns the exact stored
 * bytes. `kind` selects the store to read: an image is addressed by its
 * normalized object (the local side must publish those bytes verbatim, since an
 * image's id is their digest), while a file is addressed verbatim by contract.
 */
export interface AttachmentReadRequest {
  readonly kind: 'image' | 'file'
  /**
   * Durable reference, structurally an `ImageAttachmentRef` or
   * `FileAttachmentRef`. Declared as JSON-safe fields rather than importing
   * either type: the protocol package deliberately mirrors those shapes instead
   * of depending on the attachment package.
   */
  readonly ref: Record<string, unknown>
}

/** Bytes of one durable attachment, base64-encoded for the wire. */
export interface AttachmentReadResult {
  /** Canonical base64 of the exact stored bytes. */
  readonly data: string
  /** Byte length before encoding. */
  readonly bytes: number
  /** Media type for an image; absent for a verbatim file. */
  readonly mediaType?: string
  /** Display name recorded with the reference, when it has one. */
  readonly name?: string
}

/** Dense process-local Assistant stream frame forwarded by the remote agent. */
export interface RemoteAssistantFrame {
  readonly type: 'start' | 'chunk' | 'end'
  readonly attemptId: string
  readonly revision: number
  readonly turn?: number
  readonly step?: number
  readonly index?: number
  readonly time?: number
  readonly chunk?: unknown
  readonly outcome?:
    | { readonly kind: 'committed'; readonly eventType: string; readonly seq: number }
    | { readonly kind: 'abandoned' }
}

/**
 * One `timeline.edit` result, as the remote Timeline storage answered it.
 *
 * The Timeline package owns the `UserEditResult` union (import, remove, control,
 * delivery, annotate and priority arms, each with its own fields); this protocol
 * carries it verbatim rather than mirroring a union that grows with that package.
 * Failures are the route's own named business codes — `timeline/unavailable`
 * when the host composes no writable Timeline, `timeline/request-failed` when
 * the storage rejected the edit — and never take down the transport envelope.
 */
export type RemoteTimelineEditResult =
  | { readonly ok: true; readonly value: unknown }
  | {
    readonly ok: false
    readonly error: {
      readonly code: string
      readonly message: string
      readonly details?: unknown
    }
  }

/**
 * Values the remote Host's Session projection registry reports at one cut.
 *
 * The host's own projection package contributes the known keys; this protocol
 * treats every value as opaque JSON, preserving them verbatim for a local bridge
 * to publish. `migration-required` carries sequence-free cache hints instead of
 * an exact baseline.
 */
export interface RemoteSessionProjectionValues {
  readonly [key: string]: unknown
}

/**
 * One `session.projections` read, or `null` when the remote has no such Session.
 *
 * Mirrors the remote Session controller's `SessionProjectionsValue`: exact
 * sequenced values at `asOfSeq`, migration cache hints, or absence. A host that
 * cannot answer the read at all fails with the named protocol code
 * `session/projections-unavailable` rather than inventing an empty value map.
 */
export type RemoteSessionProjectionsValue =
  | {
    readonly kind: 'sequenced'
    readonly asOfSeq: number
    readonly values: RemoteSessionProjectionValues
  }
  | {
    readonly kind: 'migration-required'
    readonly values: RemoteSessionProjectionValues
  }
  | null


/** Live process-local goal activation change, forwarded from the owning Host. */
export interface RemoteGoalActivationChanged {
  /** Remote Session whose live activation changed. */
  readonly sessionId: string
  /** Current goal identity and activation, absent when no goal is current. */
  readonly goal?: {
    readonly id: string
    readonly revision: number
    readonly activation: RemoteGoalActivation
  }
}

/** Goal activation stream frame: ready, then one live change per edge. */
export type RemoteGoalActivationFrame =
  | { readonly type: 'ready' }
  | { readonly type: 'activation'; readonly change: RemoteGoalActivationChanged }

/** One invalidation frame from the remote Host's command/plugin catalogs. */
export type RemoteCatalogEventFrame = { readonly type: 'ready' | 'changed' }

/**
 * One `@` session mention candidate answered by the remote `sessionReferenceResolver`.
 *
 * Mirrors `SessionReferenceMentionCandidate` from the remote session-reference
 * package field for field, declared here rather than imported for the same reason
 * the rest of the protocol mirrors DSH shapes: the protocol stays free of DSH
 * imports so the browser bundle can read it type-only. `sessionId` and the
 * canonical `mention` name a **remote** Session; nothing is translated locally.
 */
export interface RemoteSessionReferenceCandidate {
  /** Remote Session id; never a local mirror shadow id. */
  readonly sessionId: string
  /** Latest log-backed title, falling back to the Session id. */
  readonly label: string
  /** Presentation title, preferring a subagent's creation label over {@link label}. */
  readonly displayTitle?: string
  /** Remote Session working directory, when recorded. */
  readonly cwd?: string
  /** True when the candidate's recorded `cwd` equals the requesting Session's. */
  readonly sameWorkspace: boolean
  /** Remote Session creation time in Unix epoch milliseconds. */
  readonly createdAt: number
  /** Canonical `@[label](dsh-session:…)` mention serialized into the prompt draft. */
  readonly mention: string
}

/** One `@` session mention candidate query's answer. */
export interface RemoteSessionReferenceCandidatesResult {
  /** Ranked candidates; an empty list when the remote has none. */
  readonly candidates: readonly RemoteSessionReferenceCandidate[]
}
