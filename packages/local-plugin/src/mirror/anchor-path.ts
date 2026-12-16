/**
 * Path translation and classification between a mirrored workspace's local anchor
 * and its remote root.
 *
 * The anchor is an empty local directory that stands in for a directory on the
 * host, so everything below it is the same relative path in both namespaces and
 * only the prefix differs. Two adapters need that mapping: the Git bridge, to name
 * the directory a command runs in, and the forwarded subagent start, to translate
 * the directory a child will inherit. One copy keeps them from disagreeing about a
 * path whose two spellings are later compared by DSH itself.
 *
 * THE DECISION IS ONE FUNCTION. {@link classifyDirectory} answers "which namespace
 * does this directory name", and every adapter that moves a `cwd` across the
 * boundary asks it instead of testing the string itself. The ordering inside that
 * function is the whole rule: a local anchor is matched **before** the
 * leading-slash test, because on POSIX an anchor is itself absolute
 * (`/tmp/…/anchors/…`). A copy that tested the slash first reached a release and
 * made every forwarded subagent start in a directory that exists only on the
 * client; `scripts/check/check-path-decisions.mjs` now fails the build when a raw
 * `/`-prefix test reappears outside this module.
 *
 * @module dsh-waypoint/mirror/anchor-path
 */

import { posix, posix as remotePath } from 'node:path'

import { canonicalPath } from './util.ts'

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
 * Whether a path is absolute in the remote (POSIX) namespace.
 *
 * This is a *spelling* test, not a namespace verdict: on POSIX a local anchor
 * satisfies it too, which is why {@link classifyDirectory} never asks it before
 * the anchor lookup.
 * @param path - the path to inspect.
 * @returns whether the path begins with a POSIX root.
 */
export function isRemoteAbsolute(path: string): boolean {
  return path.startsWith('/')
}

/**
 * Whether a path is a drive-letter or UNC absolute path.
 *
 * These are Windows spellings whatever platform reads them, which is what lets a
 * Windows client be simulated from a POSIX one in the tests.
 * @param path - the path to inspect.
 * @returns whether the path is absolute in the Windows syntax.
 */
export function isWindowsAbsolute(path: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith('\\\\')
}

/**
 * Whether a path is absolute in either namespace, so it can be mapped without a base.
 * @param path - the caller's path.
 * @returns whether the path is POSIX-absolute, drive-letter or UNC.
 */
export function isAnyAbsolute(path: string): boolean {
  return isRemoteAbsolute(path) || isWindowsAbsolute(path)
}

/**
 * Whether this machine could hold the path in that spelling.
 *
 * This is the *fallback* test, applied only to a candidate the mirror does not
 * own (see `RemoteMirrorService#isRemoteMenuPath`). A path inside the Session's
 * own remote workspace is decided there; this one answers for everything else,
 * and it answers about the machine rather than the text: a drive-letter or UNC
 * path is a Windows path whatever platform reads it, while `/…` is absolute only
 * where the local filesystem is POSIX. A Windows client therefore never rewrites
 * a `/…` reference, which keeps a remote path outside its workspace intact for
 * the remote to resolve.
 *
 * @param path - the candidate path, with quotes already removed.
 * @param platform - the machine whose spellings count; defaults to the one this
 *   process runs on. Only the POSIX arm reads it: a drive letter or a UNC share
 *   is a Windows path whatever platform reads it, which is precisely why a
 *   Windows client can be simulated from a POSIX one.
 * @returns whether that machine could hold that path.
 */
export function isLocalAbsolutePath(path: string, platform: string = process.platform): boolean {
  if (isWindowsAbsolute(path)) return true
  return platform !== 'win32' && isRemoteAbsolute(path)
}

/**
 * The anchor's spelling without a trailing separator.
 * @param path - an already-POSIX path.
 * @returns the same path, unless it is the root itself.
 */
function withoutTrailingSeparator(path: string): string {
  const stripped = path.replace(/\/+$/u, '')
  return stripped === '' ? '/' : stripped
}

