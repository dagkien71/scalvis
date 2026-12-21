import test from 'node:test'
import assert from 'node:assert/strict'
import { parseIdentity, annotateMessagesForMe, appendTurns, formatTranscript, canResume, identityRule } from '../chat-memory.mjs'

const me = parseIdentity('Kien, Kiên')

test('identity keeps each alias as written', () => {
  assert.equal(me.name, 'Kien')
  assert.deepEqual(me.lower, ['kien', 'kiên'])
  assert.equal(parseIdentity('').name, 'Kien')
})

test('only messages aimed at the user are flagged in a team channel', () => {
  const msgs = annotateMessagesForMe([
    { author: 'Chị Vân', text: '@Kiên check giúp chị Figma phần Restore nhé' },
    { author: 'Chị Vân', text: '@Hoàng làm API join via nha' },
    { author: 'Kiên', text: 'ok chị, em làm luôn' },
    { author: 'Tâm', text: 'mọi người nhớ merge develop trước 6h' },
    { author: 'Tâm', text: 'xong rồi', replyTo: 'Kiên' },
    { author: 'Đăng', text: 'Kiến trúc mới đã lên, kiện toàn sau' },
    { author: 'Bot', text: 'ping', mentioned: true }
  ], me)
  const flags = msgs.map((m) => [m.fromMe, m.mentionsMe, m.replyToMe, m.toEveryone])
  assert.deepEqual(flags, [
    [false, true, false, false],
    [false, false, false, false],
    [true, false, false, false],
    [false, false, false, true],
    [false, false, true, false],
    [false, false, false, false],
    [false, true, false, false]
  ])
  assert.ok(!('mentioned' in msgs[6]))
})

test('transcript keeps the newest turns within budget, oldest first', () => {
  let store = { turns: [] }
  for (let i = 1; i <= 30; i++) {
    store = appendTurns(store, [{ role: 'user', text: `câu hỏi ${i}` }, { role: 'assistant', text: `trả lời ${i} ${'x'.repeat(300)}`, engine: 'cursor', model: 'auto' }])
  }
  const out = formatTranscript(store.turns, { maxChars: 2000 })
  assert.ok(out.shown < out.total && out.total === 60)
  assert.match(out.text, /trả lời 30/)
  assert.ok(out.text.indexOf('câu hỏi 30') < out.text.indexOf('trả lời 30'))
  assert.match(out.text, /SCALVIS \(cursor · auto\)/)
  assert.ok(!/câu hỏi 1\b/.test(out.text))
})

test('a session is resumed only with the same engine and model', () => {
  const session = { conversationId: 'abc', engine: 'agy', model: 'gemini-4-hydrogen-high' }
  assert.ok(canResume(session, { conversationId: 'abc', engine: 'agy', model: 'gemini-4-hydrogen-high' }))
  assert.ok(!canResume(session, { conversationId: 'abc', engine: 'cursor', model: 'gemini-4-hydrogen-high' }))
  assert.ok(!canResume(session, { conversationId: 'abc', engine: 'agy', model: 'claude-opus-5-thinking-high' }))
  assert.ok(!canResume(session, { conversationId: 'zzz', engine: 'agy', model: 'gemini-4-hydrogen-high' }))
  assert.ok(!canResume(null, { conversationId: 'abc', engine: 'agy', model: 'x' }))
})

test('identity rule names the user and the multi-person constraint', () => {
  const rule = identityRule(me, { multiPerson: true })
  assert.match(rule, /"Kien"/)
  assert.match(rule, /MULTI-PERSON/)
})
