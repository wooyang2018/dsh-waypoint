/**
 * Installer failure taxonomy.
 *
 * The bootstrap script reports a handful of failures through fixed process
 * exit codes (`exit 21` … `exit 30`). A bare `exited with 24` forces the
 * operator back into the source to learn what happened, so this module is the
 * one place that turns a code into a human-readable cause plus a stable
 * machine code the local plugin can map to localized UI text.
 *
 * `EXIT` holds the numbers and `BOOTSTRAP_EXIT_CODES` says what each one means;
 * the scripts interpolate the first and the UI reads the second, so a code
 * cannot move in one place and stay put in the other. Two codes are deliberately
 * reused at two different failures — 24 and 25, both naming an install that did
 * not produce what it was asked to — and each site is asserted by
 * `errors.test.ts`, because "this number appears somewhere legitimate" is not
 * the same claim as "this number means this here".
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
  /**
   * The provider overlay could not be written.
   *
   * The launcher names the overlay as a required `--patch` file, so continuing
   * would start a unit that cannot boot. Both scripts report it, and both stop
   * before the start block.
   */
  | 'install/overlay-write-failed'
  /**
   * `dsh plugin add` exceeded the ceiling the bootstrap puts on it.
   *
   * The add has no bound of its own, and a pnpm that outlives its parent keeps
   * the profile lock until something stops it — measured on three real hosts,
   * wedged from one hour to twenty, none of which could reconnect while the lock
   * stood. The bound signals the add's whole process group, so the lock and the
   * pnpm are gone with it: a retry is the right next action, which is why this is
   * not a permanent failure.
   */
  | 'install/plugin-add-timeout'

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
 * The rendered scripts write `exit ${EXIT.pnpmMissing}` rather than `exit 25`,
 * so the table below and the shell cannot disagree about what a number means.
 * Moving a failure from one site to another now moves the constant with it, and
 * a duplicated number has to be spelled as the second name deliberately.
 */
export const EXIT = {
  /** `command -v node` found nothing through the account's own shell. */
  nodeMissing: 21,
  /** A Node.js answered but is older than the minimum `node-runtime.ts` sets. */
  nodeOutdated: 22,
  /** Node.js is there but its distribution ships no npm. */
  npmMissing: 23,
  /**
   * `npm install @deepseek-ai/dsh` failed, or succeeded without producing a
   * command that reports the requested version.
   */
  dshMissing: 24,
  /**
   * Two arms share this number on purpose: pnpm itself could not be installed,
   * and the pnpm that resolved earlier no longer answers. Both mean "a package
   * manager this install depends on is missing", and splitting them would need
   * a message the UI does not currently render differently.
   */
  pnpmMissing: 25,
  // 26 is retired: it named the profile migration this installer no longer runs.
  // The numbers below are left where they are rather than renumbered, because
  // they appear in the generated shell script and in operator-facing logs.
  /** `npm prefix -g` printed nothing. */
  prefixUnreadable: 27,
  /** The systemd unit could not be withdrawn before the nohup fallback. */
  serviceStillRunning: 28,
  /** Another `dsh plugin` run holds the remote profile lock. */
  profileLocked: 29,
  /** The restart path found no `dsh` at the prefix it was told about. */
  runtimeMissing: 30,
  /**
   * The provider overlay could not be written.
   *
   * The launcher names the file as `--patch`, and a missing one aborts startup,
   * so continuing would start a unit that can never boot. Refusing the write is
   * the difference between a named failure on this run and a restart loop on
   * the next.
   */
  overlayWriteFailed: 31,
  /**
   * `dsh plugin add` ran past the ceiling the bootstrap sets on it.
   *
   * The bound exists so this run, rather than the SSH session, is the one that
   * gives up: an add that outlived its supervisor leaves a pnpm holding the
   * profile lock, which is the fault this number reports.
   */
  pluginAddTimeout: 32,
} as const

/**
 * Exit codes the bootstrap script returns on purpose.
 *
 * Keep this in step with the `exit ${EXIT.…}` statements in `bootstrap.ts`, the
 * restart renderer and `node.ts`; the test suite asserts every intentional exit
 * code is described here and that each one appears only in its own block.
 */
export const BOOTSTRAP_EXIT_CODES: readonly BootstrapExitCode[] = [
  {
    code: EXIT.nodeMissing,
    installerCode: 'install/node-missing',
    message: 'Node.js is not on the remote PATH and automatic installation is disabled',
  },
  {
    code: EXIT.nodeOutdated,
    installerCode: 'install/node-outdated',
    // Deliberately carries no version number: `MINIMUM_NODE_VERSION` is the one
    // source, and the operator-facing UI injects it through `installerUi`. The
    // remote stderr tail appended as `detail` names the version it found.
    message: 'the remote Node.js is older than the minimum this installer supports',
  },
  {
    code: EXIT.npmMissing,
    installerCode: 'install/npm-missing',
    message: 'the remote Node.js installation does not provide npm',
  },
  {
    code: EXIT.dshMissing,
    installerCode: 'install/dsh-missing',
    message: 'installing @deepseek-ai/dsh into the npm global prefix did not produce a working `dsh` command',
  },
  {
    code: EXIT.pnpmMissing,
    installerCode: 'install/pnpm-missing',
    message: 'installing pnpm into the npm global prefix failed, so dsh was never installed',
  },
  {
    code: EXIT.prefixUnreadable,
    installerCode: 'install/prefix-unreadable',
    message: '`npm prefix -g` printed nothing, so the global prefix is unknown',
  },
  {
    code: EXIT.serviceStillRunning,
    installerCode: 'install/service-still-running',
    message: 'the systemd user unit is still running, so the nohup fallback was refused',
  },
  {
    code: EXIT.profileLocked,
    installerCode: 'install/profile-locked',
    message: "another `dsh plugin` run holds the remote profile lock, so `dsh plugin add` would wait on it indefinitely",
  },
  {
    code: EXIT.runtimeMissing,
    installerCode: 'install/runtime-missing',
    message: 'the remote `dsh` runtime is missing, so the agent has to be reinstalled rather than restarted',
  },
  {
    code: EXIT.overlayWriteFailed,
    installerCode: 'install/overlay-write-failed',
    message: 'the provider overlay could not be written, so the launcher would name a file that cannot be read',
  },
  {
    code: EXIT.pluginAddTimeout,
    installerCode: 'install/plugin-add-timeout',
    message: '`dsh plugin add` did not finish within its bound, so it was stopped along with the pnpm it started',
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
