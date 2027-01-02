import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  BOT_INTENTS,
  DiscordGateway,
  parseDiscordMessageUrl,
  classifyReactionEmoji,
  fetchMessageReactions,
  isTrivialDiscordChatter,
  normalizeDiscordMessage
} from '../discord-bot.mjs'
const { startServer, shouldTriggerBaForWatchMessage } = await import('../server.mjs')

test('BOT_INTENTS includes guild and DM message reactions', () => {
  assert.ok((BOT_INTENTS & (1 << 10)) !== 0, 'GUILD_MESSAGE_REACTIONS intent enabled')
  assert.ok((BOT_INTENTS & (1 << 13)) !== 0, 'DIRECT_MESSAGE_REACTIONS intent enabled')
})

test('classifyReactionEmoji classifies ✅ check, 🔄 rework, 😇 dev_done, and ❤️ ack', () => {
  assert.equal(classifyReactionEmoji('✅'), 'check')
  assert.equal(classifyReactionEmoji('white_check_mark'), 'check')
  assert.equal(classifyReactionEmoji('🔄'), 'rework')
  assert.equal(classifyReactionEmoji('🔁'), 'rework')
  assert.equal(classifyReactionEmoji('arrows_counterclockwise'), 'rework')
  assert.equal(classifyReactionEmoji('😇'), 'dev_done')
  assert.equal(classifyReactionEmoji('❤️'), 'ack')
  assert.equal(classifyReactionEmoji('🎉'), 'other')
})

test('parseDiscordMessageUrl extracts channelId and messageId for guild and DM URLs', () => {
  const g = parseDiscordMessageUrl('https://discord.com/channels/111/222/333444555666777888')
  assert.deepEqual(g, { guildId: '111', channelId: '222', messageId: '333444555666777888', isDm: false })
  const dm = parseDiscordMessageUrl('https://discord.com/channels/@me/999/888777666555444333')
  assert.deepEqual(dm, { guildId: '', channelId: '999', messageId: '888777666555444333', isDm: true })
  assert.equal(parseDiscordMessageUrl('https://discord.com/channels/@me/999'), null)
})

test('DiscordGateway emits reaction events on MESSAGE_REACTION_ADD and REMOVE', () => {
  const gw = new DiscordGateway({ token: 'fake' })
  const seen = []
  gw.on('reaction', (ev) => seen.push(ev))
  gw.onDispatch('MESSAGE_REACTION_ADD', {
    channel_id: '222',
    guild_id: '111',
    message_id: '333',
    user_id: '777',
    member: { nick: 'van' },
    emoji: { name: '✅' }
  })
  gw.onDispatch('MESSAGE_REACTION_ADD', {
    channel_id: '222',
    guild_id: '111',
    message_id: '333',
    user_id: '777',
    member: { nick: 'van' },
    emoji: { name: '🔄' }
  })
  gw.onDispatch('MESSAGE_REACTION_REMOVE', {
    channel_id: '222',
    guild_id: '111',
    message_id: '333',
    user_id: '777',
    emoji: { name: '✅' }
  })
  assert.equal(seen.length, 3)
  assert.deepEqual(seen[0], { action: 'add', channelId: '222', guildId: '111', messageId: '333', userId: '777', memberName: 'van', emojiName: '✅', kind: 'check' })
  assert.equal(seen[1].kind, 'rework')
  assert.equal(seen[2].action, 'remove')
  assert.equal(seen[2].kind, 'check')
})

test('fetchMessageReactions detects ✅ + 🔄 + 😇 + ❤️ from Discord message payload', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      id: '333',
      reactions: [
        { count: 1, emoji: { name: '❤️' } },
        { count: 1, emoji: { name: '😇' } },
        { count: 1, emoji: { name: '🔄' } },
        { count: 1, emoji: { name: '✅' } }
      ]
    })
  })
  const res = await fetchMessageReactions({ token: 'tok', channelId: '222', messageId: '333', fetchImpl: mockFetch })
  assert.equal(res.ok, true)
  assert.equal(res.hasCheck, true)
  assert.equal(res.hasRework, true)
  assert.equal(res.hasDevDone, true)
  assert.equal(res.hasAck, true)
})

