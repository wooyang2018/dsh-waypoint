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
import { startLocalScriptedModel } from './local-scripted-model.mjs'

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
