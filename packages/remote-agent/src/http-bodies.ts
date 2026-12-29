/**
 * Body parsers for the agent's HTTP routes.
 *
 * Every POST route had its validator next to the switch that dispatched it, in file
 * order, so the dispatch table read as a run of `typeof value !== 'object'` blocks
 * between the cases that matter. These are pure functions over a parsed body — no
 * request, no response, no service except the two that answer a pending approval or
 * question through it — and `http.ts` keeps the routes.
 *
 * Each throws `RemoteProtocolError({ code: 'request/invalid' })` for a body it cannot
 * accept; the handler turns that into the normal JSON failure envelope.
 *
 * @module dsh-waypoint-agent/http-bodies
 */
import { isAbsolute } from 'node:path'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type {
  AttachmentReadRequest,
  PromptContentPart,
  PromptSessionRequest,
  RemoteCatalogRequest,
  RemoteChangesDiffRequest,
  RemoteChangesSummaryRequest,
  RemoteCommandAttachment,
  RemoteCommandExecuteRequest,
  RemoteFileReferenceRequest,
  RemoteFileSearchRequest,
  RemoteGitRequest,
  RemoteGoalRequest,
  RemoteMessageFeedbackDeleteRequest,
  RemoteMessageFeedbackPutRequest,
  RemoteFeedbackCategory,
  RemoteApprovalPolicy,
  RemoteQueueMutationRequest,
  RemoteQueueTextBlock,
  RemoteSessionFeedbackRequest,
  RemoteTeamModeRequest,
  RemoteTerminalCreateRequest,
  RemoteTerminalInputBatch,
  RemoteTerminalScreenRequest,
  StartSubagentRequest,
  SubagentPromptRequest,
  SubagentPromptPart,
  RemoteScheduleCreateRequest,
  RemoteScheduleEditRequest,
  RemoteScheduleHistoryRequest,
  RemoteScheduleListRequest,
  RemoteScheduleViewRequest,
} from '@dsh-waypoint/protocol'
import { RemoteProtocolError, isRemoteTerminalInputBatch } from '@dsh-waypoint/protocol'
import type { RemoteAgentService } from './service.ts'

export function asApprovalAnswer(value: unknown, service: RemoteAgentService): { accepted: true } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.id !== 'string' || body.id === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'id must be a non-empty string' })
  }
  const outcomes: readonly ApprovalOutcome[] = ['allowed-once', 'rejected', 'cancelled', 'unavailable']
  if (typeof body.outcome !== 'string' || !outcomes.includes(body.outcome as ApprovalOutcome)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'outcome is invalid' })
  }
  return service.answerApproval(body.id, body.outcome as ApprovalOutcome)
}

/**
 * Read one question outcome out of its request body.
 *
 * The three kinds are validated before reaching the service: `answer` must carry
 * a non-empty batch whose items name their question, and the two delegation
 * kinds must not smuggle an answer alongside.
 */
export function asQuestionAnswer(value: unknown, service: RemoteAgentService): { accepted: true } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.id !== 'string' || body.id === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'id must be a non-empty string' })
  }
  const outcome = body.outcome
  if (typeof outcome !== 'object' || outcome === null || Array.isArray(outcome)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'outcome must be a JSON object' })
  }
  const record = outcome as Record<string, unknown>
  if (record.kind === 'delegated' || record.kind === 'cancelled') {
    return service.answerQuestion(body.id, { kind: record.kind })
  }
  if (record.kind !== 'answer') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'outcome.kind is invalid' })
  }
  const answers = record.answers
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'outcome.answers must be a non-empty array' })
  }
  const parsed = answers.map(item => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'each answer must be a JSON object' })
    }
    const answer = item as Record<string, unknown>
    if (typeof answer.id !== 'string' || answer.id === '') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'answer.id must be a non-empty string' })
    }
    if (!Array.isArray(answer.selected) || !answer.selected.every(label => typeof label === 'string')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'answer.selected must be a string array' })
    }
    if (answer.custom !== undefined && typeof answer.custom !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'answer.custom must be a string' })
    }
    return {
      id: answer.id,
      selected: answer.selected as string[],
      ...answer.custom === undefined ? {} : { custom: answer.custom },
    }
  })
  return service.answerQuestion(body.id, { kind: 'answer', answers: parsed })
}

export function asWorkspaceRequest(value: unknown): { path: string; title?: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.path !== 'string' || body.path.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'path must be a non-empty string' })
  }
  if (body.title !== undefined && typeof body.title !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'title must be a string' })
  }
  return { path: body.path.trim(), ...body.title === undefined ? {} : { title: body.title } }
}

/**
 * Parse the `{ resources }` body of the rc.1 environment routes.
 *
 * Only framing: each entry must be an object with a non-empty string `path`, and
 * `kind` (when present) must be `dir`. Whether the list is empty, repeats a
 * directory or names one that does not exist on the Host is the Host
 * environment store's own rule, answered by `setResources` with
 * `workspace/environment-resources-invalid`; reimplementing that here would let
 * the two answers drift. An unknown field is passed through untouched, as the
 * native codec decides which fields the current release reads.
 */
export function asEnvironmentResourcesRequest(value: unknown): { resources: { kind: 'dir'; path: string }[] } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const resources = (value as Record<string, unknown>).resources
  if (!Array.isArray(resources)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'resources must be an array' })
  }
  const parsed: { kind: 'dir'; path: string }[] = []
  for (let index = 0; index < resources.length; index += 1) {
    const entry: unknown = resources[index]
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `resources[${index}] must be an object` })
    }
    const record = entry as Record<string, unknown>
    if (record.kind !== undefined && record.kind !== 'dir') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `resources[${index}].kind must be "dir"` })
    }
    if (typeof record.path !== 'string' || record.path.trim() === '') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `resources[${index}].path must be a non-empty string` })
    }
    parsed.push({ ...record, kind: 'dir', path: record.path })
  }
  return { resources: parsed }
}

