/**
 * Runtime validation for values crossing the HTTP boundary.
 *
 * TypeScript types disappear at runtime, and the local plugin parses JSON
 * produced by a process that may be a different version. These guards are
 * intentionally narrow: they validate exactly the fields the UI consumes and
 * reject malformed envelopes loudly instead of rendering half a host list.
 *
 * This is the home for a guard whose shape is defined elsewhere in the package:
 * one file to search before adding another, and the package index re-exports
 * from here either way. `workspace-changes.ts` is the exception — its four guards
 * delegate to two local helpers and moving one would drag the family with it.
 *
 * A guard here may be deliberately *looser* than its type. Where it is, the guard
 * says why: a closed union that grows with every DSH release must not make an
 * older client reject a newer host's answer.
 *
 * @module @dsh-waypoint/protocol/validation
 */

import { SHAPES } from './schema-fields.ts'
import type { Field, Shape } from './schema-fields.ts'
import type {
  AcceptedPreset,
  AcceptedResult,
  ApiFailure,
  ApiSuccess,
  AttachmentReadResult,
  CreateSessionResult,
  DeleteWorkspaceResult,
  ForkSessionResult,
  HostInfo,
  ListSessionsResult,
  RemoteSessionEventPage,
  ListWorkspacesResult,
  ModelCatalogResult,
  RemoteApprovalFrame,
  RemoteApprovalRequest,
  RemoteAssistantFrame,
  RemoteQuestionFrame,
  RemoteQuestionRequest,
  RemoteSessionEvent,
  RemoteWorkspace,
  RemoteEnvironment,
  RemoteEnvironmentCheckResult,
  RemoteEnvironmentValue,
  RemoteWorkspaceEnvironment,
  RenameSessionResult,
  RenameWorkspaceResult,
  RemoteSessionProjectionsValue,
  RemoteSessionReferenceCandidatesResult,
  RemoteGoalActivationFrame,
  RemoteTimelineEditResult,
  SessionSnapshot,
  SessionStreamFrame,
  StartSubagentResult,
  SubagentInterruptReceipt,
  SelectedModel,
  SelectedModelResult,
  SubagentObservation,
  SubagentPromptReceipt,
  SubagentStopReason,
  RemoteMessageFeedbackDeleteResult,
  RemoteMessageFeedbackFailure,
  RemoteMessageFeedbackItem,
  RemoteMessageFeedbackPutResult,
  RemoteSessionFeedbackResult,
  WebUrlResult,
  WorkspaceSessionsResult,
} from './types.ts'
import type {
  RemoteCommandAttachment,
  RemoteCommandCatalogResult,
  RemoteCommandDescriptor,
  RemoteCommandExecuteResult,
  RemoteCommandInput,
  RemoteSkillCatalogResult,
  RemoteSkillEntry,
} from './catalog.ts'
import type {
  RemoteDirectoryListing,
  RemoteFileBytes,
  RemoteFileEntry,
  RemoteFileListing,
  RemoteFileStat,
  RemoteFileText,
  RemoteFileWatchFrame,
  RemoteFileSearchResult,
} from './files.ts'
import type { RemoteFileReferenceResult } from './file-references.ts'
import type { RemoteGitResult } from './git.ts'
import type { AgentDiscoveryState } from './discovery.ts'
import { DISCOVERY_STATE_VERSION } from './discovery.ts'
import type {
  RemoteGoalResult,
  RemoteQueueMutationResult,
  RemoteSessionPending,
  RemoteTeamModeResult,
  RemoteWorkingDirectoryResult,
} from './session-state.ts'
import type { RemoteJobFollowFrame, RemoteJobListFrame } from './jobs.ts'
import type { RemoteCatalogEventFrame } from './catalog.ts'
import type {
  RemoteTerminalActivityResult,
  RemoteTerminalEnvironment,
  RemoteTerminalFrame,
  RemoteTerminalHandBackResult,
  RemoteTerminalInfo,
  RemoteTerminalInput,
  RemoteTerminalInputBatch,
  RemoteTerminalListResult,
  RemoteTerminalRetentionFrame,
  RemoteTerminalScreenPage,
  RemoteTerminalShell,
} from './terminal.ts'
import type {
  RemoteScheduleDeleteInactiveResult,
  RemoteScheduleDeliveryLimits,
  RemoteScheduleEditResult,
  RemoteScheduleEntry,
  RemoteScheduleEventFrame,
  RemoteScheduleHistoryResult,
  RemoteScheduleListResult,
  RemoteScheduleMiss,
  RemoteScheduleRunResult,
  RemoteScheduleViewResult,
} from './schedule.ts'

/** True for a non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString)
}

function isIsoString(value: unknown): value is string {
  return isString(value) && !Number.isNaN(Date.parse(value))
}

/**
 * Build a guard from a field table.
 *
 * The table is the only statement of the shape: adding a field there adds it here,
 * and a field that exists on the interface but not in the table is what
 * `schema-fields.test.ts` refuses. The looseness each table entry records — a
 * capability name the host owns, a value the host clears with `null` — travels with
 * the field instead of living in prose beside a hand-written chain.
 *
 * @param shape - field name to spec.
 * @returns a predicate over `unknown`.
 */
export function guardFromShape(shape: Shape): (value: unknown) => boolean {
  const entries = Object.entries(shape)
  return (value: unknown): boolean => {
    if (!isRecord(value)) return false
    for (const [name, spec] of entries) {
      const present = Object.hasOwn(value, name)
      if (!present) {
        if (spec.optional === true) continue
        return false
      }
      if (!fieldHolds(spec.check, value[name])) return false
    }
    return true
  }
}

/**
 * Whether one value satisfies one field kind.
 *
 * Total over the {@link Field} union: a kind with no branch is a compile error, so a
 * new kind cannot be added without deciding what it accepts.
 *
 * @param check - the kind to apply.
 * @param value - the value found at that key.
 * @returns whether it holds.
 */
function fieldHolds(check: Field, value: unknown): boolean {
  switch (check.kind) {
    case 'string':
      return isString(value)
    case 'anyString':
      // Same check as `string`; the kind exists so a reader sees that the
      // vocabulary is the host's and must not be narrowed here.
      return isString(value)
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'natural':
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    case 'boolean':
      return typeof value === 'boolean'
    case 'isoString':
      return isIsoString(value)
    case 'stringArray':
      return Array.isArray(value) && value.every(isString)
    case 'optionalStringArray':
      return Array.isArray(value) && value.every(isString)
    case 'hostVocabArray':
      return Array.isArray(value) && value.every(isString)
    case 'nullableString':
      return value === null || isString(value)
    case 'nullableNumber':
      return value === null || (typeof value === 'number' && Number.isFinite(value))
    case 'literal':
      return value === check.value
    case 'oneOf':
      return isString(value) && check.values.includes(value)
    case 'literalTrue':
      return value === true
    case 'objectArray': {
      if (!Array.isArray(value)) return false
      const element = guardFromShape(check.element)
      return value.every(entry => element(entry))
    }
    case 'shape':
      return guardFromShape(check.shape)(value)
  }
}

