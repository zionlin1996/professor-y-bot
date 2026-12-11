/**
 * Each backend's tool round-trip against a fake provider client: two sequential
 * tool rounds (the second tool fails), then a final answer. Checks that every
 * backend runs the full loop and sends results back in its provider's format.
 * No network: the API client is replaced and the tool executors are stubbed.
 */
const { describe, it, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')

before(() => {
  process.env.ANTHROPIC_API_KEY = 'test-anthropic'
  process.env.OPENAI_API_KEY = 'test-openai'
  process.env.GEMINI_API_KEY = 'test-gemini'
  process.env.LUMO_API_KEY = 'test-lumo'
})

after(() => {
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.OPENAI_API_KEY
  delete process.env.GEMINI_API_KEY
  delete process.env.LUMO_API_KEY
})

const fetchUrl = require('../../../src/llm/tools/fetch-url')
const searchMap = require('../../../src/llm/tools/search-map')
const ClaudeBackend = require('../../../src/llm/backends/claude')
const OpenAIBackend = require('../../../src/llm/backends/openai')
const GeminiBackend = require('../../../src/llm/backends/gemini')
const LumoBackend = require('../../../src/llm/backends/lumo')

const MESSAGES = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'Summarise https://example.com and find ramen nearby' }
]

let toolCalls
const originals = { fetchUrl: fetchUrl.execute, searchMap: searchMap.execute }
beforeEach(() => {
  toolCalls = []
  fetchUrl.execute = async (args) => { toolCalls.push(['fetch_url', args]); return 'PAGE CONTENT' }
  searchMap.execute = async (args) => { toolCalls.push(['search_map', args]); throw new Error('maps down') }
})
after(() => {
  fetchUrl.execute = originals.fetchUrl
  searchMap.execute = originals.searchMap
})

/** Replays `responses` in order and snapshots each request (state is mutated between calls). */
function recorder (responses) {
  const requests = []
  return {
    requests,
    reply: async (req) => {
      requests.push(structuredClone(req))
      const r = responses.shift()
      if (!r) throw new Error('unexpected extra API call')
      return r
    }
  }
}

const expectBothToolsRan = () =>
  assert.deepEqual(toolCalls, [
    ['fetch_url', { url: 'https://example.com' }],
    ['search_map', { query: 'ramen' }]
  ])

describe('ClaudeBackend tool loop', () => {
  it('runs sequential tool rounds and returns tool_result blocks (with is_error)', async () => {
    const b = new ClaudeBackend()
    const rec = recorder([
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'fetch_url', input: { url: 'https://example.com' } }] },
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu2', name: 'search_map', input: { query: 'ramen' } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Here you go.' }] }
    ])
    b.client = { beta: { messages: { create: rec.reply } } }

    assert.equal(await b.complete(MESSAGES, { chatId: '1' }), 'Here you go.')
    expectBothToolsRan()
    assert.equal(rec.requests.length, 3)
    assert.equal(rec.requests[0].system, 'sys')
    assert.deepEqual(rec.requests[1].messages.at(-1), {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'PAGE CONTENT' }]
    })
    const errResult = rec.requests[2].messages.at(-1).content[0]
    assert.equal(errResult.tool_use_id, 'tu2')
    assert.equal(errResult.is_error, true)
    assert.match(errResult.content, /maps down/)
  })

  it('resumes a pause_turn by sending the partial assistant turn back', async () => {
    const b = new ClaudeBackend()
    const partial = [{ type: 'server_tool_use', id: 'srv1', name: 'web_search', input: { query: 'x' } }]
    const rec = recorder([
      { stop_reason: 'pause_turn', content: partial },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Resumed.' }] }
    ])
    b.client = { beta: { messages: { create: rec.reply } } }

    assert.equal(await b.complete(MESSAGES), 'Resumed.')
    assert.deepEqual(rec.requests[1].messages.at(-1), { role: 'assistant', content: partial })
    assert.deepEqual(toolCalls, [])
  })

  it('offers the shared tools plus web search and the GitHub MCP toolset', () => {
    process.env.GITHUB_TOKEN = 'ghp_test'
    try {
      const names = new ClaudeBackend().buildTools().map((t) => t.name || t.type)
      for (const n of ['web_search', 'fetch_url', 'search_map', 'recommend_meal', 'schedule_reminder', 'mcp_toolset']) {
        assert.ok(names.includes(n), `missing ${n}`)
      }
    } finally {
      delete process.env.GITHUB_TOKEN
    }
  })
})

