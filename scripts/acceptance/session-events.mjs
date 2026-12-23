/**
 * Read facts out of a remote Session's snapshot events.
 *
 * These helpers lived in `verbs.mjs` as private functions. A verb observes and
 * returns; it should not also own how a log event is counted, because the same
 * count is asserted in several scenarios and a scenario must not reimplement the
 * pairing. Pure functions over event arrays, with no host or transport access.
 *
 * @module scripts/acceptance/session-events
 */

/**
 * Narrow an unknown to a string-keyed record.
 *
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Count the messages a person typed, not the reminders DSH injects.
 *
 * `userMessageCount` counts every `user/message` event, and DSH injects three
 * `<system-reminder>` user messages alongside each real prompt, so one prompt
 * answers 4 and two answer 6. This filters on `data.source.kind`: `user` for what
 * a person typed, `system` for an injected reminder, and a missing `source` counts
 * as the user's (the shape an older agent writes).
 *
 * Shared rather than inlined because `args.until` polls on it: a step that settles
 * on `promptCount` and the value it reports have to use one definition, or a poll
 * can stop on a number the assertion then computes differently.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @returns {number} How many prompts the log records.
 */
export function countPrompts(events) {
  return events.filter((event) => {
    if (!isRecord(event) || String(event.type ?? '') !== 'user/message') return false
    const data = event.data
    if (!isRecord(data)) return true
    const source = data.source
    if (!isRecord(source)) return true
    return String(source.kind ?? 'user') === 'user'
  }).length
}

/**
 * Count the empty retry prompts a continuation sends.
 *
 * DSH records a continuation as a `user/message` whose `source.kind` is `retry`
 * and whose `content` is an empty array: nothing was typed, so it must not
 * count as a human prompt, and a non-empty retry message is a different event.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @returns {number} How many empty continuation requests the log holds.
 */
export function countContinuations(events) {
  return events.filter((event) => {
    if (!isRecord(event) || String(event.type ?? '') !== 'user/message') return false
    const data = event.data
    if (!isRecord(data) || !Array.isArray(data.content) || data.content.length !== 0) return false
    const source = isRecord(data.source) ? data.source : undefined
    return isRecord(source) && String(source.kind ?? '') === 'retry'
  }).length
}

/**
 * Fold the turn, attempt, message and continuation facts a real-host
 * acceptance scenario asserts about one Session log.
 *
 * `lastTurnEndError` is read from an error `turn/end` only when its `reason`
 * carries a structured `error.code`; any other ending yields `null`.
 *
 * @param {readonly unknown[]} events Snapshot events, oldest first.
 * @returns {{ turnStartCount: number, turnEndCount: number, assistantAttemptCount: number, assistantMessageCount: number, continuationCount: number, lastTurnEndKind: string | null, lastTurnEndError: string | null }}
 */
export function continuationSummary(events) {
  let turnStartCount = 0
  let turnEndCount = 0
  let assistantAttemptCount = 0
  let assistantMessageCount = 0
  let lastTurnEndKind = null
  let lastTurnEndError = null
  for (const event of events) {
    if (!isRecord(event)) continue
    const type = String(event.type ?? '')
    if (type === 'turn/start') turnStartCount += 1
    else if (type === 'assistant/attempt') assistantAttemptCount += 1
    else if (type === 'assistant/message') assistantMessageCount += 1
    else if (type === 'turn/end') {
      turnEndCount += 1
      const data = isRecord(event.data) ? event.data : {}
      const reason = isRecord(data.reason) ? data.reason : {}
      lastTurnEndKind = typeof reason.kind === 'string' ? reason.kind : null
      const error = isRecord(reason.error) ? reason.error : undefined
      lastTurnEndError = lastTurnEndKind === 'error' && error !== undefined && typeof error.code === 'string'
        ? error.code
        : null
    }
  }
  return {
    turnStartCount,
    turnEndCount,
    assistantAttemptCount,
    assistantMessageCount,
    continuationCount: countContinuations(events),
    lastTurnEndKind,
    lastTurnEndError,
  }
}

