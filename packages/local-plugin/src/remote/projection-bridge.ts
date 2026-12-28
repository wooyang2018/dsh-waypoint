/**
 * Overlay remote-authoritative Session projections onto the mirrored Session's
 * local export faces.
 *
 * rc5's browser Session runtime holds finished projection values pushed by the
 * Host and takes them from three places a mirror needs overlaid: the Session
 * Controller `control` stream (baseline plus per-event frames), a Session
 * `follow` opening snapshot, and the unary `session.projections` read. A
 * mirrored Session's local `sessionProjections` registry only folds the replayed
 * local log; some keys (`plan`, `permissions`, `timeline` — see
 * `projections-policy.ts`) are owned by the process that runs the conversation
 * or are mounted only inside its Agent preset. This bridge reads those keys from
 * the remote agent's `sessionProjections` route and overlays them on every local
 * export face while leaving every other key, and every non-mirror Session,
 * untouched.
 *
 * Two invariants drive the implementation:
 *
 * - **Local folds never win for overlay keys.** Upstream control/projection
 *   frames for a mirror carry their overlay-key changes from this machine's
 *   fold; those changes are dropped. Only values read from the remote enter the
 *   output for those keys, and a remote snapshot that omits an overlay key
 *   removes the local one from baselines/snapshots instead of showing a stale
 *   value.
 * - **Sequence numbers stay in the local Session's space.** Overlay values ride
 *   on the local Session's event cursor: a baseline uses the block's `asOfSeq`,
 *   and a remote change while the control stream is open is emitted at the next
 *   integer above both the last emitted watermark and the Session's current
 *   local cursor. The client compares only numbers, so that keeps a remote
 *   update ahead of any local baseline/frame.
 *
 * When the remote agent does not advertise `session.projections`, is not
 * connected, returns `null`, or the read fails, the local values are kept as the
 * fallback (old agent / disconnected host behave exactly as before).
 *
 * @module dsh-waypoint/remote/projection-bridge
 */

import type { RemoteAgentClient } from '@dsh-waypoint/protocol'
import type { SessionRoutingPort } from '../mirror/contracts.ts'
import { replaceMethods } from './install.ts'
import { mirroredProjectionKind, overlayKeys } from './projections-policy.ts'

/** The host-registry slice used for remote projection reads. */
export interface HostProjectionPort {
  /** Connected agent client for one host; throws when the host is not connected. */
  agentFor(hostId: string): Pick<RemoteAgentClient, 'sessionProjections'>
  /** Whether the connected agent advertises `session.projections`. */
  supportsAgent?(hostId: string, capability: 'session.projections'): boolean
}

/** Mirror routing slice: local Session id to host and remote Session id. */
export type ProjectionMirrors = Pick<SessionRoutingPort, 'mirrorFor'>

/** Timing used by the overlay readers. */
export interface ProjectionOverlayOptions {
  /** How often an open push stream re-reads remote overlay values, in milliseconds. Default 2000; 0 disables polling. */
  readonly pollIntervalMs?: number
  /** Per-read timeout for one remote projections request, in milliseconds. Default 5000. */
  readonly readTimeoutMs?: number
}

/** Defaults for {@link ProjectionOverlayOptions}. */
export const DEFAULT_OVERLAY_POLL_MS = 2_000
/** Default timeout for one remote projections read. */
export const DEFAULT_OVERLAY_READ_TIMEOUT_MS = 5_000

/** True for a plain object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether one key is an overlay key from the policy table. */
export function isOverlayKey(key: string): boolean {
  return overlayKeys().includes(key)
}

/**
 * Whether a mirror may trust a local fold of this key.
 *
 * `durable-replay` is a pure fold of replayed durable events and `local-view`
 * is machine-local presentation state. `host-process-only` must come from the
 * remote overlay; a key the policy table does not classify is unknown drift and
 * must not silently read as local authority.
 */
export function isLocallyAuthoritativeMirrorKey(key: string): boolean {
  const kind = mirroredProjectionKind(key)
  return kind === 'durable-replay' || kind === 'local-view'
}

