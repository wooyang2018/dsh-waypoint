/**
 * The host a client case runs in: a browser profile, or the desktop shell.
 *
 * The client is one bundle loaded by both, and the two hosts do **not** offer
 * the same capabilities — see `docs/contributing/adapting-to-dsh-releases.md` §7. The expensive
 * difference is that the desktop shell refuses every `window.open` from its main
 * window (routing http(s) to `shell.openExternal` instead), so a claim answers
 * `null`. A double whose `window.open` simply succeeds models the one case that
 * never fails there, which is how two silent desktop no-ops shipped while the
 * suite stayed green.
 *
 * Two shapes of suite use this, and they need the same host expressed two ways:
 *
 * - a suite that loads the built bundle gets the host as **sandbox surfaces**,
 *   because `client-bundle-fixture.ts` evaluates `lib/client.js` in a VM whose
 *   globals are exactly what the case passes in;
 * - a suite that imports source directly (or drives a module that reads
 *   `globalThis`) installs the host as **globals**.
 *
 * Both derive from {@link createHostDouble}, so "what the desktop does" is
 * written once. Expressing it twice is the same drift this module exists to
 * prevent, one level up.
 *
 * Nothing here decides what the product should do; each double only mirrors what
 * the corresponding host already does.
 *
 * @module test/support/host-double
 */

/** One claimed window, shaped like the slice the client touches. */
export interface FakeTabWindow {
  opener: unknown
  /** Set by `location.replace`, which is how a claimed tab is steered. */
  readonly location: { replace(url: string): void }
  close(): void
}

/** Which host a case is simulating. */
export type HostKind = 'browser' | 'desktop'

/**
 * Everything a case needs to install, assert on, and tear down one host.
 *
 * `calls` is the ordered log the client produced — `open:`, `replace:`,
 * `navigate:`, `close:` — so a case asserts on the sequence a user would
 * experience rather than on invisible side effects.
 */
export interface HostDouble {
  readonly kind: HostKind
  /** What the client asked of `window`, in order. */
  readonly calls: string[]
  /** Every window `window.open` handed back, in order. */
  windows: FakeTabWindow[]
  readonly openCalls: () => string[]
  readonly replaceCalls: () => string[]
  readonly navigateCalls: () => string[]
  readonly closeCalls: () => number
}

/**
 * Build one host, without touching any global.
 *
 * Keeping construction separate from installation is what lets the bundle
 * sandbox and the global installer share this definition; it also means a case
 * that only needs the surfaces cannot accidentally leak a global into the next
 * case.
 *
 * @param kind - `browser` for a Web profile, `desktop` for the application shell.
 */
export function createHostDouble(kind: HostKind): HostDouble {
  const calls: string[] = []
  const windows: FakeTabWindow[] = []
  const double: HostDouble = {
    kind,
    calls,
    windows,
    openCalls: () => calls.filter(call => call.startsWith('open:')),
    replaceCalls: () => calls.filter(call => call.startsWith('replace:')),
    navigateCalls: () => calls.filter(call => call.startsWith('navigate:')),
    closeCalls: () => calls.filter(call => call === 'close').length,
  }
  return double
}

/**
 * The globals one host contributes, for a bundle loaded through a VM sandbox.
 *
 * @param double - the host, whose log the callbacks feed.
 * @returns the surfaces to spread into `loadClientBundle`.
 */
export function hostSurfaces(double: HostDouble): Record<string, unknown> {
  const surfaces: Record<string, unknown> = {
    window: {
      open: (): FakeTabWindow | null => openFor(double),
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      innerWidth: 1_280,
      innerHeight: 800,
    },
    location: {
      // The shell serves the application from a privileged scheme; a Web profile
      // is an ordinary loopback origin. `isSameOrigin` compares all three parts,
      // so a double reporting the wrong scheme would exercise a branch the real
      // host never reaches.
      origin: double.kind === 'desktop' ? 'dsh-app://app' : 'http://127.0.0.1:9127',
      assign: (url: string): void => { double.calls.push(`navigate:${url}`) },
    },
  }
  if (double.kind === 'desktop') {
    // The product bridge is the shell's alone — a Web profile has no preload at
    // all. `browser.acquire` is the member `desktopShellPresent` tests for,
    // because the preload exposes a barer `{ protocolVersion }` to non-main
    // frames, so testing the global itself would answer yes where the real
    // answer is no.
    surfaces.dshDesktop = {
      protocolVersion: 1,
      browser: {
        acquire: () => Promise.resolve({ lease: 'lease-1' }),
        release: () => Promise.resolve(),
        onOpenRequested: () => () => {},
      },
    }
  }
  return surfaces
}

/**
 * The same host as `globalThis` globals, for a suite that imports source.
 *
 * @param double - the host to install.
 * @returns a function restoring whatever was there before.
 */
export function installHostGlobals(double: HostDouble): () => void {
  const owned = ['window', 'location', 'dshDesktop'] as const
  const saved = new Map<string, unknown>()
  for (const name of owned) saved.set(name, (globalThis as Record<string, unknown>)[name])

  const surfaces = hostSurfaces(double)
  for (const name of owned) {
    const value = surfaces[name]
    if (value === undefined) delete (globalThis as Record<string, unknown>)[name]
    else Object.defineProperty(globalThis, name, { value, configurable: true })
  }

  return () => {
    for (const name of owned) {
      const value = saved.get(name)
      if (value === undefined) delete (globalThis as Record<string, unknown>)[name]
      else Object.defineProperty(globalThis, name, { value, configurable: true })
    }
  }
}

/** One `window.open` call against a double, recording the log in one place. */
function openFor(double: HostDouble): FakeTabWindow | null {
  double.calls.push('open:')
  // The desktop shell refuses the claim, exactly as its `setWindowOpenHandler`
  // does for every URL; a browser hands back a steerable window.
  if (double.kind === 'desktop') return null
  const tab: FakeTabWindow = {
    // The opener starts unsevered, so a case can prove it was cleared before the
    // address was known rather than being null from the start.
    opener: { notSeveredYet: true },
    location: {
      replace: (target: string): void => {
        tab.opener = null
        double.calls.push(`replace:${target}`)
      },
    },
    close: (): void => { double.calls.push('close') },
  }
  double.windows.push(tab)
  return tab
}

/**
 * Install a clipboard double, and report what it was asked to write.
 *
 * Both hosts expose `navigator.clipboard`; they differ in how a refusal arrives.
 * A browser rejects the promise when the permission is denied. The shell's main
 * process grants every permission except `media`, so a refusal there is rare
 * rather than impossible — which is why the client must still handle one.
 *
 * @param options.refuse - make `writeText` reject, as a denied permission does.
 * @returns the written values, and a function restoring the previous global.
 */
export function installClipboardDouble(options: { readonly refuse?: boolean } = {}): {
  readonly written: string[]
  readonly restore: () => void
} {
  const saved = (globalThis as Record<string, unknown>).navigator
  const written: string[] = []
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        writeText: (text: string): Promise<void> => {
          if (options.refuse === true) return Promise.reject(new Error('clipboard denied'))
          written.push(text)
          return Promise.resolve()
        },
      },
    },
    configurable: true,
  })
  return {
    written,
    restore: () => {
      if (saved === undefined) delete (globalThis as Record<string, unknown>).navigator
      else Object.defineProperty(globalThis, 'navigator', { value: saved, configurable: true })
    },
  }
}
