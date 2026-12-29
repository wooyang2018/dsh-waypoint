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
 * The models the acceptance provider advertises, shared with the profile the
 * driver writes so a model-listing response cannot drift from it.
 *
 * @type {readonly { id: string, name: string }[]}
 */
export const LOCAL_SCRIPTED_MODELS = Object.freeze([
  Object.freeze({ id: 'acceptance-scripted', name: 'Acceptance Scripted' }),
  Object.freeze({ id: 'acceptance-scripted-alt', name: 'Acceptance Scripted Alt' }),
])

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
 * @property {string} [partial] When non-empty, the first main request streams this text and then closes without a terminal event.
 * @property {boolean} [warmup] When true, the first main request receives a plain completion before any tool call.
 * @property {boolean} [hold] Open the SSE stream without finishing it until release or abort.
 * @property {Record<string, Partial<ScriptedConfig>>} [models] Per-model scripts layered over this arm.
 * @property {readonly ScriptedRequestRule[]} [requests] Per-request scripts selected after model configuration.
 */

/**
 * Select a script by public request facts, never by storing the prompt itself.
 * The endpoint only evaluates these matchers while a request is being served.
 * @typedef {{ model?: string, anchor?: string, request?: number, afterToolResult?: boolean, script: Partial<ScriptedConfig> }} ScriptedRequestRule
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
    hold: false,
    models: {},
    requests: [],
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
 * @returns {{ toolUseId?: string, isError: boolean, text: string }[]}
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
 * Stream partial text and close without a terminal event. How DSH classifies
 * that broken stream is the adapter's decision (0.4.0-rc.1 reports TRANSPORT
 * for pi-ai's "Anthropic stream ended before message_stop"), not this fixture's.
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
 * @property {() => LocalScriptedFacts} requests Return the structured request facts.
 * @property {() => Promise<number>} release Finish held streams with the final scripted reply.
 * @property {(model?: string) => number} abort Close held streams without completing their reply.
 * @property {() => Promise<void>} close Stop listening and release the port.
 */

