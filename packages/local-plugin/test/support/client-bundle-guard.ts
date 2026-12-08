import { bundleStaleReason } from './client-bundle-fixture.ts'

/**
 * Raised when the environment cannot answer the case, not when the case fails.
 *
 * A distinct class because the two are read by different readers: a case failure is
 * evidence about the product, and this is evidence about the checkout. The message is
 * the one `bundleStaleReason()` composed, so nothing here re-words the diagnosis.
 */
export class ClientBundleStaleError extends Error {
  override name = 'ClientBundleStaleError'
}

/**
 * Refuse to run the calling file at all when the built bundle cannot be trusted.
 *
 * Called at file scope — `await requireClientBundle()`, outside every `describe` — so a
 * stale artifact costs one setup failure instead of one failure per case. That is the
 * whole point: the diagnosis from `bundleStaleReason()` is correct and actionable, but
 * a `fail 19` summary made it indistinguishable from nineteen broken cases, and three
 * separate readers skipped past the message and went looking for a bug in the tests.
 * A file that never boots reports `tests 1 / fail 1` and prints the reason once.
 *
 * Deliberately does not build. A guard that rebuilt inside the run would test code
 * while that code is being built, hide a build error behind a test error, and make
 * `node --test` depend on esbuild — it would make the failure quiet, not readable.
 */
export async function requireClientBundle(): Promise<void> {
  const reason = await bundleStaleReason()
  if (reason !== undefined) throw new ClientBundleStaleError(reason)
}
