import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import Module from 'node:module'

process.env.SCALVIS_EMBEDDED = '1'
const { startServer, stopAllChildren } = await import('../server.mjs')

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

const active = []

function loadHeadlessWithStubElectron() {
  const origLoad = Module._load
  Module._load = function patched(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: { getPath: () => os.tmpdir() },
        BrowserWindow: function () {},
        session: { fromPartition: () => ({}) },
        safeStorage: { isEncryptionAvailable: () => false }
      }
    }
    return origLoad.apply(this, arguments)
  }
  try {
    const modPath = path.resolve('electron-headless.cjs')
    const localReq = Module.createRequire(import.meta.url)
    delete localReq.cache[modPath]
    return localReq(modPath)
  } finally {
    Module._load = origLoad
  }
}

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

afterEach(async () => {
  while (active.length) {
    const { server, dir } = active.pop()
    try { stopAllChildren() } catch { }
    if (server) await new Promise((r) => server.close(r))
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { }
  }
})

test('parseFigmaUrl & normalizeFigmaComparableUrl handle branches and prevent node-id prefix collision', () => {
  const headless = loadHeadlessWithStubElectron()

  const mainParsed = headless._parseFigmaUrl('https://www.figma.com/design/MAINKEY123/App?node-id=10-200&t=xyz')
  assert.equal(mainParsed.fileKey, 'MAINKEY123')
  assert.equal(mainParsed.branchKey, '')
  assert.equal(mainParsed.effectiveKey, 'MAINKEY123')
  assert.equal(mainParsed.nodeId, '10:200')

  const branchParsed = headless._parseFigmaUrl('https://www.figma.com/design/MAINKEY123/branch/BRANCH999/App?node-id=10-20&m=dev')
  assert.equal(branchParsed.fileKey, 'MAINKEY123')
  assert.equal(branchParsed.branchKey, 'BRANCH999')
  assert.equal(branchParsed.effectiveKey, 'BRANCH999')
  assert.equal(branchParsed.nodeId, '10:20')

  const n1 = headless._normalizeFigmaComparableUrl('https://www.figma.com/design/MAINKEY123/App?node-id=10-200&t=111')
  const n2 = headless._normalizeFigmaComparableUrl('https://www.figma.com/design/MAINKEY123/App?node-id=10-20&t=222')
  const n3 = headless._normalizeFigmaComparableUrl('https://www.figma.com/design/MAINKEY123/App?t=999&node-id=10-200')
  assert.notEqual(n1, n2, 'node-id=10-200 and 10-20 must never compare equal')
  assert.equal(n1, n3, 'same node-id with different query order/t param must compare equal')
})

test('captureFigmaViaApi fetches branch effectiveKey, reads frameName/nodeType, and blocks CANVAS overview when skipOverview=true', async () => {
  const headless = loadHeadlessWithStubElectron()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-fg-api-'))
  active.push({ server: null, dir })

  const calledUrls = []
  const mockFetch = async (url) => {
    calledUrls.push(String(url))
    if (String(url).includes('/v1/files/BRANCH999/nodes')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: 'Membership App',
          nodes: { '12:34': { document: { name: 'Member Detail Modal', type: 'FRAME' } } }
        })
      }
    }
    if (String(url).includes('/v1/files/MAINKEY123/nodes')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: 'Membership App',
          nodes: { '0:1': { document: { name: 'Page 1', type: 'CANVAS' } } }
        })
      }
    }
    if (String(url).includes('/v1/images/BRANCH999')) {
      return { ok: true, status: 200, json: async () => ({ images: { '12:34': 'https://cdn.example/shot.png' } }) }
    }
    if (String(url) === 'https://cdn.example/shot.png') {
      return { ok: true, status: 200, arrayBuffer: async () => TINY_PNG }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }

  const outPath = path.join(dir, 'branch-shot.png')
  const okRes = await headless._captureFigmaViaApi(
    { url: 'https://www.figma.com/design/MAINKEY123/branch/BRANCH999/App?node-id=12-34', outPath, skipOverview: true },
    { fetch: mockFetch, token: 'figd_test_token', skipAuthFlag: true }
  )
  assert.equal(okRes.ok, true)
  assert.equal(okRes.effectiveKey, 'BRANCH999')
  assert.equal(okRes.frameName, 'Member Detail Modal')
  assert.equal(okRes.nodeType, 'FRAME')
  assert.equal(fs.existsSync(outPath), true)
  assert.ok(calledUrls.some((u) => u.includes('/v1/images/BRANCH999')))

  const ovRes = await headless._captureFigmaViaApi(
    { url: 'https://www.figma.com/design/MAINKEY123/App?node-id=0-1', outPath: path.join(dir, 'ov.png'), skipOverview: true },
    { fetch: mockFetch, token: 'figd_test_token', skipAuthFlag: true }
  )
  assert.equal(ovRes.ok, false)
  assert.equal(ovRes.isOverview, true)
  assert.equal(ovRes.nodeType, 'CANVAS')
})

