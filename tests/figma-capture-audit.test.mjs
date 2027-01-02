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

test('captureFigmaViaApi stops on 429 without hammering scale=1 and preserves cached index metadata', async () => {
  const headless = loadHeadlessWithStubElectron()
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-fg-429-'))
  active.push({ server: null, dir: cacheDir })

  // Seed index cache by running one search
  const seedFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      name: 'Scalably-OS',
      lastModified: '2026-12-31T00:00:00Z',
      document: {
        id: '0:0',
        type: 'DOCUMENT',
        children: [
          {
            id: '1:1',
            type: 'CANVAS',
            name: 'To Be',
            children: [
              {
                id: '24:240',
                type: 'FRAME',
                name: 'To Be | 塊 1',
                absoluteBoundingBox: { x: 0, y: 0, width: 1972, height: 5197 },
                children: [
                  {
                    id: '24:300',
                    type: 'FRAME',
                    name: 'Pass Page',
                    absoluteBoundingBox: { x: 20, y: 20, width: 1440, height: 900 },
                    children: [
                      { id: '37:171', type: 'TEXT', name: 'Alert', characters: 'LINE not configured yet' }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
    })
  })
  const searchRes = await headless._searchFigmaViaApi(
    { url: 'https://www.figma.com/design/OSKEY123/Scalably-OS', query: 'LINE not configured' },
    { fetch: seedFetch, sleep: async () => {}, token: 'figd_test', cacheDir, skipAuthFlag: true }
  )
  assert.equal(searchRes.ok, true)
  // indexFigmaDocument must pick inner screen-sized frame (24:300 Pass Page), NOT oversized 1972x5197 column (24:240)
  assert.equal(searchRes.results[0].frameId, '24:300')
  assert.equal(searchRes.results[0].frameName, 'Pass Page')

  // Now simulate 429 on both /nodes and /images — scale=1 must NOT be called after scale=2 gets 429
  const apiUrls = []
  const rateLimitedFetch = async (u) => {
    apiUrls.push(String(u))
    return { ok: false, status: 429, headers: { get: () => '60' }, json: async () => ({}) }
  }
  const capRes = await headless._captureFigmaViaApi(
    { url: 'https://www.figma.com/design/OSKEY123/Scalably-OS?node-id=37-171', skipOverview: true },
    { fetch: rateLimitedFetch, sleep: async () => {}, token: 'figd_test', cacheDir, skipAuthFlag: true }
  )
  assert.equal(capRes.ok, false)
  assert.equal(capRes.apiStatus, 429)
  assert.ok(!apiUrls.some((u) => u.includes('scale=1')), 'must NOT hammer scale=1 after 429 on scale=2')
  // Metadata preserved from cached index even when /nodes returned 429
  assert.equal(capRes.nodeType, 'TEXT')
  assert.equal(capRes.isSubElement, true)
  assert.equal(capRes.enclosingFrameName, 'Pass Page')
  assert.ok(capRes.suggestedUrl.includes('node-id=24-300'))
})

test('captureFigmaBatch batches /nodes + /images into 1 call per file, skips mega-columns with childFrames, and wires through capture-figma-snapshots', async () => {
  const headless = loadHeadlessWithStubElectron()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-fg-batch-'))
  active.push({ server: null, dir })

  const apiCalls = []
  const mockFetch = async (url) => {
    const u = String(url)
    apiCalls.push(u)
    if (u.includes('/v1/files/FILEAAA/nodes')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: 'Membership App',
          nodes: {
            '10:1': {
              document: {
                id: '10:1',
                name: 'Pass Detail',
                type: 'FRAME',
                absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 900 },
                children: []
              }
            },
            '24:240': {
              document: {
                id: '24:240',
                name: 'To Be | 塊 1',
                type: 'FRAME',
                absoluteBoundingBox: { x: 0, y: 0, width: 1972, height: 5197 },
                children: [
                  { id: '24:300', name: 'Pass Page', type: 'FRAME', absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 900 } },
                  { id: '24:400', name: 'Tracking Links', type: 'FRAME', absoluteBoundingBox: { x: 0, y: 1000, width: 1440, height: 900 } }
                ]
              }
            }
          }
        })
      }
    }
    if (u.includes('/v1/images/FILEAAA')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ images: { '10:1': 'https://cdn.example/10-1.png' } })
      }
    }
    if (u === 'https://cdn.example/10-1.png') {
      return { ok: true, status: 200, arrayBuffer: async () => TINY_PNG }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }

  const out1 = path.join(dir, 'shot1.png')
  const out2 = path.join(dir, 'shot2.png')
  const batchRes = await headless._captureFigmaBatch(
    [
      { url: 'https://www.figma.com/design/FILEAAA/App?node-id=10-1', outPath: out1, skipOverview: true },
      { url: 'https://www.figma.com/design/FILEAAA/App?node-id=24-240', outPath: out2, skipOverview: true }
    ],
    { fetch: mockFetch, sleep: async () => {}, token: 'figd_test', cacheDir: dir, skipAuthFlag: true }
  )

  assert.equal(batchRes.length, 2)
  assert.equal(batchRes[0].ok, true)
  assert.equal(batchRes[0].frameName, 'Pass Detail')
  assert.deepEqual(batchRes[0].dimensions, { width: 1440, height: 900 })
  assert.equal(fs.existsSync(out1), true)

  assert.equal(batchRes[1].ok, false)
  assert.equal(batchRes[1].isOverview, true)
  assert.equal(batchRes[1].frameName, 'To Be | 塊 1')
  assert.equal(batchRes[1].childFrames.length, 2)
  assert.ok(batchRes[1].childFrames[0].url.includes('node-id=24-300'))

  const nodesCalls = apiCalls.filter((u) => u.includes('/nodes'))
  const imgCalls = apiCalls.filter((u) => u.includes('/images'))
  assert.equal(nodesCalls.length, 1, 'should batch all nodes in 1 /nodes call')
  assert.equal(imgCalls.length, 1, 'should only request /images once for non-overview nodes')
  assert.ok(!imgCalls[0].includes('24%3A240') && !imgCalls[0].includes('24:240'), 'must skip rendering mega-column overview')

  // Verify server endpoint integrates captureFigmaBatch cleanly
  const srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    userDataDir: dir,
    headless: {
      captureFigma: async () => ({ ok: false, error: 'should use captureFigmaBatch' }),
      captureFigmaBatch: async (items) => headless._captureFigmaBatch(items, {
        fetch: mockFetch, sleep: async () => {}, token: 'figd_test', cacheDir: dir, skipAuthFlag: true
      })
    }
  })
  active.push({ server: srv.server, dir })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  await reqHttp({
    port: srv.port, path: '/api/tasks', method: 'POST', headers: auth,
    body: {
      sourceTitle: 'Batch Test',
      tasks: [
        { id: 'bt1', code: 'TASK-01', featureCode: 'FEAT-01', title: 'Pass Detail', figmaUrl: 'https://www.figma.com/design/FILEAAA/App?node-id=10-1' },
        { id: 'bt2', code: 'TASK-02', featureCode: 'FEAT-02', title: 'Mega Column', figmaUrl: 'https://www.figma.com/design/FILEAAA/App?node-id=24-240' }
      ]
    }
  })
  const snapRes = await reqHttp({
    port: srv.port, path: '/api/tasks/capture-figma-snapshots', method: 'POST', headers: auth,
    body: { limit: 6, save: false, skipOverview: true }
  })
  assert.equal(snapRes.status, 200)
  assert.equal(snapRes.json.capturedCount, 1)
  assert.equal(snapRes.json.skippedCount, 1)
  assert.equal(snapRes.json.skipped[0].childFrames.length, 2)
})