/**
 * Remove projection keys a mirror may not take from the local fold: the
 * host-process-only overlay keys (which only a successful remote read may
 * fill) and every key absent from the policy table. Removing a key leaves it
 * absent from the value map, which the client reads as capability unavailable,
 * rather than presenting a stale local value as authoritative.
 */
export function stripUnauthoritativeMirrorKeys(values: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    if (isLocallyAuthoritativeMirrorKey(key)) out[key] = value
  }
  return out
}

/** Remove every overlay key from a value map, returning a new object. */
export function stripOverlayKeys(values: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    if (isOverlayKey(key)) continue
    out[key] = value
  }
  return out
}

/**
 * Merge a remote overlay into one local value map.
 *
 * `overlay === undefined` means the remote could not be read: the local map is
 * returned unchanged (with its reference). Otherwise every overlay key is
 * removed from the local map and replaced by the remote value only when the
 * remote snapshot contains it; an overlay key absent from the remote snapshot
 * is absent from the output.
 *
 * @param values - local projection values.
 * @param overlay - remote overlay values (only overlay keys), or undefined for fallback.
 * @returns the merged value map.
 */
export function applyOverlay(
  values: Readonly<Record<string, unknown>>,
  overlay: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  if (overlay === undefined) return values
  const out = stripOverlayKeys(values)
  for (const key of overlayKeys()) {
    if (Object.hasOwn(overlay, key)) out[key] = overlay[key]
  }
  return out
}

/**
 * Build the list of projection changes that moves one overlay snapshot to the
 * next. `undefined` for either side means "not available": an unavailable next
 * snapshot produces no changes (fallback); an unavailable previous snapshot is
 * treated as if every overlay key may have been present locally, so the first
 * available snapshot also clears overlay keys it does not provide.
 *
 * A removal is expressed as `{key, val: undefined}`: over JSON the `val`
 * property is omitted, and the client's `ProjectionValueStore.apply` stores
 * `undefined` for the key, which its `useProjection` readers see as capability
 * absent.
 *
 * @param previous - previous overlay values, or undefined before the first read.
 * @param next - current remote overlay values, or undefined when unavailable.
 * @returns changed keys with their new values.
 */
export function overlayDiff(
  previous: Readonly<Record<string, unknown>> | undefined,
  next: Readonly<Record<string, unknown>> | undefined,
): Array<{ readonly key: string; readonly val: unknown }> {
  if (next === undefined) return []
  const changes: Array<{ readonly key: string; readonly val: unknown }> = []
  const keys = previous === undefined ? overlayKeys() : [...new Set([...Object.keys(previous), ...Object.keys(next)])]
  for (const key of keys) {
    const had = previous !== undefined && Object.hasOwn(previous, key)
    const has = Object.hasOwn(next, key)
    if (!has) {
      if (previous === undefined || had) changes.push({ key, val: undefined })
      continue
    }
    if (previous !== undefined && had && JSON.stringify(previous[key]) === JSON.stringify(next[key])) continue
    changes.push({ key, val: next[key] })
  }
  return changes
}

/** Filter a remote raw values map down to the overlay keys it provides. */
export function overlayFromRemoteValues(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const overlay: Record<string, unknown> = {}
  for (const key of overlayKeys()) {
    if (Object.hasOwn(raw, key)) overlay[key] = raw[key]
  }
  return overlay
}

/**
 * Settle with work, or reject with the signal's reason when it aborts first.
 * A transport that ignores its cancellation signal cannot pin a projection
 * baseline or poll tick past the read's own timeout.
 */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

/** Combine an optional caller signal with a per-read timeout. */
function readSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/**
 * Read one mirrored Session's remote-authoritative overlay values.
 *
 * @param mirrors - mirror lookup.
 * @param hosts - host registry exposing the connected agent client and capability check.
 * @param localSessionId - local mirror Session id.
 * @param signal - caller cancellation.
 * @param options - read timeout.
 * @returns overlay values for overlay keys the remote provides; `undefined`
 *   when the Session is not a materialised mirror, the remote does not advertise
 *   projections, the remote returns null, or the read fails or times out.
 */
