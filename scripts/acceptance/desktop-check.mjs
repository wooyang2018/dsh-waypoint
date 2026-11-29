/**
 * The desktop carrier check: two halves that only make sense together.
 *
 * `suite.mjs` does not call this file. It is a hand-run check, because the first
 * half needs a native file picker in the desktop app and no scenario can drive
 * that.
 *
 * 1. **What the composer holds.** In the desktop app a picked non-image file must
 *    become an `@<path>` reference; in `dsh web` it would be an uploaded chip. This
 *    half can only be observed, because the pick itself goes through a native dialog
 *    and the preload bridge that turns a real file into a path refuses synthetic ones.
 * 2. **What the remote received.** Once the prompt is sent, the plugin resolves that
 *    reference against the local filesystem and forwards the bytes, so the remote log
 *    must carry file parts.
 *
 * Run in two commands around the pick:
 *
 * ```sh
 * node scripts/acceptance/desktop-check.mjs --record --target <alias> --out <dir>
 * # pick the fixture in the app, send it
 * node scripts/acceptance/desktop-check.mjs --verify --target <alias> \
 *   --baseline <dir>/baseline.json --expect <fixture path>
 * ```
 *
 * Exit codes match the harness: 0 pass, 1 fail, 2 the app could not be reached.
 *
 * @module scripts/acceptance/desktop-check
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { connectDesktop, readComposer } from './desktop.mjs'
import { sshRun } from './env.mjs'

/**
 * Ask the remote agent for its session list, through one SSH command.
 *
 * Same approach as the harness's own verbs: the bearer token never leaves the remote,
 * because the request is made by a Python process there.
 *
 * @param {string} target
 * @returns {Promise<{ sessionId: string, cwd?: string, title?: string }[]>}
 */
async function remoteSessions(target) {
  const script = [
    'python3 - <<"PY"',
    'import json, os, urllib.request',
    "state = json.load(open(os.path.expanduser('~/.dsh/waypoint-agent/agent.json')))",
    'url = "http://127.0.0.1:%d/dsh-waypoint-agent/api/v1/sessions" % state["port"]',
    'request = urllib.request.Request(url, headers={"authorization": "Bearer " + str(state.get("token", "")), "x-dsh-waypoint-protocol": "1"})',
    'with urllib.request.urlopen(request, timeout=10) as response:',
    '    body = json.loads(response.read().decode())',
    'print(json.dumps(body.get("data", {}).get("sessions", [])))',
    'PY',
  ].join('\n')
  const output = await sshRun(target, script, { timeoutMs: 30_000 })
  const line = output.trim().split('\n').at(-1) ?? '[]'
  try {
    return JSON.parse(line)
  } catch {
    return []
  }
}

/**
 * One remote session's committed log.
 *
 * @param {string} target
 * @param {string} sessionId
 * @returns {Promise<unknown[]>}
 */
async function remoteSnapshot(target, sessionId) {
  const script = [
    `SESSION=${JSON.stringify(sessionId)}`,
    'python3 - "$SESSION" <<"PY"',
    'import json, os, sys, urllib.request',
    "state = json.load(open(os.path.expanduser('~/.dsh/waypoint-agent/agent.json')))",
    'url = "http://127.0.0.1:%d/dsh-waypoint-agent/api/v1/sessions/%s?limit=80" % (state["port"], sys.argv[1])',
    'request = urllib.request.Request(url, headers={"authorization": "Bearer " + str(state.get("token", "")), "x-dsh-waypoint-protocol": "1"})',
    'with urllib.request.urlopen(request, timeout=10) as response:',
    '    body = json.loads(response.read().decode())',
    'print(json.dumps((body.get("data") or {}).get("events", [])))',
    'PY',
  ].join('\n')
  const output = await sshRun(target, script, { timeoutMs: 30_000 })
  const line = output.trim().split('\n').at(-1) ?? '[]'
  try {
    return JSON.parse(line)
  } catch {
    return []
  }
}

/**
 * Count file-like parts in an event list, shape-agnostically.
 *
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {number}
 */
function countAttachments(value, depth = 0) {
  if (depth > 6) return 0
  if (Array.isArray(value)) return value.reduce((total, entry) => total + countAttachments(entry, depth + 1), 0)
  if (value === null || typeof value !== 'object') return 0
  const record = /** @type {Record<string, unknown>} */ (value)
  const kind = String(record.kind ?? record.type ?? '')
  const named = typeof record.name === 'string' && (typeof record.bytes === 'number' || typeof record.mimeType === 'string')
  let total = kind === 'file' || kind === 'attachment' || named ? 1 : 0
  for (const entry of Object.values(record)) {
    if (entry !== null && typeof entry === 'object') total += countAttachments(entry, depth + 1)
  }
  return total
}

