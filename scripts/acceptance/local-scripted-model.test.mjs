/**
 * The local scripted model endpoint in isolation.
 *
 * These cases pin the protocol shape the local Host depends on: a text turn is
 * one bounded SSE response, an ordered tool chain advances only when the
 * matching `tool_use_id` comes back, and the facts it returns never carry the
 * prompt body or headers.
 *
 * @module scripts/acceptance/local-scripted-model.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LOCAL_SCRIPTED_MODELS, startLocalScriptedModel } from './local-scripted-model.mjs'

/**
 * POST one request body to the endpoint and return the SSE text.
 *
 * @param {number} port
 * @param {string} path
 * @param {Record<string, unknown>} body
 * @returns {Promise<{ status: number, body: string }>}
 */
async function post(port, path, body) {
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.text() }
}

/**
 * A Messages request with an optional list of prior content blocks.
 *
 * @param {Record<string, unknown>[]} [messages]
 * @param {string[]} [tools]
 * @returns {Record<string, unknown>}
 */
function request(messages = [], tools = ['bash', 'remote_hosts_list', 'remote_session_cancel']) {
  return {
    model: 'acceptance-scripted',
    system: 'You are a test model.',
    tools: tools.map(name => ({ name, description: name, input_schema: { type: 'object', properties: {} } })),
    messages: messages.length === 0
      ? [{ role: 'user', content: [{ type: 'text', text: 'WP-LOCAL-ANCHOR list hosts' }] }]
      : messages,
  }
}

test('an ordered tool chain advances on matching tool results and records only structural facts', async () => {
  const endpoint = await startLocalScriptedModel()
  try {
    endpoint.arm({
      anchor: 'WP-LOCAL-ANCHOR',
      title: 'Local title',
      reply: 'WP-LOCAL-DONE',
      toolCalls: [
        {
          toolId: 'toolu_wp_local_1',
          toolName: 'remote_hosts_list',
          toolInput: {},
          resultMustContain: 'acceptance-host',
        },
        {
          toolId: 'toolu_wp_local_2',
          toolName: 'remote_session_cancel',
          toolInput: { hostId: 'h-1', sessionId: 's-1' },
        },
      ],
    })

    const first = await post(endpoint.port, '/v1/messages', request())
    assert.equal(first.status, 200)
    assert.match(first.body, /"type":"tool_use"/u)
    assert.match(first.body, /"name":"remote_hosts_list"/u)
    assert.match(first.body, /"id":"toolu_wp_local_1"/u)

    const afterFirst = endpoint.requests()
    assert.equal(afterFirst.mainRequests, 1)
    assert.equal(afterFirst.remoteTools, 'remote_hosts_list,remote_session_cancel')
    assert.equal(afterFirst.remoteToolCount, 2)
    assert.equal(afterFirst.toolCalls, 1)
    assert.equal(afterFirst.toolResults, 0)

    const second = await post(endpoint.port, '/v1/messages', request([
      { role: 'user', content: [{ type: 'text', text: 'WP-LOCAL-ANCHOR list hosts' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_wp_local_1', name: 'remote_hosts_list', input: {} }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_wp_local_1',
          content: [{ type: 'text', text: '{"hosts":[{"label":"acceptance-host"}]}' }],
        }],
      },
    ]))
    assert.match(second.body, /"name":"remote_session_cancel"/u)
    assert.match(second.body, /"id":"toolu_wp_local_2"/u)

    const third = await post(endpoint.port, '/v1/messages', request([
      { role: 'user', content: [{ type: 'text', text: 'WP-LOCAL-ANCHOR list hosts' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_wp_local_1', name: 'remote_hosts_list', input: {} }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_wp_local_1',
          content: '{"hosts":[{"label":"acceptance-host"}]}',
        }],
      },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_wp_local_2', name: 'remote_session_cancel', input: { hostId: 'h-1', sessionId: 's-1' } }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_wp_local_2', content: '{"accepted":true}' }],
      },
    ]))
    assert.match(third.body, /"text":"WP-LOCAL-DONE"/u)
    assert.match(third.body, /"stop_reason":"end_turn"/u)

    const facts = endpoint.requests()
    assert.equal(facts.mainRequests, 3)
    assert.equal(facts.mainWithAnchor, 3)
    assert.equal(facts.toolCalls, 2)
    assert.equal(facts.toolResults, 2)
    assert.equal(facts.toolResultErrors, 0)
    assert.equal(facts.resultsMatchingExpected, 1)
    assert.equal(facts.expectedResultCount, 1)
    assert.equal(facts.failedTools, '')
    assert.equal(facts.unknownRequests, 0)
  } finally {
    await endpoint.close()
  }
})

