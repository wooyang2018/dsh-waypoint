/**
 * A host service whose tunnel and port-forward children are injected.
 *
 * The lifecycle cases here are about ordering — a dispose landing in the middle
 * of a connect, two clicks publishing one port — and spawning `ssh` to observe
 * that ordering would turn each case into a question about the host instead.
 * The agent is a real HTTP server answering `health`, so the connect path under
 * test is the shipped one from `Tunnel.start`'s return value onwards.
 *
 * Not a test case: `test/support/` holds fixtures only.
 */
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PROTOCOL_VERSION } from '@dsh-waypoint/protocol'
import { listenReachable } from '../../../../scripts/test/listen.ts'
import { resolveConfig, type Config } from '../../src/config.ts'
import { hostIdFor } from '../../src/hosts/id.ts'
import { HostStore } from '../../src/hosts/store.ts'
import { RemoteHostsService } from '../../src/service.ts'
import { parseSshTarget, validateHostLabel } from '../../src/ssh/target.ts'
import type { PortForwardOptions, PortForwardTunnel } from '../../src/ssh/forward.ts'
import type { Tunnel, TunnelOptions } from '../../src/ssh/tunnel.ts'
import type { RemoteProvisioner } from '../../src/remote/provisioner.ts'
import type { discoverAgent } from '../../src/ssh/probe.ts'

/** The smallest health document `isHostInfoValue` accepts. */
export function healthDocument(): Record<string, unknown> {
  return {
    hostId: 'host-test',
    hostname: 'example-host',
    platform: 'linux',
    arch: 'x64',
    dshVersion: '0.3.0-rc.2',
    agentVersion: '1.3.0',
    home: '/home/alice',
    loginShell: '/bin/bash',
    startedAt: '2026-01-01T00:00:00.000Z',
    protocolVersion: PROTOCOL_VERSION,
    capabilities: [
      'health',
      'file.watch',
      // The shipped agent advertises this; it keeps the version check in the
      // fixture from reporting the installed agent as outdated.
      'web.url',
    ],
    workspaceCount: 0,
    modelRouteIds: [],
  }
}

/** A stand-in agent answering `GET <prefix>/health` and `/web-url`. */
export async function fakeAgent(options: {
  readonly webUrl?: Record<string, unknown>
  /** A protocol failure for `/web-url` instead of a successful answer. */
  readonly webUrlError?: { readonly code: string; readonly message: string }
  /** Override the health document's advertised capabilities. */
  readonly capabilities?: readonly string[]
  /** Override the health document's advertised agent version. */
  readonly agentVersion?: string
} = {}): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((request, response) => {
    if (request.url === '/dsh-waypoint-agent/api/v1/health') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        data: {
          ...healthDocument(),
          ...options.capabilities === undefined ? {} : { capabilities: options.capabilities },
          ...options.agentVersion === undefined ? {} : { agentVersion: options.agentVersion },
        },
      }))
      return
    }
    if (request.url === '/dsh-waypoint-agent/api/v1/web-url') {
      response.setHeader('content-type', 'application/json')
      if (options.webUrlError !== undefined) {
        response.statusCode = 503
        response.end(JSON.stringify({
          ok: false,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          error: { ...options.webUrlError, retryable: false },
        }))
        return
      }
      response.end(JSON.stringify({
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        data: options.webUrl ?? { path: '/?token=fixture-token' },
      }))
      return
    }
    response.statusCode = 404
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ ok: false, error: { code: 'route/not-found', message: 'no such route' } }))
  })
  const port = await listenReachable(server)
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

/** One agent tunnel the service started. */
export interface RecordedTunnel {
  readonly child: Tunnel
  /** How many times the service asked this child to stop. */
  readonly stopCount: () => number
}

/** One port-forward child the service started. */
export interface RecordedForward {
  readonly options: PortForwardOptions
  readonly child: PortForwardTunnel
  /** How many times the service asked this child to stop. */
  readonly stopCount: () => number
}

export interface HostServiceFixture {
  readonly service: RemoteHostsService
  readonly hostId: string
  readonly agentUrl: string
  /** Port-forward children the service started, in order. */
  readonly forwards: RecordedForward[]
  /** Agent tunnels the service started, in order. */
  readonly tunnels: RecordedTunnel[]
  /** Dispose the service, stop the agent and remove the fixture's directory. */
  close(): Promise<void>
}

/**
 * Register one host over an isolated state directory.
 *
 * The host is not connected: a case that needs a connection calls `connect`, so
 * it can decide what lands in the middle of it.
 */