/** Require one non-empty string identity field. */
function scheduleId(body: Record<string, unknown>, name = 'id'): string {
  const value = body[name]
  if (typeof value !== 'string' || value === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `${name} must be a non-empty string` })
  }
  return value
}

/** Validate the page bounds the Schedule manager sends. */
export function asScheduleListRequest(value: unknown): RemoteScheduleListRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (body.active !== undefined && typeof body.active !== 'boolean') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'active must be a boolean' })
  }
  if (body.limit !== undefined) {
    if (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 500) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'limit must be an integer from 1 through 500' })
    }
  }
  if (body.offset !== undefined) {
    if (typeof body.offset !== 'number' || !Number.isInteger(body.offset) || body.offset < 0) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'offset must be a non-negative integer' })
    }
  }
  return body as RemoteScheduleListRequest
}

/** One task identity. */
export function asScheduleViewRequest(value: unknown): RemoteScheduleViewRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  return { id: scheduleId(value as Record<string, unknown>) }
}

/** One history page request. */
export function asScheduleHistoryRequest(value: unknown): RemoteScheduleHistoryRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 100) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'limit must be an integer from 1 through 100' })
  }
  if (body.before !== undefined && typeof body.before !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'before must be a string' })
  }
  return { ...body, id: scheduleId(body) } as RemoteScheduleHistoryRequest
}

/** The create body the manager sends. Rule fields stay opaque to this agent. */
export function asScheduleCreateRequest(value: unknown): RemoteScheduleCreateRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  return value as RemoteScheduleCreateRequest
}

/** One update or delete operation. */
export function asScheduleEditRequest(value: unknown): RemoteScheduleEditRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  const id = scheduleId(body)
  if (body.action === 'delete') return { ...body, id } as RemoteScheduleEditRequest
  if (body.action !== 'update') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'action must be update or delete' })
  }
  if (typeof body.patch !== 'object' || body.patch === null || Array.isArray(body.patch)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'patch must be a JSON object' })
  }
  return { ...body, id } as RemoteScheduleEditRequest
}

