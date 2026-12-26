/**
 * Capture the plugin-market screenshots.
 *
 * This runs against a **real** SSH host, through the same driver an acceptance
 * scenario uses: a throwaway `DSH_HOME`, the freshly packed plugin, and a
 * one-host temporary SSH config. Nothing on the remote is installed or
 * reconfigured (`autoProvision: false`, host added remote-direct), and the
 * operator's own profile is never touched.
 *
 * Three states are captured:
 *
 * 1. Settings → Remote development, the section the plugin registers;
 * 2. the add-workspace dialog with the remote destination list open;
 * 3. a mirrored remote Session opened in the normal Conversation UI, with its
 *    remote terminal in the right sidebar.
 *
 * The third one creates a demo workspace at `/tmp/waypoint-demo` and one remote
 * Session on the target, and sends one short prompt so the Conversation UI has a
 * real turn to show. The target's own model and credentials pay for that call,
 * so the host must have a working remote model; the run does not copy this
 * machine's key. Real workspaces on the target are hidden from the throwaway
 * profile with the test-only visibility manifest, so the sidebar in the image
 * holds only the demo.
 *
 * By default nothing on the remote is installed or reconfigured. Pass
 * `--provision` to let the plugin replace the remote agent with the build under
 * test (the same authorization the acceptance harness has) when that agent is
 * older than the terminal contract this checkout patches; that restarts the
 * remote `dsh web` once and is only appropriate on a host you may change.
 *
 * It used to run against a fake agent and a fake `ssh`. That produced a picture
 * of a host that could not exist, and it went stale the moment the agent's
 * contract moved; a real connection cannot describe a state the product cannot
 * reach.
 *
 * Usage: node scripts/release/screenshots.mjs --target <ssh-alias> [--provision]
 * Requires: a reachable host whose remote agent is already installed and live,
 * a working remote model, plus Chrome or Edge. The alias itself appears in the
 * images, so point it at a destination that is safe to publish.
 *
 * It is a release asset, not a test: a Chromium hiccup must not fail a suite, so
 * this script is not part of any of them.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { assertDiscoveryConfig, hostApi, sshFacts, startHost } from '../acceptance/drivers/host.mjs'
import { readAgentState, remoteHomeExpression, sshRun } from '../acceptance/env.mjs'
import { redact } from '../acceptance/redact.mjs'
import { repoRoot } from '../lib/paths.mjs'
import { parseTarballPath } from '../lib/tarball-path.mjs'

const OUT = join(repoRoot, 'packages', 'local-plugin', 'screenshots')

/** Settings → Remote development, the section the plugin registers. */
const SETTINGS_LABEL = /Remote development|远程开发/

/** The host row's connected state. The collapsed row shows this as a dot only. */
const CONNECTED_DOT = '.dshwp-dot-connected'

/** The demo workspace behind the mirrored-Session capture. */
const DEMO_PATH = '/tmp/waypoint-demo'

/**
 * The remote DSH home this run installs into.
 *
 * Empty means the plugin's own default (`~/.dsh`), which is what the
 * `pluginConfig` below leaves it at. `remoteHomeExpression` is the harness's
 * single place that turns a declared home into a shell word on a host, and the
 * connect log lives under the home the run *used*: spelling `$HOME/.dsh` here
 * read the operator's own agent whenever a run installed somewhere else. A run
 * that ever passes `remoteDshHome` in that config sets this to the same value,
 * and the log path follows.
 */
const REMOTE_DSH_HOME = ''

/**
 * The one prompt the capture sends; it is visible in the published image.
 *
 * It must not ask for a tool call: the target's approval policy may require a
 * human answer for one, and the screenshot run has nobody to click it. The
 * answer still names the demo path, which ties the conversation to the remote
 * workspace the terminal shows.
 */
const DEMO_PROMPT = '这个会话的工作目录在哪里？不用调用工具，直接回答。'

/** Base name of the third capture, before the `-dark` suffix. */
const SESSION_SHOT = 'session-terminal'

/** How long a remote turn may take before the capture gives up. */
const TURN_TIMEOUT_MS = 180_000

