/**
 * Local plugin configuration and path resolution.
 *
 * Every key is declared once in {@link CONFIG_FIELDS}: its schema (type,
 * bounds/enum values, default), the same default for `resolveConfig` to
 * materialize, and its resolver. The Loader schema and `resolveConfig` both
 * read that table, so a new key cannot reach one entry point without the other.
 *
 * @module dsh-waypoint/config
 */

import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { parseGlobalPrefix, UsageError } from '@dsh-waypoint/installer'

/** Context a field resolver needs beyond the field's own value. */
interface ResolveContext {
  readonly env: NodeJS.ProcessEnv
}

/** Supported field kinds; each builder fills the metadata its kind owns. */
type FieldKind = 'string' | 'boolean' | 'number' | 'enum' | 'strings'

/** One field: its schema, its default, and how `resolveConfig` validates and normalizes it. */
interface Field<TInput, TOutput> {
  readonly kind: FieldKind
  readonly schema: z<TInput>
  readonly defaultValue: TInput
  /** Inclusive range for `number` fields; read by tests and kept out of hand-written copies. */
  readonly min?: number
  readonly max?: number
  /** Allowed values for `enum` fields. */
  readonly values?: readonly string[]
  readonly resolve: (key: string, value: TInput, context: ResolveContext) => TOutput
}

/** String option: trim the input and/or fall back to the default when empty. */
interface StringOptions {
  readonly trim?: boolean
  readonly fallbackOnEmpty?: boolean
}

function stringField(defaultValue: string, options: StringOptions = {}): Field<string, string> {
  return {
    kind: 'string',
    schema: z.string().default(defaultValue),
    defaultValue,
    resolve: (key, value) => {
      if (typeof value !== 'string') throw invalidType(key, value, 'a string')
      let result = options.trim === true ? value.trim() : value
      if (options.fallbackOnEmpty === true && result === '') result = defaultValue
      return result
    },
  }
}

/** A string field whose normalized value has a different output type. */
function stringOutputField<TOutput>(
  defaultValue: string,
  normalize: (value: string, context: ResolveContext) => TOutput,
): Field<string, TOutput> {
  return {
    kind: 'string',
    schema: z.string().default(defaultValue),
    defaultValue,
    resolve: (key, value, context) => {
      if (typeof value !== 'string') throw invalidType(key, value, 'a string')
      return normalize(value, context)
    },
  }
}

function booleanField(defaultValue: boolean): Field<boolean, boolean> {
  return {
    kind: 'boolean',
    schema: z.boolean().default(defaultValue),
    defaultValue,
    resolve: (key, value) => {
      if (typeof value !== 'boolean') throw invalidType(key, value, 'a boolean')
      return value
    },
  }
}

function numberField(defaultValue: number, min: number, max: number): Field<number, number> {
  return {
    kind: 'number',
    schema: z.number().min(min).max(max).default(defaultValue),
    defaultValue,
    min,
    max,
    resolve: (key, value) => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        throw new Error(`invalid ${key}: ${String(value)} (expected a number between ${min} and ${max})`)
      }
      return value
    },
  }
}

function enumField<const V extends readonly [string, ...string[]]>(
  values: V,
  defaultValue: V[number],
): Field<V[number], V[number]> {
  return {
    kind: 'enum',
    schema: z.union(values).default(defaultValue),
    defaultValue,
    values,
    resolve: (key, value) => {
      if (!values.includes(value)) throw new Error(`invalid ${key}: ${JSON.stringify(value)}`)
      return value
    },
  }
}

function stringsField(defaultValue: readonly string[]): Field<string[], readonly string[]> {
  const fallback = [...defaultValue]
  return {
    kind: 'strings',
    schema: z.array(z.string()).default([...fallback]),
    defaultValue: fallback,
    resolve: (key, value) => {
      if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
        throw invalidType(key, value, 'an array of strings')
      }
      return [...value]
    },
  }
}

function invalidType(key: string, value: unknown, expected: string): Error {
  return new Error(`invalid ${key}: ${String(value)} (expected ${expected})`)
}

