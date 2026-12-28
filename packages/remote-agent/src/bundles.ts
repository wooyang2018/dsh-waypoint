/**
 * Native reconciliation of the managed optional DSH bundles and the record of
 * a user's own choice to turn one off.
 *
 * The native `pluginManager` remains the only writer of the profile manifest:
 * this module only reads `listBundles` and asks `setBundleEnabled(name, true)`
 * for a bundle that is not opted out. A bundle's `enabled:false` alone cannot
 * tell "off by default" from "turned off by a person", so the agent keeps its
 * own small ledger in `$DSH_HOME/waypoint-agent/managed-bundles.json` and
 * follows native `plugin-manager/changed` events. A user's off switch wins over
 * `autoProvision`; the local plugin decides whether that authorization exists.
 *
 * @module dsh-waypoint-agent/bundles
 */

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  MANAGED_REMOTE_BUNDLES,
  type ManagedBundleEnsureResult,
  type ManagedBundleId,
  type ManagedBundleUnavailableReason,
} from '@dsh-waypoint/protocol'
import { resolveDshHome, stateDirectory, type ResolvedConfig } from './config.ts'

/** Ledger schema version. */
export const MANAGED_BUNDLES_VERSION = 1

/** Rows whose user-level switch is part of serving the managed feature. */
const REQUIRED_ROWS: Readonly<Record<ManagedBundleId, readonly string[]>> = {
  timeline: ['timeline-experimental'],
  forge: ['forge-session', 'forge-panel', 'worktree'],
}

/** Persistent observation for one managed bundle. */
export interface BundleLedgerEntry {
  /** Last effective native selection this agent observed. */
  enabled?: boolean
  /** Whether the person turned the bundle off; automatic enablement never clears this. */
  optedOut?: boolean
  /** Whether a required plugin row was turned off by the person. */
  rowOptedOut?: boolean
  /** Last effective on/off state of each required row that has a live entry. */
  rows?: Readonly<Record<string, boolean>>
  /** Last native bundle error reported by the manager. */
  message?: string
}

interface LedgerFile {
  readonly version: typeof MANAGED_BUNDLES_VERSION
  readonly bundles: Partial<Record<ManagedBundleId, BundleLedgerEntry>>
}

/** Native manager slice used by this bridge; resolved on every call. */
export interface NativePluginManagerLike {
  listBundles(options?: { readonly names?: readonly string[] }): Promise<unknown>
  setBundleEnabled(name: string, enabled: boolean): Promise<unknown>
  listPlugins?(): Promise<unknown>
}

/** Native readiness of one managed feature, separate from its selection. */
export interface ManagedBundleReadiness {
  forge(): boolean
  timeline(): boolean
}

export interface ManagedBundleLogger {
  warn(...args: unknown[]): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function summaryOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (isRecord(error) && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

function unavailable(reason: ManagedBundleUnavailableReason, changed: boolean, message: string): ManagedBundleEnsureResult {
  return { status: 'unavailable', changed, reason, message }
}

function emptyLedger(): LedgerFile {
  return { version: MANAGED_BUNDLES_VERSION, bundles: {} }
}

/** Read and validate the persisted ledger. A missing file is an empty ledger. */
async function readLedger(file: string): Promise<{ ledger: LedgerFile, readable: boolean }> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ledger: emptyLedger(), readable: true }
    return { ledger: emptyLedger(), readable: false }
  }
  try {
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || value.version !== MANAGED_BUNDLES_VERSION || !isRecord(value.bundles)) {
      return { ledger: emptyLedger(), readable: false }
    }
    const bundles: Partial<Record<ManagedBundleId, BundleLedgerEntry>> = {}
    for (const id of Object.keys(MANAGED_REMOTE_BUNDLES) as ManagedBundleId[]) {
      const entry = value.bundles[id]
      if (isRecord(entry)) {
        bundles[id] = {
          ...typeof entry.enabled === 'boolean' ? { enabled: entry.enabled } : {},
          ...entry.optedOut === true ? { optedOut: true } : {},
          ...entry.rowOptedOut === true ? { rowOptedOut: true } : {},
          ...rowStates(entry.rows) === undefined ? {} : { rows: rowStates(entry.rows) },
          ...typeof entry.message === 'string' ? { message: entry.message } : {},
        }
      }
    }
    return { ledger: { version: MANAGED_BUNDLES_VERSION, bundles }, readable: true }
  } catch {
    return { ledger: emptyLedger(), readable: false }
  }
}

