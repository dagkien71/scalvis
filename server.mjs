import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_CONFIG_PATH = path.join(__dirname, 'data', 'config.json')
const PUBLIC_DIR = path.join(__dirname, 'public')
const DEFAULT_PORT = Number(process.env.HUB_PORT || 4888)
const HOST = '127.0.0.1'

let activeDataDir = path.join(__dirname, 'data')
let activeConfigPath = DEFAULT_CONFIG_PATH
let openExternalHook = null
let pickFolderHook = null
let pickFileHook = null
let headlessHooks = null
let actualBaseUrl = `http://${HOST}:${DEFAULT_PORT}`

const activeProcesses = new Map()
const stoppedRunIds = new Set()

function markRunStopped(runId) {
  if (!runId) return
  stoppedRunIds.add(runId)
  setTimeout(() => stoppedRunIds.delete(runId), 120000).unref?.()
}

function getTasksFilePath() {
  return path.join(activeDataDir, 'tasks.json')
}

function getTaskShotsDir() {
  return path.join(activeDataDir, 'task-shots')
}

function readTasksStore() {
  const file = getTasksFilePath()
  if (!fs.existsSync(file)) {
    return { sourceTitle: '', sourceRef: '', figmaUrl: '', updatedAt: '', tasks: [] }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const shotsDir = getTaskShotsDir()
    const tasks = Array.isArray(parsed.tasks)
      ? parsed.tasks.map((t, idx) => attachScreenshotMeta(t, idx, shotsDir))
      : []
    return { ...parsed, tasks }
  } catch {
    return { sourceTitle: '', sourceRef: '', figmaUrl: '', updatedAt: '', tasks: [] }
  }
}

function attachScreenshotMeta(task, idx, shotsDir) {
  const safeFile = task?.screenshotFile ? path.basename(String(task.screenshotFile)) : ''
  const shotPath = safeFile ? path.join(shotsDir, safeFile) : ''
  const hasShot = Boolean(safeFile && fs.existsSync(shotPath) && fs.statSync(shotPath).size > 0)
  let mtime = 0
  if (hasShot) {
    try { mtime = Math.floor(fs.statSync(shotPath).mtimeMs) } catch { mtime = Date.now() }
  }
  return {
    id: task?.id || `task_${Date.now()}_${idx + 1}`,
    code: task?.code || `TASK-${String(idx + 1).padStart(2, '0')}`,
    title: String(task?.title || 'Untitled Task'),
    category: String(task?.category || 'General'),
    priority: ['high', 'medium', 'low'].includes(String(task?.priority || '').toLowerCase())
      ? String(task.priority).toLowerCase()
      : 'medium',
    status: ['todo', 'in_progress', 'done'].includes(task?.status) ? task.status : 'todo',
    description: String(task?.description || ''),
    acceptanceCriteria: Array.isArray(task?.acceptanceCriteria) ? task.acceptanceCriteria.map(String).filter(Boolean) : [],
    targetFiles: Array.isArray(task?.targetFiles) ? task.targetFiles.map(String).filter(Boolean) : [],
    figmaUrl: String(task?.figmaUrl || ''),
    screenshotFile: hasShot ? safeFile : '',
    screenshotUrl: hasShot ? `/api/tasks/shots/${encodeURIComponent(safeFile)}?v=${mtime}` : '',
    screenshotAbsolutePath: hasShot ? shotPath : '',
    createdAt: task?.createdAt || new Date().toISOString(),
    updatedAt: task?.updatedAt || new Date().toISOString()
  }
}

function writeTasksStore(nextStore) {
  fs.mkdirSync(activeDataDir, { recursive: true })
  const shotsDir = getTaskShotsDir()
  fs.mkdirSync(shotsDir, { recursive: true })
  const normalized = {
    sourceTitle: String(nextStore.sourceTitle || ''),
    sourceRef: String(nextStore.sourceRef || ''),
    figmaUrl: String(nextStore.figmaUrl || ''),
    updatedAt: new Date().toISOString(),
    tasks: (nextStore.tasks || []).map((t, idx) => attachScreenshotMeta(t, idx, shotsDir))
  }
  fs.writeFileSync(getTasksFilePath(), JSON.stringify(normalized, null, 2), 'utf8')
  return normalized
}

function getKnowledgeFilePath() {
  return path.join(activeDataDir, 'knowledge.json')
}

function readKnowledgeStore() {
  const file = getKnowledgeFilePath()
  if (!fs.existsSync(file)) {
    return { lastConversationId: '', resources: {} }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      lastConversationId: String(parsed?.lastConversationId || ''),
      resources: parsed?.resources && typeof parsed.resources === 'object' ? parsed.resources : {}
    }
  } catch {
    return { lastConversationId: '', resources: {} }
  }
}

function writeKnowledgeStore(next) {
  fs.mkdirSync(activeDataDir, { recursive: true })
  const normalized = {
    lastConversationId: String(next?.lastConversationId || ''),
    resources: next?.resources && typeof next.resources === 'object' ? next.resources : {}
  }
  fs.writeFileSync(getKnowledgeFilePath(), JSON.stringify(normalized, null, 2), 'utf8')
  return normalized
}

function upsertKnowledgeEntry(key, patch) {
  if (!key) return readKnowledgeStore()
  const store = readKnowledgeStore()
  const prev = store.resources[key] || {}
  store.resources[key] = {
    ...prev,
    ...patch,
    key,
    lastReadAt: patch.lastReadAt || new Date().toISOString()
  }
  return writeKnowledgeStore(store)
}

function resolveFastModel(config, fallback) {
  if (config?.fastModel) return config.fastModel
  const base = String(fallback || config?.defaultModel || 'gemini-4-hydrogen-high')
  if (base.endsWith('-low')) return base
  if (base.startsWith('gemini-4-hydrogen')) return 'gemini-4-hydrogen-low'
  if (base.startsWith('gemini-4-neon')) return 'gemini-4-neon-low'
  if (base.startsWith('gemini-helium')) return 'gemini-helium-low'
  if (base.startsWith('gemini-4-carbon')) return 'gemini-4-carbon-low'
  return 'gemini-4-hydrogen-low'
}

