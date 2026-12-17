/**
 * Contract between the mirror's payload reference translation and the pinned
 * DSH session-format migration.
 *
 * DSH audits which numeric payload fields are same-log references. This suite
 * uses DSH's own reference remapper as the oracle and also checks that every
 * event type in that audited switch has a mirror handler. A future DSH bump
 * that adds or changes a reference field fails here, pointing at the one table
 * to update instead of producing an unloadable local Session at runtime.
 *
 * @module test/replay-references-contract
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'
import { remapV3References } from '@deepseek-ai/dsh-session-format-v3-to-v4/src/references.ts'

import { remapRemoteEvent } from '../../src/mirror/events.ts'
import {
  REFERENCE_BEARING_EVENT_TYPES,
  remapEventData,
} from '../../src/mirror/replay-references.ts'

const REMOTE_EVENT_SEQ = 50
const TARGET_EVENT_SEQ = 150
const remoteToLocal = new Map<number, number>(
  Array.from({ length: 60 }, (_, index) => [index, 100 + index]),
)
const mapping = Array.from({ length: 60 }, (_, index) => 100 + index)

function event(type: string, data: unknown): RemoteSessionEvent {
  return {
    seq: REMOTE_EVENT_SEQ,
    time: 1,
    type,
    data,
    surfaceOp: { op: 'replace', startSeq: 10, endSeq: 12 },
    sourceEventSeqs: [10, 12],
  } as RemoteSessionEvent
}

const AUDITED_EVENTS: Array<[string, unknown]> = [
  ['session/title', { title: 'T', messageSeqs: [10, 12], source: { kind: 'fallback' } }],
  ['session/title-llm-request', { messageSeqs: [10, 12], messages: [], system: 's', maxTokens: 1 }],
  ['compaction/summary', {
    shadowedRange: { start: 10, end: 12 },
    shadowedSeqs: [10, 12],
    summary: [{ type: 'text', text: 'summary' }],
  }],
  ['compaction/prune', { shadowedRange: { start: 10, end: 12 }, shadowedSeqs: [10, 12] }],
  ['image/offload', { targets: [{ seq: 10, imageIndexes: [0] }, { seq: 12, imageIndexes: [1] }] }],
  ['command/done', { commandId: 'c', kind: 'success', sourceEventSeq: 10 }],
  ['user/message', { source: { kind: 'user' }, content: [] }],
]

describe('mirror replay reference contract against pinned DSH', () => {
  it('uses the same DSH session-format package version as dsh-session', () => {
    const sessionPackage = JSON.parse(readFileSync(
      new URL('../../node_modules/@deepseek-ai/dsh-session/package.json', import.meta.url),
      'utf8',
    )) as { version: string }
    const formatPackage = JSON.parse(readFileSync(
      new URL('../../node_modules/@deepseek-ai/dsh-session-format-v3-to-v4/package.json', import.meta.url),
      'utf8',
    )) as { version: string }
    assert.equal(formatPackage.version, sessionPackage.version,
      'the reference oracle must be the same DSH build as the session runtime')
  })

  it('has a mirror handler for every event type in DSH reference audit', () => {
    const source = readFileSync(
      new URL('../../node_modules/@deepseek-ai/dsh-session-format-v3-to-v4/src/references.ts', import.meta.url),
      'utf8',
    )
    const audited = [...source.matchAll(/case '([^']+)'/gu)].map(match => match[1])
    assert.ok(audited.length >= 6, 'the oracle switch was parsed')
    for (const type of audited) {
      assert.ok(
        REFERENCE_BEARING_EVENT_TYPES.has(type ?? ''),
        `${String(type)} is remapped by DSH but missing from replay-references`,
      )
    }
  })

  for (const [type, data] of AUDITED_EVENTS) {
    it(`matches DSH on ${type} payload and envelope references`, () => {
      const remote = event(type, data)
      const oracle = remapV3References(
        remote as unknown as Parameters<typeof remapV3References>[0],
        TARGET_EVENT_SEQ,
        mapping,
      )
      const mirror = remapRemoteEvent(remote, remoteToLocal)
      assert.deepEqual(mirror.data, oracle.data, 'payload references match the DSH oracle')
      assert.deepEqual(mirror.sourceEventSeqs, oracle.sourceEventSeqs, 'envelope source refs match')
      assert.deepEqual(mirror.surfaceOp, oracle.surfaceOp, 'replacement bounds match')
    })
  }

  it('strips remote developer header references at the local replay boundary', () => {
    const result = remapEventData('developer/message', {
      headerSeq: 10,
      message: {
        role: 'developer',
        content: [
          { type: 'text', text: 'keep' },
          { type: 'tool-addition', toolName: 'x' },
          { type: 'tool-removal', toolName: 'y' },
        ],
      },
    }, remoteToLocal)
    assert.equal(result.representable, true)
    const data = result.data as { headerSeq?: unknown; message: { content: Array<{ type: string }> } }
    assert.equal('headerSeq' in data, false)
    assert.deepEqual(data.message.content.map(block => block.type), ['text'])
  })
})
