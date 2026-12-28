/**
 * The agent-side search bridge forwards to the remote Host's own rc.1
 * `workspaceFiles.search`; it must not keep a reduced second implementation.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { searchFiles } from '../src/search.ts'

describe('workspace search bridge', () => {
  it('forwards the root, query, exclusions and switches to the host search', async () => {
    const captured: any[] = []
    const ctx = {
      get(name: string) {
        if (name !== 'workspaceFiles') return undefined
        return {
          async search(scope: unknown, location: unknown, request: unknown, signal?: AbortSignal) {
            captured.push({ scope, location, request, signal })
            return {
              matches: [{ path: 'src/main.ts', type: 'file' as const }],
              truncated: false,
              incomplete: false,
            }
          },
        }
      },
    }
    const controller = new AbortController()
    const result = await searchFiles(
      ctx as never,
      '/srv/repo',
      { query: 'src/main', excludedPaths: ['dist'], includeHidden: true, respectGitignore: true },
      controller.signal,
    )
    assert.deepEqual(result.matches, [{ path: 'src/main.ts', type: 'file' }])
    assert.equal(captured.length, 1)
    assert.deepEqual(captured[0]?.scope, {
      sessionId: 'waypoint-agent',
      roots: [{ host: { kind: 'local' }, rootDir: '/srv/repo' }],
    })
    assert.deepEqual(captured[0]?.location, { path: '/srv/repo' })
    assert.deepEqual(captured[0]?.request, {
      query: 'src/main',
      excludedPaths: ['dist'],
      includeHidden: true,
      respectGitignore: true,
    })
    assert.equal(captured[0]?.signal, controller.signal)
  })

  it('defaults omitted switches and exclusions to the stock request shape', async () => {
    let seen: unknown
    const ctx = {
      get: () => ({
        async search(_scope: unknown, _location: unknown, request: unknown) {
          seen = request
          return { matches: [], truncated: false, incomplete: false }
        },
      }),
    }
    await searchFiles(ctx as never, '/srv/repo', { query: 'x' })
    assert.deepEqual(seen, { query: 'x', excludedPaths: [], includeHidden: false, respectGitignore: false })
  })

  it('refuses a host without the native search service instead of walking a subset', async () => {
    await assert.rejects(
      () => searchFiles({ get: () => undefined } as never, '/srv/repo', { query: 'x' }),
      (error: any) => error.code === 'workspace-file/search-failed',
    )
  })

  it('preserves rc5 search codes and translates a bad request', async () => {
    const failing = (code: string) => ({
      get: () => ({ search: async () => { throw Object.assign(new Error('boom'), { code }) } }),
    })
    await assert.rejects(
      () => searchFiles(failing('workspace-file/not-found') as never, '/srv/repo', { query: 'x' }),
      (error: any) => error.code === 'workspace-file/not-found',
    )
    await assert.rejects(
      () => searchFiles(failing('gateway/bad-request') as never, '/srv/repo', { query: 'x' }),
      (error: any) => error.code === 'request/invalid',
    )
    await assert.rejects(
      () => searchFiles(failing('unexpected') as never, '/srv/repo', { query: 'x' }),
      (error: any) => error.code === 'workspace-file/search-failed',
    )
  })
})