function parseMarkdownIntoTasks(markdown, defaults = {}) {
  const lines = String(markdown || '').split(/\r?\n/)
  const tasks = []
  let currentSection = ''
  let currentTask = null

  const pushCurrent = () => {
    if (!currentTask) return
    const desc = currentTask.descLines.join('\n').trim()
    if (currentTask.title) {
      tasks.push({
        id: `task_${Date.now()}_${tasks.length + 1}`,
        code: `TASK-${String(tasks.length + 1).padStart(2, '0')}`,
        title: currentTask.title,
        category: currentTask.category || 'Feature',
        priority: currentTask.priority || 'medium',
        status: currentTask.done ? 'done' : 'todo',
        description: desc,
        acceptanceCriteria: currentTask.criteria,
        targetFiles: currentTask.files,
        figmaUrl: currentTask.figmaUrl || defaults.figmaUrl || '',
        screenshotFile: ''
      })
    }
    currentTask = null
  }

  const extractMetaFromLine = (text, target) => {
    const figMatch = text.match(/https:\/\/(?:www\.)?figma\.com\/[^\s)\]]+/i)
    if (figMatch && !target.figmaUrl) target.figmaUrl = figMatch[0]
    const fileMatches = text.match(/`([^`\s]+\.[a-zA-Z0-9]{1,5})`/g) || []
    for (const m of fileMatches) {
      const cleaned = m.slice(1, -1)
      if (!target.files.includes(cleaned)) target.files.push(cleaned)
    }
    if (/\b(p0|high|urgent|critical)\b/i.test(text)) target.priority = 'high'
    else if (/\b(p2|low|minor)\b/i.test(text)) target.priority = 'low'
  }

  for (const raw of lines) {
    const line = raw.trimEnd()
    const trimmed = line.trim()
    if (!trimmed) continue

    const h2 = trimmed.match(/^##\s+(.+)$/)
    if (h2) {
      pushCurrent()
      currentSection = h2[1].replace(/^\d+[\.\)]\s*/, '').trim()
      continue
    }

    const h3 = trimmed.match(/^###\s+(.+)$/)
    if (h3) {
      pushCurrent()
      const title = h3[1].replace(/^[-*]\s*/, '').trim()
      currentTask = {
        title,
        category: currentSection || 'Feature',
        priority: 'medium',
        done: false,
        descLines: [],
        criteria: [],
        files: [],
        figmaUrl: defaults.figmaUrl || ''
      }
      extractMetaFromLine(title, currentTask)
      continue
    }

    const checkMatch = trimmed.match(/^[-*]\s+\[([ xX])\]\s+(.+)$/)
    const numberedMatch = trimmed.match(/^(\d+)[\.\)]\s+(.+)$/)
    if (checkMatch || (numberedMatch && !currentTask)) {
      const isDone = checkMatch ? checkMatch[1].toLowerCase() === 'x' : false
      const text = (checkMatch ? checkMatch[2] : numberedMatch[2]).trim()
      if (currentTask && checkMatch && currentTask.criteria.length < 8) {
        currentTask.criteria.push(text)
        extractMetaFromLine(text, currentTask)
      } else {
        pushCurrent()
        currentTask = {
          title: text.slice(0, 140),
          category: currentSection || 'Task',
          priority: 'medium',
          done: isDone,
          descLines: text.length > 140 ? [text] : [],
          criteria: [],
          files: [],
          figmaUrl: defaults.figmaUrl || ''
        }
        extractMetaFromLine(text, currentTask)
      }
      continue
    }

    const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/)
    if (bulletMatch) {
      const itemText = bulletMatch[1].trim()
      if (currentTask) {
        currentTask.criteria.push(itemText)
        extractMetaFromLine(itemText, currentTask)
      } else {
        currentTask = {
          title: itemText.slice(0, 140),
          category: currentSection || 'Task',
          priority: 'medium',
          done: false,
          descLines: [],
          criteria: [],
          files: [],
          figmaUrl: defaults.figmaUrl || ''
        }
        extractMetaFromLine(itemText, currentTask)
      }
      continue
    }

    if (currentTask) {
      currentTask.descLines.push(trimmed)
      extractMetaFromLine(trimmed, currentTask)
    } else if (currentSection) {
      currentTask = {
        title: currentSection,
        category: 'Spec',
        priority: 'medium',
        done: false,
        descLines: [trimmed],
        criteria: [],
        files: [],
        figmaUrl: defaults.figmaUrl || ''
      }
      extractMetaFromLine(trimmed, currentTask)
    }
  }

  pushCurrent()

  if (tasks.length === 0 && String(markdown || '').trim()) {
    const firstLine = String(markdown).trim().split(/\r?\n/)[0].replace(/^#+\s*/, '').slice(0, 120)
    tasks.push({
      id: `task_${Date.now()}_1`,
      code: 'TASK-01',
      title: firstLine || defaults.sourceTitle || 'Implement MD Spec',
      category: 'Spec',
      priority: 'medium',
      status: 'todo',
      description: String(markdown).trim().slice(0, 800),
      acceptanceCriteria: [],
      targetFiles: [],
      figmaUrl: defaults.figmaUrl || '',
      screenshotFile: ''
    })
  }

  return tasks
}

function resolveAgyExe(configured) {
  const candidates = [
    configured,
    process.env.ANTIGRAVITY_AGENTAPI_EXE,
    path.join(os.homedir(), '.gemini', 'bin', 'agy.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'antigravity', 'agy.exe')
  ].filter(Boolean)
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return process.platform === 'win32' ? 'agy.exe' : 'agy'
}

function resolveWorkspacePath(configured) {
  if (configured && fs.existsSync(configured)) return configured
  const home = os.homedir()
  const candidates = [
    path.join(home, 'GitHub', 'scalably', 'scalably-membership-web'),
    path.join(home, 'Documents', 'GitHub', 'scalably', 'scalably-membership-web'),
    path.join(home, 'Projects', 'scalably-membership-web'),
    path.join(home, 'scalably-membership-web')
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return ''
}

function ensureUserConfig() {
  if (!fs.existsSync(activeConfigPath)) {
    fs.mkdirSync(path.dirname(activeConfigPath), { recursive: true })
    const rawDefault = fs.existsSync(DEFAULT_CONFIG_PATH)
      ? JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'))
      : {}
    const seeded = {
      ...rawDefault,
      workspacePath: resolveWorkspacePath(rawDefault.workspacePath),
      agyExePath: resolveAgyExe(rawDefault.agyExePath)
    }
    fs.writeFileSync(activeConfigPath, JSON.stringify(seeded, null, 2), 'utf8')
    return seeded
  }
  const parsed = JSON.parse(fs.readFileSync(activeConfigPath, 'utf8'))
  if (!parsed.workspacePath || !fs.existsSync(parsed.workspacePath)) {
    parsed.workspacePath = resolveWorkspacePath(parsed.workspacePath)
  }
  if (!parsed.agyExePath || !fs.existsSync(parsed.agyExePath)) {
    parsed.agyExePath = resolveAgyExe(parsed.agyExePath)
  }
  return parsed
}

function readConfig() {
  return ensureUserConfig()
}

function writeConfig(next) {
  fs.mkdirSync(path.dirname(activeConfigPath), { recursive: true })
  fs.writeFileSync(activeConfigPath, JSON.stringify(next, null, 2), 'utf8')
  return next
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(JSON.stringify(data))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 16 * 1024 * 1024) {
        reject(new Error('Request body too large'))
      }
    })
    req.on('end', () => {
      if (!data.trim()) return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function execAsync(cmd, args, cwd) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        resolve({
          code: error ? error.code ?? 1 : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || '')
        })
      }
    )
  })
}

function initSse(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive'
  })
  const send = (event, payload) => {
    if (res.writableEnded) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
  return send
}

function buildCleanAgyEnv() {
  const env = { ...process.env }
  delete env.ANTIGRAVITY_AGENT
  delete env.ANTIGRAVITY_CONVERSATION_ID
  delete env.ANTIGRAVITY_ROOT_CONVERSATION_ID
  delete env.ANTIGRAVITY_TRAJECTORY_ID
  delete env.ANTIGRAVITY_SOURCE_METADATA
  delete env.ANTIGRAVITY_PROJECT_ID
  return env
}

function killProcessTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true
    }, () => {
      try { child.kill('SIGKILL') } catch { }
    })
  } else {
    try { child.kill('SIGTERM') } catch { }
    setTimeout(() => {
      try { child.kill('SIGKILL') } catch { }
    }, 600).unref?.()
  }
}

async function getGitSnapshot(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    return { error: `Workspace path not found: ${repoPath}` }
  }

  const [branchRes, statusRes, logRes, devLogRes, mainLogRes] =
    await Promise.all([
      execAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoPath),
      execAsync('git', ['status', '-sb', '--porcelain=v1'], repoPath),
      execAsync('git', ['log', '-n', '6', '--oneline'], repoPath),
      execAsync('git', ['log', '-n', '3', '--oneline', 'origin/develop'], repoPath),
      execAsync('git', ['log', '-n', '2', '--oneline', 'origin/main'], repoPath)
    ])

  if (branchRes.code !== 0) {
    return { error: branchRes.stderr || 'Not a git repository' }
  }

  const branch = branchRes.stdout.trim()
  const rawLines = statusRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)

  const headerLine = rawLines[0]?.startsWith('## ') ? rawLines[0] : ''
  const files = rawLines
    .filter((l) => !l.startsWith('## '))
    .map((line) => {
      const code = line.slice(0, 2)
      const filePath = line.slice(3).trim()
      return {
        code: code.trim() || code,
        path: filePath,
        untracked: code === '??'
      }
    })

  return {
    repoPath,
    branch,
    tracking: headerLine.replace(/^##\s*/, ''),
    files,
    recentCommits: logRes.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const sp = line.indexOf(' ')
        return { hash: line.slice(0, sp), message: line.slice(sp + 1) }
      }),
    originDevelopHead: devLogRes.stdout.split(/\r?\n/)[0] || '',
    originMainHead: mainLogRes.stdout.split(/\r?\n/)[0] || ''
  }
}

function buildScalablyPrompt(config, rawPrompt, conversationId) {
  const knowledge = readKnowledgeStore()
  const isHeadless = Boolean(headlessHooks)
  const accessRule = isHeadless
    ? [
      '[SCALVIS INVISIBLE HEADLESS WORKER — DO NOT OPEN VISIBLE CHROME TABS]',
      `SCALVIS Desktop runs a persistent headless Chromium session on ${actualBaseUrl}. Whenever you need Discord messages, MD Tool specs, Figma screenshots, or Localhost QA, call these local HTTP APIs directly via PowerShell (Invoke-RestMethod) or curl — ZERO browser windows or permission prompts:`,
      `- Read Discord DM/channel: Invoke-RestMethod -Method Post -Uri '${actualBaseUrl}/api/headless/discord' -ContentType 'application/json' -Body (@{ url='<discord_url>'; target='<name_or_channel>'; handle='<handle>'; limit=25 } | ConvertTo-Json)`,
      `- Read MD Tools spec: Invoke-RestMethod -Method Post -Uri '${actualBaseUrl}/api/headless/md' -ContentType 'application/json' -Body (@{ url='<md_url>' } | ConvertTo-Json)`,
      `- Capture Figma PNG: Invoke-RestMethod -Method Post -Uri '${actualBaseUrl}/api/headless/figma' -ContentType 'application/json' -Body (@{ url='<figma_url>' } | ConvertTo-Json)`,
      `- QA Localhost (${config.localhostUrl || 'http://localhost:3000'}): Invoke-RestMethod -Method Post -Uri '${actualBaseUrl}/api/preview/qa' -ContentType 'application/json' -Body (@{ url='${config.localhostUrl || 'http://localhost:3000'}' } | ConvertTo-Json)`,
      'NEVER call the `browser` subagent for Discord, MD Tools, Figma, or localhost QA unless a headless endpoint explicitly returns `needsLogin: true` or fails.',
      'Do NOT re-read already-cached Discord history, MD specs, or captured Figma PNGs — rely on cached memory first and inspect existing local Figma PNG paths with `read_file`.'
    ].join('\n')
    : [
      '[CHROME TAB REUSE & DELTA RULE — STRICT]',
      '1. NEVER open a duplicate Chrome tab for Discord, Figma, or MD Tools. Always call `list_pages` first in `browser` subagent; if a tab for `discord.com`, `figma.com`, or `md.is.community` is ALREADY open, call `select_page` to reuse that exact tab in-place, and NEVER close those shared tabs.',
      '2. Within the same session, reuse your existing `browser` subagent via `send_message` instead of spawning a duplicate `browser` subagent.',
      '3. Do NOT re-read already-cached Discord history, MD specs, or captured Figma screens from scratch — read ONLY NEW delta messages/updates or inspect already-saved local Figma PNG paths with `read_file`.'
    ].join('\n')

  if (conversationId) {
    return `${accessRule}\n\n${rawPrompt}`
  }

  const contacts = (config.contacts || [])
    .map((c) => `- ${c.name} (${c.role || 'Discord'}): ${c.url}`)
    .join('\n')
  const mdLinks = (config.mdLinks || [])
    .map((m) => `- ${m.title}: ${m.url}`)
    .join('\n')
  const figmaLinks = (config.figmaLinks || [])
    .map((f) => `- ${f.title}: ${f.url}`)
    .join('\n')

  const cachedEntries = Object.values(knowledge.resources || {})
  const cacheSummary = cachedEntries.length
    ? cachedEntries
      .slice(-8)
      .map((e) => `- [${e.kind?.toUpperCase() || 'MEM'}] ${e.title || e.key} (read at ${e.lastReadAt}):\n  ${String(e.summary || '').replace(/\s+/g, ' ').slice(0, 420)}`)
      .join('\n')
    : ''

  const tasksStore = readTasksStore()
  const tasksSummary = tasksStore.tasks?.length
    ? tasksStore.tasks
      .map((t) => `- ${t.code} [${t.status}] ${t.title}${t.screenshotAbsolutePath ? ` (Figma PNG: ${t.screenshotAbsolutePath})` : ''}`)
      .join('\n')
    : ''

  return [
    '[SCALVIS — SCALABLY VIRTUAL INTELLIGENCE SYSTEM CONTEXT]',
    'You are SCALVIS (Scalably Virtual Intelligence System) — the dedicated AI engineering assistant.',
    `Workspace repo: ${config.workspacePath}`,
    `Localhost preview: ${config.localhostUrl || 'http://localhost:3000'}`,
    'Team does NOT use Jira/Notion/Slack. Tasks, specs, UI & team chats live on MD Tools, Discord Web, and Figma:',
    contacts ? `Discord:\n${contacts}` : '',
    mdLinks ? `MD Docs:\n${mdLinks}` : '',
    figmaLinks ? `Figma:\n${figmaLinks}` : '',
    cacheSummary ? `[ALREADY READ & CACHED MEMORY — USE THIS, DO NOT RE-READ OLD CONTENT]\n${cacheSummary}` : '',
    tasksSummary ? `[CURRENT TASKS BOARD]\n${tasksSummary}` : '',
    'Git & FE conventions: work on feat/* branches (PR to main), sync develop via cherry-pick; avoid fontWeight > 500; support EN + JA.',
    'LANGUAGE RULE: Always reply to the user and summarize Discord messages, team chats, Q&A, and task progress concisely in natural Vietnamese (keeping code identifiers, API endpoints, and file paths intact).',
    isHeadless
      ? `HEADLESS RULE: Use SCALVIS local headless APIs at ${actualBaseUrl}/api/headless/* and /api/preview/qa instead of spawning Chrome.`
      : 'BROWSER TOOLS RULE: To access Discord, MD Tools (md.is.community), Figma, or localhost, call `invoke_subagent` with `TypeName: "browser"`.',
    accessRule,
    '',
    '[USER REQUEST]',
    rawPrompt
  ]
    .filter(Boolean)
    .join('\n')
}

