/**
 * One content plan for every route that forwards a prompt to a host.
 *
 * A mirrored Session has three ways a prompt leaves this machine: a top-level
 * prompt on the mirrored Session, a subagent start, and a subagent continuation.
 * Each used to read its parts in its own loop, so the three drifted: the start
 * route did not resolve local `@` references, the continuation route refused a
 * file, and a browser-shaped image only reached one of them. This module is
 * the one traversal all three share; a route supplies only what genuinely
 * differs — its capability names, the operation it names in a refusal, and how
 * a local `@` reference or a staged receipt is resolved.
 *
 * Input is the superset of shapes the three routes receive:
 *
 * - `text` — handed to the route's `@` resolver, empty text dropped.
 * - `image` — either an encoded browser image (`data` plus `mediaType`) or a
 *   local attachment reference to read from the attachment store.
 * - `file` — verbatim encoded bytes (`data`), a local attachment reference, or
 *   a staged upload receipt (`receiptId`).
 *
 * Output is the protocol's wire shape, in prompt order. Attachment identities
 * are deduplicated across a single plan, so one object is never carried twice,
 * and the assembled body is checked against the remote prompt byte cap once at
 * the end.
 *
 * @module dsh-waypoint/mirror/content-plan
 */

import type { AgentCapability, PromptFilePart } from '@dsh-waypoint/protocol'
import { assertForwardedPromptBudget } from '../limits.ts'
import { LocalError } from '../errors.ts'
import { outdatedAgent } from '../remote/surface-manifest.ts'
import type { AttachmentStore } from './attachments.ts'
import { forwardImagePart, readForwardedFile } from './attachments.ts'
import { attachmentIdentity } from './events.ts'

/** One input part, wide enough for every route's shape. */
export interface PromptPlanInputPart {
  readonly type: string
  readonly text?: unknown
  readonly attachment?: unknown
  readonly name?: unknown
  readonly data?: unknown
  readonly mediaType?: unknown
  readonly receiptId?: unknown
}

/** One part after planning: the wire shape every remote prompt route accepts. */
export type PlannedPromptPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mediaType: string; readonly name?: string }
  | { readonly type: 'file'; readonly data: string; readonly name?: string }

/** A staged upload this machine still holds, as a receipt resolves to it. */
export interface PlannedStagedAttachment {
  readonly type: 'file' | 'image'
  readonly attachment: unknown
  readonly name?: string
}

/** What one route answers while the shared traversal runs. */
export interface PromptPlanStrategy {
  /** Capability a host needs before a `file` part (or an `@` reference) may cross. */
  readonly fileCapability: AgentCapability
  /** Additional capability an `image` part needs; omitted when the route needs none. */
  readonly imageCapability?: AgentCapability
  /** Operation named in an outdated-agent refusal. */
  readonly operation: string
  /** Host the prompt is going to, named in an outdated-agent refusal. */
  readonly hostId: string
  /** Local Session the refusal is reported against. */
  readonly localSessionId: string
  /** Whether the owning host advertises one capability. */
  readonly supports: (capability: AgentCapability) => boolean
  /** Local attachment store, absent on an installation that composes none. */
  readonly store: AttachmentStore | undefined
  /**
   * Rewrites one text part: local `@` references become file parts and the
   * reference tokens become display placeholders. Absent when the route has no
   * runtime context to resolve against, in which case text travels unchanged.
   */
  readonly resolveText?: (
    text: string,
    forwarded: Set<string>,
  ) => Promise<{ readonly text: string; readonly files: readonly PromptFilePart[] }>
  /** Resolves one staged receipt to the attachment this machine holds. */
  readonly resolveReceipt?: (receiptId: string) => Promise<PlannedStagedAttachment | undefined>
}

/**
 * Plan one prompt's wire content for a host.
 *
 * Capability checks run before a file or image is read, so a host that cannot
 * admit an attachment fails with the reinstall sentence rather than after
 * spending the read. A route with no attachment store fails read-shaped parts
 * with the named local-service refusal instead of letting the read throw.
 *
 * @param input - parts as the route received them, in prompt order.
 * @param strategy - what this route checks and resolves.
 * @returns the wire parts, in prompt order, under the prompt byte budget.
 * @throws LocalError for an incapable host, an unreadable or oversized
 *   attachment, an unknown part kind, or a receipt that names nothing staged.
 */
