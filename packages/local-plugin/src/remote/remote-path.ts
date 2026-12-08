/**
 * Resolve a workspace-file path against a mirrored remote workspace.
 *
 * Mirrored workspaces have two path namespaces: the local anchor (the platform
 * path the sidebar and file tree use) and the remote POSIX root (the path the
 * remote agent uses). Keeping the two namespaces separate is what lets a
 * Windows client browse a Linux workspace.
 *
 * @module dsh-waypoint/remote/remote-path
 */

/** The local and remote forms of one workspace path. */
export interface RemoteFileTarget {
  readonly hostId: string
  readonly localPath: string
  readonly remotePath: string
  readonly relativePath: string
  readonly workspaceRoot: string
}

/** The subset of a path module used to resolve one namespace. */
export interface PathApi {
  isAbsolute(path: string): boolean
  join(...paths: string[]): string
  relative(from: string, to: string): string
  resolve(...paths: string[]): string
  readonly sep: string
}

/** Inputs for one mirrored-workspace path resolution. */
export interface RemotePathRequest {
  readonly hostId: string
  /** Local workspace anchor, in the client platform's path syntax. */
  readonly workspaceRoot: string
  /** Remote workspace root, always in POSIX syntax. */
  readonly remoteRoot: string
  /** Path supplied by the caller: remote absolute, local absolute, or relative. */
  readonly path: string
  /** Platform path module for {@link workspaceRoot}. */
  readonly localPath: PathApi
  /** POSIX path module for {@link remoteRoot}. */
  readonly remotePath: PathApi
}

/**
 * Which namespace the caller's path was *already* placed in.
 *
 * `mirror/anchor-path.ts` answers this (`classifyDirectory`), and the only thing
 * that can answer it correctly is the workspace table: on a POSIX client the local
 * anchor is itself absolute, so the spelling cannot distinguish the two namespaces
 * at all. Passing the answer in as data is what keeps this module to pure
 * `join`/`relative` arithmetic instead of a second, order-sensitive guess.
 */
export type ClassifiedPathNamespace =
  /** Below a mirror's local anchor; {@link remotePath} is the same place remotely. */
  | { readonly kind: 'anchor'; readonly remotePath: string }
  /** POSIX-absolute and owned by no anchor, so only the host can resolve it. */
  | { readonly kind: 'remote'; readonly path: string }
  /** Neither: a relative name, or a spelling only this machine can absolutes. */
  | { readonly kind: 'local'; readonly path: string }

/**
 * Map one caller path to its local and remote forms, given its namespace.
 *
 * The decision of *which* namespace a path belongs to is not made here — see
 * {@link ClassifiedPathNamespace}. What this function adds is the translation:
 * a remote path inside the workspace root becomes the anchor-relative local path,
 * a remote path outside it is handed to the host as it stands (transcript links and
 * tool cards name paths outside the checkout), and a local path is either mapped
 * through the anchor or reported as local-only.
 *
 * @param request - the two path namespaces, the caller's path and its namespace.
 * @returns the normalized local path, remote path, and workspace-relative path;
 * `undefined` when the path is local-only and must be served from this machine.
 * @throws when a relative path escapes the local workspace anchor.
 */
export function resolveClassifiedFileTarget(
  request: RemotePathRequest & { readonly namespace: ClassifiedPathNamespace },
): RemoteFileTarget | undefined {
  const { localPath, remotePath, namespace } = request
  const anchor = localPath.resolve(request.workspaceRoot)
  const remoteRoot = remotePath.resolve(request.remoteRoot)
  const localContains = (root: string, value: string): boolean => contains(root, value, localPath)
  const remoteContains = (root: string, value: string): boolean => contains(root, value, remotePath)

  if (namespace.kind === 'anchor' || namespace.kind === 'remote') {
    const candidate = namespace.kind === 'anchor'
      ? remotePath.resolve(namespace.remotePath)
      : remotePath.resolve(namespace.path)
    if (remoteContains(remoteRoot, candidate)) {
      const relative = remotePath.relative(remoteRoot, candidate)
      return {
        hostId: request.hostId,
        localPath: relative === '' ? anchor : localPath.resolve(anchor, relative),
        remotePath: candidate,
        relativePath: relative,
        workspaceRoot: anchor,
      }
    }
    // Outside this workspace. For a caller-supplied remote path that is the
    // transcript-link case and the host answers it. For a path that came in as
    // another mirror's anchor the translated spelling is still what the host
    // resolves — forwarding the anchor itself would ask the remote about a
    // directory that exists only on this machine.
    return {
      hostId: request.hostId,
      localPath: namespace.kind === 'anchor' ? request.path : candidate,
      remotePath: candidate,
      relativePath: candidate,
      workspaceRoot: anchor,
    }
  }

  const path = namespace.path
  const candidate = localPath.isAbsolute(path) ? localPath.resolve(path) : localPath.resolve(anchor, path)
  if (localContains(anchor, candidate)) {
    const relative = localPath.relative(anchor, candidate)
    const remoteRelative = relative.split(localPath.sep).join('/')
    return {
      hostId: request.hostId,
      localPath: candidate,
      remotePath: relative === '' ? remoteRoot : remotePath.join(remoteRoot, remoteRelative),
      relativePath: remoteRelative,
      workspaceRoot: anchor,
    }
  }

  // A path only this machine can spell (`C:\…`, `\\server\share\…`) is a local
  // path: no POSIX remote root can contain it, and forwarding it to the agent
  // would name a file the remote does not have. Answering "local-only" lets the
  // caller read it from disk — the Desktop composer references picked files by
  // local path, so a mirrored Session's transcript legitimately holds them.
  if (localPath.isAbsolute(path)) return undefined

  throw Object.assign(
    new Error(`remote file path is outside the mirrored workspace: ${path}`),
    { code: 'workspace-file/not-found' },
  )
}

