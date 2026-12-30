import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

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

async function bootTempServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-sync-test-'))
  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: dir })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  active.push({ server: srv.server, dir })
  return { port: srv.port, token, dir }
}

afterEach(async () => {
  while (active.length) {
    const it = active.pop()
    try { stopAllChildren() } catch { }
    await new Promise((r) => it.server.close(r))
    fs.rmSync(it.dir, { recursive: true, force: true })
  }
})

test('2-way sync: /api/agents/live, /api/sync/events auth + live chat_history broadcast + per-role stop', async () => {
  const { port, token } = await bootTempServer()
  const auth = { Host: `localhost:${port}`, 'X-Scalvis-Token': token }

  // Unauthenticated SSE rejected
  const unauth = await reqHttp({ port, path: '/api/sync/events', headers: { Host: `localhost:${port}` } })
  assert.equal(unauth.status, 401)

  // Live snapshot returns all 5 roles
  const live = await reqHttp({ port, path: '/api/agents/live', headers: auth })
  assert.equal(live.status, 200)
  for (const r of ['pm', 'ba', 'dev', 'qa', 'ops']) {
    assert.equal(live.json.roles[r].busy, false)
  }

  // Open SSE stream and confirm initial agent_state + live chat_history broadcast on PUT /api/pm/history
  const received = await new Promise((resolve, reject) => {
    const events = []
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/api/sync/events', method: 'GET', headers: auth
    }, (res) => {
      assert.equal(res.statusCode, 200)
      let buf = ''
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        if (buf.includes('event: agent_state') && !events.includes('agent_state')) {
          events.push('agent_state')
          reqHttp({
            port, path: '/api/pm/history', method: 'PUT', headers: auth,
            body: { html: '<div class="msg-card msg-user"><div class="msg-body">sync hello</div></div>', conversationId: 'c1' }
          }).catch(reject)
        }
        if (buf.includes('event: chat_history') && buf.includes('"role":"pm"') && buf.includes('"origin":"desktop"')) {
          events.push('chat_history')
          req.destroy()
          resolve(events)
        }
      })
    })
    req.on('error', () => { })
    req.end()
    setTimeout(() => { req.destroy(); reject(new Error('SSE timeout')) }, 4000)
  })
  assert.deepEqual(received, ['agent_state', 'chat_history'])

  // Per-role stop returns role-scoped result without killing all
  const stopPm = await reqHttp({
    port, path: '/api/agy/stop', method: 'POST', headers: auth,
    body: { role: 'pm' }
  })
  assert.equal(stopPm.status, 200)
  assert.equal(stopPm.json.stopped, true)
  assert.equal(stopPm.json.role, 'pm')
  assert.equal(stopPm.json.all, undefined)

  // Unknown runId does NOT fall through to kill all processes
  const stopMissing = await reqHttp({
    port, path: '/api/agy/stop', method: 'POST', headers: auth,
    body: { runId: 'nonexistent_run_123' }
  })
  assert.equal(stopMissing.status, 200)
  assert.equal(stopMissing.json.killedProcess, false)
})
