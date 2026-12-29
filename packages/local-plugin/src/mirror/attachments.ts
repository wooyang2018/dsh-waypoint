/**
 * Attachment forwarding: the bytes a prompt carries out, and the bytes an event
 * carries back in.
 *
 * Two directions of one rule. Outbound, a staged image or file part becomes a
 * `PromptContentPart`, and a file is refused before sending when the remote
 * cannot admit one. Inbound, an event whose payload can carry a reference has
 * its bytes fetched into the local store *before* the projection runs, so the
 * card that renders from that reference finds something there.
 *
 * Both directions lived inside the mirror's state machine, where the only thing
 * they used was the context's attachment store and the hosts service. They are
 * here as functions with those two passed in, so the rule can be read — and
 * argued about — without the 6k-line class around it.
 *
 * @module dsh-waypoint/mirror/attachments
 */

import type { Context } from '@deepseek-ai/cordis'
import type { PromptContentPart, RemoteSessionEvent } from '@dsh-waypoint/protocol'
import { LocalError } from '../errors.ts'
import { isOutdatedAgent } from '../remote/surface-manifest.ts'
import { MAX_FORWARDED_FILE_BYTES, MAX_FORWARDED_FILE_MB } from '../limits.ts'
import { syncRemoteAttachment } from '../remote/attachments.ts'
import type { RemoteHostsService } from '../service.ts'
import { readAllBytes } from './events.ts'
import type { MirrorRuntime } from './types.ts'
import { runBounded } from './util.ts'

/** How many different remote attachments one seed may fetch at once. */
const SEED_ATTACHMENT_CONCURRENCY = 4

/** One attachment reference to pull into the local store before projection. */
interface AttachmentWork {
  readonly kind: 'image' | 'file'
  readonly ref: Parameters<typeof syncRemoteAttachment>[4]
}

/**
 * Event types whose payload can carry an attachment reference.
 *
 * The gate asks "can this event type carry a reference?", not "is it the one
 * type that happens to today". It was the latter, so a remote `read_image`
 * result — whose `tool/result` payload carries an `ImageAttachmentRef` — never
 * had its bytes fetched: the local tool card rendered from the reference, found
 * nothing in the local store, and stayed blank for the life of the Session.
 *
 * `assistant/message` is listed although nothing produces an assistant image
 * reference yet. The cost is one `Array.isArray` check per event; the
 * alternative is a third silent omission the next time an event type gains a
 * reference. The accessor table below is keyed by the same union, so a new
 * member cannot arrive without its content entry.
 */
const ATTACHMENT_BEARING_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result'])

/** The event types {@link ATTACHMENT_BEARING_EVENTS} names. */
type AttachmentBearingEvent = 'user/message' | 'assistant/message' | 'tool/result'

/**
 * Where each attachment-bearing event type keeps its content blocks.
 *
 * Reading the wrong field is indistinguishable from "this event has no
 * attachments", which is why this is a table rather than a guess: a
 * `user/message` *is* the message and keeps `content` on the payload, while an
 * `assistant/message` and a `tool/result` wrap theirs in `message.content`
 * (`SessionEventMap` in `@deepseek-ai/dsh-session`).
 */
const ATTACHMENT_CONTENT: Readonly<Record<AttachmentBearingEvent, (data: unknown) => unknown>> = {
  'user/message': data => eventRecord(data)?.content,
  'assistant/message': data => eventMessageContent(data),
  'tool/result': data => eventMessageContent(data),
}

/** One event payload as a plain record, or undefined when it is not one. */
export function eventRecord(data: unknown): Record<string, unknown> | undefined {
  return typeof data === 'object' && data !== null && !Array.isArray(data)
    ? data as Record<string, unknown>
    : undefined
}

/** `data.message.content` of an event that wraps its blocks in a message. */
export function eventMessageContent(data: unknown): unknown {
  const message = eventRecord(eventRecord(data)?.message)
  return message?.content
}

/**
 * The content blocks one event carries, when its type can carry a reference.
 *
 * Shared by the live and seed paths, and by every member of
 * {@link ATTACHMENT_BEARING_EVENTS}: a type whose payload does not look the way
 * the table expects answers `undefined`, which the caller treats as "nothing to
 * sync" rather than as an error. A shape disagreement must never cost an event
 * its projection.
 *
 * @param type - remote event type.
 * @param data - the event's payload.
 * @returns the blocks, or undefined when this event cannot carry one.
 */
function attachmentEventContent(type: string, data: unknown): readonly unknown[] | undefined {
  if (!ATTACHMENT_BEARING_EVENTS.has(type)) return undefined
  const read = ATTACHMENT_CONTENT[type as AttachmentBearingEvent]
  if (read === undefined) return undefined
  const content = read(data)
  return Array.isArray(content) ? content : undefined
}