/** Guard for `session.host.info`, generated from {@link SHAPES.HostInfo}. */
const isHostInfo = guardFromShape(SHAPES.HostInfo) as (value: unknown) => value is HostInfo

function isApprovalRequest(value: unknown): value is RemoteApprovalRequest {
  if (!isRecord(value)) return false
  return isString(value.id)
    && isString(value.sessionId)
    && isString(value.toolName)
    && (value.callId === undefined || isString(value.callId))
    && (value.reason === undefined || isString(value.reason))
    && (value.displayReason === undefined
      || (isRecord(value.displayReason) && Object.values(value.displayReason).every(isString)))
}

export function isRemoteApprovalFrame(value: unknown): value is RemoteApprovalFrame {
  if (!isRecord(value)) return false
  if (value.type === 'ready') return true
  if (value.type === 'snapshot') {
    return Array.isArray(value.pending) && value.pending.every(entry => isString(entry))
  }
  return value.type === 'request' && isApprovalRequest(value.request)
}

function isQuestionOption(value: unknown): boolean {
  return isRecord(value) && isString(value.label)
    && (value.description === undefined || isString(value.description))
}

/**
 * Guard for one question.
 *
 * `intent` is checked only for being a record: a Host may add presentation tags
 * this client has never heard of, and DSH's rule is that an unknown tag renders
 * as the generic option list. Rejecting an unknown one would break the bridge
 * against a newer remote for no benefit.
 */
function isQuestionItem(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (!isString(value.id) || !isString(value.question)) return false
  if (value.detail !== undefined && !isString(value.detail)) return false
  if (value.header !== undefined && !isString(value.header)) return false
  if (value.multiSelect !== undefined && typeof value.multiSelect !== 'boolean') return false
  if (value.options !== undefined && (!Array.isArray(value.options) || !value.options.every(isQuestionOption))) return false
  if (value.intent !== undefined && !isRecord(value.intent)) return false
  return true
}

function isQuestionRequest(value: unknown): value is RemoteQuestionRequest {
  if (!isRecord(value)) return false
  return isString(value.id)
    && isString(value.sessionId)
    && (value.callId === undefined || isString(value.callId))
    && Array.isArray(value.questions)
    && value.questions.length > 0
    && value.questions.every(isQuestionItem)
}

/** Guard for one question stream frame. */
export function isRemoteQuestionFrame(value: unknown): value is RemoteQuestionFrame {
  if (!isRecord(value)) return false
  if (value.type === 'ready') return true
  if (value.type === 'expired') return isString(value.id) && isString(value.reason)
  // `pending` is required on the frame itself: an absent list would be ambiguous
  // between "nothing is outstanding" and "this sender cannot tell you", and those
  // two mean opposite things to the receiver.
  if (value.type === 'snapshot') return Array.isArray(value.pending) && value.pending.every(isString)
  return value.type === 'request' && isQuestionRequest(value.request)
}

export const isRemoteWorkspace = guardFromShape(SHAPES.RemoteWorkspace) as (
  value: unknown,
) => value is RemoteWorkspace

/** Guard for `GET /workspaces/:id/environment`. */
export const isRemoteEnvironment = guardFromShape(SHAPES.RemoteEnvironment) as (
  value: unknown,
) => value is RemoteEnvironment

/** Guard for the workspace title and default environment read. */
export const isRemoteWorkspaceEnvironment = guardFromShape(SHAPES.RemoteWorkspaceEnvironment) as (
  value: unknown,
) => value is RemoteWorkspaceEnvironment

/** Guard for `POST /workspace-resources/check`. */
export const isRemoteEnvironmentCheckResult = guardFromShape(SHAPES.RemoteEnvironmentCheckResult) as (
  value: unknown,
) => value is RemoteEnvironmentCheckResult

/** Guard for the stored environment the Host answers after an environment write. */
export const isRemoteEnvironmentValue = guardFromShape(SHAPES.RemoteEnvironmentValue) as (
  value: unknown,
) => value is RemoteEnvironmentValue


function isRemoteEvent(value: unknown): value is RemoteSessionEvent {
  return isRecord(value)
    && typeof value.seq === 'number'
    && isString(value.type)
    && typeof value.time === 'number'
    && 'data' in value
}

/** Structural check for a protocol success envelope. */
export function isApiSuccess<T>(value: unknown, guard?: (data: unknown) => data is T): value is ApiSuccess<T> {
  if (!isRecord(value) || value.ok !== true) return false
  if (typeof value.protocolVersion !== 'number' || !isIsoString(value.serverTime)) return false
  return guard === undefined || guard(value.data)
}

/** Structural check for a protocol failure envelope. */
export function isApiFailure(value: unknown): value is ApiFailure {
  if (!isRecord(value) || value.ok !== false) return false
  const error = value.error
  return typeof value.protocolVersion === 'number'
    && isIsoString(value.serverTime)
    && isRecord(error)
    && isString(error.code)
    && isString(error.message)
    && typeof error.retryable === 'boolean'
}

/** Guard used by the client for `health` / `host`. */
export function isHostInfoValue(value: unknown): value is HostInfo {
  return isHostInfo(value)
}

/** Guard for `workspace.list`. */
export const isListWorkspacesResult = guardFromShape(SHAPES.ListWorkspacesResult) as (
  value: unknown,
) => value is ListWorkspacesResult

/** Guard for `session.list`. */
export const isListSessionsResult = guardFromShape(SHAPES.ListSessionsResult) as (
  value: unknown,
) => value is ListSessionsResult

/** Guard for the on-demand listing of every Session in one workspace. */
export const isWorkspaceSessionsResult = guardFromShape(SHAPES.WorkspaceSessionsResult) as (
  value: unknown,
) => value is WorkspaceSessionsResult

/** Guard for `session.snapshot`. */
/**
 * Whether a value is one page of a Session's durable log.
 *
 * Hand-written rather than table-driven: `events` is an array of the same wire
 * event shape `isSessionSnapshot` already validates, and a table entry cannot
 * express "every element holds".
 *
 * @param value - candidate from the wire.
 * @returns whether it is a `RemoteSessionEventPage`.
 */
export function isRemoteSessionEventPage(value: unknown): value is RemoteSessionEventPage {
  if (!isRecord(value)) return false
  return Array.isArray(value.events)
    && typeof value.nextSeq === 'number'
    && typeof value.more === 'boolean'
}

export function isSessionSnapshot(value: unknown): value is SessionSnapshot {
  if (!isRecord(value)) return false
  return isString(value.hostId)
    && isString(value.sessionId)
    && typeof value.cursor === 'number'
    && typeof value.live === 'boolean'
    && (value.workspaceId === null || isString(value.workspaceId))
    && (value.cwd === null || isString(value.cwd))
    && Array.isArray(value.events)
    && value.events.every(isRemoteEvent)
    && typeof value.truncated === 'boolean'
    && (value.pending === undefined || isRemoteSessionPending(value.pending))
}