function spawnAgyStream({ req, res, send, agyExe, cwd, prompt, model, mode = 'auto', conversationId = '', runId, autoEnd = true, timeoutMs = 360000, onComplete }) {
  const args = ['--output-format=stream-json', `--model=${model}`]
  if (mode === 'plan' || mode === 'accept-edits') {
    args.push(`--mode=${mode}`)
  }
  if (mode !== 'plan') {
    args.push('--dangerously-skip-permissions')
  }
  if (conversationId) {
    args.push(`--conversation=${conversationId}`)
  }
  args.push(`--print=${prompt}`)

  send('meta', {
    runId,
    command: `${path.basename(agyExe)} ${args.slice(0, -1).join(' ')} --print=...`,
    cwd
  })

  const child = spawn(agyExe, args, {
    cwd,
    env: buildCleanAgyEnv(),
    windowsHide: true
  })

  activeProcesses.set(runId, child)

  let stdoutBuffer = ''
  let clientClosed = false
  let fullResponseText = ''
  let settled = false
  let timedOut = false

  const watchdog = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true
      if (!clientClosed) {
        send('log', { stream: 'stderr', text: `[WATCHDOG] Agy CLI exceeded ${Math.round(timeoutMs / 1000)}s timeout; terminating.` })
      }
      killProcessTree(child)
    }, timeoutMs)
    : null

  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true
      if (!settled) {
        markRunStopped(runId)
        killProcessTree(child)
      }
    }
  })

  const handleParsed = (parsed) => {
    if (parsed?.conversation_id) {
      const kn = readKnowledgeStore()
      if (kn.lastConversationId !== parsed.conversation_id) {
        writeKnowledgeStore({ ...kn, lastConversationId: parsed.conversation_id })
      }
    }
    if (parsed?.event === 'step_update' && parsed.step_update?.text_delta) {
      fullResponseText += parsed.step_update.text_delta
    } else if (parsed?.event === 'result' && parsed.result?.response) {
      fullResponseText = parsed.result.response
    }
    if (!clientClosed) send('agy_event', parsed)
  }

  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk.toString('utf8')
    const lines = stdoutBuffer.split(/\r?\n/)
    stdoutBuffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        handleParsed(JSON.parse(trimmed))
      } catch {
        if (!clientClosed) send('log', { stream: 'stdout', text: trimmed })
      }
    }
  })

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8').trim()
    if (text && !clientClosed) {
      send('log', { stream: 'stderr', text })
    }
  })

  child.on('error', (err) => {
    if (settled) return
    settled = true
    if (watchdog) clearTimeout(watchdog)
    activeProcesses.delete(runId)
    if (!clientClosed) {
      send('done', { ok: false, code: 1, error: err.message })
      res.end()
    }
  })

  child.on('close', async (code) => {
    if (settled) return
    settled = true
    if (watchdog) clearTimeout(watchdog)
    activeProcesses.delete(runId)
    if (stdoutBuffer.trim()) {
      try {
        handleParsed(JSON.parse(stdoutBuffer.trim()))
      } catch {
        if (!clientClosed) send('log', { stream: 'stdout', text: stdoutBuffer.trim() })
      }
    }
    const finalCode = timedOut ? 124 : code
    if (typeof onComplete === 'function') {
      await onComplete({ code: finalCode, timedOut, fullResponseText, clientClosed })
      return
    }
    if (autoEnd && !clientClosed) {
      send('done', { ok: !timedOut && code === 0, code: finalCode, error: timedOut ? `Timed out after ${Math.round(timeoutMs / 1000)}s` : undefined })
      res.end()
    }
  })
}

async function handleAgyRun(req, res) {
  const body = await readBody(req)
  const config = readConfig()
  const prompt = String(body.prompt || '').trim()
  if (!prompt) {
    return sendJson(res, 400, { error: 'Prompt is required' })
  }

  const runId = String(body.runId || `run_${Date.now()}`)
  const agyExe = resolveAgyExe(config.agyExePath)
  const rawCwd = body.cwd || config.workspacePath
  const cwd = rawCwd && fs.existsSync(rawCwd) ? rawCwd : os.homedir()
  const model = body.model || config.defaultModel || 'gemini-4-hydrogen-high'
  const mode = body.mode || config.defaultMode || 'auto'
  const conversationId = body.conversationId
    ? String(body.conversationId).trim()
    : ''

  if (path.isAbsolute(agyExe) && !fs.existsSync(agyExe)) {
    return sendJson(res, 404, { error: `agy.exe not found at ${agyExe}. Please set agy.exe path in Settings.` })
  }

  const effectivePrompt = buildScalablyPrompt(config, prompt, conversationId)
  const cacheKey = String(body.cacheKey || '').trim()
  const cacheKind = String(body.cacheKind || '').trim()
  const cacheTitle = String(body.cacheTitle || '').trim()
  const cacheUrl = String(body.cacheUrl || '').trim()

  const send = initSse(res)
  spawnAgyStream({
    req,
    res,
    send,
    agyExe,
    cwd,
    prompt: effectivePrompt,
    model,
    mode,
    conversationId,
    runId,
    autoEnd: false,
    onComplete: async ({ code, fullResponseText, clientClosed }) => {
      let cached = false
      if (code === 0 && cacheKey && fullResponseText && fullResponseText.trim()) {
        upsertKnowledgeEntry(cacheKey, {
          kind: cacheKind || 'note',
          title: cacheTitle || cacheKey,
          url: cacheUrl || '',
          summary: fullResponseText.trim().slice(0, 3500)
        })
        cached = true
      }
      if (!clientClosed) {
        send('done', { ok: code === 0, code, cached })
        res.end()
      }
    }
  })
}

function extractJsonArrayFromText(text) {
  const fenced = [...String(text || '').matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
  for (let i = fenced.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(fenced[i][1].trim())
      if (Array.isArray(parsed)) return parsed
      if (Array.isArray(parsed?.tasks)) return parsed.tasks
    } catch { }
  }
  const arrMatch = String(text || '').match(/\[[\s\S]*\]/)
  if (arrMatch) {
    try {
      const parsed = JSON.parse(arrMatch[0])
      if (Array.isArray(parsed)) return parsed
    } catch { }
  }
  return null
}

