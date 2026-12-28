/**
 * Actionable sentences for Forge failures owned by waypoint.
 *
 * Native Forge refused calls keep their own message. Only waypoint's
 * `waypoint/forge-unavailable` failures need prose, and the native Forge UI
 * renders a RemoteResult's message rather than a waypoint `ui` key. The
 * browser's locale service is not present in the Host process, so the durable
 * DSH locale preference is read when it is available. An unselected preference
 * follows the browser in DSH and cannot be observed here; English is the
 * documented fallback, as it is in DSH's own dictionaries.
 *
 * @module dsh-waypoint/remote/forge-copy
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ManagedBundleUnavailableReason } from '@dsh-waypoint/protocol'

/** Languages the plugin dictionaries and these messages support. */
export type ForgeCopyLanguage = 'zh' | 'en'

const EN = {
  'not-connected': 'The remote host is not connected. Reconnect it and try the Forge panel again.',
  'capability-missing':
    'The remote DSH is not serving Forge for mirrored Sessions. Enable the official Forge bundle in the remote DSH, or turn on auto provisioning for this host and reconnect.',
  'ensure.manager-unavailable':
    'The remote DSH has no running native plugin manager, so Forge could not be enabled. Check the remote DSH installation. Native report: {message}',
  'ensure.bundle-missing':
    'The official Forge bundle is missing from the remote DSH installation. Update or reinstall the remote DSH. Native report: {message}',
  'ensure.bundle-incompatible':
    'The official Forge bundle is not compatible with the remote DSH version or platform. Update the remote DSH. Native report: {message}',
  'ensure.native-failed':
    'The remote native plugin manager could not enable Forge: {message}',
  'ensure.runtime-missing':
    'The remote native plugin manager accepted Forge, but its panel or worktree service is not running yet. Restart the remote DSH or inspect its logs, then reconnect. Native report: {message}',
  'ensure.preferences-unreadable':
    'The remote managed-bundle preferences could not be read or saved, so Forge was not enabled automatically. Restore permissions on the remote DSH home, then reconnect. Native report: {message}',
  'ensure.restart-required-none':
    'Forge was enabled on the remote host, but the remote DSH must be restarted before it serves Forge. This profile does not start or restart the remote automatically (remoteStart is none); restart it manually and reconnect. Native reason: {reason}',
  'ensure.restart-required-used':
    'Forge still reports that the remote DSH needs a restart after this connection cycle already used its one automatic restart. Restart the remote DSH manually or reconnect to try again. Native reason: {reason}',
  'ensure.restart-failed':
    'Forge was enabled on the remote host, but the automatic restart of the remote DSH failed: {message}. Check the remote DSH and reconnect. Native reason: {reason}',
  'ensure-not-ready':
    'Forge is not ready on this remote connection: {message} Reconnect to check again.',
  'materialize-failed': 'The remote Session for this mirrored draft could not be created for Forge: {message}',
  'transport-failed': 'Could not communicate with the remote Forge panel: {message}',
  'native-unavailable':
    'The remote native Forge bridge is not available right now: {message} Reconnect to check again.',
} as const

export type ForgeCopyTemplate = keyof typeof EN

const ZH: Record<ForgeCopyTemplate, string> = {
  'not-connected': '远端主机当前未连接。请重新连接后再打开 Forge 面板。',
  'capability-missing':
    '远端 DSH 当前没有为镜像会话提供 Forge。请在远端 DSH 启用官方 Forge 套件，或为本主机开启自动 provision 后重新连接。',
  'ensure.manager-unavailable':
    '远端 DSH 没有正在运行的原生插件管理器，因此无法启用 Forge。请检查远端 DSH 安装。原生报告：{message}',
  'ensure.bundle-missing':
    '远端 DSH 安装中缺少官方 Forge 套件。请更新或重新安装远端 DSH。原生报告：{message}',
  'ensure.bundle-incompatible':
    '官方 Forge 套件与远端 DSH 的版本或平台不兼容。请更新远端 DSH。原生报告：{message}',
  'ensure.native-failed': '远端原生插件管理器未能启用 Forge：{message}',
  'ensure.runtime-missing':
    '远端原生插件管理器已接受 Forge，但它的面板或工作树服务尚未运行。请重启远端 DSH 或查看其日志，然后重新连接。原生报告：{message}',
  'ensure.preferences-unreadable':
    '无法读取或保存远端托管套件的偏好，因此没有自动启用 Forge。请恢复远端 DSH home 的权限后重新连接。原生报告：{message}',
  'ensure.restart-required-none':
    '已在远端主机启用 Forge，但远端 DSH 需要重启后才会提供 Forge。当前配置不会自动启动或重启远端（remoteStart 为 none）；请手动重启后重新连接。原生原因：{reason}',
  'ensure.restart-required-used':
    'Forge 仍报告远端 DSH 需要重启，但本连接周期已经用过唯一一次自动重启。请手动重启远端 DSH，或重新连接再试一次。原生原因：{reason}',
  'ensure.restart-failed':
    '已在远端主机启用 Forge，但自动重启远端 DSH 失败：{message}。请检查远端 DSH 后重新连接。原生原因：{reason}',
  'ensure-not-ready': '本远端连接的 Forge 尚未就绪：{message} 请重新连接再检查。',
  'materialize-failed': '无法为这个镜像草稿创建 Forge 所需的远端会话：{message}',
  'transport-failed': '无法与远端 Forge 面板通信：{message}',
  'native-unavailable': '远端原生 Forge 桥当前不可用：{message} 请重新连接再检查。',
}

interface SettingsDescriber {
  describe(options?: { readonly redactSecrets?: boolean }): readonly { readonly ns?: unknown; readonly value?: unknown }[]
}

/**
 * Pick the Host-visible UI language without writing or subscribing to DSH
 * settings. A composition without a settings service uses English.
 *
 * @param ctx - local plugin context.
 * @returns the plugin language to use for waypoint's own Forge sentences.
 */
export function forgeCopyLanguage(ctx: Context): ForgeCopyLanguage {
  try {
    const settings = ctx.get('settings') as unknown as SettingsDescriber | undefined
    if (settings === undefined || typeof settings.describe !== 'function') return 'en'
    const locale = settings.describe({ redactSecrets: true }).find(item => item.ns === 'locale')
    const preference = (locale?.value as { readonly preference?: unknown } | undefined)?.preference
    return typeof preference === 'string' && preference.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  } catch {
    return 'en'
  }
}

/**
 * Render one waypoint-owned Forge failure sentence.
 *
 * @param language - selected plugin language.
 * @param template - message key.
 * @param params - substitutions named by the template.
 * @returns the complete sentence.
 */
export function forgeCopy(
  language: ForgeCopyLanguage,
  template: ForgeCopyTemplate,
  params: Readonly<Record<string, string>> = {},
): string {
  let text: string = (language === 'zh' ? ZH : EN)[template]
  for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, value)
  return text
}

/** Render the actionable explanation for one native ensure reason. */
export function ensureUnavailableCopy(
  language: ForgeCopyLanguage,
  reason: ManagedBundleUnavailableReason,
  message: string,
): string {
  return forgeCopy(language, `ensure.${reason}` as ForgeCopyTemplate, { message })
}