/** Guard for `session.create`. */
export const isCreateSessionResult = guardFromShape(SHAPES.CreateSessionResult) as (
  value: unknown,
) => value is CreateSessionResult

/** Guard for `session.prompt` / `session.cancel`. */
export const isAcceptedPreset = guardFromShape(SHAPES.AcceptedPreset) as (
  value: unknown
) => value is AcceptedPreset

export const isAcceptedResult = guardFromShape(SHAPES.AcceptedResult) as (
  value: unknown,
) => value is AcceptedResult

/**
 * Guard for `session.rename`.
 *
 * The title is required and non-empty: an empty one is the shape a caller would
 * render as a nameless Session, and the remote cannot have accepted it anyway.
 */
export function isRenameSessionResult(value: unknown): value is RenameSessionResult {
  return isRecord(value) && isString(value.title) && value.title !== ''
}

/**
 * Guard for `session.fork`.
 *
 * The child id is the whole answer, and an empty one would address nothing: the
 * mirror would have no remote Session to bind and the caller no local id to
 * open. Everything else about the child is read from the host's catalog
 * afterwards, so nothing else is checked here.
 */
export function isForkSessionResult(value: unknown): value is ForkSessionResult {
  return isRecord(value) && isString(value.sessionId) && value.sessionId !== ''
}

/**
 * Guard for `subagent.start`.
 *
 * The child id is a remote Session id, so it is required and non-empty for the
 * same reason a fork's is: it is the address the local side mirrors and the
 * client opens. The name is display text and stays optional in the guard.
 */
export function isStartSubagentResult(value: unknown): value is StartSubagentResult {
  return isRecord(value) && isString(value.childId) && value.childId !== ''
}

/**
 * Guard for one activation observation.
 *
 * The settled arm validates the two fields a caller branches on — that the output
 * is a list and the stop reason is one this release knows — and passes the rest
 * through. A stop reason outside this release's union is treated as a malformed
 * answer rather than guessed at: `completed` and `error` are not interchangeable,
 * and a caller that mistook one for the other would report a failure as a success.
 */
export function isSubagentObservation(value: unknown): value is SubagentObservation {
  if (!isRecord(value)) return false
  if (value.state === 'running') return true
  if (value.state === 'failed') return isString(value.message)
  if (value.state !== 'settled') return false
  const result = value.result
  if (!isRecord(result) || !Array.isArray(result.output)) return false
  return SUBAGENT_STOP_REASONS.has(result.stopReason as SubagentStopReason)
}

/** Stop reasons this release can report, as a runtime set. */
const SUBAGENT_STOP_REASONS: ReadonlySet<SubagentStopReason> = new Set([
  'completed',
  'aborted',
  'error',
  'max-tokens',
  'refusal',
])

/**
 * Guard for `subagent.prompt`.
 *
 * The receipt is the accepted message's inbox identity; an empty one would
 * address nothing, so it is required and non-empty for the same reason a fork's
 * child id is.
 */
export function isSubagentPromptReceipt(value: unknown): value is SubagentPromptReceipt {
  return isRecord(value) && isString(value.messageId) && value.messageId !== ''
}

/**
 * Guard for `subagent.interrupt`.
 *
 * The only success arm DSH defines is `{ accepted: true }`; a false or missing
 * flag would report an interrupt that was never admitted.
 */
export function isSubagentInterruptReceipt(value: unknown): value is SubagentInterruptReceipt {
  return isRecord(value) && value.accepted === true
}

/** Guard for the normalized child model choice DSH reports after a durable pick. */
function isSelectedModel(value: unknown): value is SelectedModel {
  return isRecord(value)
    && isString(value.provider) && value.provider !== ''
    && isString(value.model) && value.model !== ''
    && (value.reasoningEffort === undefined
      || (isString(value.reasoningEffort) && value.reasoningEffort !== ''))
}

/** Guard for `subagent.model-selection`; the normalized choice is authoritative. */
export function isSelectedModelResult(value: unknown): value is SelectedModelResult {
  return isRecord(value) && isSelectedModel(value.selected)
}

/** One per-message feedback item, with the fields a caller branches on. */
function isMessageFeedbackItem(value: unknown): value is RemoteMessageFeedbackItem {
  return isRecord(value)
    && isString(value.messageId) && value.messageId !== ''
    && (value.rating === 'positive' || value.rating === 'negative')
    && isString(value.version) && value.version !== ''
    && typeof value.createdAt === 'number'
    && typeof value.updatedAt === 'number'
}

/**
 * Whether a value is a DSH message-feedback business failure.
 *
 * Unknown fields and an unknown future code are accepted: the host owns this
 * vocabulary, and rejecting a code this client has not seen would turn a
 * business failure into a protocol error. The fields of the codes this release
 * knows are checked so a malformed payload cannot masquerade as a refusal.
 */
function isMessageFeedbackFailure(value: unknown): value is RemoteMessageFeedbackFailure {
  if (!isRecord(value) || !isString(value.code) || value.code === '') return false
  if (value.code === 'session-not-found') return isString(value.sessionId)
  if (value.code === 'target-not-found') return isString(value.sessionId) && isString(value.messageId)
  if (value.code === 'version-conflict') {
    return value.current === null || isMessageFeedbackItem(value.current)
  }
  if (value.code === 'note-blank') return true
  if (value.code === 'note-too-large') {
    return typeof value.maxBytes === 'number' && typeof value.actualBytes === 'number'
  }
  return true
}

/**
 * Guard for `messageFeedback.put`.
 *
 * A success carries the complete current item; a failure is DSH's stable
 * business union, including `version-conflict` with the authoritative item.
 */
export function isRemoteMessageFeedbackPutResult(value: unknown): value is RemoteMessageFeedbackPutResult {
  if (!isRecord(value)) return false
  if (value.ok === true) return isMessageFeedbackItem(value.value)
  if (value.ok === false) return isMessageFeedbackFailure(value.error)
  return false
}

/** Guard for `messageFeedback.delete`: `absent: true` or a business failure. */
export function isRemoteMessageFeedbackDeleteResult(value: unknown): value is RemoteMessageFeedbackDeleteResult {
  if (!isRecord(value)) return false
  if (value.ok === true) {
    return isRecord(value.value) && value.value.absent === true
  }
  if (value.ok === false) return isMessageFeedbackFailure(value.error)
  return false
}

/**
 * Guard for `sessionFeedback.record`.
 *
 * A success records `recorded: true`; a failure carries `code` and, for the one
 * code this release knows, the Session id. A future code stays a failure rather
 * than becoming a protocol error, for the same reason the message-feedback
 * guard accepts one.
 */
export function isRemoteSessionFeedbackResult(value: unknown): value is RemoteSessionFeedbackResult {
  if (!isRecord(value)) return false
  if (value.ok === true) {
    return isRecord(value.value) && value.value.recorded === true
  }
  if (value.ok === false) {
    if (!isRecord(value.error) || !isString(value.error.code) || value.error.code === '') return false
    if (value.error.code === 'session-not-found') return isString(value.error.sessionId)
    return true
  }
  return false
}

