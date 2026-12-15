/**
 * Host-side routing and mapping for the merged Schedule manager.
 *
 * The manager shows local tasks and every connected host's tasks together, but
 * each task lives in exactly one registry. This module decides which registry a
 * request belongs to and translates the identities between the browser and that
 * registry:
 *
 * - local tasks keep their ids and never pass through here;
 * - remote tasks get a synthetic id carrying their host, so a later edit,
 *   delete, history or run reaches the right registry without guessing;
 * - session ids in task entries map through the mirror, creating a mirror for a
 *   real Session that has none yet;
 * - workspace directories map between the host's remote paths and this
 *   machine's anchors, using the workspace or ungrouped home the task belongs
 *   to and preserving the path below that root.
 *
 * Nothing here stores tasks. Remote tasks stay in the remote registry, and a
 * failure to reach a host is a failure of that request, never a local answer.
 *
 * @module dsh-waypoint/remote/schedule
 */

import { join, posix, relative as localRelative, isAbsolute as localIsAbsolute, resolve as localResolve } from 'node:path'
import type {
  RemoteScheduleCreateRequest,
  RemoteScheduleEditRequest,
  RemoteScheduleEditResult,
  RemoteScheduleEntry,
  RemoteScheduleHistoryRequest,
  RemoteScheduleHistoryResult,
  RemoteScheduleListRequest,
  RemoteScheduleListResult,
  RemoteSchedulePatch,
  RemoteScheduleRunResult,
  RemoteScheduleSessionCreate,
  RemoteScheduleTarget,
  RemoteScheduleTargetRequest,
  RemoteScheduleViewResult,
} from '@dsh-waypoint/protocol'
import type { RemoteHostsService } from '../service.ts'
import { LocalError } from '../errors.ts'
import type { SessionRoutingPort, WorkspaceMirrorPort } from '../mirror/contracts.ts'
import { toPosix } from '../mirror/anchor-path.ts'

import { parseRemoteScheduleId, remoteScheduleId } from '@dsh-waypoint/protocol'

export { parseRemoteScheduleId, remoteScheduleId }

/** The mirror surfaces the router reads. */
export type ScheduleMirrorPort = WorkspaceMirrorPort & SessionRoutingPort & {
  /** Create a mirror on demand and return its local id. */
  ensureRemoteSession(hostId: string, remoteSessionId: string): Promise<string | undefined>
  /** Find an existing mirror without creating one. */
  localSessionId(hostId: string, remoteSessionId: string): string | undefined
}

/** The result of deciding where one new task belongs. */
export type ScheduleRoute =
  | { readonly kind: 'local' }
  | { readonly kind: 'host'; readonly hostId: string }

/** What one route decision needs, for tests and for the Host API. */
export interface ScheduleRouteInput {
  readonly target?: RemoteScheduleTargetRequest
}

/** Map one remote Session id to its local id, leaving unmapped ids untouched. */
type SessionMap = (hostId: string, remoteId: string) => string
/** Map one remote directory to this machine's anchor, leaving unmapped paths untouched. */
type DirectoryMap = (hostId: string, remotePath: string) => string

function localCreate(hostId: string, create: RemoteScheduleSessionCreate, mapCwd: DirectoryMap): RemoteScheduleSessionCreate {
  return {
    ...create.cwd === undefined ? {} : { cwd: mapCwd(hostId, create.cwd) },
    ...create.agentPreset === undefined ? {} : { agentPreset: create.agentPreset },
  }
}

function localTarget(hostId: string, target: RemoteScheduleTarget, mapSession: SessionMap, mapCwd: DirectoryMap): RemoteScheduleTarget {
  if (target.kind === 'session') {
    return { kind: 'session', sessionId: mapSession(hostId, target.sessionId) }
  }
  if (target.kind === 'new_once') {
    return {
      kind: 'new_once',
      sessionId: mapSession(hostId, target.sessionId),
      create: localCreate(hostId, target.create, mapCwd),
    }
  }
  return { kind: 'new', create: localCreate(hostId, target.create, mapCwd) }
}

/** Map one task entry's ids from a host's namespace to this machine's. */
function localEntry(
  hostId: string,
  entry: RemoteScheduleEntry,
  mapSession: SessionMap,
  mapCwd: DirectoryMap,
): RemoteScheduleEntry {
  return {
    ...entry,
    id: remoteScheduleId(hostId, entry.id),
    target: localTarget(hostId, entry.target, mapSession, mapCwd),
    involvedSessionIds: entry.involvedSessionIds.map(id => mapSession(hostId, id)),
    ...entry.lastDelivery === undefined ? {} : {
      lastDelivery: { ...entry.lastDelivery, targetSessionId: mapSession(hostId, entry.lastDelivery.targetSessionId) },
    },
  }
}

