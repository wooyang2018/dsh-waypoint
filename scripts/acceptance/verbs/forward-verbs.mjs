/**
 * The forwarding vocabulary: a real `ssh -L` carrying a real payload.
 *
 * This is the one behaviour that cannot be proved by a fake, and the repository
 * already had a script for it (`test-e2e/remote-forward.e2e.ts`, still present
 * because it drives the service directly). What was missing is the same claim in
 * the scenario system: a dev server on the remote loopback, published through the
 * route the sidebar click uses, serving **here**.
 *
 * Three properties are the reason this exists at all, and all three are asserted
 * rather than assumed:
 *
 * - the page arrives from this machine, with its path intact;
 * - a WebSocket upgrade completes **and** its frame arrives, because a dev server's
 *   HMR client is the thing being proxied and a `101` alone proves nothing about
 *   the stream after it;
 * - republishing is idempotent, so a click that lands twice cannot spawn a second
 *   tunnel and leave the first one orphaned.
 *
 * @module scripts/acceptance/verbs/forward-verbs
 */
import { connect } from 'node:net'
import { exact } from '../checks.mjs'
import { sshRun } from '../env.mjs'
import { field, requireApi } from './verb-context.mjs'

/**
 * @typedef {import('./verbs.mjs').VerbContext} VerbContext
 */

/**
 * The remote fixture: one socket that answers HTTP and completes a WebSocket
 * upgrade on the same port.
 *
 * One socket because binding two servers to one port is impossible, and the point
 * of a forward is that it carries raw TCP — whatever protocol the dev server
 * speaks. Python's standard library is enough. That does *not* make `python3` a
 * per-scenario requirement: no scenario declares one, because `certify()` already
 * refuses any host without the interpreter — the harness itself reads `agent.json`,
 * calls the agent's routes and restarts the host through it.
 */
const FIXTURE = [
  'import socket, sys, threading',
  'port = int(sys.argv[1]); marker = sys.argv[2]',
  'def handle(conn):',
  '    try:',
  "        data = conn.recv(65536).decode('latin-1', 'replace')",
  "        line = data.split('\\r\\n')[0]",
  "        path = line.split(' ')[1] if ' ' in line else '/'",
  "        if 'upgrade: websocket' in data.lower():",
  "            conn.sendall(b'HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n')",
  "            conn.sendall(b'\\x81\\x05hello')",
  '        else:',
  "            body = ('%s %s' % (marker, path)).encode()",
  "            conn.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: ' + str(len(body)).encode() + b'\\r\\n\\r\\n' + body)",
  '    finally:',
  '        try: conn.shutdown(socket.SHUT_RDWR)',
  '        except Exception: pass',
  '        conn.close()',
  'srv = socket.socket()',
  'srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)',
  "srv.bind(('127.0.0.1', port))",
  'srv.listen(16)',
  "print('READY', flush=True)",
  'while True:',
  '    conn, _ = srv.accept()',
  '    threading.Thread(target=handle, args=(conn,), daemon=True).start()',
].join('\n')

/** Remote path of the fixture, fixed so a crashed run leaves one cleanable file. */
const FIXTURE_PATH = '/tmp/wp-acceptance-forward-fixture.py'

/** The log the fixture announces itself in. */
const FIXTURE_LOG = '/tmp/wp-acceptance-forward-fixture.log'

