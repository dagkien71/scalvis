import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const { startServer, stopAllChildren } = await import('../server.mjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-run-recovery-'))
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
  const html = await (await fetch(`${base}/`)).text()
  token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
})

test.after(() => {
  server?.close()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

test('last-run endpoint reports a stale running run as interrupted with resume metadata', async () => {
  const empty = await api('GET', '/api/agy/last-run')
  assert.equal(empty.status, 200)
  assert.equal(empty.json.lastRun, null)

  fs.writeFileSync(path.join(dataDir, 'last-run.json'), JSON.stringify({
    runId: 'run_123',
    label: 'Task · FEAT-004',
    prompt: 'làm task chị Lý nói',
    engine: 'opencode',
    model: 'deepseek-v4.1-flash-free',
    mode: 'auto',
    conversationId: 'ses_abc',
    status: 'running'
  }), 'utf8')

  const res = await api('GET', '/api/agy/last-run')
  assert.equal(res.status, 200)
  assert.equal(res.json.lastRun.status, 'interrupted')
  assert.equal(res.json.lastRun.active, false)
  assert.equal(res.json.lastRun.prompt, 'làm task chị Lý nói')
  assert.equal(res.json.lastRun.conversationId, 'ses_abc')
  assert.equal(res.json.lastRun.label, 'Task · FEAT-004')
})

test('shutdown marks an active run as interrupted', () => {
  fs.writeFileSync(path.join(dataDir, 'last-run.json'), JSON.stringify({
    runId: 'run_456',
    status: 'running'
  }), 'utf8')
  stopAllChildren()
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'last-run.json'), 'utf8'))
  assert.equal(saved.status, 'interrupted')
})

test('clearing chat history also clears the saved last run', async () => {
  fs.writeFileSync(path.join(dataDir, 'last-run.json'), JSON.stringify({ runId: 'run_789', status: 'interrupted' }), 'utf8')
  const del = await api('DELETE', '/api/chat/history')
  assert.equal(del.status, 200)
  assert.equal(fs.existsSync(path.join(dataDir, 'last-run.json')), false)
  const res = await api('GET', '/api/agy/last-run')
  assert.equal(res.json.lastRun, null)
})
