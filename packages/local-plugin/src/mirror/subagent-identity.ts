/**
 * The one classification of a remote Session's mirror role.
 *
 * DSH's workspace registry can list a subagent Session under a workspace when
 * its directory matches. That membership is not mirror attribution: a child
 * belongs under its parent's anchor, whatever workspace catalog says. Both the
 * periodic sync and on-demand mirroring read this module so they can never
 * classify the same remote fact differently.
 *
 * @module dsh-waypoint/mirror/subagent-identity
 */

import type { RemoteSessionSummary } from '@dsh-waypoint/protocol'

/** Where one remote Session belongs in the local mirror tree. */
export type MirrorPlacement =
  | { readonly kind: 'subagent'; readonly parentRemoteSessionId: string }
  | { readonly kind: 'top-level'; readonly remoteWorkspaceId: string }
  | { readonly kind: 'none'; readonly reason: 'unattributed' | 'subagent-without-parent' }

/** Whether a summary is a remote subagent child. `origin` is the sole authority. */
export function isSubagentSummary(summary: Pick<RemoteSessionSummary, 'origin'>): boolean {
  return summary.origin === 'subagent'
}

/**
 * Where a remote summary should be mirrored, or why it cannot be.
 *
 * A subagent is classified before its workspace attribution is read: membership
 * in a workspace registry does not make a child a top-level Session. A child
 * with no parent is malformed and receives no placement.
 */
export function mirrorPlacement(summary: Pick<RemoteSessionSummary, 'origin' | 'parentSession' | 'workspaceId'>): MirrorPlacement {
  if (isSubagentSummary(summary)) {
    return typeof summary.parentSession === 'string' && summary.parentSession !== ''
      ? { kind: 'subagent', parentRemoteSessionId: summary.parentSession }
      : { kind: 'none', reason: 'subagent-without-parent' }
  }
  return typeof summary.workspaceId === 'string' && summary.workspaceId !== ''
    ? { kind: 'top-level', remoteWorkspaceId: summary.workspaceId }
    : { kind: 'none', reason: 'unattributed' }
}
