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
  modelCatalog: `${AGENT_API_PREFIX}/llm/catalog`,
  attachmentRead: `${AGENT_API_PREFIX}/attachments/read`,
  catalogCommands: `${AGENT_API_PREFIX}/catalog/commands`,
  catalogSkills: `${AGENT_API_PREFIX}/catalog/skills`,
  commandExecute: `${AGENT_API_PREFIX}/commands/execute`,
} as const

/** One decoded agent route. */
export type AgentRoute =
  | { readonly kind: 'health' }
  | { readonly kind: 'host' }
  | { readonly kind: 'workspaces' }
  | { readonly kind: 'sessions' }
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'session-events'; readonly sessionId: string }
  | { readonly kind: 'session-assistant-events'; readonly sessionId: string }
  | { readonly kind: 'session-model'; readonly sessionId: string }
  | { readonly kind: 'session-sandbox'; readonly sessionId: string }
  | { readonly kind: 'session-approval'; readonly sessionId: string }
  | { readonly kind: 'session-prompt'; readonly sessionId: string }
  | { readonly kind: 'session-cancel'; readonly sessionId: string }
  | { readonly kind: 'session-fork'; readonly sessionId: string }
  | { readonly kind: 'session-subagents'; readonly sessionId: string }
  | { readonly kind: 'session-subagent'; readonly sessionId: string; readonly childId: string }
  | { readonly kind: 'session-subagent-dispose'; readonly sessionId: string; readonly childId: string }
  | { readonly kind: 'session-archive'; readonly sessionId: string }
  | { readonly kind: 'session-unarchive'; readonly sessionId: string }
  | { readonly kind: 'session-rename'; readonly sessionId: string }
  | { readonly kind: 'session-working-directory'; readonly sessionId: string }
  | { readonly kind: 'session-goals'; readonly sessionId: string }
  | { readonly kind: 'session-team'; readonly sessionId: string }
  | { readonly kind: 'session-pending'; readonly sessionId: string }
  | { readonly kind: 'session-queue'; readonly sessionId: string }
  | { readonly kind: 'session-jobs'; readonly sessionId: string }
  | { readonly kind: 'session-job-follow'; readonly sessionId: string; readonly jobId: string }
  | { readonly kind: 'workspace-sessions'; readonly workspaceId: string }
  | { readonly kind: 'workspace-rename'; readonly workspaceId: string }
  | { readonly kind: 'workspace-delete'; readonly workspaceId: string }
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
  | { readonly kind: 'command-execute' }
  | { readonly kind: 'terminals' }
  | { readonly kind: 'terminal-attach'; readonly terminalId: string }
  | { readonly kind: 'terminal-input'; readonly terminalId: string }
  | { readonly kind: 'terminal-rename'; readonly terminalId: string }
  | { readonly kind: 'terminal-close'; readonly terminalId: string }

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
  'assistant-events': 'session-assistant-events',
  model: 'session-model',
  sandbox: 'session-sandbox',
  approval: 'session-approval',
  prompt: 'session-prompt',
  cancel: 'session-cancel',
  fork: 'session-fork',
  subagents: 'session-subagents',
  archive: 'session-archive',
  unarchive: 'session-unarchive',
  rename: 'session-rename',
  'working-directory': 'session-working-directory',
  goals: 'session-goals',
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

/** Path that accepts a sandbox mode for one session. */
export function sessionSandboxModePath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'sandbox')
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

/** Path that accepts a prompt for one session. */
export function sessionPromptPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'prompt')
}

