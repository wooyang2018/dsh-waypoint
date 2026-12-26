/**
 * Local plugin configuration and path resolution.
 *
 * @module dsh-waypoint/config
 */

import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { parseGlobalPrefix, UsageError } from '@dsh-waypoint/installer'

/** Raw plugin config. */
export interface Config {
  /** Empty means `$DSH_HOME/waypoint`. */
  readonly stateDir?: string
  /** SSH executable. */
  readonly sshBinary?: string
  /** SSH client config to scan; empty means `~/.ssh/config`. */
  readonly sshConfigPath?: string
  /** Remote discovery document path; empty derives from `remoteDshHome`. */
  readonly remoteStateFile?: string
  readonly probeTimeoutMs?: number
  readonly connectTimeoutMs?: number
  readonly healthIntervalMs?: number
  readonly reconnect?: boolean
  readonly maxReconnectDelayMs?: number
  /**
   * How long one fault segment may last before automatic reconnects stop.
   *
   * The unit is time, not attempts, because time is the fact an operator knows:
   * "this host reboots in about a minute" is a sentence about a clock, and the
   * number of tries that fits in a minute depends on how long each try takes.
   * Counting attempts made the default budget (three tries, ~7 s of backoff)
   * shorter than a single cold `dsh web` start, so a host coming back from a
   * reboot gave up before the process it was waiting for had finished booting.
   *
   * The clock starts when the host is first seen unreachable — not when the
   * connection was last healthy — so several small flaps do not accumulate into
   * one abandonment. `0` retries forever.
   */
  readonly reconnectWindowMs?: number
  /** `yes`, `no`, `ask`, or `accept-new`. */
  readonly strictHostKeyChecking?: string
  /** Provision DSH + dsh-waypoint-agent when discovery finds no agent. */
  readonly autoProvision?: boolean
  readonly remoteDshHome?: string
  /** npm global prefix that owns the remote `dsh`; empty asks `npm prefix -g`. */
  readonly remoteGlobalPrefix?: string
  /** DSH version to install remotely; empty uses the local runtime version. */
  readonly remoteDshVersion?: string
  readonly remotePnpmVersion?: string
  /** Optional HTTP(S) proxy for remote provisioning; empty means auto-detect. */
  readonly remoteInstallProxy?: string
  /** Comma-separated proxy bypass list. */
  readonly remoteInstallNoProxy?: string
  /** `systemd`, `nohup`, or `none`. */
  readonly remoteStart?: string
  readonly provisionTimeoutMs?: number
  /** Keep the model key local and proxy it through a reverse SSH tunnel. Default false. */
  readonly credentialProxy?: boolean
  /** Copy the resolved local model key into the remote service environment. */
  readonly copyModelKey?: boolean
  /** Provider base URL used when the key is copied to the remote host. */
  readonly remoteModelBaseUrl?: string
  readonly credentialProxyUpstream?: string
  /** Remote loopback port that receives the reverse-forwarded proxy. */
  readonly credentialProxyRemotePort?: number
  /** Credential reference resolved in the local DSH process. */
  readonly modelCredentialRef?: string
  /**
   * Publish this machine's model providers on a proxied remote host.
   *
   * In local key proxy mode every model request already returns here, so the
   * remote should offer the models that can answer it rather than only the
   * DeepSeek route its environment names. Set false to leave the remote's own
   * provider catalog in place.
   */
  readonly mirrorLocalProviders?: boolean
  /**
   * Provider ids to publish; empty mirrors every usable local provider.
   *
   * Applies only where {@link mirrorLocalProviders} does. A provider with no
   * resolvable credential reference cannot be mirrored at all and is skipped
   * with a diagnostic rather than failing the connection.
   */
  readonly mirrorProviderIds?: string[]
  /** Mirror remote sessions into the local conversation UI. */
  /**
   * Whether to mirror a host's workspaces and Sessions into this sidebar at all.
   *
   * Named for Sessions but it is the whole projection's master switch: `start()`
   * returns before scheduling the reconcile timer, and `syncHostNow()` refuses with
   * `error.mirrorDisabled`, so turning it off also stops workspace rows. It has no
   * "workspaces but not Sessions" granularity — that would be two keys.
   */
  readonly mirrorRemote?: boolean
  /** Publish remote loopback ports on local loopback for the sidebar browser. */
  readonly portForwarding?: boolean
  /** Poll interval for mirrored remote event logs. */
  readonly mirrorPollMs?: number
  /** Maximum remote events replayed when a mirror is created. */
  readonly mirrorMaxEvents?: number
  /**
   * Answer a mirrored Session's `/` menu and command execution from its host.
   *
   * On by default: without it a mirror's menu offers only the commands the local
   * host-plane composition happens to carry, which for the Web surface is
   * nothing preset-specific. Turn it off to compare against stock behaviour, or
   * when a host must not receive command traffic at all.
   */
  readonly mirrorRemoteCatalog?: boolean
  /** Request timeout for one forwarded command, which may legitimately run for minutes. */
  readonly mirrorCommandTimeoutMs?: number
}

