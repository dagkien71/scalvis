import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildEscalationDraftPrompt,
  collectEscalationVoiceSamples,
  findContactForAskWho,
  resolveEscalationSendRequest,
  startServer
} from '../server.mjs'

const HOME = 'https://discord.com/channels/@me'
const CONTACTS = [
  { id: 'tam-nguyen', name: 'Anh Tâm', handle: 'TamNguyen', url: 'https://discord.com/channels/@me/111111111111111111' },
  { id: 'chi-van', name: 'Chị Vân', handle: 'van', url: HOME },
  { id: 'kien', name: 'Kiên', handle: 'dagkien', url: 'https://discord.com/channels/@me/999999999999999999' }
]

test('findContactForAskWho matches contact name/handle with salutation and diacritics folded', () => {
  const config = { contacts: CONTACTS }
  assert.equal(findContactForAskWho(config, 'Anh Tâm')?.id, 'tam-nguyen')
  assert.equal(findContactForAskWho(config, 'Tâm')?.id, 'tam-nguyen')
  assert.equal(findContactForAskWho(config, 'Chi Van')?.id, 'chi-van')
  assert.equal(findContactForAskWho(config, 'Chị Vân')?.id, 'chi-van')
  assert.equal(findContactForAskWho(config, 'dagkien')?.id, 'kien')
  assert.equal(findContactForAskWho(config, 'Người lạ'), null)
})

test('resolveEscalationSendRequest resolves strict recipient without falling back to contacts[0]', () => {
  const config = { contacts: CONTACTS }
  const direct = resolveEscalationSendRequest(config, { askWho: 'Anh Tâm' })
  assert.equal(direct.ok, true)
  assert.equal(direct.contactId, 'tam-nguyen')
  assert.equal(direct.url, CONTACTS[0].url)
  assert.equal(direct.recipientName, 'Anh Tâm')

  const viaHome = resolveEscalationSendRequest(config, { askWho: 'Chi Van' })
  assert.equal(viaHome.ok, true)
  assert.equal(viaHome.url, HOME)
  assert.equal(viaHome.target, 'Chị Vân')
  assert.equal(viaHome.handle, 'van')

  const unknownNoUrl = resolveEscalationSendRequest(config, { askWho: 'Người lạ' })
  assert.equal(unknownNoUrl.ok, false)
  assert.match(unknownNoUrl.error, /Người lạ/)

  const escWithUrl = { askWho: 'Người lạ', discordUrl: 'https://discord.com/channels/@me/222/333333333333333333' }
  const fallbackChannel = resolveEscalationSendRequest(config, escWithUrl)
  assert.equal(fallbackChannel.ok, true)
  assert.equal(fallbackChannel.contactId, '')
  assert.equal(fallbackChannel.url, escWithUrl.discordUrl)

  const explicitChannel = resolveEscalationSendRequest(config, escWithUrl, { contactId: '__url__' })
  assert.equal(explicitChannel.ok, true)
  assert.equal(explicitChannel.url, escWithUrl.discordUrl)

  const missing = resolveEscalationSendRequest(config, { askWho: 'Anh Tâm' }, { contactId: 'khong-ton-tai' })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /khong-ton-tai/)
})

