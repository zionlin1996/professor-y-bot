const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { runToolLoop, LIMIT_MESSAGE } = require('../../src/llm/toolLoop')

/** Adapter that replays scripted turns and records what the loop appends. */
function scripted (turns) {
  const appended = []
  const paused = []
  let sends = 0
  return {
    appended,
    paused,
    get sends () { return sends },
    send: async () => {
      sends++
      const t = turns.shift()
      if (!t) throw new Error('script exhausted')
      return t
    },
    appendToolResults: (state, turn, results) => appended.push(results),
    continuePaused: (state, turn) => paused.push(turn)
  }
}

const call = (id, name = 'echo', args = {}) => ({ id, name, args })
const echo = async ({ name, args }) => ({ content: `${name}:${JSON.stringify(args)}`, isError: false })

describe('runToolLoop', () => {
  it('returns the text when the model asks for no tools', async () => {
    const a = scripted([{ text: 'hello', toolCalls: [] }])
    assert.equal(await runToolLoop(a, {}, {}, { execute: echo }), 'hello')
    assert.equal(a.sends, 1)
  })

  it('runs sequential tool rounds until a final answer (multi-step flows)', async () => {
    const a = scripted([
      { text: '', toolCalls: [call('1', 'get_user_profile')] },
      { text: '', toolCalls: [call('2', 'recommend_meal', { query: 'ramen' })] },
      { text: 'Try Ichiran.', toolCalls: [] }
    ])
    assert.equal(await runToolLoop(a, {}, {}, { execute: echo }), 'Try Ichiran.')
    assert.deepEqual(a.appended, [
      [{ id: '1', name: 'get_user_profile', content: 'get_user_profile:{}', isError: false }],
      [{ id: '2', name: 'recommend_meal', content: 'recommend_meal:{"query":"ramen"}', isError: false }]
    ])
  })

  it('executes parallel tool calls in one round, results in call order', async () => {
    const a = scripted([
      { text: '', toolCalls: [call('a', 'x'), call('b', 'y')] },
      { text: 'ok', toolCalls: [] }
    ])
    await runToolLoop(a, {}, {}, { execute: echo })
    assert.deepEqual(a.appended[0].map((r) => r.id), ['a', 'b'])
  })

  it('passes ctx through to tool execution', async () => {
    let seen
    const a = scripted([{ text: '', toolCalls: [call('1')] }, { text: 'ok', toolCalls: [] }])
    await runToolLoop(a, {}, { userId: '42' }, { execute: async (c, ctx) => { seen = ctx; return { content: '', isError: false } } })
    assert.deepEqual(seen, { userId: '42' })
  })

  it('resumes paused turns without executing tools', async () => {
    const a = scripted([
      { text: '', toolCalls: [], paused: true },
      { text: 'done', toolCalls: [] }
    ])
    assert.equal(await runToolLoop(a, {}, {}, { execute: echo }), 'done')
    assert.equal(a.paused.length, 1)
    assert.equal(a.appended.length, 0)
  })

  it('after maxToolRounds, answers further tool calls with a limit error instead of executing', async () => {
    let executed = 0
    const execute = async () => { executed++; return { content: 'r', isError: false } }
    const a = scripted([
      { text: '', toolCalls: [call('1')] },
      { text: '', toolCalls: [call('2')] },
      { text: '', toolCalls: [call('3')] },
      { text: 'best effort', toolCalls: [] }
    ])
    assert.equal(await runToolLoop(a, {}, {}, { maxToolRounds: 2, execute }), 'best effort')
    assert.equal(executed, 2)
    assert.deepEqual(a.appended[2], [{ id: '3', name: 'echo', content: LIMIT_MESSAGE, isError: true }])
  })

  it('throws instead of looping forever when the model never stops calling tools', async () => {
    const forever = { send: async () => ({ text: '', toolCalls: [call('x')] }), appendToolResults: () => {} }
    await assert.rejects(runToolLoop(forever, {}, {}, { maxToolRounds: 2, execute: echo }), /exceeded 5 model calls/)
  })

  it('throws instead of looping forever on endless pauses', async () => {
    const forever = { send: async () => ({ text: '', toolCalls: [], paused: true }), continuePaused: () => {} }
    await assert.rejects(runToolLoop(forever, {}, {}, { maxToolRounds: 2, execute: echo }), /exceeded/)
  })

  it('returns an empty string when the final turn has no text', async () => {
    const a = scripted([{ toolCalls: [] }])
    assert.equal(await runToolLoop(a, {}, {}, { execute: echo }), '')
  })
})