test('POST /api/tasks/capture-figma-snapshots distributes across features, returns frameName/shotUrl read-only, and single capture refuses blind config fallback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-fg-srv-'))
  const capturedCalls = []
  const srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    userDataDir: dir,
    headless: {
      captureFigma: async ({ url, outPath, skipOverview }) => {
        capturedCalls.push({ url, outPath, skipOverview })
        if (url.includes('node-id=0-1') && skipOverview) {
          return { ok: false, isOverview: true, nodeType: 'CANVAS', frameName: 'All Screens', error: 'Overview page skipped' }
        }
        if (outPath) {
          fs.mkdirSync(path.dirname(outPath), { recursive: true })
          fs.writeFileSync(outPath, TINY_PNG)
        }
        const nid = (url.match(/node-id=([^&]+)/)?.[1] || '1-1').replace(/-/g, ':')
        return {
          ok: true,
          via: 'figma-api',
          frameName: `Frame-${nid}`,
          fileName: 'Design System',
          nodeType: 'FRAME',
          nodeId: nid,
          outPath
        }
      }
    }
  })
  active.push({ server: srv.server, dir })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  await reqHttp({
    port: srv.port, path: '/api/config', method: 'POST', headers: auth,
    body: { figmaLinks: [{ id: 'f1', title: 'Main Board', url: 'https://www.figma.com/design/ABC/Board?node-id=0-1' }] }
  })

  await reqHttp({
    port: srv.port, path: '/api/tasks', method: 'POST', headers: auth,
    body: {
      sourceTitle: 'Multi Feature',
      tasks: [
        { id: 't1', code: 'TASK-01', featureCode: 'FEAT-001', title: 'Auth Login', figmaUrl: 'https://www.figma.com/design/ABC/Board?node-id=10-1' },
        { id: 't2', code: 'TASK-02', featureCode: 'FEAT-001', title: 'Auth Signup', figmaUrl: 'https://www.figma.com/design/ABC/Board?node-id=10-2' },
        { id: 't3', code: 'TASK-03', featureCode: 'FEAT-002', title: 'Billing Table', figmaUrl: 'https://www.figma.com/design/ABC/Board?node-id=20-1' },
        { id: 't4', code: 'TASK-04', featureCode: 'FEAT-003', title: 'Overview Only', figmaUrl: 'https://www.figma.com/design/ABC/Board?node-id=0-1' },
        { id: 't5', code: 'TASK-05', featureCode: 'FEAT-004', title: 'No Figma URL Task' }
      ]
    }
  })

  const snapRes = await reqHttp({
    port: srv.port, path: '/api/tasks/capture-figma-snapshots', method: 'POST', headers: auth,
    body: { limit: 3, save: false, skipOverview: true }
  })
  assert.equal(snapRes.status, 200)
  assert.equal(snapRes.json.capturedCount, 2)
  assert.equal(snapRes.json.skippedCount, 1)
  const codes = snapRes.json.captured.map((x) => x.code)
  assert.ok(codes.includes('TASK-02') && codes.includes('TASK-03'), 'must pick newest task per distinct feature before taking 2nd task in FEAT-001')
  assert.equal(snapRes.json.captured.find((x) => x.code === 'TASK-02').frameName, 'Frame-10:2')
  const shotUrl = snapRes.json.captured.find((x) => x.code === 'TASK-02').shotUrl
  assert.ok(shotUrl.startsWith('/api/tasks/shots/'))

  const imgFetch = await reqHttp({ port: srv.port, path: shotUrl, headers: auth })
  assert.equal(imgFetch.status, 200)
  assert.equal(imgFetch.headers['content-type'], 'image/png')

  // Verify read-only: t1 still has empty screenshotFile
  const t1After = await reqHttp({ port: srv.port, path: '/api/tasks/t1', headers: auth })
  assert.equal(t1After.json.task.screenshotFile, '')

  // Single-task capture without figmaUrl must NOT fall back to config.figmaLinks[0]
  const noUrlCap = await reqHttp({
    port: srv.port, path: '/api/tasks/t5/capture-figma', method: 'POST', headers: auth, body: {}
  })
  assert.equal(noUrlCap.status, 400)
})

