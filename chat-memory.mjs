// Conversation transcript + user identity helpers shared by every agent engine/model.

export const DEFAULT_IDENTITY = 'Kien, Kiên'
const MAX_TURNS = 300

export function parseIdentity(raw) {
  const parts = String(raw || DEFAULT_IDENTITY).split(/[,;\n]/).map((s) => s.trim().replace(/^@/, '')).filter(Boolean)
  const list = parts.length ? parts : DEFAULT_IDENTITY.split(',').map((s) => s.trim())
  return { name: list[0], aliases: [...new Set(list)], lower: [...new Set(list.map(lowerNfc).filter((a) => a.length >= 2))] }
}

function lowerNfc(s) {
  return String(s || '').normalize('NFC').toLowerCase().trim()
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Diacritics are significant: "Kiên" must not match "Kiến trúc", so aliases are compared as written.
function namesMe(text, identity) {
  const t = lowerNfc(text)
  if (!t) return false
  return identity.lower.some((a) => new RegExp(`(^|[^\\p{L}\\p{N}])@?${escapeRe(a)}($|[^\\p{L}\\p{N}])`, 'u').test(t))
}

const EVERYONE_RE = /@everyone|@here|\bmọi người\b|\bcả team\b|\bcả nhà\b|\bteam ơi\b|\ball\s*(?:dev|team)\b/i

// Flags who each Discord message is about, so the agent can separate the user's own tasks from other people's.
export function annotateMessagesForMe(messages, identity) {
  for (const m of messages || []) {
    m.fromMe = namesMe(m.author, identity)
    const mentionNames = Array.isArray(m.mentionNames) ? m.mentionNames : []
    m.mentionsMe = !m.fromMe && (Boolean(m.mentioned) || mentionNames.some((n) => namesMe(n, identity)) || namesMe(m.text, identity))
    m.replyToMe = !m.fromMe && Boolean(m.replyTo) && namesMe(m.replyTo, identity)
    m.toEveryone = !m.fromMe && EVERYONE_RE.test(String(m.text || ''))
    delete m.mentioned
  }
  return messages
}

export function identityRule(identity, { multiPerson = false } = {}) {
  const who = identity.aliases.join(' / ')
  return [
    `[USER IDENTITY] The user you work for is "${identity.name}" (also written ${who}). "tôi", "mình", "me" in requests = ${identity.name}.`,
    'In multi-person Discord channels (e.g. #scalably-dev3) a message is the user\'s task ONLY if it has mentionsMe / replyToMe / toEveryone = true, or clearly continues a thread with the user. Tasks addressed to other people (e.g. @Hoàng, @Tâm) are NOT the user\'s: never list them as the user\'s tasks — at most mention them briefly as "FYI người khác". Messages with fromMe = true are the user\'s own words/progress, not assignments.',
    'In a 1:1 DM, messages from the other person are directed at the user.',
    multiPerson ? 'This read targets a MULTI-PERSON channel: apply the rule above strictly.' : ''
  ].filter(Boolean).join('\n')
}

export function appendTurns(store, turns) {
  const list = Array.isArray(store?.turns) ? store.turns : []
  for (const t of turns) {
    const text = String(t.text || '').trim()
    if (text) list.push({ role: t.role === 'user' ? 'user' : 'assistant', text: text.slice(0, 12000), engine: t.engine || '', model: t.model || '', at: t.at || new Date().toISOString() })
  }
  return { ...(store || {}), turns: list.slice(-MAX_TURNS) }
}

function clip(text, max) {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.7)
  return `${text.slice(0, head)}\n…[rút gọn]…\n${text.slice(-(max - head))}`
}

const DETAILS_SPLIT_RE = /\r?\n[ \t]*---DETAILS---[ \t]*\r?\n/i

// Newest turns first until the budget runs out, then printed oldest → newest.
// Older turns automatically compress anything below ---DETAILS--- so the AI keeps
// key decisions/task codes/commits without burning tokens on old verbose logs.
export function formatTranscript(turns, { maxChars = 9000, maxTurnChars = 1800, keepDetailsForRecent = 4 } = {}) {
  const list = turns || []
  const picked = []
  let used = 0
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i]
    let rawBody = String(t.text || '')
    const isOld = i < list.length - keepDetailsForRecent
    if (isOld && DETAILS_SPLIT_RE.test(rawBody)) {
      const [summary] = rawBody.split(DETAILS_SPLIT_RE)
      rawBody = `${summary.trim()}\n[chi tiết kỹ thuật đã nén]`
    }
    const body = clip(rawBody, maxTurnChars)
    const who = t.role === 'user' ? 'USER' : `SCALVIS${t.model ? ` (${t.engine || 'agent'} · ${t.model})` : ''}`
    const line = `${who}: ${body}`
    if (used + line.length > maxChars && picked.length) break
    picked.unshift(line)
    used += line.length
  }
  return { text: picked.join('\n\n'), shown: picked.length, total: list.length }
}

// Resuming a CLI session is only safe when it was created by the same engine and model,
// AND has not grown past the turn/token ceiling (prevents 1M+ token runaway contexts).
export const DEFAULT_MAX_SESSION_TURNS = 14
export const DEFAULT_MAX_SESSION_INPUT_TOKENS = 180000

export function canResume(
  session,
  {
    conversationId,
    engine,
    model,
    maxTurns = DEFAULT_MAX_SESSION_TURNS,
    maxInputTokens = DEFAULT_MAX_SESSION_INPUT_TOKENS
  }
) {
  if (!conversationId || session?.conversationId !== conversationId) return false
  if (session.engine !== engine || session.model !== model) return false
  if (maxTurns > 0 && Number(session.turnCount || 0) >= maxTurns) return false
  if (maxInputTokens > 0 && Number(session.lastInputTokens || 0) >= maxInputTokens) return false
  return true
}
