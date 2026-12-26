import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  CONFIG_FIELDS,
  Config,
  joinRemotePath,
  resolveConfig,
  resolveDshHome,
} from '../../src/config.ts'
import { LocalError } from '../../src/errors.ts'
import { hostIdFor, isHostId } from '../../src/hosts/id.ts'
import { HostStore, isHostRecord } from '../../src/hosts/store.ts'
import type { HostRecord } from '../../src/hosts/types.ts'
import { discoveryCommand, shellQuote } from '../../src/ssh/probe.ts'
import { parseSshTarget, validateHostLabel } from '../../src/ssh/target.ts'
import { tunnelArgs } from '../../src/ssh/tunnel.ts'
import { allocateLoopbackPort } from '../../src/ssh/loopback.ts'

const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-'))
  tempDirs.push(dir)
  return dir
}

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

describe('SSH target', () => {
  it('parses the accepted forms', () => {
    assert.deepEqual(parseSshTarget('example-host'), {
      raw: 'example-host',
      user: null,
      host: 'example-host',
      port: null,
      destination: 'example-host',
      canonical: 'example-host',
    })
    const withPort = parseSshTarget('alice@10.0.0.5:2222')
    assert.equal(withPort.destination, 'alice@10.0.0.5')
    assert.equal(withPort.port, 2222)
    assert.equal(withPort.canonical, 'alice@10.0.0.5:2222')
    const url = parseSshTarget('ssh://alice@example-host.example:22')
    assert.equal(url.destination, 'alice@example-host.example')
    assert.equal(url.canonical, 'alice@example-host.example:22')
  })

  it('rejects option injection, whitespace, and malformed ports', () => {
    assert.throws(() => parseSshTarget('-oProxyCommand=evil'), LocalError)
    assert.throws(() => parseSshTarget('user@host name'), LocalError)
    assert.throws(() => parseSshTarget('user@host:0'), LocalError)
    assert.throws(() => parseSshTarget('user@host:70000'), LocalError)
    assert.throws(() => parseSshTarget('ssh://user@host:abc'), LocalError)
    assert.throws(() => parseSshTarget('@host'), LocalError)
  })

  it('validates labels and derives stable ids', () => {
    assert.equal(validateHostLabel('  Example GPU  '), 'Example GPU')
    assert.throws(() => validateHostLabel(''), LocalError)
    const first = hostIdFor('alice@example-host:22', 'Example host')
    assert.equal(first, hostIdFor('alice@example-host:22', 'Example host'))
    assert.ok(isHostId(first))
    assert.notEqual(first, hostIdFor('alice@example-host:23', 'Example host'))
  })
})

describe('discovery command', () => {
  it('quotes literal paths and expands HOME for tilde paths', () => {
    assert.equal(shellQuote(`a'b`), `'a'\\''b'`)
    assert.equal(discoveryCommand('~/.dsh/waypoint-agent/agent.json'), 'cat -- "$HOME/.dsh/waypoint-agent/agent.json" 2>/dev/null || true')
    assert.equal(discoveryCommand('/srv/agent.json'), `cat -- '/srv/agent.json' 2>/dev/null || true`)
  })
})

describe('tunnel argv', () => {
  it('binds loopback only and forwards to the remote loopback port', () => {
    const args = tunnelArgs({
      sshBinary: 'ssh',
      target: parseSshTarget('alice@example-host:2222'),
      remotePort: 41234,
      connectTimeoutMs: 15_000,
      strictHostKeyChecking: 'accept-new',
    }, '127.1.0.1', 51000)
    assert.ok(args.includes('-N'))
    assert.ok(args.includes('ExitOnForwardFailure=yes'))
    assert.ok(args.includes('127.1.0.1:51000:127.0.0.1:41234'))
    assert.equal(args[args.length - 1], 'alice@example-host')
    assert.ok(args.includes('2222'))
  })

  it('allocates a usable loopback port', async () => {
    const port = await allocateLoopbackPort('127.0.0.1')
    assert.ok(port > 0 && port < 65_536)
  })
})

