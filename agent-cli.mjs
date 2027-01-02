import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const AGENT_ENGINES = {
  agy: { id: 'agy', label: 'Antigravity (agy)', defaultModel: 'gemini-4-hydrogen-high' },
  cursor: { id: 'cursor', label: 'Cursor Agent', defaultModel: 'auto' },
  opencode: { id: 'opencode', label: 'OpenCode', defaultModel: 'auto' },
  codex: { id: 'codex', label: 'Codex CLI', defaultModel: 'auto' }
}

export function normalizeEngine(value) {
  if (value === 'cursor') return 'cursor'
  if (value === 'opencode') return 'opencode'
  if (value === 'codex') return 'codex'
  return 'agy'
}

// Codex npm package installs its native executable alongside the package. Resolve that
// executable directly because Windows npm shims are .cmd files and cannot be spawned safely.
export function resolveCodexCli(configured = '', { env = process.env, platform = process.platform } = {}) {
  const exeName = platform === 'win32' ? 'codex.exe' : 'codex'
  const isExe = (file) => {
    try { return fs.statSync(file).isFile() && fs.statSync(file).size > 0 && path.basename(file).toLowerCase() === exeName } catch { return false }
  }
  const fromDir = (dir) => {
    if (!dir) return ''
    const tries = [
      path.join(dir, exeName), path.join(dir, 'bin', exeName),
      path.join(dir, 'node_modules', '@openai', 'codex', 'bin', exeName),
      path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', exeName),
      path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', exeName),
      path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-darwin-arm64', 'vendor', 'aarch64-apple-darwin', 'bin', exeName),
      path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-darwin-x64', 'vendor', 'x86_64-apple-darwin', 'bin', exeName),
      path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-linux-x64', 'vendor', 'x86_64-unknown-linux-musl', 'bin', exeName)
    ]
    return tries.find(isExe) || ''
  }
  if (configured) {
    try {
      const st = fs.statSync(configured)
      const found = st.isDirectory() ? fromDir(configured) : isExe(configured) ? configured : fromDir(path.dirname(configured))
      return found ? { exe: found, path: found, source: 'configured' } : null
    } catch { return null }
  }
  const roots = []
  if (env.APPDATA) roots.push(path.join(env.APPDATA, 'npm'))
  if (env.npm_config_prefix) roots.push(env.npm_config_prefix)
  if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'), path.join(env.LOCALAPPDATA, 'Programs', 'Codex'))
  if (platform !== 'win32') roots.push('/opt/homebrew/bin', '/usr/local/bin')
  const home = env.USERPROFILE || env.HOME
  if (home) {
    roots.push(path.join(home, '.codex', 'bin'), path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'))
    if (platform === 'win32') roots.push(path.join(home, 'AppData', 'Roaming', 'npm'))
  }
  for (const root of roots) { const found = fromDir(root); if (found) return { exe: found, path: found, source: 'default' } }
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
    const found = fromDir(dir)
    if (found) return { exe: found, path: found, source: 'path' }
  }
  return null
}

export function buildCodexArgs({ model, mode = 'auto', allowTools = true, conversationId = '' } = {}) {
  const args = ['exec', '--json', '--sandbox', !allowTools || mode === 'plan' ? 'read-only' : 'workspace-write']
  if (model && model !== 'auto') args.push('--model', model)
  if (conversationId && !conversationId.startsWith('-')) args.push('resume', conversationId)
  args.push('-')
  return args
}

export function parseCodexModels(stdout) {
  const models = []
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^[-*]\s*/, '')
    const id = line.match(/^([a-z0-9][\w.-]+)(?:\s+[-—:]\s+(.+))?$/i)
    if (id && !models.some((m) => m.id === id[1])) models.push({ id: id[1], label: id[2] || id[1] })
  }
  return models
}