/**
 * The host-side Schedule router.
 *
 * Every method answers a browser call that named a host (through a synthetic
 * task id) or asked this router to choose one for a new task.
 */
export class RemoteScheduleRouter {
  readonly #hosts: RemoteHostsService
  readonly #mirrors: ScheduleMirrorPort | undefined

  constructor(hosts: RemoteHostsService, mirrors: ScheduleMirrorPort | undefined) {
    this.#hosts = hosts
    this.#mirrors = mirrors
  }

  /** Connected hosts that advertise Schedule management, in registry order. */
  scheduleHosts(): string[] {
    return this.#hosts.list()
      .filter(host => host.phase === 'connected' && this.#hosts.supportsAgent(host.id, 'schedule.manage'))
      .map(host => host.id)
  }

  /** Whether one host currently advertises Schedule management. */
  supportsManagement(hostId: string): boolean {
    return this.scheduleHosts().includes(hostId)
  }

  /**
   * Decide which registry a new task belongs to.
   *
   * A mirror Session target names its host. A new-Session target with a
   * mirrored directory names that directory's host. A target with no directory,
   * or with a local directory, is local. A directory claimed by more than one
   * host is refused rather than guessed.
   */
  routeForCreate(input: ScheduleRouteInput): ScheduleRoute {
    const target = input.target
    if (target?.kind === 'session') {
      const remote = this.#mirrors?.mirrorFor(target.sessionId)
      if (remote !== undefined) return { kind: 'host', hostId: remote.hostId }
      return { kind: 'local' }
    }
    const cwd = target?.kind === 'new' || target?.kind === 'new_once' ? target.create?.cwd : undefined
    if (cwd === undefined) return { kind: 'local' }
    const place = this.#placeForLocal(cwd)
    if (place !== undefined) return { kind: 'host', hostId: place.hostId }
    return { kind: 'local' }
  }

  /** Pre-create mirrors for the real Sessions one page of tasks references. */
  async #ensureTaskSessions(hostId: string, entries: readonly RemoteScheduleEntry[]): Promise<void> {
    if (this.#mirrors === undefined) return
    const ids = new Set<string>()
    for (const entry of entries) {
      // A reserved `new_once` Session does not exist yet; asking the host for
      // its snapshot would be a miss on every read of the catalog.
      const reserved = entry.target.kind === 'new_once' ? entry.target.sessionId : undefined
      for (const id of entry.involvedSessionIds) ids.add(id)
      if (entry.target.kind === 'session') ids.add(entry.target.sessionId)
      if (entry.lastDelivery !== undefined) ids.add(entry.lastDelivery.targetSessionId)
      if (reserved !== undefined) ids.delete(reserved)
    }
    for (const id of ids) {
      if (this.#mirrors.localSessionId(hostId, id) !== undefined) continue
      try {
        await this.#mirrors.ensureRemoteSession(hostId, id)
      } catch {
        // A reserved or deleted Session has no mirror to create; the mapper
        // keeps its remote id instead.
      }
    }
  }

  #sessionMap(hostId: string): SessionMap {
    return (host, remoteId) => host === hostId
      ? this.#mirrors?.localSessionId(hostId, remoteId) ?? remoteId
      : remoteId
  }

  /** Map a remote directory to its local anchor, keeping the path below the root. */
  #toLocalDirectory(hostId: string, remotePath: string): string {
    const mirror = this.#mirrors
    if (mirror === undefined) return remotePath
    // The task names the Host directory, not only the root: a run directory below
    // the root maps back below the anchor. Never route it through a place whose
    // local row was removed — the anchor is still on disk but no longer shown.
    const places = mirror.mirroredPlaces(hostId)
      .filter(place => place.remoteRoot !== undefined && !mirror.isAnchorRemoved(hostId, place.anchor))
    const candidate = posix.resolve(remotePath)
    let best: { anchor: string; remoteRoot: string } | undefined
    for (const place of places) {
      const root = posix.resolve(place.remoteRoot!)
      if (candidate !== root && !candidate.startsWith(`${root === '/' ? '' : root}/`)) continue
      if (best === undefined || root.length > posix.resolve(best.remoteRoot).length) {
        best = { anchor: place.anchor, remoteRoot: root }
      }
    }
    if (best === undefined) return remotePath
    const relative = posix.relative(best.remoteRoot, candidate)
    if (relative === '' ) return best.anchor
    return join(best.anchor, ...relative.split('/'))
  }

