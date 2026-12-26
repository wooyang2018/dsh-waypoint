/**
 * Remote PTY manager.
 *
 * The pseudoterminal lives in this agent's own process: `node-pty` forks it,
 * so the shell is a direct child of the agent. There is no helper program, no
 * inline interpreter payload and no separate control descriptor — the process
 * tree a host's monitoring sees is the same shape as any terminal multiplexer
 * running under a long-lived Node process.
 *
 * Every creation is admitted first: the directory must already be known to this
 * host (a registered workspace or a Session's working directory), and an
 * explicit `shellPath` must be the login shell or a well-known POSIX shell.
 * Creation, refusal, exit and close are logged with the pid and path so an
 * operator can account for each shell that ran, and a terminal nobody types
 * into closes after a configurable idle period.
 *
 * @module dsh-waypoint-agent/terminal
 */

import { accessSync, constants, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { basename, isAbsolute, resolve, sep } from 'node:path'
import { AGENT_TERMINAL_BUFFER_BYTES, AGENT_TERMINAL_MAX_COLS, AGENT_TERMINAL_MAX_ROWS, RemoteProtocolError, type RemoteTerminalCreateRequest, type RemoteTerminalFrame, type RemoteTerminalInfo, type RemoteTerminalInput } from '@dsh-waypoint/protocol'
import { AsyncQueue } from './queue.ts'
import type { PtyProcess } from './pty.ts'

/**
 * Frames one attachment may buffer before the stream fails.
 *
 * The history is bounded by bytes, but a live stream buffers frames; 512 is far
 * more than a screenful of output and small enough that a caller which stops
 * reading fails loudly instead of growing the agent's heap.
 */
const ATTACH_BUFFER_FRAMES = 512

/**
 * How long teardown waits for a PTY child to exit after `SIGHUP`.
 *
 * A child that ignores the signal must not hang shutdown, but the wait has to
 * be long enough to matter: the crash this bounds is a socket error arriving
 * after the last frame, so returning early is what leaves the error unowned.
 */
const EXIT_BACKSTOP_MS = 2_000

/** Bounds on the idle sweep, so a tiny configured timeout still has a timer. */
const MIN_IDLE_SWEEP_MS = 10
const MAX_IDLE_SWEEP_MS = 60_000

/**
 * How long a finished terminal stays attachable before its record is dropped.
 *
 * A client that reloads lists the roster and re-attaches to the terminal it was
 * showing; that round trip completes in seconds. Keeping the last screen for a
 * minute costs at most 512 KiB per dead terminal and lets a refresh still
 * explain how a shell ended.
 */
const RETIRED_RETENTION_MS = 60_000

/** Sweep period when idle close is switched off (`idleTimeoutMs: 0`). */
const RETIRED_SWEEP_MS = 15_000

/**
 * Shells accepted for an explicit `shellPath`, besides the host's login shell.
 *
 * The local plugin only ever offers the login shell it discovered on this host,
 * so this list exists for a caller that names a common shell explicitly; it
 * deliberately excludes interpreter paths and user-writable directories.
 */
const KNOWN_SHELLS = [
  '/bin/bash',
  '/bin/sh',
  '/bin/zsh',
  '/bin/fish',
  '/usr/bin/bash',
  '/usr/bin/sh',
  '/usr/bin/zsh',
  '/usr/bin/fish',
]

interface Listener {
  (frame: RemoteTerminalFrame): void
}

interface TerminalRecord {
  readonly id: string
  info: RemoteTerminalInfo
  readonly pty: PtyProcess
  readonly listeners: Set<Listener>
  readonly history: RemoteTerminalFrame[]
  historyBytes: number
  sequence: number
  closed: boolean
  /** When the client last typed into this terminal; drives the idle timeout. */
  lastActivity: number
  /**
   * When the shell finished, or null while it is still running.
   *
   * Drives the retention window: a record is kept for a reload to attach to and
   * then dropped, because its history is the largest thing it holds.
   */
  retiredAt: number | null
  /** Resolves once the PTY child has exited, for `close`/`dispose` to await. */
  readonly exited: Promise<void>
}

/** What the manager needs from its owner besides a PTY allocator. */
export interface RemoteTerminalManagerOptions {
  /** Allocate one PTY; injected so tests can drive the manager without a native binding. */
  readonly spawnPty: (request: { readonly shell: string; readonly cwd: string; readonly cols: number; readonly rows: number }) => PtyProcess
  /**
   * Directories a terminal may open in: registered workspaces and Session
   * working directories, as last seen by this host.
   */
  readonly roots: () => Promise<readonly string[]>
  /** Audit sink: one human-readable line per creation, refusal, exit and close. */
  readonly log?: (line: string) => void
  /** Close a terminal after this many milliseconds without client input; `0` disables. */
  readonly idleTimeoutMs?: number
}

/** The passwd login shell, when the platform can report it. */
function passwdLoginShell(): string | undefined {
  try {
    return userInfo().shell ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the remote user's login shell.
 * Prefer the passwd entry, then $SHELL; accept only an executable absolute path.
 * @param env - process environment; `SHELL` is the second candidate.
 * @param loginShell - passwd shell; defaults to the running account's entry.
 * @param executable - executable check, injectable for tests.
 * @returns the login shell, or `/bin/bash` when no candidate is executable.
 */
export function resolveLoginShell(
  env: NodeJS.ProcessEnv = process.env,
  loginShell: string | undefined = passwdLoginShell(),
  executable: (path: string) => boolean = isExecutableFile,
): string {
  for (const candidate of [loginShell, env.SHELL]) {
    const path = candidate?.trim()
    if (path === undefined || path === '' || !path.startsWith('/')) continue
    if (executable(path)) return path
  }
  return '/bin/bash'
}

/** Whether one path still names an executable regular file. */
function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Whether an explicit shell request names an executable file this host accepts.
 *
 * @param path - absolute path the caller asked for.
 * @param loginShell - this host's resolved login shell.
 * @param executable - executable check, injectable for tests.
 * @returns true when the path is the login shell or a well-known POSIX shell.
 */
export function isShellAllowed(
  path: string,
  loginShell: string | undefined,
  executable: (path: string) => boolean = isExecutableFile,
): boolean {
  if (!executable(path)) return false
  if (loginShell !== undefined && path === loginShell) return true
  return KNOWN_SHELLS.includes(path)
}

/**
 * Resolve the shell a create request may start.
 *
 * An absent or empty `shellPath` selects the login shell. Anything else must be
 * an absolute path to the login shell or a well-known POSIX shell; the request
 * is refused rather than falling back, so a caller cannot smuggle an arbitrary
 * executable through the "shell" field.
 *
 * @param requested - the caller's `shellPath`, when one was sent.
 * @param env - process environment used for the login-shell fallback.
 * @param executable - executable check, injectable for tests.
 * @returns the absolute shell path to spawn.
 * @throws RemoteProtocolError `request/invalid` when the path is not accepted.
 */
export function resolveRequestedShell(
  requested: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  executable: (path: string) => boolean = isExecutableFile,
): string {
  const loginShell = resolveLoginShell(env, undefined, executable)
  const trimmed = requested?.trim() ?? ''
  if (trimmed === '') return loginShell
  if (!isAbsolute(trimmed)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'shellPath must be an absolute path',
      details: { shellPath: requested },
    })
  }
  const path = resolve(trimmed)
  if (!isShellAllowed(path, loginShell, executable)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: `shellPath is not an accepted shell on this host (login shell, or one of ${KNOWN_SHELLS.join(', ')})`,
      details: { shellPath: requested },
    })
  }
  return path
}

