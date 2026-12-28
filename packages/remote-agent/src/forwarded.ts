/**
 * Structural views of the Host services a forwarded operation calls.
 *
 * These are declared here rather than imported from the packages that own them,
 * for one reason repeated six times below: a mirrored Session's goal, Team,
 * working-directory, job, upload and attachment operations reach a service the
 * remote profile may not compose at all, so a value import would fail to load on
 * a host that simply lacks that capability. `ctx.get` answers `undefined` instead,
 * which is what makes the capability check honest.
 *
 * They live in their own module because the shape and the lookup are the same
 * concern: every one of them is "the slice of a service this agent borrows, if it
 * exists", and nine call sites across the service and its two module-level
 * forwarders read them.
 *
 * @module dsh-waypoint-agent/forwarded
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SelectedModelResult } from '@dsh-waypoint/protocol'
import {
  type RemoteGoalBlockReason,
  type RemoteGoalRef,
  type RemoteGoalView,
} from '@dsh-waypoint/protocol'

/**
 * The slice of the Host's `fileUploads` service a forwarded attachment needs.
 *
 * Declared structurally rather than imported: the service is reached through
 * `ctx.get` and only two members matter here. The `agent` parameter is typed
 * `never` at the call site because this package does not depend on the Agent
 * package's nominal type, and Typert already resolved the same dependency from
 * the Agent scope for every browser upload.
 */
export interface ForwardedFileUploads {
  /**
   * Persist raw chunks for one Session without aggregating the upload.
   *
   * Takes a Session id rather than an Agent on purpose: this overload resolves
   * the Agent itself (`resolveAgent`), and that resolution wakes a cold Session
   * through the controller's registered resolver. The `upload(agent, …)` form
   * below requires a caller who already holds a live Agent, which is exactly
   * what a mirrored prompt does not have on a Session nobody has opened yet.
   *
   * `file` is the content-addressed reference the upload stored, and it is
   * optional here for a reason worth stating: the receipt is what the prompt
   * route cites, while a subagent's first message is a `ContentBlock` and can
   * only name the *reference*. The real service answers both, but this field is
   * declared optional so a host whose `fileUploads` predates it is refused with
   * a named error by the one caller that needs it, instead of typing `undefined`
   * as a reference and having DSH append a message with no attachment.
   */
  uploadStream(request: {
    readonly sessionId: never
    readonly data: AsyncIterable<Uint8Array>
    readonly signal?: AbortSignal
    readonly name?: string
  }): Promise<{ readonly receiptId: unknown; readonly file?: unknown }>
  upload(
    agent: never,
    request: { readonly data: string; readonly name?: string },
    signal: AbortSignal,
  ): Promise<{ readonly receiptId: unknown; readonly file?: unknown }>
}

/**
 * The slice of the Host's attachment store reverse synchronization reads.
 *
 * `readImage` returns the *normalized* bytes, and that matters: an image's
 * `attachmentId` is the sha256 of exactly those bytes, so the local side must
 * publish them verbatim. Re-encoding on the way in would change the digest and
 * the reference would stop resolving. `readFileStream` is verbatim by contract
 * for the same reason, which is why a file survives the trip unchanged.
 */
export interface ForwardedAttachmentStore {
  readImage(ref: never, signal?: AbortSignal): Promise<{ readonly data: Uint8Array }>
  readFileStream(ref: never, signal?: AbortSignal): AsyncIterable<Uint8Array>
}

/**
 * The slice of the Host's attachment admission a forwarded image needs.
 *
 * Separate from {@link ForwardedFileUploads} on purpose: a file's bytes are
 * staged through `fileUploads` and cited by a content-addressed file reference,
 * while an encoded image is normalized by `attachments.admitPromptContent`,
 * which returns the durable `ImageAttachmentRef` a child's content block cites.
 * The two are independent admission paths, and a composition may have one
 * without the other.
 */
export interface ForwardedAttachmentAdmission {
  /**
   * Admit encoded prompt content and replace each image with its durable
   * reference. Text, stored file references and stored image references pass
   * through unchanged; the agent only hands it encoded image parts.
   */
  admitPromptContent(content: readonly unknown[]): Promise<readonly unknown[]>
}

