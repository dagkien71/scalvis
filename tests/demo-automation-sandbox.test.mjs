import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { startServer, shouldTriggerBaForWatchMessage } from '../server.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function parseSseEvents(rawText) {
  const events = []
  for (const block of String(rawText || '').split(/\r?\n\r?\n/)) {
    const evMatch = block.match(/^event:\s*(.+)$/m)
    const dataMatch = block.match(/^data:\s*(.+)$/m)
    if (evMatch && dataMatch) {
      try {
        events.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1].trim()) })
      } catch {}
    }
  }
  return events
}

/**
 * Spins up a 100% isolated demo environment in os.tmpdir():
 * - Bare Git remote + working demo repo (main, develop, feat/demo-001)
 * - Mock Staging HTTP server (flips buildId: demo-build-v1 -> demo-build-v2 when webhook fires)
 * - Mock Deploy Webhook server (POST /proxy -> returns 200 {"message":"ok"} & triggers staging flip)
 * - Injectable Mock Discord reaction recorder, Mock MD reader, Mock Localhost checker & Mock GitHub PR registry
 * ZERO real network calls, ZERO touches to real Discord / GitHub / scalably-membership-web / AppData.
 */
async function createIsolatedDemoSandbox(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-demo-sandbox-'))
  const remoteDir = path.join(root, 'remote.git')
  const repoDir = path.join(root, 'demo-web-repo')
  const userDataDir = path.join(root, 'scalvis-appdata')
  fs.mkdirSync(remoteDir, { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(userDataDir, { recursive: true })

  // 1. Create bare remote + local demo repo with main & develop branches
  git(remoteDir, ['init', '--bare'])
  git(repoDir, ['init', '-b', 'main'])
  git(repoDir, ['config', 'user.email', 'demo@local.test'])
  git(repoDir, ['config', 'user.name', 'Demo Dev'])
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
  fs.mkdirSync(path.join(repoDir, 'tests', 'unit'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'src', 'math.cjs'), 'module.exports = { add: (a, b) => a + b, mul: (a, b) => a * b }\n')
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'unit', 'demo.test.cjs'),
    `const { test } = require('node:test')\nconst assert = require('node:assert/strict')\nconst { add } = require('../../src/math.cjs')\ntest('add works', () => assert.equal(add(2, 3), 5))\n`
  )
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'unit', 'mul.test.cjs'),
    `const { test } = require('node:test')\nconst assert = require('node:assert/strict')\nconst { mul } = require('../../src/math.cjs')\ntest('mul works', () => assert.equal(mul(3, 4), 12))\n`
  )
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'chore: init demo repo'])
  git(repoDir, ['remote', 'add', 'origin', remoteDir])
  git(repoDir, ['push', '-u', 'origin', 'main'])
  git(repoDir, ['checkout', '-b', 'develop'])
  git(repoDir, ['push', '-u', 'origin', 'develop'])
  git(repoDir, ['checkout', '-b', 'feat/demo-001', 'origin/main'])

  // 2. Mock Staging & Mock Deploy Webhook server
  let currentBuildId = 'demo-build-v1'
  let webhookHits = 0
  const flipBuildOnWebhook = opts.flipBuildOnWebhook !== false
  const flipDelayMs = Number(opts.flipDelayMs ?? 120)
  const mockHttp = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/proxy') {
      webhookHits++
      if (flipBuildOnWebhook) {
        setTimeout(() => { currentBuildId = `demo-build-v${webhookHits + 1}` }, flipDelayMs)
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: 'ok', webhookHits }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><title>Demo Staging</title></head><body><script id="__NEXT_DATA__">{"buildId":"${currentBuildId}"}</script><h1>Demo OK</h1></body></html>`)
  })
  await new Promise((resolve) => mockHttp.listen(0, '127.0.0.1', resolve))
  const mockBaseUrl = `http://127.0.0.1:${mockHttp.address().port}`

  // 3. In-memory Mock Discord reactions & Mock GitHub PR registry
  const reactedUrls = []
  const openPrs = []
  const checkedUrls = []
  const prProvider = {
    async findOpen({ branch, base }) {
      return openPrs.find((p) => p.head === branch && p.base === base) || null
    },
    async create({ branch, base, title, body }) {
      const pr = {
        number: openPrs.length + 1,
        head: branch,
        base,
        title,
        body,
        url: `https://mock-github.local/demo/repo/pull/${openPrs.length + 1}`
      }
      openPrs.push(pr)
      return pr
    }
  }

  let mdReadCalls = 0
  const started = await startServer({
    port: 0,
    userDataDir,
    prProvider,
    headless: {
      readMd: async ({ url }) => {
        mdReadCalls++
        if (typeof opts.onReadMd === 'function') return opts.onReadMd({ url, callNum: mdReadCalls })
        return { ok: true, title: 'Demo Spec', url, text: `# Demo Spec Content (${mdReadCalls})`, figmaUrls: [] }
      },
      checkLocalhost: async (url) => {
        checkedUrls.push(url)
        if (typeof opts.onCheckLocalhost === 'function') return opts.onCheckLocalhost(url)
        return { ok: true, url, title: 'Demo Staging', status: 200, errCount: 0, lvl3: 0, overflowX: false, textLength: 120, networkErrors: [] }
      },
      reactDiscordMessage: async ({ url, emoji }) => {
        if (typeof opts.onReactDiscord === 'function') return opts.onReactDiscord({ url, emoji, reactedUrls })
        reactedUrls.push({ url, emoji })
        return { ok: true, reacted: true, verified: true, method: 'mock-ctx' }
      }
    }
  })

  const html = await (await fetch(`${started.url}/`)).text()
  const token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1] || ''
  const headers = { 'Content-Type': 'application/json', 'X-Scalvis-Token': token }

  await fetch(`${started.url}/api/config`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      workspacePath: repoDir,
      myIdentity: 'Kien, Kiên, dagkien',
      stagingBaseUrl: mockBaseUrl,
      deployTriggerUrl: `${mockBaseUrl}/proxy`,
      deployTriggerToken: 'demo-secret-token',
      deployTriggerImmediate: true,
      ...(opts.configOverrides || {})
    })
  })

  return {
    root,
    repoDir,
    remoteDir,
    userDataDir,
    scalvisUrl: started.url,
    headers,
    mockBaseUrl,
    getWebhookHits: () => webhookHits,
    getCurrentBuildId: () => currentBuildId,
    getMdReadCalls: () => mdReadCalls,
    reactedUrls,
    checkedUrls,
    openPrs,
    cleanup: async () => {
      await new Promise((resolve) => started.server.close(resolve))
      await new Promise((resolve) => mockHttp.close(resolve))
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
}

// ── 1. BA Multi-Person Channel Pre-Filter Matrix (0 tokens) ────────────────
test('BA pre-filter: accurately filters team channels vs 1:1 DMs across all mention/reply/identity cases', () => {
  const cfg = { myIdentity: 'Kien, Kiên, dagkien' }
  const team = { url: 'https://discord.com/channels/999000111/999000222' }
  const dm = { url: 'https://discord.com/channels/@me/888000111' }

  // Team channel: DROP cases (0 tokens)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'superdang', text: '@Hoàng check giúp anh FEAT-012' }), false)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'TamNguyen', text: 'BE vừa đẩy API mới cho @Hoàng lên dev2' }), false)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'Kien', text: '@everyone em xong rồi' }), false)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'dagkien', text: '@Kiên tự nhắc mình' }), false)

  // Team channel: TRIGGER cases
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'TamNguyen', text: 'BE vừa deploy xong nha mọi người' }), true)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'superdang', text: '@Kiên xem giúp anh DEMO-001' }), true)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'superdang', text: '@KIEN check giúp anh' }), true)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'superdang', text: '@DAGKIEN pull main nhé' }), true)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'superdang', text: '@everyone lịch release tuần này' }), true)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'superdang', text: '@here họp nhanh 5p' }), true)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'van', text: 'chị test lại thấy OK rồi', replyTo: 'Kiên: em vừa đẩy lên' }), true)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'van', text: 'xem giúp chị nhé', mentionNames: ['dagkien'] }), true)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, team, { author: 'van', text: 'ping nhẹ', mentioned: true }), true)

  // 1:1 DM: own message dropped, other person's message always triggers
  assert.equal(shouldTriggerBaForWatchMessage(cfg, dm, { author: 'Kiên', text: 'dạ em nhận được rồi' }), false)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, dm, { author: 'van', text: 'check giúp chị trang này với' }), true)
})

