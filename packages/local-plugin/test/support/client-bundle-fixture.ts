import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import vm from 'node:vm'
import assert from 'node:assert/strict'

export interface LoadedModule {
  readonly id: string
  readonly factory: (require: (specifier: string) => unknown) => Record<string, unknown>
}

/**
 * Where the built client bundle is, whichever directory the runner was started in.
 *
 * `process.cwd()` is not this: `node --test packages/local-plugin/test/...` from the
 * repository root looks for `<root>/lib/client.js`, which does not and should not
 * exist, and every suite that loads the bundle fails with a bare `ENOENT` naming a
 * path nobody recognises. Anchoring on this file instead makes the lookup independent
 * of the caller's directory — the case that actually failed.
 *
 * The file is gitignored on purpose: 62 cases load the built artifact rather than the
 * source, which is the only way to prove the bundle really registers its slots. The
 * `pretest` step of the package's own `pnpm test` rebuilds it; `bundleStaleReason`
 * below exists so a run that skipped that step can say "build it" instead of naming a
 * path in a directory that is not in the repository.
 */
const BUNDLE = join(import.meta.dirname, '..', '..', 'lib', 'client.js')

/**
 * Why this run cannot assert on the built bundle, or `undefined` when it can.
 *
 * Pure inspection: nothing here writes, builds, or loads. Two conditions make the
 * artifact untrustworthy — it is absent, or it is older than a client source it was
 * built from — and both are the same class of fact (the environment is not ready),
 * which is why both come back as a message rather than as a distinct error type. The
 * message names the exact file and the command that fixes it, because the reader is an
 * agent that has no other way to tell a stale artifact from a broken case.
 *
 * Kept separate from `loadClientBundle` so a suite can ask the question once, at file
 * scope, before any case runs: see `client-bundle-guard.ts`.
 */
export async function bundleStaleReason(): Promise<string | undefined> {
  let builtAt: number
  try {
    builtAt = (await stat(BUNDLE)).mtimeMs
  } catch (error) {
    // Name the fix rather than the path: a missing bundle means the build step did
    // not run, and `ENOENT` alone reads like a broken test.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return `the client bundle is missing at ${BUNDLE}. Run \`pnpm -F dsh-waypoint build\` `
        + '(or the package\'s own `pnpm test`, which builds it first). '
        + 'The file is gitignored: this suite deliberately loads the built artifact, '
        + 'not the source, so that "the bundle registers its slot" is a proven claim '
        + 'rather than an assumption.'
    }
    throw error
  }
  // The artifact has to be newer than every client source it was built from, or the
  // cases in the calling suite are asserting on a build nobody is running. `pretest`
  // does this comparison for the normal path; repeating it here is what makes an
  // ad-hoc `node --test test/node/client-bundle.test.ts` fail with the same
  // actionable message instead of passing against a stale bundle.
  const stale = await newestSource(join(import.meta.dirname, '..', '..', 'src', 'client'))
  if (stale !== undefined && stale.mtimeMs > builtAt) {
    return `the client bundle at ${BUNDLE} is older than ${stale.file}. `
      + 'Run `node ../../scripts/build/build-client.mjs` (or `pnpm -F dsh-waypoint build`) '
      + 'before the suite; otherwise these cases assert on a build that predates the source.'
  }
  return undefined
}

export async function loadClientBundle(surfaces: Record<string, unknown> = {}): Promise<LoadedModule> {
  // Ask the same question the file-scope guard asks, so a direct caller gets the same
  // diagnosis instead of a suite-wide green against an artifact nobody built.
  const reason = await bundleStaleReason()
  if (reason !== undefined) throw new Error(reason)
  const code = await readFile(BUNDLE, 'utf8')
  let loaded: LoadedModule | undefined
  const sandbox = {
    ...surfaces,
    window: {
      ...(surfaces.window as object | undefined),
      __ModuleLoader__: {
        load: (entry: LoadedModule) => { loaded = entry },
      },
    },
    console,
  }
  vm.runInNewContext(code, sandbox, { filename: BUNDLE })
  assert.ok(loaded, 'client bundle did not call window.__ModuleLoader__.load')
  return loaded
}

/** The most recently modified `*.ts`/`*.tsx` file under one directory. */
async function newestSource(dir: string): Promise<{ readonly file: string; readonly mtimeMs: number } | undefined> {
  let newest: { file: string; mtimeMs: number } | undefined
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = await newestSource(full)
      if (nested !== undefined && (newest === undefined || nested.mtimeMs > newest.mtimeMs)) newest = nested
      continue
    }
    if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue
    const info = await stat(full)
    if (newest === undefined || info.mtimeMs > newest.mtimeMs) newest = { file: full, mtimeMs: info.mtimeMs }
  }
  return newest
}
