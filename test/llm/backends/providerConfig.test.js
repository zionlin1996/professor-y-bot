/**
 * Provider-specific request config that tracks each provider's current docs:
 * tool types/fields, GitHub MCP setup, hosted-tool toggles, and model-list filters.
 * No network: API clients are faked.
 */
const { describe, it, before, after, afterEach } = require('node:test')
const assert = require('node:assert/strict')

before(() => {
  process.env.ANTHROPIC_API_KEY = 'test-anthropic'
  process.env.OPENAI_API_KEY = 'test-openai'
  process.env.GEMINI_API_KEY = 'test-gemini'
})
after(() => {
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.OPENAI_API_KEY
  delete process.env.GEMINI_API_KEY
})
afterEach(() => {
  delete process.env.GITHUB_TOKEN
  delete process.env.GEMINI_BUILTIN_TOOLS
})

const ClaudeBackend = require('../../../src/llm/backends/claude')
const OpenAIBackend = require('../../../src/llm/backends/openai')
const GeminiBackend = require('../../../src/llm/backends/gemini')

async function * iterate (items) { for (const i of items) yield i }

describe('ClaudeBackend config', () => {
  const MESSAGES = [{ role: 'user', content: 'hi' }]
  const end = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] })

  function fake (responses) {
    const requests = []
    return {
      requests,
      client: {
        beta: {
          messages: {
            create: async (req) => {
              requests.push(structuredClone(req))
              return responses.shift()
            }
          }
        }
      }
    }
  }

  it('uses claude-haiku-5-5 with room for adaptive thinking', async () => {
    const b = new ClaudeBackend()
    assert.equal(b.model, 'claude-haiku-5-5')
    const f = fake([end('ok')])
    b.client = f.client
    await b.complete(MESSAGES)
    assert.equal(f.requests[0].model, 'claude-haiku-5-5')
    assert.equal(f.requests[0].max_tokens, 16000)
    for (const k of ['temperature', 'top_p', 'top_k']) assert.equal(k in f.requests[0], false)
  })

  it('uses the dynamic-filtering web search on 4.6+ and the basic one on older models', () => {
    const b = new ClaudeBackend()
    const search = () => b.buildTools().find((t) => t.name === 'web_search').type
    for (const m of ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-4-6', 'claude-opus-4-7']) {
      b.model = m
      assert.equal(search(), 'web_search_20260318', m)
    }
    for (const m of ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'claude-sonnet-4-20250514', 'claude-opus-4-1-20250805', 'claude-3-5-haiku-20241022']) {
      b.model = m
      assert.equal(search(), 'web_search_20250305', m)
    }
  })

  it('sends GitHub MCP (both halves + beta) only when GITHUB_TOKEN is set', async () => {
    const b = new ClaudeBackend()
    let f = fake([end('ok')])
    b.client = f.client
    await b.complete(MESSAGES)
    assert.equal(f.requests[0].mcp_servers, undefined)
    assert.equal(f.requests[0].betas, undefined)
    assert.ok(!f.requests[0].tools.some((t) => t.type === 'mcp_toolset'))

    process.env.GITHUB_TOKEN = 'ghp_test'
    f = fake([end('ok')])
    b.client = f.client
    await b.complete(MESSAGES)
    assert.deepEqual(f.requests[0].betas, ['mcp-client-2025-11-20'])
    assert.equal(f.requests[0].mcp_servers[0].authorization_token, 'ghp_test')
    const toolset = f.requests[0].tools.find((t) => t.type === 'mcp_toolset')
    assert.equal(toolset.mcp_server_name, 'github')
  })

  it('returns a polite message on a refusal without reading content or retrying', async () => {
    const b = new ClaudeBackend()
    const f = fake([{ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [{ type: 'text', text: 'Привет' }] }])
    b.client = f.client
    const out = await b.complete([{ role: 'user', content: '幫我寫個程式' }])
    assert.match(out, /can't help/)
    assert.equal(f.requests.length, 1)
  })

  it('replays the full final turn (thinking blocks included) on the language retry', async () => {
    const b = new ClaudeBackend()
    const first = [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: 'Привет' }]
    const f = fake([{ stop_reason: 'end_turn', content: first }, end('你好')])
    b.client = f.client
    assert.equal(await b.complete([{ role: 'user', content: '你好嗎' }]), '你好')
    const msgs = f.requests[1].messages
    assert.deepEqual(msgs.at(-2), { role: 'assistant', content: first })
    assert.equal(msgs.at(-1).role, 'user')
  })

  it('lists claude-* models', async () => {
    const b = new ClaudeBackend()
    b.client = { models: { list: () => iterate([{ id: 'claude-haiku-5-5' }, { id: 'other' }]) } }
    assert.deepEqual(await b.listModels(), ['claude-haiku-5-5'])
  })
})

