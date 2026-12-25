/**
 * The remote environment shared by install, restart and provisioning.
 *
 * Every public option type that describes what runs on the host derives from
 * this one shape, so a field added for the scripts cannot be forgotten by a
 * caller that only forwards options.
 *
 * @module @dsh-waypoint/installer/environment
 */

/** How the remote DSH Web host is supervised after installation. */
export type StartMode = 'systemd' | 'nohup' | 'none'

/** What both the bootstrap and the restart script place in the remote environment. */
export interface RemoteEnvironment {
  readonly profile: string
  readonly port: number
  readonly dshHome: string
  readonly dshVersion: string
  /** npm global prefix that owns `dsh`; empty asks `npm prefix -g`. */
  readonly globalPrefix?: string
  readonly start: StartMode
  /** Remote model endpoint, for example the reverse-tunnel credential proxy. */
  readonly modelBaseUrl?: string
  /** Placeholder key for the credential proxy, or the direct key. */
  readonly modelApiKey?: string
  /** Profile overlay publishing the local provider list on the remote host. */
  readonly modelRoutes?: string
  /** HTTP(S) proxy used by the remote installer. */
  readonly proxyUrl?: string
  /** Comma-separated proxy bypass list. */
  readonly noProxy?: string
}

/** Copy the remote-environment fields without introducing undefined optional keys. */
export function remoteEnvironmentOf(options: RemoteEnvironment): RemoteEnvironment {
  return {
    profile: options.profile,
    port: options.port,
    dshHome: options.dshHome,
    dshVersion: options.dshVersion,
    start: options.start,
    ...options.globalPrefix === undefined ? {} : { globalPrefix: options.globalPrefix },
    ...options.modelBaseUrl === undefined ? {} : { modelBaseUrl: options.modelBaseUrl },
    ...options.modelApiKey === undefined ? {} : { modelApiKey: options.modelApiKey },
    ...options.modelRoutes === undefined ? {} : { modelRoutes: options.modelRoutes },
    ...options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl },
    ...options.noProxy === undefined ? {} : { noProxy: options.noProxy },
  }
}