async function handleTasksDecompose(req, res) {
  const body = await readBody(req)
  const config = readConfig()
  const agyExe = resolveAgyExe(config.agyExePath)
  const cwd = config.workspacePath && fs.existsSync(config.workspacePath) ? config.workspacePath : os.homedir()
  const model = body.model || config.defaultModel || 'gemini-4-hydrogen-high'
  const runId = String(body.runId || `tasks_${Date.now()}`)

  const sourceMode = String(body.sourceMode || 'url')
  const mdUrl = String(body.mdUrl || '').trim()
  const mdFilePath = String(body.mdFilePath || '').trim()
  const mdContent = String(body.mdContent || '').trim()
  const mdTitle = String(body.mdTitle || 'MD Spec').trim()
  const figmaUrl = String(body.figmaUrl || '').trim()
  const figmaTitle = String(body.figmaTitle || 'Figma Design').trim()

  if (!mdUrl && !mdFilePath && !mdContent) {
    return sendJson(res, 400, { error: 'Please select an MD spec link, local .md file, or paste Markdown content.' })
  }
  if (path.isAbsolute(agyExe) && !fs.existsSync(agyExe)) {
    return sendJson(res, 404, { error: `agy.exe not found at ${agyExe}. Please set agy.exe path in Settings.` })
  }

  const shotsDir = getTaskShotsDir()
  fs.mkdirSync(shotsDir, { recursive: true })
  const stagingJsonPath = path.join(os.tmpdir(), `scalvis-tasks-${Date.now()}.json`)

  let mdInstruction = ''
  if (sourceMode === 'file' && mdFilePath && fs.existsSync(mdFilePath)) {
    mdInstruction = `Read the local Markdown spec file using read_file at: ${mdFilePath}`
  } else if (sourceMode === 'text' && mdContent) {
    mdInstruction = `Use the following Markdown spec text:\n\n\`\`\`markdown\n${mdContent.slice(0, 24000)}\n\`\`\``
  } else {
    mdInstruction = `Use invoke_subagent(TypeName="browser") to open and read the full Markdown spec (${mdTitle}) at: ${mdUrl}`
  }

  const figmaListText = (config.figmaLinks || []).map((f) => `- ${f.title}: ${f.url}`).join('\n')
  const prompt = [
    '[TASK DECOMPOSITION + FIGMA CAPTURE JOB]',
    `Workspace: ${cwd}`,
    mdInstruction,
    figmaUrl
      ? `Primary Figma design to capture screens from (${figmaTitle}): ${figmaUrl}`
      : (figmaListText ? `Available Figma designs:\n${figmaListText}` : 'No Figma URL specified.'),
    `Screenshot output directory (MUST save PNG files here): ${shotsDir}`,
    `JSON output file path (MUST write valid JSON array here): ${stagingJsonPath}`,
    '',
    'TAB REUSE RULE: Before opening MD Tools or Figma in `browser` subagent, call `list_pages` first and reuse any existing `md.is.community` / `figma.com` tab via `select_page` — NEVER open duplicate tabs and NEVER close shared workspace tabs!',
    'Instructions:',
    '1. Extract all actionable frontend/engineering tasks from the MD spec. Write `title`, `description`, and `acceptanceCriteria` in clear, natural Vietnamese (dễ hiểu cho dev), keeping code identifiers, API endpoints, and file paths as-is.',,
    '2. For each task that maps to a UI screen, modal, table, card, or component in Figma, use `invoke_subagent(TypeName="browser")` to open Figma, zoom cleanly to the matching frame/section so labels are legible, capture a crisp screenshot, and copy/save each screenshot PNG directly to:',
    `   ${shotsDir}\\<slug>.png (e.g., task-01-members-table.png, verified non-empty file).`,
    '   Set `screenshotFile` to that exact basename `<slug>.png`. Leave `screenshotFile` empty "" only if the task has no UI or Figma frame.',
    '3. Write the JSON array to the exact file path above using write_file (Overwrite=true). Each element MUST follow:',
    '   { "code": "TASK-01", "title": "...", "category": "UI|API|Logic|i18n|QA", "priority": "high|medium|low", "description": "...", "acceptanceCriteria": ["..."], "targetFiles": ["src/..."], "figmaUrl": "https://www.figma.com/...", "screenshotFile": "task-01-....png" }',
    '4. Reply with a short confirmation and also include the JSON array.'
  ].join('\n')

  const send = initSse(res)

  // Headless Electron Worker path (100% invisible — zero Chrome tabs opened)
  if (headlessHooks) {
    try {
      let mdText = mdContent
      let resolvedTitle = mdTitle
      let discoveredFigmas = []

      if (sourceMode === 'file' && mdFilePath && fs.existsSync(mdFilePath)) {
        send('step', { label: `Reading local ${path.basename(mdFilePath)}...` })
        mdText = fs.readFileSync(mdFilePath, 'utf8')
      } else if (sourceMode === 'url') {
        send('step', { label: `Reading ${mdTitle} headlessly (invisible)...` })
        const mdRes = await headlessHooks.readMd(mdUrl)
        if (!mdRes?.ok) {
          throw new Error(mdRes?.error || 'Failed to read MD spec headlessly')
        }
        mdText = mdRes.text || ''
        if (mdRes.title) resolvedTitle = mdRes.title
        discoveredFigmas = mdRes.figmaUrls || []
      }

      if (!mdText || !mdText.trim()) {
        throw new Error('Extracted Markdown content is empty.')
      }

      const effectiveFigma = figmaUrl || discoveredFigmas[0] || config.figmaLinks?.[0]?.url || ''
      const figmaListText = (config.figmaLinks || []).map((f) => `- ${f.title}: ${f.url}`).join('\n')
      const decomposePrompt = [
        '[PURE TEXT TASK DECOMPOSITION — DO NOT OPEN ANY BROWSER]',
        `Workspace: ${cwd}`,
        `Source Spec Title: ${resolvedTitle}`,
        effectiveFigma ? `Primary Figma URL: ${effectiveFigma}` : '',
        discoveredFigmas.length ? `Figma URLs found in spec:\n${discoveredFigmas.join('\n')}` : '',
        figmaListText ? `Configured Figma Links:\n${figmaListText}` : '',
        '',
        'Markdown Spec Content:',
        '```markdown',
        mdText.slice(0, 30000),
        '```',
        '',
        `Write the JSON task breakdown array directly to ${stagingJsonPath} (or output ONLY a valid JSON array).`,
        'Extract ALL concrete implementation tasks described in the Markdown spec above (group neatly into 5–12 clear actionable tasks).',
        'LANGUAGE RULE: Write `title`, `description`, and `acceptanceCriteria` in clear, concise, easy-to-understand Vietnamese (tiếng Việt ngắn gọn, dễ hiểu; giữ nguyên tên API endpoint, component, file path và field code).',
        'STRICT UI & FIGMA RULE: Determine per task whether it actually changes visual UI screens:',
        '- Set `"hasUi": true, "needsScreenshot": true` ONLY if the task builds or updates visible UI layout/screens/modals/tables/components AND has a matching Figma screen URL.',
        '- For Backend APIs, bug fixes without new Figma UI, pure Logic/State, RBAC/Permissions, CSV export, i18n copy, or QA/Test tasks, set `"hasUi": false, "needsScreenshot": false, "figmaUrl": ""`.',
        '- NEVER attach an unrelated or giant overview Figma link if the task does not correspond to a real UI screen.',
        'Each item MUST follow:',
        '{ "code": "TASK-01", "title": "...", "category": "UI|API|Bugfix|Logic|i18n|QA", "priority": "high|medium|low", "hasUi": true|false, "needsScreenshot": true|false, "description": "...", "acceptanceCriteria": ["..."], "targetFiles": ["src/..."], "figmaUrl": "https://www.figma.com/... (only for UI tasks with a matching screen URL, otherwise empty)" }'
      ].filter(Boolean).join('\n')

      send('step', { label: 'Decomposing spec into tasks via AI...' })
      const aiRes = await runAgyTextPrompt({ agyExe, cwd, prompt: decomposePrompt, model, runId, send, req })

      let extracted = null
      if (fs.existsSync(stagingJsonPath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(stagingJsonPath, 'utf8'))
          extracted = Array.isArray(raw) ? raw : Array.isArray(raw?.tasks) ? raw.tasks : null
        } catch { }
        try { fs.unlinkSync(stagingJsonPath) } catch { }
      }
      if (!extracted) extracted = extractJsonArrayFromText(aiRes.text)
      if (!extracted || !extracted.length) {
        extracted = parseMarkdownIntoTasks(mdText, { sourceTitle: resolvedTitle, figmaUrl: effectiveFigma })
      }

      const now = Date.now()
      const builtTasks = []
      const capturedFigmaCache = new Map()
      const overviewSkippedUrls = new Set()
      if (stoppedRunIds.has(runId)) {
        send('done', { ok: false, stopped: true, error: 'Stopped by user' })
        res.end()
        return
      }
      for (let i = 0; i < extracted.length; i++) {
        if (stoppedRunIds.has(runId)) {
          send('done', { ok: false, stopped: true, error: 'Stopped by user' })
          res.end()
          return
        }
        const item = extracted[i]
        const taskId = `task_${now}_${i + 1}`
        const code = item.code || `TASK-${String(i + 1).padStart(2, '0')}`
        const catStr = String(item.category || '').toLowerCase()
        const combinedTxt = `${item.title || ''} ${item.description || ''}`.toLowerCase()
        const explicitlyNonUi =
          /\b(api|backend|bug|fix|i18n|qa|test|rbac|telemetry|migration|refactor)\b/i.test(catStr) ||
          /^(fix|sửa lỗi|backend|api)\b/i.test(combinedTxt)
        const isUiTask =
          item.hasUi === false
            ? false
            : item.hasUi === true ||
              (item.needsScreenshot === true && !explicitlyNonUi) ||
              (!explicitlyNonUi && /\b(ui|screen|page|modal|drawer|tab|card|table|form|button|layout)\b|giao diện|màn hình|bảng|nút/i.test(combinedTxt))

        const itemFigma = isUiTask ? String(item.figmaUrl || effectiveFigma || '').trim() : ''
        let screenshotFile = ''

        if (isUiTask && itemFigma && item.needsScreenshot !== false && i < 8 && !overviewSkippedUrls.has(itemFigma)) {
          const shotName = `${taskId}-${Date.now()}.png`
          const shotPath = path.join(shotsDir, shotName)
          const cachedShot = capturedFigmaCache.get(itemFigma)
          if (cachedShot && fs.existsSync(cachedShot)) {
            fs.copyFileSync(cachedShot, shotPath)
            screenshotFile = shotName
          } else {
            send('step', { label: `Headless Figma capture ${code}...` })
            const cap = await headlessHooks
              .captureFigma({ url: itemFigma, outPath: shotPath, zoom: true, skipOverview: true })
              .catch(() => null)
            if (cap?.ok && fs.existsSync(shotPath) && fs.statSync(shotPath).size > 0) {
              screenshotFile = shotName
              capturedFigmaCache.set(itemFigma, shotPath)
            } else if (cap?.isOverview) {
              overviewSkippedUrls.add(itemFigma)
              send('log', { text: `${code}: Bỏ qua link Figma toàn cảnh (${cap.zoomPct}% zoom) vì chưa có node-id màn hình cụ thể.` })
            } else if (cap?.needsLogin) {
              send('log', { text: 'Figma sign-in required in Accounts to capture screenshots.' })
            }
          }
        }

        builtTasks.push({
          id: taskId,
          code,
          title: item.title || `Task ${i + 1}`,
          category: item.category || 'Feature',
          priority: item.priority || 'medium',
          hasUi: Boolean(isUiTask),
          status: 'todo',
          description: item.description || '',
          acceptanceCriteria: Array.isArray(item.acceptanceCriteria) ? item.acceptanceCriteria : [],
          targetFiles: Array.isArray(item.targetFiles) ? item.targetFiles : [],
          figmaUrl: itemFigma,
          screenshotFile
        })
      }

      const saved = writeTasksStore({
        sourceTitle: resolvedTitle,
        sourceRef: mdUrl || mdFilePath || 'Pasted Markdown',
        figmaUrl: effectiveFigma,
        tasks: builtTasks
      })
      upsertKnowledgeEntry(`md:${resolvedTitle}`, {
        kind: 'md',
        title: resolvedTitle,
        url: mdUrl || mdFilePath || '',
        summary: `Extracted ${saved.tasks.length} tasks: ` + saved.tasks.map((t) => `${t.code} ${t.title}`).join('; ')
      })
      send('done', { ok: true, store: saved, count: saved.tasks.length })
      res.end()
      return
    } catch (err) {
      send('done', { ok: false, error: err.message })
      res.end()
      return
    }
  }

  send('step', { label: 'Breaking down MD spec & capturing Figma screens...' })

  spawnAgyStream({
    req,
    res,
    send,
    agyExe,
    cwd,
    prompt,
    model,
    mode: 'auto',
    runId,
    autoEnd: false,
    onComplete: async ({ code, fullResponseText, clientClosed }) => {
      let extracted = null
      if (fs.existsSync(stagingJsonPath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(stagingJsonPath, 'utf8'))
          extracted = Array.isArray(raw) ? raw : Array.isArray(raw?.tasks) ? raw.tasks : null
        } catch { }
        try { fs.unlinkSync(stagingJsonPath) } catch { }
      }
      if (!extracted) {
        extracted = extractJsonArrayFromText(fullResponseText)
      }

      if (!extracted || !extracted.length) {
        if (!clientClosed) {
          send('done', {
            ok: false,
            error: code === 0 ? 'AI finished without returning a structured task list JSON.' : `Process exited with code ${code}`
          })
          res.end()
        }
        return
      }

      const now = Date.now()
      const tasks = extracted.map((item, idx) => ({
        id: `task_${now}_${idx + 1}`,
        code: item.code || `TASK-${String(idx + 1).padStart(2, '0')}`,
        title: item.title || `Task ${idx + 1}`,
        category: item.category || 'Feature',
        priority: item.priority || 'medium',
        status: 'todo',
        description: item.description || '',
        acceptanceCriteria: Array.isArray(item.acceptanceCriteria) ? item.acceptanceCriteria : [],
        targetFiles: Array.isArray(item.targetFiles) ? item.targetFiles : [],
        figmaUrl: item.figmaUrl || figmaUrl || '',
        screenshotFile: item.screenshotFile ? path.basename(String(item.screenshotFile)) : ''
      }))

      const saved = writeTasksStore({
        sourceTitle: mdTitle,
        sourceRef: mdUrl || mdFilePath || 'Pasted Markdown',
        figmaUrl: figmaUrl || '',
        tasks
      })

      upsertKnowledgeEntry(`md:${mdTitle}`, {
        kind: 'md',
        title: mdTitle,
        url: mdUrl || mdFilePath || '',
        summary: `Extracted ${saved.tasks.length} tasks: ` + saved.tasks.map((t) => `${t.code} ${t.title}`).join('; ')
      })

      if (!clientClosed) {
        send('done', { ok: true, store: saved, count: saved.tasks.length })
        res.end()
      }
    }
  })
}

async function handleTaskCaptureFigma(req, res, taskId) {
  const body = await readBody(req)
  const config = readConfig()
  const store = readTasksStore()
  const idx = store.tasks.findIndex((t) => t.id === taskId)
  if (idx < 0) {
    return sendJson(res, 404, { error: 'Task not found' })
  }
  const task = store.tasks[idx]
  const targetFigma = String(body.figmaUrl || task.figmaUrl || store.figmaUrl || config.figmaLinks?.[0]?.url || '').trim()
  if (!targetFigma) {
    return sendJson(res, 400, { error: 'No Figma URL available for this task.' })
  }

  const agyExe = resolveAgyExe(config.agyExePath)
  if (path.isAbsolute(agyExe) && !fs.existsSync(agyExe)) {
    return sendJson(res, 404, { error: `agy.exe not found at ${agyExe}` })
  }

  const cwd = config.workspacePath && fs.existsSync(config.workspacePath) ? config.workspacePath : os.homedir()
  const shotsDir = getTaskShotsDir()
  fs.mkdirSync(shotsDir, { recursive: true })
  const outName = `${task.id}-${Date.now()}.png`
  const outPath = path.join(shotsDir, outName)
  const runId = String(body.runId || `cap_${Date.now()}`)

  const prompt = [
    '[SINGLE TASK FIGMA SCREENSHOT CAPTURE]',
    `Task: ${task.code} — ${task.title}`,
    task.description ? `Details: ${task.description}` : '',
    `Figma URL: ${targetFigma}`,
    `Target PNG output path: ${outPath}`,
    '',
    'Instructions:',
    '1. Use invoke_subagent(TypeName="browser") to focus the Figma screen: ALWAYS call `list_pages` first and reuse any existing `figma.com` tab via `select_page` (NEVER open a duplicate tab and NEVER close shared Figma tabs). Zoom cleanly onto the screen, frame, or modal matching this task.',
    `2. Copy/save that crisp PNG screenshot to the exact path: ${outPath} and verify it exists and is non-empty.`,
    '3. Reply concisely with the saved path.'
  ].filter(Boolean).join('\n')

  const send = initSse(res)
  send('step', { label: `Headless Figma capture for ${task.code}...` })

  if (headlessHooks?.captureFigma) {
    try {
      const cap = await headlessHooks.captureFigma({ url: targetFigma, outPath, zoom: true })
      if (cap?.ok && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
        store.tasks[idx] = { ...task, figmaUrl: targetFigma, screenshotFile: outName, updatedAt: new Date().toISOString() }
        const saved = writeTasksStore(store)
        const updatedTask = saved.tasks.find((t) => t.id === taskId)
        send('done', { ok: true, task: updatedTask, store: saved })
        res.end()
        return
      }
      send('done', { ok: false, needsLogin: Boolean(cap?.needsLogin), error: cap?.error || 'Headless Figma capture failed.' })
      res.end()
      return
    } catch (err) {
      send('done', { ok: false, error: err.message })
      res.end()
      return
    }
  }

  spawnAgyStream({
    req,
    res,
    send,
    agyExe,
    cwd,
    prompt,
    model: body.model || config.defaultModel || 'gemini-4-hydrogen-high',
    mode: 'auto',
    runId,
    autoEnd: false,
    onComplete: async ({ code, clientClosed }) => {
      const ok = fs.existsSync(outPath) && fs.statSync(outPath).size > 0
      if (ok) {
        store.tasks[idx] = { ...task, figmaUrl: targetFigma, screenshotFile: outName, updatedAt: new Date().toISOString() }
        const saved = writeTasksStore(store)
        const updatedTask = saved.tasks.find((t) => t.id === taskId)
        if (!clientClosed) {
          send('done', { ok: true, task: updatedTask, store: saved })
          res.end()
        }
      } else {
        if (!clientClosed) {
          send('done', { ok: false, error: code === 0 ? 'Screenshot file was not saved from Figma.' : `Capture failed (exit ${code})` })
          res.end()
        }
      }
    }
  })
}

