/**
 * Durable host registry.
 *
 * One JSON document, mode 0600, serialized through an in-process mutation
 * queue. The token lives here and is never returned to the browser.
 *
 * @module dsh-waypoint/hosts/store
 */

import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isHostId } from './id.ts'
import type { HostRecord } from './types.ts'

/** Current on-disk schema version. */
export const HOST_STORE_VERSION = 1

/** Load result, including non-fatal malformed-record warnings. */
export interface HostStoreLoad {
  readonly hosts: HostRecord[]
  readonly warnings: string[]
}

interface HostStoreFile {
  readonly version: number
  readonly hosts: readonly HostRecord[]
}

/** Whether a value is a complete host record. */
export function isHostRecord(value: unknown): value is HostRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string'
    && isHostId(record.id)
    && typeof record.label === 'string'
    && record.label.length > 0
    && record.label.length <= 120
    && typeof record.sshTarget === 'string'
    && record.sshTarget.length > 0
    && (record.sshPort === null || (typeof record.sshPort === 'number' && Number.isInteger(record.sshPort)))
    && (record.remoteAgentPort === null || (typeof record.remoteAgentPort === 'number' && Number.isInteger(record.remoteAgentPort)))
    && (record.token === null || (typeof record.token === 'string' && record.token.length >= 16))
    && (record.proxyToken === undefined || record.proxyToken === null
      || (typeof record.proxyToken === 'string' && record.proxyToken.length >= 16))
    // Absent means "follow the profile default"; anything else must be a known
    // source, so a hand-edited registry cannot introduce a third state.
    && (record.modelSource === undefined || record.modelSource === null
      || record.modelSource === 'proxy' || record.modelSource === 'direct')
    // Port history is a preference and is validated as one: every entry has to be
    // a real TCP port, or a hand-edited registry could ask for a tunnel to
    // nowhere on every reconnect.
    && (record.publishedPorts === undefined || record.publishedPorts === null
      || (Array.isArray(record.publishedPorts)
        && record.publishedPorts.every(port => typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65_535)))
    && typeof record.autoConnect === 'boolean'
    && typeof record.createdAt === 'string'
    && typeof record.updatedAt === 'string'
}

/**
 * Which uniqueness rule a record would break, if any.
 *
 * A host is identified two ways — the id the registry keys on and the SSH
 * destination a person types — and both are unique. The rule lives here because
 * this file owns the registry; the answer is the colliding value, so a caller
 * can name what it found while keeping its own error type and wording.
 *
 * @param hosts - registered records, in registry order.
 * @param record - candidate record's identity.
 * @returns the colliding id or destination; `undefined` when neither repeats.
 */
export function duplicateHostProblem(
  hosts: readonly HostRecord[],
  record: { readonly id: string; readonly sshTarget: string },
): string | undefined {
  // Whole-list passes rather than one pass with both tests: a record that collides
  // on both counts is reported as the id, exactly as the two separate checks did.
  for (const host of hosts) if (host.id === record.id) return record.id
  for (const host of hosts) if (host.sshTarget === record.sshTarget) return record.sshTarget
  return undefined
}

/** Serialized host registry. */
export class HostStore {
  readonly file: string
  #queue: Promise<unknown> = Promise.resolve()

  constructor(file: string) {
    this.file = file
  }

  /** Load valid records; malformed entries are skipped with a warning. */
  async load(): Promise<HostStoreLoad> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { hosts: [], warnings: [] }
      throw error
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new Error(`host registry ${this.file} is not valid JSON`, { cause: error })
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`host registry ${this.file} is not a JSON object`)
    }
    const document = parsed as Partial<HostStoreFile>
    if (document.version !== HOST_STORE_VERSION) {
      throw new Error(`host registry ${this.file} has unsupported version ${String(document.version)}`)
    }
    if (!Array.isArray(document.hosts)) {
      throw new Error(`host registry ${this.file} has no hosts array`)
    }

    const hosts: HostRecord[] = []
    const warnings: string[] = []
    const seen = new Set<string>()
    for (const [index, entry] of document.hosts.entries()) {
      if (!isHostRecord(entry)) {
        warnings.push(`host registry entry ${index} is malformed and was ignored`)
        continue
      }
      if (seen.has(entry.id)) {
        warnings.push(`host registry entry ${index} duplicates id ${entry.id} and was ignored`)
        continue
      }
      seen.add(entry.id)
      hosts.push(entry)
    }
    return { hosts, warnings }
  }

  /** Current records. */
  async list(): Promise<HostRecord[]> {
    return (await this.load()).hosts
  }

  /** Add one record, rejecting a duplicate id or destination. */
  async add(record: HostRecord): Promise<HostRecord> {
    await this.#mutate(hosts => {
      const duplicate = duplicateHostProblem(hosts, record)
      if (duplicate !== undefined) throw new Error(`host ${duplicate} already exists`)
      return [...hosts, record]
    })
    return record
  }

  /** Merge a patch into one record. */
  async update(id: string, patch: Partial<HostRecord>): Promise<HostRecord> {
    return this.#mutate(hosts => {
      const index = hosts.findIndex(host => host.id === id)
      if (index < 0) throw new Error(`host ${id} does not exist`)
      const next: HostRecord = { ...hosts[index]!, ...patch, id }
      if (!isHostRecord(next)) throw new Error(`host ${id} update produced an invalid record`)
      const copy = [...hosts]
      copy[index] = next
      return copy
    }).then(records => records.find(host => host.id === id)!)
  }

  /**
   * Remove one record, answering whether this call removed it.
   *
   * The existence check runs inside the serialised write, so two concurrent
   * removals of the same id answer `true` and `false` rather than both claiming
   * to have deleted it. An id that is not there still costs one write of an
   * unchanged registry: skipping it would need `#mutate` to report whether the
   * list changed, which no caller needs yet.
   */
  async remove(id: string): Promise<boolean> {
    let removed = false
    await this.#mutate(hosts => {
      removed = hosts.some(host => host.id === id)
      return removed ? hosts.filter(host => host.id !== id) : hosts
    })
    return removed
  }

  async #mutate(change: (hosts: HostRecord[]) => HostRecord[]): Promise<HostRecord[]> {
    const run = async (): Promise<HostRecord[]> => {
      const loaded = await this.load()
      const next = change(loaded.hosts)
      // Validate before writing, not after reading. `load()` drops a record it
      // cannot parse — with only a warning — so an invalid record written here
      // would exist in this process and vanish on the next start, which reads
      // as "the host disappeared by itself".
      for (const record of next) {
        if (!isHostRecord(record as unknown)) {
          const id = (record as { id?: unknown }).id
          throw new Error(`host registry update produced an invalid record: ${JSON.stringify(id)}`)
        }
      }
      await this.#write(next)
      return next
    }
    const task = this.#queue.then(run, run)
    this.#queue = task.then(() => undefined, () => undefined)
    return task
  }

  async #write(hosts: readonly HostRecord[]): Promise<void> {
    // Tighten only a directory this call created. `stateDir` is configurable,
    // and pointing it at a shared directory must not narrow that directory's
    // mode out from under whatever else lives there; the registry file itself is
    // still written 0600.
    const directory = dirname(this.file)
    const existed = await stat(directory).then(() => true, () => false)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!existed) await chmod(directory, 0o700).catch(() => undefined)
    const temp = `${this.file}.${randomUUID()}.tmp`
    const document: HostStoreFile = { version: HOST_STORE_VERSION, hosts }
    await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await chmod(temp, 0o600)
    await rename(temp, this.file)
  }
}