  /** Map a local directory to its remote path, using the place that contains it. */
  #toRemoteDirectory(hostId: string, localPath: string): string | undefined {
    const place = this.#placeForLocal(localPath, hostId)
    if (place === undefined || place.remoteRoot === undefined) return undefined
    const relative = localRelative(localResolve(place.anchor), localResolve(localPath))
    if (localIsAbsolute(relative) || relative === '..' || relative.startsWith('..\\\\') || relative.startsWith('../')) return undefined
    const portable = toPosix(relative)
    return portable === '' ? place.remoteRoot : posix.join(place.remoteRoot, portable)
  }

  /**
   * The mirrored local anchor containing one directory, preferring the longest.
   *
   * Local anchor spellings include children of the anchor, so the match is by
   * path segment rather than string prefix: `/tmp/a` does not contain `/tmp/ab`.
   * A removed record is not a place a task can be retargeted to.
   */
  #placeForLocal(localPath: string, hostId?: string): {
    readonly hostId: string
    readonly anchor: string
    readonly remoteRoot: string | undefined
  } | undefined {
    const mirror = this.#mirrors
    if (mirror === undefined) return undefined
    const candidate = toPosix(localPath)
    let best: { hostId: string; anchor: string; remoteRoot: string | undefined } | undefined
    for (const host of this.#hosts.list()) {
      if (hostId !== undefined && host.id !== hostId) continue
      for (const place of mirror.mirroredPlaces(host.id)) {
        if (mirror.isAnchorRemoved(host.id, place.anchor)) continue
        const anchor = toPosix(place.anchor)
        if (candidate !== anchor && !candidate.startsWith(`${anchor}/`)) continue
        if (best === undefined || anchor.length > toPosix(best.anchor).length) {
          best = { hostId: host.id, anchor: place.anchor, remoteRoot: place.remoteRoot }
        }
      }
    }
    return best
  }

  /** Map a page of a host's tasks into the browser's namespace. */
  async mapEntries(hostId: string, entries: readonly RemoteScheduleEntry[]): Promise<RemoteScheduleEntry[]> {
    await this.#ensureTaskSessions(hostId, entries)
    const mapSession = this.#sessionMap(hostId)
    const mapCwd: DirectoryMap = (host, remotePath) => host === hostId ? this.#toLocalDirectory(hostId, remotePath) : remotePath
    return entries.map(entry => localEntry(hostId, entry, mapSession, mapCwd))
  }

  /** Merge one host's catalog, already mapped. */
  async catalogOf(hostId: string): Promise<RemoteScheduleEntry[]> {
    return await this.mapEntries(hostId, await this.#hosts.scheduleCatalog(hostId))
  }

  /** Map one host's list page, keeping its paging fields. */
  async list(hostId: string, request: RemoteScheduleListRequest): Promise<RemoteScheduleListResult> {
    const result = await this.#hosts.scheduleList(hostId, request)
    return { ...result, items: await this.mapEntries(hostId, result.items) }
  }

  /** Read one remote task by its synthetic id. */
  async view(id: string): Promise<RemoteScheduleViewResult> {
    const parsed = this.#requireRemoteId(id)
    const result = await this.#hosts.scheduleView(parsed.hostId, { id: parsed.taskId })
    if ('code' in result) return { id, code: 'schedule_not_found' }
    const [entry] = await this.mapEntries(parsed.hostId, [result])
    return entry!
  }

  /** Read one remote task's saved deliveries, with its session ids mapped. */
  async history(id: string, request: Omit<RemoteScheduleHistoryRequest, 'id'>): Promise<RemoteScheduleHistoryResult> {
    const parsed = this.#requireRemoteId(id)
    const result = await this.#hosts.scheduleHistory(parsed.hostId, { id: parsed.taskId, ...request })
    if ('code' in result) return { ...result, id }
    const mapSession = this.#sessionMap(parsed.hostId)
    const records = result.records.map(record => ({
      ...record,
      targetSessionId: mapSession(parsed.hostId, record.targetSessionId),
    }))
    return { ...result, id, records }
  }

  /**
   * Translate a target the browser sent into the target a remote host accepts.
   *
   * A session target must already be a mirror on this host. A directory must be
   * inside a mirrored place on this host; anything else is refused, so a task
   * cannot silently move to a different host.
   */
  async #remoteTarget(hostId: string, target: RemoteScheduleTargetRequest): Promise<RemoteScheduleTargetRequest> {
    if (target.kind === 'session') {
      const remote = this.#mirrors?.mirrorFor(target.sessionId)
      if (remote === undefined) {
        throw new LocalError('request/invalid', 'a session target must be a mirrored session to live on a remote host')
      }
      if (remote.hostId !== hostId) {
        throw new LocalError('request/invalid', 'a schedule task cannot move to another host')
      }
      return { kind: 'session', sessionId: remote.remoteSessionId }
    }
    const cwd = target.create?.cwd
    if (cwd !== undefined) {
      const remote = this.#toRemoteDirectory(hostId, cwd)
      if (remote === undefined) {
        throw new LocalError('request/invalid', 'the directory does not belong to this host; a schedule task cannot move to another host')
      }
      return {
        kind: target.kind,
        create: { ...target.create, cwd: remote },
      }
    }
    return { kind: target.kind, ...target.create === undefined ? {} : { create: target.create } }
  }

  /** Build the remote create request for one routed task. */
  async remoteCreateRequest(hostId: string, request: {
    readonly title: string
    readonly prompt: string
    readonly timing: unknown
    readonly target?: RemoteScheduleTargetRequest
  }): Promise<RemoteScheduleCreateRequest> {
    return {
      title: request.title,
      prompt: request.prompt,
      timing: request.timing,
      ...request.target === undefined ? {} : { target: await this.#remoteTarget(hostId, request.target) },
    }
  }

  /** Create one task on its host, returning the entry in local identities. */
  async create(hostId: string, request: RemoteScheduleCreateRequest): Promise<RemoteScheduleEntry> {
    const mapped = await this.remoteCreateRequest(hostId, request)
    const created = await this.#hosts.scheduleCreate(hostId, mapped)
    const [entry] = await this.mapEntries(hostId, [created])
    return entry!
  }

  /** Update or delete one remote task. */
  async edit(
    id: string,
    request: { readonly action: 'update'; readonly patch: RemoteSchedulePatch; readonly expectedUpdatedAt?: string | null }
      | { readonly action: 'delete'; readonly expectedUpdatedAt?: string | null },
  ): Promise<RemoteScheduleEditResult> {
    const parsed = this.#parseForWrite(id)
    const mapped: RemoteScheduleEditRequest = request.action === 'update'
      ? {
        id: parsed.taskId,
        action: 'update',
        ...request.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: request.expectedUpdatedAt },
        patch: {
          ...request.patch,
          ...request.patch.target === undefined ? {} : { target: await this.#remoteTarget(parsed.hostId, request.patch.target) },
        },
      }
      : {
        id: parsed.taskId,
        action: 'delete',
        ...request.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: request.expectedUpdatedAt },
      }
    return await this.#mapEditResult(parsed.hostId, await this.#hosts.scheduleEdit(parsed.hostId, mapped))
  }

  /** Queue one remote task for immediate delivery. */
  async run(id: string): Promise<RemoteScheduleRunResult> {
    const parsed = this.#parseForWrite(id)
    const result = await this.#hosts.scheduleRun(parsed.hostId, { id: parsed.taskId })
    if ('code' in result) {
      return { id, code: result.code as 'schedule_not_found' | 'schedule_execution_pending' }
    }
    const [entry] = await this.mapEntries(parsed.hostId, [result])
    return entry!
  }

  /** Clear one host's ended tasks. */
  async deleteInactive(hostId: string): Promise<{ deleted: number }> {
    return await this.#hosts.scheduleDeleteInactive(hostId)
  }

  /** Read one host's delivery limits. */
  async deliveryLimits(hostId: string): Promise<{ newSessionIntervalSeconds: number }> {
    return await this.#hosts.scheduleDeliveryLimits(hostId)
  }

  #requireRemoteId(id: string): { hostId: string; taskId: string } {
    const parsed = parseRemoteScheduleId(id)
    if (parsed === undefined) throw new LocalError('request/invalid', 'not a remote schedule id')
    return parsed
  }

  #parseForWrite(id: string): { hostId: string; taskId: string } {
    const parsed = this.#requireRemoteId(id)
    if (!this.supportsManagement(parsed.hostId)) {
      const host = this.#hosts.list().find(item => item.id === parsed.hostId)
      if (host?.phase === 'connected') {
        throw new LocalError(
          'mirror/unsupported',
          `host ${parsed.hostId} does not advertise Schedule management, so it has no registry to edit`,
          { retryable: false, ui: { key: 'error.mirrorUnsupported' } },
        )
      }
      throw new LocalError('host/not-connected', `host ${parsed.hostId} is not connected`)
    }
    return parsed
  }

  async #mapEditResult(hostId: string, result: RemoteScheduleEditResult): Promise<RemoteScheduleEditResult> {
    // A stored entry has `title` and `target`; the two miss shapes have a `code`
    // and no entry fields at all. Test for `id`+`code` so an entry carrying extra
    // fields with those names cannot be read as a miss.
    if ('code' in result) return { ...result, id: remoteScheduleId(hostId, result.id) }
    if ('deleted' in result) return { ...result, id: remoteScheduleId(hostId, result.id) }
    const [entry] = await this.mapEntries(hostId, [result])
    return entry!
  }
}
