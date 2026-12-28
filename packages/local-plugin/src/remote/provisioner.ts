/**
 * Plugin-owned remote provisioning.
 *
 * On first connect the plugin uploads its bundled agent tarball, runs the
 * installer bootstrap script over SSH, then waits for the remote state file.
 * No separate installer command is required.
 *
 * @module dsh-waypoint/remote/provisioner
 */

import { existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { BOOTSTRAP_EXIT_CODES, InstallerError, NodeProvisionError, runRemote, shellLiteral, type InstallerErrorCode } from '@dsh-waypoint/installer'
import { provisionRemoteAgent } from '@dsh-waypoint/installer'
import { restartRemoteAgent } from '@dsh-waypoint/installer'
import { MINIMUM_NODE_VERSION } from '@dsh-waypoint/installer'
import { compareVersions, resolveLocalDshVersion } from '../version.ts'
import type { ResolvedConfig } from '../config.ts'
import { LocalError } from '../errors.ts'
import type { HostDetail, UiText } from '../messages.ts'
import { discoverAgent, type DiscoveryResult } from '../ssh/probe.ts'
import type { ParsedSshTarget } from '../ssh/target.ts'

/** Progress callback shown in the host card. */
export type ProvisionProgress = (code: HostDetail) => void

/**
 * Last-resort remote DSH version when neither config nor the local runtime
 * supplies one.
 *
 * Reached only when `resolveLocalDshVersion()` cannot read this process's DSH
 * version, so it tracks the newest supported release rather than a development
 * baseline.
 */
const FALLBACK_REMOTE_DSH_VERSION = '0.4.0-rc.1'

/**
 * Milliseconds left before one provisioning deadline; never negative.
 *
 * Every SSH step inside `ensureInstalled` derives its timeout from this one
 * value, so the phases cannot silently add up past the configured budget.
 *
 * @param deadline - absolute deadline in epoch milliseconds.
 * @param now - current clock, injectable for tests.
 * @returns remaining milliseconds, or `0` once the deadline has passed.
 */
export function remainingBudgetMs(deadline: number, now: number = Date.now()): number {
  return Math.max(0, deadline - now)
}

/** Inputs for waiting until the state file reports the expected agent. */
export interface WaitForAgentOptions {
  readonly targetLabel: string
  readonly expectedVersion: string | undefined
  readonly baselineKnown: boolean
  readonly baselinePid: number | undefined
  /** Absolute epoch-millisecond deadline shared with the rest of `ensureInstalled`. */
  readonly deadline: number
  /** The configured budget in milliseconds, used only to word the timeout error. */
  readonly budgetMs: number
  /** Upper bound for one discovery probe, before the remaining budget is applied. */
  readonly probeTimeoutMs: number
  readonly discover: (timeoutMs: number) => Promise<DiscoveryResult>
  readonly onProgress?: ProvisionProgress
  readonly signal?: AbortSignal
  /** Injectable clock and sleep so the polling budget is testable without wall time. */
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
}

/**
 * Poll discovery until the remote state file reports the expected live agent,
 * or until the caller's shared provisioning deadline passes.
 */
export async function waitForAgentReady(options: WaitForAgentOptions): Promise<void> {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? (async (ms: number) => { await new Promise(resolve => setTimeout(resolve, ms)) })
  const remaining = (): number => remainingBudgetMs(options.deadline, now())
  let versionFailure: LocalError | undefined
  let lastError: unknown
  options.onProgress?.('waitingAgent')
  while (remaining() > 0) {
    if (options.signal?.aborted === true) throw new LocalError('internal', 'the remote install was cancelled')
    try {
      const discovered = await options.discover(
        Math.max(1, Math.min(options.probeTimeoutMs, remaining())),
      )
      if (discovered.kind === 'live') {
        const transition = agentVersionTransition(
          discovered.state.agentVersion,
          discovered.state.pid,
          options.expectedVersion,
          options.baselineKnown,
          options.baselinePid,
        )
        if (transition === 'ready') {
          options.onProgress?.('agentReady')
          return
        }
        const mismatch = () => new LocalError(
          'agent/unavailable',
          `remote agent version mismatch: expected ${options.expectedVersion}, found ${discovered.state.agentVersion}`,
          {
            details: { expectedVersion: options.expectedVersion, actualVersion: discovered.state.agentVersion },
            ui: {
              key: 'error.agentVersionMismatch',
              params: {
                expected: options.expectedVersion ?? 'n/a',
                actual: discovered.state.agentVersion,
              },
            },
          },
        )
        // A newly started process with the wrong version is a real failure;
        // an unchanged old pid is just the restart transition.
        if (transition === 'mismatch') {
          versionFailure = mismatch()
          break
        }
        lastError = mismatch()
        options.onProgress?.('stillWaiting')
      } else {
        lastError = discovered.kind === 'not-running'
          ? `remote DSH is installed but not running (${discovered.reason})`
          : discovered.kind === 'absent'
            ? 'remote agent state file is not present yet'
            : discovered.reason
        options.onProgress?.('stillWaiting')
      }
    } catch (error) {
      lastError = error
      options.onProgress?.('stillWaiting')
    }
    const pause = Math.min(2_000, remaining())
    if (pause > 0) await sleep(pause)
  }
  if (versionFailure !== undefined) throw versionFailure
  const seconds = Math.round(options.budgetMs / 1_000)
  throw new LocalError(
    'agent/unavailable',
    options.expectedVersion === undefined
      ? `remote DSH web did not start within ${String(seconds)} seconds`
      : `remote agent did not upgrade to ${options.expectedVersion} within ${String(seconds)} seconds`,
    {
      details: {
        host: options.targetLabel,
        expectedVersion: options.expectedVersion ?? null,
        reason: lastError instanceof Error ? lastError.message : String(lastError),
      },
      retryable: true,
      ui: options.expectedVersion === undefined
        ? { key: 'error.agentUnavailable' }
        : { key: 'error.agentStartTimeout', params: { expected: options.expectedVersion } },
    },
  )
}

/**
 * Resolve the DSH version to install on a remote host.
 *
 * A per-run override (manual upgrade) wins, then the DSH version hosting this
 * plugin, then the fallback constant. There is no pinning config key.
 */
export function resolveRemoteDshVersion(
  localDshVersion: string | undefined,
  override?: string,
): string {
  const explicit = override?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const local = localDshVersion?.trim()
  if (local !== undefined && local !== '') return local
  return FALLBACK_REMOTE_DSH_VERSION
}

/** Provisioner bound to one plugin config. */
export interface RemoteProvisionerDeps {
  /** Clock used for the provisioning deadline, injectable for tests. */
  readonly now?: () => number
  /** Discovery used for the baseline and readiness polls, injectable for tests. */
  readonly discover?: typeof discoverAgent
  /** Installer entry point, injectable for tests. */
  readonly provision?: typeof provisionRemoteAgent
  /** Hand-installed-profile probe, injectable for tests that do not run SSH. */
  readonly handInstalledProfile?: (target: ParsedSshTarget, deadline: number) => Promise<void>
}

export class RemoteProvisioner {
  readonly #config: ResolvedConfig
  readonly #localDshVersion: string | undefined
  /**
   * Where the hand-installed-profile warning goes.
   *
   * Injected rather than resolved from a Context because this class is also
   * constructed by tests that have no Host context, and a warning is the only
   * thing that needs it.
   */
  readonly #logger: { warn(message: string, ...args: unknown[]): void } | undefined
  readonly #deps: RemoteProvisionerDeps
  readonly #now: () => number

  constructor(
    config: ResolvedConfig,
    localDshVersion: string | undefined = resolveLocalDshVersion(),
    logger?: { warn(message: string, ...args: unknown[]): void },
    deps: RemoteProvisionerDeps = {},
  ) {
    this.#config = config
    this.#localDshVersion = localDshVersion
    this.#logger = logger
    this.#deps = deps
    this.#now = deps.now ?? Date.now
  }

  /**
   * Install/start the remote agent when discovery finds no live agent.
   *
   * @param target - validated SSH target.
   * @param options - optional local proxy endpoint and progress callback.
   */
  async ensureInstalled(
    target: ParsedSshTarget,
    options: {
      readonly modelBaseUrl?: string
      readonly modelApiKey?: string
      /** Profile overlay publishing this machine's provider list on the remote. */
      readonly modelRoutes?: string
      /** Install a specific DSH runtime instead of the configured/local default. */
      readonly dshVersion?: string
      /** Replace an existing DSH installation (manual remote upgrade). */
      readonly upgrade?: boolean
      readonly onProgress?: ProvisionProgress
      readonly signal?: AbortSignal
    } = {},
  ): Promise<void> {
    const budgetMs = this.#config.provisionTimeoutMs
    const deadline = this.#now() + budgetMs
    const tarball = findAgentTarball()
    const version = /dsh-waypoint-agent-(.+)\.tgz$/u.exec(tarball)?.[1]
    const discover = this.#deps.discover ?? discoverAgent
    const provision = this.#deps.provision ?? provisionRemoteAgent
    let baselinePid: number | undefined
    let baselineKnown = false
    try {
      const baselineBudget = remainingBudgetMs(deadline, this.#now())
      if (baselineBudget > 0) {
        const baseline = await discover(target, {
          sshBinary: this.#config.sshBinary,
          timeoutMs: Math.min(this.#config.probeTimeoutMs, baselineBudget),
          strictHostKeyChecking: this.#config.strictHostKeyChecking,
          remoteStateFile: this.#config.remoteStateFile,
        })
        baselineKnown = true
        if (baseline.kind === 'live') baselinePid = baseline.state.pid
      }
    } catch {
      // The host may have no agent yet; absence of a baseline is not fatal.
    }
    options.onProgress?.('preparing')
    const proxyUrl = this.#config.remoteInstallProxy.trim() || undefined
    if (proxyUrl !== undefined) options.onProgress?.('proxyPreparing')
    if (this.#deps.handInstalledProfile !== undefined) {
      await this.#deps.handInstalledProfile(target, deadline)
    } else {
      await this.#warnAboutHandInstalledProfile(target, deadline)
    }
    try {
      const installBudget = remainingBudgetMs(deadline, this.#now())
      if (installBudget <= 0) throw new Error(`remote install timed out after ${String(budgetMs)}ms`)
      await provision({
        target: target.canonical,
        agentTarballPath: tarball,
        sshBinary: this.#config.sshBinary,
        strictHostKeyChecking: this.#config.strictHostKeyChecking,
        profile: 'web',
        globalPrefix: this.#config.remoteGlobalPrefix,
        dshHome: this.#config.remoteDshHome,
        dshVersion: resolveRemoteDshVersion(this.#localDshVersion, options.dshVersion),
        pnpmVersion: this.#config.remotePnpmVersion,
        upgrade: options.upgrade === true,
        start: this.#config.remoteStart,
        timeoutMs: installBudget,
        ...options.modelBaseUrl === undefined ? {} : { modelBaseUrl: options.modelBaseUrl },
        ...options.modelApiKey === undefined ? {} : { modelApiKey: options.modelApiKey },
        ...options.modelRoutes === undefined ? {} : { modelRoutes: options.modelRoutes },
        verbose: false,
        ...proxyUrl === undefined ? {} : {
          proxyUrl,
          noProxy: this.#config.remoteInstallNoProxy,
        },
        onProgress: line => {
          const message = progressForLine(line)
          if (message !== undefined) options.onProgress?.(message)
        },
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new LocalError('agent/unavailable', `remote auto-install failed: ${detail}`, {
        details: { host: target.canonical, installerCode: installerCodeOf(error) ?? null },
        retryable: true,
        cause: error,
        ui: installerUi(error),
      })
    }

    // `remoteStart: none` means the operator starts the remote DSH themselves.
    // The bootstrap deliberately does not wait for the state file in that mode,
    // so waiting here would spend the rest of the budget and report a failure the
    // configuration asked for. The install itself succeeded.
    if (this.#config.remoteStart === 'none') {
      options.onProgress?.('installed')
      return
    }

    options.onProgress?.('waitingWeb')
    await this.#waitForAgent(
      target,
      version,
      baselineKnown,
      baselinePid,
      deadline,
      budgetMs,
      options.onProgress,
      options.signal,
    )
  }

  /**
   * Apply a model environment by restarting the remote agent in place.
   *
   * The runtime and the agent package are unchanged when only the model source
   * is: re-running the install for that is minutes of `npm install` and
   * `dsh plugin add`, and it is the step that can queue behind the remote
   * profile lock until the card looks stuck. The restart script rewrites the
   * unit or the nohup environment and the provider overlay, drops the previous
   * state file and waits for the new process to write one.
   *
   * @param target - validated SSH target.
   * @param options - the model environment to apply, plus progress reporting.
   */
  async restartRemote(
    target: ParsedSshTarget,
    options: {
      readonly modelBaseUrl?: string
      readonly modelApiKey?: string
      readonly modelRoutes?: string
      readonly onProgress?: ProvisionProgress
    } = {},
  ): Promise<void> {
    const proxyUrl = this.#config.remoteInstallProxy.trim() || undefined
    try {
      await restartRemoteAgent({
        target: target.canonical,
        sshBinary: this.#config.sshBinary,
        strictHostKeyChecking: this.#config.strictHostKeyChecking,
        globalPrefix: this.#config.remoteGlobalPrefix,
        dshHome: this.#config.remoteDshHome,
        dshVersion: resolveRemoteDshVersion(this.#localDshVersion),
        // Ephemeral, exactly as the install path starts it: the plugin reads the
        // port from the state file and never pins one.
        port: 0,
        start: this.#config.remoteStart,
        ...options.modelBaseUrl === undefined ? {} : { modelBaseUrl: options.modelBaseUrl },
        ...options.modelApiKey === undefined ? {} : { modelApiKey: options.modelApiKey },
        ...options.modelRoutes === undefined ? {} : { modelRoutes: options.modelRoutes },
        ...proxyUrl === undefined ? {} : {
          proxyUrl,
          noProxy: this.#config.remoteInstallNoProxy,
        },
        onProgress: line => {
          const message = progressForLine(line)
          if (message !== undefined) options.onProgress?.(message)
        },
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new LocalError('agent/error', `remote restart failed: ${detail}`, {
        details: { host: target.canonical, installerCode: installerCodeOf(error) ?? null },
        retryable: true,
        cause: error,
        ui: installerUi(error),
      })
    }
  }

  /**
   * Warn when someone installed into the remote profile by hand.
   *
   * The agent is installed by {@link provisionRemoteAgent}, which uses pnpm. A
   * manual `npm install` inside `~/.dsh/profiles/web` is not equivalent: npm
   * materialises every `peerDependencies` entry as a real package, and
   * `dsh-system-prompt` then registers `deployment:persona-prefix` a second time
   * alongside the copy DSH core already loaded. The profile still starts and the
   * agent still answers `health`, so nothing looks wrong — but **every Session
   * resume fails** with `persona: prompt section already registered`. A cold
   * Session is exactly what a mirrored prompt needs to resume, so the visible
   * symptom is "any attachment sent to a mirrored Session is refused", which
   * reads as a bug in this repository rather than in the host's profile.
   *
   * Detection only. Removing `node_modules` here would be overreach: the host is
   * the operator's, and they may have installed plugins of their own with pnpm.
   * A probe that cannot run — no SSH, no permissions, an old shell — is silent on
   * purpose, because turning a failed probe into a failed connection would be
   * worse than the problem being reported.
   *
   * @param target - validated SSH target being provisioned.
   */
  async #warnAboutHandInstalledProfile(target: ParsedSshTarget, deadline: number): Promise<void> {
    const budget = remainingBudgetMs(deadline, this.#now())
    if (budget <= 0) return
    const profileDir = `${this.#config.remoteDshHome}/profiles/web`
    let stdout: string | undefined
    try {
      const result = await runRemote(
        { destination: target.destination } as Parameters<typeof runRemote>[0],
        handInstalledProfileProbe(profileDir),
        {
          binary: this.#config.sshBinary,
          strictHostKeyChecking: this.#config.strictHostKeyChecking,
          timeoutMs: Math.min(this.#config.probeTimeoutMs, budget),
          verbose: false,
          // The probe reads a directory listing, never the agent state file, but
          // there is nothing useful to echo either way.
          echoStdout: false,
        },
      )
      stdout = result.stdout
    } catch {
      // An unreachable host, a missing shell, or a refused command all mean the
      // probe learned nothing. Provisioning decides what to do about that.
      return
    }
    const finding = handInstalledProfileFinding(stdout)
    if (finding === undefined) return
    this.#logger?.warn(
      'dsh-waypoint: %s has a hand-installed profile (%s)',
      target.canonical,
      finding.packages > 0
        ? `${String(finding.packages)} @deepseek-ai package(s) in ${profileDir}/node_modules`
        : `${profileDir}/package-lock.json`,
    )
    this.#logger?.warn(
      'dsh-waypoint: npm installs peerDependencies as real packages, so dsh-system-prompt '
      + 'registers "deployment:persona-prefix" a second time and EVERY Session resume fails with '
      + '"persona: prompt section already registered". A cold Session cannot be resumed, so '
      + 'attachments sent to a mirrored Session are refused — which reads as a bug here rather '
      + 'than in the host profile. Do not install into a remote profile by hand. Fix: '
      + `rm -rf ${profileDir}/node_modules ${profileDir}/package-lock.json && pnpm install, `
      + 'or delete the agent state file and let the plugin re-provision.',
    )
  }

  async #waitForAgent(
    target: ParsedSshTarget,
    expectedVersion: string | undefined,
    baselineKnown: boolean,
    baselinePid: number | undefined,
    deadline: number,
    budgetMs: number,
    onProgress?: ProvisionProgress,
    signal?: AbortSignal,
  ): Promise<void> {
    await waitForAgentReady({
      targetLabel: target.canonical,
      expectedVersion,
      baselineKnown,
      baselinePid,
      deadline,
      budgetMs,
      probeTimeoutMs: this.#config.probeTimeoutMs,
      discover: timeoutMs => (this.#deps.discover ?? discoverAgent)(target, {
        sshBinary: this.#config.sshBinary,
        timeoutMs,
        strictHostKeyChecking: this.#config.strictHostKeyChecking,
        remoteStateFile: this.#config.remoteStateFile,
      }),
      onProgress,
      signal,
      now: this.#now,
    })
  }
}

const PROVISION_PROGRESS: readonly (readonly [string, HostDetail])[] = [
  ['uploading agent package', 'uploadingAgent'],
  ['agent package uploaded', 'uploaded'],
  ['preparing remote install', 'preparing'],
  ['install proxy configured', 'proxy'],
  ['node ready', 'nodeReady'],
  ['installing pnpm@', 'pnpmInstalling'],
  ['installing @deepseek-ai/dsh@', 'dshInstalling'],
  ['adding plugin to profile', 'agentInstalling'],
  ['restarting systemd user unit', 'webStarting'],
  ['starting dsh web under nohup', 'webStarting'],
  ['starting dsh web', 'webStarting'],
  ['waiting for agent state', 'waitingState'],
  ['agent ready', 'agentReady'],
  ['installed', 'installed'],
]

/** Installer failure code carried by a failed provisioning run, if any. */
export function installerCodeOf(error: unknown): InstallerErrorCode | undefined {
  if (error instanceof InstallerError) return error.installerCode
  // `instanceof` fails when the installer is loaded twice (source and built
  // bundle), so accept its structural shape as well.
  const candidate = error as { installerCode?: unknown } | null
  const code = candidate?.installerCode
  return typeof code === 'string' && INSTALLER_CODES.has(code) ? code as InstallerErrorCode : undefined
}

/**
 * Every installer code, for the structural check above.
 *
 * Derived from the installer's own table rather than written out here, so a
 * double-loaded failure carries the same structural check as a direct one.
 */
const INSTALLER_CODES: ReadonlySet<string> =
  new Set(BOOTSTRAP_EXIT_CODES.map(entry => entry.installerCode))

/**
 * Minimum remote Node.js the bootstrap script accepts.
 *
 * Re-exported from the installer so the message the card shows and the check
 * the remote actually enforces cannot drift apart.
 */
export { MINIMUM_NODE_VERSION } from '@dsh-waypoint/installer'

/**
 * Installer failures that will not fix themselves on a retry.
 *
 * A retry loop exists for transient trouble: a dropped SSH session, a slow
 * download, a listener that is still binding. A host with no Node.js, an
 * outdated one, no npm, or a profile lock held by another process stays in that
 * state however often the bootstrap is re-uploaded; these stop the loop and
 * wait for a deliberate action.
 */
const PERMANENT_INSTALL_CODES: ReadonlySet<InstallerErrorCode> = new Set<InstallerErrorCode>([
  'install/node-missing',
  'install/node-outdated',
  'install/npm-missing',
  // Another process holds the lock; only an operator can clear it.
  'install/profile-locked',
])

/**
 * Node.js provisioning failures the operator must change something to fix.
 *
 * `node/install-failed` is deliberately absent: the nvm download runs over the
 * network, so a transient failure there is retried like any other. The three
 * listed causes describe the host itself (wrong platform, no downloader, an
 * install that does not verify), and repeating the attempt cannot change them.
 */
const PERMANENT_NODE_CODES: ReadonlySet<string> = new Set<string>([
  'node/unsupported-platform',
  'node/no-downloader',
  'node/verify-failed',
])

/**
 * Whether a provisioning failure should stop automatic retries.
 *
 * Reads the installer code from either shape it reaches this function in. A
 * raw `InstallerError` carries it as a property; `ensureInstalled` wraps the
 * failure in a `LocalError` and records the code under `details.installerCode`
 * instead. Only the first shape was read before, so every wrapped failure
 * looked transient and the "blocked" state was never entered — a host with no
 * Node.js re-ran the whole bootstrap on each reconnect.
 */
export function isPermanentInstallFailure(error: unknown): boolean {
  if (error instanceof NodeProvisionError) {
    return PERMANENT_NODE_CODES.has(error.installerCode)
  }
  // Prefer the error's own code; `details` is the wrapper's copy and is only a
  // fallback, so a code that disagrees with the original cannot win.
  const nested = (error as { details?: { installerCode?: unknown } } | null | undefined)
    ?.details?.installerCode
  const code = installerCodeOf(error)
    ?? (typeof nested === 'string' && INSTALLER_CODES.has(nested) ? nested as InstallerErrorCode : undefined)
  return code !== undefined && PERMANENT_INSTALL_CODES.has(code)
}

/**
 * Pick the localized message for an installer failure.
 *
 * A missing or outdated Node.js is something the operator can fix and deserves
 * its own wording; everything else keeps the generic "check the log" text.
 */
export function installerUi(error: unknown): UiText {
  // Node.js provisioning has its own taxonomy: it never runs inside the
  // bootstrap, so its failures would otherwise all collapse into the generic
  // "installation failed" sentence and say nothing about what to fix.
  const nodeCode = (error as { installerCode?: unknown } | null)?.installerCode
  switch (nodeCode) {
    case 'node/unsupported-platform':
      return { key: 'error.nodeUnsupported' }
    case 'node/no-downloader':
      return { key: 'error.nodeUnsupported' }
    case 'node/verify-failed':
      return { key: 'error.nodeVerifyFailed' }
    case 'node/install-failed':
      return { key: 'error.nodeInstallFailed' }
    default:
      break
  }
  const code = installerCodeOf(error)
  switch (code) {
    case 'install/node-missing':
      return { key: 'error.agentInstallNodeMissing' }
    case 'install/node-outdated':
      return { key: 'error.agentInstallNodeOutdated', params: { required: MINIMUM_NODE_VERSION } }
    case 'install/npm-missing':
      return { key: 'error.agentInstallNoNpm' }
    case 'install/profile-locked':
      // The lock belongs to another process the installer will not stop; an
      // operator has to clear it before a retry can succeed.
      return { key: 'error.agentInstallProfileLocked' }
    case 'install/runtime-missing':
      // Only the restart path reports this: it deliberately installs nothing,
      // so the remedy is the reinstall action rather than a retry.
      return { key: 'error.agentRuntimeMissing' }
    default:
      // Including install/failed: the stderr tail already names the cause.
      return { key: 'error.agentInstallFailed' }
  }
}

/** Whether a discovered runtime is the version this install intended to start. */
export function agentVersionMatches(actual: string, expected: string | undefined): boolean {
  if (expected === undefined) return true
  const comparison = compareVersions(actual, expected)
  return comparison === undefined ? actual === expected : comparison === 0
}

/** Version bundled with this local plugin, if its packed asset is available. */
export function bundledAgentVersion(): string | undefined {
  try {
    return /dsh-waypoint-agent-(.+)\.tgz$/u.exec(findAgentTarball())?.[1]
  } catch {
    return undefined
  }
}

/** Decide whether a discovered agent is ready, a confirmed mismatch, or still restarting. */
export function agentVersionTransition(
  actualVersion: string,
  actualPid: number,
  expectedVersion: string | undefined,
  baselineKnown: boolean,
  baselinePid: number | undefined,
): 'ready' | 'mismatch' | 'wait' {
  if (agentVersionMatches(actualVersion, expectedVersion)) return 'ready'
  if (!baselineKnown) return 'wait'
  if (baselinePid === undefined || actualPid !== baselinePid) return 'mismatch'
  return 'wait'
}

/**
 * Whether the running agent is not the one this build ships.
 *
 * Compared for equality, not "older": a bundle can change behaviour while its
 * version stays the same (a corrected `cordis.patch.yml` does exactly that), so
 * "old is fine" is the assumption that let a stale agent keep running. Any
 * difference means the profile has to be replaced.
 */
export function agentVersionDiffers(actual: string | undefined, expected: string | undefined): boolean {
  if (expected === undefined || expected === '') return false
  if (actual === undefined || actual === '') return true
  const comparison = compareVersions(actual, expected)
  return comparison === undefined ? actual !== expected : comparison !== 0
}

/**
 * Report what a hand-installed profile looks like, or `undefined` when it is clean.
 *
 * Split from the probe so the decision is testable without SSH: the command
 * writes `<package count> <1|0 for an npm lockfile>` and nothing else.
 * @param report - stdout of the probe, or undefined when the probe could not run.
 * @returns the offending condition, or undefined for a clean/unknown profile.
 */
export function handInstalledProfileFinding(
  report: string | undefined,
): { readonly packages: number; readonly npmLock: boolean } | undefined {
  if (report === undefined) return undefined
  const [packagesRaw, lockRaw] = report.trim().split(/\s+/u)
  const packages = Number(packagesRaw ?? '')
  if (!Number.isFinite(packages)) return undefined
  const npmLock = lockRaw === '1'
  if (packages === 0 && !npmLock) return undefined
  return { packages, npmLock }
}

/**
 * The one SSH command that reports a profile's install state.
 *
 * Kept as a pure string builder so a test can assert the probe asks for exactly
 * what the finding understands, and so the path is quoted in one place.
 * @param profileDir - absolute remote profile directory.
 * @returns a POSIX shell command printing `<count> <lockflag>`.
 */
export function handInstalledProfileProbe(profileDir: string): string {
  // One round trip, no glob: the count and the lockfile answer both come back
  // from a shell that may be `sh` rather than bash. A missing directory exits 0
  // with no output, which the finding reads as "nothing to report".
  return [
    `cd ${shellLiteral(profileDir)} 2>/dev/null || exit 0`,
    `pkgs=$(ls node_modules/@deepseek-ai 2>/dev/null | wc -l | tr -d " ")`,
    `lock=$(test -f package-lock.json && echo 1 || echo 0)`,
    `echo "$pkgs $lock"`,
  ].join('; ')
}

function progressForLine(line: string): HostDetail | undefined {
  const normalized = line.toLowerCase()
  for (const [needle, message] of PROVISION_PROGRESS) {
    if (normalized.includes(needle)) return message
  }
  return undefined
}

/** Locate the packed agent shipped in this plugin's assets directory. */
export function findAgentTarball(): string {
  const candidates = [
    new URL('../assets', import.meta.url),
    new URL('../../assets', import.meta.url),
  ]
  for (const candidate of candidates) {
    const dir = fileURLToPath(candidate)
    if (!existsSync(dir)) continue
    const tarballs = readdirSync(dir)
      .filter(name => name.startsWith('dsh-waypoint-agent-') && name.endsWith('.tgz'))
      .sort()
    if (tarballs.length === 1) return join(dir, tarballs[0]!)
    if (tarballs.length > 1) {
      throw new LocalError('internal', `the local plugin ships more than one agent tarball: ${tarballs.join(', ')}`, {
        details: { assets: tarballs },
      })
    }
  }
  throw new LocalError(
    'internal',
    'the local plugin has no bundled dsh-waypoint-agent tarball; run pnpm build to generate assets',
  )
}