export function asCreateRequest(value: unknown): { workspaceId?: string; cwd?: string; agentPreset?: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  const result: { workspaceId?: string; cwd?: string; agentPreset?: string } = {}
  for (const key of ['workspaceId', 'cwd', 'agentPreset'] as const) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== 'string') {
        throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a string` })
      }
      result[key] = body[key]
    }
  }
  return result
}

/**
 * Read one approval-policy change.
 *
 * The two values are DSH's whole policy union; anything else is a malformed body
 * rather than a policy the host would reject, because no future release can grow
 * the union without the plugin learning about it.
 */
export function asApprovalPolicyRequest(value: unknown): RemoteApprovalPolicy {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const policy = (value as Record<string, unknown>).policy
  if (policy !== 'ask' && policy !== 'never') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'policy must be ask or never' })
  }
  return policy
}

/**
 * Read one agent-preset switch.
 *
 * The id is opaque here: this route does not own the preset roster, so "no such
 * preset" has to be the registry's answer rather than a body-validation failure.
 * Only the shape is checked, and only hard enough to keep an empty string from
 * reaching `select` as if it named something.
 */
export function asPresetRequest(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const preset = (value as Record<string, unknown>).preset
  if (typeof preset !== 'string' || preset.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'preset must be a non-empty string' })
  }
  return preset
}

/**
 * Validate one rename request.
 *
 * Shared by the session and workspace rename routes because the framing rule is
 * identical: a title must be a string with a visible character. Whether the
 * text is *acceptable* is the owning service's decision (`sessionTitle`'s for a
 * Session, the workspace registry's for a workspace), and duplicating those
 * rules here would make this agent reject titles its own host would have
 * stored.
 *
 * @param value - parsed JSON body.
 * @returns the proposed title, verbatim.
 */
export function asRenameRequest(value: unknown): { title: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const title = (value as Record<string, unknown>).title
  if (typeof title !== 'string' || title.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'title must be a non-empty string' })
  }
  return { title }
}

/**
 * Validate one forwarded fork request.
 *
 * Framing only, like {@link asRenameRequest}: DSH's own `fork` decides whether
 * the boundary exists, whether the source has a completed turn to cut after and
 * whether it needs migrating. What is checked here is the shape — an `atSeq` that
 * is not a non-negative integer could never name an event, and this agent must
 * not hand `sessionController.fork` a value that turns into a `gateway/internal`
 * about its own log.
 *
 * @param value - parsed JSON body.
 * @returns the requested boundary and migration permission, both optional.
 */
export function asForkRequest(value: unknown): { atSeq?: number; allowMigration?: boolean } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  const atSeq = body.atSeq
  if (atSeq !== undefined && (typeof atSeq !== 'number' || !Number.isSafeInteger(atSeq) || atSeq < 0)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'atSeq must be a non-negative safe integer',
    })
  }
  const allowMigration = body.allowMigration
  if (allowMigration !== undefined && typeof allowMigration !== 'boolean') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'allowMigration must be a boolean' })
  }
  return {
    ...atSeq === undefined ? {} : { atSeq },
    ...allowMigration === undefined ? {} : { allowMigration },
  }
}

/** Model-facing child names DSH accepts: 1–32 lower-case words, never `lead`. */
const SUBAGENT_NAME = /^[a-z][a-z0-9-]{0,31}$/u
/** Registered backend names are lower-case ids such as `spawn`, `fork`, `dsh-sdk`. */
const SUBAGENT_PROVIDER = /^[a-z][a-z0-9-]*$/u
/** Raster image media types DSH's attachment admission accepts. */
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/**
 * Read one subagent start request.
 *
 * A prompt is text, a file's bytes or an encoded image. The file case exists
 * because the service admits those bytes through the same
 * `fileUploads.uploadStream` call the prompt route makes, and answers DSH with
 * the durable reference that admission stored rather than the receipt
 * `sessionController.prompt` would resolve — a child's first message is a
 * `ContentBlock`, not a wire prompt. An `image` part travels as canonical
 * base64 plus an allowed media type: the host admits it through
 * `attachments.admitPromptContent` and cites the normalized reference it mints.
 *
 * The provider name is not checked against this host's registry here — the
 * service answers `subagent/unknown-provider` with the name it was given, which
 * is the only place that knows what this profile composes.
 */
export function asSubagentStartRequest(value: unknown): StartSubagentRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.provider !== 'string' || !SUBAGENT_PROVIDER.test(body.provider)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'provider must be a registered backend name' })
  }
  if (typeof body.label !== 'string' || body.label.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'label must be a non-empty string' })
  }
  if (body.label.length > 200) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'label must be at most 200 characters' })
  }
  if (body.delivery !== 'parent' && body.delivery !== 'caller') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'delivery must be parent or caller' })
  }
  if (!Array.isArray(body.prompt) || body.prompt.length === 0) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'prompt must be a non-empty array' })
  }
  const prompt: SubagentPromptPart[] = []
  for (const part of body.prompt) {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'prompt parts must be objects' })
    }
    const record = part as Record<string, unknown>
    if (record.type === 'file') {
      if (typeof record.data !== 'string') {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'file part is invalid' })
      }
      prompt.push({
        type: 'file',
        data: record.data,
        ...typeof record.name === 'string' ? { name: record.name } : {},
      })
      continue
    }
    if (record.type === 'image') {
      if (typeof record.data !== 'string' || record.data === '') {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'image part is invalid' })
      }
      if (typeof record.mediaType !== 'string' || !IMAGE_MEDIA_TYPES.has(record.mediaType)) {
        throw new RemoteProtocolError({
          code: 'request/invalid',
          message: 'image part requires a mediaType of image/png, image/jpeg, image/webp or image/gif',
        })
      }
      prompt.push({
        type: 'image',
        data: record.data,
        mediaType: record.mediaType,
        ...typeof record.name === 'string' ? { name: record.name } : {},
      })
      continue
    }
    if (record.type !== 'text' || typeof record.text !== 'string') {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'subagent prompts carry text, file and image parts only',
      })
    }
    prompt.push({ type: 'text', text: record.text })
  }
  // A file or image alone is a prompt: it carries something for the child to
  // inspect, which is the whole reason a start may carry one.
  const carriesContent = prompt.some(part => part.type !== 'text' || part.text.trim() !== '')
  if (!carriesContent) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'prompt must carry visible text or an attachment' })
  }
  const name = body.name
  if (name !== undefined && (typeof name !== 'string' || !SUBAGENT_NAME.test(name) || name === 'lead')) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'name must be 1-32 lower-case letters, digits or hyphens, starting with a letter, other than "lead"',
    })
  }
  const cwd = body.cwd
  if (cwd !== undefined && (typeof cwd !== 'string' || !isAbsolute(cwd))) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'cwd must be an absolute path' })
  }
  const agentPreset = body.agentPreset
  if (agentPreset !== undefined && (typeof agentPreset !== 'string' || agentPreset === '')) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'agentPreset must be a non-empty string' })
  }
  const maxDepth = body.maxDepth
  if (maxDepth !== undefined && (typeof maxDepth !== 'number' || !Number.isSafeInteger(maxDepth) || maxDepth < 0)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'maxDepth must be a non-negative safe integer' })
  }
  const outputSchema = body.outputSchema
  if (outputSchema !== undefined && (typeof outputSchema !== 'object' || outputSchema === null || Array.isArray(outputSchema))) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'outputSchema must be a JSON object' })
  }
  return {
    provider: body.provider,
    label: body.label,
    prompt,
    delivery: body.delivery,
    ...name === undefined ? {} : { name },
    ...cwd === undefined ? {} : { cwd },
    ...agentPreset === undefined ? {} : { agentPreset },
    ...maxDepth === undefined ? {} : { maxDepth },
    ...outputSchema === undefined ? {} : { outputSchema: outputSchema as Record<string, unknown> },
  }
}

/**
 * Read one subagent continuation prompt.
 *
 * The body is DSH's own `SubagentPromptRequest` minus `childSessionId`, which
 * the route's path carries. Text and image parts are admitted by the host's
 * `subagents.prompt` itself; a `file` part carries canonical base64 bytes the
 * host stages into its own attachment store before calling `subagents.prompt`
 * with the resulting durable reference (capability `subagent.prompt-files`).
 */
export function asSubagentPromptRequest(value: unknown): SubagentPromptRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.requestId !== 'string' || body.requestId === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'requestId must be a non-empty string' })
  }
  if (body.delivery !== 'queue' && body.delivery !== 'steer') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'delivery must be queue or steer' })
  }
  if (!Array.isArray(body.content)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'content must be an array' })
  }
  const content = body.content.map((part, index) => {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `content[${String(index)}] must be an object` })
    }
    const record = part as Record<string, unknown>
    if (record.type === 'text') {
      if (typeof record.text !== 'string') {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'text content part is invalid' })
      }
      return { type: 'text' as const, text: record.text }
    }
    if (record.type === 'image') {
      if (typeof record.data !== 'string') {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'image part is invalid' })
      }
      const mediaType = typeof record.mediaType === 'string' ? record.mediaType : inferImageMediaType(record.data)
      if (mediaType === undefined) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'image part is invalid' })
      }
      return {
        type: 'image' as const,
        data: record.data,
        mediaType,
        ...typeof record.name === 'string' ? { name: record.name } : {},
      }
    }
    if (record.type === 'file') {
      if (typeof record.data !== 'string') {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'file part is invalid' })
      }
      return {
        type: 'file' as const,
        data: record.data,
        ...typeof record.name === 'string' ? { name: record.name } : {},
      }
    }
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'unsupported content part' })
  })
  if (body.clientTimeZone !== undefined && typeof body.clientTimeZone !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'clientTimeZone must be a string' })
  }
  return {
    requestId: body.requestId,
    delivery: body.delivery,
    content,
    ...typeof body.clientTimeZone === 'string' ? { clientTimeZone: body.clientTimeZone } : {},
  }
}

/**
 * Read one per-message feedback write, for `put` or `delete`.
 *
 * Fields beyond the ones this release knows are passed through: DSH owns the
 * service, and a newer host may add a field that an older client must not strip.
 * The guards here only establish what the route needs to address and what the
 * service would otherwise reject with a generic failure.
 */
export function asMessageFeedbackPutRequest(value: unknown): RemoteMessageFeedbackPutRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.messageId !== 'string' || body.messageId === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'messageId must be a non-empty string' })
  }
  if (body.rating !== 'positive' && body.rating !== 'negative') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'rating must be positive or negative' })
  }
  if (body.note !== undefined && typeof body.note !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'note must be a string' })
  }
  if (body.category !== undefined && typeof body.category !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'category must be a string' })
  }
  if (body.ifVersion !== null && (typeof body.ifVersion !== 'string' || body.ifVersion === '')) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'ifVersion must be a non-empty string or null',
    })
  }
  return {
    ...body,
    messageId: body.messageId,
    rating: body.rating,
    ...typeof body.category === 'string' ? { category: body.category as RemoteFeedbackCategory } : {},
    ifVersion: body.ifVersion,
  }
}

/** Read one per-message feedback delete: the target and its observed version. */
export function asMessageFeedbackDeleteRequest(value: unknown): RemoteMessageFeedbackDeleteRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.messageId !== 'string' || body.messageId === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'messageId must be a non-empty string' })
  }
  if (typeof body.ifVersion !== 'string' || body.ifVersion === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'ifVersion must be a non-empty string' })
  }
  return { ...body, messageId: body.messageId, ifVersion: body.ifVersion }
}

/**
 * Read one Session-level feedback record.
 *
 * Blank text is not refused here: DSH records it as absent, and the host's own
 * service is the authority on what a blank remark means.
 */
export function asSessionFeedbackRequest(value: unknown): RemoteSessionFeedbackRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (body.text !== undefined && typeof body.text !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'text must be a string' })
  }
  if (body.category !== undefined && typeof body.category !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'category must be a string' })
  }
  return {
    ...body,
    ...typeof body.text === 'string' ? { text: body.text } : {},
    ...typeof body.category === 'string' ? { category: body.category as RemoteFeedbackCategory } : {},
  }
}

/**
 * Validate one forwarded working-directory change.
 *
 * Only the framing is checked here: whether the path resolves to a directory
 * is the owning service's decision, and duplicating its rules would let the two
 * disagree about what the host accepts. A blank path is different — it is not a
 * path at all, and answering `request/invalid` keeps a caller from blaming the
 * directory service for a request that never had a subject.
 *
 * @param value - parsed JSON body.
 * @returns the requested path, verbatim.
 */
export function asWorkingDirectoryRequest(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const path = (value as Record<string, unknown>).path
  if (typeof path !== 'string' || path === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'path must be a non-empty string' })
  }
  return path
}

/**
 * Read one forwarded goal operation out of its request body.
 *
 * Only the envelope is validated here; whether the operation is allowed in the
 * goal's current phase is the owning service's decision, and duplicating those
 * rules would let the two disagree. What this guard does own is the *shape*: a
 * ref is a `{ id, revision }` pair, and the two numbers are positive safe
 * integers. A malformed ref would reach a compare-and-set as `undefined` and
 * read as a stale revision; a `0` round budget is outside the domain the goal
 * service accepts (`GOAL_INVALID_MAX_ROUNDS`), and a `-1` would quietly mean
 * something the caller never asked for.
 *
 * `get` is a read with no subject beyond the Session in the path, so it is
 * validated as the *absence* of one: a body that names an objective, a ref or a
 * reason alongside it is rejected here rather than ignored downstream. Ignoring
 * them would let a caller believe it had asked for a write.
 * @param value - parsed JSON body.
 * @returns the operation plus the fields it carries.
 */
export function asGoalRequest(value: unknown): RemoteGoalRequest {
  const body = objectBody(value)
  const op = body.op
  if (op !== 'create' && op !== 'edit' && op !== 'pause' && op !== 'resume'
    && op !== 'complete' && op !== 'clear' && op !== 'block' && op !== 'get') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'op must name a goal operation' })
  }
  if (op === 'get') {
    for (const field of ['objective', 'maxGoalRounds', 'ref', 'reason'] as const) {
      if (body[field] !== undefined) {
        throw new RemoteProtocolError({
          code: 'request/invalid',
          message: `get carries no ${field}: it reads the goal the host already holds`,
        })
      }
    }
    return { op }
  }
  if (op === 'create' || op === 'edit') {
    // `create` requires a non-empty objective; `edit` may omit it, because an
    // edit can change only `maxGoalRounds`. Making the check conditional on the
    // field being present for both operations would let a `create` with no
    // objective travel to the host, where the goal service raises its own `GOAL_*`
    // error and the HTTP layer flattens it into `internal` — a client bug reported
    // as a retryable server fault.
    if (op === 'create' && (typeof body.objective !== 'string' || body.objective.trim() === '')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'create requires a non-empty objective' })
    }
    if (body.objective !== undefined && (typeof body.objective !== 'string' || body.objective.trim() === '')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'objective must be a non-empty string' })
    }
    if (body.maxGoalRounds !== undefined
      && (typeof body.maxGoalRounds !== 'number'
        || !Number.isSafeInteger(body.maxGoalRounds)
        || body.maxGoalRounds < 1)) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'maxGoalRounds must be a positive safe integer',
      })
    }
  }
  let ref: RemoteGoalRequest['ref']
  if (body.ref !== undefined) {
    const record = objectBody(body.ref)
    if (typeof record.id !== 'string' || record.id === ''
      || typeof record.revision !== 'number'
      || !Number.isSafeInteger(record.revision)
      || record.revision < 1) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'ref must carry an id and a positive integer revision' })
    }
    ref = { id: record.id, revision: record.revision }
  }
  if (op !== 'create' && ref === undefined) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `${op} requires ref` })
  }
  let reason: RemoteGoalRequest['reason']
  if (body.reason !== undefined) {
    const record = objectBody(body.reason)
    if (typeof record.code !== 'string' || typeof record.message !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'reason must carry a code and a message' })
    }
    reason = { code: record.code, message: record.message }
  }
  return {
    op,
    ...typeof body.objective === 'string' ? { objective: body.objective } : {},
    ...typeof body.maxGoalRounds === 'number' ? { maxGoalRounds: body.maxGoalRounds } : {},
    ...ref === undefined ? {} : { ref },
    ...reason === undefined ? {} : { reason },
  }
}

/**
 * Read one Team mode selection out of its request body.
 * @param value - parsed JSON body.
 * @returns the requested mode.
 */
export function asTeamModeRequest(value: unknown): RemoteTeamModeRequest {
  const body = objectBody(value)
  if (typeof body.enabled !== 'boolean') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'enabled must be a boolean' })
  }
  return { enabled: body.enabled }
}

export function asSelectModelRequest(value: unknown): { provider: string; model: string; reasoningEffort?: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  for (const key of ['provider', 'model'] as const) {
    if (typeof body[key] !== 'string' || body[key].trim() === '') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a non-empty string` })
    }
  }
  if (body.reasoningEffort !== undefined && typeof body.reasoningEffort !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'reasoningEffort must be a string' })
  }
  return {
    provider: body.provider as string,
    model: body.model as string,
    ...typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {},
  }
}

