/**
 * The remote Node.js version rule, in one place.
 *
 * Three different strings would encode the same requirement if left unchecked: the bootstrap
 * script's inline `node -e` check, `doctor`'s copy of it, and the localized
 * message in the plugin. Two of those could drift without any test noticing,
 * and an operator would then be told one version while the install enforced
 * another.
 *
 * @module @dsh-waypoint/installer/node-runtime
 */

/** Minimum remote Node.js the bootstrap and the plugin both accept. */
export const MINIMUM_NODE_VERSION = '22.19.0'

/** Parsed form of {@link MINIMUM_NODE_VERSION}. */
export interface NodeVersionFloor {
  readonly major: number
  readonly minor: number
}

/** Split {@link MINIMUM_NODE_VERSION} without trusting a hand-copied literal. */
export function minimumNodeFloor(): NodeVersionFloor {
  const [major, minor] = MINIMUM_NODE_VERSION.split('.').map(Number)
  // The constant is a compile-time literal; a malformed one is a programming
  // error, not an operator-facing failure, so fail loudly and early.
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) {
    throw new Error(`MINIMUM_NODE_VERSION is not a major.minor.patch version: ${MINIMUM_NODE_VERSION}`)
  }
  return { major: major!, minor: minor! }
}

/**
 * Whether a reported Node.js version satisfies the minimum.
 *
 * Accepts the forms a runtime actually prints: `v22.19.0`, `22.19.0`, and a
 * prerelease such as `22.19.0-rc.1` (npm and Node both publish those). Anything
 * unparseable is *not* satisfied: guessing in favour of a version string this
 * code does not understand is how an unusable runtime gets adopted.
 */
export function nodeVersionSatisfied(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version.trim())
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return false
  const floor = minimumNodeFloor()
  return major > floor.major || (major === floor.major && minor >= floor.minor)
}

/**
 * Shell fragment that exits 0 when the running Node.js satisfies the minimum.
 *
 * The bootstrap script and `doctor` embed this, so the check they enforce and the
 * check the plugin describes cannot disagree. It reads `process.versions.node`
 * rather than parsing `node --version` so a version manager's wrapper output cannot
 * confuse it.
 *
 * @param envPrefix - shell words placed before the command, for the one caller that
 *   verifies a specific nvm bin directory instead of whatever PATH resolves:
 *   `PATH="$(dirname "$NODE_BIN_DIR"):$PATH"`.
 */
export function minimumNodeCheckScript(envPrefix = ''): string {
  const { major, minor } = minimumNodeFloor()
  const prefix = envPrefix === '' ? '' : `${envPrefix} `
  return `${prefix}node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>${major}||(a===${major}&&b>=${minor})?0:1)'`
}

/**
 * The shell that resolves nvm's directory into `NVM_DIR`.
 *
 * nvm's own installer picks `$XDG_CONFIG_HOME/nvm` when that variable is set and
 * `$HOME/.nvm` otherwise. Two copies of that rule existed — the installer's and the
 * bootstrap prelude's fallback probe, which only ever looked in `$HOME/.nvm` — so a
 * host whose nvm lives under XDG was found by one path and missed by the other.
 *
 * @param indent - leading whitespace for each emitted line.
 * @returns the lines, without a trailing newline.
 */
export function nvmDirSnippet(indent: string): string {
  return [
    `${indent}if [ -n "\${NVM_DIR:-}" ]; then`,
    `${indent}  :`,
    `${indent}elif [ -n "\${XDG_CONFIG_HOME:-}" ]; then`,
    `${indent}  NVM_DIR="$XDG_CONFIG_HOME/nvm"`,
    `${indent}else`,
    `${indent}  NVM_DIR="$HOME/.nvm"`,
    `${indent}fi`,
    `${indent}export NVM_DIR`,
  ].join('\n')
}
