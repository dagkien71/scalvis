import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import zlib from 'node:zlib'
import vm from 'node:vm'
import { createCursorTranslator, createCodexTranslator, createOpencodeTranslator } from '../agent-cli.mjs'
import { checkEnsurePrGate } from '../workflow-guards.mjs'
import { canResume } from '../chat-memory.mjs'

process.env.SCALVIS_EMBEDDED = '1'
const { startServer, stopAllChildren, fetchPublicSpecDoc } = await import('../server.mjs')

const active = []
const prevEnv = {
  SCALVIS_BOOTSTRAP_WORKSPACE: process.env.SCALVIS_BOOTSTRAP_WORKSPACE,
  SCALVIS_WORKSPACE_TYPE: process.env.SCALVIS_WORKSPACE_TYPE,
  SCALVIS_INSTANCE_NAME: process.env.SCALVIS_INSTANCE_NAME,
  SCALVIS_ISOLATED_INSTANCE: process.env.SCALVIS_ISOLATED_INSTANCE
}

function reqRaw({ port, path: reqPath, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        const text = res.headers['content-encoding'] === 'gzip'
          ? zlib.gunzipSync(buf).toString('utf8')
          : buf.toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { }
        resolve({ status: res.statusCode, headers: res.headers, rawBytes: buf.length, text, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

afterEach(async () => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  while (active.length) {
    const it = active.pop()
    try { stopAllChildren() } catch { }
    await new Promise((r) => it.server.close(r))
    for (const d of it.dirs) fs.rmSync(d, { recursive: true, force: true })
  }
})

test('CLI translators emit input_tokens + output_tokens for session token cap enforcement', () => {
  const ct = createCursorTranslator()
  const cRes = ct({ type: 'result', subtype: 'success', usage: { inputTokens: 150000, outputTokens: 2000, cacheReadTokens: 35000 } })
  assert.equal(cRes[0].result.usage.input_tokens, 185000)
  assert.equal(cRes[0].result.usage.output_tokens, 2000)

  const xt = createCodexTranslator()
  xt({ type: 'thread.started', thread_id: 'th_1' })
  const xRes = xt({ type: 'turn.completed', usage: { input_tokens: 190000, output_tokens: 1200 } })
  assert.equal(xRes[0].result.usage.input_tokens, 190000)

  const ot = createOpencodeTranslator()
  ot({ type: 'step_finish', sessionID: 'ses_1', part: { tokens: { input: 120000, output: 500, cache: { read: 70000 } } } })
  const oRes = ot.finish(0)
  assert.equal(oRes[0].result.usage.input_tokens, 190000)

  assert.equal(canResume({ conversationId: 's1', engine: 'cursor', model: 'auto', turnCount: 1, lastInputTokens: 185000 }, { conversationId: 's1', engine: 'cursor', model: 'auto' }), false)
})

test('Self-Dev bootstrap seeds isolated instance metadata, gzip works on /m and /api/tasks, and QA precheck validates vm.Script', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-devhub-opt-'))
  const fakeSelf = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-self-ws-'))
  fs.writeFileSync(path.join(fakeSelf, 'package.json'), JSON.stringify({ name: 'scalvis', version: '1.0.2' }))
  fs.writeFileSync(path.join(fakeSelf, 'server.mjs'), '// mock')
  fs.mkdirSync(path.join(fakeSelf, 'public', 'm'), { recursive: true })
  fs.writeFileSync(path.join(fakeSelf, 'public', 'index.html'), '<!doctype html><html><body><script>const ok=1;</script></body></html>')
  fs.writeFileSync(path.join(fakeSelf, 'public', 'm', 'index.html'), '<!doctype html><html><body><script>function broken( {</script></body></html>')

  process.env.SCALVIS_BOOTSTRAP_WORKSPACE = fakeSelf
  process.env.SCALVIS_WORKSPACE_TYPE = 'self'
  process.env.SCALVIS_INSTANCE_NAME = 'DevHub AI Team'
  process.env.SCALVIS_ISOLATED_INSTANCE = '1'

  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: dir })
  active.push({ server: srv.server, dirs: [dir, fakeSelf] })

  const root = await reqRaw({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  const cfgRes = await reqRaw({ port: srv.port, path: '/api/config', headers: auth })
  assert.equal(cfgRes.status, 200)
  assert.equal(cfgRes.json.instanceName, 'DevHub AI Team')
  assert.equal(cfgRes.json.isSelfDev, true)
  assert.equal(cfgRes.json.workspaceType, 'self')
  assert.equal(cfgRes.json.requireTesterGate, true)
  assert.equal(path.resolve(cfgRes.json.workspacePath), path.resolve(fakeSelf))

  const mobStatus = await reqRaw({ port: srv.port, path: '/api/mobile/status', headers: { Host: `localhost:${srv.port}` } })
  assert.equal(mobStatus.status, 200)
  assert.equal(mobStatus.json.instanceName, 'DevHub AI Team')
  assert.equal(mobStatus.json.isSelfDev, true)

  // Gzip compression check on /m (> 2KB)
  const mobGz = await reqRaw({ port: srv.port, path: '/m', headers: { Host: `localhost:${srv.port}`, 'Accept-Encoding': 'gzip' } })
  assert.equal(mobGz.status, 200)
  assert.equal(mobGz.headers['content-encoding'], 'gzip')
  assert.ok(mobGz.text.includes('SCALVIS Mobile'))

  // Create a task and verify QA precheck short-circuits with 0 tokens on broken <script> syntax in fakeSelf
  const created = await reqRaw({
    port: srv.port,
    path: '/api/tasks',
    method: 'POST',
    headers: auth,
    body: { title: 'Test mobile syntax check', category: 'Bug UI', status: 'todo' }
  })
  assert.equal(created.status, 200)
  const tid = created.json.task.id
  await reqRaw({
    port: srv.port,
    path: `/api/tasks/${tid}`,
    method: 'PATCH',
    headers: auth,
    body: { status: 'testing', manual: true }
  })
  const preRes = await reqRaw({
    port: srv.port,
    path: '/api/qa/precheck',
    method: 'POST',
    headers: auth,
    body: { taskId: tid }
  })
  assert.equal(preRes.status, 200)
  assert.equal(preRes.json.precheck.failed, true)
  assert.match(preRes.json.precheck.failureSummary, /SYNTAX_ERROR/)
})

test('run saves lastInputTokens into role session and triggers auto-compact on next turn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-tokcap-'))
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-tokws-'))
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-mockcur-'))
  const nodeTarget = path.join(binDir, process.platform === 'win32' ? 'node.exe' : 'node')
  try { fs.linkSync(process.execPath, nodeTarget) } catch { fs.copyFileSync(process.execPath, nodeTarget) }
  fs.writeFileSync(path.join(binDir, 'index.js'), [
    'const arg0 = process.argv[2] || "";',
    'if (arg0 === "--version") { console.log("1.0.0-mock"); process.exit(0); }',
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "heavy_sess_1", model: "auto" }));',
    'console.log(JSON.stringify({ type: "assistant", timestamp_ms: Date.now(), message: { content: [{ type: "text", text: "DONE_HEAVY" }] } }));',
    'console.log(JSON.stringify({ type: "result", subtype: "success", result: "DONE_HEAVY", usage: { inputTokens: 195000, outputTokens: 300 } }));',
    'process.exit(0);'
  ].join('\n'), 'utf8')

  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: dir, bypassQuotaPreflight: true })
  active.push({ server: srv.server, dirs: [dir, ws, binDir] })
  const root = await reqRaw({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  await reqRaw({
    port: srv.port,
    path: '/api/config',
    method: 'POST',
    headers: auth,
    body: { workspacePath: ws, agentEngine: 'cursor', cursorAgentPath: binDir, cursorDefaultModel: 'auto' }
  })

  const run1 = await reqRaw({
    port: srv.port,
    path: '/api/pm/run',
    method: 'POST',
    headers: auth,
    body: { prompt: 'hello' }
  })
  assert.equal(run1.status, 200)
  assert.ok(run1.text.includes('DONE_HEAVY'))

  const hist = JSON.parse(fs.readFileSync(path.join(dir, 'pm-chat-history.json'), 'utf8'))
  assert.equal(hist.session.conversationId, 'heavy_sess_1')
  assert.equal(hist.session.lastInputTokens, 195000)

  // Next request passing conversationId='heavy_sess_1' must auto-reset due to 195000 >= 180000
  const run2 = await reqRaw({
    port: srv.port,
    path: '/api/pm/run',
    method: 'POST',
    headers: auth,
    body: { prompt: 'next', conversationId: 'heavy_sess_1' }
  })
  assert.equal(run2.status, 200)
  assert.ok(run2.text.includes('Auto-Compact'))
})