/**
 * Whether `path` is `root` itself or a descendant of it, by spelling alone.
 *
 * Comparison happens on resolved paths; symlinks are not canonicalised. That is
 * the right answer for "is this string inside that string", and the wrong one for
 * "will the shell I am about to start run in an allowed directory" — a symlink
 * inside a workspace pointing at `/` passes this test. {@link isWithinReal} is
 * the admission check; this one stays exported because it is the cheap answer a
 * caller wants when both sides are already real.
 *
 * @param root - allowed directory.
 * @param path - requested directory.
 * @returns true when the request is inside the root.
 */
export function isWithin(root: string, path: string): boolean {
  const parent = resolve(root)
  const child = resolve(path)
  if (child === parent) return true
  return child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)
}

/**
 * Whether `path` resolves to something inside `root` on the real filesystem.
 *
 * `isWithin` alone admits a symlink that lives inside a workspace and points
 * outside it, which is exactly what `node_modules` is full of. The check the
 * admission rules promise — "the directory must be one this host knows" — has to
 * be about the directory the shell will actually start in, so both sides are
 * canonicalised first.
 *
 * A path that cannot be resolved is refused rather than guessed at: `realpath`
 * failing means the directory is gone or unreadable, and neither is a place to
 * start a shell. The root is allowed to be unresolvable only by falling back to
 * its spelled form, because a root that has just been deleted must not turn
 * every request into a refusal for a reason the caller cannot see.
 *
 * @param root - allowed directory.
 * @param path - requested directory.
 * @returns true when the real paths nest.
 */
