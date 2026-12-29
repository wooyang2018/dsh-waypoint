/**
 * Route browser uploads and continuation file parts for mirrored subagents.
 *
 * DSH's client refuses two things a mirrored subagent needs: `fileUpload.upload`
 * and `uploadImage` reject a bottom-up upload aimed at an `origin: 'subagent'`
 * Session (`assertOrdinaryAgent` on the local Host), and `Session.prompt`
 * returns `subagent/attachment-invalid` when a continuation carries a `file`
 * part — and its gateway wire type has no `file` arm at all. Neither can be
 * changed upstream without changing native subagent behaviour, so this module
 * routes the two surfaces through the plugin's own host API instead:
 *
 * - **Uploads** aimed at a Session with a subagent address are read to bytes,
 *   checked against the forward file cap, and staged on the local mirror's
 *   attachment store through `host/subagent/attachment`. A `handled: false`
 *   answer means the Session is a native subagent, so the stock upload runs
 *   unchanged.
 * - **Prompts** on a Session with a subagent address that carry `file` parts
 *   register each part's original index and receipt with
 *   `host/subagent/prompt-parts`, strip the parts for the gateway call (which
 *   cannot carry them), and pass the same `requestId` to the stock `prompt`.
 *   The mirror service consumes the association when the continuation reaches
 *   it and inserts each staged upload back at its original position. A native
 *   subagent answers `handled: false` and keeps DSH's own refusal; a registration
 *   failure also falls back to the stock prompt so a file is never silently
 *   dropped.
 *
 * Both services are reached structurally through `ctx.get`/Cordis scopes: this
 * package depends on neither DSH client package, and a composition without them
 * simply never installs. Every shape is probed before patching; a service whose
 * shape does not match the one this module understands logs a warning and stays
 * inactive rather than breaking the stock path. Patches sit on the raw objects
 * behind Cordis's traceable proxies (the symbol Cordis itself uses to expose
 * them) and are restored by the effect disposer.
 *
 * @module dsh-waypoint/client/subagent-attachments
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SubagentPromptPartPosition } from '../host-api/contract.ts'
import { MAX_FORWARDED_FILE_BYTES, MAX_FORWARDED_FILE_MB } from '../forward-limits.ts'
import { RemoteUiError, type HostsApi } from './api.ts'

/** The symbol Cordis uses to expose the real service behind its traceable proxy. */
const ORIGINAL_SYMBOL = Symbol.for('cordis.original')

/** Marks the sessions service whose `prompt` prototype has been wrapped. */
const SESSIONS_MARKER = Symbol.for('dsh-waypoint.subagent-attachments.sessions')

/** Marks the fileUpload service whose upload methods have been wrapped. */
const UPLOAD_MARKER = Symbol.for('dsh-waypoint.subagent-attachments.uploads')

/** The stock failure shape the upload and prompt verbs branch on. */
interface RemoteFailureShape {
  readonly code: string
  readonly message: string
  readonly details: Record<string, unknown>
  readonly ui?: unknown
}

/** A `RemoteResult` as the stock verbs answer it. */
type ResultShape<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RemoteFailureShape }

/** One staged upload receipt position, as the host API records it. */
type StagedPosition = SubagentPromptPartPosition

/** A byte-progress observer, when the caller passed one. */
type ProgressCallback = (progress: { readonly loaded: number; readonly total?: number }) => void

/**
 * The `sessions` service slice this module reads and hooks.
 *
 * Structural, because `@deepseek-ai/dsh-api-session-controller` is an optional
 * peer and only the few members below are used. `subagentAddress` answers
 * whether a Session is a subagent; `retain`/`retainAgentScope` return references
 * whose `binding.session` is one concrete Session instance, which is how the
 * shared prototype is reached.
 */
interface SessionsCarrier extends Record<string, unknown> {
  subagentAddress?(id: string): unknown
  retain?(target: unknown, options: unknown): unknown
  retainAgentScope?(id: unknown): unknown
  binding?(id: string): unknown
  list?: { getSnapshot?(): unknown }
}