test('POST /api/escalations/:id/send sends via headless Discord and resolves only on success', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-esc-send-'))
  const calls = []
  const started = await startServer({
    port: 0,
    userDataDir: dir,
    headless: {
      sendDiscordMessage: async (payload) => {
        calls.push(payload)
        if (String(payload.message || '').includes('MOCK_FAIL')) return { ok: false, error: 'mock send failed' }
        return {
          ok: true,
          verified: true,
          channelUrl: 'https://discord.com/channels/@me/111111111111111111',
          messageId: '123456789012345678'
        }
      }
    }
  })
  try {
    const page = await (await fetch(`${started.url}/`)).text()
    const token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1] || ''
    const headers = { 'Content-Type': 'application/json', 'X-Scalvis-Token': token }
    const api = async (method, p, body) => {
      const r = await fetch(`${started.url}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
      return { status: r.status, json: await r.json() }
    }

    await api('POST', '/api/config', { contacts: CONTACTS })
    const created = await api('POST', '/api/escalations', {
      fromRole: 'DEV',
      taskCode: 'TASK-55',
      title: 'Cần xác nhận luồng gửi Discord',
      question: 'Chọn phương án A hay B?',
      options: ['A: Gửi luôn', 'B: Chờ duyệt'],
      draftMessage: 'Anh Tâm ơi, em chọn phương án A nhé.',
      askWho: 'Anh Tâm',
      discordUrl: 'https://discord.com/channels/@me/111111111111111111/333333333333333333'
    })
    assert.equal(created.json.ok, true)
    const escId = created.json.item.id

    const sent = await api('POST', `/api/escalations/${escId}/send`, {
      message: 'A: Gửi luôn',
      contactId: 'tam-nguyen'
    })
    assert.equal(sent.json.ok, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, CONTACTS[0].url)
    assert.equal(calls[0].message, 'A: Gửi luôn')
    assert.equal(sent.json.item.status, 'resolved')
    assert.equal(sent.json.item.answer, 'A: Gửi luôn')
    assert.equal(sent.json.item.sentTo, 'Anh Tâm')
    assert.equal(sent.json.item.sentMessage, 'A: Gửi luôn')
    assert.equal(sent.json.item.sentMessageId, '123456789012345678')
    assert.equal(sent.json.item.sentContactId, 'tam-nguyen')

    const list = await api('GET', '/api/escalations')
    const saved = list.json.items.find((x) => x.id === escId)
    assert.equal(saved.status, 'resolved')

    // Without contactId, askWho resolves to the matching contact (generic @me URL keeps target/handle).
    const created2 = await api('POST', '/api/escalations', {
      fromRole: 'QA',
      taskCode: 'TASK-56',
      title: 'Hỏi chị Vân',
      question: 'Xác nhận giúp em?',
      draftMessage: 'Chị Vân ơi xem giúp em nhé',
      askWho: 'Chi Van'
    })
    const sent2 = await api('POST', `/api/escalations/${created2.json.item.id}/send`, { message: 'Chị Vân ơi xem giúp em nhé' })
    assert.equal(sent2.json.ok, true)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].url, HOME)
    assert.equal(calls[1].target, 'Chị Vân')
    assert.equal(calls[1].handle, 'van')
    assert.equal(sent2.json.item.sentTo, 'Chị Vân')

    // Failed send must keep escalation pending and not overwrite answer.
    const created3 = await api('POST', '/api/escalations', {
      fromRole: 'DEV',
      taskCode: 'TASK-57',
      title: 'Gửi lỗi',
      question: 'Thử lỗi',
      draftMessage: 'MOCK_FAIL thử lỗi',
      askWho: 'Anh Tâm'
    })
    const failed = await api('POST', `/api/escalations/${created3.json.item.id}/send`, {
      message: 'MOCK_FAIL thử lỗi',
      contactId: 'tam-nguyen'
    })
    assert.equal(failed.json.ok, false)
    assert.match(failed.json.error, /mock send failed/)
    const after = await api('GET', '/api/escalations')
    const stillPending = after.json.items.find((x) => x.id === created3.json.item.id)
    assert.equal(stillPending.status, 'pending')
    assert.equal(stillPending.answer, '')
  } finally {
    await new Promise((resolve) => started.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('POST /api/escalations/:id/generate-draft learns voice samples from Discord channels and DELETE removes card', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-esc-gen-'))
  const capturedPrompts = []
  const watchMap = new Map([
    ['tam-nguyen', {
      state: 'live',
      title: 'Anh Tâm',
      messages: [
        { author: 'dagkien', text: 'Anh ơi check giúp em API /auth/me trả field nào ạ?' },
        { author: 'Anh Tâm', text: 'Để anh xem lại schema rồi báo em nhé' }
      ]
    }],
    ['chi-van', {
      state: 'live',
      title: 'Chị Vân',
      messages: [
        { author: 'dagkien', text: 'Chị ơi case này em tách 1. UI 2. API để dễ test nha' }
      ]
    }]
  ])
  const started = await startServer({
    port: 0,
    userDataDir: dir,
    headless: {
      getDiscordWatch: (key) => watchMap.get(key) || null,
      readDiscord: async ({ target }) => ({
        ok: true,
        messages: watchMap.get(target === 'Anh Tâm' ? 'tam-nguyen' : 'chi-van')?.messages || []
      })
    },
    aiTextRunner: async ({ prompt }) => {
      capturedPrompts.push(prompt)
      return {
        code: 0,
        text: 'Anh Tâm ơi, check giúp em 2 ý này cho TASK-27 nhé:\n1. Tên field cờ bypass Stripe trong response là gì?\n2. API nào đang trả về field này ạ?'
      }
    }
  })
  try {
    const page = await (await fetch(`${started.url}/`)).text()
    const token = page.match(/name="scalvis-token" content="([^"]+)"/)?.[1] || ''
    const headers = { 'Content-Type': 'application/json', 'X-Scalvis-Token': token }
    const api = async (method, p, body) => {
      const r = await fetch(`${started.url}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
      return { status: r.status, json: await r.json() }
    }

    await api('POST', '/api/config', {
      myIdentity: 'dagkien',
      contacts: CONTACTS
    })
    const created = await api('POST', '/api/escalations', {
      fromRole: 'DEV',
      taskCode: 'TASK-27',
      title: 'Xác nhận tên field & API trả về cờ bypass Stripe',
      question: '(1) Tên field chính xác là gì? (2) Trả về ở API nào?',
      askWho: 'Anh Tâm'
    })
    const escId = created.json.item.id

    const gen = await api('POST', `/api/escalations/${escId}/generate-draft`, {
      contactId: 'tam-nguyen'
    })
    assert.equal(gen.status, 200)
    assert.equal(gen.json.ok, true)
    assert.equal(gen.json.recipientName, 'Anh Tâm')
    assert.equal(gen.json.contactId, 'tam-nguyen')
    assert.ok(gen.json.samplesUsed >= 2, 'should collect voice samples across target + other channels')
    assert.match(gen.json.draft, /Anh Tâm ơi/)
    assert.equal(capturedPrompts.length, 1)
    assert.match(capturedPrompts[0], /Anh ơi check giúp em API \/auth\/me/)
    assert.match(capturedPrompts[0], /Chị ơi case này em tách/)
    assert.match(capturedPrompts[0], /Định dạng theo độ phức tạp/)

    // Direct helper test with empty channels
    const emptySamples = await collectEscalationVoiceSamples({ config: { contacts: [] }, esc: created.json.item })
    assert.equal(emptySamples.totalSamples, 0)
    const fallbackPrompt = buildEscalationDraftPrompt({ esc: created.json.item, recipientLabel: 'Anh Tâm', samples: emptySamples })
    assert.match(fallbackPrompt, /TASK-27/)

    // Delete escalation via DELETE endpoint
    const del = await api('DELETE', `/api/escalations/${escId}`)
    assert.equal(del.status, 200)
    assert.equal(del.json.ok, true)
    const after = await api('GET', '/api/escalations')
    assert.equal(after.json.items.some((x) => x.id === escId), false)
  } finally {
    await new Promise((resolve) => started.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
