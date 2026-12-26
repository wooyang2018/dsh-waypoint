/**
 * Host records, runtime state, and browser-safe projections.
 *
 * The token is part of the durable record because the local plugin must
 * reconnect after a restart without prompting. It never crosses the RPC
 * boundary: {@link HostView} carries only `hasToken`.
 *
 * @module dsh-waypoint/hosts/types
 */

import type { HostInfo } from '@dsh-waypoint/protocol'
import type { HostDetail, UiText } from '../messages.ts'

/**
 * Where this host's model requests get their credentials.
 *
 * `proxy` routes them back to this machine over the SSH tunnel so the local key
 * never lands on the remote; `direct` lets the remote call the provider with its
 * own key.
 */
export type ModelSource = 'proxy' | 'direct'

/**
 * Model credential source for a host that never chose one.
 *
 * The profile has no seed for this: the default is a code constant, so a host
 * behaves the same regardless of which profile it was added from.
 */
export const DEFAULT_MODEL_SOURCE: ModelSource = 'proxy'

/**
 * Every lifecycle phase, as a value.
 *
 * The union is derived from this list so a test can iterate it: `phase.*` locale
 * keys are read through a template literal, which no literal search finds, and
 * a renamed phase would otherwise render the raw key instead of a sentence.
 */
export const HOST_PHASES = [
  'idle',
  'discovering',
  'installing',
  'connecting',
  'connected',
  'disconnected',
  /**
   * Automatic reconnects stopped, and something is still watching.
   *
   * Its own phase rather than `error`, because the two need different words: an
   * error is a host that failed and needs a person, while this is a host that
   * may well come back on its own — the window ran out, so the plugin stopped
   * spending attempts on it but never stopped looking. Leaving it as `error`
   * also made a card that was merely between attempts indistinguishable from a
   * rejected credential.
   */
  'waiting',
  'error',
] as const

/** Lifecycle phase shown by the Settings page. */
export type HostPhase = (typeof HOST_PHASES)[number]