export async function readRemoteOverlay(
  mirrors: ProjectionMirrors,
  hosts: HostProjectionPort,
  localSessionId: string,
  signal?: AbortSignal,
  options: Pick<ProjectionOverlayOptions, 'readTimeoutMs'> = {},
): Promise<Record<string, unknown> | undefined> {
  const mirror = mirrors.mirrorFor(localSessionId)
  if (mirror === undefined || mirror.remoteSessionId === '') return undefined
  try {
    if (hosts.supportsAgent !== undefined && !hosts.supportsAgent(mirror.hostId, 'session.projections')) {
      return undefined
    }
    const client = hosts.agentFor(mirror.hostId)
    const timeoutMs = options.readTimeoutMs ?? DEFAULT_OVERLAY_READ_TIMEOUT_MS
    if (timeoutMs <= 0) return undefined
    const bounded = readSignal(signal, timeoutMs)
    const value = await raceAbort(client.sessionProjections(mirror.remoteSessionId, bounded), bounded)
    if (value === null || value === undefined) return undefined
    if (value.kind !== 'sequenced' && value.kind !== 'migration-required') return undefined
    if (!isRecord(value.values)) return undefined
    return overlayFromRemoteValues(value.values)
  } catch {
    return undefined
  }
}

/** One tracked mirrored Session in an open control stream. */
interface OverlayWatch {
  last: Record<string, unknown> | undefined
  watermark: number
}

/** Options of {@link mirroredControlFrames}. */
export interface MirroredControlOptions extends ProjectionOverlayOptions {
  readonly isMirrored: (localSessionId: string) => boolean
  readonly readOverlay: (localSessionId: string, signal: AbortSignal) => Promise<Record<string, unknown> | undefined>
  /** Current local Session cursor (last committed event seq, or -1). */
  readonly localSeq?: (localSessionId: string) => number | undefined
  readonly signal: AbortSignal
}

/** Resolve after `ms`, or early when `signal` aborts. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * Wrap one rc5 control stream for mirrored Sessions.
 *
 * Baseline blocks are overlaid before the baseline is yielded; upstream
 * projection frames lose their overlay-key changes for mirrors and pass through
 * unchanged for ordinary Sessions; while the stream is open, a polling loop
 * re-reads the remote overlay for every mirrored Session seen so far and yields
 * a `projection` frame at the next local sequence when it changes. Cancellation
 * or consumer return pulls the upstream iterator's `return`.
 *
 * @param upstream - the Session Controller's original control frames.
 * @param options - mirror test, overlay reader, local sequence lookup, poll timing, signal.
 * @returns the overlaid control frames.
 */
