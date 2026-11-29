/**
 * The packer's stdout contract, in one place.
 *
 * `scripts/release/release-plugin.mjs` writes the tarball path and nothing else to
 * stdout, so `TARBALL="$(node scripts/release/release-plugin.mjs)"` works from a
 * shell. Four Node callers read that output four different ways — one trimmed the
 * whole stream and fell back to a directory scan, two took the last line, one
 * ignored stdout and rebuilt the path from the version. A progress line that
 * leaked to stdout, or a change in how the path was formatted, would break an
 * unpredictable subset of them.
 *
 * @module scripts/lib/tarball-path
 */

/**
 * Write the tarball path to stdout in the format every caller parses.
 *
 * @param {string} path - absolute path of the packed tarball.
 * @returns {void}
 */
export function printTarballPath(path) {
  process.stdout.write(`${path}\n`)
}

/**
 * Read a tarball path from a packer's stdout.
 *
 * The last non-empty line, so a caller whose child process wrote progress to the
 * same descriptor still gets the answer. Returns `undefined` rather than throwing:
 * recovery is the caller's business — a dev install scans the output directory, a
 * release fails — and this function should not choose for them.
 *
 * @param {string} stdout - raw stdout of a packer run.
 * @returns {string | undefined} the path line, or `undefined` when stdout was empty.
 */
export function parseTarballPath(stdout) {
  const lines = stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  return lines.at(-1)
}

/**
 * The file name one version packs to.
 *
 * `release-plugin.mjs` writes it and `publish-local.mjs` looks for it under the
 * same name; a `-dev-<stamp>-<random>` version is part of the name, not a
 * different template.
 *
 * @param {string} version - exact version, including a development stamp.
 * @returns {string}
 */
export function tarballName(version) {
  return `dsh-waypoint-${version}.tgz`
}
