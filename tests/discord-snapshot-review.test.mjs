import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import vm from 'node:vm'

process.env.SCALVIS_EMBEDDED = '1'
const { startServer, stopAllChildren } = await import('../server.mjs')

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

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
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        const text = buf.toString('utf8')
        let json = null; try { json = JSON.parse(text) } catch { }
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function bootWithCaptureMock() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-snap-test-'))
  const capturedUrls = []
  const srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    userDataDir: dir,
    headless: {
      captureDiscordMessage: async ({ url, outPath }) => {
        capturedUrls.push(url)
        if (outPath) {
          fs.mkdirSync(path.dirname(outPath), { recursive: true })
          fs.writeFileSync(outPath, TINY_PNG)
        }
        const m = String(url || '').match(/(\d{15,22})$/)
        return {
          ok: true,
          url,
          messageId: m ? m[1] : '',
          outPath,
          width: 720,
          height: 180,
          byteLength: TINY_PNG.length
        }
      }
    }
  })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  active.push({ server: srv.server, dirs: [dir] })
  return { port: srv.port, token, dir, capturedUrls }
}

afterEach(async () => {
  while (active.length) {
    const it = active.pop()
    try { stopAllChildren() } catch { }
    await new Promise((r) => it.server.close(r))
    for (const d of it.dirs) fs.rmSync(d, { recursive: true, force: true })
  }
})

test('Discord snapshot capture is 0-token, read-only on done tasks, and auto-runs on task creation', async () => {
  const { port, token, capturedUrls } = await bootWithCaptureMock()
  const auth = { Host: `localhost:${port}`, 'X-Scalvis-Token': token }

  // Seed a finished done+merged task, a done task missing message ID, and raw headless check
  await reqHttp({
    port, path: '/api/tasks', method: 'POST', headers: auth,
    body: {
      tasks: [
        {
          id: 't_done_1',
          code: 'TASK-67',
          title: 'Member Detail: Tooltip question mark',
          status: 'done',
          progress: 100,
          mergedToMain: true,
          discordUrl: 'https://discord.com/channels/@me/1376502823919030414/1587783852091248721',
          createdAt: '2026-12-30T10:00:00.000Z'
        },
        {
          id: 't_no_msg',
          code: 'TASK-63',
          title: 'Group Members debounce',
          status: 'done',
          progress: 100,
          discordUrl: '',
          createdAt: '2026-12-30T09:00:00.000Z'
        }
      ]
    }
  })

  // Bulk PM snapshot capture: captures TASK-67, skips TASK-63, keeps TASK-67 status=done & mergedToMain=true
  const batch = await reqHttp({
    port, path: '/api/tasks/capture-discord-snapshots', method: 'POST', headers: auth,
    body: { limit: 8, status: 'all' }
  })
  assert.equal(batch.status, 200)
  assert.equal(batch.json.ok, true)
  assert.equal(batch.json.capturedCount, 1)
  assert.equal(batch.json.skippedCount, 1)
  assert.equal(batch.json.captured[0].code, 'TASK-67')
  assert.match(batch.json.captured[0].discordShotUrl, /^\/api\/tasks\/shots\/discord-TASK-67-/)

  const t67 = batch.json.store.tasks.find((x) => x.code === 'TASK-67')
  assert.equal(t67.status, 'done')
  assert.equal(t67.progress, 100)
  assert.equal(t67.mergedToMain, true)
  assert.ok(t67.discordShotUrl)
  assert.ok(fs.existsSync(t67.discordShotAbsolutePath))

  // Captured image is served over HTTP as image/png
  const shotRes = await reqHttp({ port, path: t67.discordShotUrl, headers: auth })
  assert.equal(shotRes.status, 200)
  assert.equal(shotRes.headers['content-type'], 'image/png')
  assert.deepEqual(shotRes.buf, TINY_PNG)

  // Subsequent POST /api/tasks with message permalink auto-captures in background
  capturedUrls.length = 0
  const created = await reqHttp({
    port, path: '/api/tasks', method: 'POST', headers: auth,
    body: {
      title: 'Auto capture new bug',
      category: 'Bug UI',
      discordUrl: 'https://discord.com/channels/1376388782277918802/1376389131076112415/1587754574993825802'
    }
  })
  assert.equal(created.status, 200)
  for (let i = 0; i < 20 && capturedUrls.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 40))
  }
  assert.equal(capturedUrls.length, 1)
  assert.match(capturedUrls[0], /1587754574993825802$/)
})

test('Desktop and Mobile HTML inline scripts compile cleanly and include Discord review + snapshot controls', () => {
  for (const rel of ['public/index.html', 'public/m/index.html']) {
    const html = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    assert.ok(scripts.length > 0, `${rel} should have inline script`)
    for (const m of scripts) new vm.Script(m[1])
  }
  const desktop = fs.readFileSync(path.join(process.cwd(), 'public/index.html'), 'utf8')
  assert.ok(desktop.includes('id="btnPmCaptureDiscord"'))
  assert.ok(desktop.includes('data-act="zoom-discord"'))
  assert.ok(desktop.includes('data-act="capture-discord"'))

  const mobile = fs.readFileSync(path.join(process.cwd(), 'public/m/index.html'), 'utf8')
  assert.ok(mobile.includes('id="shDiscordShotImg"'))
  assert.ok(mobile.includes('id="shSnapDiscordBtn"'))
  assert.ok(mobile.includes('Discord ↗'))
})
