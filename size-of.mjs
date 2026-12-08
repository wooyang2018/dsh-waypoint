/**
 * Measure method size by code lines, not by total lines.
 *
 * A method's reading cost is its branches and statements; the comments in this
 * file are unusually dense (27–40% of the four big methods), and counting them as
 * size would push an editor to delete the explanation instead of shrinking the
 * logic.
 *
 * Usage: node size-of.mjs [#method ...]
 */
import { readFileSync } from 'node:fs'

const PATH = 'packages/local-plugin/src/mirror/service.ts'
const lines = readFileSync(PATH, 'utf8').replace(/\r\n/gu, '\n').split('\n')

/**
 * One member's span and its code-line count.
 * @param {string} name Member name, `#` included for private ones.
 * @returns {{ total: number, code: number, comments: number, start: number }} Sizes.
 */
function measure(name) {
  const escaped = name.replace(/[#]/gu, '\\#')
  const start = lines.findIndex(line => new RegExp(`^ {2}(?:async\\s+)?${escaped}\\(`).test(line))
  if (start < 0) return { total: 0, code: 0, comments: 0, start: 0 }
  let end = start
  let depth = 0
  let opened = false
  for (let scan = start; scan < lines.length; scan += 1) {
    for (const ch of lines[scan]) {
      if (ch === '{') { depth += 1; opened = true }
      else if (ch === '}') depth -= 1
    }
    if (opened && depth <= 0) { end = scan; break }
  }
  const body = lines.slice(start, end + 1)
  const comments = body.filter(line => /^\s*(\/\/|\/\*|\*)/u.test(line)).length
  const blanks = body.filter(line => line.trim() === '').length
  return { total: end - start + 1, code: body.length - comments - blanks, comments, start: start + 1 }
}

const TARGETS = process.argv.length > 2
  ? process.argv.slice(2)
  : ['#mountRuntime', '#sendPrompt', '#poll', '#syncHost', 'start', '#buildSeedWindow']

console.log('method            start  total  code  comment')
for (const name of TARGETS) {
  const m = measure(name)
  if (m.total <= 0) { console.log(`${name.padEnd(17)} NOT FOUND`); continue }
  console.log(
    `${name.padEnd(17)} ${String(m.start).padStart(5)} ${String(m.total).padStart(6)} `
    + `${String(m.code).padStart(5)} ${String(m.comments).padStart(8)}`,
  )
}