/**
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
async function dismissOverlays(page) {
  await page.getByRole('button', { name: /Continue|继续/ }).click({ timeout: 5_000 }).catch(() => {})
  await page.getByRole('button', { name: /Open sidebar|打开侧边栏/ }).click({ timeout: 5_000 }).catch(() => {})
  await page.getByRole('button', { name: /Close|关闭/ }).click({ timeout: 2_000 }).catch(() => {})
}

/**
 * Open Settings → Remote development.
 *
 * Settings lives behind the account menu (`设置`), not a top-level button, so the
 * path is account menu → 设置 → the section the plugin registers.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
async function openSettings(page) {
  await dismissOverlays(page)
  await page.getByRole('button', { name: /Account menu|账号菜单/ }).click({ timeout: 30_000 })
  await page.getByRole('menuitem', { name: /Settings|设置/ }).click({ timeout: 30_000 })
  await page.getByRole('button', { name: SETTINGS_LABEL }).click({ timeout: 30_000 })
  await page.getByRole('button', { name: SETTINGS_LABEL }).waitFor({ timeout: 30_000 })
}

/**
 * Capture one frame in the light theme, then re-shoot it with the OS reporting a
 * dark preference.
 *
 * DSH derives the theme from `prefers-color-scheme` while
 * `data-ds-theme-source` is `system` (its default), and writes `color-scheme`
 * plus the design tokens onto the document from that. Setting an attribute by
 * hand therefore changes nothing — a probe showed both captures coming out
 * byte-identical. Playwright's `colorScheme` emulation is what the page reads.
 *
 * Each frame is written to a temporary name and renamed afterwards, so a capture
 * that fails halfway cannot leave a half-written image where the market entry
 * expects a good one.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} name Base image name without the theme suffix.
 * @returns {Promise<void>}
 */
async function capture(page, name) {
  /** @type {ReadonlyArray<['light' | 'dark', string]>} */
  const shots = [
    ['light', `${name}.png`],
    ['dark', `${name}-dark.png`],
  ]
  for (const [scheme, file] of shots) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.waitForTimeout(500)
    const target = join(OUT, file)
    const temporary = `${target}.tmp`
    // `type` is stated because Playwright otherwise infers it from the file
    // extension, and the temporary name is not a `.png`.
    await page.screenshot({ path: temporary, type: 'png', fullPage: false })
    renameSync(temporary, target)
    process.stdout.write(`wrote ${target}\n`)
  }
  await page.emulateMedia({ colorScheme: 'light' })
}

/**
 * The remote agent's identity, for the after-run comparison.
 *
 * A screenshot run must not change the host. The plugin's connect path can
 * reinstall the agent when its version differs from the bundled one, so a
 * changed pid afterwards is the signal that the run measured something else on
 * the next invocation.
 *
 * @param {string} target
 * @returns {Promise<string>} `agentVersion/pid`, or `unknown`.
 */
async function agentIdentity(target) {
  try {
    const state = await readAgentState(target)
    return state.present ? `${state.agentVersion}/${String(state.pid)}` : 'absent'
  } catch {
    return 'unknown'
  }
}

/**
 * Refuse to publish a frame that carries the operator's own host details.
 *
 * The discovered row's destination is masked before the Settings frame, but the
 * terminal opens a real shell, and a login prompt carries `user@host` before
 * anything is typed. The terminal is re-prompted and cleared before the capture,
 * and this check is the backstop: it runs against the page text that the image
 * will be drawn from, so a regression in either masking step cannot silently
 * publish a real hostname.
 *
 * @param {import('@playwright/test').Page} page
 * @param {import('../acceptance/drivers/host.mjs').SshFacts} facts
 * @returns {Promise<void>}
 */
async function assertNoOperatorDetails(page, facts) {
  const text = await page.locator('body').innerText().catch(() => '')
  const leaked = []
  if (facts.hostname !== '' && text.includes(facts.hostname)) leaked.push('the remote hostname')
  if (facts.user !== '' && text.includes(`${facts.user}@`)) leaked.push('the remote user')
  if (leaked.length === 0) return
  throw new Error(
    `screenshots: refusing to publish an image containing ${leaked.join(' and ')} `
    + `(target ${facts.user}@${facts.hostname}). The terminal sanitizing step should have cleared it.\n`
    + `--- page text ---\n${redact(text).slice(-1500)}`,
  )
}

