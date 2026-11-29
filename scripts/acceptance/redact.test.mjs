/**
 * The alarm for {@link redact}.
 *
 * Every case here is a shape that appeared for real while commissioning the
 * harness, or that an agent would plausibly print next: a systemd unit line, a
 * `web.log` startup URL, an `agent.json`, a curl header. A regression in any of
 * them is a credential leak into a session transcript or a committed artifact,
 * which is why this file exists even though the module is four lines of regex.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redact, redactDeep } from './redact.mjs'

test('redacts a model key printed from a systemd unit', () => {
  // A synthetic key of the real shape. Never paste a live one here: this file is
  // committed, and a fixture that quotes the incident is how the incident leaks.
  // Assembled at runtime because the literal form of this placeholder is itself
  // what a repository's push protection blocks — the rule matches the shape, and
  // cannot tell a fixture from a credential. The redactor still sees the real
  // shape, which is the point of the case.
  const fakeKey = `sk-${'0123456789abcdef'.repeat(2)}`
  const line = `Environment="DEEPSEEK_API_KEY=${fakeKey}"`
  const out = redact(line)
  assert.doesNotMatch(out, new RegExp(fakeKey, 'u'))
  assert.match(out, /DEEPSEEK_API_KEY=<redacted>/u)
})

test('redacts the Web UI session token in a startup URL', () => {
  const line = 'dsh web: http://127.0.0.1:45975/?token=test-token-0123456789abcdefghij'
  const out = redact(line)
  assert.doesNotMatch(out, /test-token-0123456789abcdefghij/u)
  assert.match(out, /token=<redacted>/u)
  // The port and path must survive: they are the diagnostic content.
  assert.match(out, /127\.0\.0\.1:45975/u)
})

test('redacts an agent.json token field but keeps its other fields', () => {
  const json = '{"token":"abc123def456","port":38775,"agentVersion":"1.1.4"}'
  const out = redact(json)
  assert.doesNotMatch(out, /abc123def456/u)
  assert.match(out, /"port":38775/u)
  assert.match(out, /1\.1\.4/u)
})

test('redacts an Authorization header value', () => {
  const out = redact('authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')
  assert.doesNotMatch(out, /eyJhbGciOiJIUzI1NiJ9/u)
  assert.match(out, /Bearer <redacted>/u)
})

test('walks nested values so a wrapper cannot hide a secret', () => {
  const value = {
    host: 'acceptance-host',
    state: { token: 'zzz-111-yyy', port: 1 },
    lines: ['ok', 'X_API_KEY=abcdef123456'],
  }
  const safe = redactDeep(value)
  const text = JSON.stringify(safe)
  assert.doesNotMatch(text, /zzz-111-yyy/u)
  assert.doesNotMatch(text, /abcdef123456/u)
  assert.match(text, /acceptance-host/u)
})

test('leaves ordinary host facts untouched', () => {
  const facts = 'os=TencentOS Server 4.2\nnode=v26.13.1\ndsh=0.2.2-rc.5\n'
  assert.equal(redact(facts), facts)
})
