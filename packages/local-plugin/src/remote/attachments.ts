/**
 * Reverse attachment synchronization for mirrored Sessions.
 *
 * A mirrored Session replays a remote event log, and that log carries durable
 * attachment references: `{ attachmentId: 'sha256:<64 hex>', mediaType, bytes,
 * width, height }` for an image, `{ attachmentId, name, bytes }` for a file.
 * Those ids are content-addressed digests of bytes that live only on the remote
 * host, so a reference alone is never enough to display anything.
 *
 * The reference travels exactly as the log carries it. It is never rebuilt from
 * a field list: the host's attachment store compares `mediaType`, `bytes` and
 * `width`/`height` against the object it just read and answers any disagreement
 * with `ATTACHMENT_CORRUPT`, so a projection that dropped a field would make
 * every image unreadable — which is exactly what a four-field rebuild did, and
 * why every mirrored image stayed blank while the host card claimed a corrupt
 * attachment on a perfectly healthy host.
 *
 * The two kinds need different treatment, for a reason worth stating because it
 * decides the implementation:
 *
 * - A **file** only feeds a card. The transcript renders `name` and `bytes` and
 *   never reads the payload, so a missing object is invisible. Copying the bytes
 *   in makes the attachment downloadable and lets a later prompt carry it.
 *   Files are stored verbatim, so `saveFile` on identical bytes returns the
 *   identical id — the local copy lands under the remote's reference with no
 *   mapping table and no second index.
 * - An **image** *is* its bytes. The transcript asks `readImage` for them, and a
 *   miss renders a permanently blank picture. The object must land at the exact
 *   path its id names, holding exactly the bytes the digest covers.
 *
 * WHY AN IMAGE CANNOT GO THROUGH `saveImage`: that method builds a reference
 * from the bytes it is handed — it decodes, re-normalizes, and hashes the
 * *result*. The remote reference names the digest of bytes already normalized on
 * that host, so re-saving can produce a different id and the replayed event's
 * reference would stop resolving. The bytes are therefore published verbatim
 * under the supplied id, which {@link publishVerbatim} does.
 *
 * @module dsh-waypoint/remote/attachments
 */

import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { MAX_ATTACHMENT_READ_BYTES, RemoteProtocolError } from '@dsh-waypoint/protocol'
import { resolveDshHome } from '../config.ts'
import { LocalError } from '../errors.ts'
import { outdatedAgent } from './namespace-policy.ts'
import type { RemoteHostsService } from '../service.ts'

/** `sha256:<64 lowercase hex>`, the only id shape a durable reference carries. */
const ATTACHMENT_ID = /^sha256:([a-f0-9]{64})$/

/**
 * One durable reference, shaped as the remote event log carries it.
 *
 * Deliberately not a projection of "the fields this module uses": a host's
 * attachment store verifies the reference against the object it read —
 * `mediaType`, `bytes` and `width`/`height` for an image — and answers a
 * partial one with `ATTACHMENT_CORRUPT`, which the agent reports as an
 * unreadable attachment. Every field the log carries therefore travels
 * untouched; this module narrows only `bytes`, to check the length of what
 * arrived, and `name`, to re-save a file under the display name its card shows.
 *
 * An index signature rather than named optional members because those two are
 * the fields *this side reads*, not the fields the host compares: naming a
 * subset here is how the projection in `mirror/service.ts` drifted out of step
 * with the log in the first place.
 */
export interface RemoteAttachmentRef {
  readonly attachmentId: string
  /** Any field of the log's reference: bytes, name, mediaType, width, height, … */
  readonly [field: string]: unknown
}

/** What synchronization did for one reference. */
export type AttachmentSyncOutcome =
  | { readonly kind: 'present' }
  | { readonly kind: 'published'; readonly bytes: number }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'missing' }

/**
 * The slice of the Host attachment store reverse synchronization writes through.
 *
 * Reached structurally, like every other service this plugin patches: the store
 * is obtained with `ctx.get('attachments')` and only these members are used, so
 * no package in this workspace has to depend on the attachment implementation.
 *
 * `root` is read rather than recomputed. The store resolves it from its own
 * `dshHome` config, which a deployment may set independently of the `DSH_HOME`
 * this plugin would read from the environment; deriving a second copy of that
 * path would silently publish objects to a directory the store never reads.
 */
interface LocalAttachmentStore {
  readonly root?: string
  saveFile(input: { readonly data: Uint8Array; readonly name?: string }): Promise<{ readonly attachmentId: unknown }>
}

/**
 * Absolute `DSH_HOME/attachments/v1`, per the live store when it exposes one.
 *
 * The fallback exists for a store implementation that keeps its root private;
 * it matches what the shipped `attachment-local` provider computes, so the two
 * agree in the case this plugin actually ships against.
 */
function attachmentRoot(store: LocalAttachmentStore | undefined): string {
  if (typeof store?.root === 'string' && store.root !== '') return store.root
  return join(resolveDshHome(process.env as Record<string, string | undefined>), 'attachments', 'v1')
}