test('captureFigmaViaApi retries 429 rate limits and falls back from scale=2 to scale=1 on heavy render failure', async () => {
  const headless = loadHeadlessWithStubElectron()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-fg-retry-'))
  active.push({ server: null, dir })

  const calls = []
  let imgScale2Attempts = 0
  const mockFetch = async (url) => {
    const u = String(url)
    calls.push(u)
    if (u.includes('/v1/files/HEAVY123/nodes')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: 'Heavy File',
          nodes: { '9:9': { document: { name: 'Pass Settings', type: 'FRAME' } } }
        })
      }
    }
    if (u.includes('/v1/images/HEAVY123') && u.includes('scale=2')) {
      imgScale2Attempts++
      if (imgScale2Attempts === 1) {
        return { ok: false, status: 429, headers: { get: () => '1' }, json: async () => ({}) }
      }
      return { ok: false, status: 500, json: async () => ({ err: 'Render timeout' }) }
    }
    if (u.includes('/v1/images/HEAVY123') && u.includes('scale=1')) {
      return { ok: true, status: 200, json: async () => ({ images: { '9:9': 'https://cdn.example/s1.png' } }) }
    }
    if (u === 'https://cdn.example/s1.png') {
      return { ok: true, status: 200, arrayBuffer: async () => TINY_PNG }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }

  const outPath = path.join(dir, 'heavy.png')
  const res = await headless._captureFigmaViaApi(
    { url: 'https://www.figma.com/design/HEAVY123/Heavy?node-id=9-9', outPath, skipOverview: true },
    { fetch: mockFetch, sleep: async () => {}, token: 'figd_test_token', skipAuthFlag: true }
  )
  assert.equal(res.ok, true)
  assert.equal(res.via, 'figma-api')
  assert.equal(res.scale, 1)
  assert.equal(res.frameName, 'Pass Settings')
  assert.ok(imgScale2Attempts >= 2, 'should retry 429 on scale=2 before falling back to scale=1')
  assert.ok(calls.some((u) => u.includes('scale=1')))
  assert.equal(fs.existsSync(outPath), true)
})