async function runAgyTextPrompt({ agyExe, cwd, prompt, model, runId = `txt_${Date.now()}`, send = null, req = null, timeoutMs = 180000 }) {
  return new Promise((resolve) => {
    const args = ['--output-format=stream-json', `--model=${model}`, '--dangerously-skip-permissions', `--print=${prompt}`]
    const child = spawn(agyExe, args, { cwd, env: buildCleanAgyEnv(), windowsHide: true })
    activeProcesses.set(runId, child)
    let buf = ''
    let fullText = ''
    let closed = false
    let settled = false
    const finish = (resObj) => {
      if (settled) return
      settled = true
      if (watchdog) clearTimeout(watchdog)
      activeProcesses.delete(runId)
      resolve(resObj)
    }
    const watchdog = timeoutMs > 0
      ? setTimeout(() => {
        if (send && !closed) send('log', { stream: 'stderr', text: `[WATCHDOG] Sub-task timed out after ${Math.round(timeoutMs / 1000)}s.` })
        killProcessTree(child)
        finish({ code: 124, text: fullText, timedOut: true })
      }, timeoutMs)
      : null
    if (req) req.on('close', () => { closed = true })
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line.trim())
          if (parsed?.event === 'step_update' && parsed.step_update?.text_delta) fullText += parsed.step_update.text_delta
          else if (parsed?.event === 'result' && parsed.result?.response) fullText = parsed.result.response
          if (send && !closed) send('agy_event', parsed)
        } catch { }
      }
    })
    child.on('error', () => finish({ code: 1, text: fullText }))
    child.on('close', (code) => finish({ code, text: fullText }))
  })
}

async function generateAiCommitMessage({ config, cwd, branch, stagedFiles, model }) {
  const cleanFiles = (stagedFiles || []).map((f) => String(f).trim()).filter(Boolean)
  const branchScope = String(branch || '').replace(/^(feat|fix|chore)\//, '').split('/')[0] || 'app'
  const fallbackNames = cleanFiles.slice(0, 3).map((f) => path.basename(f).replace(/\.[^.]+$/, '')).join(', ')
  const fallbackMsg = `feat(${branchScope}): update ${fallbackNames || 'workspace changes'}${cleanFiles.length > 3 ? ` (+${cleanFiles.length - 3} files)` : ''}`

  const agyExe = resolveAgyExe(config.agyExePath)
  if (path.isAbsolute(agyExe) && !fs.existsSync(agyExe)) {
    return fallbackMsg
  }

  const diffStat = await execAsync('git', ['diff', '--cached', '--stat'], cwd)
  const diffPatch = await execAsync('git', ['diff', '--cached', '--unified=2'], cwd)
  const prompt = [
    `Branch: ${branch}`,
    `Staged files:\n${cleanFiles.join('\n')}`,
    diffStat.stdout ? `Diff stat:\n${diffStat.stdout.slice(0, 1500)}` : '',
    diffPatch.stdout ? `Diff excerpt:\n${diffPatch.stdout.slice(0, 4500)}` : '',
    'Reply with ONLY a single conventional commit message line (max 72 chars, e.g. feat(scope): short summary). Do not include quotes, markdown, or extra text.'
  ].filter(Boolean).join('\n\n')

  return new Promise((resolve) => {
    let settled = false
    const finish = (msg) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const cleaned = String(msg || '')
        .replace(/```[\s\S]*?```/g, '')
        .replace(/^[`"'*\s-]+|[`"'\s]+$/g, '')
        .split(/\r?\n/)[0]
        .trim()
      resolve(cleaned && cleaned.length >= 6 && cleaned.length <= 100 ? cleaned : fallbackMsg)
    }

    const fastModel = resolveFastModel(config, model)
    const args = ['--output-format=stream-json', `--model=${fastModel}`, '--dangerously-skip-permissions', `--print=${prompt}`]
    const child = spawn(agyExe, args, { cwd, env: buildCleanAgyEnv(), windowsHide: true })
    const timer = setTimeout(() => {
      killProcessTree(child)
      finish('')
    }, 20000)

    let buf = ''
    let fullText = ''
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        try {
          const ev = JSON.parse(line.trim())
          if (ev?.event === 'step_update' && ev.step_update?.text_delta) fullText += ev.step_update.text_delta
          else if (ev?.event === 'result' && ev.result?.response) fullText = ev.result.response
        } catch { }
      }
    })
    child.on('error', () => finish(''))
    child.on('close', () => finish(fullText))
  })
}

async function handleGitPush(req, res) {
  const body = await readBody(req)
  const config = readConfig()
  const cwd = config.workspacePath
  const manualMessage = String(body.commitMessage || '').trim()
  const cherryPickDevelop = Boolean(body.cherryPickDevelop)
  const model = body.model || config.defaultModel || 'gemini-4-hydrogen-high'
  const selectedFiles = Array.isArray(body.files)
    ? body.files.map((f) => String(f)).filter(Boolean)
    : []

  const send = initSse(res)
  const step = async (label, cmd, args) => {
    send('step', { label, cmd: `${cmd} ${args.join(' ')}` })
    const out = await execAsync(cmd, args, cwd)
    const combined = [out.stdout, out.stderr].filter(Boolean).join('\n').trim()
    if (combined) send('log', { text: combined })
    if (out.code !== 0) {
      throw new Error(`${label} failed (exit ${out.code})${combined ? `: ${combined}` : ''}`)
    }
    return out
  }

  try {
    const branchRes = await step(
      'Detecting branch',
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD']
    )
    const currentBranch = branchRes.stdout.trim()
    if (!currentBranch || currentBranch === 'HEAD') {
      throw new Error('Detached HEAD — switch to a feature branch first')
    }
    if (currentBranch === 'main' || currentBranch === 'develop') {
      throw new Error(`Refusing direct commit on ${currentBranch}; stay on your feature branch`)
    }

    if (selectedFiles.length > 0) {
      await step('Staging selected files', 'git', ['add', '--', ...selectedFiles])
    } else {
      await step('Checking tracked changes', 'git', ['add', '-u'])
    }

    const diffCached = await execAsync('git', ['diff', '--cached', '--name-only'], cwd)
    const stagedList = diffCached.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    if (stagedList.length > 0) {
      let commitMessage = manualMessage
      if (!commitMessage) {
        send('step', { label: 'Generating AI commit message...' })
        commitMessage = await generateAiCommitMessage({
          config,
          cwd,
          branch: currentBranch,
          stagedFiles: stagedList,
          model
        })
        send('log', { text: `AI message: ${commitMessage}` })
      }
      await step('Creating commit', 'git', ['commit', '-m', commitMessage])
    } else {
      send('log', { text: 'No new file changes to commit — pushing existing branch commits.' })
    }
    const shaRes = await step('Reading commit hash', 'git', ['rev-parse', 'HEAD'])
    const commitSha = shaRes.stdout.trim()

    await step(`Pushing ${currentBranch}`, 'git', [
      'push',
      '-u',
      'origin',
      currentBranch
    ])

    let cherrySha = null
    if (cherryPickDevelop) {
      try {
        await step('Switching to develop', 'git', ['checkout', 'develop'])
        await step('Fast-forwarding develop', 'git', [
          'pull',
          '--ff-only',
          'origin',
          'develop'
        ])
        await step(`Cherry-picking ${commitSha.slice(0, 9)}`, 'git', [
          'cherry-pick',
          commitSha
        ])
        const devShaRes = await execAsync('git', ['rev-parse', 'HEAD'], cwd)
        cherrySha = devShaRes.stdout.trim()
        await step('Pushing develop', 'git', ['push', 'origin', 'develop'])
      } catch (devErr) {
        await execAsync('git', ['cherry-pick', '--abort'], cwd)
        await execAsync('git', ['checkout', currentBranch], cwd)
        throw new Error(
          `Pushed ${currentBranch} (${commitSha.slice(0, 9)}), but cherry-pick to develop hit an issue and was aborted safely: ${devErr.message}`
        )
      }
      await step(`Returning to ${currentBranch}`, 'git', [
        'checkout',
        currentBranch
      ])
    }

    send('done', {
      ok: true,
      branch: currentBranch,
      commitSha,
      cherrySha
    })
    res.end()
  } catch (err) {
    send('done', { ok: false, error: err.message })
    res.end()
  }
}

async function handleGitCheck(req, res) {
  const config = readConfig()
  const cwd = config.workspacePath
  const send = initSse(res)

  try {
    send('step', { label: 'Running TypeScript check', cmd: 'npx tsc --noEmit' })
    const tsc = await execAsync(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['tsc', '--noEmit'],
      cwd
    )
    const tscOut = [tsc.stdout, tsc.stderr].filter(Boolean).join('\n').trim()
    send('log', { text: tscOut || 'TypeScript: 0 errors' })

    const statusOut = await execAsync(
      'git',
      ['status', '--porcelain=v1'],
      cwd
    )
    const lintFiles = statusOut.stdout
      .split(/\r?\n/)
      .map((l) => l.slice(3).trim())
      .filter((f) => /\.(ts|tsx)$/.test(f) && fs.existsSync(path.join(cwd, f)))

    let lintCode = 0
    if (lintFiles.length > 0) {
      send('step', {
        label: `Running ESLint (${lintFiles.length} changed TS/TSX files)`,
        cmd: `npx eslint ${lintFiles.join(' ')}`
      })
      const lint = await execAsync(
        process.platform === 'win32' ? 'npx.cmd' : 'npx',
        ['eslint', ...lintFiles],
        cwd
      )
      lintCode = lint.code
      const lintOut = [lint.stdout, lint.stderr].filter(Boolean).join('\n').trim()
      send('log', { text: lintOut || 'ESLint: 0 errors' })
    } else {
      send('log', { text: 'ESLint: no modified TS/TSX files in working tree' })
    }

    send('done', {
      ok: tsc.code === 0 && lintCode === 0,
      tscCode: tsc.code,
      lintCode
    })
    res.end()
  } catch (err) {
    send('done', { ok: false, error: err.message })
    res.end()
  }
}

async function handleTestMergeMain(req, res) {
  const config = readConfig()
  const cwd = config.workspacePath
  const send = initSse(res)
  let originalBranch = ''

  try {
    const b = await execAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
    originalBranch = b.stdout.trim()
    if (!originalBranch || originalBranch === 'main') {
      throw new Error('Switch to a feature branch first before testing merge into main')
    }

    const st = await execAsync('git', ['status', '--porcelain'], cwd)
    if (st.stdout.split(/\r?\n/).some((l) => l && !l.startsWith('?? '))) {
      throw new Error('Commit or stash tracked changes before testing merge into main')
    }

    send('step', { label: 'Fetching origin/main', cmd: 'git fetch origin main' })
    const f = await execAsync('git', ['fetch', 'origin', 'main'], cwd)
    if (f.code !== 0) throw new Error(f.stderr || 'Failed to fetch origin/main')

    await execAsync('git', ['checkout', 'main'], cwd)
    await execAsync('git', ['merge', '--ff-only', 'origin/main'], cwd)

    send('step', {
      label: `Dry-run merging ${originalBranch} into main`,
      cmd: `git merge --no-commit --no-ff ${originalBranch}`
    })
    const m = await execAsync(
      'git',
      ['merge', '--no-commit', '--no-ff', originalBranch],
      cwd
    )
    const msg = [m.stdout, m.stderr].filter(Boolean).join('\n').trim()
    if (msg) send('log', { text: msg })

    await execAsync('git', ['merge', '--abort'], cwd)
    await execAsync('git', ['checkout', originalBranch], cwd)

    send('done', {
      ok: m.code === 0,
      conflicts: m.code !== 0
    })
    res.end()
  } catch (err) {
    await execAsync('git', ['merge', '--abort'], cwd)
    if (originalBranch) await execAsync('git', ['checkout', originalBranch], cwd)
    send('done', { ok: false, error: err.message })
    res.end()
  }
}

