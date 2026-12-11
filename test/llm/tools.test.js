const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { TOOLS, toolDefinitions, executeTool } = require('../../src/llm/tools')

const def = (name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })

const fakeTools = [
  { definition: def('echo'), execute: async (args, ctx) => `args=${JSON.stringify(args)} user=${ctx.userId}` },
  { definition: def('boom'), execute: async () => { throw new Error('scheduler returned 500') } },
  { definition: def('object'), execute: async () => ({ ok: true }) },
  { definition: def('off'), enabled: () => false, execute: async () => 'never' }
]

describe('tool registry', () => {
  it('registers every client-side tool exactly once', () => {
    const names = TOOLS.map((t) => t.definition.name)
    assert.deepEqual(new Set(names).size, names.length)
    for (const name of ['fetch_url', 'search_map', 'recommend_meal', 'schedule_reminder', 'get_user_profile', 'update_user_profile']) {
      assert.ok(names.includes(name), `missing ${name}`)
    }
  })

  it('toolDefinitions() omits disabled tools', () => {
    assert.deepEqual(toolDefinitions(fakeTools).map((d) => d.name), ['echo', 'boom', 'object'])
  })
})

describe('executeTool', () => {
  it('passes parsed args and ctx to the tool', async () => {
    const r = await executeTool({ name: 'echo', args: { a: 1 } }, { userId: '42' }, fakeTools)
    assert.deepEqual(r, { content: 'args={"a":1} user=42', isError: false })
  })

  it('accepts JSON-string args (OpenAI / Lumo style)', async () => {
    const r = await executeTool({ name: 'echo', args: '{"a":2}' }, {}, fakeTools)
    assert.equal(r.content, 'args={"a":2} user=undefined')
  })

  it('treats empty-string args as {}', async () => {
    const r = await executeTool({ name: 'echo', args: '' }, {}, fakeTools)
    assert.equal(r.content, 'args={} user=undefined')
  })

  it('returns an error result for invalid JSON args', async () => {
    const r = await executeTool({ name: 'echo', args: '{oops' }, {}, fakeTools)
    assert.equal(r.isError, true)
    assert.match(r.content, /not valid JSON/)
  })

  it('returns an error result (does not throw) when a tool throws', async () => {
    const r = await executeTool({ name: 'boom', args: {} }, {}, fakeTools)
    assert.equal(r.isError, true)
    assert.match(r.content, /boom failed: scheduler returned 500/)
  })

  it('returns an error result for unknown and disabled tools', async () => {
    for (const name of ['nope', 'off']) {
      const r = await executeTool({ name, args: {} }, {}, fakeTools)
      assert.equal(r.isError, true)
      assert.match(r.content, /unknown tool/)
    }
  })

  it('stringifies non-string results', async () => {
    const r = await executeTool({ name: 'object', args: {} }, {}, fakeTools)
    assert.equal(r.content, '{"ok":true}')
  })
})