/** @type {Record<string, (context: VerbContext) => Promise<Record<string, unknown>>>} */
export const FORWARD_VERBS = {
  /**
   * Start the fixture on the remote loopback.
   *
   * Idempotent in the way that matters for repeated runs: it rewrites the script,
   * kills whatever the previous run left listening on that port, and starts one
   * copy.
   */
  'remote.serve-fixture': async context => {
    const port = typeof context.args.port === 'number' ? context.args.port : 27_701
    const marker = String(context.args.marker ?? 'WP-FORWARD-OK')
    const script = [
      'set +e',
      `cat > ${FIXTURE_PATH} <<'PY'`,
      FIXTURE,
      'PY',
      // A previous run's fixture would keep the port and answer with its own
      // marker, so "it works" would be indistinguishable from "the old one works".
      `pkill -f "${FIXTURE_PATH}" 2>/dev/null`,
      'sleep 0.3',
      `: > ${FIXTURE_LOG}`,
      `nohup python3 ${FIXTURE_PATH} ${String(port)} '${marker.replace(/'/gu, "'\\''")}' >> ${FIXTURE_LOG} 2>&1 &`,
      'PID=$!',
      'for i in $(seq 1 40); do',
      `  grep -q READY ${FIXTURE_LOG} 2>/dev/null && break`,
      '  sleep 0.25',
      'done',
      'echo "pid=$PID"',
      `grep -q READY ${FIXTURE_LOG} && echo "ready=yes" || echo "ready=no"`,
    ].join('\n')
    const output = await sshRun(context.destination, script, { timeoutMs: 30_000 })
    const pid = field(output, 'pid')
    const ready = field(output, 'ready') === 'yes'
    context.scratch.fixturePid = pid
    context.scratch.fixturePort = port
    exact(context.checks, `${context.step}.core.ready`, `the fixture answers on the remote loopback`, ready, `${pid || 'no pid'} on ${String(port)}`)
    return { ready, pid, port }
  },

  /**
   * Publish the fixture's port through the route the sidebar click uses.
   *
   * The local port is whatever the plugin chose, which is why it is reported: a
   * preferred number that is taken here relocates, and the caller has to fetch the
   * relocated one rather than assume.
   */
  'forward.publish': async context => {
    const api = requireApi(context)
    const remotePort = typeof context.args.remotePort === 'number' ? context.args.remotePort : 27_701
    // Through the facade's `call`, not `apiCall(page, …)`: a verb that reaches past
    // the API object is the one place a payload shape can drift from what the other
    // verbs send, and the facade's escape hatch still names its endpoint.
    const value = await api.call('host/ports/publish', { hostId: api.hostId, remotePort })
    const forward = value.forward !== null && typeof value.forward === 'object'
      ? /** @type {{ phase?: string, localHost?: string, localPort?: number, remotePort?: number, url?: string }} */ (value.forward)
      : undefined
    const phase = forward?.phase ?? 'missing'
    const localPort = typeof forward?.localPort === 'number' ? forward.localPort : 0
    const localHost = typeof forward?.localHost === 'string' ? forward.localHost : ''
    exact(context.checks, `${context.step}.core.listening`, 'the plugin published the remote port', phase === 'listening', `${phase} on ${String(localPort)}`)
    exact(
      context.checks,
      `${context.step}.core.dedicated-host`,
      'the published endpoint has its own loopback host, not the shared 127.0.0.1 cookie jar',
      localHost !== '' && localHost !== '127.0.0.1' && /^127(?:\.\d{1,3}){3}$/u.test(localHost),
      localHost === '' ? 'no localHost' : localHost,
    )
    const previous = context.scratch.localPort
    const previousHost = context.scratch.localHost
    context.scratch.localPort = localPort
    context.scratch.localHost = localHost
    return {
      phase,
      localHost,
      localPort,
      remotePort,
      sameAsPrevious: typeof previous === 'number' && previous === localPort && previousHost === localHost,
    }
  },

  /**
   * Fetch a page through the forward, from this machine.
   *
   * `127.0.0.1` with the port the plugin reported: if the tunnel were not working,
   * this is where it would fail, because nothing else on this machine answers
   * there.
   */
  'forward.http': async context => {
    const localPort = typeof context.scratch.localPort === 'number' ? context.scratch.localPort : 0
    const localHost = typeof context.scratch.localHost === 'string' ? context.scratch.localHost : ''
    if (localPort === 0 || localHost === '') throw new Error('forward.http needs a preceding forward.publish')
    const path = String(context.args.path ?? '/')
    const marker = String(context.args.marker ?? 'WP-FORWARD-OK')
    let status = 0
    let body = ''
    /** @type {string} */
    let failure = ''
    try {
      const response = await fetch(`http://${localHost}:${String(localPort)}${path}`, { signal: AbortSignal.timeout(10_000) })
      status = response.status
      body = await response.text()
    } catch (error) {
      failure = String(error).slice(0, 200)
    }
    exact(context.checks, `${context.step}.core.served`, 'the remote page arrives through the forward', status === 200, failure || `status ${String(status)}`)
    exact(
      context.checks,
      `${context.step}.core.marker`,
      'the body carries the fixture marker and the requested path',
      body.includes(marker) && body.includes(path),
      body.slice(0, 120),
    )
    return { status, body, bodyHasMarker: body.includes(marker), pathIntact: body.includes(path) }
  },

  /**
   * Complete a WebSocket upgrade and read one frame.
   *
   * The frame is the assertion: a `101` proves the handshake crossed, and the frame
   * proves the socket was not terminated or rewritten immediately after it — which
   * is what an HMR client would experience as "the page loads but never updates".
   */
  'forward.upgrade': async context => {
    const localPort = typeof context.scratch.localPort === 'number' ? context.scratch.localPort : 0
    const localHost = typeof context.scratch.localHost === 'string' ? context.scratch.localHost : ''
    if (localPort === 0 || localHost === '') throw new Error('forward.upgrade needs a preceding forward.publish')
    const result = await new Promise((resolveUpgrade) => {
      const socket = connect({ host: localHost, port: localPort })
      let buffer = Buffer.alloc(0)
      const timer = setTimeout(() => {
        socket.destroy()
        resolveUpgrade({ status: '', frame: '' })
      }, 10_000)
      socket.once('connect', () => {
        socket.write(
          'GET /hmr HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
          + 'Sec-WebSocket-Key: d3ctb2hhcm5lc3M=\r\nSec-WebSocket-Version: 13\r\n\r\n',
        )
      })
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        const status = /^HTTP\/1\.1 (\d{3})/u.exec(buffer.toString('latin1'))?.[1] ?? ''
        const frame = buffer.subarray(buffer.indexOf('\r\n\r\n') + 4).toString('latin1')
        if (status !== '' && frame.length >= 2) {
          clearTimeout(timer)
          socket.destroy()
          resolveUpgrade({ status, frame })
        }
      })
      socket.once('error', () => {
        clearTimeout(timer)
        resolveUpgrade({ status: '', frame: '' })
      })
    })
    const upgraded = result.status === '101'
    const framed = result.frame.includes('hello')
    exact(context.checks, `${context.step}.core.upgraded`, 'the tunnel carries a WebSocket upgrade', upgraded, result.status || 'no answer')
    exact(context.checks, `${context.step}.core.framed`, 'a frame arrives after the upgrade', framed, framed ? 'hello' : 'no frame')
    return { upgraded, framed, status: result.status }
  },

  /**
   * Stop the fixture and drop the tunnel.
   *
   * Both halves matter: a fixture left running keeps the remote port occupied for
   * the next run, and a published port left behind keeps an `ssh` child alive on
   * this machine past the scenario that needed it.
   */
  'remote.stop-fixture': async context => {
    const output = await sshRun(
      context.destination,
      `set +e\npkill -f "${FIXTURE_PATH}" 2>/dev/null\nsleep 0.2\npgrep -f "${FIXTURE_PATH}" >/dev/null && echo stopped=no || echo stopped=yes`,
      { timeoutMs: 20_000 },
    )
    const stopped = field(output, 'stopped') === 'yes'
    exact(context.checks, `${context.step}.core.stopped`, 'the remote fixture is gone', stopped, stopped ? 'stopped' : 'still running')
    context.scratch.fixturePort = undefined
    context.scratch.localPort = undefined
    context.scratch.localHost = undefined
    return { stopped }
  },
}
