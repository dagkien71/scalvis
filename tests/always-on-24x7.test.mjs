import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import vm from 'node:vm'

process.env.SCALVIS_EMBEDDED = '1'
const { startServer, stopAllChildren, normalizeAlwaysOnConfig } = await import('../server.mjs')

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
        resolve({ status: res.statusCode, text: data, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

afterEach(async () => {
  while (active.length) {
    const it = active.pop()
    try { stopAllChildren() } catch { }
    await new Promise((r) => it.server.close(r))
    for (const d of it.dirs) fs.rmSync(d, { recursive: true, force: true })
  }
})

test('24/7 always-on defaults, persistence, and Electron hook invocation work cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-ao-'))
  const appliedCalls = []
  const srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    userDataDir: dir,
    headless: {
      getAlwaysOnStatus: () => ({ powerSaveBlocking: true, isPackaged: true }),
      applyAlwaysOnSettings: (next) => {
        appliedCalls.push(next)
        return { powerSaveBlocking: Boolean(next.preventSleep), isPackaged: true }
      }
    }
  })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  active.push({ server: srv.server, dirs: [dir] })
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  assert.deepEqual(normalizeAlwaysOnConfig(), {
    closeToTray: true,
    autoStart: true,
    preventSleep: true,
    watchdog: true
  })

  const g = await reqHttp({ port: srv.port, path: '/api/system/always-on', headers: auth })
  assert.equal(g.status, 200)
  assert.equal(g.json.ok, true)
  assert.equal(g.json.supported, true)
  assert.equal(g.json.alwaysOn.closeToTray, true)
  assert.equal(g.json.alwaysOn.watchdog, true)

  const p = await reqHttp({
    port: srv.port, path: '/api/system/always-on', method: 'POST', headers: auth,
    body: { watchdog: false, preventSleep: false }
  })
  assert.equal(p.status, 200)
  assert.equal(p.json.alwaysOn.watchdog, false)
  assert.equal(p.json.alwaysOn.preventSleep, false)
  assert.equal(p.json.alwaysOn.closeToTray, true)
  assert.equal(appliedCalls.length, 1)
  assert.equal(appliedCalls[0].watchdog, false)

  // POST /api/config without alwaysOn preserves existing alwaysOn settings
  const cfgPost = await reqHttp({
    port: srv.port, path: '/api/config', method: 'POST', headers: auth,
    body: { uiLang: 'en' }
  })
  assert.equal(cfgPost.status, 200)
  assert.equal(cfgPost.json.alwaysOn.watchdog, false)
  assert.equal(cfgPost.json.alwaysOn.closeToTray, true)
})

test('electron-main.cjs, public/index.html, and public/m/index.html expose 24/7 controls with valid syntax', () => {
  const mainJs = fs.readFileSync(path.join(process.cwd(), 'electron-main.cjs'), 'utf8')
  assert.ok(mainJs.includes('powerSaveBlocker'))
  assert.ok(mainJs.includes('SCALVIS-24x7-Watchdog'))
  assert.ok(mainJs.includes('backgroundThrottling: false'))
  assert.ok(mainJs.includes('Thoát hẳn SCALVIS'))

  for (const [rel, marker] of [
    ['public/index.html', 'sAoWatch'],
    ['public/m/index.html', 'sysAoWatch']
  ]) {
    const html = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    assert.ok(html.includes(marker), `${rel} should contain ${marker}`)
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1])
  }
})