/**
 * Structural facts retained by the scripted endpoint. Model totals include title calls; active counts only held main turns.
 * @typedef {object} LocalScriptedFacts
 * @property {number} mainRequests
 * @property {number} titleRequests
 * @property {number} unknownRequests
 * @property {number} listingRequests
 * @property {string[]} unknownRoutes
 * @property {number} mainWithAnchor
 * @property {string} remoteTools
 * @property {number} remoteToolCount
 * @property {number} toolCalls
 * @property {number} toolResults
 * @property {number} toolResultRequests
 * @property {number} toolResultErrors
 * @property {number} resultsMatchingExpected
 * @property {number} expectedResultCount
 * @property {string} failedTools
 * @property {Record<string, { requests: number, titles: number, toolCalls: number, toolResults: number, completed: number, aborted: number, held: number, tools: string }>} byModel
 * @property {Record<string, string>} toolNamesByModel
 * @property {Record<string, number>} toolResultsByModel
 * @property {Record<string, number>} toolCallsByModel
 * @property {{ key: string, model: string, toolCalls: number, toolResults: number }[]} heldStreams
 * @property {number} active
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
  let listingRequests = 0
  /** @type {string[]} */
  let unknownRoutes = []
  let mainWithAnchor = 0
  /** @type {{ toolId: string, toolName: string, isError: boolean, matchesExpected: boolean, hasExpectation: boolean }[]} */
  let resultFacts = []
  /** @type {Set<string>} */
  let seenResultIds = new Set()
  /** @type {string[]} */
  let latestRemoteTools = []
  let sentCalls = 0
  /** @param {Partial<ScriptedConfig>} next @returns {ScriptedConfig} */
  const scriptFrom = next => ({
    anchor: String(next.anchor ?? ''),
    title: String(next.title ?? 'WP Local Scripted'),
    reply: String(next.reply ?? 'WP-LOCAL-SCRIPTED-DONE'),
    toolCalls: (next.toolCalls ?? []).map(call => ({
      toolId: String(call.toolId),
      toolName: String(call.toolName),
      toolInput: call.toolInput !== null && typeof call.toolInput === 'object' && !Array.isArray(call.toolInput)
        ? call.toolInput : {},
      ...typeof call.resultMustContain === 'string' && call.resultMustContain !== ''
        ? { resultMustContain: call.resultMustContain } : {},
    })),
    partial: typeof next.partial === 'string' ? next.partial : '',
    warmup: next.warmup === true,
    hold: next.hold === true,
    models: next.models ?? {},
    requests: next.requests ?? [],
  })
  /** @type {Record<string, { requests: number, titles: number, toolCalls: number, toolResults: number, completed: number, aborted: number, held: number, active: number, seen: Set<string>, tools: string[] }>} */
  let byModel = {}
  /** @type {Map<string, { key: string, model: string, script: ScriptedConfig, response: import('node:http').ServerResponse, toolCalls: number, toolResults: number }>} */
  let held = new Map()
  let heldSeq = 0
  /** @param {string} model @returns {NonNullable<typeof byModel[string]>} */
  const modelState = model => {
    const id = model === '' ? 'unknown' : model
    let state = byModel[id]
    if (state === undefined) {
      state = { requests: 0, titles: 0, toolCalls: 0, toolResults: 0, completed: 0, aborted: 0, held: 0, active: 0, seen: new Set(), tools: [] }
      byModel[id] = state
    }
    return state
  }
  /** Merge one model's arm with an optional request selector. @param {ScriptedConfig} base @param {Partial<ScriptedConfig>} [layer] */
  const scriptFor = (base, layer) => {
    const next = layer ?? {}
    const merged = scriptFrom({ ...base, ...next })
    merged.models = base.models
    merged.requests = base.requests
    return merged
  }
  /** @param {Record<string, unknown>} body @param {import('node:http').ServerResponse} response */
  const handleMain = (body, response) => {
    const model = typeof body.model === 'string' ? body.model : ''
    const state = modelState(model)
    const serialized = JSON.stringify(body)
    const requestNumber = state.requests + 1
    const hasToolResult = toolResultsOf(body).length > 0
    const configForModel = scriptFor(config, config.models?.[model] ?? {})
    const rule = (config.requests ?? []).find(candidate =>
      (candidate.model === undefined || candidate.model === model)
      && (candidate.anchor === undefined || serialized.includes(candidate.anchor))
      && (candidate.request === undefined || candidate.request === requestNumber)
      && (candidate.afterToolResult === undefined || candidate.afterToolResult === hasToolResult))
    const script = scriptFor(configForModel, rule?.script)
    mainRequests += 1
    state.requests += 1
    if (script.anchor !== '' && serialized.includes(script.anchor)) mainWithAnchor += 1
    latestRemoteTools = remoteToolNames(body)
    state.tools = latestRemoteTools
    for (const result of toolResultsOf(body)) {
      const toolUseId = result.toolUseId
      if (toolUseId === undefined || seenResultIds.has(toolUseId)) continue
      const call = script.toolCalls.find(candidate => candidate.toolId === toolUseId)
      if (call === undefined) continue
      seenResultIds.add(toolUseId)
      state.seen.add(toolUseId)
      state.toolResults += 1
      const hasExpectation = typeof call.resultMustContain === 'string' && call.resultMustContain !== ''
      resultFacts.push({ toolId: call.toolId, toolName: call.toolName, isError: result.isError, matchesExpected: !hasExpectation || result.text.includes(call.resultMustContain ?? ''), hasExpectation })
    }
    if (script.warmup && state.requests === 1) {
      state.completed += 1
      complete(response, 'WP-WARMUP-READY')
      return
    }
    const partial = script.partial ?? ''
    if (partial !== '' && state.requests === 1) {
      state.aborted += 1
      failAfterPartial(response, partial)
      return
    }
    const pendingCall = script.toolCalls.find(call => !state.seen.has(call.toolId))
    if (pendingCall !== undefined) {
      sentCalls = Math.max(sentCalls, state.toolCalls + 1)
      state.toolCalls += 1
      state.completed += 1
      if (script.hold) {
        const key = model + ':' + String(heldSeq)
        heldSeq += 1
        state.held += 1
        held.set(key, { key, model, script, response, toolCalls: state.toolCalls, toolResults: state.toolResults })
        begin(response)
        writeEvent(response, 'message_start', { message: { usage: { input_tokens: 12, output_tokens: 0 } } })
        writeEvent(response, 'content_block_start', { index: 0, content_block: { type: 'tool_use', id: pendingCall.toolId, name: pendingCall.toolName, input: {} } })
        writeEvent(response, 'content_block_stop', { index: 0 })
        held.get(key)?.response.flushHeaders?.()
        return
      }
      toolUse(response, pendingCall)
      return
    }
    if (script.hold) {
      const key = model + ':' + String(heldSeq)
      heldSeq += 1
      state.held += 1
      held.set(key, { key, model, script, response, toolCalls: state.toolCalls, toolResults: state.toolResults })
      begin(response)
      writeEvent(response, 'message_start', { message: { usage: { input_tokens: 12, output_tokens: 0 } } })
      writeEvent(response, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      return
    }
    state.completed += 1
    complete(response, script.reply)
  }

  const server = createServer((request, response) => {
    const path = (request.url ?? '').split('?', 1)[0]
    if (request.method === 'GET' && (path === '/v1/models' || path === '/models')) {
      // 0.4.0-rc.1 probes this route when the model settings page resolves a
      // provider's models. It is a read-only catalog request, not a model turn.
      listingRequests += 1
      const body = JSON.stringify({ data: LOCAL_SCRIPTED_MODELS.map(model => ({ ...model })) })
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) })
      response.end(body)
      return
    }
    if (request.method !== 'POST' || (path !== '/v1/messages' && path !== '/messages')) {
      unknownRequests += 1
      unknownRoutes.push(`${request.method ?? 'UNKNOWN'} ${path}`)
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
        const titleModel = typeof body.model === 'string' ? body.model : ''
        const titleState = modelState(titleModel)
        titleRequests += 1
        titleState.titles += 1
        titleState.completed += 1
        complete(response, scriptFor(config, config.models?.[titleModel] ?? {}).title)
        return
      }
      try {
        handleMain(body, response)
      } catch {
        response.writeHead(500, { 'Content-Type': 'text/plain' })
        response.end('scripted endpoint failed')
      }
    })
    response.once('close', () => {
      for (const [key, stream] of held) {
        if (stream.response !== response) continue
        held.delete(key)
        const state = modelState(stream.model)
        if (state.held > 0) state.held -= 1
        state.aborted += 1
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
      config = scriptFrom({
        ...next,
        models: Object.fromEntries(Object.entries(next.models ?? {}).map(([id, script]) => [id, scriptFrom({ ...config, ...script, models: {}, requests: [] })])),
      })
      mainRequests = 0
      titleRequests = 0
      unknownRequests = 0
      listingRequests = 0
      unknownRoutes = []
      mainWithAnchor = 0
      resultFacts = []
      seenResultIds = new Set()
      latestRemoteTools = []
      sentCalls = 0
      byModel = {}
      for (const [key, stream] of held) {
        held.delete(key)
        if (!stream.response.writableEnded) stream.response.end()
      }
    },
    requests() {
      return {
        mainRequests,
        titleRequests,
        unknownRequests,
        listingRequests,
        unknownRoutes: [...new Set(unknownRoutes)],
        mainWithAnchor,
        remoteTools: latestRemoteTools.join(','),
        remoteToolCount: latestRemoteTools.length,
        toolCalls: sentCalls,
        toolResults: resultFacts.length,
        toolResultRequests: resultFacts.length,
        toolResultErrors: resultFacts.filter(result => result.isError).length,
        resultsMatchingExpected: resultFacts.filter(result => result.hasExpectation && result.matchesExpected).length,
        expectedResultCount: config.toolCalls.filter(call => typeof call.resultMustContain === 'string' && call.resultMustContain !== '').length,
        failedTools: resultFacts.filter(result => result.isError).map(result => result.toolName).join(','),
        active: Object.values(byModel).reduce((total, model) => total + model.held, 0),
        byModel: Object.fromEntries(Object.entries(byModel).map(([id, model]) => [id, {
          requests: model.requests, titles: model.titles, toolCalls: model.toolCalls, toolResults: model.toolResults,
          completed: model.completed, aborted: model.aborted, held: model.held, tools: model.tools.join(','),
        }])),
        toolNamesByModel: Object.fromEntries(Object.entries(byModel).map(([id, model]) => [id, model.tools.join(',')])),
        toolResultsByModel: Object.fromEntries(Object.entries(byModel).map(([id, model]) => [id, model.toolResults])),
        toolCallsByModel: Object.fromEntries(Object.entries(byModel).map(([id, model]) => [id, model.toolCalls])),
        heldStreams: [...held.values()].map(stream => ({ key: stream.key, model: stream.model, toolCalls: stream.toolCalls, toolResults: stream.toolResults })),
      }
    },
    async release() {
      let released = 0
      for (const stream of [...held.values()]) {
        held.delete(stream.key)
        const state = modelState(stream.model)
        if (state.held > 0) state.held -= 1
        state.completed += 1
        writeEvent(stream.response, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text: stream.script.reply } })
        writeEvent(stream.response, 'content_block_stop', { index: 0 })
        writeEvent(stream.response, 'message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })
        writeEvent(stream.response, 'message_stop', {})
        stream.response.end()
        released += 1
      }
      return released
    },
    abort(model) {
      let aborted = 0
      for (const stream of [...held.values()]) {
        if (model !== undefined && stream.model !== model) continue
        held.delete(stream.key)
        const state = modelState(stream.model)
        if (state.held > 0) state.held -= 1
        state.aborted += 1
        stream.response.destroy()
        aborted += 1
      }
      return aborted
    },
    async close() {
      await new Promise(resolveClose => {
        server.closeAllConnections?.()
        server.close(() => resolveClose(undefined))
      })
    },
  }
}