/**
 * @param {string[]} argv
 * @returns {Record<string, string | boolean>}
 */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined || !token.startsWith('--')) continue
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      parsed[token.slice(2)] = true
      continue
    }
    parsed[token.slice(2)] = next
    index += 1
  }
  return parsed
}

const args = parseArgs(process.argv.slice(2))
const target = typeof args.target === 'string' ? args.target : ''
const outDir = resolve(typeof args.out === 'string' ? args.out : join('test-results', 'desktop-check'))
mkdirSync(outDir, { recursive: true })

/** @type {{ ok: boolean, notes: string[] }} */
const result = { ok: true, notes: [] }
/**
 * @param {boolean} condition
 * @param {string} note
 */
function check(condition, note) {
  result.notes.push(`${condition ? 'PASS' : 'FAIL'}  ${note}`)
  if (!condition) result.ok = false
}

let app
try {
  app = await connectDesktop({})
} catch (error) {
  process.stderr.write(`${String(error)}\n`)
  process.exit(2)
}

try {
  const { page } = app
  await page.screenshot({ path: join(outDir, 'desktop.png'), type: 'png' }).catch(() => {})
  // `--composer <file>` reads a composer captured before the send. The reference
  // only exists until the message goes, so the two halves cannot be observed in one
  // moment: `--record` saves the composer, the send clears it, `--verify` folds both.
  const composerFile = typeof args.composer === 'string' ? resolve(args.composer) : ''
  const composer = composerFile === ''
    ? await readComposer(page, { basename: typeof args.expect === 'string' ? basename(args.expect) : '' })
    : JSON.parse(readFileSync(composerFile, 'utf8'))
  writeFileSync(join(outDir, 'composer.json'), `${JSON.stringify(composer, null, 2)}\n`)

  if (args.record === true) {
    const sessions = target === '' ? [] : await remoteSessions(target)
    writeFileSync(join(outDir, 'baseline.json'), `${JSON.stringify({ sessions: sessions.map(row => String(row.sessionId ?? '')), at: new Date().toISOString() }, null, 2)}\n`)
    process.stdout.write([
      `app        ${app.url}`,
      `composer   ${JSON.stringify(composer.text.slice(0, 160))}`,
      `baseline   ${String(sessions.length)} remote session(s)`,
      `artifacts  ${outDir}`,
      'recorded — now pick the fixture in the composer and send it',
      '',
    ].join('\n'))
    process.exit(0)
  }

  if (args.verify !== true) {
    process.stderr.write('desktop-check: pass --record or --verify\n')
    process.exit(2)
  }

  const expect = typeof args.expect === 'string' ? args.expect : ''
  const expectedName = expect === '' ? '' : basename(expect)
  check(composer.reference, `the composer holds an @ reference${expectedName === '' ? '' : ` naming ${expectedName}`}`)
  check(!composer.chip, 'the composer did not take the upload branch (a chip means the preload bridge did not answer)')

  const baselinePath = typeof args.baseline === 'string' ? resolve(args.baseline) : join(outDir, 'baseline.json')
  /** @type {string[]} */
  let baseline = []
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8')).sessions ?? []
  } catch {
    baseline = []
  }
  const sessions = target === '' ? [] : await remoteSessions(target)
  const newIds = sessions.map(row => String(row.sessionId ?? '')).filter(id => !baseline.includes(id))
  check(newIds.length > 0, `a new remote Session appeared (${String(newIds.length)})`)
  let attachments = 0
  if (newIds[0] !== undefined) {
    const events = await remoteSnapshot(target, newIds[0])
    attachments = countAttachments(events)
    check(attachments >= 1, `the remote log carries ${String(attachments)} file part(s)`)
    writeFileSync(join(outDir, 'remote-session.json'), `${JSON.stringify({ sessionId: newIds[0], events }, null, 2)}\n`)
  }

  process.stdout.write([...result.notes, `artifacts  ${outDir}`, `verdict    ${result.ok ? 'PASS' : 'FAIL'}`, ''].join('\n'))
  process.exit(result.ok ? 0 : 1)
} finally {
  await app.close()
}
