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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-lab-test-'))
  const prodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-fake-prod-'))
  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: dir })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  active.push({ server: srv.server, dirs: [dir, prodDir] })
  return { port: srv.port, token, dir, prodDir }
}

afterEach(async () => {
  while (active.length) {
    const it = active.pop()
    try { stopAllChildren() } catch { }
    await new Promise((r) => it.server.close(r))
    for (const d of it.dirs) fs.rmSync(d, { recursive: true, force: true })
  }
})

test('App Studio (lab) isolates history, resolves selfSourceDir != workspacePath, and supports /api/agy/stop { role: lab }', async () => {
  const { port, token, dir, prodDir } = await bootTempServer()
  const auth = { Host: `localhost:${port}`, 'X-Scalvis-Token': token }

  // Configure fake product repo (like scalably-membership-web) + point selfSourceDir explicitly away from it
  const fakeSelf = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-fake-self-'))
  active[active.length - 1].dirs.push(fakeSelf)
  fs.writeFileSync(path.join(fakeSelf, 'package.json'), JSON.stringify({ name: 'scalvis' }))
  fs.writeFileSync(path.join(fakeSelf, 'server.mjs'), '// mock')

  await reqHttp({
    port, path: '/api/config', method: 'POST', headers: auth,
    body: { workspacePath: prodDir, selfSourceDir: fakeSelf }
  })

  // /api/lab/info reports fakeSelf and clearly marks prodDir as isolatedFrom
  const info = await reqHttp({ port, path: '/api/lab/info', headers: auth })
  assert.equal(info.status, 200)
  assert.equal(info.json.ok, true)
  assert.equal(path.resolve(info.json.sourceDir), path.resolve(fakeSelf))
  assert.equal(path.resolve(info.json.isolatedFrom), path.resolve(prodDir))

  // Put lab history and confirm PM / Dev histories stay completely untouched
  const putLab = await reqHttp({
    port, path: '/api/lab/history', method: 'PUT', headers: auth,
    body: { html: '<div class="msg-card msg-user"><div class="msg-body">build voice</div></div>', conversationId: 'lab_1' }
  })
  assert.equal(putLab.status, 200)
  assert.equal(fs.existsSync(path.join(dir, 'lab-chat-history.json')), true)
  assert.equal(fs.existsSync(path.join(dir, 'pm-chat-history.json')), false)
  assert.equal(fs.existsSync(path.join(dir, 'chat-history.json')), false)

  // /api/agents/live includes 'lab'
  const live = await reqHttp({ port, path: '/api/agents/live', headers: auth })
  assert.equal(live.status, 200)
  assert.ok(live.json.roles.lab)
  assert.equal(live.json.roles.lab.busy, false)

  // Per-role stop supports 'lab'
  const stopLab = await reqHttp({
    port, path: '/api/agy/stop', method: 'POST', headers: auth,
    body: { role: 'lab' }
  })
  assert.equal(stopLab.status, 200)
  assert.equal(stopLab.json.role, 'lab')

  // Guard: if selfSourceDir is pointed at product repo (workspacePath), lab must NEVER target prodDir
  await reqHttp({
    port, path: '/api/config', method: 'POST', headers: auth,
    body: { workspacePath: fakeSelf, selfSourceDir: fakeSelf }
  })
  const infoBlocked = await reqHttp({ port, path: '/api/lab/info', headers: auth })
  assert.equal(infoBlocked.status, 200)
  assert.notEqual(path.resolve(infoBlocked.json.sourceDir || ''), path.resolve(fakeSelf))
})

test('App Studio live mobile UI hot-reload serves valid selfSourceDir /m and safely falls back on syntax error or ?safe=1', async () => {
  const { port, token, prodDir } = await bootTempServer()
  const auth = { Host: `localhost:${port}`, 'X-Scalvis-Token': token }

  const fakeSelf = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-hotmob-'))
  active[active.length - 1].dirs.push(fakeSelf)
  fs.writeFileSync(path.join(fakeSelf, 'package.json'), JSON.stringify({ name: 'scalvis', version: '1.0.2' }))
  fs.writeFileSync(path.join(fakeSelf, 'server.mjs'), '// mock')
  fs.mkdirSync(path.join(fakeSelf, 'public', 'm'), { recursive: true })
  const liveMarker = '<!-- HOT_RELOAD_MOBILE_OK -->'
  fs.writeFileSync(
    path.join(fakeSelf, 'public', 'm', 'index.html'),
    `<!doctype html><html><body>${liveMarker}<script>const ok = 1 + 1;</script></body></html>`,
    'utf8'
  )

  await reqHttp({
    port, path: '/api/config', method: 'POST', headers: auth,
    body: { workspacePath: prodDir, selfSourceDir: fakeSelf, liveUiFromSource: true }
  })

  // Valid live source -> served directly with X-Scalvis-Live-Source: 1
  const mobHot = await reqHttp({ port, path: '/m', headers: { Host: `localhost:${port}` } })
  assert.equal(mobHot.status, 200)
  assert.equal(mobHot.headers['x-scalvis-live-source'], '1')
  assert.ok(mobHot.text.includes(liveMarker))

  // Safe escape hatch (?safe=1) bypasses live source and returns bundled UI
  const mobSafe = await reqHttp({ port, path: '/m?safe=1', headers: { Host: `localhost:${port}` } })
  assert.equal(mobSafe.status, 200)
  assert.equal(mobSafe.headers['x-scalvis-live-source'], undefined)
  assert.equal(mobSafe.text.includes(liveMarker), false)

  // Broken JS syntax in selfSourceDir/public/m/index.html -> safely falls back + reports liveUiValid=false
  fs.writeFileSync(
    path.join(fakeSelf, 'public', 'm', 'index.html'),
    `<!doctype html><html><body>BROKEN<script>function broken( {</script></body></html>`,
    'utf8'
  )
  const infoBroken = await reqHttp({ port, path: '/api/lab/info', headers: auth })
  assert.equal(infoBroken.status, 200)
  assert.equal(infoBroken.json.liveUiValid, false)
  assert.ok(infoBroken.json.liveUiError)

  const mobFallback = await reqHttp({ port, path: '/m', headers: { Host: `localhost:${port}` } })
  assert.equal(mobFallback.status, 200)
  assert.equal(mobFallback.headers['x-scalvis-live-error'], 'syntax-fallback')
  assert.equal(mobFallback.text.includes('BROKEN'), false)
})