/**
 * Guard for `workspace.rename`.
 *
 * Same reasoning as {@link isRenameSessionResult}: an empty title is the shape a
 * caller would render as a nameless workspace, and the host's own registry
 * cannot have accepted it.
 */
export function isRenameWorkspaceResult(value: unknown): value is RenameWorkspaceResult {
  return isRecord(value)
    && isString(value.workspaceId)
    && isString(value.title)
    && value.title !== ''
}

/** Guard for `workspace.delete`. */
export const isDeleteWorkspaceResult = guardFromShape(SHAPES.DeleteWorkspaceResult) as (
  value: unknown,
) => value is DeleteWorkspaceResult

/** Guard for `web.url`. */
export function isWebUrlResult(value: unknown): value is WebUrlResult {
  if (!isRecord(value) || !isString(value.path) || !value.path.startsWith('/')
    || value.path.startsWith('//')) return false
  let url: URL
  try {
    url = new URL(value.path, 'http://web-url.invalid')
  } catch {
    return false
  }
  return url.origin === 'http://web-url.invalid' && url.pathname === '/' && url.hash === ''
    && url.searchParams.getAll('token').length === 1
    && url.searchParams.get('token') !== ''
}

/**
 * Guard for one durable attachment read.
 *
 * `bytes` is compared against the encoded payload rather than trusted on its
 * own: the local side publishes these bytes under a digest taken from them, so a
 * truncated transfer that still parses would be published as a corrupt object.
 * Catching it here keeps the failure on the wire, where the cause is visible.
 *
 * The comparison is two-sided. It used to be `Math.ceil(bytes/3)*4 >=
 * data.length`, which rejects an over-long payload and accepts *any* shorter
 * one — `bytes: 1000` with a 4-character `data` passed — so the guard advertised
 * a consistency check it did not perform. The true relation is a range, not a
 * bound: base64 of `n` bytes is `4 * ceil(n/3)` characters, and padding makes
 * the exact length `max(4, 4 * ceil(n/3))` minus one for each byte of padding.
 * The interval below is that range, which rejects truncation without rejecting
 * the padded spellings a host may legally send.
 */
export function isAttachmentReadResult(value: unknown): value is AttachmentReadResult {
  if (!isRecord(value) || !isString(value.data) || typeof value.bytes !== 'number') return false
  if (value.mediaType !== undefined && !isString(value.mediaType)) return false
  if (value.name !== undefined && !isString(value.name)) return false
  if (!Number.isSafeInteger(value.bytes) || value.bytes < 0) return false
  const encoded = Math.ceil(value.bytes / 3) * 4
  // Unpadded base64 drops the `=` characters: at most two for any input.
  return value.data.length <= encoded && value.data.length >= encoded - 2
}

/**
 * Guard for one remote model catalog.
 *
 * Only the fields a mirror Session needs are checked: the provider groups it
 * can pick from and the fallback. A malformed catalog is rejected wholesale so
 * a version skew cannot silently produce an empty picker.
 */
export function isModelCatalogResult(value: unknown): value is ModelCatalogResult {
  if (!isRecord(value)) return false
  if (!Array.isArray(value.groups) || !Array.isArray(value.failures)) return false
  if (!Array.isArray(value.routableProviders)) return false
  const fallback = value.default
  if (!isRecord(fallback) || !isString(fallback.provider) || !isString(fallback.model)) return false
  // The settings card indexes every failure directly — `failure.id` as the key,
  // then `failure.name` and `failure.message` as text — so an entry that is not
  // an object with those three strings throws in the renderer, or prints
  // `undefined` where a provider name belongs. That is a malformed envelope and
  // belongs here, where the caller can still fall back to the remote default.
  if (!value.failures.every(failure => isRecord(failure)
    && isString(failure.id) && isString(failure.name) && isString(failure.message))) return false
  return value.groups.every((group) => {
    if (!isRecord(group) || !isString(group.id) || !Array.isArray(group.models)) return false
    return group.models.every(model => isRecord(model) && isString(model.id))
  })
}

/** Guard for one SSE stream frame. */
export function isSessionStreamFrame(value: unknown): value is SessionStreamFrame {
  if (!isRecord(value)) return false
  if (value.type === 'ready') {
    return isString(value.hostId) && isString(value.sessionId) && typeof value.cursor === 'number'
      && typeof value.live === 'boolean'
  }
  if (value.type === 'event') {
    return typeof value.cursor === 'number' && isRemoteEvent(value.event)
  }
  if (value.type === 'heartbeat') {
    return typeof value.cursor === 'number' && typeof value.time === 'number'
  }
  if (value.type === 'end') {
    // `reason` is a four-literal union on the type; any string is accepted here so
    // a newer host's end reason reaches the UI as text instead of failing the
    // stream it is trying to close.
    //
    // `cursor` accepts `null` for the one caller that cannot state a position —
    // the outer handler closing a stream that threw after its headers went out.
    // Reading `null` as `0` is what makes a client replay a log it already has.
    const cursor = value.cursor
    return (typeof cursor === 'number' || cursor === null) && isString(value.reason)
  }
  return false
}


/** Guard for one remote file stat. */
export function isRemoteFileStat(value: unknown): value is RemoteFileStat {
  return isRecord(value)
    && isString(value.absolutePath)
    && isString(value.version)
    && (value.bytes === undefined || typeof value.bytes === 'number')
    && (value.type === 'file' || value.type === 'directory' || value.type === 'other')
}

/** Guard for one remote text page. */
export function isRemoteFileText(value: unknown): value is RemoteFileText {
  if (!isRemoteFileStat(value)) return false
  // The entry fields are already proved; the page fields are read through a
  // record view because a guard cannot widen an interface it does not name. This
  // is not a bypass of validation.
  const record = value as unknown as Record<string, unknown>
  return typeof record.offset === 'number'
    && typeof record.lines === 'number'
    && isString(record.text)
    && typeof record.eof === 'boolean'
}

/** Guard for one remote byte page. */
export function isRemoteFileBytes(value: unknown): value is RemoteFileBytes {
  if (!isRemoteFileStat(value)) return false
  // Same two-step read as {@link isRemoteFileText}: the stat fields are proved,
  // the page fields need the record view.
  const record = value as unknown as Record<string, unknown>
  return typeof record.offset === 'number'
    && isString(record.data)
    && typeof record.eof === 'boolean'
}

function isRemoteFileEntry(value: unknown): value is RemoteFileEntry {
  return isRecord(value)
    && isString(value.name)
    && (value.type === 'file' || value.type === 'directory' || value.type === 'other')
    && (value.size === undefined || typeof value.size === 'number')
}

/** Guard for one remote directory listing. */
export function isRemoteFileListing(value: unknown): value is RemoteFileListing {
  return isRecord(value)
    && isString(value.path)
    && Array.isArray(value.entries)
    && value.entries.every(isRemoteFileEntry)
    && typeof value.truncated === 'boolean'
}