export function createCodexTranslator() {
  let sessionId = ''
  let allText = ''
  let nextStep = 1
  let replyStep = null
  let finished = false
  const toolSteps = new Map()
  const step = (patch) => ({ event: 'step_update', conversation_id: sessionId, step_update: patch })
  const translate = (ev) => {
    const out = []
    if (!ev || typeof ev !== 'object') return out
    if (ev.type === 'thread.started') {
      sessionId = String(ev.thread_id || '')
      out.push({ event: 'init', conversation_id: sessionId })
    } else if (ev.type === 'item.started' || ev.type === 'item.completed') {
      const item = ev.item || {}
      const id = String(item.id || `item-${nextStep}`)
      if (item.type === 'agent_message' && ev.type === 'item.completed') {
        const text = String(item.text || '')
        if (text) {
          if (replyStep === null) replyStep = nextStep++
          allText += text
          out.push(step({ step_index: replyStep, step_type: 'agent_response', state: 'ACTIVE', text_delta: text }))
        }
      } else if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(item.type)) {
        const idx = toolSteps.get(id) ?? nextStep++
        toolSteps.set(id, idx)
        const name = item.type === 'command_execution' ? 'shell' : item.type
        const params = item.type === 'command_execution' ? { command: item.command || '' } : item
        out.push(step({ step_index: idx, step_type: 'tool', state: ev.type === 'item.started' ? 'ACTIVE' : (item.status === 'failed' ? 'ERROR' : 'DONE'), tool_name: name, tool_info: { parameters: params } }))
      }
    } else if (ev.type === 'turn.failed') {
      out.push({ event: 'result', conversation_id: sessionId, result: { status: 'ERROR', response: allText, error: ev.error?.message || 'Codex turn failed' } })
      finished = true
    } else if (ev.type === 'turn.completed') {
      const inTok = Number(ev.usage?.input_tokens || 0)
      const outTok = Number(ev.usage?.output_tokens || 0)
      out.push({ event: 'result', conversation_id: sessionId, result: { status: 'SUCCESS', response: allText, usage: { input_tokens: inTok, output_tokens: outTok, total_tokens: inTok + outTok, thinking_tokens: 0 } } })
      finished = true
    }
    return out
  }
  translate.finish = (code) => finished ? [] : [{ event: 'result', conversation_id: sessionId, result: { status: code === 0 ? 'SUCCESS' : 'ERROR', response: allText, error: code === 0 ? undefined : 'Codex CLI exited before completing the turn.' } }]
  return translate
}

