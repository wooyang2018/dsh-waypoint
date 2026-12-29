/**
 * Host API contract shared by the host handler and the browser Settings page.
 *
 * The route is registered inside DSH Connection's authenticated `/api` fence,
 * so it works through the web HTTP carrier and the desktop IPC carrier without
 * a second authentication scheme.
 *
 * @module dsh-waypoint/host-api/contract
 */

import type { HostView, ModelSource, PortForwardRuntime, SshDiscoveryResult } from '../hosts/types.ts'
import type { AgentToolSettings } from '../agent-tools.ts'
import type { SecuritySettings, SecurityState } from '../security-settings.ts'
import type { UiText } from '../messages.ts'
import type {
  AcceptedResult,
  CreateSessionResult,
  DeleteWorkspaceResult,
  ModelCatalogResult,
  SelectedModelResult,
  PromptDeliveryMode,
  RemoteCommandExecuteResult,
  RemoteGoalView,
  RemoteScheduleCreateRequest,
  RemoteScheduleEditRequest,
  RemoteScheduleEditResult,
  RemoteScheduleEntry,
  RemoteScheduleHistoryResult,
  RemoteScheduleRunResult,
  RemoteScheduleTargetRequest,
  RemoteScheduleViewResult,
  RemoteSessionSummary,
  RemoteWorkspace,
  RemoteEnvironment,
  RemoteEnvironmentCheckResult,
  RemoteEnvironmentResource,
  RenameWorkspaceResult,
  SessionSnapshot,
  WorkspaceSessionsResult,
} from '@dsh-waypoint/protocol'

/** Exact authenticated Fetch route owned by the local plugin. */
export const HOST_API_PATH = '/api/dsh-waypoint'

/** Endpoint names. */
export type HostApiEndpoint =
  | 'state'
  | 'security'
  | 'security-settings'
  | 'agent-tools'
  | 'target/validate'
  | 'host/discover'
  | 'host/add'
  | 'host/remove'
  | 'host/connect'
  | 'host/disconnect'
  | 'host/refresh'
  | 'host/provision'
  | 'host/upgrade'
  | 'host/restart'
  | 'host/workspaces'
  | 'host/mirror/sync'
  | 'host/workspace/create'
  | 'host/workspace/rename'
  | 'host/workspace/delete'
  | 'host/mirror/workspace/rename'
  | 'host/mirror/workspace/environment'
  | 'host/mirror/workspace/environment/update'
  | 'host/mirror/workspace/environment/check'
  | 'host/workspace/restore-mirror'
  | 'host/directory/list'
  | 'local/directory/list'
  | 'local/workspace/create'
  | 'host/sessions'
  | 'host/workspace/sessions'
  | 'host/session/archive'
  | 'host/session/unarchive'
  | 'host/session'
  | 'host/session/create'
  | 'host/session/blank'
  | 'host/session/open/claim'
  | 'host/session/goal'
  | 'host/session/prompt'
  | 'host/subagent/attachment'
  | 'host/subagent/prompt-parts'
  | 'host/subagent/prompt-parts/discard'
  | 'host/session/command'
  | 'host/session/cancel'
  | 'host/session/approval'
  | 'host/web-url'
  | 'host/ports/publish'
  | 'host/ports/unpublish'
  | 'host/model-catalog'
  | 'host/session/mirror'
  | 'host/session/model'
  | 'host/model-source'
  | 'host/auto-provision'
  | 'host/node-install'
  | 'host/files/list'
  | 'host/files/read'
  | 'host/files/stat'
  | 'host/files/bytes'
  | 'host/files/search'
  | 'schedule/catalog'
  | 'schedule/route'
  | 'schedule/view'
  | 'schedule/history'
  | 'schedule/create'
  | 'schedule/edit'
  | 'schedule/run'
  | 'schedule/delete-inactive'
  | 'schedule/delivery-limits'

