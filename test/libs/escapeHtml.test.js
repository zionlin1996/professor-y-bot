const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const escapeHtml = require('../../src/libs/escapeHtml')

describe('escapeHtml', () => {
  it('escapes HTML-significant characters', () => {
    assert.equal(escapeHtml('<3 & "Bob" >'), '&lt;3 &amp; &quot;Bob&quot; &gt;')
  })

  it('escapes & before other entities (no double-escape artifacts)', () => {
    assert.equal(escapeHtml('&lt;'), '&amp;lt;')
  })

  it('stringifies non-strings and treats null/undefined as empty', () => {
    assert.equal(escapeHtml(42), '42')
    assert.equal(escapeHtml(null), '')
    assert.equal(escapeHtml(undefined), '')
  })
})