async function writeLedger(file: string, ledger: LedgerFile): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(file), `.managed-bundles-${randomUUID()}.tmp`)
  await writeFile(temporary, JSON.stringify({ version: ledger.version, bundles: ledger.bundles }, undefined, 2) + '\n', { mode: 0o600 })
  try {
    await rename(temporary, file)
  } catch (error) {
    // On Windows antivirus/indexers can hold the destination briefly; rename
    // replacement then fails with EPERM/EACCES even though the file is valid.
    // Retry a few times before reporting the ledger unwritable.
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      let last = error
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10 + attempt * 10))
        try {
          await rename(temporary, file)
          last = undefined
          break
        } catch (retryError) { last = retryError }
      }
      if (last !== undefined) {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw last
      }
    } else {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }
  await chmod(file, 0o600).catch(() => undefined)
}

function rowStates(value: unknown): Record<string, boolean> | undefined {
  if (!isRecord(value)) return undefined
  const states: Record<string, boolean> = {}
  for (const [key, state] of Object.entries(value)) {
    if (typeof state === 'boolean') states[key] = state
  }
  return states
}

/**
 * Per-agent native bundle ensurer. One instance lives on the remote agent
 * service; it serializes work per bundle and turns concurrent callers into
 * joiners of the same in-flight native request.
 */
export class ManagedBundleEnsurer {
  readonly #ctx: Context
  readonly #file: string
  readonly #readiness: ManagedBundleReadiness
  readonly #logger: ManagedBundleLogger
  readonly #inFlight = new Map<ManagedBundleId, Promise<ManagedBundleEnsureResult>>()
  readonly #writing = new Set<ManagedBundleId>()
  #ledger: LedgerFile | undefined
  #ledgerWritable = true
  #observing = false
  #observeScheduled = false
  #disposed = false
  /** Serialize ledger writes: observation and ensure can otherwise rename the same temp-to-target file out of order. */
  #persistChain: Promise<void> = Promise.resolve()

  constructor(ctx: Context, config: ResolvedConfig, readiness: ManagedBundleReadiness, logger: ManagedBundleLogger) {
    this.#ctx = ctx
    const stateFile = config.stateFile ?? join(resolveDshHome(), 'waypoint-agent', 'agent.json')
    this.#ledgerWritable = config.stateFile !== undefined
    // A partial config in a direct-construction double may omit stateFile; use
    // a throwaway path when the configured DSH home is absent, so tests never
    // write into a real user's DSH home.
    this.#file = join(stateDirectory(stateFile), 'managed-bundles.json')
    this.#readiness = readiness
    this.#logger = logger
  }

  /** Path of the durable opt-out ledger, for diagnostics and tests. */
  get ledgerFile(): string { return this.#file }

  /** Whether the native plugin manager is present right now. */
  get nativeManagerAvailable(): boolean {
    const manager = this.#manager()
    return manager !== undefined
      && typeof manager.listBundles === 'function'
      && typeof manager.setBundleEnabled === 'function'
  }

  /** Load the ledger before the first answer; one load per process. */
  async start(): Promise<void> {
    if (this.#ledger !== undefined) return
    const loaded = await readLedger(this.#file)
    this.#ledger = loaded.ledger
    this.#ledgerWritable = loaded.readable
    if (!loaded.readable) {
      this.#logger.warn('dsh-waypoint-agent: managed bundle ledger %s is unreadable; opt-outs cannot be confirmed', this.#file)
    }
    if (!this.#observing && typeof this.#ctx.on === 'function') {
      this.#observing = true
      // global: true is required: the native manager emits on its own
      // owner context, and a scoped listener would not receive that event.
      // Observation is read-only and coalesces bursts into one pending pass.
      const changed = (): void => {
        if (this.#observeScheduled) return
        this.#observeScheduled = true
        queueMicrotask(() => {
          this.#observeScheduled = false
          void this.#observe().catch(error => {
            this.#logger.warn('dsh-waypoint-agent: managed bundle observation failed: %s', summaryOf(error))
          })
        })
      }
      this.#ctx.on('plugin-manager/changed' as never, changed as never, { global: true } as never)
    }
  }

  /** Resolve the manager lazily: HMR may replace or remove the service while serving. */
  #manager(): NativePluginManagerLike | undefined {
    return this.#ctx.get('pluginManager') as unknown as NativePluginManagerLike | undefined
  }

  #ready(id: ManagedBundleId): boolean {
    return id === 'forge' ? this.#readiness.forge() : this.#readiness.timeline()
  }