const VERSION_DIR_RE = /^\d{4}\.\d{1,2}\.\d{1,2}(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/

function versionKey(name) {
  const [y, m, d] = name.split('-')[0].split('.')
  const stamp = (name.match(/^\S+?-(\d{2})-(\d{2})-(\d{2})-/) || []).slice(1).join('')
  return `${y}${m.padStart(2, '0')}${d.padStart(2, '0')}${stamp.padEnd(6, '0')}`
}

// The cursor-agent launcher is a .cmd/.ps1 wrapper on Windows (or shell wrapper on macOS/Linux);
// spawn its bundled node + index.js directly when present so prompts never go through shell quoting,
// or fall back to the native `cursor-agent` binary on macOS/Linux.
export function resolveCursorAgent(
  configured = '',
  {
    localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    home = os.homedir(),
    env = process.env,
    platform = process.platform
  } = {}
) {
  const isWin = platform === 'win32'
  const nodeName = isWin ? 'node.exe' : 'node'
  const nativeName = isWin ? 'cursor-agent.exe' : 'cursor-agent'
  const isFile = (p) => {
    try { return fs.statSync(p).isFile() } catch { return false }
  }
  const roots = []
  if (configured && fs.existsSync(configured)) {
    roots.push(fs.statSync(configured).isDirectory() ? configured : path.dirname(configured))
  }
  if (isWin) {
    roots.push(path.join(localAppData, 'cursor-agent'))
  } else {
    if (home) {
      roots.push(
        path.join(home, '.local', 'share', 'cursor-agent'),
        path.join(home, '.cursor-agent'),
        path.join(home, '.local', 'bin')
      )
    }
    if (env.XDG_DATA_HOME) roots.push(path.join(env.XDG_DATA_HOME, 'cursor-agent'))
    roots.push('/opt/homebrew/bin', '/usr/local/bin')
  }
  for (const root of roots) {
    if (isFile(path.join(root, nodeName)) && isFile(path.join(root, 'index.js'))) {
      return { node: path.join(root, nodeName), script: path.join(root, 'index.js'), version: path.basename(root) }
    }
    const versionsDir = path.join(root, 'versions')
    if (fs.existsSync(versionsDir)) {
      const latest = fs.readdirSync(versionsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && VERSION_DIR_RE.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => versionKey(b).localeCompare(versionKey(a)))
        .find((name) => isFile(path.join(versionsDir, name, nodeName)) || isFile(path.join(versionsDir, name, 'index.js')))
      if (latest) {
        const dir = path.join(versionsDir, latest)
        const node = isFile(path.join(dir, nodeName)) ? path.join(dir, nodeName) : process.execPath
        return { node, script: path.join(dir, 'index.js'), version: latest }
      }
    }
    if (!isWin && isFile(path.join(root, nativeName))) {
      return { node: path.join(root, nativeName), script: '', version: 'native' }
    }
  }
  if (!isWin) {
    for (const dir of String(env.PATH || '').split(path.delimiter)) {
      if (!dir) continue
      const candidate = path.join(dir, nativeName)
      if (isFile(candidate)) return { node: candidate, script: '', version: 'path' }
    }
  }
  return null
}

export function buildCursorArgs({ script, model, mode = 'auto', allowTools = true, conversationId = '', prompt }) {
  const args = script ? [script] : []
  args.push('-p', '--output-format', 'stream-json', '--stream-partial-output', '--trust')
  if (model) args.push('--model', model)
  if (!allowTools) args.push('--mode', 'ask')
  else if (mode === 'plan') args.push('--mode', 'plan')
  else if (mode !== 'accept-edits') args.push('--force')
  if (conversationId) args.push('--resume', conversationId)
  args.push(String(prompt || ''))
  return args
}

export function buildCursorEnv(baseEnv = process.env, { platform = process.platform, home = os.homedir() } = {}) {
  const env = { ...baseEnv, CURSOR_INVOKED_AS: 'cursor-agent' }
  if (!env.NODE_COMPILE_CACHE) {
    if (env.LOCALAPPDATA) env.NODE_COMPILE_CACHE = path.join(env.LOCALAPPDATA, 'cursor-compile-cache')
    else if (platform === 'darwin' && home) env.NODE_COMPILE_CACHE = path.join(home, 'Library', 'Caches', 'cursor-compile-cache')
    else if (home) env.NODE_COMPILE_CACHE = path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'cursor-compile-cache')
  }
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
            input_tokens: (u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0),
            output_tokens: u.outputTokens || 0,
            total_tokens: (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0),
            thinking_tokens: u.reasoningTokens || 0
          }
        }
      })
    }
    return out
  }
}

