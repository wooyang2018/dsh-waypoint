/**
 * A forwarded port must carry real bytes, not just bind.
 *
 * The SSH child is replaced by a stand-in that forwards TCP the same way `ssh -L`
 * does, so this case exercises the part of the feature that a unit test can
 * prove without a remote host: a local loopback listener that reaches a
 * service, including the WebSocket upgrade a dev server's HMR client needs.
 *
 * Both ends live in this process, so the "remote" service and the published
 * local port are necessarily different ports. The same-number preference is a
 * property of the planner and is asserted in `forward-args.test.ts`; what this
 * file proves is that the published port speaks HTTP and carries a WebSocket.
 *
 * ssh's own argv handling is covered by `forward-args.test.ts`, and the real
 * remote run is documented in `docs/contributing/testing.md`.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { PortForwardTunnel, portIsFree } from '../../src/ssh/forward.ts'
import { allocateLoopbackPort } from '../../src/ssh/loopback.ts'
import { parseSshTarget } from '../../src/ssh/target.ts'

const cleanup: (() => Promise<void> | void)[] = []

after(async () => {
  for (const dispose of cleanup.reverse()) await dispose()
})

/** One HTTP + WebSocket-upgrade service, standing in for a dev server. */
async function devServer(): Promise<number> {
  const sockets = new Set<Socket>()
  const server = createHttpServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<h1>remote-dev-server</h1><p>${request.url ?? '/'}</p>`)
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket) })
  })
  server.on('upgrade', (request, socket) => {
    // A minimal RFC 6455 handshake: enough for a client to observe that the
    // upgrade crossed the forward, which is what an HMR client needs.
    const key = request.headers['sec-websocket-key']
    if (typeof key !== 'string') { socket.destroy(); return }
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'))
    // One unmasked text frame: "hello-from-remote".
    socket.write(Buffer.concat([Buffer.from([0x81, 17]), Buffer.from('hello-from-remote')]))
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  })
  return (server.address() as AddressInfo).port
}

/**
 * A stand-in for `ssh -N -L <localHost>:<local>:127.0.0.1:<remote>`.
 *
 * @returns the bound local port.
 */
async function forward(localHost: string, localPort: number, remotePort: number): Promise<number> {
  const server = createServer(client => {
    const upstream = connect({ host: '127.0.0.1', port: remotePort })
    client.pipe(upstream)
    upstream.pipe(client)
    const close = (): void => { client.destroy(); upstream.destroy() }
    client.once('error', close)
    upstream.once('error', close)
    client.once('close', () => { upstream.destroy() })
    upstream.once('close', () => { client.destroy() })
  })
  await new Promise<void>(resolve => { server.listen(localPort, localHost, () => { resolve() }) })
  cleanup.push(async () => { await new Promise<void>(resolve => { server.close(() => { resolve() }) }) })
  return (server.address() as AddressInfo).port
}

describe('a forwarded port carries a dev server', () => {
  it('serves HTTP and completes a WebSocket upgrade through the forward', async () => {
    const remotePort = await devServer()
    const localHost = '127.1.0.1'
    const localPort = await forward(localHost, await allocateLoopbackPort(localHost), remotePort)
    assert.notEqual(localPort, remotePort, 'the two ends are distinct ports in this fixture')

    const page = await fetch(`http://${localHost}:${String(localPort)}/`)
    const body = await page.text()
    assert.equal(page.status, 200)
    assert.match(body, /remote-dev-server/u, 'the page crossed the forward unchanged')

    const upgrade = await upgradeOnce(localHost, localPort, 'hello-from-remote')
    // A 101 proves the forward neither terminated nor rewrote the upgrade: the
    // HMR client is exactly this connection.
    assert.match(upgrade.status, /101/u)
    assert.equal(upgrade.data, 'hello-from-remote')
  })

  it('releases the local port when the forward stops', async () => {
    const remotePort = await devServer()
    const localHost = '127.1.0.1'
    const localPort = await allocateLoopbackPort(localHost)
    const server = createServer(client => {
      const upstream = connect({ host: '127.0.0.1', port: remotePort })
      client.pipe(upstream)
      upstream.pipe(client)
    })
    await new Promise<void>(resolve => { server.listen(localPort, localHost, () => { resolve() }) })
    assert.equal(await portIsFree(localPort, localHost), false)
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    assert.equal(await portIsFree(localPort, localHost), true, 'a removed forward must not keep the local port bound')
  })
})