/**
 * The attachment store, as the composer and this module read it.
 *
 * Declared structurally rather than imported: the service is reached through
 * `ctx.get('attachments')`, and a test double supplies only these two reads.
 * The write members are optional: the browser upload path needs them to stage
 * a subagent attachment on this machine, and an installation whose store only
 * reads answers that absence as the named service refusal.
 */
export interface AttachmentStore {
  readImage(ref: unknown): Promise<{
    data: Uint8Array
    mediaType?: unknown
    ref?: { mediaType?: unknown; name?: unknown }
  }>
  readFileStream(ref: unknown, signal?: AbortSignal): AsyncIterable<Uint8Array>
  /** Persist one canonical base64 file and answer its content-addressed reference. */
  admitEncodedFile?(input: { readonly data: string; readonly name?: string }): Promise<unknown>
  /** Persist, normalize and validate one batch of images, answering their references in order. */
  saveImages?(
    inputs: readonly { readonly data: Uint8Array; readonly mediaType: string; readonly name?: string }[],
  ): Promise<readonly unknown[]>
  /** Deployment-resolved image policy the upload path validates before saving. */
  readonly imageLimits?: {
    readonly mediaTypes: readonly string[]
    readonly maxImageBytes: number
    readonly maxMessageImageBytes: number
    readonly maxImagesPerMessage: number
  }
}

/**
 * What this module needs from a composition, rather than the composition itself.
 *
 * `prefetchAttachments` and `seedAttachments` are called from `service.ts` for
 * every event, and both only ever hand the context on to `syncRemoteAttachment`,
 * which logs with it. Taking a `Context` forced those two call sites to hold the
 * composition root — for a logger. This is the smallest shape that works, and a
 * real `Context` satisfies it.
 */
export interface AttachmentContext {
  readonly logger: Context['logger']
  get(name: 'attachments'): unknown
}

/** One non-text prompt part, as the local composer staged it. */
interface StagedAttachmentPart {
  readonly attachment: unknown
  readonly name?: string
}

/**
 * Turn one staged image into the part the remote accepts.
 *
 * The store's own `mediaType` wins over the part's, because it is what the bytes
 * actually are; the part's `name` wins over the store's for the same reason a
 * user's filename does.
 * @param part - staged image part.
 * @param store - attachment store holding the bytes.
 * @returns the image part to forward.
 */
export async function forwardImagePart(
  part: StagedAttachmentPart,
  store: AttachmentStore,
): Promise<PromptContentPart> {
  const stored = await store.readImage(part.attachment)
  const mediaType = typeof stored.mediaType === 'string'
    ? stored.mediaType
    : typeof stored.ref?.mediaType === 'string' ? stored.ref.mediaType : undefined
  if (mediaType === undefined) {
    throw new LocalError('request/invalid', 'image attachment carries no media type', {
      retryable: false,
      ui: { key: 'error.mirrorImageMediaTypeMissing' },
    })
  }
  const name = part.name ?? (typeof stored.ref?.name === 'string' ? stored.ref.name : undefined)
  return {
    type: 'image',
    data: Buffer.from(stored.data).toString('base64'),
    mediaType,
    ...name === undefined ? {} : { name },
  }
}

/**
 * Read one staged file's bytes for a forwarded prompt.
 *
 * The single-file cap is enforced here with the limit named, so every route
 * that forwards a file refuses an oversized one before anything crosses. The
 * capability check and identity deduplication belong to the planner, which
 * applies them before calling this.
 * @param attachment - local attachment reference to read.
 * @param store - attachment store holding the bytes.
 * @returns canonical base64 of the exact file bytes.
 * @throws LocalError `request/invalid` with ui `error.mirrorAttachmentTooLarge`.
 */
export async function readForwardedFile(
  attachment: unknown,
  store: AttachmentStore,
): Promise<string> {
  const data = await readAllBytes(
    store.readFileStream(attachment),
    MAX_FORWARDED_FILE_BYTES,
    () => new LocalError(
      'request/invalid',
      `attachment exceeds the ${String(MAX_FORWARDED_FILE_MB)} MB forward limit`,
      {
        retryable: false,
        ui: { key: 'error.mirrorAttachmentTooLarge', params: { limit: MAX_FORWARDED_FILE_MB } },
      },
    ),
  )
  return data.toString('base64')
}

/**
 * Fetch every attachment one event references, before it becomes visible.
 *
 * Prefetch, like `#prefetchChanges` and for a stronger reason: the transcript's
 * image loader is *not* retried. `HistoricalImageCache` drops a failed entry and
 * leaves the picture blank for the life of the Session, so a byte fetch started
 * after the event is visible loses the race permanently. Warming the store
 * before the projection is what makes the image render.
 *
 * A file does not strictly need this — its card renders from the reference's
 * `name` and `bytes` — but fetching it here is what lets the user actually
 * open the attachment, and it reuses the same round trip.
 *
 * Never throws: an unreachable host or a pruned object degrades that one
 * attachment, and losing a whole event over it would be worse than a blank
 * image.
 * @param ctx - context, for the logger.
 * @param hosts - hosts service that fetches the bytes.
 * @param runtime - mirror that will project the event.
 * @param event - the event about to be projected.
 */
