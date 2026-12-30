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
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(data) } catch { }
        resolve({ status: res.statusCode, headers: res.headers, text: data, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function bootTempServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-mobile-test-'))
  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: dir })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const tokenMatch = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)
  assert.ok(tokenMatch, 'desktop HTML should inject scalvis-token meta')
  const token = tokenMatch[1]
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

test('mobile /m never leaks desktop API_TOKEN and remote Host is blocked when disabled', async () => {
  const { port, token } = await bootTempServer()

  const mRes = await reqHttp({ port, path: '/m', headers: { Host: `localhost:${port}` } })
  assert.equal(mRes.status, 200)
  assert.match(mRes.text, /SCALVIS Mobile/)
  assert.equal(mRes.text.includes(token), false, '/m must NEVER contain desktop API_TOKEN')

  const lanDenied = await reqHttp({ port, path: '/api/mobile/status', headers: { Host: `192.168.1.26:${port}` } })
  assert.equal(lanDenied.status, 421, 'LAN host must be rejected when remoteAccess.enabled=false')

  const pubDenied = await reqHttp({ port, path: '/api/mobile/status', headers: { Host: `evil.example.com:${port}` } })
  assert.equal(pubDenied.status, 421, 'Public host must always be rejected')
})

test('mobile PIN auth hashes secrets, preserves remoteAccess on POST /api/config, redirects /, rate-limits wrong PIN', async () => {
  const { port, token } = await bootTempServer()
  const auth = { Host: `localhost:${port}`, 'X-Scalvis-Token': token }

  // Configure remote access + 6-digit PIN
  const setup = await reqHttp({
    port, path: '/api/mobile/setup', method: 'POST', headers: auth,
    body: { enabled: true, pin: '246810' }
  })
  assert.equal(setup.status, 200)
  assert.equal(setup.json.enabled, true)
  assert.equal(setup.json.hasPin, true)
  assert.equal(setup.json.pinHash, undefined, 'pinHash must never be exposed')
  assert.equal(setup.json.pinSalt, undefined, 'pinSalt must never be exposed')
  assert.equal(setup.json.sessionSecret, undefined, 'sessionSecret must never be exposed')

  // Saving desktop config must NOT wipe out remoteAccess secrets
  const cfgSave = await reqHttp({
    port, path: '/api/config', method: 'POST', headers: auth,
    body: { myIdentity: 'TestUser' }
  })
  assert.equal(cfgSave.status, 200)
  assert.equal(cfgSave.json.remoteAccess?.enabled, true)
  assert.equal(cfgSave.json.remoteAccess?.hasPin, true)
  assert.equal(cfgSave.json.remoteAccess?.pinHash, undefined)

  // Non-localhost / redirects to /m; LAN & Tailscale hosts allowed, evil host still 421
  const lanRoot = await reqHttp({ port, path: '/', headers: { Host: `192.168.1.26:${port}` } })
  assert.equal(lanRoot.status, 302)
  assert.equal(lanRoot.headers.location, '/m')

  const tsStatus = await reqHttp({ port, path: '/api/mobile/status', headers: { Host: `100.88.10.5:${port}` } })
  assert.equal(tsStatus.status, 200)
  assert.equal(tsStatus.json.needsPin, true)

  const evilStatus = await reqHttp({ port, path: '/api/mobile/status', headers: { Host: `attacker.com:${port}` } })
  assert.equal(evilStatus.status, 421)

  // Unauthenticated remote /api/tasks is rejected
  const unauthTasks = await reqHttp({ port, path: '/api/tasks', headers: { Host: `192.168.1.26:${port}` } })
  assert.equal(unauthTasks.status, 401)

  // Right PIN logs in and sets HttpOnly cookie
  const okLogin = await reqHttp({
    port, path: '/api/mobile/login', method: 'POST',
    headers: { Host: `192.168.1.26:${port}` },
    body: { pin: '246810' }
  })
  assert.equal(okLogin.status, 200)
  const setCookie = String((okLogin.headers['set-cookie'] || [])[0] || '')
  assert.match(setCookie, /scalvis_mobile_sid=/i)
  assert.match(setCookie, /HttpOnly/i)
  const cookieHeader = setCookie.split(';')[0]

  // Authenticated mobile session can access /api/tasks and /api/mobile/status
  const authedStatus = await reqHttp({
    port, path: '/api/mobile/status',
    headers: { Host: `192.168.1.26:${port}`, Cookie: cookieHeader }
  })
  assert.equal(authedStatus.status, 200)
  assert.equal(authedStatus.json.needsPin, false)
  assert.equal(authedStatus.json.authenticated, true)

  const authedTasks = await reqHttp({
    port, path: '/api/tasks',
    headers: { Host: `192.168.1.26:${port}`, Cookie: cookieHeader }
  })
  assert.equal(authedTasks.status, 200)
  assert.ok(Array.isArray(authedTasks.json.tasks))

  // Logout clears cookie
  const logout = await reqHttp({
    port, path: '/api/mobile/logout', method: 'POST',
    headers: { Host: `192.168.1.26:${port}`, Cookie: cookieHeader }
  })
  assert.equal(logout.status, 200)
  assert.match(String((logout.headers['set-cookie'] || [])[0] || ''), /Max-Age=0/i)

  // Wrong PIN hits 401 then 429 rate limit after 5 attempts
  for (let i = 0; i < 5; i++) {
    const bad = await reqHttp({
      port, path: '/api/mobile/login', method: 'POST',
      headers: { Host: `192.168.1.26:${port}` },
      body: { pin: '000000' }
    })
    assert.equal(bad.status, 401)
  }
  const locked = await reqHttp({
    port, path: '/api/mobile/login', method: 'POST',
    headers: { Host: `192.168.1.26:${port}` },
    body: { pin: '246810' }
  })
  assert.equal(locked.status, 429)
})