test('checkEnsurePrGate enforces strict tester+staging by default and supports QA-only mode when explicitly requested', () => {
  const tasks = [{ id: 't1', code: 'TASK-1', branchName: 'feat/x', status: 'testing', qaVerdict: 'pass', testerApproved: false, stagingVerified: false }]
  const strict = checkEnsurePrGate({ branch: 'feat/x', tasks })
  assert.equal(strict.ok, false)
  assert.equal(strict.reason, 'missing_tester_approval')

  const selfMode = checkEnsurePrGate({ branch: 'feat/x', tasks, requireTesterApproval: false, requireStagingVerification: false })
  assert.equal(selfMode.ok, true)
})

test('public/m/index.html and public/index.html inline scripts pass vm.Script validation and include DevHub flavor assets', () => {
  for (const rel of ['public/m/index.html', 'public/index.html']) {
    const html = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    assert.ok(scripts.length > 0)
    for (let i = 0; i < scripts.length; i++) {
      if (scripts[i][1].trim()) new vm.Script(scripts[i][1], { filename: `${rel}#${i}` })
    }
  }
  assert.ok(fs.readFileSync(path.join(process.cwd(), 'public/m/index.html'), 'utf8').includes('data-flavor="devhub"'))
  assert.ok(fs.readFileSync(path.join(process.cwd(), 'public/index.html'), 'utf8').includes('flavor-devhub'))
  for (const asset of [
    'assets/devhub.ico',
    'public/devhub.ico',
    'public/devhub-mark.svg',
    'public/icons/devhub-128.png',
    'public/icons/devhub-256.png',
    'public/m/manifest-devhub.json',
    'public/manifest-devhub.json'
  ]) {
    assert.equal(fs.existsSync(path.join(process.cwd(), asset)), true, `${asset} should exist`)
  }
})

