/**
 * Resolve the directory a workspace registration is asked to own.
 *
 * Three layers meet here and each used to guess: the dialog prints `~/project`
 * as its hint, the plugin forwards the string verbatim, and DSH's registry
 * answers a path it cannot `realpath` by throwing a plain `Error` — which the
 * route layer then flattened into `internal`. A missing directory is the most
 * ordinary way for this request to fail, so it has to be named here, in the
 * caller's own vocabulary, before the registry is reached.
 *
 * "Create a workspace" is read as "own this directory, and make it if it is not
 * there": creating one is what every workspace-creation entry point in this
 * plugin offers, and refusing a path nobody has made yet made the feature
 * unreachable for anything but a repository that already existed.
 *
 * @module dsh-waypoint-agent/workspace-path
 */

import { mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

import { RemoteProtocolError } from '@dsh-waypoint/protocol'

/**
 * Expand a leading `~` against the *user's* home directory.
 *
 * The same rule `files.ts` uses for the directory browser, because the path
 * comes from that browser or the field beside it and means what a person means
 * by `~`. Deliberately not DSH's `resolveUserPath`, which anchors at `DSH_HOME`:
 * a workspace owns a project directory, not the DSH installation.
 *
 * @param path - a path as typed, possibly starting with `~`.
 * @returns the path with `~` replaced; other paths are left for `resolve`.
 */
export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path === '~/' || path.startsWith('~/')) return resolve(homedir(), path.slice(2))
  return resolve(path)
}

/**
 * Resolve one registration path, creating the directory when it is absent.
 *
 * The refusals carry the path and its own code rather than `internal`: a path
 * that names a file, a path this account may not write, and a directory that
 * could not be made are three different answers, and the caller's next move
 * differs for each.
 *
 * @param requested - the path as the caller spelled it.
 * @returns the absolute canonical path to hand to the registry.
 */
export async function prepareWorkspacePath(requested: string): Promise<string> {
  const absolute = expandHome(requested.trim())
  const existing = await stat(absolute).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isDirectory()) {
      throw new RemoteProtocolError({
        code: 'workspace/not-a-directory',
        message: `a workspace must own a directory, and '${absolute}' is not one`,
        details: { path: absolute },
      })
    }
    return absolute
  }
  try {
    await mkdir(absolute, { recursive: true })
  } catch (error) {
    throw new RemoteProtocolError({
      code: 'workspace/directory-unwritable',
      message: `could not create '${absolute}': ${error instanceof Error ? error.message : String(error)}`,
      details: { path: absolute },
      cause: error,
    })
  }
  return absolute
}
