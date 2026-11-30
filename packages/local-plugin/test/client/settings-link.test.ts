import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readSettingsJumpLabels, type CopyReader } from '../../src/client/settings-link.ts'

/**
 * The jump into DSH's Settings is addressed by DSH's own accessible names, so
 * these labels are the whole contract between the two: a name this build does
 * not register must stay undefined rather than become "click the control that
 * looks like Settings".
 */
describe('settings jump labels', () => {
  const reader = (texts: Record<string, string>): CopyReader => (namespace, key) => texts[`${namespace}/${key}`]

  it('reads the shell trigger and the account menu from DSH namespaces', () => {
    const labels = readSettingsJumpLabels(reader({
      'settings/trigger': '设置',
      'settings.account/menu': '账号菜单',
      'settings.account/settings': '设置',
    }))
    assert.deepEqual(labels, { trigger: '设置', accountMenu: '账号菜单', accountSettings: '设置' })
  })

  it('reads the English labels from the same keys', () => {
    const labels = readSettingsJumpLabels(reader({
      'settings/trigger': 'Settings',
      'settings.account/menu': 'Account menu',
      'settings.account/settings': 'Settings',
    }))
    assert.deepEqual(labels, { trigger: 'Settings', accountMenu: 'Account menu', accountSettings: 'Settings' })
  })

  it('leaves every label absent when the namespaces are not registered', () => {
    // The locale service answers a miss with the key itself, and a plugin that
    // asks before DSH's own dictionaries load gets exactly that.
    const labels = readSettingsJumpLabels((_namespace, key) => key)
    assert.deepEqual(labels, { trigger: undefined, accountMenu: undefined, accountSettings: undefined })
  })

  it('treats an empty or blank text as absent', () => {
    const labels = readSettingsJumpLabels(reader({
      'settings/trigger': '',
      'settings.account/menu': '   ',
      'settings.account/settings': 'Settings',
    }))
    assert.equal(labels.trigger, undefined)
    assert.equal(labels.accountMenu, undefined)
    assert.equal(labels.accountSettings, 'Settings', 'one resolved label is enough to keep the others independent')
  })
})
