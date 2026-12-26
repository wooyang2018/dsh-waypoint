/**
 * Persistent record of native terminals created by this plugin profile.
 *
 * The remote DSH terminal controller owns the PTYs; this file only remembers
 * which ones this plugin created so the local "allow remote terminals" switch
 * can still close them after the local Host restarts. Entries are keyed by
 * host, remote Session and native terminal id.
 *
 * Writes are serialised and atomic. A missing or corrupt file is treated as an
 * empty set (with a warning) so terminal use is never blocked by local state.
 *
 * @module dsh-waypoint/remote/owned-terminals
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeTextAtomic } from '../atomic-write.ts'

/** One native terminal this plugin created. */
export interface OwnedTerminal {
  readonly hostId: string
  readonly remoteSessionId: string
  readonly terminalId: string
}

const FILE_NAME = 'owned-terminals.json'
const FORMAT_VERSION = 1
const MAX_FIELD_LENGTH = 256

/** Stable map key for one owned terminal. */
export function ownedTerminalKey(entry: OwnedTerminal): string {
  return `${entry.hostId}\u0000${entry.remoteSessionId}\u0000${entry.terminalId}`
}

function isOwnedTerminal(value: unknown): value is OwnedTerminal {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.hostId === 'string' && record.hostId !== '' && record.hostId.length <= MAX_FIELD_LENGTH
    && typeof record.remoteSessionId === 'string' && record.remoteSessionId !== '' && record.remoteSessionId.length <= MAX_FIELD_LENGTH
    && typeof record.terminalId === 'string' && /^[\w-]{1,128}$/u.test(record.terminalId)
}

/** Serialised, atomic persistence for {@link OwnedTerminal}. */
export class OwnedTerminalStore {
  readonly #file: string
  readonly #warn: (message: string) => void
  readonly #entries = new Map<string, OwnedTerminal>()
  #loaded: Promise<void> | undefined
  #writeChain: Promise<void> = Promise.resolve()
  #dirty = false

  constructor(stateDir: string, warn: (message: string) => void = () => {}) {
    this.#file = join(stateDir, FILE_NAME)
    this.#warn = warn
  }

  /** Load persisted entries once; a missing or malformed file leaves the set empty. */
  load(): Promise<void> {
    this.#loaded ??= this.#read()
    return this.#loaded
  }

  async #read(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.#file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#warn(`could not read ${this.#file}: ${String(error)}`)
      }
      return
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
      const record = parsed as { version?: unknown; entries?: unknown }
      if (record.version !== FORMAT_VERSION || !Array.isArray(record.entries)) throw new Error('unsupported shape')
      for (const entry of record.entries) {
        if (!isOwnedTerminal(entry)) throw new Error('malformed owned terminal entry')
        this.#entries.set(ownedTerminalKey(entry), entry)
      }
    } catch (error) {
      this.#warn(`ignoring unreadable ${this.#file}: ${String(error)}`)
      this.#entries.clear()
    }
  }

  /** Snapshot of the loaded entries. Call {@link load} first. */
  entries(): readonly OwnedTerminal[] {
    return [...this.#entries.values()]
  }

  /** Record one entry in memory and schedule an atomic persist. */
  record(entry: OwnedTerminal): void {
    this.#entries.set(ownedTerminalKey(entry), entry)
    this.#schedulePersist()
  }

  /** Remove one entry in memory and schedule an atomic persist. */
  forget(entry: OwnedTerminal): void {
    if (!this.#entries.delete(ownedTerminalKey(entry))) return
    this.#schedulePersist()
  }

  /** Wait for all scheduled writes to settle. */
  async flush(): Promise<void> {
    await this.#writeChain
  }

  #schedulePersist(): void {
    this.#dirty = true
    this.#writeChain = this.#writeChain.then(async () => {
      if (!this.#dirty) return
      this.#dirty = false
      const document = JSON.stringify({ version: FORMAT_VERSION, entries: [...this.#entries.values()] }, null, 2)
      try {
        await writeTextAtomic(this.#file, `${document}\n`, 0o600)
      } catch (error) {
        this.#warn(`could not write ${this.#file}: ${String(error)}`)
      }
    })
  }
}