/**
 * Every local plugin configuration key, declared once.
 *
 * Order is the schema, documentation, and example-patch order.
 */
export const CONFIG_FIELDS = {
  /** Empty means `$DSH_HOME/waypoint`. */
  stateDir: stringOutputField('', (value, context) =>
    resolveLocalPath(value, resolveDshHome(context.env))),
  /** SSH executable. */
  sshBinary: stringField('ssh', { trim: true, fallbackOnEmpty: true }),
  /** SSH client config to scan; empty means `~/.ssh/config`. */
  sshConfigPath: stringOutputField<string | null>('', (value, context) => {
    const trimmed = value.trim()
    return trimmed === '' ? null : resolveHomePath(trimmed, context.env)
  }),
  /** Remote discovery document path; empty derives from `remoteDshHome`. */
  remoteStateFile: stringField('', { trim: true }),
  probeTimeoutMs: numberField(10_000, 1_000, 120_000),
  connectTimeoutMs: numberField(15_000, 1_000, 120_000),
  healthIntervalMs: numberField(15_000, 2_000, 600_000),
  reconnect: booleanField(true),
  maxReconnectDelayMs: numberField(30_000, 1_000, 600_000),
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
  reconnectWindowMs: numberField(120_000, 0, 3_600_000),
  /** `yes`, `no`, or `accept-new`. */
  strictHostKeyChecking: enumField(['yes', 'no', 'accept-new'], 'accept-new'),
  /** Provision DSH + dsh-waypoint-agent when discovery finds no agent. */
  autoProvision: booleanField(true),
  remoteDshHome: stringField('~/.dsh'),
  /** npm global prefix that owns the remote `dsh`; empty asks `npm prefix -g`. */
  remoteGlobalPrefix: stringOutputField('', (value) => {
    // The value reaches the remote shell, so it is validated by the same rule
    // the installer CLI uses; two validators would drift into disagreeing about
    // what an acceptable prefix is.
    try {
      return parseGlobalPrefix(value)
    } catch (error) {
      if (error instanceof UsageError) throw new Error(`remoteGlobalPrefix ${error.message}`)
      throw error
    }
  }),
  remotePnpmVersion: stringField('11.21.0'),
  /** Optional HTTP(S) proxy for remote provisioning; empty means auto-detect. */
  remoteInstallProxy: stringField(''),
  /** Comma-separated proxy bypass list. */
  remoteInstallNoProxy: stringField('127.0.0.1,localhost'),
  /** `systemd`, `nohup`, or `none`. */
  remoteStart: enumField(['systemd', 'nohup', 'none'], 'systemd'),
  provisionTimeoutMs: numberField(600_000, 60_000, 1_800_000),
  credentialProxyUpstream: stringField('https://api.deepseek.com/anthropic'),
  /** Remote loopback port that receives the reverse-forwarded proxy. */
  credentialProxyRemotePort: numberField(47_821, 1, 65_535),
  /** Credential reference resolved in the local DSH process. */
  modelCredentialRef: stringField('DEEPSEEK_API_KEY'),
  /**
   * Publish this machine's model providers on a proxied remote host.
   *
   * In local key proxy mode every model request already returns here, so the
   * remote should offer the models that can answer it rather than only the
   * DeepSeek route its environment names. Set false to leave the remote's own
   * provider catalog in place.
   */
  mirrorLocalProviders: booleanField(true),
  /**
   * Provider ids to publish; empty mirrors every usable local provider.
   *
   * Applies only where {@link mirrorLocalProviders} does. A provider with no
   * resolvable credential reference cannot be mirrored at all and is skipped
   * with a diagnostic rather than failing the connection.
   */
  mirrorProviderIds: stringsField([]),
  /**
   * Whether to mirror a host's workspaces and Sessions into this sidebar at all.
   *
   * Named for Sessions but it is the whole projection's master switch: `start()`
   * returns before scheduling the reconcile timer, and `syncHostNow()` refuses with
   * `error.mirrorDisabled`, so turning it off also stops workspace rows. It has no
   * "workspaces but not Sessions" granularity — that would be two keys.
   */
  mirrorRemote: booleanField(true),
  /** Publish remote loopback ports on local loopback for the sidebar browser. */
  portForwarding: booleanField(true),
  /** Poll interval for mirrored remote event logs. */
  mirrorPollMs: numberField(1_500, 500, 30_000),
  /** Maximum remote events replayed when a mirror is created. */
  mirrorMaxEvents: numberField(2_000, 100, 10_000),
  /**
   * Answer a mirrored Session's `/` menu and command execution from its host.
   *
   * On by default: without it a mirror's menu offers only the commands the local
   * host-plane composition happens to carry, which for the Web surface is
   * nothing preset-specific. Turn it off to compare against stock behaviour, or
   * when a host must not receive command traffic at all.
   */
  mirrorRemoteCatalog: booleanField(true),
  /** Request timeout for one forwarded command, which may legitimately run for minutes. */
  mirrorCommandTimeoutMs: numberField(120_000, 1_000, 1_800_000),
}