/**
 * The `fileUpload` service slice this module replaces.
 *
 * `upload` and `uploadImage` answer `RemoteResult`-shaped values; the wrapper
 * preserves every argument position so a fallback call reaches the stock
 * implementation with the same shape.
 */
interface FileUploadCarrier extends Record<string, unknown> {
  upload?(...args: unknown[]): Promise<unknown>
  uploadImage?(...args: unknown[]): Promise<unknown>
}

/** A Session instance as far as the prompt wrapper reads it. */
interface PromptingSession {
  readonly sessionId?: unknown
  prompt?(...args: unknown[]): Promise<unknown>
}

/** What `readUploadBytes` answers. */
type ReadBytes =
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'tooLarge'; readonly bytes: number }
  | {
    readonly kind: 'ok'
    readonly bytes: Uint8Array
    readonly total: number
    readonly chunks?: readonly Uint8Array[]
  }

/** Whether a value is a plain object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The raw service object behind a Cordis traceable proxy, when there is one. */
function unwrapObject(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  const original = (value as Record<symbol, unknown>)[ORIGINAL_SYMBOL]
  if (isRecord(original)) return original
  return value
}

/** Log that the bridge stays inactive and name why. */
function warnInactive(reason: string): void {
  console.warn(`dsh-waypoint: subagent attachments inactive: ${reason}`)
}

/** Claim one service so two installs never wrap the same methods twice. */
function claimInstall(target: Record<string, unknown>, marker: symbol): boolean {
  if ((target as Record<PropertyKey, unknown>)[marker] === true) return false
  try {
    Object.defineProperty(target, marker, {
      configurable: true,
      enumerable: false,
      writable: true,
      value: true,
    })
    return true
  } catch {
    return false
  }
}

/** Release one service claim on dispose, so a later mount may install again. */
function releaseInstall(target: Record<string, unknown>, marker: symbol): void {
  try {
    Reflect.deleteProperty(target, marker)
  } catch {
    // The service is already gone or frozen; nothing to restore.
  }
}

/**
 * Replace one method on a raw service object and give back its restore.
 *
 * Works for both own properties and class prototype methods: when the name is
 * inherited, the patch becomes an own property and the restore deletes it so
 * the prototype method is visible again.
 */
function replaceMethod(
  target: Record<string, unknown>,
  name: string,
  replacement: (...args: unknown[]) => unknown,
): (() => void) | undefined {
  const current = target[name]
  if (typeof current !== 'function') return undefined
  const original = Object.getOwnPropertyDescriptor(target, name)
  try {
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: original?.enumerable ?? false,
      writable: true,
      value: replacement,
    })
  } catch {
    return undefined
  }
  return () => {
    if (Object.getOwnPropertyDescriptor(target, name)?.value !== replacement) return
    if (original === undefined) Reflect.deleteProperty(target, name)
    else Object.defineProperty(target, name, original)
  }
}

/** The Session id in the argument position a stock method carries it in. */
function sessionIdOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Whether `sessions.subagentAddress` names this Session as a subagent child. */
function hasSubagentAddress(sessions: SessionsCarrier, sessionId: string): boolean {
  const lookup = sessions.subagentAddress
  if (typeof lookup !== 'function') return false
  try {
    return lookup.call(sessions, sessionId) !== undefined
  } catch {
    return false
  }
}

/** A caller-provided AbortSignal, or undefined when the argument is not one. */
function abortSignalOf(value: unknown): AbortSignal | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return typeof (value as { aborted?: unknown }).aborted === 'boolean' ? value as AbortSignal : undefined
}

/** A caller-provided progress observer, or undefined. */
function progressCallbackOf(value: unknown): ProgressCallback | undefined {
  return typeof value === 'function' ? value as ProgressCallback : undefined
}

/** The AbortError a browser rejects an aborted upload with. */
function abortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

