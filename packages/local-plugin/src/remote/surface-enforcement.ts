/**
 * Fail-closed guard for mirrored-Session Remote surfaces with no active adapter.
 *
 * Typert descriptors are the authority for where an endpoint lands: `service`
 * is the real Cordis key, `implementation` is the method the Gateway invokes,
 * and the parameter metadata describes how the target Session is addressed.
 * This module reads those descriptors, wraps only operations whose policy
 * requires fallback protection, and delegates every proven-local call to the
 * original implementation with its original receiver.
 *
 * Adapters remain the owners of classified routing. Their `replaceMethods`
 * claims let the guard stay beneath a live adapter and become effective again
 * only when that adapter is absent, removed, or never installed. Descriptor
 * and service lifecycle changes rescan into one guard slot rather than layering
 * guards on top of each other.
 *
 * @module dsh-waypoint/remote/surface-enforcement
 */

import type { Context } from '@deepseek-ai/cordis'
import { LocalError } from '../errors.ts'
import { methodClaimed, methodTarget, replaceMethods, subscribeMethodClaims } from './install.ts'
import {
  ENDED_STREAM_ENDPOINTS,
  MIRRORED_REFUSALS,
  adaptedNamespaces,
  mirrorRefusal,
  policyFor,
  type MirroredPolicy,
  type RefusedEndpoint,
} from './namespace-policy.ts'

/** The minimal mirror lookup this guard needs to tell a mirror from a local target. */
export interface SurfaceEnforcementMirrors {
  mirrorFor(localSessionId: string): unknown
}

/** One Typert invocation parameter, in the shape the generated descriptor exposes. */
export interface SurfaceParameter {
  readonly name?: string
  readonly wire?: string
  readonly source?: string
  readonly lookup?: string
  readonly codec?: {
    readonly jsonSchema?: unknown
  }
}

/** Structural form of the Typert fields this guard reads. */
export interface SurfaceDescriptor {
  readonly namespace: string
  readonly method: string
  readonly service?: string
  readonly implementation?: string
  readonly mode?: string
  readonly scope?: { readonly context?: string; readonly wire?: string }
  readonly invocation?: { readonly kind?: string; readonly context?: string; readonly wire?: string }
  readonly parameters?: readonly SurfaceParameter[]
}

const GUARD_MARKER: unique symbol = Symbol('dsh-waypoint/surface-enforcement-guard')
const GUARD_STATE: unique symbol = Symbol('dsh-waypoint/surface-enforcement-state')

interface GuardRule {
  readonly endpoint: string
  readonly namespace: string
  readonly method: string
  readonly policy: MirroredPolicy | undefined
  readonly descriptor: SurfaceDescriptor
}

interface GuardState {
  active: boolean
  rules: readonly GuardRule[]
  revoke: (() => void) | undefined
  readonly raw?: object
  readonly member?: string
  guarded?: GuardedFunction
}

type AnyFunction = (this: unknown, ...args: never[]) => unknown

type GuardedFunction = AnyFunction & {
  readonly [GUARD_MARKER]?: true
  readonly [GUARD_STATE]?: GuardState
}

interface GuardRecord {
  readonly raw: object
  readonly member: string
  readonly guarded: GuardedFunction
  readonly state: GuardState
  readonly restore: () => void
}

type GuardOutcome =
  | { readonly kind: 'pass' }
  | { readonly kind: 'empty-stream' }
  | { readonly kind: 'throw'; readonly error: LocalError }

interface ExtractedTargets {
  readonly ids: readonly string[]
  readonly addressable: boolean
}

interface MirrorLookup {
  readonly mirror: boolean
  readonly hostId?: string
  readonly unknown?: boolean
}

