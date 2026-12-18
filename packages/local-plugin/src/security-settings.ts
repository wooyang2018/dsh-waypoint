/**
 * Optional capability switches for the local remote-development plugin.
 *
 * These are guardrails around the plugin's own behaviour, not a security
 * boundary against a stolen remote-agent token. They are persisted locally and
 * default to the shipped behaviour so an upgrade never turns a working feature
 * off silently.
 *
 * @module dsh-waypoint/security-settings
 */

/** User-controlled capability switches. */
export interface SecuritySettings {
  /** Publish remote loopback ports on local loopback (dev servers, remote Web UI). */
  readonly allowPortForwarding: boolean
  /** Create and attach interactive PTY terminals on remote hosts. */
  readonly allowRemoteTerminal: boolean
  /** Copy the local model key to a remote host or proxy model traffic back to this machine. */
  readonly allowLocalModelCredentials: boolean
}

/** Keys in render order. */
export const SECURITY_SETTING_KEYS = [
  'allowPortForwarding',
  'allowRemoteTerminal',
  'allowLocalModelCredentials',
] as const

/** One switch key. */
export type SecuritySettingKey = (typeof SECURITY_SETTING_KEYS)[number]

/** Shipped defaults preserve the existing behaviour. */
export const SECURITY_SETTINGS_DEFAULT: SecuritySettings = {
  allowPortForwarding: true,
  allowRemoteTerminal: true,
  allowLocalModelCredentials: true,
}

/** Effective capabilities after combining the switches with profile configuration. */
export interface SecurityEffective {
  readonly allowPortForwarding: boolean
  readonly allowRemoteTerminal: boolean
  readonly allowLocalModelCredentials: boolean
}

/** Snapshot consumed by the Settings card and host cards. */
export interface SecurityState {
  readonly settings: SecuritySettings
  readonly effective: SecurityEffective
  /**
   * Capabilities whose switch is on but whose profile configuration disables
   * the underlying feature.
   */
  readonly locked: {
    readonly allowPortForwarding: boolean
    readonly allowLocalModelKeyCopy: boolean
  }
}

/** Snapshot used by browser code before the first Host state arrives. */
export const DEFAULT_SECURITY_STATE: SecurityState = {
  settings: SECURITY_SETTINGS_DEFAULT,
  effective: {
    allowPortForwarding: true,
    allowRemoteTerminal: true,
    allowLocalModelCredentials: true,
  },
  locked: {
    allowPortForwarding: false,
    allowLocalModelKeyCopy: false,
  },
}

/**
 * Combine switches with the profile configuration that also gates a feature.
 *
 * `portForwarding: false` and `copyModelKey: false` remain authoritative: the
 * Settings switch cannot re-enable something the profile explicitly disabled.
 */
export function resolveSecurityState(
  settings: SecuritySettings,
  config: { readonly portForwarding: boolean; readonly copyModelKey: boolean },
): SecurityState {
  return {
    settings: { ...settings },
    effective: {
      allowPortForwarding: config.portForwarding && settings.allowPortForwarding,
      allowRemoteTerminal: settings.allowRemoteTerminal,
      // The switch covers both local credential paths. `copyModelKey: false`
      // only narrows the direct-copy half; the local proxy remains governed by
      // the switch alone.
      allowLocalModelCredentials: settings.allowLocalModelCredentials,
    },
    locked: {
      allowPortForwarding: !config.portForwarding,
      allowLocalModelKeyCopy: !config.copyModelKey,
    },
  }
}

/** Read switches out of one possibly malformed preferences section. */
export function readSecuritySettings(section: unknown, warnings: string[]): SecuritySettings {
  const settings: { -readonly [K in SecuritySettingKey]: boolean } = { ...SECURITY_SETTINGS_DEFAULT }
  if (typeof section !== 'object' || section === null || Array.isArray(section)) {
    if (section !== undefined) warnings.push('preferences security is not an object; using defaults')
    return settings
  }
  const values = section as Record<string, unknown>
  for (const key of SECURITY_SETTING_KEYS) {
    if (!(key in values)) continue
    const value = values[key]
    if (typeof value !== 'boolean') {
      warnings.push(`preferences security.${key} is not a boolean; using default`)
      continue
    }
    settings[key] = value
  }
  return settings
}