export async function planPromptContent(
  input: readonly PromptPlanInputPart[],
  strategy: PromptPlanStrategy,
): Promise<PlannedPromptPart[]> {
  const content: PlannedPromptPart[] = []
  /** Object ids already carried by this prompt, so one attachment crosses once. */
  const forwarded = new Set<string>()
  for (const part of input) {
    if (part.type === 'text') {
      const text = typeof part.text === 'string' ? part.text : ''
      const resolved = strategy.resolveText === undefined
        ? { text, files: [] }
        : await strategy.resolveText(text, forwarded)
      if (resolved.text !== '') content.push({ type: 'text', text: resolved.text })
      for (const file of resolved.files) {
        content.push({
          type: 'file',
          data: file.data,
          ...file.name === undefined ? {} : { name: file.name },
        })
      }
      continue
    }
    if (part.type === 'image') {
      if (strategy.imageCapability !== undefined && !strategy.supports(strategy.imageCapability)) {
        throw outdatedAgent(strategy.operation, strategy.hostId, strategy.localSessionId)
      }
      const encoded = encodedImagePart(part)
      if (encoded !== undefined) {
        content.push(encoded)
        continue
      }
      if (part.attachment === undefined) {
        throw new LocalError('request/invalid', `${strategy.operation}: an image part carries no attachment`, {
          retryable: false,
          ui: { key: 'error.mirrorAttachmentNotStaged' },
        })
      }
      const planned = await planImageAttachment(part.attachment, nameOf(part), forwarded, strategy)
      if (planned !== undefined) content.push(planned)
      continue
    }
    if (part.type === 'file') {
      if (!strategy.supports(strategy.fileCapability)) {
        throw outdatedAgent(strategy.operation, strategy.hostId, strategy.localSessionId)
      }
      if (typeof part.data === 'string' && part.data !== '') {
        const name = nameOf(part)
        content.push({ type: 'file', data: part.data, ...name === undefined ? {} : { name } })
        continue
      }
      if (part.attachment !== undefined) {
        const planned = await planFileAttachment(part.attachment, nameOf(part), forwarded, strategy)
        if (planned !== undefined) content.push(planned)
        continue
      }
      if (typeof part.receiptId === 'string' && part.receiptId !== '') {
        const resolved = strategy.resolveReceipt === undefined
          ? undefined
          : await strategy.resolveReceipt(part.receiptId)
        if (resolved === undefined) {
          throw new LocalError(
            'request/invalid',
            `${strategy.operation}: the file receipt names no upload staged on this machine`,
            { retryable: false, ui: { key: 'error.mirrorAttachmentNotStaged' } },
          )
        }
        const name = nameOf(part) ?? resolved.name
        const planned = resolved.type === 'image'
          ? await planImageAttachment(resolved.attachment, name, forwarded, strategy)
          : await planFileAttachment(resolved.attachment, name, forwarded, strategy)
        if (planned !== undefined) content.push(planned)
        continue
      }
      throw new LocalError('request/invalid', `${strategy.operation}: a file part carries no attachment`, {
        retryable: false,
        ui: { key: 'error.mirrorAttachmentNotStaged' },
      })
    }
    throw new LocalError(
      'mirror/unsupported',
      `${strategy.operation}: a mirrored Session can forward text, file and image parts; `
        + `a ${part.type} part has no admission path on the host`,
      { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
    )
  }
  assertForwardedPromptBudget(content)
  return content
}

/** The display name a part carries, when it is a string. */
function nameOf(part: PromptPlanInputPart): string | undefined {
  return typeof part.name === 'string' ? part.name : undefined
}

/**
 * One image already encoded by the browser, or undefined when the part is not
 * that shape (no usable media type, so it must be a staged attachment instead).
 */
function encodedImagePart(part: PromptPlanInputPart): PlannedPromptPart | undefined {
  if (typeof part.data !== 'string' || part.data === '') return undefined
  if (typeof part.mediaType !== 'string' || part.mediaType === '') return undefined
  const name = nameOf(part)
  return {
    type: 'image',
    data: part.data,
    mediaType: part.mediaType,
    ...name === undefined ? {} : { name },
  }
}

/** Read one staged image into wire bytes, once per attachment identity. */
async function planImageAttachment(
  attachment: unknown,
  name: string | undefined,
  forwarded: Set<string>,
  strategy: PromptPlanStrategy,
): Promise<PlannedPromptPart | undefined> {
  const identity = attachmentIdentity(attachment)
  if (identity !== undefined && forwarded.has(identity)) return undefined
  const store = requireAttachmentStore(strategy.store)
  const image = await forwardImagePart(
    { attachment, ...name === undefined ? {} : { name } },
    store,
  )
  if (image.type !== 'image') {
    throw new LocalError(
      'mirror/unsupported',
      `${strategy.operation}: the local attachment store answered a non-image part`,
      { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
    )
  }
  if (identity !== undefined) forwarded.add(identity)
  return image
}

/** Read one staged file into wire bytes, once per attachment identity. */
async function planFileAttachment(
  attachment: unknown,
  name: string | undefined,
  forwarded: Set<string>,
  strategy: PromptPlanStrategy,
): Promise<PlannedPromptPart | undefined> {
  const identity = attachmentIdentity(attachment)
  if (identity !== undefined && forwarded.has(identity)) return undefined
  const store = requireAttachmentStore(strategy.store)
  const resolvedName = name
    ?? (typeof (attachment as { name?: unknown }).name === 'string'
      ? (attachment as { name: string }).name
      : undefined)
  const data = await readForwardedFile(attachment, store)
  if (identity !== undefined) forwarded.add(identity)
  return {
    type: 'file',
    data,
    ...resolvedName === undefined ? {} : { name: resolvedName },
  }
}

/** The attachment store, or the named refusal for an installation that has none. */
function requireAttachmentStore(store: AttachmentStore | undefined): AttachmentStore {
  if (store === undefined) {
    throw new LocalError('mirror/attachments-unavailable', 'this installation composes no attachment service', {
      retryable: false,
      ui: { key: 'error.mirrorAttachmentServiceUnavailable' },
    })
  }
  return store
}
