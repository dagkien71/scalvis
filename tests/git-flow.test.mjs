import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

process.env.SCALVIS_EMBEDDED = '1'
const { startServer } = await import('../server.mjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-test-'))
const originDir = path.join(root, 'origin.git')
const seedDir = path.join(root, 'seed')
const workDir = path.join(root, 'work')
const dataDir = path.join(root, 'userdata')

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=SCALVIS Test', '-c', 'user.email=test@scalvis.local', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
const write = (dir, file, content) => fs.writeFileSync(path.join(dir, file), content, 'utf8')

let server
let base
let token

async function api(method, pathname, body) {
  const r = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
    body: body ? JSON.stringify(body) : undefined
  })
  return { status: r.status, json: await r.json() }
}

async function sse(pathname, body = {}) {
  const r = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
    body: JSON.stringify(body)
  })
  const text = await r.text()
  const events = text
    .split('\n\n')
    .map((chunk) => ({ ev: chunk.match(/^event: (.+)$/m)?.[1], data: chunk.match(/^data: (.+)$/m)?.[1] }))
    .filter((e) => e.ev)
    .map((e) => ({ ev: e.ev, data: JSON.parse(e.data) }))
  const done = events.find((e) => e.ev === 'done')?.data
  const logs = events.filter((e) => e.ev === 'log').map((e) => e.data.text).join('\n')
  return { done, logs }
}

before(async () => {
  fs.mkdirSync(seedDir)
  git(root, 'init', '--bare', '-b', 'main', originDir)
  git(seedDir, 'init', '-b', 'main')
  write(seedDir, 'app.txt', 'line 1\n')
  git(seedDir, 'add', '.')
  git(seedDir, 'commit', '-m', 'init')
  git(seedDir, 'remote', 'add', 'origin', originDir)
  git(seedDir, 'push', 'origin', 'main')
  git(seedDir, 'checkout', '-b', 'develop')
  write(seedDir, 'dev-only.txt', 'qa config\n')
  git(seedDir, 'add', '.')
  git(seedDir, 'commit', '-m', 'develop only')
  git(seedDir, 'push', 'origin', 'develop')

  git(root, 'clone', originDir, workDir)
  git(workDir, 'checkout', '-b', 'feat/feat-001', 'origin/main')
  write(workDir, 'feature-a.js', 'export const a = 1\n')
  git(workDir, 'add', '.')
  git(workDir, 'commit', '-m', 'feat: a')
  write(workDir, 'feature-b.js', 'export const b = 2\n')
  git(workDir, 'add', '.')
  git(workDir, 'commit', '-m', 'feat: b')

  const started = await startServer({ port: 0, userDataDir: dataDir })
  server = started.server
  base = started.url
  const html = await (await fetch(`${base}/`)).text()
  token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
  const cfg = await api('POST', '/api/config', { workspacePath: workDir })
  assert.equal(cfg.status, 200)
})

after(() => {
  server?.close()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

test('git status reports commits ahead of main and pending for develop', async () => {
  const { status, json } = await api('GET', '/api/git/status')
  assert.equal(status, 200)
  assert.equal(json.branch, 'feat/feat-001')
  assert.equal(json.aheadOfMain, 2)
  assert.equal(json.pendingDevelop, 2)
})

test('sync to develop picks every missing commit without touching the working tree', async () => {
  write(workDir, 'app.txt', 'line 1\nuncommitted local edit\n')
  const { done, logs } = await sse('/api/git/cherry-pick-develop')
  assert.equal(done.ok, true, logs)
  assert.equal(done.pickedCount, 2)
  assert.equal(git(workDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/feat-001')
  assert.match(fs.readFileSync(path.join(workDir, 'app.txt'), 'utf8'), /uncommitted local edit/)
  const devFiles = git(workDir, 'ls-tree', '--name-only', 'origin/develop')
  assert.match(devFiles, /feature-a\.js/)
  assert.match(devFiles, /feature-b\.js/)
  assert.match(devFiles, /dev-only\.txt/)
  git(workDir, 'checkout', '--', 'app.txt')

  const again = await sse('/api/git/cherry-pick-develop')
  assert.equal(again.done.ok, true)
  assert.equal(again.done.pickedCount, 0)
})

test('push never commits sensitive files and syncs only the new commit to develop', async () => {
  write(workDir, '.env', 'SECRET=1\n')
  write(workDir, 'feature-c.js', 'export const c = 3\n')
  const { done, logs } = await sse('/api/git/push', {
    files: ['.env', 'feature-c.js'],
    commitMessage: 'feat: c',
    cherryPickDevelop: true
  })
  assert.equal(done.ok, true, logs)
  assert.equal(done.committed, true)
  assert.equal(done.pickedCount, 1)
  const committed = git(workDir, 'show', '--name-only', '--format=', 'HEAD')
  assert.match(committed, /feature-c\.js/)
  assert.doesNotMatch(committed, /\.env/)
  assert.match(git(workDir, 'status', '--porcelain'), /\?\? \.env/)
  assert.match(git(workDir, 'ls-tree', '--name-only', 'origin/feat/feat-001'), /feature-c\.js/)
  fs.rmSync(path.join(workDir, '.env'))
})

test('test-merge-main reports clean merges and lists conflicts', async () => {
  const clean = await sse('/api/git/test-merge-main')
  assert.equal(clean.done.ok, true, clean.logs)

  git(seedDir, 'checkout', 'main')
  write(seedDir, 'app.txt', 'line 1 changed on main\n')
  git(seedDir, 'commit', '-am', 'main edit')
  git(seedDir, 'push', 'origin', 'main')
  write(workDir, 'app.txt', 'line 1 changed on branch\n')
  git(workDir, 'commit', '-am', 'branch edit')

  const conflict = await sse('/api/git/test-merge-main')
  assert.equal(conflict.done.ok, false)
  assert.deepEqual(conflict.done.conflicts, ['app.txt'])
  assert.equal(git(workDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/feat-001')
  assert.equal(git(workDir, 'status', '--porcelain'), '')
})

test('temporary worktrees are always cleaned up', () => {
  const list = git(workDir, 'worktree', 'list').split(/\r?\n/).filter(Boolean)
  assert.equal(list.length, 1)
})

test('api rejects requests without token', async () => {
  const r = await fetch(`${base}/api/config`)
  assert.equal(r.status, 401)
})
