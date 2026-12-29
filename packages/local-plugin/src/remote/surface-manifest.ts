/**
 * The one Surface Manifest and policy source for mirrored Sessions.
 *
 * This module is the single classification and inventory: Typert Gateway
 * policy and refusal data, local Host HTTP routes, Session projection keys,
 * Forge methods, managed optional bundles, in-process write boundaries, and
 * the Host service adapters. Rows carry an explicit policy, a reason for every
 * local answer, and the handler that implements it. Installation runs through
 * `surface-executor.ts` from these rows; the descriptor-driven enforcement
 * layer reads the same rows when no adapter is active.
 *
 * @module dsh-waypoint/remote/surface-manifest
 */

import { LocalError } from '../errors.ts'
import type { UiTextKey } from '../messages.ts'
import { FORGE_PANEL_METHODS, MANAGED_REMOTE_BUNDLES, WORKTREE_UI_METHODS, type ForgePanelMethodSpec, type WorktreeUiMethodSpec } from '@dsh-waypoint/protocol'
import { REQUIRED_TITLE_SERVICE_METHODS } from './title-service-guard.ts'
import { LOCAL_TITLE_WRITE_TYPES } from '../mirror/title-write-guard.ts'
import { PATCHED_TERMINAL_METHODS } from './terminal-controller.ts'
import {
  COMMAND_SIGNATURES,
  FILE_REFERENCE_METHOD_SIGNATURES,
  FS_METHOD_SIGNATURES,
  REQUIRED_COMMAND_METHODS,
  REQUIRED_FILE_REFERENCE_METHODS,
  REQUIRED_FS_METHODS,
  REQUIRED_SANDBOX_METHODS,
  REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS,
  REQUIRED_SKILL_CATALOG_METHODS,
  REQUIRED_SUBPROCESS_METHODS,
  REQUIRED_WORKING_DIRECTORY_METHODS,
  REQUIRED_WORKSPACE_CHANGES_METHODS,
  SANDBOX_SIGNATURES,
  SESSION_CONTROLLER_QUEUE_SIGNATURES,
  SKILL_CATALOG_METHOD_SIGNATURES,
  SUBPROCESS_SIGNATURES,
  TERMINAL_CONTROLLER_METHOD_SIGNATURES,
  WORKING_DIRECTORY_SIGNATURES,
  WORKSPACE_CHANGES_SIGNATURES,
  WORKSPACE_FILE_METHOD_SIGNATURES,
  type StockMethodSignature,
} from './patch-contract.ts'



/**
 * What a mirrored Session does with one Remote namespace or endpoint.
 *
 * - `delegate` — call the local implementation unchanged. Either the local answer
 *   is already correct (replayed projections) or another adapter owns the
 *   routing (`terminal`, `workspaceFiles`, `fileReferences`, `skills`).
 * - `forward` — hand the operation to the host that owns the Session, then let
 *   the replayed event update this side.
 * - `refuse` — answer with a named failure (or an empty stream) instead of
 *   writing state that belongs to the remote process.
 * - `local-view` — the value is a preference of *this* machine's UI, so it stays
 *   local on purpose.
 */
export type MirroredPolicy = 'delegate' | 'forward' | 'refuse' | 'local-view'

/**
 * The namespaces whose *whole* surface this plugin delegates or keeps local.
 *
 * A namespace appears here when one policy covers every operation it exposes:
 * either the local answer is already correct (replayed projections, or another
 * adapter owns the routing) or the value is a preference of this machine's UI.
 *
 * Namespaces this plugin *forwards or refuses* are deliberately absent. Their
 * policy is decided per operation in {@link MIRRORED_METHOD_POLICY}, because a
 * blanket `forward` is a standing invitation: `job` forwards its roster and
 * refuses `kill`, and a release that adds `job/restart` must not inherit the
 * forward just because its namespace does.
 */
export const MIRRORED_NAMESPACE_POLICY = {
  /**
   * Session control is the mirror's own transport for prompting, cancelling and
   * the other façade-owned methods. Operations whose writes belong to the remote
   * log or inbox (`rename`, `selectModel`, `updateQueue`, `fork`) are listed one
   * by one in {@link MIRRORED_METHOD_POLICY} below.
   */
  session: 'delegate',
  /**
   * Workspace pin order is this machine's sidebar preference; see the overrides
   * below. `workspace/rename` has a real host-side writer and is listed
   * individually as a forward, so an inactive rename adapter fails closed for a
   * mirror rather than renaming only this machine's registration.
   */
  workspace: 'delegate',
  /** Already adapted by `remote/terminal-controller.ts`. */
  terminal: 'delegate',
  /** Already adapted by `remote/files.ts`. */
  workspaceFiles: 'delegate',
  /** Already adapted by `remote/file-references.ts`. */
  fileReferences: 'delegate',
  /** Already adapted by `remote/catalog.ts` (the `/` menu). */
  skills: 'delegate',
  /** A directory picker for a new workspace is local until a workspace exists. */
  directoryPicker: 'delegate',
  /**
   * Card actions dispatch into the Agent that rendered the card.
   *
   * A mirrored Session's cards are replayed, and their actions belong to the
   * process that produced them; the local façade implements no card handler, so a
   * click fails loudly rather than writing anything. Forwarding them is not part
   * of this design.
   */
  actionCards: 'delegate',
  /**
   * Command catalog and execution are forwarded, by `remote/catalog.ts`.
   *
   * The adapter replaces these two methods directly, so the policy here only
   * records that the namespace is accounted for.
   */
  commands: 'delegate',
  /**
   * An upload is staged on the Host that will admit the prompt.
   *
   * The mirror forwards a prompt's *bytes* and lets the remote mint its own receipt
   * (`#promptContent`), so a local upload is the right local answer — a receipt
   * cannot cross the tunnel.
   */
  fileUploads: 'delegate',
  /**
   * The mirror bridges questions on its own route, not through this namespace.
   *
   * A remote question reaches the local card through the host API and the answer
   * travels back over the tunnel; a local `answer` call would resolve a wait this
   * process does not hold.
   */
  userQuestions: 'delegate',
  /** The plugin-inspector surface acts on this Host's own Agent. */
  dynamicCordisRunner: 'delegate',
  /**
   * Reference candidates for one Agent: `delegate` for a local Session, while
   * `installMirroredSessionReferences` overrides the decorated
   * `remoteExportCandidates` instance method for mirrors so this Host's shadow
   * Sessions and local ids never become remote mentions.
   */
  sessionReferenceResolver: 'delegate',
  /** Recommendations for one Agent: a read, with no Session state behind it. */
  pluginRecommendations: 'delegate',
  /**
   * Preset listing/reading are local catalog views; only `select` is overridden
   * to forward below. `list`/`read`/`composed` keep their stock answers.
   */
  agentPresets: 'delegate',
  /**
   * Global model-configuration discovery is a local view. The mirror's model
   * catalogue is merged client-side; no Session state lives behind these reads.
   */
  llm: 'delegate',
  /**
   * Desktop opening is path-addressed, not Session-addressed. The stock methods
   * stay for local paths; `installMirroredPathOpening` refuses owned remote
   * paths, and `canOpen` is a local availability probe.
   */
  desktopFiles: 'delegate',
  /**
   * Forge Panel methods addressed by a Session id are overridden to `forward`
   * from the protocol's FORGE_PANEL_METHODS table below. Global and
   * URL-addressed methods deliberately keep this namespace's `delegate`.
   */
  forgePanel: 'delegate',
  /**
   * rc.1 moved the worktree lifecycle out of `forgePanel` into its own
   * Session-addressed `worktreeUi` namespace. The methods that address one
   * Session are overridden to `forward` from the protocol's WORKTREE_UI_METHODS
   * table below; a method the table does not name keeps the local native answer.
   */
  worktreeUi: 'delegate',
} as const satisfies Record<string, MirroredPolicy>