/**
 * How many `tool/result` events close a call the remote logged as
 * `ask_user_question`.
 *
 * The tool is named once, in the `tool/call` that opens it; a result carries only
 * the `toolCallId` that pairs with it. Reading the pairing here is what makes the
 * count a fact about questions rather than about tools in general, and it is also
 * why this lives in the harness: a scenario should not reimplement the pairing.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @returns {number} How many answered question calls the log holds.
 */
export function countQuestionResults(events) {
  /** @type {Set<string>} */
  const questionCalls = new Set()
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'tool/call') continue
    const data = isRecord(event.data) ? event.data : {}
    if (String(data.name ?? '') !== 'ask_user_question') continue
    const callId = data.callId
    if (typeof callId === 'string' && callId !== '') questionCalls.add(callId)
  }
  const answered = new Set()
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'tool/result') continue
    const data = isRecord(event.data) ? event.data : {}
    const message = isRecord(data.message) ? data.message : {}
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
    if (callId !== '' && questionCalls.has(callId)) answered.add(callId)
  }
  return answered.size
}

/**
 * Count the `tool/call`/`tool/result` pairs for one named tool and the errors
 * among them.
 *
 * The tool is named in the opening `tool/call`; its result carries only the
 * matching `toolCallId` and `message.isError`. Pairing here lets a scenario
 * assert that a tool actually ran and succeeded without parsing tool prose.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @param {string} toolName Tool name as DSH logs it.
 * @returns {{ toolCalls: number, toolResults: number, toolErrors: number }} Counts for that tool.
 */
export function countToolResults(events, toolName) {
  /** @type {Set<string>} */
  const calls = new Set()
  let toolCalls = 0
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'tool/call') continue
    const data = isRecord(event.data) ? event.data : {}
    if (String(data.name ?? '') !== toolName) continue
    toolCalls += 1
    if (typeof data.callId === 'string' && data.callId !== '') calls.add(data.callId)
  }
  const results = new Set()
  let toolErrors = 0
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'tool/result') continue
    const data = isRecord(event.data) ? event.data : {}
    const message = isRecord(data.message) ? data.message : {}
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
    if (callId === '' || !calls.has(callId)) continue
    results.add(callId)
    if (message.isError === true || isRecord(data.error)) toolErrors += 1
  }
  return { toolCalls, toolResults: results.size, toolErrors }
}

/**
 * The outcome recorded for the most recent `approval/decided` event.
 *
 * A scenario that clicks Allow needs to distinguish "the decision reached the
 * host and was a grant" from "an earlier deny or cancelled outcome is in the
 * log". The audit event is the durable fact; the card's text is not.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @returns {string | null} Outcome in log order, or null when there is none.
 */
export function lastApprovalOutcome(events) {
  let outcome = null
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'approval/decided') continue
    const data = isRecord(event.data) ? event.data : {}
    outcome = typeof data.outcome === 'string' ? data.outcome : null
  }
  return outcome
}

/**
 * Tool call/result/error counts for every tool name in one snapshot.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @returns {Record<string, { toolCalls: number, toolResults: number, toolErrors: number }>} Counts by tool name.
 */
export function toolResultCounts(events) {
  /** @type {Record<string, { toolCalls: number, toolResults: number, toolErrors: number }>} */
  const counts = {}
  /** @type {Map<string, string>} */
  const callTool = new Map()
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'tool/call') continue
    const data = isRecord(event.data) ? event.data : {}
    const name = String(data.name ?? '')
    if (name === '') continue
    counts[name] ??= { toolCalls: 0, toolResults: 0, toolErrors: 0 }
    counts[name].toolCalls += 1
    if (typeof data.callId === 'string' && data.callId !== '') callTool.set(data.callId, name)
  }
  /** @type {Set<string>} */
  const results = new Set()
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'tool/result') continue
    const data = isRecord(event.data) ? event.data : {}
    const message = isRecord(data.message) ? data.message : {}
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
    const name = callId === '' ? undefined : callTool.get(callId)
    if (name === undefined || results.has(callId)) continue
    results.add(callId)
    counts[name] ??= { toolCalls: 0, toolResults: 0, toolErrors: 0 }
    counts[name].toolResults += 1
    if (message.isError === true || isRecord(data.error)) counts[name].toolErrors += 1
  }
  return counts
}

