/**
 * Replace the agent on a test host with the build in this checkout.
 *
 * The acceptance harness ships `autoProvision: false`, so a run measures whatever
 * agent is already on the host. When that agent is older than the checkout, the run
 * measures a mix and any protocol difference reads as a product defect in whichever
 * half reports it — the failure `AGENTS.md` calls the most expensive one in this
 * repository. This script closes that gap through `provisionRemoteAgent`, the same
 * entry point the plugin uses, which installs with pnpm and reconciles the profile
 * bundle. It never edits a profile by hand.
 *
 * Inputs come from the environment so nothing about a specific machine is committed:
 *
 *   WP_PROVISION_TARGET   ssh destination or config alias (required)
 *   WP_PROVISION_HOME     remote DSH home      (default: ~/.dsh)
 *   WP_PROVISION_PROFILE  remote profile name  (default: web)
 *   WP_PROVISION_START    systemd | nohup | none (default: nohup)
 *
 * The agent tarball is read from `packages/local-plugin/assets/`, which
 * `pnpm build` writes, so the uploaded package is the one this checkout built.
 *
 * @module scripts/test/provision-host-agent
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { repoRoot } from '../lib/paths.mjs'
import { provisionRemoteAgent } from '../../packages/installer/src/index.ts'

/**
 * The agent tarball this checkout built most recently.
 *
 * `build/package-agent.mjs` writes one per build, named with the version stamp, so
 * "most recently modified" is the build rather than an arbitrary sibling.
 * @returns Absolute path of the tarball.
 */
function newestAgentTarball() {
  const dir = join(repoRoot, 'packages', 'local-plugin', 'assets')
  if (!existsSync(dir)) throw new Error(`no assets directory at ${dir}: run pnpm build first`)
  const candidates = readdirSync(dir)
    .filter(name => name.startsWith('dsh-waypoint-agent-') && name.endsWith('.tgz'))
    .map(name => ({ name, path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((left, right) => right.mtime - left.mtime)
  const newest = candidates[0]
  if (newest === undefined) throw new Error(`no agent tarball in ${dir}: run pnpm build first`)
  return newest.path
}

const target = process.env.WP_PROVISION_TARGET ?? ''
if (target === '') throw new Error('WP_PROVISION_TARGET is required (an ssh alias or user@host)')
const dshHome = process.env.WP_PROVISION_HOME ?? '~/.dsh'
const profile = process.env.WP_PROVISION_PROFILE ?? 'web'
const start = /** @type {'systemd' | 'nohup' | 'none'} */ (process.env.WP_PROVISION_START ?? 'nohup')
const agentTarballPath = newestAgentTarball()

process.stderr.write(`provisioning ${target} from ${agentTarballPath}\n`)
const result = await provisionRemoteAgent({
  target,
  agentTarballPath,
  sshBinary: 'ssh',
  scpBinary: 'scp',
  strictHostKeyChecking: 'accept-new',
  profile,
  port: 0,
  dshHome,
  dshVersion: process.env.WP_PROVISION_DSH ?? '0.3.0-rc.2',
  pnpmVersion: process.env.WP_PROVISION_PNPM ?? '11.21.0',
  start,
  timeoutMs: 600_000,
  onProgress: line => process.stderr.write(`  ${line}\n`),
})

// stdout carries the remote package path alone, matching the release scripts'
// convention that a caller may consume stdout as a single value.
process.stdout.write(`${result.remoteTarball}\n`)
