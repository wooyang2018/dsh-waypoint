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
  /** A number or `null`, for a count the host may not have. */
  | { readonly kind: 'nullableNumber' }
  /**
   * Exactly one string value.
   *
   * A closed literal rather than an enum: the protocol has several such fields whose
   * only permitted value is a discriminator (`origin: 'subagent'`), and accepting any
   * other string would let a shape the client does not understand through.
   */
  | { readonly kind: 'literal', readonly value: string }
  /**
   * A closed set of string values, at least one of which must be present.
   *
   * Closed for the same reason `literal` is: a value this client has never seen
   * must not pass as "some other member of the family". The family form exists
   * because DSH's own vocabulary grew — `SessionOrigin` is `'subagent' | 'side' |
   * 'rewind'`, and a guard that knew only `'subagent'` rejected every session list
   * containing a side conversation. Enumerating the members keeps the check closed
   * while letting the client follow the release it supports.
   */
  | { readonly kind: 'oneOf', readonly values: readonly string[] }
  /**
   * The boolean `true`, and nothing else.
   *
   * Distinct from `boolean()` because a guard that accepts `false` where the caller
   * reads "accepted" turns a refusal into a success — the one looseness this
   * vocabulary must not have.
   */
  | { readonly kind: 'literalTrue' }
  /** An array whose elements each satisfy `element`. */
  | { readonly kind: 'objectArray', readonly element: Shape }
  /** One object whose fields each satisfy `shape`. */
  | { readonly kind: 'shape', readonly shape: Shape }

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
/** A number or `null`. */
export const nullableNumber = (): FieldSpec => ({ check: { kind: 'nullableNumber' } })
/**
 * Exactly one string value.
 *
 * @param value - the only accepted value.
 * @returns the spec.
 */
export const literal = (value: string): FieldSpec => ({ check: { kind: 'literal', value } })
/**
 * A string drawn from a closed set.
 *
 * @param values - the only accepted values; must not be empty.
 * @returns the spec.
 */
export const oneOf = (...values: readonly string[]): FieldSpec => ({ check: { kind: 'oneOf', values } })
/** The boolean `true`, and nothing else. */
export const literalTrue = (): FieldSpec => ({ check: { kind: 'literalTrue' } })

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
/**
 * `session.list` entries.
 *
 * Declared once and used twice — as its own table entry and as the element shape of
 * `ListSessionsResult` — because those two statements of the shape are exactly the
 * pair that would drift if the list guard validated each element with a separate
 * hand-written function: the entry shape could then change in one place only.
 *
 * Three fields are nullable rather than optional, and the difference matters:
 * `workspaceId: null` says the Session is ungrouped, while an absent one would say
 * the host did not report it. `origin` is a closed set for the same reason — a
 * value this client has never seen must not pass as "some other origin" — and it
 * enumerates DSH's three members rather than the one this plugin acts on, so a
 * session list holding a side conversation or a rewind child is still readable.
 */
export const REMOTE_SESSION_SUMMARY = {
  sessionId: string(),
  workspaceId: nullableString(),
  cwd: nullableString(),
  createdAt: isoString(),
  live: boolean(),
  eventCount: nullableNumber(),
  origin: optional(oneOf('subagent', 'side', 'rewind')),
  parentSession: optional(string()),
} as const satisfies Shape

/** `workspace.list` entries, shared with {@link ListWorkspacesResult}. */
export const REMOTE_WORKSPACE = {
  workspaceId: string(),
  path: string(),
  title: string(),
  sessionIds: stringArray(),
  archivedSessionCount: natural(),
  createdAt: isoString(),
  updatedAt: isoString(),
} as const satisfies Shape

/** One Session row in the on-demand Settings workspace browser. */
export const REMOTE_WORKSPACE_SESSION = {
  sessionId: string(),
  title: optional(string()),
  createdAt: optional(isoString()),
  cwd: nullableString(),
  origin: optional(oneOf('subagent', 'side', 'rewind')),
  parentSession: optional(string()),
  archived: boolean(),
} as const satisfies Shape

/** One directory resource of a saved remote environment. `kind` is the closed discriminant. */
export const REMOTE_ENVIRONMENT_RESOURCE = {
  kind: literal('dir'),
  path: string(),
} as const satisfies Shape

/** One saved environment of a remote workspace, as the owning Host projects it. */
export const REMOTE_ENVIRONMENT = {
  environmentId: string(),
  resources: { check: { kind: 'objectArray', element: REMOTE_ENVIRONMENT_RESOURCE } },
  createdAt: isoString(),
  updatedAt: isoString(),
} as const satisfies Shape

export const SHAPES = {
  RemoteSessionSummary: REMOTE_SESSION_SUMMARY,
  /** `workspace.list`. */
  RemoteWorkspace: REMOTE_WORKSPACE,
  ListWorkspacesResult: {
    workspaces: { check: { kind: 'objectArray', element: REMOTE_WORKSPACE } },
  },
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
    modelRouteIds: stringArray(),
  },
  /**
   * `session.prompt` / `session.cancel` and the other bare acceptances.
   *
   * `accepted` is checked as `=== true` by the guard this replaces, not as "a
   * boolean": a host answering `false` did not accept, and admitting it here would
   * turn a refusal into a success at the call site.
   */
  AcceptedResult: {
    accepted: literalTrue(),
  },
  /**
   * `session.preset`: the preset id the *host's* registry committed.
   *
   * A non-empty string rather than "whatever came back": the caller shows this
   * value as the Session's preset, so an empty id would render as "no preset" for
   * a switch that succeeded.
   */
  AcceptedPreset: {
    preset: string(),
  },
  /** `workspace.delete`: whether the host removed the registration. */
  DeleteWorkspaceResult: {
    deleted: boolean(),
  },
  /** `session.create`. */
  CreateSessionResult: {
    sessionId: string(),
    agentPreset: optional(string()),
  },
  /** `session.list`. */
  ListSessionsResult: {
    sessions: { check: { kind: 'objectArray', element: REMOTE_SESSION_SUMMARY } },
    archivedSessionIds: stringArray(),
  },
  /** On-demand listing of every Session in one workspace (active + archived). */
  WorkspaceSessionsResult: {
    workspaceId: string(),
    path: string(),
    title: string(),
    sessions: { check: { kind: 'objectArray', element: REMOTE_WORKSPACE_SESSION } },
  },
  /** `GET /workspaces/:id/environment`. */
  RemoteEnvironment: REMOTE_ENVIRONMENT,
  RemoteWorkspaceEnvironment: {
    workspaceId: string(),
    title: string(),
    environment: { check: { kind: 'shape', shape: REMOTE_ENVIRONMENT } },
  },
  RemoteEnvironmentCheckResult: {
    unavailable: { check: { kind: 'objectArray', element: REMOTE_ENVIRONMENT_RESOURCE } },
  },
  RemoteEnvironmentValue: {
    environment: { check: { kind: 'shape', shape: REMOTE_ENVIRONMENT } },
  },
} as const satisfies Readonly<Record<string, Shape>>