export async function* mirroredControlFrames(
  upstream: AsyncIterable<Record<string, unknown>>,
  options: MirroredControlOptions,
): AsyncGenerator<Record<string, unknown>> {
  const iterator = upstream[Symbol.asyncIterator]()
  const watches = new Map<string, OverlayWatch>()
  const queue: Array<Record<string, unknown>> = []
  const stop = new AbortController()
  const external = options.signal
  let wake: (() => void) | undefined
  let finished = false
  let failure: unknown
  const push = (frame: Record<string, unknown>): void => {
    if (finished || stop.signal.aborted) return
    queue.push(frame)
    const resume = wake
    wake = undefined
    resume?.()
  }
  const nextSeq = (sessionId: string, watch: OverlayWatch): number => {
    const local = options.localSeq?.(sessionId)
    const floor = Math.max(watch.watermark, typeof local === 'number' ? local : -1)
    watch.watermark = floor + 1
    return floor + 1
  }
  const onExternalAbort = (): void => {
    stop.abort()
    const resume = wake
    wake = undefined
    resume?.()
  }
  external.addEventListener('abort', onExternalAbort, { once: true })

  const pump = (async (): Promise<void> => {
    try {
      while (!stop.signal.aborted) {
        const step = await iterator.next()
        if (step.done) break
        if (stop.signal.aborted) break
        const frame = step.value
        if (frame['type'] === 'baseline' && isRecord(frame['value']) && isRecord(frame['value']['projections'])) {
          const blocks = frame['value']['projections'] as Record<string, { asOfSeq: number; values: Record<string, unknown> }>
          const out: Record<string, unknown> = {}
          for (const [sessionId, block] of Object.entries(blocks)) {
            if (!isRecord(block) || !isRecord(block.values)) {
              out[sessionId] = block
              continue
            }
            let watch = watches.get(sessionId)
            if (watch === undefined) {
              watch = { last: undefined, watermark: typeof block.asOfSeq === 'number' ? block.asOfSeq : -1 }
              watches.set(sessionId, watch)
            }
            if (!options.isMirrored(sessionId)) {
              out[sessionId] = block
              continue
            }
            const overlay = await options.readOverlay(sessionId, stop.signal)
            if (stop.signal.aborted) break
            const localOnly = stripUnauthoritativeMirrorKeys(block.values)
            if (overlay === undefined) {
              out[sessionId] = { asOfSeq: block.asOfSeq, values: localOnly }
              continue
            }
            watch.last = overlay
            out[sessionId] = { asOfSeq: block.asOfSeq, values: applyOverlay(localOnly, overlay) }
          }
          if (stop.signal.aborted) break
          push({ ...frame, value: { ...frame.value, projections: out } })
          continue
        }
        if (frame['type'] === 'projection' && typeof frame['sessionId'] === 'string') {
          const sessionId = frame['sessionId']
          if (!options.isMirrored(sessionId)) {
            push(frame)
            continue
          }
          let watch = watches.get(sessionId)
          if (watch === undefined) {
            watch = { last: undefined, watermark: typeof frame['seq'] === 'number' ? frame['seq'] : -1 }
            watches.set(sessionId, watch)
          }
          if (typeof frame['seq'] === 'number' && frame['seq'] > watch.watermark) watch.watermark = frame['seq']
          const changes = Array.isArray(frame['changes'])
            ? frame['changes'].filter(change => isRecord(change) && typeof change['key'] === 'string' && isLocallyAuthoritativeMirrorKey(change['key']))
            : []
          if (changes.length > 0) push({ ...frame, changes })
          continue
        }
        push(frame)
      }
    } catch (error: unknown) {
      failure = error
    } finally {
      finished = true
      stop.abort()
      const resume = wake
      wake = undefined
      resume?.()
    }
  })()

  const pollMs = options.pollIntervalMs ?? DEFAULT_OVERLAY_POLL_MS
  const poll = (async (): Promise<void> => {
    if (pollMs <= 0) return
    try {
      while (!stop.signal.aborted) {
        await delay(pollMs, stop.signal)
        if (stop.signal.aborted) break
        for (const sessionId of [...watches.keys()]) {
          if (stop.signal.aborted || finished) break
          const watch = watches.get(sessionId)
          if (watch === undefined || !options.isMirrored(sessionId)) continue
          const next = await options.readOverlay(sessionId, stop.signal)
          if (next === undefined || stop.signal.aborted || finished || stop.signal.aborted) continue
          const changes = overlayDiff(watch.last, next)
          watch.last = next
          if (changes.length === 0) continue
          push({ type: 'projection', sessionId, seq: nextSeq(sessionId, watch), changes })
        }
      }
    } catch {
      // Polling is best-effort: a failed refresh leaves the last known overlay in place.
    }
  })()

  try {
    while (true) {
      if (queue.length > 0) {
        yield queue.shift() as Record<string, unknown>
        continue
      }
      if (finished) {
        if (failure !== undefined) throw failure
        return
      }
      await new Promise<void>((resolve) => { wake = resolve })
    }
  } finally {
    finished = true
    stop.abort()
    external.removeEventListener('abort', onExternalAbort)
    // Wait for both background tasks to settle before returning upstream
    // cancellation, so no timer or remote read outlives the stream.
    const pulling = iterator.return?.()
    await Promise.allSettled([pump, poll, pulling])
  }
}

