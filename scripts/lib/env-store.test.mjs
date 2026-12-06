/**
 * `scripts/lib/env-store.mjs` finds a variable Windows persists but this process
 * cannot see.
 *
 * The failure it exists for is a release that refuses to run while the operator is
 * looking at the value in System Properties: `NPM_TOKEN` was added to the machine
 * scope after the shell (or the application that spawns the shell) started, so
 * `process.env` is missing it and every check reports it unset. A test cannot
 * reproduce that environment here, so the store is injected and the lookup order,
 * the trimming, and the platform gate are pinned instead.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { findPersistedEnv } from './env-store.mjs'

/** A store with nothing in it, recording which scopes were asked. */
function emptyStore() {
  /** @type {string[]} */
  const asked = []
  /** @type {(scope: 'Machine' | 'User', name: string) => { value?: string, error?: string }} */
  const readStore = (scope) => {
    asked.push(scope)
    return {}
  }
  return { readStore, asked }
}

/**
 * A store holding the given values.
 * @param {Partial<Record<'Machine' | 'User', string>>} values
 */
function storeOf(values) {
  /** @type {(scope: 'Machine' | 'User', name: string) => { value?: string, error?: string }} */
  const readStore = scope => {
    const value = values[scope]
    return value === undefined ? {} : { value }
  }
  return readStore
}

/**
 * A store that cannot be read, as a locked-down or missing PowerShell would be.
 * @param {string} detail
 */
function brokenStore(detail) {
  /** @type {(scope: 'Machine' | 'User', name: string) => { value?: string, error?: string }} */
  return () => ({ error: detail })
}

const NAME = 'NPM_TOKEN'
const TOKEN = 'npm_abcdefghijklmnopqrstuvwxyz0123456789'

describe('findPersistedEnv', () => {
  it('prefers the live process environment, which is a deliberate choice for one command', () => {
    const found = findPersistedEnv(NAME, {
      platform: 'win32',
      env: { [NAME]: `  ${TOKEN}  ` },
      readStore: storeOf({ Machine: 'from-the-machine-store' }),
    })
    assert.deepEqual(found, { value: TOKEN, source: 'the process environment' })
  })

  it('finds the machine scope when the process does not have the variable', () => {
    const found = findPersistedEnv(NAME, { platform: 'win32', env: {}, readStore: storeOf({ Machine: TOKEN }) })
    assert.deepEqual(found, { value: TOKEN, source: 'the Windows machine-scope environment' })
  })

  it('falls back to the user scope, and asks machine first', () => {
    const { readStore, asked } = emptyStore()
    /** @type {(scope: 'Machine' | 'User', name: string) => { value?: string, error?: string }} */
    const read = (scope, name) => {
      readStore(scope, name)
      return scope === 'User' ? { value: TOKEN } : {}
    }
    const found = findPersistedEnv(NAME, { platform: 'win32', env: {}, readStore: read })
    assert.deepEqual(found, { value: TOKEN, source: 'the Windows user-scope environment' })
    assert.deepEqual(asked, ['Machine', 'User'])
  })

  it('reports nothing when neither scope holds it, after asking both', () => {
    const { readStore, asked } = emptyStore()
    assert.equal(findPersistedEnv(NAME, { platform: 'win32', env: {}, readStore }), undefined)
    assert.deepEqual(asked, ['Machine', 'User'])
  })

  it('treats whitespace as unset, so a blank entry does not look configured', () => {
    const found = findPersistedEnv(NAME, {
      platform: 'win32',
      env: { [NAME]: '   ' },
      readStore: storeOf({ Machine: '  ', User: TOKEN }),
    })
    assert.deepEqual(found, { value: TOKEN, source: 'the Windows user-scope environment' })
  })

  it('never consults a Windows store elsewhere: POSIX has no second environment', () => {
    const { readStore, asked } = emptyStore()
    assert.equal(findPersistedEnv(NAME, { platform: 'linux', env: {}, readStore }), undefined)
    assert.deepEqual(asked, [])
  })

  it('answers only the variable it was asked for', () => {
    const found = findPersistedEnv('SOME_OTHER_TOKEN', {
      platform: 'win32',
      env: { [NAME]: TOKEN, SOME_OTHER_TOKEN: 'other' },
      readStore: storeOf({ Machine: TOKEN }),
    })
    assert.deepEqual(found, { value: 'other', source: 'the process environment' })
  })

  it('reports a store it could not read instead of claiming the variable is unset', () => {
    // The failure this exists for: PowerShell cannot run, so the lookup learns
    // nothing - and answering `undefined` told the operator their variable was
    // missing when it was sitting in System Properties.
    const found = findPersistedEnv(NAME, {
      platform: 'win32',
      env: {},
      readStore: brokenStore('spawn powershell.exe ENOENT'),
    })
    assert.deepEqual(found, {
      error: 'the Windows machine-scope environment: spawn powershell.exe ENOENT; '
        + 'the Windows user-scope environment: spawn powershell.exe ENOENT',
    })
  })

  it('still finds the value when one scope answers and the other does not', () => {
    const found = findPersistedEnv(NAME, {
      platform: 'win32',
      env: {},
      readStore: (scope) => scope === 'Machine' ? { error: 'Access is denied' } : { value: TOKEN },
    })
    assert.deepEqual(found, { value: TOKEN, source: 'the Windows user-scope environment' })
  })
})
