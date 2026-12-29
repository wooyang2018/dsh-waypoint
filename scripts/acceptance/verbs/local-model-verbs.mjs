/**
 * Verbs for the local-Host scripted model endpoint.
 *
 * `model.start-scripted` and friends in `model-fixture-verbs.mjs` run over SSH
 * against the remote host; these arm and read the in-process endpoint the local
 * driver injects into its throwaway profile (`local-scripted-model.mjs`). Keeping
 * the two families separate keeps the remote scenario's SSH fixture untouched.
 *
 * @module scripts/acceptance/verbs/local-model-verbs
 */
import { exact } from '../checks.mjs'

/** @typedef {import('./verbs.mjs').VerbContext} VerbContext */

/**
 * Fail loudly when a scenario uses a local-model verb without the requirement
 * that makes the driver inject the provider.
 *
 * @param {VerbContext} context
 */
function requireLocalModel(context) {
  if (context.localModel === undefined) {
    throw new Error(
      `${context.step} needs requires.localScriptedModel: true under the host, ui or desktop driver; `
      + 'the endpoint is started by the driver before the throwaway Host boots',
    )
  }
  return context.localModel
}

/**
 * Substitute scenario scratch values into a tool input.
 *
 * A chain like `remote_workspaces_list` needs the id minted by an earlier step,
 * which a JSON file cannot know ahead of time. The placeholders are deliberately
 * double-braced (`{{hostId}}`), not `$markers`, so scenario validation does not
 * mistake them for a marker the runner is expected to expand.
 *
 * @param {unknown} value
 * @param {Record<string, unknown>} scratch
 * @returns {unknown}
 */
function resolvePlaceholders(value, scratch) {
  if (typeof value === 'string') {
    return value.replace(/\{\{([A-Za-z][A-Za-z0-9]*)\}\}/gu, (_whole, name) => {
      const key = name === 'sessionId' ? 'remoteSessionId' : name
      const raw = scratch[key]
      if (typeof raw !== 'string' || raw === '') {
        throw new Error(`scripted tool input needs {{${name}}}, but scratch.${key} was not recorded by an earlier step`)
      }
      return raw
    })
  }
  if (Array.isArray(value)) return value.map(entry => resolvePlaceholders(entry, scratch))
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const copy = {}
    for (const [key, entry] of Object.entries(value)) copy[key] = resolvePlaceholders(entry, scratch)
    return copy
  }
  return value
}

/**
 * Decode the ordered tool calls from a step's arguments.
 *
 * Accepts both the ordered `toolCalls: [...]` form used by the multi-step
 * scenarios and the single `toolUse` shorthand, so a scenario that proves one
 * call does not have to write a one-element array.
 *
 * A `toolCommand` input is necessarily a shell command, so its shorthand must
 * name the tool (`bash` or whatever the scenario means) instead of inheriting
 * the `remote_hosts_list` default. This used to be omitted when the bash
 * scenario moved from the remote fixture, whose default was `bash`, to this
 * local fixture, and the call silently became `remote_hosts_list` with a
 * command argument. Refuse that shape here so a missing tool name cannot
 * produce a plausible-looking wrong tool call.
 *
 * @param {Record<string, unknown>} args
 * @param {Record<string, unknown>} scratch
 * @returns {import('../local-scripted-model.mjs').ScriptedToolCall[]}
 */