/**
 * Mask the discovered host's real destination before the Settings frame.
 *
 * The discovery row renders `user@host:port` from `ssh -G`. That is the
 * operator's machine, and the published image already shows the alias — enough
 * to explain the feature without naming the account or address. The mask is
 * applied to the DOM the screenshot is taken from, so the privacy assertion
 * below reads the same text a reader would.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
async function maskDiscoveredEndpoints(page) {
  await page.locator('.dshwp-discovered-endpoint').evaluateAll(elements => {
    for (const element of elements) element.textContent = '••••••••'
  })
}

/**
 * Poll the page's rendered text until it contains `text`.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} text
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
async function waitForText(page, text, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  /** @type {string} */
  let last = ''
  while (Date.now() < deadline) {
    last = await page.locator('body').innerText().catch(() => '')
    if (last.includes(text)) return
    await page.waitForTimeout(500)
  }
  throw new Error(
    `screenshots: never saw ${JSON.stringify(text)} within ${String(timeoutMs)}ms.\n`
    + `--- page text ---\n${redact(last).slice(-1500)}`,
  )
}

/**
 * Hide every workspace the target already has from the throwaway profile.
 *
 * `workspace.create` reconciles the whole host catalog, so without this the
 * sidebar in the published image would list the operator's real projects. The
 * manifest is the harness's own test-only mechanism for exactly this, and it
 * lives inside the temporary `DSH_HOME` that `startHost` deletes afterwards.
 *
 * @param {import('../acceptance/drivers/host.mjs').HostApi} api
 * @param {string} home Temporary DSH home.
 * @returns {Promise<number>} How many workspaces were hidden.
 */
async function hideRemoteWorkspaces(api, home) {
  const rows = await api.workspaces()
  const hidden = rows
    .map(row => String(row.path ?? ''))
    .filter(path => path !== '' && path !== DEMO_PATH && !DEMO_PATH.startsWith(`${path.replace(/\/+$/u, '')}/`))
  mkdirSync(join(home, 'waypoint'), { recursive: true })
  writeFileSync(
    join(home, 'waypoint', 'test-visibility.json'),
    `${JSON.stringify({ hiddenPaths: hidden, hiddenWorkspaceIds: [] }, null, 2)}\n`,
  )
  return hidden.length
}

/**
 * Wait until the remote Session's own log has finished the turn the prompt began.
 *
 * `assistant/message` alone is not enough: a tool-using turn emits several, and
 * the last one may still be streaming. `turn/end` is the commit point.
 *
 * @param {import('../acceptance/drivers/host.mjs').HostApi} api
 * @param {string} sessionId Remote Session id.
 * @returns {Promise<void>}
 */
async function waitForTurnEnd(api, sessionId) {
  const deadline = Date.now() + TURN_TIMEOUT_MS
  /** @type {string[]} */
  let seen = []
  while (Date.now() < deadline) {
    const snapshot = await api.snapshot(sessionId, 200)
    const events = Array.isArray(snapshot.events) ? snapshot.events : []
    seen = [...new Set(events.map(event => (event !== null && typeof event === 'object' ? String(event.type ?? '') : '')))]
    if (seen.includes('assistant/message') && seen.includes('turn/end')) return
    await new Promise(done => setTimeout(done, 750))
  }
  throw new Error(
    `screenshots: the remote turn did not finish within ${String(TURN_TIMEOUT_MS)}ms `
    + `(saw ${seen.join(', ') || 'no events'}). `
    + (seen.includes('approval/asked')
      ? 'The target asked for an approval; this capture has nobody to answer it, so the demo prompt must not call a tool. '
      : '')
    + 'The target needs a working remote model; point --target at a host whose own credentials can answer a prompt.',
  )
}

