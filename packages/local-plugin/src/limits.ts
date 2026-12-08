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
 * Most direct children one directory listing reports.
 *
 * The remote agent caps its own listing at this number and says so with
 * `RemoteFileListing.truncated`. The local adapters used to behave differently for
 * each other: `remote/files.ts` sliced the result to a hard-coded 2,000 — silently,
 * with no flag — while `remote/fs.ts`'s `listDir` passed the agent's already-capped
 * entries through and dropped the flag entirely, because `FsDirEntry[]` has no
 * field to carry it. A directory with 2,001 files therefore looked complete in one
 * panel and short in the other, and neither told the user.
 *
 * Both read this value so the cap cannot drift, and {@link MAX_LISTED_ENTRIES} is
 * also what the agent advertises: a client that lowers it would report
 * `truncated: false` for a listing the agent had already cut.
 */
export const MAX_LISTED_ENTRIES = 2_000