// OpenCode V2 ships a real platform binary, installed by `npm i -g @opencode/cli` into
// <prefix>/node_modules/@opencode/cli/bin/opencode.exe (npm's global shims in <prefix> are .cmd/.ps1).
export function resolveOpencodeCli(configured = '', { env = process.env, platform = process.platform } = {}) {
  const isWin = platform === 'win32'
  const exeName = isWin ? 'opencode.exe' : 'opencode'
  const isExe = (p) => {
    try {
      const st = fs.statSync(p)
      return st.isFile() && st.size > 0 && path.basename(p).toLowerCase() === exeName
    } catch { return false }
  }
  const fromDir = (dir) => {
    if (!dir) return ''
    const tries = [
      path.join(dir, exeName),
      path.join(dir, 'bin', exeName),
      path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', exeName),
      path.join(dir, 'node_modules', 'opencode-ai', 'bin', exeName)
    ]
    return tries.find(isExe) || ''
  }
  const result = (exe, source) => ({ exe, path: exe, version: opencodeVersion(exe), source })

  if (configured) {
    let st = null
    try { st = fs.statSync(configured) } catch { }
    if (st?.isFile()) {
      if (isExe(configured)) return result(configured, 'configured')
      // npm .cmd/.ps1 shim or any other launcher next to the package: resolve the real binary beside it.
      const found = fromDir(path.dirname(configured))
      return found ? result(found, 'configured') : null
    }
    if (st?.isDirectory()) {
      const found = fromDir(configured)
      return found ? result(found, 'configured') : null
    }
    return null
  }

  const roots = []
  if (env.APPDATA) roots.push(path.join(env.APPDATA, 'npm'))
  if (env.npm_config_prefix) roots.push(env.npm_config_prefix)
  if (env.LOCALAPPDATA) {
    roots.push(path.join(env.LOCALAPPDATA, 'Programs', 'opencode'))
    roots.push(path.join(env.LOCALAPPDATA, 'opencode'))
    roots.push(path.join(env.LOCALAPPDATA, 'npm'))
  }
  if (!isWin) roots.push('/opt/homebrew/bin', '/usr/local/bin')
  const home = env.USERPROFILE || env.HOME
  if (home) {
    roots.push(path.join(home, '.opencode', 'bin'))
    roots.push(path.join(home, '.opencode'))
    roots.push(path.join(home, '.local', 'bin'))
    roots.push(path.join(home, '.npm-global', 'bin'))
    if (isWin) roots.push(path.join(home, 'AppData', 'Roaming', 'npm'))
  }
  for (const root of roots) {
    const found = fromDir(root)
    if (found) return result(found, 'default')
  }
  const rawPath = env.PATH || env.Path || ''
  for (const dir of String(rawPath).split(path.delimiter)) {
    if (!dir) continue
    const p = path.join(dir, exeName)
    if (isExe(p)) return result(p, 'path')
  }
  return null
}

function opencodeVersion(exe) {
  const dirs = [path.dirname(path.dirname(exe)), path.dirname(exe)]
  for (const dir of dirs) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      if (pkg && typeof pkg.version === 'string' && /opencode/i.test(String(pkg.name || ''))) return pkg.version
    } catch { }
  }
  return ''
}

// https://opencode.ai/docs/cli/#run — flags: --format json, --model provider/model, --session <id>, --agent <name>, --auto.
// The prompt goes over stdin (no argv) to stay clear of the Windows 32k command-line cap.
export function buildOpencodeArgs({ model, mode = 'auto', allowTools = true, conversationId = '', prompt = '', standalone = false, promptViaStdin = true } = {}) {
  const args = ['run', '--format', 'json']
  if (standalone) args.push('--standalone')
  if (model && model !== 'auto') args.push('--model', model)
  if (conversationId) args.push('--session', conversationId)
  if (mode === 'plan' || !allowTools) args.push('--agent', 'plan')
  args.push('--auto')
  if (!promptViaStdin) args.push(String(prompt || ''))
  return args
}

export function buildOpencodeEnv(baseEnv = process.env) {
  return { ...baseEnv }
}

// `opencode models` prints one `provider/model` per line.
export function parseOpencodeModels(stdout) {
  const seen = new Set()
  const models = []
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.replace(/[\u200b-\u200d\ufeff]/g, '').trim()
    if (!line || !/^[A-Za-z0-9][\w.-]*\/[\w./:@+-]+$/.test(line)) continue
    if (seen.has(line)) continue
    seen.add(line)
    models.push({ id: line, label: line })
  }
  return models
}

export function curateOpencodeModels(models, { keep = [], limit = 150 } = {}) {
  const out = models.slice(0, limit)
  for (const id of keep) {
    if (id && id !== 'auto' && !out.some((m) => m.id === id)) {
      const found = models.find((m) => m.id === id)
      if (found) out.push(found)
    }
  }
  return out
}