function isObjectLike(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeGet(ctx: Context, name: string): unknown {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

function safeReflectGet(target: object, key: string): unknown {
  try {
    return Reflect.get(target, key)
  } catch {
    return undefined
  }
}

function isSurfaceGuard(value: unknown): value is GuardedFunction {
  return typeof value === 'function' && Reflect.get(value as object, GUARD_MARKER) === true
}

function normalizeKey(value: string): string {
  return value.replace(/[^a-z0-9]/giu, '').toLowerCase()
}

function isIdentityKey(key: string): boolean {
  const normalized = normalizeKey(key)
  return normalized === 'session'
    || normalized === 'agent'
    || normalized.endsWith('sessionid')
    || normalized.endsWith('agentid')
}

function hintNamesTarget(hint: string | undefined): boolean {
  if (hint === undefined) return false
  const normalized = normalizeKey(hint)
  return normalized === 'agent'
    || normalized === 'session'
    || normalized.endsWith('agentid')
    || normalized.endsWith('sessionid')
}

function looksLikeAgentOrSession(value: Record<string, unknown>): boolean {
  if (typeof value.id !== 'string' || value.id === '') return false
  return value.header !== undefined
    || value.ctx !== undefined
    || typeof value.send === 'function'
    || typeof value.snapshotEvents === 'function'
    || (typeof value.inbox === 'object' && value.inbox !== null)
}

const SCHEMA_IDENTITY_CACHE = new WeakMap<object, boolean>()

function schemaMentionsIdentity(schema: unknown, depth = 0): boolean {
  if (!isRecord(schema) || depth > 6) return false
  const cached = SCHEMA_IDENTITY_CACHE.get(schema)
  if (cached !== undefined) return cached
  let found = false
  if (isRecord(schema.properties)) {
    for (const [key, value] of Object.entries(schema.properties)) {
      if (isIdentityKey(key) || schemaMentionsIdentity(value, depth + 1)) {
        found = true
        break
      }
    }
  }
  if (!found) {
    for (const branchKey of ['oneOf', 'anyOf', 'allOf']) {
      const branches = schema[branchKey]
      if (Array.isArray(branches) && branches.some(branch => schemaMentionsIdentity(branch, depth + 1))) {
        found = true
        break
      }
    }
  }
  if (!found && schema.items !== undefined) found = schemaMentionsIdentity(schema.items, depth + 1)
  if (!found && schema.additionalProperties !== undefined) {
    found = schemaMentionsIdentity(schema.additionalProperties, depth + 1)
  }
  SCHEMA_IDENTITY_CACHE.set(schema, found)
  return found
}

function parameterCarriesTarget(parameter: SurfaceParameter): boolean {
  const lookupTarget = (parameter.source === 'lookup' || parameter.lookup !== undefined)
    && hintNamesTarget(parameter.lookup ?? parameter.name ?? parameter.wire)
  return lookupTarget
    || hintNamesTarget(parameter.name)
    || hintNamesTarget(parameter.wire)
    || schemaMentionsIdentity(parameter.codec?.jsonSchema)
}

function isAddressableDescriptor(descriptor: SurfaceDescriptor): boolean {
  if (hintNamesTarget(descriptor.scope?.context) || hintNamesTarget(descriptor.scope?.wire)) return true
  if (hintNamesTarget(descriptor.invocation?.context) || hintNamesTarget(descriptor.invocation?.wire)) return true
  return Array.isArray(descriptor.parameters) && descriptor.parameters.some(parameterCarriesTarget)
}

const CONTAINER_KEYS = new Set([
  'address',
  'session',
  'agent',
  'childsession',
  'parentsession',
  'header',
  'sessionheader',
  'request',
  'child',
  'parent',
])

function collectIdsFromValue(
  value: unknown,
  hint: string | undefined,
  out: Set<string>,
  depth: number,
): void {
  if (depth > 4) return
  if (typeof value === 'string') {
    if (value !== '' && hintNamesTarget(hint)) out.add(value)
    return
  }
  if (!isRecord(value)) return
  if (hintNamesTarget(hint) || looksLikeAgentOrSession(value)) {
    if (typeof value.id === 'string' && value.id !== '') out.add(value.id)
    if (isRecord(value.header) && typeof value.header.id === 'string' && value.header.id !== '') {
      out.add(value.header.id)
    }
  }
  for (const [key, item] of Object.entries(value)) {
    if (isIdentityKey(key)) {
      if (typeof item === 'string' && item !== '') out.add(item)
      else if (isRecord(item)) collectIdsFromValue(item, key, out, depth + 1)
      continue
    }
    if (isRecord(item) && CONTAINER_KEYS.has(normalizeKey(key))) {
      collectIdsFromValue(item, key, out, depth + 1)
    }
  }
}

function contextTargetIds(receiver: unknown): string[] {
  const ids: string[] = []
  if (!isRecord(receiver)) return ids
  let context: unknown
  try {
    context = Reflect.get(receiver, 'ctx')
  } catch {
    return ids
  }
  if (!isRecord(context)) return ids
  for (const key of ['agent', 'session', 'agentId', 'sessionId']) {
    let value: unknown
    try {
      value = Reflect.get(context, key)
    } catch {
      continue
    }
    if (typeof value === 'string' && value !== '') ids.push(value)
    else if (isRecord(value) && typeof value.id === 'string' && value.id !== '') ids.push(value.id)
  }
  return ids
}

function extractTargets(
  descriptor: SurfaceDescriptor,
  args: readonly unknown[],
  receiver: unknown,
): ExtractedTargets {
  const ids = new Set<string>()
  let addressable = isAddressableDescriptor(descriptor)
  const parameters = Array.isArray(descriptor.parameters) ? descriptor.parameters : []

  parameters.forEach((parameter, index) => {
    const value = args[index]
    if (value === undefined || value === null) return
    const hint = parameter.lookup ?? parameter.name ?? parameter.wire
    const carriesTarget = parameterCarriesTarget(parameter)
    if (carriesTarget) addressable = true
    if (typeof value === 'string') {
      if (carriesTarget && value !== '') ids.add(value)
      return
    }
    if (!isRecord(value)) return
    if (carriesTarget) {
      collectIdsFromValue(value, (parameter.source === 'lookup' || parameter.lookup !== undefined) ? hint : hint, ids, 0)
      return
    }
    // A descriptor may omit its parameter schema, or a generic request wrapper
    // may carry a known target field without the schema spelling it out. Scan
    // only identity-named fields inside request containers, never arbitrary
    // payload text, arrays, or attachment bytes.
    const before = ids.size
    collectIdsFromValue(value, hint, ids, 0)
    if (ids.size > before) addressable = true
  })

  if (ids.size === 0 && parameters.length === 0) {
    const hint = descriptor.scope?.wire
      ?? descriptor.scope?.context
      ?? descriptor.invocation?.wire
      ?? descriptor.invocation?.context
    for (const value of args) {
      if (hintNamesTarget(hint) && typeof value === 'string' && value !== '') {
        ids.add(value)
        break
      }
      if (isRecord(value)) collectIdsFromValue(value, hint, ids, 0)
      if (ids.size > 0) break
    }
    if (ids.size > 0) addressable = true
  }

  if (ids.size === 0 && addressable) {
    for (const id of contextTargetIds(receiver)) ids.add(id)
  }
  return { ids: [...ids], addressable }
}

function mirrorLookup(
  ctx: Context,
  mirrors: SurfaceEnforcementMirrors,
  id: string,
): MirrorLookup {
  const direct = (() => {
    try {
      return mirrors.mirrorFor(id)
    } catch {
      return undefined
    }
  })()
  if (direct !== undefined) {
    const hostId = isRecord(direct) && typeof direct.hostId === 'string' ? direct.hostId : undefined
    return hostId === undefined ? { mirror: true } : { mirror: true, hostId }
  }
  let parent: string | undefined
  try {
    const sessions = safeGet(ctx, 'sessions') as { get?: (sessionId: string) => unknown } | undefined
    if (sessions !== undefined && typeof sessions.get === 'function') {
      const session = sessions.get(id)
      if (isRecord(session) && isRecord(session.header) && session.header.parentSession !== undefined) {
        const rawParent = session.header.parentSession
        if (typeof rawParent === 'string' || typeof rawParent === 'number') parent = String(rawParent)
      }
    }
  } catch {
    parent = undefined
  }
  if (parent !== undefined) {
    try {
      const record = mirrors.mirrorFor(parent)
      if (record !== undefined) {
        const hostId = isRecord(record) && typeof record.hostId === 'string' ? record.hostId : undefined
        return hostId === undefined ? { mirror: true } : { mirror: true, hostId }
      }
    } catch {
      return { mirror: false, unknown: true }
    }
  }
  return { mirror: false }
}

type TargetVerdict =
  | { readonly kind: 'mirror'; readonly id: string; readonly hostId?: string; readonly rule: GuardRule }
  | { readonly kind: 'local' }
  | { readonly kind: 'unknown'; readonly rule: GuardRule }

function classifyCall(
  state: GuardState,
  args: readonly unknown[],
  receiver: unknown,
  ctx: Context,
  mirrors: SurfaceEnforcementMirrors,
): TargetVerdict {
  let unknownRule: GuardRule | undefined
  let sawLocal = false
  let sawAddressable = false
  for (const rule of state.rules) {
    const target = extractTargets(rule.descriptor, args, receiver)
    if (target.addressable) sawAddressable = true
    if (target.ids.length === 0) {
      continue
    }
    let sawUnknown = false
    for (const id of target.ids) {
      const result = mirrorLookup(ctx, mirrors, id)
      if (result.unknown === true) {
        sawUnknown = true
        continue
      }
      if (result.mirror) {
        return result.hostId === undefined
          ? { kind: 'mirror', id, rule }
          : { kind: 'mirror', id, hostId: result.hostId, rule }
      }
    }
    if (sawUnknown) unknownRule ??= rule
    else sawLocal = true
  }
  if (unknownRule !== undefined) return { kind: 'unknown', rule: unknownRule }
  if (sawLocal || sawAddressable) return { kind: 'local' }
  const fallback = state.rules[0]
  return fallback === undefined ? { kind: 'local' } : { kind: 'unknown', rule: fallback }
}

function unclassifiedError(rule: GuardRule, localSessionId?: string): LocalError {
  return new LocalError(
    'mirror/unsupported',
    `${rule.endpoint}: no mirrored-Session policy; this operation writes state owned by the host that runs the conversation`,
    {
      retryable: false,
      ui: { key: 'error.mirrorUnclassifiedOperation' },
      details: {
        operation: rule.endpoint,
        namespace: rule.namespace,
        method: rule.method,
        ...localSessionId === undefined ? {} : { localSessionId },
      },
    },
  )
}

function inactiveForwardError(rule: GuardRule, localSessionId?: string): LocalError {
  return new LocalError(
    'mirror/unsupported',
    `${rule.endpoint}: the mirrored-Session adapter for this forwarded operation is not active; nothing was executed locally`,
    {
      retryable: false,
      ui: { key: 'error.mirrorUnsupported' },
      details: {
        operation: rule.endpoint,
        namespace: rule.namespace,
        method: rule.method,
        ...localSessionId === undefined ? {} : { localSessionId },
      },
    },
  )
}

function refusedError(rule: GuardRule, localSessionId?: string): LocalError {
  if (Object.hasOwn(MIRRORED_REFUSALS, rule.endpoint)) {
    const details = {
      namespace: rule.namespace,
      method: rule.method,
      ...localSessionId === undefined ? {} : { localSessionId },
    }
    return mirrorRefusal(rule.endpoint as RefusedEndpoint, details)
  }
  return new LocalError(
    'mirror/unsupported',
    `${rule.endpoint}: this mirrored-Session operation is refused because it cannot be answered truthfully on this host`,
    {
      retryable: false,
      ui: { key: 'error.mirrorUnsupported' },
      details: {
        operation: rule.endpoint,
        namespace: rule.namespace,
        method: rule.method,
        ...localSessionId === undefined ? {} : { localSessionId },
      },
    },
  )
}

function failureOutcome(
  rule: GuardRule,
  target: { readonly kind: 'mirror'; readonly id: string } | { readonly kind: 'unknown' },
): GuardOutcome {
  if (rule.policy === 'delegate' || rule.policy === 'local-view') return { kind: 'pass' }
  if (rule.policy === 'refuse' && (ENDED_STREAM_ENDPOINTS as readonly string[]).includes(rule.endpoint)) {
    return { kind: 'empty-stream' }
  }
  const id = target.kind === 'mirror' ? target.id : undefined
  if (rule.policy === 'refuse') return { kind: 'throw', error: refusedError(rule, id) }
  if (rule.policy === 'forward') {
    if (Object.hasOwn(MIRRORED_REFUSALS, rule.endpoint)) {
      return { kind: 'throw', error: refusedError(rule, id) }
    }
    return { kind: 'throw', error: inactiveForwardError(rule, id) }
  }
  return { kind: 'throw', error: unclassifiedError(rule, id) }
}

function decideInvocation(
  state: GuardState,
  args: readonly unknown[],
  receiver: unknown,
  ctx: Context,
  mirrors: SurfaceEnforcementMirrors,
): GuardOutcome {
  if (!state.active || state.rules.length === 0) return { kind: 'pass' }
  // While an adapter owns the service slot, this wrapper is only the adapter's
  // captured stock-or-guard delegate. The adapter decides draft/local/remote
  // branches itself; re-deciding here would reject the draft path it delegated.
  if (state.raw !== undefined && state.member !== undefined && state.guarded !== undefined) {
    if (methodClaimed(state.raw, state.member)) return { kind: 'pass' }
    if (safeReflectGet(state.raw, state.member) !== state.guarded) return { kind: 'pass' }
  }
  const target = classifyCall(state, args, receiver, ctx, mirrors)
  if (target.kind === 'local') return { kind: 'pass' }
  if (target.kind === 'mirror') return failureOutcome(target.rule, target)
  return failureOutcome(target.rule, target)
}

function endedIterable(): AsyncIterable<never> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ value: undefined, done: true as const }),
    }),
  }
}

