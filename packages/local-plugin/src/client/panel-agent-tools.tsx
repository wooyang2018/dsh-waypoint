/**
 * Settings → 远程开发 → Agent tools.
 *
 * One switch per tool group plus the names it governs. The groups come from
 * `agent-tools.ts`, which the host also uses to register (and gate) the tools,
 * so the card cannot drift from what the model actually receives.
 *
 * @module dsh-waypoint/client/panel-agent-tools
 */

import { useState } from 'react'
import {
  AGENT_TOOL_GROUPS,
  AGENT_TOOL_GROUP_ORDER,
  AGENT_TOOL_NAMES,
  type AgentToolGroup,
  type AgentToolSettings,
} from '../agent-tools.ts'
import type { HostsApi } from './api.ts'
import { localizedError } from './errors.ts'
import { fill } from './fill.ts'
import type { CopyKey, Translate } from './locale.ts'

/** Copy key per group, in render order. */
const GROUP_LABEL: Record<AgentToolGroup, CopyKey> = {
  hosts: 'settings.agentTools.hosts',
  workspaces: 'settings.agentTools.workspaces',
  sessions: 'settings.agentTools.sessions',
}

interface AgentToolsCardProps {
  readonly api: HostsApi
  readonly t: Translate
  readonly settings: AgentToolSettings
  /** Re-read host state after a successful save. */
  readonly onChanged: () => Promise<void>
}

/** Render the Agent tools card. */
export function AgentToolsCard({ api, t, settings, onChanged }: AgentToolsCardProps) {
  const [saving, setSaving] = useState<AgentToolGroup | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function toggle(group: AgentToolGroup, enabled: boolean): Promise<void> {
    if (saving !== null) return
    setSaving(group)
    setError(null)
    try {
      const patch: Partial<Record<AgentToolGroup, boolean>> = {}
      patch[group] = enabled
      await api.setAgentTools(patch)
      await onChanged()
    } catch (failure) {
      // The switch is authoritative on the host; a failed write leaves the
      // previous value in place, so the card shows the error instead of a
      // locally-flipped control that the next poll would silently undo.
      setError(localizedError(t, failure, t('error.operationFailed')))
    } finally {
      setSaving(null)
    }
  }

  return (
    <section className="dshwp-card">
      <div className="dshwp-section-title">
        <h3>{t('settings.agentTools.title')}</h3>
        <span className="dshwp-hint">
          {fill(t, 'settings.agentTools.cost', { count: String(AGENT_TOOL_NAMES.length) })}
        </span>
      </div>

      <p className="dshwp-hint">{t('settings.agentTools.intro')}</p>

      <div className="dshwp-agent-groups">
        {AGENT_TOOL_GROUP_ORDER.map(group => (
          <div className="dshwp-agent-group" key={group}>
            <div className="dshwp-agent-row">
              <span className="dshwp-agent-name">
                {t(GROUP_LABEL[group])}
                <span className="dshwp-agent-count">· {AGENT_TOOL_GROUPS[group].length}</span>
              </span>
              <label className="dshwp-switch">
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings[group]}
                  aria-label={t(GROUP_LABEL[group])}
                  disabled={saving !== null}
                  onChange={event => { void toggle(group, event.target.checked) }}
                />
                <span className="dshwp-switch-track" aria-hidden="true" />
                <span className="dshwp-switch-text">
                  {settings[group] ? t('settings.agentTools.on') : t('settings.agentTools.off')}
                </span>
              </label>
            </div>

            {/* A direct consequence of this switch, not a general footnote:
                workspace/session tools need a hostId the host tools normally
                provide. Shown only while the group is off. */}
            {group === 'hosts' && !settings.hosts && (
              <p className="dshwp-agent-note" role="status">{t('settings.agentTools.note')}</p>
            )}

            <div className="dshwp-agent-tools">
              {AGENT_TOOL_GROUPS[group].map(name => (
                <code key={name} className="dshwp-tool-chip">{name}</code>
              ))}
            </div>
          </div>
        ))}
      </div>

      {saving !== null && (
        <span className="dshwp-detail" role="status">{t('settings.agentTools.saving')}</span>
      )}
      {error !== null && (
        <p className="dshwp-banner dshwp-banner-error" role="alert">{error}</p>
      )}
    </section>
  )
}