/** Read a complete child-model choice; the parent and child are path parameters. */
export function asSubagentModelRequest(value: unknown): { provider: string; model: string; reasoningEffort?: string } {
  return asSelectModelRequest(value)
}

export function inferImageMediaType(data: string): string | undefined {
  const head = Buffer.from(data.slice(0, 64), 'base64')
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  if (head.length >= 6 && (head.subarray(0, 6).toString('ascii') === 'GIF87a' || head.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif'
  if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}

/**
 * Validate one durable-attachment read request.
 *
 * A reference is only useful complete. The host's attachment store compares
 * `mediaType`, `bytes` and `width`/`height` against the object it reads, so an
 * image reference missing any of them cannot succeed, and a file reference
 * without its display name names a path that cannot exist. Answering
 * `request/invalid` here keeps that a named client bug instead of letting the
 * store's rejection surface as "the object was pruned" — which is how a client
 * that rebuilt the reference from a field subset made every mirrored image
 * look unreadable while every stored object was intact.
 *
 * @param value - parsed JSON body.
 * @returns kind plus the reference to read.
 */
export function asAttachmentReadRequest(value: unknown): AttachmentReadRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (body.kind !== 'image' && body.kind !== 'file') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'kind must be image or file' })
  }
  if (typeof body.ref !== 'object' || body.ref === null || Array.isArray(body.ref)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'ref must be an attachment reference object' })
  }
  const ref = body.ref as Record<string, unknown>
  if (body.kind === 'image') {
    const fields = ['mediaType', 'bytes', 'width', 'height'] as const
    for (const field of fields) {
      // `mediaType` is a non-empty string; the rest are integral counts. The
      // store compares all four, so a wrong type fails exactly like a missing one.
      const valid = field === 'mediaType'
        ? typeof ref[field] === 'string' && ref[field] !== ''
        : typeof ref[field] === 'number' && Number.isInteger(ref[field])
      if (!valid) {
        throw new RemoteProtocolError({
          code: 'request/invalid',
          message: `image reference is missing ${field}`,
        })
      }
    }
  } else if (typeof ref.name !== 'string' || ref.name === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'file reference is missing name' })
  }
  return { kind: body.kind, ref }
}

