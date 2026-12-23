/**
 * Pure facts the continuation scenario asserts from a snapshot.
 *
 * @module scripts/acceptance/session-events.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  countBashCallsWithoutDescription,
  countContinuations,
  countPrompts,
  countQuestionResults,
  continuationSummary,
  lastApprovalOutcome,
  toolResultCounts,
} from './session-events.mjs'

/** One failed turn as DSH logs a dropped stream after an attempt was recorded. */
const FAILED_TURN = [
  { seq: 0, type: 'turn/start', data: { turn: 1 } },
  { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } },
  { seq: 2, type: 'step/start', data: { turn: 1, step: 1 } },
  { seq: 3, type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [] } },
  { seq: 4, type: 'step/end', data: { turn: 1, step: 1 } },
  { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'STREAM_CLOSED', message: 'stream ended' } } } },
]

/** The empty retry message DSH records for a continuation. */
const CONTINUATION = {
  seq: 6,
  type: 'user/message',
  data: { content: [], source: { kind: 'retry' } },
}

test('a failed attempt with a structured error is what the composer can continue', () => {
  const summary = continuationSummary(FAILED_TURN)
  assert.equal(summary.turnStartCount, 1)
  assert.equal(summary.turnEndCount, 1)
  assert.equal(summary.assistantAttemptCount, 1)
  assert.equal(summary.assistantMessageCount, 0)
  assert.equal(summary.continuationCount, 0)
  assert.equal(summary.lastTurnEndKind, 'error')
  assert.equal(summary.lastTurnEndError, 'STREAM_CLOSED')
})

test('an empty retry is a continuation and never a human prompt', () => {
  const events = [...FAILED_TURN, CONTINUATION]
  assert.equal(countContinuations(events), 1)
  assert.equal(countPrompts(events), 1)
  assert.equal(continuationSummary(events).continuationCount, 1)
})

test('a retry with content and a goal message are not empty continuations', () => {
  const events = [
    CONTINUATION,
    { seq: 7, type: 'user/message', data: { content: [{ type: 'text', text: 'again' }], source: { kind: 'retry' } } },
    { seq: 8, type: 'user/message', data: { content: [], source: { kind: 'goal' } } },
    { seq: 9, type: 'user/message', data: { content: [{ type: 'text', text: 'typed' }], source: { kind: 'user' } } },
  ]
  assert.equal(countContinuations(events), 1)
  assert.equal(countPrompts(events), 1)
})

test('a completed turn reports its kind and no error code', () => {
  const completed = [
    ...FAILED_TURN,
    { seq: 6, type: 'turn/start', data: { turn: 2 } },
    CONTINUATION,
    { seq: 7, type: 'assistant/message', data: { turn: 2, step: 1 } },
    { seq: 8, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const summary = continuationSummary(completed)
  assert.equal(summary.turnStartCount, 2)
  assert.equal(summary.turnEndCount, 2)
  assert.equal(summary.assistantMessageCount, 1)
  assert.equal(summary.lastTurnEndKind, 'completed')
  assert.equal(summary.lastTurnEndError, null)
})

test('an error ending without a structured code is still an error with no code', () => {
  const summary = continuationSummary([
    { seq: 0, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'no code' } } } },
  ])
  assert.equal(summary.lastTurnEndKind, 'error')
  assert.equal(summary.lastTurnEndError, null)
})

test('tool use pairs calls with results by call id and counts errors', () => {
  const counts = toolResultCounts([
    { seq: 0, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"printf ok"}' } },
    { seq: 1, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false } } },
    { seq: 2, type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: '{"command":"false"}' } },
    { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c2', isError: true } } },
    { seq: 4, type: 'tool/call', data: { callId: 'c3', name: 'read_file', arguments: '{}' } },
  ])
  assert.deepEqual(counts, {
    bash: { toolCalls: 2, toolResults: 2, toolErrors: 1 },
    read_file: { toolCalls: 1, toolResults: 0, toolErrors: 0 },
  })
})

test('diagnoses the rc.4 bash omit-description call shape from durable arguments', () => {
  const events = [
    { seq: 0, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"printf ok"}' } },
    { seq: 1, type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: '{"command":"printf ok","description":""}' } },
    { seq: 2, type: 'tool/call', data: { callId: 'c3', name: 'bash', arguments: 'not-json' } },
    { seq: 3, type: 'tool/call', data: { callId: 'c4', name: 'pwsh', arguments: '{"command":"echo ok"}' } },
  ]
  assert.equal(countBashCallsWithoutDescription(events), 1)
})

test('the last approval outcome is the durable decision, not an earlier one', () => {
  const events = [
    { seq: 0, type: 'approval/decided', data: { outcome: 'rejected' } },
    { seq: 1, type: 'approval/decided', data: { outcome: 'allowed-once' } },
  ]
  assert.equal(lastApprovalOutcome(events), 'allowed-once')
  assert.equal(lastApprovalOutcome([]), null)
  assert.equal(lastApprovalOutcome([{ seq: 0, type: 'approval/decided', data: {} }]), null)
})

test('a question is answered only when its own tool call has a result', () => {
  const events = [
    { seq: 0, type: 'tool/call', data: { callId: 'q1', name: 'ask_user_question' } },
    { seq: 1, type: 'tool/call', data: { callId: 'b1', name: 'bash' } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'b1', isError: false } } },
  ]
  assert.equal(countQuestionResults(events), 0)
  assert.equal(countQuestionResults([...events, {
    seq: 3,
    type: 'tool/result',
    data: { message: { toolCallId: 'q1', isError: false } },
  }]), 1)
})