test('title requests use the title reply and do not count as main requests', async () => {
  const endpoint = await startLocalScriptedModel()
  try {
    endpoint.arm({ anchor: '', title: 'Local Title', reply: 'WP-REPLY', toolCalls: [] })
    const title = await post(endpoint.port, '/messages', {
      system: 'Create a concise title for an AI coding-assistant session',
      messages: [{ role: 'user', content: 'hello' }],
    })
    assert.match(title.body, /"text":"Local Title"/u)
    const main = await post(endpoint.port, '/messages', {
      system: 'You are a test model.',
      messages: [{ role: 'user', content: 'hello' }],
    })
    assert.match(main.body, /"text":"WP-REPLY"/u)
    const facts = endpoint.requests()
    assert.equal(facts.titleRequests, 1)
    assert.equal(facts.mainRequests, 1)
    assert.equal(facts.toolCalls, 0)
    assert.equal(facts.toolResults, 0)
  } finally {
    await endpoint.close()
  }
})

test('unknown requests are counted without reflecting their content', async () => {
  const endpoint = await startLocalScriptedModel()
  try {
    endpoint.arm({ anchor: '', title: 't', reply: 'r', toolCalls: [] })
    const answer = await post(endpoint.port, '/not-messages', { secret: 'WP-DO-NOT-LEAK' })
    assert.equal(answer.status, 404)
    assert.equal(answer.body, '')
    assert.equal(endpoint.requests().unknownRequests, 1)
  } finally {
    await endpoint.close()
  }
})

test('routes scripted models and request rules without mixing their counters', async () => {
  const endpoint = await startLocalScriptedModel()
  try {
    endpoint.arm({
      anchor: 'ROOT-ANCHOR', title: 'Root title', reply: 'root reply', toolCalls: [],
      models: {
        'acceptance-scripted-alt': { title: 'Alt title', reply: 'alt reply',
          toolCalls: [{ toolId: 'toolu_alt', toolName: 'remote_hosts_list', toolInput: {} }] },
      },
      requests: [{ model: 'acceptance-scripted', anchor: 'SWITCHED', request: 2, script: { reply: 'rule reply', hold: true } }],
    })
    const primary = await post(endpoint.port, '/v1/messages', request([], ['bash']))
    assert.match(primary.body, /"text":"root reply"/u)
    const alt = await post(endpoint.port, '/v1/messages', { ...request(), model: 'acceptance-scripted-alt' })
    assert.match(alt.body, /"name":"remote_hosts_list"/u)
    const title = await post(endpoint.port, '/messages', {
      model: 'acceptance-scripted-alt', system: 'Create a concise title for an AI coding-assistant session',
      messages: [{ role: 'user', content: 'hello' }],
    })
    assert.match(title.body, /"text":"Alt title"/u)
    const switched = post(endpoint.port, '/v1/messages', {
      ...request([{ role: 'user', content: [{ type: 'text', text: 'SWITCHED' }] }], ['bash']),
    })
    while (endpoint.requests().active === 0) await new Promise(resolve => setImmediate(resolve))
    assert.equal(endpoint.requests().active, 1)
    assert.equal(endpoint.release !== undefined && endpoint.abort !== undefined, true)
    const released = await endpoint.release()
    assert.equal(released, 1)
    assert.match((await switched).body, /"text":"rule reply"/u)
    const facts = endpoint.requests()
    assert.equal(facts.mainRequests, 3)
    assert.equal(facts.byModel['acceptance-scripted']?.requests, 2)
    assert.equal(facts.byModel['acceptance-scripted-alt']?.requests, 1)
    assert.equal(facts.byModel['acceptance-scripted-alt']?.titles, 1)
    assert.equal(facts.byModel['acceptance-scripted-alt']?.toolCalls, 1)
    assert.equal(facts.toolResultsByModel['acceptance-scripted-alt'], 0)
    assert.equal(facts.toolNamesByModel['acceptance-scripted-alt'], 'remote_hosts_list,remote_session_cancel')
    assert.equal(facts.toolNamesByModel['acceptance-scripted'], '')
    assert.equal(facts.active, 0)
    assert.equal(facts.byModel['acceptance-scripted']?.aborted, 0)
    assert.equal(JSON.stringify(facts).includes('SWITCHED'), false, 'facts never retain prompt text')
  } finally {
    await endpoint.close()
  }
})

test('a held stream closes as aborted when its provider connection is cut or reset', async () => {
  const endpoint = await startLocalScriptedModel()
  try {
    endpoint.arm({ anchor: '', title: 't', reply: 'held reply', toolCalls: [], hold: true })
    const first = post(endpoint.port, '/v1/messages', request())
    const second = post(endpoint.port, '/v1/messages', request())
    while (endpoint.requests().active < 2) await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(endpoint.requests().heldStreams.map(stream => stream.model), ['acceptance-scripted', 'acceptance-scripted'])
    assert.equal(endpoint.abort('acceptance-scripted-alt'), 0)
    assert.equal(endpoint.abort('acceptance-scripted'), 2)
    // Raw fetch may resolve the opening chunk before the socket is reset; what
    // matters is that neither held stream still counts as active.
    await Promise.allSettled([first, second])
    assert.equal(endpoint.requests().unknownRequests, 0)
    // DSH reports the broken connection, not a successful end_turn, and releases
    // the scripted model's held slot. The default arm's own abort is the transport.
    const facts = endpoint.requests()
    assert.equal(facts.active, 0)
    assert.equal(facts.byModel['acceptance-scripted']?.aborted, 2)
    assert.equal(facts.byModel['acceptance-scripted']?.held, 0)
  } finally {
    await endpoint.close()
  }
})

