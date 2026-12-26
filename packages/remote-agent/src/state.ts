/**
 * Private state file: token, live port, and liveness metadata.
 *
 * The file is written atomically with mode 0600, exactly once per listener
 * bind: after the web listener has bound and the agent can serve. There is no
 * stopped-state write — whether the recorded process still serves is a
 * host-side probe question, not a document fact.
 *
 * @module dsh-waypoint-agent/state
 */

import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isValidToken, mintToken } from './auth.ts'
import { stateDirectory } from './config.ts'

/** Current state-file schema version. */
export const STATE_VERSION = 2

/** Discovery document written by an agent after its listener binds. */
export interface AgentState {
  readonly version: typeof STATE_VERSION
  readonly token: string
  readonly port: number
  readonly pid: number
  readonly startedAt: string
  readonly updatedAt: string
  readonly agentVersion: string
  readonly dshVersion: string
  readonly url: string
}

/** State fields known before the listener binds. */
export interface PendingState {
  readonly version: typeof STATE_VERSION
  readonly token: string
  readonly pid: number
  readonly startedAt: string
  readonly updatedAt: string
  readonly agentVersion: string
  readonly dshVersion: string
}

/** Result of opening the state file before the web listener is known. */
export interface OpenedState {
  readonly token: string
  /** Parsed version-2 record when one was readable; undefined otherwise. */
  readonly existing: AgentState | undefined
  /** Whether a state file existed and could be read as text. */
  readonly fileExisted: boolean
}

/** Parse and validate a state file's JSON. */
export function parseState(raw: string): AgentState {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    throw new Error(`dsh-waypoint-agent: state file is not valid JSON`, { cause: error })
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('dsh-waypoint-agent: state file is not a JSON object')
  }
  const record = value as Record<string, unknown>
  if (record.version !== STATE_VERSION) {
    throw new Error(`dsh-waypoint-agent: unsupported state version ${String(record.version)}`)
  }
  if (typeof record.token !== 'string' || !isValidToken(record.token)) {
    throw new Error('dsh-waypoint-agent: state file token is malformed')
  }
  if (typeof record.port !== 'number' || !Number.isInteger(record.port) || record.port <= 0) {
    throw new Error('dsh-waypoint-agent: state file port is malformed')
  }
  if (typeof record.pid !== 'number' || typeof record.startedAt !== 'string') {
    throw new Error('dsh-waypoint-agent: state file liveness metadata is malformed')
  }
  if (typeof record.url !== 'string') {
    throw new Error('dsh-waypoint-agent: state file url is malformed')
  }
  return {
    version: STATE_VERSION,
    token: record.token,
    port: record.port,
    pid: record.pid,
    startedAt: record.startedAt,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : record.startedAt,
    agentVersion: typeof record.agentVersion === 'string' ? record.agentVersion : 'unknown',
    dshVersion: typeof record.dshVersion === 'string' ? record.dshVersion : 'unknown',
    url: record.url,
  }
}

/** Read an existing state file, or undefined when it does not exist. */
export async function readState(file: string): Promise<AgentState | undefined> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return parseState(raw)
}

/**
 * Resolve the token and the readable existing record, if any.
 *
 * A missing, older-version or malformed record is treated as absent: the file
 * is runtime metadata, and holding the host down over a record this build cannot
 * read would strand every process behind it. Whatever it holds is overwritten
 * atomically when the listener binds.
 */
export async function openState(file: string, configuredToken: string): Promise<OpenedState> {
  let existing: AgentState | undefined
  let fileExisted = false
  try {
    const raw = await readFile(file, 'utf8')
    fileExisted = true
    existing = parseState(raw)
  } catch {
    existing = undefined
  }
  const token = configuredToken !== ''
    ? configuredToken
    : existing?.token ?? mintToken()
  if (!isValidToken(token)) {
    throw new Error(`dsh-waypoint-agent: token must be at least 16 characters`)
  }
  return { token, existing, fileExisted }
}

/** Atomically write the private state file with mode 0600. */
export async function writeState(file: string, state: AgentState): Promise<void> {
  // Tighten only a directory this call created. `stateFile` is configurable, and
  // pointing it at a shared directory (an account's home, for example) must not
  // narrow that directory's mode out from under whatever else lives there; the
  // state file itself is still written 0600.
  const directory = stateDirectory(file)
  const existed = await stat(directory).then(() => true, () => false)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!existed) await chmod(directory, 0o700).catch(() => undefined)
  const temp = `${file}.${randomUUID()}.tmp`
  const body = `${JSON.stringify(state, null, 2)}\n`
  await writeFile(temp, body, { encoding: 'utf8', mode: 0o600 })
  await chmod(temp, 0o600)
  await rename(temp, file)
}

/** Build the fields known before the listener binds. */
export function pendingState(input: {
  readonly token: string
  readonly pid: number
  readonly startedAt: string
  readonly agentVersion: string
  readonly dshVersion: string
}): PendingState {
  return {
    version: STATE_VERSION,
    token: input.token,
    pid: input.pid,
    startedAt: input.startedAt,
    updatedAt: input.startedAt,
    agentVersion: input.agentVersion,
    dshVersion: input.dshVersion,
  }
}

/** Build the final state value after the web listener binds. */
export function withListener(
  state: PendingState,
  listener: { readonly port: number; readonly url: string },
  now = new Date().toISOString(),
): AgentState {
  return { ...state, port: listener.port, url: listener.url, updatedAt: now }
}

/**
 * Why another `dsh web` on this `DSH_HOME` must not start.
 *
 * Two processes share one `agent.json`, and each rewrite clobbers the other: the
 * survivor's port gets replaced by a dead one, discovery then reports a listener
 * nobody holds, and the host looks like it is failing at random. The local plugin
 * cannot prevent this from its side — it never learns about the second process
 * until the file is already wrong — so the process that would be second is the
 * only place the rule can be enforced.
 *
 * The judgement is deliberately narrow and probe-only. A `pid` that is gone, or
 * one the kernel has recycled onto something else, means the file describes
 * nobody, and refusing to start would wedge a host over a stale record nobody is
 * maintaining. Only a *live* process that still looks like `dsh` counts as a
 * witness, which is the same test the installer applies to `web.pid`.
 *
 * @param state - the parsed state file this process is about to claim.
 * @param probe - process inspection, injected so the rule is testable without
 *   starting two real servers: `{ alive, command }` for a pid.
 * @returns the refusal, or undefined when starting is safe.
 */
export function describeLiveSquatter(
  state: AgentState,
  probe: (pid: number) => { readonly alive: boolean, readonly command: string },
): string | undefined {
  // This process, or one already recorded as stopped, describes no squatter: the
  // first is us, and the second exited normally and left its note.
  if (state.pid === process.pid) return undefined
  const { alive, command } = probe(state.pid)
  if (!alive) return undefined
  // An unreadable command line keeps the record: `ps` is not guaranteed in a
  // minimal container, and refusing or proceeding on an unnameable pid both
  // guess. Starting is the reversible guess — two processes can be cleaned up,
  // while a host that will not boot needs a person.
  if (command === '') return undefined
  // Anything that is not node/dsh is a recycled pid, not a squatter: killing or
  // refusing because a number now belongs to `nginx` turns a guard into a hazard
  // on a shared host.
  if (!/(^|\/)(node|dsh)(?:-MainThread)?(?:\s|$)|dsh-waypoint/u.test(command)) return undefined
  return `another DSH web is already running for this DSH_HOME: pid ${String(state.pid)} (${command})`
}