/**
 * The adapted operations, one entry each.
 *
 * This is the authority for every namespace whose surface is not uniform, and it
 * is written out rather than derived so that adding an operation is a decision
 * somebody made. The key is the Typert wire endpoint (`<namespace>/<method>`),
 * which is the spelling the coverage check enumerates.
 *
 * An endpoint that is missing here has no policy, so a Host that grows `job` with
 * a mutation reports it instead of inheriting the roster's forward — the failure
 * mode a namespace-level default cannot express.
 *
 * Only endpoints the Host's Typert registry actually exposes belong here. A
 * service method with no wire face (`subagents.startActivation`) is a
 * patch-contract entry instead: it is reached by an in-process caller, so a table
 * of Remote namespaces could neither route it nor prove it routed.
 */
export const MIRRORED_METHOD_POLICY = {
  /** Goal mutations are appended by the process that runs the conversation. */
  'goals/create': 'forward',
  'goals/remoteExportCreate': 'forward',
  'goals/edit': 'forward',
  'goals/pause': 'forward',
  'goals/resume': 'forward',
  'goals/complete': 'forward',
  'goals/clear': 'forward',
  'goals/block': 'forward',
  /** `get` folds the replayed `goal/change`, so it is already the remote's answer. */
  'goals/get': 'delegate',
  /** `team/mode` is a Session-log fact owned by the tree root's process. */
  'agentTeams/setEnabled': 'forward',
  /** The background-job roster is the remote registry's projection… */
  'job/list': 'forward',
  'job/follow': 'forward',
  /** …and stopping a job needs that registry, not a local cancel. */
  'job/kill': 'forward',
  /** Child-Session control acts on live remote process state. */
  'subagents/prompt': 'forward',
  'subagents/interruptByUser': 'forward',
  /**
   * Selecting a child's model is forwarded through the owning host's
   * user-authority path.
   *
   * The adapter uses the dedicated child-session route when the mirror's
   * forwarding port exposes `forwardSubagentModel`; a missing port or an
   * outdated host remains an explicit named refusal and never falls back to
   * this machine's catalog or a local projection. Ordinary local Sessions and
   * drafts keep their stock behavior.
   */
  'subagents/selectModelByUser': 'forward',
  /**
   * A preset switch on a **materialized** mirror is forwarded, not refused.
   *
   * `agent-preset/selected` is a Session-log fact and the log belongs to the host,
   * so picking a preset here would append a node the remote never wrote. The
   * earlier entry refused for that reason *and* because "the preset is fixed at
   * creation" — which is not what the host does: its registry recomposes the Agent
   * and appends the node, and when it declines (a Session that has already run a
   * turn) it answers `agent-preset/locked`, a sentence worth showing. Refusing
   * here replaced that sentence with "this mirror does not support it".
   *
   * The trap that made refusal look right is real and near: DSH decides "has it
   * started" from the Session's own committed log, so a *local* guard reading a
   * replay would be guessing. The fix is not to guard harder but to stop guessing —
   * `forwardPreset` asks the host and carries its answer back.
   *
   * A **draft** keeps the stock method: its preset is chosen before any remote
   * Session exists, it lives in the local header, and it is consumed by
   * `createSession`, which is the one place it can still mean something. The
   * installer answers `not-mirror` for that case.
   */
  'agentPresets/select': 'forward',
  // `subagents.startActivation` is deliberately absent: it is not a wire
  // endpoint. The Remote face of `subagents` exposes only the two refusals above
  // (`dsh-subagent/lib/typert.host.js`), so a start never arrives through the
  // Gateway — the caller holds the live parent Agent in this process. It is
  // intercepted on the service instance instead, and `REQUIRED_SUBAGENT_METHODS`
  // is where that intent is recorded. Listing it here would claim a wire surface
  // that does not exist, and `uncoveredEndpoints` would never prove it either
  // way.
  /** Feedback is a write into the Session log the remote owns… */
  'messageFeedback/put': 'forward',
  'messageFeedback/delete': 'forward',
  /** …while reading the local log answers honestly ("none recorded here"). */
  'messageFeedback/list': 'delegate',
  /**
   * Session-level feedback (`/feedback`, the header dialog) appends
   * `feedback/record` to the Session log the remote owns; on a mirror that log is
   * a projection a rebuild discards.
   */
  'sessionFeedback/record': 'forward',
  /** Live tool values exist only in the process that ran the tool. */
  'toolResults/watch': 'refuse',
  /**
   * A fork is cut by the process that owns the log, then mirrored.
   *
   * Forwarded rather than refused, and not delegated: the stock implementation
   * would cut this side's replay, producing a child with no remote Session, no
   * remote preset composition and this machine's anchor behind it.
   */
  'session/fork': 'forward',
  /**
   * Rename and model selection write facts the remote Session log owns; queue
   * edits splice the remote Agent's inbox. Each has an adapter replacing the
   * same `sessionController` member (`remote/rename.ts`,
   * `installMirroredModelSelection`, `remote/session-queue.ts`). Marking them
   * forward makes their absence a named mirror refusal instead of a local write.
   */
  'session/rename': 'forward',
  'session/selectModel': 'forward',
  'session/updateQueue': 'forward',
  /**
   * rc.1 replaced the unary `session/search` with this streamed operation, now
   * served by the local full-text `sessionSearch` over the persisted logs. A
   * mirror shadow is persisted (sessionData.create + flush) and indexed there
   * like any other Session, so the local Host answers it for every Session and
   * nothing is forwarded to the owning host.
   */
  'session/searchStream': 'delegate',
  /** The mirrored workspace registration is renamed on the host first. */
  'workspace/rename': 'forward',
  /** Sidebar ordering on this machine; the remote UI keeps its own. */
  'workspace/pinSession': 'local-view',
  'workspace/unpinSession': 'local-view',
  ...Object.fromEntries(FORGE_PANEL_METHODS.map(spec => [`forgePanel/${spec.name}`, 'forward' as const])),
  ...Object.fromEntries(WORKTREE_UI_METHODS.map(spec => [`worktreeUi/${spec.name}`, 'forward' as const])),
} as const satisfies Record<string, MirroredPolicy>

