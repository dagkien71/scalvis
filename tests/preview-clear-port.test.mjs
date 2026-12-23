import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
const { startServer, parseWindowsNetstatListeningPids } = await import('../server.mjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-preview-clear-port-'))
const children = new Set()

let server
let base = ''
let token = ''
let activePort = 0

test.before(async () => {
  const started = await startServer({ port: 0, userDataDir: path.join(root, 'userdata') })
  server = started.server
  base = started.url
  activePort = started.port
  const html = await (await fetch(`${base}/`)).text()
  token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
})

test.after(async () => {
  for (const child of children) {
    try { child.kill('SIGKILL') } catch { }
  }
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

function spawnListener() {
  return new Promise((resolve, reject) => {
    const script = [
      "import http from 'node:http'",
      "const s = http.createServer((q, r) => r.end('ok'))",
      "s.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ pid: process.pid, port: s.address().port })))"
    ].join('; ')
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    children.add(child)
    let out = ''
    let err = ''
    const timer = setTimeout(() => reject(new Error(`listener start timeout ${err}`)), 10000)
    child.stderr.on('data', (chunk) => { err += chunk })
    child.stdout.on('data', (chunk) => {
      out += chunk
      const newline = out.indexOf('\n')
      if (newline < 0) return
      clearTimeout(timer)
      resolve({ child, ...JSON.parse(out.slice(0, newline)) })
    })
    child.on('error', (failure) => {
      clearTimeout(timer)
      reject(failure)
    })
    child.on('exit', (code) => {
      children.delete(child)
      if (out.includes('"port"')) return
      clearTimeout(timer)
      reject(new Error(`listener exited with ${code}: ${err}`))
    })
  })
}

async function waitExit(child, timeoutMs = 3000) {
  if (child.exitCode !== null) return
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

test('windows netstat parser keeps listening pids on the exact port only', () => {
  const sample = [
    '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       1111',
    '  TCP    [::]:3000              [::]:0                 LISTENING       2222',
    '  TCP    127.0.0.1:3000         127.0.0.1:51234        ESTABLISHED     3333',
    '  TCP    0.0.0.0:30000          0.0.0.0:0              LISTENING       4444',
    '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4',
    '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       9999',
    '  TCP    0.0.0.0:3000           0.0.0.0:0              ĐANG NGHE        5555'
  ].join('\r\n')
  assert.deepEqual(parseWindowsNetstatListeningPids(sample, 3000, 9999), [1111, 2222, 5555])
})

test('preview toolbar exposes the clear-port control', async () => {
  const html = await (await fetch(`${base}/`)).text()
  for (const id of ['btnPreviewClearPort', 'btnPreviewClearPortOffline']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`)
  }
})

test('clear-port endpoint rejects invalid ports and SCALVIS own port', async () => {
  assert.equal((await api('POST', '/api/preview/clear-port', { port: 70000 })).status, 400)
  assert.equal((await api('POST', '/api/preview/clear-port', { port: 'abc' })).status, 400)
  assert.equal((await api('POST', '/api/preview/clear-port', { port: activePort })).status, 400)
})

test('clear-port reports an already free port without killing anything', async () => {
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const { status, json } = await api('POST', '/api/preview/clear-port', { port })
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.equal(json.alreadyFree, true)
  assert.deepEqual(json.killed, [])
  assert.deepEqual(json.remaining, [])
})

test('clear-port kills the process listening on the requested port', async () => {
  const listener = await spawnListener()
  const ready = await fetch(`http://127.0.0.1:${listener.port}`)
  assert.equal(ready.status, 200)

  const { status, json } = await api('POST', '/api/preview/clear-port', { port: listener.port })
  assert.equal(status, 200, JSON.stringify(json))
  assert.equal(json.ok, true)
  assert.equal(json.cleared, true)
  assert.equal(json.alreadyFree, false)
  assert.ok(json.killed.includes(listener.pid), `expected PID ${listener.pid} in ${JSON.stringify(json.killed)}`)
  await waitExit(listener.child)

  let stillListening = true
  try {
    await fetch(`http://127.0.0.1:${listener.port}`, { signal: AbortSignal.timeout(500) })
  } catch {
    stillListening = false
  }
  assert.equal(stillListening, false)
})
