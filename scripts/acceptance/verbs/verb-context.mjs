/**
 * Helpers every verb file needs and none of them owns.
 *
 * `requireApi` lived in `verbs.mjs`, so `forward-verbs.mjs` and `fault-verbs.mjs` —
 * which `verbs.mjs` imports to assemble the registry — could not use it without a
 * cycle and hand-wrote the guard instead, in three different sentences for one
 * mistake. `field` was copied verbatim into two of them. The polling, argument and
 * remote-path helpers moved here from `verbs.mjs` for the same reason: more than
 * one verb file reaches for them and none of them owns the rule.
 *
 * @module scripts/acceptance/verbs/verb-context
 */
import { remoteHomeExpression, sshRun } from '../env.mjs'
import { redact } from '../redact.mjs'

/**
 * @typedef {import('./verbs.mjs').VerbContext} VerbContext
 */

/**
 * The host API, or a failure naming why it is missing.
 *
 * A scenario that needs the plugin mounted cannot run under the `agent` driver, and
 * saying so beats an `undefined` that reads as a plugin bug.
 *
 * @param {VerbContext} context
 * @returns {import('../drivers/host.mjs').HostApi}
 */
export function requireApi(context) {
  if (context.api === undefined) {
    throw new Error(
      `verb needs the host driver; this scenario declares requires.driver = ${context.requirements.driver ?? 'agent'}`,
    )
  }
  return context.api
}

/**
 * Read one `key=value` line out of a shell command's stdout.
 *
 * @param {string} output - what the remote command printed.
 * @param {string} key - the name to look for.
 * @returns {string} the value, or `''` when the line is absent.
 */
export function field(output, key) {
  const match = new RegExp(`^${key}=(.*)$`, 'mu').exec(output)
  return match?.[1]?.trim() ?? ''
}

/**
 * The remote Session a step should act on.
 *
 * `args.sessionId` wins; `useNew` selects the one `session.awaitNew` recorded; the
 * rest of the time it is the Session `session.create` created. `session.prompt` and
 * `mirror.lookup` read `scratch.remoteSessionId` directly instead: they must not
 * treat "whatever ran last" as "the Session I meant".
 *
 * @param {VerbContext} context
 * @returns {string} the id, or `''` when nothing recorded one.
 */
export function remoteSessionIdFor(context) {
  return String(
    context.args.sessionId
    ?? (context.args.useNew === true ? context.scratch.newSessionId : context.scratch.remoteSessionId)
    ?? '',
  )
}

/**
 * A step argument as a non-empty string.
 *
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
export function requireArg(value, label) {
  if (typeof value !== 'string' || value === '') throw new Error(`scenario is missing ${label}`)
  return value
}

/**
 * The title a workspace registered at this path gets when the Host mints one.
 *
 * The Host names a workspace after its directory, which is the name every scenario
 * then looks the row up by. Reusing a registration has to agree with that, or the two
 * paths through `workspace.create` produce rows with different names.
 *
 * @param {string} path Remote absolute directory.
 * @returns {string}
 */
export function requirePathBasename(path) {
  const name = path.replace(/\/+$/u, '').split('/').pop() ?? ''
  if (name === '') throw new Error(`a remote path needs a directory name: ${JSON.stringify(path)}`)
  return name
}

/**
 * A remote absolute path safe to place in a shell word.
 *
 * The paths come from the runner, but this is the one place a scenario string
 * reaches a remote shell, so the shape is checked rather than trusted.
 *
 * @param {string} path
 * @returns {string}
 */
export function safeRemotePath(path) {
  if (!/^\/[A-Za-z0-9._/-]{1,200}$/u.test(path)) throw new Error(`refusing an unsafe remote path: ${JSON.stringify(path)}`)
  return path
}

/**
 * Poll a remote read until it settles, tolerating a request that fails in flight.
 *
 * `timeoutMs` on the polling verbs means "how long may this take", not "how long
 * until the first error ends it" — and the difference is what made three verbs
 * flaky. Each pass is an SSH round trip, so one can fail for reasons that say
 * nothing about the fact being asserted: a health check landing in the same tick,
 * a tunnel that has not finished reconnecting, a host momentarily reporting
 * `agent/unavailable`. Treating the first such failure as the answer turned a
 * transient into a verdict, and did so inconsistently — `settings-workspaces`
 * failed three steps in a row on some runs and passed the same steps on others,
 * depending only on which poll collided with the noise.
 *
 * A read that never succeeds is still a failure, and reports the error it saw
 * rather than a bare timeout: "the host is not connected" is the useful sentence,
 * and a scenario that hides it behind `timed out after 30000ms` sends the next
 * reader to the wrong place.
 *
 * @template T
 * @param {(deadline: number) => Promise<T>} read - one attempt, which may throw.
 * @param {{ settled?: (value: T) => boolean, timeoutMs: number, intervalMs?: number }} options
 *   `settled` decides when to stop; without it the first successful read wins.
 * @returns {Promise<{ value: T | undefined, lastError: unknown }>} The last value
 *   that was read (successfully or not) and any error that ended the wait.
 */
export async function pollRemote(read, options) {
  const deadline = Date.now() + options.timeoutMs
  const intervalMs = options.intervalMs ?? 250
  let value
  let lastError
  let successes = 0
  for (;;) {
    try {
      const attempt = await read(deadline)
      value = attempt
      lastError = undefined
      successes += 1
      if (options.settled === undefined || options.settled(attempt)) return { value, lastError }
    } catch (error) {
      // Only remembered. The next pass may well answer, and a poll whose whole
      // purpose is to wait for an async operation must not be ended by the state
      // it is waiting through.
      lastError = error
    }
    if (Date.now() >= deadline) return { value, lastError: successes === 0 ? (lastError ?? new Error('no read completed before the deadline')) : lastError }
    await new Promise(done => setTimeout(done, intervalMs))
  }
}

