import fs from 'node:fs'
import path from 'node:path'
import * as webpush from 'web-push'

const STORE_FILENAME = 'web-push.json'
// Apple APNs (web.push.apple.com) rejects reserved TLDs like .local with 403 BadJwtToken.
const VAPID_SUBJECT = 'mailto:admin@scalably.io'

function storePathFor(dataDir) {
  return path.join(dataDir, STORE_FILENAME)
}

function readPushStore(dataDir) {
  const file = storePathFor(dataDir)
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      return {
        vapid: parsed?.vapid?.publicKey && parsed?.vapid?.privateKey ? parsed.vapid : null,
        subscriptions: Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : []
      }
    }
  } catch { }
  return { vapid: null, subscriptions: [] }
}

function writePushStore(dataDir, store) {
  fs.mkdirSync(dataDir, { recursive: true })
  const file = storePathFor(dataDir)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return store
}

export function ensureVapidKeys(dataDir) {
  const store = readPushStore(dataDir)
  if (store.vapid?.publicKey && store.vapid?.privateKey) {
    return store.vapid
  }
  const keys = webpush.generateVAPIDKeys()
  store.vapid = {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    createdAt: new Date().toISOString()
  }
  writePushStore(dataDir, store)
  return store.vapid
}

export function getPushStatus(dataDir) {
  const vapid = ensureVapidKeys(dataDir)
  const store = readPushStore(dataDir)
  return {
    ok: true,
    publicKey: vapid.publicKey,
    subscriptionCount: store.subscriptions.length
  }
}

export function savePushSubscription(dataDir, subscription, meta = {}) {
  const endpoint = String(subscription?.endpoint || '').trim()
  const p256dh = String(subscription?.keys?.p256dh || '').trim()
  const auth = String(subscription?.keys?.auth || '').trim()
  if (!endpoint || !p256dh || !auth) {
    return { ok: false, error: 'Invalid push subscription (missing endpoint or keys).' }
  }
  ensureVapidKeys(dataDir)
  const store = readPushStore(dataDir)
  const now = new Date().toISOString()
  const nextEntry = {
    endpoint,
    keys: { p256dh, auth },
    expirationTime: subscription.expirationTime ?? null,
    userAgent: String(meta.userAgent || '').slice(0, 180),
    updatedAt: now
  }
  const idx = store.subscriptions.findIndex((s) => s.endpoint === endpoint)
  if (idx >= 0) {
    store.subscriptions[idx] = { ...store.subscriptions[idx], ...nextEntry }
  } else {
    store.subscriptions.push({ ...nextEntry, createdAt: now })
  }
  writePushStore(dataDir, store)
  return { ok: true, subscriptionCount: store.subscriptions.length }
}

export function removePushSubscription(dataDir, endpoint) {
  const ep = String(endpoint || '').trim()
  const store = readPushStore(dataDir)
  const before = store.subscriptions.length
  if (ep) {
    store.subscriptions = store.subscriptions.filter((s) => s.endpoint !== ep)
  }
  if (store.subscriptions.length !== before) {
    writePushStore(dataDir, store)
  }
  return { ok: true, removed: before - store.subscriptions.length, subscriptionCount: store.subscriptions.length }
}

export async function sendWebPushToAll(dataDir, payload = {}, opts = {}) {
  try {
    const store = readPushStore(dataDir)
    if (!store.vapid?.publicKey || !store.vapid?.privateKey || !store.subscriptions.length) {
      return { ok: true, sent: 0, failed: 0, pruned: 0 }
    }
    const sender = opts.sendFn || ((sub, body, options) => webpush.sendNotification(sub, body, options))
    const vapidDetails = {
      subject: VAPID_SUBJECT,
      publicKey: store.vapid.publicKey,
      privateKey: store.vapid.privateKey
    }
    const message = JSON.stringify({
      title: String(payload.title || 'SCALVIS').slice(0, 100),
      body: String(payload.body || '').slice(0, 220),
      tag: String(payload.tag || 'scalvis-push').slice(0, 80),
      url: String(payload.url || '/m'),
      kind: String(payload.kind || 'general'),
      ts: Date.now()
    })
    let sent = 0
    let failed = 0
    let lastError = ''
    const deadEndpoints = new Set()
    await Promise.all(
      store.subscriptions.map(async (sub) => {
        try {
          await sender(
            { endpoint: sub.endpoint, keys: sub.keys, expirationTime: sub.expirationTime ?? null },
            message,
            { vapidDetails, TTL: 3600, urgency: 'high' }
          )
          sent++
        } catch (err) {
          failed++
          const status = Number(err?.statusCode || err?.status || 0)
          if (!lastError) {
            const detail = String(err?.body || err?.message || '').trim()
            lastError = status ? `HTTP ${status}${detail ? `: ${detail}` : ''}` : detail
          }
          if (status === 404 || status === 410) {
            deadEndpoints.add(sub.endpoint)
          }
        }
      })
    )
    if (deadEndpoints.size > 0) {
      const latest = readPushStore(dataDir)
      latest.subscriptions = latest.subscriptions.filter((s) => !deadEndpoints.has(s.endpoint))
      writePushStore(dataDir, latest)
    }
    return { ok: true, sent, failed, pruned: deadEndpoints.size, ...(lastError ? { lastError } : {}) }
  } catch (err) {
    return { ok: false, sent: 0, failed: 0, pruned: 0, error: err?.message || String(err) }
  }
}