/**
 * Every namespace the classification accounts for.
 *
 * A namespace is declared when a whole-namespace policy covers it, or when at
 * least one of its operations appears in {@link MIRRORED_METHOD_POLICY}. The
 * union is what "the table knows this namespace" means; the *operations* are a
 * separate question, answered by {@link uncoveredEndpoints}.
 */
export function declaredNamespaces(): string[] {
  const endpointNamespaces = Object.keys(MIRRORED_METHOD_POLICY)
    .map(endpoint => endpoint.split('/')[0])
    .filter((namespace): namespace is string => namespace !== undefined)
  return [...new Set([...Object.keys(MIRRORED_NAMESPACE_POLICY), ...endpointNamespaces])].sort()
}

/** Namespaces this plugin adapts rather than delegating whole. */
export function adaptedNamespaces(): string[] {
  return [...new Set(Object.keys(MIRRORED_METHOD_POLICY).map(endpoint => endpoint.split('/')[0]))]
    .filter((namespace): namespace is string => namespace !== undefined)
    .sort()
}

/**
 * Resolve the policy for one namespace or endpoint.
 *
 * An endpoint entry wins. Without one, a whole-namespace policy answers — and a
 * namespace this plugin *adapts* answers nothing, because its surface is not
 * uniform: `job` forwards the roster and refuses `kill`, so a new `job` method
 * must be classified before it can do anything. That `undefined` is the alarm,
 * not a gap: {@link uncoveredEndpoints} reports it and the install step warns.
 *
 * @param namespace - wire namespace.
 * @param method - wire method, when the caller is asking about one operation.
 * @returns the policy, or `undefined` for an operation nothing classifies.
 */
export function policyFor(namespace: string, method?: string): MirroredPolicy | undefined {
  if (method !== undefined) {
    const endpoint = `${namespace}/${method}`
    const override = (MIRRORED_METHOD_POLICY as Record<string, MirroredPolicy>)[endpoint]
    if (override !== undefined) return override
  }
  return (MIRRORED_NAMESPACE_POLICY as Record<string, MirroredPolicy>)[namespace]
}

/**
 * Operations on an adapted namespace that the table has never classified.
 *
 * A namespace-level default cannot answer this: `job: 'forward'` would silently
 * adopt every future `job` mutation, including ones that act on another
 * machine's processes. Adapted namespaces are therefore enumerated per operation,
 * and anything new is reported here instead — sorted so the log line and the test
 * message are stable.
 *
 * @param inventory - namespaces and methods observed on the running Host.
 * @returns `<namespace>/<method>` strings, sorted.
 */
export function uncoveredEndpoints(inventory: readonly RemoteNamespace[]): string[] {
  const adapted = new Set(adaptedNamespaces())
  const missing: string[] = []
  for (const entry of inventory) {
    if (!adapted.has(entry.namespace)) continue
    for (const method of entry.methods) {
      if (policyFor(entry.namespace, method) === undefined) missing.push(`${entry.namespace}/${method}`)
    }
  }
  return [...new Set(missing)].sort()
}

/**
 * Why one refused endpoint is refused.
 *
 * The message is what a user sees — DSH's gateway carries a thrown error's
 * message across the Remote boundary — and the `ui` key is what a local surface
 * localizes with. Each names the operation rather than saying "unsupported",
 * because a refusal a user cannot act on is not better than the silent write it
 * replaces.
 */
export interface MirrorRefusal {
  /** Stable reason, for tests and logs. */
  readonly reason: string
  /** Why this side will not perform it. */
  readonly message: string
  /** Localizable message key. */
  readonly ui: UiTextKey
}

/**
 * The refused endpoints and their reasons.
 *
 * Keys are wire endpoints, so `surface-manifest.test.ts` can walk this table and
 * check each one against {@link policyFor} without a second classification.
 */
export const MIRRORED_REFUSALS = {
  // `subagents/selectModelByUser` is forwarded when the forwarding port has
  // the child-model route; this named refusal is used when that route is not
  // available, rather than falling back to the local model catalog.
  'subagents/selectModelByUser': {
    reason: 'subagent-control',
    message: 'selecting a subagent child model is unavailable because this mirrored Session has '
      + 'no forwarding route; reinstall the remote agent or choose the model in the remote DSH web UI',
    ui: 'error.mirrorSubagentControlUnsupported',
  },
} as const satisfies Record<string, MirrorRefusal>

/** One endpoint the table answers without producing a frame. */
export const ENDED_STREAM_ENDPOINTS = ['toolResults/watch'] as const

/** Details a refusal carries, so a log line names what was asked for. */
export interface MirrorRefusalDetails {
  /** Wire namespace of the refused operation. */
  readonly namespace: string
  /** Wire method of the refused operation. */
  readonly method: string
  /** Local mirrored Session, when the caller could resolve it. */
  readonly localSessionId?: string
  /** Host owning the remote Session, when it is known. */
  readonly hostId?: string
}

/** Key of {@link MIRRORED_REFUSALS}. */
export type RefusedEndpoint = keyof typeof MIRRORED_REFUSALS

/**
 * Build the named refusal for one endpoint.
 *
 * The shape is fixed on purpose — `retryable: false` and a `ui` key, never a
 * generic failure — because a refusal the user cannot act on is indistinguishable
 * from a bug.
 * @param endpoint - wire endpoint being refused.
 * @param details - the request's own coordinates, for the log and the details.
 * @returns the error to throw.
 */
export function mirrorRefusal(endpoint: RefusedEndpoint, details: MirrorRefusalDetails): LocalError {
  const refusal: MirrorRefusal = MIRRORED_REFUSALS[endpoint]
  return new LocalError(
    'mirror/unsupported',
    `${endpoint}: ${refusal.message}`,
    {
      retryable: false,
      ui: { key: refusal.ui },
      details: {
        operation: endpoint,
        namespace: details.namespace,
        method: details.method,
        ...details.localSessionId === undefined ? {} : { localSessionId: details.localSessionId },
        ...details.hostId === undefined ? {} : { hostId: details.hostId },
      },
    },
  )
}

/**
 * The failure a forwarded operation raises when the owning agent predates it.
 *
 * A mirrored Session has no correct local answer for a forwarded operation: a
 * local goal write publishes a banner the remote never sees, and a local job list
 * is a confident "nothing is running" about a machine nobody asked. So an agent
 * that lacks the route is *not* a reason to fall back to the local behaviour —
 * that fallback is the silent divergence this policy exists to remove, reached
 * through a different door.
 *
 * The right answer is the same one a disconnected host gets: say the operation
 * did not happen, and say where it has to happen instead. An agent one release
 * behind is a deployment fact, not a request error, so the `ui` key is the
 * existing "reinstall the agent" one — the same treatment the terminal, archive
 * and catalog adapters already give a capability the agent does not advertise.
 *
 * @param operation - what the caller asked for, named for the message.
 * @param hostId - the host whose agent cannot serve it.
 * @param localSessionId - the mirrored Session, when the caller knows it.
 * @returns the error to throw; nothing is written on either side.
 */
