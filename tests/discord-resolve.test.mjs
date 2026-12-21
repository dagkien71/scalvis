import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveDiscordRequest } from '../server.mjs'

const HOME = 'https://discord.com/channels/@me'
const config = {
  contacts: [
    { id: 'tam-nguyen', name: 'Anh Tâm', handle: 'TamNguyen', url: 'https://discord.com/channels/@me/1387276819190775969' },
    { id: 'chi-van', name: 'Chị Vân', handle: 'van', url: HOME },
    { id: 'dev3-channel', name: '#scalably-dev3', handle: 'Channel', url: HOME }
  ]
}

test('contactId fills target and handle for a generic @me contact', () => {
  const r = resolveDiscordRequest(config, { contactId: 'dev3-channel' })
  assert.equal(r.contact.id, 'dev3-channel')
  assert.equal(r.url, HOME)
  assert.equal(r.target, '#scalably-dev3')
  assert.equal(r.handle, 'Channel')
})

test('a bare @me url with a channel name resolves the contact', () => {
  const r = resolveDiscordRequest(config, { url: HOME, target: 'scalably-dev3' })
  assert.equal(r.contact.id, 'dev3-channel')
  assert.equal(r.target, 'scalably-dev3')
})

test('contact with a direct url uses it even when caller sends @me', () => {
  const r = resolveDiscordRequest(config, { url: HOME, contactId: 'tam-nguyen' })
  assert.equal(r.url, 'https://discord.com/channels/@me/1387276819190775969')
})

test('handle "Channel" never matches a contact by itself', () => {
  const r = resolveDiscordRequest(config, { url: HOME, handle: 'Channel' })
  assert.equal(r.contact, undefined)
  assert.equal(r.target, '')
})

test('an explicit direct url is kept as-is', () => {
  const direct = 'https://discord.com/channels/111/222'
  const r = resolveDiscordRequest(config, { url: direct, target: '#scalably-dev3' })
  assert.equal(r.url, direct)
  assert.equal(r.contact.id, 'dev3-channel')
})