/**
 * Map one caller path to its local and remote forms.
 *
 * Remote absolute paths win first so transcript links and tool cards keep
 * working. Local anchor paths (absolute or relative) come next. A remote
 * absolute path outside the workspace root is passed through to the host
 * agent, matching transcript/editor behavior. A path absolute only in the
 * *local* syntax names something this machine alone can spell, so it has no
 * remote counterpart at all.
 *
 * This is the shape for a caller that has no workspace table to ask — a pure
 * computation over two namespaces. The adapters do not use it: they classify
 * first and call {@link resolveClassifiedFileTarget}, because the order these
 * branches imply ("POSIX-absolute means remote") is wrong on a POSIX client,
 * whose anchor is POSIX-absolute too.
 *
 * @param request - the two path namespaces and the caller's path.
 * @returns the normalized local path, remote path, and workspace-relative path;
 * `undefined` when the path is local-only and must be served from this machine.
 * @throws when a relative path escapes the local workspace anchor.
 */
export function resolveRemoteFileTarget(request: RemotePathRequest): RemoteFileTarget | undefined {
  const { localPath, remotePath } = request
  const anchor = localPath.resolve(request.workspaceRoot)
  const remoteRoot = remotePath.resolve(request.remoteRoot)
  const localContains = (root: string, value: string): boolean => contains(root, value, localPath)
  const remoteContains = (root: string, value: string): boolean => contains(root, value, remotePath)

  if (remotePath.isAbsolute(request.path)) {
    const candidate = remotePath.resolve(request.path)
    if (remoteContains(remoteRoot, candidate)) {
      const relative = remotePath.relative(remoteRoot, candidate)
      return {
        hostId: request.hostId,
        localPath: relative === '' ? anchor : localPath.resolve(anchor, relative),
        remotePath: candidate,
        relativePath: relative,
        workspaceRoot: anchor,
      }
    }
  }

  const candidate = localPath.isAbsolute(request.path)
    ? localPath.resolve(request.path)
    : localPath.resolve(anchor, request.path)
  if (localContains(anchor, candidate)) {
    const relative = localPath.relative(anchor, candidate)
    const remoteRelative = relative.split(localPath.sep).join('/')
    return {
      hostId: request.hostId,
      localPath: candidate,
      remotePath: relative === '' ? remoteRoot : remotePath.join(remoteRoot, remoteRelative),
      relativePath: remoteRelative,
      workspaceRoot: anchor,
    }
  }

  // Remote transcript links and editor paths are not confined to the
  // workspace root. A mirrored workspace identifies the host; an absolute
  // path is then read by that host's agent rather than the local filesystem.
  if (remotePath.isAbsolute(request.path)) {
    return {
      hostId: request.hostId,
      localPath: request.path,
      remotePath: request.path,
      relativePath: request.path,
      workspaceRoot: anchor,
    }
  }

  // A path only this machine can spell (`C:\…`, `\\server\share\…`) is a local
  // path: no POSIX remote root can contain it, and forwarding it to the agent
  // would name a file the remote does not have. Answering "local-only" lets the
  // caller read it from disk — the Desktop composer references picked files by
  // local path, so a mirrored Session's transcript legitimately holds them.
  // This stays after the anchor test above, which is what still maps a local
  // path *inside* the mirror to the remote checkout.
  if (localPath.isAbsolute(request.path)) return undefined

  throw Object.assign(
    new Error(`remote file path is outside the mirrored workspace: ${request.path}`),
    { code: 'workspace-file/not-found' },
  )
}

/** Whether {@link value} is {@link root} or one of its descendants. */
function contains(root: string, value: string, pathApi: PathApi): boolean {
  const relative = pathApi.relative(root, value)
  return relative === ''
    || (!pathApi.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`))
}
