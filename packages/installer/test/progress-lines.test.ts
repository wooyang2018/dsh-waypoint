import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createLineEmitter } from '../src/progress.ts'

/** Collect the lines one emitter reports. */
function collect(): { readonly lines: string[]; readonly emit: ReturnType<typeof createLineEmitter> } {
  const lines: string[] = []
  return { lines, emit: createLineEmitter(line => { lines.push(line) }) }
}

describe('line emitter', () => {
  it('joins a line split across chunks', () => {
    const { lines, emit } = collect()
    emit('stdout', 'dsh-waypoint: installing pnpm@11.')
    emit('stdout', '21.0\nagent ready\n')
    assert.deepEqual(lines, ['dsh-waypoint: installing pnpm@11.21.0', 'agent ready'])
  })

  it('keeps a stream split across two chunks apart', () => {
    // A progress bar on stderr and a stage line on stdout must not be glued into
    // one line just because their chunks arrived next to each other.
    const { lines, emit } = collect()
    emit('stdout', 'adding plugin to pro')
    emit('stderr', 'warning: proxy unreachable')
    emit('stdout', 'file web\n')
    assert.deepEqual(lines, ['adding plugin to profile web'])
  })

  it('drops blank lines and trims carriage returns', () => {
    const { lines, emit } = collect()
    emit('stdout', '\r\n  \nagent ready\r\n')
    assert.deepEqual(lines, ['agent ready'])
  })

  it('survives a handler that throws', () => {
    const emit = createLineEmitter(() => {
      throw new Error('reporting is broken')
    })
    assert.doesNotThrow(() => { emit('stdout', 'a\nb\n') })
  })

  it('bounds an unterminated remainder', () => {
    // A script that repaints with carriage returns and never ends the line must
    // not grow the buffer without bound.
    const lines: string[] = []
    const emit = createLineEmitter(line => { lines.push(line) })
    emit('stdout', 'x'.repeat(20_000))
    assert.equal(lines.length, 0)
    emit('stdout', 'y\n')
    assert.equal(lines.length, 1)
    // The kept remainder (8 KiB) plus the character that finally ended the line.
    assert.equal(lines[0]?.length, 8_193)
  })

  it('reports nothing without a handler', () => {
    const emit = createLineEmitter()
    assert.doesNotThrow(() => { emit('stdout', 'ignored\n') })
  })
})