async function handleGitNewBranch(req, res) {
  const body = await readBody(req)
  const config = readConfig()
  const cwd = config.workspacePath
  const rawName = String(body.branchName || '').trim()
  if (!rawName || /[\s~^:?*\[\\]/.test(rawName)) {
    return sendJson(res, 400, { error: 'Invalid branch name (example: feat/feat-005-01)' })
  }

  const send = initSse(res)
  const step = async (label, cmd, args) => {
    send('step', { label, cmd: `${cmd} ${args.join(' ')}` })
    const out = await execAsync(cmd, args, cwd)
    const combined = [out.stdout, out.stderr].filter(Boolean).join('\n').trim()
    if (combined) send('log', { text: combined })
    if (out.code !== 0) {
      throw new Error(`${label} failed (exit ${out.code})${combined ? `: ${combined}` : ''}`)
    }
    return out
  }

  try {
    const st = await execAsync('git', ['status', '--porcelain'], cwd)
    if (st.stdout.split(/\r?\n/).some((l) => l && !l.startsWith('?? '))) {
      throw new Error('Uncommitted changes found — please save or stash them before creating a new branch from main.')
    }
    await step('Fetching origin/main', 'git', ['fetch', 'origin', 'main'])
    await step(`Creating ${rawName} from origin/main`, 'git', [
      'checkout',
      '-b',
      rawName,
      'origin/main'
    ])
    send('done', { ok: true, branch: rawName })
    res.end()
  } catch (err) {
    send('done', { ok: false, error: err.message })
    res.end()
  }
}

async function handleGitCherryPickDevelop(req, res) {
  const body = await readBody(req)
  const config = readConfig()
  const cwd = config.workspacePath
  const inputSha = String(body.commitSha || '').trim()

  const send = initSse(res)
  const step = async (label, cmd, args) => {
    send('step', { label, cmd: `${cmd} ${args.join(' ')}` })
    const out = await execAsync(cmd, args, cwd)
    const combined = [out.stdout, out.stderr].filter(Boolean).join('\n').trim()
    if (combined) send('log', { text: combined })
    if (out.code !== 0) {
      throw new Error(`${label} failed (exit ${out.code})${combined ? `: ${combined}` : ''}`)
    }
    return out
  }

  let originalBranch = ''
  try {
    const b = await execAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
    originalBranch = b.stdout.trim()
    if (!originalBranch || originalBranch === 'HEAD') {
      throw new Error('Detached HEAD — switch to your feature branch first')
    }

    const st = await execAsync('git', ['status', '--porcelain'], cwd)
    if (st.stdout.split(/\r?\n/).some((l) => l && !l.startsWith('?? '))) {
      throw new Error('Uncommitted changes found — please save them before copying to test (develop).')
    }

    const shaRes = inputSha
      ? await step(`Resolving ${inputSha}`, 'git', ['rev-parse', inputSha])
      : await step('Reading HEAD commit', 'git', ['rev-parse', 'HEAD'])
    const targetSha = shaRes.stdout.trim()

    await step('Switching to develop', 'git', ['checkout', 'develop'])
    await step('Fast-forwarding develop', 'git', ['pull', '--ff-only', 'origin', 'develop'])
    try {
      await step(`Cherry-picking ${targetSha.slice(0, 9)}`, 'git', ['cherry-pick', targetSha])
    } catch (cpErr) {
      await execAsync('git', ['cherry-pick', '--abort'], cwd)
      await execAsync('git', ['checkout', originalBranch], cwd)
      throw cpErr
    }
    const devShaRes = await execAsync('git', ['rev-parse', 'HEAD'], cwd)
    const cherrySha = devShaRes.stdout.trim()
    await step('Pushing develop', 'git', ['push', 'origin', 'develop'])
    await step(`Returning to ${originalBranch}`, 'git', ['checkout', originalBranch])

    send('done', { ok: true, commitSha: targetSha, cherrySha })
    res.end()
  } catch (err) {
    if (originalBranch) await execAsync('git', ['checkout', originalBranch], cwd)
    send('done', { ok: false, error: err.message })
    res.end()
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${DEFAULT_PORT}`}`)
    const pathname = reqUrl.pathname

    if (req.method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, readConfig())
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readBody(req)
      const current = readConfig()
      const merged = writeConfig({ ...current, ...body })
      return sendJson(res, 200, merged)
    }

    if (req.method === 'GET' && pathname === '/api/git/status') {
      const config = readConfig()
      if (!config.workspacePath || !fs.existsSync(config.workspacePath)) {
        return sendJson(res, 200, {
          repoPath: '',
          branch: '',
          tracking: '',
          files: [],
          recentCommits: [],
          needsRepoSelection: true,
          error: 'No project folder selected on this PC.'
        })
      }
      const snapshot = await getGitSnapshot(config.workspacePath)
      return sendJson(res, snapshot.error ? 400 : 200, snapshot)
    }

    if (req.method === 'POST' && pathname === '/api/system/pick-folder') {
      if (typeof pickFolderHook === 'function') {
        const picked = await pickFolderHook()
        return sendJson(res, 200, { ok: Boolean(picked), path: picked || '' })
      }
      if (process.platform === 'win32') {
        const psScript = [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
          "$d.Description = 'Select Project Git Folder'",
          'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }'
        ].join('; ')
        const out = await execAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], os.homedir())
        const picked = out.stdout.trim()
        return sendJson(res, 200, { ok: Boolean(picked), path: picked || '' })
      }
      return sendJson(res, 400, { ok: false, error: 'Folder picker unsupported on this platform' })
    }

    if (req.method === 'POST' && pathname === '/api/system/pick-md-file') {
      let picked = ''
      if (typeof pickFileHook === 'function') {
        picked = await pickFileHook()
      } else if (process.platform === 'win32') {
        const psScript = [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$d = New-Object System.Windows.Forms.OpenFileDialog',
          "$d.Title = 'Select Markdown Spec File'",
          "$d.Filter = 'Markdown Files (*.md;*.mdx;*.txt)|*.md;*.mdx;*.txt|All Files (*.*)|*.*'",
          'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }'
        ].join('; ')
        const out = await execAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], os.homedir())
        picked = out.stdout.trim()
      } else {
        return sendJson(res, 400, { ok: false, error: 'File picker unsupported on this platform' })
      }
      if (!picked || !fs.existsSync(picked)) {
        return sendJson(res, 200, { ok: false, path: '', name: '', content: '' })
      }
      const content = fs.readFileSync(picked, 'utf8')
      return sendJson(res, 200, { ok: true, path: picked, name: path.basename(picked), content })
    }

    // Auto-Pilot 1-Shot Batched Fast Delta Scan (skips fresh/unchanged items fast)
    if (req.method === 'POST' && pathname === '/api/autopilot/fast-scan') {
      const body = await readBody(req)
      const config = readConfig()
      const ap = config.autoPilot || {}
      const knowledge = readKnowledgeStore()
      const cooldownMins = Number(body.cooldownMinutes ?? ap.cooldownMinutes ?? config.fastScanCooldownMinutes ?? 10)
      const cooldownMs = body.force ? 0 : Math.max(0, cooldownMins) * 60 * 1000
      const nowMs = Date.now()
      const runId = String(body.runId || `scan_${nowMs}`)

      const candidates = []
      const hasCustomContacts = Array.isArray(ap.scanContactIds)
      const scanContacts = hasCustomContacts
        ? (config.contacts || []).filter((c) => ap.scanContactIds.includes(c.id || c.name))
        : ((config.contacts || []).filter((c) => ['tam-nguyen', 'dev3-channel'].includes(c.id)).length
            ? (config.contacts || []).filter((c) => ['tam-nguyen', 'dev3-channel'].includes(c.id))
            : (config.contacts || []).slice(0, 2))
      for (const c of scanContacts) {
        candidates.push({
          key: `discord:${c.id || c.name}`,
          id: c.id || '',
          kind: 'discord',
          title: c.name,
          handle: c.handle || '',
          url: c.url
        })
      }
      if (ap.scanMd !== false && config.mdLinks?.[0]) {
        const m = config.mdLinks[0]
        candidates.push({ key: `md:${m.id || m.title}`, kind: 'md', title: m.title, url: m.url })
      }
      if (ap.scanFigma !== false && config.figmaLinks?.[0]) {
        const f = config.figmaLinks[0]
        candidates.push({ key: `figma:${f.id || f.title}`, kind: 'figma', title: f.title, url: f.url })
      }

      const skippedFresh = []
      const toCheck = []
      for (const item of candidates) {
        const cached = knowledge.resources?.[item.key]
        const ageMs = cached?.lastReadAt ? nowMs - new Date(cached.lastReadAt).getTime() : Infinity
        if (cooldownMs > 0 && cached && ageMs >= 0 && ageMs < cooldownMs) {
          skippedFresh.push({ ...item, ageSeconds: Math.floor(ageMs / 1000) })
        } else {
          toCheck.push({ ...item, cachedAnchor: cached?.anchor || '', lastReadAt: cached?.lastReadAt || '' })
        }
      }

      const send = initSse(res)
      if (toCheck.length === 0) {
        send('step', { label: `All ${skippedFresh.length} channels/specs checked recently — skipped in 0ms` })
        send('done', { ok: true, skippedAll: true, skippedFresh, checked: [], changes: [] })
        res.end()
        return
      }

      // 100% Invisible Headless Electron Worker path
      if (headlessHooks) {
        const changes = []
        const needsLoginSites = []
        for (const item of toCheck) {
          if (stoppedRunIds.has(runId)) {
            send('done', { ok: false, stopped: true, error: 'Stopped by user' })
            res.end()
            return
          }
          send('step', { label: `Headless check: ${item.title}...` })
          try {
            if (item.kind === 'discord') {
              const dr = await headlessHooks.readDiscord({ url: item.url, target: item.title, handle: item.handle || '' })
              if (stoppedRunIds.has(runId)) break
              if (dr?.needsLogin) { needsLoginSites.push('discord'); continue }
              if (dr?.ok) {
                // Persist discovered direct Discord channel URL so future reads skip search
                if (dr.resolvedUrl && dr.resolvedUrl !== item.url && item.id) {
                  const latestCfg = readConfig()
                  const nextContacts = (latestCfg.contacts || []).map((c) =>
                    c.id === item.id ? { ...c, url: dr.resolvedUrl } : c
                  )
                  writeConfig({ ...latestCfg, contacts: nextContacts })
                  item.url = dr.resolvedUrl
                }
                const changed = Boolean(dr.anchor && dr.anchor !== item.cachedAnchor)
                let summary = knowledge.resources?.[item.key]?.summary || 'Checked — no new changes.'
                if (changed) {
                  const agyExe = resolveAgyExe(config.agyExePath)
                  const cwd = config.workspacePath && fs.existsSync(config.workspacePath) ? config.workspacePath : os.homedir()
                  const rawMsgs = (dr.messages || []).slice(-8).map((m) => `${m.time} | ${m.author}: ${m.text}`).join('\n')
                  if (fs.existsSync(agyExe) && rawMsgs) {
                    const aiRes = await runAgyTextPrompt({
                      agyExe,
                      cwd,
                      runId,
                      model: resolveFastModel(config, body.model),
                      prompt: `Tóm tắt ngắn gọn 1-2 câu bằng tiếng Việt xem có yêu cầu, API hoặc thông tin mới nào trong các tin nhắn Discord từ ${item.title}:\n\n${rawMsgs}`
                    })
                    summary = aiRes.text?.trim() || dr.anchor
                  } else {
                    summary = dr.anchor
                  }
                  changes.push({ ...item, deltaSummary: summary })
                }
                upsertKnowledgeEntry(item.key, { kind: 'discord', title: item.title, url: item.url, anchor: dr.anchor, summary })
              }
            } else if (item.kind === 'md') {
              const mr = await headlessHooks.readMd(item.url)
              if (mr?.needsLogin) { needsLoginSites.push('md'); continue }
              if (mr?.ok) {
                const changed = Boolean(mr.anchor && mr.anchor !== item.cachedAnchor)
                const summary = changed ? `Spec updated: ${mr.title}` : (knowledge.resources?.[item.key]?.summary || mr.title)
                if (changed) changes.push({ ...item, deltaSummary: summary })
                upsertKnowledgeEntry(item.key, { kind: 'md', title: item.title, url: item.url, anchor: mr.anchor, summary })
              }
            } else if (item.kind === 'figma') {
              const fr = await headlessHooks.captureFigma({ url: item.url, outPath: '', zoom: false })
              if (fr?.needsLogin) { needsLoginSites.push('figma'); continue }
              if (fr?.ok) {
                const changed = Boolean(fr.anchor && fr.anchor !== item.cachedAnchor)
                const summary = changed ? `Figma view active: ${fr.title}` : (knowledge.resources?.[item.key]?.summary || fr.title)
                if (changed) changes.push({ ...item, deltaSummary: summary })
                upsertKnowledgeEntry(item.key, { kind: 'figma', title: item.title, url: item.url, anchor: fr.anchor, summary })
              }
            }
          } catch { }
        }
        send('done', {
          ok: true,
          headless: true,
          skippedAll: false,
          skippedFresh,
          checked: toCheck,
          changes,
          needsLoginSites: [...new Set(needsLoginSites)]
        })
        res.end()
        return
      }

      const agyExe = resolveAgyExe(config.agyExePath)
      if (path.isAbsolute(agyExe) && !fs.existsSync(agyExe)) {
        send('done', { ok: false, error: `agy.exe not found at ${agyExe}` })
        res.end()
        return
      }

      const cwd = config.workspacePath && fs.existsSync(config.workspacePath) ? config.workspacePath : os.homedir()
      const fastModel = resolveFastModel(config, body.model)
      const scanJsonPath = path.join(os.tmpdir(), `scalvis-fastscan-${nowMs}.json`)

      const targetsText = toCheck.map((t) =>
        `- key: "${t.key}" | kind: ${t.kind} | title: "${t.title}" | url: ${t.url} | prevAnchor: "${t.cachedAnchor}"`
      ).join('\n')

      const prompt = [
        '[SCALVIS 1-SHOT FAST DELTA SCAN — MAXIMUM SPEED]',
        'Goal: Check ONLY whether there are NEW messages or edits on these items in ONE single browser pass. Skip unchanged items immediately!',
        targetsText,
        `Output JSON path: ${scanJsonPath}`,
        '',
        'STRICT SPEED RULES:',
        '1. Call ONE `invoke_subagent(TypeName="browser")` to inspect all targets above in one pass.',
        '2. ALWAYS call `list_pages` first and reuse existing tabs (`discord.com`, `md.is.community`, `figma.com`) via `select_page` — NEVER open duplicate tabs and NEVER close shared tabs.',
        '3. For each item, read ONLY the newest visible message timestamp+snippet (Discord) or last-updated/title indicator (MD/Figma) as `anchor`.',
        '4. If `anchor` matches `prevAnchor` OR there is clearly NO new message/activity, set `"changed": false, "deltaSummary": ""` immediately without scrolling or summarizing old history.',
        `5. Write valid JSON to ${scanJsonPath}: { "items": [ { "key": "...", "changed": true|false, "anchor": "...", "deltaSummary": "concise new updates only" } ] }`,
        '6. Reply very briefly.'
      ].join('\n')

      send('step', { label: `Fast-scanning ${toCheck.length} sources (${skippedFresh.length} cached skipped)...` })

      spawnAgyStream({
        req,
        res,
        send,
        agyExe,
        cwd,
        prompt,
        model: fastModel,
        mode: 'auto',
        runId,
        autoEnd: false,
        onComplete: async ({ code, fullResponseText, clientClosed }) => {
          let results = []
          if (fs.existsSync(scanJsonPath)) {
            try {
              const parsed = JSON.parse(fs.readFileSync(scanJsonPath, 'utf8'))
              results = Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed) ? parsed : []
            } catch { }
            try { fs.unlinkSync(scanJsonPath) } catch { }
          }
          if (!results.length) {
            const arr = extractJsonArrayFromText(fullResponseText)
            if (arr) results = arr
          }

          const changes = []
          for (const item of toCheck) {
            const found = results.find((r) => r?.key === item.key)
            const changed = Boolean(found?.changed)
            const patch = {
              kind: item.kind,
              title: item.title,
              url: item.url,
              anchor: String(found?.anchor || item.cachedAnchor || ''),
              lastReadAt: new Date().toISOString()
            }
            if (changed && found?.deltaSummary) {
              patch.summary = String(found.deltaSummary)
              changes.push({ ...item, deltaSummary: patch.summary })
            } else if (!knowledge.resources?.[item.key]?.summary) {
              patch.summary = 'Checked — no new changes.'
            }
            upsertKnowledgeEntry(item.key, patch)
          }

          if (!clientClosed) {
            send('done', {
              ok: code === 0 || results.length > 0,
              skippedAll: false,
              skippedFresh,
              checked: toCheck,
              changes
            })
            res.end()
          }
        }
      })
      return
    }

    // Electron Headless Account Status & Login + Headless QA
    if (req.method === 'GET' && pathname === '/api/accounts/status') {
      if (!headlessHooks?.checkAccounts) {
        return sendJson(res, 200, { supported: false, accounts: { discord: false, md: false, figma: false } })
      }
      const accounts = await headlessHooks.checkAccounts()
      return sendJson(res, 200, { supported: true, accounts })
    }

    if (req.method === 'POST' && pathname === '/api/accounts/login') {
      const body = await readBody(req)
      const targetUrl = String(body.url || 'https://discord.com/channels/@me').trim()
      if (!headlessHooks?.openLogin) {
        return sendJson(res, 400, { error: 'Headless accounts window is only available inside SCALVIS desktop app.' })
      }
      headlessHooks.openLogin(targetUrl)
      return sendJson(res, 200, { ok: true })
    }

    if (req.method === 'POST' && pathname === '/api/accounts/verify') {
      const config = readConfig()
      if (!headlessHooks?.verifyAccounts) {
        return sendJson(res, 200, { supported: false, accounts: { discord: false, md: false, figma: false } })
      }
      const accounts = await headlessHooks.verifyAccounts({
        discord: 'https://discord.com/channels/@me',
        md: config.mdLinks?.find((m) => m.url?.includes('/workspace'))?.url || 'https://md.is.community/#/workspace',
        figma: config.figmaLinks?.[0]?.url || 'https://www.figma.com/'
      })
      return sendJson(res, 200, { supported: true, accounts })
    }

    if (req.method === 'POST' && pathname === '/api/preview/qa') {
      const body = await readBody(req)
      const config = readConfig()
      const targetUrl = String(body.url || config.localhostUrl || 'http://localhost:3000').trim()
      if (!headlessHooks?.checkLocalhost) {
        return sendJson(res, 400, { supported: false, error: 'Use browser subagent QA outside Electron desktop mode.' })
      }
      const qa = await headlessHooks.checkLocalhost(targetUrl)
      return sendJson(res, 200, { supported: true, ...qa })
    }

    if (req.method === 'POST' && pathname === '/api/headless/discord') {
      const body = await readBody(req)
      const config = readConfig()
      const targetUrl = String(body.url || config.contacts?.[0]?.url || '').trim()
      if (!targetUrl) return sendJson(res, 400, { error: 'Discord URL is required' })
      if (!headlessHooks?.readDiscord) {
        return sendJson(res, 400, { supported: false, error: 'Headless Discord reader requires SCALVIS Desktop App (.exe / Electron).' })
      }
      const out = await headlessHooks.readDiscord({
        url: targetUrl,
        target: String(body.target || body.name || '').trim(),
        handle: String(body.handle || '').trim(),
        limit: Number(body.limit || 25)
      })
      return sendJson(res, 200, { supported: true, ...out })
    }

    if (req.method === 'POST' && pathname === '/api/headless/md') {
      const body = await readBody(req)
      const config = readConfig()
      const targetUrl = String(body.url || config.mdLinks?.[0]?.url || '').trim()
      if (!targetUrl) return sendJson(res, 400, { error: 'MD Tools URL is required' })
      if (!headlessHooks?.readMd) {
        return sendJson(res, 400, { supported: false, error: 'Headless MD reader requires SCALVIS Desktop App (.exe / Electron).' })
      }
      const out = await headlessHooks.readMd({ url: targetUrl })
      return sendJson(res, 200, { supported: true, ...out })
    }

    if (req.method === 'POST' && pathname === '/api/headless/figma') {
      const body = await readBody(req)
      const config = readConfig()
      const targetUrl = String(body.url || config.figmaLinks?.[0]?.url || '').trim()
      if (!targetUrl) return sendJson(res, 400, { error: 'Figma URL is required' })
      if (!headlessHooks?.captureFigma) {
        return sendJson(res, 400, { supported: false, error: 'Headless Figma capture requires SCALVIS Desktop App (.exe / Electron).' })
      }
      const shotsDir = getTaskShotsDir()
      fs.mkdirSync(shotsDir, { recursive: true })
      const requestedPath = String(body.outPath || '').trim()
      const outPath = requestedPath && path.isAbsolute(requestedPath)
        ? requestedPath
        : path.join(shotsDir, `figma-${Date.now()}.png`)
      const out = await headlessHooks.captureFigma({ url: targetUrl, outPath, zoom: body.zoom !== false })
      return sendJson(res, 200, { supported: true, outPath, ...out })
    }

    // Persistent AI Memory & Tab Reuse helpers
    if (req.method === 'GET' && pathname === '/api/knowledge') {
      return sendJson(res, 200, readKnowledgeStore())
    }

    if (req.method === 'POST' && pathname === '/api/knowledge/clear') {
      const body = await readBody(req)
      const key = String(body.key || '').trim()
      const current = readKnowledgeStore()
      if (!key) {
        return sendJson(res, 200, { ok: true, knowledge: writeKnowledgeStore({ lastConversationId: '', resources: {} }) })
      }
      if (key === '__session__') {
        return sendJson(res, 200, { ok: true, knowledge: writeKnowledgeStore({ ...current, lastConversationId: '' }) })
      }
      const nextResources = { ...current.resources }
      delete nextResources[key]
      return sendJson(res, 200, { ok: true, knowledge: writeKnowledgeStore({ ...current, resources: nextResources }) })
    }

    // Tasks breakdown & Figma screenshots APIs
    if (req.method === 'GET' && pathname === '/api/tasks') {
      return sendJson(res, 200, readTasksStore())
    }

    if (req.method === 'POST' && pathname === '/api/tasks') {
      const body = await readBody(req)
      const store = readTasksStore()
      if (Array.isArray(body.tasks)) {
        const saved = writeTasksStore({ ...store, ...body })
        return sendJson(res, 200, saved)
      }
      const nextTask = {
        id: `task_${Date.now()}_${store.tasks.length + 1}`,
        code: String(body.code || `TASK-${String(store.tasks.length + 1).padStart(2, '0')}`),
        title: String(body.title || '').trim() || 'New Task',
        category: String(body.category || 'Feature'),
        priority: String(body.priority || 'medium'),
        status: 'todo',
        description: String(body.description || ''),
        acceptanceCriteria: Array.isArray(body.acceptanceCriteria) ? body.acceptanceCriteria : [],
        targetFiles: Array.isArray(body.targetFiles) ? body.targetFiles : [],
        figmaUrl: String(body.figmaUrl || ''),
        screenshotFile: ''
      }
      const saved = writeTasksStore({ ...store, tasks: [...store.tasks, nextTask] })
      return sendJson(res, 200, { ok: true, task: saved.tasks[saved.tasks.length - 1], store: saved })
    }

    if (req.method === 'POST' && pathname === '/api/tasks/clear') {
      const body = await readBody(req)
      const store = readTasksStore()
      const mode = String(body.mode || 'all')
      const remaining = mode === 'done' ? store.tasks.filter((t) => t.status !== 'done') : []
      const saved = writeTasksStore({ ...store, tasks: remaining })
      return sendJson(res, 200, saved)
    }

    if (req.method === 'POST' && pathname === '/api/tasks/parse-local') {
      const body = await readBody(req)
      let mdText = String(body.mdContent || '')
      const mdFilePath = String(body.mdFilePath || '').trim()
      if (!mdText && mdFilePath && fs.existsSync(mdFilePath)) {
        mdText = fs.readFileSync(mdFilePath, 'utf8')
      }
      if (!mdText.trim()) {
        return sendJson(res, 400, { error: 'No Markdown content found to split.' })
      }
      const parsed = parseMarkdownIntoTasks(mdText, {
        sourceTitle: body.sourceTitle || (mdFilePath ? path.basename(mdFilePath) : 'Local Markdown'),
        figmaUrl: String(body.figmaUrl || '')
      })
      const saved = writeTasksStore({
        sourceTitle: String(body.sourceTitle || (mdFilePath ? path.basename(mdFilePath) : 'Markdown Spec')),
        sourceRef: mdFilePath || 'Pasted Markdown',
        figmaUrl: String(body.figmaUrl || ''),
        tasks: parsed
      })
      return sendJson(res, 200, { ok: true, store: saved })
    }

    if (req.method === 'POST' && pathname === '/api/tasks/decompose') {
      return await handleTasksDecompose(req, res)
    }

    if (req.method === 'GET' && pathname.startsWith('/api/tasks/shots/')) {
      const fileName = decodeURIComponent(pathname.slice('/api/tasks/shots/'.length))
      const safeName = path.basename(fileName)
      const shotPath = path.join(getTaskShotsDir(), safeName)
      if (!safeName || !fs.existsSync(shotPath)) {
        return sendJson(res, 404, { error: 'Screenshot not found' })
      }
      const ext = path.extname(safeName).toLowerCase()
      const imgMime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png'
      res.writeHead(200, { 'Content-Type': imgMime, 'Cache-Control': 'no-store' })
      fs.createReadStream(shotPath).pipe(res)
      return
    }

    const shotUploadMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/screenshot$/)
    if (req.method === 'POST' && shotUploadMatch) {
      const taskId = decodeURIComponent(shotUploadMatch[1])
      const body = await readBody(req)
      const dataUrl = String(body.dataUrl || '')
      const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i)
      if (!m) {
        return sendJson(res, 400, { error: 'Invalid image data (PNG/JPG/WEBP expected).' })
      }
      const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()
      const shotsDir = getTaskShotsDir()
      fs.mkdirSync(shotsDir, { recursive: true })
      const outName = `${taskId}-${Date.now()}.${ext}`
      fs.writeFileSync(path.join(shotsDir, outName), Buffer.from(m[2], 'base64'))
      const store = readTasksStore()
      const idx = store.tasks.findIndex((t) => t.id === taskId)
      if (idx < 0) return sendJson(res, 404, { error: 'Task not found' })
      store.tasks[idx] = { ...store.tasks[idx], screenshotFile: outName, updatedAt: new Date().toISOString() }
      const saved = writeTasksStore(store)
      return sendJson(res, 200, { ok: true, task: saved.tasks[idx], store: saved })
    }

    const capMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/capture-figma$/)
    if (req.method === 'POST' && capMatch) {
      const taskId = decodeURIComponent(capMatch[1])
      return await handleTaskCaptureFigma(req, res, taskId)
    }

    const taskItemMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/)
    if (taskItemMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const taskId = decodeURIComponent(taskItemMatch[1])
      const store = readTasksStore()
      const idx = store.tasks.findIndex((t) => t.id === taskId)
      if (idx < 0) return sendJson(res, 404, { error: 'Task not found' })
      if (req.method === 'DELETE') {
        const nextTasks = store.tasks.filter((t) => t.id !== taskId)
        const saved = writeTasksStore({ ...store, tasks: nextTasks })
        return sendJson(res, 200, { ok: true, store: saved })
      }
      const patch = await readBody(req)
      const current = store.tasks[idx]
      store.tasks[idx] = {
        ...current,
        ...(patch.title !== undefined ? { title: String(patch.title) } : {}),
        ...(patch.code !== undefined ? { code: String(patch.code) } : {}),
        ...(patch.category !== undefined ? { category: String(patch.category) } : {}),
        ...(patch.priority !== undefined ? { priority: String(patch.priority) } : {}),
        ...(patch.status !== undefined ? { status: String(patch.status) } : {}),
        ...(patch.description !== undefined ? { description: String(patch.description) } : {}),
        ...(patch.figmaUrl !== undefined ? { figmaUrl: String(patch.figmaUrl) } : {}),
        ...(Array.isArray(patch.acceptanceCriteria) ? { acceptanceCriteria: patch.acceptanceCriteria } : {}),
        ...(Array.isArray(patch.targetFiles) ? { targetFiles: patch.targetFiles } : {}),
        updatedAt: new Date().toISOString()
      }
      const saved = writeTasksStore(store)
      return sendJson(res, 200, { ok: true, task: saved.tasks[idx], store: saved })
    }

    if (req.method === 'POST' && pathname === '/api/git/check') {
      return await handleGitCheck(req, res)
    }

    if (req.method === 'POST' && pathname === '/api/git/test-merge-main') {
      return await handleTestMergeMain(req, res)
    }

    if (req.method === 'POST' && pathname === '/api/git/push') {
      return await handleGitPush(req, res)
    }

    if (req.method === 'POST' && pathname === '/api/git/cherry-pick-develop') {
      return await handleGitCherryPickDevelop(req, res)
    }

    if (req.method === 'POST' && pathname === '/api/git/new-branch') {
      return await handleGitNewBranch(req, res)
    }

    if (req.method === 'GET' && pathname === '/api/preview/status') {
      const config = readConfig()
      const target = reqUrl.searchParams.get('url') || config.localhostUrl || 'http://localhost:3000'
      try {
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(), 1200)
        const r = await fetch(target, { method: 'HEAD', signal: ac.signal }).catch(() =>
          fetch(target, { method: 'GET', signal: ac.signal })
        )
        clearTimeout(timer)
        return sendJson(res, 200, { online: true, status: r.status, url: target })
      } catch {
        return sendJson(res, 200, { online: false, url: target })
      }
    }

    if (req.method === 'POST' && pathname === '/api/preview/start') {
      const config = readConfig()
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
      const child = spawn(npmCmd, ['run', 'dev'], {
        cwd: config.workspacePath,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      })
      child.unref()
      return sendJson(res, 200, { started: true })
    }

    if (req.method === 'POST' && pathname === '/api/open-url') {
      const body = await readBody(req)
      const target = String(body.url || '').trim()
      if (!/^https?:\/\//i.test(target)) {
        return sendJson(res, 400, { error: 'URL must start with http:// or https://' })
      }
      if (typeof openExternalHook === 'function') {
        await openExternalHook(target)
      } else if (process.platform === 'win32') {
        execFile('cmd', ['/c', 'start', '', target], { windowsHide: true })
      } else {
        execFile('xdg-open', [target])
      }
      return sendJson(res, 200, { ok: true, opened: target })
    }

    if (req.method === 'GET' && pathname === '/api/agy/models') {
      const config = readConfig()
      const agyExe = resolveAgyExe(config.agyExePath)
      const cwd = config.workspacePath && fs.existsSync(config.workspacePath) ? config.workspacePath : os.homedir()
      const out = await execAsync(agyExe, ['models'], cwd)
      const models = out.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('Fetching'))
        .map((l) => {
          const [id, ...rest] = l.split(/\t+/)
          return { id: id.trim(), label: rest.join(' ').trim() || id.trim() }
        })
      return sendJson(res, 200, { models })
    }

    if (req.method === 'GET' && pathname === '/api/agy/conversations') {
      const config = readConfig()
      const agyExe = resolveAgyExe(config.agyExePath)
      const cwd = config.workspacePath && fs.existsSync(config.workspacePath) ? config.workspacePath : os.homedir()
      const out = await execAsync(
        agyExe,
        ['conversations', 'list'],
        cwd
      )
      const raw = out.stdout || out.stderr || ''
      const items = raw
        .split(/\r?\n/)
        .map((line) => {
          const m = line
            .trim()
            .match(
              /^([0-9a-f-]{8,})\s+(\S+\s+\S+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i
            )
          if (!m) return null
          return {
            id: m[1],
            size: m[2],
            modified: m[3],
            status: m[4],
            title: m[5] || '(Untitled)'
          }
        })
        .filter(Boolean)
      return sendJson(res, 200, { ok: out.code === 0, raw, items })
    }

    if (req.method === 'POST' && pathname === '/api/agy/run') {
      return await handleAgyRun(req, res)
    }

    if (req.method === 'POST' && pathname === '/api/agy/stop') {
      const body = await readBody(req)
      const runId = String(body.runId || '').trim()
      if (runId) {
        markRunStopped(runId)
        if (activeProcesses.has(runId)) {
          killProcessTree(activeProcesses.get(runId))
          activeProcesses.delete(runId)
          return sendJson(res, 200, { stopped: true, runId, killedProcess: true })
        }
      }
      let killed = 0
      for (const [id, proc] of activeProcesses.entries()) {
        markRunStopped(id)
        killProcessTree(proc)
        activeProcesses.delete(id)
        killed++
      }
      return sendJson(res, 200, { stopped: true, runId, killedProcesses: killed })
    }

    // Static files
    const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    const fullPath = path.join(PUBLIC_DIR, safeRel)
    if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath)) {
      return sendJson(res, 404, { error: 'Not found' })
    }
    const ext = path.extname(fullPath).toLowerCase()
    const mimeMap = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon'
    }
    const mime = mimeMap[ext] || 'application/octet-stream'
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' })
    fs.createReadStream(fullPath).pipe(res)
  } catch (err) {
    sendJson(res, 500, { error: err?.message || 'Internal server error' })
  }
})

