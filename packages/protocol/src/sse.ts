/**
 * Minimal Server-Sent Events parser.
 *
 * The remote agent uses SSE because it is a first-class browser/Node primitive,
 * survives ordinary proxies, and lets the local plugin consume a session event
 * stream with `fetch` instead of adding a WebSocket dependency. The parser
 * implements the parts of the EventSource wire format this protocol uses:
 * `event:`, `data:`, `id:`, comments, and blank-line dispatch.
 *
 * @module @dsh-waypoint/protocol/sse
 */

/** One dispatched SSE message. */
export interface SseMessage {
  readonly event: string
  readonly data: string
  readonly id: string | undefined
}

/**
 * Parse an SSE byte stream into messages.
 *
 * The generator ends when the body ends. It does not retry; reconnection is a
 * policy owned by the caller.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseMessage> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = ''
  let dataLines: string[] = []
  let id: string | undefined

  const dispatch = (): SseMessage | undefined => {
    if (dataLines.length === 0 && eventName === '' && id === undefined) return undefined
    const message: SseMessage = {
      event: eventName === '' ? 'message' : eventName,
      data: dataLines.join('\n'),
      id,
    }
    eventName = ''
    dataLines = []
    id = undefined
    return message
  }

  /**
   * Consume one line, returning a message when it completes one.
   *
   * Both the read loop and the trailing partial line go through here: the field
   * rules would otherwise exist twice, once in the loop's `switch` and once as three
   * `startsWith` calls for the tail, and an edit to one silently left the other
   * behind.
   */
  const consume = (line: string): SseMessage | undefined => {
    if (line.endsWith('\r')) line = line.slice(0, -1)
    if (line === '') return dispatch()
    // Comment / heartbeat.
    if (line.startsWith(':')) return undefined
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let fieldValue = colon < 0 ? '' : line.slice(colon + 1)
    if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1)
    switch (field) {
      case 'event':
        eventName = fieldValue
        break
      case 'data':
        dataLines.push(fieldValue)
        break
      case 'id':
        id = fieldValue
        break
      default:
        // Unknown fields are ignored per the EventSource spec.
        break
    }
    return undefined
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        buffer += decoder.decode()
      } else {
        buffer += decoder.decode(value, { stream: true })
      }

      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        const message = consume(line)
        if (message !== undefined) yield message
        newline = buffer.indexOf('\n')
      }

      if (done) {
        if (buffer !== '') {
          const tail = buffer
          buffer = ''
          const message = consume(tail)
          if (message !== undefined) yield message
        }
        const message = dispatch()
        if (message !== undefined) yield message
        return
      }
    }
  } finally {
    // Cancel before releasing. A consumer that stops early (`break`, or a
    // `return` on `event: end`) leaves the response body half-read, and
    // releasing the lock alone keeps the HTTP connection and the agent's
    // follower alive — one leaked socket and one leaked generator per abandoned
    // stream. `cancel()` on an already-finished stream is a no-op.
    try {
      await reader.cancel()
    } catch {
      // The peer may already be gone; the lock still has to be released.
    }
    reader.releaseLock()
  }
}
