/**
 * Install and restore instance methods on a service object.
 *
 * Every adapter in `remote/` works the same way: it reads a service through
 * `ctx.get`, replaces an own property, and must put the object back exactly as
 * it found it. Getting that restore wrong is quiet and expensive — a plain
 * `delete` removes the property outright when the implementation happened to be
 * an own property rather than a prototype method, leaving the service with a
 * hole instead of its original behaviour.
 *
 * The installer therefore captures each property descriptor BEFORE assigning,
 * and an uninstall restores that exact descriptor (or removes the property when
 * there was none). Callers pass the replacement implementations and let this
 * function assign them: assigning first and capturing afterwards would record
 * the new value as the "original" and restore the patch instead of the stock
 * method.
 *
 * @module dsh-waypoint/remote/install
 */

import { checkPatchContract, checkReplacementShape, checkStockShape } from './patch-contract.ts'
import type { MissingPatchMethod, PatchContractReport, StockMethodSignature } from './patch-contract.ts'

/** Result of checking one service surface before patching it. */
export interface SurfaceCheck {
  /** Whether every expected method is present and still has its stock shape. */
  readonly active: boolean
  /** Expected methods the service did not expose or whose shape moved. */
  readonly missing: readonly MissingPatchMethod[]
}

/** One captured slot, before replacement. */
interface Slot {
  readonly name: string
  readonly descriptor: PropertyDescriptor | undefined
  readonly installed: unknown
  readonly claim: MethodClaim | undefined
}

/** One adapter's ownership marker over a service member. */
interface MethodClaim {
  readonly member: string
  readonly implementation: unknown
}

/**
 * Cordis hands out per-caller traceable proxies for its services. Reading a
 * wrapped method through that proxy creates a fresh callable on every read, so
 * comparing the read value with the assigned function would think a later patch
 * owns the slot and skip restoration. The raw service object behind the proxy is
 * the stable slot every adapter actually patches.
 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

function isObjectLike(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

/** Resolve the stable object a Cordis proxy or a plain test double writes to. */
export function methodTarget(target: object): object {
  const raw: unknown = Reflect.get(target, CORDIS_ORIGINAL)
  return isObjectLike(raw) ? raw : target
}

const claims = new WeakMap<object, Map<string, Set<MethodClaim>>>()
const claimListeners = new Set<(target: object, member: string) => void>()

function notifyClaim(target: object, member: string): void {
  for (const listener of [...claimListeners]) {
    try {
      listener(target, member)
    } catch {
      // A lifecycle observer must never turn an adapter install into a partial patch.
    }
  }
}

/**
 * Whether an adapter currently owns one service member.
 *
 * The fallback guard uses this to tell its own transparency wrapper apart from
 * an adapter's live replacement, including a replacement installed after the
 * guard.
 */
export function methodClaimed(target: object, member: string): boolean {
  const raw = methodTarget(target)
  return (claims.get(raw)?.get(member)?.size ?? 0) > 0
}

/** Observe adapter slot installs and removals so fallback protection can follow. */
export function subscribeMethodClaims(
  listener: (target: object, member: string) => void,
): () => void {
  claimListeners.add(listener)
  return () => { claimListeners.delete(listener) }
}

function addClaim(raw: object, claim: MethodClaim): void {
  let members = claims.get(raw)
  if (members === undefined) {
    members = new Map()
    claims.set(raw, members)
  }
  const slots = members.get(claim.member) ?? new Set<MethodClaim>()
  slots.add(claim)
  members.set(claim.member, slots)
}

function removeClaim(raw: object, claim: MethodClaim): void {
  const members = claims.get(raw)
  const slots = members?.get(claim.member)
  if (members === undefined || slots === undefined) return
  slots.delete(claim)
  if (slots.size === 0) members.delete(claim.member)
  if (members.size === 0) claims.delete(raw)
}

/**
 * Replace methods on a service instance and return a restorer.
 *
 * A replacement is skipped, with a warning, when the service does not expose a
 * callable of that name: patching a method the load never had would produce an
 * adapter that silently never runs.
 *
 * @param target - the live service instance.
 * @param replacements - method name to implementation; this function assigns them.
 * @param onMissing - called once per name the service does not expose.
 * @param options - `claims: false` installs plumbing that must remain transparent
 *   to adapter ownership instead of claiming the method as an adapter.
 * @param options.installMissing - install even when the target exposes no
 *   callable of that name yet (restore then deletes the property). Only a
 *   forwarder that can route without a stock implementation sets this.
 * @returns a restorer that is safe to call more than once.
 */
export function replaceMethods(
  target: object,
  replacements: Readonly<Record<string, unknown>>,
  onMissing?: (name: string) => void,
  options: { readonly claims?: boolean; readonly installMissing?: boolean } = {},
): () => void {
  const slots: Slot[] = []
  const raw = methodTarget(target)
  const bag = raw as Record<string, unknown>
  for (const [name, implementation] of Object.entries(replacements)) {
    if (typeof Reflect.get(raw, name) !== 'function' && options.installMissing !== true) {
      onMissing?.(name)
      continue
    }
    // The descriptor must be read before the assignment: afterwards it already
    // describes this patch and could never restore the stock method.
    const descriptor = Object.getOwnPropertyDescriptor(raw, name)
    bag[name] = implementation
    const claim = options.claims === false ? undefined : { member: name, implementation }
    if (claim !== undefined) {
      addClaim(raw, claim)
      notifyClaim(raw, name)
    }
    slots.push({ name, descriptor, installed: implementation, claim })
  }

  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const slot of slots) {
      // A later installer (or a later load of this plugin) may own the slot by
      // now; undoing its work would break it, so only undo our own assignment.
      if (Reflect.get(raw, slot.name) === slot.installed) {
        if (slot.descriptor === undefined) {
          Reflect.deleteProperty(raw, slot.name)
        } else {
          Object.defineProperty(raw, slot.name, slot.descriptor)
        }
      }
      if (slot.claim !== undefined) {
        removeClaim(raw, slot.claim)
        notifyClaim(raw, slot.name)
      }
    }
  }
}