// Translates `opencode run --format json` NDJSON (one `{ type, timestamp, sessionID, ... }` per line)
// into the agy event shape the rest of SCALVIS already understands. Call the returned `finish(code)`
// after the process closes: OpenCode emits no final result event, it just exits.
export function createOpencodeTranslator() {
  let sessionId = ''
  let nextStep = 1
  let replyStep = null
  let thinkStep = null
  let allText = ''
  let initSent = false
  let errorText = ''
  const startedAt = Date.now()
  let finished = false
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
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
  const addTokens = (t) => {
    if (!t || typeof t !== 'object') return
    tokens.input += Number(t.input || 0)
    tokens.output += Number(t.output || 0)
    tokens.reasoning += Number(t.reasoning || 0)
    tokens.cacheRead += Number(t.cache?.read ?? t.cacheRead ?? 0)
    tokens.cacheWrite += Number(t.cache?.write ?? t.cacheWrite ?? 0)
  }

  const translate = (ev) => {
    const out = []
    if (!ev || typeof ev !== 'object') return out
    if (ev.sessionID) sessionId = String(ev.sessionID)
    if (sessionId && !initSent) {
      initSent = true
      out.push({ event: 'init', conversation_id: sessionId })
    }
    const part = ev.part && typeof ev.part === 'object' ? ev.part : {}
    if (ev.type === 'text') {
      // text parts are already deltas (OpenCode prints text.slice(previous.length)).
      const delta = String(part.text || '')
      if (!delta) return out
      if (thinkStep !== null) {
        out.push(step({ step_index: thinkStep, step_type: 'thinking', state: 'DONE' }))
        thinkStep = null
      }
      if (replyStep === null) replyStep = nextStep++
      allText += delta
      out.push(step({ step_index: replyStep, step_type: 'agent_response', state: 'ACTIVE', text_delta: delta }))
    } else if (ev.type === 'reasoning') {
      if (thinkStep === null) {
        thinkStep = nextStep++
        out.push(step({ step_index: thinkStep, step_type: 'thinking', state: 'ACTIVE' }))
      }
    } else if (ev.type === 'tool_use') {
      closeOpen(out)
      const id = String(part.id || part.partID || `t${nextStep}`)
      const name = String(part.tool || 'tool')
      const input = part.state?.input && typeof part.state.input === 'object' ? part.state.input : {}
      let idx = toolSteps.get(id)
      if (idx === undefined) {
        idx = nextStep++
        toolSteps.set(id, idx)
      }
      const failed = part.state?.status === 'error'
      const start = Number(part.state?.time?.start)
      const end = Number(part.state?.time?.end)
      out.push(step({
        step_index: idx,
        step_type: 'tool',
        state: failed ? 'ERROR' : 'DONE',
        tool_name: name,
        tool_info: { parameters: input },
        duration_seconds: start && end ? Math.max(0, (end - start) / 1000) : undefined
      }))
    } else if (ev.type === 'step_finish') {
      addTokens(part.tokens)
      closeOpen(out)
    } else if (ev.type === 'error') {
      const message = ev.error?.message || (typeof ev.error === 'string' ? ev.error : '')
      if (message) errorText = errorText ? `${errorText}\n${message}` : String(message)
    }
    return out
  }

  translate.finish = (code = 0) => {
    const out = []
    if (finished) return out
    finished = true
    closeOpen(out)
    const failed = Boolean(errorText) || (Number.isFinite(Number(code)) && Number(code) !== 0)
    const total = tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite
    out.push({
      event: 'result',
      conversation_id: sessionId,
      result: {
        status: failed ? 'ERROR' : 'SUCCESS',
        response: allText.trim() ? allText : '',
        error: failed ? (errorText || `OpenCode exited with code ${code}`) : undefined,
        duration_seconds: (Date.now() - startedAt) / 1000,
        usage: {
          input_tokens: tokens.input + tokens.cacheRead + tokens.cacheWrite,
          output_tokens: tokens.output,
          total_tokens: total,
          thinking_tokens: tokens.reasoning
        }
      }
    })
    return out
  }

  return translate
}
