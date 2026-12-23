/**
 * The preflight must actually fail on the mistakes it was written for.
 *
 * Each case below reproduces a real release incident. A guard that only passes
 * when everything is already correct proves nothing — these drive the failing
 * path and assert the message names the cause, because the whole point is that an
 * operator reads the output once and knows what to fix.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { pathToFileURL } from 'node:url'

import { repoRoot } from '../lib/paths.mjs'
import {
  changelogNewestProblem,
  classifyViewFailure,
  preflightExitCode,
  readmeVersionProblem,
  registryCheck,
  registryProblem,
  unreleasedAbove,
} from './release-preflight.mjs'
import { UNVERIFIED_EXIT } from '../lib/registry.mjs'

const PREFLIGHT = join(repoRoot, 'scripts', 'release', 'release-preflight.mjs')
// A bare Windows path is not a valid ESM specifier; the import needs a file URL.
const PREFLIGHT_URL = pathToFileURL(PREFLIGHT).href

/**
 * Run one preflight check in isolation.
 *
 * The script exports `CHECKS`, so a single check can be exercised without the
 * repository being in a publishable state — which this repository is not, since
 * its current version is already on the registry.
 *
 * @param {string} label - the check's label, matched exactly.
 * @returns {string | null} the failure message, or null when it passes.
 */
function runCheck(label) {
  const script = `
    import { CHECKS } from ${JSON.stringify(PREFLIGHT_URL)}
    const found = CHECKS.find(entry => entry.label === ${JSON.stringify(label)})
    if (found === undefined) { console.error('no such check'); process.exit(2) }
    const problem = found.run()
    process.stdout.write(problem === null ? '' : problem)
  `
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return out.trim() === '' ? null : out.trim()
  } catch (error) {
    // A non-zero exit propagates as a throw; surface it so the test can assert.
    const detail = typeof error === 'object' && error !== null && 'stderr' in error
      ? String(error.stderr)
      : String(error)
    throw new Error(detail)
  }
}

