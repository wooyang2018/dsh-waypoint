/**
 * Agent configuration and path resolution.
 *
 * The agent's only durable artifact is a private JSON state file containing
 * the bearer token, the live port, and liveness metadata. The local plugin
 * discovers it over SSH before opening the tunnel.
 *
 * Every key is declared once in {@link CONFIG_FIELDS}: its schema (type,
 * bounds, default), the same default for `resolveConfig` to materialize, and
 * its resolver. The Loader schema and `resolveConfig` both read that table, so
 * a new key cannot reach one entry point without the other.
 *
 * @module dsh-waypoint-agent/config
 */

import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'

/** Context a field resolver needs beyond the field's own value. */
interface ResolveContext {
  readonly env: NodeJS.ProcessEnv
}

/** Supported field kinds; each builder fills the metadata its kind owns. */
type FieldKind = 'string' | 'boolean' | 'number' | 'strings'

/** One field: its schema, its default, and how `resolveConfig` validates and normalizes it. */
interface Field<TInput, TOutput> {
  readonly kind: FieldKind
  readonly schema: z<TInput>
  readonly defaultValue: TInput
  /** Inclusive range for `number` fields; read by tests and kept out of hand-written copies. */
  readonly min?: number
  readonly max?: number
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

/** A string field whose normalized value has a narrower or wider output type. */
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

function invalidType(key: string, value: unknown, expected: string): Error {
  return new Error(`invalid ${key}: ${String(value)} (expected ${expected})`)
}

/**
 * Every agent configuration key, declared once.
 *
 * Order is the schema and documentation order.
 */
export const CONFIG_FIELDS = {
  /** State file path; empty means `$DSH_HOME/waypoint-agent/agent.json`. */
  stateFile: stringOutputField('', (value, context) =>
    resolveUserPath(value, resolveDshHome(context.env))),
  /** Fixed bearer token; empty means reuse or mint. */
  token: stringField('', { trim: true }),
  /** Reject requests whose peer is not loopback. */
  loopbackOnly: booleanField(true),
  /** Events returned by a snapshot when the caller does not ask for a size. */
  defaultSnapshotEvents: numberField(500, 1, 10_000),
  /** Hard cap on a snapshot request. */
  maxSnapshotEvents: numberField(2_000, 1, 10_000),
  /** SSE heartbeat interval. */
  heartbeatMs: numberField(15_000, 1_000, 300_000),
  /**
   * Git executable the read-only Git bridge runs, resolved in this host's
   * execution world. A bare name is looked up on the agent's PATH.
   */
  gitCommand: stringField('git', { trim: true, fallbackOnEmpty: true }),
  /**
   * How long a bridged `ask_user_question` waits for the local UI. `0` — the
   * default — waits indefinitely.
   *
   * Indefinite is deliberately the default because it is what DSH itself does:
   * the blocking `ask_user_question` tool is an `await` on the answerer waterfall
   * with no timer anywhere in `dsh-user-questions`, and `dsh-user-approval` has
   * none either. Adding a clock would make this bridge the only part of the
   * system that decides a human has taken too long, and the answer it produces
   * at that point is not an answer at all.
   *
   * A deployment that wants a guardrail can set one; when it expires the tool
   * fails with `ASK_UNANSWERED`, a code distinct from cancellation, so the model
   * can tell "nobody replied in time" from "the user withdrew the question".
   */
  questionTimeoutMs: numberField(0, 0, 86_400_000),
  /**
   * How long a remote terminal may sit without client input before it closes.
   * `0` disables the timeout. Only input resets the clock: an output-only stream
   * (a `tail -f`, a verbose build) must not keep a dormant shell alive forever,
   * and pressing Enter is the one thing a person can do to keep it.
   */
  terminalIdleTimeoutMs: numberField(1_800_000, 0, 86_400_000),
  /**
   * How long a bridged approval waits before answering `unavailable`. `0` — the
   * default — waits indefinitely, matching `dsh-user-approval`.
   *
   * It is configurable rather than a constant, and the value must not borrow the
   * `unavailable` outcome: that means "no answerer was reachable" in DSH, which is
   * a different fact from "nobody replied yet", and one DSH never expresses.
   */
  approvalTimeoutMs: numberField(0, 0, 86_400_000),
}

/** TypeScript sees each field's input type; consumers still see every key optional. */
type InputOf<F> = F extends Field<infer I, any> ? I : never

/** Raw agent config as the Loader or a direct caller supplies it. */
export type Config = {
  readonly [K in keyof typeof CONFIG_FIELDS]?: InputOf<(typeof CONFIG_FIELDS)[K]>
}

/** Config with every default materialized. */
export type ResolvedConfig = {
  readonly [K in keyof typeof CONFIG_FIELDS]: ReturnType<(typeof CONFIG_FIELDS)[K]['resolve']>
}

/** Build the Loader schema from the field table. */
function buildSchema(fields: Record<string, { readonly schema: z<any> }>): z<Config> {
  const dict: Record<string, z<any>> = {}
  for (const [key, field] of Object.entries(fields)) dict[key] = field.schema
  return z.object(dict)
}

/** Schema validated by the Cordis Loader. */
export const Config: z<Config> = buildSchema(CONFIG_FIELDS)

/** DSH home: explicit `$DSH_HOME`, otherwise `~/.dsh`. */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME
  if (configured !== undefined && configured.trim() !== '') return resolve(configured)
  return join(homedir(), '.dsh')
}

/**
 * Expand a leading `~` and resolve relative paths against the DSH home.
 *
 * Anchored at `DSH_HOME`, not the user's home: every caller names a DSH path
 * (the agent state file, a profile-relative location). A path a person typed goes
 * through `files.ts`'s `expand` instead, which uses the real home.
 */
export function resolveUserPath(path: string, home = resolveDshHome()): string {
  const trimmed = path.trim()
  if (trimmed === '') return join(home, 'waypoint-agent', 'agent.json')
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2))
  return isAbsolute(trimmed) ? trimmed : resolve(home, trimmed)
}

/** Directory that owns the state file. */
export function stateDirectory(stateFile: string): string {
  return dirname(stateFile)
}

/** Materialize every field from the table: default the absent, validate, then normalize. */
function materialize(
  fields: Record<string, Field<any, any>>,
  raw: Record<string, unknown>,
  context: ResolveContext,
): { readonly [K in keyof typeof CONFIG_FIELDS]: ReturnType<(typeof CONFIG_FIELDS)[K]['resolve']> } {
  const resolved: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(fields)) {
    const input = raw[key] ?? field.defaultValue
    resolved[key] = field.resolve(key, input, context)
  }
  // TypeScript cannot prove the loop covered every key; the table keys and the
  // returned object's keys are the same `Object.entries` source.
  return resolved as { readonly [K in keyof typeof CONFIG_FIELDS]: ReturnType<(typeof CONFIG_FIELDS)[K]['resolve']> }
}

/** Materialize defaults and resolve the state file. */
export function resolveConfig(config: Config = {}, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  const resolved = materialize(CONFIG_FIELDS, config as Record<string, unknown>, { env })
  return {
    ...resolved,
    // Relative rule, not a single-key bound: a default page size can never exceed
    // the hard cap, even when both values pass their own ranges.
    defaultSnapshotEvents: Math.min(resolved.defaultSnapshotEvents, resolved.maxSnapshotEvents),
  }
}
