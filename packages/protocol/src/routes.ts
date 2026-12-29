/**
 * Route table and path builder/parser shared by the agent and client.
 *
 * Keeping paths in one module makes a route rename a compile-time change on
 * both sides and prevents the client from hard-coding a path the agent does
 * not serve.
 *
 * @module @dsh-waypoint/protocol/routes
 */

import { AGENT_API_PREFIX } from './version.ts'
import type { RemoteTerminalInputWindow } from './terminal.ts'

/** Fixed agent routes. */
export const AGENT_ROUTES = {
  health: `${AGENT_API_PREFIX}/health`,
  host: `${AGENT_API_PREFIX}/host`,
  workspaces: `${AGENT_API_PREFIX}/workspaces`,
  sessions: `${AGENT_API_PREFIX}/sessions`,
  webUrl: `${AGENT_API_PREFIX}/web-url`,
  approvalEvents: `${AGENT_API_PREFIX}/approvals/events`,
  approvalAnswer: `${AGENT_API_PREFIX}/approvals/answer`,
  questionEvents: `${AGENT_API_PREFIX}/questions/events`,
  questionAnswer: `${AGENT_API_PREFIX}/questions/answer`,
  fileStat: `${AGENT_API_PREFIX}/files/stat`,
  fileList: `${AGENT_API_PREFIX}/files/list`,
  fileRead: `${AGENT_API_PREFIX}/files/read`,
  fileBytes: `${AGENT_API_PREFIX}/files/bytes`,
  fileWatch: `${AGENT_API_PREFIX}/files/watch`,
  fileSearch: `${AGENT_API_PREFIX}/files/search`,
  fileReferences: `${AGENT_API_PREFIX}/file-references`,
  directories: `${AGENT_API_PREFIX}/directories`,
  gitExec: `${AGENT_API_PREFIX}/git`,
  changesSummary: `${AGENT_API_PREFIX}/workspace-changes/summary`,
  changesDiff: `${AGENT_API_PREFIX}/workspace-changes/diff`,
  terminals: `${AGENT_API_PREFIX}/terminals`,
  terminalEnvironment: `${AGENT_API_PREFIX}/terminals/environment`,
  terminalShells: `${AGENT_API_PREFIX}/terminals/shells`,
  terminalWatch: `${AGENT_API_PREFIX}/terminals/watch`,
  bundlesEnsure: `${AGENT_API_PREFIX}/bundles/ensure`,
  modelCatalog: `${AGENT_API_PREFIX}/llm/catalog`,
  attachmentRead: `${AGENT_API_PREFIX}/attachments/read`,
  catalogCommands: `${AGENT_API_PREFIX}/catalog/commands`,
  catalogSkills: `${AGENT_API_PREFIX}/catalog/skills`,
  catalogEvents: `${AGENT_API_PREFIX}/catalog/events`,
  goalActivationEvents: `${AGENT_API_PREFIX}/goals/activation-events`,
  commandExecute: `${AGENT_API_PREFIX}/commands/execute`,
  scheduleCatalog: `${AGENT_API_PREFIX}/schedule/catalog`,
  scheduleList: `${AGENT_API_PREFIX}/schedule/list`,
  scheduleView: `${AGENT_API_PREFIX}/schedule/view`,
  scheduleHistory: `${AGENT_API_PREFIX}/schedule/history`,
  scheduleCreate: `${AGENT_API_PREFIX}/schedule/create`,
  scheduleEdit: `${AGENT_API_PREFIX}/schedule/edit`,
  scheduleRun: `${AGENT_API_PREFIX}/schedule/run`,
  scheduleDeleteInactive: `${AGENT_API_PREFIX}/schedule/delete-inactive`,
  scheduleDeliveryLimits: `${AGENT_API_PREFIX}/schedule/delivery-limits`,
  scheduleEvents: `${AGENT_API_PREFIX}/schedule/events`,
  /**
   * Apply one user edit to the remote host's active Timeline storage.
   *
   * The Timeline panel's own RPC channel (`/timeline`) only exists on the
   * Host's web server; this route is how a mirrored Session's edits reach
   * the process that owns the Timeline projection instead of landing on the
   * local mirror.
   */
  timelineEdit: `${AGENT_API_PREFIX}/timeline/edit`,
  /**
   * Ask the remote `sessionReferenceResolver` for `@` session mention candidates.
   *
   * A static POST rather than a `/sessions/:id/...` sub-resource: the request
   * body carries the remote Session id and the optional query text, and the
   * candidate list is about that Session's ranking context rather than the
   * Session's own state. The resolver reads the remote registry without
   * resuming a cold Session.
   */
  sessionReferenceCandidates: `${AGENT_API_PREFIX}/session-reference-candidates`,
  /**
   * Check which of a draft folder list are unavailable on the Host that owns a
   * workspace environment. Not workspace-addressed: the list need not be stored
   * in any environment yet.
   */
  workspaceResourcesCheck: `${AGENT_API_PREFIX}/workspace-resources/check`,
} as const

/** Path of the Host-wide Schedule task catalog. */
export function scheduleCatalogPath(): string {
  return AGENT_ROUTES.scheduleCatalog
}