/** One active mirrored workspace, exposed for UI copy decisions. */
export interface MirroredWorkspace {
  readonly id: string
  readonly hostId: string
  readonly title: string
}

/**
 * One transient message the UI should show, delivered by the claim heartbeat.
 *
 * Declared here rather than imported from the mirror service: this module is
 * part of the browser bundle's type graph (`tsconfig.client.json` includes it),
 * and the mirror service pulls in Node-only modules. `kind` is a stable code and
 * the client owns the wording, matching `messages.ts`.
 *
 * A notice always names the local Session it concerns. The claim heartbeat is
 * answered for whichever Session the page has open, and the client shows a
 * notice only for that same Session — a failure that belongs to a conversation
 * the user has since left is not worth interrupting them for, and showing it
 * against the wrong transcript would read as a failure of what they are looking
 * at now.
 */
export type HostNotice =
  | RemoteArchiveFailedNotice
  | MirrorPromptFailedNotice
  | MirrorRenameFailedNotice
  | MirrorPermissionFailedNotice
  | MirrorGoalLatchedNotice

/**
 * One mirror's goal projection stopped folding and will not recover by itself.
 *
 * Its own notice rather than the rebuild's: nothing has been rebuilt yet, and
 * saying otherwise would be false. What the user needs to know is that the banner
 * has stopped following the host, not that their Session moved.
 */
export interface MirrorGoalLatchedNotice {
  readonly kind: 'mirrorGoalLatched'
  /** The Session whose banner is frozen. */
  readonly localSessionId: string
  /** Stable localizable reference; the client owns the wording. */
  readonly ui: UiText
}


/**
 * The remote half of an archive failed, so nothing was archived at all.
 *
 * Its own notice rather than a prompt failure: the sidebar renders a refusal only
 * for running work and logs every other one, so this is what tells a person why the
 * row is still there. The local row is deliberately kept — that is the whole point
 * of archiving the remote first — so the notice explains an action, not a broken
 * conversation.
 */
export interface RemoteArchiveFailedNotice {
  readonly kind: 'remoteArchiveFailed'
  readonly localSessionId: string
  readonly hostId: string
  readonly remoteSessionId: string
  /** Stable localizable reference, rendered by `formatUiText`. */
  readonly ui: UiText
}

/**
 * A prompt could not be forwarded to the remote Session.
 *
 * The text is not prose: it is a `UiText` reference, so the client localizes it
 * with the same `formatUiText` it uses for RPC failures, and parameters such as
 * the offending path survive the trip. Without this the failure only reached
 * `agent/error` → `lastAgentError`, which no component renders — the user saw a
 * message vanish with no explanation.
 */
export interface MirrorPromptFailedNotice {
  readonly kind: 'mirrorPromptFailed'
  readonly localSessionId: string
  /** Stable localizable reference, rendered by `formatUiText`. */
  readonly ui: UiText
}

/**
 * A draft's title could not be written to the remote Session it created.
 *
 * The rename is what pins the title on the remote: it records the text with a
 * `user` source, which is what stops the remote's automatic titler from naming
 * the Session after the first message. A failure therefore does not lose the
 * rename — the local projection keeps it — it loses the *pin*, and the sidebar
 * title silently changes back once the remote replays its own. The prompt that
 * created the Session has already been delivered at this point, so the failure
 * cannot be raised to the sender without pretending the message failed; a notice
 * is the honest channel.
 */
export interface MirrorRenameFailedNotice {
  readonly kind: 'mirrorRenameFailed'
  readonly localSessionId: string
  /** Stable localizable reference, rendered by `formatUiText`. */
  readonly ui: UiText
}

/**
 * A permission-preset switch the host would not adopt.
 *
 * The picker's `set` applies a preset by appending three durable keys through the
 * bare log appenders, and on a mirror that produced a permission state the host
 * never adopted: the picker showed one preset while the host enforced another, and
 * because `sandbox/mode` is what decides whether a tool may write, the visible lie
 * had consequences. The switch is therefore forwarded, and a refusal has to reach
 * the person who clicked — the path is synchronous (`permissionPresets.set`), so a
 * thrown error has no caller left to land on. This notice is that channel.
 */