export function outdatedAgent(operation: string, hostId: string, localSessionId?: string): LocalError {
  return new LocalError(
    'mirror/unsupported',
    `${operation}: the remote agent on ${hostId} predates this route, so the operation was not `
      + 'performed anywhere; reinstall the agent on that host',
    {
      retryable: false,
      ui: { key: 'error.agentOutdated' },
      details: {
        operation,
        hostId,
        ...localSessionId === undefined ? {} : { localSessionId },
      },
    },
  )
}

/** Whether a failure is the named refusal for an agent lacking a required route. */
export function isOutdatedAgent(error: unknown): error is LocalError {
  return error instanceof LocalError && error.ui?.key === 'error.agentOutdated'
}

/**
 * Projection keys that are already correct on a mirror, and therefore untouched.
 *
 * These are *not* Remote namespaces: each arrives by replaying an event
 * (`todo/write`, `permission/preset`, `plan/mode`, `agent-preset/selected`,
 * `model/selection`), so the local fold is already the remote's answer. They are
 * listed here — and asserted by the test — so a later change does not "fix" a
 * read that was never broken. See the design's §6.2.
 *
 * The read side is what this list is about, and it stays true even for a key whose
 * *write* path this plugin replaces: `permissions` is folded from three replayed
 * events, and since the picker's switch is forwarded as the host's own
 * `/permission <preset>` command, those three are now always the host's. That makes
 * the fold more correct, not less — there is still nothing to fix on the read.
 */
export const REPLAYED_PROJECTIONS = [
  'todos',
  'permissions',
  'plan',
  'agentPreset',
  'model',
] as const

/**
 * The Agent-addressed Remote namespaces a DSH `0.4.0-rc.1` host exposes.
 *
 * Derived from a live composition of that release: every Typert descriptor whose
 * `scope.context` is `agent` — the ones whose first wire argument is an Agent id,
 * which is the whole reason a mirrored Session reaches them at all — folded into
 * one row per namespace. Kept as data here for two reasons: the table above is
 * checked against it without booting DSH, and a release that adds a namespace makes
 * {@link unclassifiedNamespaces} report a name instead of letting the new surface
 * default to "local". Re-derive it the same way when moving the pinned baseline
 * (`docs/contributing/adapting-to-dsh-releases.md`).
 *
 * The namespaces a mirrored Session also reaches through a *Session id*
 * (`subagents`, `messageFeedback`, `toolResults`, `job`, `workspace`, `session`,
 * `skills`, `workspaceFiles`, `directoryPicker`) are not in this list:
 * they are addressed by Session, so the design's own table — not this
 * enumeration — is what keeps them classified.
 */
export const HOST_REMOTE_NAMESPACES = [
  { namespace: 'actionCards', methods: ['act'] },
  { namespace: 'agentPresets', methods: ['select'] },
  { namespace: 'agentTeams', methods: ['setEnabled'] },
  { namespace: 'commands', methods: ['execute', 'list'] },
  {
    namespace: 'dynamicCordisRunner',
    methods: [
      'getClientCode',
      'reportClientGuardFailure',
      'reportRenderFailure',
      'resolveInspectQuery',
      'runHostHalf',
      'settleUserRun',
      'stopFromPanel',
      'undefineFromPanel',
    ],
  },
  { namespace: 'fileReferences', methods: ['list'] },
  { namespace: 'fileUploads', methods: ['upload'] },
  { namespace: 'goals', methods: ['clear', 'complete', 'create', 'edit', 'get', 'pause', 'resume'] },
  { namespace: 'pluginRecommendations', methods: ['describe'] },
  { namespace: 'sessionReferenceResolver', methods: ['candidates'] },
  { namespace: 'terminal', methods: ['attach', 'close', 'create', 'environment', 'rename', 'shells'] },
  { namespace: 'userQuestions', methods: ['answer', 'attachWait'] },
] as const

/** One namespace and the methods a host exposed for it. */
export interface RemoteNamespace {
  /** Wire namespace. */
  readonly namespace: string
  /** Wire methods this host exposed. */
  readonly methods: readonly string[]
}

/** One live Remote descriptor, reduced to the fields the classification reads. */
export interface LiveRemoteDescriptor {
  /** Wire namespace. */
  readonly namespace: string
  /** Wire method. */
  readonly method: string
  /** Receiver selector; `agent` marks an Agent-addressed endpoint. */
  readonly scope?: { readonly context: string }
}

/**
 * Fold live Remote descriptors into namespaces.
 * @param descriptors - live descriptors, or `undefined` when the Host has no
 *   Typert registry (a composition without Remote at all).
 * @param options - `agentAddressed` keeps only endpoints whose receiver is an
 *   Agent, which is the surface a mirrored Session reaches through its façade.
 * @returns each namespace with its methods, in discovery order.
 */
export function remoteNamespaceInventory(
  descriptors: readonly LiveRemoteDescriptor[] | undefined,
  options: { readonly agentAddressed?: boolean } = {},
): RemoteNamespace[] {
  if (descriptors === undefined) return []
  const byNamespace = new Map<string, string[]>()
  for (const descriptor of descriptors) {
    if (options.agentAddressed === true && descriptor.scope?.context !== 'agent') continue
    const methods = byNamespace.get(descriptor.namespace) ?? []
    methods.push(descriptor.method)
    byNamespace.set(descriptor.namespace, methods)
  }
  return [...byNamespace].map(([namespace, methods]) => ({ namespace, methods }))
}

/**
 * Namespaces a live host exposes that the table does not classify.
 *
 * Sorted so the log line and the test message are stable. An empty answer is the
 * invariant: every Remote surface either has a policy or is a deliberate omission
 * recorded above.
 * @param inventory - namespaces observed on the running Host.
 * @returns the unclassified namespace names.
 */