/** One decoded agent route. */
export type AgentRoute =
  | { readonly kind: 'health' }
  | { readonly kind: 'host' }
  | { readonly kind: 'workspaces' }
  | { readonly kind: 'sessions' }
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'session-events'; readonly sessionId: string }
  | { readonly kind: 'session-event-page'; readonly sessionId: string }
  | { readonly kind: 'session-assistant-events'; readonly sessionId: string }
  | { readonly kind: 'session-model'; readonly sessionId: string }
  | { readonly kind: 'session-approval'; readonly sessionId: string }
  | { readonly kind: 'session-preset'; readonly sessionId: string }
  | { readonly kind: 'session-prompt'; readonly sessionId: string }
  | { readonly kind: 'session-cancel'; readonly sessionId: string }
  | { readonly kind: 'session-resume-queue'; readonly sessionId: string }
  | { readonly kind: 'session-fork'; readonly sessionId: string }
  | { readonly kind: 'session-subagents'; readonly sessionId: string }
  | { readonly kind: 'session-subagent'; readonly sessionId: string; readonly childId: string }
  | { readonly kind: 'session-subagent-dispose'; readonly sessionId: string; readonly childId: string }
  | { readonly kind: 'session-subagent-prompt'; readonly sessionId: string; readonly childId: string }
  | { readonly kind: 'session-subagent-interrupt'; readonly sessionId: string; readonly childId: string }
  | { readonly kind: 'session-subagent-model'; readonly sessionId: string; readonly childId: string }
  | { readonly kind: 'session-message-feedback'; readonly sessionId: string }
  | { readonly kind: 'session-message-feedback-delete'; readonly sessionId: string }
  | { readonly kind: 'session-feedback'; readonly sessionId: string }
  | { readonly kind: 'session-archive'; readonly sessionId: string }
  | { readonly kind: 'session-unarchive'; readonly sessionId: string }
  | { readonly kind: 'session-rename'; readonly sessionId: string }
  | { readonly kind: 'session-working-directory'; readonly sessionId: string }
  | { readonly kind: 'session-goals'; readonly sessionId: string }
  /**
   * One non-activating read of the remote registry's Session projections.
   *
   * `GET /sessions/:sessionId/projections` returns the same
   * `SessionProjectionsValue` the remote Host's Session controller answers
   * its own browser, or `null` when the Session is absent there.
   */
  | { readonly kind: 'session-projections'; readonly sessionId: string }
  | { readonly kind: 'session-team'; readonly sessionId: string }
  | { readonly kind: 'session-pending'; readonly sessionId: string }
  | { readonly kind: 'session-queue'; readonly sessionId: string }
  | { readonly kind: 'session-jobs'; readonly sessionId: string }
  | { readonly kind: 'session-job-kill'; readonly sessionId: string; readonly jobId: string }
  | { readonly kind: 'session-job-follow'; readonly sessionId: string; readonly jobId: string }
  | { readonly kind: 'workspace-sessions'; readonly workspaceId: string }
  | { readonly kind: 'workspace-sessions-all'; readonly workspaceId: string }
  | { readonly kind: 'workspace-rename'; readonly workspaceId: string }
  | { readonly kind: 'workspace-delete'; readonly workspaceId: string }
  | { readonly kind: 'workspace-environment'; readonly workspaceId: string }
  | { readonly kind: 'workspace-resources-check' }
  | { readonly kind: 'web-url' }
  | { readonly kind: 'approval-events' }
  | { readonly kind: 'approval-answer' }
  | { readonly kind: 'question-events' }
  | { readonly kind: 'question-answer' }
  | { readonly kind: 'file-stat' }
  | { readonly kind: 'file-list' }
  | { readonly kind: 'file-read' }
  | { readonly kind: 'file-bytes' }
  | { readonly kind: 'file-watch' }
  | { readonly kind: 'file-search' }
  | { readonly kind: 'file-references' }
  | { readonly kind: 'directory-list' }
  | { readonly kind: 'git-exec' }
  | { readonly kind: 'changes-summary' }
  | { readonly kind: 'changes-diff' }
  | { readonly kind: 'model-catalog' }
  | { readonly kind: 'attachment-read' }
  | { readonly kind: 'catalog-commands' }
  | { readonly kind: 'catalog-skills' }
  | { readonly kind: 'catalog-events' }
  | { readonly kind: 'goal-activation-events' }
  | { readonly kind: 'command-execute' }
  | { readonly kind: 'schedule-catalog' }
  | { readonly kind: 'schedule-list' }
  | { readonly kind: 'schedule-view' }
  | { readonly kind: 'schedule-history' }
  | { readonly kind: 'schedule-create' }
  | { readonly kind: 'schedule-edit' }
  | { readonly kind: 'schedule-run' }
  | { readonly kind: 'schedule-delete-inactive' }
  | { readonly kind: 'schedule-delivery-limits' }
  | { readonly kind: 'schedule-events' }
  | { readonly kind: 'timeline-edit' }
  | { readonly kind: 'session-reference-candidates' }
  | { readonly kind: 'terminals' }
  | { readonly kind: 'terminal-environment' }
  | { readonly kind: 'terminal-shells' }
  | { readonly kind: 'terminal-watch' }
  | { readonly kind: 'terminal-attach'; readonly terminalId: string }
  | { readonly kind: 'terminal-input'; readonly terminalId: string }
  | { readonly kind: 'terminal-rename'; readonly terminalId: string }
  | { readonly kind: 'terminal-close'; readonly terminalId: string }
  | { readonly kind: 'terminal-retain'; readonly terminalId: string }
  | { readonly kind: 'terminal-read-screen'; readonly terminalId: string }
  | { readonly kind: 'terminal-activity'; readonly terminalId: string }
  | { readonly kind: 'terminal-hand-back'; readonly terminalId: string }
  | { readonly kind: 'forge-panel-call'; readonly sessionId: string }
  | { readonly kind: 'forge-panel-watch'; readonly sessionId: string }
  | { readonly kind: 'worktree-ui-call'; readonly sessionId: string }
  | { readonly kind: 'worktree-ui-watch'; readonly sessionId: string }
  | { readonly kind: 'bundles-ensure' }

