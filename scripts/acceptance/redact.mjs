/**
 * Keep host secrets out of acceptance artifacts.
 *
 * Why this is not optional: while this harness was being commissioned, two
 * ordinary evidence-gathering commands leaked real credentials into a terminal
 * transcript — a `head` of the remote systemd unit printed
 * `Environment="DEEPSEEK_API_KEY=sk-…"`, and a `tail` of `web.log` printed the
 * Web UI's `?token=…` startup URL. Both are the natural way to ask "is the
 * agent running", which is exactly why a rule is needed rather than care.
 *
 * The rule has two halves:
 *
 * 1. evidence is collected as **named fields** (this module's callers read
 *    specific keys, never a whole file), and
 * 2. everything that is persisted or printed passes through {@link redact}.
 *
 * The second half is the safety net, not the design: a whitelist of keys fails
 * closed, whereas a redaction regex fails open the first time a secret wears a
 * new shape.
 */

/**
 * Pattern → replacement, applied in order.
 *
 * Each pattern keeps enough of the surrounding text to stay diagnostic: a
 * reader must still be able to tell *which* secret was present.
 *
 * @type {readonly (readonly [RegExp, string])[]}
 */
const RULES = [
  // Model providers' key shapes: DeepSeek `sk-…`, and the same prefix used by
  // OpenAI-compatible endpoints a profile may also configure.
  [/\bsk-[A-Za-z0-9_-]{6,}/gu, 'sk-<redacted>'],
  // An Authorization header value, printed by a curl `-v` or an error body.
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gu, '$1<redacted>'],
  // Query-string and shell-assignment tokens: `?token=…`, `&access_token=…`.
  [/([?&\s"'](?:token|access_token|api_?key)=)[^&\s"']+/giu, '$1<redacted>'],
  // JSON fields: an `agent.json`, a host registry entry, a captured response.
  [/("(?:token|apiKey|api_key|secret|password)"\s*:\s*")[^"]*(")/giu, '$1<redacted>$2'],
  // Env assignments, as printed by `env`, `/proc/<pid>/environ`, or a unit file.
  // Not anchored: the shape that leaked for real was
  // `Environment="DEEPSEEK_API_KEY=…"` inside a systemd unit, where the line
  // does not start with the variable name.
  [/(\b[A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)=)[^\s"']+/gu, '$1<redacted>'],
]

/**
 * A key name whose value is always a credential.
 *
 * `redactDeep` needs this separately: by the time an object has been destructured
 * into single strings, `{ token: 'zzz' }` looks like any other word. The shape
 * only survives in the key.
 */
const SECRET_KEY = /(token|secret|password|api_?key|apikey|passwd)/iu

/**
 * Redact every recognizable secret in one string.
 *
 * @param {string} text Text that may carry credentials.
 * @returns {string} The same text with values replaced.
 */
export function redact(text) {
  let result = text
  for (const [pattern, replacement] of RULES) result = result.replace(pattern, replacement)
  return result
}

/**
 * Redact secrets in a value that is about to be persisted as JSON.
 *
 * Objects are rebuilt rather than mutated so a caller can keep the live value
 * (a probe result, say) while writing a redacted copy.
 *
 * @param {unknown} value Any JSON-shaped value.
 * @returns {unknown} A redacted copy.
 */
export function redactDeep(value) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(entry => redactDeep(entry))
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const copy = {}
    for (const [key, entry] of Object.entries(value)) {
      // A boolean such as `hasToken` is a fact about a secret, not a secret:
      // replacing it would destroy the diagnostic without protecting anything.
      copy[key] = SECRET_KEY.test(key) && typeof entry !== 'boolean' ? '<redacted>' : redactDeep(entry)
    }
    return copy
  }
  return value
}
