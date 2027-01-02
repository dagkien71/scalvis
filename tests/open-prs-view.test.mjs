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
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null; try { json = JSON.parse(text) } catch { }
        resolve({ status: res.statusCode, text, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

afterEach(async () => {
  while (active.length) {
    const { server, dirs } = active.pop()
    try { stopAllChildren() } catch { }
    if (server) await new Promise((r) => server.close(r))
    for (const d of dirs || []) {
      try { fs.rmSync(d, { recursive: true, force: true }) } catch { }
    }
  }
})

async function setupServer({ prProvider, config, tasks }) {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-openprs-ud-'))
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-openprs-ws-'))
  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: userDir, prProvider })
  active.push({ server: srv.server, dirs: [userDir, wsDir] })
  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }
  const cfgRes = await reqHttp({
    port: srv.port, path: '/api/config', method: 'POST', headers: auth,
    body: { workspacePath: wsDir, ...config }
  })
  assert.equal(cfgRes.status, 200)
  const taskRes = await reqHttp({
    port: srv.port, path: '/api/tasks', method: 'POST', headers: auth,
    body: { sourceTitle: 'Open PRs Test', tasks }
  })
  assert.equal(taskRes.status, 200)
  return { srv, auth, wsDir }
}

test('GET /api/git/open-prs lists open PRs with matching unmerged task details', async () => {
  const calls = []
  const prProvider = {
    findOpen: async () => null,
    create: async () => ({}),
    listOpen: async ({ repoPath }) => {
      calls.push(repoPath)
      return [
        {
          number: 101,
          url: 'https://github.com/acme/demo/pull/101',
          title: 'FEAT-004: Pass list polish',
          headRefName: 'feat/feat-004',
          baseRefName: 'main',
          isDraft: false,
          createdAt: '2027-01-01T09:00:00.000Z',
          updatedAt: '2027-01-01T10:00:00.000Z'
        },
        {
          number: 102,
          url: 'https://github.com/acme/demo/pull/102',
          title: 'feat/no-tasks: Chore without matching tasks',
          headRefName: 'feat/no-tasks',
          baseRefName: 'main',
          isDraft: true,
          createdAt: '2027-01-02T09:00:00.000Z',
          updatedAt: '2027-01-02T10:00:00.000Z'
        }
      ]
    }
  }

  const { srv, auth, wsDir } = await setupServer({
    prProvider,
    config: {
      featureBranches: { 'FEAT-004': 'feat/feat-004', 'FEAT-005': 'feat/feat-005' },
      featurePrs: {
        'FEAT-004': {
          url: 'https://github.com/acme/demo/pull/101',
          branch: 'feat/feat-004',
          title: 'FEAT-004: Pass list polish',
          base: 'main'
        }
      }
    },
    tasks: [
      { id: 't2', code: 'TASK-02', featureCode: 'FEAT-004', title: 'Second task', status: 'in_progress', branchName: 'feat/feat-004' },
      { id: 't1', code: 'TASK-01', featureCode: 'FEAT-004', title: 'First task', status: 'done', branchName: 'feat/feat-004', testerApproved: true },
      { id: 't3', code: 'TASK-03', featureCode: 'FEAT-009', title: 'Different branch', status: 'done', branchName: 'feat/other' },
      { id: 't4', code: 'TASK-04', featureCode: 'FEAT-005', title: 'Other feature', status: 'todo', branchName: 'feat/feat-005' }
    ]
  })

  const res = await reqHttp({ port: srv.port, path: '/api/git/open-prs', headers: auth })
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.source, 'provider')
  assert.deepEqual(calls, [wsDir])
  assert.equal(res.json.prs.length, 2)
  // Newest PR first
  assert.equal(res.json.prs[0].number, 102)
  assert.equal(res.json.prs[0].isDraft, true)
  assert.equal(res.json.prs[0].taskCount, 0)

  const pr101 = res.json.prs[1]
  assert.equal(pr101.number, 101)
  assert.equal(pr101.featureCode, 'FEAT-004')
  assert.equal(pr101.branch, 'feat/feat-004')
  assert.equal(pr101.base, 'main')
  assert.equal(pr101.url, 'https://github.com/acme/demo/pull/101')
  assert.equal(pr101.taskCount, 2)
  assert.deepEqual(pr101.tasks.map((t) => t.code), ['TASK-01', 'TASK-02'])
  assert.deepEqual(pr101.tasks.map((t) => t.status), ['done', 'in_progress'])
  assert.equal(pr101.tasks[0].title, 'First task')
  assert.equal(pr101.tasks[0].testerApproved, true)
})

test('GET /api/git/open-prs falls back to saved config featurePrs and hides fully merged PRs', async () => {
  const prProvider = { findOpen: async () => null, create: async () => ({}) }
  const { srv, auth } = await setupServer({
    prProvider,
    config: {
      featureBranches: { 'FEAT-004': 'feat/feat-004', 'FEAT-OLD': 'feat/feat-old' },
      featurePrs: {
        'FEAT-004': {
          url: 'https://github.com/acme/demo/pull/201',
          branch: 'feat/feat-004',
          title: 'FEAT-004: Saved PR',
          base: 'main',
          createdAt: '2027-01-03T09:00:00.000Z'
        },
        'FEAT-OLD': {
          url: 'https://github.com/acme/demo/pull/200',
          branch: 'feat/feat-old',
          title: 'FEAT-OLD: Already merged',
          base: 'main',
          createdAt: '2027-01-01T09:00:00.000Z'
        }
      }
    },
    tasks: [
      { id: 't1', code: 'TASK-01', featureCode: 'FEAT-004', title: 'Still open', status: 'testing', branchName: 'feat/feat-004' },
      { id: 't2', code: 'TASK-02', featureCode: 'FEAT-OLD', title: 'Already on main', status: 'done', branchName: 'feat/feat-old', mergedToMain: true }
    ]
  })

  const res = await reqHttp({ port: srv.port, path: '/api/git/open-prs', headers: auth })
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.source, 'config')
  assert.equal(res.json.prs.length, 1)
  assert.equal(res.json.prs[0].number, 0)
  assert.equal(res.json.prs[0].featureCode, 'FEAT-004')
  assert.equal(res.json.prs[0].url, 'https://github.com/acme/demo/pull/201')
  assert.deepEqual(res.json.prs[0].tasks.map((t) => t.code), ['TASK-01'])
})
