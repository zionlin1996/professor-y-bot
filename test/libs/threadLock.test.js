const { describe, it, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const AsyncLock = require('async-lock')
const { withThreadLock } = require('../../src/libs/threadLock')

/**
 * Mimics ThreadService's lookup semantics: a message is only findable via
 * lockKeyFor()/resolveOrCreate() once appendPrompt() has recorded it — which
 * happens *inside* the exchange, while the LLM call is still pending.
 */
function makeWorld () {
  const msgToThread = new Map()
  const events = []
  let nextId = 1

  function makeThreadService () {
    return {
      async lockKeyFor (incoming) {
        if (!incoming.replyToId) return null
        return msgToThread.get(incoming.replyToId) ?? null
      },
      async resolveOrCreate (incoming) {
        events.push(`resolve:${incoming.id}`)
        const found = incoming.replyToId && msgToThread.get(incoming.replyToId)
        if (found) return { id: found }
        if (incoming.ignore) return null
        return { id: `t${nextId++}` }
      },
      appendPrompt (thread, incoming) {
        msgToThread.set(incoming.id, thread.id)
      }
    }
  }

  return { events, makeThreadService }
}

function deferred () {
  let release
  const promise = new Promise((resolve) => { release = resolve })
  return { promise, resolve: () => release() }
}

// Let queued microtasks/immediates run so a non-blocked exchange would get going.
const settle = () => new Promise((resolve) => setImmediate(resolve))

describe('withThreadLock', () => {
  let world, lock
  beforeEach(() => {
    world = makeWorld()
    lock = new AsyncLock() // isolated from the process-wide lock
  })

  it('serializes a reply to a new thread\'s first message behind the first exchange', async () => {
    const { events, makeThreadService } = world
    const llmCall = deferred()

    // A: fresh @mention → new thread. Records its message, then waits on the "LLM".
    const svcA = makeThreadService()
    const a = withThreadLock(svcA, { id: '1' }, async (thread) => {
      svcA.appendPrompt(thread, { id: '1' })
      events.push('A:appended')
      await llmCall.promise
      events.push('A:done')
    }, lock)
    await settle()
    assert.deepEqual(events, ['resolve:1', 'A:appended'])

    // B: replies to A's message mid-exchange → same thread, must wait.
    const svcB = makeThreadService()
    const b = withThreadLock(svcB, { id: '2', replyToId: '1' }, async (thread) => {
      events.push(`B:start:${thread.id}`)
    }, lock)
    await settle()
    assert.ok(!events.includes('resolve:2'), 'B must not load history while A is in flight')

    llmCall.resolve()
    await Promise.all([a, b])
    assert.deepEqual(events, ['resolve:1', 'A:appended', 'A:done', 'resolve:2', 'B:start:t1'])
  })

  it('takes the lock before resolving an existing thread', async () => {
    const { events, makeThreadService } = world
    const seed = makeThreadService()
    await withThreadLock(seed, { id: '1' }, async (thread) => seed.appendPrompt(thread, { id: '1' }), lock)
    events.length = 0

    const gate = deferred()
    const a = withThreadLock(makeThreadService(), { id: '2', replyToId: '1' }, async () => {
      events.push('A:start')
      await gate.promise
      events.push('A:done')
    }, lock)
    await settle()
    const b = withThreadLock(makeThreadService(), { id: '3', replyToId: '1' }, async () => {
      events.push('B:start')
    }, lock)
    await settle()
    assert.deepEqual(events, ['resolve:2', 'A:start'])

    gate.resolve()
    await Promise.all([a, b])
    assert.deepEqual(events, ['resolve:2', 'A:start', 'A:done', 'resolve:3', 'B:start'])
  })

  it('runs exchanges for different threads concurrently', async () => {
    const { events, makeThreadService } = world
    const gate = deferred()
    const a = withThreadLock(makeThreadService(), { id: '1' }, async () => {
      events.push('A:start')
      await gate.promise
    }, lock)
    const b = withThreadLock(makeThreadService(), { id: '2' }, async () => {
      events.push('B:start')
    }, lock)
    await b
    assert.ok(events.includes('A:start') && events.includes('B:start'))
    gate.resolve()
    await a
  })

  it('skips the exchange when the message is not in a thread', async () => {
    let called = false
    const result = await withThreadLock(world.makeThreadService(), { id: '1', ignore: true }, async () => {
      called = true
    }, lock)
    assert.equal(called, false)
    assert.equal(result, undefined)
  })

  it('propagates exchange errors and releases the lock', async () => {
    const svc = world.makeThreadService()
    await assert.rejects(
      withThreadLock(svc, { id: '1' }, async (thread) => {
        svc.appendPrompt(thread, { id: '1' })
        throw new Error('llm down')
      }, lock),
      /llm down/
    )
    let ran = false
    await withThreadLock(world.makeThreadService(), { id: '2', replyToId: '1' }, async () => { ran = true }, lock)
    assert.equal(ran, true)
  })
})
