import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'

process.env.SCALVIS_EMBEDDED = '1'
const { startServer, stopAllChildren } = await import('../server.mjs')

const active = []

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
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

test('POST /api/tasks/sync-main-status scans origin/main with 0 tokens (ancestor, cherry/squash, task code, no false positives)', async () => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-ud-'))
  const bareRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-bare-'))
  const workRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-work-'))

  git(bareRepo, 'init', '--bare', '-b', 'main')
  git(workRepo, 'init', '-b', 'main')
  git(workRepo, 'config', 'user.email', 'test@scalably.local')
  git(workRepo, 'config', 'user.name', 'Test User')
  git(workRepo, 'remote', 'add', 'origin', bareRepo)

  fs.writeFileSync(path.join(workRepo, 'README.md'), 'init\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'chore: initial commit')
  git(workRepo, 'push', '-u', 'origin', 'main')

  // 1) Feature commit merged directly to main (ancestor)
  git(workRepo, 'checkout', '-b', 'feat/t1')
  fs.writeFileSync(path.join(workRepo, 't1.txt'), 'task 1\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'feat: add login screen')
  const shaT1 = git(workRepo, 'rev-parse', 'HEAD')
  git(workRepo, 'checkout', 'main')
  git(workRepo, 'merge', '--no-ff', 'feat/t1', '-m', 'Merge pull request #1 from feat/t1')

  // 2) Feature commit cherry-picked / squashed onto main (different SHA, identical patch)
  git(workRepo, 'checkout', '-b', 'feat/t2')
  fs.writeFileSync(path.join(workRepo, 't2.txt'), 'task 2\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'feat: billing table columns')
  const shaT2Feature = git(workRepo, 'rev-parse', 'HEAD')
  git(workRepo, 'checkout', 'main')
  git(workRepo, 'cherry-pick', shaT2Feature)

  // 3) Commit on main mentioning TASK-03 directly without task.commitSha
  fs.writeFileSync(path.join(workRepo, 't3.txt'), 'task 3\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'fix(pass): TASK-03 delete pass confirmation')

  // 4) Revert commit mentioning TASK-05 must NOT falsely mark TASK-05 as merged
  fs.writeFileSync(path.join(workRepo, 't5-revert.txt'), 'revert\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'Revert "TASK-05: pass card ratio"')

  git(workRepo, 'push', 'origin', 'main')

  // 5) Unmerged branch commit for TASK-04 (must stay onMain: false)
  git(workRepo, 'checkout', '-b', 'feat/feat-003')
  fs.writeFileSync(path.join(workRepo, 't4.txt'), 'unmerged task 4\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'feat: TASK-04 sticky header WIP')
  const shaT4Unmerged = git(workRepo, 'rev-parse', 'HEAD')

  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: userDir })
  active.push({ server: srv.server, dirs: [userDir, bareRepo, workRepo] })

  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  await reqHttp({
    port: srv.port, path: '/api/config', method: 'POST', headers: auth,
    body: { workspacePath: workRepo, featureBranches: { 'FEAT-003': 'feat/feat-003' } }
  })

  await reqHttp({
    port: srv.port, path: '/api/tasks', method: 'POST', headers: auth,
    body: {
      sourceTitle: 'Main Scan Test',
      tasks: [
        { id: 't1', code: 'TASK-01', featureCode: 'FEAT-001', title: 'Login screen', status: 'done', commitSha: shaT1 },
        { id: 't2', code: 'TASK-02', featureCode: 'FEAT-002', title: 'Billing table', status: 'done', commitSha: shaT2Feature },
        { id: 't3', code: 'TASK-03', featureCode: 'FEAT-003', title: 'Delete pass confirmation', status: 'done' },
        { id: 't4', code: 'TASK-04', featureCode: 'FEAT-003', title: 'Sticky header', status: 'done', branchName: 'feat/feat-003', commitSha: shaT4Unmerged },
        { id: 't5', code: 'TASK-05', featureCode: 'FEAT-003', title: 'Pass card ratio', status: 'todo', branchName: 'feat/feat-003' },
        { id: 't6', code: 'TASK-06', featureCode: 'FEAT-001', title: 'Already marked', status: 'done', mergedToMain: true }
      ]
    }
  })

  const scan = await reqHttp({
    port: srv.port,
    path: '/api/tasks/sync-main-status',
    method: 'POST',
    headers: auth,
    body: { fetch: true, apply: true }
  })

  assert.equal(scan.status, 200)
  assert.equal(scan.json.ok, true)
  assert.equal(scan.json.mainRef, 'origin/main')
  assert.equal(scan.json.newlyMergedCount, 3)
  assert.equal(scan.json.alreadyOnMainCount, 1)
  assert.equal(scan.json.onMainCount, 4)
  assert.equal(scan.json.notOnMainCount, 2)
  assert.deepEqual(scan.json.updatedCodes.sort(), ['TASK-01', 'TASK-02', 'TASK-03'])

  const t4 = scan.json.store.tasks.find((x) => x.code === 'TASK-04')
  const t5 = scan.json.store.tasks.find((x) => x.code === 'TASK-05')
  const t1 = scan.json.store.tasks.find((x) => x.code === 'TASK-01')
  assert.equal(t1.mergedToMain, true)
  assert.equal(t4.mergedToMain, false, 'unmerged commit must NOT be marked on main')
  assert.equal(t5.mergedToMain, false, 'Revert commit must NOT falsely mark TASK-05 on main')
})

test('sync-main-status rejects loose false positives: shared branch merge, unmerged known SHA, generic squash subject', async () => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-ud2-'))
  const bareRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-bare2-'))
  const workRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-work2-'))

  git(bareRepo, 'init', '--bare', '-b', 'main')
  git(workRepo, 'init', '-b', 'main')
  git(workRepo, 'config', 'user.email', 'test@scalably.local')
  git(workRepo, 'config', 'user.name', 'Test User')
  git(workRepo, 'remote', 'add', 'origin', bareRepo)

  fs.writeFileSync(path.join(workRepo, 'README.md'), 'init\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'chore: initial commit')
  git(workRepo, 'push', '-u', 'origin', 'main')

  // Shared feature branch merged to main for TASK-70 (not for TASK-62/63)
  git(workRepo, 'checkout', '-b', 'feat/feat-009')
  fs.writeFileSync(path.join(workRepo, 'shared-a.txt'), 'a\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'feat: TASK-70 shared feature work')
  git(workRepo, 'checkout', 'main')
  git(workRepo, 'merge', '--no-ff', 'feat/feat-009', '-m', 'Merge pull request #9 from scalably/feat/feat-009')

  // Main commit with a generic subject on a different file (must NOT match TASK-64)
  fs.writeFileSync(path.join(workRepo, 'main-settings.txt'), 'main\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'chore: refresh settings')

  // Task-specific branch fully merged to main (TASK-65 SHOULD be detected)
  git(workRepo, 'checkout', '-b', 'feat/task-65')
  fs.writeFileSync(path.join(workRepo, 't65.txt'), '65\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'feat: TASK-65 task branch work')
  git(workRepo, 'checkout', 'main')
  git(workRepo, 'merge', '--no-ff', 'feat/task-65', '-m', 'Merge pull request #65 from scalably/feat/task-65')
  git(workRepo, 'push', 'origin', 'main')

  // TASK-63: commit pushed to the shared branch AFTER the branch was merged; never merged to main
  git(workRepo, 'checkout', 'feat/feat-009')
  fs.writeFileSync(path.join(workRepo, 't63.txt'), '63\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'fix: TASK-63 follow-up not merged')
  const shaT63 = git(workRepo, 'rev-parse', 'HEAD')

  // TASK-64: unmerged commit with same generic subject as main commit but different file
  git(workRepo, 'checkout', 'main')
  git(workRepo, 'checkout', '-b', 'feat/task-64')
  fs.writeFileSync(path.join(workRepo, 'task-settings.txt'), 'task\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'chore: refresh settings')
  const shaT64 = git(workRepo, 'rev-parse', 'HEAD')

  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: userDir })
  active.push({ server: srv.server, dirs: [userDir, bareRepo, workRepo] })

  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  await reqHttp({
    port: srv.port, path: '/api/config', method: 'POST', headers: auth,
    body: { workspacePath: workRepo, featureBranches: { 'FEAT-009': 'feat/feat-009' } }
  })

  await reqHttp({
    port: srv.port, path: '/api/tasks', method: 'POST', headers: auth,
    body: {
      sourceTitle: 'Main Scan False Positive Test',
      tasks: [
        { id: 't62', code: 'TASK-62', featureCode: 'FEAT-009', title: 'Not merged yet', status: 'done', branchName: 'feat/feat-009', createdAt: '2020-01-01T00:00:00.000Z' },
        { id: 't63', code: 'TASK-63', featureCode: 'FEAT-009', title: 'Follow-up not merged', status: 'done', branchName: 'feat/feat-009', commitSha: shaT63, createdAt: '2020-01-01T00:00:00.000Z' },
        { id: 't64', code: 'TASK-64', featureCode: 'FEAT-009', title: 'Generic subject collision', status: 'done', branchName: 'feat/task-64', commitSha: shaT64, createdAt: '2020-01-01T00:00:00.000Z' },
        { id: 't65', code: 'TASK-65', featureCode: 'FEAT-009', title: 'Task branch merged', status: 'done', branchName: 'feat/task-65', createdAt: '2020-01-01T00:00:00.000Z' }
      ]
    }
  })

  const scan = await reqHttp({
    port: srv.port,
    path: '/api/tasks/sync-main-status',
    method: 'POST',
    headers: auth,
    body: { fetch: true, apply: true }
  })

  assert.equal(scan.status, 200)
  assert.equal(scan.json.ok, true)
  assert.deepEqual(scan.json.updatedCodes, ['TASK-65'])
  assert.equal(scan.json.newlyMergedCount, 1)
  assert.equal(scan.json.notOnMainCount, 3)

  const byCode = (code) => scan.json.store.tasks.find((x) => x.code === code)
  assert.equal(byCode('TASK-62').mergedToMain, false, 'shared feature branch merge must not mark TASK-62 on main')
  assert.equal(byCode('TASK-63').mergedToMain, false, 'known unmerged commitSha must not fall back to branch merge')
  assert.equal(byCode('TASK-64').mergedToMain, false, 'generic subject on unrelated files must not count as squash merge')
  assert.equal(byCode('TASK-65').mergedToMain, true, 'fully merged task-specific branch should still be detected')
})

test('sync-main-status detects feature-level merged PR evidence and skips blocked, unmerged-branch and post-merge tasks', async () => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-ud3-'))
  const bareRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-bare3-'))
  const workRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-work3-'))

  git(bareRepo, 'init', '--bare', '-b', 'main')
  git(workRepo, 'init', '-b', 'main')
  git(workRepo, 'config', 'user.email', 'test@scalably.local')
  git(workRepo, 'config', 'user.name', 'Test User')
  git(workRepo, 'remote', 'add', 'origin', bareRepo)

  fs.writeFileSync(path.join(workRepo, 'README.md'), 'init\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'chore: initial commit')
  git(workRepo, 'push', '-u', 'origin', 'main')

  // Shared feature branch has an unmerged TASK-62 hotfix commit (must stay not-on-main)
  git(workRepo, 'checkout', '-b', 'feat/feat-003')
  fs.writeFileSync(path.join(workRepo, 'hotfix.txt'), 'hotfix\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'fix: TASK-62 hotfix pending review')
  git(workRepo, 'checkout', 'main')

  const prProvider = {
    findOpen: async () => null,
    create: async () => ({}),
    listMerged: async () => [
      {
        number: 1504,
        title: 'Feat/feat 004 01 only',
        body: 'Gộp chung đợt M1 FEAT-003/003-01',
        headRefName: 'feat/feat-004-01',
        baseRefName: 'main',
        mergedAt: '2027-01-05T10:00:00.000Z',
        mergeCommit: { oid: 'e3b816cde0000000000000000000000000000000' }
      },
      {
        number: 1526,
        title: 'feat: follow-up',
        body: 'FEAT-003 follow-up',
        headRefName: 'feat/feat-003',
        baseRefName: 'main',
        mergedAt: '2027-01-06T10:00:00.000Z',
        mergeCommit: { oid: 'ed1875e440000000000000000000000000000000' }
      },
      {
        number: 999,
        title: 'FEAT-003 to develop only',
        body: 'FEAT-003',
        headRefName: 'feat/feat-003',
        baseRefName: 'develop',
        mergedAt: '2027-01-07T10:00:00.000Z'
      }
    ]
  }

  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: userDir, prProvider })
  active.push({ server: srv.server, dirs: [userDir, bareRepo, workRepo] })

  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  await reqHttp({
    port: srv.port, path: '/api/config', method: 'POST', headers: auth,
    body: { workspacePath: workRepo, featureBranches: { 'FEAT-003': 'feat/feat-003' } }
  })

  await reqHttp({
    port: srv.port, path: '/api/tasks', method: 'POST', headers: auth,
    body: {
      sourceTitle: 'Feature PR Merge Scan Test',
      tasks: [
        { id: 't1', code: 'TASK-01', featureCode: 'FEAT-003', title: 'Done before merge', status: 'done', createdAt: '2027-01-01T10:00:00.000Z' },
        { id: 't49', code: 'TASK-49', featureCode: 'FEAT-003', title: 'Also done before merge', status: 'done', createdAt: '2027-01-02T10:00:00.000Z' },
        { id: 't62', code: 'TASK-62', featureCode: 'FEAT-003', title: 'Hotfix pending unmerged branch', status: 'done', createdAt: '2027-01-03T10:00:00.000Z' },
        { id: 't27', code: 'TASK-27', featureCode: 'FEAT-003', title: 'Blocked waiting BE', status: 'blocked', createdAt: '2027-01-01T10:00:00.000Z' },
        { id: 't70', code: 'TASK-70', featureCode: 'FEAT-003', title: 'Created after merge', status: 'done', createdAt: '2027-01-08T10:00:00.000Z' },
        { id: 't80', code: 'TASK-80', featureCode: 'FEAT-999', title: 'Other feature', status: 'done', createdAt: '2027-01-01T10:00:00.000Z' }
      ]
    }
  })

  const scan = await reqHttp({
    port: srv.port,
    path: '/api/tasks/sync-main-status',
    method: 'POST',
    headers: auth,
    body: { fetch: true, apply: true }
  })

  assert.equal(scan.status, 200)
  assert.equal(scan.json.ok, true)
  assert.deepEqual(scan.json.updatedCodes, ['TASK-01', 'TASK-49'])
  assert.equal(scan.json.newlyMergedCount, 2)
  assert.equal(scan.json.notOnMainCount, 4)

  const byCode = (code) => scan.json.store.tasks.find((x) => x.code === code)
  const d1 = scan.json.details.find((x) => x.code === 'TASK-01')
  assert.equal(d1.method, 'merged_pr_feature')
  assert.match(d1.reason, /PR #1526/)
  assert.equal(byCode('TASK-01').mergedToMain, true)
  assert.equal(byCode('TASK-49').mergedToMain, true)
  assert.equal(byCode('TASK-62').mergedToMain, false, 'unmerged branch commit mentioning TASK-62 must block feature-level mark')
  assert.equal(byCode('TASK-27').mergedToMain, false, 'blocked task must not be auto-marked')
  assert.equal(byCode('TASK-70').mergedToMain, false, 'task created after merged PR must not be auto-marked')
  assert.equal(byCode('TASK-80').mergedToMain, false, 'unrelated feature must not be auto-marked')
})

test('sync-main-status matches squash-merged PR with stale known SHA by branch and task codes in PR body', async () => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-ud4-'))
  const bareRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-bare4-'))
  const workRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-main-work4-'))

  git(bareRepo, 'init', '--bare', '-b', 'main')
  git(workRepo, 'init', '-b', 'main')
  git(workRepo, 'config', 'user.email', 'test@scalably.local')
  git(workRepo, 'config', 'user.name', 'Test User')
  git(workRepo, 'remote', 'add', 'origin', bareRepo)

  fs.writeFileSync(path.join(workRepo, 'README.md'), 'init\n')
  git(workRepo, 'add', '.')
  git(workRepo, 'commit', '-m', 'chore: initial commit')
  git(workRepo, 'push', '-u', 'origin', 'main')

  const prProvider = {
    findOpen: async () => null,
    create: async () => ({}),
    listMerged: async () => [
      {
        number: 1564,
        title: '[HOTFIX] fix hotfix 20261230',
        body: 'Hotfix đợt cuối năm\n- TASK-64: sửa nút duyệt',
        headRefName: 'fix/hotfix-20261230',
        baseRefName: 'main',
        mergedAt: '2027-01-06T10:00:00.000Z',
        mergeCommit: { oid: 'aaaa111100000000000000000000000000000000' }
      }
    ]
  }

  const srv = await startServer({ port: 0, host: '127.0.0.1', userDataDir: userDir, prProvider })
  active.push({ server: srv.server, dirs: [userDir, bareRepo, workRepo] })

  const root = await reqHttp({ port: srv.port, path: '/', headers: { Host: `localhost:${srv.port}` } })
  const token = root.text.match(/<meta\s+name="scalvis-token"\s+content="([^"]+)"/)[1]
  const auth = { Host: `localhost:${srv.port}`, 'X-Scalvis-Token': token }

  await reqHttp({
    port: srv.port, path: '/api/config', method: 'POST', headers: auth,
    body: { workspacePath: workRepo, featureBranches: { HOTFIX: 'fix/hotfix-20261230' } }
  })

  await reqHttp({
    port: srv.port, path: '/api/tasks', method: 'POST', headers: auth,
    body: {
      sourceTitle: 'Squash Merged PR Test',
      tasks: [
        { id: 'h1', code: 'TASK-63', featureCode: 'HOTFIX', title: 'Hotfix by branch', status: 'done', branchName: 'fix/hotfix-20261230', commitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', createdAt: '2027-01-01T10:00:00.000Z' },
        { id: 'h2', code: 'TASK-64', featureCode: 'FEAT-777', title: 'Mentioned in PR body', status: 'done', branchName: 'feat/other', commitSha: '0123456789012345678901234567890123456789', createdAt: '2027-01-01T10:00:00.000Z' }
      ]
    }
  })

  const scan = await reqHttp({
    port: srv.port,
    path: '/api/tasks/sync-main-status',
    method: 'POST',
    headers: auth,
    body: { fetch: true, apply: true }
  })

  assert.equal(scan.status, 200)
  assert.equal(scan.json.ok, true)
  assert.deepEqual(scan.json.updatedCodes.sort(), ['TASK-63', 'TASK-64'])
  const byCode = (code) => scan.json.store.tasks.find((x) => x.code === code)
  assert.equal(byCode('TASK-63').mergedToMain, true, 'merged PR matching branch must mark task even when known SHA was rewritten by squash merge')
  assert.equal(byCode('TASK-64').mergedToMain, true, 'merged PR body mentioning task code must mark that task')
})