export interface MirrorPermissionFailedNotice {
  readonly kind: 'mirrorPermissionFailed'
  readonly localSessionId: string
  /** Stable localizable reference, rendered by `formatUiText`. */
  readonly ui: UiText
}

/** Browser-safe state snapshot. */
export interface RemoteHostsState {
  readonly protocolVersion: number
  readonly hosts: readonly HostView[]
  /** Local workspace ids whose Session creation is owned by a remote host. */
  readonly mirroredWorkspaceIds: readonly string[]
  /** Titles of active mirrored workspaces, used to scope workspace-delete copy. */
  readonly mirroredWorkspaces: readonly MirroredWorkspace[]
  /**
   * Whether host-side file routing is installed.
   *
   * `bypassed` means a mirrored workspace's file tree shows the empty local
   * anchor, because the live `workspaceFiles` service no longer exposes a method
   * this plugin replaces. Surfacing it lets the Settings page say so instead of
   * leaving an empty tree to be misread as "the remote directory is empty".
   */
  readonly fileRouting: {
    readonly status: 'active' | 'bypassed'
    readonly missing?: readonly string[]
  }
  /**
   * Whether host-side working-directory routing is installed.
   *
   * `bypassed` means a mirrored Session's recorded remote cwd is validated
   * against this machine's disk: every tool that resolves a cwd, the `@` mention
   * menu and the `/` skill list then fail on a directory that only exists on the
   * remote.
   */
  readonly workingDirectoryRouting: {
    readonly status: 'active' | 'bypassed'
    readonly missing?: readonly string[]
  }
  /**
   * Which remote-tool groups the model receives on its next request.
   *
   * The Settings card flips these one group at a time; the host persists them
   * and the tool registrations re-evaluate the switch on every model step.
   * Optional so a page loaded against a host that predates the switch renders
   * without inventing a state: the card simply stays absent.
   */
  readonly agentTools?: AgentToolSettings
  /** Optional capability switches; absent when an older host serves the page. */
  readonly security?: SecurityState
}

/** Result of parsing a destination. */
export interface ValidatedTarget {
  readonly canonical: string
  readonly host: string
  readonly user: string | null
  readonly port: number | null
}

/** Result of listing workspaces. */
export interface HostWorkspace extends RemoteWorkspace {
  /** Local mirror workspace id, when it has been synced. */
  readonly localWorkspaceId?: string
  /** How this remote workspace stands against the local mirror. */
  readonly mirror: MirrorWorkspaceState
}

export interface WorkspacesResult {
  readonly workspaces: readonly HostWorkspace[]
}

/**
 * How one remote workspace stands against the local mirror.
 *
 * The Settings page needs this because the three states call for different
 * actions: `active` rows are already in the sidebar, `removed` rows will never
 * come back on their own (the user deleted the mirror and only an explicit add
 * restores it), and `unmirrored` rows are simply waiting for the next pass.
 */
export type MirrorWorkspaceState = 'active' | 'removed' | 'unmirrored'

/** Whether the shadow behind an unarchived remote Session came back. */
export type ArchivedShadowRebuild = 'rebuilt' | 'unavailable' | 'failed'

/** What happened to an active Session's local shadow after the remote archived it. */
export type ArchivedShadowCleanup = 'deleted' | 'none' | 'failed'

/** Result of archiving one active remote Session from the Settings browser. */
export interface ArchiveWorkspaceSessionResult {
  /** The remote archive succeeded; local cleanup cannot turn this into false. */
  readonly archived: true
  readonly shadow: ArchivedShadowCleanup
}