function functionKind(value: AnyFunction): 'sync' | 'async' | 'generator' | 'async-generator' {
  const constructorName = Object.getPrototypeOf(value)?.constructor?.name
  if (constructorName === 'AsyncFunction') return 'async'
  if (constructorName === 'AsyncGeneratorFunction') return 'async-generator'
  if (constructorName === 'GeneratorFunction') return 'generator'
  return 'sync'
}

function guardMethod(
  original: AnyFunction,
  state: GuardState,
  ctx: Context,
  mirrors: SurfaceEnforcementMirrors,
): GuardedFunction {
  const decide = (receiver: unknown, args: readonly unknown[]): GuardOutcome =>
    decideInvocation(state, args, receiver, ctx, mirrors)
  let guarded: GuardedFunction
  switch (functionKind(original)) {
    case 'async':
      guarded = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
        const outcome = decide(this, args)
        if (outcome.kind === 'pass') return await Reflect.apply(original, this, args) as unknown
        if (outcome.kind === 'empty-stream') return endedIterable()
        throw outcome.error
      } as unknown as GuardedFunction
      break
    case 'async-generator':
      guarded = async function* (this: unknown, ...args: unknown[]): AsyncGenerator<unknown, void, unknown> {
        const outcome = decide(this, args)
        if (outcome.kind === 'pass') {
          yield* Reflect.apply(original, this, args) as AsyncIterable<unknown>
          return
        }
        if (outcome.kind === 'empty-stream') return
        throw outcome.error
      } as unknown as GuardedFunction
      break
    case 'generator':
      guarded = function* (this: unknown, ...args: unknown[]): Generator<unknown, void, unknown> {
        const outcome = decide(this, args)
        if (outcome.kind === 'pass') {
          yield* Reflect.apply(original, this, args) as Iterable<unknown>
          return
        }
        if (outcome.kind === 'empty-stream') return
        throw outcome.error
      } as unknown as GuardedFunction
      break
    default:
      guarded = function (this: unknown, ...args: unknown[]): unknown {
        const outcome = decide(this, args)
        if (outcome.kind === 'pass') return Reflect.apply(original, this, args)
        if (outcome.kind === 'empty-stream') return endedIterable()
        throw outcome.error
      } as GuardedFunction
      break
  }
  Object.defineProperties(guarded, {
    length: { value: original.length, configurable: true },
    name: { value: original.name, configurable: true },
    [GUARD_MARKER]: { value: true },
    [GUARD_STATE]: { value: state },
  })
  return guarded
}