test('PATCH /api/tasks/:id persists testerApproved, testerStatus, and testerNotes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-reaction-gate-'))
  const started = await startServer({ port: 0, userDataDir: path.join(root, 'userdata') })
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
    const created = await req('POST', '/api/tasks', {
      title: '[FEAT-201] Verify tester check gate',
      category: 'Bug UI',
      discordUrl: 'https://discord.com/channels/111/222/333444555666777888'
    })
    assert.equal(created.status, 200)
    const id = created.json.task.id
    assert.equal(created.json.task.testerApproved, false)

    const patched = await req('PATCH', `/api/tasks/${id}`, {
      status: 'done',
      discordReacted: true,
      testerApproved: true,
      testerNotes: 'van đã thả ✅'
    })
    assert.equal(patched.status, 200)
    assert.equal(patched.json.task.testerApproved, true)
    assert.equal(patched.json.task.testerStatus, 'approved')
    assert.equal(patched.json.task.testerNotes, 'van đã thả ✅')
  } finally {
    started.server?.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('isTrivialDiscordChatter filters casual acks (0 tokens) while keeping real tasks, links, images & replies', () => {
  assert.equal(isTrivialDiscordChatter({ text: 'ok' }), true)
  assert.equal(isTrivialDiscordChatter({ text: 'Dạ ok chị nha!' }), true)
  assert.equal(isTrivialDiscordChatter({ text: 'Cảm ơn anh nhiều 🙏' }), true)
  assert.equal(isTrivialDiscordChatter({ text: '👍👍👍' }), true)
  assert.equal(isTrivialDiscordChatter({ text: 'haha' }), true)
  assert.equal(isTrivialDiscordChatter({ text: 'Chỉnh lại padding chỗ nút Save giúp chị nhé' }), false)
  assert.equal(isTrivialDiscordChatter({ text: 'ok', images: ['https://cdn.discordapp.com/a.png'] }), false)
  assert.equal(isTrivialDiscordChatter({ text: 'ok', replyTo: 'van' }), false)
  assert.equal(isTrivialDiscordChatter({ text: 'Cảm ơn em nhé!', replyTo: 'Kiên' }), true)
  assert.equal(isTrivialDiscordChatter({ text: 'thanks anh', replyTo: 'Kiên' }), true)
  assert.equal(isTrivialDiscordChatter({ text: '🙏🙏', replyTo: 'Kiên' }), true)
  assert.equal(isTrivialDiscordChatter({ text: 'haha', replyTo: 'van' }), true)
  assert.equal(isTrivialDiscordChatter({ text: 'FEAT-004' }), false)
  assert.equal(isTrivialDiscordChatter({ text: 'https://test-membership.scalably.com/en' }), false)
})

test('normalizeDiscordMessage builds direct messageUrl and replyToUrl for zero-refetch BA push', () => {
  const m = normalizeDiscordMessage({
    id: '999888777666555444',
    channel_id: '222333444',
    guild_id: '111222333',
    content: 'Sửa lại icon nút này nhé',
    author: { username: 'van' },
    referenced_message: { id: '555444333222111000', content: 'Tin nhắn gốc', author: { username: 'kien' } },
    attachments: [{ filename: 'bug.png', content_type: 'image/png', url: 'https://cdn.discordapp.com/bug.png' }]
  })
  assert.equal(m.messageUrl, 'https://discord.com/channels/111222333/222333444/999888777666555444')
  assert.equal(m.replyToUrl, 'https://discord.com/channels/111222333/222333444/555444333222111000')
  assert.equal(m.images.length, 1)
})

test('shouldTriggerBaForWatchMessage blocks own messages and untagged multi-person channel chatter', () => {
  const cfg = { myIdentity: 'Kien, Kiên, dagkien' }
  const dmContact = { name: 'Anh Tâm', url: 'https://discord.com/channels/@me/111222' }
  const serverContact = { name: '#scalably-dev3', url: 'https://discord.com/channels/100/200' }

  // User's own DM or channel message -> never triggers BA
  assert.equal(shouldTriggerBaForWatchMessage(cfg, dmContact, { author: 'dagkien', text: 'Anh Tâm check giúp em API này với' }), false)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, serverContact, { author: 'Kien', text: 'Em vừa push lên develop rồi ạ' }), false)

  // Teammates chatting with each other in #scalably-dev3 (not tagging user) -> never triggers BA
  assert.equal(shouldTriggerBaForWatchMessage(cfg, serverContact, { author: 'Anh Tâm', text: 'Chị Vân test giúp em PR backend nhé', mentionNames: ['van'] }), false)

  // Someone directly tagging or replying to user in #scalably-dev3 -> triggers BA
  assert.equal(shouldTriggerBaForWatchMessage(cfg, serverContact, { author: 'van', text: '@Kien sửa giúp chị padding nút Save', mentionNames: ['Kien'] }), true)
  assert.equal(shouldTriggerBaForWatchMessage(cfg, serverContact, { author: 'Anh Tâm', text: 'Em đổi giúp anh field này nhé', replyTo: 'dagkien' }), true)

  // DM from Anh Tâm to user -> triggers BA
  assert.equal(shouldTriggerBaForWatchMessage(cfg, dmContact, { author: 'Anh Tâm', text: 'Em đổi giúp anh endpoint /members nhé' }), true)
})

