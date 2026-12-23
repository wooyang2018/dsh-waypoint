/**
 * The throwaway remote cleanup is narrow on purpose: it may only stop processes
 * and remove directories this run provisioned for itself.
 *
 * @module scripts/acceptance/remote-cleanup.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanupThrowawayScript, throwawayRemoteRoot } from './remote-cleanup.mjs'

test('only an autoProvision run with a /tmp/waypoint-* home owns a throwaway root', () => {
  assert.equal(
    throwawayRemoteRoot({
      pluginConfig: { autoProvision: true, remoteDshHome: '/tmp/waypoint-question/dsh-home' },
    }),
    '/tmp/waypoint-question',
  )
  assert.equal(
    throwawayRemoteRoot({
      pluginConfig: { autoProvision: true, remoteDshHome: '/tmp/waypoint-lock/dsh-home' },
    }),
    '/tmp/waypoint-lock',
  )
})

test('a pre-provisioned home, a production home, and traversal are never cleaned', () => {
  assert.equal(
    throwawayRemoteRoot({
      pluginConfig: { autoProvision: false, remoteDshHome: '/tmp/waypoint-question/dsh-home' },
    }),
    undefined,
  )
  assert.equal(
    throwawayRemoteRoot({
      pluginConfig: { autoProvision: true, remoteDshHome: '/data/home/user00/.dsh' },
    }),
    undefined,
  )
  assert.equal(
    throwawayRemoteRoot({
      pluginConfig: { autoProvision: true, remoteDshHome: '/tmp/waypoint-question/../production' },
    }),
    undefined,
  )
  assert.equal(
    throwawayRemoteRoot({
      pluginConfig: { autoProvision: true, remoteDshHome: '/tmp/other/dsh-home' },
    }),
    undefined,
  )
})

test('the cleanup script refuses a path outside the throwaway namespace', () => {
  assert.throws(() => cleanupThrowawayScript('/tmp/other'), /refusing to clean/u)
  assert.throws(() => cleanupThrowawayScript('/data/home/user00/.dsh'), /refusing to clean/u)
  assert.throws(() => cleanupThrowawayScript('/tmp/waypoint-question/../production'), /refusing to clean/u)
})

test('the cleanup script stops only this root and removes it', () => {
  const script = cleanupThrowawayScript('/tmp/waypoint-question')
  assert.match(script, /ROOT="\/tmp\/waypoint-question"/u)
  assert.match(script, /case "\$h" in "\$ROOT"\/\*\)/u, 'dsh web processes are selected by DSH_HOME under the root')
  assert.match(script, /pgrep -f "\$ROOT\/"/u, 'a fault stand-in running from the root is also stopped')
  assert.match(script, /kill -TERM "\$p"/u)
  assert.match(script, /kill -KILL "\$p"/u)
  assert.match(script, /rm -rf -- "\$ROOT"/u)
  assert.match(script, /echo "remaining=\$REMAINING"/u)
  assert.match(script, /echo "removed=\$REMOVED"/u)
})
