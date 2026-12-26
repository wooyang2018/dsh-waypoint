/**
 * Host-level command/skill catalog invalidation stream.
 *
 * The command registry and plugin manager emit change events on this Host.
 * The local mirror caches remote catalogs; without forwarding these signals it
 * keeps a stale slash menu until reconnect. Each notification is coalesced to
 * one `changed` frame; data is always fetched separately.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RemoteCatalogEventFrame } from '@dsh-waypoint/protocol'

export async function* followCatalogEvents(
  ctx: Context,
  signal: AbortSignal,
): AsyncGenerator<RemoteCatalogEventFrame> {
  let changed = false
  let wake: (() => void) | undefined
  const listener = (): void => {
    changed = true
    wake?.()
    wake = undefined
  }
  const on = ctx.on as unknown as (name: string, callback: () => void) => () => void
  const offs = [on.call(ctx, 'commands/change', listener), on.call(ctx, 'plugin-manager/changed', listener)]
  const aborted = new Promise<void>(resolve => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
  try {
    yield { type: 'ready' }
    for (;;) {
      if (signal.aborted) return
      if (changed) {
        changed = false
        yield { type: 'changed' }
        continue
      }
      await Promise.race([aborted, new Promise<void>(resolve => { wake = resolve })])
      wake = undefined
    }
  } finally {
    for (const off of offs) off()
  }
}
