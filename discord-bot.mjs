// Official Discord Bot integration: REST history reads + Gateway (WebSocket) real-time MESSAGE_CREATE events.
// A bot can only read server channels it was invited to; personal DMs between users stay on the headless reader.
import { EventEmitter } from 'node:events'

const API_BASE = process.env.DISCORD_API_BASE || 'https://discord.com/api/v10'
const GATEWAY_URL = process.env.DISCORD_GATEWAY_URL || 'wss://gateway.discord.gg/?v=10&encoding=json'
const USER_AGENT = 'DiscordBot (https://scalably.com, 1.0) SCALVIS'

const INTENT_GUILDS = 1 << 0
const INTENT_GUILD_MESSAGES = 1 << 9
const INTENT_GUILD_MESSAGE_REACTIONS = 1 << 10
const INTENT_DIRECT_MESSAGES = 1 << 12
const INTENT_DIRECT_MESSAGE_REACTIONS = 1 << 13
const INTENT_MESSAGE_CONTENT = 1 << 15
export const BOT_INTENTS =
  INTENT_GUILDS |
  INTENT_GUILD_MESSAGES |
  INTENT_GUILD_MESSAGE_REACTIONS |
  INTENT_DIRECT_MESSAGES |
  INTENT_DIRECT_MESSAGE_REACTIONS |
  INTENT_MESSAGE_CONTENT

export function parseDiscordChannelUrl(url) {
  const m = String(url || '').match(/discord(?:app)?\.com\/channels\/(@me|\d+)\/(\d+)/i)
  if (!m) return null
  return { guildId: m[1] === '@me' ? '' : m[1], channelId: m[2], isDm: m[1] === '@me' }
}

export function parseDiscordMessageUrl(url) {
  const m = String(url || '').match(/discord(?:app)?\.com\/channels\/(@me|\d+)\/(\d+)\/(\d+)/i)
  if (!m) return null
  return { guildId: m[1] === '@me' ? '' : m[1], channelId: m[2], messageId: m[3], isDm: m[1] === '@me' }
}

export function classifyReactionEmoji(rawName) {
  const raw = String(rawName || '').trim()
  const lower = raw.toLowerCase()
  if (!raw) return 'other'
  if (/^(✅|✔|✔️|☑️|white_check_mark|heavy_check_mark|ballot_box_with_check|check_mark|green_check|done|ok_check)$/i.test(raw) || lower.includes('check_mark')) {
    return 'check'
  }
  if (/^(🔄|🔁|🔂|❌|arrows_counterclockwise|repeat|repeat_one|x|rework|redo|retry)$/i.test(raw) || lower.includes('counterclockwise') || lower.includes('rework')) {
    return 'rework'
  }
  if (/^(😇|innocent)$/i.test(raw)) {
    return 'dev_done'
  }
  if (/^(❤️|❤|♥️|heart)$/i.test(raw)) {
    return 'ack'
  }
  return 'other'
}