// ── 2. Full Happy-Path E2E Sandbox (all 7 automations together) ────────────
test('DEMO SANDBOX E2E: Happy path across QA precheck, 1-Feature-1-PR, Auto-Ship, MD cache, Branch prep & Daily Summary', async () => {
  const sb = await createIsolatedDemoSandbox()
  try {
    const createdTask = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'DEMO-01',
        title: 'Demo feature math fix',
        featureCode: 'DEMO-001',
        branchName: 'feat/demo-001',
        status: 'testing',
        targetFiles: ['src/math.cjs', 'tests/unit/demo.test.cjs'],
        discordUrl: 'https://discord.com/channels/@me/888000111/123456789012345678'
      })
    }).then((r) => r.json())
    assert.equal(createdTask.ok, true)
    const taskId = createdTask.task.id

    // Attach a pending escalation to verify auto-resolve on done later
    await fetch(`${sb.scalvisUrl}/api/escalations`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ taskId, taskCode: 'DEMO-01', title: 'Demo escalation to auto-resolve' })
    })

    // Intentionally break src/math.cjs so unit test fails!
    fs.writeFileSync(path.join(sb.repoDir, 'src', 'math.cjs'), 'module.exports = { add: (a, b) => a - b, mul: (a, b) => a * b }\n')

    const qaFailRaw = await fetch(`${sb.scalvisUrl}/api/qa/run`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        taskId,
        prompt: 'QA verify DEMO-01',
        conversationId: 'existing-qa-conv-1' // proves precheck STILL runs on resumed sessions!
      })
    }).then((r) => r.text())

    const qaDone = parseSseEvents(qaFailRaw).find((e) => e.event === 'done')?.data
    assert.equal(qaDone?.ok, false)
    assert.equal(qaDone?.shortCircuited, true)
    assert.equal(qaDone?.tokensUsed, 0)

    const failedTaskState = await fetch(`${sb.scalvisUrl}/api/tasks/DEMO-01`, { headers: sb.headers }).then((r) => r.json())
    assert.equal(failedTaskState.task.qaVerdict, 'fail')
    assert.equal(failedTaskState.task.status, 'in_progress')
    assert.match(failedTaskState.task.qaNotes, /AUTO-PRECHECK FAIL/)

    // Fix demo repo, verify precheck PASS, commit on feat/demo-001
    fs.writeFileSync(path.join(sb.repoDir, 'src', 'math.cjs'), 'module.exports = { add: (a, b) => a + b, mul: (a, b) => a * b }\n')
    const prePass = await fetch(`${sb.scalvisUrl}/api/qa/precheck`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ taskId })
    }).then((r) => r.json())
    assert.equal(prePass.precheck.failed, false)
    assert.match(prePass.precheck.text, /unit tests \(1 file\): PASS/)

    git(sb.repoDir, ['add', 'src/math.cjs'])
    git(sb.repoDir, ['commit', '--allow-empty', '-m', 'feat(demo-001): fix math add'])

    // Server-side PR Gate: refuses PR while task is still testing & unapproved
    const blockedPr = await fetch(`${sb.scalvisUrl}/api/git/ensure-pr`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ branch: 'feat/demo-001', base: 'main', title: 'DEMO-001: Fix math add' })
    })
    assert.equal(blockedPr.status, 409)
    const blockedPrJson = await blockedPr.json()
    assert.equal(blockedPrJson.blockedByTesterGate, true)

    // Sync feat/demo-001 commit onto origin/develop before staging watch-and-notify
    const cherryRaw = await fetch(`${sb.scalvisUrl}/api/git/cherry-pick-develop`, {
      method: 'POST',
      headers: sb.headers,
      body: '{}'
    }).then((r) => r.text())
    const cherryDone = parseSseEvents(cherryRaw).find((e) => e.event === 'done')?.data
    assert.equal(cherryDone?.ok, true)

    // Auto-Ship
    await fetch(`${sb.scalvisUrl}/api/tasks/${taskId}`, {
      method: 'PATCH',
      headers: sb.headers,
      body: JSON.stringify({ status: 'testing', qaVerdict: 'pass' })
    })

    const shipRaw = await fetch(`${sb.scalvisUrl}/api/deploy/watch-and-notify`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        taskIds: [taskId],
        stagingBaseUrl: sb.mockBaseUrl,
        triggerImmediately: true,
        pollIntervalMs: 50,
        maxWaitMs: 5000,
        forceQuietHours: true
      })
    }).then((r) => r.text())

    const shipDone = parseSseEvents(shipRaw).find((e) => e.event === 'done')?.data
    assert.equal(shipDone?.ok, true)
    assert.equal(shipDone?.buildId, 'demo-build-v2')
    assert.equal(shipDone?.reactedCount, 1)
    assert.equal(shipDone?.tokensUsed, 0)
    assert.equal(sb.getWebhookHits(), 1)
    assert.equal(sb.reactedUrls.length, 1)
    assert.equal(sb.reactedUrls[0].emoji, '😇')

    // Tester ✅ approves -> now 1 Feature = 1 PR passes server gate cleanly
    await fetch(`${sb.scalvisUrl}/api/tasks/${taskId}`, {
      method: 'PATCH',
      headers: sb.headers,
      body: JSON.stringify({ testerApproved: true, testerStatus: 'approved', status: 'done' })
    })

    const pr1 = await fetch(`${sb.scalvisUrl}/api/git/ensure-pr`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ branch: 'feat/demo-001', base: 'main', title: 'DEMO-001: Fix math add' })
    }).then((r) => r.json())
    assert.equal(pr1.ok, true)
    assert.equal(pr1.created, true)
    assert.equal(pr1.pr.number, 1)

    const pr2 = await fetch(`${sb.scalvisUrl}/api/git/ensure-pr`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ branch: 'feat/demo-001', base: 'main', title: 'DEMO-001: Fix math add' })
    }).then((r) => r.json())
    assert.equal(pr2.ok, true)
    assert.equal(pr2.reused, true)
    assert.equal(sb.openPrs.length, 1)

    const finalTask = await fetch(`${sb.scalvisUrl}/api/tasks/DEMO-01`, { headers: sb.headers }).then((r) => r.json())
    assert.equal(finalTask.task.status, 'done')
    assert.equal(finalTask.task.discordReacted, true)
    assert.equal(finalTask.task.stagingVerified, true)

    const finalEscs = await fetch(`${sb.scalvisUrl}/api/escalations`, { headers: sb.headers }).then((r) => r.json())
    assert.equal((finalEscs.items || []).filter((e) => e.status === 'pending').length, 0)

    const daily = await fetch(`${sb.scalvisUrl}/api/pm/daily-summary`, { headers: sb.headers }).then((r) => r.json())
    assert.equal(daily.ok, true)
    assert.equal(daily.tokensUsed, 0)
    assert.equal(daily.metrics.doneTotal, 1)
    assert.equal(daily.metrics.doneToday, 1)
    assert.match(daily.markdown, /DEMO-01/)
  } finally {
    await sb.cleanup()
  }
})