/**
 * Count the logged `bash` calls whose arguments JSON omits `description`.
 *
 * rc.4 accepts a bash tool call without the model-supplied description; this reads
 * the durable `tool/call.arguments` string instead of trusting the prompt text
 * that asked the model to omit it.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @returns {number} How many bash calls carry valid JSON arguments without `description`.
 */
export function countBashCallsWithoutDescription(events) {
  let count = 0
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'tool/call') continue
    const data = isRecord(event.data) ? event.data : {}
    if (String(data.name ?? '') !== 'bash') continue
    try {
      const args = JSON.parse(String(data.arguments ?? ''))
      if (isRecord(args) && !('description' in args) && typeof args.command === 'string') count += 1
    } catch {
      // A malformed or truncated argument string is not evidence of this call shape.
    }
  }
  return count
}

/**
 * The fields one scenario asserts about the newest `goal/change`.
 *
 * Deliberately the last event rather than a maximum: a goal's phase and counter
 * only ever move forward within a revision, and reading the tail is what makes
 * "the mirror agrees with the host" a statement about the end state rather than
 * about history.
 *
 * @param {readonly unknown[]} events the snapshot's events.
 * @returns {{ goalRoundsStarted: number | null, goalOperation: string, goalPhase: string }}
 */
export function lastGoalChange(events) {
  let roundsStarted = null
  let operation = ''
  let phase = ''
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== 'goal/change') continue
    const data = event.data
    if (!isRecord(data)) continue
    if (typeof data.operation === 'string') operation = data.operation
    if (typeof data.roundsStarted === 'number') roundsStarted = data.roundsStarted
    const goal = data.goal
    if (isRecord(goal) && typeof goal.phase === 'string') phase = goal.phase
  }
  return { goalRoundsStarted: roundsStarted, goalOperation: operation, goalPhase: phase }
}

/**
 * Read one last string field out of a Session log's events.
 *
 * Wide on purpose: the harness reads whichever field a scenario names, and the
 * event shape belongs to the host's contract rather than to this file.
 * @param {readonly unknown[]} events the Session's events, oldest first.
 * @param {string} type the event type to match.
 * @param {string} key the field inside that event's `data`.
 * @returns {string | null} the last matching string, or null when none did.
 */
export function lastEventData(events, type, key) {
  let value = null
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== type) continue
    const data = event.data
    if (!isRecord(data)) continue
    const field = data[key]
    if (typeof field === 'string') value = field
  }
  return value
}

/**
 * The `seq` of the last event of one type, or `-1`.
 *
 * Needed to assert *ordering* rather than mere presence: "the model selection
 * preceded the first user message" is the whole content of the promise that a
 * choice travels with the turn, and presence alone cannot prove it.
 *
 * @param {readonly unknown[]} events Snapshot events.
 * @param {string} type Event type.
 * @returns {number}
 */
export function lastEventSeq(events, type) {
  let seq = -1
  for (const event of events) {
    if (!isRecord(event) || String(event.type ?? '') !== type) continue
    if (typeof event.seq === 'number' && event.seq > seq) seq = event.seq
  }
  return seq
}

/**
 * Count file-like parts anywhere in a snapshot's events.
 *
 * Deliberately shape-agnostic: a part is "an attachment" if it carries a media
 * type plus a name or bytes, or names itself `file`. Matching one exact DSH shape
 * would make the scenario fail the day that shape gains a field, which is a change
 * the plugin is supposed to survive.
 *
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {number}
 */
export function countAttachments(value, depth = 0) {
  if (depth > 6) return 0
  if (Array.isArray(value)) return value.reduce((total, entry) => total + countAttachments(entry, depth + 1), 0)
  if (!isRecord(value)) return 0
  let total = 0
  const kind = String(value.kind ?? value.type ?? '')
  const named = typeof value.name === 'string' && (typeof value.bytes === 'number' || typeof value.mimeType === 'string')
  if (kind === 'file' || kind === 'attachment' || named) total += 1
  for (const entry of Object.values(value)) {
    if (isRecord(entry) || Array.isArray(entry)) total += countAttachments(entry, depth + 1)
  }
  return total
}
