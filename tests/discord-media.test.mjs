import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cacheDiscordImages, discordMediaFileName, isDiscordMediaFile, isDiscordMediaUrl } from '../discord-media.mjs'
import { normalizeDiscordMessage } from '../discord-bot.mjs'

const CDN = 'https://cdn.discordapp.com/attachments/1/2/shot.png?ex=a&is=b&hm=c'
const MEDIA = 'https://media.discordapp.net/attachments/1/2/shot.png?ex=a&is=b&hm=c&width=400&format=webp'

const pngFetch = (calls) => async (url) => {
  calls.push(url)
  return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } })
}

test('only https Discord attachment URLs are accepted', () => {
  assert.ok(isDiscordMediaUrl(CDN))
  assert.ok(isDiscordMediaUrl(MEDIA))
  assert.ok(!isDiscordMediaUrl('http://cdn.discordapp.com/attachments/1/2/a.png'))
  assert.ok(!isDiscordMediaUrl('https://evil.example/attachments/1/2/a.png'))
  assert.ok(!isDiscordMediaUrl('https://cdn.discordapp.com/avatars/1/a.png'))
  assert.ok(!isDiscordMediaUrl('http://127.0.0.1:4888/api/config'))
})

test('cdn and media links of one attachment share a cache file name', () => {
  assert.equal(discordMediaFileName(CDN), discordMediaFileName(MEDIA))
  assert.ok(isDiscordMediaFile(discordMediaFileName(CDN)))
  assert.ok(!isDiscordMediaFile('../config.json'))
})

test('images are downloaded once and exposed as path + previewUrl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-media-'))
  const calls = []
  const msgs = [{ text: 'xem ảnh', images: [CDN, 'https://evil.example/x.png'] }, { text: 'no image' }]
  await cacheDiscordImages(msgs, dir, { fetchImpl: pngFetch(calls) })
  assert.equal(calls.length, 1)
  assert.equal(msgs[0].images.length, 1)
  assert.ok(fs.existsSync(msgs[0].images[0].path))
  assert.match(msgs[0].images[0].previewUrl, /^\/api\/media\/discord\/[a-f0-9]{32}\.png$/)

  const again = [{ images: [MEDIA] }]
  await cacheDiscordImages(again, dir, { fetchImpl: pngFetch(calls) })
  assert.equal(calls.length, 1, 'cached file is reused')
  assert.equal(again[0].images[0].path, msgs[0].images[0].path)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('failed or non-image downloads keep only the url', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-media-'))
  const msgs = [{ images: [CDN] }]
  await cacheDiscordImages(msgs, dir, { fetchImpl: async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }) })
  assert.deepEqual(msgs[0].images, [{ url: CDN }])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('bot messages expose image attachments', () => {
  const m = normalizeDiscordMessage({
    id: '9',
    content: 'hiển thị join via',
    author: { username: 'van' },
    attachments: [
      { filename: 'shot.png', content_type: 'image/png', url: CDN },
      { filename: 'spec.pdf', content_type: 'application/pdf', url: 'https://cdn.discordapp.com/attachments/1/2/spec.pdf' }
    ]
  })
  assert.deepEqual(m.images, [CDN])
})