/**
 * Validate one catalog request.
 *
 * Exactly one addressing mode is admitted, because the two resolve differently:
 * a Session id reads that Session's own working directory and preset, while a
 * draft names both outright. Accepting both at once would leave which one wins
 * undefined, and accepting a draft without a directory would make the project
 * roots — and therefore the skill list — depend on this process's own idea of a
 * default rather than on the directory the Session will actually run in.
 *
 * @param value - parsed JSON body.
 * @returns the addressing pair the catalog service needs.
 */
export function asCatalogRequest(value: unknown): RemoteCatalogRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  for (const key of ['sessionId', 'agentPreset', 'cwd'] as const) {
    if (body[key] !== undefined && (typeof body[key] !== 'string' || body[key] === '')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a non-empty string` })
    }
  }
  if (typeof body.sessionId === 'string') {
    if (body.agentPreset !== undefined || body.cwd !== undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: 'a catalog request names either a sessionId or a draft preset with its directory, not both',
      })
    }
    return { sessionId: body.sessionId }
  }
  if (typeof body.agentPreset !== 'string' || typeof body.cwd !== 'string') {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'a catalog request requires sessionId, or agentPreset with cwd',
    })
  }
  return { agentPreset: body.agentPreset, cwd: body.cwd }
}

/**
 * Validate one command-execution request.
 *
 * Attachment parts are validated here rather than trusted: this body is up to
 * 12 MiB of caller-supplied bytes, and the registry below would otherwise hand a
 * malformed part to admission, where the failure would read as a storage fault
 * instead of a bad request.
 *
 * @param value - parsed JSON body.
 * @returns the session, the exact line, and the ordered attachments.
 */
export function asCommandExecuteRequest(value: unknown): RemoteCommandExecuteRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.sessionId !== 'string' || body.sessionId === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'sessionId must be a non-empty string' })
  }
  if (typeof body.line !== 'string' || body.line.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'line must be a non-empty string' })
  }
  const raw = body.attachments
  const attachments: RemoteCommandAttachment[] = []
  if (raw !== undefined) {
    if (!Array.isArray(raw)) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'attachments must be an array' })
    }
    for (const part of raw) {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) {
        throw new RemoteProtocolError({ code: 'request/invalid', message: 'attachment parts must be objects' })
      }
      attachments.push(parseAttachmentPart(part as Record<string, unknown>) as RemoteCommandAttachment)
    }
  }
  return {
    sessionId: body.sessionId,
    line: body.line,
    ...attachments.length === 0 ? {} : { attachments },
  }
}

/**
 * Validate one image or file part and resolve an image's media type.
 *
 * The command body and the prompt body carry the same parts under the same rules —
 * an image must be decodable as one, a file is bytes plus an optional name — and
 * each parser spelled the checks out. The two copies had already grown different
 * sentences for the same failure, which is the smaller sign that a rule written
 * once will not disagree with itself.
 *
 * A `file` part has no media type in either body: its kind is the display name
 * and the bytes are stored verbatim, so there is nothing to verify.
 *
 * @param record - the part, already known to be an object.
 * @returns the normalized part, shaped for both wire types.
 */
export function parseAttachmentPart(record: Record<string, unknown>):
  | { readonly type: 'image'; readonly data: string; readonly mediaType: string; readonly name?: string }
  | { readonly type: 'file'; readonly data: string; readonly name?: string } {
  if (record.type === 'image') {
    if (typeof record.data !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'image part is invalid' })
    }
    const mediaType = typeof record.mediaType === 'string' ? record.mediaType : inferImageMediaType(record.data)
    if (mediaType === undefined) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'image part is invalid' })
    }
    return {
      type: 'image',
      data: record.data,
      mediaType,
      ...typeof record.name === 'string' ? { name: record.name } : {},
    }
  }
  if (record.type === 'file') {
    if (typeof record.data !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'file part is invalid' })
    }
    return {
      type: 'file',
      data: record.data,
      ...typeof record.name === 'string' ? { name: record.name } : {},
    }
  }
  throw new RemoteProtocolError({ code: 'request/invalid', message: 'unsupported part' })
}

/**
 * Validate one prompt body.
 *
 * A `file` part carries base64 bytes with no `mediaType`: its kind is the
 * file's display name, and the bytes are stored verbatim, so there is no media
 * type to verify. Images still require one.
 *
 * @param value - parsed JSON body.
 * @returns a request with every content part normalized.
 */
export function asPromptRequest(value: unknown): PromptSessionRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'steer') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'mode must be queue or steer' })
  }
  if (body.requestId !== undefined && (typeof body.requestId !== 'string' || body.requestId === '')) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'requestId must be a non-empty string' })
  }
  if (body.continuation !== undefined && typeof body.continuation !== 'boolean') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'continuation must be a boolean' })
  }
  if (body.continuation === true) {
    // A continuation is DSH's empty-content prompt: no text, no parts, nothing to
    // admit. Carrying either would let a caller send an ordinary prompt and have
    // it silently treated as "continue", which is the opposite of what it said.
    const text = body.text
    if (text !== undefined && (typeof text !== 'string' || text.trim() !== '')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'a continuation carries no text' })
    }
    if (Array.isArray(body.content) && body.content.length > 0) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'a continuation carries no content' })
    }
    return {
      continuation: true,
      ...body.mode === undefined ? {} : { mode: body.mode },
      ...typeof body.requestId === 'string' ? { requestId: body.requestId } : {},
    }
  }
  const content = Array.isArray(body.content) ? body.content : undefined
  // An attachment of any kind satisfies the non-empty requirement: a prompt may
  // carry an image or a file with no text at all.
  const hasAttachment = content?.some(part => typeof part === 'object' && part !== null
    && ((part as { type?: unknown }).type === 'image' || (part as { type?: unknown }).type === 'file')) === true
  if ((typeof body.text !== 'string' || body.text.trim() === '') && !hasAttachment) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'text must be a non-empty string or content must include an attachment' })
  }
  for (const key of ['text'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a string` })
    }
  }
  // A prompt is a message; the model it runs under is the Session's own state,
  // changed through its own select-model route. These fields used to install a
  // selection on the way, which made every prompt a second writer of a choice the
  // Session already held. Refused rather than ignored: a caller that still sends
  // them would otherwise believe the pick had been applied.
  for (const key of ['provider', 'model', 'reasoningEffort'] as const) {
    if (body[key] !== undefined) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: `a prompt carries no model selection; use the session model route (${key} was sent)`,
      })
    }
  }
  const parts: PromptContentPart[] = []
  for (const part of content ?? []) {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'content parts must be objects' })
    }
    const record = part as Record<string, unknown>
    if (record.type === 'text') {
      if (typeof record.text !== 'string') throw new RemoteProtocolError({ code: 'request/invalid', message: 'text content part is invalid' })
      parts.push({ type: 'text', text: record.text })
      continue
    }
    parts.push(parseAttachmentPart(record) as PromptContentPart)
  }
  return {
    text: typeof body.text === 'string' ? body.text : '',
    ...parts.length === 0 ? {} : { content: parts },
    ...body.mode === undefined ? {} : { mode: body.mode },
    ...typeof body.requestId === 'string' ? { requestId: body.requestId } : {},
  }
}

