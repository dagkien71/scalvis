// Durable backend orchestration state, task scheduling plan, and context-aware BA confidence helpers.
import fs from 'node:fs'
import path from 'node:path'

function orchestratorFilePath(dataDir) {
  return path.join(String(dataDir || '.'), 'orchestrator-state.json')
}

export function readOrchestratorState(dataDir) {
  const file = orchestratorFilePath(dataDir)
  if (!fs.existsSync(file)) return { attemptsByTask: {}, lastPlanAt: '', updatedAt: '' }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      attemptsByTask: parsed?.attemptsByTask && typeof parsed.attemptsByTask === 'object' ? parsed.attemptsByTask : {},
      lastPlanAt: String(parsed?.lastPlanAt || ''),
      updatedAt: String(parsed?.updatedAt || '')
    }
  } catch {
    return { attemptsByTask: {}, lastPlanAt: '', updatedAt: '' }
  }
}

export function writeOrchestratorState(dataDir, next) {
  const file = orchestratorFilePath(dataDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const payload = {
    attemptsByTask: next?.attemptsByTask && typeof next.attemptsByTask === 'object' ? next.attemptsByTask : {},
    lastPlanAt: String(next?.lastPlanAt || ''),
    updatedAt: new Date().toISOString()
  }
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return payload
}

export function recordOrchestratorAttempt(dataDir, taskId, kind = 'resume', note = '') {
  const id = String(taskId || '').trim()
  if (!id) return null
  const st = readOrchestratorState(dataDir)
  const prev = st.attemptsByTask[id] || { resumeCount: 0, fixCount: 0, todoCount: 0, qaCount: 0 }
  const field = kind === 'fix'
    ? 'fixCount'
    : kind === 'qa'
      ? 'qaCount'
      : kind === 'todo'
        ? 'todoCount'
        : 'resumeCount'
  const updatedEntry = {
    ...prev,
    [field]: Number(prev[field] || 0) + 1,
    lastKind: kind,
    lastNote: String(note || '').slice(0, 140),
    updatedAt: new Date().toISOString()
  }
  st.attemptsByTask[id] = updatedEntry
  writeOrchestratorState(dataDir, st)
  return updatedEntry
}

export function resetOrchestratorQaAttempt(dataDir, taskId) {
  const id = String(taskId || '').trim()
  if (!id) return false
  const st = readOrchestratorState(dataDir)
  if (!st.attemptsByTask[id]) return false
  if (!st.attemptsByTask[id].qaCount) return true
  st.attemptsByTask[id] = { ...st.attemptsByTask[id], qaCount: 0, updatedAt: new Date().toISOString() }
  writeOrchestratorState(dataDir, st)
  return true
}

export function resetOrchestratorAttempts(dataDir, taskId) {
  const id = String(taskId || '').trim()
  if (!id) return false
  const st = readOrchestratorState(dataDir)
  if (!st.attemptsByTask[id]) return false
  delete st.attemptsByTask[id]
  writeOrchestratorState(dataDir, st)
  return true
}

export function computeOrchestratorPlan({ tasks = [], config = {}, busyByRole = {}, orchestratorState = {} } = {}) {
  const list = Array.isArray(tasks) ? tasks : []
  const maxQaLoops = Math.max(2, Number(config?.maxQaFailLoops || 2))
  const attempts = orchestratorState?.attemptsByTask || {}

  const sortedPending = [...list]
    .filter((t) => {
      const a = attempts[t.id] || {}
      const resumeCount = Math.max(Number(t.autoResumeCount || 0), Number(a.resumeCount || 0))
      const todoCount = Number(a.todoCount || 0)
      const fixCount = Number(a.fixCount || 0)
      if (t.status === 'todo') return todoCount < 2
      if (t.status === 'in_progress' && t.qaVerdict === 'fail') return fixCount < maxQaLoops
      if (t.status === 'in_progress' && t.qaVerdict !== 'fail') return (resumeCount + todoCount) < 2
      return false
    })
    .sort((a, b) => (Number(a.stackOrder) || 9999) - (Number(b.stackOrder) || 9999))

  const qaQueue = [...list]
    .filter((t) => {
      const a = attempts[t.id] || {}
      return t.status === 'testing' && t.qaVerdict !== 'pass' && Number(a.qaCount || 0) < 2
    })
    .sort((a, b) => (Number(a.stackOrder) || 9999) - (Number(b.stackOrder) || 9999))

  const opsQueue = [...list]
    .filter((t) => (t.status === 'testing' || t.status === 'staging_verified' || t.status === 'done') && t.qaVerdict === 'pass' && !t.discordReacted)
    .sort((a, b) => (Number(a.stackOrder) || 9999) - (Number(b.stackOrder) || 9999))

  const readyToShip = list.filter((t) => t.status === 'testing' && t.qaVerdict === 'pass' && !t.discordReacted)

  const compactItem = (t) => {
    const a = attempts[t.id] || {}
    return {
      id: t.id,
      code: t.code,
      title: t.title,
      status: t.status,
      mode: t.qaVerdict === 'fail' ? 'fix' : (t.status === 'in_progress' ? 'resume' : 'todo'),
      featureCode: t.featureCode || '',
      branchName: t.branchName || '',
      qaVerdict: t.qaVerdict || '',
      resumeCount: Math.max(Number(t.autoResumeCount || 0), Number(a.resumeCount || 0)),
      todoCount: Number(a.todoCount || 0),
      qaCount: Number(a.qaCount || 0),
      fixCount: Number(a.fixCount || 0),
      stagingVerified: Boolean(t.stagingVerified || t.status === 'staging_verified')
    }
  }

  return {
    ok: true,
    busy: busyByRole,
    counts: {
      devTodo: list.filter((t) => t.status === 'todo').length,
      devInterrupted: list.filter((t) => t.status === 'in_progress' && t.qaVerdict !== 'fail').length,
      devQaFail: list.filter((t) => t.status === 'in_progress' && t.qaVerdict === 'fail').length,
      devRunnable: sortedPending.length,
      qaPending: qaQueue.length,
      opsPending: opsQueue.length,
      readyToShip: readyToShip.length
    },
    devNext: sortedPending[0] ? compactItem(sortedPending[0]) : null,
    devQueue: sortedPending.slice(0, 12).map(compactItem),
    qaNext: qaQueue[0] ? compactItem(qaQueue[0]) : null,
    qaQueue: qaQueue.slice(0, 12).map(compactItem),
    opsNext: opsQueue[0] ? compactItem(opsQueue[0]) : null,
    opsQueue: opsQueue.slice(0, 12).map(compactItem)
  }
}

// Evaluates whether an incoming Discord message has enough context by combining
// its own text/attachments with reply-chain parent metadata and existing tasks.
// A short reply like "sửa giúp chị chỗ này" pointing to a parent message is NEVER
// prematurely blocked as vague — it is tagged `needs_parent` so BA traces `replyToUrl`.
export function classifyBaMessageContext(msg, tasks = [], batchMessages = []) {
  if (!msg || typeof msg !== 'object') {
    return { confidence: 'low', hasReplyContext: false, reason: 'Tin nhắn trống' }
  }
  const rawText = String(msg.text || '')
  const cleanWithoutMentions = rawText
    .replace(/^↪[^\n]*\n?/, '')
    .replace(/<@!?\d+>/g, ' ')
    .replace(/@[\p{L}\p{N}._-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  const replyUrl = String(msg.replyToUrl || '').trim()
  const replyId = String(msg.replyToId || '').trim()
  const replyText = String(msg.replyToText || '').trim()
  const replyToAuthor = String(msg.replyTo || '').trim()

  const matchedTask = (tasks || []).find((t) => {
    const du = String(t?.discordUrl || '').trim()
    if (!du) return false
    if (replyUrl && du === replyUrl) return true
    if (replyId && du.endsWith(`/${replyId}`)) return true
    return false
  })

  const siblingParent = replyId
    ? (batchMessages || []).find((m) => String(m?.id || '').endsWith(replyId) || String(m?.messageUrl || '') === replyUrl)
    : null

  const hasReplyParent = Boolean(replyUrl || replyId || replyText || replyToAuthor || matchedTask || siblingParent)
  const parentText = siblingParent?.text || replyText || matchedTask?.description || matchedTask?.title || ''
  const parentHasRichInfo = Boolean(
    matchedTask ||
    (Array.isArray(siblingParent?.images) && siblingParent.images.length > 0) ||
    /https?:\/\/|FEAT-|CR-|TASK-|\//i.test(parentText) ||
    parentText.trim().length >= 25
  )

  const hasOwnImages = Array.isArray(msg.images) && msg.images.length > 0
  const hasOwnStructuredHint = /https?:\/\/|FEAT-\d|CR-\d|TASK-\d|\/[a-z0-9_-]{2,}|figma\.com|md\.is\.community/i.test(rawText)
  const hasOwnDetail = cleanWithoutMentions.length >= 36

  if (matchedTask || (hasReplyParent && parentHasRichInfo)) {
    return {
      confidence: 'high',
      hasReplyContext: true,
      matchedTaskCode: matchedTask?.code || '',
      reason: matchedTask ? `Reply liên kết trực tiếp ${matchedTask.code}` : 'Reply có tin nhắn gốc giàu ngữ cảnh'
    }
  }

  if (hasOwnImages || hasOwnStructuredHint || hasOwnDetail) {
    return {
      confidence: 'high',
      hasReplyContext: hasReplyParent,
      matchedTaskCode: '',
      reason: 'Tin nhắn tự thân có ảnh/link/mô tả cụ thể'
    }
  }

  if (hasReplyParent) {
    return {
      confidence: 'needs_parent',
      hasReplyContext: true,
      matchedTaskCode: '',
      reason: 'Tin nhắn ngắn nhưng ĐANG REPLY tin khác — phải đọc đầy đủ tin gốc (replyToUrl) + ảnh gốc trước khi kết luận thiếu thông tin'
    }
  }

  return {
    confidence: 'low',
    hasReplyContext: false,
    matchedTaskCode: '',
    reason: 'Tin ngắn đứng một mình, không reply tin gốc, không ảnh/link/màn hình — tránh đoán mò, nên log Escalation hỏi lại'
  }
}

const DESKTOP_HEARTBEAT_TTL_MS = 45 * 1000
const desktopHeartbeatsByDir = new Map()

function heartbeatKey(dataDir) {
  return String(dataDir || '__default__').trim() || '__default__'
}

export function markDesktopHeartbeat(dataDir, now = Date.now()) {
  const key = heartbeatKey(dataDir)
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  desktopHeartbeatsByDir.set(key, ts)
  return { ok: true, lastSeenMs: ts, at: new Date(ts).toISOString() }
}

export function clearDesktopHeartbeat(dataDir) {
  desktopHeartbeatsByDir.delete(heartbeatKey(dataDir))
}

export function getDesktopHeartbeatAgeMs(dataDir, now = Date.now()) {
  const ts = desktopHeartbeatsByDir.get(heartbeatKey(dataDir))
  if (!Number.isFinite(ts)) return Infinity
  const cur = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  return Math.max(0, cur - ts)
}

export function isDesktopHeartbeatFresh(dataDir, now = Date.now(), ttlMs = DESKTOP_HEARTBEAT_TTL_MS) {
  return getDesktopHeartbeatAgeMs(dataDir, now) <= Math.max(1000, Number(ttlMs) || DESKTOP_HEARTBEAT_TTL_MS)
}