/**
 * Defaults the loader schema and `resolveConfig` must agree on.
 *
 * A loaded profile is validated by the schema; a test or a direct caller builds
 * a `ResolvedConfig` through `resolveConfig`. Writing the same literal in both
 * places is how the two entry points drift, and the drift is invisible until
 * something compares them — so the number lives once and both read it.
 */
export const CONFIG_DEFAULTS = {
  sshBinary: 'ssh',
  probeTimeoutMs: 10_000,
  connectTimeoutMs: 15_000,
  healthIntervalMs: 15_000,
  reconnect: true,
  maxReconnectDelayMs: 30_000,
  // Two minutes covers a reboot plus a cold `dsh web` start on a slow host, which
  // is the case the attempt-counting default failed: it gave up after ~7 s.
  reconnectWindowMs: 120_000,
  strictHostKeyChecking: 'accept-new',
  autoProvision: true,
  remoteDshHome: '~/.dsh',
  remotePnpmVersion: '11.21.0',
  remoteInstallProxy: '',
  remoteInstallNoProxy: '127.0.0.1,localhost',
  remoteStart: 'systemd',
  provisionTimeoutMs: 600_000,
  credentialProxy: false,
  copyModelKey: true,
  remoteModelBaseUrl: 'https://api.deepseek.com/anthropic',
  credentialProxyUpstream: 'https://api.deepseek.com/anthropic',
  credentialProxyRemotePort: 47_821,
  modelCredentialRef: 'DEEPSEEK_API_KEY',
  mirrorLocalProviders: true,
  mirrorRemote: true,
  portForwarding: true,
  mirrorPollMs: 1_500,
  mirrorMaxEvents: 2_000,
  mirrorRemoteCatalog: true,
  mirrorCommandTimeoutMs: 120_000,
} as const

/** Numeric keys whose values are bounded; one authority for schema and resolveConfig. */
type NumericConfigKey =
  | 'probeTimeoutMs'
  | 'connectTimeoutMs'
  | 'healthIntervalMs'
  | 'maxReconnectDelayMs'
  | 'reconnectWindowMs'
  | 'provisionTimeoutMs'
  | 'credentialProxyRemotePort'
  | 'mirrorPollMs'
  | 'mirrorMaxEvents'
  | 'mirrorCommandTimeoutMs'

/** Inclusive numeric ranges shared by the loader schema and `resolveConfig`. */
export const CONFIG_BOUNDS = {
  probeTimeoutMs: { min: 1_000, max: 120_000 },
  connectTimeoutMs: { min: 1_000, max: 120_000 },
  healthIntervalMs: { min: 2_000, max: 600_000 },
  maxReconnectDelayMs: { min: 1_000, max: 600_000 },
  reconnectWindowMs: { min: 0, max: 3_600_000 },
  provisionTimeoutMs: { min: 60_000, max: 1_800_000 },
  credentialProxyRemotePort: { min: 1, max: 65_535 },
  mirrorPollMs: { min: 500, max: 30_000 },
  mirrorMaxEvents: { min: 100, max: 10_000 },
  mirrorCommandTimeoutMs: { min: 1_000, max: 1_800_000 },
} as const satisfies Record<NumericConfigKey, { readonly min: number; readonly max: number }>