/** Result of unarchiving one remote Session from the Settings archive browser. */
export interface UnarchiveArchivedResult {
  /** The remote unarchive succeeded; local failure cannot turn this into false. */
  readonly unarchived: true
  /** The local shadow id, present only when `rebuild === 'rebuilt'`. */
  readonly localSessionId?: string
  /** `unavailable` and `failed` both mean the remote call succeeded but no shadow exists now. */
  readonly rebuild: ArchivedShadowRebuild
}

/**
 * What one manual reconciliation pass found.
 *
 * `skipped` is not decoration. A pass that adds nothing looks identical to a pass
 * that never ran, so a report that omits *why* leaves the user unable to tell a
 * healthy "nothing new" from a sticky removal — which is exactly the confusion the
 * Settings row states exist to end.
 */
export interface SyncHostResult {
  /** Workspaces the mirror holds for this host after the pass. */
  readonly workspaces: number
  /** Top-level mirrored Sessions after the pass. */
  readonly sessions: number
  /** Kept workspaces whose local mirror this pass rebuilt from the remote. */
  readonly rebuiltWorkspaces: number
  /** Top-level shadows this pass newly seeded from remote snapshots. */
  readonly rebuiltSessions: number
  readonly skipped: {
    /** Remote workspaces whose local mirror the user removed. */
    readonly removedWorkspaces: number
    /** Workspaces the test-only manifest keeps out of every listing. */
    readonly hiddenWorkspaces: number
  }
}

/** Result of listing sessions. */
export interface SessionsResult {
  readonly sessions: readonly RemoteSessionSummary[]
}

export interface HostCreateSessionResult extends CreateSessionResult {
  /** Local mirror session that opens in the ordinary Conversation UI. */
  readonly localSessionId?: string
}

export interface MirrorFileResult {
  readonly mirrored: boolean
  readonly value?: unknown
}

/** Result of resolving the remote Web UI. */
export interface WebUrlResult {
  /**
   * Address to open.
   *
   * A same-host **handoff** page (`/handoff`) whose fragment carries the
   * tunnel-root path and launch token; its script navigates to the tunnel
   * origin. Opening the tunnel authority directly from the local DSH page is
   * `Sec-Fetch-Site: cross-site`, which DSH's browser-trust fence rejects
   * before the launch token's redirect can load the UI; the handoff document
   * makes the entry hop `same-site`. Still a loopback address on the tunnel's
   * own host, never `127.0.0.1` when the tunnel has its own authority.
   */
  readonly url: string
}

/** Result of publishing one remote loopback port. */
export interface PublishPortResult {
  /**
   * The row for that port, `listening` or `error`.
   *
   * A failed bind is an ordinary answer rather than a request error: the click
   * that asked for it shows the reason instead of an unhandled rejection.
   */
  readonly forward: PortForwardRuntime
}

/**
 * The remote host behind one local Session, or null for an ordinary Session.
 *
 * The composer's model menu uses this to decide whether to offer that host's
 * model catalog alongside the local providers.
 */
export type MirrorTarget = {
  readonly hostId: string
  readonly hostLabel: string
  readonly remoteSessionId: string
  /** The newest remote model pick was not confirmed as durable; current is unknown. */
  readonly selectionUnconfirmed?: boolean
} | null

/**
 * The owning host's goal for one mirrored Session.
 *
 * `view` carries the host's own `GoalView` — including the `activation` that
 * exists only in its process — so a banner in this browser can offer Resume when
 * the host actually has automation armed. `outcome` reports what a requested
 * reconciliation did, so the caller can tell "the two already agreed" from "I
 * rebuilt your Session" without guessing from a changed id.
 */
export interface MirrorGoalAnswer {
  /** The host's view, absent when it currently holds no goal. */
  readonly view?: RemoteGoalView
  /** What reconciliation did; only present when one was requested. */
  readonly outcome?: 'unchanged' | 'repaired' | 'rebuilt' | 'unreachable'
  /** The Session to show afterwards — a rebuild answers with a new one. */
  readonly localSessionId?: string
  /** Why reconciliation could not converge, for the log and the toast. */
  readonly reason?: string
}