/** TypeScript sees each field's input type; consumers still see every key optional. */
type InputOf<F> = F extends Field<infer I, any> ? I : never

/** Raw plugin config. */
export type Config = {
  readonly [K in keyof typeof CONFIG_FIELDS]?: InputOf<(typeof CONFIG_FIELDS)[K]>
}

/** How the remote DSH web host is supervised after provisioning. */
export type RemoteStartMode = 'systemd' | 'nohup' | 'none'

/** Resolved config. */
export type ResolvedConfig = {
  readonly [K in keyof typeof CONFIG_FIELDS]: ReturnType<(typeof CONFIG_FIELDS)[K]['resolve']>
}

/** Build the Loader schema from the field table. */
function buildSchema(fields: Record<string, { readonly schema: z<any> }>): z<Config> {
  const dict: Record<string, z<any>> = {}
  for (const [key, field] of Object.entries(fields)) dict[key] = field.schema
  return z.object(dict)
}

/** Loader-validated schema. */
export const Config: z<Config> = buildSchema(CONFIG_FIELDS)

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

/** Materialize every field from the table: default the absent, validate, then normalize. */
function materialize(
  fields: Record<string, Field<any, any>>,
  raw: Record<string, unknown>,
  context: ResolveContext,
): ResolvedConfig {
  const resolved: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(fields)) {
    const input = raw[key] ?? field.defaultValue
    resolved[key] = field.resolve(key, input, context)
  }
  // TypeScript cannot prove the loop covered every key; the table keys and the
  // returned object's keys are the same `Object.entries` source.
  return resolved as ResolvedConfig
}

/** Materialize defaults. */
export function resolveConfig(config: Config = {}, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  if (Object.hasOwn(config, 'mirrorSessions')) {
    throw new Error('mirrorSessions was removed; use mirrorRemote instead')
  }
  if (Object.hasOwn(config, 'remoteDshVersion')) {
    throw new Error('remoteDshVersion was removed; the remote DSH version follows the local runtime')
  }
  if (Object.hasOwn(config, 'credentialProxy')) {
    throw new Error('credentialProxy was removed; choose the model source per host in Settings')
  }
  if (Object.hasOwn(config, 'copyModelKey')) {
    throw new Error('copyModelKey was removed; remote direct uses the remote host\'s own credentials')
  }
  if (Object.hasOwn(config, 'remoteModelBaseUrl')) {
    throw new Error('remoteModelBaseUrl was removed; remote direct uses the remote host\'s own credentials')
  }
  const resolved = materialize(CONFIG_FIELDS, config as Record<string, unknown>, { env })
  return {
    ...resolved,
    // Relative rule, not a single-key default: an empty remoteStateFile names
    // the discovery document beside the resolved remote DSH home.
    remoteStateFile: resolved.remoteStateFile === ''
      ? joinRemotePath(resolved.remoteDshHome, 'waypoint-agent/agent.json')
      : resolved.remoteStateFile,
  }
}
