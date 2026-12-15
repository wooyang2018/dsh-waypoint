/**
 * A loopback page that hands the browser from the local DSH origin to the
 * tunnel's own authority.
 *
 * A tunnel's Web UI lives on a dedicated loopback host so it does not share the
 * `127.0.0.1` cookie jar. Opening that host directly from the DSH page at
 * `127.0.0.1` is a cross-site navigation, which DSH's browser-trust fence
 * rejects before its token exchange's redirect can load the UI.
 *
 * What does change it is a document already on the target host. This module
 * serves one tiny page on the tunnel's own loopback host, at a different port,
 * whose only action is a script navigation to the tunnel origin. The browser
 * marks the hop from that document to the Web UI `same-site`, which DSH admits.
 * A different port is still the same site: `Sec-Fetch-Site` compares hosts, not
 * ports, and the session cookie belongs to the tunnel authority the page lands
 * on.
 *
 * The destination travels in the fragment, so the helper server never receives
 * the launch token. Its page refuses every origin but the tunnel this instance
 * was created for, and accepts only a root path with exactly one non-empty
 * `token` parameter: there is no open redirect to point elsewhere. It stores no
 * secret, uses no server-side state per launch, and is reachable only from this
 * machine's loopback interface.
 *
 * @module dsh-waypoint/ssh/handoff
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { isIpv4LoopbackLiteral } from './loopback.ts'

/** Path the handoff page is served at. */
const HANDOFF_PATH = '/handoff'

/** Headers that keep the page out of caches and referrers. */
const HANDOFF_HEADERS = {
  'cache-control': 'no-store',
  'content-type': 'text/html; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
} as const

/** Options for one handoff listener. */
export interface LoopbackHandoffOptions {
  /** Browser authority host: an IPv4 loopback literal or `localhost`. */
  readonly host: string
  /** Address the listener binds; defaults to {@link host}, and is the IPv4 literal for `localhost`. */
  readonly bindHost?: string
  /** The only origin the page may navigate to, such as `http://127.9.8.7:49001`. */
  readonly allowedOrigin: string
}

/**
 * Render the page.
 *
 * `allowedOrigin` is embedded rather than taken from the request or fragment,
 * so a crafted fragment cannot widen the destination. The fragment is the
 * destination path plus query, and the script checks the resolved URL against
 * the embedded origin. `</` is escaped so a future origin value cannot close
 * the script element.
 *
 * @param allowedOrigin - origin every destination must resolve to.
 * @returns A complete HTML document.
 */
