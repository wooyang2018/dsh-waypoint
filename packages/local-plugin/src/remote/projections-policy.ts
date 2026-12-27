/**
 * Which Session projection keys a mirrored Session may take from its Host.
 *
 * In rc5 the connected Host is the only *computation site* for Session
 * projections: its `sessionProjections` registry folds each key over the local
 * Session log and publishes whole values through the Session Controller. A
 * mirrored Session's local log is a replayed copy of a remote log, but some
 * projection units read state that does not live in the log at all — or whose
 * definitions are mounted only inside an Agent preset on the local Web host —
 * so folding the local copy yields the wrong value or no value for those keys.
 *
 * This table records, for each key rc5 may publish, what the mirror can trust:
 *
 * - `durable-replay` — the value is a pure fold of durable Session events, and
 *   replaying the remote log locally reproduces it. The local Host's own value
 *   is authoritative for a mirror.
 * - `host-process-only` — the value depends on process state or a preset-mounted
 *   unit of the host running the conversation (the remote). It is read from the
 *   remote Host through the agent's `sessionProjections` route and overlaid on
 *   the local baseline/read faces; the local fold of a mirror is never trusted.
 * - `local-view` — machine-local presentation or startup state of this client
 *   Host (blankness, a local default route, an ephemeral title snapshot...).
 *   Not a fact the remote owns and never forwarded/overlaid.
 *
 * A key absent from {@link MIRRORED_PROJECTION_POLICY} is not overlaid; the local
 * Host's value stays as computed, exactly as it was before this bridge existed.
 *
 * @module dsh-waypoint/remote/projections-policy
 */

/** How one Session projection key is owned for a mirrored Session. */
export type MirroredProjectionKind = 'durable-replay' | 'host-process-only' | 'local-view'

/** Who computes the authoritative value for a mirrored Session. */
export type MirroredProjectionOwner = 'local-host' | 'remote-host' | 'local-client'

/** One policy row. */
export interface MirroredProjectionPolicyRow {
  /** Who owns the truth for a mirrored Session. */
  readonly owner: MirroredProjectionOwner
  /** What a reader of the mirror can expect from the local registry. */
  readonly kind: MirroredProjectionKind
  /** Why, in one sentence. */
  readonly reason: string
}

/**
 * The frozen mirror policy for every Session projection key registered by the
 * pinned rc5 composition (`0.3.0-rc.5`).
 *
 * The keys were enumerated from every `sessionProjections.register(...)` call
 * and every `SessionProjectionMap` declaration in the rc5 packages (`dsh-agent`,
 * `dsh-agent-preset-registry`, `dsh-agent-team`, `dsh-action-cards`, `dsh-goal`,
 * `dsh-permission-presets`, `dsh-plan-mode`, `dsh-timeline`, `dsh-tool-todo`,
 * `dsh-message-feedback`, `dsh-compaction-basic`, `dsh-session-title`,
 * `dsh-session-stats`, `dsh-session-turn-outline`, `dsh-token-meter`,
 * `dsh-session-query`, `dsh-sandbox-policy`, `dsh-llm-retry`, `dsh-user-approval`,
 * `dsh-user-questions`, `dsh-working-directory`, `dsh-time-context`,
 * `dsh-tmux-context`, `dsh-system-prompt`, `dsh-subagent`, `dsh-tool-exec-host`,
 * `dsh-api-session-controller`, `dsh-session-auto-resume`, `dsh-tool-goal`,
 * `dsh-experimental-*`). Adding an rc5 projection key is a policy decision: name
 * it here and say which owner it has, or `projections-policy.test.ts` fails.
 */