export async function hostServiceFixture(overrides: {
  /** The `/web-url` answer; the default carries one launch token. */
  readonly webUrl?: Record<string, unknown>
  /** A protocol failure for `/web-url` instead of a successful answer. */
  readonly webUrlError?: { readonly code: string; readonly message: string }
  readonly capabilities?: readonly string[]
  readonly agentVersion?: string
  /** Optional agent stub replacing the built-in health/web-url fake. */
  readonly agentStub?: (options: {
    readonly webUrl?: Record<string, unknown>
    readonly capabilities?: readonly string[]
    readonly agentVersion?: string
  }) => Promise<{ url: string; close(): Promise<void> }>
  /** Optional explicit per-host autoProvision persisted with the fixture record. */
  readonly autoProvision?: boolean
  readonly startTunnel?: (options: TunnelOptions) => Promise<Tunnel>
  readonly startForward?: (options: PortForwardOptions) => Promise<PortForwardTunnel>
  /**
   * Replace the local-port planner.
   *
   * The shipped planner binds the machine's own loopback ports to ask whether one
   * is free, so a case that asserts on the resulting row is also asserting that
   * nothing else on the test machine took that port in the meantime. Cases about
   * publication ordering inject a deterministic planner instead; this fixture's
   * default stays the shipped one, so the substitution is always visible at the
   * call site.
   */
  readonly planLocalPort?: (remotePort: number,
    isFree: (port: number) => Promise<boolean>, allocate: () => Promise<number>) => Promise<number>
  /** Optional local credential resolver for credential-policy cases. */
  readonly resolveModelKey?: () => Promise<string | undefined>
  /** Optional fake provisioner for restart/install assertions. */
  readonly provisioner?: RemoteProvisioner
  /** Optional config overrides layered over the fixture defaults. */
  readonly config?: Config
  /** Credential source written on the fixture host; default `direct` keeps unrelated cases free of a local key. */
  readonly modelSource?: 'proxy' | 'direct'
  /** Optional discovery probe replacing SSH. */
  readonly discover?: typeof discoverAgent
} = {}): Promise<HostServiceFixture> {
  const home = await mkdtemp(join(tmpdir(), 'dshwp-host-service-'))
  const config = resolveConfig({
    stateDir: join(home, 'waypoint'),
    sshConfigPath: join(home, 'ssh-config'),
    // Discovery is meant to fail: the fixture host is unreachable, and the
    // endpoint comes from the record's own port and token.
    sshBinary: 'dshwp-no-such-ssh',
    autoProvision: false,
    probeTimeoutMs: 1_000,
    connectTimeoutMs: 1_000,
    ...overrides.config,
  }, { DSH_HOME: home })
  const agent = overrides.agentStub === undefined
    ? await fakeAgent({
      ...overrides.webUrl === undefined ? {} : { webUrl: overrides.webUrl },
      ...overrides.webUrlError === undefined ? {} : { webUrlError: overrides.webUrlError },
      ...overrides.capabilities === undefined ? {} : { capabilities: overrides.capabilities },
      ...overrides.agentVersion === undefined ? {} : { agentVersion: overrides.agentVersion },
    })
    : await overrides.agentStub({
      ...overrides.webUrl === undefined ? {} : { webUrl: overrides.webUrl },
      ...overrides.capabilities === undefined ? {} : { capabilities: overrides.capabilities },
      ...overrides.agentVersion === undefined ? {} : { agentVersion: overrides.agentVersion },
    })
  const port = Number(new URL(agent.url).port)
  const tunnels: RecordedTunnel[] = []
  const forwards: RecordedForward[] = []
  const startTunnel = overrides.startTunnel ?? (async () => {
    let stops = 0
    const tunnel = {
      localUrl: agent.url,
      localHost: '127.0.0.1',
      bindHost: '127.0.0.1',
      localPort: 51_000,
      pid: 4_242,
      stderr: '',
      stop: async () => { stops += 1 },
    }
    const recorded: RecordedTunnel = { child: tunnel as unknown as Tunnel, stopCount: () => stops }
    tunnels.push(recorded)
    return recorded.child
  })
  const startForward = overrides.startForward ?? (async (options: PortForwardOptions) => {
    let stops = 0
    const child = {
      localHost: options.forward.localHost,
      localPort: options.forward.localPort,
      bindHost: options.forward.bindHost ?? options.forward.localHost,
      pid: 4_243,
      stderr: '',
      stop: async () => { stops += 1 },
    } as unknown as PortForwardTunnel
    forwards.push({ options, child, stopCount: () => stops })
    return child
  })
  // The fixture host is seeded with an explicit source so cases unrelated to
  // model credentials do not need a local key to connect.
  // The custom server must report its bound loopback URL; port zero is not
  // a usable endpoint for the host record. Keep the real fixture target when
  // a caller provides an already-running test server with its own URL.
  const target = parseSshTarget(`user@127.0.0.1:${String(port === 0 ? 1 : port)}`)
  const label = validateHostLabel(target.host)
  const hostId = hostIdFor(target.canonical, label)
  await new HostStore(join(home, 'waypoint', 'hosts.json')).add({
    id: hostId,
    label,
    sshTarget: target.canonical,
    sshPort: target.port,
    remoteAgentPort: 40_001,
    token: 'test-token-0123456789',
    modelSource: overrides.modelSource ?? 'direct',
    autoConnect: false,
    ...overrides.autoProvision === undefined ? {} : { autoProvision: overrides.autoProvision },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  const service = new RemoteHostsService({
    get: () => undefined,
    emit: () => {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  } as never, config, {
    localDshVersion: '0.3.0-rc.2',
    resolveModelKey: overrides.resolveModelKey ?? (async () => undefined),
    ...overrides.provisioner === undefined ? {} : { provisioner: overrides.provisioner },
    startTunnel,
    startForward,
    ...overrides.discover === undefined ? {} : { discover: overrides.discover },
    ...overrides.planLocalPort === undefined ? {} : { planLocalPort: overrides.planLocalPort },
  })
  await service.start()
  return {
    service,
    hostId,
    agentUrl: agent.url,
    forwards,
    tunnels,
    async close() {
      await service.dispose()
      await agent.close()
      await rm(home, { recursive: true, force: true })
    },
  }
}
