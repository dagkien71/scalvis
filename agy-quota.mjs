// Antigravity (agy) account quota: parsing `agy usage --json` and deciding whether a model can run.

// Below this remaining fraction a bucket is treated as exhausted.
export const QUOTA_EXHAUSTED_BELOW = 0.0005
export const QUOTA_LOW_BELOW = 0.1

function extractJsonObject(text) {
  const raw = String(text || '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(raw.slice(start, end + 1))
  } catch {
    return null
  }
}

export function parseAgyUsage(stdout, now = Date.now()) {
  const json = extractJsonObject(stdout)
  const groups = json?.command?.data?.groups
  if (!Array.isArray(groups)) return { ok: false, error: 'Không đọc được quota từ `agy usage --json`.' }
  return {
    ok: true,
    fetchedAt: new Date(now).toISOString(),
    groups: groups.map((g) => {
      const buckets = (g.buckets || []).map((b) => ({
        id: String(b.id || ''),
        name: String(b.name || ''),
        window: String(b.window || ''),
        remaining: Math.max(0, Math.min(1, Number(b.remaining_fraction ?? 1))),
        resetTime: b.reset_time || '',
        description: String(b.description || '')
      }))
      const limiting = buckets.reduce((min, b) => (!min || b.remaining < min.remaining ? b : min), null)
      const remaining = limiting ? limiting.remaining : 1
      return {
        name: String(g.name || ''),
        models: String(g.description || '').replace(/^Models within this group:\s*/i, '').split(',').map((s) => s.trim()).filter(Boolean),
        buckets,
        remaining,
        limitingWindow: limiting?.window || '',
        resetTime: limiting?.resetTime || '',
        exhausted: remaining < QUOTA_EXHAUSTED_BELOW,
        low: remaining < QUOTA_LOW_BELOW
      }
    })
  }
}

export function quotaGroupForModel(usage, modelId) {
  if (!usage?.ok) return null
  const id = String(modelId || '').toLowerCase()
  const isThirdParty = /^(claude|gpt|o\d)/.test(id)
  return usage.groups.find((g) => (isThirdParty ? /claude|gpt/i : /gemini/i).test(g.name)) || null
}

export function formatResetIn(resetTime, now = Date.now()) {
  const ms = new Date(resetTime).getTime() - now
  if (!Number.isFinite(ms) || ms <= 0) return 'sắp làm mới'
  const mins = Math.ceil(ms / 60000)
  if (mins < 60) return `${mins} phút`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours} giờ ${mins % 60} phút`
  return `${Math.floor(hours / 24)} ngày ${hours % 24} giờ`
}

export function checkModelQuota(usage, modelId, now = Date.now()) {
  const group = quotaGroupForModel(usage, modelId)
  if (!group || !group.exhausted) return { ok: true, group }
  if (group.resetTime && new Date(group.resetTime).getTime() <= now) return { ok: true, group }
  const windowLabel = group.limitingWindow === '5h' ? 'giới hạn 5 giờ' : 'giới hạn tuần'
  const alternatives = usage.groups.filter((g) => g !== group && !g.exhausted).map((g) => g.name)
  return {
    ok: false,
    group,
    alternatives,
    message: `Hết quota Antigravity cho nhóm ${group.name} (${windowLabel}), làm mới sau ${formatResetIn(group.resetTime, now)}.`
      + (alternatives.length ? ` Chuyển sang model nhóm ${alternatives.join(', ')} để chạy tiếp.` : '')
  }
}

// Recognises agy's 429 messages, e.g. "RESOURCE_EXHAUSTED (code 429): Individual quota reached ... Resets in 23m32s."
export function detectQuotaError(text) {
  const raw = String(text || '')
  if (!/RESOURCE_EXHAUSTED|quota reached|usage limit reached|HTTP 429/i.test(raw)) return null
  const reset = raw.match(/Resets in ([0-9hms]+)/i)?.[1] || ''
  const thirdParty = /third-party/i.test(raw)
  return {
    reset,
    message: `Antigravity báo hết quota${thirdParty ? ' cho nhóm Claude/GPT' : ''}${reset ? `, làm mới sau ${reset.replace(/(\d+)h/, '$1 giờ ').replace(/(\d+)m/, '$1 phút ').replace(/(\d+)s/, '').trim()}` : ''}.`
      + (thirdParty ? ' Chuyển sang model Gemini để chạy tiếp.' : ' Đổi nhóm model hoặc chờ quota làm mới.')
  }
}
