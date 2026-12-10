const { describe, it, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const EnhancedBot = require('../src/bot')

function makeBot () {
  const services = { get: () => ({ init: async () => {} }) }
  const bot = new EnhancedBot('test-token', {
    mode: 'production', // disables polling — no network
    serviceContainerFactory: () => services
  })
  bot.sent = []
  bot.answered = []
  bot.sendMessage = async (chatId, text, opts) => { bot.sent.push({ chatId, text, opts }) }
  bot.answerCallbackQuery = async (id, opts) => { bot.answered.push({ id, opts }) }
  return bot
}

const rawCommand = (text = '/me') => ({
  message_id: 7,
  chat: { id: 100, type: 'private' },
  from: { id: 1, username: 'alice' },
  text,
  entities: [{ type: 'bot_command', offset: 0, length: text.length }]
})

const rawText = { message_id: 8, chat: { id: -5, type: 'supergroup' }, from: { id: 1 }, text: 'hi' }

describe('EnhancedBot dispatch', () => {
  let bot
  beforeEach(() => { bot = makeBot() })

  it('a throwing command handler does not reject and replies with a generic error', async () => {
    bot.onCommand('/me', async () => { throw new Error('boom') })
    await assert.doesNotReject(bot.dispatchMessage(rawCommand()))
    assert.equal(bot.sent.length, 1)
    assert.equal(bot.sent[0].chatId, '100')
    assert.equal(bot.sent[0].opts.reply_to_message_id, '7')
  })

  it('a throwing guard does not reject', async () => {
    bot.onCommand('/me', async () => { throw new Error('guard boom') }, async () => 'unreached')
    await assert.doesNotReject(bot.dispatchMessage(rawCommand()))
  })

  it('survives the error reply itself failing', async () => {
    bot.onCommand('/me', async () => { throw new Error('boom') })
    bot.sendMessage = async () => { throw new Error('telegram down') }
    await assert.doesNotReject(bot.dispatchMessage(rawCommand()))
  })

  it('a throwing message handler does not reject and sends nothing', async () => {
    bot.onMessage(async () => { throw new Error('boom') })
    await assert.doesNotReject(bot.dispatchMessage(rawText))
    assert.equal(bot.sent.length, 0)
  })

  it('a throwing llm.init() does not reject', async () => {
    bot._serviceContainerFactory = () => ({ get: () => ({ init: async () => { throw new Error('redis down') } }) })
    await assert.doesNotReject(bot.dispatchMessage(rawText))
    await assert.doesNotReject(bot.dispatchCallback({ id: 'q1', data: 'mb' }))
  })

  it('a throwing callback handler answers the query with an error toast', async () => {
    bot.onCallback(async () => { throw new Error('boom') })
    await assert.doesNotReject(bot.dispatchCallback({ id: 'q1', data: 'mb' }))
    assert.deepEqual(bot.answered, [{ id: 'q1', opts: { text: 'Something went wrong' } }])
  })

  it('still routes commands and plain messages to their handlers', async () => {
    const calls = []
    bot.onCommand('/me', async (incoming) => { calls.push(['cmd', incoming.command]) })
    bot.onMessage(async (incoming) => { calls.push(['msg', incoming.text]) })
    await bot.dispatchMessage(rawCommand())
    await bot.dispatchMessage(rawText)
    assert.deepEqual(calls, [['cmd', '/me'], ['msg', 'hi']])
  })
})