// ── 3. QA Precheck Edge Cases (multi-file, custom qaUnitTestFile, preview/qa) ──
test('QA precheck: multi-file partial failure, custom qaUnitTestFile config, and preview/qa summary', async () => {
  const sb = await createIsolatedDemoSandbox({
    configOverrides: { localhostUrl: 'http://127.0.0.1:4567' }
  })
  try {
    const taskRes = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'DEMO-QA-MULTI',
        title: 'Multi test task',
        status: 'testing',
        testPath: '/en/community/147/passes',
        targetFiles: ['src/math.cjs', 'tests/unit/demo.test.cjs', 'tests/unit/mul.test.cjs']
      })
    }).then((r) => r.json())
    const taskId = taskRes.task.id

    // Both pass + preview/qa runs
    const passRes = await fetch(`${sb.scalvisUrl}/api/qa/precheck`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ taskId })
    }).then((r) => r.json())
    assert.equal(passRes.precheck.failed, false)
    assert.match(passRes.precheck.text, /unit tests \(2 file\): PASS/)
    assert.match(passRes.precheck.text, /preview\/qa \(http:\/\/127\.0\.0\.1:4567\/en\/community\/147\/passes\)/)
    assert.equal(sb.checkedUrls.includes('http://127.0.0.1:4567/en/community/147/passes'), true)

    // Break ONLY mul() while add() still passes -> precheck must FAIL
    fs.writeFileSync(path.join(sb.repoDir, 'src', 'math.cjs'), 'module.exports = { add: (a, b) => a + b, mul: (a, b) => a + b }\n')
    const failRes = await fetch(`${sb.scalvisUrl}/api/qa/precheck`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ taskId })
    }).then((r) => r.json())
    assert.equal(failRes.precheck.failed, true)
    assert.match(failRes.precheck.failureSummary, /unit tests: FAIL/)

    // Custom config.qaUnitTestFile overrides targetFiles even when task has no test files
    const taskNoTests = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ code: 'DEMO-QA-CUSTOM', title: 'No targetFiles', status: 'testing', targetFiles: [] })
    }).then((r) => r.json())
    await fetch(`${sb.scalvisUrl}/api/config`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ qaUnitTestFile: 'tests/unit/mul.test.cjs' })
    })
    const customFail = await fetch(`${sb.scalvisUrl}/api/qa/precheck`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ taskId: taskNoTests.task.id })
    }).then((r) => r.json())
    assert.equal(customFail.precheck.failed, true)
  } finally {
    await sb.cleanup()
  }
})

// ── 4. Git Branch Prep Safety & Edge Cases ──────────────────────────────────
test('Git prepare-branch: rejects protected branches, blocks dirty tree unless allowDirty, reuses existing branch', async () => {
  const sb = await createIsolatedDemoSandbox()
  try {
    // Protected / invalid branch names must return 400
    for (const bad of ['main', 'master', 'develop', '', '   ']) {
      const r = await fetch(`${sb.scalvisUrl}/api/git/prepare-branch`, {
        method: 'POST',
        headers: sb.headers,
        body: JSON.stringify({ branch: bad })
      })
      assert.equal(r.status, 400, `Branch "${bad}" must be rejected with 400`)
    }

    // Dirty working tree must return 409 with dirtyFiles list
    fs.writeFileSync(path.join(sb.repoDir, 'src', 'uncommitted.tmp'), 'dirty content\n')
    const dirtyRes = await fetch(`${sb.scalvisUrl}/api/git/prepare-branch`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ branch: 'feat/demo-dirty' })
    })
    assert.equal(dirtyRes.status, 409)
    const dirtyJson = await dirtyRes.json()
    assert.equal(dirtyJson.dirty, true)
    assert.ok(dirtyJson.dirtyFiles.some((f) => f.includes('uncommitted.tmp')))

    // allowDirty=true bypasses dirty check and creates new branch from origin/main
    const allowRes = await fetch(`${sb.scalvisUrl}/api/git/prepare-branch`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ branch: 'feat/demo-dirty', allowDirty: true })
    }).then((r) => r.json())
    assert.equal(allowRes.ok, true)
    assert.equal(allowRes.created, true)
    assert.equal(allowRes.branch, 'feat/demo-dirty')

    // Clean up untracked file, switch back, and call again -> created=false (reuses existing local branch)
    fs.unlinkSync(path.join(sb.repoDir, 'src', 'uncommitted.tmp'))
    const reuseRes = await fetch(`${sb.scalvisUrl}/api/git/prepare-branch`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ branch: 'feat/demo-dirty' })
    }).then((r) => r.json())
    assert.equal(reuseRes.ok, true)
    assert.equal(reuseRes.created, false)
    assert.equal(reuseRes.branch, 'feat/demo-dirty')
  } finally {
    await sb.cleanup()
  }
})

// ── 5. 1 Feature = 1 PR Edge Cases (protected branches, multi-feature isolation, auto branch detect) ──
test('Git ensure-pr: refuses protected branches, auto-detects HEAD, isolates separate feature PRs', async () => {
  const sb = await createIsolatedDemoSandbox()
  try {
    // Reject main & develop
    for (const bad of ['main', 'develop', 'master']) {
      const r = await fetch(`${sb.scalvisUrl}/api/git/ensure-pr`, {
        method: 'POST',
        headers: sb.headers,
        body: JSON.stringify({ branch: bad })
      })
      assert.equal(r.status, 400, `ensure-pr must reject ${bad}`)
    }

    // Auto-detect current branch (feat/demo-001) when branch omitted
    const prA = await fetch(`${sb.scalvisUrl}/api/git/ensure-pr`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ title: 'PR for demo-001' })
    }).then((r) => r.json())
    assert.equal(prA.ok, true)
    assert.equal(prA.branch, 'feat/demo-001')
    assert.equal(prA.created, true)

    // Create a second feature branch feat/demo-002 -> gets its own PR #2
    await fetch(`${sb.scalvisUrl}/api/git/prepare-branch`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ branch: 'feat/demo-002' })
    })
    git(sb.repoDir, ['commit', '--allow-empty', '-m', 'feat(demo-002): second feature'])

    const prB = await fetch(`${sb.scalvisUrl}/api/git/ensure-pr`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ title: 'PR for demo-002' })
    }).then((r) => r.json())
    assert.equal(prB.ok, true)
    assert.equal(prB.branch, 'feat/demo-002')
    assert.equal(prB.created, true)
    assert.equal(prB.pr.number, 2)
    assert.equal(sb.openPrs.length, 2)
  } finally {
    await sb.cleanup()
  }
})