export function isTrivialDiscordChatter(msg) {
  if (!msg || typeof msg !== 'object') return false
  if (Array.isArray(msg.images) && msg.images.length > 0) return false
  const isReply = Boolean(msg.replyTo || msg.replyToUrl || msg.replyToId)
  const raw = String(msg.text || '').trim()
  if (!raw) return !isReply
  if (/https?:\/\/|\[file:|\[embed:/i.test(raw)) return false
  if (/\b(?:FEAT|CR|REQ|TASK|BUG|PR)[-_]?\d+/i.test(raw)) return false
  // Strip emoji, punctuation, extra whitespace
  const stripped = raw
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replace(/[.,!?~…:;'"`()[\]{}\-–—_/*+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
  const pureCourtesyRe = /^(?:thanks|thank you|thank|tks|thx|ty|cảm ơn|cam on|cám ơn|haha+|hihi+|hehe+|huhu+|lol|lmao)(?:\s+(?:nha|nhé|nhe|ạ|a|ah|à|ơi|oi|anh|chị|chi|c|e|em|bạn|ban|bác|bac|sếp|sep|bro|nhiều|nhieu|nhaaa|nhéeee|lắm|lam|quá|qua|rất|rat|luôn|luon|nha\s+chị|nha\s+anh|nha\s+em|nhé\s+chị|nhé\s+anh|nhé\s+em))*$/i
  if (isReply) {
    // On replies, keep meaningful short confirmations like "ok" / "yes" / "được",
    // and drop ONLY pure gratitude / laugh / emoji-only acks (0 tokens).
    if (!stripped) return true
    return stripped.length <= 36 && pureCourtesyRe.test(stripped)
  }
  if (!stripped) return true // Pure emoji / punctuation
  if (stripped.length > 36) return false
  const ackRe = /^(?:ok+|oke+|okie+|oki+|okela|okay|kk+|k|yes|yep|yup|yeah|ya|no|nope|nah|uh|uhm|um|ừm?|ờ|ồ|à|ạ|dạ|da|vâng|vang|được|duoc|dc|đc|rồi|roi|xong|good|nice|great|cool|awesome|chuẩn|chuan|tuyệt|tuyet|ngon|thanks|thank you|thank|tks|thx|ty|cảm ơn|cam on|cám ơn|haha+|hihi+|hehe+|huhu+|lol|lmao|hi+|hello|hey+|chào|chao|morning|good morning|bye+|pp|see ya|noted|got it|roger|copy)(?:\s+(?:nha|nhé|nhe|ạ|a|ah|à|ơi|oi|anh|chị|chi|c|e|em|bạn|ban|bác|bac|sếp|sep|bro|nhiều|nhieu|nhaaa|nhéeee|vâng|vang|ok+|oke+|dạ|da|rồi|roi|luôn|luon|nha\s+chị|nha\s+anh|nha\s+em|nhé\s+chị|nhé\s+anh|nhé\s+em))*$/i
  return ackRe.test(stripped)
}

export function normalizeDiscordMessage(m) {
  const author = m.member?.nick || m.author?.global_name || m.author?.username || 'Unknown'
  const parts = [String(m.content || '').trim()]
  for (const a of m.attachments || []) parts.push(`[file: ${a.filename}]`)
  for (const e of m.embeds || []) {
    const t = [e.title, e.description].filter(Boolean).join(' — ')
    if (t) parts.push(`[embed: ${t}]`)
  }
  const ref = m.referenced_message
  const refId = String(ref?.id || m.message_reference?.message_id || '')
  const channelId = String(m.channel_id || '')
  const guildId = String(m.guild_id || '')
  const id = String(m.id || '')
  const baseChan = channelId ? `https://discord.com/channels/${guildId || '@me'}/${channelId}` : ''
  const messageUrl = baseChan && id ? `${baseChan}/${id}` : ''
  const replyToUrl = baseChan && refId ? `${baseChan}/${refId}` : ''
  const text = parts.filter(Boolean).join('\n')
  return {
    id,
    channelId,
    guildId,
    messageUrl,
    author,
    isBot: Boolean(m.author?.bot),
    time: m.timestamp || '',
    text: ref ? `↪ ${ref.author?.global_name || ref.author?.username || ''}: ${String(ref.content || '').slice(0, 80)}\n${text}` : text,
    replyTo: ref ? ref.member?.nick || ref.author?.global_name || ref.author?.username || '' : '',
    replyToId: refId,
    replyToUrl,
    replyToText: ref ? String(ref.content || '').slice(0, 200) : '',
    mentionNames: (m.mentions || []).flatMap((u) => [u.global_name, u.username, u.member?.nick]).filter(Boolean),
    images: (m.attachments || [])
      .filter((a) => /^image\//.test(a.content_type || '') || /\.(png|jpe?g|gif|webp)$/i.test(a.filename || ''))
      .map((a) => a.url)
      .filter(Boolean)
      .slice(0, 6)
  }
}

function describeHttpError(status, body) {
  if (status === 401) return 'Bot token không hợp lệ (401). Kiểm tra lại token trong Discord Developer Portal.'
  if (status === 403) return 'Bot chưa có quyền đọc kênh này (403). Mời bot vào server và cấp quyền View Channel + Read Message History.'
  if (status === 404) return 'Không tìm thấy kênh (404) — kiểm tra link kênh trong contact.'
  if (status === 429) return `Discord rate limit, thử lại sau ${Math.ceil(Number(body?.retry_after || 1))}s.`
  return `Discord API lỗi ${status}${body?.message ? `: ${body.message}` : ''}`
}

async function discordFetch(token, pathName, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`${API_BASE}${pathName}`, {
      headers: { Authorization: `Bot ${token}`, 'User-Agent': USER_AGENT },
      signal: ctrl.signal
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) return { ok: false, status: res.status, error: describeHttpError(res.status, body) }
    return { ok: true, status: res.status, body }
  } catch (err) {
    return { ok: false, status: 0, error: err?.name === 'AbortError' ? 'Discord API timeout.' : `Không kết nối được Discord API: ${err.message}` }
  } finally {
    clearTimeout(timer)
  }
}

export async function verifyBotToken(token, opts) {
  if (!token) return { ok: false, error: 'Chưa nhập bot token.' }
  const out = await discordFetch(token, '/users/@me', opts)
  if (!out.ok) return out
  return { ok: true, user: { id: out.body.id, username: out.body.username, isBot: Boolean(out.body.bot) } }
}

export async function fetchChannelMessages({ token, channelId, limit = 25, fetchImpl }) {
  const n = Math.min(100, Math.max(1, Number(limit) || 25))
  const [msgs, channel] = await Promise.all([
    discordFetch(token, `/channels/${channelId}/messages?limit=${n}`, { fetchImpl }),
    discordFetch(token, `/channels/${channelId}`, { fetchImpl })
  ])
  if (!msgs.ok) return { ok: false, status: msgs.status, error: msgs.error }
  const messages = (Array.isArray(msgs.body) ? msgs.body : []).map(normalizeDiscordMessage).reverse()
  return { ok: true, channelName: channel.ok ? channel.body?.name || '' : '', messages }
}

export async function fetchReactionUsers({ token, channelId, messageId, emoji, limit = 25, fetchImpl } = {}) {
  if (!token || !channelId || !messageId || !emoji) return { ok: false, userIds: [], users: [] }
  const n = Math.min(100, Math.max(1, Number(limit) || 25))
  const res = await discordFetch(token, `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}?limit=${n}`, { fetchImpl })
  if (!res.ok) return { ok: false, status: res.status, error: res.error, userIds: [], users: [] }
  const users = Array.isArray(res.body) ? res.body : []
  return {
    ok: true,
    userIds: users.map((u) => String(u?.id || '').trim()).filter(Boolean),
    users: users.map((u) => ({
      id: String(u?.id || ''),
      username: String(u?.username || ''),
      globalName: String(u?.global_name || ''),
      bot: Boolean(u?.bot)
    }))
  }
}

export async function fetchMessageReactions({ token, channelId, messageId, allowedUserIds = [], allowedNames = [], fetchImpl }) {
  if (!token || !channelId || !messageId) return { ok: false, error: 'Missing token, channelId, or messageId' }
  const res = await discordFetch(token, `/channels/${channelId}/messages/${messageId}`, { fetchImpl })
  if (!res.ok) return { ok: false, status: res.status, error: res.error }
  const rawReactions = Array.isArray(res.body?.reactions) ? res.body.reactions : []
  const reactions = rawReactions.map((r) => {
    const name = String(r?.emoji?.name || '')
    const id = r?.emoji?.id ? String(r.emoji.id) : ''
    return {
      name,
      id,
      apiEmoji: id ? `${name}:${id}` : name,
      count: Number(r?.count || 0),
      kind: classifyReactionEmoji(name)
    }
  })

  const allowSet = new Set((Array.isArray(allowedUserIds) ? allowedUserIds : []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))
  const allowNameList = (Array.isArray(allowedNames) ? allowedNames : [])
    .map((s) => String(s || '').trim().toLowerCase().normalize('NFC').replace(/^@/, ''))
    .filter(Boolean)
  let checkAuthorized = reactions.some((r) => r.kind === 'check' && r.count > 0)
  let reworkAuthorized = reactions.some((r) => r.kind === 'rework' && r.count > 0)

  const matchUser = (u) => {
    const uid = String(u?.id || '').trim().toLowerCase()
    if (uid && allowSet.has(uid)) return true
    if (!allowNameList.length) return false
    const candidates = [u?.username, u?.globalName, u?.global_name]
      .map((s) => String(s || '').trim().toLowerCase().normalize('NFC').replace(/^@/, ''))
      .filter(Boolean)
    return candidates.some((c) => allowNameList.some((n) => c === n || c.includes(n)))
  }

  if ((allowSet.size > 0 || allowNameList.length > 0) && (checkAuthorized || reworkAuthorized)) {
    const verifyKind = async (kind) => {
      const candidates = reactions.filter((r) => r.kind === kind && r.count > 0)
      if (!candidates.length) return false
      for (const c of candidates) {
        const uRes = await fetchReactionUsers({ token, channelId, messageId, emoji: c.apiEmoji, fetchImpl })
        if (uRes.ok && ((uRes.users || []).some(matchUser) || (uRes.userIds || []).some((uid) => allowSet.has(uid.toLowerCase())))) {
          return true
        }
      }
      return false
    }
    if (checkAuthorized) checkAuthorized = await verifyKind('check')
    if (reworkAuthorized) reworkAuthorized = await verifyKind('rework')
  }

  return {
    ok: true,
    messageId: String(messageId),
    channelId: String(channelId),
    reactions,
    hasCheck: checkAuthorized,
    hasRework: reworkAuthorized,
    hasDevDone: reactions.some((r) => r.kind === 'dev_done' && r.count > 0),
    hasAck: reactions.some((r) => r.kind === 'ack' && r.count > 0)
  }
}

export function messageAnchor(m) {
  return m ? `${m.time || ''} | ${m.author || 'User'}: ${String(m.text || '').slice(0, 90)}` : ''
}

// Minimal Gateway client: identify, heartbeat, resume and reconnect with backoff.
export class DiscordGateway extends EventEmitter {
  constructor({ token, intents = BOT_INTENTS, WebSocketImpl = globalThis.WebSocket } = {}) {
    super()
    this.token = token
    this.intents = intents
    this.WebSocketImpl = WebSocketImpl
    this.ws = null
    this.seq = null
    this.sessionId = ''
    this.resumeUrl = ''
    this.heartbeatTimer = null
    this.reconnectTimer = null
    this.backoffMs = 2000
    this.stopped = true
    this.awaitingAck = false
    this.state = 'idle'
    this.user = null
    this.error = ''
    this.connectedAt = ''
  }

  status() {
    return { state: this.state, user: this.user, error: this.error, connectedAt: this.connectedAt }
  }

  start() {
    if (!this.WebSocketImpl) {
      this.setState('error', 'Runtime không hỗ trợ WebSocket (cần Node 22+).')
      return
    }
    this.stopped = false
    this.connect(false)
  }

  stop() {
    this.stopped = true
    clearTimeout(this.reconnectTimer)
    this.clearHeartbeat()
    this.detachSocket(1000)
    this.setState('idle')
  }

  setState(state, error = '') {
    this.state = state
    this.error = error
    this.emit('status', this.status())
  }

  send(payload) {
    try { this.ws?.send(JSON.stringify(payload)) } catch { }
  }

  clearHeartbeat() {
    clearInterval(this.heartbeatTimer)
    clearTimeout(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  connect(resume) {
    this.clearHeartbeat()
    const url = resume && this.resumeUrl ? `${this.resumeUrl}/?v=10&encoding=json` : GATEWAY_URL
    this.setState('connecting')
    const ws = new this.WebSocketImpl(url)
    this.ws = ws
    ws.onmessage = (ev) => { if (this.ws === ws) this.onPayload(ev.data, resume) }
    ws.onclose = (ev) => { if (this.ws === ws) this.onClose(ev.code) }
    ws.onerror = () => { }
  }

  onPayload(data, resume) {
    let p
    try { p = JSON.parse(typeof data === 'string' ? data : data.toString()) } catch { return }
    if (p.s != null) this.seq = p.s
    switch (p.op) {
      case 10: {
        const interval = p.d.heartbeat_interval
        this.awaitingAck = false
        this.heartbeatTimer = setTimeout(() => {
          this.heartbeat()
          this.heartbeatTimer = setInterval(() => this.heartbeat(), interval)
        }, Math.floor(interval * Math.random()))
        if (resume && this.sessionId) {
          this.send({ op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.seq } })
        } else {
          this.send({ op: 2, d: { token: this.token, intents: this.intents, properties: { os: 'windows', browser: 'scalvis', device: 'scalvis' } } })
        }
        break
      }
      case 11:
        this.awaitingAck = false
        break
      case 1:
        this.heartbeat()
        break
      case 7:
        this.reconnect(true)
        break
      case 9:
        this.sessionId = p.d ? this.sessionId : ''
        setTimeout(() => this.reconnect(Boolean(p.d)), 1000 + Math.random() * 4000)
        break
      case 0:
        this.onDispatch(p.t, p.d)
        break
    }
  }

  onDispatch(type, d) {
    if (type === 'READY') {
      this.sessionId = d.session_id
      this.resumeUrl = d.resume_gateway_url || ''
      this.user = { id: d.user?.id, username: d.user?.username }
      this.backoffMs = 2000
      this.connectedAt = new Date().toISOString()
      this.setState('ready')
    } else if (type === 'RESUMED') {
      this.backoffMs = 2000
      this.setState('ready')
    } else if (type === 'MESSAGE_CREATE' || type === 'MESSAGE_UPDATE') {
      if (!d?.id || (type === 'MESSAGE_UPDATE' && d.content === undefined)) return
      this.emit('message', { ...normalizeDiscordMessage(d), edited: type === 'MESSAGE_UPDATE' })
    } else if (type === 'MESSAGE_REACTION_ADD' || type === 'MESSAGE_REACTION_REMOVE') {
      if (!d?.message_id || !d?.channel_id) return
      const emojiName = String(d.emoji?.name || '')
      const memberName = d.member?.nick || d.member?.user?.global_name || d.member?.user?.username || ''
      this.emit('reaction', {
        action: type === 'MESSAGE_REACTION_ADD' ? 'add' : 'remove',
        channelId: String(d.channel_id),
        guildId: String(d.guild_id || ''),
        messageId: String(d.message_id),
        userId: String(d.user_id || ''),
        memberName,
        emojiName,
        kind: classifyReactionEmoji(emojiName)
      })
    }
  }

  heartbeat() {
    if (this.awaitingAck) {
      // Zombied connection: no ACK since the last heartbeat.
      this.reconnect(true)
      return
    }
    this.awaitingAck = true
    this.send({ op: 1, d: this.seq })
  }

  detachSocket(code) {
    const ws = this.ws
    this.ws = null
    if (!ws) return
    ws.onclose = null
    ws.onmessage = null
    try { ws.close(code) } catch { }
  }

  reconnect(resume) {
    this.clearHeartbeat()
    this.detachSocket(4000)
    if (!this.stopped) this.connect(resume)
  }

  onClose(code) {
    this.clearHeartbeat()
    if (this.stopped) return
    const fatal = {
      4004: 'Bot token không hợp lệ (Gateway 4004).',
      4010: 'Shard không hợp lệ (4010).',
      4011: 'Bot cần sharding (4011).',
      4012: 'Gateway version không hợp lệ (4012).',
      4013: 'Intents không hợp lệ (4013).',
      4014: 'Chưa bật "Message Content Intent" cho bot trong Discord Developer Portal → Bot → Privileged Gateway Intents (4014).'
    }[code]
    if (fatal) {
      this.stopped = true
      this.setState('error', fatal)
      return
    }
    const canResume = ![4007, 4009].includes(code) && Boolean(this.sessionId)
    if (!canResume) {
      this.sessionId = ''
      this.seq = null
    }
    this.setState('reconnecting', `Mất kết nối Gateway (${code}), thử lại sau ${Math.round(this.backoffMs / 1000)}s.`)
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      if (!this.stopped) this.connect(canResume)
    }, this.backoffMs)
    this.backoffMs = Math.min(60000, this.backoffMs * 2)
  }
}