/** Guard for the workspace-creation directory picker. */
export function isRemoteDirectoryListing(value: unknown): value is RemoteDirectoryListing {
  return isRecord(value)
    && isString(value.path)
    && isString(value.parent)
    && Array.isArray(value.entries)
    && value.entries.every(entry => isRecord(entry) && isString(entry.name) && isString(entry.path))
    && typeof value.truncated === 'boolean'
}

/** Guard for one file watch frame. */
export function isRemoteFileWatchFrame(value: unknown): value is RemoteFileWatchFrame {
  if (!isRecord(value)) return false
  if (value.kind === 'ready') return true
  if (value.kind !== 'change' || !isRecord(value.change)) return false
  if (value.change.absent === true) return isString(value.change.absolutePath)
  return isString(value.change.absolutePath) && isString(value.change.version)
}

/** Guard for one search hit. */
function isRemoteFileSearchMatch(value: unknown): boolean {
  return isRecord(value)
    && isString(value.path)
    && (value.type === 'file' || value.type === 'directory' || value.type === 'other')
}

/**
 * Guard for one workspace search result.
 *
 * Both flags are required: a response that omits `incomplete` would let a caller
 * present a cut-short walk as a complete "no results".
 */
export function isRemoteFileSearchResult(value: unknown): value is RemoteFileSearchResult {
  return isRecord(value)
    && Array.isArray(value.matches)
    && value.matches.every(isRemoteFileSearchMatch)
    && typeof value.truncated === 'boolean'
    && typeof value.incomplete === 'boolean'
}

/**
 * Guard for one remote reference menu answer.
 *
 * `kind` is checked against the two values the client renders differently: an
 * unknown one would be a directory the menu cannot descend into, or a file it
 * cannot insert. `path` may be any non-empty spelling — this side never parses
 * it, because the remote's spelling is exactly what the prompt has to carry.
 */
export function isRemoteFileReferenceResult(value: unknown): value is RemoteFileReferenceResult {
  return isRecord(value)
    && Array.isArray(value.candidates)
    && value.candidates.every(candidate => isRecord(candidate)
      && isString(candidate.path)
      && candidate.path !== ''
      && (candidate.kind === 'file' || candidate.kind === 'directory'))
}

function isRemoteTerminalShell(value: unknown): boolean {
  return isRecord(value)
    && isString(value.path)
    && isString(value.name)
    && Array.isArray(value.args)
    && value.args.every(isString)
}

/** Guard for a discovered shell list. */
export function isRemoteTerminalShells(value: unknown): value is readonly RemoteTerminalShell[] {
  return Array.isArray(value) && value.every(isRemoteTerminalShell)
}

/** Guard for one watched terminal roster frame. */
export function isRemoteTerminalRoster(value: unknown): value is readonly RemoteTerminalInfo[] {
  return Array.isArray(value) && value.every(isRemoteTerminalInfo)
}

/** Guard for the optional carrier window on a terminal snapshot. */
function isRemoteTerminalInputWindow(value: unknown): boolean {
  return isRecord(value)
    && Number.isSafeInteger(value.maxBytes)
    && (value.maxBytes as number) > 0
    && Number.isSafeInteger(value.frameOverheadBytes)
    && (value.frameOverheadBytes as number) >= 0
}

const TERMINAL_PARTIES = new Set(['user', 'agent'])
const TERMINAL_SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const TERMINAL_ACK_REFUSALS = new Set(['read-only', 'not-running'])

/** Guard for one remote terminal state. */
export function isRemoteTerminalInfo(value: unknown): value is RemoteTerminalInfo {
  return isRecord(value)
    && isString(value.id)
    && isString(value.title)
    && isRemoteTerminalShell(value.shell)
    && isString(value.cwd)
    && typeof value.cols === 'number'
    && typeof value.rows === 'number'
    && (value.state === 'running' || value.state === 'exited' || value.state === 'failed')
    && (value.exitCode === null || typeof value.exitCode === 'number')
    && (value.error === undefined || isString(value.error))
    && isString(value.origin) && TERMINAL_PARTIES.has(value.origin)
    && isString(value.control) && TERMINAL_PARTIES.has(value.control)
    && (value.agentReleased === undefined || typeof value.agentReleased === 'boolean')
    && (value.sandboxMode === undefined || (isString(value.sandboxMode) && TERMINAL_SANDBOX_MODES.has(value.sandboxMode)))
}

/** Guard for one terminal attachment frame. */
export function isRemoteTerminalFrame(value: unknown): value is RemoteTerminalFrame {
  if (!isRecord(value)) return false
  if (value.type === 'output') return Number.isSafeInteger(value.sequence) && isString(value.data)
  if (value.type === 'snapshot') {
    return Number.isSafeInteger(value.sequence)
      && isString(value.screen)
      && isRemoteTerminalInfo(value.info)
      && typeof value.writable === 'boolean'
      && (value.inputWindow === undefined || isRemoteTerminalInputWindow(value.inputWindow))
  }
  if (value.type === 'state') {
    return isRemoteTerminalInfo(value.info) && typeof value.writable === 'boolean'
  }
  if (value.type === 'ack') {
    return Number.isSafeInteger(value.sequence)
      && (value.sequence as number) >= 1
      && (value.refusal === undefined || (isString(value.refusal) && TERMINAL_ACK_REFUSALS.has(value.refusal)))
  }
  return false
}

/** Guard for a terminal list result. */
export function isRemoteTerminalListResult(value: unknown): value is RemoteTerminalListResult {
  return isRecord(value)
    && Array.isArray(value.terminals)
    && value.terminals.every(isRemoteTerminalInfo)
}

/** Guard for one command sent on an attachment's ordered uplink. */
export function isRemoteTerminalInput(value: unknown): value is RemoteTerminalInput {
  if (!isRecord(value) || !Number.isSafeInteger(value.sequence) || (value.sequence as number) < 1) return false
  if (value.type === 'write') {
    return isString(value.data) && (value.typed === undefined || typeof value.typed === 'boolean')
  }
  if (value.type === 'resize') {
    return Number.isSafeInteger(value.cols) && Number.isSafeInteger(value.rows)
  }
  return false
}

/** Guard for one batch forwarded by the local input pump. */
export function isRemoteTerminalInputBatch(value: unknown): value is RemoteTerminalInputBatch {
  return isRecord(value)
    && Array.isArray(value.commands)
    && value.commands.length > 0
    && value.commands.length <= 64
    && value.commands.every(isRemoteTerminalInput)
}

/** Guard for one Session's native terminal environment. */
export function isRemoteTerminalEnvironment(value: unknown): value is RemoteTerminalEnvironment {
  return isRecord(value)
    && isString(value.cwd)
    && Number.isSafeInteger(value.maxInputBytes) && (value.maxInputBytes as number) > 0
    && Number.isSafeInteger(value.maxBufferedBytes) && (value.maxBufferedBytes as number) > 0
    && Number.isSafeInteger(value.maxCols) && (value.maxCols as number) > 1
    && Number.isSafeInteger(value.maxRows) && (value.maxRows as number) > 0
    && Number.isSafeInteger(value.scrollback) && (value.scrollback as number) >= 0
}

