import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { lastOutputLine, runLocalProcess } from '../src/process.ts'

const POSIX = process.platform === 'win32' ? 'needs a POSIX shell' : false

function command(binary: string, args: string[], timeoutMs = 10_000, extra: Partial<Parameters<typeof runLocalProcess>[2]> = {}) {
  return runLocalProcess(binary, args, {
    timeoutMs,
    timeoutError: last => new Error(`timed out: ${last}`),
    ...extra,
  })
}

describe('local process core', { skip: POSIX }, () => {
  it('captures stdout, stderr and a non-zero exit status', async () => {
    const result = await command('sh', ['-c', 'echo out; echo err >&2; exit 7'])
    assert.equal(result.code, 7)
    assert.equal(result.stdout.toString(), 'out\n')
    assert.equal(result.stderr.toString(), 'err\n')
  })

  it('pipes string input and closes stdin when none is given', async () => {
    const piped = await command('sh', ['-c', 'cat'], 10_000, { input: 'hello\n' })
    assert.equal(piped.stdout.toString(), 'hello\n')
    const closed = await command('sh', ['-c', 'cat'])
    assert.equal(closed.code, 0)
  })

  it('kills a hung child and reports the last output line', async () => {
    const started = Date.now()
    await assert.rejects(
      command('sh', ['-c', 'echo working; sleep 30'], 150),
      /timed out: working/u,
    )
    assert.ok(Date.now() - started < 5_000)
  })

  it('kills a child that exceeds the output cap', async () => {
    await assert.rejects(
      command('sh', ['-c', 'head -c 100000 /dev/zero | tr "\\0" x'], 10_000, { maxBytes: 1_024 }),
      (error: unknown) => error instanceof Error,
    )
  })

  it('reports a binary that cannot be spawned', async () => {
    await assert.rejects(command('dsh-waypoint-no-such-binary', []), /ENOENT|spawn/iu)
  })
})

describe('last output line', () => {
  it('trims and keeps the final non-empty line', () => {
    assert.equal(lastOutputLine([Buffer.from('one\ntwo  \n\n')]), 'two')
  })
})
