import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { isTrivialDiscordChatter, classifyReactionEmoji } from '../discord-bot.mjs'
import { startServer, shouldTriggerBaForWatchMessage, buildBaPrompt } from '../server.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function extractFn(src, signature) {
  const start = src.indexOf(signature)
  assert.ok(start >= 0, `Could not find ${signature}`)
  let depth = 0
  let started = false
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') { depth++; started = true }
    else if (src[i] === '}') {
      depth--
      if (started && depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`Unbalanced braces for ${signature}`)
}

// 1. Test the REAL readReactions() DOM parser from electron-headless.cjs against realistic Discord Web DOM shapes
test('SMOKE 1: DISCORD_REACTIONS_FN parses Unicode, custom emoji, aria-label counts, reactionMe, ignores Add Reaction, and is shared by readDiscord + WATCH_SCRIPT', () => {
  const headlessSrc = fs.readFileSync(path.resolve('electron-headless.cjs'), 'utf8')
  const m = headlessSrc.match(/const DISCORD_REACTIONS_FN = `([\s\S]*?)`/)
  assert.ok(m, 'DISCORD_REACTIONS_FN must exist in electron-headless.cjs')
  // Ensure BOTH readDiscord and WATCH_SCRIPT use the shared helper
  assert.equal((headlessSrc.match(/const readReactions = \$\{DISCORD_REACTIONS_FN\};/g) || []).length, 2, 'Both readDiscord and WATCH_SCRIPT must reuse DISCORD_REACTIONS_FN')
  // Evaluate the template literal body the exact same way Electron injects it into Chromium!
  const fnSource = vm.runInNewContext('`' + m[1] + '`')

  // Minimal DOM mock mimicking Discord Web reaction chips + Add Reaction button
  const makeEl = ({ className = '', ariaLabel = '', ariaPressed = null, alt = '', countText = '', isAddBtn = false, isBtn = true } = {}) => {
    const img = alt ? { getAttribute: (k) => (k === 'alt' ? alt : null) } : null
    const countEl = countText ? { textContent: countText } : null
    const el = {
      className,
      getAttribute: (k) => {
        if (k === 'aria-label') return ariaLabel
        if (k === 'aria-pressed') return ariaPressed
        return null
      },
      closest: (sel) => (isAddBtn && /reactionBtn|Add Reaction/i.test(sel) ? el : null),
      matches: () => isBtn,
      querySelector: (sel) => {
        if (sel === 'button, [role="button"]') return el
        if (sel === 'img[alt]') return img
        if (sel === '[class*="reactionCount"]') return countEl
        return null
      }
    }
    return el
  }

  const fakeLi = {
    querySelectorAll: () => [
      // Standard Unicode ✅ reaction from Chị Vân
      makeEl({ className: 'reaction_abc', ariaLabel: '✅, 1 reaction, press to react', alt: '✅', countText: '1', ariaPressed: 'false' }),
      // Rework 🔄 reaction with count 2 and user also pressed it
      makeEl({ className: 'reaction_abc reactionMe_xyz', ariaLabel: '🔄, 2 reactions, press to unreact', alt: '🔄', countText: '2', ariaPressed: 'true' }),
      // Custom emoji with :innocent: alt and no reactionCount element (count parsed from aria-label \d+\s+reaction!)
      makeEl({ className: 'reaction_abc', ariaLabel: 'innocent, 3 reactions', alt: ':innocent:', countText: '' }),
      // Fallback emoji parsed purely from aria-label (no img, contains "s" to catch \s vs s escaping bug!)
      makeEl({ className: 'reaction_abc', ariaLabel: 'yes_check, 1 reaction', alt: '', countText: '1' }),
      // Duplicate ✅ node (must be deduplicated)
      makeEl({ className: 'reaction_abc', ariaLabel: '✅, 1 reaction', alt: '✅', countText: '1' }),
      // Add Reaction toolbar button (MUST be ignored!)
      makeEl({ className: 'reactionBtn_xyz', ariaLabel: 'Add Reaction', alt: 'smile', isAddBtn: true })
    ]
  }

  const ctx = { fakeLi }
  vm.runInNewContext(`const readReactions = ${fnSource}; result = readReactions(fakeLi);`, ctx)
  const parsed = JSON.parse(JSON.stringify(ctx.result))
  assert.deepEqual(parsed, [
    { emoji: '✅', count: 1, me: false },
    { emoji: '🔄', count: 2, me: true },
    { emoji: 'innocent', count: 3, me: false },
    { emoji: 'yes_check', count: 1, me: false }
  ])
  assert.deepEqual(parsed.map((r) => classifyReactionEmoji(r.emoji)), ['check', 'rework', 'dev_done', 'other'])
})