export const MIRRORED_PROJECTION_POLICY: Readonly<Record<string, MirroredProjectionPolicyRow>> = {
  // ── durable replay: pure folds of the mirrored Session log ────────────────
  goal: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Goal is folded from goal/change events in the Session log; the remote process activation flag is read separately through remoteGoal.',
  },
  todos: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Todo items are reconstructed from todo snapshots recorded as durable Session events.',
  },
  agentPreset: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'The preset is the header value or the latest logged agent-preset/selected event.',
  },
  agentPresetSelectable: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Selectability is a pure fold of the logged preset and turn/start positions.',
  },
  modelSelection: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Model selections are durable Session events replayed into the mirror log.',
  },
  title: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'A user-titled mirrored Session carries its title in the replayed log; the local title service stands down for mirrors.',
  },
  inbox: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Pending inbox items are reconstructed from durable agent/inbox/spliced events.',
  },
  turnBoundary: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Turn and step boundaries are read from the replayed log positions.',
  },
  sessionStats: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Counters are folded from the replayed llm/usage and tool lifecycle events.',
  },
  turnOutline: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'The turn outline is a fold of turn and user message positions in the replayed log.',
  },
  tokenUsage: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Token usage is summed from replayed request/llm usage events.',
  },
  tokenMeasurement: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'The latest measurement is a fold of the durable context/measurement events.',
  },
  contextBreakdown: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'The context breakdown is folded from durable context/breakdown events.',
  },
  contextPressure: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Context pressure is derived from the durable token usage and context limit events.',
  },
  agentTeam: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Team mode toggles are logged team events replayed into the mirror.',
  },
  actionCards: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Action cards are folded from durable action-card records.',
  },
  messageFeedback: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Feedback records are durable feedback/ events replayed locally.',
  },
  compactionAnsweredRoute: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'The answered-route latch is a fold of compacted request/response events.',
  },
  conversationContinuation: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'An eligible failed turn/end is read from the mirrored log.',
  },
  approvalState: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Approval state is folded from approval/* events recorded in the log.',
  },
  sandboxMode: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'The latest sandbox/mode event is replayed into the mirror log.',
  },
  userQuestions: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Question answers are logged question events replayed into the mirror.',
  },
  workingDirectory: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Working-directory changes are durable /cd events replayed into the log.',
  },
  timeContext: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Time-context needs are read from durable time-context events.',
  },
  tmuxContext: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Tmux-context needs are read from durable tmux-context events.',
  },
  llmRetry: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Retry attempts are folded from durable llm/retry events.',
  },
  subagent: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Subagent identity is derived from the Session header and logged delegation events.',
  },
  subagentCatalog: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Catalogued children are discovered from logged delegation starts.',
  },
  subagentTiming: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Child timing is folded from logged child lifecycle events.',
  },
  systemSections: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Section admissions are folded from durable prompt admission events.',
  },
  goalToolTurn: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Goal tool availability turns are read from replayed durable events.',
  },
  worktree: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Worktree records are durable plugin:worktree events replayed into the mirror log.',
  },
  forgeWorktree: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Forge worktree status is folded from durable forge events.',
  },
  forgeChangeRequests: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Change-request bindings are folded from durable forge events.',
  },
  forkLineage: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Fork lineage is derived from the Session header parent chain and logged fork events.',
  },
  sessionAutoResumeTurn: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'Auto-resume turn markers are durable Session events.',
  },
  todoReminder: {
    owner: 'local-host',
    kind: 'local-view',
    reason: 'Reminder markers track the local Todo plugin\u2019s own reminder throttling, not a remote fact.',
  },

  // ── host-process-only: computed by the host running the Session ───────────
  plan: {
    owner: 'remote-host',
    kind: 'host-process-only',
    reason: 'The plan indicator follows a runtime switch and queued intents held by the host process; the unit is mounted inside the remote Agent preset, not the local host plane.',
  },
  permissions: {
    owner: 'remote-host',
    kind: 'host-process-only',
    reason: 'The effective permission preset depends on host-process approval policy and the host-side preset catalog; the local fold cannot see which preset the remote is enforcing.',
  },
  timeline: {
    owner: 'remote-host',
    kind: 'host-process-only',
    reason: 'Timeline reports, activity and prepared imports are produced by the remote Timeline service; the local Timeline fold is only a fallback when the remote does not advertise Timeline.',
  },

  // ── local-view: presentation or start-up facts of this machine ─────────────
  imageLimits: {
    owner: 'local-host',
    kind: 'local-view',
    reason: 'Image-intake limits are a local host configuration constant; they describe where the prompt endpoint runs, not the remote Session.',
  },
  sessionListMetadata: {
    owner: 'local-host',
    kind: 'local-view',
    reason: 'Blankness and last-prompt time describe this machine\u2019s view of the Session list row, not a remote fact.',
  },
  titleInput: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'The title input is a pure fold of the durable Session log, like title.',
  },
  titleSnapshot: {
    owner: 'local-host',
    kind: 'local-view',
    reason: 'The title snapshot is an ephemeral preview of the local title generation, not a fact the remote owns.',
  },
  workingDirectoryHost: {
    owner: 'local-host',
    kind: 'local-view',
    reason: 'The host-side working-directory helper is local start-up state of the local host composition.',
  },
  toolExecHost: {
    owner: 'local-host',
    kind: 'local-view',
    reason: 'Execution-host selection is a local host composition detail.',
  },
}

/** Keys whose authoritative value a mirrored Session must read from its remote Host. */
export function overlayKeys(): readonly string[] {
  return Object.entries(MIRRORED_PROJECTION_POLICY)
    .filter(([, row]) => row.owner === 'remote-host' && row.kind === 'host-process-only')
    .map(([key]) => key)
}

/** Whether one projection key must be overlaid from the remote Host for a mirror. */
export function isOverlayKey(key: string): boolean {
  return overlayKeys().includes(key)
}

/** The kind recorded for one key, or undefined when the key is not classified. */
export function mirroredProjectionKind(key: string): MirroredProjectionKind | undefined {
  return MIRRORED_PROJECTION_POLICY[key]?.kind
}