/** Whether a value is a Blob, tolerating a test environment without Blob. */
function isBlob(value: unknown): value is Blob {
  return typeof Blob !== 'undefined' && value instanceof Blob
}

/** Whether a value is a byte ReadableStream, tolerating a test environment without it. */
function isByteStream(value: unknown): value is ReadableStream<Uint8Array> {
  return typeof ReadableStream !== 'undefined' && value instanceof ReadableStream
}

/**
 * Read one browser upload input to bytes, keeping what a fallback needs.
 *
 * Streams are read chunk by chunk with the cap checked as bytes arrive, so an
 * oversized stream is cancelled before the whole body is buffered. The chunks
 * are kept so a `handled: false` fallback can replay a fresh stream into the
 * stock upload — a consumed stream cannot be reused.
 *
 * @throws the signal reason when aborted, or a read error the transport raised.
 */
async function readUploadBytes(data: unknown, limitBytes: number, signal: AbortSignal | undefined): Promise<ReadBytes> {
  if (data instanceof Uint8Array) {
    if (data.byteLength > limitBytes) return { kind: 'tooLarge', bytes: data.byteLength }
    return { kind: 'ok', bytes: data, total: data.byteLength }
  }
  if (isBlob(data)) {
    if (data.size > limitBytes) return { kind: 'tooLarge', bytes: data.size }
    const bytes = new Uint8Array(await data.arrayBuffer())
    if (bytes.byteLength > limitBytes) return { kind: 'tooLarge', bytes: bytes.byteLength }
    return { kind: 'ok', bytes, total: data.size }
  }
  if (isByteStream(data)) {
    const reader = data.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        if (signal?.aborted === true) {
          await reader.cancel(signal.reason).catch(() => {})
          throw signal.reason ?? abortError()
        }
        const item = await reader.read()
        if (item.done) break
        const chunk: unknown = item.value
        if (!(chunk instanceof Uint8Array)) {
          await reader.cancel().catch(() => {})
          throw new TypeError('background upload stream produced a non-Uint8Array chunk')
        }
        total += chunk.byteLength
        if (total > limitBytes) {
          await reader.cancel().catch(() => {})
          return { kind: 'tooLarge', bytes: total }
        }
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock()
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { kind: 'ok', bytes, total, chunks }
  }
  return { kind: 'unsupported' }
}

/** Replay collected stream chunks for a stock-upload fallback. */
function replayStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

/** Canonical base64 of exact bytes, chunked so large files do not overflow the call stack. */
function encodeBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    const slice = bytes.subarray(offset, offset + CHUNK)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

/** Turn a thrown host-API or transport failure into the stock failure branch. */
function failureFrom(error: unknown): RemoteFailureShape {
  if (error instanceof RemoteUiError) {
    return {
      code: error.code,
      message: error.message,
      details: error.details,
      ...error.ui === undefined ? {} : { ui: error.ui },
    }
  }
  return {
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  }
}

/** The refusal for an upload larger than the single-file forward cap. */
function tooLargeFailure(bytes: number): ResultShape<never> {
  return {
    ok: false,
    error: {
      code: 'request/invalid',
      message: `attachment exceeds the ${String(MAX_FORWARDED_FILE_MB)} MB forward limit`,
      details: {
        limit: MAX_FORWARDED_FILE_MB,
        limitBytes: MAX_FORWARDED_FILE_BYTES,
        bytes,
      },
      ui: { key: 'error.mirrorAttachmentTooLarge', params: { limit: MAX_FORWARDED_FILE_MB } },
    },
  }
}

/** The result of staging one upload, or a fallback to the stock method. */
type StageOutcome =
  | { readonly fallback: true; readonly data: unknown }
  | { readonly fallback: false; readonly result: ResultShape<unknown> }

/**
 * Stage one subagent upload through the host API, falling back when it is not a mirror.
 *
 * @param kind - `file` or `image`; selects which host store method runs.
 * @param api - host API carrying `host/subagent/attachment`.
 * @param sessionId - Session the stock upload was addressed to.
 * @param data - raw upload body (Blob, bytes or byte stream).
 * @param name - optional display name.
 * @param mediaType - image media type, ignored for a file.
 * @param signal - optional cancellation.
 * @param onProgress - optional progress observer.
 */