/** Guard for one retention acknowledgement. */
export function isRemoteTerminalRetentionFrame(value: unknown): value is RemoteTerminalRetentionFrame {
  return isRecord(value) && value.type === 'retained'
}

/** Guard for one rendered terminal-screen page. */
export function isRemoteTerminalScreenPage(value: unknown): value is RemoteTerminalScreenPage {
  return isRecord(value)
    && isString(value.text)
    && Number.isSafeInteger(value.totalLines)
    && Number.isSafeInteger(value.lineBegin)
    && Number.isSafeInteger(value.lineEnd)
    && typeof value.truncated === 'boolean'
}

/** Guard for one native activity observation. */
export function isRemoteTerminalActivityResult(value: unknown): value is RemoteTerminalActivityResult {
  return isRecord(value)
    && (value.activity === 'idle' || value.activity === 'busy' || value.activity === 'unknown')
}

/** Guard for one hand-back outcome. */
export function isRemoteTerminalHandBackResult(value: unknown): value is RemoteTerminalHandBackResult {
  return isRecord(value)
    && (value.outcome === 'returned' || value.outcome === 'needs-confirmation' || value.outcome === 'unavailable')
}

/** Guard for one command's optional input descriptor. */
function isRemoteCommandInput(value: unknown): value is RemoteCommandInput {
  return isRecord(value)
    && isString(value.hint)
    && (value.attachments === undefined || typeof value.attachments === 'boolean')
}

/** Guard for one command descriptor. */
function isRemoteCommandDescriptor(value: unknown): value is RemoteCommandDescriptor {
  return isRecord(value)
    && isString(value.name)
    && isString(value.description)
    && (value.definitionId === undefined || isString(value.definitionId))
    && (value.input === undefined || isRemoteCommandInput(value.input))
}

/**
 * Guard for `catalog.commands`.
 *
 * The array is required: an answer without one is a shape the local adapter
 * cannot distinguish from "this composition has no commands", and returning an
 * empty menu for a broken response is worse than reporting the failure.
 */
export function isRemoteCommandCatalogResult(value: unknown): value is RemoteCommandCatalogResult {
  return isRecord(value)
    && Array.isArray(value.commands)
    && value.commands.every(isRemoteCommandDescriptor)
}

/** Guard for one skill entry. */
function isRemoteSkillEntry(value: unknown): value is RemoteSkillEntry {
  return isRecord(value)
    && isString(value.name)
    && isString(value.description)
    && typeof value.modelInvocable === 'boolean'
    && (value.path === undefined || isString(value.path))
    && (value.whenToUse === undefined || isString(value.whenToUse))
}

/** Guard for `catalog.skills`. */
export function isRemoteSkillCatalogResult(value: unknown): value is RemoteSkillCatalogResult {
  return isRecord(value)
    && Array.isArray(value.skills)
    && value.skills.every(isRemoteSkillEntry)
}

/** Guard for one command attachment: an encoded image or a verbatim file. */
function isRemoteCommandAttachment(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.type === 'image') {
    return isString(value.data) && isString(value.mediaType)
      && (value.name === undefined || isString(value.name))
  }
  if (value.type === 'file') {
    return isString(value.data) && (value.name === undefined || isString(value.name))
  }
  return false
}

/** Guard for `command.execute`. */
export function isRemoteCommandExecuteResult(value: unknown): value is RemoteCommandExecuteResult {
  if (!isRecord(value)) return false
  if (value.kind === 'unknown') return true
  if (value.kind !== 'settled' || !isString(value.commandId) || !isRecord(value.result)) return false
  const result = value.result
  if (result.kind === 'error') return isString(result.text)
  if (result.kind !== 'success') return false
  return (result.text === undefined || isString(result.text))
    && (result.sourceEventSeq === undefined || typeof result.sourceEventSeq === 'number')
}

/**
 * Validate an attachment list before it leaves the client.
 *
 * Exported because the local adapter builds these values from the browser's
 * submission and should fail on its own bug rather than have a remote agent
 * reject the body: the parts are derived here, so a malformed one is never the
 * user's fault.
 */
export function isRemoteCommandAttachmentList(value: unknown): value is readonly RemoteCommandAttachment[] {
  return Array.isArray(value) && value.every(isRemoteCommandAttachment)
}

/** One goal reference (or tombstone). */
function isRemoteGoalRef(value: unknown): boolean {
  return isRecord(value) && isString(value.id) && value.id !== '' && typeof value.revision === 'number'
}

/** Guard for one goal view. */
function isRemoteGoalView(value: unknown): boolean {
  return isRecord(value)
    && isRemoteGoalRef(value)
    && isString(value.objective)
    && (value.phase === 'active' || value.phase === 'paused'
      || value.phase === 'blocked' || value.phase === 'complete')
    && (value.blockedReason === undefined || (isRecord(value.blockedReason)
      && isString(value.blockedReason.code) && isString(value.blockedReason.message)))
    && typeof value.maxGoalRounds === 'number'
    && typeof value.roundsStarted === 'number'
    && typeof value.createdAt === 'number'
    && typeof value.updatedAt === 'number'
    && (value.activation === 'armed' || value.activation === 'disarmed')
}

/**
 * Guard for one forwarded goal operation's answer.
 *
 * `view` and `cleared` are validated strictly rather than tolerated as unknown:
 * the local caller uses whichever one its operation documents, and a shape it
 * cannot read is a failure the caller must see instead of an `undefined` goal.
 *
 * `get` is the one operation whose `view` may be **absent**: a host with no
 * current goal answers `{ op: "get" }`, and that absence is the answer. Treating
 * it as malformed would turn "there is no goal" into a transport failure, and
 * the caller would keep the stale value it was trying to replace.
 */
export function isRemoteGoalResult(value: unknown): value is RemoteGoalResult {
  if (!isRecord(value)) return false
  const op = value.op
  if (op === 'clear') return value.view === undefined && isRemoteGoalRef(value.cleared)
  if (op === 'get') {
    return value.cleared === undefined
      && (value.view === undefined || isRemoteGoalView(value.view))
  }
  if (op !== 'create' && op !== 'edit' && op !== 'pause'
    && op !== 'resume' && op !== 'complete' && op !== 'block') return false
  return isRemoteGoalView(value.view) && value.cleared === undefined
}

/** Guard for one Team mode acknowledgement. */
export function isRemoteTeamModeResult(value: unknown): value is RemoteTeamModeResult {
  return isRecord(value) && typeof value.enabled === 'boolean'
}

/** Guard for one committed queue mutation. */
export function isRemoteQueueMutationResult(value: unknown): value is RemoteQueueMutationResult {
  return isRecord(value) && value.accepted === true
}

/**
 * Guard for one Session's pending input.
 *
 * The queue is checked as "two arrays of opaque messages" rather than by message
 * shape: a pending message is DSH's own `UserMessage`, which this package does not
 * own, and the caller forwards it back verbatim. What must be provable here is the
 * envelope — a host that answered something else entirely must not read as an
 * empty queue.
 *
 * `plan.pending` is optional because it appears only while a selection waits for
 * the next accepted pre-step; a plan selection committed between turns is already
 * in `active` and has nothing left pending.
 */
