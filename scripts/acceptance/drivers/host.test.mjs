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
  LOCAL_SCRIPTED_KEY_ENV,
  LOCAL_SCRIPTED_MODEL_ID,
  LOCAL_SCRIPTED_PROVIDER_ID,
  localScriptedProvider,
  PROVISIONING_CONNECT_TIMEOUT_MS,
  selectLoopbackPort,
} from './host.mjs'

test('a scripted-model run replaces the inherited key with the placeholder', () => {
  const env = fixtureModelEnv(true)
  assert.deepEqual(env, {
    DEEPSEEK_API_KEY: 'wp-acceptance-scripted-key',
    ACCEPTANCE_SCRIPTED_MODEL_KEY: 'wp-acceptance-scripted-key',
  })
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

test('the local scripted provider points at loopback and names a placeholder key variable', () => {
  const provider = localScriptedProvider(28_123)
  assert.deepEqual(Object.keys(provider), [LOCAL_SCRIPTED_PROVIDER_ID])
  const profile = /** @type {Record<string, unknown>} */ (provider[LOCAL_SCRIPTED_PROVIDER_ID])
  assert.equal(profile.api, 'anthropic-messages')
  assert.equal(profile.apiKeyEnv, LOCAL_SCRIPTED_KEY_ENV)
  assert.equal(profile.baseURL, 'http://127.0.0.1:28123')
  assert.deepEqual(profile.models, [{ id: LOCAL_SCRIPTED_MODEL_ID, name: 'Acceptance Scripted' }, { id: 'acceptance-scripted-alt', name: 'Acceptance Scripted Alt' }])
})

test('the local scripted provider keeps an adapter-classified failure terminal', () => {
  const profile = /** @type {Record<string, unknown>} */ (localScriptedProvider(28_123)[LOCAL_SCRIPTED_PROVIDER_ID])
  // rc.1 retries TRANSPORT under its default normal policy; this fixture must
  // not, or its first-request partial becomes a completed second-request reply.
  assert.deepEqual(profile.retryPolicy, { mode: 'normal', maxRetries: 0 })
})