async function stageSubagentUpload(
  kind: 'file' | 'image',
  api: HostsApi,
  sessionId: string,
  data: unknown,
  name: string | undefined,
  mediaType: string | undefined,
  signal: AbortSignal | undefined,
  onProgress: ProgressCallback | undefined,
): Promise<StageOutcome> {
  const read = await readUploadBytes(data, MAX_FORWARDED_FILE_BYTES, signal)
  if (read.kind === 'unsupported') return { fallback: true, data }
  if (read.kind === 'tooLarge') return { fallback: false, result: tooLargeFailure(read.bytes) }
  onProgress?.({ loaded: read.total, total: read.total })
  let staged: Awaited<ReturnType<HostsApi['stageSubagentAttachment']>>
  try {
    staged = await api.stageSubagentAttachment(
      sessionId,
      kind,
      encodeBase64(read.bytes),
      name,
      kind === 'image' ? mediaType : undefined,
    )
  } catch (error) {
    return { fallback: false, result: { ok: false, error: failureFrom(error) } }
  }
  if (!staged.handled) {
    const replay = read.chunks === undefined ? data : replayStream(read.chunks)
    return { fallback: true, data: replay }
  }
  return {
    fallback: false,
    result: {
      ok: true,
      value: kind === 'image'
        ? { receiptId: staged.value.receiptId, image: staged.value.image }
        : { receiptId: staged.value.receiptId, file: staged.value.file },
    },
  }
}

/**
 * Wrap `fileUpload.upload` and `fileUpload.uploadImage` for mirrored subagents.
 *
 * @param sessionsService - the `sessions` service (raw or Cordis proxy).
 * @param fileUploadService - the `fileUpload` service (raw or Cordis proxy).
 * @param api - host API carrying `host/subagent/attachment`.
 * @returns a disposer restoring the stock methods, or a no-op when the
 *   services are absent or shaped differently.
 */
export function installSubagentUploadBridge(
  sessionsService: unknown,
  fileUploadService: unknown,
  api: HostsApi,
): () => void {
  const sessions = unwrapObject(sessionsService) as SessionsCarrier | undefined
  const fileUpload = unwrapObject(fileUploadService) as FileUploadCarrier | undefined
  if (sessions === undefined || typeof sessions.subagentAddress !== 'function') {
    warnInactive('the sessions service does not expose subagentAddress')
    return () => {}
  }
  if (fileUpload === undefined) return () => {}
  const hasUpload = typeof fileUpload.upload === 'function'
  const hasUploadImage = typeof fileUpload.uploadImage === 'function'
  if (!hasUpload && !hasUploadImage) {
    warnInactive('the fileUpload service exposes neither upload nor uploadImage')
    return () => {}
  }
  if (!claimInstall(fileUpload, UPLOAD_MARKER)) return () => {}
  const restores: Array<() => void> = []

  if (hasUpload) {
    const original = (fileUpload.upload as (...args: unknown[]) => Promise<unknown>).bind(fileUpload)
    const replacement = async (...args: unknown[]): Promise<unknown> => {
      const sessionId = sessionIdOf(args[0])
      if (sessionId === undefined || !hasSubagentAddress(sessions, sessionId)) return original(...args)
      const name = typeof args[2] === 'string' ? args[2] : undefined
      const staged = await stageSubagentUpload(
        'file',
        api,
        sessionId,
        args[1],
        name,
        undefined,
        abortSignalOf(args[3]),
        progressCallbackOf(args[4]),
      )
      if (!staged.fallback) return staged.result
      const forwarded = [...args]
      forwarded[1] = staged.data
      return original(...forwarded)
    }
    const restore = replaceMethod(fileUpload, 'upload', replacement)
    if (restore !== undefined) restores.push(restore)
  }

  if (hasUploadImage) {
    const original = (fileUpload.uploadImage as (...args: unknown[]) => Promise<unknown>).bind(fileUpload)
    const replacement = async (...args: unknown[]): Promise<unknown> => {
      const sessionId = sessionIdOf(args[0])
      if (sessionId === undefined || !hasSubagentAddress(sessions, sessionId)) return original(...args)
      const mediaType = typeof args[2] === 'string' ? args[2] : undefined
      const name = typeof args[3] === 'string' ? args[3] : undefined
      const staged = await stageSubagentUpload(
        'image',
        api,
        sessionId,
        args[1],
        name,
        mediaType,
        abortSignalOf(args[4]),
        progressCallbackOf(args[5]),
      )
      if (!staged.fallback) return staged.result
      const forwarded = [...args]
      forwarded[1] = staged.data
      return original(...forwarded)
    }
    const restore = replaceMethod(fileUpload, 'uploadImage', replacement)
    if (restore !== undefined) restores.push(restore)
  }

  if (restores.length === 0) {
    releaseInstall(fileUpload, UPLOAD_MARKER)
    return () => {}
  }
  return () => {
    for (const restore of restores.reverse()) restore()
    releaseInstall(fileUpload, UPLOAD_MARKER)
  }
}