// ── 6. Auto-Ship Safety: Batch Partial Failure (500 page + No-Discord + Normal) ──
test('Auto-Ship: skips 500 error page without reacting, marks no-Discord task done, and handles batch partial success', async () => {
  const sb = await createIsolatedDemoSandbox({
    onCheckLocalhost: async (url) => {
      if (url.includes('/broken-page')) {
        return { ok: true, url, title: '500 - Internal Server Error', textLength: 40 }
      }
      return { ok: true, url, title: 'Demo Staging OK', textLength: 150 }
    }
  })
  try {
    git(sb.repoDir, ['checkout', '-B', 'feat/ship-fixture', 'origin/main'])
    fs.writeFileSync(path.join(sb.repoDir, 'src', 'shipped-batch.txt'), 'ok\n')
    git(sb.repoDir, ['add', 'src/shipped-batch.txt'])
    git(sb.repoDir, ['commit', '-m', 'chore: shipped batch fixture'])
    const shippedSha = git(sb.repoDir, ['rev-parse', 'HEAD'])
    git(sb.repoDir, ['checkout', 'develop'])
    git(sb.repoDir, ['cherry-pick', shippedSha])
    git(sb.repoDir, ['push', 'origin', 'develop'])
    git(sb.repoDir, ['checkout', 'feat/demo-001'])

    const tGood = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'BATCH-OK',
        title: 'Normal passing task',
        branchName: 'feat/ship-fixture',
        commitSha: shippedSha,
        status: 'testing',
        qaVerdict: 'pass',
        testPath: '/ok-page',
        discordUrl: 'https://discord.com/channels/@me/1/1001'
      })
    }).then((r) => r.json())

    const tBroken = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'BATCH-500',
        title: 'Broken staging page task',
        branchName: 'feat/ship-fixture',
        commitSha: shippedSha,
        status: 'testing',
        qaVerdict: 'pass',
        testPath: '/broken-page',
        discordUrl: 'https://discord.com/channels/@me/1/1002'
      })
    }).then((r) => r.json())

    const tNoDiscord = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'BATCH-NODISC',
        title: 'Internal task without Discord URL',
        branchName: 'feat/ship-fixture',
        commitSha: shippedSha,
        status: 'testing',
        qaVerdict: 'pass',
        testPath: '/internal-page'
      })
    }).then((r) => r.json())

    const shipRaw = await fetch(`${sb.scalvisUrl}/api/deploy/watch-and-notify`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        stagingBaseUrl: sb.mockBaseUrl,
        triggerImmediately: true,
        pollIntervalMs: 50,
        maxWaitMs: 5000,
        forceQuietHours: true
      })
    }).then((r) => r.text())

    const done = parseSseEvents(shipRaw).find((e) => e.event === 'done')?.data
    assert.equal(done?.ok, true)
    assert.equal(done?.total, 3)
    assert.equal(done?.reactedCount, 2, 'Only BATCH-OK and BATCH-NODISC should succeed; BATCH-500 must be skipped')
    assert.equal(sb.reactedUrls.length, 1, 'Discord react must ONLY be called for BATCH-OK')
    assert.equal(sb.reactedUrls[0].url, 'https://discord.com/channels/@me/1/1001')

    const sOk = await fetch(`${sb.scalvisUrl}/api/tasks/${tGood.task.id}`, { headers: sb.headers }).then((r) => r.json())
    const sBroken = await fetch(`${sb.scalvisUrl}/api/tasks/${tBroken.task.id}`, { headers: sb.headers }).then((r) => r.json())
    const sNoDisc = await fetch(`${sb.scalvisUrl}/api/tasks/${tNoDiscord.task.id}`, { headers: sb.headers }).then((r) => r.json())

    assert.equal(sOk.task.status, 'done')
    assert.equal(sOk.task.discordReacted, true)
    assert.equal(sBroken.task.status, 'testing', 'Task with 500 staging error MUST NOT be marked done')
    assert.equal(Boolean(sBroken.task.discordReacted), false)
    assert.equal(sNoDisc.task.status, 'done')
    assert.equal(sNoDisc.task.stagingVerified, true)
  } finally {
    await sb.cleanup()
  }
})

// ── 7. Auto-Ship Safety: No Eligible Tasks, Discord Reaction Failure & Quiet Hours ──
test('Auto-Ship: 0-webhook no-op when no eligible tasks, preserves status on Discord failure & defers during quiet hours', async () => {
  let failReact = true
  const sb = await createIsolatedDemoSandbox({
    onReactDiscord: async ({ url, emoji, reactedUrls }) => {
      if (failReact) return { ok: false, error: 'Discord session expired' }
      reactedUrls.push({ url, emoji })
      return { ok: true, reacted: true, verified: true }
    }
  })
  try {
    // 7a. No eligible tasks -> 0 webhook hits
    const noopRaw = await fetch(`${sb.scalvisUrl}/api/deploy/watch-and-notify`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ stagingBaseUrl: sb.mockBaseUrl, forceQuietHours: true })
    }).then((r) => r.text())
    const noopDone = parseSseEvents(noopRaw).find((e) => e.event === 'done')?.data
    assert.equal(noopDone?.ok, true)
    assert.equal(noopDone?.total, 0)
    assert.equal(sb.getWebhookHits(), 0, 'Must not trigger deploy webhook when there are 0 eligible tasks')

    // 7b. Discord reaction failure -> task must NOT be marked done
    git(sb.repoDir, ['checkout', '-B', 'feat/react-fail-fixture', 'origin/main'])
    fs.writeFileSync(path.join(sb.repoDir, 'src', 'react-fail.txt'), 'ok\n')
    git(sb.repoDir, ['add', 'src/react-fail.txt'])
    git(sb.repoDir, ['commit', '-m', 'chore: react fail fixture'])
    const rfSha = git(sb.repoDir, ['rev-parse', 'HEAD'])
    git(sb.repoDir, ['checkout', 'develop'])
    git(sb.repoDir, ['cherry-pick', rfSha])
    git(sb.repoDir, ['push', 'origin', 'develop'])
    git(sb.repoDir, ['checkout', 'feat/demo-001'])

    const tFail = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'REACT-FAIL',
        title: 'Task where Discord react fails',
        branchName: 'feat/react-fail-fixture',
        commitSha: rfSha,
        status: 'testing',
        qaVerdict: 'pass',
        discordUrl: 'https://discord.com/channels/@me/1/2001'
      })
    }).then((r) => r.json())

    const failRaw = await fetch(`${sb.scalvisUrl}/api/deploy/watch-and-notify`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        taskIds: [tFail.task.id],
        stagingBaseUrl: sb.mockBaseUrl,
        pollIntervalMs: 50,
        maxWaitMs: 5000,
        forceQuietHours: true
      })
    }).then((r) => r.text())
    const failDone = parseSseEvents(failRaw).find((e) => e.event === 'done')?.data
    assert.equal(failDone?.ok, true)
    assert.equal(failDone?.reactedCount, 0)
    assert.match(failDone?.details?.[0]?.reason || '', /Discord session expired/)

    const afterFail = await fetch(`${sb.scalvisUrl}/api/tasks/REACT-FAIL`, { headers: sb.headers }).then((r) => r.json())
    assert.equal(afterFail.task.status, 'testing')
    assert.equal(Boolean(afterFail.task.discordReacted), false)

    // 7c. Quiet hours guard: configure window 1 minute behind current time so NOW is strictly outside window
    failReact = false
    const now = new Date()
    const startH = String((now.getHours() + 2) % 24).padStart(2, '0')
    const endH = String((now.getHours() + 3) % 24).padStart(2, '0')
    await fetch(`${sb.scalvisUrl}/api/config`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ opsReactStart: `${startH}:00`, opsReactEnd: `${endH}:00` })
    })

    const quietRaw = await fetch(`${sb.scalvisUrl}/api/deploy/watch-and-notify`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        taskIds: [tFail.task.id],
        stagingBaseUrl: sb.mockBaseUrl,
        pollIntervalMs: 50,
        maxWaitMs: 5000,
        forceQuietHours: false
      })
    }).then((r) => r.text())
    const quietDone = parseSseEvents(quietRaw).find((e) => e.event === 'done')?.data
    assert.equal(quietDone?.ok, true)
    assert.equal(quietDone?.reactedCount, 0)
    assert.equal(quietDone?.details?.[0]?.quietHours, true, 'Must defer 😇 reaction outside opsReactWindow')
    assert.equal(sb.reactedUrls.length, 0)
  } finally {
    await sb.cleanup()
  }
})

