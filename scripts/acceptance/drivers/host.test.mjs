/**
 * The placeholder key policy for scripted-model runs.
 *
 * @module scripts/acceptance/drivers/host.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  fixtureModelEnv,
  initialConnectTimeoutMs,
  isChromiumUnsafePort,
  PROVISIONING_CONNECT_TIMEOUT_MS,
  selectLoopbackPort,
} from './host.mjs'

test('a scripted-model run replaces the inherited key with the placeholder', () => {
  const env = fixtureModelEnv(true)
  assert.deepEqual(env, { DEEPSEEK_API_KEY: 'wp-acceptance-scripted-key' })
})

test('every other run leaves the provider environment untouched', () => {
  assert.deepEqual(fixtureModelEnv(false), {})
})

test('a provisioning first connect gets the same ten-minute budget as its wait step', () => {
  assert.equal(initialConnectTimeoutMs({ autoProvision: true }), PROVISIONING_CONNECT_TIMEOUT_MS)
  assert.equal(PROVISIONING_CONNECT_TIMEOUT_MS, 600_000)
  assert.equal(initialConnectTimeoutMs({ autoProvision: false }), 120_000)
  assert.equal(initialConnectTimeoutMs(undefined), 120_000)
})

test('Chromium-restricted ports are refused before the host binds one', () => {
  assert.equal(isChromiumUnsafePort(5061), true)
  assert.equal(isChromiumUnsafePort(6000), true)
  assert.equal(isChromiumUnsafePort(0), true)
  assert.equal(isChromiumUnsafePort(80), true)
  assert.equal(isChromiumUnsafePort(65_536), true)
  assert.equal(isChromiumUnsafePort(27_901), false)
})

test('the loopback port selector returns a port Chromium will open', async () => {
  const port = await selectLoopbackPort()
  assert.equal(Number.isInteger(port), true)
  assert.equal(isChromiumUnsafePort(port), false)
})
