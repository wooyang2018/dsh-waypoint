/**
 * Read-only remote directory browser used by the workspace creation UI.
 * It calls the remote agent over the existing SSH tunnel.
 *
 * This lists directories to *create* a workspace from. It is not the adapter a
 * Session's working directory goes through — that one is
 * `working-directory.ts`, and the local half of the same dialog is
 * `local-directory.ts`.
 *
 * @module dsh-waypoint/remote/directory
 */

import type { RemoteDirectoryListing } from '@dsh-waypoint/protocol'
import { LocalError } from '../errors.ts'
import type { RemoteHostsService } from '../service.ts'

/** List child directories of one remote path. */
export async function listRemoteDirectories(
  hosts: RemoteHostsService,
  hostId: string,
  path = '~',
): Promise<RemoteDirectoryListing> {
  if (!hosts.supportsAgent(hostId, 'directory.list')) {
    throw new LocalError(
      'agent/unavailable',
      'remote agent does not advertise directory.list; reinstall it',
      { retryable: false, ui: { key: 'error.agentOutdated' } },
    )
  }
  return hosts.agentFor(hostId).listDirectories(path)
}