function toolCallsFrom(args, scratch) {
  const shorthandCommand = args.toolUse === true && typeof args.toolCommand === 'string'
  if (shorthandCommand && (typeof args.toolName !== 'string' || args.toolName.trim() === '')) {
    throw new Error('model.start-local-scripted: `toolUse` with `toolCommand` needs an explicit `toolName` (use "bash" for a shell command)')
  }
  const raw = Array.isArray(args.toolCalls)
    ? args.toolCalls
    : args.toolUse === true
      ? [{
          toolId: args.toolId ?? 'toolu_wp_local',
          toolName: args.toolName ?? 'remote_hosts_list',
          toolInput: args.toolInput ?? (typeof args.toolCommand === 'string' ? { command: args.toolCommand } : {}),
          ...typeof args.resultMustContain === 'string' ? { resultMustContain: args.resultMustContain } : {},
        }]
      : []
  if (raw.length > 64) throw new Error('model.start-local-scripted accepts at most 64 tool calls per arm')
  const calls = []
  const ids = new Set()
  let index = 0
  for (const entry of raw) {
    index += 1
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`toolCalls[${String(index - 1)}] must be an object`)
    }
    const call = /** @type {Record<string, unknown>} */ (entry)
    const toolName = typeof call.toolName === 'string' ? call.toolName : ''
    if (toolName === '') throw new Error(`toolCalls[${String(index - 1)}] needs a toolName`)
    const toolId = typeof call.toolId === 'string' && call.toolId !== '' ? call.toolId : `toolu_wp_local_${String(index)}`
    if (ids.has(toolId)) throw new Error(`toolCalls repeats toolId ${JSON.stringify(toolId)} in one arm`)
    ids.add(toolId)
    const resolvedInput = resolvePlaceholders(call.toolInput ?? {}, scratch)
    calls.push({
      toolId,
      toolName,
      toolInput: resolvedInput !== null && typeof resolvedInput === 'object' && !Array.isArray(resolvedInput)
        ? /** @type {Record<string, unknown>} */ (resolvedInput)
        : {},
      ...typeof call.resultMustContain === 'string' && call.resultMustContain !== ''
        ? { resultMustContain: call.resultMustContain }
        : {},
    })
  }
  return calls
}

/** Structural request rules for one scripted model arm. @param {unknown} raw @param {Record<string, unknown>} scratch */
function requestRulesFrom(raw, scratch) {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('model.start-local-scripted requests must be a list')
  return raw.map((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`requests[${String(index)}] must be an object`)
    }
    const rule = /** @type {Record<string, unknown>} */ (item)
    if (rule.script === null || typeof rule.script !== 'object' || Array.isArray(rule.script)) {
      throw new Error(`requests[${String(index)}].script must be an object`)
    }
    /** @type {Record<string, unknown>} */
    const script = { ...rule.script }
    if (Array.isArray(script.toolCalls)) script.toolCalls = toolCallsFrom({ toolCalls: script.toolCalls }, scratch)
    if (script.models !== undefined) {
      if (script.models === null || typeof script.models !== 'object' || Array.isArray(script.models)) {
        throw new Error(`requests[${String(index)}].script.models must be an object`)
      }
      script.models = Object.fromEntries(Object.entries(script.models).map(([model, layer]) => {
        if (layer === null || typeof layer !== 'object' || Array.isArray(layer)) {
          throw new Error(`requests[${String(index)}].script.models.${model} must be an object`)
        }
        const normalized = { ...layer }
        if (Array.isArray(normalized.toolCalls)) normalized.toolCalls = toolCallsFrom({ toolCalls: normalized.toolCalls }, scratch)
        return [model, normalized]
      }))
    }
    /** @type {string | undefined} */ let model
    /** @type {string | undefined} */ let anchor
    /** @type {number | undefined} */ let ordinal
    /** @type {boolean | undefined} */ let afterToolResult
    if (rule.model !== undefined) {
      if (typeof rule.model !== 'string') throw new Error(`requests[${String(index)}].model must be a string`)
      model = rule.model
    }
    if (rule.anchor !== undefined) {
      if (typeof rule.anchor !== 'string') throw new Error(`requests[${String(index)}].anchor must be a string`)
      anchor = rule.anchor
    }
    if (rule.request !== undefined) {
      if (typeof rule.request !== 'number' || !Number.isInteger(rule.request) || rule.request < 1) {
        throw new Error(`requests[${String(index)}].request must be a positive integer`)
      }
      ordinal = rule.request
    }
    if (rule.afterToolResult !== undefined) {
      if (typeof rule.afterToolResult !== 'boolean') throw new Error(`requests[${String(index)}].afterToolResult must be a boolean`)
      afterToolResult = rule.afterToolResult
    }
    return {
      ...model === undefined ? {} : { model },
      ...anchor === undefined ? {} : { anchor },
      ...ordinal === undefined ? {} : { request: ordinal },
      ...afterToolResult === undefined ? {} : { afterToolResult },
      script,
    }
  })
}

