/**
 * Path translation between a mirrored workspace's local anchor and its remote root.
 *
 * The anchor is an empty local directory that stands in for a directory on the
 * host, so everything below it is the same relative path in both namespaces and
 * only the prefix differs. Two adapters need that mapping: the Git bridge, to name
 * the directory a command runs in, and the forwarded subagent start, to translate
 * the directory a child will inherit. One copy keeps them from disagreeing about a
 * path whose two spellings are later compared by DSH itself.
 *
 * @module dsh-waypoint/mirror/anchor-path
 */

import { posix as remotePath } from 'node:path'

/**
 * Rewrite Windows separators so a local spelling can be compared with an anchor.
 *
 * A remote path never contains a backslash, but a local anchor can: on Windows
 * `realpathSync` returns `C:\Users\…`, and the mapping below compares it against
 * the caller's spelling character by character.
 * @param path - a path in either namespace.
 * @returns the same path with `/` as its only separator.
 */
export function toPosix(path: string): string {
  return path.split('\\').join('/')
}

/**
 * Map a directory named below a local anchor to the same place in the remote world.
 *
 * Everything below the anchor is the same relative path in both namespaces, so only
 * the prefix is replaced. A `cwd` the anchor does not contain is handed over
 * unchanged rather than joined onto the root, which would invent a location.
 * @param anchor - the workspace's local anchor.
 * @param remoteRoot - the directory the anchor stands in for.
 * @param cwd - the caller's directory, in the anchor's namespace.
 * @returns an absolute POSIX path in the remote execution world.
 */
export function belowAnchor(anchor: string, remoteRoot: string, cwd: string): string {
  const normalized = toPosix(cwd)
  const base = toPosix(anchor)
  if (normalized === base) return remoteRoot
  if (!normalized.startsWith(`${base}/`)) return normalized
  return remotePath.join(remoteRoot, normalized.slice(base.length + 1))
}