/**
 * Map a directory named below a local anchor to the same place in the remote world.
 *
 * Everything below the anchor is the same relative path in both namespaces, so only
 * the prefix is replaced. A `cwd` the anchor does not contain is handed over
 * unchanged rather than joined onto the root, which would invent a location.
 *
 * Callers that have a {@link DirectoryWorld} should ask {@link classifyDirectory}
 * instead: it canonicalizes first, so a path that reaches the anchor through a
 * symlink still translates.
 *
 * @param anchor - the workspace's local anchor.
 * @param remoteRoot - the directory the anchor stands in for.
 * @param cwd - the caller's directory, in the anchor's namespace.
 * @returns an absolute POSIX path in the remote execution world.
 */
export function belowAnchor(anchor: string, remoteRoot: string, cwd: string): string {
  const base = withoutTrailingSeparator(toPosix(anchor))
  const normalized = toPosix(cwd)
  if (normalized === base) return remoteRoot
  if (!normalized.startsWith(`${base}/`)) return normalized
  return remotePath.join(remoteRoot, normalized.slice(base.length + 1))
}

/**
 * The path of `candidate` below `anchor`, or undefined when it is not inside it.
 *
 * Both spellings are POSIX-normalized before comparison and parent segments are
 * resolved, so `/anchor/../outside` and `C:\anchor\..\outside` are refused
 * instead of escaping the anchor through a string-prefix check. The result is
 * empty when the candidate is the anchor itself, and uses `/` as its separator.
 *
 * @param anchor - the containing local directory.
 * @param candidate - the local directory to place below it.
 * @returns the relative path below the anchor, or undefined when it is outside.
 */
export function relativeBelowAnchor(anchor: string, candidate: string): string | undefined {
  const base = posix.normalize(toPosix(anchor)).replace(/\/+$/u, '') || '/'
  const target = posix.normalize(toPosix(candidate))
  const prefix = base.endsWith('/') ? base : `${base}/`
  if (target !== base && !target.startsWith(prefix)) return undefined
  if (target === base) return ''
  const relative = target.slice(prefix.length)
  if (relative.split('/').includes('..')) return undefined
  return relative
}

/**
 * Whether a path is the anchor itself or lies below it.
 *
 * The one prefix comparison for a local anchor: `remoteFileContext` uses it to
 * decide which workspace owns a path, and {@link belowAnchor} uses it to translate
 * one. The backslash arm is why a Windows spelling is normalized first instead of
 * compared twice.
 *
 * @param anchor - the workspace's local anchor.
 * @param path - the candidate, in the anchor's namespace.
 * @returns whether the anchor contains the path.
 */
export function anchorContains(anchor: string, path: string): boolean {
  const base = withoutTrailingSeparator(toPosix(anchor))
  const normalized = toPosix(path)
  return normalized === base || normalized.startsWith(`${base}/`)
}

/**
 * Whether a remote root contains a remote absolute path.
 *
 * The counterpart of {@link anchorContains} for the other namespace, and the one
 * place that answers it. The same three lines — compare, and compare against the
 * root with exactly one trailing separator — were written out at six call sites
 * across `remote/fs.ts`, `mirror/attribution.ts` and `mirror/service.ts`. Copies
 * of a boundary test are copies that disagree after one is edited: a root spelled
 * with a trailing slash and a root spelled without it take different branches of a
 * hand-written `startsWith`, and the failure is a workspace that stops matching its
 * own files — silent, and only for the spelling someone happened to normalise.
 *
 * `/` is handled by construction: its normalised form is the empty string, and an
 * empty prefix would match everything, so the root itself is compared directly.
 *
 * @param root - a workspace's remote root, with or without a trailing separator.
 * @param path - a remote absolute path.
 * @returns whether the path is the root or sits below it.
 */
export function remoteRootContains(root: string, path: string): boolean {
  const base = withoutTrailingSeparator(toPosix(root))
  if (base === '') return false
  const normalized = toPosix(path)
  return normalized === base || normalized.startsWith(`${base}/`)
}

/**
 * The mirrored workspace that owns a local directory.
 *
 * Structurally identical to `RemoteFileContext`, declared here so the decision
 * function does not depend on the mirror's contract module (and so a test can
 * answer from a map).
 */