/**
 * The slice of this Host's goal service a forwarded operation calls.
 *
 * Declared structurally rather than imported for the same reason
 * {@link ForwardedFileUploads} is: `@deepseek-ai/dsh-goal` is a peer this profile
 * may not compose at all, and a value import would fail to load on a host that
 * simply has no goals. Every method takes the live `Agent` first, which is the
 * signature the service's own `assertLive` defends.
 */
export interface ForwardedGoalService {
  create(agent: unknown, request: { readonly objective: string; readonly maxGoalRounds?: number }): RemoteGoalView
  edit(
    agent: unknown,
    ref: RemoteGoalRef,
    request: { readonly objective?: string; readonly maxGoalRounds?: number },
  ): RemoteGoalView
  pause(agent: unknown, ref: RemoteGoalRef): RemoteGoalView
  resume(agent: unknown, ref: RemoteGoalRef): RemoteGoalView
  complete(agent: unknown, ref: RemoteGoalRef): RemoteGoalView
  clear(agent: unknown, ref: RemoteGoalRef): RemoteGoalRef
  block(agent: unknown, ref: RemoteGoalRef, reason: RemoteGoalBlockReason): RemoteGoalView
  /**
   * The goal this service currently holds for `agent`, or `undefined`.
   *
   * The same call a client's activation read already makes on this host, and the
   * only authority a mirror can reconcile a frozen local fold against. Declared
   * optional so this route still type-checks against a goal service that predates
   * it; `goalOperation` answers `internal` rather than guessing when it is
   * missing.
   */
  get?(agent: unknown): RemoteGoalView | undefined
}

/** The slice of this Host's Team service a forwarded selection calls. */
export interface ForwardedTeamService {
  setEnabled(agent: unknown, enabled: boolean, signal?: AbortSignal): Promise<void>
}

/**
 * The slice of this Host's plan-mode service a pending read consults.
 *
 * `get` is the whole of it. The service has no Typert wire face — it is reached
 * by in-process callers only — so there is no Remote namespace to forward, and the
 * pending-input route is the one place its state crosses the tunnel. `pending` is
 * present exactly while a selection waits for the next accepted pre-step, which is
 * the case a mirror cannot reconstruct from the log.
 */
export interface ForwardedPlanModeService {
  get(agent: unknown): { readonly active: boolean; readonly pending?: boolean }
}

/**
 * The slice of this Host's working-directory service a forwarded change calls.
 *
 * `set` is the only entry point that matters here: the service resolves the
 * path against the Session's current directory, validates it, and appends
 * `workspace-root/change`, which the mirror replays.
 */
export interface ForwardedWorkingDirectoryService {
  set(agent: unknown, path: string, signal?: AbortSignal): Promise<string>
}

/**
 * The slice of this Host's `job` Remote owner the roster streams forward.
 *
 * `list` and `follow` are the owner's own stream methods: they already produce
 * whole-set roster frames and coalesced output batches, so forwarding them keeps
 * this route byte-identical to what the remote Web UI consumes.
 */
export interface ForwardedJobController {
  list(request: { readonly sessionId: string }, signal: AbortSignal): AsyncIterable<unknown>
  follow(
    request: { readonly sessionId: string; readonly jobId: string; readonly from?: number },
    signal: AbortSignal,
  ): AsyncIterable<unknown>
  /**
   * Stop one job in this registry.
   *
   * Optional because a composition may compose a roster without a killable child,
   * and the agent advertises `session.job-kill` only when this is present.
   */
  kill?(request: { readonly sessionId: string; readonly jobId: string }): Promise<unknown>
}

/**
 * The slice of this Host's `subagents` service a forwarded continuation calls.
 *
 * Declared structurally for the same reason as the rest: a profile that composes
 * no subagent runtime must still load this agent for sessions and terminals, so
 * a value import of `dsh-subagent` would crash it. `prompt` and `interruptByUser`
 * are the two control verbs DSH exposes through its Remote face — the start
 * verbs stay in-process — and each is optional because a release may expose one
 * without the other; the capability advertisement names exactly the methods
 * present.
 */
