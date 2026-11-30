/**
 * Remote PTY manager.
 *
 * Python's standard-library `pty` module owns the terminal, so the agent does
 * not need a native node-pty build. Each terminal is still a child of this
 * agent; the local plugin only sees frames over the existing tunnel.
 *
 * @module dsh-waypoint-agent/terminal
 */

import { accessSync, constants } from 'node:fs'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { basename, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { RemoteProtocolError, type RemoteTerminalCreateRequest, type RemoteTerminalFrame, type RemoteTerminalInfo, type RemoteTerminalInput } from '@dsh-waypoint/protocol'
import { AsyncQueue } from './queue.ts'

const MAX_BUFFERED_BYTES = 512 * 1024
const MAX_COLS = 240
const MAX_ROWS = 80

/**
 * Frames one attachment may buffer before the stream fails.
 *
 * The history is bounded by bytes, but a live stream buffers frames; 512 is far
 * more than a screenful of output and small enough that a caller which stops
 * reading fails loudly instead of growing the agent's heap.
 */
const ATTACH_BUFFER_FRAMES = 512

/**
 * How long teardown waits for a helper to exit after `SIGHUP`.
 *
 * A helper that ignores the signal must not hang shutdown, but the wait has to
 * be long enough to matter: the crash this bounds is a socket error arriving
 * after the last frame, so returning early is what leaves the error unowned.
 */
const EXIT_BACKSTOP_MS = 2_000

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
  executable: (path: string) => boolean = path => {
    try {
      accessSync(path, constants.X_OK)
      return true
    } catch {
      return false
    }
  },
): string {
  for (const candidate of [loginShell, env.SHELL]) {
    const path = candidate?.trim()
    if (path === undefined || path === '' || !path.startsWith('/')) continue
    if (executable(path)) return path
  }
  return '/bin/bash'
}

const PTY_HELPER = String.raw`
import fcntl, json, os, pty, pwd, select, struct, sys, termios
cwd = sys.argv[1]
# Node clamps the size to 240x80 before spawning, so these wider bounds are only
# a backstop for invoking the helper directly; the values passed in are the one
# authority on the PTY size, and nothing here should be read as a second policy.
rows = max(1, min(int(sys.argv[2]), 200))
cols = max(1, min(int(sys.argv[3]), 500))
try:
    passwd_shell = pwd.getpwuid(os.getuid()).pw_shell
except Exception:
    passwd_shell = None
shell = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else (passwd_shell or '/bin/bash')
pid, fd = pty.fork()
if pid == 0:
    try:
        os.chdir(cwd)
        os.environ['TERM'] = 'xterm-256color'
        os.execvp(shell, [shell, '-l'])
    except Exception as error:
        sys.stderr.write(f'terminal exec failed: {error}\n')
        os._exit(127)
def resize(cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
resize(cols, rows)
control = b''
while True:
    try:
        readable, _, _ = select.select([0, fd, 3], [], [])
    except InterruptedError:
        continue
    if 0 in readable:
        data = os.read(0, 65536)
        if not data:
            break
        os.write(fd, data)
    if 3 in readable:
        chunk = os.read(3, 65536)
        if not chunk:
            break
        control += chunk
        while b'\n' in control:
            line, control = control.split(b'\n', 1)
            try:
                message = json.loads(line.decode('utf-8'))
                if message.get('type') == 'resize':
                    resize(int(message['cols']), int(message['rows']))
            except Exception:
                pass
    if fd in readable:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b''
        if not data:
            break
        os.write(1, data)
try:
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
except ChildProcessError:
    code = 0
sys.exit(code)
`

interface Listener {
  (frame: RemoteTerminalFrame): void
}

interface TerminalRecord {
  readonly id: string
  info: RemoteTerminalInfo
  readonly child: ChildProcessWithoutNullStreams
  readonly control: NodeJS.WritableStream
  readonly decoder: StringDecoder
  readonly history: RemoteTerminalFrame[]
  readonly listeners: Set<Listener>
  historyBytes: number
  sequence: number
  stderr: string
  closed: boolean
}

/** Owns every remote PTY and its attachment fan-out. */
export class RemoteTerminalManager {
  readonly #terminals = new Map<string, TerminalRecord>()

