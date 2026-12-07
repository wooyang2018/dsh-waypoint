/**
 * Field tables for the protocol's composite response types.
 *
 * The protocol describes each response shape in two places that must agree: an
 * `interface` in `types.ts`, and a hand-written guard in `validation.ts`. Nothing
 * connects them. Adding a field to the interface compiles, the guard keeps
 * accepting payloads without it, and the field reads as `undefined` at a call site
 * that types it as present — the failure is a form that silently loses a column,
 * discovered months later by someone reading the two files side by side.
 *
 * A table per type makes the mismatch impossible to write down twice: the guard is
 * *generated* from the table, so adding a field to the table adds it to the guard,
 * and a field added only to the interface leaves the table — and the guard — behind
 * in a way `schema-fields.test.ts` can see.
 *
 * ## Why a table rather than a schema library
 *
 * `@deepseek-ai/schemastery` is already a dependency of two packages and would do
 * this. It is not used here because `@dsh-waypoint/protocol` has **no runtime
 * dependencies at all** and is imported by all three other packages: pulling one in
 * would add it to every consumer's bundle for a job that is, when reduced to what
 * these shapes need, four kinds of check. The vocabulary below is deliberately small
 * and total — there is no "unknown kind" to fall through.
 *
 * ## Looseness is a decision, and it is recorded
 *
 * Several guards are intentionally looser than their interface, for a reason worth
 * keeping: a newer host may send a capability this client has never heard of, and a
 * strict guard would reject the whole answer instead of ignoring the unknown one.
 * {@link Field.anyString} and `capabilities` below carry that reasoning at the field
 * that needs it, so the next reader does not "tighten" it back into a defect.
 *
 * @module @dsh-waypoint/protocol/schema-fields
 */

/**
 * One field's check, as a kind rather than a predicate.
 *
 * A closed union: the generator has a branch for every member, so a new kind
 * without a branch is a type error rather than a silently accepted value.
 */
export type Field =
  /** A string. */
  | { readonly kind: 'string' }
  /** A string this client treats as opaque — a capability name, for instance. */
  | { readonly kind: 'anyString' }
  /** A finite number. */
  | { readonly kind: 'number' }
  /** A non-negative integer. */
  | { readonly kind: 'natural' }
  /** A boolean. */
  | { readonly kind: 'boolean' }
  /** A string parseable as an instant (`startedAt`, timestamps). */
  | { readonly kind: 'isoString' }
  /** An array of strings. */
  | { readonly kind: 'stringArray' }
  /** An array of strings, or absent. */
  | { readonly kind: 'optionalStringArray' }
  /**
   * An array of opaque strings whose vocabulary belongs to the host.
   *
   * Distinct from `stringArray` only in intent, and that intent is the whole point:
   * a capability name this client has never heard of must not reject the answer.
   */
  | { readonly kind: 'hostVocabArray' }
  /** A string or `null` (a value the host clears by sending null). */
  | { readonly kind: 'nullableString' }
  /** An array whose elements each satisfy `element`. */
  | { readonly kind: 'objectArray', readonly element: Shape }

/** Whether a field may be absent from the payload. */
export interface FieldSpec {
  readonly check: Field
  /** Absent is allowed. `false` (the default) requires the key to be present. */
  readonly optional?: boolean
}

/** Shorthand constructors, so a table reads as data rather than as nesting. */
export const string = (): FieldSpec => ({ check: { kind: 'string' } })
/** A string whose vocabulary belongs to the host. */
export const anyString = (): FieldSpec => ({ check: { kind: 'anyString' } })
/** A finite number. */
export const number = (): FieldSpec => ({ check: { kind: 'number' } })
/** A non-negative integer. */
export const natural = (): FieldSpec => ({ check: { kind: 'natural' } })
/** A boolean. */
export const boolean = (): FieldSpec => ({ check: { kind: 'boolean' } })
/** A string that `Date.parse` accepts. */
export const isoString = (): FieldSpec => ({ check: { kind: 'isoString' } })
/** An array of strings. */
export const stringArray = (): FieldSpec => ({ check: { kind: 'stringArray' } })
/** A string or `null`. */
export const nullableString = (): FieldSpec => ({ check: { kind: 'nullableString' } })

/**
 * Mark a spec optional.
 *
 * @param spec - the field's check.
 * @returns the same check, allowing absence.
 */
export function optional(spec: FieldSpec): FieldSpec {
  return { check: spec.check, optional: true }
}

/** A shape: field name to its spec. */
export type Shape = Readonly<Record<string, FieldSpec>>

/**
 * The protocol's composite response shapes, by interface name.
 *
 * Only shapes whose guard is a straight field-by-field check live here. A type whose
 * guard carries a cross-field rule (a union discriminated by `kind`, a count that
 * must equal an array's length) stays hand-written and says why in `validation.ts`,
 * because expressing that rule as a table would hide the rule in code that looks
 * like data.
 */
export const SHAPES = {
  /**
   * `session.host.info`.
   *
   * Every field but two is a plain string or number. The loose one is
   * `capabilities`: a newer host advertises names this client has never seen, and
   * rejecting the answer because of one would hide the capabilities it does
   * understand — the failure mode being a feature that silently turns off against a
   * host that supports it.
   */
  HostInfo: {
    hostId: string(),
    hostname: string(),
    platform: string(),
    arch: string(),
    dshVersion: string(),
    agentVersion: string(),
    home: string(),
    loginShell: optional(string()),
    startedAt: isoString(),
    protocolVersion: number(),
    capabilities: { check: { kind: 'hostVocabArray' } },
    workspaceCount: number(),
    modelBaseUrl: optional(nullableString()),
    modelKeyConfigured: optional(boolean()),
    modelKeyFingerprint: optional(nullableString()),
    modelRouteIds: optional(stringArray()),
  },
  /**
   * `workspace.list` entries.
   *
   * `archivedSessionCount` is optional on purpose: an agent that predates the field
   * must stay readable, and "not reported" has to remain distinguishable from a
   * reported zero — which is why it is `optional(natural())` and not `natural()`.
   */
  RemoteWorkspace: {
    workspaceId: string(),
    path: string(),
    title: string(),
    sessionIds: stringArray(),
    archivedSessionCount: optional(natural()),
    createdAt: isoString(),
    updatedAt: isoString(),
  },
} as const satisfies Readonly<Record<string, Shape>>
