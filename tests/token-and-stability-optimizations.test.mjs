import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { canResume } from '../chat-memory.mjs'
import { startServer } from '../server.mjs'

async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-opt-'))
  const started = await startServer({
    port: 0,
    userDataDir: dir,
    headless: {
      checkLocalhost: async (url) => ({ ok: true, url, overflowX: false })
    }
  })
  const html = await (await fetch(`${started.url}/`)).text()
  const tok = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1] || ''
  const headers = { 'Content-Type': 'application/json', 'X-Scalvis-Token': tok }
  try {
    await fn({ url: started.url, headers, dir })
  } finally {
    await new Promise((resolve) => started.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('canResume auto-resets bloated sessions past turnCount or input token ceiling', () => {
  const base = { conversationId: 'c1', engine: 'agy', model: 'm1', turnCount: 5, lastInputTokens: 40000 }
  assert.equal(canResume(base, { conversationId: 'c1', engine: 'agy', model: 'm1' }), true)
  assert.equal(canResume({ ...base, turnCount: 14 }, { conversationId: 'c1', engine: 'agy', model: 'm1' }), false)
  assert.equal(canResume({ ...base, lastInputTokens: 185000 }, { conversationId: 'c1', engine: 'agy', model: 'm1' }), false)
})

test('GET /api/tasks supports status=open & compact=1, GET /api/tasks/:id returns full task, and future [Lịch] auto-blocks', async () => {
  await withServer(async ({ url, headers }) => {
    // 1. Create a done task with huge description
    const rDone = await fetch(`${url}/api/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: 'TASK-01', title: 'Done task', status: 'done', description: 'X'.repeat(8000) })
    }).then((r) => r.json())
    assert.equal(rDone.ok, true)

    // 2. Create an open task
    const rOpen = await fetch(`${url}/api/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: 'TASK-02', title: 'Active task', status: 'todo', description: 'Y'.repeat(5000) })
    }).then((r) => r.json())
    assert.equal(rOpen.ok, true)

    // 3. Create a future-scheduled task -> must auto-block!
    const nextYear = new Date().getFullYear() + 1
    const rFuture = await fetch(`${url}/api/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        code: 'TASK-03',
        title: `[Lịch 15/06/${nextYear}] Future feature`,
        status: 'todo',
        description: 'Starts next year'
      })
    }).then((r) => r.json())
    assert.equal(rFuture.task.status, 'blocked')
    assert.equal(rFuture.task.startDate, `${nextYear}-06-15`)

    // Compact open query excludes done & blocked AND omits huge description
    const compactRes = await fetch(`${url}/api/tasks?status=open&compact=1`, { headers }).then((r) => r.json())
    assert.equal(compactRes.tasks.length, 1)
    assert.equal(compactRes.tasks[0].code, 'TASK-02')
    assert.equal(compactRes.tasks[0].description, undefined)

    // Single task lookup by code returns full description
    const single = await fetch(`${url}/api/tasks/TASK-02`, { headers }).then((r) => r.json())
    assert.equal(single.ok, true)
    assert.equal(single.task.description.length, 5000)
  })
})

test('POST /api/escalations dedupes identical pending escalations and QA↔Dev loops', async () => {
  await withServer(async ({ url, headers }) => {
    const p1 = await fetch(`${url}/api/escalations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 't_33', taskCode: 'TASK-33', title: 'TASK-33: QA ↔ Dev đã đối chất 1 vòng nhưng chưa chốt' })
    }).then((r) => r.json())
    assert.equal(p1.ok, true)
    assert.equal(p1.deduped, undefined)

    const p2 = await fetch(`${url}/api/escalations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 't_33', taskCode: 'TASK-33', title: 'TASK-33: QA ↔ Dev đã đối chất 1 vòng nhưng chưa chốt' })
    }).then((r) => r.json())
    assert.equal(p2.ok, true)
    assert.equal(p2.deduped, true)
    assert.equal(p2.item.repeatCount, 2)
    assert.equal(p2.store.items.length, 1)
  })
})

test('PUT /api/qa/history trims oversized HTML and POST /api/preview/qa fast-fails on down localhost port', async () => {
  await withServer(async ({ url, headers }) => {
    const hugeHtml = '<div class="card">hello</div>'.repeat(15000) // ~435 KB
    const putRes = await fetch(`${url}/api/qa/history`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ html: hugeHtml, conversationId: 'qa1' })
    })
    assert.equal(putRes.status, 200)
    const got = await fetch(`${url}/api/qa/history`, { headers }).then((r) => r.json())
    assert.ok(got.html.length <= 260 * 1024, `expected trimmed html <= 260KB, got ${got.html.length}`)

    const qaDown = await fetch(`${url}/api/preview/qa`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'http://127.0.0.1:39999/test' })
    }).then((r) => r.json())
    assert.equal(qaDown.ok, false)
    assert.equal(qaDown.serverDown, true)
  })
})