describe('OpenAIBackend config', () => {
  it('uses a current default model', () => {
    assert.equal(new OpenAIBackend().model, 'gpt-6-luna')
  })

  it('uses web_search (not the legacy web_search_preview)', () => {
    const types = new OpenAIBackend().buildTools().map((t) => t.type)
    assert.ok(types.includes('web_search'))
    assert.ok(!types.includes('web_search_preview'))
  })

  it('marks function tools strict: false explicitly', () => {
    const fns = new OpenAIBackend().buildTools().filter((t) => t.type === 'function')
    assert.ok(fns.length > 0)
    for (const f of fns) assert.equal(f.strict, false, f.name)
  })

  it('offers GitHub MCP read-only, with no approval step, when GITHUB_TOKEN is set', () => {
    process.env.GITHUB_TOKEN = 'ghp_test'
    const mcp = new OpenAIBackend().buildTools().find((t) => t.type === 'mcp')
    assert.ok(mcp)
    assert.deepEqual(mcp.allowed_tools, ['get_file_contents', 'search_code'])
    assert.equal(mcp.require_approval, 'never')
    assert.equal(mcp.headers.Authorization, 'Bearer ghp_test')
  })

  it('omits GitHub MCP when GITHUB_TOKEN is unset', () => {
    assert.ok(!new OpenAIBackend().buildTools().some((t) => t.type === 'mcp'))
  })

  it('lists only current chat models, newest first, max 6', async () => {
    const b = new OpenAIBackend()
    const m = (id, created, extra = {}) => ({ id, created, ...extra })
    b.client = {
      models: {
        list: () => iterate([
          m('gpt-6-luna', 90), m('gpt-6', 80), m('gpt-5.5', 70), m('gpt-5', 60), m('gpt-4.1', 50),
          m('gpt-4.1-mini', 40), m('gpt-4o', 30),
          m('gpt-4o-mini', 20, { shutdown_date: 1799884800 }),
          m('gpt-realtime', 85), m('gpt-image-2', 84), m('gpt-4o-transcribe', 83), m('gpt-audio', 82),
          m('o3', 10), m('dall-e-3', 5), m('text-embedding-3-large', 4)
        ])
      }
    }
    assert.deepEqual(await b.listModels(), ['gpt-6-luna', 'gpt-6', 'gpt-5.5', 'gpt-5', 'gpt-4.1', 'gpt-4.1-mini'])
  })
})

describe('GeminiBackend config', () => {
  it('uses a current default model', () => {
    assert.equal(new GeminiBackend().model, 'gemini-3.5-flash-lite')
  })

  it('declares functions with parametersJsonSchema (our schemas are JSON Schema)', () => {
    const decls = new GeminiBackend().buildTools().find((t) => t.functionDeclarations).functionDeclarations
    assert.ok(decls.length > 0)
    for (const d of decls) {
      assert.ok(d.parametersJsonSchema, d.name)
      assert.equal(d.parameters, undefined, d.name)
    }
  })

  it('adds Google Search + URL context and the required toolConfig by default', async () => {
    const b = new GeminiBackend()
    let request
    b.client = { models: { generateContent: async (r) => { request = r; return { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } } } }
    await b.complete([{ role: 'user', content: 'hello' }])
    assert.deepEqual(request.config.tools.slice(0, 2), [{ googleSearch: {} }, { urlContext: {} }])
    assert.deepEqual(request.config.toolConfig, { includeServerSideToolInvocations: true })
  })

  it('GEMINI_BUILTIN_TOOLS=off leaves only our function tools', async () => {
    process.env.GEMINI_BUILTIN_TOOLS = 'off'
    const b = new GeminiBackend()
    let request
    b.client = { models: { generateContent: async (r) => { request = r; return { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } } } }
    await b.complete([{ role: 'user', content: 'hello' }])
    assert.equal(request.config.tools.length, 1)
    assert.ok(request.config.tools[0].functionDeclarations)
    assert.equal(request.config.toolConfig, undefined)
  })

  it('ignores hosted-tool parts and executes only functionCall parts', async () => {
    const b = new GeminiBackend()
    const parts = [
      { toolCall: { id: 's1', toolType: 'GOOGLE_SEARCH_WEB' } },
      { toolResponse: { id: 's1' } },
      { text: 'Answer from search.' }
    ]
    const replies = [{ candidates: [{ content: { parts } }] }]
    b.client = { models: { generateContent: async () => replies.shift() } }
    assert.equal(await b.complete([{ role: 'user', content: 'news?' }]), 'Answer from search.')
  })

  it('lists only generateContent chat models', async () => {
    const b = new GeminiBackend()
    const m = (name, actions = ['generateContent']) => ({ name: `models/${name}`, supportedActions: actions })
    b.client = {
      models: {
        list: async () => iterate([
          m('gemini-3.6-flash'), m('gemini-3.5-flash-lite'),
          m('gemini-3.1-flash-image'), m('gemini-3.8-live'), m('gemini-3.1-flash-tts-preview'),
          m('gemini-3.5-transcribe'), m('gemini-embedding-2', ['embedContent']),
          m('imagen-5', ['predict']), { name: 'models/gemini-no-actions' }
        ])
      }
    }
    assert.deepEqual(await b.listModels(), ['gemini-3.6-flash', 'gemini-3.5-flash-lite'])
  })
})
