/**
 * Remove the throwaway remote home a run provisioned for itself.
 *
 * A scenario with `remoteDshHome` under `/tmp/waypoint-*` and
 * `autoProvision: true` asks the plugin to install its own agent there. The
 * local driver tears down the local host in `finally`, but nothing on the
 * remote side belonged to that local process once the SSH tunnel closed: the
 * `dsh web` process kept running and the home stayed behind. The next scenario
 * that declares `requires.singleProcess` was then refused as
 * `environment-invalid` because three or more `dsh web` processes were alive.
 * Cleanup is deliberately scoped to a home this run was responsible for:
 * `autoProvision: true` and an absolute `/tmp/waypoint-*` directory. A
 * pre-provisioned home used with `autoProvision: false` is the operator's and
 * is never touched.
 *
 * @module scripts/acceptance/remote-cleanup
 */
import { field } from './verbs/verb-context.mjs'
import { sshRun } from './env.mjs'

/** Only acceptance-owned throwaway roots can be removed. */
const THROWAWAY_ROOT = /^\/tmp\/waypoint-[A-Za-z0-9][A-Za-z0-9._-]*$/u

/**
 * The remote throwaway root this run is allowed to clean, if any.
 *
 * @param {import('./env.mjs').Requirements} requirements Scenario requirements.
 * @returns {string | undefined} `/tmp/waypoint-*` root, or undefined when this
 *   run did not provision its own remote home.
 */
export function throwawayRemoteRoot(requirements) {
  const config = requirements?.pluginConfig
  if (config === null || typeof config !== 'object' || config.autoProvision !== true) return undefined
  const home = /** @type {{ remoteDshHome?: unknown }} */ (config).remoteDshHome
  if (typeof home !== 'string' || !home.startsWith('/tmp/waypoint-')) return undefined
  const root = home.split('/').slice(0, 3).join('/')
  if (!THROWAWAY_ROOT.test(root)) return undefined
  if (home.split('/').some(segment => segment === '..' || segment === '.')) return undefined
  return root
}

/**
 * POSIX shell body that stops only processes whose `DSH_HOME` lies under the
 * validated throwaway root, force-stops survivors, and removes that root.
 *
 * @param {string} root A `/tmp/waypoint-*` directory.
 * @returns {string} Shell body.
 */
export function cleanupThrowawayScript(root) {
  if (!THROWAWAY_ROOT.test(root)) throw new Error(`refusing to clean a non-throwaway remote path: ${JSON.stringify(root)}`)
  return [
    'set +e',
    `ROOT="${root}"`,
    // Read only the home of a dsh web candidate: /proc on Linux, ps eww on macOS.
    'dshHome() {',
    '  p="$1"',
    '  if [ -r "/proc/$p/environ" ]; then',
    '    tr "\\0" "\\n" < "/proc/$p/environ" 2>/dev/null | grep "^DSH_HOME=" | head -1 | cut -d= -f2-',
    '  elif [ "$(uname -s)" = "Darwin" ]; then',
    '    ps eww -p "$p" 2>/dev/null | tr " " "\\n" | grep "^DSH_HOME=" | head -1 | cut -d= -f2-',
    '  fi',
    '}',
    'matching() {',
    '  {',
    '    for p in $(pgrep -f "dsh web" 2>/dev/null); do',
    '      h=$(dshHome "$p")',
    '      case "$h" in "$ROOT"/*) printf "%s\\n" "$p" ;; esac',
    '    done',
    // A fault stand-in (the wedged `pnpm`) runs from a directory under the
    // throwaway root and has no DSH_HOME. Its command line names that path, so
    // the same cleanup can stop it if a scenario failed before reclaim did.
    '    pgrep -f "$ROOT/" 2>/dev/null || true',
    '  } | sort -u',
    '}',
    'INITIAL=$(matching | wc -l | tr -d " ")',
    'for p in $(matching); do kill -TERM "$p" 2>/dev/null; done',
    'for i in $(seq 1 75); do',
    '  [ -z "$(matching)" ] && break',
    '  sleep 0.2',
    'done',
    'for p in $(matching); do kill -KILL "$p" 2>/dev/null; done',
    'sleep 0.3',
    'REMAINING=$(matching | wc -l | tr -d " ")',
    'rm -rf -- "$ROOT"',
    'REMOVED=yes',
    'if [ -e "$ROOT" ]; then REMOVED=no; fi',
    'echo "stopped=$INITIAL"',
    'echo "remaining=$REMAINING"',
    'echo "removed=$REMOVED"',
  ].join('\n')
}

/**
 * Stop this run's throwaway remote agent(s) and delete its `/tmp/waypoint-*` root.
 *
 * @param {string} destination SSH destination.
 * @param {string} root Validated throwaway root.
 * @returns {Promise<{ stopped: number, remaining: number, removed: boolean }>} What happened.
 */
export async function cleanupThrowawayRemote(destination, root) {
  const output = await sshRun(destination, cleanupThrowawayScript(root), { timeoutMs: 60_000 })
  return {
    stopped: Number(field(output, 'stopped')) || 0,
    remaining: Number(field(output, 'remaining')) || 0,
    removed: field(output, 'removed') === 'yes',
  }
}
