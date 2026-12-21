import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const DISCORD_MEDIA_ROUTE = '/api/media/discord/'
const MAX_BYTES = 10 * 1024 * 1024
const FILE_RE = /^[a-f0-9]{32}\.(png|jpe?g|gif|webp)$/

export function isDiscordMediaUrl(raw) {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' &&
      /^(cdn\.discordapp\.com|media\.discordapp\.net)$/.test(u.hostname) &&
      /^\/(ephemeral-)?attachments\//.test(u.pathname)
  } catch {
    return false
  }
}

// Same attachment via cdn/media hosts or with different signed query params maps to one file.
export function discordMediaFileName(raw) {
  const u = new URL(raw)
  const ext = (u.pathname.match(/\.(png|jpe?g|gif|webp)$/i)?.[1] || 'png').toLowerCase()
  return `${crypto.createHash('sha256').update(u.pathname).digest('hex').slice(0, 32)}.${ext}`
}

export function isDiscordMediaFile(name) {
  return FILE_RE.test(String(name || ''))
}

export function mediaMime(name) {
  const ext = path.extname(name).toLowerCase()
  return ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : 'image/png'
}

async function download(url, dest, fetchImpl) {
  const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  if (!/^image\//.test(res.headers.get('content-type') || '')) throw new Error('not an image')
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > MAX_BYTES) throw new Error('image too large')
  const tmp = `${dest}.${process.pid}.tmp`
  fs.writeFileSync(tmp, buf)
  fs.renameSync(tmp, dest)
}

// Replaces each message's `images: [url]` with `[{ url, path, previewUrl }]`, downloading into `dir` once.
export async function cacheDiscordImages(messages, dir, { fetchImpl = fetch, maxImages = 12 } = {}) {
  const list = Array.isArray(messages) ? messages : []
  let budget = maxImages
  fs.mkdirSync(dir, { recursive: true })
  const jobs = []
  for (const m of [...list].reverse()) {
    const urls = (m.images || []).filter((u) => typeof u === 'string' && isDiscordMediaUrl(u))
    if (!urls.length) {
      if (m.images) m.images = []
      continue
    }
    m.images = urls.map((url) => {
      const name = discordMediaFileName(url)
      const entry = { url, path: path.join(dir, name), previewUrl: `${DISCORD_MEDIA_ROUTE}${name}` }
      if (fs.existsSync(entry.path)) return entry
      if (budget <= 0) return { url }
      budget -= 1
      jobs.push(download(url, entry.path, fetchImpl).then(() => entry, () => {
        delete entry.path
        delete entry.previewUrl
      }))
      return entry
    })
  }
  await Promise.all(jobs)
  return list
}
