/**
 * The packer's stdout contract.
 *
 * @module scripts/lib/tarball-path.test
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseTarballPath, tarballName } from './tarball-path.mjs'

describe('parseTarballPath', () => {
  it('takes the last non-empty line', () => {
    assert.equal(parseTarballPath('/out/a.tgz\n'), '/out/a.tgz')
    // A child process that inherited stdout can leave progress above the answer.
    assert.equal(parseTarballPath('building\r\n/out/a.tgz\r\n\r\n'), '/out/a.tgz')
  })

  it('answers undefined for empty output instead of guessing', () => {
    assert.equal(parseTarballPath(''), undefined)
    assert.equal(parseTarballPath('\n   \n'), undefined)
  })
})

describe('tarballName', () => {
  it('keeps a development stamp in the name', () => {
    assert.equal(
      tarballName('1.2.0-dev-20261129-abc123'),
      'dsh-waypoint-1.2.0-dev-20261129-abc123.tgz',
    )
  })
})
