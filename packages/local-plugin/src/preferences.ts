/**
 * Durable local preferences for the remote-development plugin.
 *
 * Today this holds only the Agent tools switches. It lives beside
 * `hosts.json` and `mirrors.json` rather than in the profile patch because the
 * Settings page flips it live: the service reads the in-memory value on every
 * model step, so no Loader reload or plugin restart is needed.
 *
 * Like the host registry, the file is a versioned JSON document written 0600
 * through a temporary file and a rename. A damaged document must never keep
 * the plugin from starting, so it reads as "all defaults" with a warning
 * instead of throwing; the next switch write replaces it.
 *
 * @module dsh-waypoint/preferences
 */

import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import {
  AGENT_TOOL_GROUP_ORDER,
  AGENT_TOOL_SETTINGS_DEFAULT,
  type AgentToolGroup,
  type AgentToolSettings,
} from './agent-tools.ts'
import {
  readSecuritySettings,
  SECURITY_SETTINGS_DEFAULT,
  type SecuritySettings,
} from './security-settings.ts'

/** Current on-disk schema version. */
export const PREFERENCES_VERSION = 1

/** Load result: the switches plus non-fatal problems to log. */
export interface PreferencesLoad {
  readonly agentTools: AgentToolSettings
  readonly security: SecuritySettings
  readonly warnings: readonly string[]
}

interface PreferencesFile {
  readonly version: number
  readonly agentTools?: Partial<AgentToolSettings>
  readonly security?: Partial<SecuritySettings>
}

/** A copy of the shipped defaults. */
function defaults(): AgentToolSettings {
  return { ...AGENT_TOOL_SETTINGS_DEFAULT }
}

/** A writable copy of the switches while a document is being parsed. */
type MutableAgentToolSettings = { -readonly [K in AgentToolGroup]: boolean }

/** Read switches out of one (possibly malformed) section. */
function readAgentTools(
  section: unknown,
  warnings: string[],
): AgentToolSettings {
  const settings: MutableAgentToolSettings = { ...AGENT_TOOL_SETTINGS_DEFAULT }
  if (typeof section !== 'object' || section === null || Array.isArray(section)) {
    if (section !== undefined) warnings.push('preferences agentTools is not an object; using defaults')
    return settings
  }
  const values = section as Record<string, unknown>
  for (const group of AGENT_TOOL_GROUP_ORDER) {
    if (!(group in values)) continue
    const value = values[group]
    if (typeof value !== 'boolean') {
      warnings.push(`preferences agentTools.${group} is not a boolean; using default`)
      continue
    }
    settings[group] = value
  }
  return settings
}

/** Serialized local preferences. */
export class PreferencesStore {
  readonly file: string
  #queue: Promise<unknown> = Promise.resolve()

  constructor(file: string) {
    this.file = file
  }

  /** Load the document; a missing file, or one this build cannot read, means defaults. */
  async load(): Promise<PreferencesLoad> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { agentTools: defaults(), security: { ...SECURITY_SETTINGS_DEFAULT }, warnings: [] }
      }
      throw error
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      return {
        agentTools: defaults(),
        security: { ...SECURITY_SETTINGS_DEFAULT },
        warnings: [`preferences ${this.file} is not valid JSON (${String(error)}); using defaults`],
      }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        agentTools: defaults(),
        security: { ...SECURITY_SETTINGS_DEFAULT },
        warnings: [`preferences ${this.file} is not a JSON object; using defaults`],
      }
    }

    const document = parsed as Partial<PreferencesFile>
    const warnings: string[] = []
    if (document.version !== PREFERENCES_VERSION) {
      warnings.push(`preferences ${this.file} has unsupported version ${String(document.version)}; using defaults`)
      return { agentTools: defaults(), security: { ...SECURITY_SETTINGS_DEFAULT }, warnings }
    }
    return {
      agentTools: readAgentTools(document.agentTools, warnings),
      security: readSecuritySettings(document.security, warnings),
      warnings,
    }
  }

  /** Replace the stored switches; writes are serialized and atomic. */
  async save(
    agentTools: AgentToolSettings,
    security: SecuritySettings = SECURITY_SETTINGS_DEFAULT,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      await this.#write({
        version: PREFERENCES_VERSION,
        agentTools: {
          hosts: agentTools.hosts,
          workspaces: agentTools.workspaces,
          sessions: agentTools.sessions,
        },
        security: {
          allowPortForwarding: security.allowPortForwarding,
          allowRemoteTerminal: security.allowRemoteTerminal,
          allowLocalModelCredentials: security.allowLocalModelCredentials,
        },
      })
    }
    const task = this.#queue.then(run, run)
    this.#queue = task.then(() => undefined, () => undefined)
    return task
  }

  async #write(document: PreferencesFile): Promise<void> {
    // Tighten only a directory this call created: `stateDir` is configurable,
    // and pointing it at a shared directory must not narrow that directory's
    // mode out from under whatever else lives there.
    const directory = dirname(this.file)
    const existed = await stat(directory).then(() => true, () => false)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!existed) await chmod(directory, 0o700).catch(() => undefined)
    const temp = `${this.file}.${randomUUID()}.tmp`
    await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await chmod(temp, 0o600)
    await rename(temp, this.file)
  }
}
