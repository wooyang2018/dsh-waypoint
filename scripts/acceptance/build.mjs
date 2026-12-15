/**
 * Build and freeze the plugin archive an acceptance run measures.
 *
 * A run used to install the newest tarball left by a previous command. When that
 * command was not `pnpm build && release-plugin.mjs`, the scenario could pass
 * against a build that did not contain the change under review. The default is
 * now to build the checkout, pack it, and copy that exact archive into the run's
 * output directory before any host is touched.
 *
 * Build output goes to the log file and stderr. Stdout belongs to the runner's
 * JSON verdict, so nothing here may write to it.
 *
 * @module scripts/acceptance/build
 */
import { spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pnpmInvocation } from '../lib/package-manager.mjs'
import { repoRoot } from '../lib/paths.mjs'
import { parseTarballPath } from '../lib/tarball-path.mjs'
import { newestPluginTarball } from './package-contract.mjs'
import { redact } from './redact.mjs'

/**
 * One command the preparation runs.
 *
 * @typedef {object} BuildCommand
 * @property {string} command Executable.
 * @property {string[]} args Arguments.
 * @property {string} cwd Working directory.
 */

/**
 * Result an injected command runner returns.
 *
 * @typedef {object} BuildCommandResult
 * @property {number | null} code Exit code.
 * @property {string} stdout Captured stdout.
 * @property {string} stderr Captured stderr.
 */

/**
 * A failure before the scenario itself starts.
 *
 * @property {'build' | 'pack' | 'artifact' | 'lock'} stage
 */
export class BuildPreparationError extends Error {
  /**
   * @param {'build' | 'pack' | 'artifact' | 'lock'} stage
   * @param {string} message
   * @param {unknown} [cause]
   */
  constructor(stage, message, cause) {
    super(message, { cause })
    this.name = 'BuildPreparationError'
    this.stage = stage
  }
}

/**
 * Where the per-checkout build lock lives.
 *
 * @param {string} [root] Repository root.
 * @returns {string}
 */
export function buildLockPath(root = repoRoot) {
  return join(root, 'node_modules', '.cache', 'dsh-waypoint', 'acceptance-build.lock')
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function processIsAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'
  }
}

/**
 * Whether a lock directory's owner is gone.
 *
 * A directory with no readable owner is treated as stale only after a short
 * grace period: the acquirer creates the directory and writes its owner file in
 * two steps, and another run may observe the gap.
 *
 * @param {string} lockPath
 * @param {(pid: number) => boolean} isAlive
 * @returns {boolean}
 */
function lockIsStale(lockPath, isAlive) {
  try {
    const owner = JSON.parse(readFileSync(join(lockPath, 'owner.json'), 'utf8'))
    if (Number.isInteger(owner?.pid)) return !isAlive(owner.pid)
  } catch {
    // Fall through to the directory-age rule.
  }
  try {
    return Date.now() - statSync(lockPath).mtimeMs > 10_000
  } catch {
    return true
  }
}