/** A UUID request identity, branded only by convention on the wire. */
function randomRequestId(): string {
  const source = globalThis.crypto as { randomUUID?: () => string } | undefined
  if (source !== undefined && typeof source.randomUUID === 'function') return source.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => {
    const value = Math.floor(Math.random() * 16)
    return (char === 'x' ? value : (value & 0x3) | 0x8).toString(16)
  })
}

/** Drop one staged association after a failed stock prompt, best effort. */
async function discardStagedParts(api: HostsApi, sessionId: string, requestId: string): Promise<void> {
  try {
    await api.discardSubagentPromptParts(sessionId, requestId)
  } catch {
    // The Host may already have consumed the association when the prompt failed.
  }
}

/**
 * Run one stock `Session.prompt`, routing its `file` parts through staging.
 *
 * @param session - the Session instance the method was called on.
 * @param args - the original `prompt(...)` arguments.
 * @param originalPrompt - the stock method this wrapper replaced.
 * @param sessions - raw `sessions` service, for the subagent-address gate.
 * @param api - host API carrying `host/subagent/prompt-parts`.
 * @returns the stock result, or the association-cleanup fallback.
 */
async function promptWithStagedFiles(
  session: PromptingSession,
  args: readonly unknown[],
  originalPrompt: (this: unknown, ...args: unknown[]) => Promise<unknown>,
  sessions: SessionsCarrier,
  api: HostsApi,
): Promise<unknown> {
  const passThrough = (): Promise<unknown> => originalPrompt.apply(session, [...args])
  const content = args[0]
  const sessionId = sessionIdOf(session.sessionId)
  if (sessionId === undefined || !Array.isArray(content)) return passThrough()
  if (!hasSubagentAddress(sessions, sessionId)) return passThrough()
  const files: StagedPosition[] = []
  for (let index = 0; index < content.length; index += 1) {
    const part: unknown = content[index]
    if (!isRecord(part) || part.type !== 'file') continue
    const receiptId = part.receiptId
    if (typeof receiptId !== 'string' || receiptId === '') continue
    files.push({ index, receiptId })
  }
  if (files.length === 0) return passThrough()
  const suppliedId = args[3]
  const requestId = typeof suppliedId === 'string' && suppliedId !== '' ? suppliedId : randomRequestId()
  let handled = false
  try {
    const associated = await api.associateSubagentPromptParts(sessionId, requestId, files)
    handled = associated.handled === true
  } catch {
    handled = false
  }
  if (!handled) return passThrough()
  const stripped: unknown[] = []
  let fileCursor = 0
  for (let index = 0; index < content.length; index += 1) {
    const next = files[fileCursor]
    if (next !== undefined && next.index === index) {
      fileCursor += 1
      continue
    }
    stripped.push(content[index])
  }
  const stagedContent: unknown[] = stripped.length > 0 ? stripped : [{ type: 'text', text: '' }]
  const promptArgs = [stagedContent, args[1], args[2], requestId]
  let result: unknown
  try {
    result = await originalPrompt.apply(session, promptArgs)
  } catch (error) {
    await discardStagedParts(api, sessionId, requestId)
    throw error
  }
  if (!isRecord(result) || result.ok !== true) {
    await discardStagedParts(api, sessionId, requestId)
  }
  return result
}