/** Durable host record (mode 0600 state file). */
export interface HostRecord {
  readonly id: string
  readonly label: string
  /** Canonical SSH destination exactly as typed by the user. */
  readonly sshTarget: string
  /** Explicit SSH port, or null when the destination uses SSH config/default 22. */
  readonly sshPort: number | null
  /** Cached remote agent port discovered over SSH. */
  readonly remoteAgentPort: number | null
  /** Bearer token issued by the remote agent. Secret. */
  readonly token: string | null
  /** Per-host placeholder accepted by the local credential proxy. Secret. */
  readonly proxyToken?: string | null
  /** Explicit model-credential source for this host; absent uses {@link DEFAULT_MODEL_SOURCE}. */
  readonly modelSource?: ModelSource | null
  /**
   * Whether this host may be installed and updated by this plugin.
   *
   * Absent means "follow the profile default". Turning it off is the supported
   * way to hand-maintain a remote: provisioning reinstalls the profile on every
   * connect, so anything edited in the remote's DSH installation is otherwise
   * replaced without warning. While it is off the plugin only reads that host.
   */
  readonly autoProvision?: boolean | null
  /**
   * Remote ports this host's card published, so a reconnect can bring them back.
   *
   * The live tunnels are memory-only by nature — a port is bound by an `ssh`
   * child and nothing survives that child exiting — but *which ports the user
   * asked for* is a preference, not runtime state. Keeping it here is what makes
   * a reconnect after a restart or an agent reconcile rebuild them instead of
   * silently dropping every row. Absent means "none recorded", which is also what
   * an older registry file carries.
   *
   * Republishing is deliberately lazy (see `#restoreForwards`): a host with
   * dozens of ports must not spawn dozens of children the moment it connects.
   */
  readonly publishedPorts?: readonly number[]
  readonly autoConnect: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * One remote loopback port published on local loopback.
 *
 * This is the *runtime* half: a row describes a live `ssh` child, so nothing
 * here is durable. What the user asked for is the record's `publishedPorts`,
 * which is what lets a reconnect rebuild these rows (see
 * `RemoteHostsService.publishPort`). Two types rather than one because a port
 * can be recorded and not bound — the row is what the card shows, the record is
 * what it plans from.
 */
export interface PortForwardRuntime {
  readonly remotePort: number
  /** Local IPv4 loopback address this endpoint owns. */
  readonly localHost: string | null
  /** Bound local port, or null while it is not listening. */
  readonly localPort: number | null
  /**
   * `http://<localHost>:<localPort>/`, or null while nothing is bound.
   *
   * Resolved here rather than in the client so the endpoint's browser authority
   * is named in one place.
   */
  readonly url: string | null
  readonly phase: 'idle' | 'listening' | 'error'
  /** Raw diagnostic, for logs/tooltips; never the primary localized UI text. */
  readonly error: string | null
  /** Localized reason for an error row, null when there is no failure. */
  readonly errorUi: UiText | null
}

/**
 * One run of the host card's "install remote Node.js" action.
 *
 * The action probes the host first and only installs when the probe says it
 * must, so `satisfied` is a successful outcome rather than a refusal. A
 * discriminated union instead of flags: `probing` and `installing` cannot both
 * be true, and the card renders exactly one sentence for whichever holds.
 *
 * Deliberately a view shape and not the installer's probe result: the browser
 * renders a sentence, so it needs the version and the minimum, never the
 * downloader or the login shell, and it must not re-decide `satisfied` — that
 * verdict comes from the same check the bootstrap enforces.
 */
export type HostNodeReport =
  | { readonly step: 'probing' }
  | { readonly step: 'installing' }
  | { readonly step: 'satisfied'; readonly version: string | null; readonly minimum: string }
  | { readonly step: 'installed'; readonly version: string }
  | { readonly step: 'failed'; readonly errorUi: UiText }

/** Remote DSH runtime version older than the local one. */
export interface DshUpdate {
  readonly remoteVersion: string
  readonly localVersion: string
}

/** Pending automatic reconnect, exposed so Settings can show attempt and countdown. */
export interface HostRetry {
  readonly attempt: number
  readonly delayMs: number
  readonly at: number
}

/** Ephemeral runtime state for one host. */
export interface HostRuntime {
  readonly phase: HostPhase
  readonly localPort: number | null
  readonly localUrl: string | null
  readonly hostInfo: HostInfo | null
  readonly workspaceCount: number | null
  readonly error: string | null
  readonly errorCode: string | null
  readonly connectedAt: string | null
  /** Stable progress detail code rendered by the client locale. */
  readonly detail: HostDetail | null
  /** Localized form of {@link error}; raw error text stays in `error`. */
  readonly errorUi: UiText | null
  /** Whether the connected agent is too old for agent-backed file/terminal APIs. */
  readonly agentOutdated: boolean
  /** Whether the local model credential proxy is active for this host. */
  readonly modelProxy: boolean
  /** Set when the remote DSH runtime is older than the local one. */
  readonly dshUpdate: DshUpdate | null
  /** Set while an automatic reconnect is scheduled. */
  readonly retry: HostRetry | null
  /** Published loopback forwards, one per remote port currently reachable. */
  readonly forwards: readonly PortForwardRuntime[]
  /**
   * The last "install remote Node.js" run, or null when it never ran.
   *
   * Kept on the runtime rather than in the browser so the menu item can be a
   * single fire-and-forget action: the page polls this, which means a slower
   * install still reports progress after a reload, and the outcome survives the
   * panel unmounting.
   */
  readonly node: HostNodeReport | null
  /**
   * Why automatic provisioning is paused for this host, when it is.
   *
   * Set from `#installBlocked`: a permanent installer failure — no Node.js, a unit
   * that would not stop — is remembered rather than retried, because the same
   * bootstrap would produce the same answer. Without this field the card showed
   * only the *original* error, so a user who fixed the host and pressed Connect saw
   * the same sentence again and concluded the reconnect had not run: the record
   * suppressing the retry had no surface. The value is the failure code, which the
   * client localizes; the full message stays in {@link error}.
   *
   * Cleared by a reinstall, by a successful remote Node.js install, or by a
   * successful provision during connect — the three things that can change the
   * fact it describes.
   */
  readonly installBlocked: string | null
}

/**
 * Browser/tool-safe host projection.
 *
 * Extends {@link HostRuntime} instead of restating it. The two were copies of the
 * same field list and `toHostView` hand-copied every field, so a runtime field
 * added to one side and missed on the other still type-checked — and the view
 * silently lagged until a reader compared the two lists.
 */
export interface HostView extends HostRuntime {
  readonly id: string
  readonly label: string
  readonly sshTarget: string
  readonly sshPort: number | null
  readonly remoteAgentPort: number | null
  readonly autoConnect: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly hasToken: boolean
  /**
   * Effective credential source for this host.
   *
   * Resolves the host's explicit choice against the code default, so the
   * Settings page renders one value without knowing the fallback rule.
   */
  readonly modelSource: ModelSource
  /**
   * Effective auto-provision setting for this host.
   *
   * Resolved against the profile default so the Settings card renders one value
   * without knowing the fallback rule.
   */
  readonly autoProvision: boolean
  /**
   * Remote ports this host should be publishing, restored after a reconnect.
   *
   * A view of the *record*, not of the live tunnels — the runtime rows are
   * `forwards` — so the card can tell a port it is about to rebuild from one it
   * has already built. Absent for a host that never published anything.
   */
  readonly publishedPorts?: readonly number[]
}

/** Input accepted by `host/add`. */
export interface AddHostInput {
  readonly label?: string
  readonly sshTarget: string
  readonly token?: string
  readonly remoteAgentPort?: number
  readonly autoConnect?: boolean
  /** Initial credential source; omitted leaves the host on {@link DEFAULT_MODEL_SOURCE}. */
  readonly modelSource?: ModelSource
}

/** One host found in the local SSH client configuration. */
export interface DiscoveredSshHost {
  /**
   * Primary `Host` alias, which is what `host/add` registers.
   *
   * One `Host` line can declare several aliases for the same machine
   * (`Host devcloud_64g_alice cloud64`). They are merged into one entry so
   * the list does not repeat a machine; the longest alias is the primary one
   * because it is the descriptive one.
   */
  readonly alias: string
  /** The other aliases declared alongside {@link alias}, shortest first. */
  readonly aliases: readonly string[]
  /** Equals {@link alias}; kept so `host/add` keeps receiving a single target. */
  readonly canonical: string
  /** Effective host name or address, resolved through `ssh -G`. */
  readonly hostname: string
  readonly user: string | null
  /** Effective port; null means the SSH default. */
  readonly port: number | null
  /** Config file that declared the alias. */
  readonly source: string
  /** Whether reaching it requires a jump host or proxy command. */
  readonly proxyJump: boolean
  /**
   * Registry entry for any alias in this group, or null when none is
   * registered. Matching only the primary alias would offer to add a machine
   * the user already added under a sibling alias.
   */
  readonly registeredHostId: string | null
}

/** `Host` patterns that cannot become hosts, with the reason. */
export interface SkippedSshHost {
  readonly alias: string
  readonly reason: 'wildcard' | 'unsupported'
}

/**
 * A discovery step that failed, as a stable code plus its template values.
 *
 * Not a message. The scan runs in the host process, and prose written there is
 * the host's development language: the panel rendered
 * `cannot read C:\Users\…\.ssh\config: EACCES …` verbatim into a Chinese
 * Settings page, which is the one place this plugin's contract — the host emits
 * codes, the client owns every sentence — was broken. The code resolves through
 * `ERROR_CODE_KEYS`, the same table `localizedError` uses for a rejected RPC.
 */
export interface DiscoveryFailure {
  /** A key of `ERROR_CODE_KEYS`. */
  readonly code: string
  /** Values the localized template substitutes. */
  readonly params?: Readonly<Record<string, string>>
}

/** Result of scanning the local SSH configuration. */
export interface SshDiscoveryResult {
  readonly scannedAt: string
  /** Every config file that contributed an alias. */
  readonly configFiles: readonly string[]
  readonly hosts: readonly DiscoveredSshHost[]
  readonly skipped: readonly SkippedSshHost[]
  /** Root-config read failure; an absent config file is not an error. */
  readonly error: DiscoveryFailure | null
}

/** Create an idle runtime state. */
export function idleRuntime(): HostRuntime {
  return {
    phase: 'idle',
    localPort: null,
    localUrl: null,
    hostInfo: null,
    workspaceCount: null,
    error: null,
    errorCode: null,
    connectedAt: null,
    detail: null,
    errorUi: null,
    agentOutdated: false,
    modelProxy: false,
    dshUpdate: null,
    retry: null,
    forwards: [],
    node: null,
    installBlocked: null,
  }
}

/**
 * Project one record + runtime into the browser-safe view.
 *
 * @param record - durable host record.
 * @param runtime - live lifecycle state.
 * @param defaultAutoProvision - profile default for installing this host.
 */
export function toHostView(
  record: HostRecord,
  runtime: HostRuntime,
  defaultAutoProvision = true,
): HostView {
  // The runtime half is one spread, not fifteen lines: the interface above is
  // an extension, so the compiler checks that this is what was promised.
  return {
    ...runtime,
    id: record.id,
    label: record.label,
    sshTarget: record.sshTarget,
    sshPort: record.sshPort,
    remoteAgentPort: record.remoteAgentPort,
    autoConnect: record.autoConnect,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    hasToken: record.token !== null,
    modelSource: record.modelSource ?? DEFAULT_MODEL_SOURCE,
    autoProvision: record.autoProvision ?? defaultAutoProvision,
    ...record.publishedPorts === undefined ? {} : { publishedPorts: record.publishedPorts },
  }
}

/**
 * The URL a forwarded port is opened at.
 *
 * the endpoint's dedicated `127/8` literal (or `localhost` on a machine that
 * refuses every alias), never a spelling the client guessed.
 */
export function forwardUrl(localHost: string, localPort: number): string {
  return `http://${localHost}:${String(localPort)}/`
}

/** One runtime row for a listening forward. */
export function listeningForward(remotePort: number, localHost: string, localPort: number): PortForwardRuntime {
  return { remotePort, localHost, localPort, url: forwardUrl(localHost, localPort), phase: 'listening', error: null, errorUi: null }
}

/**
 * One runtime row for a forward that is not bound.
 *
 * @param error - the reason it is not listening, or null while it is merely
 *   waiting for a connection.
 */
export function idleForward(
  remotePort: number,
  error: string | null = null,
  errorUi: UiText | null = null,
): PortForwardRuntime {
  return {
    remotePort,
    localHost: null,
    localPort: null,
    url: null,
    phase: error === null ? 'idle' : 'error',
    error,
    errorUi,
  }
}
