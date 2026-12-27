/**
 * Limits more than one local adapter has to agree on.
 *
 * A number belongs here once a second caller needs it for the same reason: two
 * copies that agree today are two copies that can disagree after one is raised,
 * and the failure that causes is a file one path accepts and another refuses.
 *
 * @module dsh-waypoint/limits
 */

import { AGENT_PROMPT_BODY_BYTES } from '@dsh-waypoint/protocol'
import { LocalError } from './errors.ts'

/**
 * Largest file forwarded inline to a remote host, in bytes.
 *
 * Derived from the agent's body cap rather than written down, because both
 * numbers move together: a forwarded `file` part crosses as base64, which costs
 * 4/3 of the payload, so the largest payload the cap admits is
 * `AGENT_PROMPT_BODY_BYTES * 3 / 4` — 9 MiB today. Two independent literals had
 * to be reasoned about against each other (one in payload bytes, one in encoded
 * bytes), and nothing forced the pair to stay consistent; raising the agent cap
 * alone left this refusal behind, so a file the prompt path still sent was
 * refused here for no visible reason.
 *
 * Expressing the limit in payload bytes rather than encoded bytes is what lets
 * the failure name the user's file size instead of the wire size. A larger file
 * needs a streaming upload route, which this protocol does not have: a prompt
 * carries content, not a transfer.
 *
 * Both callers — the prompt path (`mirror/service.ts`) and the command path
 * (`remote/catalog.ts`) — forward to the same agent body cap, which is why they
 * must not diverge. Raising this means raising the agent's cap first.
 */
export const MAX_FORWARDED_FILE_BYTES = Math.floor(AGENT_PROMPT_BODY_BYTES * 3 / 4)

/** {@link MAX_FORWARDED_FILE_BYTES} in whole megabytes. */
export const MAX_FORWARDED_FILE_MB = MAX_FORWARDED_FILE_BYTES / (1024 * 1024)

/**
 * Largest base64 payload one forwarded prompt body may carry, in bytes.
 *
 * A single-file cap is not a prompt cap: an image has no per-file ceiling at
 * all, and several individually-admissible files or images add their encoded
 * bytes to the same JSON body the remote agent reads under
 * {@link AGENT_PROMPT_BODY_BYTES}. Without this sum the only refusal happened
 * on the host as a generic `request/too-large` that named no attachment, after
 * the whole prompt had already crossed the tunnel.
 *
 * Both images and files are counted by their encoded `data` string, because
 * that is what rides the prompt body; a single file at
 * {@link MAX_FORWARDED_FILE_BYTES} fills exactly this budget and keeps its
 * existing behaviour. The number is the protocol constant itself, never a
 * second literal.
 */
export const MAX_FORWARDED_PROMPT_BYTES = AGENT_PROMPT_BODY_BYTES

/** {@link MAX_FORWARDED_PROMPT_BYTES} in whole megabytes, for localized copy. */
export const MAX_FORWARDED_PROMPT_MB = MAX_FORWARDED_PROMPT_BYTES / (1024 * 1024)

/** One assembled prompt part as far as the attachment budget reads it. */
export interface ForwardedPromptPartLike {
  readonly type: string
  readonly data?: unknown
  readonly name?: unknown
}

/** What one prompt's assembled attachment parts cost on the wire. */
export interface ForwardedPromptBudget {
  /** Sum of every image and file part's base64 `data`, in bytes. */
  readonly encodedBytes: number
  /** The encoded ceiling that sum must not exceed. */
  readonly limitBytes: number
  /** Whether the sum exceeds {@link limitBytes}. */
  readonly exceeded: boolean
  /** Display names of the counted attachments, in prompt order. */
  readonly names: readonly string[]
}

/**
 * Measure the encoded attachment payload one prompt is about to send.
 *
 * Pure, so both the prompt path and tests can ask the same question without a
 * tunnel. Text parts cost nothing here; every `image` and `file` part with a
 * string `data` is counted at its UTF-8 byte length (base64 is ASCII, so that
 * is its wire size). A part with no display name is still named in the report
 * by its kind and 1-based attachment position, so a refusal never hands the
 * user an empty list.
 *
 * @param parts - assembled wire content parts, before the JSON envelope.
 * @param limitBytes - encoded-body ceiling; defaults to the remote agent cap.
 * @returns the encoded total, whether it exceeds the ceiling, and the names.
 */
export function measureForwardedPrompt(
  parts: readonly ForwardedPromptPartLike[],
  limitBytes: number = MAX_FORWARDED_PROMPT_BYTES,
): ForwardedPromptBudget {
  let encodedBytes = 0
  const names: string[] = []
  for (const part of parts) {
    if (part.type !== 'image' && part.type !== 'file') continue
    const data = typeof part.data === 'string' ? part.data : ''
    encodedBytes += Buffer.byteLength(data, 'utf8')
    const declared = typeof part.name === 'string' ? part.name.trim() : ''
    names.push(declared !== '' ? declared : `${part.type} ${names.length + 1}`)
  }
  return {
    encodedBytes,
    limitBytes,
    exceeded: encodedBytes > limitBytes,
    names,
  }
}

/**
 * Refuse one assembled request whose attachment payload exceeds the body cap.
 *
 * The remote agent admits `session/prompt`, `command/execute`, subagent start
 * and subagent prompt bodies under the same {@link AGENT_PROMPT_BODY_BYTES}
 * ceiling. Each route's single-file rule is not a body budget: images have no
 * per-image cap, and several files that each pass their own limit can still
 * sum past it. This check runs after a route has assembled its exact wire
 * parts and before anything crosses the tunnel, and names every contributing
 * attachment so the refusal is actionable rather than a generic remote
 * `request/too-large`.
 *
 * @param parts - assembled wire content parts for one request.
 * @throws LocalError `request/invalid` with ui `error.mirrorPromptTooLarge`
 *   and params `{ limit, names }` when the encoded total exceeds the cap.
 */
export function assertForwardedPromptBudget(parts: readonly ForwardedPromptPartLike[]): void {
  const budget = measureForwardedPrompt(parts)
  if (!budget.exceeded) return
  const names = budget.names.join(', ')
  throw new LocalError(
    'request/invalid',
    `attachments exceed the ${String(MAX_FORWARDED_PROMPT_MB)} MB forward prompt limit: ${names}`,
    {
      retryable: false,
      ui: {
        key: 'error.mirrorPromptTooLarge',
        params: { limit: MAX_FORWARDED_PROMPT_MB, names },
      },
      details: {
        limit: MAX_FORWARDED_PROMPT_MB,
        limitBytes: budget.limitBytes,
        encodedBytes: budget.encodedBytes,
        names: [...budget.names],
      },
    },
  )
}

/**
 * Most direct children one directory listing reports — re-exported, not redefined.
 *
 * The number lives in `@dsh-waypoint/protocol` because both ends read it: the
 * agent caps its own listing at it and says so with `RemoteFileListing.truncated`,
 * and the adapter slices to it. It used to be a literal here with a comment
 * claiming "the remote agent caps its own listing at this number" — while the agent
 * held its own independent `2_000`, so raising one would have produced a directory
 * that looked complete in one panel and short in the other.
 *
 * Kept as a re-export so the call site and its doc link stay put.
 */
export { MAX_LISTED_ENTRIES } from '@dsh-waypoint/protocol'
