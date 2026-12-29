import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const { startServer } = await import('../server.mjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-feature-branch-'))
const dataDir = path.join(root, 'userdata')
let server
let base = ''
let token = ''

async function api(method, pathname, body) {
  const r = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
    body: body ? JSON.stringify(body) : undefined
  })
  return { status: r.status, json: await r.json() }
}

test.before(async () => {
  const started = await startServer({ port: 0, userDataDir: dataDir })
  server = started.server
  base = started.url
  const page = await (await fetch(`${base}/`)).text()
  token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
})

test.after(() => {
  server?.close()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

test('tasks auto-infer featureCode & branchName and sync when Feature branch mapping changes', async () => {
  const t1 = await api('POST', '/api/tasks', {
    title: '[FEAT-004-01] Fix Members search API loop',
    category: 'Bug Logic',
    priority: 'high'
  })
  assert.equal(t1.status, 200)
  assert.equal(t1.json.task.featureCode, 'FEAT-004-01')
  assert.equal(t1.json.task.branchName, 'feat/feat-004-01')

  // Unassigned task with no feature code in title/description stays empty (so user can assign in 1 click)
  const t2 = await api('POST', '/api/tasks', {
    title: 'Fix button padding on header',
    category: 'Bug UI'
  })
  assert.equal(t2.status, 200)
  assert.equal(t2.json.task.featureCode, '')
  assert.equal(t2.json.task.branchName, '')

  // Updating branch mapping for FEAT-004-01 syncs existing tasks in that Feature
  const upd = await api('POST', '/api/features/branch', {
    featureCode: 'FEAT-004-01',
    branchName: 'kien/feat-004-01-members',
    syncTasks: true
  })
  assert.equal(upd.status, 200)
  const syncedTask = upd.json.store.tasks.find((t) => t.id === t1.json.task.id)
  assert.equal(syncedTask.branchName, 'kien/feat-004-01-members')

  // GET /api/features summarizes both mapped features and unassigned counts
  const feat = await api('GET', '/api/features')
  assert.equal(feat.status, 200)
  assert.equal(feat.json.items.find((x) => x.featureCode === 'FEAT-004-01')?.branchName, 'kien/feat-004-01-members')
  assert.equal(feat.json.unassigned.open, 1)

  // PM snapshot exposes featureCode and branchName on open tasks
  const snap = await api('GET', '/api/pm/snapshot')
  assert.equal(snap.status, 200)
  const pmTask = snap.json.openTasks.find((t) => t.id === t1.json.task.id)
  assert.equal(pmTask.featureCode, 'FEAT-004-01')
  assert.equal(pmTask.branchName, 'kien/feat-004-01-members')
})

test('sanitizeBranchName rejects main/develop so tasks cannot lock onto protected branches', async () => {
  const bad = await api('POST', '/api/features/branch', {
    featureCode: 'CR-005-02',
    branchName: 'develop'
  })
  assert.equal(bad.status, 200)
  // Falls back to safe default branch feat/cr-005-02 instead of develop
  assert.equal(bad.json.config.featureBranches['CR-005-02'], 'feat/cr-005-02')
})

test('Tasks UI includes Option B single-row Feature dropdown, inline filters, search, and Push/Branch guards', () => {
  const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8')
  assert.ok(html.includes('id="btnFeatureDropdown"'))
  assert.ok(html.includes('id="featureDropdownPopover"'))
  assert.ok(html.includes('id="taskFilterGroup"'))
  assert.ok(html.includes('id="taskCategoryFilterGroup"'))
  assert.ok(html.includes('id="taskSearchInput"'))
  assert.ok(html.includes('id="tasksToolsPopover"'))
  assert.ok(html.includes('KHÓA NHÁNH GIT BẮT BUỘC'))
  assert.ok(html.includes('expectedBranch: currentBranch'))
})

test('POST /api/features/delete removes all tasks and branch mapping for a merged Feature', async () => {
  const del = await api('POST', '/api/features/delete', { featureCode: 'FEAT-004-01' })
  assert.equal(del.status, 200)
  assert.equal(del.json.ok, true)
  assert.equal(del.json.deletedCount, 1)
  assert.equal(del.json.config.featureBranches['FEAT-004-01'], undefined)
  assert.equal(del.json.store.tasks.some((t) => t.featureCode === 'FEAT-004-01'), false)
})

test('ad-hoc Discord bugs auto-route to HOTFIX branch and assign-hotfix groups unassigned bugs', async () => {
  const discordBug = await api('POST', '/api/tasks', {
    title: 'Header logo alignment glitch reported by QA',
    category: 'Bug UI',
    discordUrl: 'https://discord.com/channels/123/456/789'
  })
  assert.equal(discordBug.status, 200)
  assert.equal(discordBug.json.task.featureCode, 'HOTFIX')
  assert.match(discordBug.json.task.branchName, /^fix\/hotfix-\d{8}$/)

  const manualBug = await api('POST', '/api/tasks', {
    title: 'Minor tooltip typo',
    category: 'Bug UI'
  })
  assert.equal(manualBug.json.task.featureCode, '')

  const grouped = await api('POST', '/api/features/assign-hotfix', {
    taskIds: [manualBug.json.task.id]
  })
  assert.equal(grouped.status, 200)
  assert.equal(grouped.json.moved, 1)
  assert.equal(grouped.json.branchName, discordBug.json.task.branchName)
  const updatedManual = grouped.json.store.tasks.find((t) => t.id === manualBug.json.task.id)
  assert.equal(updatedManual.featureCode, 'HOTFIX')
  assert.equal(updatedManual.branchName, discordBug.json.task.branchName)
})
