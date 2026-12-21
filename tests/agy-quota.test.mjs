import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAgyUsage, checkModelQuota, quotaGroupForModel, detectQuotaError } from '../agy-quota.mjs'
import { stripReplyLanguageHint } from '../server.mjs'

const NOW = Date.parse('2026-12-21T09:30:00Z')
const usageJson = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini Neon, Gemini Hydrogen',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.0076, reset_time: '2026-12-23T03:16:23Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.82, reset_time: '2026-12-21T13:24:29Z' }
          ]
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-28T08:20:26Z' },
            { id: '3p-5h', window: '5h', remaining_fraction: 0, reset_time: '2026-12-21T13:20:26Z' }
          ]
        }
      ]
    }
  }
})

test('parses agy usage and picks the limiting bucket per group', () => {
  const u = parseAgyUsage(`noise before\n${usageJson}\n`, NOW)
  assert.equal(u.ok, true)
  const [gemini, claude] = u.groups
  assert.deepEqual(gemini.models, ['Gemini Neon', 'Gemini Hydrogen'])
  assert.equal(gemini.limitingWindow, 'weekly')
  assert.equal(gemini.exhausted, false)
  assert.equal(gemini.low, true)
  assert.equal(claude.limitingWindow, '5h')
  assert.equal(claude.exhausted, true)
})

test('maps model ids to quota groups', () => {
  const u = parseAgyUsage(usageJson, NOW)
  assert.equal(quotaGroupForModel(u, 'gemini-4-hydrogen-high').name, 'Gemini Models')
  assert.equal(quotaGroupForModel(u, 'claude-opus-5-5-high').name, 'Claude and GPT models')
})

test('blocks an exhausted group and suggests the other one', () => {
  const u = parseAgyUsage(usageJson, NOW)
  const blocked = checkModelQuota(u, 'claude-sonnet-5-5-medium', NOW)
  assert.equal(blocked.ok, false)
  assert.deepEqual(blocked.alternatives, ['Gemini Models'])
  assert.match(blocked.message, /giới hạn 5 giờ/)
  assert.match(blocked.message, /3 giờ 51 phút/)
  assert.equal(checkModelQuota(u, 'gemini-4-neon-high', NOW).ok, true)
})

test('an exhausted bucket whose reset time passed no longer blocks', () => {
  const u = parseAgyUsage(usageJson, NOW)
  assert.equal(checkModelQuota(u, 'claude-opus-5-5-low', Date.parse('2026-12-21T13:30:00Z')).ok, true)
})

test('detects agy 429 errors from stderr', () => {
  const q = detectQuotaError('transport error (ResourceExhausted, HTTP 429): 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h59m44s.')
  assert.ok(q)
  assert.match(q.message, /Claude\/GPT/)
  assert.match(q.message, /4 giờ 59 phút/)
  assert.equal(detectQuotaError('all good'), null)
})

test('strips "reply in Vietnamese" hints from prompt templates', () => {
  assert.equal(
    stripReplyLanguageHint('Đọc tin nhắn với {{name}} tại {{url}} và tóm tắt ngắn gọn bằng tiếng Việt.'),
    'Đọc tin nhắn với {{name}} tại {{url}} và tóm tắt ngắn gọn.'
  )
  assert.equal(stripReplyLanguageHint('Rà soát diff (báo cáo bằng tiếng Việt).'), 'Rà soát diff.')
  assert.equal(stripReplyLanguageHint('Kiểm tra nhanh. Trả lời bằng tiếng Việt.'), 'Kiểm tra nhanh.')
})
