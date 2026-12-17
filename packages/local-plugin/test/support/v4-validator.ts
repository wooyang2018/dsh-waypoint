import assert from 'node:assert/strict'
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'

const SURFACE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * Validate a mirrored local log with the same released V4 restore path the
 * local DSH loader uses.
 *
 * The test double records a seed without the implicit `surfaceOp: 'append'`
 * a real persisted Surface event carries, so add that envelope field for the
 * validation copy only. Everything else — including relationship validation
 * for title and compaction references — is the real pinned DSH validator.
 *
 * @param events - the local fake Session's recorded events.
 */
export function assertValidV4LocalLog(events: readonly unknown[]): void {
  const normalized = events.map(event => {
    const candidate = event as { type?: string; surfaceOp?: unknown }
    return candidate.type !== undefined && SURFACE_TYPES.has(candidate.type) && candidate.surfaceOp === undefined
      ? { ...candidate, surfaceOp: 'append' }
      : event
  })
  assert.doesNotThrow(() => restoreReleasedV4Artifact({
    header: {
      version: 4,
      id: 'session-test',
      createdAt: 1,
      isSeeded: false,
      delegationDepth: 0,
    },
    inheritedEventCount: 0,
    events: normalized,
  } as never, KNOWN_SESSION_EVENT_TYPES))
}