/** Perform one WebSocket handshake and read one frame through the forward. */
function upgradeOnce(host: string, port: number, expected: string): Promise<{ status: string; data: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port })
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('the upgrade did not complete'))
    }, 5_000)
    timer.unref()
    socket.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    socket.once('connect', () => {
      socket.write([
        'GET /hmr HTTP/1.1',
        `Host: ${host}:${String(port)}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        '',
        '',
      ].join('\r\n'))
    })
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      const text = buffer.toString('latin1')
      if (!text.includes('\r\n\r\n') || !text.includes(expected)) return
      clearTimeout(timer)
      socket.destroy()
      resolve({ status: text.split('\r\n')[0] ?? '', data: expected })
    })
  })
}

describe('PortForwardTunnel readiness', () => {
  it('reports a failed start instead of a tunnel nobody can use', async () => {
    // The spawn must really fail here, and the point is that `start()` rejects
    // rather than resolving into a dead forward — absorbing the failure would
    // make the panel show "listening" for a port no page can load.
    //
    // The `ssh` binary is a stub, not the machine's. Asking a real `ssh` to reach
    // a closed port is an assertion about this machine's SSH client: whether it
    // exits before the connect timeout, what it writes to stderr, and whether it
    // is installed at all (`ssh.exe` on Windows, `ssh` elsewhere) are environment
    // facts, not product behaviour. `resolveCommand` already accepts a script
    // here — `ssh/command.ts` runs one through Node — so the stub is a plain
    // `.mjs` that exits non-zero with the stderr a refused connection produces.
    const dir = await mkdtemp(join(tmpdir(), 'dshwp-forward-'))
    const script = join(dir, 'refusing-ssh.mjs')
    await writeFile(script, [
      '#!/usr/bin/env node',
      '// Stand-in for `ssh` refusing a closed port: exit before the forward binds.',
      "process.stderr.write('ssh: connect to host 127.0.0.1 port 1: Connection refused\\n')",
      'process.exit(255)',
      '',
    ].join('\n'))
    try {
      await assert.rejects(
        PortForwardTunnel.start({
          sshBinary: script,
          target: parseSshTarget('127.0.0.1:1'),
          forwards: [{ localHost: '127.1.0.1', localPort: await allocateLoopbackPort('127.1.0.1'), remotePort: 5_173 }],
          connectTimeoutMs: 5_000,
          strictHostKeyChecking: 'no',
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          // The refusal has to arrive as the forward's own failure, carrying the
          // code the panel localizes, not as a generic timeout that would read as
          // "the host is slow".
          assert.equal((error as { code?: string }).code, 'port/forward-failed')
          assert.match((error as Error).message, /exited before it was ready/u)
          return true
        },
      )
      // Raced against the port wait, so the stderr is worth checking: it is the
      // only part of the failure a user can act on.
      await assert.rejects(
        PortForwardTunnel.start({
          sshBinary: script,
          target: parseSshTarget('127.0.0.1:1'),
          forwards: [{ localHost: '127.1.0.1', localPort: await allocateLoopbackPort('127.1.0.1'), remotePort: 5_173 }],
          connectTimeoutMs: 5_000,
          strictHostKeyChecking: 'no',
        }),
        (error: unknown) => /Connection refused/u.test((error as Error).message),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports a missing ssh binary as a spawn failure rather than a timeout', async () => {
    // The other half: a configured binary that cannot be started at all. It is a
    // different `failure` branch (`spawnFailed`) and it has to name itself, or a
    // typo in `sshBinary` looks like an unreachable host.
    await assert.rejects(
      PortForwardTunnel.start({
        sshBinary: 'dshwp-no-such-ssh-binary',
        target: parseSshTarget('127.0.0.1:1'),
        forwards: [{ localHost: '127.1.0.1', localPort: await allocateLoopbackPort('127.1.0.1'), remotePort: 5_173 }],
        connectTimeoutMs: 2_000,
        strictHostKeyChecking: 'no',
      }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'port/forward-failed')
        assert.match((error as Error).message, /failed to spawn/u)
        return true
      },
    )
  })
})
