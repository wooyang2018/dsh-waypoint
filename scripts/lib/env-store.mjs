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
 * What one Windows store answered.
 *
 * `error` exists because "this store does not hold the variable" and "this store
 * could not be read" are different answers with different remedies, and a single
 * `undefined` made the caller report the first when the second had happened: "you
 * never set it" to an operator looking at the value in System Properties.
 *
 * @typedef {object} StoreRead
 * @property {string} [value] The trimmed value, when the store holds one.
 * @property {string} [error] Why the store could not be read.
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
 * @returns {StoreRead} The value, nothing when unset, or the reason it was unreadable.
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
    return value === '' ? {} : { value }
  } catch (error) {
    // No PowerShell, a locked-down policy, or a timeout. Reported as a failed
    // lookup, not as an unset variable: the caller can tell the operator which one
    // happened, and only one of them means "set the variable".
    const detail = error instanceof Error ? error.message.split('\n')[0] : String(error)
    return { error: detail ?? 'PowerShell could not be run' }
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
 * @param {(scope: 'Machine' | 'User', name: string) => StoreRead} [options.readStore]
 * @returns {PersistedValue | { error: string } | undefined} The value, the reason a
 *   store could not be read, or undefined when every store answered that it is unset.
 */
export function findPersistedEnv(name, options = {}) {
  const { platform = process.platform, env = process.env, readStore = readWindowsEnv } = options
  const direct = (env[name] ?? '').trim()
  if (direct !== '') return { value: direct, source: 'the process environment' }
  if (platform !== 'win32') return undefined
  /** @type {string[]} */
  const failures = []
  for (const scope of /** @type {const} */ (['Machine', 'User'])) {
    const read = readStore(scope, name)
    if (read.error !== undefined) {
      failures.push(`the Windows ${scope.toLowerCase()}-scope environment: ${read.error}`)
      continue
    }
    const value = (read.value ?? '').trim()
    if (value === '') continue
    return {
      value,
      source: scope === 'Machine' ? 'the Windows machine-scope environment' : 'the Windows user-scope environment',
    }
  }
  // A store that could not be read may well be holding the value, so a caller must
  // not be told the variable is missing.
  if (failures.length > 0) return { error: failures.join('; ') }
  return undefined
}
