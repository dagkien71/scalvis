import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { canResume } from '../chat-memory.mjs'
const { startServer } = await import('../server.mjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-role-session-'))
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

test('BA history PUT preserves matching session metadata and clears it on reset or mismatch', async () => {
  const file = path.join(dataDir, 'ba-chat-history.json')
  fs.writeFileSync(file, JSON.stringify({
    html: '<p>old</p>',
    conversationId: 'conv-agy-1',
    session: { conversationId: 'conv-agy-1', engine: 'agy', model: 'gemini-4-hydrogen-high' }
  }), 'utf8')

  const keep = await api('PUT', '/api/ba/history', { html: '<p>updated</p>', conversationId: 'conv-agy-1' })
  assert.equal(keep.status, 200)
  const saved1 = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(saved1.session, { conversationId: 'conv-agy-1', engine: 'agy', model: 'gemini-4-hydrogen-high' })

  const changed = await api('PUT', '/api/ba/history', { html: '<p>switched</p>', conversationId: 'conv-other' })
  assert.equal(changed.status, 200)
  const saved2 = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved2.session, null)

  const cleared = await api('PUT', '/api/ba/history', { html: '', conversationId: '' })
  assert.equal(cleared.status, 200)
  const saved3 = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved3.session, null)
})

test('canResume rejects cross-engine and legacy untagged role sessions', () => {
  assert.equal(canResume(null, { conversationId: '01a2a7d5-1cc5-72b1-afb1-cf831e2c22e2', engine: 'agy', model: 'gemini-4-hydrogen-high' }), false)
  assert.equal(canResume(
    { conversationId: '01a2a7d5-1cc5-72b1-afb1-cf831e2c22e2', engine: 'codex', model: 'auto' },
    { conversationId: '01a2a7d5-1cc5-72b1-afb1-cf831e2c22e2', engine: 'agy', model: 'gemini-4-hydrogen-high' }
  ), false)
  assert.equal(canResume(
    { conversationId: 'conv-agy-1', engine: 'agy', model: 'gemini-4-hydrogen-high' },
    { conversationId: 'conv-agy-1', engine: 'agy', model: 'gemini-4-hydrogen-high' }
  ), true)
})