export async function isWithinReal(root: string, path: string): Promise<boolean> {
  const realPath = await realpath(path).catch(() => undefined)
  if (realPath === undefined) return false
  const realRoot = await realpath(root).catch(() => resolve(root))
  return isWithin(realRoot, realPath)
}

/** The local account, for audit lines. */
function currentUser(): string {
  try {
    return userInfo().username
  } catch {
    return process.env.USER ?? 'unknown'
  }
}

/** Owns every remote PTY and its attachment fan-out. */
export class RemoteTerminalManager {
  readonly #terminals = new Map<string, TerminalRecord>()
  readonly #options: RemoteTerminalManagerOptions
  #sweep: NodeJS.Timeout | undefined
  readonly #idleTimeoutMs: number
  readonly #sweepPeriodMs: number

  constructor(options: RemoteTerminalManagerOptions) {
    this.#options = options
    this.#idleTimeoutMs = options.idleTimeoutMs ?? 0
    // With idle close switched off a terminal that ended on its own still has to
    // be reclaimed, and nothing else removes it — the sweep exists either way,
    // but only while some record is actually held.
    this.#sweepPeriodMs = this.#idleTimeoutMs > 0
      ? clamp(Math.floor(this.#idleTimeoutMs / 4), MIN_IDLE_SWEEP_MS, MAX_IDLE_SWEEP_MS)
      : RETIRED_SWEEP_MS
  }

  /** Arm the sweep lazily on the first live or retired record; `unref` keeps it off the exit path. */
  #ensureSweep(): void {
    if (this.#sweep !== undefined) return
    this.#sweep = setInterval(() => this.#expireIdle(this.#idleTimeoutMs), this.#sweepPeriodMs)
    this.#sweep.unref()
  }

  /** Disarm once no running or retained terminal remains, so an idle agent holds no timer. */
  #stopSweepIfEmpty(): void {
    if (this.#terminals.size > 0 || this.#sweep === undefined) return
    clearInterval(this.#sweep)
    this.#sweep = undefined
  }

  /**
   * Allocate one PTY; repeated ids are idempotent while running.
   *
   * @param request - cwd, optional shell/title, and the initial size.
   * @returns the new (or existing) terminal's info.
   * @throws RemoteProtocolError `request/invalid` when the cwd or shell is not
   * admitted, `terminal/error` when the PTY cannot be allocated.
   */
  async create(request: RemoteTerminalCreateRequest): Promise<RemoteTerminalInfo> {
    const id = request.id?.trim() === '' || request.id === undefined ? randomUUID() : request.id
    const existing = this.#terminals.get(id)
    if (existing !== undefined) {
      // Idempotent only while the shell is alive: a caller that reuses an id
      // after the shell ended is asking for a terminal, and handing back a
      // corpse made every later `input` fail with "not running".
      if (existing.info.state === 'running') return existing.info
      this.#terminals.delete(id)
      this.#log(`terminal ${id} replaced after exit`)
    }
    const cwd = resolve(request.cwd)
    const cols = clamp(request.cols ?? 80, 1, AGENT_TERMINAL_MAX_COLS)
    const rows = clamp(request.rows ?? 24, 1, AGENT_TERMINAL_MAX_ROWS)
    await this.#admitCwd(cwd)
    let shell: string
    try {
      shell = resolveRequestedShell(request.shellPath)
    } catch (error) {
      this.#log(`terminal refused shell=${request.shellPath ?? ''} reason=not-allowlisted`)
      throw error
    }
    let pty: PtyProcess
    try {
      pty = this.#options.spawnPty({ shell, cwd, cols, rows })
    } catch (error) {
      this.#log(`terminal failed to start user=${currentUser()} cwd=${cwd} shell=${shell} reason=${error instanceof Error ? error.message : String(error)}`)
      if (error instanceof RemoteProtocolError) throw error
      throw new RemoteProtocolError({
        code: 'terminal/error',
        message: `could not allocate remote PTY: ${String(error)}`,
        cause: error,
      })
    }
    const title = request.title?.trim() || `Remote · ${basename(cwd) || cwd}`
    const info: RemoteTerminalInfo = {
      id,
      title,
      shell: { path: shell, name: shell, args: [] },
      cwd,
      cols,
      rows,
      state: 'running',
      exitCode: null,
    }
    let settleExit: () => void = () => {}
    const exited = new Promise<void>(resolveExit => { settleExit = resolveExit })
    const record: TerminalRecord = {
      id,
      info,
      pty,
      listeners: new Set(),
      history: [],
      historyBytes: 0,
      sequence: 0,
      closed: false,
      lastActivity: Date.now(),
      retiredAt: null,
      exited,
    }
    this.#terminals.set(id, record)
    this.#ensureSweep()
    pty.onData(data => this.#output(record, data))
    pty.onExit(event => {
      settleExit()
      if (record.closed) return
      this.#finish(record, event.exitCode === 0 ? 'exited' : 'failed', event.exitCode)
      this.#log(`terminal ${id} exited code=${event.exitCode}`)
    })
    this.#log(`terminal ${id} opened user=${currentUser()} pid=${pty.pid} cwd=${cwd} shell=${shell}`)
    return info
  }

  /** List terminals owned by the agent. */
  list(): RemoteTerminalInfo[] {
    return [...this.#terminals.values()].map(record => record.info)
  }

  /** Feed input or resize. */
  input(id: string, input: RemoteTerminalInput): void {
    const record = this.#terminals.get(id)
    if (record === undefined || record.closed) {
      throw new RemoteProtocolError({ code: 'terminal/unavailable', message: `terminal ${id} is unavailable` })
    }
    if (record.info.state !== 'running') {
      throw new RemoteProtocolError({ code: 'terminal/unavailable', message: `terminal ${id} is not running` })
    }
    record.lastActivity = Date.now()
    try {
      if (input.type === 'write') {
        record.pty.write(input.data)
      } else {
        const cols = clamp(input.cols, 1, AGENT_TERMINAL_MAX_COLS)
        const rows = clamp(input.rows, 1, AGENT_TERMINAL_MAX_ROWS)
        record.info = { ...record.info, cols, rows }
        record.pty.resize(cols, rows)
      }
    } catch (error) {
      // A write racing the child's exit is not a caller error; the exit frame
      // that follows is what the client acts on.
      this.#log(`terminal ${id} input failed: ${String(error)}`)
    }
  }

  /** Rename one terminal. */
  rename(id: string, title: string): void {
    const record = this.#terminals.get(id)
    if (record === undefined) throw new RemoteProtocolError({ code: 'terminal/unavailable', message: `terminal ${id} is unavailable` })
    record.info = { ...record.info, title: title.trim() || record.info.title }
  }

  /**
   * Close one terminal and wait until its child is gone.
   *
   * The record leaves `#terminals` first, so `list()`, `input()` and `attach()`
   * stop offering it immediately. What the caller then awaits is the same
   * primitive {@link dispose} uses: a `SIGHUP` asks the child to stop, it does
   * not stop it, and returning while it is still closing its PTY is what let a
   * reset land after the caller had moved on.
   *
   * The final frame is `state: 'exited'` with `exitCode: null`, exactly as a
   * process that ended by itself without a code would be, so `info.reason` names
   * the close (`closed` or `idle`). `state` cannot gain a fourth value: it
   * mirrors the Host's own `TerminalFrame`.
   *
   * @param id - terminal to close; unknown ids are a no-op.
   * @param reason - why it closed, for the audit line and the final frame.
   */
  async close(id: string, reason: 'client' | 'idle' = 'client'): Promise<void> {
    const record = this.#terminals.get(id)
    if (record === undefined) return
    this.#finish(record, 'exited', record.info.exitCode, reason === 'idle' ? 'idle' : 'closed')
    this.#terminals.delete(id)
    this.#stopSweepIfEmpty()
    this.#log(`terminal ${id} closed reason=${reason} code=${record.info.exitCode === null ? 'null' : String(record.info.exitCode)}`)
    await this.#terminate(record)
  }

  /** Stream one attachment. */
  async *attach(id: string, signal: AbortSignal): AsyncGenerator<RemoteTerminalFrame> {
    const record = this.#terminals.get(id)
    if (record === undefined) throw new RemoteProtocolError({ code: 'terminal/unavailable', message: `terminal ${id} is unavailable` })
    // A queue, not an array plus a `wake` slot. The hand-rolled loop checked
    // `pending.length` and only then stored its waker, so a frame that arrived in
    // that window was pushed with nobody to wake: the stream then waited for a
    // wake that had already happened, and a working terminal looked disconnected.
    const queue = new AsyncQueue<RemoteTerminalFrame>(ATTACH_BUFFER_FRAMES)
    const listener: Listener = frame => {
      queue.push(frame)
      // `#finish` sets `closed` before it notifies listeners, so the frame it
      // pushes is the last one. Closing here drains that frame and ends the
      // stream, which is what the old loop's `if (record.closed) return` did.
      if (record.closed) queue.close()
    }
    const stop = (): void => { queue.close() }
    record.listeners.add(listener)
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) queue.close()
    const history = [...record.history]
    // The snapshot must name the sequence the replayed history continues from,
    // not the terminal's newest one. DSH's client resets the screen on the
    // snapshot and then requires every output frame to be the previous sequence
    // plus one; a snapshot carrying `record.sequence` while the history behind
    // it starts at an older chunk broke that rule, so reattaching a terminal
    // that had produced output failed with "the terminal screen could not be
    // received". An empty history (or one holding only the final state) leaves
    // the terminal's current sequence as the baseline.
    const baseline = snapshotBaseline(history, record.sequence)
    try {
      yield { type: 'snapshot', sequence: baseline, screen: '', info: record.info, writable: record.info.state === 'running' }
      for (const frame of history) yield frame
      // A terminal that finished while this call was being set up will not notify
      // again, so its end must be re-read here.
      if (record.closed) queue.close()
      for await (const frame of queue) yield frame
    } finally {
      record.listeners.delete(listener)
      signal.removeEventListener('abort', stop)
      queue.close()
    }
  }

  /**
   * Terminate every PTY and wait until every child is gone.
   *
   * @returns A promise that settles once every child has exited.
   */
  async dispose(): Promise<void> {
    if (this.#sweep !== undefined) {
      clearInterval(this.#sweep)
      this.#sweep = undefined
    }
    const closing = [...this.#terminals.values()]
    this.#terminals.clear()
    await Promise.all(closing.map(record => {
      record.closed = true
      return this.#terminate(record)
    }))
  }

  /**
   * Ask one child to stop and resolve once it has.
   *
   * The only place a child is signalled, so `close` and `dispose` cannot drift
   * apart. The backstop keeps a child that ignores `SIGHUP` from hanging
   * shutdown; it is `unref`'d so it never keeps the process alive on its own.
   *
   * @param record - the terminal whose child should exit.
   * @returns Fulfillment once the child has exited, or the backstop elapsed.
   */
  #terminate(record: TerminalRecord): Promise<void> {
    return new Promise<void>(resolveExit => {
      const settle = (): void => {
        clearTimeout(backstop)
        resolveExit()
      }
      const backstop = setTimeout(settle, EXIT_BACKSTOP_MS)
      backstop.unref()
      record.exited.then(settle, settle)
      try {
        record.pty.kill('SIGHUP')
      } catch {
        // Already gone: the exit promise has nothing left to wait for.
        settle()
      }
    })
  }

  /**
   * Refuse a cwd this host has no business opening a shell in.
   *
   * @param cwd - requested directory, already resolved.
   * @throws RemoteProtocolError `request/invalid` when no known root contains it.
   */
  async #admitCwd(cwd: string): Promise<void> {
    const roots = await this.#options.roots().catch(error => {
      this.#log(`terminal roots unavailable: ${String(error)}`)
      return []
    })
    for (const root of roots) {
      // Resolved, not merely spelled: `isWithin` admits a symlink that sits
      // inside a workspace and points at `/`, and the PTY would then start in
      // the target — an admission rule the log would record as an allowed cwd
      // while the shell ran somewhere the rule was written to prevent.
      if (await isWithinReal(root, cwd)) return
    }
    this.#log(`terminal refused cwd=${cwd} reason=outside-roots`)
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'cwd is not inside a registered workspace or a Session of this host',
      details: { cwd },
    })
  }