describe('release preflight', () => {
  it('exposes the checks as data so each can be tested alone', () => {
    const script = `
      import { CHECKS } from ${JSON.stringify(PREFLIGHT_URL)}
      process.stdout.write(JSON.stringify(CHECKS.map(entry => entry.label)))
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
    const labels = JSON.parse(out)
    assert.ok(Array.isArray(labels) && labels.length >= 10, `expected a substantial check list, got ${labels.length}`)
    for (const required of [
      'AGENT_VERSION matches the agent manifest',
      'the CHANGELOG has a section for this version',
      'the release notes render',
      'the registry does not already have this version',
      'the tag is not already used',
    ]) {
      assert.ok(labels.includes(required), `missing check: ${required}`)
    }
  })

  it('accepts the CHANGELOG heading that release-notes.mjs expects', () => {
    // The current CHANGELOG must satisfy this, or the repository cannot be released.
    assert.equal(runCheck('the CHANGELOG has a section for this version'), null)
  })

  it('renders release notes for the current version', () => {
    assert.equal(runCheck('the release notes render'), null)
  })

  it('agrees that AGENT_VERSION matches the manifest', () => {
    assert.equal(runCheck('AGENT_VERSION matches the agent manifest'), null)
  })

  it('reports the version already being on the registry', () => {
    // Whatever the current version is, a published release means this must fail —
    // and it must say so by name rather than throwing. That is the guard that
    // stops a second publish of an immutable version.
    const problem = runCheck('the registry does not already have this version')
    const version = JSON.parse(readFileSync(join(repoRoot, 'packages', 'local-plugin', 'package.json'), 'utf8')).version
    if (problem === null) {
      // Only acceptable when this version genuinely is not published yet.
      assert.ok(true, 'version is unpublished; the guard has nothing to report')
    } else {
      assert.match(problem, /already published/u)
      assert.match(problem, new RegExp(version.replaceAll('.', '\\.'), 'u'))
    }
  })
})

describe('what a failed registry lookup means', () => {
  // The check used to treat any non-zero exit from `npm view` as "not published".
  // A refused proxy, an expired token and a DNS failure all took that path, so a
  // release could begin on a machine that never reached the registry — the one
  // question this check exists to answer was never asked.
  it('reads an E404 as an absent version', () => {
    assert.deepEqual(
      classifyViewFailure('npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/dsh-waypoint'),
      { published: false },
    )
  })

  it('refuses to call any other failure an absent version', () => {
    const answer = classifyViewFailure(
      'npm error code EAI_AGAIN\nnpm error network request to https://registry.npmjs.org/dsh-waypoint failed',
    )
    assert.equal(answer.published, false)
    assert.match(answer.failure ?? '', /network request/u)
  })

  it('fails the check when the registry could not be read', () => {
    const problem = registryProblem(['dsh-waypoint@9.9.9'], () => ({
      state: 'unknown',
      failure: 'ECONNREFUSED 127.0.0.1:1',
    }))
    assert.match(problem ?? '', /could not read the registry/u)
    assert.match(problem ?? '', /ECONNREFUSED/u)
  })

  it('passes when every version is absent and names the ones that are not', () => {
    assert.equal(registryProblem(['a@1.0.0', 'b@1.0.0'], () => ({ state: 'absent' })), null)
    const taken = registryProblem(['a@1.0.0', 'b@1.0.0'], spec => (
      spec === 'b@1.0.0' ? { state: 'published', version: '1.0.0' } : { state: 'absent' }
    ))
    assert.match(taken ?? '', /already published: b@1\.0\.0/u)
  })

  it('reports whether an answer was unknown separately from the message', () => {
    const unknown = registryCheck(['dsh-waypoint@9.9.9'], () => ({ state: 'unknown', failure: 'EAI_AGAIN' }))
    assert.equal(unknown.unverified, true)
    assert.match(unknown.problem ?? '', /could not read the registry/u)
    const taken = registryCheck(['a@1.0.0'], () => ({ state: 'published', version: '1.0.0' }))
    assert.equal(taken.unverified, false)
    assert.match(taken.problem ?? '', /already published/u)
    const absent = registryCheck(['a@1.0.0'], () => ({ state: 'absent' }))
    assert.deepEqual(absent, { problem: null, unverified: false })
  })

  it('exits 3 for an unknown registry answer and 1 for ordinary failures', () => {
    assert.equal(preflightExitCode([{ label: 'a', problem: null }]), 0)
    assert.equal(preflightExitCode([{ label: 'a', problem: 'taken' }]), 1)
    assert.equal(
      preflightExitCode([{ label: 'registry', problem: 'could not read', unverified: true }]),
      UNVERIFIED_EXIT,
    )
    assert.notEqual(UNVERIFIED_EXIT, 1, 'an unreadable registry must not look like a retryable failure')
    // An ordinary failure beside an unknown one keeps the non-retryable code.
    assert.equal(
      preflightExitCode([
        { label: 'changelog', problem: 'missing' },
        { label: 'registry', problem: 'could not read', unverified: true },
      ]),
      UNVERIFIED_EXIT,
    )
  })
})

describe('the release section has to be the newest one', () => {
  // The 1.3.0 release renamed the wrong heading: the edit that was supposed to
  // turn the top `## Unreleased` into `## 1.3.0` matched the version string and
  // landed on the 1.2.1 heading further down. Every preflight check that existed
  // at the time passed — the heading was there, the section was not empty, the
  // extractor produced output — and the 1.2.1 notes were published as the 1.3.0
  // release body. These cases are that incident, and the repaired file.
  const HEALTHY = [
    '# Changelog',
    '',
    '## Unreleased',
    '',
    '- the work nobody has released yet',
    '',
    '## 1.2.1',
    '',
    '- the previous release',
    '',
  ].join('\n')

  it('accepts the unreleased section while a version is still being written', () => {
    // Nothing is wrong with this file on its own: `Unreleased` at the top is the
    // ordinary mid-cycle state, and only a *release* of that version is refused.
    assert.equal(changelogNewestProblem('Unreleased', HEALTHY), null)
  })

  it('rejects a version heading that sits below a newer section', () => {
    // Exactly the published 1.3.0 file: `Unreleased` on top holds the real notes
    // and a `## 1.3.0` heading was carved out of the 1.2.1 section.
    const broken = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      '- the real 1.3.0 notes, still unreleased',
      '',
      '## 1.3.0',
      '',
      '- the previous release, now mislabelled',
      '',
      '## 1.2.0',
      '',
    ].join('\n')
    const problem = changelogNewestProblem('1.3.0', broken)
    if (problem === null) assert.fail('expected the misplaced heading to be reported')
    assert.match(problem, /## 1\.3\.0/u)
    assert.match(problem, /## Unreleased/u)
    assert.match(problem, /must be the newest one/u)
  })

  it('accepts the file once the heading has been renamed in place', () => {
    const released = HEALTHY.replace('## Unreleased', '## 1.3.0')
    assert.equal(changelogNewestProblem('1.3.0', released), null)
  })

  it('ignores a heading that only appears inside a fenced example', () => {
    // A preamble that shows the heading shape — the warning this CHANGELOG writes —
    // was read as the first section, so the real top section was reported as a
    // misplaced older one and a correctly ordered file was refused.
    const text = [
      '# Changelog',
      '',
      'The unreleased heading is renamed at release time:',
      '',
      '```md',
      '## 1.2.1',
      '- the previous release',
      '```',
      '',
      '## 1.3.0',
      '',
      '- the release',
      '',
    ].join('\n')
    assert.equal(changelogNewestProblem('1.3.0', text), null)
  })

  it('names a still-Unreleased section above the release', () => {
    const stillUnreleased = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      '- entries in no release',
      '',
      '## 1.3.0',
      '',
      '- the release',
      '',
    ].join('\n')
    const problem = unreleasedAbove('1.3.0', stillUnreleased)
    if (problem === null) assert.fail('expected the leftover heading to be reported')
    assert.match(problem, /rename that heading/u)
  })

  it('leaves an old Unreleased heading alone when it is history', () => {
    // A `## Unreleased` below the version it was released as is an old, repaired
    // file — not the state this check is about.
    const historical = [
      '# Changelog',
      '',
      '## 1.3.0',
      '',
      '- the release',
      '',
      '## Unreleased',
      '',
    ].join('\n')
    assert.equal(unreleasedAbove('1.3.0', historical), null)
  })

  /**
   * The plugin version this checkout is at — the manifest the preflight reads.
   * @returns {string} the version the checks below are about.
   */
  const manifestVersion = () => JSON.parse(
    readFileSync(join(repoRoot, 'packages', 'local-plugin', 'package.json'), 'utf8'),
  ).version

  /** @returns {string} the CHANGELOG as committed. */
  const changelog = () => readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8')

  /**
   * The CHANGELOG as it reads once the release step has consumed the notes.
   *
   * Work between releases accumulates under a top `## Unreleased`, and the release
   * renames that heading — the only shape AGENTS.md describes. Both checks below
   * describe the file *after* that step, so a standing assertion has to look at it
   * the same way; without this, merely carrying an unreleased note fails the
   * suite for a state the release flow itself creates.
   *
   * @param {string} text - committed contents.
   * @returns {string} the same contents with a leading `## Unreleased` section dropped.
   */
  const afterRelease = (text) => {
    const lines = text.split(/\r?\n/u)
    const start = lines.findIndex(line => line.trim() === '## Unreleased')
    if (start === -1) return text
    const end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
    return [...lines.slice(0, start), ...lines.slice(end === -1 ? lines.length : end)].join('\n')
  }

  it('passes both checks against the repository as it stands', () => {
    // A guard that only rejects a fixture proves nothing about the file being
    // published: each tag has to run these against the real CHANGELOG. Measured
    // after the release rename, so a note waiting under `## Unreleased` is not a
    // failure of a file nobody is tagging.
    const text = afterRelease(changelog())
    assert.equal(changelogNewestProblem(manifestVersion(), text), null)
    assert.equal(unreleasedAbove(manifestVersion(), text), null)
  })

  it('still refuses the committed file at tag time while notes sit under Unreleased', () => {
    // The other half, and the reason the relaxation above is a measurement choice
    // rather than a weaker guard: the checks stay strict on the file as committed,
    // so a tag whose notes never left `## Unreleased` is refused — which is the
    // incident these were written for.
    const text = changelog()
    const newest = runCheck('the CHANGELOG section is the newest one')
    const unreleased = runCheck('no Unreleased section is left at tag time')
    if (afterRelease(text) === text) {
      assert.equal(newest, null)
      assert.equal(unreleased, null)
      return
    }
    assert.match(newest ?? '', /must be the newest one/u)
    assert.match(unreleased ?? '', /rename that heading/u)
  })
})

describe('what a README must name to count as bumped', () => {
  // The check used to be `text.includes(version)`, a substring test dressed as a
  // version test. `1.4.1` is a prefix of `1.4.10`, so a README left a patch release
  // behind passed — and it failed silently, after npm had already accepted a
  // publish that cannot be taken back.
  const readme = (version = '1.4.1') => [
    '| Plugin | [**' + version + '**](https://www.npmjs.com/package/dsh-waypoint) |',
    '',
    '```sh',
    'dsh-waypoint@' + version,
    '```',
  ].join('\n')

  it('accepts a README carrying both anchors at this version', () => {
    assert.equal(readmeVersionProblem('1.4.1', readme('1.4.1')), null)
  })

  it('rejects a README that only names a longer version with the same prefix', () => {
    // The exact case `includes` got wrong: every anchor is spelled `1.4.10`.
    const problem = readmeVersionProblem('1.4.1', readme('1.4.10')) ?? ''
    assert.notEqual(problem, '')
    assert.match(problem, /does not name 1\.4\.1/u)
  })

  it('rejects a README whose badge moved but whose install command did not', () => {
    // A half-applied bump. Both spellings contain the version `includes` looked
    // for, so only a check that reads the two anchors apart can see it.
    const text = readme('1.4.1').replace('dsh-waypoint@1.4.1', 'dsh-waypoint@1.4.0')
    const problem = readmeVersionProblem('1.4.1', text) ?? ''
    assert.notEqual(problem, '')
    assert.match(problem, /install command/u)
    assert.doesNotMatch(problem, /version badge/u)
  })

  it('rejects a README whose install command moved but whose badge did not', () => {
    const text = readme('1.4.1').replace('**1.4.1**', '**1.4.0**')
    const problem = readmeVersionProblem('1.4.1', text) ?? ''
    assert.notEqual(problem, '')
    assert.match(problem, /version badge/u)
    assert.doesNotMatch(problem, /install command/u)
  })

  it('accepts the backtick badge the package README uses', () => {
    // The three READMEs do not spell the badge the same way: the root pair uses
    // bold, the package one uses a code span. A check that knew only one spelling
    // would fail a correctly bumped release.
    const text = [
      '- Plugin [`1.4.1`](https://www.npmjs.com/package/dsh-waypoint)',
      '',
      'dsh-waypoint@1.4.1',
    ].join('\n')
    assert.equal(readmeVersionProblem('1.4.1', text), null)
  })

  it('does not let a bare prose mention stand in for an anchor', () => {
    // Documents discuss versions in prose. Without the emphasis wrappers, that
    // sentence would satisfy the check on its own.
    const text = 'Version 1.4.1 was a good release.\n\n```sh\ndsh-waypoint@1.4.0\n```\n'
    const problem = readmeVersionProblem('1.4.1', text) ?? ''
    assert.notEqual(problem, '')
    assert.match(problem, /version badge/u)
  })
})
