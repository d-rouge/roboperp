import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseSession } from '../src/session.ts'

test('accepts the two session shapes the API returns', () => {
  assert.deepEqual(parseSession({ authRequired: true, user: { username: 'admin' } }), {
    authRequired: true, user: { username: 'admin' },
  })
  assert.deepEqual(parseSession({ authRequired: true, user: null }), { authRequired: true, user: null })
  assert.deepEqual(parseSession({ authRequired: false, user: null }), { authRequired: false, user: null })
})

test('rejects incomplete or malformed session payloads', () => {
  for (const body of [
    null, [], 'session', {}, { user: null },
    { authRequired: 'yes', user: null },
    { authRequired: true, user: {} },
    { authRequired: true, user: { username: '' } },
    { authRequired: true, user: { username: 42 } },
    { authRequired: true, user: [] },
  ]) {
    assert.equal(parseSession(body), null, JSON.stringify(body))
  }
})