/** Path of one normalized image object, as `readImageFile` derives it. */
function imageObjectPath(root: string, digest: string): string {
  return join(root, 'objects', digest.slice(0, 2), digest)
}

/**
 * Publish bytes under a digest id without re-encoding them.
 *
 * Verbatim by construction, and the digest is verified here rather than trusted
 * from the caller: the object's name *is* the claim that those exact bytes are
 * stored under it, so publishing unverified input would create an entry that
 * every later read rejects as corrupt — after the caller had already recorded
 * the reference as available. A truncated transfer therefore fails at the point
 * it arrives.
 *
 * The write is staged and renamed into place, and an existing object is left
 * alone: the store is content-addressed, so a present object with the right
 * digest is already the answer, and a concurrent sync must not truncate a file
 * another reader holds open.
 *
 * @param root - absolute attachment root.
 * @param digest - lowercase hex digest the bytes must match.
 * @param data - exact bytes received from the owning host.
 * @returns whether it wrote, or found the object already there.
 * @throws LocalError when the bytes do not hash to `digest`.
 */
export async function publishVerbatim(
  root: string,
  digest: string,
  data: Buffer,
): Promise<boolean> {
  if (createHash('sha256').update(data).digest('hex') !== digest) {
    throw new LocalError(
      'request/invalid',
      `attachment bytes do not match ${digest}; refusing to publish a corrupt object`,
    )
  }
  const target = imageObjectPath(root, digest)
  if (await exists(target)) return false
  await mkdir(join(root, 'objects', digest.slice(0, 2)), { recursive: true })
  const staged = `${target}.${String(process.pid)}.${String(Date.now())}.tmp`
  await writeFile(staged, data, { mode: 0o600 })
  try {
    await rename(staged, target)
  } catch (error) {
    // A concurrent sync of the same digest may have won the rename; that is the
    // desired end state, so report success rather than surfacing a lost race.
    if (await exists(target)) return false
    throw error
  }
  return true
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Ensure one remote reference's bytes exist in the local attachment store.
 *
 * Idempotent and cheap to repeat: a present image short-circuits before any
 * network traffic, which is what keeps a long mirrored history — and a log
 * replayed after every restart — from re-downloading objects it already holds.
 *
 * That presence check is deliberately images only. An image *is* its bytes and
 * lives at the object path its id names, so "the object exists" is the whole
 * question. A file's readability also depends on the per-name hard link the
 * store creates beside the object, and only the store knows the name it
 * sanitized, so answering `present` from the object alone could hand back a
 * reference the transcript still cannot open. Re-saving a file is idempotent
 * there in any case: the store is content-addressed, so identical bytes land on
 * the identical object and the identical reference.
 *
 * A host without `attachment.read` is refused with the named outdated-agent
 * error. Rendering only the metadata would permanently lose an image whose
 * loader does not retry, so the capability is part of the serving contract.
 *
 * The pull deliberately reads through the raw agent client instead of a host
 * service forward. Object-level failures stay object outcomes (a pruned object
 * is `missing`) instead of being stamped onto the host card as an
 * `error.agentError`. A missing capability is a different fact and is refused
 * by name. The changed-files prefetch in `remote/workspace-changes.ts` takes
 * the same route.
 *
 * @param ctx - a logger and the local store by name; see {@link AttachmentLogContext}.
 * @param hosts - host service owning the tunnel.
 * @param hostId - host the reference came from.
 * @param kind - which store to read on the remote side.
 * @param ref - durable reference from the remote event log, forwarded untouched.
 * @returns what happened.
 */
/**
 * What syncing one attachment needs: a logger, and the local store by name.
 *
 * Narrow on purpose. This function is reached from the mirror's seed, its live
 * stream and its snapshot replay, and requiring a `Context` meant each of those
 * call sites had to keep the composition root around just to pass it along. Both
 * a real `Context` and the mirror's own narrow context object satisfy this.
 */
export interface AttachmentLogContext {
  readonly logger: { debug(message: string, ...args: unknown[]): void }
  get(name: 'attachments'): unknown
}

export async function syncRemoteAttachment(
  ctx: AttachmentLogContext,
  hosts: RemoteHostsService,
  hostId: string,
  kind: 'image' | 'file',
  ref: RemoteAttachmentRef,
): Promise<AttachmentSyncOutcome> {
  const digest = ATTACHMENT_ID.exec(ref.attachmentId)?.[1]
  if (digest === undefined) {
    ctx.logger.debug('dsh-waypoint: ignoring attachment with a non-sha256 id: %s', ref.attachmentId)
    return { kind: 'unsupported' }
  }
  const store = getLocalStore(ctx)
  const root = attachmentRoot(store)
  if (kind === 'image' && await exists(imageObjectPath(root, digest))) return { kind: 'present' }
  if (!hosts.supportsAgent(hostId, 'attachment.read')) {
    throw outdatedAgent('attachment sync', hostId)
  }
  // The host also refuses this, before it reads anything. Checking here as well is
  // not redundant: this side decodes the whole payload into one `Buffer` before it
  // can be published, so a host that answers anyway — an agent without the route, a proxy that
  // re-frames the response — would still be an allocation this process cannot afford.
  const declared = typeof ref.bytes === 'number' ? ref.bytes : undefined
  if (declared !== undefined && declared > MAX_ATTACHMENT_READ_BYTES) {
    ctx.logger.debug(
      'dsh-waypoint: remote attachment %s is %s bytes, over the %s read limit; leaving it to the transcript',
      ref.attachmentId,
      String(declared),
      String(MAX_ATTACHMENT_READ_BYTES),
    )
    return { kind: 'unsupported' }
  }
  let result: { readonly data: string }
  try {
    // The reference goes out exactly as the log carries it. The host store
    // compares every display field against the object it reads, so a rebuilt
    // subset is rejected as corrupt — which read as "every image is broken"
    // while the objects themselves were fine.
    result = await hosts.agentFor(hostId).readAttachment({ kind, ref: { ...ref } })
  } catch (error) {
    // The remote store is content-addressed and may legitimately have been
    // pruned; a gone object is not a local fault.
    if (error instanceof RemoteProtocolError && error.code === 'attachment/not-found') {
      ctx.logger.debug('dsh-waypoint: remote attachment %s is no longer on the host', ref.attachmentId)
      return { kind: 'missing' }
    }
    throw error
  }
  // A base64 string decodes to `ceil(len / 4) * 3` bytes at most; a response that
  // would cross the cap once decoded is refused before it is decoded. This is the
  // half that catches a host which under-reported `bytes` (or reported none).
  const encoded = result.data.length
  if (encoded > 0 && Math.ceil(encoded / 4) * 3 > MAX_ATTACHMENT_READ_BYTES) {
    throw new LocalError(
      'request/invalid',
      `attachment ${ref.attachmentId} arrived with more than the ${String(MAX_ATTACHMENT_READ_BYTES)} byte read limit`,
    )
  }
  const data = Buffer.from(result.data, 'base64')
  const expected = declared
  if (expected !== undefined && expected !== data.byteLength) {
    throw new LocalError(
      'request/invalid',
      `attachment ${ref.attachmentId} arrived with ${String(data.byteLength)} bytes, expected ${String(expected)}`,
    )
  }
  if (kind === 'image') {
    // `publishVerbatim` verifies the digest itself; an image's id is the digest
    // of exactly these bytes, which is why it cannot go through `saveImage`.
    const wrote = await publishVerbatim(root, digest, data)
    return wrote ? { kind: 'published', bytes: data.byteLength } : { kind: 'present' }
  }
  if (createHash('sha256').update(data).digest('hex') !== digest) {
    throw new LocalError(
      'request/invalid',
      `attachment ${ref.attachmentId} failed its digest check; the bytes received do not match the reference`,
    )
  }
  // A file goes through the store's own verbatim writer so the alias path, the
  // sanitized leaf name, and the object file all match what a local upload
  // produces. Same bytes in, same content address out.
  // `attachmentRoot` above already proved the store exists; `file` needs its
  // writer to publish the alias beside the content-addressed object.
  if (store === undefined) {
    throw new LocalError('mirror/attachments-unavailable', 'the local attachment store cannot publish a remote file', {
      retryable: false,
      ui: { key: 'error.mirrorAttachmentServiceUnavailable' },
    })
  }
  const name = typeof ref.name === 'string' ? ref.name : undefined
  await store.saveFile({ data, ...name === undefined ? {} : { name } })
  return { kind: 'published', bytes: data.byteLength }
}

/**
 * Read the Host attachment store through Cordis.
 *
 * `ctx.get` rather than a property read: Cordis refuses `ctx.attachments` on a
 * fiber that never declared it, throwing "cannot get property without inject"
 * where this module needs `undefined`. The service is looked up once per call
 * because a provider that remounts replaces the object.
 */
function getLocalStore(ctx: AttachmentLogContext): LocalAttachmentStore | undefined {
  return ctx.get('attachments') as LocalAttachmentStore | undefined
}

/**
 * Read bytes already published for one reference.
 *
 * Answers from disk with the same verbatim guarantee the publisher writes with;
 * used by tests and by diagnostics.
 * @param ctx - plugin context, used to locate the live store's root.
 * @param attachmentId - `sha256:` id.
 * @returns the stored bytes.
 */
export async function readPublished(ctx: Context, attachmentId: string): Promise<Buffer> {
  const digest = ATTACHMENT_ID.exec(attachmentId)?.[1]
  if (digest === undefined) throw new LocalError('request/invalid', `not an attachment id: ${attachmentId}`)
  return readFile(imageObjectPath(attachmentRoot(getLocalStore(ctx)), digest))
}
