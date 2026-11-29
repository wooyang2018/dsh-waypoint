/**
 * Capture the plugin's Settings page for the plugin market.
 *
 * This runs against a **real** SSH host, through the same driver an acceptance
 * scenario uses: a throwaway `DSH_HOME`, the freshly packed plugin, and a
 * one-host temporary SSH config. Nothing on the remote is installed or
 * reconfigured (`autoProvision: false`, `copyModelKey: false`), and the operator's
 * own profile is never touched.
 *
 * It used to run against a fake agent and a fake `ssh`. That produced a picture
 * of a host that could not exist, and it went stale the moment the agent's
 * contract moved; a real connection cannot describe a state the product cannot
 * reach.
 *
 * Usage: node scripts/release/screenshots.mjs --target <ssh-alias>
 * Requires: a reachable host whose remote agent is already installed and live,
 * plus Chrome or Edge. It is a release asset, not a test: a Chromium hiccup must
 * not fail a suite, so this script is not part of any of them.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { assertDiscoveryConfig, startHost } from '../acceptance/drivers/host.mjs'
import { readAgentState, sshRun } from '../acceptance/env.mjs'
import { redact } from '../acceptance/redact.mjs'
import { repoRoot } from '../lib/paths.mjs'
import { parseTarballPath } from '../lib/tarball-path.mjs'

const OUT = join(repoRoot, 'packages', 'local-plugin', 'screenshots')

/** Settings → Remote development, the section the plugin registers. */
const SETTINGS_LABEL = /Remote development|远程开发/

/** The host row's connected state. The collapsed row shows this as a dot only. */
const CONNECTED_DOT = '.dshwp-dot-connected'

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
 * @param {string[]} argv
 * @returns {string}
 */
function parseTarget(argv) {
  const index = argv.indexOf('--target')
  const fromFlag = index >= 0 ? argv[index + 1] : undefined
  const target = fromFlag ?? process.env.WP_SCREENSHOT_TARGET ?? ''
  if (target === '' || target.startsWith('--')) {
    process.stderr.write('screenshots: --target <ssh-alias> is required (a reachable host with a live remote agent)\n')
    process.exit(2)
  }
  return target
}

const target = parseTarget(process.argv.slice(2))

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
  // A screenshot needs the panel and nothing else: no mirrored workspace rows
  // accumulating in a throwaway profile.
  pluginConfig: { mirrorSessions: false },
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
      + `--- connect log ---\n${redact(await sshRun(target, 'tail -20 "$HOME/.dsh/waypoint-agent/web.log" 2>/dev/null'))}`,
    )
  })
  await capture(page, 'settings-hosts')

  // The add-workspace dialog, with the remote destination list open.
  await dismissOverlays(page)
  await page.getByRole('button', { name: /Add workspace|添加工作区/ }).click({ timeout: 30_000 })
  const dialog = page.getByRole('dialog', { name: /New workspace|新建工作区/ })
  await dialog.locator('.dshwp-workspace-add-dialog-control.dshwp-workspace-add-dialog-select').click({ timeout: 20_000 })
  await page.waitForTimeout(400)
  await capture(page, 'workspace-add')
} finally {
  await host.close()
}

const after = await agentIdentity(target)
if (before !== after) {
  process.stderr.write(
    `screenshots: WARNING the remote agent changed during the run (${before} -> ${after}).\n`
    + 'The images above may describe a different build than the one packed here; check `agent.json`.\n',
  )
}
process.stdout.write(`screenshots: done against ${target} (agent ${after})\n`)