export function isRemoteSessionPending(value: unknown): value is RemoteSessionPending {
  if (!isRecord(value)) return false
  const queue = value.queue
  if (!isRecord(queue)) return false
  if (!Array.isArray(queue['next-turn']) || !Array.isArray(queue['next-step'])) return false
  const plan = value.plan
  if (!isRecord(plan)) return false
  if (typeof plan.active !== 'boolean') return false
  return plan.pending === undefined || typeof plan.pending === 'boolean'
}

/**
 * Guard for one committed working directory.
 *
 * The value is the directory the owning host resolved; a blank one would name
 * no directory at all, so it is refused rather than echoed.
 */
export function isRemoteWorkingDirectoryResult(value: unknown): value is RemoteWorkingDirectoryResult {
  return isRecord(value) && isString(value.cwd) && value.cwd.trim() !== ''
}

/** One job's output-ring coordinates. */
function isRemoteJobOutput(value: unknown): boolean {
  return isRecord(value)
    && typeof value.total === 'number'
    && typeof value.earliest === 'number'
    && (value.spillPaths === undefined || isStringArray(value.spillPaths))
}

/** Guard for one job projection. */
function isRemoteJobView(value: unknown): boolean {
  return isRecord(value)
    && isString(value.id)
    && isString(value.kind)
    && isString(value.label)
    && (value.owner === undefined || isString(value.owner))
    && (value.outputLimitBytes === undefined || typeof value.outputLimitBytes === 'number')
    && (value.status === 'running' || value.status === 'stopping'
      || value.status === 'completed' || value.status === 'killed' || value.status === 'failed')
    && (value.progress === undefined || isString(value.progress))
    && (value.detail === undefined || isString(value.detail))
    && typeof value.startedAt === 'number'
    && (value.finishedAt === undefined || typeof value.finishedAt === 'number')
    && isRemoteJobOutput(value.output)
}

/** One output chunk of a job's ring. */
function isRemoteJobChunk(value: unknown): boolean {
  return isRecord(value)
    && typeof value.at === 'number'
    && isString(value.text)
    && (value.channel === undefined || value.channel === 'stdout'
      || value.channel === 'stderr' || value.channel === 'log')
    && (value.gapBefore === undefined || value.gapBefore === true)
}

/**
 * Guard for one roster frame.
 *
 * A frame with no `jobs` array is rejected rather than read as an empty roster:
 * "the remote is running nothing" is a claim, and a malformed answer must not be
 * able to make it.
 */
export function isRemoteJobListFrame(value: unknown): value is RemoteJobListFrame {
  return isRecord(value)
    && value.type === 'rows'
    && Array.isArray(value.jobs)
    && value.jobs.every(isRemoteJobView)
}

/**
 * Guard for one job observation frame.
 */
export function isRemoteJobFollowFrame(value: unknown): value is RemoteJobFollowFrame {
  if (!isRecord(value)) return false
  if (value.type === 'opened') return isRemoteJobView(value.job) && typeof value.from === 'number'
  if (value.type === 'status') return isRemoteJobView(value.job)
  if (value.type !== 'output') return false
  return Array.isArray(value.chunks)
    && value.chunks.every(isRemoteJobChunk)
    && typeof value.next === 'number'
    && (value.lossy === undefined || value.lossy === true)
}

/** Whether a value carries the fields {@link RemoteGitResult} promises. */
export function isRemoteGitResult(value: unknown): value is RemoteGitResult {
  if (!isRecord(value)) return false
  return typeof value.stdout === 'string'
    && typeof value.stderr === 'string'
    && (value.exitCode === null || typeof value.exitCode === 'number')
    && typeof value.truncated === 'boolean'
    && typeof value.timedOut === 'boolean'
}

/**
 * Whether a value is a structurally valid version-2 discovery state.
 *
 * The shape names a bound listener; it is not a liveness proof. Only a host
 * probe can say whether the recorded process and port still answer.
 */
export function isAgentDiscoveryState(value: unknown): value is AgentDiscoveryState {
  if (!isRecord(value)) return false
  return value.version === DISCOVERY_STATE_VERSION
    && isString(value.token)
    && value.token.length >= 16
    && typeof value.port === 'number' && Number.isInteger(value.port) && value.port > 0
    && typeof value.pid === 'number'
    && isString(value.startedAt)
    && isString(value.updatedAt)
    && isString(value.agentVersion)
    && isString(value.dshVersion)
    && isString(value.url)
}

/**
 * Validate a remote assistant frame without constraining its model chunk.
 *
 * The chunk is deliberately `unknown`: it is the provider's own payload, and a
 * guard that named its fields would reject a model this protocol never saw.
 */
export function isRemoteAssistantFrame(value: unknown): value is RemoteAssistantFrame {
  if (!isRecord(value)) return false
  if (value.type !== 'start' && value.type !== 'chunk' && value.type !== 'end') return false
  if (!isString(value.attemptId) || typeof value.revision !== 'number') return false
  if (value.type === 'start') {
    return typeof value.turn === 'number' && typeof value.step === 'number'
  }
  if (value.type === 'chunk') {
    return typeof value.index === 'number' && typeof value.time === 'number' && 'chunk' in value
  }
  if (typeof value.index !== 'number') return false
  const outcome = value.outcome
  if (!isRecord(outcome)) return false
  if (outcome.kind === 'abandoned') return true
  if (outcome.kind !== 'committed') return false
  return isString(outcome.eventType) && typeof outcome.seq === 'number'
}

/** Whether a value names a Schedule target the host can report. */
function isScheduleTarget(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.kind === 'session') return isString(value.sessionId) && value.sessionId !== ''
  if (value.kind !== 'new_once' && value.kind !== 'new') return false
  if (value.kind === 'new_once' && (!isString(value.sessionId) || value.sessionId === '')) return false
  const create = value.create
  return isRecord(create)
    && (create.cwd === undefined || isString(create.cwd))
    && (create.agentPreset === undefined || isString(create.agentPreset))
}

/** Guard for one task the manager lists or views. */
export function isRemoteScheduleEntry(value: unknown): value is RemoteScheduleEntry {
  if (!isRecord(value) || !isString(value.id) || value.id === '') return false
  if (!isString(value.kind) || !isString(value.title) || !isString(value.prompt)) return false
  if (!isString(value.scheduledAt)) return false
  if (value.status !== 'active' && value.status !== 'paused' && value.status !== 'ended') return false
  if (!isScheduleTarget(value.target)) return false
  if (!Array.isArray(value.involvedSessionIds) || !isStringArray(value.involvedSessionIds)) return false
  if (value.lastDelivery !== undefined) {
    const receipt = value.lastDelivery
    if (!isRecord(receipt)) return false
    if (!isString(receipt.scheduledAt) || !isString(receipt.deliveredAt)) return false
    if (!isString(receipt.messageId) || !isString(receipt.targetSessionId)) return false
  }
  return true
}

