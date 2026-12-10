import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isAgentValidity } from '../src/agent-validity.ts'

const validity = {
  listed: true, name: 'botAgent',
  validUntil: '2026-10-01T12:00:00.000Z', asOf: '2026-09-30T09:00:00.000Z',
}

test('accepts an expiry, an agent with no expiry, or an unlisted agent', () => {
  assert.equal(isAgentValidity(validity), true)
  assert.equal(isAgentValidity({ ...validity, validUntil: null }), true)
  assert.equal(isAgentValidity({ ...validity, name: null }), true)
  assert.equal(isAgentValidity({ ...validity, listed: false, name: null, validUntil: null }), true)
})

test('rejects invalid or contradictory agent validity', () => {
  assert.equal(isAgentValidity({ ...validity, listed: false }), false)
  assert.equal(isAgentValidity({ ...validity, listed: false, validUntil: null }), false)
  assert.equal(isAgentValidity({ ...validity, name: '' }), false)
  assert.equal(isAgentValidity({ ...validity, validUntil: 'invalid' }), false)
  assert.equal(isAgentValidity({ ...validity, asOf: null }), false)
})
