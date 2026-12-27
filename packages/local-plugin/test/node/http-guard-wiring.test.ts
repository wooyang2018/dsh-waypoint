/**
 * The HTTP guard must be installed on a Cordis scope that can authenticate an
 * owner request.
 *
 * On a real rc5 Host `connection.admit()` resolves its `connection.authentication`
 * sub-service through the calling context. Installing the guard directly on the
 * plugin's root scope (or on a child that injected only `webServer`) passed unit
 * doubles that call the listener directly, but every real request made
 * `admitOwner` throw "cannot get property connection.authentication without
 * inject"; the catch fell through to the stock route, so mirrored
 * `/api/session.export`, `/api/session.markdown` and `/timeline/edit` requests
 * were silently served by the local Host instead of being guarded/forwarded.
 *
 * The fix is the `ctx.inject(['webServer', 'connection.authentication'], …)`
 * scope in `src/index.ts`. This test pins that wiring shape so a refactor cannot
 * move the registration back to a scope that only happens to work with doubles.
 *
 * @module test/http-guard-wiring
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const indexSource = readFileSync(join(here, '..', '..', 'src', 'index.ts'), 'utf8')

describe('http guard wiring in src/index.ts', () => {
  it('installs installHttpGuard inside a scope that injects webServer and connection.authentication', () => {
    const marker = "ctx.inject(['webServer', 'connection.authentication'], child => {"
    const at = indexSource.indexOf(marker)
    assert.ok(at >= 0, 'index.ts injects webServer and connection.authentication for the guard')
    const wrapped = indexSource.slice(at, at + 600)
    assert.match(
      wrapped,
      /child\.effect\([\s\S]*installHttpGuard\(child,/u,
      'the guard must be registered through a child scope injecting both webServer and connection.authentication',
    )
    assert.doesNotMatch(
      indexSource.slice(Math.max(0, at - 1200), at),
      /ctx\.effect\(\s*\(\)\s*=>\s*installHttpGuard\(ctx,/u,
      'the guard must not be registered directly on the plugin root scope',
    )
  })
})