/**
 * Install the prompt wrapper on the Session prototype once an instance is seen.
 *
 * DSH's `Session` class is not exported, so the wrapper is installed on the
 * prototype of the first concrete Session instance observed. That one patch
 * covers every Session the client creates later as well as any that already
 * existed, and the gate inside the wrapper (`subagentAddress` plus a `file`
 * part) keeps every other prompt on the stock path.
 */
function patchSessionPrototype(
  session: unknown,
  sessions: SessionsCarrier,
  api: HostsApi,
): (() => void) | undefined {
  if (!isRecord(session) || typeof session.prompt !== 'function') return undefined
  let owner: object | null = Object.getPrototypeOf(session) as object | null
  let descriptor: PropertyDescriptor | undefined
  while (owner !== null && owner !== Object.prototype) {
    const found: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(owner, 'prompt')
    if (found !== undefined && typeof found.value === 'function') {
      descriptor = found
      break
    }
    owner = Object.getPrototypeOf(owner) as object | null
  }
  if (owner === null || descriptor === undefined || descriptor.configurable === false) return undefined
  const originalPrompt = descriptor.value as (this: unknown, ...args: unknown[]) => Promise<unknown>
  const wrapped = function (this: PromptingSession, ...args: unknown[]): Promise<unknown> {
    return promptWithStagedFiles(this, args, originalPrompt, sessions, api)
  }
  try {
    Object.defineProperty(owner, 'prompt', {
      configurable: true,
      enumerable: descriptor.enumerable ?? false,
      writable: true,
      value: wrapped,
    })
  } catch {
    return undefined
  }
  return () => {
    if (Object.getOwnPropertyDescriptor(owner, 'prompt')?.value !== wrapped) return
    Object.defineProperty(owner, 'prompt', descriptor)
  }
}

/** Read a Session instance off one `SessionReference`, ignoring a released one. */
function sessionOfReference(reference: unknown): unknown {
  if (!isRecord(reference)) return undefined
  try {
    const binding = reference.binding
    if (isRecord(binding)) return binding.session
  } catch {
    // A released reference throws on `binding`; nothing left to observe.
  }
  return undefined
}

/** Concrete Sessions already materialized in the client, if the service lists them. */
function materializedSessions(sessions: SessionsCarrier): unknown[] {
  const found: unknown[] = []
  const binding = sessions.binding
  if (typeof binding !== 'function') return found
  const ids = new Set<string>()
  const list = sessions.list
  if (list !== undefined && typeof list.getSnapshot === 'function') {
    try {
      const snapshot = list.getSnapshot()
      if (isRecord(snapshot)) {
        const rawIds = snapshot.ids
        if (Array.isArray(rawIds)) {
          for (const id of rawIds) if (typeof id === 'string') ids.add(id)
        }
        const byId = snapshot.byId
        if (isRecord(byId)) {
          for (const id of Object.keys(byId)) ids.add(id)
        }
      }
    } catch {
      // A snapshot that cannot be read simply yields no ids.
    }
  }
  for (const id of ids) {
    try {
      const record = binding.call(sessions, id)
      if (isRecord(record)) {
        const session = record.session
        if (session !== undefined) found.push(session)
      }
    } catch {
      // No live binding for this id.
    }
  }
  return found
}

