/**
 * Line-splitting progress reporter for remote script output.
 *
 * Both remote scripts (the installer bootstrap and the model-environment
 * restart) stream their output to `ssh` in arbitrary chunks, and the Settings
 * card reads whole lines. The splitter lived twice — once in `provision.ts` with
 * a buffer per stream and once inline in `restart.ts` with a single buffer — so
 * a fix to one (the 8 KiB cap, say) silently left the other behind.
 *
 * @module @dsh-waypoint/installer/progress
 */

/** Largest unterminated remainder kept per stream, in characters. */
const REMAINDER_LIMIT = 8192

/**
 * Build the `onOutput` handler a remote script run needs.
 *
 * One buffer per stream, because a line split across two chunks of stdout must
 * never be joined with a stderr line in between. A handler that throws is
 * ignored: reporting progress must never break the install it reports on.
 *
 * @param onProgress - receives each trimmed, non-empty line.
 * @returns a `(stream, chunk)` handler suitable for `runRemoteScript`.
 */
export function createLineEmitter(
  onProgress?: (line: string) => void,
): (stream: 'stdout' | 'stderr', chunk: string) => void {
  const buffers: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' }
  return (stream, chunk) => {
    let buffer = buffers[stream] + chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line !== '') {
        try {
          onProgress?.(line)
        } catch {
          // Reporting progress must never break the installer.
        }
      }
      newline = buffer.indexOf('\n')
    }
    // A script that prints without newlines (a progress bar, a carriage-return
    // repaint) must not grow the buffer without bound.
    if (buffer.length > REMAINDER_LIMIT) buffer = buffer.slice(-REMAINDER_LIMIT)
    buffers[stream] = buffer
  }
}