function normalizeDescriptor(value: unknown): SurfaceDescriptor | undefined {
  if (!isRecord(value)) return undefined
  const namespace = value.namespace
  const method = value.method
  if (typeof namespace !== 'string' || namespace === '' || typeof method !== 'string' || method === '') {
    return undefined
  }
  return value as unknown as SurfaceDescriptor
}

function callDisposer(dispose: unknown): void {
  if (typeof dispose !== 'function') return
  try {
    const result: unknown = (dispose as () => unknown).call(undefined)
    if (result !== undefined && result !== null && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {})
    }
  } catch {
    // Teardown is best-effort; an already-disposed Cordis effect throws on repeat.
  }
}

/**
 * Install the fail-closed mirrored-Session surface guard.
 *
 * @param ctx - Host Context carrying the Typert registry and Remote services.
 * @param mirrors - mirror-ownership lookup used for target classification.
 * @returns a restorer that removes the guard and its subscriptions.
 */
export function installSurfaceEnforcement(
  ctx: Context,
  mirrors: SurfaceEnforcementMirrors,
): () => void {
  const records = new Map<object, Map<string, GuardRecord>>()
  const adapted = new Set(adaptedNamespaces())
  let typertSubscription: { readonly raw: object; readonly dispose: () => void } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  const disposeTypertSubscription = (): void => {
    const current = typertSubscription
    typertSubscription = undefined
    if (current !== undefined) callDisposer(current.dispose)
  }

  const ensureTypertSubscription = (): void => {
    const typert = safeGet(ctx, 'typert')
    if (!isObjectLike(typert)) {
      disposeTypertSubscription()
      return
    }
    const raw = methodTarget(typert)
    if (typertSubscription?.raw === raw) return
    disposeTypertSubscription()
    let local: unknown
    try {
      local = Reflect.get(typert, 'local')
    } catch {
      return
    }
    if (!isRecord(local)) return
    const subscribe = Reflect.get(local, 'subscribe')
    if (typeof subscribe !== 'function') return
    try {
      const returned: unknown = Reflect.apply(subscribe, local, [() => { schedule() }])
      let dispose: (() => void) | undefined
      if (typeof returned === 'function') {
        dispose = () => callDisposer(returned)
      } else if (isObjectLike(returned) && typeof Reflect.get(returned, 'dispose') === 'function') {
        const returnedObject = returned as { dispose: () => unknown }
        dispose = () => callDisposer(returnedObject.dispose.bind(returnedObject))
      }
      typertSubscription = { raw, dispose: dispose ?? (() => {}) }
    } catch {
      // A broken registry observer must not fail plugin boot; direct scans still work.
    }
  }

  const readDescriptors = (): readonly unknown[] => {
    const typert = safeGet(ctx, 'typert')
    if (!isObjectLike(typert)) return []
    let local: unknown
    try {
      local = Reflect.get(typert, 'local')
    } catch {
      return []
    }
    if (!isRecord(local)) return []
    const list = Reflect.get(local, 'list')
    if (typeof list !== 'function') return []
    try {
      const descriptors: unknown = Reflect.apply(list, local, [])
      return Array.isArray(descriptors) ? descriptors : []
    } catch {
      return []
    }
  }

  const installGuard = (raw: object, member: string, original: AnyFunction, rules: GuardRule[]): void => {
    const state: GuardState = { active: true, rules, revoke: undefined, raw, member }
    const guarded = guardMethod(original, state, ctx, mirrors)
    state.guarded = guarded
    const restore = replaceMethods(raw, { [member]: guarded }, undefined, { claims: false })
    state.revoke = restore
    const record: GuardRecord = { raw, member, guarded, state, restore }
    const existing = records.get(raw)
    if (existing === undefined) records.set(raw, new Map([[member, record]]))
    else existing.set(member, record)
  }

  const scan = (): void => {
    if (stopped) return
    ensureTypertSubscription()
    const desired = new Map<object, Map<string, GuardRule[]>>()
    for (const rawDescriptor of readDescriptors()) {
      const descriptor = normalizeDescriptor(rawDescriptor)
      if (descriptor === undefined) continue
      const namespace = descriptor.namespace
      const method = descriptor.method
      const policy = policyFor(namespace, method)
      if (policy === 'delegate' || policy === 'local-view') continue
      if (policy === undefined && !adapted.has(namespace) && !isAddressableDescriptor(descriptor)) continue
      const serviceKey = descriptor.service
      if (typeof serviceKey !== 'string' || serviceKey === '') continue
      const service = safeGet(ctx, serviceKey)
      if (!isObjectLike(service)) continue
      const raw = methodTarget(service)
      const member = descriptor.implementation ?? method
      if (typeof safeReflectGet(raw, member) !== 'function') continue
      const endpoint = `${namespace}/${method}`
      const rule: GuardRule = { endpoint, namespace, method, policy, descriptor }
      const byMember = desired.get(raw)
      const rules = byMember?.get(member)
      if (rules === undefined) {
        if (byMember === undefined) desired.set(raw, new Map([[member, [rule]]]))
        else byMember.set(member, [rule])
      } else if (!rules.some(item => item.endpoint === endpoint)) {
        rules.push(rule)
      }
    }

    for (const [raw, members] of [...records]) {
      for (const [member, record] of [...members]) {
        const rules = desired.get(raw)?.get(member)
        const current = safeReflectGet(raw, member)
        if (rules === undefined) {
          record.state.active = false
          record.state.rules = []
          if (current === record.guarded) {
            try { record.restore() } catch { /* a later owner already replaced the slot */ }
            if (safeReflectGet(raw, member) !== record.guarded) members.delete(member)
          } else if (!methodClaimed(raw, member)) {
            members.delete(member)
          }
          continue
        }
        record.state.rules = rules
        record.state.active = true
        if (current === record.guarded) continue
        if (methodClaimed(raw, member)) continue
        // The slot was replaced directly without an adapter claim. Forget this
        // guard and let the install pass wrap the new implementation once.
        record.state.active = false
        members.delete(member)
      }
      if (members.size === 0) records.delete(raw)
    }

    for (const [raw, members] of desired) {
      for (const [member, rules] of members) {
        if (records.get(raw)?.has(member)) continue
        if (methodClaimed(raw, member)) continue
        let current = safeReflectGet(raw, member)
        if (typeof current !== 'function') continue
        if (isSurfaceGuard(current)) {
          const oldState = current[GUARD_STATE]
          if (oldState !== undefined && !oldState.active && typeof oldState.revoke === 'function') {
            try { oldState.revoke() } catch { /* already restored */ }
            current = safeReflectGet(raw, member)
            if (typeof current !== 'function' || isSurfaceGuard(current)) continue
          } else {
            // Another live instance already protects this exact slot. Never stack.
            continue
          }
        }
        installGuard(raw, member, current as AnyFunction, rules)
      }
    }
  }

  const schedule = (): void => {
    if (stopped || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      scan()
    }, 0)
  }

  const unsubscribeClaims = subscribeMethodClaims(() => { schedule() })
  let disposeServiceListener: (() => void) | undefined
  if (typeof (ctx as unknown as { on?: unknown }).on === 'function') {
    try {
      const listener: unknown = ctx.on('internal/service', () => { schedule() })
      if (typeof listener === 'function') disposeServiceListener = () => callDisposer(listener)
      else if (isObjectLike(listener) && typeof Reflect.get(listener, 'dispose') === 'function') {
        const off = listener as { dispose: () => unknown }
        disposeServiceListener = () => callDisposer(off.dispose.bind(off))
      }
    } catch {
      // Test doubles may expose only get(); direct scans still work.
    }
  }

  scan()

  return () => {
    if (stopped) return
    stopped = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    unsubscribeClaims()
    disposeTypertSubscription()
    try { disposeServiceListener?.() } catch { /* already removed */ }
    disposeServiceListener = undefined
    for (const members of records.values()) {
      for (const record of members.values()) {
        record.state.active = false
        record.state.rules = []
        const current = safeReflectGet(record.raw, record.member)
        if (current === record.guarded) {
          try { record.restore() } catch { /* already restored */ }
        }
      }
    }
    records.clear()
  }
}