/**
 * Serialize builds for one checkout.
 *
 * Two acceptance runs build the same workspace directories and pack into the
 * same `packages/local-plugin` directory. Since the packer prunes older
 * development archives, concurrent runs can delete the archive the other one is
 * about to snapshot. The lock is a directory created atomically; a dead owner
 * is recovered rather than blocking the checkout forever.
 *
 * @template T
 * @param {object} options
 * @param {string} options.lockPath
 * @param {number} [options.timeoutMs]
 * @param {(pid: number) => boolean} [options.isAlive]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {(waitedMs: number) => void} [options.onWait]
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function withBuildLock(options, run) {
  const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000
  const isAlive = options.isAlive ?? processIsAlive
  const sleep = options.sleep ?? (ms => new Promise(done => setTimeout(done, ms)))
  mkdirSync(dirname(options.lockPath), { recursive: true })
  const started = Date.now()
  let acquired = false
  /** @type {number | undefined} */
  let notified
  for (;;) {
    try {
      mkdirSync(options.lockPath)
      acquired = true
      try {
        writeFileSync(
          join(options.lockPath, 'owner.json'),
          `${JSON.stringify({ pid: process.pid, started: new Date().toISOString() })}\n`,
        )
      } catch (error) {
        rmSync(options.lockPath, { recursive: true, force: true })
        acquired = false
        throw error
      }
      break
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error
    }
    if (lockIsStale(options.lockPath, isAlive)) {
      rmSync(options.lockPath, { recursive: true, force: true })
      continue
    }
    const waited = Date.now() - started
    if (waited >= timeoutMs) {
      throw new BuildPreparationError('lock', `timed out after ${String(waited)} ms waiting for another acceptance build (${options.lockPath})`)
    }
    if (notified === undefined) {
      notified = waited
      options.onWait?.(waited)
    }
    await sleep(200)
  }
  try {
    return await run()
  } finally {
    if (acquired) rmSync(options.lockPath, { recursive: true, force: true })
  }
}

/**
 * Copy one archive into the run's output directory, keeping the original
 * modification time.
 *
 * The snapshot is what every later step inspects and installs. Another run may
 * pack again and prune the source while this one is still executing; retaining
 * the timestamp also keeps the checkout-freshness comparison meaningful.
 *
 * @param {string} source Existing plugin archive.
 * @param {string} outDir Run or suite output directory.
 * @returns {string} Path of the frozen copy.
 */
export function snapshotPluginArchive(source, outDir) {
  const from = resolve(source)
  const dir = join(resolve(outDir), 'artifact')
  const to = join(dir, basename(from))
  if (from === to) return to
  mkdirSync(dir, { recursive: true })
  const stat = statSync(from)
  copyFileSync(from, to)
  utimesSync(to, stat.atime, stat.mtime)
  return to
}

/**
 * Append redacted output to the build log and relay it to stderr.
 *
 * @param {string} logPath
 * @param {(text: string) => void} notify
 * @returns {(text: string) => void}
 */
function createRecorder(logPath, notify) {
  mkdirSync(dirname(logPath), { recursive: true })
  writeFileSync(logPath, '')
  return text => {
    const safe = redact(text)
    appendFileSync(logPath, safe)
    notify(safe)
  }
}

/**
 * Run one child process, streaming its output to the recorder.
 *
 * @param {BuildCommand} command
 * @param {(text: string) => void} record
 * @returns {Promise<BuildCommandResult>}
 */
function executeStreaming(command, record) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command.command, command.args, {
      cwd: command.cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', chunk => {
      const text = String(chunk)
      stdout += text
      record(text)
    })
    child.stderr?.on('data', chunk => {
      const text = String(chunk)
      stderr += text
      record(text)
    })
    child.once('error', reject)
    child.once('close', code => resolveResult({ code, stdout, stderr }))
  })
}

/**
 * Build the workspace and pack its plugin, or use an existing archive when
 * explicitly asked to.
 *
 * @param {object} options
 * @param {string} [options.root] Repository root; defaults to this checkout.
 * @param {string} options.outDir Directory that receives the artifact snapshot and build log.
 * @param {string} [options.logPath] Override for `<outDir>/build.log`.
 * @param {boolean} [options.noBuild] Do not build; resolve the newest checkout archive.
 * @param {string} [options.pluginSpec] Use this archive as-is; mutually exclusive with `noBuild`.
 * @param {(text: string) => void} [options.notify] Receives redacted build output; defaults to stderr.
 * @param {(command: BuildCommand, record: (text: string) => void) => Promise<BuildCommandResult>} [options.execute] Command runner, injectable for tests.
 * @param {string} [options.lockPath]
 * @param {number} [options.lockTimeoutMs]
 * @param {(pid: number) => boolean} [options.isAlive]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @returns {Promise<{ tarball: string, logPath: string, mode: 'built' | 'skipped' | 'provided' }>}
 */