/**
 * One staged browser upload for a mirrored subagent.
 *
 * `handled: false` is the sentinel for a native local subagent: the browser
 * then keeps DSH's own upload path and its refusal stays DSH's. A handled
 * answer carries the receipt the browser cites and the attachment reference
 * this machine stored the bytes under.
 */
export type SubagentAttachmentStageResult =
  | { readonly handled: false }
  | {
    readonly handled: true
    readonly value: {
      readonly receiptId: string
      readonly file?: unknown
      readonly image?: unknown
    }
  }

/** One staged upload's original index in a continuation's content array. */
export interface SubagentPromptPartPosition {
  readonly index: number
  readonly receiptId: string
}

/** Result of registering one continuation's staged upload positions. */
export interface SubagentPromptPartsResult {
  readonly handled: boolean
}

/** One request body. */
export interface HostApiRequest {
  readonly endpoint: HostApiEndpoint
  readonly payload?: unknown
}

/** Success/failure result returned by the route. */
export type HostApiResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
    readonly ok: false
    readonly error: {
      readonly code: string
      readonly message: string
      readonly details: Record<string, unknown>
      readonly ui?: UiText
    }
  }

/** Payloads accepted by each endpoint. */
export interface HostApiPayloads {
  state: undefined
  security: undefined
  'security-settings': Partial<SecuritySettings>
  'agent-tools': {
    hosts?: boolean
    workspaces?: boolean
    sessions?: boolean
  }
  'target/validate': { sshTarget: string }
  'host/discover': { refresh?: boolean } | undefined
  'host/add': {
    sshTarget: string
    label?: string
    token?: string
    remoteAgentPort?: number
    autoConnect?: boolean
    modelSource?: 'proxy' | 'direct'
  }
  'host/remove': { hostId: string }
  'host/connect': { hostId: string }
  'host/disconnect': { hostId: string }
  'host/refresh': { hostId: string }
  'host/provision': { hostId: string }
  'host/upgrade': { hostId: string }
  'host/restart': { hostId: string }
  'host/workspaces': { hostId: string }
  'host/mirror/sync': { hostId: string }
  'host/workspace/create': { hostId: string; path: string; title?: string }
  'host/workspace/rename': { hostId: string; workspaceId: string; title: string }
  'host/workspace/delete': { hostId: string; workspaceId: string }
  /**
   * The four mirror-workspace edit routes below are addressed by the **local**
   * workspace id: the Host resolves it to its host and remote workspace id, so
   * the browser never needs to know the remote id. A missing or inactive mirror
   * is refused, never treated as a local workspace.
   */
  'host/mirror/workspace/rename': { localWorkspaceId: string; title: string }
  'host/mirror/workspace/environment': { localWorkspaceId: string }
  'host/mirror/workspace/environment/update': { localWorkspaceId: string; resources: readonly RemoteEnvironmentResource[] }
  'host/mirror/workspace/environment/check': { localWorkspaceId: string; resources: readonly RemoteEnvironmentResource[] }
  'host/workspace/restore-mirror': { hostId: string; workspaceId: string }
  'host/directory/list': { hostId: string; path?: string }
  'local/directory/list': { path?: string }
  'local/workspace/create': { path: string; title?: string }
  'host/sessions': { hostId: string; workspaceId?: string }
  'host/workspace/sessions': { hostId: string; workspaceId: string }
  /** `sessionId` is the REMOTE Session id to archive. */
  'host/session/archive': { hostId: string; sessionId: string }
  /** `sessionId` is the REMOTE Session id in the host's archive set. */
  'host/session/unarchive': { hostId: string; sessionId: string }
  'host/session': { hostId: string; sessionId: string; limit?: number }
  'host/session/create': { hostId: string; workspaceId?: string; cwd?: string; agentPreset?: string }
  'host/session/blank': { hostId: string; localWorkspaceId?: string; workspaceId?: string; agentPreset?: string }
  'host/session/open/claim': { visibleSessionId?: string } | undefined
  /**
   * Read or reconcile one mirrored Session's goal on the host that owns it.
   *
   * The read exists because a mirrored goal is a *replay*, and a replay can stop
   * matching its source without any local failure surfacing: DSH's goal fold
   * latches the first event it cannot place and keeps answering with the frozen
   * value, so the banner looks valid while the host has moved on. Only the host
   * can say what it actually holds.
   */
  'host/session/goal': { localSessionId: string }
  'host/session/prompt': {
    hostId: string
    sessionId: string
    text: string
    mode?: PromptDeliveryMode
  }
  /**
   * Stage one browser-picked attachment for a materialized mirrored subagent.
   *
   * DSH's local `fileUploads` refuses a `subagent`-origin Session, so a browser
   * dropping a file into a mirrored child's composer stages it here instead.
   * A non-mirrored child answers `{ handled: false }` and keeps the stock path.
   */
  'host/subagent/attachment': {
    localSessionId: string
    type: 'file' | 'image'
    /** Canonical base64 bytes of the exact attachment. */
    data: string
    name?: string
    mediaType?: string
  }
  /**
   * Register where staged upload receipts sat in one continuation's content.
   *
   * The browser strips `file` parts before asking DSH to prompt the child (its
   * client refuses them locally); the host reinserts each staged attachment at
   * its original index when the prompt reaches this side.
   */
  'host/subagent/prompt-parts': {
    localSessionId: string
    requestId: string
    parts: readonly SubagentPromptPartPosition[]
  }
  /** Drop one continuation's staged association and receipts. */
  'host/subagent/prompt-parts/discard': { localSessionId: string; requestId: string }
  /**
   * Run one slash command on a mirrored Session, in the process that owns it.
   *
   * `/goal` and `/compact` act on the Session log, so executing them here would
   * write a second copy of a fact the host owns. Exposed for the acceptance
   * harness, which needs a real command executed against a real host through the
   * same path the browser's `/` menu uses.
   */
  'host/session/command': { localSessionId: string; line: string }
  'host/session/cancel': { hostId: string; sessionId: string }
  /** Raise approvals on the host for one Session, so a mirrored card can be exercised. */
  'host/session/approval': { hostId: string; sessionId: string; policy: 'ask' | 'never' }
  'host/web-url': { hostId: string }
  'host/ports/publish': { hostId: string; remotePort: number }
  'host/ports/unpublish': { hostId: string; remotePort: number }
  'host/model-catalog': { hostId: string }
  'host/session/mirror': { localSessionId: string }
  'host/session/model': {
    localSessionId: string
    provider: string
    model: string
    reasoningEffort?: string
  }
  'host/model-source': { hostId: string; source: ModelSource }
  'host/auto-provision': { hostId: string; enabled: boolean }
  'host/node-install': { hostId: string }
  'host/files/list': { sessionId: string; path: string }
  'host/files/read': { sessionId: string; path: string; offset?: number; limit?: number }
  'host/files/stat': { sessionId: string; path: string }
  'host/files/bytes': { sessionId: string; path: string; offset?: number; length?: number }
  'host/files/search': {
    sessionId: string
    query: string
    excludedPaths?: readonly string[]
    includeHidden?: boolean
    respectGitignore?: boolean
  }
  /** Every task this manager shows: local tasks first, then one block per connected host. */
  'schedule/catalog': undefined
  'schedule/route': { target?: RemoteScheduleTargetRequest }
  'schedule/view': { id: string }
  'schedule/history': { id: string; limit: number; before?: string }
  'schedule/create': { hostId: string; request: RemoteScheduleCreateRequest }
  'schedule/edit': RemoteScheduleEditRequest
  'schedule/run': { id: string }
  'schedule/delete-inactive': undefined
  'schedule/delivery-limits': undefined
}