// ── 8. Auto-Ship Timeout: buildId never changes -> clean timeout error, 0 reactions ──
test('Auto-Ship: returns clean timeout error when staging buildId never changes', async () => {
  const sb = await createIsolatedDemoSandbox({ flipBuildOnWebhook: false })
  try {
    const t = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'TIMEOUT-01',
        title: 'Stuck build task',
        status: 'testing',
        qaVerdict: 'pass',
        discordUrl: 'https://discord.com/channels/@me/1/3001'
      })
    }).then((r) => r.json())

    const raw = await fetch(`${sb.scalvisUrl}/api/deploy/watch-and-notify`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        taskIds: [t.task.id],
        stagingBaseUrl: sb.mockBaseUrl,
        pollIntervalMs: 100,
        maxWaitMs: 5000, // floor is 5000ms
        forceQuietHours: true
      })
    }).then((r) => r.text())

    const done = parseSseEvents(raw).find((e) => e.event === 'done')?.data
    assert.equal(done?.ok, false)
    assert.match(done?.error || '', /Hết thời gian chờ/)
    assert.equal(sb.reactedUrls.length, 0, 'Must never react 😇 on build timeout')
  } finally {
    await sb.cleanup()
  }
})

// ── 9. MD Spec Cache Edge Cases (hit, forceRefresh, multi-URL, never caches errors) ──
test('MD Spec cache: hits on repeat, bypasses on forceRefresh, isolates URLs, never caches failed reads', async () => {
  let shouldFail = false
  const sb = await createIsolatedDemoSandbox({
    onReadMd: async ({ url, callNum }) => {
      if (shouldFail) return { ok: false, error: 'MD login required' }
      return { ok: true, title: `Spec ${callNum}`, url, text: `Body ${callNum}`, figmaUrls: [] }
    }
  })
  try {
    const urlA = 'https://md.is.community/#/workspace/file/spec-A'
    const urlB = 'https://md.is.community/#/workspace/file/spec-B'

    // 1st read A -> miss
    const r1 = await fetch(`${sb.scalvisUrl}/api/headless/md`, { method: 'POST', headers: sb.headers, body: JSON.stringify({ url: urlA }) }).then((r) => r.json())
    assert.equal(r1.ok, true)
    assert.equal(r1.cached, false)

    // 2nd read A -> hit
    const r2 = await fetch(`${sb.scalvisUrl}/api/headless/md`, { method: 'POST', headers: sb.headers, body: JSON.stringify({ url: urlA }) }).then((r) => r.json())
    assert.equal(r2.ok, true)
    assert.equal(r2.cached, true)
    assert.equal(sb.getMdReadCalls(), 1)

    // forceRefresh A -> miss & refreshes cache
    const r3 = await fetch(`${sb.scalvisUrl}/api/headless/md`, { method: 'POST', headers: sb.headers, body: JSON.stringify({ url: urlA, forceRefresh: true }) }).then((r) => r.json())
    assert.equal(r3.ok, true)
    assert.equal(r3.cached, false)
    assert.equal(sb.getMdReadCalls(), 2)

    // Failed read on B must NOT be cached
    shouldFail = true
    const rFail = await fetch(`${sb.scalvisUrl}/api/headless/md`, { method: 'POST', headers: sb.headers, body: JSON.stringify({ url: urlB }) }).then((r) => r.json())
    assert.equal(rFail.ok, false)
    assert.equal(rFail.cached, false)

    // Retry B after transient failure succeeds -> calls headless again
    shouldFail = false
    const rRecover = await fetch(`${sb.scalvisUrl}/api/headless/md`, { method: 'POST', headers: sb.headers, body: JSON.stringify({ url: urlB }) }).then((r) => r.json())
    assert.equal(rRecover.ok, true)
    assert.equal(rRecover.cached, false)
    assert.equal(sb.getMdReadCalls(), 4)
  } finally {
    await sb.cleanup()
  }
})

// ── 10. PM Daily Summary Metrics Accuracy (mixed statuses + escalations) ────
test('PM Daily Summary: accurately aggregates done/active/testing/blocked tasks and pending escalations with 0 tokens', async () => {
  const sb = await createIsolatedDemoSandbox()
  try {
    const tasksToCreate = [
      { code: 'SUM-DONE-1', title: 'Finished today', status: 'done' },
      { code: 'SUM-TODO-1', title: 'Todo item', status: 'todo' },
      { code: 'SUM-PROG-1', title: 'In progress item', status: 'in_progress' },
      { code: 'SUM-TEST-1', title: 'Testing item', status: 'testing' },
      { code: 'SUM-BLK-1', title: 'Blocked item', status: 'blocked' }
    ]
    for (const t of tasksToCreate) {
      await fetch(`${sb.scalvisUrl}/api/tasks`, { method: 'POST', headers: sb.headers, body: JSON.stringify(t) })
    }
    await fetch(`${sb.scalvisUrl}/api/escalations`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ taskId: 't_blk', taskCode: 'SUM-BLK-1', title: 'Waiting for BE API' })
    })

    const summary = await fetch(`${sb.scalvisUrl}/api/pm/daily-summary`, { headers: sb.headers }).then((r) => r.json())
    assert.equal(summary.ok, true)
    assert.equal(summary.tokensUsed, 0)
    assert.deepEqual(summary.metrics, {
      totalTasks: 5,
      doneTotal: 1,
      doneToday: 1,
      activeCount: 2,
      testingCount: 1,
      blockedCount: 1,
      pendingEscalations: 1
    })
    assert.match(summary.markdown, /SUM-DONE-1/)
    assert.match(summary.markdown, /SUM-BLK-1/)
  } finally {
    await sb.cleanup()
  }
})

