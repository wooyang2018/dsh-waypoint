/**
 * The durable staging path, and the profile record that points at it.
 *
 * The failure these cases defend against is silent: `dsh plugin add` records the
 * tarball path in `package.json` and `pnpm-lock.yaml`, and pnpm resolves that
 * record before every later install. A path inside a checkout works until the
 * checkout is removed, and then no plugin can be installed into the profile at
 * all — which is why the record must name a copy that outlives the checkout, and
 * why a record that no longer resolves has to be detectable and removable.
 *
 * Every case works in a fresh temporary directory; nothing here reads or writes
 * the real `~/.dsh`.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import {
  PACKAGE,
  PACKAGE_FILE,
  assertProfileName,
  danglingDependencies,
  danglingSpec,
  devPackageFile,
  dropRecordedSpec,
  insideCheckout,
  profileDirectory,
  recordedSpec,
  resolveDshHome,
  resolveSpec,
  samePath,
  stageDevTarball,
} from './dev-install.mjs'

/** A fresh directory this case may do anything with. */
function scratch() {
  return mkdtempSync(join(tmpdir(), 'dsh-waypoint-dev-install-'))
}

/**
 * Write a file, creating its directory.
 *
 * @param {string} target Absolute file path.
 * @param {string} content Text to write.
 */