/** Values returned by each endpoint. */
export interface HostApiValues {
  state: RemoteHostsState
  security: SecurityState
  'security-settings': SecurityState
  'agent-tools': AgentToolSettings
  'target/validate': ValidatedTarget
  'host/discover': SshDiscoveryResult
  'host/add': HostView
  'host/remove': { removed: true }
  'host/connect': HostView
  'host/disconnect': HostView
  'host/refresh': HostView
  'host/provision': HostView
  'host/upgrade': HostView
  'host/restart': HostView
  'host/workspaces': WorkspacesResult
  'host/mirror/sync': SyncHostResult
  'host/workspace/create': RemoteWorkspace
  'host/workspace/rename': RenameWorkspaceResult
  'host/workspace/delete': DeleteWorkspaceResult
  'host/mirror/workspace/rename': { workspaceId: string; title: string }
  /** The Host's live title and default environment; never a local copy. */
  'host/mirror/workspace/environment': { readonly title: string; readonly environment: RemoteEnvironment }
  'host/mirror/workspace/environment/update': { readonly environment: RemoteEnvironment }
  'host/mirror/workspace/environment/check': RemoteEnvironmentCheckResult
  'host/workspace/restore-mirror': SyncHostResult
  'host/directory/list': { path: string; parent: string; entries: readonly { name: string; path: string }[]; truncated: boolean }
  'local/directory/list': { path: string; parent: string; entries: readonly { name: string; path: string }[]; truncated: boolean }
  'local/workspace/create': { workspaceId: string }
  'host/sessions': SessionsResult
  'host/workspace/sessions': WorkspaceSessionsResult
  'host/session/archive': ArchiveWorkspaceSessionResult
  'host/session/unarchive': UnarchiveArchivedResult
  'host/session': SessionSnapshot
  'host/session/create': HostCreateSessionResult
  'host/session/open/claim': { localSessionId?: string; sourceSessionId?: string; notices?: readonly HostNotice[] }
  'host/session/blank': { localSessionId: string }
  'host/session/command': RemoteCommandExecuteResult
  /**
   * The host's answer for one mirrored Session's goal.
   *
   * `view` is the host's own `GoalView`, including the `activation` this process
   * cannot know: activation is process-local on the host, so a client reading it
   * from the local fold would always be told `disarmed` and could never offer
   * Resume. `null` means the Session is not a mirror, and the caller keeps its
   * own answer.
   */
  'host/session/goal': MirrorGoalAnswer | null
  'host/session/prompt': AcceptedResult
  'host/subagent/attachment': SubagentAttachmentStageResult
  'host/subagent/prompt-parts': SubagentPromptPartsResult
  'host/subagent/prompt-parts/discard': SubagentPromptPartsResult
  'host/session/cancel': AcceptedResult
  'host/session/approval': AcceptedResult
  'host/web-url': WebUrlResult
  'host/ports/publish': PublishPortResult
  'host/ports/unpublish': HostView
  'host/model-catalog': ModelCatalogResult
  'host/session/mirror': MirrorTarget
  'host/session/model': SelectedModelResult
  'host/model-source': HostView
  'host/auto-provision': HostView
  'host/node-install': HostView
  'host/files/list': MirrorFileResult
  'host/files/read': MirrorFileResult
  'host/files/stat': MirrorFileResult
  'host/files/bytes': MirrorFileResult
  'host/files/search': MirrorFileResult
  'schedule/catalog': readonly RemoteScheduleEntry[]
  'schedule/route': { readonly kind: 'local' } | { readonly kind: 'host'; readonly hostId: string }
  'schedule/view': RemoteScheduleViewResult
  'schedule/history': RemoteScheduleHistoryResult
  'schedule/create': RemoteScheduleEntry
  'schedule/edit': RemoteScheduleEditResult
  'schedule/run': RemoteScheduleRunResult
  'schedule/delete-inactive': { readonly deleted: number }
  'schedule/delivery-limits': { readonly newSessionIntervalSeconds?: number }
}
