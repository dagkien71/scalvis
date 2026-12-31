import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { formatTranscript } from '../chat-memory.mjs'
const { startServer } = await import('../server.mjs')

const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8')
const scriptText = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n')

function extractFn(src, signature) {
  const start = src.indexOf(signature)
  assert.ok(start >= 0, `Could not find ${signature}`)
  let depth = 0
  let started = false
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') { depth++; started = true }
    else if (src[i] === '}') {
      depth--
      if (started && depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`Unbalanced braces for ${signature}`)
}

const sandbox = {}
vm.runInNewContext([
  extractFn(scriptText, 'function escapeHtml('),
  extractFn(scriptText, 'function appendStreamDelta('),
  extractFn(scriptText, 'function renderMarkdownTables('),
  extractFn(scriptText, 'function formatInlineMd('),
  extractFn(scriptText, 'function formatMarkdownBlock('),
  extractFn(scriptText, 'function formatMarkdown(')
].join('\n'), sandbox)

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-collab-e2e-'))
const dataDir = path.join(root, 'userdata')
let server
let base = ''
let token = ''

async function api(method, pathname, body) {
  const r = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
    body: body ? JSON.stringify(body) : undefined
  })
  return { status: r.status, json: await r.json() }
}

test.before(async () => {
  const started = await startServer({ port: 0, userDataDir: dataDir })
  server = started.server
  base = started.url
  const page = await (await fetch(`${base}/`)).text()
  token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
})

test.after(() => {
  server?.close()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

test('formatMarkdown renders real GFM pipe tables into HTML <table> (exact user screenshot case)', () => {
  const input = [
    'Đã cập nhật **TASK-43**.',
    '',
    '| Task | Phạm vi | Nhánh |',
    '|---|---|---|',
    '| TASK-44 | FEAT-004 – Pass Page | `feat/feat-004-01` cần xác nhận |',
    '| TASK-45 | FEAT-003 – Pass Settings | Chờ xác nhận |'
  ].join('\n')
  const rendered = sandbox.formatMarkdown(input)
  assert.ok(rendered.includes('<table class="md-table">'), 'should render table element')
  assert.ok(rendered.includes('<thead><tr><th>Task</th><th>Phạm vi</th><th>Nhánh</th></tr></thead>'))
  assert.ok(rendered.includes('<td>TASK-44</td>'))
  assert.ok(rendered.includes('<td><code>feat/feat-004-01</code> cần xác nhận</td>'))
  assert.ok(!rendered.includes('|---|---|---|'), 'raw separator row must not appear')
})

test('appendStreamDelta separates text across different tool/response steps without gluing sentences', () => {
  const ref = { step: null }
  let text = ''
  text = sandbox.appendStreamDelta(text, 'Mình sẽ ghi vào Chờ dagkien.', ref, 1)
  text = sandbox.appendStreamDelta(text, 'TASK-43 đang ở trạng thái in_progress.', ref, 3)
  text = sandbox.appendStreamDelta(text, ' Đang kiểm tra tiếp.', ref, 3)
  assert.equal(text, 'Mình sẽ ghi vào Chờ dagkien.\n\nTASK-43 đang ở trạng thái in_progress. Đang kiểm tra tiếp.')
})

test('OPS runner passes object { ok } to think.finish and appends user card only once', () => {
  const opsFn = scriptText.slice(scriptText.indexOf('async function runOpsPrompt'), scriptText.indexOf('async function verifyAllStagingWithOps'))
  assert.ok(opsFn.includes('think.finish({ ok: okOut'))
  assert.ok(!opsFn.includes('think.finish(okOut)'))
  assert.equal((opsFn.match(/appendOpsMessage\('user'/g) || []).length, 1)
})

test('POST /api/agents/message returns real error when CLI missing and config persists autoShipCheckMain', async () => {
  // Persisting autoShipCheckMain config flag works
  const setOff = await api('POST', '/api/config', { autoShipCheckMain: false })
  assert.equal(setOff.status, 200)
  assert.equal(setOff.json.autoShipCheckMain, false)
  const setOn = await api('POST', '/api/config', { autoShipCheckMain: true })
  assert.equal(setOn.status, 200)
  assert.equal(setOn.json.autoShipCheckMain, true)

  // Missing CLI must fail loudly with 404 (not fake 200 "đã nhận tin nhắn")
  const cfgPath = path.join(dataDir, 'config.json')
  const cur = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cur, agentEngine: 'codex', codexCliPath: 'C:\\nonexistent\\codex.exe' }), 'utf8')
  const missing = await api('POST', '/api/agents/message', { fromRole: 'BA', toRole: 'DEV', message: 'ping' })
  assert.equal(missing.status, 404)
  assert.ok(missing.json.error)
})

test('SCALVIS PM snapshot, history API, and UI tab work cleanly', async () => {
  const snap = await api('GET', '/api/pm/snapshot')
  assert.equal(snap.status, 200)
  assert.ok(Array.isArray(snap.json.openTasks))
  assert.ok(Array.isArray(snap.json.pendingEscalations))
  assert.ok(snap.json.agents && typeof snap.json.agents.dev?.running === 'boolean')

  const put = await api('PUT', '/api/pm/history', { html: '<div class="msg-card">PM test</div>', conversationId: 'pm-conv-1' })
  assert.equal(put.status, 200)
  const get = await api('GET', '/api/pm/history')
  assert.equal(get.status, 200)
  assert.equal(get.json.conversationId, 'pm-conv-1')

  assert.ok(html.includes('id="tabPmView"'))
  assert.ok(html.includes('id="pmPane"'))
  assert.ok(html.includes('id="btnPmOrchestrate"'))
})