  /** Close every terminal that has been idle for longer than `idleMs`. */
  #expireIdle(idleMs: number): void {
    const now = Date.now()
    for (const record of [...this.#terminals.values()]) {
      if (record.closed) {
        // A finished terminal is kept for a refresh, not forever: its history is
        // the largest thing the record holds.
        if (record.retiredAt !== null && now - record.retiredAt >= RETIRED_RETENTION_MS) this.#terminals.delete(record.id)
        continue
      }
      if (record.info.state !== 'running') continue
      if (idleMs <= 0) continue
      if (now - record.lastActivity < idleMs) continue
      void this.close(record.id, 'idle')
    }
    this.#stopSweepIfEmpty()
  }

  #output(record: TerminalRecord, data: string): void {
    if (data === '' || record.closed) return
    const frame: RemoteTerminalFrame = { type: 'output', sequence: ++record.sequence, data }
    record.history.push(frame)
    record.historyBytes += Buffer.byteLength(JSON.stringify(frame))
    while (record.history.length > 1 && record.historyBytes > AGENT_TERMINAL_BUFFER_BYTES) {
      const dropped = record.history.shift()
      record.historyBytes -= dropped === undefined ? 0 : Buffer.byteLength(JSON.stringify(dropped))
    }
    for (const listener of record.listeners) listener(frame)
  }

  /**
   * Publish a terminal's final state.
   * @param record - terminal that finished.
   * @param state - `exited` or `failed`.
   * @param exitCode - the child's code, when it had one.
   * @param reason - set only when this plugin closed the terminal itself, so a
   *   reader can tell that from a process that ended on its own.
   */
  #finish(
    record: TerminalRecord,
    state: 'exited' | 'failed',
    exitCode: number | null,
    reason?: 'closed' | 'idle',
  ): void {
    if (record.closed) return
    record.info = { ...record.info, state, exitCode, ...reason === undefined ? {} : { reason } }
    const frame: RemoteTerminalFrame = { type: 'state', info: record.info, writable: false }
    record.history.push(frame)
    record.closed = true
    record.retiredAt = Date.now()
    for (const listener of record.listeners) listener(frame)
  }

  #log(line: string): void {
    this.#options.log?.(line)
  }
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, Math.trunc(value)))
}

/**
 * The sequence a replayed attachment snapshot must announce.
 *
 * A snapshot is the client's reset point, and output frames after it are
 * accepted only as `sequence + 1`. History is bounded, so it may start at any
 * chunk rather than at one; the baseline therefore sits one below the oldest
 * replayed output. A terminal whose history holds no output is still at its
 * current sequence.
 *
 * @param history - frames copied for this attachment.
 * @param sequence - the terminal's newest output sequence.
 * @returns the sequence the replayed output continues from.
 */
export function snapshotBaseline(history: readonly RemoteTerminalFrame[], sequence: number): number {
  const firstOutput = history.find(frame => frame.type === 'output')
  return firstOutput === undefined ? sequence : firstOutput.sequence - 1
}