  #entry(id: ManagedBundleId): BundleLedgerEntry {
    return this.#ledger?.bundles[id] ?? {}
  }

  async #persist(): Promise<void> {
    if (this.#ledger === undefined) await this.start()
    if (!this.#ledgerWritable || this.#ledger === undefined) return
    // A native change notification can start observing while an in-flight ensure
    // is still persisting its own older snapshot. Rename both temp files onto the
    // same target out of order and the ledger regresses to the old state, so every
    // write runs behind the same queue and snapshots the ledger when it starts.
    const write = this.#persistChain.then(async () => {
      if (!this.#ledgerWritable || this.#ledger === undefined) return
      try {
        await writeLedger(this.#file, this.#ledger)
      } catch (error) {
        this.#ledgerWritable = false
        this.#logger.warn('dsh-waypoint-agent: could not persist managed bundle ledger: %s', summaryOf(error))
      }
    })
    this.#persistChain = write.then(() => undefined, () => undefined)
    await write
  }

  /** Native `listBundles` record for one managed bundle. */
  async #list(id: ManagedBundleId): Promise<
    | { readonly kind: 'entry'; readonly entry: Record<string, unknown> }
    | { readonly kind: 'result'; readonly result: ManagedBundleEnsureResult }
  > {
    const manager = this.#manager()
    if (manager === undefined || typeof manager.listBundles !== 'function' || typeof manager.setBundleEnabled !== 'function') {
      return { kind: 'result', result: unavailable('manager-unavailable', false, 'the remote DSH profile has no running native plugin manager') }
    }
    const name = MANAGED_REMOTE_BUNDLES[id]
    let listed: unknown
    try {
      listed = await manager.listBundles({ names: [name] })
    } catch (error) {
      return { kind: 'result', result: unavailable('native-failed', false, `native plugin manager could not list ${name}: ${summaryOf(error)}`) }
    }
    if (!Array.isArray(listed)) {
      return { kind: 'result', result: unavailable('native-failed', false, 'native plugin manager returned an invalid bundle list') }
    }
    const entry = listed.find(item => isRecord(item) && item.name === name)
    if (entry === undefined) {
      return { kind: 'result', result: unavailable('bundle-missing', false, `${name} is not installed with this DSH release`) }
    }
    return { kind: 'entry', entry }
  }

  /**
   * Observe each required row's effective switch in the live loader. Only rows
   * that have a live `entryId` are observable; a plugin that is absent because
   * the bundle is disabled is never mistaken for a user-disabled row.
   */
  async #observeRows(id: ManagedBundleId, entry: Record<string, unknown>): Promise<Record<string, boolean>> {
    const manager = this.#manager()
    if (manager === undefined || typeof manager.listPlugins !== 'function') return {}
    let plugins: unknown
    try {
      plugins = await manager.listPlugins()
    } catch {
      return {}
    }
    if (!Array.isArray(plugins)) return {}
    const liveRows = Array.isArray(entry.rows) ? entry.rows.filter(isRecord) : []
    const states: Record<string, boolean> = {}
    for (const rowId of REQUIRED_ROWS[id]) {
      const row = liveRows.find(item => item.rowId === rowId)
      const entryId = row?.entryId
      if (typeof entryId !== 'string') continue
      const plugin = plugins.find(item => isRecord(item) && item.entryId === entryId)
      if (plugin !== undefined && typeof plugin.enabled === 'boolean') states[rowId] = plugin.enabled
    }
    return states
  }

  /** Observe a native manager change and remember any user off switch. */
  async #observe(): Promise<void> {
    if (this.#disposed) return
    if (this.#ledger === undefined) await this.start()
    for (const id of Object.keys(MANAGED_REMOTE_BUNDLES) as ManagedBundleId[]) {
      if (this.#writing.has(id) || this.#inFlight.has(id)) continue
      const listed = await this.#list(id)
      if (listed.kind === 'result') continue
      const previous = this.#entry(id)
      const enabled = listed.entry.enabled === true
      const entry = this.#ledger!.bundles[id] ?? {}
      // The bundle observed as selected on becomes selected off: a person used
      // the native Plugins page. Without this agent's observation the bundle
      // was never selected, which is only its default-off state.
      if (!enabled && previous.enabled === true) entry.optedOut = true
      if (enabled) delete entry.optedOut
      if (enabled) {
        const states = await this.#observeRows(id, listed.entry)
        // A required row observed off is the user's choice; observed on again clears it.
        let rowOptedOut = previous.rowOptedOut === true
        if (Object.values(states).some(on => on === false)) rowOptedOut = true
        if (REQUIRED_ROWS[id].every(rowId => states[rowId] === true)) rowOptedOut = false
        if (rowOptedOut) entry.rowOptedOut = true
        else delete entry.rowOptedOut
        if (Object.keys(states).length > 0) entry.rows = { ...previous.rows, ...states }
      } else {
        delete entry.rows
      }
      entry.enabled = enabled
      this.#ledger!.bundles[id] = entry
    }
    await this.#persist()
  }

  /**
   * Ensure one managed bundle is selected and actually serving.
   *
   * @param id - managed bundle key from the protocol table.
   * @returns the classified native outcome; a throw is only a programming error.
   */
  async ensure(id: ManagedBundleId): Promise<ManagedBundleEnsureResult> {
    if (this.#disposed) return unavailable('native-failed', false, 'the remote agent is shutting down')
    await this.start()
    const running = this.#inFlight.get(id)
    if (running !== undefined) return running
    const promise = this.#ensure(id).finally(() => { this.#inFlight.delete(id) })
    this.#inFlight.set(id, promise)
    return promise
  }

  async #ensure(id: ManagedBundleId): Promise<ManagedBundleEnsureResult> {
    const name = MANAGED_REMOTE_BUNDLES[id]
    if (!this.#ledgerWritable) {
      // An unreadable ledger cannot distinguish a user's off switch from a
      // default-off bundle, so it is not safe to overwrite the choice.
      return unavailable('preferences-unreadable', false, 'managed bundle preferences could not be read or saved; restore the remote DSH home permissions')
    }
    // Confirm the ledger can be saved before any native selection changes.
    await this.#persist()
    if (!this.#ledgerWritable) {
      return unavailable('preferences-unreadable', false, 'managed bundle preferences could not be saved; restore the remote DSH home permissions')
    }
    const entryBefore = this.#entry(id)
    const listed = await this.#list(id)
    if (listed.kind === 'result') return listed.result
    const entry = listed.entry
    const problem = entry.error
    if (problem !== undefined) return this.#refusal(entry, false, problem)
    if (entry.availability === 'missing') {
      return unavailable('bundle-missing', false, `${name} files are missing from this DSH installation`)
    }
    const enabled = entry.enabled === true
    if (enabled) {
      const current = this.#entry(id)
      const states = await this.#observeRows(id, listed.entry)
      const required = REQUIRED_ROWS[id]
      const allRequiredObservedOn = required.every(rowId => states[rowId] === true)
      const rowOptedOut = allRequiredObservedOn
        ? false
        : current.rowOptedOut === true || Object.values(states).some(on => on === false)
      const updated: BundleLedgerEntry = {
        ...current, enabled: true,
        ...Object.keys(states).length > 0 ? { rows: { ...current.rows, ...states } } : {},
      }
      delete updated.optedOut
      if (rowOptedOut) updated.rowOptedOut = true
      else delete updated.rowOptedOut
      this.#ledger!.bundles[id] = updated
      await this.#persist()
      if (rowOptedOut) {
        return {
          status: 'manually-disabled',
          changed: false,
          site: 'row',
          message: `a plugin row required by ${name} was turned off in the remote DSH; waypoint will not enable it again`,
        }
      }
      if (this.#ready(id)) return { status: 'ready', changed: false }
    }
    if (!enabled && (entryBefore.optedOut === true || entryBefore.enabled === true)) {
      // The bundle was observed on and is now off while this agent is alive:
      // a person turned it off outside our in-flight write.
      this.#ledger!.bundles[id] = { ...entryBefore, enabled: false, optedOut: true }
      await this.#persist()
      return {
        status: 'manually-disabled',
        changed: false,
        site: 'bundle',
        message: `${name} was turned off in the remote DSH; waypoint will not enable it again unless you turn it back on`,
      }
    }
    const manager = this.#manager()!
    this.#writing.add(id)
    let settled: unknown
    try {
      settled = await manager.setBundleEnabled(name, true)
    } catch (error) {
      return unavailable('native-failed', false, `native plugin manager refused to enable ${name}: ${summaryOf(error)}`)
    } finally {
      this.#writing.delete(id)
    }
    if (!isRecord(settled)) {
      return unavailable('native-failed', false, 'native plugin manager returned an invalid change result')
    }
    const changed = settled.changed === true
    if (settled.application === 'failed' || settled.application === 'overridden' || settled.application === 'cancelled') {
      return this.#refusal(entry, changed, settled.error ?? { code: settled.application })
    }
    if (settled.application === 'restart-required') {
      const restartReason = typeof settled.restartReason === 'string' && settled.restartReason !== ''
        ? settled.restartReason
        : 'native reload requires a restart'
      this.#ledger!.bundles[id] = { enabled: true }
      await this.#persist()
      return { status: 'restart-required', changed, restartReason }
    }
    if (settled.application !== 'applied') {
      return unavailable('native-failed', changed, `native plugin manager returned unknown application state ${JSON.stringify(settled.application)}`)
    }
    this.#ledger!.bundles[id] = { enabled: true }
    await this.#persist()
    if (this.#ready(id)) return { status: 'ready', changed }
    return unavailable(
      'runtime-missing',
      changed,
      `the native manager accepted ${name} but its service is not serving yet; restart the remote DSH or inspect its logs`,
    )
  }

  /** Classify a native management refusal without losing whether it is about the bundle itself. */
  #refusal(entry: Record<string, unknown>, changed: boolean, problem: unknown): ManagedBundleEnsureResult {
    const code = isRecord(problem) && typeof problem.code === 'string' ? problem.code : undefined
    const diagnostic = isRecord(problem) && typeof problem.diagnostic === 'string' && problem.diagnostic !== ''
      ? problem.diagnostic
      : undefined
    const reason: ManagedBundleUnavailableReason = code === 'incompatible-version' || code === 'unsupported-platform' || code === 'not-bundle'
      || entry.availability === 'missing'
      ? 'bundle-incompatible'
      : 'native-failed'
    const base = diagnostic ?? (code === 'incompatible-version'
      ? 'the bundle is not compatible with the running DSH release'
      : code === 'unsupported-platform'
        ? 'the bundle does not support this remote platform'
        : code === 'not-bundle'
          ? 'the managed bundle is not an installable bundle'
          : code !== undefined ? `native plugin manager rejected the bundle (${code})` : 'native plugin manager could not enable the bundle')
    return unavailable(reason, changed, base)
  }

  /** Stop observing and drop in-flight bookkeeping. The ledger stays on disk. */
  dispose(): void {
    this.#disposed = true
    this.#inFlight.clear()
    this.#writing.clear()
  }
}

/** Whether a context service exposes the minimum native Forge panel readiness. */
export function forgeReadiness(ctx: Context): boolean {
  const gateway = ctx.get('typertGateway')
  const panel = ctx.get('forgePanel') as unknown as object | undefined
  const connection = ctx.get('connection') as unknown as { readonly browserPeer?: unknown } | undefined
  return gateway !== undefined && panel !== undefined && connection?.browserPeer !== undefined && ctx.get('worktrees') !== undefined
}

/** Timeline serving means a composed service with callable `edit`. */
export function timelineReadiness(ctx: Context): boolean {
  const timeline = ctx.get('timeline') as unknown as { readonly edit?: unknown } | undefined
  return timeline !== undefined && typeof timeline.edit === 'function'
}
