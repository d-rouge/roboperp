import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatUptime } from '../src/uptime.ts'

const startedAt = '2026-09-25T12:00:00.000Z'
const start = Date.parse(startedAt)

test('formats elapsed time since bot startup', () => {
  assert.equal(formatUptime(startedAt, start), '0m')
  assert.equal(formatUptime(startedAt, start + 59 * 60_000), '59m')
  assert.equal(formatUptime(startedAt, start + 60 * 60_000), '1h')
  assert.equal(formatUptime(startedAt, start + 23 * 60 * 60_000), '23h')
  assert.equal(formatUptime(startedAt, start + 36 * 60 * 60_000), '1d 12h')
  assert.equal(formatUptime(startedAt, start + 48 * 60 * 60_000), '2d')
})

test('a new startup timestamp resets the elapsed time', () => {
  const now = start + 36 * 60 * 60_000
  assert.equal(formatUptime(startedAt, now), '1d 12h')
  assert.equal(formatUptime(new Date(now - 5 * 60_000).toISOString(), now), '5m')
})