test('an armored held tool call streams before release and interrupted transport becomes aborted, never completed', async () => {
  const endpoint = await startLocalScriptedModel()
  try {
    endpoint.arm({
      anchor: 'WP-HELD-TOOL', title: 'title', reply: 'default',
      toolCalls: [{ toolId: 'toolu_paused_first', toolName: 'subagent', toolInput: { prompt: 'fixture' } }],
      requests: [{
        model: 'acceptance-scripted-alt', anchor: 'CONTINUE-MARKER',
        script: { hold: true, reply: 'final', toolCalls: [] },
      }],
    })
    const ordinary = await post(endpoint.port, '/v1/messages', request())
    assert.match(ordinary.body, /"name":"subagent"/u)
    assert.match(ordinary.body, /"type":"input_json_delta"/u)
    const held = post(endpoint.port, '/v1/messages', {
      ...request([{ role: 'user', content: [{ type: 'text', text: 'CONTINUE-MARKER' }] }]),
      model: 'acceptance-scripted-alt',
    })
    while (endpoint.requests().active !== 1) await new Promise(resolve => setImmediate(resolve))
    const facts = endpoint.requests()
    assert.equal(facts.byModel['acceptance-scripted-alt']?.held, 1)
    assert.equal(facts.byModel['acceptance-scripted']?.completed, 1)
    assert.equal(endpoint.abort('acceptance-scripted'), 0, 'abort must not hit another model turn')
    assert.equal(endpoint.abort('acceptance-scripted-alt'), 1)
    await Promise.allSettled([held])
    assert.equal(endpoint.requests().active, 0)
    assert.equal(endpoint.requests().byModel['acceptance-scripted-alt']?.completed, 0)
    assert.equal(endpoint.requests().byModel['acceptance-scripted-alt']?.aborted, 1)
  } finally {
    await endpoint.close()
  }
})

test('a partial main request ends without a terminal event and the next main request gets the reply', async () => {
  const endpoint = await startLocalScriptedModel()
  try {
    endpoint.arm({ anchor: '', title: 't', reply: 'WP-REPLY-AFTER-PARTIAL', partial: 'WP-PARTIAL-CHUNK', toolCalls: [] })
    const first = await post(endpoint.port, '/v1/messages', request())
    assert.equal(first.status, 200)
    assert.match(first.body, /WP-PARTIAL-CHUNK/u)
    assert.equal(first.body.includes('message_stop'), false)
    assert.equal(first.body.includes('message_delta'), false)
    const second = await post(endpoint.port, '/v1/messages', request())
    assert.match(second.body, /WP-REPLY-AFTER-PARTIAL/u)
    assert.match(second.body, /message_stop/u)
    const facts = endpoint.requests()
    assert.equal(facts.mainRequests, 2)
    assert.equal(facts.byModel['acceptance-scripted']?.aborted, 1)
    assert.equal(facts.byModel['acceptance-scripted']?.completed, 1)
  } finally {
    await endpoint.close()
  }
})

test('both model listing paths answer the provider catalog without counting as model turns', async () => {
  const endpoint = await startLocalScriptedModel()
  try {
    endpoint.arm({ anchor: '', title: 't', reply: 'r', toolCalls: [] })
    for (const path of ['/v1/models', '/models']) {
      const response = await fetch(`http://127.0.0.1:${String(endpoint.port)}${path}?limit=1000`)
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { data: LOCAL_SCRIPTED_MODELS.map(model => ({ ...model })) })
    }
    const facts = endpoint.requests()
    assert.equal(facts.listingRequests, 2)
    assert.equal(facts.mainRequests, 0)
    assert.equal(facts.titleRequests, 0)
    assert.equal(facts.unknownRequests, 0)
    assert.deepEqual(facts.unknownRoutes, [])
  } finally {
    await endpoint.close()
  }
})

test('an unknown route is counted and its cleaned method and path are reported once', async () => {
  const endpoint = await startLocalScriptedModel()
  try {
    endpoint.arm({ anchor: '', title: 't', reply: 'r', toolCalls: [] })
    const first = await fetch(`http://127.0.0.1:${String(endpoint.port)}/v1/messages/unknown?secret=WP-QUERY-SECRET`, { method: 'GET' })
    assert.equal(first.status, 404)
    await fetch(`http://127.0.0.1:${String(endpoint.port)}/v1/messages/unknown?again=1`, { method: 'GET' })
    const facts = endpoint.requests()
    assert.equal(facts.unknownRequests, 2)
    assert.deepEqual(facts.unknownRoutes, ['GET /v1/messages/unknown'])
    assert.equal(JSON.stringify(facts).includes('WP-QUERY-SECRET'), false)
  } finally {
    await endpoint.close()
  }
})
