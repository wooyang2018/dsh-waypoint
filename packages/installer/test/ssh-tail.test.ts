import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { lastOutputLine } from '../src/ssh.ts'

describe('lastOutputLine', () => {
  it('reports the step a hung bootstrap had reached', () => {
    const chunks = [
      Buffer.from('dsh-waypoint: node ready (v22.19.0)\ndsh-waypoint: installing pnpm@11.21.0\n'),
      Buffer.from('dsh-waypoint: adding plugin to profile web'),
    ]
    assert.equal(lastOutputLine(chunks), 'dsh-waypoint: adding plugin to profile web')
  })

  it('ignores trailing blank lines and carriage returns', () => {
    assert.equal(lastOutputLine([Buffer.from('one\r\ntwo\r\n\r\n')]), 'two')
    assert.equal(lastOutputLine([Buffer.from('one\n'), Buffer.from('\n \n')]), 'one')
  })

  it('answers an empty string when nothing was printed', () => {
    assert.equal(lastOutputLine([]), '')
    assert.equal(lastOutputLine([Buffer.from('\n\n')]), '')
  })

  it('bounds what it relays into an error message', () => {
    assert.equal(lastOutputLine([Buffer.from('x'.repeat(900))]).length, 300)
  })
})
