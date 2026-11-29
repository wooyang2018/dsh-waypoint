/**
 * Read an environment variable the operating system persists, when this process
 * does not have it.
 *
 * A process sees only the environment it was started with. On Windows, a variable
 * added to the user or machine scope *after* a terminal or an application started
 * is invisible to `process.env` in that process, and so is one an application
 * filtered out of its children. The value is configured, the operator can see it
 * in System Properties, and every check that asks `process.env` reports it missing
 * — which reads as "you never set it" rather than "this process was started
 * earlier".
 *
 * The lookup order is deliberate: the live process first, because that is an
 * explicit choice for one command, then the machine scope, then the user scope.
 * The Windows stores are read through PowerShell rather than `reg.exe` because
 * `reg query` returns an unexpanded `REG_EXPAND_SZ` value, which would hand a
 * caller the literal `%USERPROFILE%` text instead of the path.
 *
 * @module scripts/lib/env-store
 */
import { execFileSync } from 'node:child_process'

/**
 * A value, and where it was found.
 *
 * @typedef {object} PersistedValue
 * @property {string} value The trimmed value.
 * @property {string} source A phrase for a log line, e.g. "the Windows machine-scope environment".
 */

/**
 * Read one Windows environment store.
 *
 * The variable name travels in the child's **environment**, not in the script
 * text: a name is user input once this helper is reused, and interpolating one
 * into a PowerShell command is the quoting problem this shape exists to avoid.
 *
 * @param {'Machine' | 'User'} scope
 * @param {string} name
 * @returns {string | undefined} The value, or undefined when unset or unreadable.
 */
export function readWindowsEnv(scope, name) {
  const script = '$v = [Environment]::GetEnvironmentVariable($env:DSH_ENV_LOOKUP_NAME, $env:DSH_ENV_LOOKUP_SCOPE);'
    + ' if ($null -ne $v) { [Console]::Out.Write($v) }'
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      windowsHide: true,
      env: { ...process.env, DSH_ENV_LOOKUP_NAME: name, DSH_ENV_LOOKUP_SCOPE: scope },
    })
    const value = out.trim()
    return value === '' ? undefined : value
  } catch {
    // No PowerShell, a locked-down policy, or a timeout. The caller reports the
    // variable as missing rather than failing the whole command.
    return undefined
  }
}

/**
 * Find a variable's value, including a Windows value this process cannot see.
 *
 * Only the scopes that can actually hold a value are consulted: on POSIX there is
 * no second store a running process cannot read, so the answer is the process's
 * own environment and nothing else.
 *
 * @param {string} name
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(scope: 'Machine' | 'User', name: string) => string | undefined} [options.readStore]
 * @returns {PersistedValue | undefined}
 */
export function findPersistedEnv(name, options = {}) {
  const { platform = process.platform, env = process.env, readStore = readWindowsEnv } = options
  const direct = (env[name] ?? '').trim()
  if (direct !== '') return { value: direct, source: 'the process environment' }
  if (platform !== 'win32') return undefined
  const machine = (readStore('Machine', name) ?? '').trim()
  if (machine !== '') return { value: machine, source: 'the Windows machine-scope environment' }
  const user = (readStore('User', name) ?? '').trim()
  if (user !== '') return { value: user, source: 'the Windows user-scope environment' }
  return undefined
}