/**
 * Bring the remote terminal to a live prompt.
 *
 * The first attach can race the remote PTY and land on the panel's own
 * "terminal stream error, reconnect" state; the acceptance terminal scenario
 * answers it by clicking Reconnect, and this does the same. Waiting for a
 * non-empty `.xterm` is what separates "the panel mounted" from "a shell is
 * actually streaming" — the page text alone is not enough, because the chat
 * already contains the demo path.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
async function ensureTerminal(page) {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const reconnect = page.getByRole('button', { name: /重新连接|Reconnect/u }).first()
    if (await reconnect.isVisible().catch(() => false)) {
      await reconnect.click({ timeout: 5_000 }).catch(() => {})
      await page.waitForTimeout(800)
      continue
    }
    const terminal = page.locator('.xterm').first()
    if (await terminal.isVisible().catch(() => false)) {
      const text = await terminal.innerText().catch(() => '')
      if (text.trim() !== '') return
    }
    await page.waitForTimeout(500)
  }
  const text = await page.locator('body').innerText().catch(() => '')
  throw new Error(
    'screenshots: the remote terminal never started streaming a prompt.\n'
    + `--- page text ---\n${redact(text).slice(-2000)}`,
  )
}

/**
 * Wait until the terminal itself — not the rest of the page — contains `text`.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} text
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
async function waitForTerminalText(page, text, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  /** @type {string} */
  let last = ''
  while (Date.now() < deadline) {
    last = await page.locator('.xterm').first().innerText().catch(() => '')
    if (last.includes(text)) return
    await page.waitForTimeout(500)
  }
  throw new Error(
    `screenshots: the terminal never showed ${JSON.stringify(text)}.\n`
    + `--- terminal text ---\n${redact(last).slice(-1200)}`,
  )
}

/**
 * Give the terminal a neutral prompt that does not name the remote machine.
 *
 * The PTY opens with the account's real `PS1` (`user@host:...`), which must not
 * reach a published image. Setting `PS1` and clearing the screen — including the
 * scrollback, hence the `3J` — leaves only the demo path on screen.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
async function sanitizeTerminal(page) {
  const terminal = page.locator('.xterm').first()
  await terminal.click({ timeout: 10_000 }).catch(async () => {
    await page.locator('.xterm-helper-textarea').first().focus()
  })
  await page.waitForTimeout(400)
  await page.keyboard.type("PS1='$ '; printf '\\033[H\\033[2J\\033[3J'")
  await page.keyboard.press('Enter')
  await page.waitForTimeout(800)
  await page.keyboard.type('pwd')
  await page.keyboard.press('Enter')
  await waitForTerminalText(page, DEMO_PATH, 30_000)
  await page.waitForTimeout(500)
}

/**
 * @param {string[]} argv
 * @returns {string}
 */
function parseTarget(argv) {
  const index = argv.indexOf('--target')
  const fromFlag = index >= 0 ? argv[index + 1] : undefined
  const target = fromFlag ?? process.env.WP_SCREENSHOT_TARGET ?? ''
  if (target === '' || target.startsWith('--')) {
    process.stderr.write('screenshots: --target <ssh-alias> is required (a reachable host with a live remote agent and a working remote model)\n')
    process.exit(2)
  }
  return target
}

const target = parseTarget(process.argv.slice(2))
const provision = process.argv.includes('--provision')
const ssh = sshFacts(target)

// Pack the build under test, and read the path the packer prints — the contract
// every caller shares through `scripts/lib/tarball-path.mjs`.
const packerOutput = execFileSync(process.execPath, [join(repoRoot, 'scripts', 'release', 'release-plugin.mjs')], {
  cwd: repoRoot,
  encoding: 'utf8',
})
const tarball = parseTarballPath(packerOutput) ?? ''
if (!existsSync(tarball)) {
  process.stderr.write(`screenshots: the plugin tarball was not produced (got ${JSON.stringify(tarball)})\n`)
  process.exit(1)
}

const before = await agentIdentity(target)
mkdirSync(OUT, { recursive: true })