export function unclassifiedNamespaces(inventory: readonly RemoteNamespace[]): string[] {
  const declared = new Set(declaredNamespaces())
  return inventory
    .map(entry => entry.namespace)
    .filter(namespace => !declared.has(namespace))
    .sort()
}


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
 * it here and say which owner it has, or `surface-manifest.test.ts` fails.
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
  sessionWorktree: {
    owner: 'local-host',
    kind: 'durable-replay',
    reason: 'The worktree a Session created is folded from durable worktree events replayed into the mirror log.',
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
    kind: 'durable-replay',
    reason: 'Folded from replayed workspace-root/change{host} events by the local WorkingDirectoryService; a mirror never writes it locally, and a change without host clears it.',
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



/** Absolute pathname of rc5's generic Connection RPC Timeline edit endpoint. */
export const TIMELINE_EDIT_PATH = '/timeline/edit'
/** Absolute pathname of rc5's native open-in-app launcher endpoint. */
export const OPEN_IN_APP_OPEN_PATH = '/open-in-app/open'
/** Absolute pathname of rc5's Session Markdown transcript export (Copy as Markdown), a GET/HEAD exact Fetch route on `/api`. */
export const SESSION_MARKDOWN_PATH = '/api/session.markdown'
/** Absolute pathname of rc5's Session-log ZIP download, another GET/HEAD exact Fetch route on /api. */
export const SESSION_EXPORT_PATH = '/api/session.export'

/**
 * Minimal entry policy table for the HTTP routes this guard owns.
 *
 * It is data so the final policy document can be assembled from one place:
 * every entry names the exact method and path the guard matches, who may reach
 * the decision, and whether a mirrored operation is forwarded to the owning host
 * or refused locally. Routes absent from this table never enter the mirror
 * decision and fall through to the stock WebServer dispatch.
 */
export const ENTRY_HTTP_POLICY = [
  {
    method: 'POST',
    path: TIMELINE_EDIT_PATH,
    audience: 'owner',
    disposition: 'forward',
    target: 'remote Timeline storage through the remote agent timelineEdit route',
    note: 'Only the envelope endpoint `/timeline/edit` is matched. The route requires an authenticated local owner: unavailable or failing authentication is a 503, a refusal is its 401/403 and never falls through. Once admitted, a materialised mirrored Session is forwarded with its remote Session id; a draft is refused and nothing is written to the local mirror. A proven local Session reaches the local Timeline route with its body replayed; malformed payloads answer a named RPC failure and never reach stock.',
  },
  {
    method: 'POST',
    path: OPEN_IN_APP_OPEN_PATH,
    audience: 'owner',
    disposition: 'mirror-refuse',
    target: 'local desktop launcher for local paths; refused for mirrored paths',
    note: 'Only an authenticated local owner reaches this decision; unavailable/refused authentication answers 401/403/503 without stock. A path inside a mirrored workspace (anchor, claimed remote root or minted remote path) is refused with a remote-host message. A valid local path falls through to the stock launcher with its body replayed; a malformed body answers a 400 directly.',
  },
  {
    method: 'GET/HEAD',
    path: SESSION_EXPORT_PATH,
    audience: 'owner',
    disposition: 'mirror-refuse',
    target: 'local Session-log ZIP read; refused for materialised mirrors',
    note: 'The exact Fetch route is registered under the /api prefix route like the Markdown copy, so it still passes through webserver/request first. The guard requires the authenticated owner first; unavailable/refused authentication answers 401/403/503 without stock. A materialised mirror (query sessionId with a non-empty remote id) is refused with the remote-host message; deleting locally the ZIP that would name a shadow log the remote owns. Local Sessions, drafts and unknown ids fall through untouched; a missing or invalid sessionId is a 400.',
  },
  {
    method: 'GET/HEAD',
    path: SESSION_MARKDOWN_PATH,
    audience: 'owner',
    disposition: 'mirror-refuse',
    target: 'local Session transcript read for Copy as Markdown; refused for materialised mirrors',
    note: 'The exact Fetch route is served under the `/api` prefix route, so it still passes through `webserver/request` first. The guard requires the authenticated owner first; unavailable/refused authentication answers 401/403/503 without stock. A materialised mirror (query `sessionId` with a non-empty remote id) is refused with a remote-host message; local Sessions, drafts and unknown ids fall through untouched; a missing or invalid sessionId is a 400.',
  },
] as const

/** One entry of {@link ENTRY_HTTP_POLICY}. */
export type EntryHttpPolicy = (typeof ENTRY_HTTP_POLICY)[number]


/** The families of mirrored-Session surfaces the manifest accounts for. */
export type SurfaceKind =
  | 'gateway'
  | 'http'
  | 'projection'
  | 'forge'
  | 'worktree'
  | 'managed-bundle'
  | 'write-boundary'
  | 'host-service'

/** The policy vocabulary of a manifest row. */
export type SurfacePolicy = MirroredPolicy | string

/** One manifest row: a surface identity, who owns it on a mirror, and its handler. */
export interface SurfaceManifestRow {
  /** Stable unique id across all surface families. */
  readonly id: string
  readonly surface: SurfaceKind
  /** Classification for a mirrored Session. */
  readonly policy: SurfacePolicy
  /** Why a local answer is correct, or who executes a remote-owned action. */
  readonly reason?: string
  /** Which code implements the decision when the row is active. */
  readonly handler: string
  /** Stream outcome when this row is refused (normal throw or ended iterator). */
  readonly stream?: 'normal' | 'ended-on-refuse'
  /** Extra domain facts the coverage tests and readers rely on. */
  readonly details?: Readonly<Record<string, unknown>>
  /** Lifecycle and contract spec; present only on rows the executor installs. */
  readonly install?: SurfaceInstallSpec
}

/**
 * Install specification carried by an executable manifest row.
 *
 * The generic executor owns service injection, patch/contract checks, shape
 * checks, routing state, and restore. A handler only translates its domain
 * action; it cannot decide its own policy or lifecycle.
 */
export interface SurfaceInstallSpec {
  /** Cordis services that must be injected before the handler runs. */
  readonly services: readonly string[]
  /** Effect label shown by Cordis diagnostics. */
  readonly label: string
  /** Skip the handler when the service is absent (optional plugins). */
  readonly optional?: boolean
  /** Methods verified with `checkPatchContract` before install. */
  readonly methods?: readonly string[]
  /** Stock method signatures verified before install. */
  readonly signatures?: Readonly<Record<string, StockMethodSignature>>
  /** Warning template passed to `logger.warn` when the contract is inactive. */
  readonly warning?: string
  /** Adapter routing state sink updated by the executor. */
  readonly routing?: 'workspaceFiles' | 'workingDirectory'
  /** Run the handler directly on the root context instead of an injected child. */
  readonly rootEffect?: boolean
}

const GATEWAY_NAMESPACE_HANDLER: Readonly<Record<string, string>> = {
  goals: 'goals',
  agentTeams: 'team-mode',
  job: 'jobs',
  subagents: 'subagent-control',
  messageFeedback: 'message-feedback',
  sessionFeedback: 'session-feedback',
  toolResults: 'tool-results',
  agentPresets: 'agent-preset',
  approval: 'approval-policy',
  permissionPresets: 'permission-preset',
  userQuestions: 'user-questions',
  desktopFiles: 'path-opening',
  sessionReferenceResolver: 'session-references',
  workspace: 'local-host',
  session: 'local-façade',
  terminal: 'terminal-controller',
  workspaceFiles: 'workspace-files',
  fileReferences: 'file-references',
  skills: 'skills-catalog',
  commands: 'commands-catalog',
  fileUploads: 'local-host',
  forgePanel: 'forge-controller',
  worktreeUi: 'worktree-ui-controller',
  llm: 'local-host',
  actionCards: 'local-façade',
  directoryPicker: 'local-host',
  dynamicCordisRunner: 'local-host',
  pluginRecommendations: 'local-host',
}

const GATEWAY_OPERATION_HANDLER: Readonly<Record<string, string>> = {
  'session/fork': 'session-fork',
  'session/selectModel': 'model-selection',
  'session/rename': 'session-rename',
  'session/updateQueue': 'session-queue',
  'workspace/rename': 'workspace-rename',
  'goals/get': 'local-fold',
}

const GATEWAY_ENFORCER = 'surface-enforcement'

/** Why a whole-namespace local answer is correct or which handler owns it. */
const GATEWAY_REASON: Readonly<Record<string, string>> = {
  session: 'The façade owns prompt/cancel transport; rename, selectModel, updateQueue and fork are explicit forward rows.',
  workspace: 'Pin/unpin ordering is this machine\'s sidebar preference; workspace/rename is an explicit forward row.',
  terminal: 'The host/terminal-controller handler forwards terminal actions by Session ownership.',
  workspaceFiles: 'The host/workspace-files handler forwards workspace file reads and watches.',
  fileReferences: 'The host/file-references handler forwards the @ menu for a mirrored Session.',
  skills: 'The host/skills handler forwards the skill catalog.',
  commands: 'The host/commands handler forwards the command catalog and execution.',
  directoryPicker: 'A directory picker creates a new workspace on this machine before any remote workspace exists.',
  fileUploads: 'Attachment bytes follow the prompt and the remote mints its own receipt, so a local staged upload is the right local answer.',
  userQuestions: 'A remote question reaches the local card through the mirror host API; the host/user-questions handler owns answers.',
  dynamicCordisRunner: 'The plugin inspector acts on this Host\'s own Agent composition.',
  sessionReferenceResolver: 'Ordinary candidates stay local; the host/session-references handler overrides remoteExportCandidates for mirrors.',
  pluginRecommendations: 'Recommendations are a local read with no Session state.',
  agentPresets: 'Catalog list/read/composed are local views; agentPresets/select is an explicit forward row.',
  llm: 'Model-configuration discovery is a local view with no Session state.',
  desktopFiles: 'Path-addressed; host/path-opening refuses owned remote paths while canOpen is a local availability probe.',
  forgePanel: 'Session-addressed FORGE_PANEL_METHODS are explicit forward rows; global and URL-addressed methods keep the native local implementation.',
  worktreeUi: 'Session-addressed WORKTREE_UI_METHODS are explicit forward rows handled by the worktree-ui-controller adapter; a method outside the table keeps the local native answer.',
  actionCards: 'Card actions belong to the Agent that rendered the card; the façade has no handler, so a click fails loudly.',
}

const GATEWAY_POLICY_REASON: Readonly<Record<MirroredPolicy, string>> = {
  delegate: 'The local Host answer is already correct for a mirror.',
  forward: 'The Host that owns the Session executes this action and replays the result.',
  refuse: 'The owned state exists only in the remote process, so this side refuses by name.',
  'local-view': 'This is a preference of this machine\'s UI, not remote Session state.',
}

const GATEWAY_ENDPOINT_REASON: Readonly<Record<string, string>> = {
  'goals/get': 'Goal state is folded from replayed goal/change events in the Session log.',
  'messageFeedback/list': 'The feedback list is folded from replayed feedback events.',
}

function gatewayRows(): SurfaceManifestRow[] {
  const rows: SurfaceManifestRow[] = []
  for (const namespace of Object.keys(MIRRORED_NAMESPACE_POLICY)) {
    rows.push({
      id: `gateway/${namespace}`,
      surface: 'gateway',
      policy: MIRRORED_NAMESPACE_POLICY[namespace as keyof typeof MIRRORED_NAMESPACE_POLICY],
      reason: GATEWAY_REASON[namespace] ?? GATEWAY_POLICY_REASON.delegate,
      handler: GATEWAY_NAMESPACE_HANDLER[namespace] ?? GATEWAY_ENFORCER,
      details: { namespace, scope: 'namespace' },
    })
  }
  for (const endpoint of Object.keys(MIRRORED_METHOD_POLICY)) {
    const [namespace, method] = endpoint.split('/')
    if (namespace === undefined || method === undefined) continue
    const policy = MIRRORED_METHOD_POLICY[endpoint as keyof typeof MIRRORED_METHOD_POLICY]
    rows.push({
      id: `gateway/${endpoint}`,
      surface: 'gateway',
      policy,
      reason: GATEWAY_ENDPOINT_REASON[endpoint] ?? (policy === 'delegate' ? GATEWAY_REASON[namespace] : undefined) ?? GATEWAY_POLICY_REASON[policy],
      handler: GATEWAY_OPERATION_HANDLER[endpoint]
        ?? GATEWAY_NAMESPACE_HANDLER[namespace]
        ?? GATEWAY_ENFORCER,
      stream: (ENDED_STREAM_ENDPOINTS as readonly string[]).includes(endpoint) ? 'ended-on-refuse' : 'normal',
      details: { namespace, method, scope: 'endpoint' },
    })
  }
  return rows
}

function httpRows(): SurfaceManifestRow[] {
  const handlers: Readonly<Record<string, string>> = {
    [TIMELINE_EDIT_PATH]: 'installHttpGuard:timelineEdit',
    [OPEN_IN_APP_OPEN_PATH]: 'installHttpGuard:openInApp',
    [SESSION_EXPORT_PATH]: 'installHttpGuard:sessionExport',
    [SESSION_MARKDOWN_PATH]: 'installHttpGuard:sessionMarkdown',
  }
  return ENTRY_HTTP_POLICY.map(entry => ({
    id: `http/${entry.method}/${entry.path}`,
    surface: 'http',
    policy: entry.disposition,
    handler: handlers[entry.path] ?? 'installHttpGuard',
    details: {
      method: entry.method,
      path: entry.path,
      audience: entry.audience,
      target: entry.target,
    },
  }))
}

function projectionRows(): SurfaceManifestRow[] {
  return Object.entries(MIRRORED_PROJECTION_POLICY).map(([key, row]) => ({
    id: `projection/${key}`,
    surface: 'projection',
    policy: row.kind,
    handler: row.kind === 'durable-replay'
      ? 'local-fold'
      : row.kind === 'local-view'
        ? 'local-view'
        : 'installProjectionOverlay:remoteHost',
    details: { key, owner: row.owner as MirroredProjectionOwner, kind: row.kind as MirroredProjectionKind },
  }))
}

function forgeRows(): SurfaceManifestRow[] {
  return FORGE_PANEL_METHODS.map((spec: ForgePanelMethodSpec) => ({
    id: `forge/${spec.name}`,
    surface: 'forge',
    policy: 'forward',
    handler: 'installRemoteForgeController',
    details: { name: spec.name, mode: spec.mode, transport: spec.mode === 'stream' ? 'sse' : 'call', fields: spec.fields },
  }))
}

function worktreeRows(): SurfaceManifestRow[] {
  return WORKTREE_UI_METHODS.map((spec: WorktreeUiMethodSpec) => ({
    id: `worktree/${spec.name}`,
    surface: 'worktree',
    policy: 'forward',
    handler: 'installRemoteWorktreeUiController',
    details: { name: spec.name, mode: spec.mode, transport: spec.mode === 'stream' ? 'sse' : 'call', fields: spec.fields },
  }))
}

function bundleRows(): SurfaceManifestRow[] {
  return Object.entries(MANAGED_REMOTE_BUNDLES).map(([id, bundle]) => ({
    id: `managed-bundle/${id}`,
    surface: 'managed-bundle',
    policy: 'opt-in-native-managed',
    handler: 'RemoteHostsService.ensureManagedBundleOnDemand',
    details: { bundle, package: bundle },
  }))
}

function writeBoundaryRows(): SurfaceManifestRow[] {
  const rows: SurfaceManifestRow[] = []
  for (const method of REQUIRED_TITLE_SERVICE_METHODS) {
    rows.push({
      id: `write-boundary/sessionTitle.${method}`,
      surface: 'write-boundary',
      policy: 'mirror-owned-leave',
      handler: 'installRemoteTitleServiceGuard',
      details: { service: 'sessionTitle', method },
    })
  }
  for (const type of LOCAL_TITLE_WRITE_TYPES) {
    rows.push({
      id: `write-boundary/session.append:${type}`,
      surface: 'write-boundary',
      policy: 'mirror-owned-refuse',
      handler: 'installTitleWriteGuard',
      details: { service: 'Session.append', type },
    })
  }
  rows.push({
    id: 'write-boundary/timeline.available',
    surface: 'write-boundary',
    policy: 'mirror-owned-unavailable',
    handler: 'installMirrorTimelineStorageGate',
    details: { service: 'timeline', method: 'available' },
  })
  rows.push({
    id: 'write-boundary/tools/pre-execute',
    surface: 'write-boundary',
    policy: 'owner-approval',
    handler: 'installRemoteToolGuards',
    details: { event: 'tools/pre-execute' },
  })
  return rows
}

/**
 * Executable Host adapter rows.
 *
 * Each row names the real Cordis service(s) the handler observes, the stock
 * contract checked before patching, and the handler that translates the
 * domain action. The executor installs these rows in order; `index.ts` no
 * longer owns a separate installer list.
 */
function hostRows(): SurfaceManifestRow[] {
  const row = (
    id: string,
    handler: string,
    policy: SurfacePolicy,
    install: SurfaceInstallSpec,
  ): SurfaceManifestRow => ({ id: `host/${id}`, surface: 'host-service', policy, handler, install })
  return [
    row('title-service', 'title-service', 'mirror-owned-leave', {
      services: ['sessionTitle'],
      label: 'mirrored title service protection',
    }),
    row('workspace-files', 'workspace-files', 'forward', {
      services: ['workspaceFiles'],
      label: 'remote workspace files',
      warning: 'dsh-waypoint: remote file routing is %s; mirrored workspaces will show the empty local anchor',
      signatures: WORKSPACE_FILE_METHOD_SIGNATURES,
      routing: 'workspaceFiles',
    }),
    row('subprocess', 'subprocess', 'forward', {
      services: ['subprocess'],
      label: 'gateway git routing',
      warning: 'dsh-waypoint: gateway git routing is %s; a mirrored Session would run git against this machine\'s checkout',
      methods: REQUIRED_SUBPROCESS_METHODS,
      signatures: SUBPROCESS_SIGNATURES,
    }),
    row('sandbox', 'sandbox', 'forward', {
      services: ['sandbox'],
      label: 'remote process confinement bypass',
      warning: 'dsh-waypoint: remote process confinement bypass is %s; a mirrored Session\'s git runner is confined by this machine\'s sandbox policy',
      methods: REQUIRED_SANDBOX_METHODS,
      signatures: SANDBOX_SIGNATURES,
    }),
    row('fs', 'fs', 'forward', {
      services: ['fs'],
      label: 'remote filesystem reads',
      warning: 'dsh-waypoint: remote filesystem reads are %s; the Forge panel reads a mirrored checkout from this machine\'s disk',
      methods: REQUIRED_FS_METHODS,
      signatures: FS_METHOD_SIGNATURES,
    }),
    row('working-directory', 'working-directory', 'forward', {
      services: ['workingDirectory'],
      label: 'remote working directory',
      warning: 'dsh-waypoint: remote working-directory routing is %s; a mirrored Session validates its remote cwd against this disk',
      methods: REQUIRED_WORKING_DIRECTORY_METHODS,
      signatures: WORKING_DIRECTORY_SIGNATURES,
      routing: 'workingDirectory',
    }),
    row('workspace-changes', 'workspace-changes', 'forward', {
      services: ['workspaceChanges'],
      label: 'remote workspace changes',
      warning: 'dsh-waypoint: remote workspace changes are %s; a mirrored Session\'s changed-files card stays empty',
      methods: REQUIRED_WORKSPACE_CHANGES_METHODS,
      signatures: WORKSPACE_CHANGES_SIGNATURES,
    }),
    row('file-references', 'file-references', 'forward', {
      services: ['fileReferences'],
      label: 'remote file references',
      warning: 'dsh-waypoint: remote file-reference menu is %s; a mirrored Session lists this machine\'s files',
      methods: REQUIRED_FILE_REFERENCE_METHODS,
      signatures: FILE_REFERENCE_METHOD_SIGNATURES,
    }),
    row('session-queue', 'session-queue', 'forward', {
      services: ['sessionController'],
      label: 'remote queue mutations',
      warning: 'dsh-waypoint: mirrored queue editing is %s; a queued message is handled by the Host command instead of by the mirror',
      methods: REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS,
      signatures: SESSION_CONTROLLER_QUEUE_SIGNATURES,
    }),
    row('terminal-controller', 'terminal-controller', 'forward', {
      services: ['terminalController'],
      label: 'gateway terminal routing',
      warning: 'dsh-waypoint: gateway terminal routing is %s; a mirrored Session\'s terminals run on this machine',
      methods: PATCHED_TERMINAL_METHODS,
      signatures: TERMINAL_CONTROLLER_METHOD_SIGNATURES,
    }),
    row('sandbox-policy', 'sandbox-policy', 'forward', {
      services: ['sandboxPolicy'],
      label: 'mirrored Session host registry',
    }),
    row('commands', 'commands-catalog', 'forward', {
      services: ['commands'],
      label: 'remote command catalog',
      warning: 'dsh-waypoint: remote command catalog is inactive (%s); a mirrored Session offers only this host\'s own commands',
      methods: REQUIRED_COMMAND_METHODS,
      signatures: COMMAND_SIGNATURES,
    }),
    row('skills', 'skills-catalog', 'forward', {
      services: ['sessionSkillCatalog'],
      label: 'remote skill catalog',
      warning: 'dsh-waypoint: remote skill catalog is inactive (%s); a mirrored Session offers only this host\'s own skills',
      methods: REQUIRED_SKILL_CATALOG_METHODS,
      signatures: SKILL_CATALOG_METHOD_SIGNATURES,
    }),
    row('http-guard', 'http-guard', 'mirror-refuse', {
      services: ['webServer', 'connection:authentication'],
      label: 'mirrored HTTP route guard',
    }),
    row('officekit', 'officekit', 'mirror-refuse', {
      services: [],
      label: 'mirrored Office preview refusal',
      rootEffect: true,
    }),
    row('projection', 'projection', 'remote-host', {
      services: ['sessionController'],
      label: 'mirrored projection overlay',
    }),
    row('timeline', 'timeline', 'mirror-owned-unavailable', {
      services: ['timeline'],
      label: 'mirrored Timeline storage gate',
    }),
    row('tools-register', 'remote-tools', 'owner-approval', {
      services: ['tools'],
      label: 'remote development tools',
    }),
    row('tool-guards', 'tool-guards', 'owner-approval', {
      services: [],
      label: 'host-write tool approvals',
      rootEffect: true,
    }),
    row('goals', 'goals', 'forward', { services: ['goals'], label: 'mirrored Session goal forwarding' }),
    row('team-mode', 'team-mode', 'forward', { services: ['agentTeams'], label: 'mirrored Session Team-mode forwarding' }),
    row('jobs', 'jobs', 'forward', { services: ['jobController'], label: 'mirrored Session job forwarding' }),
    row('subagent-control', 'subagent-control', 'forward', { services: ['subagents'], label: 'mirrored Session subagent control' }),
    row('message-feedback', 'message-feedback', 'forward', { services: ['messageFeedback'], label: 'mirrored Session feedback refusal' }),
    row('session-feedback', 'session-feedback', 'forward', { services: ['sessionFeedback'], label: 'mirrored Session session feedback' }),
    row('tool-results', 'tool-results', 'refuse', { services: ['sessionToolResults'], label: 'mirrored Session live tool-result refusal' }),
    row('agent-preset', 'agent-preset', 'forward', { services: ['agentPresets'], label: 'mirrored Session agent-preset refusal' }),
    row('session-fork', 'session-fork', 'forward', { services: ['sessionController'], label: 'mirrored Session fork forwarding' }),
    row('model-selection', 'model-selection', 'forward', { services: ['sessionController'], label: 'mirrored Session model forwarding' }),
    row('path-opening', 'path-opening', 'mirror-refuse', { services: ['desktopFiles'], label: 'mirrored Session native path-opening refusal' }),
    row('approval-policy', 'approval-policy', 'forward', { services: ['approval'], label: 'mirrored Session approval forwarding' }),
    row('permission-preset', 'permission-preset', 'forward', { services: ['permissionPresets'], label: 'mirrored Session permission-preset forwarding' }),
    row('user-questions', 'user-questions', 'forward', { services: ['userQuestions'], label: 'mirrored Session question-answer refusal' }),
    row('session-references', 'session-references', 'forward', { services: ['sessionReferenceResolver'], label: 'mirrored Session reference candidates' }),
    row('worktree-refusal', 'worktree-refusal', 'refuse', { services: ['worktrees'], label: 'mirrored Session worktree refusal' }),
    row('archive', 'archive', 'forward', { services: ['workspaceRegistry'], label: 'remote session archive' }),
    row('session-rename', 'session-rename', 'forward', { services: ['sessionController'], label: 'remote session rename' }),
    row('workspace-rename', 'workspace-rename', 'forward', { services: ['workspaceController'], label: 'remote workspace rename' }),
    row('forge-controller', 'forge-controller', 'forward', { services: ['forgePanel'], label: 'gateway Forge panel routing', optional: true }),
    row('worktree-ui-controller', 'worktree-ui-controller', 'forward', { services: ['worktreeUi'], label: 'gateway worktree UI routing', optional: true }),
    row('host-api', 'host-api', 'owner-api', { services: [], label: 'authenticated host API', rootEffect: true }),
    row('surface-enforcement', 'surface-enforcement', 'mirror-refuse', { services: [], label: 'mirrored surface enforcement', rootEffect: true }),
    row('classification-report', 'classification-report', 'report-only', { services: [], label: 'mirrored namespace classification', rootEffect: true }),
  ]
}

/**
 * Build the complete runtime Surface Manifest.
 *
 * The Gateway section is expanded from the current live policy tables so a new
 * namespace or endpoint is immediately part of the manifest; the other sections
 * reflect their authoritative domain tables.
 */
export function buildSurfaceManifest(): readonly SurfaceManifestRow[] {
  return [
    ...gatewayRows(),
    ...httpRows(),
    ...projectionRows(),
    ...forgeRows(),
    ...worktreeRows(),
    ...bundleRows(),
    ...writeBoundaryRows(),
    ...hostRows(),
  ]
}

/** Row counts grouped by surface family. */
export function surfaceManifestCoverage(
  rows: readonly SurfaceManifestRow[] = buildSurfaceManifest(),
): Record<SurfaceKind, number> {
  const counts: Record<SurfaceKind, number> = {
    gateway: 0,
    http: 0,
    projection: 0,
    forge: 0,
    worktree: 0,
    'managed-bundle': 0,
    'write-boundary': 0,
    'host-service': 0,
  }
  for (const row of rows) counts[row.surface] += 1
  return counts
}

/**
 * Report manifest coverage gaps: a Gateway endpoint present in the live
 * namespace policy but absent from a supplied manifest, or duplicate row ids.
 */
export function manifestGaps(rows: readonly SurfaceManifestRow[]): string[] {
  const ids = new Set<string>()
  const gaps: string[] = []
  for (const row of rows) {
    if (ids.has(row.id)) gaps.push(`duplicate manifest row: ${row.id}`)
    ids.add(row.id)
    if (row.handler.trim() === '') gaps.push(`manifest row without handler: ${row.id}`)
  }
  for (const namespace of adaptedNamespaces()) {
    const prefix = `gateway/${namespace}/`
    const hasNamespace = ids.has(`gateway/${namespace}`)
    const hasEndpoint = [...ids].some(id => id.startsWith(prefix))
    if (!hasNamespace && !hasEndpoint) gaps.push(`missing gateway rows: ${namespace}`)
  }
  for (const endpoint of Object.keys(MIRRORED_METHOD_POLICY)) {
    if (!ids.has(`gateway/${endpoint}`)) gaps.push(`missing gateway endpoint row: ${endpoint}`)
  }
  return gaps.sort()
}

/**
 * Resolve one Gateway operation's manifest row; undefined means the operation
 * has no explicit row, which is exactly what the runtime enforcement reports
 * and refuses for addressable mirror operations.
 */
export function manifestGatewayRow(namespace: string, method?: string): SurfaceManifestRow | undefined {
  const rows = buildSurfaceManifest()
  if (method !== undefined) {
    const endpoint = `gateway/${namespace}/${method}`
    const exact = rows.find(row => row.id === endpoint)
    if (exact !== undefined) return exact
  }
  return rows.find(row => row.id === `gateway/${namespace}`)
}

/** Whether a Gateway operation is explicitly classified in the manifest. */
export function manifestCovers(namespace: string, method?: string): boolean {
  const policy = policyFor(namespace, method)
  if (policy !== undefined) return true
  return manifestGatewayRow(namespace, method) !== undefined
}