export function stopAllChildren() {
  for (const [id, proc] of activeProcesses.entries()) {
    killProcessTree(proc)
    activeProcesses.delete(id)
  }
}

export function startServer(options = {}) {
  const {
    port = DEFAULT_PORT,
    host = HOST,
    userDataDir = '',
    openExternal = null,
    pickFolder = null,
    pickFile = null,
    headless = null
  } = options

  if (userDataDir) {
    activeDataDir = userDataDir
    activeConfigPath = path.join(userDataDir, 'config.json')
  }
  openExternalHook = openExternal
  pickFolderHook = pickFolder
  pickFileHook = pickFile
  headlessHooks = headless
  ensureUserConfig()

  return new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err?.code === 'EADDRINUSE' && port !== 0) {
        server.removeListener('error', onError)
        server.listen(0, host, () => {
          const addr = server.address()
          const url = `http://${host}:${addr.port}`
          actualBaseUrl = url
          resolve({
            server,
            port: addr.port,
            url
          })
        })
        return
      }
      reject(err)
    }

    server.once('error', onError)
    server.listen(port, host, () => {
      server.removeListener('error', onError)
      const addr = server.address()
      const actualPort = typeof addr === 'object' && addr ? addr.port : port
      const url = `http://${host}:${actualPort}`
      actualBaseUrl = url
      console.log(`SCALVIS running at ${url}`)
      resolve({ server, port: actualPort, url })
    })
  })
}

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.SCALVIS_EMBEDDED

if (isDirectEntry) {
  startServer().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
