import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { readSecuritySettings, resolveSecurityState, SECURITY_SETTINGS_DEFAULT } from '../../src/security-settings.ts'
import { PreferencesStore, PREFERENCES_VERSION } from '../../src/preferences.ts'

const temporary: string[] = []

after(async () => {
  await Promise.all(temporary.map(dir => rm(dir, { recursive: true, force: true })))
})

describe('security capability settings', () => {
  it('defaults every optional capability to the shipped behaviour', () => {
    assert.deepEqual({ ...SECURITY_SETTINGS_DEFAULT }, {
      allowPortForwarding: true,
      allowRemoteTerminal: true,
      allowLocalModelCredentials: true,
    })
    const state = resolveSecurityState(SECURITY_SETTINGS_DEFAULT, { portForwarding: true, copyModelKey: true })
    assert.deepEqual(state.effective, {
      allowPortForwarding: true,
      allowRemoteTerminal: true,
      allowLocalModelCredentials: true,
    })
    assert.deepEqual(state.locked, { allowPortForwarding: false, allowLocalModelKeyCopy: false })
  })

  it('lets profile configuration narrow a switch without being overridden from Settings', () => {
    const state = resolveSecurityState(SECURITY_SETTINGS_DEFAULT, { portForwarding: false, copyModelKey: false })
    assert.equal(state.effective.allowPortForwarding, false)
    assert.equal(state.locked.allowPortForwarding, true)
    assert.equal(state.effective.allowLocalModelCredentials, true)
    assert.equal(state.locked.allowLocalModelKeyCopy, true)
  })

  it('falls back field by field on malformed security preferences', () => {
    const warnings: string[] = []
    const read = readSecuritySettings({
      allowPortForwarding: false,
      allowRemoteTerminal: 'nope',
    }, warnings)
    assert.equal(read.allowPortForwarding, false)
    assert.equal(read.allowRemoteTerminal, true)
    assert.equal(read.allowLocalModelCredentials, true)
    assert.match(warnings.join('\n'), /security\.allowRemoteTerminal/u)
    const nonObject: string[] = []
    assert.deepEqual({ ...readSecuritySettings([], nonObject) }, { ...SECURITY_SETTINGS_DEFAULT })
    assert.match(nonObject.join('\n'), /security is not an object/u)
  })
})

describe('security preferences persistence', () => {
  it('keeps older preference documents compatible and defaults security when absent', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dshwp-security-prefs-'))
    temporary.push(home)
    const file = join(home, 'preferences.json')
    await writeFile(file, JSON.stringify({
      version: PREFERENCES_VERSION,
      agentTools: { hosts: true, workspaces: false, sessions: true },
    }))
    const loaded = await new PreferencesStore(file).load()
    assert.deepEqual({ ...loaded.agentTools }, { hosts: true, workspaces: false, sessions: true })
    assert.deepEqual({ ...loaded.security }, { ...SECURITY_SETTINGS_DEFAULT })
    assert.deepEqual(loaded.warnings, [])
  })

  it('round-trips security switches alongside agent tool switches', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dshwp-security-prefs-'))
    temporary.push(home)
    const file = join(home, 'preferences.json')
    const store = new PreferencesStore(file)
    const tools = { hosts: true, workspaces: false, sessions: true }
    await store.save(tools, {
      allowPortForwarding: false,
      allowRemoteTerminal: true,
      allowLocalModelCredentials: false,
    })
    const loaded = await new PreferencesStore(file).load()
    assert.deepEqual({ ...loaded.agentTools }, tools)
    assert.deepEqual({ ...loaded.security }, {
      allowPortForwarding: false,
      allowRemoteTerminal: true,
      allowLocalModelCredentials: false,
    })
    const document = JSON.parse(await readFile(file, 'utf8')) as { security: Record<string, boolean> }
    assert.deepEqual(document.security, {
      allowPortForwarding: false,
      allowRemoteTerminal: true,
      allowLocalModelCredentials: false,
    })
  })
})