/** Loader-validated schema. */
export const Config: z<Config> = z.object({
  stateDir: z.string().default(''),
  sshBinary: z.string().default(CONFIG_DEFAULTS.sshBinary),
  sshConfigPath: z.string().default(''),
  remoteStateFile: z.string().default(''),
  probeTimeoutMs: z.number()
    .min(CONFIG_BOUNDS.probeTimeoutMs.min)
    .max(CONFIG_BOUNDS.probeTimeoutMs.max)
    .default(CONFIG_DEFAULTS.probeTimeoutMs),
  connectTimeoutMs: z.number()
    .min(CONFIG_BOUNDS.connectTimeoutMs.min)
    .max(CONFIG_BOUNDS.connectTimeoutMs.max)
    .default(CONFIG_DEFAULTS.connectTimeoutMs),
  healthIntervalMs: z.number()
    .min(CONFIG_BOUNDS.healthIntervalMs.min)
    .max(CONFIG_BOUNDS.healthIntervalMs.max)
    .default(CONFIG_DEFAULTS.healthIntervalMs),
  reconnect: z.boolean().default(CONFIG_DEFAULTS.reconnect),
  maxReconnectDelayMs: z.number()
    .min(CONFIG_BOUNDS.maxReconnectDelayMs.min)
    .max(CONFIG_BOUNDS.maxReconnectDelayMs.max)
    .default(CONFIG_DEFAULTS.maxReconnectDelayMs),
  reconnectWindowMs: z.number()
    .min(CONFIG_BOUNDS.reconnectWindowMs.min)
    .max(CONFIG_BOUNDS.reconnectWindowMs.max)
    .default(CONFIG_DEFAULTS.reconnectWindowMs),
  strictHostKeyChecking: z.string().default(CONFIG_DEFAULTS.strictHostKeyChecking),
  autoProvision: z.boolean().default(CONFIG_DEFAULTS.autoProvision),
  remoteDshHome: z.string().default(CONFIG_DEFAULTS.remoteDshHome),
  remoteGlobalPrefix: z.string().default(''),
  remoteDshVersion: z.string().default(''),
  remotePnpmVersion: z.string().default(CONFIG_DEFAULTS.remotePnpmVersion),
  remoteInstallProxy: z.string().default(CONFIG_DEFAULTS.remoteInstallProxy),
  remoteInstallNoProxy: z.string().default(CONFIG_DEFAULTS.remoteInstallNoProxy),
  remoteStart: z.string().default(CONFIG_DEFAULTS.remoteStart),
  provisionTimeoutMs: z.number()
    .min(CONFIG_BOUNDS.provisionTimeoutMs.min)
    .max(CONFIG_BOUNDS.provisionTimeoutMs.max)
    .default(CONFIG_DEFAULTS.provisionTimeoutMs),
  credentialProxy: z.boolean().default(CONFIG_DEFAULTS.credentialProxy),
  copyModelKey: z.boolean().default(CONFIG_DEFAULTS.copyModelKey),
  remoteModelBaseUrl: z.string().default(CONFIG_DEFAULTS.remoteModelBaseUrl),
  credentialProxyUpstream: z.string().default(CONFIG_DEFAULTS.credentialProxyUpstream),
  credentialProxyRemotePort: z.number()
    .min(CONFIG_BOUNDS.credentialProxyRemotePort.min)
    .max(CONFIG_BOUNDS.credentialProxyRemotePort.max)
    .default(CONFIG_DEFAULTS.credentialProxyRemotePort),
  modelCredentialRef: z.string().default(CONFIG_DEFAULTS.modelCredentialRef),
  mirrorLocalProviders: z.boolean().default(CONFIG_DEFAULTS.mirrorLocalProviders),
  mirrorProviderIds: z.array(z.string()).default([]),
  mirrorRemote: z.boolean().default(CONFIG_DEFAULTS.mirrorRemote),
  portForwarding: z.boolean().default(CONFIG_DEFAULTS.portForwarding),
  mirrorPollMs: z.number()
    .min(CONFIG_BOUNDS.mirrorPollMs.min)
    .max(CONFIG_BOUNDS.mirrorPollMs.max)
    .default(CONFIG_DEFAULTS.mirrorPollMs),
  mirrorMaxEvents: z.number()
    .min(CONFIG_BOUNDS.mirrorMaxEvents.min)
    .max(CONFIG_BOUNDS.mirrorMaxEvents.max)
    .default(CONFIG_DEFAULTS.mirrorMaxEvents),
  mirrorRemoteCatalog: z.boolean().default(CONFIG_DEFAULTS.mirrorRemoteCatalog),
  mirrorCommandTimeoutMs: z.number()
    .min(CONFIG_BOUNDS.mirrorCommandTimeoutMs.min)
    .max(CONFIG_BOUNDS.mirrorCommandTimeoutMs.max)
    .default(CONFIG_DEFAULTS.mirrorCommandTimeoutMs),
})

/** How the remote DSH web host is supervised after provisioning. */
export type RemoteStartMode = 'systemd' | 'nohup' | 'none'

