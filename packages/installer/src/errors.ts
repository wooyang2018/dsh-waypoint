/**
 * Installer failure taxonomy.
 *
 * The bootstrap and restart scripts report failures through a small set of
 * exit codes. Most failures share one generic code: the cause is named on
 * stderr, while a separate number is reserved only where the local plugin
 * changes behaviour (stops retrying, offers the Node.js action, or falls back
 * to a reinstall).
 *
 * @module @dsh-waypoint/installer/errors
 */

/** Stable installer failure codes surfaced to the local plugin. */
export type InstallerErrorCode =
  /** Node.js is not on the remote PATH. */
  | 'install/node-missing'
  /** A Node.js was found but is older than the required minimum. */
  | 'install/node-outdated'
  /** Node.js is present but the distribution ships no npm. */
  | 'install/npm-missing'
  /** Any other failed install; the stderr tail names the cause and is retryable. */
  | 'install/failed'
  /** Another process holds the remote profile lock; an operator must clear it. */
  | 'install/profile-locked'
  /** The restart path found no `dsh` at the prefix it was told about. */
  | 'install/runtime-missing'

/** One bootstrap exit code and what it means. */
export interface BootstrapExitCode {
  readonly code: number
  readonly installerCode: InstallerErrorCode
  /** Short operator-facing cause, used in logs and error messages. */
  readonly message: string
}

/**
 * The exit numbers, named once.
 *
 * Numbers keep their original meanings; retired numbers (25, 26, 27, 28, 31,
 * 32) are never reused.
 */
export const EXIT = {
  /** `command -v node` found nothing through the account's own shell. */
  nodeMissing: 21,
  /** A Node.js answered but is older than the minimum `node-runtime.ts` sets. */
  nodeOutdated: 22,
  /** Node.js is there but its distribution ships no npm. */
  npmMissing: 23,
  /** Any other failed install; the preceding stderr line names the cause. */
  installFailed: 24,
  /** Another process holds the remote profile lock. */
  profileLocked: 29,
  /** The restart path found no `dsh` at the prefix it was told about. */
  runtimeMissing: 30,
} as const

/**
 * Exit codes the rendered scripts return on purpose.
 *
 * Keep this in step with the `exit ${EXIT.…}` statements in the bootstrap,
 * restart and Node.js renderers.
 */
export const BOOTSTRAP_EXIT_CODES: readonly BootstrapExitCode[] = [
  {
    code: EXIT.nodeMissing,
    installerCode: 'install/node-missing',
    message: 'Node.js is not on the remote PATH',
  },
  {
    code: EXIT.nodeOutdated,
    installerCode: 'install/node-outdated',
    message: 'the remote Node.js is older than the minimum this installer supports',
  },
  {
    code: EXIT.npmMissing,
    installerCode: 'install/npm-missing',
    message: 'the remote Node.js installation does not provide npm',
  },
  {
    code: EXIT.installFailed,
    installerCode: 'install/failed',
    message: 'the remote installation failed',
  },
  {
    code: EXIT.profileLocked,
    installerCode: 'install/profile-locked',
    message: 'another process holds the remote profile lock',
  },
  {
    code: EXIT.runtimeMissing,
    installerCode: 'install/runtime-missing',
    message: 'the remote `dsh` runtime is missing, so the agent has to be reinstalled rather than restarted',
  },
]

/** Look up one bootstrap exit code. */
export function describeBootstrapExit(code: number): BootstrapExitCode | undefined {
  return BOOTSTRAP_EXIT_CODES.find(entry => entry.code === code)
}

/** A bootstrap failure that carries both the OS exit code and a stable cause. */
export class InstallerError extends Error {
  readonly installerCode: InstallerErrorCode
  readonly exitCode: number

  constructor(entry: BootstrapExitCode, detail?: string) {
    super(`remote install failed: ${entry.message}${detail === undefined ? '' : `: ${detail}`}`, {
      cause: undefined,
    })
    this.name = 'InstallerError'
    this.installerCode = entry.installerCode
    this.exitCode = entry.code
  }
}

/**
 * Build the failure for one remote exit code, or `undefined` when the code is
 * not one the script produces deliberately (for example a shell error).
 */
export function installerErrorForExit(code: number, detail?: string): InstallerError | undefined {
  const entry = describeBootstrapExit(code)
  return entry === undefined ? undefined : new InstallerError(entry, detail)
}
