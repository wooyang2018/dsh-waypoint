/**
 * Installer failure taxonomy.
 *
 * The bootstrap script reports a handful of failures through fixed process
 * exit codes (`exit 21` … `exit 30`). A bare `exited with 24` forces the
 * operator back into the source to learn what happened, so this module is the
 * one place that turns a code into a human-readable cause plus a stable
 * machine code the local plugin can map to localized UI text.
 *
 * `BOOTSTRAP_EXIT_CODES` is the specification: where the script reuses one code
 * at two different failures, the table has one entry and the script site says
 * which arm it is (24 is the only such case today).
 *
 * @module @dsh-waypoint/installer/errors
 */

/** Stable installer failure codes surfaced to the local plugin. */
export type InstallerErrorCode =
  /** Node.js is not on the remote PATH and automatic installation is off. */
  | 'install/node-missing'
  /** A Node.js was found but is older than the required minimum. */
  | 'install/node-outdated'
  /** Node.js is present but the distribution ships no npm. */
  | 'install/npm-missing'
  /** `npm install pnpm` failed, so `dsh` was never installed. */
  | 'install/pnpm-missing'
  /** `npm install @deepseek-ai/dsh` ran but produced no working `dsh`. */
  | 'install/dsh-missing'
  /** A legacy `dsh-waypoint-agent` profile entry could not be migrated. */
  | 'install/profile-migrate-failed'
  /**
   * The systemd unit could not be withdrawn, so the nohup fallback was refused.
   *
   * Falling back while the unit is still active leaves two `dsh web` processes
   * writing one `agent.json`, which is worse than a failed install: the host
   * then looks broken in a way no retry repairs.
   */
  | 'install/service-still-running'
  /**
   * `npm prefix -g` printed nothing, so the global prefix is unknown.
   *
   * Distinct from `install/dsh-missing` on purpose: the old shared code sent the
   * operator to look at the dsh install and the Node.js version, when npm itself
   * could not answer. Transient — a broken npm environment is worth retrying.
   */
  | 'install/prefix-unreadable'
  /**
   * Another `dsh plugin` run holds the remote profile's lock.
   *
   * `dsh plugin add` waits on `<profile>/package.json.lock` with no bound, so a
   * previous run whose pnpm finished but never exited would keep every later
   * install in "installing" until the bootstrap timeout, saying nothing. The
   * script asks the lock first and fails here with the holding pid instead.
   */
  | 'install/profile-locked'
  /**
   * The restart path found no `dsh` command at the prefix it was told about.
   *
   * Only the restart script reports this: it deliberately installs nothing, so a
   * missing runtime is not a slow start but a profile that has to be replaced.
   */
  | 'install/runtime-missing'

/** One bootstrap exit code and what it means. */
export interface BootstrapExitCode {
  readonly code: number
  readonly installerCode: InstallerErrorCode
  /** Short operator-facing cause, used in logs and error messages. */
  readonly message: string
}

/**
 * Exit codes the bootstrap script returns on purpose.
 *
 * Keep this in step with the `exit N` statements in `bootstrap.ts`; the
 * test suite asserts every intentional exit code is described here.
 */
export const BOOTSTRAP_EXIT_CODES: readonly BootstrapExitCode[] = [
  {
    code: 21,
    installerCode: 'install/node-missing',
    message: 'Node.js is not on the remote PATH and automatic installation is disabled',
  },
  {
    code: 22,
    installerCode: 'install/node-outdated',
    // Deliberately carries no version number: `MINIMUM_NODE_VERSION` is the one
    // source, and the operator-facing UI injects it through `installerUi`. The
    // remote stderr tail appended as `detail` names the version it found.
    message: 'the remote Node.js is older than the minimum this installer supports',
  },
  {
    code: 23,
    installerCode: 'install/npm-missing',
    message: 'the remote Node.js installation does not provide npm',
  },
  {
    code: 24,
    installerCode: 'install/dsh-missing',
    message: 'installing @deepseek-ai/dsh into the npm global prefix did not produce a working `dsh` command',
  },
  {
    code: 25,
    installerCode: 'install/pnpm-missing',
    message: 'installing pnpm into the npm global prefix failed, so dsh was never installed',
  },
  {
    code: 26,
    installerCode: 'install/profile-migrate-failed',
    message: 'a legacy dsh-waypoint-agent profile entry could not be migrated',
  },
  {
    code: 28,
    installerCode: 'install/service-still-running',
    message: 'the systemd user unit is still running, so the nohup fallback was refused',
  },
  {
    code: 27,
    installerCode: 'install/prefix-unreadable',
    message: '`npm prefix -g` printed nothing, so the global prefix is unknown',
  },
  {
    code: 29,
    installerCode: 'install/profile-locked',
    message: "another `dsh plugin` run holds the remote profile lock, so `dsh plugin add` would wait on it indefinitely",
  },
  {
    code: 30,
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
