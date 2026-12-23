// Quota / usage for the other engines:
// - Cursor: `DashboardService/GetCurrentPeriodUsage` + `GetPlanInfo` + `GetHardLimit`.
// - OpenCode: local usage statistics from `opencode stats --json` (free models expose no remaining quota).
import { QUOTA_EXHAUSTED_BELOW, QUOTA_LOW_BELOW } from './agy-quota.mjs'

function toNumber(value, fallback = NaN) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim())
    return Number.isFinite(n) ? n : fallback
  }
  return fallback
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value))
}

function isoFromMs(value) {
  const ms = toNumber(value)
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : ''
}

function formatPct(fraction) {
  if (fraction <= 0) return '0%'
  if (fraction < 0.01) return '<1%'
  return `${Math.round(fraction * 100)}%`
}

function formatResetIn(iso, now = Date.now()) {
  const ms = new Date(iso).getTime() - now
  if (!Number.isFinite(ms) || ms <= 0) return 'sắp làm mới'
  const mins = Math.ceil(ms / 60000)
  if (mins < 60) return `${mins} phút`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours} giờ ${mins % 60} phút`
  return `${Math.floor(hours / 24)} ngày ${hours % 24} giờ`
}

// Cursor bills Auto/Composer/Grok models from the "auto" bucket, named Claude/GPT models from the API bucket.
export function cursorBucketForModel(modelId, autoModels = []) {
  const id = String(modelId || '').trim().toLowerCase()
  if (!id) return ''
  if (id === 'auto' || id === 'default') return 'auto'
  const auto = new Set((autoModels || []).map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))
  return auto.has(id) ? 'auto' : 'api'
}

export function parseCursorUsage({ period, plan = null, hardLimit = null, account = null, now = Date.now() } = {}) {
  const planUsage = period?.planUsage
  if (!planUsage || typeof planUsage !== 'object') {
    return {
      ok: false,
      engine: 'cursor',
      error: 'Tài khoản Cursor không trả về hạn mức gói (có thể là Team/Enterprise hoặc phiên đăng nhập đã hết hạn).'
    }
  }
  const limitCents = toNumber(planUsage.limit)
  const includedSpend = toNumber(planUsage.includedSpend)
  const totalSpend = toNumber(planUsage.totalSpend)
  const totalPctRaw = toNumber(planUsage.totalPercentUsed)
  const totalPct = Number.isFinite(totalPctRaw)
    ? totalPctRaw
    : (Number.isFinite(limitCents) && limitCents > 0 && Number.isFinite(includedSpend) ? (includedSpend / limitCents) * 100 : NaN)
  if (!Number.isFinite(totalPct)) {
    return { ok: false, engine: 'cursor', error: 'Không đọc được phần trăm hạn mức Cursor.' }
  }
  const autoPctRaw = toNumber(planUsage.autoPercentUsed)
  const apiPctRaw = toNumber(planUsage.apiPercentUsed)
  const autoPct = Number.isFinite(autoPctRaw) ? autoPctRaw : totalPct
  const apiPct = Number.isFinite(apiPctRaw) ? apiPctRaw : totalPct

  const cycleStart = isoFromMs(period.billingCycleStart)
  const cycleEnd = isoFromMs(period.billingCycleEnd) || isoFromMs(plan?.planInfo?.billingCycleEnd)
  const autoModels = [...new Set(['auto', 'default', ...(Array.isArray(period.autoBucketModels) ? period.autoBucketModels : [])]
    .map((m) => String(m || '').trim().toLowerCase())
    .filter(Boolean))]

  const makeGroup = (id, name, description, pct) => {
    const usedPct = Math.max(0, pct)
    const remaining = clamp01(1 - usedPct / 100)
    const exhausted = remaining < QUOTA_EXHAUSTED_BELOW
    const low = remaining < QUOTA_LOW_BELOW
    return {
      id,
      name,
      description,
      models: [],
      remaining,
      usedPct,
      limitingWindow: 'monthly',
      resetTime: cycleEnd,
      exhausted,
      low,
      buckets: [{
        id,
        name: 'Chu kỳ tháng',
        window: 'monthly',
        remaining,
        resetTime: cycleEnd,
        description
      }]
    }
  }

  const remaining = clamp01(1 - totalPct / 100)
  const planName = String(plan?.planInfo?.planName || '')
  const price = String(plan?.planInfo?.price || '')
  return {
    ok: true,
    engine: 'cursor',
    kind: 'quota',
    fetchedAt: new Date(now).toISOString(),
    plan: planName || price ? { name: planName, price } : null,
    account: account?.email ? { email: String(account.email) } : null,
    cycleStart,
    cycleEnd,
    usedPct: totalPct,
    remaining,
    low: remaining < QUOTA_LOW_BELOW,
    exhausted: remaining < QUOTA_EXHAUSTED_BELOW,
    displayMessage: String(period.displayMessage || ''),
    limitCents: Number.isFinite(limitCents) ? limitCents : null,
    includedSpendCents: Number.isFinite(includedSpend) ? includedSpend : null,
    totalSpendCents: Number.isFinite(totalSpend) ? totalSpend : null,
    // When Cursor forbids usage-based overage, an exhausted plan cannot run at all.
    blockWhenExhausted: hardLimit?.noUsageBasedAllowed === true,
    autoModels,
    groups: [
      makeGroup('auto', 'Cursor Auto', 'auto · composer · grok trong gói', autoPct),
      makeGroup('api', 'API Models', 'Claude · GPT · model khác', apiPct)
    ]
  }
}

export function checkCursorQuota(usage, _modelId, now = Date.now()) {
  if (!usage?.ok || !usage.exhausted) return { ok: true, group: usage?.groups?.[0] || null }
  if (usage.cycleEnd && new Date(usage.cycleEnd).getTime() <= now) return { ok: true, group: usage.groups?.[0] || null }
  if (!usage.blockWhenExhausted) return { ok: true, group: usage.groups?.[0] || null, warning: true }
  const planName = usage.plan?.name ? ` ${usage.plan.name}` : ''
  const left = formatPct(usage.remaining)
  const resetIn = usage.cycleEnd ? formatResetIn(usage.cycleEnd, now) : 'sắp làm mới'
  return {
    ok: false,
    group: usage.groups?.[0] || null,
    alternatives: [],
    message: `Hết hạn mức Cursor${planName} (đã dùng ${Math.round(usage.usedPct)}%, còn ${left}), làm mới sau ${resetIn}.`
      + (usage.displayMessage ? ` Cursor: ${usage.displayMessage}.` : '')
  }
}

export function parseOpencodeUsage(stats, now = Date.now()) {
  if (!stats || typeof stats !== 'object' || !stats.range) {
    return { ok: false, engine: 'opencode', error: 'Không đọc được thống kê OpenCode.' }
  }
  const tok = stats.tokens || {}
  const cache = tok.cache || {}
  const input = Math.max(0, toNumber(tok.input, 0))
  const output = Math.max(0, toNumber(tok.output, 0))
  const reasoning = Math.max(0, toNumber(tok.reasoning, 0))
  const cacheRead = Math.max(0, toNumber(cache.read, 0))
  const cacheWrite = Math.max(0, toNumber(cache.write, 0))
  const models = (Array.isArray(stats.models) ? stats.models : []).map((m) => {
    const mt = m?.tokens || {}
    const mc = mt.cache || {}
    return {
      id: String(m?.model?.id || ''),
      provider: String(m?.model?.providerID || ''),
      steps: Math.max(0, toNumber(m?.steps, 0)),
      cost: Math.max(0, toNumber(m?.cost, 0)),
      tokens: {
        input: Math.max(0, toNumber(mt.input, 0)),
        output: Math.max(0, toNumber(mt.output, 0)),
        reasoning: Math.max(0, toNumber(mt.reasoning, 0)),
        cacheRead: Math.max(0, toNumber(mc.read, 0)),
        cacheWrite: Math.max(0, toNumber(mc.write, 0))
      }
    }
  }).filter((m) => m.id)
  return {
    ok: true,
    engine: 'opencode',
    kind: 'usage',
    fetchedAt: new Date(now).toISOString(),
    range: { from: isoFromMs(stats.range.from), to: isoFromMs(stats.range.to) },
    sessions: Math.max(0, toNumber(stats.sessions, 0)),
    subagents: Math.max(0, toNumber(stats.subagents, 0)),
    prompts: Math.max(0, toNumber(stats.prompts, 0)),
    steps: Math.max(0, toNumber(stats.steps, 0)),
    activeDays: Math.max(0, toNumber(stats.activeDays, 0)),
    tokens: {
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      total: input + output + reasoning + cacheRead + cacheWrite
    },
    cost: Math.max(0, toNumber(stats.cost, 0)),
    models
  }
}