/** Path that cancels one session's active turn. */
export function sessionCancelPath(sessionId: string): string {
  return sessionSuffixPath(sessionId, 'cancel')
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
 * the Agent commits `working-directory/change`, and the mirror replays it, so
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

/** Path of one session's live event stream. */
export function sessionEventsPath(sessionId: string, cursor?: number): string {
  const base = sessionSuffixPath(sessionId, 'events')
  return cursor === undefined ? base : `${base}?cursor=${encodeURIComponent(String(cursor))}`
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

/** Path of one terminal attachment stream. */
export function terminalAttachPath(id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/attach`
}

/** Path that accepts terminal input or resize. */
export function terminalInputPath(id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/input`
}

/** Path that renames one terminal. */
export function terminalRenamePath(id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/rename`
}

/** Path that closes one terminal. */
export function terminalClosePath(id: string): string {
  return `${AGENT_ROUTES.terminals}/${encodeURIComponent(id)}/close`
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
 * Match a pathname (without query string) against the agent route table.
 * Returns undefined for unknown paths so the caller can answer 404.
 */
export function matchAgentRoute(pathname: string): AgentRoute | undefined {
  switch (pathname) {
    case AGENT_ROUTES.health:
      return { kind: 'health' }
    case AGENT_ROUTES.host:
      return { kind: 'host' }
    case AGENT_ROUTES.workspaces:
      return { kind: 'workspaces' }
    case AGENT_ROUTES.sessions:
      return { kind: 'sessions' }
    case AGENT_ROUTES.webUrl:
      return { kind: 'web-url' }
    case AGENT_ROUTES.approvalEvents:
      return { kind: 'approval-events' }
    case AGENT_ROUTES.approvalAnswer:
      return { kind: 'approval-answer' }
    case AGENT_ROUTES.questionEvents:
      return { kind: 'question-events' }
    case AGENT_ROUTES.questionAnswer:
      return { kind: 'question-answer' }
    case AGENT_ROUTES.fileStat:
      return { kind: 'file-stat' }
    case AGENT_ROUTES.fileList:
      return { kind: 'file-list' }
    case AGENT_ROUTES.fileRead:
      return { kind: 'file-read' }
    case AGENT_ROUTES.fileBytes:
      return { kind: 'file-bytes' }
    case AGENT_ROUTES.fileWatch:
      return { kind: 'file-watch' }
    case AGENT_ROUTES.fileSearch:
      return { kind: 'file-search' }
    case AGENT_ROUTES.fileReferences:
      return { kind: 'file-references' }
    case AGENT_ROUTES.directories:
      return { kind: 'directory-list' }
    case AGENT_ROUTES.gitExec:
      return { kind: 'git-exec' }
    case AGENT_ROUTES.changesSummary:
      return { kind: 'changes-summary' }
    case AGENT_ROUTES.changesDiff:
      return { kind: 'changes-diff' }
    case AGENT_ROUTES.modelCatalog:
      return { kind: 'model-catalog' }
    case AGENT_ROUTES.attachmentRead:
      return { kind: 'attachment-read' }
    case AGENT_ROUTES.catalogCommands:
      return { kind: 'catalog-commands' }
    case AGENT_ROUTES.catalogSkills:
      return { kind: 'catalog-skills' }
    case AGENT_ROUTES.commandExecute:
      return { kind: 'command-execute' }
    case AGENT_ROUTES.terminals:
      return { kind: 'terminals' }
  }

  if (pathname.startsWith(`${AGENT_ROUTES.terminals}/`)) {
    const rest = pathname.slice(`${AGENT_ROUTES.terminals}/`.length)
    const parts = rest.split('/')
    if (parts.length === 2) {
      const terminalId = segment(parts[0] ?? '')
      if (terminalId === undefined) return undefined
      if (parts[1] === 'attach') return { kind: 'terminal-attach', terminalId }
      if (parts[1] === 'input') return { kind: 'terminal-input', terminalId }
      if (parts[1] === 'rename') return { kind: 'terminal-rename', terminalId }
      if (parts[1] === 'close') return { kind: 'terminal-close', terminalId }
    }
    return undefined
  }

  if (pathname.startsWith(SESSION_PREFIX)) {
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
    if (parts.length === 4 && parts[1] === 'subagents' && parts[3] === 'dispose') {
      const sessionId = segment(parts[0] ?? '')
      const childId = segment(parts[2] ?? '')
      if (sessionId === undefined || childId === undefined) return undefined
      return { kind: 'session-subagent-dispose', sessionId, childId }
    }
    return undefined
  }

  if (pathname.startsWith(WORKSPACE_PREFIX)) {
    const rest = pathname.slice(WORKSPACE_PREFIX.length)
    const parts = rest.split('/')
    if (parts.length !== 2) return undefined
    const workspaceId = segment(parts[0] ?? '')
    if (workspaceId === undefined) return undefined
    if (parts[1] === 'sessions') return { kind: 'workspace-sessions', workspaceId }
    if (parts[1] === 'rename') return { kind: 'workspace-rename', workspaceId }
    if (parts[1] === 'delete') return { kind: 'workspace-delete', workspaceId }
    return undefined
  }

  return undefined
}