test('searchFigmaViaApi indexes all pages, supports batch queries, and serves repeat searches from cache (0 API calls)', async () => {
  const headless = loadHeadlessWithStubElectron()
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-figma-idx-'))
  active.push({ server: null, dir: cacheDir })

  let fetchCalls = 0
  const mockFetch = async (url) => {
    fetchCalls++
    assert.ok(String(url).includes('/v1/files/DEV3KEY999'))
    return {
      ok: true,
      status: 200,
      json: async () => ({
        name: 'ScalablyMembership--dev3-',
        lastModified: '2026-12-31T00:00:00Z',
        document: {
          id: '0:0',
          type: 'DOCUMENT',
          children: [
            {
              id: '1:1',
              type: 'CANVAS',
              name: 'ScalablyMembership',
              children: [
                {
                  id: '10:1',
                  type: 'SECTION',
                  name: 'FEAT-003-004',
                  children: [
                    {
                      id: '10:2',
                      type: 'FRAME',
                      name: 'View as Member Modal',
                      children: [
                        { id: '10:3', type: 'TEXT', name: 'Banner', characters: 'Paid checkout unavailable in View as Member mode' }
                      ]
                    }
                  ]
                }
              ]
            },
            {
              id: '2:1',
              type: 'CANVAS',
              name: 'Mobile browser design',
              children: [
                {
                  id: '20:2',
                  type: 'FRAME',
                  name: 'Checkout Test Screen',
                  children: [
                    { id: '20:3', type: 'TEXT', name: 'Notice', characters: 'This is a test payment — you will not be charged.' },
                    { id: '20:4', type: 'TEXT', name: 'Link', characters: 'Find my order' }
                  ]
                }
              ]
            }
          ]
        }
      })
    }
  }

  const fileUrl = 'https://www.figma.com/design/DEV3KEY999/ScalablyMembership--dev3-'
  const first = await headless._searchFigmaViaApi(
    { url: fileUrl, queries: ['Paid checkout unavailable', 'Find my order'] },
    { fetch: mockFetch, sleep: async () => {}, token: 'figd_test', cacheDir, skipAuthFlag: true }
  )
  assert.equal(first.ok, true)
  assert.equal(first.via, 'figma-api')
  assert.equal(first.cached, false)
  assert.equal(fetchCalls, 1)
  assert.equal(first.pages.length, 2)
  assert.equal(first.results.length, 2)
  assert.equal(first.results[0].frameId, '10:2')
  assert.ok(first.results[0].url.includes('node-id=10-2'))
  assert.equal(first.results[1].pageName, 'Mobile browser design')
  assert.equal(first.results[1].frameId, '20:2')

  // Second search hits cache — 0 extra Figma API calls!
  const second = await headless._searchFigmaViaApi(
    { url: fileUrl, query: 'test payment', page: 'Mobile' },
    { fetch: mockFetch, sleep: async () => {}, token: 'figd_test', cacheDir, skipAuthFlag: true }
  )
  assert.equal(second.ok, true)
  assert.equal(second.via, 'figma-api-cache')
  assert.equal(second.cached, true)
  assert.equal(fetchCalls, 1)
  assert.equal(second.results.length, 1)
  assert.equal(second.results[0].frameName, 'Checkout Test Screen')
})

test('POST /api/headless/figma/search validates input and forwards to headlessHooks.searchFigma', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-figma-search-srv-'))
  let capturedArgs = null
  const { server, port } = await startServer({
    port: 0,
    userDataDir: dir,
    headless: {
      searchFigma: async (args) => {
        capturedArgs = args
        return {
          ok: true,
          via: 'figma-api-cache',
          cached: true,
          totalMatches: 1,
          results: [{ query: 'Find my order', frameId: '20:2', url: 'https://www.figma.com/design/DEV3/App?node-id=20-2' }]
        }
      }
    }
  })
  active.push({ server, dir })
  const root = await reqHttp({ port, path: '/', headers: { Host: `localhost:${port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${port}`, 'X-Scalvis-Token': token }

  const bad = await reqHttp({
    port,
    path: '/api/headless/figma/search',
    method: 'POST',
    headers: auth,
    body: { url: 'https://www.figma.com/design/DEV3/App' }
  })
  assert.equal(bad.status, 400)

  const ok = await reqHttp({
    port,
    path: '/api/headless/figma/search',
    method: 'POST',
    headers: auth,
    body: { url: 'https://www.figma.com/design/DEV3/App', queries: ['Find my order'], page: 'Mobile' }
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  assert.equal(ok.json.via, 'figma-api-cache')
  assert.deepEqual(capturedArgs.queries, ['Find my order'])
  assert.equal(capturedArgs.page, 'Mobile')
})