/**
 * Read the resume offset of one job output stream.
 * @param raw - the `from` query value.
 * @returns the offset, or undefined for the retained head.
 */
export function parseOffsetQuery(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/u.test(raw)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: `invalid from: ${JSON.stringify(raw)}`,
    })
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `from is too large: ${raw}` })
  }
  return value
}

export function asPath(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const path = (value as Record<string, unknown>).path
  if (typeof path !== 'string' || path.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'path must be a non-empty string' })
  }
  return path
}

/**
 * Read the search fields out of one request body.
 *
 * The query is the only required field and is trimmed here rather than trusted:
 * an empty query would otherwise let the walk answer with the entire tree, which
 * a panel renders as "everything matched". Optional collections are validated
 * element by element so a malformed value cannot reach the walk as `undefined`
 * and broaden it silently.
 */
export function asSearchRequest(value: unknown): RemoteFileSearchRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.path !== 'string' || body.path.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'path must be a non-empty string' })
  }
  if (typeof body.query !== 'string' || body.query.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'query must be a non-empty string' })
  }
  let excludedPaths: string[] | undefined
  if (body.excludedPaths !== undefined && body.excludedPaths !== null) {
    if (!Array.isArray(body.excludedPaths) || !body.excludedPaths.every(entry => typeof entry === 'string')) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'excludedPaths must be an array of strings' })
    }
    excludedPaths = body.excludedPaths as string[]
  }
  for (const key of ['includeHidden', 'respectGitignore'] as const) {
    if (body[key] !== undefined && body[key] !== null && typeof body[key] !== 'boolean') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a boolean` })
    }
  }
  return {
    path: body.path as string,
    query: body.query,
    ...excludedPaths === undefined ? {} : { excludedPaths },
    ...typeof body.includeHidden === 'boolean' ? { includeHidden: body.includeHidden } : {},
    ...typeof body.respectGitignore === 'boolean' ? { respectGitignore: body.respectGitignore } : {},
  }
}

/**
 * Read the Session and query out of one file-reference request.
 *
 * The query is intentionally *not* trimmed or bounded: it is path text whose
 * meaning belongs to the remote provider, and an empty one is the menu's opening
 * state rather than a missing field. Only its type is checked, so a body that is
 * not a string cannot reach the provider as `undefined`.
 *
 * @param value - parsed JSON body.
 * @returns the remote Session and the raw query.
 */
export function asFileReferenceRequest(value: unknown): RemoteFileReferenceRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.sessionId !== 'string' || body.sessionId === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'sessionId must be a non-empty string' })
  }
  if (typeof body.query !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'query must be a string' })
  }
  return { sessionId: body.sessionId, query: body.query }
}

/** Require a non-array object body, which every write route has. */
export function objectBody(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  return value as Record<string, unknown>
}

/** Require a non-empty string field. */
export function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a non-empty string` })
  }
  return value
}

