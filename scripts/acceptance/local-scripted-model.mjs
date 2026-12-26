/**
 * An in-process scripted Messages endpoint for the throwaway local Host.
 *
 * The remote fixture (`verbs/model-fixture-verbs.mjs`) proves the tools of a
 * mirrored Session. The thirteen `remote_*` tools live on the *local* Host
 * instead, so proving that a model really calls one needs a model endpoint the
 * local DSH can reach on loopback. This server fills that role without a
 * provider credential, an external process, or a platform-specific runtime:
 * it is Node's own HTTP server, speaking the same Anthropic Messages SSE subset
 * the remote fixture already speaks.
 *
 * It records only structural facts — request counts, the `remote_*` names in
 * the request, and whether a matching tool result succeeded or contained the
 * configured marker. Headers, keys, prompts and full tool results are not kept.
 *
 * @module scripts/acceptance/local-scripted-model
 */
import { createServer } from 'node:http'

/**
 * One tool call the scripted model should make, in order.
 *
 * @typedef {object} ScriptedToolCall
 * @property {string} toolId Expected `tool_use_id` on the returned result.
 * @property {string} toolName Tool name the model returns.
 * @property {Record<string, unknown>} toolInput Arguments the model returns.
 * @property {string} [resultMustContain] Substring the matching result must contain.
 */

/**
 * What one arm of the endpoint should do.
 *
 * @typedef {object} ScriptedConfig
 * @property {string} anchor Text whose presence marks a request as the run's own.
 * @property {string} title Reply for DSH's session-title request.
 * @property {string} reply Final assistant reply once every tool call has a result.
 * @property {readonly ScriptedToolCall[]} toolCalls Ordered tool calls; empty means reply immediately.
 * @property {string} [partial] When non-empty, the first main request streams this text and then closes without a finish event.
 * @property {boolean} [warmup] When true, the first main request receives a plain completion before any tool call.
 */

/** @returns {ScriptedConfig} */
function emptyConfig() {
  return {
    anchor: '',
    title: 'WP Local Scripted',
    reply: 'WP-LOCAL-SCRIPTED-DONE',
    toolCalls: [],
    partial: '',
    warmup: false,
  }
}

/**
 * Pull the text out of a tool_result block's `content`.
 *
 * Anthropic Messages accepts a string or an array of content blocks; DSH uses
 * both shapes across versions, so accept both and ignore anything else.
 *
 * @param {unknown} content
 * @returns {string}
 */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && /** @type {{ type?: unknown }} */ (block).type === 'text') {
      const text = /** @type {{ text?: unknown }} */ (block).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n')
}

/**
 * Every tool_result block in the message history of one request body.
 *
 * @param {unknown} body
 * @returns {{ toolUseId: string, isError: boolean, text: string }[]}
 */
function toolResultsOf(body) {
  if (body === null || typeof body !== 'object') return []
  const messages = /** @type {{ messages?: unknown }} */ (body).messages
  if (!Array.isArray(messages)) return []
  const found = []
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const content = /** @type {{ content?: unknown }} */ (message).content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      const typed = /** @type {{ type?: unknown, tool_use_id?: unknown, is_error?: unknown, content?: unknown }} */ (block)
      if (typed.type !== 'tool_result' || typeof typed.tool_use_id !== 'string') continue
      found.push({
        toolUseId: typed.tool_use_id,
        isError: typed.is_error === true,
        text: textOfContent(typed.content),
      })
    }
  }
  return found
}

/**
 * Whether the request is DSH's session-title generation call.
 *
 * @param {Record<string, unknown>} body
 * @param {string} serialized
 * @returns {boolean}
 */
function isTitleRequest(body, serialized) {
  const system = typeof body.system === 'string' ? body.system : ''
  return system.includes('Create a concise title for an AI coding-assistant session')
    || serialized.includes('Generate the session title from this JSON array of human messages')
}

/**
 * The `remote_*` tool names a model request offered, sorted for an exact comparison.
 *
 * @param {Record<string, unknown>} body
 * @returns {string[]}
 */
function remoteToolNames(body) {
  const tools = body.tools
  if (!Array.isArray(tools)) return []
  const names = []
  for (const tool of tools) {
    if (tool === null || typeof tool !== 'object') continue
    const name = /** @type {{ name?: unknown }} */ (tool).name
    if (typeof name === 'string' && name.startsWith('remote_')) names.push(name)
  }
  return names.sort()
}

