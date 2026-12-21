import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const AGENT_ENGINES = {
  agy: { id: 'agy', label: 'Antigravity (agy)', defaultModel: 'gemini-4-hydrogen-high' },
  cursor: { id: 'cursor', label: 'Cursor Agent', defaultModel: 'auto' }
}

export function normalizeEngine(value) {
  return value === 'cursor' ? 'cursor' : 'agy'
}

const VERSION_DIR_RE = /^\d{4}\.\d{1,2}\.\d{1,2}(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/

function versionKey(name) {
  const [y, m, d] = name.split('-')[0].split('.')
  const stamp = (name.match(/^\S+?-(\d{2})-(\d{2})-(\d{2})-/) || []).slice(1).join('')
  return `${y}${m.padStart(2, '0')}${d.padStart(2, '0')}${stamp.padEnd(6, '0')}`
}

// The cursor-agent launcher is a .cmd/.ps1 wrapper; spawn its bundled node.exe + index.js directly so the
// prompt never goes through cmd.exe quoting.
export function resolveCursorAgent(configured = '', { localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local') } = {}) {
  const roots = []
  if (configured && fs.existsSync(configured)) {
    roots.push(fs.statSync(configured).isDirectory() ? configured : path.dirname(configured))
  }
  roots.push(path.join(localAppData, 'cursor-agent'))
  for (const root of roots) {
    if (fs.existsSync(path.join(root, 'node.exe')) && fs.existsSync(path.join(root, 'index.js'))) {
      return { node: path.join(root, 'node.exe'), script: path.join(root, 'index.js'), version: path.basename(root) }
    }
    const versionsDir = path.join(root, 'versions')
    if (!fs.existsSync(versionsDir)) continue
    const latest = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && VERSION_DIR_RE.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => versionKey(b).localeCompare(versionKey(a)))
      .find((name) => fs.existsSync(path.join(versionsDir, name, 'node.exe')) || fs.existsSync(path.join(versionsDir, name, 'index.js')))
    if (!latest) continue
    const dir = path.join(versionsDir, latest)
    const node = fs.existsSync(path.join(dir, 'node.exe')) ? path.join(dir, 'node.exe') : process.execPath
    return { node, script: path.join(dir, 'index.js'), version: latest }
  }
  return null
}

export function buildCursorArgs({ script, model, mode = 'auto', allowTools = true, conversationId = '', prompt }) {
  const args = [script, '-p', '--output-format', 'stream-json', '--stream-partial-output', '--trust']
  if (model) args.push('--model', model)
  if (!allowTools) args.push('--mode', 'ask')
  else if (mode === 'plan') args.push('--mode', 'plan')
  else if (mode !== 'accept-edits') args.push('--force')
  if (conversationId) args.push('--resume', conversationId)
  args.push(String(prompt || ''))
  return args
}

export function buildCursorEnv(baseEnv = process.env) {
  const env = { ...baseEnv, CURSOR_INVOKED_AS: 'cursor-agent' }
  if (!env.NODE_COMPILE_CACHE && env.LOCALAPPDATA) env.NODE_COMPILE_CACHE = path.join(env.LOCALAPPDATA, 'cursor-compile-cache')
  return env
}

// cursor-agent lists ~400 variants with its featured models first; keep a dropdown-sized slice.
export function curateCursorModels(models, { keep = [], limit = 28 } = {}) {
  const featured = models.filter((m) => !/-fast$/.test(m.id)).slice(0, limit)
  for (const id of keep) {
    if (id && !featured.some((m) => m.id === id)) {
      const found = models.find((m) => m.id === id)
      if (found) featured.push(found)
    }
  }
  return featured
}

export function parseCursorModels(stdout) {
  const models = []
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.replace(/[\u200b-\u200d\ufeff]/g, '').trim()
    const m = line.match(/^([a-z0-9][\w.[\]=,-]*)\s+-\s+(.+)$/i)
    if (m) models.push({ id: m[1], label: m[2].replace(/\s*\((?:current|default)(?:,\s*(?:current|default))*\)\s*$/i, '').trim() })
  }
  return models
}

const TOOL_MAP = {
  readToolCall: ['view_file', (a) => ({ AbsolutePath: a.path })],
  shellToolCall: ['run_command', (a) => ({ CommandLine: a.command })],
  editToolCall: ['replace_file_content', (a) => ({ TargetFile: a.path })],
  writeToolCall: ['write_to_file', (a) => ({ TargetFile: a.path })],
  deleteToolCall: ['delete_file', (a) => ({ TargetFile: a.path })],
  grepToolCall: ['grep_search', (a) => ({ Query: a.pattern, SearchPath: a.path })],
  globToolCall: ['find_by_name', (a) => ({ Query: a.globPattern || a.pattern, SearchPath: a.targetDirectory || a.path })],
  lsToolCall: ['list_dir', (a) => ({ DirectoryPath: a.path })],
  webSearchToolCall: ['search_web', (a) => ({ Query: a.searchTerm || a.query })],
  webFetchToolCall: ['read_url_content', (a) => ({ Url: a.url })],
  mcpToolCall: ['call_mcp_tool', (a) => ({ Query: [a.providerIdentifier, a.toolName].filter(Boolean).join(' · ') })]
}

