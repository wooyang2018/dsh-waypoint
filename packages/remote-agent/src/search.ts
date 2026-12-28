/**
 * Workspace search served by the remote Host's own `workspaceFiles` service.
 *
 * rc5's search is a ripgrep-backed workspace query with ignore files, hidden
 * paths, VCS exclusions and error codes owned by `@deepseek-ai/dsh-api-workspace-files`.
 * Reimplementing a subset here drifted from that contract, so this bridge only
 * supplies the synthetic workspace scope and forwards the request unchanged.
 *
 * @module dsh-waypoint-agent/search
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  RemoteFileSearchRequest,
  RemoteFileSearchResult,
} from '@dsh-waypoint/protocol'
import { RemoteProtocolError } from '@dsh-waypoint/protocol'

/** The slice of the remote Host's workspace-files service this route calls. */
interface HostWorkspaceFiles {
  search(
    scope: { readonly sessionId: string; readonly roots: readonly unknown[] },
    location: { readonly hostId?: string; readonly path: string },
    request: {
      readonly query: string
      readonly excludedPaths: readonly string[]
      readonly includeHidden: boolean
      readonly respectGitignore: boolean
    },
    signal?: AbortSignal,
  ): Promise<RemoteFileSearchResult>
}

/**
 * Forward one workspace search to the Host's native search implementation.
 *
 * The remote agent holds no mirrored Session identity for this request; rc5's
 * search reads only `scope.workspaceRoot`, which is the root the local adapter
 * already resolved from its mirror. Missing or failed service calls are named
 * errors rather than a reduced walker that would silently disagree with rc5.
 *
 * @param ctx - remote Host context.
 * @param root - absolute remote directory to search.
 * @param request - query, exclusions and ignore switches.
 * @param signal - caller cancellation.
 * @returns the native search result.
 */
export async function searchFiles(
  ctx: Context,
  root: string,
  request: Omit<RemoteFileSearchRequest, 'path'>,
  signal?: AbortSignal,
): Promise<RemoteFileSearchResult> {
  const service = ctx.get('workspaceFiles') as unknown as HostWorkspaceFiles | undefined
  if (typeof service?.search !== 'function') {
    throw new RemoteProtocolError({
      code: 'workspace-file/search-failed',
      message: 'this host composes no workspaceFiles search service',
    })
  }
  try {
    return await service.search(
      { sessionId: 'waypoint-agent', roots: [{ host: { kind: 'local' }, rootDir: root }] },
      { path: root },
      {
        query: request.query,
        excludedPaths: request.excludedPaths ?? [],
        includeHidden: request.includeHidden === true,
        respectGitignore: request.respectGitignore === true,
      },
      signal,
    )
  } catch (error: unknown) {
    if (error instanceof RemoteProtocolError) throw error
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
    const message = error instanceof Error ? error.message : String(error)
    if (code === 'workspace-file/not-found'
      || code === 'workspace-file/not-directory'
      || code === 'workspace-file/outside-workspace'
      || code === 'workspace-file/search-failed') {
      throw new RemoteProtocolError({ code, message, cause: error })
    }
    if (code === 'gateway/bad-request') {
      throw new RemoteProtocolError({ code: 'request/invalid', message, cause: error })
    }
    throw new RemoteProtocolError({
      code: 'workspace-file/search-failed',
      message,
      cause: error,
    })
  }
}