const host = await startHost({
  target,
  pluginSpec: resolve(tarball),
  // A screenshot needs the panel and the demo, not the target's whole catalog
  // accumulating in a throwaway profile; explicit creates still mirror.
  // `--provision` is the only switch that may change the remote: it lets the
  // plugin replace an agent older than the terminal contract this build patches.
  pluginConfig: { mirrorRemote: false, ...provision ? { autoProvision: true } : {} },
})
try {
  const { page } = host
  await page.setViewportSize({ width: 1440, height: 900 })

  await openSettings(page)
  await assertDiscoveryConfig(page, host.sshConfigPath)
  // The collapsed row carries the phase as `dshwp-dot-<phase>` and no text at
  // all, so the dot is the state a reader sees. The class name is composed at
  // runtime (`panel.css`), which is why it is not found by searching stylesheets.
  await page.locator(CONNECTED_DOT).first().waitFor({ state: 'visible', timeout: 90_000 }).catch(async (error) => {
    throw new Error(
      `screenshots: ${target} never reported a connected dot: ${error.message}\n`
      + `--- connect log ---\n${redact(await sshRun(
        target,
        `tail -20 "${remoteHomeExpression(REMOTE_DSH_HOME)}/waypoint-agent/web.log" 2>/dev/null`,
      ))}`,
    )
  })
  // After the phase settles, so a re-render cannot put the unmasked endpoint
  // back before the frame is taken.
  await maskDiscoveredEndpoints(page)
  await assertNoOperatorDetails(page, ssh)
  await capture(page, 'settings-hosts')

  // The add-workspace dialog, with the remote destination list open.
  await dismissOverlays(page)
  await page.getByRole('button', { name: /Add workspace|添加工作区/ }).click({ timeout: 30_000 })
  const dialog = page.getByRole('dialog', { name: /New workspace|新建工作区/ })
  await dialog.locator('.dshwp-workspace-add-dialog-control.dshwp-workspace-add-dialog-select').click({ timeout: 20_000 })
  await page.waitForTimeout(400)
  await assertNoOperatorDetails(page, ssh)
  await capture(page, 'workspace-add')

  // Close the dialog before walking into the Session.
  await page.keyboard.press('Escape').catch(() => {})
  await dismissOverlays(page)

  // A demo workspace and Session on the target, with its real workspaces hidden
  // from this throwaway profile. The prompt makes the Conversation UI show a
  // real turn; the target's own model answers it.
  await sshRun(target, `mkdir -p '${DEMO_PATH}'`)
  const api = await hostApi(page)
  const hidden = await hideRemoteWorkspaces(api, host.home)
  process.stdout.write(`hid ${String(hidden)} real workspace(s) from the throwaway profile\n`)
  const existing = (await api.workspaces()).find(row => String(row.path ?? '') === DEMO_PATH)
  const created = existing ?? await api.createWorkspace(DEMO_PATH)
  const workspaceId = String(created.workspaceId ?? '')
  if (workspaceId === '') throw new Error('screenshots: the demo workspace registration returned no workspaceId')
  const session = await api.createSession({ workspaceId })
  const remoteSessionId = String(session.sessionId ?? '')
  if (remoteSessionId === '') throw new Error('screenshots: the remote Session create returned no sessionId')
  const answer = await api.prompt(remoteSessionId, DEMO_PROMPT)
  if (answer.accepted !== true) throw new Error('screenshots: the target refused the demo prompt')
  await waitForTurnEnd(api, remoteSessionId)
  // One mirror poll interval is 1.5s; two give the local projection the whole
  // turn before the UI is opened.
  await page.waitForTimeout(3_000)

  await dismissOverlays(page)
  const workspaceRow = page.getByRole('treeitem', { name: /waypoint-demo/u }).first()
  await workspaceRow.waitFor({ state: 'visible', timeout: 90_000 })
  await workspaceRow.click({ timeout: 20_000 })
  const sessionRow = page.locator('[role="treeitem"]:has(button[aria-label^="会话"]), [role="treeitem"]:has(button[aria-label^="Session"])').first()
  await sessionRow.waitFor({ state: 'visible', timeout: 60_000 })
  await sessionRow.click({ timeout: 20_000 })
  await waitForText(page, DEMO_PROMPT, 60_000)

  const openSidebar = page.getByRole('button', { name: /打开右侧边栏|Open right sidebar/u }).first()
  if (await openSidebar.isVisible().catch(() => false)) await openSidebar.click({ timeout: 10_000 })
  await page.getByRole('button', { name: /新建终端|New terminal/u }).first().click({ timeout: 30_000 })
  await ensureTerminal(page)
  await sanitizeTerminal(page)
  await assertNoOperatorDetails(page, ssh)
  await capture(page, SESSION_SHOT)
} finally {
  await host.close()
}

const after = await agentIdentity(target)
if (before !== after) {
  if (provision) {
    process.stdout.write(`screenshots: the remote agent was reconciled to the packed build (${before} -> ${after})\n`)
  } else {
    process.stderr.write(
      `screenshots: WARNING the remote agent changed during the run (${before} -> ${after}).\n`
      + 'The images above may describe a different build than the one packed here; check `agent.json`.\n',
    )
  }
}
process.stdout.write(`screenshots: done against ${target} (agent ${after})\n`)