  /** Allocate one PTY; repeated ids are idempotent while running. */
  create(request: RemoteTerminalCreateRequest): RemoteTerminalInfo {
    const id = request.id?.trim() === '' || request.id === undefined ? randomUUID() : request.id
    const existing = this.#terminals.get(id)
    if (existing !== undefined) return existing.info
    const cwd = resolve(request.cwd)
    const cols = clamp(request.cols ?? 80, 1, MAX_COLS)
    const rows = clamp(request.rows ?? 24, 1, MAX_ROWS)
    const shell = request.shellPath?.trim() || resolveLoginShell()
    let child
    try {
      child = spawn('python3', ['-u', '-c', PTY_HELPER, cwd, String(rows), String(cols), shell], {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: { ...process.env, TERM: 'xterm-256color' },
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams & { stdio: [NodeJS.WritableStream, NodeJS.ReadableStream, NodeJS.ReadableStream, NodeJS.WritableStream] }
    } catch (error) {
      throw new RemoteProtocolError({ code: 'terminal/error', message: `could not allocate remote PTY: ${String(error)}`, cause: error })
    }
    const control = child.stdio[3]
    if (control === undefined) {
      child.kill('SIGKILL')
      throw new RemoteProtocolError({ code: 'terminal/error', message: 'remote PTY control channel is unavailable' })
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
    const record: TerminalRecord = {
      id,
      info,
      child,
      control: control as NodeJS.WritableStream,
      decoder: new StringDecoder('utf8'),
      history: [],
      listeners: new Set(),
      historyBytes: 0,
      sequence: 0,
      stderr: '',
      closed: false,
    }
    this.#terminals.set(id, record)
    child.stdout.on('data', (chunk: Buffer) => this.#output(record, record.decoder.write(chunk)))
    child.stderr.on('data', (chunk: Buffer) => {
      record.stderr = `${record.stderr}${chunk.toString('utf8')}`.slice(-8 * 1024)
    })
    // A PTY socket can reset while a helper is being torn down. Without a
    // listener that surfaces as an uncaught exception and fails whatever ran
    // next — a test, or a cleanup racing the dying process. The `exit` handler
    // below already publishes the terminal's final state; this only records why.
    const noteStreamError = (error: Error): void => {
      record.stderr = `${record.stderr}${String(error)}`.slice(-8 * 1024)
    }
    child.stdin.on('error', noteStreamError)
    child.stdout.on('error', noteStreamError)
    child.stderr.on('error', noteStreamError)
    record.control.on('error', noteStreamError)
    child.on('error', error => this.#finish(record, 'failed', null, String(error)))
    child.on('exit', code => this.#finish(record, code === 0 ? 'exited' : 'failed', code, undefined))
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
    if (input.type === 'write') {
      record.child.stdin.write(input.data)
    } else {
      const cols = clamp(input.cols, 1, MAX_COLS)
      const rows = clamp(input.rows, 1, MAX_ROWS)
      record.info = { ...record.info, cols, rows }
      record.control.write(`${JSON.stringify({ type: 'resize', cols, rows })}\n`)
    }
  }

  /** Rename one terminal. */
  rename(id: string, title: string): void {
    const record = this.#terminals.get(id)
    if (record === undefined) throw new RemoteProtocolError({ code: 'terminal/unavailable', message: `terminal ${id} is unavailable` })
    record.info = { ...record.info, title: title.trim() || record.info.title }
  }

  /**
   * Close one terminal and wait until its helper is gone.
   *
   * The record leaves `#terminals` first, so `list()`, `input()` and `attach()`
   * stop offering it immediately. What the caller then awaits is the same
   * primitive {@link dispose} uses: a `SIGHUP` asks the helper to stop, it does
   * not stop it, and returning while it is still closing its PTY socket is what
   * let an `ECONNRESET` land after the caller had moved on.
   */
  async close(id: string): Promise<void> {
    const record = this.#terminals.get(id)
    if (record === undefined) return
    this.#finish(record, 'exited', record.info.exitCode, undefined)
    this.#terminals.delete(id)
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
   * Terminate every PTY and wait until every helper is gone.
   *
   * @returns A promise that settles once every helper has exited.
   */
  async dispose(): Promise<void> {
    const closing = [...this.#terminals.values()]
    this.#terminals.clear()
    await Promise.all(closing.map(record => {
      record.closed = true
      return this.#terminate(record)
    }))
  }

  /**
   * Ask one helper to stop and resolve once it has.
   *
   * The only place a helper is signalled, so `close` and `dispose` cannot drift
   * apart. The backstop keeps a helper that ignores `SIGHUP` from hanging
   * shutdown; it is `unref`'d so it never keeps the process alive on its own.
   *
   * @param record - the terminal whose helper should exit.
   * @returns Fulfillment once the helper has exited, or the backstop elapsed.
   */
  #terminate(record: TerminalRecord): Promise<void> {
    return new Promise<void>(resolveExit => {
      const settle = (): void => {
        clearTimeout(backstop)
        resolveExit()
      }
      const backstop = setTimeout(settle, EXIT_BACKSTOP_MS)
      backstop.unref()
      record.child.once('exit', settle)
      record.child.once('error', settle)
      record.child.kill('SIGHUP')
    })
  }

  #output(record: TerminalRecord, data: string): void {
    if (data === '' || record.closed) return
    const frame: RemoteTerminalFrame = { type: 'output', sequence: ++record.sequence, data }
    record.history.push(frame)
    record.historyBytes += Buffer.byteLength(JSON.stringify(frame))
    while (record.history.length > 1 && record.historyBytes > MAX_BUFFERED_BYTES) {
      const dropped = record.history.shift()
      record.historyBytes -= dropped === undefined ? 0 : Buffer.byteLength(JSON.stringify(dropped))
    }
    for (const listener of record.listeners) listener(frame)
  }

  #finish(record: TerminalRecord, state: 'exited' | 'failed', exitCode: number | null, error: string | undefined): void {
    if (record.closed) return
    const tail = record.decoder.end()
    if (tail !== '') this.#output(record, tail)
    record.info = {
      ...record.info,
      state,
      exitCode,
      ...error === undefined ? {} : { error },
      ...error === undefined && record.stderr !== '' && state === 'failed' ? { error: record.stderr.split('\n').at(-2) ?? record.stderr } : {},
    }
    const frame: RemoteTerminalFrame = { type: 'state', info: record.info, writable: false }
    record.history.push(frame)
    record.closed = true
    for (const listener of record.listeners) listener(frame)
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
