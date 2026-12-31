import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import vm from 'node:vm'

process.env.SCALVIS_EMBEDDED = '1'
const { startServer, stopAllChildren } = await import('../server.mjs')

const active = []

function reqHttp({ port, path: reqPath, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null
    const req = http.request({
      hostname: '127.0.0.1', port, path: reqPath, method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { data += c })
      res.on('end', () => {
        let json = null; try { json = JSON.parse(data) } catch { }
        resolve({ status: res.statusCode, headers: res.headers, text: data, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function bootTempWithSlowCli() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-handoff-test-'))
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-handoff-cli-'))
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-handoff-ws-'))

  // Mock a Cursor CLI bundle (node.exe + index.js) that delays briefly so we observe mid-run persistence
  const nodeTarget = path.join(binDir, process.platform === 'win32' ? 'node.exe' : 'node')
  try { fs.linkSync(process.execPath, nodeTarget) } catch { fs.copyFileSync(process.execPath, nodeTarget) }
  fs.writeFileSync(path.join(binDir, 'index.js'), [
    'const arg0 = process.argv[2] || "";',
    'if (arg0 === "--version") { console.log("1.0.0-mock"); process.exit(0); }',
    'setTimeout(() => {',
    '  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "ses_handoff_1", model: "mock" }));',
    '  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Handoff OK!" }] } }));',
    '  console.log(JSON.stringify({ type: "result", subtype: "success", result: "Handoff OK!" }));',
    '  process.exit(0);',
    '}, 350);'
  ].join('\n'), 'utf8')

  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: dir })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const cfgRes = await reqHttp({
    port: srv.port, path: '/api/config', method: 'POST',
    headers: { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token },
    body: { agentEngine: 'cursor', cursorAgentPath: binDir, cursorDefaultModel: 'auto', workspacePath: wsDir }
  })
  assert.equal(cfgRes.status, 200)
  active.push({ server: srv.server, dirs: [dir, binDir, wsDir] })
  return { port: srv.port, token, dir }
}

afterEach(async () => {
  while (active.length) {
    const it = active.pop()
    try { stopAllChildren() } catch { }
    await new Promise((r) => it.server.close(r))
    for (const d of it.dirs) fs.rmSync(d, { recursive: true, force: true })
  }
})

test('Mobile /api/agy/run persists user turn immediately before completion without duplicating it', async () => {
  const { port, token, dir } = await bootTempWithSlowCli()
  const auth = { Host: `localhost:${port}`, 'X-Scalvis-Token': token }

  const streamPromise = new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      runId: 'm_dev_handoff_1',
      prompt: 'Thực hiện task TASK-99: Fix layout',
      displayPrompt: 'Thực hiện **TASK-99**: Fix layout',
      source: 'mobile',
      label: 'Task · TASK-99'
    })
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/api/agy/run', method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, raw }))
    })
    req.on('error', reject)
    req.write(payload)
    req.end()
  })

  // Check mid-run (~120ms): user bubble MUST already exist in chat-history.json so tab switches or Desktop see it immediately
  await new Promise((r) => setTimeout(r, 150))
  const midHist = JSON.parse(fs.readFileSync(path.join(dir, 'chat-history.json'), 'utf8'))
  const userMatchesMid = midHist.html.match(/Bạn \(Mobile\)/g) || []
  assert.equal(userMatchesMid.length, 1, 'User turn should appear in chat-history immediately on start')
  assert.ok(midHist.html.includes('Thực hiện **TASK-99**: Fix layout'))
  assert.match(midHist.html, /data-ts="\d{4}-\d{2}-\d{2}T/)
  assert.match(midHist.html, /class="msg-time"/)

  const done = await streamPromise
  assert.equal(done.status, 200)
  assert.match(done.raw, /Handoff OK!/)

  const endHist = JSON.parse(fs.readFileSync(path.join(dir, 'chat-history.json'), 'utf8'))
  const userMatchesEnd = endHist.html.match(/Bạn \(Mobile\)/g) || []
  assert.equal(userMatchesEnd.length, 1, 'User turn must NOT be duplicated on completion')
  assert.ok(endHist.html.includes('Handoff OK!'))
})

test('Desktop and Mobile Dev handoff compile cleanly and wire status update + queue + history safety + timestamps', () => {
  const desktop = fs.readFileSync(path.join(process.cwd(), 'public/index.html'), 'utf8')
  const mobile = fs.readFileSync(path.join(process.cwd(), 'public/m/index.html'), 'utf8')
  for (const [name, html] of [['public/index.html', desktop], ['public/m/index.html', mobile]]) {
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1])
    assert.ok(html.length > 0, name)
  }
  assert.ok(desktop.includes("submitOrQueueUserMessage('dev', prompt"))
  assert.ok(desktop.includes("task.status === 'blocked' || task.status === 'done'"))
  assert.ok(desktop.includes("inner.insertAdjacentHTML('beforeend', h.html)"))
  assert.ok(desktop.includes('chatSave.restoring'))
  assert.ok(desktop.includes('formatMsgClockTime'))
  assert.ok(mobile.includes('await loadRoomHistory(targetRoom);'))
  assert.ok(mobile.includes('ĐANG CHỜ ${esc(rObj?.label'))
  assert.ok(mobile.includes('fmtMsgTime('))
  assert.ok(mobile.includes('msg-u-time'))
})