function write(target, content) {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

describe('resolveDshHome', () => {
  it('prefers a non-empty DSH_HOME', () => {
    const home = join(scratch(), 'custom-home')
    assert.equal(resolveDshHome({ DSH_HOME: `  ${home}  ` }), resolve(home))
  })

  it('falls back to ~/.dsh when DSH_HOME is unset, empty or whitespace', () => {
    for (const env of [{}, { DSH_HOME: '' }, { DSH_HOME: '   ' }]) {
      assert.equal(resolveDshHome(env), join(homedir(), '.dsh'))
    }
  })
})

describe('profile paths', () => {
  it('puts the profile where the CLI does', () => {
    const dshHome = scratch()
    assert.equal(profileDirectory({ dshHome, profile: 'web' }), join(dshHome, 'profiles', 'web'))
  })

  it('stages one fixed file name per profile', () => {
    const dshHome = scratch()
    assert.equal(
      devPackageFile({ dshHome, profile: 'desktop' }),
      join(dshHome, 'waypoint-dev', 'desktop', PACKAGE_FILE),
    )
    // A fixed name is the point: the recorded spec must stay resolvable across
    // rebuilds, unlike the pruned `-dev-<stamp>` tarball in the checkout.
    assert.equal(PACKAGE_FILE, 'dsh-waypoint.tgz')
  })

  it('refuses a profile name that is not one path segment', () => {
    for (const bad of ['', '.', '..', 'a/b', 'a\\b']) {
      assert.throws(() => assertProfileName(bad), /invalid profile name/u, `accepted ${JSON.stringify(bad)}`)
    }
    for (const good of ['web', 'desktop', 'my.profile-1']) {
      assert.equal(assertProfileName(good), good)
    }
  })

  it('compares paths the way the platform does', () => {
    // Both spellings resolve to the same file on Windows, where a recorded spec
    // may say `C:/…` while `resolve()` answers `C:\…`.
    assert.equal(samePath('/Users/a/x.tgz', '/users/A/x.tgz', 'win32'), true)
    assert.equal(samePath('/tmp/a/x.tgz', '/tmp/a/x.tgz', 'linux'), true)
    assert.equal(samePath('/tmp/a/x.tgz', '/tmp/b/x.tgz', 'linux'), false)
  })
})

describe('stageDevTarball', () => {
  it('copies the build to a durable path, creating its directory', () => {
    const dshHome = join(scratch(), 'home')
    const source = join(scratch(), 'dsh-waypoint-1.0.0-dev-20260101-000000-abcd.tgz')
    write(source, 'first build')

    const staged = stageDevTarball({ source, dshHome, profile: 'web' })

    assert.equal(staged, devPackageFile({ dshHome, profile: 'web' }))
    assert.equal(readFileSync(staged, 'utf8'), 'first build')
    // No partial file is left behind where the next run would read it.
    assert.deepEqual(readdirSync(resolve(staged, '..')), [PACKAGE_FILE])
  })

  it('replaces the previous build in place, leaving nothing else behind', () => {
    const dshHome = scratch()
    const first = join(scratch(), 'a.tgz')
    const second = join(scratch(), 'b.tgz')
    write(first, 'first build')
    write(second, 'second build')

    const staged = stageDevTarball({ source: first, dshHome, profile: 'web' })
    stageDevTarball({ source: second, dshHome, profile: 'web' })

    assert.equal(readFileSync(staged, 'utf8'), 'second build')
    assert.deepEqual(readdirSync(resolve(staged, '..')), [PACKAGE_FILE])
  })

  it('keeps profiles apart, so one profile cannot be re-pointed at another build', () => {
    const dshHome = scratch()
    const source = join(scratch(), 'a.tgz')
    write(source, 'build')

    const web = stageDevTarball({ source, dshHome, profile: 'web' })
    const desktop = stageDevTarball({ source, dshHome, profile: 'desktop' })
    assert.notEqual(web, desktop)
    assert.ok(existsSync(web) && existsSync(desktop))
  })

  it('is a no-op when handed the staged path itself', () => {
    // The re-exec under the application runtime receives the staged path.
    const dshHome = scratch()
    const staged = devPackageFile({ dshHome, profile: 'desktop' })
    write(staged, 'already staged')

    assert.equal(stageDevTarball({ source: staged, dshHome, profile: 'desktop' }), staged)
    assert.equal(readFileSync(staged, 'utf8'), 'already staged')
  })

  it('leaves nothing half-written when the source is missing', () => {
    const dshHome = scratch()
    assert.throws(() => stageDevTarball({ source: join(scratch(), 'gone.tgz'), dshHome, profile: 'web' }))
    assert.deepEqual(readdirSync(join(dshHome, 'waypoint-dev', 'web')), [])
  })
})

describe('the recorded spec', () => {
  /**
   * A profile directory with `dependencies` and a `dsh.profile` block.
   *
   * @param {string} dshHome Absolute DSH home.
   * @param {string} spec Dependency spec to record for this package.
   * @param {Record<string, unknown>} [extra] Additional top-level manifest keys.
   * @returns {string} The profile directory.
   */
  function profileWith(dshHome, spec, extra = {}) {
    const directory = profileDirectory({ dshHome, profile: 'web' })
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      join(directory, 'package.json'),
      `${JSON.stringify({
        name: 'dsh-profile-web',
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PACKAGE] } },
        dependencies: { 'other-plugin': '1.2.3', [PACKAGE]: spec },
        ...extra,
      }, null, 2)}\n`,
    )
    return directory
  }

  it('resolves a file: spec, absolute or relative to the profile', () => {
    const directory = '/profiles/web'
    assert.equal(resolveSpec('file:/abs/x.tgz', directory), resolve('/abs/x.tgz'))
    assert.equal(resolveSpec('file:./dev-package/x.tgz', directory), resolve(directory, './dev-package/x.tgz'))
    assert.equal(resolveSpec('1.2.0', directory), undefined)
    assert.equal(resolveSpec('file:', directory), undefined)
  })

  it('reads the dependency a profile records', () => {
    const dshHome = scratch()
    const target = join(scratch(), 'x.tgz')
    write(target, 'build')
    profileWith(dshHome, `file:${target}`)

    assert.deepEqual(recordedSpec({ dshHome, profile: 'web' }), { spec: `file:${target}`, resolved: target })
  })

  it('has no opinion about a profile that does not exist yet', () => {
    const dshHome = scratch()
    assert.equal(recordedSpec({ dshHome, profile: 'web' }), undefined)
    assert.equal(danglingSpec({ dshHome, profile: 'web' }), undefined)
    assert.equal(dropRecordedSpec({ dshHome, profile: 'web' }), false)
  })

  it('finds the spec whose file is gone, and only that one', () => {
    const dshHome = scratch()
    const missing = join(scratch(), 'removed.tgz')
    profileWith(dshHome, `file:${missing}`)
    assert.deepEqual(danglingSpec({ dshHome, profile: 'web' }), { spec: `file:${missing}`, resolved: missing })

    const present = join(scratch(), 'here.tgz')
    write(present, 'build')
    profileWith(dshHome, `file:${present}`)
    assert.equal(danglingSpec({ dshHome, profile: 'web' }), undefined)
  })

  it('drops only this dependency, leaving the rest of the manifest intact', () => {
    // The lockfile is deliberately untouched: pnpm prunes the importer entry for
    // a dependency the manifest no longer declares.
    const dshHome = scratch()
    const directory = profileWith(dshHome, 'file:/gone/x.tgz')

    assert.equal(dropRecordedSpec({ dshHome, profile: 'web' }), true)
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    assert.equal(PACKAGE in manifest.dependencies, false)
    assert.equal(manifest.dependencies['other-plugin'], '1.2.3')
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', PACKAGE])
    assert.match(readFileSync(join(directory, 'package.json'), 'utf8'), /\n$/u)

    assert.equal(dropRecordedSpec({ dshHome, profile: 'web' }), false)
  })
})

