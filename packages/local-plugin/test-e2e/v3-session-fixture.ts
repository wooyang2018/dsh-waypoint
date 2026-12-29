/**
 * Build one valid V3 Session log for the real-host fork refusal check.
 *
 * The rows are encoded with the installed DSH release's own V3 source codec,
 * never assembled by hand. A V4 build classifies the file as
 * `migration-required` from its header; asking `sessionController.fork` with
 * `allowMigration: false` must then refuse without touching the stored
 * generation.
 */
import { constants, zstdCompressSync } from 'node:zlib'
import { releasedV3SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'

/** Each JSONL record is its own checksummed zstd frame; the header is frame 0. */
function frame(line: string): Buffer {
  return zstdCompressSync(Buffer.from(`${line}\n`, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  })
}

/** The six events of one completed turn; `turn/end` is what makes a fork legal. */
function completedTurnEvents(): readonly Record<string, unknown>[] {
  return [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 0 } },
    { type: 'step/start', seq: 1, time: 2, data: { turn: 0, step: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 3,
      surfaceOp: 'append',
      data: {
        id: 'msg-1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'seed the completed turn' }],
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 4,
      surfaceOp: 'append',
      data: {
        turn: 0,
        step: 1,
        message: {
          id: 'msg-2',
          role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'ok' }],
        },
        stream: [],
      },
    },
    { type: 'step/end', seq: 4, time: 5, data: { turn: 0, step: 1 } },
    { type: 'turn/end', seq: 5, time: 6, data: { turn: 0, reason: { kind: 'completed' } } },
  ]
}

/**
 * Encode one V3 Session as the concatenated-zstd JSONL artifact a JSONL
 * persistence backend reads.
 */
export function v3SessionBytes(id: string, cwd: string): Buffer {
  const header = {
    version: 3,
    id,
    createdAt: 1_700_000_000_000,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
  }
  const rows = [
    releasedV3SessionFormatCodec.encodeHeader(header as never, 0),
    ...completedTurnEvents().map(event => releasedV3SessionFormatCodec.encodeEvent(event as never)),
  ]
  return Buffer.concat(rows.map(row => frame(JSON.stringify(row))))
}