export function handoffDocument(allowedOrigin: string): string {
  const literal = JSON.stringify(allowedOrigin).replace(/</gu, '\\u003c')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>Opening remote Web UI</title>
</head>
<body>
<p>Opening the remote Web UI…</p>
<noscript>Enable JavaScript to open the remote Web UI.</noscript>
<script>
(() => {
  const allowed = ${literal};
  const raw = location.hash.startsWith('#') ? location.hash.slice(1) : '';
  const fail = () => {
    const paragraph = document.querySelector('p');
    if (paragraph !== null) paragraph.textContent = 'The remote Web UI address is not valid.';
  };
  if (!raw.startsWith('/') || raw.startsWith('//')) {
    fail();
    return;
  }
  let target;
  try {
    target = new URL(raw, allowed);
  } catch {
    fail();
    return;
  }
  if (target.origin !== allowed || target.pathname !== '/'
    || target.username !== '' || target.password !== '') {
    fail();
    return;
  }
  const tokens = target.searchParams.getAll('token');
  if (tokens.length !== 1 || tokens[0] === '') {
    fail();
    return;
  }
  location.replace(target.href);
})();
</script>
</body>
</html>
`
}

/** One running handoff listener. */
export class LoopbackHandoff {
  readonly host: string
  readonly port: number
  readonly origin: string
  readonly #server: Server
  #stopped: Promise<void> | undefined

  private constructor(host: string, port: number, server: Server) {
    this.host = host
    this.port = port
    this.origin = `http://${host}:${String(port)}`
    this.#server = server
  }

  /**
   * Start one listener bound to loopback.
   *
   * The listener itself asks the OS for a free port, so there is no gap between
   * probing a port and binding it. `host` and `bindHost` may differ for
   * `localhost`: the address stays on `127.0.0.1` while the browser authority
   * matches the tunnel's.
   *
   * @param options - host, bind address and the one allowed destination origin.
   * @returns The running listener.
   */
  static async start(options: LoopbackHandoffOptions): Promise<LoopbackHandoff> {
    const host = options.host
    const bindHost = options.bindHost ?? host
    if (host !== 'localhost' && !isIpv4LoopbackLiteral(host)) {
      throw new Error(`handoff host must be loopback: ${host}`)
    }
    if (!isIpv4LoopbackLiteral(bindHost)) {
      throw new Error(`handoff bind address must be an IPv4 loopback literal: ${bindHost}`)
    }
    let allowed: URL
    try {
      allowed = new URL(options.allowedOrigin)
    } catch {
      throw new Error(`handoff allowed origin is not a URL: ${options.allowedOrigin}`)
    }
    if (allowed.protocol !== 'http:' || allowed.hostname !== host || allowed.origin !== options.allowedOrigin) {
      throw new Error(`handoff allowed origin must be http://${host}:<port>: ${options.allowedOrigin}`)
    }
    const document = handoffDocument(allowed.origin)
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      serveHandoff(request, response, document)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, bindHost, () => resolve())
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      await new Promise<void>(resolve => server.close(() => resolve()))
      throw new Error('handoff listener bound without a TCP port')
    }
    return new LoopbackHandoff(host, (address as AddressInfo).port, server)
  }

  /**
   * The address that opens the tunnel's Web UI from a same-host document.
   *
   * @param path - a root path plus optional query, as the remote agent returned.
   * @returns A URL whose fragment carries that path and query.
   */
  entryUrl(path: string): string {
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('#')
      || path.includes('\n') || path.includes('\r')) {
      throw new Error(`handoff path must be a root-relative path: ${JSON.stringify(path)}`)
    }
    let target: URL
    try {
      target = new URL(path, 'http://handoff.invalid')
    } catch {
      throw new Error(`handoff path must be a root-relative path: ${JSON.stringify(path)}`)
    }
    if (target.origin !== 'http://handoff.invalid' || target.pathname !== '/'
      || target.username !== '' || target.password !== '') {
      throw new Error(`handoff path must be a root-relative path: ${JSON.stringify(path)}`)
    }
    const tokens = target.searchParams.getAll('token')
    if (tokens.length !== 1 || tokens[0] === '') {
      throw new Error(`handoff path must carry one non-empty launch token: ${JSON.stringify(path)}`)
    }
    return `${this.origin}${HANDOFF_PATH}#${path}`
  }

  /** Stop the listener; idempotent. */
  async stop(): Promise<void> {
    if (this.#stopped !== undefined) return this.#stopped
    this.#stopped = new Promise<void>((resolve) => {
      this.#server.close(() => resolve())
      // A page or browser preconnect may leave an idle keep-alive socket open;
      // waiting for it would delay every reconnect behind the browser's timeout.
      this.#server.closeAllConnections()
    })
    return this.#stopped
  }
}

/**
 * Answer one HTTP request for the handoff page.
 *
 * Only `GET`/`HEAD /handoff` is served. The request's `Host` header is not read
 * and no query is interpreted: everything a launch needs is in the URL fragment
 * the browser keeps local to itself.
 *
 * @param request - the incoming request.
 * @param response - the response to fill.
 * @param document - the already rendered page.
 */
function serveHandoff(request: IncomingMessage, response: ServerResponse, document: string): void {
  let pathname: string
  try {
    pathname = new URL(request.url ?? '/', 'http://handoff').pathname
  } catch {
    response.writeHead(400).end()
    return
  }
  if (pathname !== HANDOFF_PATH) {
    response.writeHead(404, { 'cache-control': 'no-store' }).end()
    return
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { ...HANDOFF_HEADERS, allow: 'GET, HEAD' }).end()
    return
  }
  response.writeHead(200, HANDOFF_HEADERS)
  response.end(request.method === 'HEAD' ? undefined : document)
}