test('formatMarkdown collapses ---DETAILS--- into a native <details> drawer and formatTranscript compresses old details', () => {
  const input = [
    '✅ XONG: Đã sửa TASK-16.',
    '- Commit `abc123` đã push `origin/develop`.',
    '---DETAILS---',
    '- File: `GroupOwnerMembersView.tsx`',
    '- `npx tsc --noEmit`: 0 errors'
  ].join('\n')
  const rendered = sandbox.formatMarkdown(input)
  assert.ok(rendered.includes('✅ XONG: Đã sửa TASK-16.'))
  assert.ok(rendered.includes('<details class="md-details"><summary>Chi tiết kỹ thuật (2 dòng)</summary>'))
  assert.ok(rendered.includes('<code>GroupOwnerMembersView.tsx</code>'))
  assert.ok(!rendered.includes('---DETAILS---'))

  const turns = [
    { role: 'assistant', text: '✅ XONG cũ\n---DETAILS---\nlog rất dài cũ 1' },
    { role: 'user', text: 'ok' },
    { role: 'assistant', text: 'turn 2' },
    { role: 'user', text: 'tiếp' },
    { role: 'assistant', text: '✅ XONG mới\n---DETAILS---\nlog chi tiết mới giữ nguyên' }
  ]
  const out = formatTranscript(turns, { keepDetailsForRecent: 4 })
  assert.ok(out.text.includes('✅ XONG cũ\n[chi tiết kỹ thuật đã nén]'), 'old turn details should be compressed')
  assert.ok(!out.text.includes('log rất dài cũ 1'), 'old verbose log should be stripped')
  assert.ok(out.text.includes('log chi tiết mới giữ nguyên'), 'recent turn details must stay intact')
})

test('captureFigma accepts minimized Figma UI (Show UI / toolbar) instead of timing out on hidden Layers panel', () => {
  const headlessSrc = fs.readFileSync(path.resolve('electron-headless.cjs'), 'utf8')
  const startIdx = headlessSrc.indexOf('function captureFigma({')
  const capFn = headlessSrc.slice(startIdx, headlessSrc.indexOf("setAuthFlag('figma', true)", startIdx))
  assert.ok(capFn.includes('button[aria-label="Show UI"]'), 'captureFigma must recognize minimized Figma UI')
  assert.ok(!capFn.includes('if (!hasCanvas || !hasLeft ||'), 'captureFigma must not require Layers panel to be expanded')
})

test('safeStorage vault, MD/Staging auto-login, Figma REST API, Discord keep-alive, and scoped Discord react are wired cleanly', () => {
  const headlessSrc = fs.readFileSync(path.resolve('electron-headless.cjs'), 'utf8')
  assert.ok(headlessSrc.includes('safeStorage.encryptString'), 'vault must encrypt secrets with Electron safeStorage')
  assert.ok(headlessSrc.includes("blocked: 'captcha'") && headlessSrc.includes("blocked: '2fa'"), 'auto-login must abort on CAPTCHA/2FA')
  assert.ok(headlessSrc.includes('https://api.figma.com/v1/images/'), 'captureFigma must support Figma REST API 2x export')
  assert.ok(headlessSrc.includes('function startDiscordKeepAlive'), 'Discord keep-alive timer must exist')
  assert.ok(headlessSrc.includes('const verifyReactedOnLi ='), 'reactDiscordMessage must verify reaction in target li DOM')

  const srvSrc = fs.readFileSync(path.resolve('server.mjs'), 'utf8')
  assert.ok(srvSrc.includes("pathname === '/api/accounts/vault'"), 'server must expose /api/accounts/vault')
  assert.ok(srvSrc.includes("pathname === '/api/accounts/keepalive'"), 'server must expose /api/accounts/keepalive')

  const htmlSrc = fs.readFileSync(path.resolve('public/index.html'), 'utf8')
  assert.ok(htmlSrc.includes('vaultMdEmail') && htmlSrc.includes('vaultFigmaToken') && htmlSrc.includes('discordKeepAliveToggle'), 'Accounts UI must expose vault & keep-alive controls')
})

test('async inter-agent dispatches use full agent timeout, auto-resume once on timeout, and persist DEV last-run', () => {
  const srv = fs.readFileSync(path.resolve('server.mjs'), 'utf8')
  const fn = srv.slice(srv.indexOf('async function handleInterAgentMessage'), srv.indexOf('function escalationRule'))
  assert.ok(fn.includes('isAsyncDispatch ? fullTimeoutMs : Math.min(fullTimeoutMs, 300000)'))
  assert.ok(fn.includes('if (isAsyncDispatch && aiRes?.timedOut && !aiRes?.quota)'))
  assert.ok(fn.includes("status: ok ? 'done' : 'interrupted'"))
  assert.ok(fn.includes('[CẢNH BÁO DỪNG GIỮA CHỪNG]'))

  const opsFn = srv.slice(srv.indexOf('function buildOpsPrompt'), srv.indexOf('function buildBaPrompt'))
  assert.ok(opsFn.includes('CURRENT X-Scalvis-Token (ALWAYS use this latest token): ${AGENT_API_TOKEN}'), 'resumed OPS prompt must include fresh AGENT_API_TOKEN after restart')
})