/** Path of the session list for one workspace. */
export function workspaceSessionsPath(workspaceId: string): string {
  return `${AGENT_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/sessions`
}

/**
 * Path that renames one remote workspace registration.
 *
 * A workspace title is a fact of the registry that owns it: the remote record is
 * what its own sidebar lists, and the local mirror's row is named after it. A
 * local-only rename would survive until the next catalog read and then silently
 * revert, so the write travels to the host and the reply carries the accepted
 * title — the same shape `sessionRenamePath` uses for the same reason.
 */
export function workspaceRenamePath(workspaceId: string): string {
  return `${AGENT_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/rename`
}

/**
 * Path that removes one remote workspace registration.
 *
 * Only the registration: the host keeps the directory and every session log, and
 * its sessions reappear under Ungrouped in the remote sidebar — DSH's own
 * semantics for "remove from the workspace list". The local mirror row is
 * retired separately, and re-adding the path restores it.
 */
export function workspaceDeletePath(workspaceId: string): string {
  return `${AGENT_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/delete`
}

/**
 * Path that reads one remote workspace's default environment.
 *
 * Read on demand when a mirrored workspace's “Edit workspace” dialog opens: the
 * local mirror never keeps a copy of the remote resource list.
 */
export function workspaceEnvironmentPath(workspaceId: string): string {
  return `${AGENT_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/environment`
}

/**
 * Path that replaces one remote workspace's default environment resource list.
 *
 * The write lands on the owning Host through its own environment store: the
 * local mirror's environment row keeps this machine's anchor and never receives
 * a remote path (the local store would check it with `stat` here).
 */
export function workspaceEnvironmentUpdatePath(workspaceId: string): string {
  return workspaceEnvironmentPath(workspaceId)
}

/** Path of the availability check for a draft folder list on the Host. */
export function workspaceResourcesCheckPath(): string {
  return AGENT_ROUTES.workspaceResourcesCheck
}

/**
 * The suffixes one Session path can carry, and the route kind each means.
 *
 * One table because three spellings would otherwise describe the same route: the builder
 * wrote `/model`, the matcher compared `parts[1] === 'model'`, and the kind union
 * said `'session-model'`. Adding a route meant editing three places, and missing
 * one produced a route that built correctly and 404'd when called.
 *
 * `jobs` covers `/sessions/:id/jobs`; the three-segment
 * `/sessions/:id/jobs/:jobId` stream is matched separately because it carries a
 * second identifier.
 */
export const SESSION_ROUTE_SUFFIXES = {
  events: 'session-events',
  'event-page': 'session-event-page',
  'assistant-events': 'session-assistant-events',
  model: 'session-model',
  approval: 'session-approval',
  preset: 'session-preset',
  prompt: 'session-prompt',
  cancel: 'session-cancel',
  'resume-queue': 'session-resume-queue',
  fork: 'session-fork',
  subagents: 'session-subagents',
  'message-feedback': 'session-message-feedback',
  feedback: 'session-feedback',
  archive: 'session-archive',
  unarchive: 'session-unarchive',
  rename: 'session-rename',
  'working-directory': 'session-working-directory',
  goals: 'session-goals',
  projections: 'session-projections',
  team: 'session-team',
  jobs: 'session-jobs',
  pending: 'session-pending',
  queue: 'session-queue',
} as const satisfies Record<string, AgentRoute['kind']>

/** One Session sub-resource path, from the table's own key. */
function sessionSuffixPath(sessionId: string, suffix: keyof typeof SESSION_ROUTE_SUFFIXES): string {
  return `${sessionPath(sessionId)}/${suffix}`
}

/** Path of one session snapshot. */
export function sessionPath(sessionId: string): string {
  return `${AGENT_API_PREFIX}/sessions/${encodeURIComponent(sessionId)}`
}

/** Path that accepts a model selection for one session. */
export function sessionModelPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'model')
}

/**
 * Path that changes one session's approval policy.
 *
 * The policy is a Session-log fact (`approval/policy`) that the agent loop reads
 * on its next step, so it belongs to the process that runs the conversation. A
 * mirrored Session that recorded it here would show a policy the host never
 * adopted — and the notice that explains the change is injected into the remote
 * conversation, where it can be read.
 */
export function sessionApprovalPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'approval')
}

/**
 * `/sessions/:id/preset` — switch one Session's agent preset on the host that owns it.
 *
 * @param sessionId - remote Session whose preset is changing.
 * @returns the absolute agent route.
 */
export function sessionPresetPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'preset')
}

