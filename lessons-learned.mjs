// Persistent lessons-learned store captured from QA failures & tester rework (🔄)
// and selectively injected (top relevant items only) into Dev / QA prompts.
import fs from 'node:fs'
import path from 'node:path'

const MAX_LESSONS = 60

function lessonsFilePath(dataDir) {
  return path.join(String(dataDir || '.'), 'lessons.json')
}

export function readLessonsStore(dataDir) {
  const file = lessonsFilePath(dataDir)
  if (!fs.existsSync(file)) return { items: [], updatedAt: '' }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      items: Array.isArray(parsed?.items) ? parsed.items : [],
      updatedAt: String(parsed?.updatedAt || '')
    }
  } catch {
    return { items: [], updatedAt: '' }
  }
}

function writeLessonsStore(dataDir, store) {
  const file = lessonsFilePath(dataDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const payload = {
    items: (store.items || []).slice(0, MAX_LESSONS),
    updatedAt: new Date().toISOString()
  }
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return payload
}

function cleanText(raw, maxLen = 180) {
  return String(raw || '')
    .replace(/\[AUTO-PRECHECK FAIL[^\]]*\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function normalizeSig(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^a-z0-9\p{L}]+/gu, ' ')
    .trim()
    .slice(0, 96)
}

export function recordLesson(dataDir, entry = {}) {
  const lessonText = cleanText(entry.lesson || entry.text || entry.notes || '', 220)
  if (!lessonText || lessonText.length < 8) return { saved: false, reason: 'empty' }
  const featureCode = String(entry.featureCode || '').trim().toUpperCase()
  const category = String(entry.category || '').trim()
  const sourceRole = String(entry.sourceRole || entry.role || 'QA').trim().toUpperCase()
  const taskCode = String(entry.taskCode || '').trim()
  const title = cleanText(entry.title || '', 90)
  const targetFiles = Array.isArray(entry.targetFiles) ? entry.targetFiles.map(String).filter(Boolean).slice(0, 6) : []

  const store = readLessonsStore(dataDir)
  const sig = normalizeSig(`${featureCode}|${category}|${lessonText}`)
  const nowIso = new Date().toISOString()
  const existingIdx = store.items.findIndex((it) => normalizeSig(`${it.featureCode || ''}|${it.category || ''}|${it.lesson || ''}`) === sig)

  let item
  if (existingIdx >= 0) {
    const prev = store.items[existingIdx]
    item = {
      ...prev,
      hits: Number(prev.hits || 1) + 1,
      lastSeenAt: nowIso,
      taskCode: taskCode || prev.taskCode || '',
      targetFiles: targetFiles.length ? targetFiles : (prev.targetFiles || [])
    }
    store.items.splice(existingIdx, 1)
    store.items.unshift(item)
  } else {
    item = {
      id: `lesson_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      featureCode,
      category,
      sourceRole,
      taskCode,
      title,
      lesson: lessonText,
      targetFiles,
      hits: 1,
      createdAt: nowIso,
      lastSeenAt: nowIso
    }
    store.items.unshift(item)
  }

  const savedStore = writeLessonsStore(dataDir, store)
  return { saved: true, item, store: savedStore }
}

export function deleteLesson(dataDir, id) {
  const store = readLessonsStore(dataDir)
  const next = store.items.filter((x) => x.id !== id)
  if (next.length === store.items.length) return { deleted: false, store }
  return { deleted: true, store: writeLessonsStore(dataDir, { ...store, items: next }) }
}

function tokenize(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .normalize('NFC')
      .split(/[^a-z0-9\p{L}_-]+/u)
      .filter((w) => w.length >= 3)
  )
}

export function selectRelevantLessons(dataDir, ctx = {}, limit = 4) {
  const store = readLessonsStore(dataDir)
  const items = store.items || []
  if (!items.length || limit <= 0) return []

  const fc = String(ctx.featureCode || '').trim().toUpperCase()
  const cat = String(ctx.category || '').trim().toLowerCase()
  const targetSet = new Set((ctx.targetFiles || []).map((f) => String(f || '').toLowerCase()))
  const queryTokens = tokenize(`${ctx.queryText || ''} ${ctx.title || ''}`)

  const scored = items.map((it, idx) => {
    let score = Math.max(0, 10 - idx * 0.2)
    if (fc && it.featureCode && it.featureCode.toUpperCase() === fc) score += 25
    if (cat && it.category && it.category.toLowerCase() === cat) score += 12
    for (const f of it.targetFiles || []) {
      if (targetSet.has(String(f).toLowerCase())) score += 20
    }
    const itemTokens = tokenize(`${it.title || ''} ${it.lesson || ''}`)
    let overlap = 0
    for (const tok of itemTokens) {
      if (queryTokens.has(tok)) overlap++
    }
    score += Math.min(20, overlap * 4)
    if (Number(it.hits || 1) > 1) score += Math.min(8, Number(it.hits || 1) * 2)
    return { it, score }
  })

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((x) => x.it)
}

export function formatLessonsBlock(lessons) {
  if (!Array.isArray(lessons) || !lessons.length) return ''
  return lessons
    .map((l) => {
      const tags = [l.featureCode, l.category, l.sourceRole].filter(Boolean).join(' · ')
      return `- [${tags || 'Lesson'}${l.taskCode ? ` · ${l.taskCode}` : ''}] ${l.lesson}`
    })
    .join('\n')
}