export interface ForwardedSubagentControl {
  prompt?(request: {
    readonly requestId: string
    readonly childSessionId: string
    readonly delivery: 'queue' | 'steer'
    readonly content: readonly unknown[]
    readonly clientTimeZone?: string
  }, signal?: AbortSignal): Promise<{ readonly messageId: string }>
  interruptByUser?(childSessionId: string): { readonly accepted: true } | Promise<{ readonly accepted: true }>
  /**
   * Record a user-authority model choice on this durable child. Returns the
   * normalized selection after DSH's persistence barrier; a cold child is
   * restored for maintenance and released by DSH itself.
   */
  selectModelByUser?(request: {
    readonly childSessionId: string
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }, signal?: AbortSignal): Promise<SelectedModelResult>
}

/**
 * The slice of this Host's `messageFeedback` service a forwarded write calls.
 *
 * Both writes are strict-result operations: a business rejection is a value in
 * the reply, not a thrown error, and that value travels back verbatim. The
 * service may be absent on a profile that composes no feedback; `ctx.get`
 * answers `undefined` and the capability advertisement omits it.
 */
export interface ForwardedMessageFeedback {
  put(request: {
    readonly sessionId: string
    readonly messageId: string
    readonly rating: 'positive' | 'negative'
    readonly note?: string
    readonly category?: string
    readonly ifVersion: string | null
  }): Promise<unknown>
  delete(request: {
    readonly sessionId: string
    readonly messageId: string
    readonly ifVersion: string
  }): Promise<unknown>
}

/** The slice of this Host's `sessionFeedback` service a forwarded write calls. */
export interface ForwardedSessionFeedback {
  record(request: {
    readonly sessionId: string
    readonly text?: string
    readonly category?: string
  }): Promise<unknown>
}

/**
 * The slice of the Host's optional `timeline` storage a forwarded edit calls.
 *
 * `@deepseek-ai/dsh-timeline` is an experimental package the profile may not
 * compose, so this agent never imports it (not even for types): the service is
 * reached through `ctx.get('timeline')` and only the one public method the
 * Timeline panel's `/timeline edit` RPC calls is named here. The request and
 * result are the Timeline package's own Zod shapes; the agent forwards them
 * whole and does not re-validate or rewrite either side.
 */
export interface ForwardedTimelineService {
  edit(payload: unknown): Promise<unknown>
}

/**
 * The slice of the Host's `sessionController` a forwarded projections read calls.
 *
 * `projections` is a passive read: it returns exact `sequenced` projection
 * values for a live Session, migration cache hints for an un-migrated log, or
 * `null` when the Session is absent. It must not activate the Session, so this
 * route never resumes or writes one.
 */
export interface ForwardedSessionProjections {
  projections?(
    request: { readonly sessionId: string },
    signal: AbortSignal,
  ): Promise<unknown>
}

/**
 * The slice of the Host's optional `sessionReferenceResolver` a forwarded
 * `@` session candidate read calls.
 *
 * `remoteExportCandidates` is the resolver's decorated Remote face and already
 * produces remote Session ids and canonical mentions. It is optional because a
 * profile that composes no resolver must still load this agent; the capability
 * `session.references` is advertised only when the method is callable.
 */
export interface ForwardedSessionReferenceResolver {
  remoteExportCandidates?(
    agent: unknown,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly unknown[]>
}

/**
 * Read one of those services, or `undefined` when this profile omits it.
 *
 * `ctx.get` rather than the property accessor for every case: a profile that omits
 * `file-upload`, `goals` or `job` must still run this agent for sessions and
 * terminals, so the capability cannot be a static `inject` entry, and Cordis
 * throws "cannot get property without inject" for a service the fiber never
 * declared instead of answering `undefined`.
 *
 * @param ctx - the host context the agent runs in.
 * @param name - the service's context property name.
 * @returns the service, or undefined when this composition has none.
 */
export function contextService<T>(ctx: Context, name: string): T | undefined {
  return ctx.get(name) as T | undefined
}