/** Path that accepts a prompt for one session. */
export function sessionPromptPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'prompt')
}

/** Path that cancels one session's active turn. */
export function sessionCancelPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'cancel')
}

/** Path that wakes an idle Session to consume its already-pending inbox. */
export function sessionResumeQueuePath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'resume-queue')
}

/**
 * Path that forks one remote session on its owning host.
 *
 * The host owns both halves of a fork: the event prefix is read from its log and
 * the child is created in its own Agent registry, attached to the source
 * Session's workspace. The reply is the child's remote id, which the caller
 * mirrors before answering a local fork request.
 */
export function sessionForkPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'fork')
}

/**
 * Path that starts one subagent under a remote session.
 *
 * The backend is named in the body rather than the path: a host composes its own
 * set of subagent backends (`spawn`, `fork`, …), so which names exist is a fact
 * about that profile and not about this route.
 */
export function sessionSubagentStartPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'subagents')
}

/**
 * Path of one forwarded child's activation observation.
 *
 * Kept under the parent Session, not under the child: the activation was created
 * for that parent, and a receipt is only addressable by the Session that owns it.
 */
export function sessionSubagentPath(sessionId: string, childId: string): string {
  return `${sessionSubagentStartPath(sessionId)}/${encodeURIComponent(childId)}`
}

/** Path that closes one forwarded child's activation. */
export function sessionSubagentDisposePath(sessionId: string, childId: string): string {
  return `${sessionSubagentPath(sessionId, childId)}/dispose`
}

/**
 * Path that delivers one browser-authored message to a continuable child.
 *
 * Addressed under the parent Session, like the child's activation: the parent
 * is the tree root DSH resolves the child under, and the host validates the
 * pair rather than trusting the caller's child id alone.
 */
export function sessionSubagentPromptPath(sessionId: string, childId: string): string {
  return `${sessionSubagentPath(sessionId, childId)}/prompt`
}

/** Path that interrupts a running child's turn on the host that owns it. */
export function sessionSubagentInterruptPath(sessionId: string, childId: string): string {
  return `${sessionSubagentPath(sessionId, childId)}/interrupt`
}

/** Path that applies a user-authority model choice to one continuable child. */
export function sessionSubagentModelPath(sessionId: string, childId: string): string {
  return `${sessionSubagentPath(sessionId, childId)}/model`
}

/** Path that creates or replaces per-message feedback on a remote Session. */
export function sessionMessageFeedbackPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'message-feedback')
}

/** Path that deletes per-message feedback on a remote Session. */
export function sessionMessageFeedbackDeletePath(sessionId: string): string {
  return `${sessionMessageFeedbackPath(sessionId)}/delete`
}

/** Path that records Session-level feedback on a remote Session. */
export function sessionFeedbackPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'feedback')
}

/** Path that archives one remote session. */
export function sessionArchivePath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'archive')
}

/**
 * Path that unarchives one remote session.
 *
 * The counterpart of {@link sessionArchivePath}: archiving a mirrored Session is
 * only safe when the remote can be restored again, so both travel together.
 */
export function sessionUnarchivePath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'unarchive')
}

/**
 * Path that renames one remote session.
 *
 * A rename is the one title mutation that has to reach the Session's owner. The
 * remote writes `session/title` itself and the mirror replays it, so the title
 * ends up stored where the Session lives rather than only in a local projection.
 */
export function sessionRenamePath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'rename')
}

/**
 * Path that changes one Session's working directory on its owning host.
 *
 * The directory is a fact of the remote execution world: the process that runs
 * the Agent commits `workspace-root/change`, and the mirror replays it, so
 * the change must be asked of that process rather than written locally.
 */
export function sessionWorkingDirectoryPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'working-directory')
}

/**
 * Path that performs one goal operation on the Session's owning host.
 *
 * The operation travels in the body, not the path: the owner's goal service is
 * what validates it, and a path segment per operation would let a client and an
 * agent disagree about the set without either failing loudly.
 */
export function sessionGoalsPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'goals')
}

/**
 * Path that reads one remote Session's registry projections.
 *
 * A non-activating read: the remote Session controller answers from its live
 * projection registry or a passive cold observation, without resuming the
 * Session or writing its log.
 */
export function sessionProjectionsPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'projections')
}

/** Path that sets one Session tree's Team mode on its owning host. */
export function sessionTeamPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'team')
}

/**
 * Path of one Session's pending input: the queue and the plan selection.
 *
 * The mirror keeps no queue of its own, so this is where a queued message
 * actually lives. It is a read rather than a stream for the same reason the
 * snapshot is one: a pending item is small, changes only when somebody acts, and
 * the mirror already polls the host on a timer whose result this read joins.
 *
 * The two subjects travel together because they are the same question — "what has
 * this Session accepted but not yet acted on" — and because a second route would
 * need its own capability flag, its own error translation and its own refresh
 * point for no gain.
 */
export function sessionPendingPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'pending')
}

/**
 * Path that mutates one Session's queue on its owning host.
 *
 * The queue lives there, so the edit, the removal and the steer are all that
 * host's own `sessionController.updateQueue` — including the item ids it minted.
 * A mirror that answered them itself would be editing a list the remote has never
 * heard of, and the item id it was given would be its own invention.
 */
export function sessionQueuePath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'queue')
}