/** Guard for a task lookup miss. */
export function isRemoteScheduleMiss(value: unknown): value is RemoteScheduleMiss {
  return isRecord(value)
    && isString(value.id)
    && (value.code === 'schedule_not_found' || value.code === 'delivery_cursor_not_found')
}

/** Guard for a single-task view result. */
export function isRemoteScheduleViewResult(value: unknown): value is RemoteScheduleViewResult {
  return isRemoteScheduleEntry(value)
    || (isRecord(value) && isString(value.id) && value.code === 'schedule_not_found')
}

/** Guard for one page of the Host-wide task list. */
export function isRemoteScheduleListResult(value: unknown): value is RemoteScheduleListResult {
  if (!isRecord(value) || !Array.isArray(value.items)) return false
  if (!value.items.every(isRemoteScheduleEntry)) return false
  return typeof value.shown === 'number'
    && typeof value.total === 'number'
    && typeof value.limit === 'number'
    && typeof value.offset === 'number'
}

/** Guard for one saved-delivery page or its miss. */
export function isRemoteScheduleHistoryResult(value: unknown): value is RemoteScheduleHistoryResult {
  if (!isRecord(value) || !isString(value.id)) return false
  if (value.code === 'schedule_not_found' || value.code === 'delivery_cursor_not_found') return true
  if (!Array.isArray(value.records) || !value.records.every(isRecord)) return false
  return typeof value.earlierRecordsUnavailable === 'boolean'
    && typeof value.earlierRecordsPruned === 'boolean'
    && isRecord(value.retention)
}

/** Guard for the Schedule invalidation stream. */
export function isRemoteScheduleEventFrame(value: unknown): value is RemoteScheduleEventFrame {
  return isRecord(value) && (value.type === 'ready' || value.type === 'changed')
}

/** Guard for the remote goal activation stream. */
export function isRemoteGoalActivationFrame(value: unknown): value is RemoteGoalActivationFrame {
  if (!isRecord(value)) return false
  if (value.type === 'ready') return true
  if (value.type !== 'activation' || !isRecord(value.change)) return false
  const change = value.change
  if (!isString(change.sessionId) || change.sessionId === '') return false
  if (change.goal === undefined) return true
  if (!isRecord(change.goal)) return false
  return isString(change.goal.id) && change.goal.id !== ''
    && typeof change.goal.revision === 'number' && Number.isSafeInteger(change.goal.revision)
    && (change.goal.activation === 'armed' || change.goal.activation === 'disarmed')
}
/** Guard for the remote catalog invalidation stream. */
export function isRemoteCatalogEventFrame(value: unknown): value is RemoteCatalogEventFrame {
  return isRecord(value) && (value.type === 'ready' || value.type === 'changed')
}

/** Guard for the complete Schedule task list. */
export function isRemoteScheduleCatalog(value: unknown): value is RemoteScheduleEntry[] {
  return Array.isArray(value) && value.every(isRemoteScheduleEntry)
}

/** Guard for one edit or deletion result. */
export function isRemoteScheduleEditResult(value: unknown): value is RemoteScheduleEditResult {
  if (isRemoteScheduleEntry(value)) return true
  if (!isRecord(value) || !isString(value.id)) return false
  if (value.deleted === true) return true
  return value.code === 'schedule_not_found' || value.code === 'schedule_conflict'
}

/** Guard for one immediate-run result. */
export function isRemoteScheduleRunResult(value: unknown): value is RemoteScheduleRunResult {
  if (isRemoteScheduleEntry(value)) return true
  if (!isRecord(value) || !isString(value.id)) return false
  return value.code === 'schedule_not_found' || value.code === 'schedule_execution_pending'
}

/** Guard for an ended-task clear result. */
export function isRemoteScheduleDeleteInactive(value: unknown): value is RemoteScheduleDeleteInactiveResult {
  return isRecord(value) && typeof value.deleted === 'number'
}

/** Guard for the Host's delivery limits. */
export function isRemoteScheduleDeliveryLimits(value: unknown): value is RemoteScheduleDeliveryLimits {
  return isRecord(value) && typeof value.newSessionIntervalSeconds === 'number'
}

/**
 * Guard for one Timeline edit result.
 *
 * Both arms are the route's own business union: `{ok:true, value}` carries the
 * remote Timeline's `UserEditResult` verbatim (this package does not depend on
 * that optional package, so the value stays unknown), and `{ok:false, error}`
 * carries a named failure with a string `code`, a string `message` and optional
 * opaque `details`. A future failure arm with extra fields is accepted, like the
 * feedback union, so a newer Timeline is not rejected for adding detail.
 */
export function isRemoteTimelineEditResult(value: unknown): value is RemoteTimelineEditResult {
  if (!isRecord(value)) return false
  if (value.ok === true) return 'value' in value
  if (value.ok !== false || !isRecord(value.error)) return false
  const error = value.error
  return isString(error.code) && error.code !== '' && isString(error.message)
}

/**
 * Guard for one Session projections answer.
 *
 * `null` is a legitimate answer (the remote has no such Session). Otherwise the
 * remote controller returns exact `sequenced` values carrying `asOfSeq`, or
 * `migration-required` cache hints without a sequence. Every projection value is
 * owned by the remote projection registry and treated as opaque here.
 */
export function isRemoteSessionProjectionsValue(value: unknown): value is RemoteSessionProjectionsValue {
  if (value === null) return true
  if (!isRecord(value) || !isRecord(value.values)) return false
  if (value.kind === 'sequenced') {
    return typeof value.asOfSeq === 'number' && Number.isSafeInteger(value.asOfSeq) && value.asOfSeq >= 0
  }
  if (value.kind === 'migration-required') return true
  return false
}

/**
 * Guard for one `@` session mention candidate.
 *
 * Strict per field: `sessionId`, `label` and `mention` are non-empty strings
 * (an empty mention would insert nothing into the prompt draft), `sameWorkspace`
 * is a boolean, and `createdAt` is a finite number. The optional `displayTitle`
 * and `cwd` are checked only when present. Unknown extra keys are tolerated so a
 * newer resolver can add detail without this client rejecting the candidate.
 */
function isRemoteSessionReferenceCandidate(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (!isString(value.sessionId) || value.sessionId === '') return false
  if (!isString(value.label) || value.label === '') return false
  if (!isString(value.mention) || value.mention === '') return false
  if (typeof value.sameWorkspace !== 'boolean') return false
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return false
  if (value.displayTitle !== undefined && !isString(value.displayTitle)) return false
  if (value.cwd !== undefined && !isString(value.cwd)) return false
  return true
}

/** Guard for one remote `@` session reference candidate answer. */
export function isRemoteSessionReferenceCandidatesResult(
  value: unknown,
): value is RemoteSessionReferenceCandidatesResult {
  return isRecord(value)
    && Array.isArray(value.candidates)
    && value.candidates.every(isRemoteSessionReferenceCandidate)
}
