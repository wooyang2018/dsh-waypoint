/**
 * Validate the evidence a judged check cites.
 *
 * A judgement is the one place a model's answer enters the verdict, so it is the
 * one place worth checking mechanically. The rule `applyJudgement` already
 * enforces is "no answer without evidence". This module enforces the other half:
 * **the evidence has to exist**. A citation that names a screenshot the run never
 * took, or a sequence number the log never reached, is the shape of a confident
 * invention, and it must not be able to become a `pass`.
 *
 * Two citation forms are accepted:
 *
 * - a file inside the run directory (`screenshots/003.png`, `step4-agent-info.json`), and
 * - a file plus an event pointer (`run-transcript.json#seq=41`), where the file
 *   parses as JSON and contains an object with that `seq`.
 *
 * Anything else — an absolute path, a `..` traversal, a URL — is refused rather
 * than resolved, because a verdict that reads outside its own run is not evidence
 * about that run.
 *
 * @module scripts/acceptance/evidence
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize, relative, resolve } from 'node:path'

/**
 * What one citation resolved to.
 *
 * @typedef {object} Citation
 * @property {boolean} ok
 * @property {string} [reason]
 * @property {string} [file] Absolute path the citation named.
 */

/**
 * Whether a relative path stays inside the run directory.
 *
 * @param {string} outDir
 * @param {string} candidate
 * @returns {boolean}
 */
function staysInside(outDir, candidate) {
  const root = resolve(outDir)
  const resolved = resolve(candidate)
  const inside = relative(root, resolved)
  return inside !== '' && !inside.startsWith('..') && !isAbsolute(inside)
}

/**
 * Find an object carrying a given `seq` anywhere in a parsed JSON value.
 *
 * Events are nested at different depths depending on which artifact cites them
 * (a snapshot wraps them in `events`, an observation may hold them under a step
 * key), so the check searches rather than assuming a shape. Depth is bounded
 * because a citation is not a reason to walk a large tree forever.
 *
 * @param {unknown} value
 * @param {number} seq
 * @param {number} [depth]
 * @returns {boolean}
 */
function hasSeq(value, seq, depth = 0) {
  if (depth > 8) return false
  if (Array.isArray(value)) return value.some(entry => hasSeq(entry, seq, depth + 1))
  if (value === null || typeof value !== 'object') return false
  const record = /** @type {Record<string, unknown>} */ (value)
  if (record.seq === seq) return true
  return Object.values(record).some(entry => hasSeq(entry, seq, depth + 1))
}

/**
 * Resolve one citation against the run directory.
 *
 * @param {string} entry The citation as the judgement wrote it.
 * @param {string} outDir The run's artifact directory.
 * @returns {Citation} Whether it holds, and why not.
 */
export function validateCitation(entry, outDir) {
  const text = entry.trim()
  if (text === '') return { ok: false, reason: 'empty citation' }
  if (/^[a-z]+:\/\//iu.test(text)) return { ok: false, reason: `a URL is not evidence about this run: ${text}` }
  if (isAbsolute(text) || text.startsWith('~/')) return { ok: false, reason: `an absolute path is not evidence about this run: ${text}` }

  const [pathPart, pointer] = text.split('#', 2)
  if (pathPart === undefined || pathPart === '') return { ok: false, reason: `no file named: ${text}` }
  const candidate = join(outDir, normalize(pathPart))
  if (!staysInside(outDir, candidate)) return { ok: false, reason: `cites a path outside the run: ${text}` }
  if (!existsSync(candidate)) return { ok: false, reason: `no such artifact: ${pathPart}` }
  if (statSync(candidate).isDirectory()) return { ok: false, reason: `cites a directory, not an artifact: ${pathPart}` }

  if (pointer === undefined) return { ok: true, file: candidate }

  const match = /^seq=(\d+)$/u.exec(pointer)
  if (match?.[1] === undefined) return { ok: false, reason: `unsupported pointer #${pointer} (only #seq=<n> is understood)` }
  const seq = Number(match[1])
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(readFileSync(candidate, 'utf8'))
  } catch {
    return { ok: false, reason: `#seq=${String(seq)} cites a file that is not JSON: ${pathPart}` }
  }
  if (!hasSeq(parsed, seq)) return { ok: false, reason: `no event with seq=${String(seq)} in ${pathPart}` }
  return { ok: true, file: candidate }
}
