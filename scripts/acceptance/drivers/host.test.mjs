/**
 * The placeholder key policy for scripted-model runs.
 *
 * @module scripts/acceptance/drivers/host.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixtureModelEnv } from './host.mjs'

test('a scripted-model run replaces the inherited key with the placeholder', () => {
  const env = fixtureModelEnv(true)
  assert.deepEqual(env, { DEEPSEEK_API_KEY: 'wp-acceptance-scripted-key' })
})

test('every other run leaves the provider environment untouched', () => {
  assert.deepEqual(fixtureModelEnv(false), {})
})