/** Resolved config. */
export interface ResolvedConfig {
  readonly stateDir: string
  readonly sshBinary: string
  /** Absolute SSH client config to scan, or null for `~/.ssh/config`. */
  readonly sshConfigPath: string | null
  readonly remoteStateFile: string
  readonly probeTimeoutMs: number
  readonly connectTimeoutMs: number
  readonly healthIntervalMs: number
  readonly reconnect: boolean
  readonly maxReconnectDelayMs: number
  readonly reconnectWindowMs: number
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  readonly autoProvision: boolean
  readonly remoteDshHome: string
  /** npm global prefix that owns the remote `dsh`; empty asks `npm prefix -g`. */
  readonly remoteGlobalPrefix: string
  /** DSH version to install remotely; empty means the local runtime version. */
  readonly remoteDshVersion: string
  readonly remotePnpmVersion: string
  readonly remoteInstallProxy: string
  readonly remoteInstallNoProxy: string
  readonly remoteStart: RemoteStartMode
  readonly provisionTimeoutMs: number
  readonly credentialProxy: boolean
  readonly copyModelKey: boolean
  readonly remoteModelBaseUrl: string
  readonly credentialProxyUpstream: string
  readonly credentialProxyRemotePort: number
  readonly modelCredentialRef: string
  readonly mirrorLocalProviders: boolean
  readonly mirrorProviderIds: readonly string[]
  readonly mirrorRemote: boolean
  /** Publish remote loopback ports on local loopback for the sidebar browser. */
  readonly portForwarding: boolean
  readonly mirrorPollMs: number
  readonly mirrorMaxEvents: number
  readonly mirrorRemoteCatalog: boolean
  readonly mirrorCommandTimeoutMs: number
}

/** DSH home. */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME
  if (configured !== undefined && configured.trim() !== '') return resolve(configured)
  return join(homedir(), '.dsh')
}

/** Expand `~` and resolve relative paths. */
export function resolveLocalPath(path: string, home = resolveDshHome()): string {
  const trimmed = path.trim()
  if (trimmed === '') return join(home, 'waypoint')
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2))
  return isAbsolute(trimmed) ? trimmed : resolve(home, trimmed)
}

/** Expand `~` and resolve a path against the user's home directory. */
export function resolveHomePath(path: string, env: NodeJS.ProcessEnv = process.env): string {
  const trimmed = path.trim()
  const home = homedir()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(home, trimmed.slice(2))
  if (isAbsolute(trimmed)) return trimmed
  // A relative config path is meaningless without a working directory, so pin
  // it to the DSH home instead of the process cwd.
  return resolve(resolveDshHome(env), trimmed)
}

/** Join a remote path expression without resolving it locally. */
export function joinRemotePath(base: string, suffix: string): string {
  const trimmed = base.trim()
  if (trimmed === '' || trimmed === '~') return `~/${suffix}`
  return `${trimmed.replace(/\/+$/u, '')}/${suffix}`
}