export interface DirectoryContext {
  readonly hostId: string
  readonly remoteRoot: string
  readonly anchor: string
}

/** What {@link classifyDirectory} reads about the mirrored workspaces. */
export interface DirectoryWorld {
  /**
   * The workspace whose local anchor owns this path, or undefined.
   * @param path - a path in either namespace.
   * @returns the owning workspace, with `anchor` already canonicalized.
   */
  remoteFileContext(path: string): DirectoryContext | undefined
}

/**
 * Which namespace one directory name belongs to.
 *
 * - `anchor`: a local anchor owns it; {@link ClassifiedDirectory.remotePath} is the
 *   same place in the host's world. The path is canonicalized first, so a spelling
 *   that reaches the anchor through a symlink still translates, and a suffix that
 *   does not exist locally is kept verbatim.
 * - `remote`: no anchor owns it and it is POSIX-absolute, so only the host can
 *   resolve it. `localPossible` says whether *this* machine could also hold that
 *   spelling — true on POSIX, false on Windows — which is the fact the `@`
 *   reference rule and the local fallback in `remote/fs.ts` need. It is not a
 *   verdict: a POSIX client's `/data/…` may be either, and the caller's own
 *   evidence decides.
 * - `unknown`: neither (a relative name, the empty string, a drive letter or a
 *   UNC share). Such a path cannot name the remote world, and the caller either
 *   resolves it against a base or refuses.
 *
 * @param cwd - the directory name to classify.
 * @param platform - the machine asking; only the POSIX arm of `localPossible` reads it.
 * @param world - the mirrored workspaces to ask about anchors.
 * @returns the classification described above.
 */
export type ClassifiedDirectory =
  | { readonly kind: 'anchor'; readonly workspace: DirectoryContext; readonly remotePath: string }
  | { readonly kind: 'remote'; readonly path: string; readonly localPossible: boolean }
  | { readonly kind: 'unknown'; readonly path: string }

/**
 * Classify one directory name against the mirrored workspaces.
 *
 * The anchor lookup runs first on purpose; see the module comment for the release
 * that got this order wrong.
 *
 * @param cwd - the directory name to classify.
 * @param platform - the machine asking; only the POSIX arm of `localPossible` reads it.
 * @param world - the mirrored workspaces to ask about anchors.
 * @returns the classification described in {@link ClassifiedDirectory}.
 */
export function classifyDirectory(
  cwd: string,
  platform: NodeJS.Platform,
  world: DirectoryWorld,
): ClassifiedDirectory {
  const workspace = world.remoteFileContext(cwd)
  if (workspace !== undefined) {
    // Translate the spelling the world matched whenever it is already the anchor's.
    // That is the common case, and resolving first would be wrong for it: a path
    // spelled through a link (macOS maps `/home` onto `/System/Volumes/Data/home`)
    // differs from the rejected spelling the callers compare, and a fixture's
    // synthetic anchor is not on this disk at all.
    if (anchorContains(workspace.anchor, cwd)) {
      return {
        kind: 'anchor',
        workspace,
        remotePath: belowAnchor(workspace.anchor, workspace.remoteRoot, cwd),
      }
    }
    // The world matched a path this spelling does not sit under, which only happens
    // for a suffix that does not exist yet below a symlinked anchor — the anchor
    // lookup resolves that, so the suffix has to be resolved too before it can be
    // sliced off. Only a spelling this machine can hold is resolved here:
    // `realpathSync('/tmp/…')` on a Windows client answers `C:\tmp\…`.
    const resolved = platform === process.platform && isLocalAbsolutePath(cwd, platform)
      ? canonicalPath(cwd)
      : cwd
    return {
      kind: 'anchor',
      workspace,
      remotePath: belowAnchor(workspace.anchor, workspace.remoteRoot, resolved),
    }
  }
  if (isRemoteAbsolute(cwd)) {
    return { kind: 'remote', path: cwd, localPossible: isLocalAbsolutePath(cwd, platform) }
  }
  return { kind: 'unknown', path: cwd }
}
