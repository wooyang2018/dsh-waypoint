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
  const { relative, rest } = splitHome(value)
  if (relative) return rest === '' ? '"$HOME"' : `"$HOME/"${shellLiteral(rest)}`
  return shellLiteral(value)
}

/** Render a path option for display, with the home expression spelled `$HOME`. */
export function displayHomePath(value: string): string {
  const { relative, rest } = splitHome(value)
  if (!relative) return value
  return rest === '' ? '$HOME' : `$HOME/${rest}`
}

function splitHome(value: string): { readonly relative: boolean; readonly rest: string } {
  if (value === '~' || value === '$HOME') return { relative: true, rest: '' }
  if (value.startsWith('~/')) return { relative: true, rest: value.slice(2) }
  if (value.startsWith('$HOME/')) return { relative: true, rest: value.slice('$HOME/'.length) }
  return { relative: false, rest: value }
}
