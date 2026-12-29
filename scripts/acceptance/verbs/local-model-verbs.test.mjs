/**
 * The local scripted model's `toolUse` shorthand decoding.
 *
 * The bash-omitted-description scenario moved from the remote fixture, whose
 * `toolName` default was `bash`, to this local fixture, whose default is
 * `remote_hosts_list`. The missing explicit tool name turned the bash call into
 * a `remote_hosts_list` call with a command argument. These cases pin the two
 * halves of the fix: a shell-command shorthand must name its tool, and a named
 * shorthand still decodes to the intended call.
 *
 * @module scripts/acceptance/verbs/local-model-verbs.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { LOCAL_MODEL_VERBS } from './local-model-verbs.mjs'

/**
 * A minimal VerbContext whose local model records the armed script.
 *
 * @param {Record<string, unknown>} args
 * @returns {{ context: Record<string, unknown>, armed: Array<Record<string, unknown>> }}
 */
function contextWith(args) {
  /** @type {Array<Record<string, unknown>>} */
  const armed = []
  const endpoint = {
    port: 28123,
    /** @param {Record<string, unknown>} config */
    arm(config) { armed.push(config) },
    requests() { return { mainRequests: 0, toolResults: 0 } },
    release: async () => 0,
    abort() { return 0 },
  }
  const context = /** @type {Record<string, unknown>} */ ({
    step: 'step2',
    destination: 'native3',
    facts: {},
    state: {},
    requirements: {},
    checks: [],
    args,
    scratch: {},
    localModel: endpoint,
    api: undefined,
    page: undefined,
    outDir: '.',
  })
  return { context, armed }
}

test('a toolUse shorthand with toolCommand needs an explicit toolName', async () => {
  const { context } = contextWith({
    title: 'Bash omitted description',
    reply: 'WP-BASH-OMITTED-DONE',
    toolUse: true,
    toolId: 'toolu_wp_omitted_description',
    toolCommand: 'printf WP-BASH-OMITTED-OK',
    anchor: 'Run the instrumented remote bash call without a description.',
  })
  const start = LOCAL_MODEL_VERBS['model.start-local-scripted']
  assert.ok(start !== undefined)
  await assert.rejects(
    async () => await start(/** @type {import('./verbs.mjs').VerbContext} */ (context)),
    /toolCommand.*needs an explicit `toolName`/u,
  )
})

test('an explicit bash toolName keeps the toolCommand shorthand a bash call without description', async () => {
  const { context, armed } = contextWith({
    title: 'Bash omitted description',
    reply: 'WP-BASH-OMITTED-DONE',
    toolUse: true,
    toolId: 'toolu_wp_omitted_description',
    toolName: 'bash',
    toolCommand: 'printf WP-BASH-OMITTED-OK',
    anchor: 'Run the instrumented remote bash call without a description.',
  })
  const start = LOCAL_MODEL_VERBS['model.start-local-scripted']
  assert.ok(start !== undefined)
  const result = await start(/** @type {import('./verbs.mjs').VerbContext} */ (context))
  assert.equal(result.ready, true)
  assert.equal(armed.length, 1)
  assert.deepEqual(armed[0]?.toolCalls, [{
    toolId: 'toolu_wp_omitted_description',
    toolName: 'bash',
    toolInput: { command: 'printf WP-BASH-OMITTED-OK' },
  }])
})