test('fetchPublicSpecDoc parses HackMD, GitHub Gist, Google Docs & GitHub Issues and extracts Figma URLs', async () => {
  const seenUrls = []
  const mockFetch = async (u) => {
    seenUrls.push(u)
    if (u === 'https://hackmd.io/AbCdEf12/download') {
      return new Response('# DevHub Spec\n\nFigma: https://www.figma.com/design/abc123/DevHub?node-id=1-2', {
        status: 200,
        headers: { 'content-type': 'text/markdown; charset=utf-8' }
      })
    }
    if (u === 'https://api.github.com/gists/0123456789abcdef') {
      return new Response(JSON.stringify({
        description: 'Gist Spec',
        files: { 'spec.md': { filename: 'spec.md', content: '# Gist Title\nSee https://www.figma.com/design/xyz999/App' } }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (u === 'https://docs.google.com/document/d/doc12345/export?format=txt') {
      return new Response('# GDoc Spec\nImplement screen A', { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    if (u === 'https://api.github.com/repos/scalably/demo/issues/42') {
      return new Response(JSON.stringify({ number: 42, title: 'Fix mobile header', body: 'Align title' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response('Not Found', { status: 404 })
  }

  const hackmd = await fetchPublicSpecDoc('https://hackmd.io/AbCdEf12', { fetchImpl: mockFetch })
  assert.equal(hackmd.ok, true)
  assert.equal(hackmd.source, 'public-fetch')
  assert.equal(hackmd.title, 'DevHub Spec')
  assert.deepEqual(hackmd.figmaUrls, ['https://www.figma.com/design/abc123/DevHub?node-id=1-2'])

  const gist = await fetchPublicSpecDoc('https://gist.github.com/kien/0123456789abcdef', { fetchImpl: mockFetch })
  assert.equal(gist.ok, true)
  assert.equal(gist.title, 'Gist Spec')
  assert.deepEqual(gist.figmaUrls, ['https://www.figma.com/design/xyz999/App'])

  const gdoc = await fetchPublicSpecDoc('https://docs.google.com/document/d/doc12345/edit', { fetchImpl: mockFetch })
  assert.equal(gdoc.ok, true)
  assert.equal(gdoc.title, 'GDoc Spec')

  const issue = await fetchPublicSpecDoc('https://github.com/scalably/demo/issues/42', { fetchImpl: mockFetch })
  assert.equal(issue.ok, true)
  assert.equal(issue.title, '#42 Fix mobile header')

  const nonPublic = await fetchPublicSpecDoc('https://md.is.community/#/workspace/file/123', { fetchImpl: mockFetch })
  assert.equal(nonPublic, null)
  assert.equal(seenUrls.length, 4)
})