/**
 * Path of one Session's remote job roster stream.
 *
 * The roster is a stream rather than a snapshot because the remote panel is a
 * stream: the owning host coalesces lifecycle commits into whole-set frames, and
 * projecting that once on this side would need the same bookkeeping twice.
 */
export function sessionJobsPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'jobs')
}

/**
 * Path of one remote job's output observation stream.
 *
 * `from` is an absolute byte offset in the job's output ring, resuming where a
 * previous frame's `next` left off; omitting it starts at the oldest retained
 * byte.
 */
export function sessionJobFollowPath(sessionId: string, jobId: string, from?: number): string {
  const base = `${sessionJobsPath(sessionId)}/${encodeURIComponent(jobId)}`
  return from === undefined ? base : `${base}?from=${encodeURIComponent(String(from))}`
}

/**
 * `/sessions/:id/jobs/:jobId/kill` — stop one job on the host that owns it.
 *
 * @param sessionId - remote Session the job belongs to.
 * @param jobId - job id in the host's registry.
 * @returns the absolute agent route.
 */
export function sessionJobKillPath(sessionId: string, jobId: string): string {
  return `${sessionJobFollowPath(sessionId, jobId)}/kill`
}

/** Path of one session's live event stream. */
export function sessionEventsPath(sessionId: string, cursor?: number): string {
  const base = sessionSuffixPath(sessionId, 'events')
  return cursor === undefined ? base : `${base}?cursor=${encodeURIComponent(String(cursor))}`
}

/**
 * One explicit page of a Session's durable log.
 *
 * Distinct from {@link sessionEventsPath}, which is the *live* stream: that one
 * follows from a cursor and only answers for a Session this host has loaded, so it
 * cannot be used to reach further back than the newest snapshot. This route reads
 * the persisted log between two positions and answers immediately, which is what a
 * deeper seed window and a re-placeable compaction span both need.
 *
 * @param sessionId - Session whose log is read.
 * @param from - first sequence number to include.
 * @param count - maximum number of events to return.
 * @returns the absolute agent route.
 */
export function sessionEventPagePath(sessionId: string, from: number, count: number): string {
  const base = sessionSuffixPath(sessionId, 'event-page')
  return `${base}?from=${encodeURIComponent(String(from))}&count=${encodeURIComponent(String(count))}`
}

/** Path of one session's live Assistant stream. */
export function sessionAssistantEventsPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'assistant-events')
}

/** Path for one remote file watch stream. */
export function fileWatchPath(path: string): string {
  return `${AGENT_ROUTES.fileWatch}?path=${encodeURIComponent(path)}`
}

/** Path for one remote directory picker listing. */
export function directoryListPath(path: string): string {
  return `${AGENT_ROUTES.directories}?path=${encodeURIComponent(path)}`
}

/** Append the Session identity (and optional extras) a terminal route needs. */
function terminalQuery(sessionId: string, extras: Readonly<Record<string, string | undefined>> = {}): string {
  const query = new URLSearchParams({ sessionId })
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) query.set(key, value)
  }
  return `?${query.toString()}`
}

/** Path of one Session's terminal roster. */
export function terminalListPath(sessionId: string): string {
  return `${AGENT_ROUTES.terminals}${terminalQuery(sessionId)}`
}

/** Path of one Session's terminal environment. */
export function terminalEnvironmentPath(sessionId: string): string {
  return `${AGENT_ROUTES.terminalEnvironment}${terminalQuery(sessionId)}`
}

/** Path of the shells discovered in one Session's execution environment. */
export function terminalShellsPath(sessionId: string): string {
  return `${AGENT_ROUTES.terminalShells}${terminalQuery(sessionId)}`
}

/** Path of one Session's terminal roster stream. */
export function terminalWatchPath(sessionId: string): string {
  return `${AGENT_ROUTES.terminalWatch}${terminalQuery(sessionId)}`
}

/** Path of one terminal attachment stream. */
export function terminalAttachPath(
  sessionId: string,
  id: string,
  attachment: string,
  window?: RemoteTerminalInputWindow,
): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/attach${terminalQuery(sessionId, {
    attachment,
    windowMaxBytes: window === undefined ? undefined : String(window.maxBytes),
    windowFrameOverheadBytes: window === undefined ? undefined : String(window.frameOverheadBytes),
  })}`
}

/** Path that accepts one or more ordered terminal input/resize commands. */
export function terminalInputPath(sessionId: string, id: string, attachment: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/input${terminalQuery(sessionId, { attachment })}`
}

/** Path that renames one terminal. */
export function terminalRenamePath(sessionId: string, id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/rename${terminalQuery(sessionId)}`
}

/** Path that closes one terminal. */
export function terminalClosePath(sessionId: string, id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/close${terminalQuery(sessionId)}`
}