/**
 * Write one SSE event and flush it.
 *
 * @param {import('node:http').ServerResponse} response
 * @param {string} event
 * @param {Record<string, unknown>} fields
 * @returns {void}
 */
function writeEvent(response, event, fields) {
  response.write(`event: ${event}\ndata: ${JSON.stringify({ ...fields, type: event })}\n\n`)
}

/**
 * Begin an SSE response with the same headers the remote fixture uses.
 *
 * @param {import('node:http').ServerResponse} response
 * @returns {void}
 */
function begin(response) {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'close',
  })
}

/**
 * Send one complete text message.
 *
 * @param {import('node:http').ServerResponse} response
 * @param {string} text
 * @returns {void}
 */
function complete(response, text) {
  begin(response)
  writeEvent(response, 'message_start', { message: { usage: { input_tokens: 12, output_tokens: 0 } } })
  writeEvent(response, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  writeEvent(response, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
  writeEvent(response, 'content_block_stop', { index: 0 })
  writeEvent(response, 'message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })
  writeEvent(response, 'message_stop', {})
  response.end()
}

/**
 * Stream partial text and close without a finish event, so DSH reports STREAM_CLOSED.
 *
 * @param {import('node:http').ServerResponse} response
 * @param {string} text
 * @returns {void}
 */
function failAfterPartial(response, text) {
  begin(response)
  writeEvent(response, 'message_start', { message: { usage: { input_tokens: 12, output_tokens: 0 } } })
  writeEvent(response, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  writeEvent(response, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
  writeEvent(response, 'content_block_stop', { index: 0 })
  response.end()
}

/**
 * Send one complete tool_use message.
 *
 * @param {import('node:http').ServerResponse} response
 * @param {ScriptedToolCall} call
 * @returns {void}
 */
function toolUse(response, call) {
  begin(response)
  writeEvent(response, 'message_start', { message: { usage: { input_tokens: 12, output_tokens: 0 } } })
  writeEvent(response, 'content_block_start', {
    index: 0,
    content_block: { type: 'tool_use', id: call.toolId, name: call.toolName, input: {} },
  })
  // Anthropic streams tool arguments as a JSON delta after the block opens.
  // The Messages adapter behind `api: anthropic-messages` reads that delta; an
  // input object only in content_block_start was ignored and every call arrived
  // with no arguments.
  writeEvent(response, 'content_block_delta', {
    index: 0,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.toolInput) },
  })
  writeEvent(response, 'content_block_stop', { index: 0 })
  writeEvent(response, 'message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } })
  writeEvent(response, 'message_stop', {})
  response.end()
}

/**
 * @typedef {object} LocalScriptedModel
 * @property {number} port Loopback port the endpoint is bound to.
 * @property {(config: ScriptedConfig) => void} arm Replace the script and clear the facts.
 * @property {() => Record<string, unknown>} requests Return the structured request facts.
 * @property {() => Promise<void>} close Stop listening and release the port.
 */

/**
 * Start the scripted endpoint on an ephemeral loopback port.
 *
 * @returns {Promise<LocalScriptedModel>}
 */
export async function startLocalScriptedModel() {
  /** @type {ScriptedConfig} */
  let config = emptyConfig()
  let mainRequests = 0
  let titleRequests = 0
  let unknownRequests = 0
  let mainWithAnchor = 0
  /** @type {{ toolId: string, toolName: string, isError: boolean, matchesExpected: boolean, hasExpectation: boolean }[]} */
  let resultFacts = []
  /** @type {Set<string>} */
  let seenResultIds = new Set()
  /** @type {string[]} */
  let latestRemoteTools = []
  let sentCalls = 0

  /**
   * @param {Record<string, unknown>} body
   * @param {import('node:http').ServerResponse} response
   * @returns {void}
   */
  const handleMain = (body, response) => {
    mainRequests += 1
    const serialized = JSON.stringify(body)
    if (config.anchor !== '' && serialized.includes(config.anchor)) mainWithAnchor += 1
    latestRemoteTools = remoteToolNames(body)
    const incoming = toolResultsOf(body)
    for (const result of incoming) {
      if (seenResultIds.has(result.toolUseId)) continue
      const call = config.toolCalls.find(candidate => candidate.toolId === result.toolUseId)
      if (call === undefined) continue
      seenResultIds.add(result.toolUseId)
      const hasExpectation = typeof call.resultMustContain === 'string' && call.resultMustContain !== ''
      resultFacts.push({
        toolId: call.toolId,
        toolName: call.toolName,
        isError: result.isError,
        matchesExpected: !hasExpectation || result.text.includes(call.resultMustContain ?? ''),
        hasExpectation,
      })
    }
    if (config.warmup && mainRequests === 1) {
      complete(response, 'WP-WARMUP-READY')
      return
    }
    if (typeof config.partial === 'string' && config.partial !== '' && mainRequests === 1) {
      failAfterPartial(response, config.partial)
      return
    }
    const next = config.toolCalls[resultFacts.length]
    if (config.toolCalls.length > 0 && next !== undefined) {
      sentCalls = Math.max(sentCalls, resultFacts.length + 1)
      toolUse(response, next)
      return
    }
    complete(response, config.reply)
  }

  const server = createServer((request, response) => {
    const path = (request.url ?? '').split('?', 1)[0]
    if (request.method !== 'POST' || (path !== '/v1/messages' && path !== '/messages')) {
      unknownRequests += 1
      response.writeHead(404, { 'Content-Length': '0' })
      response.end()
      return
    }
    /** @type {Buffer[]} */
    const chunks = []
    request.on('data', chunk => { chunks.push(chunk) })
    request.on('end', () => {
      /** @type {Record<string, unknown>} */
      let body = {}
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = /** @type {Record<string, unknown>} */ (parsed)
        }
      } catch {
        // A malformed request is answered as an empty main request, not logged.
      }
      const serialized = JSON.stringify(body)
      if (isTitleRequest(body, serialized)) {
        titleRequests += 1
        complete(response, config.title)
        return
      }
      try {
        handleMain(body, response)
      } catch {
        response.writeHead(500, { 'Content-Type': 'text/plain' })
        response.end('scripted endpoint failed')
      }
    })
    request.on('error', () => {
      response.writeHead(400, { 'Content-Length': '0' })
      response.end()
    })
  })

  await new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart)
    server.listen(0, '127.0.0.1', () => resolveStart(undefined))
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0

  return {
    port,
    arm(next) {
      config = {
        anchor: String(next.anchor ?? ''),
        title: String(next.title ?? 'WP Local Scripted'),
        reply: String(next.reply ?? 'WP-LOCAL-SCRIPTED-DONE'),
        toolCalls: next.toolCalls.map(call => ({
          toolId: String(call.toolId),
          toolName: String(call.toolName),
          toolInput: call.toolInput !== null && typeof call.toolInput === 'object' && !Array.isArray(call.toolInput)
            ? call.toolInput
            : {},
          ...typeof call.resultMustContain === 'string' && call.resultMustContain !== ''
            ? { resultMustContain: call.resultMustContain }
            : {},
        })),
        partial: typeof next.partial === 'string' ? next.partial : '',
        warmup: next.warmup === true,
      }
      mainRequests = 0
      titleRequests = 0
      unknownRequests = 0
      mainWithAnchor = 0
      resultFacts = []
      seenResultIds = new Set()
      latestRemoteTools = []
      sentCalls = 0
    },
    requests() {
      const expected = config.toolCalls.filter(call => typeof call.resultMustContain === 'string' && call.resultMustContain !== '')
      return {
        mainRequests,
        titleRequests,
        unknownRequests,
        mainWithAnchor,
        remoteTools: latestRemoteTools.join(','),
        remoteToolCount: latestRemoteTools.length,
        toolCalls: sentCalls,
        toolResults: resultFacts.length,
        toolResultRequests: resultFacts.length,
        toolResultErrors: resultFacts.filter(result => result.isError).length,
        resultsMatchingExpected: resultFacts.filter(result => result.hasExpectation && result.matchesExpected).length,
        expectedResultCount: expected.length,
        failedTools: resultFacts.filter(result => result.isError).map(result => result.toolName).join(','),
      }
    },
    async close() {
      await new Promise(resolveClose => {
        server.closeAllConnections?.()
        server.close(() => resolveClose(undefined))
      })
    },
  }
}
