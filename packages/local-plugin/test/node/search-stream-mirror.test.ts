/**
 * A mirrored Session's shadow is indexed by the real rc.1 full-text search.
 *
 * rc.1 replaced the unary `session/search` with `session/searchStream`, served
 * by the local `ctx.sessionSearch` provider over the persisted logs. A mirror
 * shadow is built exactly like the local plugin builds it — `sessionData.create`,
 * `Session.fromData`, `sessions.enter/announce`, replay events through
 * `append(type, data, { surfaceOp: 'append' })`, then `sessions.flush` — so the
 * installed JSONL persistence keeps it and the installed SQLite provider indexes
 * it. This test mounts those real services (not doubles) over a temporary
 * store and asserts a query only appearing in the shadow's text is found.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { Session, SessionStore } from '@deepseek-ai/dsh-session-store'
import { SqliteSessionSearch } from '@deepseek-ai/dsh-session-search-sqlite'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { MIRRORED_METHOD_POLICY } from '../../src/remote/surface-manifest.ts'

describe('real rc.1 sessionSearch indexes a mirror shadow', () => {
  it('finds text only present in the shadow built the way the mirror builds it', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-waypoint-search-'))
    const ctx = new Context()
    ctx.logger.warn = () => {}
    const register = ctx.plugin.bind(ctx) as unknown as (plugin: unknown, config?: unknown) => Promise<unknown>
    let detachMirror: (() => void) | undefined
    try {
      await register(JsonlSessionPersistence, { root: join(tmp, 'sessions') })
      await register(PersistedSessionDataService)
      await register(SessionProjectionRegistry)
      await register(SessionStore)
      await register(SqliteSessionSearch, { indexPath: join(tmp, 'index') })
      const search = ctx.sessionSearch as unknown as {
        capabilities(): { enabled: boolean }
        stream(query: unknown, options?: unknown): AsyncIterable<{ type: string; items?: readonly { sessionId: string; match: { field: string; snippet: string } }[] }>
      }
      for (let i = 0; i < 100 && !search.capabilities().enabled; i += 1) await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(search.capabilities().enabled, true, 'the real provider is enabled over the real store')

      const mirrorId = 'session-mirror-search-probe'
      const created = await ctx.sessionData.create(mirrorId as SessionId, { cwd: '/srv/anchor', createdAt: Date.now() })
      const mirror = Session.fromData(created, { mode: 'create' })
      detachMirror = ctx.sessions.enter(mirror)
      ctx.sessions.announce(mirror)
      mirror.append('user/message', {
        id: 'm-mirror-1', role: 'user', source: { kind: 'user' }, time: Date.now(),
        content: [{ type: 'text', text: 'UNIQUEPROBE zephyrquux mirror shadow text' }],
      } as never, { surfaceOp: 'append' })
      await ctx.sessions.flush(mirror)

      // The provider indexes on update; poll the stream until the hit arrives (bounded).
      const query = { query: 'UNIQUEPROBE', origins: [null, 'rewind'], requireCwd: true, limit: 20 }
      let ids: string[] = []
      let fields: string[] = []
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const matches: { sessionId: string; match: { field: string; snippet: string } }[] = []
        for await (const frame of search.stream(query, { signal: new AbortController().signal, preferContentExcerpt: true })) {
          if (frame.type === 'matches' && frame.items !== undefined) matches.push(...frame.items)
        }
        ids = matches.map(item => item.sessionId)
        fields = matches.map(item => item.match.field)
        if (ids.includes(mirrorId)) break
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.ok(ids.includes(mirrorId), `search finds the mirror shadow (got ${JSON.stringify(ids)})`)
      assert.ok(fields.includes('prompt'), `the match names the prompt field (got ${JSON.stringify(fields)})`)
    } finally {
      detachMirror?.()
      await ctx.fiber.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('keeps searchStream as a local delegate, not a remote forward', () => {
    assert.equal(MIRRORED_METHOD_POLICY['session/searchStream'], 'delegate')
    assert.equal('session/search' in MIRRORED_METHOD_POLICY, false)
  })
})