describe('danglingDependencies', () => {
  /**
   * A profile whose dependencies mix local specs with a registry one.
   *
   * @param {string} dshHome Absolute DSH home.
   * @param {Record<string, string>} dependencies Manifest dependency specs.
   */
  function profileWithDependencies(dshHome, dependencies) {
    const directory = profileDirectory({ dshHome, profile: 'web' })
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), `${JSON.stringify({ dependencies }, null, 2)}\n`)
  }

  it('names every local dependency whose target is gone, and only those', () => {
    const dshHome = scratch()
    const present = join(scratch(), 'present.tgz')
    write(present, 'build')
    const missingFile = join(scratch(), 'gone.tgz')
    const missingLink = join(scratch(), 'gone-dir')
    profileWithDependencies(dshHome, {
      'broken-file': `file:${missingFile}`,
      'broken-link': `link:${missingLink}`,
      'working-file': `file:${present}`,
      registry: '1.2.3',
    })

    const missing = danglingDependencies({ dshHome, profile: 'web' })
    assert.deepEqual(missing.map(entry => entry.name).sort(), ['broken-file', 'broken-link'])
    assert.equal(missing.find(entry => entry.name === 'broken-file')?.resolved, missingFile)
    assert.equal(missing.find(entry => entry.name === 'broken-link')?.resolved, missingLink)
  })

  it('reports nothing for a profile that does not exist', () => {
    assert.deepEqual(danglingDependencies({ dshHome: scratch(), profile: 'web' }), [])
  })
})

describe('insideCheckout', () => {
  it('recognises an ordinary checkout', () => {
    const root = scratch()
    mkdirSync(join(root, '.git'))
    assert.equal(insideCheckout(join(root, 'packages', 'local-plugin', 'x.tgz')), true)
  })

  it('recognises a worktree, whose .git is a file', () => {
    const root = scratch()
    write(join(root, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n')
    assert.equal(insideCheckout(join(root, 'packages', 'local-plugin', 'x.tgz')), true)
  })

  it('is false outside any checkout', () => {
    assert.equal(insideCheckout(join(scratch(), 'stage', 'dsh-waypoint.tgz')), false)
    assert.equal(insideCheckout(join(scratch(), 'stage', 'dsh-waypoint.tgz'), { exists: () => false }), false)
  })
})