function describeCursorTool(toolCall = {}) {
  const key = Object.keys(toolCall).find((k) => /ToolCall$/.test(k)) || ''
  const args = toolCall[key]?.args || {}
  const mapped = TOOL_MAP[key]
  if (mapped) return { name: mapped[0], params: mapped[1](args) }
  const name = key.replace(/ToolCall$/, '').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase() || 'tool'
  const first = Object.values(args).find((v) => typeof v === 'string') || ''
  return { name, params: first ? { Query: first } : {} }
}

// Translates Cursor CLI stream-json events into the agy event shape the rest of SCALVIS already understands.
export function createCursorTranslator() {
  let sessionId = ''
  let nextStep = 1
  let replyStep = null
  let thinkStep = null
  let segmentText = ''
  let allText = ''
  const toolSteps = new Map()

  const step = (patch) => ({ event: 'step_update', conversation_id: sessionId, step_update: patch })

  const closeOpen = (out) => {
    if (thinkStep !== null) {
      out.push(step({ step_index: thinkStep, step_type: 'thinking', state: 'DONE' }))
      thinkStep = null
    }
    if (replyStep !== null) {
      out.push(step({ step_index: replyStep, step_type: 'agent_response', state: 'DONE' }))
      replyStep = null
    }
  }

  return function translate(ev) {
    const out = []
    if (!ev || typeof ev !== 'object') return out
    if (ev.session_id) sessionId = ev.session_id

    if (ev.type === 'system' && ev.subtype === 'init') {
      out.push({ event: 'init', conversation_id: sessionId, model: ev.model })
    } else if (ev.type === 'thinking') {
      if (thinkStep === null) {
        thinkStep = nextStep++
        out.push(step({ step_index: thinkStep, step_type: 'thinking', state: 'ACTIVE' }))
      }
      if (ev.subtype === 'completed') {
        out.push(step({ step_index: thinkStep, step_type: 'thinking', state: 'DONE' }))
        thinkStep = null
      }
    } else if (ev.type === 'tool_call') {
      const id = ev.call_id || ev.tool_call?.toolCallId || `t${nextStep}`
      const { name, params } = describeCursorTool(ev.tool_call)
      if (ev.subtype === 'started') {
        closeOpen(out)
        const idx = nextStep++
        toolSteps.set(id, idx)
        out.push(step({ step_index: idx, step_type: 'tool', state: 'ACTIVE', tool_name: name, tool_info: { parameters: params } }))
      } else {
        const idx = toolSteps.get(id) ?? nextStep++
        const started = Number(ev.tool_call?.startedAtMs)
        const completed = Number(ev.tool_call?.completedAtMs)
        const key = Object.keys(ev.tool_call || {}).find((k) => /ToolCall$/.test(k))
        const failed = Boolean(key && ev.tool_call[key]?.result && !ev.tool_call[key].result.success)
        out.push(step({
          step_index: idx,
          step_type: 'tool',
          state: failed ? 'ERROR' : 'DONE',
          tool_name: name,
          tool_info: { parameters: params },
          duration_seconds: started && completed ? Math.max(0, (completed - started) / 1000) : undefined
        }))
      }
    } else if (ev.type === 'assistant') {
      const text = (ev.message?.content || []).filter((c) => c?.type === 'text').map((c) => c.text || '').join('')
      // With --stream-partial-output, deltas carry timestamp_ms; the trailing aggregate message does not.
      if (ev.timestamp_ms === undefined) return out
      if (thinkStep !== null) {
        out.push(step({ step_index: thinkStep, step_type: 'thinking', state: 'DONE' }))
        thinkStep = null
      }
      if (replyStep === null) {
        replyStep = nextStep++
        segmentText = ''
      }
      let delta = text
      if (segmentText.length >= 8 && text.startsWith(segmentText)) delta = text.slice(segmentText.length)
      else if (text.length >= 8 && allText.endsWith(text)) delta = ''
      segmentText += delta
      allText += delta
      if (delta) out.push(step({ step_index: replyStep, step_type: 'agent_response', state: 'ACTIVE', text_delta: delta }))
    } else if (ev.type === 'result') {
      closeOpen(out)
      const u = ev.usage || {}
      out.push({
        event: 'result',
        conversation_id: sessionId,
        result: {
          status: ev.is_error || (ev.subtype && ev.subtype !== 'success') ? 'ERROR' : 'SUCCESS',
          response: allText.trim() ? allText : ev.result || '',
          error: ev.is_error ? String(ev.result || ev.error || 'Cursor Agent error') : undefined,
          duration_seconds: ev.duration_ms ? ev.duration_ms / 1000 : undefined,
          usage: {
            total_tokens: (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0),
            thinking_tokens: u.reasoningTokens || 0
          }
        }
      })
    }
    return out
  }
}