// 2. Test buildBaPrompt() token reduction on a realistic 63-task board (60 done + 3 open)
test('SMOKE 2: buildBaPrompt() omits old done tasks and keeps all open + 8 newest done (saves ~60%+ input tokens)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-ba-trim-'))
  const userDataDir = path.join(root, 'userdata')
  const started = await startServer({ port: 0, userDataDir })
  try {
    const html = await (await fetch(`${started.url}/`)).text()
    const token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
    const headers = { 'Content-Type': 'application/json', 'X-Scalvis-Token': token }

    const tasks = []
    for (let i = 1; i <= 60; i++) {
      tasks.push({
        id: `t_done_${i}`,
        code: `TASK-${String(i).padStart(2, '0')}`,
        title: `Old completed task number ${i} with realistic description text`,
        status: 'done',
        category: 'Bug UI',
        updatedAt: `2026-12-${String(Math.min(28, Math.ceil(i / 3))).padStart(2, '0')}T10:${String(i % 60).padStart(2, '0')}:00.000Z`
      })
    }
    for (let i = 61; i <= 63; i++) {
      tasks.push({
        id: `t_open_${i}`,
        code: `TASK-${i}`,
        title: `Active open task ${i}`,
        status: 'todo',
        category: 'Bug Logic',
        updatedAt: '2026-12-30T03:00:00.000Z'
      })
    }
    await fetch(`${started.url}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ tasks }) })

    const prompt = buildBaPrompt({ myIdentity: 'Kien, Kiên, dagkien', contacts: [] }, 'New DM from Chị Vân', '')
    assert.match(prompt, /TASK-61/)
    assert.match(prompt, /TASK-62/)
    assert.match(prompt, /TASK-63/)
    assert.match(prompt, /TASK-60/, 'Newest done task must remain visible')
    assert.doesNotMatch(prompt, /TASK-01 /, 'Oldest done task must be omitted')
    assert.match(prompt, /\+52 older done tasks omitted/)
    assert.match(prompt, /3 open, 8\/60 recent done/)
  } finally {
    await new Promise((r) => started.server.close(r))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// 3. Full Simulated Lifecycle E2E (zero real data touched)
test('SMOKE 3: Full simulated workflow (BA filter -> HOTFIX -> branch guard -> QA -> Auto-Ship -> Watcher DM 🔄/✅ PR gate -> restart catch-up)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-full-smoke-'))
  const remoteDir = path.join(root, 'remote.git')
  const repoDir = path.join(root, 'demo-repo')
  const userDataDir = path.join(root, 'userdata')
  fs.mkdirSync(remoteDir, { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(userDataDir, { recursive: true })

  // Setup isolated git repo with main, develop
  git(remoteDir, ['init', '--bare'])
  git(repoDir, ['init', '-b', 'main'])
  git(repoDir, ['config', 'user.email', 'smoke@local.test'])
  git(repoDir, ['config', 'user.name', 'Smoke Test'])
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
  fs.mkdirSync(path.join(repoDir, 'tests', 'unit'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'src', 'app.cjs'), 'module.exports = { ok: () => true }\n')
  fs.writeFileSync(path.join(repoDir, 'tests', 'unit', 'app.test.cjs'), "const { test } = require('node:test'); const assert = require('node:assert/strict'); const { ok } = require('../../src/app.cjs'); test('ok', () => assert.equal(ok(), true));\n")
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'chore: init smoke repo'])
  git(repoDir, ['remote', 'add', 'origin', remoteDir])
  git(repoDir, ['push', '-u', 'origin', 'main'])
  git(repoDir, ['checkout', '-b', 'develop'])
  git(repoDir, ['push', '-u', 'origin', 'develop'])
  git(repoDir, ['checkout', 'main'])

  // Mock staging & deploy webhook
  let buildId = 'smoke-v1'
  let webhookHits = 0
  const mockHttp = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/proxy') {
      webhookHits++
      setTimeout(() => { buildId = `smoke-v${webhookHits + 1}` }, 100)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: 'ok' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(`<script id="__NEXT_DATA__">{"buildId":"${buildId}"}</script><h1>OK</h1>`)
  })
  await new Promise((r) => mockHttp.listen(0, '127.0.0.1', r))
  const mockBase = `http://127.0.0.1:${mockHttp.address().port}`

  let emitWatch = null
  const reacted = []
  const prs = []
  const watchMsgs = new Map()
  const headless = {
    watchDiscord: (spec, cb) => { emitWatch = cb; return { key: spec.key, state: 'live', url: spec.url } },
    unwatchDiscord: () => {},
    stopAllDiscordWatches: () => {},
    listDiscordWatches: () => [{ key: 'chi-van', state: 'live', url: 'https://discord.com/channels/@me/777111' }],
    getDiscordWatch: (key) => ({ key, state: 'live', messages: watchMsgs.get(key) || [] }),
    checkLocalhost: async (url) => ({ ok: true, url, title: 'Smoke Staging', status: 200, overflowX: false, textLength: 180, networkErrors: [] }),
    reactDiscordMessage: async ({ url, emoji }) => { reacted.push({ url, emoji }); return { ok: true, reacted: true, verified: true } }
  }
  const prProvider = {
    findOpen: async ({ branch, base }) => prs.find((p) => p.head === branch && p.base === base) || null,
    create: async ({ branch, base, title }) => {
      const pr = { number: prs.length + 1, head: branch, base, title, url: `https://mock.local/pull/${prs.length + 1}` }
      prs.push(pr)
      return pr
    }
  }

  const started = await startServer({ port: 0, userDataDir, headless, prProvider })
  try {
    const page = await (await fetch(`${started.url}/`)).text()
    const token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
    const req = async (method, p, body) => {
      const r = await fetch(`${started.url}${p}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
        body: body ? JSON.stringify(body) : undefined
      })
      return { status: r.status, json: await r.json() }
    }

    await req('POST', '/api/config', {
      workspacePath: repoDir,
      myIdentity: 'Kien, Kiên, dagkien',
      stagingBaseUrl: mockBase,
      deployTriggerUrl: `${mockBase}/proxy`,
      deployTriggerToken: 'smoke-tok',
      contacts: [{ id: 'chi-van', name: 'Chị Vân', url: 'https://discord.com/channels/@me/777111' }]
    })
    await req('POST', '/api/discord/watch', { enabled: true })

    // A. Noise filter check (0 tokens for reply thanks & own msg)
    assert.equal(isTrivialDiscordChatter({ text: 'Cảm ơn em nhé!', replyTo: 'dagkien' }), true)
    assert.equal(shouldTriggerBaForWatchMessage({ myIdentity: 'Kien, Kiên, dagkien' }, { url: 'https://discord.com/channels/1/2' }, { author: 'dagkien', text: 'em xong rồi' }), false)
    assert.equal(shouldTriggerBaForWatchMessage({ myIdentity: 'Kien, Kiên, dagkien' }, { url: 'https://discord.com/channels/@me/777111' }, { author: 'van', text: 'Fix giúp chị nút Lưu bị lệch' }), true)

    // B. Create ad-hoc bug from DM -> auto-routes to HOTFIX branch
    const dmMsgId = '1590000000000000001'
    const created = await req('POST', '/api/tasks', {
      title: 'Fix nút Lưu bị lệch trên Passes',
      category: 'Bug UI',
      status: 'testing',
      targetFiles: ['src/app.cjs', 'tests/unit/app.test.cjs'],
      testPath: '/passes',
      discordUrl: `https://discord.com/channels/@me/777111/${dmMsgId}`
    })
    const task = created.json.task
    assert.equal(task.featureCode, 'HOTFIX')
    assert.match(task.branchName, /^fix\/hotfix-/)

    // C. Dirty-tree guard blocks switching branch, clean tree creates HOTFIX branch from origin/main
    fs.writeFileSync(path.join(repoDir, 'dirty.tmp'), 'oops\n')
    const dirty = await req('POST', '/api/git/prepare-branch', { branch: task.branchName })
    assert.equal(dirty.status, 409)
    fs.unlinkSync(path.join(repoDir, 'dirty.tmp'))
    const prep = await req('POST', '/api/git/prepare-branch', { branch: task.branchName })
    assert.equal(prep.status, 200)
    assert.equal(prep.json.created, true)

    // D. Commit fix & run QA precheck PASS -> One-Shot Auto-Ship WITHOUT opening PR to main
    fs.writeFileSync(path.join(repoDir, 'src', 'app.cjs'), 'module.exports = { ok: () => true, fixed: true }\n')
    git(repoDir, ['add', 'src/app.cjs'])
    git(repoDir, ['commit', '-m', 'fix(hotfix): align Save button'])
    const pre = await req('POST', '/api/qa/precheck', { taskId: task.id })
    assert.equal(pre.json.precheck.failed, false)
    await req('PATCH', `/api/tasks/${task.id}`, { status: 'testing', qaVerdict: 'pass' })

    const ship = await req('POST', '/api/ops/auto-ship-pipeline', {
      branch: task.branchName,
      taskIds: [task.id],
      stagingBaseUrl: mockBase,
      pollIntervalMs: 50,
      maxWaitMs: 4000,
      forceQuietHours: true
    })
    assert.equal(ship.json.ok, true)
    assert.equal(ship.json.prSkipped, true, 'Must NOT open PR to main automatically')
    assert.equal(prs.length, 0)
    assert.equal(ship.json.cherryPickedCount, 1)
    assert.equal(ship.json.buildId, 'smoke-v2')
    assert.equal(webhookHits, 1)
    assert.equal(reacted.length, 1)
    assert.equal(reacted[0].emoji, '😇')

    // E. Watcher DM reaction lifecycle: 🔄 rework -> ✅ approved -> explicit PR creation
    emitWatch({ type: 'reaction', key: 'chi-van', action: 'add', emojiName: '🔄', count: 1, channelId: '777111', messageId: dmMsgId, isInitialSync: false })
    let cur = (await req('GET', `/api/tasks/${task.id}`)).json.task
    assert.equal(cur.testerStatus, 'rework')
    assert.equal(cur.status, 'todo')

    emitWatch({ type: 'reaction', key: 'chi-van', action: 'add', emojiName: '✅', count: 1, channelId: '777111', messageId: dmMsgId, isInitialSync: false })
    cur = (await req('GET', `/api/tasks/${task.id}`)).json.task
    assert.equal(cur.testerApproved, true)
    assert.equal(cur.testerStatus, 'approved')
    assert.equal(cur.status, 'done')

    // Explicit PR approval opens 1 PR and reuses it on repeat
    const pr1 = await req('POST', '/api/git/ensure-pr', { branch: task.branchName, title: 'HOTFIX: Save button alignment' })
    const pr2 = await req('POST', '/api/git/ensure-pr', { branch: task.branchName, title: 'HOTFIX: Save button alignment' })
    assert.equal(pr1.json.created, true)
    assert.equal(pr2.json.reused, true)
    assert.equal(prs.length, 1)

    // F. UI integrity check: zero temp mock data, proper Markdown list & table code rendering
    assert.ok(!page.includes('seedTemporaryMockDataIfEmpty'), 'Temp mock seeder must be gone')
    assert.ok(!page.includes('MOCK-1'), 'Temp mock tasks must be gone')
    const scriptText = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n')
    const uiCtx = {}
    vm.runInNewContext([
      extractFn(scriptText, 'function escapeHtml('),
      extractFn(scriptText, 'function renderMarkdownTables('),
      extractFn(scriptText, 'function formatInlineMd('),
      extractFn(scriptText, 'function formatMarkdownBlock('),
      extractFn(scriptText, 'function formatMarkdown(')
    ].join('\n'), uiCtx)
    const rendered = uiCtx.formatMarkdown('✅ XONG\n\n- **Git:** `fix/hotfix`\n- **Link:** ok\n\n| A | B |\n|---|---|\n| `x` | **y** |')
    assert.ok(rendered.includes('<ul class="md-list">'))
    assert.ok(rendered.includes('<td><code>x</code></td>'))
    assert.ok(rendered.includes('<td><strong>y</strong></td>'))
  } finally {
    await new Promise((r) => started.server.close(r))
    await new Promise((r) => mockHttp.close(r))
    fs.rmSync(root, { recursive: true, force: true })
  }
})
