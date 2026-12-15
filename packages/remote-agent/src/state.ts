/**
 * Private state file: token, live port, and liveness metadata.
 *
 * The file is written atomically with mode 0600. It is the discovery channel
 * used by the local plugin over SSH; it deliberately contains no DSH API
 * keys, workspace contents, or session data.
 *
 * @module dsh-waypoint-agent/state
 */

import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isValidToken, mintToken } from './auth.ts'
import { stateDirectory } from './config.ts'

/** Current state-file schema version. */
export const STATE_VERSION = 1

/** Discovery document written by a running agent. */
export interface AgentState {
  readonly version: typeof STATE_VERSION
  readonly token: string
  readonly port: number | null
  readonly pid: number
  readonly startedAt: string
  readonly updatedAt: string
  readonly agentVersion: string
  readonly dshVersion: string
  readonly url: string | null
  readonly stoppedAt?: string
}

/** Result of opening the state file before the web listener is known. */
export interface OpenedState {
  readonly state: AgentState
  readonly token: string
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
  if (record.port !== null && (typeof record.port !== 'number' || !Number.isInteger(record.port))) {
    throw new Error('dsh-waypoint-agent: state file port is malformed')
  }
  if (typeof record.pid !== 'number' || typeof record.startedAt !== 'string') {
    throw new Error('dsh-waypoint-agent: state file liveness metadata is malformed')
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
    url: typeof record.url === 'string' ? record.url : null,
    ...typeof record.stoppedAt === 'string' ? { stoppedAt: record.stoppedAt } : {},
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
 * Open the durable state: reuse the existing token by default, honor an
 * explicitly configured token, and mint when neither is available.
 */
export async function openState(
  file: string,
  configuredToken: string,
  metadata: { readonly agentVersion: string; readonly dshVersion: string },
): Promise<OpenedState> {
  const existing = await readState(file)
  const token = configuredToken !== ''
    ? configuredToken
    : existing?.token ?? mintToken()
  if (!isValidToken(token)) {
    throw new Error(`dsh-waypoint-agent: token must be at least ${16} characters`)
  }
  const now = new Date().toISOString()
  const state: AgentState = {
    version: STATE_VERSION,
    token,
    port: existing?.port ?? null,
    pid: process.pid,
    startedAt: now,
    updatedAt: now,
    agentVersion: metadata.agentVersion,
    dshVersion: metadata.dshVersion,
    url: existing?.url ?? null,
  }
  return { state, token, fileExisted: existing !== undefined }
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

/** Build the next state value after the web listener binds. */
export function withListener(
  state: AgentState,
  listener: { readonly port: number; readonly url: string },
  now = new Date().toISOString(),
): AgentState {
  return { ...state, port: listener.port, url: listener.url, updatedAt: now }
}

/** Build the final state value when the plugin unloads. */
export function withStopped(state: AgentState, now = new Date().toISOString()): AgentState {
  return { ...state, port: null, url: null, updatedAt: now, stoppedAt: now }
}

/**
 * Whether a state file names another owner that has not recorded its own stop.
 *
 * The mirror image of {@link describeLiveSquatter}: that one keeps a *second*
 * process from starting, this one keeps the *first* from erasing the second's
 * record on the way out. A process that exited while this one still served wrote
 * its own final state over the file; writing ours unconditionally would then
 * overwrite the survivor's port with `null` and make the host look stopped while
 * the listener is still serving.
 *
 * A record whose owner has stopped is safe to replace — that is the ordinary
 * restart, where the file should end up saying what this process did. A record
 * naming this process is ours. Only a record naming a different pid with no
 * `stoppedAt` is somebody else's to keep.
 *
 * This predicate reads only `stoppedAt`; it does not probe whether the other pid
 * is still alive. That judgement belongs to {@link describeLiveSquatter}, which
 * takes a `probe` for it. A record left by a killed process has no `stoppedAt`,
 * so it is kept here; the next startup probe classifies that pid as dead.
 *
 * @param current - the state file read just before this write, if any.
 * @param self - this process's pid.
 * @returns true when the file must be left alone.
 */
export function stateOwnedByOther(current: AgentState | undefined, self: number): boolean {
  return current !== undefined && current.pid !== self && current.stoppedAt === undefined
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
 * The judgement is deliberately narrow. A `pid` that is gone, or one the kernel
 * has recycled onto something else, means the file describes nobody, and refusing
 * to start would wedge a host over a stale record nobody is maintaining. Only a
 * *live* process that still looks like `dsh` counts as a witness, which is the
 * same test the installer applies to `web.pid`.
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
  if (state.stoppedAt !== undefined) return undefined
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
  if (!/(^|\/)(node|dsh)(\s|$)|dsh-waypoint/u.test(command)) return undefined
  return `another DSH web is already running for this DSH_HOME: pid ${String(state.pid)} (${command})`
}