/** Require a non-negative integer field. */
export function requiredIndex(body: Record<string, unknown>, key: string): number {
  const value = body[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a non-negative integer` })
  }
  return value
}

/**
 * Read one Git bridge request.
 *
 * Only the shape is validated here; whether the subcommand is permitted is the
 * bridge's own decision, so a refusal names the subcommand instead of reading
 * as a malformed body.
 */
export function asGitRequest(value: unknown): RemoteGitRequest {
  const body = objectBody(value)
  const cwd = requiredString(body, 'cwd')
  const rawArgs = body.args
  if (!Array.isArray(rawArgs) || rawArgs.length === 0 || !rawArgs.every(entry => typeof entry === 'string')) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'args must be a non-empty array of strings' })
  }
  let env: Record<string, string> | undefined
  if (body.env !== undefined && body.env !== null) {
    env = {}
    for (const [key, entry] of Object.entries(objectBody(body.env))) {
      if (typeof entry !== 'string') {
        throw new RemoteProtocolError({ code: 'request/invalid', message: `env.${key} must be a string` })
      }
      env[key] = entry
    }
  }
  const timeoutMs = optionalInt(body, 'timeoutMs')
  return { cwd, args: rawArgs as string[], ...env === undefined ? {} : { env }, ...timeoutMs === undefined ? {} : { timeoutMs } }
}

/** Read one change summary request. */
export function asChangesSummaryRequest(value: unknown): RemoteChangesSummaryRequest {
  const body = objectBody(value)
  return { sessionId: requiredString(body, 'sessionId'), turn: requiredIndex(body, 'turn') }
}

/**
 * Read the Session and query out of one `@` session reference candidate request.
 *
 * `sessionId` is the **remote** Session whose cwd ranks the candidates, so it
 * must be a non-empty string. `query` is intentionally not trimmed or bounded:
 * it is the menu's raw text and an empty or omitted value is the opening state.
 * The only rule beyond that is its type, so a non-string cannot arrive as
 * `undefined` at the resolver.
 *
 * @param value - parsed JSON body.
 * @returns the remote Session and the raw query (defaulting to `''`).
 */
export function asSessionReferenceCandidatesRequest(value: unknown): { sessionId: string; query: string } {
  const body = objectBody(value)
  const sessionId = requiredString(body, 'sessionId')
  if (body.query === undefined) return { sessionId, query: '' }
  if (typeof body.query !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'query must be a string' })
  }
  return { sessionId, query: body.query }
}

/** Read one file comparison request. */
export function asChangesDiffRequest(value: unknown): RemoteChangesDiffRequest {
  const body = objectBody(value)
  return { sessionId: requiredString(body, 'sessionId'), turn: requiredIndex(body, 'turn'), index: requiredIndex(body, 'index') }
}

export function optionalInt(value: unknown, key: string): number | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = (value as Record<string, unknown>)[key]
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: `${key} must be a number` })
  }
  return Math.trunc(raw)
}

export function asTerminalCreate(value: unknown): RemoteTerminalCreateRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (typeof body.id !== 'string' || !/^[\w-]{1,128}$/u.test(body.id)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'id must match [A-Za-z0-9_-]{1,128}' })
  }
  if (!Number.isSafeInteger(body.cols) || !Number.isSafeInteger(body.rows)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'cols and rows must be integers' })
  }
  if (body.shellPath !== undefined && typeof body.shellPath !== 'string') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'shellPath must be a string' })
  }
  return {
    id: body.id,
    cols: body.cols as number,
    rows: body.rows as number,
    ...body.shellPath === undefined ? {} : { shellPath: body.shellPath },
  }
}

export function asTerminalInputBatch(value: unknown): RemoteTerminalInputBatch {
  if (!isRemoteTerminalInputBatch(value)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'body must be { commands: TerminalInput[] } with 1-64 consecutive, structurally valid commands',
    })
  }
  return value
}

export function asTerminalScreenRequest(value: unknown): RemoteTerminalScreenRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  if (!Number.isSafeInteger(body.offset) || (body.offset as number) < 0
    || !Number.isSafeInteger(body.count) || (body.count as number) < 1
    || !Number.isSafeInteger(body.maxBytes) || (body.maxBytes as number) < 1) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'offset/count/maxBytes must be non-negative integers with a positive bound' })
  }
  return { offset: body.offset as number, count: body.count as number, maxBytes: body.maxBytes as number }
}

export function asTerminalHandBack(value: unknown): { readonly confirmed: boolean } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const confirmed = (value as Record<string, unknown>).confirmed
  if (typeof confirmed !== 'boolean') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'confirmed must be a boolean' })
  }
  return { confirmed }
}

export function asTerminalTitle(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const title = (value as Record<string, unknown>).title
  if (typeof title !== 'string' || title.trim() === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'title must be a non-empty string' })
  }
  return title
}

/**
 * Read one forwarded queue mutation out of its request body.
 *
 * The shape decides whether a message is edited, deleted or handed to a running
 * turn, so it is validated rather than forwarded as-is: an action this parser
 * cannot name must fail here instead of reaching a switch whose fall-through would
 * remove the user's message. Only the envelope is checked — whether the item is
 * still pending, and whether a steer is allowed, are the owning inbox's answers.
 * @param value - parsed JSON body.
 * @returns the item identity and the action to apply.
 */
export function asQueueMutation(value: unknown): RemoteQueueMutationRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'body must be a JSON object' })
  }
  const body = value as Record<string, unknown>
  const itemId = body.itemId
  if (typeof itemId !== 'string' || itemId === '') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'itemId must name a pending message' })
  }
  const action = body.action
  if (typeof action !== 'object' || action === null || Array.isArray(action)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'action must be an object' })
  }
  const record = action as Record<string, unknown>
  if (record.kind === 'remove' || record.kind === 'steer') {
    return { itemId, action: { kind: record.kind } }
  }
  if (record.kind !== 'edit') {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'action.kind must be edit, remove or steer' })
  }
  if (!Array.isArray(record.content)) {
    throw new RemoteProtocolError({ code: 'request/invalid', message: 'an edit must carry content blocks' })
  }
  const blocks: RemoteQueueTextBlock[] = record.content.map((block: unknown) => {
    if (typeof block !== 'object' || block === null) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'every content block must be an object' })
    }
    const typed = block as Record<string, unknown>
    if (typeof typed.type !== 'string') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: 'every content block must name its type' })
    }
    return typed.text === undefined
      ? { type: typed.type }
      : { type: typed.type, text: String(typed.text) }
  })
  return { itemId, action: { kind: 'edit', content: blocks } }
}
