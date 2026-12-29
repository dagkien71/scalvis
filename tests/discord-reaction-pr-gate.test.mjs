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