/**
 * Check names and stock shapes together, over a replacement set.
 *
 * A name-only check misses a method that kept its name but changed arity or
 * async-ness; a shape-only check misses a renamed method. This runs both and
 * also compares each replacement's async keyword with the live stock method,
 * so an `async` replacement never lands over a synchronous stock method whose
 * callers rely on a synchronous throw.
 *
 * @param target - live service instance about to be patched.
 * @param replacements - method name to replacement implementation.
 * @param signatures - declared stock shapes for the methods being replaced.
 * @param names - names to require; defaults to the replacement keys.
 * @returns active=false and every missing or mismatched method when the patch must be skipped.
 */
export function checkReplacementSurface(
  target: object,
  replacements: Readonly<Record<string, unknown>>,
  signatures: Readonly<Record<string, StockMethodSignature>>,
  names: readonly string[] = Object.keys(replacements),
  options: { readonly optional?: readonly string[]; readonly allowAsyncOverSync?: readonly string[] } = {},
): SurfaceCheck {
  const optional = new Set(options.optional ?? [])
  const allowAsyncOverSync = new Set(options.allowAsyncOverSync ?? [])
  const required = names.filter(name => !optional.has(name))
  const replacementsToCheck = Object.fromEntries(
    Object.entries(replacements).filter(([name]) => (
      signatures[name] !== undefined
      && typeof Reflect.get(target, name) === 'function'
    )),
  )
  const presentDeclared = names.filter(name => (
    signatures[name] !== undefined
    && typeof Reflect.get(target, name) === 'function'
  ))
  const effectiveSignatures: Record<string, StockMethodSignature> = {}
  for (const name of presentDeclared) {
    const signature = signatures[name]
    if (signature !== undefined) effectiveSignatures[name] = signature
  }
  const report = checkPatchContract(target, required)
  const shapeProblems: MissingPatchMethod[] = checkStockShape(target, effectiveSignatures).map(item => ({
    method: item.method,
    reason: 'shape' as const,
  }))
  for (const item of checkReplacementShape(target, replacementsToCheck)) {
    if (!(item.stock === 'sync' && item.replacement === 'async' && allowAsyncOverSync.has(item.method))) {
      shapeProblems.push({ method: item.method, reason: 'shape' })
    }
  }
  const seen = new Set<string>()
  const problems = [...report.missing, ...shapeProblems].filter(item => {
    if (seen.has(item.method)) return false
    seen.add(item.method)
    return true
  })
  return { active: problems.length === 0, missing: problems }
}

/**
 * Check one service surface for reporting, without installing anything.
 *
 * @param target - live service instance.
 * @param signatures - declared stock shapes.
 * @param names - required names.
 * @returns active=false and every missing or mismatched method.
 */
export function checkStockContract(
  target: object,
  signatures: Readonly<Record<string, StockMethodSignature>>,
  names: readonly string[],
): SurfaceCheck {
  const report = checkPatchContract(target, names)
  const shapeProblems: MissingPatchMethod[] = checkStockShape(target, signatures).map(item => ({
    method: item.method,
    reason: 'shape' as const,
  }))
  const seen = new Set<string>()
  const problems = [...report.missing, ...shapeProblems].filter(item => {
    if (seen.has(item.method)) return false
    seen.add(item.method)
    return true
  })
  return { active: problems.length === 0, missing: problems }
}

/**
 * Turn a surface check into the public report shape used by adapters.
 *
 * @param check - result of a surface check.
 * @returns the report shape `checkPatchContract` returns.
 */
export function surfaceReport(check: SurfaceCheck): PatchContractReport {
  return { active: check.active, missing: check.missing }
}

/**
 * Check a complete service surface, then install the replacements.
 *
 * Shared by the adapters that replace a whole group of methods: when the stock
 * method gained a parameter or changed async-ness, leaving this machine's
 * implementation in place is the documented degradation, never a partial patch.
 *
 * @param target - live service instance, or undefined when this composition does not mount it.
 * @param replacements - method name to implementation.
 * @param signatures - declared stock shapes for the replaced methods.
 * @param names - required names; defaults to replacement keys.
 * @param options - optional names and explicitly allowed async-over-sync replacements.
 * @returns a restorer, or a no-op when the surface cannot be checked.
 */
export function installReplacements(
  target: object | undefined,
  replacements: Readonly<Record<string, unknown>>,
  signatures: Readonly<Record<string, StockMethodSignature>>,
  names: readonly string[] = Object.keys(replacements),
  options: { readonly optional?: readonly string[]; readonly allowAsyncOverSync?: readonly string[] } = {},
): () => void {
  if (target === undefined) return () => {}
  const check = checkReplacementSurface(target, replacements, signatures, names, options)
  if (!check.active) return () => {}
  return replaceMethods(target, replacements)
}
