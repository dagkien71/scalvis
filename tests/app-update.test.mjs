import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const { startServer } = await import('../server.mjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-update-'))
const dataDir = path.join(root, 'userdata')
const distDir = path.join(root, 'dist')

let server
let base = ''
let token = ''
const calls = []

const pkgVersion = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version || '1.0.0'
const [maj, min] = pkgVersion.split('.').map(Number)
const higherVersion = `${maj}.${(min || 0) + 2}.0`
const lowerVersion = maj > 0 ? `${maj - 1}.9.0` : '0.0.1'

test.before(async () => {
  fs.mkdirSync(distDir, { recursive: true })
  const fakeInstaller = path.join(distDir, `SCALVIS-Setup-${pkgVersion}.exe`)
  fs.writeFileSync(fakeInstaller, Buffer.alloc(1024 * 1024 + 64, 1))
  const future = new Date(Date.now() + 60 * 60 * 1000)
  fs.utimesSync(fakeInstaller, future, future)

  const started = await startServer({
    port: 0,
    userDataDir: dataDir,
    updateApp: async (info) => { calls.push(info) }
  })
  server = started.server
  base = started.url
  const html = await (await fetch(`${base}/`)).text()
  token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
})

test.after(() => {
  server?.close()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

async function api(method, pathname, body) {
  const r = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
    body: body ? JSON.stringify(body) : undefined
  })
  return { status: r.status, json: await r.json() }
}

test('app update endpoint finds the newest local installer', async () => {
  const { status, json } = await api('GET', `/api/app/update?distDir=${encodeURIComponent(distDir)}`)
  assert.equal(status, 200)
  assert.equal(json.supported, true)
  assert.ok(json.installer, 'installer found')
  assert.equal(json.installer.filename, `SCALVIS-Setup-${pkgVersion}.exe`)
  assert.equal(json.installer.version, pkgVersion)
  assert.equal(json.newer, true)
  assert.ok(json.current.buildTime)
})

test('same-version installer finished moments after the build is not flagged newer, newer builds and higher versions are', async () => {
  const baseInfo = await api('GET', `/api/app/update?distDir=${encodeURIComponent(distDir)}`)
  const buildMs = Date.parse(baseInfo.json.current.buildTime)
  const mk = (dirName, fileName, mtimeMs) => {
    const d = path.join(root, dirName)
    fs.mkdirSync(d, { recursive: true })
    const f = path.join(d, fileName)
    fs.writeFileSync(f, Buffer.alloc(1024 * 1024 + 64, 2))
    const t = new Date(mtimeMs)
    fs.utimesSync(f, t, t)
    return d
  }

  const same = await api('GET', `/api/app/update?distDir=${encodeURIComponent(mk('same-dist', `SCALVIS-Setup-${pkgVersion}.exe`, buildMs + 4000))}`)
  assert.equal(same.json.newer, false)

  const fresh = await api('GET', `/api/app/update?distDir=${encodeURIComponent(mk('fresh-dist', `SCALVIS-Setup-${pkgVersion}.exe`, buildMs + 61000))}`)
  assert.equal(fresh.json.newer, true)

  const ver = await api('GET', `/api/app/update?distDir=${encodeURIComponent(mk('ver-dist', `SCALVIS-Setup-${higherVersion}.exe`, buildMs - 3600000))}`)
  assert.equal(ver.json.newer, true)

  const old = await api('GET', `/api/app/update?distDir=${encodeURIComponent(mk('old-dist', `SCALVIS-Setup-${lowerVersion}.exe`, buildMs + 3600000))}`)
  assert.equal(old.json.newer, false)
})

test('app update endpoint hands the installer to the Electron update hook', async () => {
  const { status, json } = await api('POST', '/api/app/update', { distDir })
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.equal(json.installer.filename, `SCALVIS-Setup-${pkgVersion}.exe`)
  const deadline = Date.now() + 3000
  while (!calls.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40))
  assert.equal(calls.length, 1)
  assert.ok(calls[0].installerPath.endsWith(`SCALVIS-Setup-${pkgVersion}.exe`))
})

test('config persists updateDistDir', async () => {
  const { status, json } = await api('POST', '/api/config', { updateDistDir: distDir })
  assert.equal(status, 200)
  assert.equal(json.updateDistDir, distDir)
})

test('app update endpoint is rejected when no desktop update hook exists', async () => {
  server?.close()
  const started = await startServer({ port: 0, userDataDir: path.join(root, 'userdata2') })
  server = started.server
  base = started.url
  const html = await (await fetch(`${base}/`)).text()
  token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
  const { status } = await api('POST', '/api/app/update', {})
  assert.equal(status, 400)
})
