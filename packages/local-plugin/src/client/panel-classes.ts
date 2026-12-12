/**
 * Every status class the panel builds from a union value, as a table.
 *
 * These four were template literals — `` `dshwp-dot-${host.phase}` `` and
 * friends — and that shape has two costs the type system cannot see:
 *
 * - A union member added later renders a class nobody defined, and the page
 *   looks plausible with one dot the wrong shade. `panel-class-coverage.test.ts`
 *   was written to catch that, which meant a test re-proving what a compiler
 *   check can state: a value has no entry here now fails `tsc`.
 * - A class reached only by interpolation is invisible to a text search, so the
 *   sentence "nothing references this" was true of code that was load bearing.
 *
 * The workspace state class is the second kind of case: it carries no styling at
 * all and is not dead. `settings-workspaces.scenario.json` waits on
 * `.dshwp-workspace-state-active` and `-removed` to observe which side of a
 * mirror a row is on, so the name is an acceptance hook. Listing it here makes a
 * rename a compile error instead of a scenario that times out for no visible
 * reason.
 *
 * @module dsh-waypoint/client/panel-classes
 */
import type { HostWorkspace } from '../host-api/contract.ts'
import type { HostPhase, PortForwardRuntime } from '../hosts/types.ts'

/** Class per host lifecycle phase, for the dot in the host row. */
export const DOT_CLASS: Record<HostPhase, string | null> = {
  idle: 'dshwp-dot-idle',
  discovering: 'dshwp-dot-discovering',
  installing: 'dshwp-dot-installing',
  connecting: 'dshwp-dot-connecting',
  connected: 'dshwp-dot-connected',
  // Null rather than a repeated base class: `disconnected` keeps the neutral
  // colour the base `.dshwp-dot` rule already sets, so it needs no class of its
  // own and the markup does not spell `dshwp-dot` twice.
  disconnected: null,
  // Borrows the neutral colour for the same reason as `disconnected`: a host
  // between attempts is not a failure, and painting it red would say a person
  // must act when nothing is wrong that a reboot would not fix.
  waiting: null,
  error: 'dshwp-dot-error',
}

/**
 * Class per port-forward phase, for the dot on a forwarded port.
 *
 * `listening` borrows the connected colour instead of owning a rule: a published
 * forward is the success case, and inventing a shade for it would say it is a
 * different kind of good.
 */
export const FORWARD_DOT_CLASS: Record<PortForwardRuntime['phase'], string> = {
  idle: 'dshwp-dot-idle',
  listening: 'dshwp-dot-connected',
  error: 'dshwp-dot-error',
}

/** The coloured dot beside a workspace row, per mirror state. */
export const WORKSPACE_DOT_CLASS: Record<HostWorkspace['mirror'], string> = {
  active: 'dshwp-workspace-dot-active',
  unmirrored: 'dshwp-workspace-dot-unmirrored',
  removed: 'dshwp-workspace-dot-removed',
}

/**
 * The row's own state class, per mirror state.
 *
 * Two of the three style nothing; the whole point is that an acceptance scenario
 * selects them. `panel.css` has no `.dshwp-workspace-state-active` rule and does
 * not need one — the removed state's dimming hangs off `.dshwp-workspace-removed`,
 * which this is not.
 */
export const WORKSPACE_STATE_CLASS: Record<HostWorkspace['mirror'], string> = {
  active: 'dshwp-workspace-state-active',
  unmirrored: 'dshwp-workspace-state-unmirrored',
  removed: 'dshwp-workspace-state-removed',
}

/** The row's class per mirror state, including the dimmed `removed` one. */
export const WORKSPACE_ROW_CLASS: Record<HostWorkspace['mirror'], string> = {
  active: 'dshwp-workspace-active',
  unmirrored: 'dshwp-workspace-unmirrored',
  removed: 'dshwp-workspace-removed',
}

/**
 * Join a fixed prefix with an optional class.
 *
 * @param prefix - Classes that are always present.
 * @param extra - The union-derived class, or null when the value falls through.
 * @returns One `className` value with single spaces.
 */
export function withClass(prefix: string, extra: string | null): string {
  return extra === null ? prefix : `${prefix} ${extra}`
}
