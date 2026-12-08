import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { RemoteUiError } from '../../src/client/api.ts'
import { formatUiText, localizedError } from '../../src/client/errors.ts'
import { en, zh, type CopyKey } from '../../src/client/locale.ts'
import { toHostView, idleRuntime, HOST_PHASES, type HostRecord } from '../../src/hosts/types.ts'
import { HOST_DETAILS, UI_TEXT_KEYS, uiForErrorCode } from '../../src/messages.ts'

const t = (key: CopyKey): string => zh[key]

describe('plugin localization', () => {
  it('has both dictionaries for every host status and UI message key', () => {
    for (const phase of HOST_PHASES) {
      // `phase.*` is read through `` `phase.${host.phase}` ``, so nothing but
      // this loop connects the union to the dictionaries.
      assert.ok(`phase.${phase}` in zh, `missing zh phase.${phase}`)
      assert.ok(`phase.${phase}` in en, `missing en phase.${phase}`)
    }
    for (const detail of HOST_DETAILS) {
      assert.ok(`detail.${detail}` in zh, `missing zh detail.${detail}`)
      assert.ok(`detail.${detail}` in en, `missing en detail.${detail}`)
    }
    for (const key of UI_TEXT_KEYS) {
      assert.ok(key in zh, `missing zh ${key}`)
      assert.ok(key in en, `missing en ${key}`)
    }
  })

  it('keeps the two dictionaries in step', () => {
    // A key present in one language and absent from the other renders the
    // missing-translation fallback, which reads as a bug in the UI and is
    // invisible until someone switches language. Guarding the whole key set
    // catches a half-applied rename, which is how `settings.rediscover` once
    // survived after its only call site was deleted.
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    assert.deepEqual(zhKeys, enKeys, 'zh and en must define the same keys')
  })

  it('has no empty copy in either dictionary', () => {
    // `en['settings.hostsUnit']` was `''` while `zh` had `台`, and the panel
    // rendered `{count} {t('settings.hostsUnit')}` — so the English page showed
    // "3 " with a trailing space and a visible element holding no text. Parity
    // alone could not catch it: the key existed in both languages. Nothing else
    // did either, because the handful of explicit non-empty assertions below
    // named their keys one at a time and this one was never listed.
    //
    // A blank value is never right. Both a whitespace-only string and an empty
    // one produce the same dangling gap, so both fail here; a template that is
    // only a placeholder (`{count}`) is legitimate copy, which is why this is a
    // trim test rather than a "must contain a letter" test.
    for (const [key, value] of Object.entries(zh)) {
      assert.ok(value.trim().length > 0, `zh ${key} is blank`)
    }
    for (const [key, value] of Object.entries(en)) {
      assert.ok(value.trim().length > 0, `en ${key} is blank`)
    }
  })

  it('keeps every {placeholder} named the same in both languages', () => {
    // `fill()` substitutes whatever names a case passes; a template that spells
    // one of them differently renders the raw `{count} sessions` instead of a
    // number. Nothing checked this: `formatUiText` and `fill` both replace by
    // name, so a rename applied to one language only is a silent, renderable
    // defect — and the ordinary `t()` render path cannot see it either, because
    // the placeholder is just text until something substitutes it.
    //
    // The assertion is set equality of the names, not string equality: word
    // order belongs to the language, and `{a} of {b}` versus `{b} 的 {a}` is
    // correct while a shared template is not required. Repeating a name within
    // one sentence is legitimate copy — `ports.mismatch` names the remote port
    // twice on purpose, once for the value and once for the links that break
    // because of it — so the comparison is between deduplicated name sets, and
    // the *count* of each name is compared across the two languages.
    const names = (template: string): string[] =>
      [...template.matchAll(/\{(\w+)\}/gu)].map(match => match[1] ?? '').sort()
    // 24 keys carried placeholders when this was written; a key that gains one
    // on one side only is exactly what this loop exists to catch.
    let withPlaceholders = 0
    for (const key of Object.keys(zh) as CopyKey[]) {
      const zhNames = names(zh[key])
      const enNames = names(en[key])
      assert.deepEqual(zhNames, enNames,
        `${key} must name the same placeholders, with the same multiplicity, in both languages: `
          + `zh has ${JSON.stringify(zhNames)}, en has ${JSON.stringify(enNames)}`)
      if (zhNames.length > 0) withPlaceholders += 1
    }
    assert.ok(withPlaceholders > 20,
      `expected the templated keys to outnumber the hand-checked ones, counted ${String(withPlaceholders)}`)
  })

  it('spells a count as one templated sentence rather than a number and a unit', () => {
    // The rendered form used to be `{count} {t('unit')}`, which forces a unit
    // word into every language and cannot express a plural. One template per
    // sentence is what lets `en` say "2 in total" and `zh` say "共 2 台".
    for (const key of ['settings.hostsCount'] as const) {
      assert.match(zh[key], /\{count\}/u, `zh ${key} must interpolate the count`)
      assert.match(en[key], /\{count\}/u, `en ${key} must interpolate the count`)
      // The retired unit key would still be here if the call site had been
      // reverted, and its presence is what makes the dangling gap possible.
      assert.equal('settings.hostsUnit' in zh, false, 'zh must not keep the retired unit key')
      assert.equal('settings.hostsUnit' in en, false, 'en must not keep the retired unit key')
    }
  })

  it('points to the Agent tools card from the subtitle without a hard break', () => {
    assert.match(zh['settings.subtitle.body'], /Agent 工具/u)
    assert.match(en['settings.subtitle.body'], /Agent tools/u)
    // The line break is left to the paragraph's width; a `\n` would turn the
    // hint into a fixed split that reads as a layout bug at other widths.
    assert.doesNotMatch(`${zh['settings.subtitle.lead']} ${zh['settings.subtitle.body']}`, /\n/u)
    for (const key of [
      'settings.agentTools.title',
      'settings.agentTools.intro',
      'settings.agentTools.cost',
      'settings.agentTools.hosts',
      'settings.agentTools.workspaces',
      'settings.agentTools.sessions',
      'settings.agentTools.on',
      'settings.agentTools.off',
      'settings.agentTools.saving',
      'settings.agentTools.note',
    ] as const) {
      assert.ok(zh[key].length > 0, `zh ${key} is empty`)
      assert.ok(en[key].length > 0, `en ${key} is empty`)
    }
    assert.match(zh['settings.agentTools.cost'], /\{count\}/u)
    assert.match(en['settings.agentTools.cost'], /\{count\}/u)
    assert.match(zh['settings.agentTools.note'], /hostId/u)
    assert.match(en['settings.agentTools.note'], /hostId/u)
  })

  it('names an action and its object in the host menu', () => {
    // The overflow menu is read without the host row's context, so a bare verb
    // ("Reinstall", "Remove") leaves the object implicit. Each entry states it.
    for (const key of ['settings.reprovision', 'settings.remove', 'settings.installNode'] as const) {
      assert.doesNotMatch(zh[key], /^(重新安装|删除|远端 Node\.js)$/u, `zh ${key} still names no object`)
      assert.doesNotMatch(en[key], /^(Reinstall|Remove|Remote Node\.js)$/u, `en ${key} still names no object`)
    }
    // The retired recovery action must stay gone from both dictionaries.
    assert.equal('settings.rediscover' in zh, false, 'zh must not keep the retired rediscover key')
    assert.equal('settings.rediscover' in en, false, 'en must not keep the retired rediscover key')
    // "Manage" described a panel that no longer exists, so the label had to go
    // back to naming the result of clicking.
    assert.equal('settings.manageNode' in zh, false, 'zh must not keep the retired manage label')
    assert.equal('settings.manageNode' in en, false, 'en must not keep the retired manage label')
  })

  it('localizes errors by stable UI key without leaking the raw host message', () => {
    const failure = new RemoteUiError('agent/unavailable', '远端自动安装失败：中文原始错误', {}, { key: 'error.agentUnavailable' })
    assert.equal(localizedError(t, failure, zh['error.unknown']), zh['error.agentUnavailable'])
    assert.notEqual(localizedError(t, failure, zh['error.unknown']), failure.message)
    assert.equal(localizedError(t, new RemoteUiError('host/invalid', 'raw'), zh['error.unknown']), zh['error.hostInvalid'])
    assert.equal(localizedError(t, new Error('raw'), zh['error.operationFailed']), zh['error.operationFailed'])
    assert.equal(
      formatUiText(t, { key: 'error.agentVersionMismatch', params: { expected: '0.2.10', actual: '0.2.9' } }),
      '远端 Agent 版本不匹配（期望 0.2.10，实际 0.2.9）。请检查远端 profile 或安装日志。',
    )
  })

  it('maps local error codes to stable keys', () => {
    assert.equal(uiForErrorCode('ssh/tunnel-failed').key, 'error.sshTunnelFailed')
    assert.equal(uiForErrorCode('unknown/code').key, 'error.internal')
  })

  it('phrases the Node.js remedy as an action, not a dead end', () => {
    // The installer never installs a runtime, so the message has to name the
    // button that does. Telling the operator only to "install it yourself"
    // was accurate but left the one-click fix undiscoverable.
    for (const key of ['error.agentInstallNodeMissing', 'error.agentInstallNodeOutdated'] as const) {
      assert.match(zh[key], /安装远端 Node\.js/u, `zh ${key} does not name the action`)
      assert.match(en[key], /Install remote Node\.js/u, `en ${key} does not name the action`)
    }
  })

  it('words the switch labels as a state, not as the options', () => {
    // The labels sit beside the track, so they report what the host is set to.
    // Bare "开启/关闭" and "On/Off" name the two choices a reader is picking
    // between, which reads as a mislabelled control next to a switch that is
    // already showing which one is chosen. The state forms are the guard.
    assert.match(zh['settings.autoProvisionOn'], /^已/u, 'zh on-label must read as a state')
    assert.match(zh['settings.autoProvisionOff'], /^已/u, 'zh off-label must read as a state')
    for (const key of ['settings.autoProvisionOn', 'settings.autoProvisionOff'] as const) {
      assert.match(en[key], /ed$/u, `en ${key} must read as a state`)
    }
  })

  it('renders the auto-forwarded row in both languages', () => {
    // The Settings card that used to carry the `ports.*` family is gone; what
    // remains is the read-only line under a host that says which ports are
    // published. `ports.mismatch` still goes through `fill`, which takes a
    // `CopyKey`; a missing placeholder would render an empty port number rather
    // than fail.
    for (const key of ['settings.autoForwarded'] as const) {
      assert.ok(zh[key].length > 0, `zh ${key} is empty`)
      assert.ok(en[key].length > 0, `en ${key} is empty`)
    }
    for (const key of ['ports.mismatch'] as const) {
      assert.match(zh[key], /\{\w+\}/u, `zh ${key} must keep a placeholder`)
      assert.match(en[key], /\{\w+\}/u, `en ${key} must keep a placeholder`)
    }
  })

  it('renders every Node.js run sentence in both languages', () => {
    // The run has no panel: the menu entry starts it and one line on the card
    // reports it, so every sentence here is that line in one of its states.
    for (const key of [
      'node.checking',
      'node.satisfied',
      'node.installing',
      'node.installed',
    ] as const) {
      assert.ok(zh[key].length > 0, `zh ${key} is empty`)
      assert.ok(en[key].length > 0, `en ${key} is empty`)
    }
    // A successful install leaves the running agent on the previous runtime, so
    // its sentence has to name both the version it installed and the action
    // that applies it.
    for (const key of ['node.installed'] as const) {
      assert.match(zh[key], /\{version\}/u, `zh ${key} must name the installed version`)
      assert.match(en[key], /\{version\}/u, `en ${key} must name the installed version`)
      assert.match(zh[key], /重装远端 Agent/u, `zh ${key} does not name the next action`)
      assert.match(en[key], /Reinstall remote agent/u, `en ${key} does not name the next action`)
    }
    // The satisfied sentence is a result, not a refusal, and it must carry both
    // numbers the operator judges it by.
    for (const key of ['node.satisfied'] as const) {
      assert.match(zh[key], /\{version\}.*\{minimum\}/u, `zh ${key} must show both versions`)
      assert.match(en[key], /\{version\}.*\{minimum\}/u, `en ${key} must show both versions`)
    }
    // The panel-only sentences went with the panel.
    for (const key of ['node.title', 'node.plan', 'node.install', 'node.needsInstall', 'node.missing', 'node.needsReinstall', 'node.reinstallNow', 'node.close', 'node.retry'] as const) {
      assert.equal(key in zh, false, `zh must not keep the retired ${key}`)
      assert.equal(key in en, false, `en must not keep the retired ${key}`)
    }
  })

  it('names the Reinstall remote agent entry in every refusal, in both languages', () => {
    // These four sentences are the ones that tell a user to update the agent. "click
    // Reinstall" named a control the card does not carry (the menu entry is "Reinstall
    // remote agent" / 「重装远端 Agent」), and the Chinese copy carried the English verb
    // inside a Chinese sentence. Both are the kind of drift a reader notices only when
    // they go looking for the control.
    const keys = [
      'error.agentOutdated',
      'error.mirrorAttachmentUnsupported',
      'error.workspaceRenameUnsupported',
      'error.workspaceDeleteUnsupported',
    ] as const
    for (const key of keys) {
      assert.match(en[key], /"Reinstall remote agent"/u, `en ${key} must name the menu entry`)
      assert.match(zh[key], /「重装远端 Agent」/u, `zh ${key} must name the menu entry`)
      assert.doesNotMatch(zh[key], /Reinstall/u, `zh ${key} must not carry the English verb`)
    }
  })

  it('projects structured status and localized error fields into HostView', () => {
    const record: HostRecord = {
      id: 'h1', label: 'host', sshTarget: 'user@host', sshPort: null,
      remoteAgentPort: 1234, token: 'secret', autoConnect: false,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const view = toHostView(record, {
      ...idleRuntime(),
      phase: 'connected',
      detail: 'proxy',
      agentOutdated: true,
      error: 'raw host error',
      errorCode: 'agent/unavailable',
      errorUi: { key: 'error.agentUnavailable' },
    }, 'proxy')
    assert.equal(view.detail, 'proxy')
    assert.equal(view.agentOutdated, true)
    assert.deepEqual(view.errorUi, { key: 'error.agentUnavailable' })
  })
})
