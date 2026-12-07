import { readFile } from 'node:fs/promises'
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
 */
const BUNDLE = join(import.meta.dirname, '..', '..', 'lib', 'client.js')

export async function loadClientBundle(surfaces: Record<string, unknown> = {}): Promise<LoadedModule> {
  const file = BUNDLE
  let code: string
  try {
    code = await readFile(file, 'utf8')
  } catch (error) {
    // Name the fix rather than the path: a missing bundle means the build step did
    // not run, and `ENOENT` alone reads like a broken test.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `the client bundle is missing at ${file}. Run \`pnpm -F dsh-waypoint build\` `
          + '(or the package\'s own `pnpm test`, which builds it first).',
      )
    }
    throw error
  }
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
  vm.runInNewContext(code, sandbox, { filename: file })
  assert.ok(loaded, 'client bundle did not call window.__ModuleLoader__.load')
  return loaded
}