/**
 * Ask the agent's own routes for its identity.
 *
 * One SSH round trip runs both requests, and the bearer token never leaves the
 * remote process: it is passed to `urllib` in memory rather than to a `curl`
 * argument, because an argv is visible in `ps` on a shared account.
 *
 * @param {string} destination
 * @param {string} route `health` or `host`.
 * @param {string} [remoteHome] The home the run declared, when it declared one.
 * @returns {Promise<{ status: number, body: Record<string, unknown> } | { error: string }>} One response.
 */
export async function agentRoute(destination, route, remoteHome) {
  // The agent a scenario talks to lives in the run's home: reading the
  // operator's `~/.dsh` answered for a completely different process, and a
  // scenario that provisioned its own home was measuring someone else's agent.
  const home = remoteHomeExpression(remoteHome)
  const script = [
    'set +e',
    `AJ="${home}/waypoint-agent/agent.json"`,
    'if [ ! -f "$AJ" ]; then printf "%s" \'{"error":"agent.json absent"}\'; exit 0; fi',
    'python3 - "$AJ" "$ROUTE" <<"PY"',
    'import json, sys, urllib.request, urllib.error',
    'path, route = sys.argv[1], sys.argv[2]',
    'try:',
    '    state = json.load(open(path))',
    'except Exception as error:',
    '    print(json.dumps({"error": "state unreadable: %s" % error}))',
    '    raise SystemExit(0)',
    'port = state.get("port")',
    'if not isinstance(port, int):',
    '    print(json.dumps({"error": "no port in agent.json"}))',
    '    raise SystemExit(0)',
    'url = "http://127.0.0.1:%d/dsh-waypoint-agent/api/v1/%s" % (port, route)',
    'request = urllib.request.Request(url, headers={',
    '    "authorization": "Bearer " + str(state.get("token", "")),',
    '    "x-dsh-waypoint-protocol": "1",',
    '})',
    'try:',
    '    with urllib.request.urlopen(request, timeout=5) as response:',
    '        print(json.dumps({"status": response.status, "body": json.loads(response.read().decode())}))',
    'except urllib.error.HTTPError as error:',
    '    print(json.dumps({"status": error.code, "body": {"error": "http %d" % error.code}}))',
    'except Exception as error:',
    '    print(json.dumps({"error": repr(error)[:200]}))',
    'PY',
  ].join('\n').replace('$ROUTE', route)
  const output = await sshRun(destination, script, { timeoutMs: 20_000 })
  const text = output.trim().split('\n').at(-1) ?? ''
  try {
    return JSON.parse(text)
  } catch {
    return { error: `unparseable answer: ${redact(text).slice(0, 200)}` }
  }
}

/**
 * Send one JSON POST to the remote agent's own API.
 *
 * Used by scenarios that must change remote state the way the remote Web UI
 * would (for example unarchiving a Session after the local mirror is gone).
 * The token stays on the remote side, as in {@link agentRoute}.
 *
 * @param {string} destination
 * @param {string} route path below the agent API root.
 * @param {unknown} body JSON payload.
 * @param {string} [remoteHome]
 * @returns {Promise<{ status: number, body: Record<string, unknown> } | { error: string }>} One response.
 */
export async function agentPost(destination, route, body, remoteHome) {
  const home = remoteHomeExpression(remoteHome)
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8').toString('base64')
  const script = [
    'set +e',
    `AJ="${home}/waypoint-agent/agent.json"`,
    'if [ ! -f "$AJ" ]; then printf "%s" \'{"error":"agent.json absent"}\'; exit 0; fi',
    'python3 - "$AJ" "$ROUTE" "$PAYLOAD" <<"PY"',
    'import base64, json, sys, urllib.request, urllib.error',
    'path, route, payload = sys.argv[1], sys.argv[2], sys.argv[3]',
    'try:',
    '    state = json.load(open(path))',
    'except Exception as error:',
    '    print(json.dumps({"error": "state unreadable: %s" % error}))',
    '    raise SystemExit(0)',
    'port = state.get("port")',
    'if not isinstance(port, int):',
    '    print(json.dumps({"error": "no port in agent.json"}))',
    '    raise SystemExit(0)',
    'url = "http://127.0.0.1:%d/dsh-waypoint-agent/api/v1/%s" % (port, route)',
    'request = urllib.request.Request(url, data=base64.b64decode(payload), method="POST", headers={',
    '    "authorization": "Bearer " + str(state.get("token", "")),',
    '    "x-dsh-waypoint-protocol": "1",',
    '    "content-type": "application/json",',
    '})',
    'try:',
    '    with urllib.request.urlopen(request, timeout=10) as response:',
    '        print(json.dumps({"status": response.status, "body": json.loads(response.read().decode())}))',
    'except urllib.error.HTTPError as error:',
    '    print(json.dumps({"status": error.code, "body": {"error": "http %d" % error.code}}))',
    'except Exception as error:',
    '    print(json.dumps({"error": repr(error)[:200]}))',
    'PY',
  ].join('\n').replace('$ROUTE', route).replace('$PAYLOAD', payload)
  const output = await sshRun(destination, script, { timeoutMs: 20_000 })
  const text = output.trim().split('\n').at(-1) ?? ''
  try {
    return JSON.parse(text)
  } catch {
    return { error: `unparseable answer: ${redact(text).slice(0, 200)}` }
  }
}