/** Path of one terminal's window-hold stream. */
export function terminalRetainPath(sessionId: string, id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/retain${terminalQuery(sessionId)}`
}

/**
 * Path of one native Forge panel call on a remote Session.
 *
 * The Session lives in the path, not in the body: a request body cannot replace
 * which Session the call addresses. The body is a `ForgePanelRequest` whose
 * fields exclude `sessionId`.
 */
export function forgePanelCallPath(sessionId: string): string {
  return `${sessionPath(sessionId)}/forge-panel/call`
}

/**
 * Path of one native Forge panel watch on a remote Session. The request body
 * chooses the method and carries its non-Session arguments.
 */
export function forgePanelWatchPath(sessionId: string): string {
  return `${sessionPath(sessionId)}/forge-panel/watch`
}

/**
 * Path of one native `worktreeUi` call on a remote Session.
 *
 * The Session lives in the path, not in the body: a request body cannot replace
 * which Session the call addresses. The body is a `WorktreeUiRequest` whose
 * fields exclude `sessionId`.
 */
export function worktreeUiCallPath(sessionId: string): string {
  return `${sessionPath(sessionId)}/worktree/call`
}

/**
 * Path of one native `worktreeUi` watch on a remote Session. The request body
 * chooses the method and carries its non-Session arguments.
 */
export function worktreeUiWatchPath(sessionId: string): string {
  return `${sessionPath(sessionId)}/worktree/watch`
}

/** Path that reconciles one managed optional bundle in the remote profile. */
export function bundlesEnsurePath(): string {
  return AGENT_ROUTES.bundlesEnsure
}

/** Path that renders one page of a terminal's screen. */
export function terminalReadScreenPath(sessionId: string, id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/read-screen${terminalQuery(sessionId)}`
}

/** Path that observes whether one terminal's shell is running a command. */
export function terminalActivityPath(sessionId: string, id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/activity${terminalQuery(sessionId)}`
}

/** Path that returns input control of an Agent terminal to its Agent. */
export function terminalHandBackPath(sessionId: string, id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/hand-back${terminalQuery(sessionId)}`
}

/** Encode a path segment after validating it is not empty. */
function segment(value: string): string | undefined {
  if (value === '') return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    return undefined
  }
  // A decoded segment is an opaque id. A control character is never part of
  // one, and `%00` would otherwise reach a handler and land in logs as a line
  // break. A separator is allowed: `%2F` is how an id that contains one is
  // carried (`workspaceSessionsPath('workspace/a')`), and the id never becomes
  // a filesystem path.
  if (/[\u0000-\u001f\u007f]/u.test(decoded)) return undefined
  return decoded
}

const SESSION_PREFIX = `${AGENT_API_PREFIX}/sessions/`
const WORKSPACE_PREFIX = `${AGENT_API_PREFIX}/workspaces/`

/**
 * Every fixed-path route, keyed by the path it answers.
 *
 * The key type is the union of `AGENT_ROUTES`' own values rather than `string`,
 * which is what makes this table total: adding a constant there and forgetting it
 * here is a missing property `tsc` names, not a route that builds and then 404s.
 * That was the failure the twenty-six `case` labels this replaced invited — they
 * restated the same list beside it with no link to it, so the two could disagree
 * silently and only a request could tell.
 *
 * The parameterised paths (`terminals/:id`, `sessions/:id/...`, `workspaces/:id/...`)
 * are not here: they are matched by prefix below, because no finite table can hold
 * a path with a runtime identifier in it.
 */
const STATIC_ROUTES = {
  [AGENT_ROUTES.health]: { kind: 'health' },
  [AGENT_ROUTES.host]: { kind: 'host' },
  [AGENT_ROUTES.workspaces]: { kind: 'workspaces' },
  [AGENT_ROUTES.sessions]: { kind: 'sessions' },
  [AGENT_ROUTES.webUrl]: { kind: 'web-url' },
  [AGENT_ROUTES.approvalEvents]: { kind: 'approval-events' },
  [AGENT_ROUTES.approvalAnswer]: { kind: 'approval-answer' },
  [AGENT_ROUTES.questionEvents]: { kind: 'question-events' },
  [AGENT_ROUTES.questionAnswer]: { kind: 'question-answer' },
  [AGENT_ROUTES.fileStat]: { kind: 'file-stat' },
  [AGENT_ROUTES.fileList]: { kind: 'file-list' },
  [AGENT_ROUTES.fileRead]: { kind: 'file-read' },
  [AGENT_ROUTES.fileBytes]: { kind: 'file-bytes' },
  [AGENT_ROUTES.fileWatch]: { kind: 'file-watch' },
  [AGENT_ROUTES.fileSearch]: { kind: 'file-search' },
  [AGENT_ROUTES.fileReferences]: { kind: 'file-references' },
  [AGENT_ROUTES.directories]: { kind: 'directory-list' },
  [AGENT_ROUTES.gitExec]: { kind: 'git-exec' },
  [AGENT_ROUTES.changesSummary]: { kind: 'changes-summary' },
  [AGENT_ROUTES.changesDiff]: { kind: 'changes-diff' },
  [AGENT_ROUTES.modelCatalog]: { kind: 'model-catalog' },
  [AGENT_ROUTES.attachmentRead]: { kind: 'attachment-read' },
  [AGENT_ROUTES.catalogCommands]: { kind: 'catalog-commands' },
  [AGENT_ROUTES.catalogSkills]: { kind: 'catalog-skills' },
  [AGENT_ROUTES.catalogEvents]: { kind: 'catalog-events' },
  [AGENT_ROUTES.goalActivationEvents]: { kind: 'goal-activation-events' },
  [AGENT_ROUTES.commandExecute]: { kind: 'command-execute' },
  [AGENT_ROUTES.scheduleCatalog]: { kind: 'schedule-catalog' },
  [AGENT_ROUTES.scheduleList]: { kind: 'schedule-list' },
  [AGENT_ROUTES.scheduleView]: { kind: 'schedule-view' },
  [AGENT_ROUTES.scheduleHistory]: { kind: 'schedule-history' },
  [AGENT_ROUTES.scheduleCreate]: { kind: 'schedule-create' },
  [AGENT_ROUTES.scheduleEdit]: { kind: 'schedule-edit' },
  [AGENT_ROUTES.scheduleRun]: { kind: 'schedule-run' },
  [AGENT_ROUTES.scheduleDeleteInactive]: { kind: 'schedule-delete-inactive' },
  [AGENT_ROUTES.scheduleDeliveryLimits]: { kind: 'schedule-delivery-limits' },
  [AGENT_ROUTES.scheduleEvents]: { kind: 'schedule-events' },
  [AGENT_ROUTES.timelineEdit]: { kind: 'timeline-edit' },
  [AGENT_ROUTES.sessionReferenceCandidates]: { kind: 'session-reference-candidates' },
  [AGENT_ROUTES.terminals]: { kind: 'terminals' },
  [AGENT_ROUTES.terminalEnvironment]: { kind: 'terminal-environment' },
  [AGENT_ROUTES.terminalShells]: { kind: 'terminal-shells' },
  [AGENT_ROUTES.terminalWatch]: { kind: 'terminal-watch' },
  [AGENT_ROUTES.bundlesEnsure]: { kind: 'bundles-ensure' },
  [AGENT_ROUTES.workspaceResourcesCheck]: { kind: 'workspace-resources-check' },
} as const satisfies Record<(typeof AGENT_ROUTES)[keyof typeof AGENT_ROUTES], AgentRoute>

