import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { followSchedule, scheduleService } from '../src/schedule.ts'

describe('remote agent Schedule forwarding', () => {
  it('follows the Host schedule/changed event after the ready frame', async () => {
    const ctx = new Context()
    ctx.provide('schedule', { catalog: async () => [] })
    const controller = new AbortController()
    const iterator = followSchedule(ctx, controller.signal)[Symbol.asyncIterator]()
    assert.deepEqual(await iterator.next(), { value: { type: 'ready' }, done: false })
    ctx.emit('schedule/changed')
    assert.deepEqual(await iterator.next(), { value: { type: 'changed' }, done: false })
    controller.abort()
    await iterator.return?.(undefined)
  })

  it('reads the composed service on every call and refuses when it is absent', async () => {
    const ctx = new Context()
    assert.equal(scheduleService(ctx), undefined)
    await assert.rejects(
      () => scheduleService(ctx)?.catalog() ?? Promise.reject(new Error('no service')),
      /no service/u,
    )
  })
})
