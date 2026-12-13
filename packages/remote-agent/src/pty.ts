/**
 * PTY allocation for the remote terminal surface.
 *
 * The pseudoterminal lives in this agent's own process: `node-pty` calls
 * `forkpty`, so the shell is a direct child of the agent and there is no helper
 * program, no inline interpreter payload and no separate control descriptor for
 * a host's monitoring to explain.
 *
 * `node-pty` is an optional dependency that ships prebuilt binaries for the
 * platforms this agent supports. It is loaded lazily through `createRequire`:
 * esbuild must not inline the package, because the package resolves its own
 * `prebuilds/<platform>-<arch>/pty.node` relative to its directory. Lazy loading
 * also keeps the failure contained — a host where the binding cannot load still
 * boots, and only **New terminal** fails, naming the platform.
 *
 * @module dsh-waypoint-agent/pty
 */

import { createRequire } from 'node:module'
import { RemoteProtocolError } from '@dsh-waypoint/protocol'
import type { IPty, IPtyForkOptions } from '@lydell/node-pty'

const PACKAGE = '@lydell/node-pty'

/** Loaded once, so a failed platform is not retried on every keystroke. */
interface LoadedModule {
  readonly module?: NodePtyModule
  readonly error?: string
}

interface NodePtyModule {
  spawn(file: string, args: string[], options: IPtyForkOptions): IPty
}

/** The subset of `IPty` the terminal manager drives. */
export type PtyProcess = Pick<IPty, 'pid' | 'write' | 'resize' | 'kill' | 'onData' | 'onExit'>

/** One PTY allocation request; the shell is always started as a login shell. */
export interface SpawnPtyRequest {
  readonly shell: string
  readonly cwd: string
  readonly cols: number
  readonly rows: number
}

// A computed specifier: esbuild leaves the call alone instead of rewriting the
// dependency's relative `prebuilds/…` lookup into the agent bundle.
const loadDependency = createRequire(import.meta.url)
let loaded: LoadedModule | undefined

/**
 * Whether this host can allocate a PTY.
 *
 * @returns `available: false` with the loader's own message when the binding
 * cannot be loaded; that message is what the Settings-side error cites.
 */
export function probePty(): { readonly available: boolean; readonly reason?: string } {
  const result = load()
  if (result.module !== undefined) return { available: true }
  return result.error === undefined ? { available: false } : { available: false, reason: result.error }
}

/**
 * The probe `hostInfo` reads when it decides whether to advertise `terminal`.
 *
 * A module-level binding rather than a direct call, because the answer is a fact
 * about *this machine's* prebuilt binary and a test cannot install one that is
 * missing. Overriding it is the only way to assert the branch that matters: a
 * host without a PTY must not advertise a terminal, or the client draws a button
 * that fails when pressed.
 *
 * Not an exported setter on purpose — a setter would invite production code to
 * change it at runtime. Tests assign to this object's property through the
 * module namespace, which is the same seam every other module-level seam here
 * uses.
 */
export const ptyProbe: { current: typeof probePty } = { current: probePty }

/**
 * Allocate one PTY running `shell -l` in `cwd`.
 *
 * @param request - shell, directory and initial size.
 * @returns the live PTY handle; the manager owns its lifetime.
 * @throws RemoteProtocolError `terminal/error` when the binding is unavailable
 * or the allocation itself fails.
 */
export function spawnPty(request: SpawnPtyRequest): PtyProcess {
  const result = load()
  if (result.module === undefined) {
    throw new RemoteProtocolError({
      code: 'terminal/error',
      message: unavailableMessage(result.error),
    })
  }
  try {
    return result.module.spawn(request.shell, ['-l'], {
      name: 'xterm-256color',
      cols: request.cols,
      rows: request.rows,
      cwd: request.cwd,
      env: { ...process.env, TERM: 'xterm-256color' },
    })
  } catch (error) {
    throw new RemoteProtocolError({
      code: 'terminal/error',
      message: `could not allocate remote PTY: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    })
  }
}

function load(): LoadedModule {
  if (loaded !== undefined) return loaded
  try {
    const candidate = loadDependency(PACKAGE) as NodePtyModule
    loaded = typeof candidate.spawn === 'function'
      ? { module: candidate }
      : { error: `${PACKAGE} does not export spawn` }
  } catch (error) {
    loaded = { error: error instanceof Error ? error.message : String(error) }
  }
  return loaded
}

function unavailableMessage(reason: string | undefined): string {
  const platform = `${process.platform}-${process.arch}`
  const detail = reason === undefined ? '' : ` (${reason})`
  return `remote terminal is unavailable on ${platform}: the bundled ${PACKAGE} prebuild could not be loaded${detail}; reinstall the remote agent`
}
