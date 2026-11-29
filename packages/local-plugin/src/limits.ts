/**
 * Limits more than one local adapter has to agree on.
 *
 * A number belongs here once a second caller needs it for the same reason: two
 * copies that agree today are two copies that can disagree after one is raised,
 * and the failure that causes is a file one path accepts and another refuses.
 *
 * @module dsh-waypoint/limits
 */

/**
 * Largest file forwarded inline to a remote host, in whole megabytes.
 *
 * The remote agent caps a forwarded body at 12 MiB and base64 costs 4/3 of the
 * payload, so 9 MiB is the largest whole megabyte that still fits. Expressing the
 * limit in payload bytes rather than encoded bytes is what lets the failure name
 * the user's file size instead of the wire size. A larger file needs a streaming
 * upload route, which this protocol does not have: a prompt carries content, not
 * a transfer.
 *
 * Both callers — the prompt path (`mirror/service.ts`) and the command path
 * (`remote/catalog.ts`) — forward to the same agent body cap, which is why they
 * must not diverge. Raising this means raising that cap first.
 */
export const MAX_FORWARDED_FILE_MB = 9

/** {@link MAX_FORWARDED_FILE_MB} in bytes. */
export const MAX_FORWARDED_FILE_BYTES = MAX_FORWARDED_FILE_MB * 1024 * 1024