/**
 * Wrap the client `Session.prompt` for continuation `file` parts.
 *
 * Replaces the shared prototype's `prompt` once one Session instance is
 * observed — immediately for a materialized Session the `sessions` service can
 * name, or synchronously inside the wrapper around `retain`/`retainAgentScope`
 * for the first reference that creates one.
 *
 * @param sessionsService - the `sessions` service (raw or Cordis proxy).
 * @param api - host API carrying `host/subagent/prompt-parts`.
 * @returns a disposer restoring the prototype and the reference hooks, or a
 *   no-op when the service is absent or shaped differently.
 */
export function installSubagentPromptBridge(sessionsService: unknown, api: HostsApi): () => void {
  const sessions = unwrapObject(sessionsService) as SessionsCarrier | undefined
  if (sessions === undefined) return () => {}
  if (typeof sessions.subagentAddress !== 'function') {
    warnInactive('the sessions service does not expose subagentAddress')
    return () => {}
  }
  if (!claimInstall(sessions, SESSIONS_MARKER)) return () => {}
  const restores: Array<() => void> = []
  let installed = false
  const installFrom = (session: unknown): void => {
    if (installed) return
    const restore = patchSessionPrototype(session, sessions, api)
    if (restore === undefined) return
    installed = true
    restores.push(restore)
  }
  for (const session of materializedSessions(sessions)) installFrom(session)
  if (!installed) {
    if (typeof sessions.retain === 'function') {
      const original = sessions.retain
      const restore = replaceMethod(sessions, 'retain', (...args: unknown[]) => {
        const reference = original.call(sessions, args[0], args[1])
        installFrom(sessionOfReference(reference))
        return reference
      })
      if (restore !== undefined) restores.push(restore)
    }
    if (typeof sessions.retainAgentScope === 'function') {
      const original = sessions.retainAgentScope
      const restore = replaceMethod(sessions, 'retainAgentScope', (...args: unknown[]) => {
        const reference = original.call(sessions, args[0])
        installFrom(sessionOfReference(reference))
        return reference
      })
      if (restore !== undefined) restores.push(restore)
    }
  }
  if (restores.length === 0) {
    warnInactive('the sessions service exposes no way to observe a materialized Session')
    releaseInstall(sessions, SESSIONS_MARKER)
    return () => {}
  }
  return () => {
    for (const restore of restores.reverse()) restore()
    releaseInstall(sessions, SESSIONS_MARKER)
  }
}

/**
 * Read one service off a scoped `inject` context.
 *
 * Real Cordis exposes an injected service as a property on the scope; some
 * test contexts expose only a `get`. Both are accepted, and a scope that has
 * neither answers `undefined` so an older or partial composition stays silent.
 */
function scopeService(scope: unknown, name: string): unknown {
  const record = scope as Record<string, unknown>
  const direct = record[name]
  if (direct !== undefined) return direct
  const getter = record.get
  return typeof getter === 'function' ? (getter as (key: string) => unknown).call(scope, name) : undefined
}

/**
 * Install both subagent attachment bridges once per client mount.
 *
 * Each bridge waits on the optional services it needs through a scoped
 * `inject`, so a composition without `sessions` or `fileUpload` never mounts
 * it and Cordis never throws for reading a service this plugin did not declare.
 *
 * @param ctx - browser context carrying the optional services.
 * @param api - host API carrying the three `host/subagent/*` endpoints.
 */
export function installSubagentAttachments(ctx: Context, api: HostsApi): void {
  ctx.inject(['sessions'], scope => {
    const sessions = scopeService(scope, 'sessions')
    if (sessions === undefined) return
    scope.effect(
      () => installSubagentPromptBridge(sessions, api),
      'dsh-waypoint: mirrored subagent prompt files',
    )
  })
  ctx.inject(['sessions', 'fileUpload'], scope => {
    const sessions = scopeService(scope, 'sessions')
    const fileUpload = scopeService(scope, 'fileUpload')
    if (sessions === undefined || fileUpload === undefined) return
    scope.effect(
      () => installSubagentUploadBridge(sessions, fileUpload, api),
      'dsh-waypoint: mirrored subagent uploads',
    )
  })
}