/**
 * Match a pathname (without query string) against the agent route table.
 * Returns undefined for unknown paths so the caller can answer 404.
 */
export function matchAgentRoute(pathname: string): AgentRoute | undefined {
  const fixed = (STATIC_ROUTES as Record<string, AgentRoute | undefined>)[pathname]
  if (fixed !== undefined) return fixed
  if (pathname.startsWith(`${AGENT_ROUTES.terminals}/`)) return matchTerminalRoute(pathname)
  if (pathname.startsWith(SESSION_PREFIX)) return matchSessionRoute(pathname)
  if (pathname.startsWith(WORKSPACE_PREFIX)) return matchWorkspaceRoute(pathname)
  return undefined
}

/**
 * `/terminals/:id/<verb>` — one terminal and the operation addressed at it.
 *
 * Split out of {@link matchAgentRoute} so that function reads as "a fixed path, a
 * Terminal family, a Session family, a Workspace family, or nothing". Each family
 * carries its own segment rules, and inlining three of them made one function of
 * seventy-five lines whose branching was four unrelated grammars added together.
 *
 * @param pathname - a path already known to start with the terminals route.
 * @returns the decoded route, or undefined when the tail is not one of the verbs.
 */
function matchTerminalRoute(pathname: string): AgentRoute | undefined {
  const rest = pathname.slice(`${AGENT_ROUTES.terminals}/`.length)
  const parts = rest.split('/')
  if (parts.length !== 2) return undefined
  const terminalId = segment(parts[0] ?? '')
  if (terminalId === undefined) return undefined
  if (parts[1] === 'attach') return { kind: 'terminal-attach', terminalId }
  if (parts[1] === 'input') return { kind: 'terminal-input', terminalId }
  if (parts[1] === 'rename') return { kind: 'terminal-rename', terminalId }
  if (parts[1] === 'close') return { kind: 'terminal-close', terminalId }
  if (parts[1] === 'retain') return { kind: 'terminal-retain', terminalId }
  if (parts[1] === 'read-screen') return { kind: 'terminal-read-screen', terminalId }
  if (parts[1] === 'activity') return { kind: 'terminal-activity', terminalId }
  if (parts[1] === 'hand-back') return { kind: 'terminal-hand-back', terminalId }
  return undefined
}

/**
 * `/sessions/:id[/<suffix>]` — a Session itself, its sub-resources, a job's output
 * stream, and a forwarded subagent addressed under its parent.
 *
 * The sub-resource kinds come from {@link SESSION_ROUTE_SUFFIXES} rather than from
 * a chain of comparisons, so adding one is a table entry. The three multi-segment
 * shapes stay explicit because their depth and their second segment are part of
 * the route, not a lookup.
 *
 * @param pathname - a path already known to start with the sessions route.
 * @returns the decoded route, or undefined when the tail matches no shape.
 */