test('captureFigmaBatch groups headless fallbacks by fileKey and capture-figma-snapshots auto-resolves shared overview URLs per task title', async () => {
  const headless = loadHeadlessWithStubElectron()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-fg-autoresolve-'))
  active.push({ server: null, dir })

  const seenOrder = []
  const batchRes = await headless._captureFigmaBatch(
    [
      { url: 'https://www.figma.com/design/OS111/OS?node-id=24-240', outPath: path.join(dir, 'a.png'), skipOverview: true, autoResolve: true, searchQueries: ['Pass Page'] },
      { url: 'https://www.figma.com/design/DEV222/Dev?node-id=2340-18519', outPath: path.join(dir, 'b.png'), skipOverview: true, autoResolve: true, searchQueries: ['Delete Pass'] },
      { url: 'https://www.figma.com/design/OS111/OS?node-id=37-171', outPath: path.join(dir, 'c.png'), skipOverview: true, autoResolve: true, searchQueries: ['Guest Checkout'] },
      { url: 'https://www.figma.com/design/DEV222/Dev?node-id=2340-18519', outPath: path.join(dir, 'd.png'), skipOverview: true, autoResolve: true, searchQueries: ['Pass Detail'] }
    ],
    {
      fetch: async () => ({ ok: false, status: 429, headers: { get: () => '60' }, json: async () => ({}) }),
      sleep: async () => {},
      token: 'figd_test',
      cacheDir: dir,
      skipAuthFlag: true,
      captureFigma: async ({ url, outPath, searchQueries }) => {
        const key = headless._parseFigmaUrl(url).effectiveKey
        seenOrder.push(`${key}:${searchQueries[0]}`)
        fs.writeFileSync(outPath, TINY_PNG)
        return {
          ok: true,
          via: 'headless-find',
          resolvedFromOverview: true,
          matchedQuery: searchQueries[0],
          originalUrl: url,
          resolvedUrl: `${url.split('?')[0]}?node-id=99-1`,
          frameName: searchQueries[0],
          nodeId: '99:1',
          outPath
        }
      }
    }
  )

  assert.equal(batchRes.length, 4)
  assert.deepEqual(seenOrder, ['DEV222:Delete Pass', 'DEV222:Pass Detail', 'OS111:Pass Page', 'OS111:Guest Checkout'], 'headless fallbacks must be grouped by fileKey to avoid reloading Figma per task')

  // Server integration: two tasks sharing 2340-18519 get distinct searchQueries and resolve independently
  const seenServerCalls = []
  const srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    userDataDir: dir,
    headless: {
      captureFigma: async () => ({ ok: false, error: 'unused' }),
      captureFigmaBatch: async (items) => items.map((it) => {
        seenServerCalls.push({ url: it.url, autoResolve: it.autoResolve, searchQueries: it.searchQueries })
        fs.writeFileSync(it.outPath, TINY_PNG)
        const q = it.searchQueries?.[0] || 'Screen'
        return {
          ok: true,
          via: 'headless-find',
          resolvedFromOverview: true,
          matchedQuery: q,
          originalUrl: it.url,
          resolvedUrl: `https://www.figma.com/design/DEV222/Dev?node-id=50-${seenServerCalls.length}`,
          frameName: q,
          nodeId: `50:${seenServerCalls.length}`,
          outPath: it.outPath
        }
      })
    }
  })
  active.push({ server: srv.server, dir })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  await reqHttp({
    port: srv.port, path: '/api/tasks', method: 'POST', headers: auth,
    body: {
      sourceTitle: 'Shared Overview AutoResolve',
      tasks: [
        { id: 't_del', code: 'TASK-03', featureCode: 'FEAT-003', title: 'Pass Settings: Section Delete Pass', figmaUrl: 'https://www.figma.com/design/DEV222/Dev?node-id=2340-18519' },
        { id: 't_det', code: 'TASK-23', featureCode: 'FEAT-004', title: 'Pass Detail: Thanh tabs', figmaUrl: 'https://www.figma.com/design/DEV222/Dev?node-id=2340-18519' }
      ]
    }
  })
  const res = await reqHttp({
    port: srv.port, path: '/api/tasks/capture-figma-snapshots', method: 'POST', headers: auth,
    body: { limit: 6, save: false, skipOverview: true }
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.capturedCount, 2)
  assert.equal(res.json.skippedCount, 0)
  assert.equal(seenServerCalls.length, 2, 'tasks sharing an overview URL with distinct titles must resolve independently')
  assert.ok(res.json.captured.every((c) => c.resolvedFromOverview === true && c.resolvedUrl.includes('node-id=50-')))
})