export async function prepareAcceptanceArtifact(options) {
  const root = options.root ?? repoRoot
  const outDir = resolve(options.outDir)
  const logPath = resolve(options.logPath ?? join(outDir, 'build.log'))
  const notify = options.notify ?? (text => process.stderr.write(text))
  const record = createRecorder(logPath, notify)
  record(`acceptance artifact preparation\nroot: ${root}\n`)
  if (options.noBuild === true && options.pluginSpec !== undefined && options.pluginSpec !== '') {
    throw new BuildPreparationError('artifact', '--no-build and --plugin-spec cannot be used together')
  }

  const snapshotProvided = (/** @type {string} */ source) => {
    const tarball = snapshotPluginArchive(source, outDir)
    record(`artifact: ${tarball}\n`)
    return tarball
  }

  if (options.pluginSpec !== undefined && options.pluginSpec !== '') {
    const source = resolve(options.pluginSpec)
    if (!existsSync(source) || !statSync(source).isFile()) {
      throw new BuildPreparationError('artifact', `plugin archive does not exist: ${source}`)
    }
    record('mode: provided (build skipped)\n')
    return { tarball: snapshotProvided(source), logPath, mode: 'provided' }
  }

  const pluginDir = join(root, 'packages', 'local-plugin')
  if (options.noBuild === true) {
    const source = newestPluginTarball(pluginDir)
    if (source === undefined) {
      throw new BuildPreparationError('artifact', `no plugin archive in ${pluginDir}; run without --no-build or pass --plugin-spec`)
    }
    record('mode: skipped (--no-build)\n')
    return { tarball: snapshotProvided(source), logPath, mode: 'skipped' }
  }

  const execute = options.execute ?? executeStreaming
  const runCommand = async (
    /** @type {'build' | 'pack'} */ stage,
    /** @type {BuildCommand} */ command,
  ) => {
    record(`\n$ ${command.command} ${command.args.join(' ')}\n`)
    let result
    try {
      result = await execute(command, record)
    } catch (error) {
      record(`\n${stage} failed to start: ${error instanceof Error ? error.message : String(error)}\n`)
      throw new BuildPreparationError(stage, `${stage} failed to start: ${error instanceof Error ? error.message : String(error)}`, error)
    }
    if (result.code !== 0) {
      const tail = result.stderr.trim().slice(-600)
      record(`\n${stage} failed with exit code ${String(result.code)}${tail === '' ? '' : `:\n${tail}`}\n`)
      throw new BuildPreparationError(stage, `${stage} failed with exit code ${String(result.code)}${tail === '' ? '' : `: ${tail}`}`)
    }
    return result
  }

  const lockPath = options.lockPath ?? buildLockPath(root)
  return await withBuildLock({
    lockPath,
    timeoutMs: options.lockTimeoutMs,
    isAlive: options.isAlive,
    sleep: options.sleep,
    onWait: waited => record(`waiting ${String(waited)} ms for another checkout build\n`),
  }, async () => {
    record('mode: built\n')
    const pnpm = pnpmInvocation()
    await runCommand('build', {
      command: pnpm.command,
      args: [...pnpm.prefixArgs, '-r', '--workspace-concurrency=1', 'build'],
      cwd: root,
    })
    const packed = await runCommand('pack', {
      command: process.execPath,
      args: [join(root, 'scripts', 'release', 'release-plugin.mjs')],
      cwd: root,
    })
    const printed = parseTarballPath(packed.stdout)
    if (printed === undefined) {
      throw new BuildPreparationError('artifact', 'the packer printed no plugin archive path')
    }
    const source = resolve(printed)
    if (!existsSync(source)) {
      throw new BuildPreparationError('artifact', `the packer reported a missing archive: ${source}`)
    }
    return { tarball: snapshotProvided(source), logPath, mode: /** @type {'built'} */ ('built') }
  })
}