export async function prefetchAttachments(
  ctx: AttachmentContext,
  hosts: RemoteHostsService,
  runtime: MirrorRuntime,
  event: RemoteSessionEvent,
): Promise<void> {
  if (!ATTACHMENT_BEARING_EVENTS.has(event.type)) return
  await syncEventAttachments(ctx, hosts, runtime.record.hostId, event)
}

/**
 * Seed-time counterpart of {@link prefetchAttachments}, without a runtime.
 *
 * A seed can carry hundreds of events and many images, and none of its cards are
 * visible until the Session exists. Fetching one attachment after another made
 * opening an image-heavy Session wait out one round trip per object; deduplicating
 * by content-addressed id first also keeps two events citing the same object from
 * racing two downloads before either has published it. All work still finishes
 * before the Session is created.
 */
export async function seedAttachments(
  ctx: AttachmentContext,
  hosts: RemoteHostsService,
  hostId: string,
  events: readonly RemoteSessionEvent[],
): Promise<void> {
  const seen = new Set<string>()
  const work: AttachmentWork[] = []
  for (const event of events) {
    for (const item of attachmentWork(event)) {
      const id = `${item.kind}:${item.ref.attachmentId}`
      if (seen.has(id)) continue
      seen.add(id)
      work.push(item)
    }
  }
  await runBounded(work, SEED_ATTACHMENT_CONCURRENCY, async item => {
    await syncAttachmentItem(ctx, hosts, hostId, item)
  })
}

/**
 * Sync every attachment one event references.
 *
 * Shared by the live stream, the snapshot replay and the seed so the three
 * cannot drift: whichever path makes an event visible must reach the same
 * local store first. Which events are worth looking at is decided by
 * {@link ATTACHMENT_BEARING_EVENTS}, not by a list of types hard-coded here.
 *
 * A missing route is refused by name and propagates, so the arrival path
 * records the event as skipped rather than showing a permanent hole. Other
 * per-object failures (for example a pruned object) are reported and the
 * transcript keeps the event with its metadata.
 * @param ctx - context, for the logger.
 * @param hosts - hosts service that fetches the bytes.
 * @param hostId - host owning the referenced bytes.
 * @param event - candidate event.
 */
async function syncEventAttachments(
  ctx: AttachmentContext,
  hosts: RemoteHostsService,
  hostId: string,
  event: RemoteSessionEvent,
): Promise<void> {
  for (const item of attachmentWork(event)) {
    await syncAttachmentItem(ctx, hosts, hostId, item)
  }
}

/** Every image or file reference one event carries, in content order. */
function attachmentWork(event: RemoteSessionEvent): AttachmentWork[] {
  const content = attachmentEventContent(event.type, event.data)
  if (content === undefined) return []
  const work: AttachmentWork[] = []
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue
    const type = (part as { type?: unknown }).type
    if (type !== 'image' && type !== 'file') continue
    const ref = (part as { attachment?: unknown }).attachment
    if (typeof ref !== 'object' || ref === null) continue
    const attachmentId = (ref as { attachmentId?: unknown }).attachmentId
    if (typeof attachmentId !== 'string') continue
    work.push({
      kind: type,
      // The log's reference travels whole. Rebuilding it from a field list is
      // what made every mirrored image unreadable: the host's store compares
      // `mediaType`, `bytes` and `width`/`height` against the object it read,
      // so the projection's missing fields read there as a corrupt object.
      ref: {
        ...ref as Record<string, unknown>,
        attachmentId,
      } as Parameters<typeof syncRemoteAttachment>[4],
    })
  }
  return work
}

/** Fetch one attachment, keeping the per-object failure policy in one place. */
async function syncAttachmentItem(
  ctx: AttachmentContext,
  hosts: RemoteHostsService,
  hostId: string,
  item: AttachmentWork,
): Promise<void> {
  try {
    await syncRemoteAttachment(ctx, hosts, hostId, item.kind, item.ref)
  } catch (error) {
    // A missing route is not a degraded object: continuing would make the
    // transcript show an event whose bytes can never arrive. Let the named
    // refusal reach the arrival path, which records the event as skipped.
    if (isOutdatedAgent(error)) throw error
    ctx.logger.warn(
      'dsh-waypoint: could not sync attachment %s from %s: %s',
      item.ref.attachmentId,
      hostId,
      String(error),
    )
  }
}