// ── 11. Offline Discord Catch-up across App Restart (0 tokens for unrelated msgs) ──
test('Offline Discord Catch-up: persists cursor across app restart, catches missed mentions, drops unrelated with 0 tokens', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-catchup-restart-'))
  const userDataDir = path.join(root, 'appdata')
  fs.mkdirSync(userDataDir, { recursive: true })
  const teamUrl = 'https://discord.com/channels/999000111/999000222'

  const startApp = async () => {
    const started = await startServer({ port: 0, userDataDir })
    const html = await (await fetch(`${started.url}/`)).text()
    const token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1] || ''
    const headers = { 'Content-Type': 'application/json', 'X-Scalvis-Token': token }
    await fetch(`${started.url}/api/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ myIdentity: 'Kien, Kiên, dagkien' })
    })
    return {
      url: started.url,
      headers,
      close: () => new Promise((resolve) => started.server.close(resolve))
    }
  }

  try {
    // Session 1: First run establishes baseline cursor without flooding old history
    const app1 = await startApp()
    const baseRes = await fetch(`${app1.url}/api/discord/catchup`, {
      method: 'POST',
      headers: app1.headers,
      body: JSON.stringify({
        contactKey: 'scalably-dev3',
        channelUrl: teamUrl,
        messages: [
          { id: '1580000000000000001', author: 'superdang', text: '@Kiên tin cũ trước khi mở app lần đầu' }
        ]
      })
    }).then((r) => r.json())
    assert.equal(baseRes.ok, true)
    assert.equal(baseRes.baselineOnly, true)
    assert.equal(baseRes.missedCount, 0)
    assert.equal(baseRes.cursor, '1580000000000000001')
    await app1.close()

    // --- APP IS CLOSED: 4 new messages arrive on Discord ---

    // Session 2: App reopens on SAME userDataDir -> catches ONLY missed messages aimed at user
    const app2 = await startApp()
    const batch = [
      { id: '1580000000000000001', author: 'superdang', text: '@Kiên tin cũ đã thấy' },
      { id: '1580000000000000002', author: 'superdang', text: '@Hoàng check giúp anh task khác' },
      { id: '1580000000000000003', author: 'Kiên', text: 'em tự nhắn lúc on điện thoại' },
      { id: '1580000000000000004', author: 'superdang', text: '@Kiên check giúp anh DEMO-99 nhé' },
      { id: '1580000000000000005', author: 'TamNguyen', text: '@everyone BE vừa deploy xong' }
    ]
    const catchRes = await fetch(`${app2.url}/api/discord/catchup`, {
      method: 'POST',
      headers: app2.headers,
      body: JSON.stringify({ contactKey: 'scalably-dev3', channelUrl: teamUrl, messages: batch })
    }).then((r) => r.json())

    assert.equal(catchRes.ok, true)
    assert.equal(catchRes.baselineOnly, false)
    assert.equal(catchRes.missedCount, 4)
    assert.equal(catchRes.droppedCount, 2, 'Unrelated @Hoàng and own message must be dropped with 0 tokens')
    assert.deepEqual(
      catchRes.triggeredMessages.map((m) => m.id),
      ['1580000000000000004', '1580000000000000005']
    )
    assert.equal(catchRes.cursor, '1580000000000000005')
    assert.equal(catchRes.tokensUsed, 0)

    // Repeat with same messages -> 0 duplicates!
    const repeatRes = await fetch(`${app2.url}/api/discord/catchup`, {
      method: 'POST',
      headers: app2.headers,
      body: JSON.stringify({ contactKey: 'scalably-dev3', channelUrl: teamUrl, messages: batch })
    }).then((r) => r.json())
    assert.equal(repeatRes.missedCount, 0)
    assert.equal(repeatRes.triggeredMessages.length, 0)
    await app2.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ── 12. Pending Recovery: forgot to verify staging or forgot 😇 (0 webhook calls, fast-track) ──
test('Pending Recovery: verifies forgotten staging tasks, fast-tracks staging_verified to 😇, skips 500, 0 webhook calls', async () => {
  const sb = await createIsolatedDemoSandbox({
    onCheckLocalhost: async (url) => {
      if (url.includes('/broken-rec')) return { ok: true, url, title: '500 - Internal Server Error', textLength: 30 }
      return { ok: true, url, title: 'Staging OK', textLength: 140 }
    }
  })
  try {
    git(sb.repoDir, ['checkout', '-B', 'feat/rec-fixture', 'origin/main'])
    fs.writeFileSync(path.join(sb.repoDir, 'src', 'rec.txt'), 'ok\n')
    git(sb.repoDir, ['add', 'src/rec.txt'])
    git(sb.repoDir, ['commit', '-m', 'chore: rec fixture'])
    const recSha = git(sb.repoDir, ['rev-parse', 'HEAD'])
    git(sb.repoDir, ['checkout', 'develop'])
    git(sb.repoDir, ['cherry-pick', recSha])
    git(sb.repoDir, ['push', 'origin', 'develop'])
    git(sb.repoDir, ['checkout', 'feat/demo-001'])

    const tOk = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'REC-OK',
        title: 'Forgot verify + react',
        branchName: 'feat/rec-fixture',
        commitSha: recSha,
        status: 'testing',
        qaVerdict: 'pass',
        testPath: '/ok-rec',
        discordUrl: 'https://discord.com/channels/@me/1/5001'
      })
    }).then((r) => r.json())

    await fetch(`${sb.scalvisUrl}/api/escalations`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ taskId: tOk.task.id, taskCode: 'REC-OK', title: 'Pending esc to auto-resolve' })
    })

    const tBroken = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'REC-500',
        title: 'Staging broken 500',
        branchName: 'feat/rec-fixture',
        commitSha: recSha,
        status: 'testing',
        qaVerdict: 'pass',
        testPath: '/broken-rec',
        discordUrl: 'https://discord.com/channels/@me/1/5002'
      })
    }).then((r) => r.json())

    const tFast = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'REC-FAST',
        title: 'Already staging_verified yesterday, only forgot 😇',
        branchName: 'feat/rec-fixture',
        commitSha: recSha,
        status: 'staging_verified',
        qaVerdict: 'pass',
        testPath: '/already-verified',
        discordUrl: 'https://discord.com/channels/@me/1/5003'
      })
    }).then((r) => r.json())

    const rec = await fetch(`${sb.scalvisUrl}/api/ops/recover-pending`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ forceQuietHours: true })
    }).then((r) => r.json())

    assert.equal(rec.ok, true)
    assert.equal(rec.checked, 3)
    assert.equal(rec.recoveredCount, 2)
    assert.equal(rec.failedCount, 1)
    assert.equal(rec.tokensUsed, 0)
    assert.equal(sb.getWebhookHits(), 0, 'Pending recovery must NEVER trigger a redundant staging build')
    assert.equal(
      sb.checkedUrls.some((u) => u.includes('/already-verified')),
      false,
      'staging_verified task must fast-track straight to 😇 without re-checking staging'
    )
    assert.equal(sb.reactedUrls.length, 2)

    const sOk = await fetch(`${sb.scalvisUrl}/api/tasks/${tOk.task.id}`, { headers: sb.headers }).then((r) => r.json())
    const sBroken = await fetch(`${sb.scalvisUrl}/api/tasks/${tBroken.task.id}`, { headers: sb.headers }).then((r) => r.json())
    const sFast = await fetch(`${sb.scalvisUrl}/api/tasks/${tFast.task.id}`, { headers: sb.headers }).then((r) => r.json())

    assert.equal(sOk.task.status, 'done')
    assert.equal(sOk.task.discordReacted, true)
    assert.equal(sBroken.task.status, 'testing')
    assert.equal(sBroken.task.discordReacted, false)
    assert.equal(sFast.task.status, 'done')
    assert.equal(sFast.task.discordReacted, true)

    const escs = await fetch(`${sb.scalvisUrl}/api/escalations`, { headers: sb.headers }).then((r) => r.json())
    assert.equal((escs.items || []).filter((e) => e.status === 'pending').length, 0)
  } finally {
    await sb.cleanup()
  }
})

// ── 13. Quiet Hours Two-Phase Recovery: Verify at night -> Fast-track 😇 in morning ──
test('Pending Recovery: verifies staging during quiet hours (saves staging_verified), then fast-tracks 😇 when window opens', async () => {
  const sb = await createIsolatedDemoSandbox()
  try {
    const now = new Date()
    const startH = String((now.getHours() + 2) % 24).padStart(2, '0')
    const endH = String((now.getHours() + 3) % 24).padStart(2, '0')
    await fetch(`${sb.scalvisUrl}/api/config`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ opsReactStart: `${startH}:00`, opsReactEnd: `${endH}:00` })
    })

    git(sb.repoDir, ['checkout', '-B', 'feat/quiet-fixture', 'origin/main'])
    fs.writeFileSync(path.join(sb.repoDir, 'src', 'quiet.txt'), 'ok\n')
    git(sb.repoDir, ['add', 'src/quiet.txt'])
    git(sb.repoDir, ['commit', '-m', 'chore: quiet fixture'])
    const qSha = git(sb.repoDir, ['rev-parse', 'HEAD'])
    git(sb.repoDir, ['checkout', 'develop'])
    git(sb.repoDir, ['cherry-pick', qSha])
    git(sb.repoDir, ['push', 'origin', 'develop'])
    git(sb.repoDir, ['checkout', 'feat/demo-001'])

    const t = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'QUIET-REC-1',
        title: 'Night verify then morning react',
        branchName: 'feat/quiet-fixture',
        commitSha: qSha,
        status: 'testing',
        qaVerdict: 'pass',
        testPath: '/night-page',
        discordUrl: 'https://discord.com/channels/@me/1/6001'
      })
    }).then((r) => r.json())

    // Phase 1: Outside work hours -> verifies staging OK, saves staging_verified, defers 😇
    const p1 = await fetch(`${sb.scalvisUrl}/api/ops/recover-pending`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ forceQuietHours: false })
    }).then((r) => r.json())

    assert.equal(p1.ok, true)
    assert.equal(p1.recoveredCount, 0)
    assert.equal(p1.deferredQuietHours, 1)
    assert.equal(sb.checkedUrls.length, 1)
    assert.equal(sb.reactedUrls.length, 0)

    const midState = await fetch(`${sb.scalvisUrl}/api/tasks/${t.task.id}`, { headers: sb.headers }).then((r) => r.json())
    assert.equal(midState.task.status, 'staging_verified')
    assert.equal(midState.task.stagingVerified, true)
    assert.equal(midState.task.discordReacted, false)

    // Phase 2: Work hours open -> fast-tracks straight to 😇 WITHOUT calling checkLocalhost again!
    const p2 = await fetch(`${sb.scalvisUrl}/api/ops/recover-pending`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ forceQuietHours: true })
    }).then((r) => r.json())

    assert.equal(p2.ok, true)
    assert.equal(p2.recoveredCount, 1)
    assert.equal(p2.details[0].fastTracked, true)
    assert.equal(sb.checkedUrls.length, 1, 'Must NOT re-check staging in morning pass')
    assert.equal(sb.reactedUrls.length, 1)

    const endState = await fetch(`${sb.scalvisUrl}/api/tasks/${t.task.id}`, { headers: sb.headers }).then((r) => r.json())
    assert.equal(endState.task.status, 'done')
    assert.equal(endState.task.discordReacted, true)
  } finally {
    await sb.cleanup()
  }
})

// ── 14. Opt-in Mobile QA summary (informational only, never hard-blocks non-mobile tasks) ──
test('QA precheck: includes mobile metrics when provided without hard-failing non-mobile tasks', async () => {
  const sb = await createIsolatedDemoSandbox({
    onCheckLocalhost: async (url) => ({
      ok: true,
      url,
      title: 'Passes Page',
      status: 200,
      overflowX: false,
      textLength: 200,
      mobile: { viewportWidth: 390, scrollWidth: 448, overflowX: true, containerPaddingX: 48, clippedCount: 2 }
    })
  })
  try {
    const t = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ code: 'MOB-01', title: 'Mobile toolbar check', status: 'testing', testPath: '/en/community/254/passes' })
    }).then((r) => r.json())

    const pre = await fetch(`${sb.scalvisUrl}/api/qa/precheck`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ taskId: t.task.id })
    }).then((r) => r.json())

    assert.equal(pre.precheck.failed, false, 'Mobile metrics should be informational, not a forced hard-fail on every task')
    assert.match(pre.precheck.text, /mobileOverflowX=true, mobileClipped=2/)
  } finally {
    await sb.cleanup()
  }
})

// ── 15. Auto-Circuit-Breaker: 2 consecutive QA fails -> auto-blocks + logs A/B Decision Inbox item ──
test('Auto-Circuit-Breaker: trips after 2 consecutive QA fails, blocks task & creates A/B escalation with Discord draft', async () => {
  const sb = await createIsolatedDemoSandbox()
  try {
    const created = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({ code: 'LOOP-33', title: 'Task stuck in QA loop', status: 'testing' })
    }).then((r) => r.json())
    const id = created.task.id

    // Fail #1 -> qaFailCount=1, still in_progress (not blocked yet)
    const f1 = await fetch(`${sb.scalvisUrl}/api/tasks/${id}`, {
      method: 'PATCH',
      headers: sb.headers,
      body: JSON.stringify({ status: 'in_progress', qaVerdict: 'fail', qaNotes: 'Thiếu nút Test Payment trên mobile' })
    }).then((r) => r.json())
    assert.equal(f1.task.qaFailCount, 1)
    assert.equal(f1.task.status, 'in_progress')

    // Fail #2 -> Circuit-Breaker trips! Auto-blocked + A/B escalation created
    const f2 = await fetch(`${sb.scalvisUrl}/api/tasks/${id}`, {
      method: 'PATCH',
      headers: sb.headers,
      body: JSON.stringify({ status: 'in_progress', qaVerdict: 'fail', qaNotes: 'Vẫn thiếu API BE cho Test Payment' })
    }).then((r) => r.json())
    assert.equal(f2.task.qaFailCount, 2)
    assert.equal(f2.task.status, 'blocked')
    assert.match(f2.task.blockedReason, /Auto-Circuit-Breaker/)

    // Verify Decision Inbox surfaces the circuit-broken task + A/B options + draftMessage
    const inbox = await fetch(`${sb.scalvisUrl}/api/decision-inbox`, { headers: sb.headers }).then((r) => r.json())
    assert.equal(inbox.ok, true)
    assert.equal(inbox.counts.circuitBroken, 1)
    assert.equal(inbox.counts.pendingDecisions, 1)
    assert.ok(inbox.pendingDecisions[0].options.length >= 2)
    assert.ok(inbox.pendingDecisions[0].draftMessage.length > 10)

    // Passing QA later resets qaFailCount back to 0
    const passRes = await fetch(`${sb.scalvisUrl}/api/tasks/${id}`, {
      method: 'PATCH',
      headers: sb.headers,
      body: JSON.stringify({ status: 'testing', qaVerdict: 'pass' })
    }).then((r) => r.json())
    assert.equal(passRes.task.qaFailCount, 0)
  } finally {
    await sb.cleanup()
  }
})

// ── 16. One-Shot Auto-Ship Pipeline: NEVER opens PR to main by default; only opens PR when createPr=true ──
test('One-Shot Auto-Ship Pipeline: ships to develop without opening PR to main unless createPr=true is explicitly requested', async () => {
  const sb = await createIsolatedDemoSandbox()
  try {
    // Make a real feature commit on feat/demo-001
    fs.writeFileSync(path.join(sb.repoDir, 'src', 'feature.cjs'), 'module.exports = { ok: true }\n')
    git(sb.repoDir, ['add', 'src/feature.cjs'])
    git(sb.repoDir, ['commit', '-m', 'feat(demo-001): add feature module'])

    const t = await fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code: 'SHIP-01',
        title: 'One-shot auto ship task',
        status: 'testing',
        qaVerdict: 'pass',
        testPath: '/en/ship-01',
        discordUrl: 'https://discord.com/channels/@me/1/7001'
      })
    }).then((r) => r.json())

    // Default call (no createPr) -> pushes feature + cherry-picks develop + deploys + verifies + reacts 😇, ZERO PRs created!
    const res = await fetch(`${sb.scalvisUrl}/api/ops/auto-ship-pipeline`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        branch: 'feat/demo-001',
        taskIds: [t.task.id],
        stagingBaseUrl: sb.mockBaseUrl,
        pollIntervalMs: 50,
        maxWaitMs: 4000,
        forceQuietHours: true
      })
    }).then((r) => r.json())

    assert.equal(res.ok, true, `Pipeline failed: ${JSON.stringify(res)}`)
    assert.equal(res.prSkipped, true, 'Must NOT auto-open PR to main unless user explicitly asks')
    assert.equal(res.prCreated, false)
    assert.equal(sb.openPrs.length, 0)
    assert.equal(res.cherryPickedCount, 1, 'Must cherry-pick new commit to origin/develop via isolated worktree')
    assert.equal(res.buildId, 'demo-build-v2')
    assert.equal(res.recovery.recoveredCount, 1)
    assert.equal(sb.getWebhookHits(), 1)
    assert.equal(sb.reactedUrls.length, 1)
    // Working tree must STILL be on feat/demo-001 (never disrupted!)
    assert.equal(git(sb.repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feat/demo-001')

    // Decision Inbox now shows SHIP-01 in recentProofCards
    const inbox = await fetch(`${sb.scalvisUrl}/api/decision-inbox`, { headers: sb.headers }).then((r) => r.json())
    assert.equal(inbox.counts.recentProofs, 1)
    assert.equal(inbox.recentProofCards[0].code, 'SHIP-01')
    assert.equal(inbox.recentProofCards[0].discordReacted, true)
  } finally {
    await sb.cleanup()
  }
})

test('One-Shot Auto-Ship Pipeline: createPr=true only opens PR after staging verified (never on deploy timeout / staging failure)', async () => {
  const prepareTask = async (sb, code) => {
    fs.writeFileSync(path.join(sb.repoDir, 'src', `${code}.cjs`), 'module.exports = { ok: true }\n')
    git(sb.repoDir, ['add', `src/${code}.cjs`])
    git(sb.repoDir, ['commit', '-m', `feat(${code}): ship me`])
    return fetch(`${sb.scalvisUrl}/api/tasks`, {
      method: 'POST',
      headers: sb.headers,
      body: JSON.stringify({
        code,
        title: `Staging gate ${code}`,
        featureCode: code,
        branchName: 'feat/demo-001',
        status: 'testing',
        qaVerdict: 'pass',
        testPath: `/${code.toLowerCase()}`
      })
    }).then((r) => r.json())
  }

  // 1) Staging deploy never flips buildId -> timeout, MUST NOT create PR
  const sbTimeout = await createIsolatedDemoSandbox({ flipBuildOnWebhook: false })
  try {
    const t = await prepareTask(sbTimeout, 'GATE-TIMEOUT')
    const res = await fetch(`${sbTimeout.scalvisUrl}/api/ops/auto-ship-pipeline`, {
      method: 'POST',
      headers: sbTimeout.headers,
      body: JSON.stringify({
        branch: 'feat/demo-001',
        taskIds: [t.task.id],
        createPr: true,
        stagingBaseUrl: sbTimeout.mockBaseUrl,
        pollIntervalMs: 50,
        maxWaitMs: 3000,
        forceQuietHours: true
      })
    })
    assert.equal(res.status, 504)
    const json = await res.json()
    assert.equal(json.stage, 'deploy-wait')
    assert.equal(json.prCreated, false)
    assert.equal(sbTimeout.openPrs.length, 0, 'Must not open PR before staging deploys')
  } finally {
    await sbTimeout.cleanup()
  }

  // 2) New build deploys but staging verification fails -> MUST NOT create PR
  const sbVerifyFail = await createIsolatedDemoSandbox({
    onCheckLocalhost: async (url) => ({ ok: false, url, error: 'Staging 500' })
  })
  try {
    const t = await prepareTask(sbVerifyFail, 'GATE-VERIFY')
    const res = await fetch(`${sbVerifyFail.scalvisUrl}/api/ops/auto-ship-pipeline`, {
      method: 'POST',
      headers: sbVerifyFail.headers,
      body: JSON.stringify({
        branch: 'feat/demo-001',
        taskIds: [t.task.id],
        createPr: true,
        stagingBaseUrl: sbVerifyFail.mockBaseUrl,
        pollIntervalMs: 50,
        maxWaitMs: 4000,
        forceQuietHours: true
      })
    })
    assert.equal(res.status, 409)
    const json = await res.json()
    assert.equal(json.stage, 'staging-verify')
    assert.equal(json.prCreated, false)
    assert.equal(sbVerifyFail.openPrs.length, 0, 'Must not open PR when staging verification fails')
  } finally {
    await sbVerifyFail.cleanup()
  }

  // 3) Staging deployed & verified -> PR is created now (not earlier)
  const sbOk = await createIsolatedDemoSandbox()
  try {
    const t = await prepareTask(sbOk, 'GATE-OK')
    const res = await fetch(`${sbOk.scalvisUrl}/api/ops/auto-ship-pipeline`, {
      method: 'POST',
      headers: sbOk.headers,
      body: JSON.stringify({
        branch: 'feat/demo-001',
        taskIds: [t.task.id],
        createPr: true,
        stagingBaseUrl: sbOk.mockBaseUrl,
        pollIntervalMs: 50,
        maxWaitMs: 4000,
        forceQuietHours: true
      })
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.prCreated, true)
    assert.equal(sbOk.openPrs.length, 1, 'PR must be created once staging is verified')
    const task = await fetch(`${sbOk.scalvisUrl}/api/tasks/${t.task.id}`, { headers: sbOk.headers }).then((r) => r.json())
    assert.equal(task.task.stagingVerified, true)
  } finally {
    await sbOk.cleanup()
  }
})


