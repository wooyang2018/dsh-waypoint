/**
 * Quoting helpers for the shell the installer renders.
 *
 * Two functions, no dependencies, and no reason to live in the file that also
 * carries a 280-line bash template: every caller that needs to put a configured
 * value into a script reaches for one of these, and the injection guard is only
 * as good as them.
 *
 * @module @dsh-waypoint/installer/shell
 */

/** Quote one shell literal. */
export function shellLiteral(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

/** Render a path option, expanding a leading `~/` against the remote HOME. */
export function shellPath(value: string): string {
  if (value === '~' || value === '$HOME') return '"$HOME"'
  if (value.startsWith('~/')) {
    const rest = value.slice(2)
    return `"$HOME/"${shellLiteral(rest)}`
  }
  if (value.startsWith('$HOME/')) {
    const rest = value.slice('$HOME/'.length)
    return `"$HOME/"${shellLiteral(rest)}`
  }
  return shellLiteral(value)
}