describe('OpenAIBackend tool loop', () => {
  it('runs more than one round (was capped at one) and sends function_call_output items', async () => {
    const b = new OpenAIBackend()
    const call1 = { type: 'function_call', call_id: 'c1', name: 'fetch_url', arguments: '{"url":"https://example.com"}' }
    const call2 = { type: 'function_call', call_id: 'c2', name: 'search_map', arguments: '{"query":"ramen"}' }
    const rec = recorder([
      { output: [call1], output_text: '' },
      { output: [call2], output_text: '' },
      { output: [{ type: 'message' }], output_text: 'Here you go.' }
    ])
    b.client = { responses: { create: rec.reply } }

    assert.equal(await b.complete(MESSAGES), 'Here you go.')
    expectBothToolsRan()
    assert.equal(rec.requests.length, 3)
    assert.equal(rec.requests[0].instructions, 'sys')
    assert.deepEqual(rec.requests[1].input.slice(-2), [
      call1,
      { type: 'function_call_output', call_id: 'c1', output: 'PAGE CONTENT' }
    ])
    const last = rec.requests[2].input.at(-1)
    assert.equal(last.call_id, 'c2')
    assert.match(last.output, /maps down/)
  })
})

describe('GeminiBackend tool loop', () => {
  it('runs more than one round (was capped at one) and sends functionResponse parts', async () => {
    const b = new GeminiBackend()
    const fc = (name, args) => ({ candidates: [{ content: { parts: [{ functionCall: { name, args } }] } }] })
    const rec = recorder([
      fc('fetch_url', { url: 'https://example.com' }),
      fc('search_map', { query: 'ramen' }),
      { candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: 'Here you go.' }] } }] }
    ])
    b.client = { models: { generateContent: rec.reply } }

    assert.equal(await b.complete(MESSAGES), 'Here you go.')
    expectBothToolsRan()
    assert.equal(rec.requests.length, 3)
    assert.equal(rec.requests[0].config.systemInstruction, 'sys')
    assert.deepEqual(rec.requests[1].contents.at(-1), {
      role: 'user',
      parts: [{ functionResponse: { name: 'fetch_url', response: { result: 'PAGE CONTENT' } } }]
    })
    const err = rec.requests[2].contents.at(-1).parts[0].functionResponse
    assert.equal(err.name, 'search_map')
    assert.match(err.response.error, /maps down/)
  })
})

describe('LumoBackend tool loop', () => {
  it('runs sequential rounds and sends role:"tool" messages', async () => {
    const b = new LumoBackend()
    const tc = (id, name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] })
    const rec = recorder([
      tc('l1', 'fetch_url', '{"url":"https://example.com"}'),
      tc('l2', 'search_map', '{"query":"ramen"}'),
      { role: 'assistant', content: 'Here you go.' }
    ])
    b._streamToMessage = rec.reply

    assert.equal(await b.complete(MESSAGES), 'Here you go.')
    expectBothToolsRan()
    assert.deepEqual(rec.requests[1].messages.at(-1), { role: 'tool', tool_call_id: 'l1', content: 'PAGE CONTENT' })
    assert.match(rec.requests[2].messages.at(-1).content, /maps down/)
  })

  it('now offers the same shared tools as the other backends', () => {
    const names = new LumoBackend().buildTools().map((t) => t.function.name)
    assert.ok(names.includes('recommend_meal'), 'recommend_meal was missing on Lumo')
  })
})
