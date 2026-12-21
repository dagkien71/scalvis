import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

const requests = []
const api = http.createServer((req, res) => {
  requests.push({ url: req.url, auth: req.headers.authorization })
  res.setHeader('Content-Type', 'application/json')
  if (req.headers.authorization !== 'Bot good-token') {
    res.statusCode = 401
    return res.end(JSON.stringify({ message: '401: Unauthorized' }))
  }
  if (req.url === '/users/@me') return res.end(JSON.stringify({ id: '1', username: 'scalvis-bot', bot: true }))
  if (req.url === '/channels/222') return res.end(JSON.stringify({ id: '222', name: 'scalably-dev3' }))
  if (req.url.startsWith('/channels/222/messages')) {
    return res.end(JSON.stringify([
      { id: '3', channel_id: '222', content: 'API /members đã có field avatarUrl', timestamp: '2026-12-21T09:02:00Z', author: { username: 'tam', global_name: 'Anh Tâm' } },
      { id: '2', channel_id: '222', content: '', attachments: [{ filename: 'spec.pdf' }], timestamp: '2026-12-21T09:01:00Z', author: { username: 'van' } }
    ]))
  }
  if (req.url.startsWith('/channels/333')) {
    res.statusCode = 403
    return res.end(JSON.stringify({ message: 'Missing Access', code: 50001 }))
  }
  res.statusCode = 404
  res.end('{}')
})
await new Promise((r) => api.listen(0, '127.0.0.1', r))
process.env.DISCORD_API_BASE = `http://127.0.0.1:${api.address().port}`
const bot = await import('../discord-bot.mjs')

test.after(() => api.close())

test('parses channel urls', () => {
  assert.deepEqual(bot.parseDiscordChannelUrl('https://discord.com/channels/111/222'), { guildId: '111', channelId: '222', isDm: false })
  assert.deepEqual(bot.parseDiscordChannelUrl('https://discord.com/channels/@me/999'), { guildId: '', channelId: '999', isDm: true })
  assert.equal(bot.parseDiscordChannelUrl('https://discord.com/channels/@me'), null)
})

test('verifies a bot token', async () => {
  assert.deepEqual((await bot.verifyBotToken('good-token')).user, { id: '1', username: 'scalvis-bot', isBot: true })
  const bad = await bot.verifyBotToken('nope')
  assert.equal(bad.ok, false)
  assert.match(bad.error, /401/)
})

test('fetches channel history oldest-first with readable authors', async () => {
  const out = await bot.fetchChannelMessages({ token: 'good-token', channelId: '222', limit: 10 })
  assert.equal(out.ok, true)
  assert.equal(out.channelName, 'scalably-dev3')
  assert.deepEqual(out.messages.map((m) => m.id), ['2', '3'])
  assert.equal(out.messages[0].text, '[file: spec.pdf]')
  assert.equal(out.messages[1].author, 'Anh Tâm')
  assert.ok(requests.some((r) => r.url === '/channels/222/messages?limit=10' && r.auth === 'Bot good-token'))
})

test('explains missing channel access', async () => {
  const out = await bot.fetchChannelMessages({ token: 'good-token', channelId: '333' })
  assert.equal(out.ok, false)
  assert.equal(out.status, 403)
  assert.match(out.error, /Mời bot vào server/)
})

class FakeSocket {
  static instances = []
  constructor(url) {
    this.url = url
    this.sent = []
    FakeSocket.instances.push(this)
  }
  send(data) { this.sent.push(JSON.parse(data)) }
  close() { }
  emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
}

test('gateway identifies, emits messages and resumes after a drop', async () => {
  FakeSocket.instances = []
  const gw = new bot.DiscordGateway({ token: 'good-token', WebSocketImpl: FakeSocket })
  const got = []
  gw.on('message', (m) => got.push(m))
  gw.start()
  const ws1 = FakeSocket.instances[0]
  ws1.emit({ op: 10, d: { heartbeat_interval: 60000 } })
  assert.equal(ws1.sent[0].op, 2)
  assert.equal(ws1.sent[0].d.intents, bot.BOT_INTENTS)
  ws1.emit({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess', resume_gateway_url: 'wss://resume.example', user: { id: '1', username: 'scalvis-bot' } } })
  assert.equal(gw.status().state, 'ready')
  ws1.emit({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { id: '9', channel_id: '222', content: 'deploy xong', timestamp: 't', author: { username: 'dang' } } })
  assert.deepEqual(got.map((m) => [m.channelId, m.author, m.text]), [['222', 'dang', 'deploy xong']])

  gw.backoffMs = 1
  ws1.onclose({ code: 1006 })
  assert.equal(gw.status().state, 'reconnecting')
  await new Promise((r) => setTimeout(r, 20))
  const ws2 = FakeSocket.instances[1]
  assert.match(ws2.url, /^wss:\/\/resume\.example/)
  ws2.emit({ op: 10, d: { heartbeat_interval: 60000 } })
  assert.deepEqual(ws2.sent[0], { op: 6, d: { token: 'good-token', session_id: 'sess', seq: 2 } })
  gw.stop()
})

test('gateway stops on a missing Message Content intent', () => {
  FakeSocket.instances = []
  const gw = new bot.DiscordGateway({ token: 'good-token', WebSocketImpl: FakeSocket })
  gw.start()
  FakeSocket.instances[0].onclose({ code: 4014 })
  assert.equal(gw.status().state, 'error')
  assert.match(gw.status().error, /Message Content Intent/)
  assert.equal(FakeSocket.instances.length, 1)
})