/** The slice of rc5's Session Controller this bridge wraps. */
export interface ControllerProjectionLike {
  control(signal: AbortSignal): AsyncIterable<Record<string, unknown>>
  projections(request: { readonly sessionId: string }, signal: AbortSignal): Promise<Record<string, unknown> | null>
  follow?(request: { readonly address?: unknown }, signal: AbortSignal): AsyncIterable<Record<string, unknown>>
  list?(request: { readonly cursor?: string }, signal: AbortSignal): Promise<Record<string, unknown>>
  search?(request: { readonly query: string }, signal: AbortSignal): Promise<Record<string, unknown>>
}

/** Context slice read by the overlay installer. */
export interface ProjectionOverlayContext {
  get(name: string): unknown
}

/**
 * Read one string-keyed field of a record without asserting the record into a
 * declared interface. A runtime guard is still needed for the values read.
 */
function isControllerProjectionLike(value: unknown): value is ControllerProjectionLike {
  if (!isRecord(value)) return false
  if (typeof value['control'] !== 'function' || typeof value['projections'] !== 'function') return false
  const follow = value['follow']
  const list = value['list']
  const search = value['search']
  return (follow === undefined || typeof follow === 'function')
    && (list === undefined || typeof list === 'function')
    && (search === undefined || typeof search === 'function')
}

/**
 * Strip overlay keys from the projection hints of one Session-list summary
 * item. A list row seeds the client's projection store before the Session is
 * opened, and the local fold of a mirror would seed stale values for the keys
 * the remote owns. Removing those keys lets the opened Session's baseline and
 * frames supply the remote values without an extra per-row round trip at list
 * cadence. Non-mirror items and items without hints are returned as they are,
 * and a hint with no overlay keys left keeps its original object.
 */
export function stripOverlayFromSummaryItem(
  item: Record<string, unknown>,
  isMirrored: (sessionId: string) => boolean,
): Record<string, unknown> {
  const id = item['sessionId']
  if (typeof id !== 'string' || !isMirrored(id)) return item
  const hints = item['projections']
  if (!isRecord(hints) || !isRecord(hints['values'])) return item
  const values = hints['values']
  const keys = Object.keys(values)
  const kept = keys.filter(isLocallyAuthoritativeMirrorKey)
  if (kept.length === keys.length) return item
  const nextValues: Record<string, unknown> = {}
  for (const key of kept) nextValues[key] = values[key]
  return { ...item, projections: { ...hints, values: nextValues } }
}

/** Apply the summary overlay stripping to every item of a list/search value. */
export function stripOverlayFromListValue(
  value: Record<string, unknown>,
  isMirrored: (sessionId: string) => boolean,
): Record<string, unknown> {
  const items = value['items']
  if (!Array.isArray(items)) return value
  let changed = false
  const out = items.map((item) => {
    if (!isRecord(item)) return item
    const stripped = stripOverlayFromSummaryItem(item, isMirrored)
    if (stripped !== item) changed = true
    return stripped
  })
  return changed ? { ...value, items: out } : value
}

/** Local Session store slice used for the synthetic frame watermark. */
interface SessionsLike {
  get?(sessionId: string): { readonly seq?: number } | undefined
}

/**
 * Install the projection overlay on rc5's `sessionController`.
 *
 * Wraps `control`, `projections` and (when present) `follow` as own properties
 * on the live instance; Gateway resolves those per call, so both the browser's
 * generated Remote calls and in-process readers see the overlaid output.
 * Nothing is registered in `sessionProjections`, and non-mirror Sessions pass
 * through the original methods unchanged.
 *
 * Intended wiring in `src/index.ts` (inside the plugin's `apply`):
 *
 * ```ts
 * ctx.inject(['sessionController'], child => {
 *   child.effect(() => installProjectionOverlay(child, mirrors, service), 'dsh-waypoint: mirrored projection overlay')
 * })
 * ```
 *
 * @param ctx - context carrying `sessionController` (and optionally `sessions`).
 * @param mirrors - mirror registry for Session routing.
 * @param service - host registry exposing connected agent clients and capabilities.
 * @param options - poll interval / remote read timeout overrides.
 * @returns a restorer that puts the original instance methods back.
 */
