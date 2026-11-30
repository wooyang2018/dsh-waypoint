/**
 * The market's screenshot contract, checked without a host.
 *
 * `screenshots.json` is read by the plugin-directory probe: it takes the array
 * order as the carousel order, resolves every path against this repository at
 * HEAD, and refuses a list longer than eight. A missing file, a broken
 * light/dark pair, or a README that points at an image the list does not name
 * all fail silently in the market — the card simply shows fewer pictures — so
 * they are checked here instead.
 *
 * @module scripts/release/screenshots.test
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const pluginRoot = join(repoRoot, 'packages', 'local-plugin')
const manifestPath = join(pluginRoot, 'screenshots.json')

/** The directory consumer's cap; a longer list is rejected outright. */
const MAX_SHOTS = 8

/** Every capture is 1440×900 so the carousel frames line up. */
const WIDTH = 1440
const HEIGHT = 900

/** @returns {string[]} */
function screenshotNames() {
  const parsed = /** @type {unknown} */ (JSON.parse(readFileSync(manifestPath, 'utf8')))
  assert.ok(Array.isArray(parsed), 'screenshots.json must be an array of paths')
  return /** @type {unknown[]} */ (parsed).map(entry => {
    assert.equal(typeof entry, 'string', 'every screenshots.json entry must be a string')
    return /** @type {string} */ (entry)
  })
}

/** PNG IHDR width and height, read without an image library. */
/** @param {string} path */
function pngSize(path) {
  const bytes = readFileSync(path)
  assert.deepEqual(
    [...bytes.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    `${path} is not a PNG`,
  )
  assert.equal(bytes.toString('ascii', 12, 16), 'IHDR', `${path} is not a PNG with an IHDR chunk`)
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

/**
 * @typedef {object} ReadmeReference
 * @property {string} readme
 * @property {string} path
 */

/** README image references, as `screenshots/<name>.png`. */
/** @returns {ReadmeReference[]} */
function readmeReferences() {
  /** @type {ReadmeReference[]} */
  const references = []
  for (const readme of ['README.md', 'README.zh.md', join('packages', 'local-plugin', 'README.md')]) {
    const text = readFileSync(join(repoRoot, readme), 'utf8')
    for (const match of text.matchAll(/packages\/local-plugin\/(screenshots\/[a-z0-9-]+\.png)/gu)) {
      references.push({ readme, path: /** @type {string} */ (match[1]) })
    }
  }
  return references
}

test('the market carousel leads with the mirrored Session and its terminal', () => {
  const names = screenshotNames()
  assert.equal(names[0], 'screenshots/session-terminal.png')
})

test('screenshots.json fits the directory cap and lists unique paths', () => {
  const names = screenshotNames()
  assert.ok(names.length > 0, 'the carousel must list at least one image')
  assert.ok(names.length <= MAX_SHOTS, `the directory rejects more than ${String(MAX_SHOTS)} images`)
  assert.equal(new Set(names).size, names.length, 'two entries name the same image')
  for (const name of names) {
    assert.match(name, /^screenshots\/[a-z0-9-]+\.png$/u, `${name} is not a screenshots/<name>.png path`)
  }
})

test('every listed image exists, is a PNG, and is 1440×900', () => {
  for (const name of screenshotNames()) {
    const path = join(pluginRoot, name)
    assert.ok(existsSync(path), `${path} is listed in screenshots.json but missing`)
    assert.deepEqual(pngSize(path), { width: WIDTH, height: HEIGHT }, `${path} has the wrong dimensions`)
  }
})

test('every light capture has its dark pair, and the reverse', () => {
  const names = new Set(screenshotNames())
  for (const name of names) {
    const dark = name.endsWith('-dark.png')
    const counterpart = dark
      ? name.replace(/-dark\.png$/u, '.png')
      : name.replace(/\.png$/u, '-dark.png')
    assert.ok(names.has(counterpart), `${name} is listed without ${counterpart}`)
  }
})

test('every image a README embeds is listed in screenshots.json', () => {
  const names = new Set(screenshotNames())
  for (const { readme, path } of readmeReferences()) {
    assert.ok(names.has(path), `${readme} embeds ${path}, which screenshots.json does not list`)
  }
})