/** Materialize defaults. */
export function resolveConfig(config: Config = {}, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  if (Object.hasOwn(config, 'mirrorSessions')) {
    throw new Error('mirrorSessions was removed; use mirrorRemote instead')
  }
  const strict = config.strictHostKeyChecking ?? CONFIG_DEFAULTS.strictHostKeyChecking
  if (strict !== 'yes' && strict !== 'no' && strict !== 'ask' && strict !== 'accept-new') {
    throw new Error(`invalid strictHostKeyChecking: ${JSON.stringify(strict)}`)
  }
  const remoteStart = config.remoteStart ?? CONFIG_DEFAULTS.remoteStart
  if (remoteStart !== 'systemd' && remoteStart !== 'nohup' && remoteStart !== 'none') {
    throw new Error(`invalid remoteStart: ${JSON.stringify(remoteStart)}`)
  }
  // The value reaches the remote shell, so it is validated by the same rule the
  // installer CLI uses; two validators would drift into disagreeing about what
  // an acceptable prefix is.
  let remoteGlobalPrefix: string
  try {
    remoteGlobalPrefix = parseGlobalPrefix(config.remoteGlobalPrefix ?? '')
  } catch (error) {
    if (error instanceof UsageError) throw new Error(`remoteGlobalPrefix ${error.message}`)
    throw error
  }
  const remoteDshHome = config.remoteDshHome ?? CONFIG_DEFAULTS.remoteDshHome
  const configuredStateFile = (config.remoteStateFile ?? '').trim()
  const configuredSshConfig = (config.sshConfigPath ?? '').trim()
  return {
    stateDir: resolveLocalPath(config.stateDir ?? '', resolveDshHome(env)),
    sshBinary: (config.sshBinary ?? CONFIG_DEFAULTS.sshBinary).trim() || CONFIG_DEFAULTS.sshBinary,
    sshConfigPath: configuredSshConfig === '' ? null : resolveHomePath(configuredSshConfig, env),
    remoteStateFile: configuredStateFile === ''
      ? joinRemotePath(remoteDshHome, 'waypoint-agent/agent.json')
      : configuredStateFile,
    probeTimeoutMs: boundedNumber('probeTimeoutMs', config.probeTimeoutMs, CONFIG_DEFAULTS.probeTimeoutMs),
    connectTimeoutMs: boundedNumber('connectTimeoutMs', config.connectTimeoutMs, CONFIG_DEFAULTS.connectTimeoutMs),
    healthIntervalMs: boundedNumber('healthIntervalMs', config.healthIntervalMs, CONFIG_DEFAULTS.healthIntervalMs),
    reconnect: config.reconnect ?? CONFIG_DEFAULTS.reconnect,
    maxReconnectDelayMs: boundedNumber(
      'maxReconnectDelayMs',
      config.maxReconnectDelayMs,
      CONFIG_DEFAULTS.maxReconnectDelayMs,
    ),
    reconnectWindowMs: boundedNumber('reconnectWindowMs', config.reconnectWindowMs, CONFIG_DEFAULTS.reconnectWindowMs),
    strictHostKeyChecking: strict,
    autoProvision: config.autoProvision ?? CONFIG_DEFAULTS.autoProvision,
    remoteDshHome,
    remoteGlobalPrefix,
    remoteDshVersion: (config.remoteDshVersion ?? '').trim(),
    remotePnpmVersion: config.remotePnpmVersion ?? CONFIG_DEFAULTS.remotePnpmVersion,
    remoteInstallProxy: config.remoteInstallProxy ?? CONFIG_DEFAULTS.remoteInstallProxy,
    remoteInstallNoProxy: config.remoteInstallNoProxy ?? CONFIG_DEFAULTS.remoteInstallNoProxy,
    remoteStart,
    provisionTimeoutMs: boundedNumber(
      'provisionTimeoutMs',
      config.provisionTimeoutMs,
      CONFIG_DEFAULTS.provisionTimeoutMs,
    ),
    credentialProxy: config.credentialProxy ?? CONFIG_DEFAULTS.credentialProxy,
    copyModelKey: config.copyModelKey ?? CONFIG_DEFAULTS.copyModelKey,
    remoteModelBaseUrl: config.remoteModelBaseUrl ?? CONFIG_DEFAULTS.remoteModelBaseUrl,
    credentialProxyUpstream: config.credentialProxyUpstream ?? CONFIG_DEFAULTS.credentialProxyUpstream,
    credentialProxyRemotePort: boundedNumber(
      'credentialProxyRemotePort',
      config.credentialProxyRemotePort,
      CONFIG_DEFAULTS.credentialProxyRemotePort,
    ),
    modelCredentialRef: config.modelCredentialRef ?? CONFIG_DEFAULTS.modelCredentialRef,
    mirrorLocalProviders: config.mirrorLocalProviders ?? CONFIG_DEFAULTS.mirrorLocalProviders,
    mirrorProviderIds: [...config.mirrorProviderIds ?? []],
    mirrorRemote: config.mirrorRemote ?? CONFIG_DEFAULTS.mirrorRemote,
    portForwarding: config.portForwarding ?? CONFIG_DEFAULTS.portForwarding,
    mirrorPollMs: boundedNumber('mirrorPollMs', config.mirrorPollMs, CONFIG_DEFAULTS.mirrorPollMs),
    mirrorMaxEvents: boundedNumber('mirrorMaxEvents', config.mirrorMaxEvents, CONFIG_DEFAULTS.mirrorMaxEvents),
    mirrorRemoteCatalog: config.mirrorRemoteCatalog ?? CONFIG_DEFAULTS.mirrorRemoteCatalog,
    mirrorCommandTimeoutMs: boundedNumber(
      'mirrorCommandTimeoutMs',
      config.mirrorCommandTimeoutMs,
      CONFIG_DEFAULTS.mirrorCommandTimeoutMs,
    ),
  }
}

/** Validate one numeric option against the same bounds its schema entry uses. */
function boundedNumber(key: NumericConfigKey, value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback
  const { min, max } = CONFIG_BOUNDS[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`invalid ${key}: ${String(value)} (expected a number between ${min} and ${max})`)
  }
  return value
}
