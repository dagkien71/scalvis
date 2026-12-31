import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
const { startServer } = await import('../server.mjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-preview-login-'))
const loginCalls = []

let server
let fakeApi
let base = ''
let token = ''

test.before(async () => {
  fakeApi = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/auth/login') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end('{}')
      return
    }
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      loginCalls.push(body)
      if (body.password !== 'ci-mock-preview-pass-01') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'Invalid credentials' }))
        return
      }
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        accessToken: `access-${body.email}`,
        refreshToken: `refresh-${body.email}`,
        user: { email: body.email, status: 'active' }
      }))
    })
  })
  await new Promise((resolve) => fakeApi.listen(0, '127.0.0.1', resolve))
  process.env.SCALVIS_MEMBERSHIP_API = `http://127.0.0.1:${fakeApi.address().port}`
  process.env.SCALVIS_PREVIEW_TEST_PASSWORD = 'ci-mock-preview-pass-01'

  const started = await startServer({ port: 0, userDataDir: path.join(root, 'userdata') })
  server = started.server
  base = started.url
  const html = await (await fetch(`${base}/`)).text()
  token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
})

test.after(async () => {
  server?.close()
  await new Promise((resolve) => fakeApi?.close(resolve))
  delete process.env.SCALVIS_MEMBERSHIP_API
  delete process.env.SCALVIS_PREVIEW_TEST_PASSWORD
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

async function api(method, pathname, body) {
  const r = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
    body: body ? JSON.stringify(body) : undefined
  })
  return { status: r.status, json: await r.json(), headers: r.headers }
}

test('scalvis is served on localhost so localhost preview iframes stay same-site', () => {
  assert.match(base, /^http:\/\/localhost:\d+$/)
})

test('preview toolbar exposes quick-login and zoom controls', async () => {
  const html = await (await fetch(`${base}/`)).text()
  for (const id of ['btnPreviewLogin', 'previewLoginList', 'btnPreviewClearPort', 'previewStage', 'btnPreviewZoomOut', 'btnPreviewZoomIn', 'btnPreviewZoomReset']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`)
  }
})

test('preview test accounts live in the tool, not the membership source', async () => {
  const { status, json } = await api('GET', '/api/preview/test-accounts')
  assert.equal(status, 200)
  assert.deepEqual(json.accounts.map((a) => `${a.role}:${a.email}`), [
    'CO:camtu187zz@gmail.com',
    'CO:testvan187@gmail.com',
    'CL:tebat50304@clubemp.com',
    'CM:popipopi987123@gmail.com',
    'BM:sovotop243@euleina.com'
  ])
})

test('preview test login sets host-scoped auth cookies via the membership API', async () => {
  const before = loginCalls.length
  const { status, json, headers } = await api('POST', '/api/preview/login', {
    email: 'tebat50304@clubemp.com'
  })
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.equal(json.account.role, 'CL')
  assert.equal(json.user.email, 'tebat50304@clubemp.com')
  assert.equal(loginCalls.length, before + 1)
  assert.deepEqual(loginCalls.at(-1), {
    email: 'tebat50304@clubemp.com',
    password: 'ci-mock-preview-pass-01'
  })
  const cookies = headers.getSetCookie()
  assert.ok(cookies.some((c) => c.startsWith('dev-token=access-tebat50304@clubemp.com;') && /Path=\//i.test(c) && /SameSite=Lax/i.test(c)))
  assert.ok(cookies.some((c) => c.startsWith('dev-refreshToken=refresh-tebat50304@clubemp.com;') && /Path=\//i.test(c)))
  assert.ok(cookies.every((c) => !/Domain=/i.test(c)), 'host-only cookies are shared across localhost ports')
  assert.equal(json.accessToken, undefined)
  assert.equal(json.refreshToken, undefined)
})

test('preview test login rejects unknown emails without calling the membership API', async () => {
  const before = loginCalls.length
  const { status } = await api('POST', '/api/preview/login', { email: 'someone@example.com' })
  assert.equal(status, 400)
  assert.equal(loginCalls.length, before)
})