describe('config', () => {
  interface FieldView {
    readonly kind: string
    readonly defaultValue: unknown
    readonly min?: number
    readonly max?: number
    readonly values?: readonly string[]
  }

  const fields = CONFIG_FIELDS as unknown as Record<string, FieldView>
  const env = { DSH_HOME: '/srv/dsh' }

  it('resolves state and SSH defaults', () => {
    const config = resolveConfig({}, env)
    // DSH_HOME names a path on this machine, so resolution follows the host
    // platform: Windows anchors it to a drive, POSIX keeps it absolute.
    assert.equal(config.stateDir, join(resolveDshHome(env), 'waypoint'))
    assert.equal(config.sshBinary, 'ssh')
    assert.equal(config.sshConfigPath, null)
    assert.equal(config.remoteStateFile, '~/.dsh/waypoint-agent/agent.json')
    assert.equal(config.reconnect, true)
    // The budget is a duration, because that is the fact an operator knows. It
    // used to be an attempt count whose default (three tries, ~7 s of backoff)
    // was shorter than one cold `dsh web` start, so a host coming back from a
    // reboot gave up before the process it was waiting for had bound a port.
    assert.equal(config.reconnectWindowMs, 120_000)
    // `provisionRetryLimit` was removed rather than defaulted off: a count cannot
    // express "long enough for a reboot", and keeping a dead key invited profiles
    // to keep setting it. `resolveConfig` no longer carries the field.
    assert.equal('provisionRetryLimit' in config, false)
    assert.throws(() => resolveConfig({ strictHostKeyChecking: 'bogus' } as never), /strictHostKeyChecking/)
    assert.throws(
      () => resolveConfig({ strictHostKeyChecking: 'ask' } as never),
      /strictHostKeyChecking/,
      'the background connection cannot answer an interactive prompt',
    )
  })

  it('reads the mirrorRemote key and rejects the removed mirrorSessions spelling', () => {
    assert.equal(resolveConfig({}).mirrorRemote, true, 'the default is on')
    assert.equal(resolveConfig({ mirrorRemote: false }).mirrorRemote, false)
    assert.throws(
      () => resolveConfig({ mirrorSessions: false } as never),
      /mirrorSessions was removed; use mirrorRemote instead/u,
    )
    assert.throws(
      () => resolveConfig({ mirrorRemote: true, mirrorSessions: false } as never),
      /mirrorSessions was removed; use mirrorRemote instead/u,
    )
  })

  it('removed model credential seeds: keys are absent and legacy keys are rejected', () => {
    const config = resolveConfig({}) as unknown as Record<string, unknown>
    assert.equal('credentialProxy' in config, false)
    assert.equal('copyModelKey' in config, false)
    assert.equal('remoteModelBaseUrl' in config, false)
    assert.throws(
      () => resolveConfig({ credentialProxy: true } as never),
      /credentialProxy was removed/u,
    )
    assert.throws(
      () => resolveConfig({ copyModelKey: false } as never),
      /copyModelKey was removed/u,
    )
    assert.throws(
      () => resolveConfig({ remoteModelBaseUrl: 'https://api.example.test' } as never),
      /remoteModelBaseUrl was removed/u,
    )
    assert.throws(
      () => resolveConfig({ credentialProxy: undefined } as never),
      /credentialProxy was removed/u,
    )
  })

  it('removed remoteDshVersion: the key is absent and a legacy key is rejected', () => {
    assert.equal('remoteDshVersion' in resolveConfig({}), false)
    assert.throws(
      () => resolveConfig({ remoteDshVersion: '0.3.0-rc.1' } as never),
      /remoteDshVersion was removed/u,
    )
    assert.throws(
      () => resolveConfig({ remoteDshVersion: '' } as never),
      /remoteDshVersion was removed/u,
    )
  })

  it('ships a bundle patch whose keys are all live schema keys', async () => {
    // The bundle patch is what a stock install actually loads. A dead key in it
    // is silently accepted by the non-strict loader schema and silently dropped
    // by resolveConfig, so only reading the file can catch the contradiction.
    const { Config } = await import('../../src/config.ts')
    const text = await readFile(resolve(import.meta.dirname, '..', '..', 'cordis.patch.yml'), 'utf8')
    const schemaKeys = new Set(Object.keys((Config as unknown as { dict?: Record<string, unknown> }).dict ?? Config(undefined as never) as object))
    // Read the config block under the `dsh-waypoint` row only: the file also has
    // comments and top-level plugin metadata.
    const block = text.slice(text.indexOf('config:'))
    const keys = [...block.matchAll(/^ {8}([a-zA-Z][a-zA-Z0-9_]*):/gmu)].map(match => match[1]!)
    assert.ok(keys.length >= 15, `the bundle patch should list the live config keys, parsed: ${keys.join(', ')}`)
    assert.equal(keys.includes('provisionRetryLimit'), false, 'a dead key that outlived its setting must not come back')
    for (const key of keys) {
      assert.ok(schemaKeys.has(key), `cordis.patch.yml sets ${key}, which resolveConfig's schema no longer accepts`)
    }
  })

  it('leaves the remote global prefix to npm unless one is configured', () => {
    assert.equal(resolveConfig({}).remoteGlobalPrefix, '')
    assert.equal(resolveConfig({ remoteGlobalPrefix: ' /opt/npm ' }).remoteGlobalPrefix, '/opt/npm')
    assert.equal(resolveConfig({ remoteGlobalPrefix: '~/npm' }).remoteGlobalPrefix, '~/npm')
    assert.equal(resolveConfig({ remoteGlobalPrefix: '$HOME/npm' }).remoteGlobalPrefix, '$HOME/npm')
    // A value that is not a path would be pasted into the remote shell.
    assert.throws(() => resolveConfig({ remoteGlobalPrefix: 'npm-global' }), /remoteGlobalPrefix/)
    assert.throws(() => resolveConfig({ remoteGlobalPrefix: '/opt/npm;id' }), /remoteGlobalPrefix/)
  })

  it('keeps the loader schema and resolveConfig on every field of the one table', () => {
    const fromSchema = Config({} as never) as unknown as Record<string, unknown>
    const fromResolver = resolveConfig({}, env) as unknown as Record<string, unknown>
    const keys = Object.keys(CONFIG_FIELDS)
    assert.equal(keys.length, 30)
    assert.deepEqual(Object.keys(fromSchema).sort(), [...keys].sort(), 'schema covers every field')
    assert.deepEqual(Object.keys(fromResolver).sort(), [...keys].sort(), 'resolveConfig covers every field')
    for (const key of keys) {
      const field = fields[key]!
      assert.deepEqual(fromSchema[key], field.defaultValue, `schema default of ${key}`)
      assert.deepEqual(fromResolver[key], expectedResolverDefault(key), `resolveConfig default of ${key}`)
    }
  })

  it('rejects every numeric option outside its table range in both entry points', () => {
    for (const [key, field] of Object.entries(fields)) {
      if (field.kind !== 'number') continue
      const { min, max } = field
      if (typeof min !== 'number' || typeof max !== 'number') {
        assert.fail(`${key} must declare numeric bounds`)
      }
      for (const bad of [min - 1, max + 1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1500']) {
        assert.throws(
          () => resolveConfig({ [key]: bad } as never),
          new RegExp(`invalid ${key}`),
          `${key}=${String(bad)} must be refused`,
        )
      }
      for (const bad of [min - 1, max + 1, '1500']) {
        assert.throws(
          () => Config({ [key]: bad } as never),
          new RegExp(`\\$\\.${key}`),
          `schema must refuse ${key}=${String(bad)}`,
        )
      }
      for (const good of [min, max, (min + max) / 2]) {
        const resolved = resolveConfig({ [key]: good } as never) as unknown as Record<string, unknown>
        const parsed = Config({ [key]: good } as never) as unknown as Record<string, unknown>
        assert.equal(resolved[key], good, `${key}=${String(good)} must be accepted`)
        assert.equal(parsed[key], good, `schema must accept ${key}=${String(good)}`)
      }
      for (const absent of [undefined, null]) {
        const resolved = resolveConfig({ [key]: absent } as never) as unknown as Record<string, unknown>
        assert.equal(
          resolved[key],
          expectedResolverDefault(key),
          `${key}=${String(absent)} falls back to its default`,
        )
      }
    }
  })

  it('rejects invalid enum values in both entry points and accepts the listed ones', () => {
    for (const [key, field] of Object.entries(fields)) {
      if (field.kind !== 'enum') continue
      const values = field.values
      assert.ok(Array.isArray(values) && values.length > 0, `${key} must declare its enum values`)
      assert.ok(values.includes(field.defaultValue as string), `${key} default must be one of its values`)
      for (const good of values) {
        assert.equal((resolveConfig({ [key]: good } as never) as unknown as Record<string, unknown>)[key], good)
        assert.equal((Config({ [key]: good } as never) as unknown as Record<string, unknown>)[key], good)
      }
      for (const bad of ['bogus', 'ask']) {
        assert.throws(() => resolveConfig({ [key]: bad } as never), new RegExp(`invalid ${key}`))
        assert.throws(() => Config({ [key]: bad } as never), new RegExp(`\\$\\.${key}`))
      }
      for (const absent of [undefined, null]) {
        assert.equal(
          (resolveConfig({ [key]: absent } as never) as unknown as Record<string, unknown>)[key],
          field.defaultValue,
        )
        assert.equal(
          (Config({ [key]: absent } as never) as unknown as Record<string, unknown>)[key],
          field.defaultValue,
        )
      }
    }
    const enumKeys = Object.entries(fields).filter(([, field]) => field.kind === 'enum').map(([key]) => key)
    assert.deepEqual(enumKeys, ['strictHostKeyChecking', 'remoteStart'])
    assert.deepEqual(fields.strictHostKeyChecking!.values, ['yes', 'no', 'accept-new'])
    assert.deepEqual(fields.remoteStart!.values, ['systemd', 'nohup', 'none'])
  })

  it('normalizes paths, trimmed strings, and copied provider ids from the table', () => {
    assert.equal(resolveConfig({ stateDir: '~/state' }, env).stateDir, join(resolveDshHome(env), 'state'))
    assert.equal(resolveConfig({ sshBinary: '  /usr/bin/ssh  ' }).sshBinary, '/usr/bin/ssh')
    assert.equal(resolveConfig({ sshBinary: '   ' }).sshBinary, fields.sshBinary!.defaultValue)
    assert.equal(
      resolveConfig({ sshConfigPath: '  ~/ssh/config  ' }).sshConfigPath,
      join(homedir(), 'ssh', 'config'),
    )
    assert.equal(resolveConfig({ sshConfigPath: '   ' }).sshConfigPath, null)
    assert.equal(
      resolveConfig({ remoteStateFile: '  ~/agent.json  ' }).remoteStateFile,
      '~/agent.json',
    )
    assert.equal(
      resolveConfig({ remoteStateFile: '   ', remoteDshHome: '/srv/dsh/' }).remoteStateFile,
      joinRemotePath('/srv/dsh/', 'waypoint-agent/agent.json'),
    )
    assert.equal(
      resolveConfig({ remoteStateFile: '', remoteDshHome: '~' }).remoteStateFile,
      '~/waypoint-agent/agent.json',
    )
    const input = ['provider-a']
    const first = resolveConfig({ mirrorProviderIds: input })
    const second = resolveConfig({ mirrorProviderIds: input })
    assert.deepEqual(first.mirrorProviderIds, input)
    assert.notEqual(first.mirrorProviderIds, input, 'the resolved array must be a copy')
    assert.notEqual(first.mirrorProviderIds, second.mirrorProviderIds)
    input.push('provider-b')
    assert.deepEqual(first.mirrorProviderIds, ['provider-a'], 'later input mutation must not leak')
    assert.deepEqual(resolveConfig({}).mirrorProviderIds, [])
  })

  it('rejects a wrong field type in both entry points by key', () => {
    assert.throws(() => resolveConfig({ sshBinary: 42 } as never), /invalid sshBinary/)
    assert.throws(() => resolveConfig({ reconnect: 'true' } as never), /invalid reconnect/)
    assert.throws(() => resolveConfig({ mirrorProviderIds: [1] } as never), /invalid mirrorProviderIds/)
    assert.throws(() => Config({ sshBinary: 42 } as never), /\$\.sshBinary/)
    assert.throws(() => Config({ reconnect: 'true' } as never), /\$\.reconnect/)
    assert.throws(() => Config({ mirrorProviderIds: [1] } as never), /\$\.mirrorProviderIds/)
  })

  function expectedResolverDefault(key: string): unknown {
    switch (key) {
      case 'stateDir':
        return join(resolveDshHome(env), 'waypoint')
      case 'sshConfigPath':
        return null
      case 'remoteStateFile':
        return joinRemotePath(String(fields.remoteDshHome!.defaultValue), 'waypoint-agent/agent.json')
      default:
        return fields[key]!.defaultValue
    }
  }
})

describe('host store', () => {
  const record: HostRecord = {
    id: 'example-host-1234abcd',
    label: 'Example host',
    sshTarget: 'alice@example-host:22',
    sshPort: 22,
    remoteAgentPort: 41234,
    token: '0123456789abcdef',
    autoConnect: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }

  it('round-trips records with mode 0600', async () => {
    const dir = await tempDir()
    const file = join(dir, 'hosts.json')
    const store = new HostStore(file)
    await store.add(record)
    // Windows has no POSIX permission bits, so chmod is a no-op there and the
    // recorded mode keeps the platform default; the containment assertion only
    // means something where the bits are actually honoured.
    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o777, 0o600)
    }
    const loaded = await store.load()
    assert.deepEqual(loaded.hosts, [record])
    assert.deepEqual(loaded.warnings, [])

    const updated = await store.update(record.id, { label: 'Example host 2' })
    assert.equal(updated.label, 'Example host 2')
    assert.equal((await store.load()).hosts[0]?.label, 'Example host 2')

    assert.equal(await store.remove(record.id), true)
    assert.equal(await store.remove(record.id), false)
    assert.deepEqual((await store.load()).hosts, [])
  })

  it('answers a concurrent remove exactly once', async () => {
    // `remove` answered "did I delete it?" from a read taken before the serialised
    // write, so two concurrent removals both reported true although the second
    // deleted nothing. The existence check now happens inside the write.
    const dir = await tempDir()
    const store = new HostStore(join(dir, 'hosts.json'))
    await store.add(record)
    const [first, second] = await Promise.all([store.remove(record.id), store.remove(record.id)])
    assert.deepEqual([first, second].sort(), [false, true], 'exactly one call removed the record')
    assert.deepEqual((await store.load()).hosts, [])
  })

  it('rejects duplicate ids and destinations', async () => {
    const dir = await tempDir()
    const store = new HostStore(join(dir, 'hosts.json'))
    await store.add(record)
    await assert.rejects(store.add(record), /already exists/)
    await assert.rejects(store.add({ ...record, id: 'other-00000000' }), /already exists/)
  })

  it('skips malformed entries with a warning', async () => {
    const dir = await tempDir()
    const file = join(dir, 'hosts.json')
    await import('node:fs/promises').then(fs => fs.writeFile(file, JSON.stringify({
      version: 1,
      hosts: [record, { id: 'bad id' }],
    })))
    const loaded = await new HostStore(file).load()
    assert.equal(loaded.hosts.length, 1)
    assert.equal(loaded.warnings.length, 1)
    assert.equal(isHostRecord(record), true)
    assert.equal(isHostRecord({ ...record, token: 'short' }), false)
  })

  it('does not expose the token in a view', async () => {
    const { toHostView, idleRuntime } = await import('../../src/hosts/types.ts')
    const view = toHostView(record, idleRuntime())
    assert.equal('token' in view, false)
    assert.equal(view.hasToken, true)
    assert.equal(view.dshUpdate, null)
    assert.equal(view.retry, null)
    assert.equal(JSON.stringify(view).includes('0123456789abcdef'), false)
  })

  it('reads a valid JSON document from disk', async () => {
    const dir = await tempDir()
    const file = join(dir, 'hosts.json')
    await new HostStore(file).add(record)
    const raw = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(raw.version, 1)
    assert.equal(raw.hosts[0].id, record.id)
  })

  it('keeps nothing about publishing on the record', async () => {
    // The published set is memory-only, so the registry is not its authority and
    // a round trip must not carry a field for it.
    const dir = await tempDir()
    const store = new HostStore(join(dir, 'hosts.json'))
    await store.add(record)
    const loaded = await store.load()
    assert.equal(loaded.hosts.length, 1)
    assert.equal('forwards' in (loaded.hosts[0] ?? {}), false, 'nothing about publishing is durable')
    assert.equal('forwards' in record, false)
  })
})