export function installProjectionOverlay(
  ctx: ProjectionOverlayContext,
  mirrors: ProjectionMirrors,
  service: HostProjectionPort,
  options: ProjectionOverlayOptions = {},
): () => void {
  const controller = readController(ctx)
  if (controller === undefined) return () => {}
  const readOverlay = (localSessionId: string, signal: AbortSignal): Promise<Record<string, unknown> | undefined> =>
    readRemoteOverlay(mirrors, service, localSessionId, signal, options)
  const isMirrored = (localSessionId: string): boolean => mirrors.mirrorFor(localSessionId) !== undefined
  const localSeq = (localSessionId: string): number | undefined => {
    const sessions = ctx.get('sessions') as SessionsLike | undefined
    const session = sessions?.get?.(localSessionId)
    if (session === undefined || typeof session.seq !== 'number') return undefined
    return Math.max(-1, session.seq - 1)
  }

  const originalControl = controller.control.bind(controller)
  const originalProjections = controller.projections.bind(controller)
  const replacements: Record<string, unknown> = {
    control(signal: AbortSignal): AsyncIterable<Record<string, unknown>> {
      return mirroredControlFrames(originalControl(signal), {
        isMirrored,
        readOverlay,
        localSeq,
        signal,
        ...options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs },
        ...options.readTimeoutMs === undefined ? {} : { readTimeoutMs: options.readTimeoutMs },
      })
    },
    async projections(
      request: { readonly sessionId: string },
      signal: AbortSignal,
    ): Promise<Record<string, unknown> | null> {
      const local = await originalProjections(request, signal)
      if (local === null || local === undefined) return local
      if (local['kind'] !== 'sequenced' || !isRecord(local['values'])) return local
      const sessionId = request?.sessionId
      if (typeof sessionId !== 'string') return local
      if (!isMirrored(sessionId)) return local
      const overlay = await readOverlay(sessionId, signal)
      const localOnly = stripUnauthoritativeMirrorKeys(local['values'])
      if (overlay === undefined) return { ...local, values: localOnly }
      return { ...local, values: applyOverlay(localOnly, overlay) }
    },
  }
  if (typeof controller.list === 'function') {
    const originalList = controller.list.bind(controller)
    replacements['list'] = async (
      request: { readonly cursor?: string },
      signal: AbortSignal,
    ): Promise<Record<string, unknown>> => {
      const value = await originalList(request, signal)
      return isRecord(value) ? stripOverlayFromListValue(value, isMirrored) : value
    }
  }
  if (typeof controller.search === 'function') {
    const originalSearch = controller.search.bind(controller)
    replacements['search'] = async (
      request: { readonly query: string },
      signal: AbortSignal,
    ): Promise<Record<string, unknown>> => {
      const value = await originalSearch(request, signal)
      return isRecord(value) ? stripOverlayFromListValue(value, isMirrored) : value
    }
  }
  if (typeof controller.follow === 'function') {
    const originalFollow = controller.follow.bind(controller)
    replacements['follow'] = async function* follow(
      request: { readonly address?: unknown },
      signal: AbortSignal,
    ): AsyncGenerator<Record<string, unknown>> {
      for await (const frame of originalFollow(request, signal)) {
        const projections = frame['projections']
        const header = frame['header']
        if (frame['type'] === 'snapshot' && isRecord(projections) && isRecord(projections['values']) && isRecord(header) && typeof header['id'] === 'string') {
          const sessionId = header['id']
          if (!isMirrored(sessionId)) {
            yield frame
            continue
          }
          const overlay = await readOverlay(sessionId, signal)
          const localOnly = stripUnauthoritativeMirrorKeys(projections['values'])
          if (overlay !== undefined) {
            yield { ...frame, projections: { ...projections, values: applyOverlay(localOnly, overlay) } }
            continue
          }
          yield { ...frame, projections: { ...projections, values: localOnly } }
          continue
        }
        yield frame
      }
    }
  }
  return replaceMethods(controller, replacements)
}

function readController(ctx: ProjectionOverlayContext): ControllerProjectionLike | undefined {
  let value: unknown
  try {
    value = ctx.get('sessionController')
  } catch {
    return undefined
  }
  return isControllerProjectionLike(value) ? value : undefined
}