function matchSessionRoute(pathname: string): AgentRoute | undefined {
  const rest = pathname.slice(SESSION_PREFIX.length)
  const parts = rest.split('/')
  if (parts.length === 1) {
    const sessionId = segment(parts[0] ?? '')
    return sessionId === undefined ? undefined : { kind: 'session', sessionId }
  }
  if (parts.length === 2) {
    const sessionId = segment(parts[0] ?? '')
    if (sessionId === undefined) return undefined
    // Every Session sub-resource is one table entry. The cast is the price of a
    // computed kind: each `AgentRoute` variant pairs its literal with its own
    // payload, which a value read from a table cannot prove here.
    const kind = (SESSION_ROUTE_SUFFIXES as Record<string, AgentRoute['kind'] | undefined>)[parts[1] ?? '']
    if (kind !== undefined) return { kind, sessionId } as AgentRoute
  }
  // `/sessions/:id/jobs/:jobId` — one job's observation stream. The job id is
  // an opaque registry id (`bash-1a2b…`), so it is decoded like every other
  // segment and never becomes a path.
  if (parts.length === 3 && parts[1] === 'jobs') {
    const sessionId = segment(parts[0] ?? '')
    const jobId = segment(parts[2] ?? '')
    if (sessionId === undefined || jobId === undefined) return undefined
    return { kind: 'session-job-follow', sessionId, jobId }
  }
  // `/sessions/:id/subagents/:childId` — one forwarded child's activation, and
  // `/…/dispose` its close. Addressed under the parent because that is who owns
  // the activation; the child id is a Session id and is decoded like one.
  if (parts.length === 3 && parts[1] === 'subagents') {
    const sessionId = segment(parts[0] ?? '')
    const childId = segment(parts[2] ?? '')
    if (sessionId === undefined || childId === undefined) return undefined
    return { kind: 'session-subagent', sessionId, childId }
  }
  // `/sessions/:id/jobs/:jobId/kill` — stop one job in the registry that owns it.
  // Addressed under the parent Session because that is who owns the roster, and
  // the job id is decoded like every other opaque segment.
  if (parts.length === 4 && parts[1] === 'jobs' && parts[3] === 'kill') {
    const sessionId = segment(parts[0] ?? '')
    const jobId = segment(parts[2] ?? '')
    if (sessionId === undefined || jobId === undefined) return undefined
    return { kind: 'session-job-kill', sessionId, jobId }
  }
  if (parts.length === 4 && parts[1] === 'subagents' && parts[3] === 'dispose') {
    const sessionId = segment(parts[0] ?? '')
    const childId = segment(parts[2] ?? '')
    if (sessionId === undefined || childId === undefined) return undefined
    return { kind: 'session-subagent-dispose', sessionId, childId }
  }
  if (parts.length === 4 && parts[1] === 'subagents' && parts[3] === 'prompt') {
    const sessionId = segment(parts[0] ?? '')
    const childId = segment(parts[2] ?? '')
    if (sessionId === undefined || childId === undefined) return undefined
    return { kind: 'session-subagent-prompt', sessionId, childId }
  }
  if (parts.length === 4 && parts[1] === 'subagents' && parts[3] === 'interrupt') {
    const sessionId = segment(parts[0] ?? '')
    const childId = segment(parts[2] ?? '')
    if (sessionId === undefined || childId === undefined) return undefined
    return { kind: 'session-subagent-interrupt', sessionId, childId }
  }
  if (parts.length === 4 && parts[1] === 'subagents' && parts[3] === 'model') {
    const sessionId = segment(parts[0] ?? '')
    const childId = segment(parts[2] ?? '')
    if (sessionId === undefined || childId === undefined) return undefined
    return { kind: 'session-subagent-model', sessionId, childId }
  }
  if (parts.length === 3 && parts[1] === 'message-feedback' && parts[2] === 'delete') {
    const sessionId = segment(parts[0] ?? '')
    if (sessionId === undefined) return undefined
    return { kind: 'session-message-feedback-delete', sessionId }
  }
  if (parts.length === 3 && parts[1] === 'forge-panel') {
    const sessionId = segment(parts[0] ?? '')
    if (sessionId === undefined) return undefined
    if (parts[2] === 'call') return { kind: 'forge-panel-call', sessionId }
    if (parts[2] === 'watch') return { kind: 'forge-panel-watch', sessionId }
  }
  if (parts.length === 3 && parts[1] === 'worktree') {
    const sessionId = segment(parts[0] ?? '')
    if (sessionId === undefined) return undefined
    if (parts[2] === 'call') return { kind: 'worktree-ui-call', sessionId }
    if (parts[2] === 'watch') return { kind: 'worktree-ui-watch', sessionId }
  }
  return undefined
}

/**
 * `/workspaces/:id/<verb>` — one workspace and the operation addressed at it.
 *
 * @param pathname - a path already known to start with the workspaces route.
 * @returns the decoded route, or undefined when the tail is not one of the verbs.
 */
function matchWorkspaceRoute(pathname: string): AgentRoute | undefined {
  const rest = pathname.slice(WORKSPACE_PREFIX.length)
  const parts = rest.split('/')
  if (parts.length === 3) {
    const workspaceId = segment(parts[0] ?? '')
    if (workspaceId === undefined) return undefined
    if (parts[1] === 'sessions' && parts[2] === 'all') return { kind: 'workspace-sessions-all', workspaceId }
    return undefined
  }
  if (parts.length !== 2) return undefined
  const workspaceId = segment(parts[0] ?? '')
  if (workspaceId === undefined) return undefined
  if (parts[1] === 'sessions') return { kind: 'workspace-sessions', workspaceId }
  if (parts[1] === 'rename') return { kind: 'workspace-rename', workspaceId }
  if (parts[1] === 'delete') return { kind: 'workspace-delete', workspaceId }
  if (parts[1] === 'environment') return { kind: 'workspace-environment', workspaceId }
  return undefined
}
