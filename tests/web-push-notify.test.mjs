import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getPushStatus, savePushSubscription, removePushSubscription, sendWebPushToAll } from '../web-push-notify.mjs'

process.env.SCALVIS_EMBEDDED = '1'
const { startServer, buildAiRoomPushPayload } = await import('../server.mjs')

test('web-push-notify: VAPID generation, subscribe, send (urgency=high), and prune 410', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-push-test-'))
  try {
    const s1 = getPushStatus(tmpDir)
    assert.equal(s1.ok, true)
    assert.ok(s1.publicKey.length > 20)
    assert.equal(s1.subscriptionCount, 0)

    const s2 = getPushStatus(tmpDir)
    assert.equal(s2.publicKey, s1.publicKey)

    const bad = savePushSubscription(tmpDir, { endpoint: '' })
    assert.equal(bad.ok, false)

    const sub1 = { endpoint: 'https://push.example/1', keys: { p256dh: 'abc123', auth: 'xyz789' } }
    const sub2 = { endpoint: 'https://push.example/2', keys: { p256dh: 'def456', auth: 'uvw000' } }
    assert.equal(savePushSubscription(tmpDir, sub1).subscriptionCount, 1)
    assert.equal(savePushSubscription(tmpDir, sub1).subscriptionCount, 1)
    assert.equal(savePushSubscription(tmpDir, sub2).subscriptionCount, 2)

    const delivered = []
    let capturedVapidSubject = ''
    let capturedUrgency = ''
    const res = await sendWebPushToAll(tmpDir, {
      title: 'Test Title',
      body: 'Test Body',
      kind: 'task_new',
      url: '/m#tasks'
    }, {
      sendFn: async (sub, body, options) => {
        capturedVapidSubject = String(options?.vapidDetails?.subject || '')
        capturedUrgency = String(options?.urgency || '')
        if (sub.endpoint.endsWith('/2')) {
          const err = new Error('Gone')
          err.statusCode = 410
          throw err
        }
        delivered.push({ endpoint: sub.endpoint, payload: JSON.parse(body) })
      }
    })
    assert.ok(!capturedVapidSubject.endsWith('.local'), 'Apple APNs rejects .local VAPID subject')
    assert.equal(capturedUrgency, 'high')
    assert.equal(res.ok, true)
    assert.equal(res.sent, 1)
    assert.equal(res.failed, 1)
    assert.equal(res.pruned, 1)
    assert.match(res.lastError || '', /410/)
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].payload.title, 'Test Title')
    assert.equal(getPushStatus(tmpDir).subscriptionCount, 1)

    const rm = removePushSubscription(tmpDir, sub1.endpoint)
    assert.equal(rm.removed, 1)
    assert.equal(rm.subscriptionCount, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('buildAiRoomPushPayload formats interactive, inter-agent, auto-worker, and error pushes cleanly', () => {
  const devReply = buildAiRoomPushPayload({
    role: 'dev',
    ok: true,
    text: 'XONG: Đã fix bug thông báo.\n\n---DETAILS---\ncommit abc1234'
  })
  assert.equal(devReply.kind, 'ai_room_reply')
  assert.match(devReply.title, /SCALVIS DEV đã trả lời/)
  assert.equal(devReply.body, 'XONG: Đã fix bug thông báo.')
  assert.equal(devReply.url, '/m#chat?room=dev')
  assert.equal(devReply.tag, 'room-dev')

  const inter = buildAiRoomPushPayload({
    role: 'dev',
    ok: true,
    fromRole: 'PM',
    text: 'Đã nhận lệnh từ PM và hoàn tất.'
  })
  assert.equal(inter.title, '✅ PM → DEV đã xong')
  assert.equal(inter.body, 'Đã nhận lệnh từ PM và hoàn tất.')
  assert.equal(inter.tag, 'inter-pm-dev')
  assert.equal(inter.url, '/m#chat?room=dev')

  const auto = buildAiRoomPushPayload({
    role: 'qa',
    ok: false,
    headerLabel: 'Auto QA · SCAL-99',
    error: 'tsc failed on Header.tsx'
  })
  assert.equal(auto.title, '⚠️ Auto QA · SCAL-99 gặp lỗi')
  assert.equal(auto.body, 'tsc failed on Header.tsx')
  assert.equal(auto.tag, 'auto-qa')
  assert.equal(auto.url, '/m#chat?room=qa')

  const lab = buildAiRoomPushPayload({ role: 'lab', ok: true, text: 'Đã cập nhật UI mobile.' })
  assert.equal(lab.kind, 'app_studio')
  assert.equal(lab.url, '/m#chat?room=lab')
})

test('AI room chat run and inter-agent message both fire Web Push on completion', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-room-push-'))
  const dataDir = path.join(tmpRoot, 'userdata')
  const workDir = path.join(tmpRoot, 'workspace')
  const fakeCursorDir = path.join(tmpRoot, 'fake-cursor')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })
  fs.mkdirSync(fakeCursorDir, { recursive: true })

  // Fake cross-platform cursor-agent (node + index.js)
  const nodeBinName = process.platform === 'win32' ? 'node.exe' : 'node'
  try {
    fs.linkSync(process.execPath, path.join(fakeCursorDir, nodeBinName))
  } catch {
    fs.copyFileSync(process.execPath, path.join(fakeCursorDir, nodeBinName))
  }
  fs.writeFileSync(
    path.join(fakeCursorDir, 'index.js'),
    [
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_test_1", model: "auto" }));',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "XONG: Da kiem tra xong phong AI." }] } }));',
      'console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "sess_test_1", result: "XONG: Da kiem tra xong phong AI." }));'
    ].join('\n'),
    'utf8'
  )

  const pushes = []
  let server
  try {
    const started = await startServer({
      port: 0,
      userDataDir: dataDir,
      onWebPush: (payload) => pushes.push(payload),
      bypassQuotaPreflight: true
    })
    server = started.server
    const base = started.url
    const html = await (await fetch(`${base}/`)).text()
    const token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
    assert.ok(token)

    // Configure isolated temp server to use our fake CLI and workspace
    const cfgRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
      body: JSON.stringify({
        agentEngine: 'cursor',
        cursorAgentPath: fakeCursorDir,
        workspacePath: workDir
      })
    })
    assert.equal(cfgRes.status, 200)

    // 1. Mobile chat run to QA room -> fires Web Push even for non-lab rooms
    const qaRes = await fetch(`${base}/api/qa/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
      body: JSON.stringify({ prompt: 'Test QA notification', source: 'mobile' })
    })
    assert.equal(qaRes.status, 200)
    await qaRes.text()

    const qaPush = pushes.find((p) => p.url === '/m#chat?room=qa')
    assert.ok(qaPush, 'Expected Web Push for QA room completion')
    assert.match(qaPush.title, /SCALVIS QA đã trả lời/)
    assert.match(qaPush.body, /Da kiem tra xong phong AI/)

    // 2. Inter-agent message PM -> DEV -> fires Web Push on completion
    const interRes = await fetch(`${base}/api/agents/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Scalvis-Token': token },
      body: JSON.stringify({ fromRole: 'PM', toRole: 'DEV', message: 'Check task status' })
    })
    assert.equal(interRes.status, 200)
    const interJson = await interRes.json()
    assert.equal(interJson.ok, true)

    const interPush = pushes.find((p) => p.tag === 'inter-pm-dev')
    assert.ok(interPush, 'Expected Web Push for PM -> DEV inter-agent completion')
    assert.equal(interPush.title, '✅ PM → DEV đã xong')
    assert.equal(interPush.url, '/m#chat?room=dev')
  } finally {
    server?.close()
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('pending-build-notify fires Web Push and populates /api/app/build-status on restart', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-build-notify-'))
  const dataDir = path.join(tmpRoot, 'userdata')
  fs.mkdirSync(dataDir, { recursive: true })

  const pendingFile = path.join(dataDir, 'pending-build-notify.json')
  fs.writeFileSync(pendingFile, JSON.stringify({
    id: 'build_restart_123',
    installerName: 'SCALVIS-Setup-1.0.2.exe',
    version: '1.0.2',
    mode: 'install_restart',
    startedAt: new Date().toISOString()
  }), 'utf8')

  const pushes = []
  let server
  try {
    const started = await startServer({
      port: 0,
      userDataDir: dataDir,
      onWebPush: (payload) => pushes.push(payload)
    })
    server = started.server
    const base = started.url

    assert.equal(fs.existsSync(pendingFile), false, 'pending-build-notify.json should be consumed once on startup')
    const push = pushes.find((p) => p.tag === 'app-build-ready')
    assert.ok(push, 'Expected Web Push notification when SCALVIS restarts after build')
    assert.match(push.title, /Build & Khởi động lại xong/)
    assert.match(push.body, /SCALVIS-Setup-1\.0\.2\.exe/)

    const html = await (await fetch(`${base}/`)).text()
    const token = html.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
    assert.ok(token)

    const statusRes = await fetch(`${base}/api/app/build-status`, {
      headers: { 'X-Scalvis-Token': token }
    })
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.equal(statusJson.ok, true)
    assert.equal(statusJson.phase, 'done')
    assert.equal(statusJson.lastCompletedBuild?.id, 'build_restart_123')
    assert.equal(statusJson.lastCompletedBuild?.installerName, 'SCALVIS-Setup-1.0.2.exe')
  } finally {
    server?.close()
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 })
  }
})