test('Headless Watcher reaction events sync ✅/🔄 in personal 1:1 DMs without any Discord Bot token', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-watcher-react-'))
  let emitWatch = null
  const watchMessages = new Map()
  const headless = {
    watchDiscord: (spec, onEvent) => {
      emitWatch = onEvent
      return { key: spec.key, state: 'live', url: spec.url }
    },
    unwatchDiscord: () => {},
    stopAllDiscordWatches: () => {},
    listDiscordWatches: () => [{ key: 'chi-van', state: 'live', url: 'https://discord.com/channels/@me/999000111' }],
    getDiscordWatch: (key) => ({ key, state: 'live', messages: watchMessages.get(key) || [] })
  }
  const started = await startServer({ port: 0, userDataDir: path.join(root, 'userdata'), headless })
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
      discordWatch: { enabled: true },
      contacts: [{ id: 'chi-van', name: 'Chị Vân', url: 'https://discord.com/channels/@me/999000111' }]
    })
    // Trigger watcher registration cleanly via API
    await req('POST', '/api/discord/watch', { enabled: true })
    assert.ok(typeof emitWatch === 'function', 'Watcher callback should be registered')

    const dmMsgId = '1589000000000000101'
    const dmMsgId2 = '1589000000000000102'
    const t1 = (await req('POST', '/api/tasks', {
      title: '[FEAT-301] Task in DM with Chị Vân',
      status: 'staging_verified',
      discordUrl: `https://discord.com/channels/@me/999000111/${dmMsgId}`
    })).json.task
    const t2 = (await req('POST', '/api/tasks', {
      title: '[FEAT-301] Already fixed task with old rework emoji',
      status: 'testing',
      qaVerdict: 'pass',
      discordUrl: `https://discord.com/channels/@me/999000111/${dmMsgId2}`
    })).json.task

    // 1. Live ✅ in DM -> marks testerApproved=true & status=done (0 Bot token!)
    emitWatch({ type: 'reaction', key: 'chi-van', action: 'add', emojiName: '✅', count: 1, channelId: '999000111', messageId: dmMsgId, isInitialSync: false })
    let cur1 = (await req('GET', `/api/tasks/${t1.id}`)).json.task
    assert.equal(cur1.testerApproved, true)
    assert.equal(cur1.testerStatus, 'approved')
    assert.equal(cur1.status, 'done')

    // 2. Live 🔄 in DM -> reopens to todo + marks rework
    emitWatch({ type: 'reaction', key: 'chi-van', action: 'add', emojiName: '🔄', count: 1, channelId: '999000111', messageId: dmMsgId, isInitialSync: false })
    cur1 = (await req('GET', `/api/tasks/${t1.id}`)).json.task
    assert.equal(cur1.testerApproved, false)
    assert.equal(cur1.testerStatus, 'rework')
    assert.equal(cur1.status, 'todo')

    // 3. Initial startup sync with old 🔄 must NOT falsely reopen t2
    emitWatch({ type: 'reaction', key: 'chi-van', action: 'add', emojiName: '🔄', count: 1, channelId: '999000111', messageId: dmMsgId2, isInitialSync: true })
    const cur2 = (await req('GET', `/api/tasks/${t2.id}`)).json.task
    assert.equal(cur2.status, 'testing')
    assert.notEqual(cur2.testerStatus, 'rework')

    // 4. REST sync button (/api/tasks/sync-discord-reactions) reads watcher cache with NO Bot token!
    watchMessages.set('chi-van', [
      { id: `999000111-${dmMsgId}`, reactions: [{ emoji: '✅', count: 1, me: false }] },
      { id: `999000111-${dmMsgId2}`, reactions: [{ emoji: '😇', count: 1, me: true }] }
    ])
    const synced = await req('POST', '/api/tasks/sync-discord-reactions', {})
    assert.equal(synced.status, 200)
    assert.equal(synced.json.ok, true)
    assert.equal(synced.json.approved, 1)
    assert.equal(synced.json.waiting, 1)
    cur1 = (await req('GET', `/api/tasks/${t1.id}`)).json.task
    assert.equal(cur1.testerApproved, true)
    assert.equal(cur1.status, 'done')
  } finally {
    started.server?.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('REST sync backfills older DM tasks scrolled past watcher window via Headless readDiscord batching (0 Bot token)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-headless-backfill-'))
  const oldMsg1 = '1580000000000000001'
  const oldMsg2 = '1580000000000000002'
  let readCalls = 0
  const started = await startServer({
    port: 0,
    userDataDir: path.join(root, 'userdata'),
    headless: {
      listDiscordWatches: () => [],
      getDiscordWatch: () => null,
      readDiscord: async (args) => {
        readCalls++
        assert.equal(args.scroll, false, 'backfill jump must disable slow scroll-up')
        return {
          ok: true,
          messages: [
            { id: `999000111-${oldMsg1}`, reactions: [{ emoji: '✅', count: 1, me: false }] },
            { id: `999000111-${oldMsg2}`, reactions: [{ emoji: '🔄', count: 1, me: false }] }
          ]
        }
      }
    }
  })
  try {
    const page = await (await fetch(`${started.url}/`)).text()
    const token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
    const req = async (m, p, body) => {
      const r = await fetch(`${started.url}${p}`, {
        method: m,
        headers: { 'X-Scalvis-Token': token, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      return { status: r.status, json: await r.json() }
    }
    await req('POST', '/api/config', {
      contacts: [{ id: 'chi-van', name: 'Chị Vân', url: 'https://discord.com/channels/@me/999000111' }]
    })
    const t1 = (await req('POST', '/api/tasks', {
      title: 'Old approved DM task',
      status: 'done',
      discordReacted: true,
      discordUrl: `https://discord.com/channels/@me/999000111/${oldMsg1}`
    })).json.task
    const t2 = (await req('POST', '/api/tasks', {
      title: 'Old rework DM task',
      status: 'done',
      discordReacted: true,
      discordUrl: `https://discord.com/channels/@me/999000111/${oldMsg2}`
    })).json.task

    const synced = await req('POST', '/api/tasks/sync-discord-reactions', { deep: true })
    assert.equal(synced.status, 200)
    assert.equal(synced.json.ok, true)
    assert.equal(synced.json.headlessFetches, 1, 'neighboring tasks must share a single Headless jump')
    assert.equal(readCalls, 1)
    assert.equal(synced.json.approved, 1)
    assert.equal(synced.json.rework, 1)
    assert.equal(synced.json.remainingUnchecked, 0)

    const cur1 = (await req('GET', `/api/tasks/${t1.id}`)).json.task
    assert.equal(cur1.testerApproved, true)
    assert.equal(cur1.testerStatus, 'approved')
    assert.match(cur1.testerNotes, /Chị Vân/)
    const cur2 = (await req('GET', `/api/tasks/${t2.id}`)).json.task
    assert.equal(cur2.testerApproved, false)
    assert.equal(cur2.testerStatus, 'rework')
    assert.equal(cur2.status, 'todo')
  } finally {
    started.server?.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('POST /api/features/mark-merged marks legacy tasks mergedToMain without hiding future tasks in same feature', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-mark-merged-'))
  const started = await startServer({ port: 0, userDataDir: path.join(root, 'userdata') })
  try {
    const page = await (await fetch(`${started.url}/`)).text()
    const token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
    const req = async (m, p, body) => {
      const r = await fetch(`${started.url}${p}`, {
        method: m,
        headers: { 'X-Scalvis-Token': token, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      return { status: r.status, json: await r.json() }
    }
    const oldT = (await req('POST', '/api/tasks', { title: 'Old shipped', featureCode: 'FEAT-004', status: 'done' })).json.task
    const newT = (await req('POST', '/api/tasks', { title: 'New task', featureCode: 'FEAT-004', status: 'done' })).json.task

    const res = await req('POST', '/api/features/mark-merged', { featureCode: 'FEAT-004', taskIds: [oldT.id], note: 'PR #1534' })
    assert.equal(res.status, 200)
    assert.equal(res.json.updatedCount, 1)

    const gotOld = (await req('GET', `/api/tasks/${oldT.id}`)).json.task
    const gotNew = (await req('GET', `/api/tasks/${newT.id}`)).json.task
    assert.equal(gotOld.mergedToMain, true)
    assert.equal(gotOld.mergedNote, 'PR #1534')
    assert.notEqual(gotNew.mergedToMain, true)
  } finally {
    started.server?.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('syncDiscordWatchers strips pinned old messageId so watchers stay at the live bottom of DMs and channels', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-watch-strip-'))
  const watchedUrls = []
  const started = await startServer({
    port: 0,
    userDataDir: path.join(root, 'userdata'),
    headless: {
      watchDiscord: (spec) => { watchedUrls.push(spec.url); return { key: spec.key, state: 'live', url: spec.url } },
      unwatchDiscord: () => {},
      stopAllDiscordWatches: () => {},
      listDiscordWatches: () => [],
      getDiscordWatch: () => null
    }
  })
  try {
    const page = await (await fetch(`${started.url}/`)).text()
    const token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
    const req = async (m, p, body) => {
      const r = await fetch(`${started.url}${p}`, {
        method: m,
        headers: { 'X-Scalvis-Token': token, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      return { status: r.status, json: await r.json() }
    }
    await req('POST', '/api/config', {
      discordWatch: { enabled: true },
      contacts: [
        { id: 'anh-dang', name: 'Anh Đăng', url: 'https://discord.com/channels/@me/1382642442683285565/1585191667504521309' },
        { id: 'dev3-channel', name: '#scalably-dev3', url: 'https://discord.com/channels/1376388782277918802/1376389131076112415/1587754574993825802?x=1' }
      ]
    })
    watchedUrls.length = 0
    await req('POST', '/api/discord/watch', { enabled: true })
    assert.deepEqual(watchedUrls, [
      'https://discord.com/channels/@me/1382642442683285565',
      'https://discord.com/channels/1376388782277918802/1376389131076112415'
    ])
  } finally {
    started.server?.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('POST /api/tasks and PATCH /api/tasks/:id preserve multiple images (screenshotUrls + extraScreenshotFiles)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-multi-img-'))
  const userDataDir = path.join(root, 'userdata')
  const mediaDir = path.join(userDataDir, 'discord-media')
  fs.mkdirSync(mediaDir, { recursive: true })
  const img1 = path.join(mediaDir, 'a1111111111111111111111111111111.png')
  const img2 = path.join(mediaDir, 'b2222222222222222222222222222222.png')
  const img3 = path.join(mediaDir, 'c3333333333333333333333333333333.png')
  fs.writeFileSync(img1, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]))
  fs.writeFileSync(img2, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 2]))
  fs.writeFileSync(img3, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 3]))
  const started = await startServer({ port: 0, userDataDir })
  try {
    const page = await (await fetch(`${started.url}/`)).text()
    const token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
    const req = async (m, p, body) => {
      const r = await fetch(`${started.url}${p}`, {
        method: m,
        headers: { 'X-Scalvis-Token': token, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      return { status: r.status, json: await r.json() }
    }
    const created = await req('POST', '/api/tasks', {
      title: 'Task with 2 images',
      images: [{ path: img1 }, { path: img2 }]
    })
    assert.equal(created.status, 200)
    assert.equal(created.json.task.screenshotUrls.length, 2)
    assert.equal(created.json.task.extraScreenshotFiles.length, 1)

    const patched = await req('PATCH', `/api/tasks/${created.json.task.id}`, {
      appendImages: [{ path: img3 }]
    })
    assert.equal(patched.status, 200)
    assert.equal(patched.json.task.screenshotUrls.length, 3)
    assert.equal(patched.json.task.extraScreenshotFiles.length, 2)
  } finally {
    started.server?.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Manual done approval unlocks PR gate and is preserved during Discord reaction sync', async () => {
  const { checkEnsurePrGate } = await import('../workflow-guards.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-manual-approve-'))
  const msgId = '1590000000000000501'
  const headless = {
    watchDiscord: (spec) => ({ key: spec.key, state: 'live', url: spec.url }),
    unwatchDiscord: () => {},
    stopAllDiscordWatches: () => {},
    listDiscordWatches: () => [{ key: 'dev3', state: 'live', url: 'https://discord.com/channels/100/200' }],
    getDiscordWatch: () => ({
      key: 'dev3',
      state: 'live',
      messages: [{ id: msgId, reactions: [{ emoji: '😇', count: 1 }] }]
    })
  }
  const started = await startServer({ port: 0, userDataDir: path.join(root, 'userdata'), headless })
  try {
    const page = await (await fetch(`${started.url}/`)).text()
    const token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1]
    const req = async (m, p, body) => {
      const r = await fetch(`${started.url}${p}`, {
        method: m,
        headers: { 'X-Scalvis-Token': token, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      return { status: r.status, json: await r.json() }
    }

    const created = await req('POST', '/api/tasks', {
      title: '[FEAT-404] Channel without Discord ✅ reactions',
      featureCode: 'FEAT-404',
      branchName: 'feat/feat-404',
      status: 'testing',
      discordUrl: `https://discord.com/channels/100/200/${msgId}`
    })
    assert.equal(created.status, 200)
    const taskId = created.json.task.id

    // Before manual approval, PR gate blocks FEAT-404
    const preGate = checkEnsurePrGate({
      branch: 'feat/feat-404',
      featureCode: 'FEAT-404',
      tasks: [created.json.task]
    })
    assert.equal(preGate.ok, false)
    assert.equal(preGate.reason, 'missing_tester_approval')

    // Owner manually approves Done
    const approved = await req('PATCH', `/api/tasks/${taskId}`, {
      status: 'done',
      progress: 100,
      testerApproved: true,
      testerStatus: 'approved',
      manualApproved: true,
      testerNotes: 'Chủ repo tự duyệt Done (bỏ qua icon Discord)',
      manual: true
    })
    assert.equal(approved.status, 200)
    assert.equal(approved.json.task.status, 'done')
    assert.equal(approved.json.task.progress, 100)
    assert.equal(approved.json.task.testerApproved, true)
    assert.equal(approved.json.task.testerStatus, 'approved')
    assert.equal(approved.json.task.manualApproved, true)

    // PR gate still blocks until staging is deployed & verified
    const preStageGate = checkEnsurePrGate({
      branch: 'feat/feat-404',
      featureCode: 'FEAT-404',
      tasks: [approved.json.task]
    })
    assert.equal(preStageGate.ok, false)
    assert.equal(preStageGate.reason, 'missing_staging_verification')

    const staged = await req('PATCH', `/api/tasks/${taskId}`, {
      stagingVerified: true,
      manual: true
    })
    assert.equal(staged.status, 200)
    assert.equal(staged.json.task.stagingVerified, true)

    // PR gate now passes
    const postGate = checkEnsurePrGate({
      branch: 'feat/feat-404',
      featureCode: 'FEAT-404',
      tasks: [staged.json.task]
    })
    assert.equal(postGate.ok, true)

    // Syncing reactions (message only has 😇, no ✅) must preserve manual approval
    const synced = await req('POST', '/api/tasks/sync-discord-reactions', { taskIds: [taskId] })
    assert.equal(synced.status, 200)
    assert.equal(synced.json.ok, true)
    const afterSync = (await req('GET', `/api/tasks/${taskId}`)).json.task
    assert.equal(afterSync.testerApproved, true)
    assert.equal(afterSync.testerStatus, 'approved')
    assert.equal(afterSync.manualApproved, true)
    assert.equal(afterSync.stagingVerified, true)
    assert.equal(afterSync.status, 'done')

    // Undoing manual approval clears manualApproved
    const undone = await req('PATCH', `/api/tasks/${taskId}`, {
      testerApproved: false,
      testerStatus: 'waiting',
      testerNotes: '',
      manual: true
    })
    assert.equal(undone.status, 200)
    assert.equal(undone.json.task.testerApproved, false)
    assert.equal(undone.json.task.manualApproved, false)
  } finally {
    started.server?.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