/** @type {Record<string, (context: VerbContext) => Promise<Record<string, unknown>>>} */
export const LOCAL_MODEL_VERBS = {
  /**
   * Arm (or replace the script of) the local scripted model endpoint.
   *
   * @param {VerbContext} context
   * @returns {Promise<Record<string, unknown>>}
   */
  'model.start-local-scripted': async context => {
    const endpoint = requireLocalModel(context)
    const config = {
      anchor: String(context.args.anchor ?? ''),
      title: String(context.args.title ?? 'WP Local Scripted'),
      reply: String(context.args.reply ?? 'WP-LOCAL-SCRIPTED-DONE'),
      toolCalls: toolCallsFrom(context.args, context.scratch),
      partial: String(context.args.partial ?? ''),
      warmup: context.args.warmup === true,
      hold: context.args.hold === true,
      models: argsModels(context.args.models, context.scratch),
      requests: requestRulesFrom(context.args.requests, context.scratch),
    }
    endpoint.arm(config)
    const port = endpoint.port
    exact(
      context.checks,
      `${context.step}.core.armed`,
      'the local scripted model endpoint is armed on loopback',
      Number.isInteger(port) && port > 0,
      `port ${String(port)}, ${String(config.toolCalls.length)} tool call(s)`,
    )
    return { ready: true, port, toolCalls: config.toolCalls.length }
  },

  /**
   * Read the structural facts the local scripted endpoint recorded.
   *
   * No headers, keys, prompts or full tool results are part of the answer; the
   * facts are what the scenario compares and what a later reader can diagnose.
   *
   * @param {VerbContext} context
   * @returns {Promise<Record<string, unknown>>}
   */
  'model.local-scripted-requests': async context => {
    const endpoint = requireLocalModel(context)
    const facts = endpoint.requests()
    exact(
      context.checks,
      `${context.step}.core.readable`,
      'the local scripted model request facts answered',
      true,
      `${String(facts.mainRequests)} main request(s), ${String(facts.toolResults)} tool result(s)`,
    )
    return facts
  },

  /** Finish held scripted model responses without cutting them as a cancellation. */
  'model.local-scripted-release': async context => {
    const endpoint = requireLocalModel(context)
    const released = await endpoint.release()
    exact(context.checks, `${context.step}.core.released`, 'the held scripted model responses were finished normally', released >= 0, `${String(released)} response(s)`)
    return { released }
  },

  /** Close held model responses as a cancelled transport, never as a normal finish. */
  'model.local-scripted-abort': async context => {
    const endpoint = requireLocalModel(context)
    const aborted = endpoint.abort(typeof context.args.model === 'string' ? context.args.model : undefined)
    exact(context.checks, `${context.step}.core.aborted`, 'the held scripted model responses were closed without finishing', aborted >= 0, `${String(aborted)} response(s)`)
    return { aborted }
  },

}

/**
 * Per-model script layers for the test provider. These use the same structural
 * request rules and tool inputs as the sibling scripted fixture.
 * @param {unknown} raw
 * @param {Record<string, unknown>} scratch
 */
function argsModels(raw, scratch) {
  if (raw === undefined) return {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('model.start-local-scripted models must be an object')
  return Object.fromEntries(Object.entries(raw).map(([model, layer]) => {
    if (layer === null || typeof layer !== 'object' || Array.isArray(layer)) throw new Error(`models.${model} must be an object`)
    const copy = { ...layer }
    if (Array.isArray(copy.toolCalls)) copy.toolCalls = toolCallsFrom({ toolCalls: copy.toolCalls }, scratch)
    return [model, copy]
  }))
}
