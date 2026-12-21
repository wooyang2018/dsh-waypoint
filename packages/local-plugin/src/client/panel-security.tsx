/**
 * Settings → Remote development → Security capabilities.
 *
 * Three switches govern capabilities that are optional for the plugin's core
 * remote-development flow. Turning one off is confirmed because it can stop
 * active forwards, close remote terminals, or disconnect hosts using local
 * model credentials.
 *
 * @module dsh-waypoint/client/panel-security
 */

import { useState } from 'react'
import type {
  SecuritySettingKey,
  SecurityState,
} from '../security-settings.ts'
import type { HostsApi } from './api.ts'
import { localizedError } from './errors.ts'
import type { CopyKey, Translate } from './locale.ts'

const LABEL: Record<SecuritySettingKey, CopyKey> = {
  allowPortForwarding: 'settings.security.portForwarding',
  allowRemoteTerminal: 'settings.security.remoteTerminal',
  allowLocalModelCredentials: 'settings.security.localModelCredentials',
}

const HELP: Record<SecuritySettingKey, CopyKey> = {
  allowPortForwarding: 'settings.security.portForwardingHelp',
  allowRemoteTerminal: 'settings.security.remoteTerminalHelp',
  allowLocalModelCredentials: 'settings.security.localModelCredentialsHelp',
}

interface SecurityCardProps {
  readonly api: HostsApi
  readonly t: Translate
  readonly security: SecurityState
  /** Re-read host state after a successful save. */
  readonly onChanged: () => Promise<void>
}

/** Render the capability switches. */
export function SecurityCard({ api, t, security, onChanged }: SecurityCardProps) {
  const [saving, setSaving] = useState<SecuritySettingKey | null>(null)
  const [pending, setPending] = useState<SecuritySettingKey | null>(null)
  const [error, setError] = useState<string | null>(null)

  const checked = (key: SecuritySettingKey): boolean => {
    if (key === 'allowPortForwarding') return security.effective.allowPortForwarding
    if (key === 'allowRemoteTerminal') return security.effective.allowRemoteTerminal
    return security.effective.allowLocalModelCredentials
  }

  const locked = (key: SecuritySettingKey): boolean =>
    key === 'allowPortForwarding' && security.locked.allowPortForwarding

  async function apply(key: SecuritySettingKey, enabled: boolean): Promise<void> {
    if (saving !== null) return
    setSaving(key)
    setError(null)
    try {
      const patch: { -readonly [K in SecuritySettingKey]?: boolean } = {}
      patch[key] = enabled
      await api.setSecuritySettings(patch)
      setPending(null)
      await onChanged()
    } catch (failure) {
      setError(localizedError(t, failure, t('error.operationFailed')))
    } finally {
      setSaving(null)
    }
  }

  function request(key: SecuritySettingKey, enabled: boolean): void {
    if (saving !== null) return
    if (!enabled) {
      setPending(key)
      return
    }
    void apply(key, true)
  }

  return (
    <section className="dshwp-card">
      <div className="dshwp-section-title">
        <h3>{t('settings.security.title')}</h3>
        {saving !== null && (
          <span className="dshwp-hint" role="status">{t('settings.security.saving')}</span>
        )}
      </div>
      <p className="dshwp-hint">{t('settings.security.intro')}</p>

      <div className="dshwp-agent-groups">
        {(['allowPortForwarding', 'allowRemoteTerminal', 'allowLocalModelCredentials'] as const).map(key => (
          <div className="dshwp-agent-group" key={key}>
            <div className="dshwp-agent-row">
              <span className="dshwp-agent-name">
                {t(LABEL[key])}
                <span
                  className="dshwp-help"
                  role="img"
                  title={t(HELP[key])}
                  aria-label={t(HELP[key])}
                  tabIndex={0}
                >
                  ?
                </span>
              </span>
              <label className="dshwp-switch">
                <input
                  type="checkbox"
                  role="switch"
                  checked={checked(key)}
                  aria-label={t(LABEL[key])}
                  disabled={saving !== null || locked(key)}
                  onChange={event => { request(key, event.target.checked) }}
                />
                <span className="dshwp-switch-track" aria-hidden="true" />
                <span className="dshwp-switch-text">
                  {locked(key)
                    ? t('settings.security.lockedByConfig')
                    : checked(key) ? t('settings.security.on') : t('settings.security.off')}
                </span>
              </label>
            </div>
            {key === 'allowLocalModelCredentials' && security.locked.allowLocalModelKeyCopy && checked(key) && (
              <p className="dshwp-detail dshwp-field-note">{t('settings.security.keyCopyLocked')}</p>
            )}
          </div>
        ))}
      </div>

      {pending !== null && (
        <div className="dshwp-confirm dshwp-confirm-warn" role="alertdialog" aria-label={t(LABEL[pending])}>
          <span>{t('settings.security.confirmDisable')}</span>
          <button
            type="button"
            className="dshwp-button dshwp-button-small dshwp-button-primary"
            disabled={saving !== null}
            onClick={() => { void apply(pending, false) }}
          >
            {t('settings.security.confirmAction')}
          </button>
          <button
            type="button"
            className="dshwp-button dshwp-button-small"
            disabled={saving !== null}
            onClick={() => { setPending(null) }}
          >
            {t('settings.cancel')}
          </button>
        </div>
      )}

      {error !== null && (
        <p className="dshwp-banner dshwp-banner-error" role="alert">{error}</p>
      )}
    </section>
  )
}
