import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCursorUsage, checkCursorQuota, cursorBucketForModel, parseOpencodeUsage } from '../engine-quota.mjs'

const NOW = Date.parse('2026-12-22T03:00:00Z')
const cycleEndMs = Date.parse('2026-12-23T05:13:12Z')

const period = {
  billingCycleStart: String(Date.parse('2026-11-23T05:13:12Z')),
  billingCycleEnd: String(cycleEndMs),
  planUsage: {
    totalSpend: 9950,
    includedSpend: 2000,
    bonusSpend: 7950,
    limit: 2000,
    remainingBonus: false,
    autoPercentUsed: 100,
    apiPercentUsed: 100,
    totalPercentUsed: 100
  },
  autoBucketModels: ['default', 'composer-2.5', 'composer-2.5-fast', 'cursor-grok-4.5-high', 'grok-4.7-low'],
  displayMessage: "You've hit your usage limit"
}
const plan = { planInfo: { planName: 'Pro', price: '$20/mo', billingCycleEnd: String(cycleEndMs) } }
const hardLimit = { noUsageBasedAllowed: true }

test('parses Cursor plan usage into auto and API groups', () => {
  const u = parseCursorUsage({
    period,
    plan,
    hardLimit,
    account: { email: 'dev@example.com' },
    now: NOW
  })
  assert.equal(u.ok, true)
  assert.equal(u.engine, 'cursor')
  assert.equal(u.kind, 'quota')
  assert.equal(u.plan.name, 'Pro')
  assert.equal(u.plan.price, '$20/mo')
  assert.equal(u.account.email, 'dev@example.com')
  assert.equal(u.cycleEnd, '2026-12-23T05:13:12.000Z')
  assert.equal(u.usedPct, 100)
  assert.equal(u.remaining, 0)
  assert.equal(u.exhausted, true)
  assert.equal(u.low, true)
  assert.equal(u.blockWhenExhausted, true)
  assert.deepEqual(u.groups.map((g) => g.id), ['auto', 'api'])
  assert.equal(u.groups[0].remaining, 0)
  assert.equal(u.groups[0].exhausted, true)
  assert.equal(u.groups[0].resetTime, u.cycleEnd)
  assert.equal(u.groups[0].buckets[0].window, 'monthly')
  assert.ok(u.autoModels.includes('auto'))
  assert.ok(u.autoModels.includes('composer-2.5'))
})

test('falls back to includedSpend/limit when totalPercentUsed is missing', () => {
  const u = parseCursorUsage({
    period: {
      billingCycleEnd: '1798002792000',
      planUsage: { limit: '2000', includedSpend: '500', autoPercentUsed: '10', apiPercentUsed: '40', totalPercentUsed: null },
      autoBucketModels: []
    },
    now: NOW
  })
  assert.equal(u.ok, true)
  assert.equal(u.usedPct, 25)
  assert.equal(u.remaining, 0.75)
  assert.equal(u.exhausted, false)
  assert.equal(u.groups[0].remaining, 0.9)
  assert.equal(u.groups[1].remaining, 0.6)
  assert.equal(u.blockWhenExhausted, false)
})

test('rejects usage payloads without planUsage', () => {
  const u = parseCursorUsage({ period: { billingCycleEnd: '1798002792000' }, now: NOW })
  assert.equal(u.ok, false)
  assert.equal(u.engine, 'cursor')
  assert.match(u.error, /Cursor/)
})

test('maps Cursor model ids to auto and API buckets', () => {
  const auto = ['default', 'composer-2.5', 'cursor-grok-4.5-high', 'grok-4.7-low']
  assert.equal(cursorBucketForModel('auto', auto), 'auto')
  assert.equal(cursorBucketForModel('composer-2.5', auto), 'auto')
  assert.equal(cursorBucketForModel('CURSOR-GROK-4.5-HIGH', auto), 'auto')
  assert.equal(cursorBucketForModel('claude-sonnet-5-thinking-high', auto), 'api')
  assert.equal(cursorBucketForModel('gpt-5.3-codex', auto), 'api')
})

test('blocks an exhausted Cursor plan only when overage is disallowed and reset has not passed', () => {
  const u = parseCursorUsage({ period, plan, hardLimit, now: NOW })
  const blocked = checkCursorQuota(u, 'composer-2.5', NOW)
  assert.equal(blocked.ok, false)
  assert.match(blocked.message, /Cursor Pro/)
  assert.match(blocked.message, /100%/)
  assert.match(blocked.message, /làm mới sau/)
  assert.equal(checkCursorQuota(u, 'composer-2.5', cycleEndMs + 1000).ok, true)

  const overage = parseCursorUsage({ period, plan, hardLimit: { noUsageBasedAllowed: false }, now: NOW })
  const allowed = checkCursorQuota(overage, 'composer-2.5', NOW)
  assert.equal(allowed.ok, true)
  assert.equal(allowed.warning, true)
})

test('parses OpenCode local stats into normalized usage', () => {
  const u = parseOpencodeUsage({
    range: { from: 1797872400000, to: 1797909912141 },
    sessions: 2,
    subagents: 0,
    prompts: 7,
    steps: 40,
    tokens: { input: 143589, output: 7056, reasoning: 9451, cache: { read: 767616, write: 0 } },
    cost: 0,
    activeDays: 1,
    models: [
      { model: { id: 'deepseek-v4.1-flash-free', providerID: 'opencode' }, steps: 17, tokens: { input: 88290, output: 4223, reasoning: 5163, cache: { read: 505728, write: 0 } }, cost: 0 },
      { model: { id: 'big-pickle', providerID: 'opencode' }, steps: 23, tokens: { input: 55299, output: 2833, reasoning: 4288, cache: { read: 261888, write: 0 } }, cost: 0 }
    ]
  }, NOW)
  assert.equal(u.ok, true)
  assert.equal(u.engine, 'opencode')
  assert.equal(u.kind, 'usage')
  assert.equal(u.prompts, 7)
  assert.equal(u.sessions, 2)
  assert.equal(u.steps, 40)
  assert.equal(u.tokens.input, 143589)
  assert.equal(u.tokens.output, 7056)
  assert.equal(u.tokens.reasoning, 9451)
  assert.equal(u.tokens.cacheRead, 767616)
  assert.equal(u.tokens.total, 143589 + 7056 + 9451 + 767616)
  assert.equal(u.range.from, new Date(1797872400000).toISOString())
  assert.equal(u.models.length, 2)
  assert.equal(u.models[0].id, 'deepseek-v4.1-flash-free')
  assert.equal(u.models[0].tokens.input, 88290)
})

test('rejects invalid OpenCode stats', () => {
  const u = parseOpencodeUsage(null, NOW)
  assert.equal(u.ok, false)
  assert.equal(u.engine, 'opencode')
})
