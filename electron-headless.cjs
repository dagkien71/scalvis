const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, session, safeStorage } = require('electron')

const PARTITION = 'persist:scalvis-agent'

let workerWin = null
let latestPaintImg = null
let jobQueue = Promise.resolve()
let verifyInFlight = null
let discordKeepAliveTimer = null
const keepAliveState = {
  enabled: true,
  intervalHours: 6,
  lastPingAt: '',
  lastOk: null,
  lastError: ''
}
const openLoginWins = new Set()

function getVaultFilePath() {
  return path.join(app.getPath('userData'), 'vault.json')
}

function readRawVault() {
  try {
    const raw = JSON.parse(fs.readFileSync(getVaultFilePath(), 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function writeRawVault(data) {
  fs.mkdirSync(path.dirname(getVaultFilePath()), { recursive: true })
  fs.writeFileSync(getVaultFilePath(), JSON.stringify(data, null, 2), 'utf8')
}

function encryptSecret(plain) {
  const s = String(plain || '')
  if (!s) return ''
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
    throw new Error('Windows safeStorage encryption is not available on this system')
  }
  return safeStorage.encryptString(s).toString('base64')
}

function decryptSecret(b64) {
  if (!b64 || !safeStorage || !safeStorage.isEncryptionAvailable()) return ''
  try {
    return safeStorage.decryptString(Buffer.from(String(b64), 'base64'))
  } catch {
    return ''
  }
}

function readVaultSecret(service) {
  const raw = readRawVault()
  const entry = raw[service]
  if (!entry || typeof entry !== 'object') return null
  if (service === 'figma') {
    const token = decryptSecret(entry.tokenEnc)
    return token ? { token } : null
  }
  const email = decryptSecret(entry.emailEnc) || String(entry.emailPlain || '')
  const password = decryptSecret(entry.passwordEnc)
  return email && password ? { email, password } : null
}

function maskEmail(email) {
  const s = String(email || '').trim()
  const at = s.indexOf('@')
  if (at <= 1) return s ? '***' : ''
  return `${s.slice(0, Math.min(3, at))}***${s.slice(at)}`
}

function getVaultStatus() {
  const raw = readRawVault()
  const supported = Boolean(safeStorage && safeStorage.isEncryptionAvailable())
  const mdSec = supported ? readVaultSecret('md') : null
  const stgSec = supported ? readVaultSecret('staging') : null
  const figSec = supported ? readVaultSecret('figma') : null
  return {
    supported,
    md: {
      configured: Boolean(mdSec?.email && mdSec?.password),
      email: mdSec?.email ? maskEmail(mdSec.email) : ''
    },
    staging: {
      configured: Boolean(stgSec?.email && stgSec?.password),
      email: stgSec?.email ? maskEmail(stgSec.email) : ''
    },
    figma: {
      configured: Boolean(figSec?.token),
      tokenHint: figSec?.token ? `${figSec.token.slice(0, 6)}…${figSec.token.slice(-4)}` : ''
    },
    keepAlive: { ...keepAliveState },
    updatedAt: raw.updatedAt || ''
  }
}

function saveVaultEntry({ service, email = '', password = '', token = '', clear = false }) {
  const svc = String(service || '').trim().toLowerCase()
  if (!['md', 'staging', 'figma'].includes(svc)) {
    return { ok: false, error: 'Unsupported vault service (use md, staging, or figma)' }
  }
  const raw = readRawVault()
  if (clear) {
    delete raw[svc]
    raw.updatedAt = new Date().toISOString()
    writeRawVault(raw)
    return { ok: true, vault: getVaultStatus() }
  }
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
    return { ok: false, error: 'safeStorage encryption is unavailable on this machine' }
  }
  if (svc === 'figma') {
    const cleanTok = String(token || '').trim()
    if (!cleanTok) return { ok: false, error: 'Figma Personal Access Token is required' }
    raw.figma = { tokenEnc: encryptSecret(cleanTok), savedAt: new Date().toISOString() }
    setAuthFlag('figma', true)
  } else {
    const cleanEmail = String(email || '').trim()
    const cleanPass = String(password || '')
    if (!cleanEmail || !cleanPass) {
      return { ok: false, error: 'Email and password are required' }
    }
    raw[svc] = {
      emailEnc: encryptSecret(cleanEmail),
      passwordEnc: encryptSecret(cleanPass),
      savedAt: new Date().toISOString()
    }
  }
  raw.updatedAt = new Date().toISOString()
  writeRawVault(raw)
  return { ok: true, vault: getVaultStatus() }
}

async function tryAutoLoginInWindow(win, service, targetUrl) {
  const creds = readVaultSecret(service)
  if (!creds?.email || !creds?.password) return { ok: false, reason: 'no-credentials' }
  try {
    const probe = await win.webContents.executeJavaScript(`(() => {
      const txt = (document.body?.innerText || '').toLowerCase();
      const hasCaptcha = Boolean(
        document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], [class*="captcha" i], #cf-turnstile') ||
        /verify you are human|captcha|i am human/i.test(txt)
      );
      if (hasCaptcha) return { blocked: 'captcha' };
      const hasOtp = Boolean(
        document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i], input[name*="2fa" i]')
      );
      if (hasOtp) return { blocked: '2fa' };
      const passInput = document.querySelector('input[type="password"]');
      const emailInput =
        document.querySelector('input[type="email"], input[name*="email" i], input[name*="user" i], input[autocomplete="username"], input[placeholder*="email" i]') ||
        [...document.querySelectorAll('input[type="text"], input:not([type])')].find((el) => el !== passInput && el.offsetParent !== null);
      if (!emailInput || !passInput) return { ok: false, reason: 'inputs-not-found' };
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      const setVal = (el, val) => {
        el.focus();
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      setVal(emailInput, ${JSON.stringify(creds.email)});
      setVal(passInput, ${JSON.stringify(creds.password)});
      const form = passInput.closest('form') || emailInput.closest('form');
      const submitBtn =
        (form && form.querySelector('button[type="submit"], input[type="submit"]')) ||
        [...document.querySelectorAll('button')].find((b) => /sign in|log in|đăng nhập|login|submit/i.test((b.innerText || b.textContent || '').trim()));
      if (submitBtn) {
        submitBtn.click();
        return { ok: true, method: 'button' };
      }
      if (form) {
        form.requestSubmit ? form.requestSubmit() : form.submit();
        return { ok: true, method: 'form' };
      }
      return { ok: false, reason: 'submit-not-found' };
    })()`, true)

    if (probe?.blocked) return { ok: false, blocked: probe.blocked }
    if (!probe?.ok) return { ok: false, reason: probe?.reason || 'fill-failed' }

    // Wait up to 9s for login redirect / password field to disappear
    for (let i = 0; i < 18; i++) {
      await sleep(500)
      const done = await win.webContents.executeJavaScript(`(() => {
        const href = location.href.toLowerCase();
        const hasPass = Boolean(document.querySelector('input[type="password"]'));
        const hasOtp = Boolean(document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="2fa" i]'));
        if (hasOtp) return { blocked: '2fa' };
        return { loggedIn: !href.includes('/login') && !hasPass, url: location.href };
      })()`, true).catch(() => null)
      if (done?.blocked) return { ok: false, blocked: done.blocked }
      if (done?.loggedIn) {
        if (targetUrl && !win.webContents.getURL().includes(targetUrl.split('#')[1] || targetUrl.split('?')[0])) {
          await navigateWorker(win, targetUrl, 15000)
        }
        return { ok: true }
      }
    }
    return { ok: false, reason: 'login-timeout' }
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) }
  }
}

function parseFigmaUrl(rawUrl) {
  const s = String(rawUrl || '').trim()
  const fileMatch = s.match(/figma\.com\/(?:design|file)\/([a-zA-Z0-9]+)(?:\/branch\/([a-zA-Z0-9]+))?/i)
  if (!fileMatch) return null
  const fileKey = fileMatch[1]
  const branchKey = fileMatch[2] || ''
  let nodeId = ''
  try {
    const u = new URL(s)
    const rawNode = u.searchParams.get('node-id') || ''
    if (rawNode) nodeId = decodeURIComponent(rawNode).replace(/-/g, ':')
  } catch {}
  return { fileKey, branchKey, effectiveKey: branchKey || fileKey, nodeId }
}

function normalizeFigmaComparableUrl(rawUrl) {
  const parsed = parseFigmaUrl(rawUrl)
  if (parsed) {
    return `${parsed.effectiveKey}:${parsed.nodeId || 'root'}`
  }
  try {
    const u = new URL(String(rawUrl || '').trim())
    for (const k of ['t', 'm', 'mode', 'fuid', 'node_id']) u.searchParams.delete(k)
    return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`
  } catch {
    return String(rawUrl || '').trim()
  }
}

let figmaApiBlockedUntil = 0

async function fetchFigmaWithRetry(fetchImpl, targetUrl, headers, sleepImpl = sleep, maxRetries = 2, trackCooldown = false) {
  let lastErr = null
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const opts = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? { headers, signal: AbortSignal.timeout(45000) }
        : { headers }
      const res = await fetchImpl(targetUrl, opts)
      if (res.status === 429 && trackCooldown) {
        const ra = Number(res.headers?.get?.('retry-after') || 0)
        const cooldownMs = ra > 0 ? Math.min(15 * 60 * 1000, Math.max(60 * 1000, ra * 1000)) : 90 * 1000
        figmaApiBlockedUntil = Math.max(figmaApiBlockedUntil, Date.now() + cooldownMs)
      }
      const retryable = res.status === 429 || (res.status >= 500 && res.status <= 504)
      if (retryable && attempt < maxRetries) {
        const ra = Number(res.headers?.get?.('retry-after') || 0)
        // If Figma demands a long cooldown (>15s) or rate-limit tracking already engaged, return 429 immediately
        if (res.status === 429 && (ra > 15 || trackCooldown)) return res
        const waitMs = ra > 0 ? Math.min(12000, Math.max(800, ra * 1000)) : 1200 * (attempt + 1)
        await sleepImpl(waitMs)
        continue
      }
      return res
    } catch (err) {
      lastErr = err
      if (attempt < maxRetries) {
        await sleepImpl(1000 * (attempt + 1))
        continue
      }
    }
  }
  throw lastErr || new Error('Figma API request failed')
}

function extractChildScreenFrames(children, url, parsed, maxItems = 8) {
  const out = []
  const seen = new Set()
  const SCREEN_TYPES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET'])
  const visit = (nodes, depth) => {
    if (!Array.isArray(nodes) || depth > 2 || out.length >= maxItems) return
    for (const c of nodes) {
      if (!c || c.visible === false || out.length >= maxItems) continue
      const cType = String(c.type || '')
      const cId = String(c.id || '')
      const cName = String(c.name || '').trim()
      const w = Math.round(Number(c.absoluteBoundingBox?.width || 0))
      const h = Math.round(Number(c.absoluteBoundingBox?.height || 0))
      if (SCREEN_TYPES.has(cType) && cId && cName && w >= 200 && h >= 180 && w <= 2800 && h <= 2800) {
        if (!seen.has(cId)) {
          seen.add(cId)
          out.push({
            nodeId: cId,
            name: cName,
            width: w,
            height: h,
            url: buildFigmaNodeUrl(url, parsed, cId)
          })
        }
      } else if (Array.isArray(c.children) && depth < 2) {
        visit(c.children, depth + 1)
      }
    }
  }
  visit(children, 0)
  return out
}

function classifyFigmaNode({ nodeType = '', width = 0, height = 0, children = [], url = '', parsed = null, skipOverview = false } = {}) {
  const type = String(nodeType || '').trim()
  const w = Math.round(Number(width) || 0)
  const h = Math.round(Number(height) || 0)
  const childFrames = extractChildScreenFrames(children, url, parsed)
  const isCanvasOrDoc = type === 'CANVAS' || type === 'DOCUMENT'
  const isMegaBounds = w > 3000 || h > 3000 || ((w > 2200 || h > 2200) && childFrames.length >= 2)
  const isSectionOverview = type === 'SECTION' && (skipOverview || isMegaBounds || childFrames.length >= 2)
  const isMegaContainer = (type === 'FRAME' || type === 'GROUP') && isMegaBounds
  const isTooZoomedOut = Boolean(isCanvasOrDoc || isSectionOverview || isMegaContainer)
  const isOverview = Boolean(skipOverview && isTooZoomedOut)
  const isSubElement =
    ['TEXT', 'VECTOR', 'LINE', 'RECTANGLE', 'ELLIPSE', 'POLYGON', 'STAR', 'BOOLEAN_OPERATION'].includes(type) ||
    (w > 0 && h > 0 && w < 220 && h < 140)
  return {
    isOverview,
    isTooZoomedOut,
    isSubElement,
    dimensions: (w > 0 || h > 0) ? { width: w, height: h } : null,
    childFrames
  }
}

function lookupFigmaIndexNode(effectiveKey, nodeId, cacheDir = '') {
  if (!effectiveKey || !nodeId) return null
  const index = readCachedFigmaIndex(effectiveKey, FIGMA_INDEX_TTL_MS, cacheDir)
  if (!index) return null
  const pageHit = (index.pages || []).find((p) => p.id === nodeId)
  if (pageHit) {
    return {
      frameName: pageHit.name || '',
      nodeType: 'CANVAS',
      fileName: index.fileName || '',
      pageName: pageHit.name || '',
      sectionName: '',
      enclosingFrameId: '',
      enclosingFrameName: '',
      width: 0,
      height: 0
    }
  }
  const entry = (index.entries || []).find((e) => e.nodeId === nodeId)
  if (!entry) return null
  return {
    frameName: entry.name || entry.text || entry.frameName || '',
    nodeType: entry.type || '',
    fileName: index.fileName || '',
    pageName: entry.pageName || '',
    sectionName: entry.sectionName || '',
    enclosingFrameId: entry.frameId && entry.frameId !== nodeId ? entry.frameId : '',
    enclosingFrameName: entry.frameId && entry.frameId !== nodeId ? (entry.frameName || '') : '',
    width: Number(entry.width || 0),
    height: Number(entry.height || 0)
  }
}

function buildNodeMetaPayload({ url, parsed, nodeDoc = null, fileName = '', indexHit = null, skipOverview = false }) {
  const frameName = String(nodeDoc?.name || indexHit?.frameName || '').trim()
  const nodeType = String(nodeDoc?.type || indexHit?.nodeType || '').trim()
  const resolvedFile = String(fileName || indexHit?.fileName || '').trim()
  const w = Number(nodeDoc?.absoluteBoundingBox?.width || indexHit?.width || 0)
  const h = Number(nodeDoc?.absoluteBoundingBox?.height || indexHit?.height || 0)
  const cls = classifyFigmaNode({
    nodeType,
    width: w,
    height: h,
    children: nodeDoc?.children || [],
    url,
    parsed,
    skipOverview
  })
  const enclosingFrameId = indexHit?.enclosingFrameId || ''
  const enclosingFrameName = indexHit?.enclosingFrameName || ''
  const suggestedUrl = cls.isSubElement && enclosingFrameId
    ? buildFigmaNodeUrl(url, parsed, enclosingFrameId)
    : (cls.childFrames.length === 1 ? cls.childFrames[0].url : '')
  return {
    frameName,
    nodeType,
    fileName: resolvedFile,
    ...(indexHit?.pageName ? { pageName: indexHit.pageName } : {}),
    ...(enclosingFrameId ? { enclosingFrameId } : {}),
    ...(enclosingFrameName ? { enclosingFrameName } : {}),
    ...(suggestedUrl ? { suggestedUrl } : {}),
    ...(cls.dimensions ? { dimensions: cls.dimensions } : {}),
    ...(cls.childFrames.length ? { childFrames: cls.childFrames } : {}),
    ...(cls.isSubElement ? { isSubElement: true } : {}),
    ...(cls.isTooZoomedOut ? { isTooZoomedOut: true } : {}),
    isOverview: cls.isOverview
  }
}

async function captureFigmaViaApi({ url, outPath = '', skipOverview = false }, deps = {}) {
  const fetchImpl = deps.fetch || fetch
  const trackCooldown = !deps.fetch
  const sleepImpl = deps.sleep || sleep
  const cacheDir = deps.cacheDir || ''
  const sec = deps.token ? { token: deps.token } : readVaultSecret('figma')
  if (!sec?.token) return null
  const parsed = parseFigmaUrl(url)
  if (!parsed?.effectiveKey || !parsed?.nodeId) return null
  const indexHit = lookupFigmaIndexNode(parsed.effectiveKey, parsed.nodeId, cacheDir)
  if (trackCooldown && Date.now() < figmaApiBlockedUntil) {
    const cachedOnly = indexHit
      ? buildNodeMetaPayload({ url, parsed, indexHit, skipOverview })
      : null
    const { isOverview: cachedOv, ...cleanCached } = cachedOnly || {}
    if (cachedOv) {
      return {
        ok: false,
        via: 'figma-cache',
        isOverview: true,
        needsLogin: false,
        ...cleanCached,
        nodeId: parsed.nodeId,
        fileKey: parsed.fileKey,
        branchKey: parsed.branchKey,
        apiStatus: 429,
        error: `Figma node ${parsed.nodeId} (${cleanCached.frameName || cleanCached.nodeType || 'overview'}) is an overview/oversized container.`
      }
    }
    return {
      ok: false,
      apiStatus: 429,
      error: 'Figma API HTTP 429 (cooldown active)',
      ...cleanCached,
      nodeId: parsed.nodeId,
      fileKey: parsed.fileKey,
      branchKey: parsed.branchKey
    }
  }
  try {
    const keyEnc = encodeURIComponent(parsed.effectiveKey)
    const nodeEnc = encodeURIComponent(parsed.nodeId)
    const nodesApiUrl = `https://api.figma.com/v1/files/${keyEnc}/nodes?ids=${nodeEnc}&depth=2`
    const headers = { 'X-Figma-Token': sec.token }

    // Fetch lightweight node metadata first so overviews skip render & we avoid simultaneous API burst
    let nodeInfo = null
    let nodesStatus = 0
    try {
      const nodesRes = await fetchFigmaWithRetry(fetchImpl, nodesApiUrl, headers, sleepImpl, 2, trackCooldown)
      nodesStatus = nodesRes.status
      if (nodesRes.status === 401 || nodesRes.status === 403 || nodesRes.status === 404) {
        return { ok: false, apiStatus: nodesRes.status, error: `Figma API HTTP ${nodesRes.status}` }
      }
      if (nodesRes.ok) nodeInfo = await nodesRes.json().catch(() => null)
    } catch {}

    const nodeEntry = nodeInfo?.nodes?.[parsed.nodeId] || Object.values(nodeInfo?.nodes || {})[0] || null
    const nodeDoc = nodeEntry?.document || null
    const metaPayload = buildNodeMetaPayload({
      url,
      parsed,
      nodeDoc,
      fileName: nodeInfo?.name || '',
      indexHit,
      skipOverview
    })
    const { isOverview, ...cleanMeta } = metaPayload

    if (isOverview) {
      const dimTxt = cleanMeta.dimensions ? `, ${cleanMeta.dimensions.width}×${cleanMeta.dimensions.height}px` : ''
      return {
        ok: false,
        via: 'figma-api',
        isOverview: true,
        needsLogin: false,
        ...cleanMeta,
        nodeId: parsed.nodeId,
        fileKey: parsed.fileKey,
        branchKey: parsed.branchKey,
        error: `Figma node ${parsed.nodeId} (${cleanMeta.frameName || cleanMeta.nodeType}${dimTxt}) is an overview/oversized container rather than a single screen frame.`
      }
    }

    if (trackCooldown && Date.now() < figmaApiBlockedUntil) {
      return {
        ok: false,
        apiStatus: 429,
        error: 'Figma API HTTP 429 (cooldown active)',
        ...cleanMeta,
        nodeId: parsed.nodeId,
        fileKey: parsed.fileKey,
        branchKey: parsed.branchKey
      }
    }

    // Try scale=2 first, then automatically fall back to scale=1 if heavy file render times out / fails
    let metaRes = null
    let meta = null
    let imageUrl = ''
    let usedScale = 2
    let lastError = ''
    let lastStatus = nodesStatus
    for (const scale of [2, 1]) {
      usedScale = scale
      const imgApiUrl = `https://api.figma.com/v1/images/${keyEnc}?ids=${nodeEnc}&format=png&scale=${scale}`
      try {
        metaRes = await fetchFigmaWithRetry(fetchImpl, imgApiUrl, headers, sleepImpl, 2, trackCooldown)
        lastStatus = metaRes.status
        if (!metaRes.ok) {
          lastError = `Figma API HTTP ${metaRes.status} (scale=${scale})`
          // Never hammer scale=1 after auth/not-found or 429 rate-limit!
          if (metaRes.status === 401 || metaRes.status === 403 || metaRes.status === 404 || metaRes.status === 429) break
          continue
        }
        meta = await metaRes.json().catch(() => null)
        imageUrl = meta?.images?.[parsed.nodeId] || Object.values(meta?.images || {}).find(Boolean) || ''
        if (imageUrl) break
        lastError = meta?.err || `Figma API did not return an image URL (scale=${scale})`
      } catch (err) {
        lastError = String(err?.message || err)
      }
    }

    if (!imageUrl) {
      return {
        ok: false,
        apiStatus: lastStatus || undefined,
        error: lastError || 'Figma API render failed',
        ...cleanMeta,
        nodeId: parsed.nodeId,
        fileKey: parsed.fileKey,
        branchKey: parsed.branchKey
      }
    }
    const imgRes = await fetchFigmaWithRetry(fetchImpl, imageUrl, {}, sleepImpl, 1)
    if (!imgRes.ok) {
      return {
        ok: false,
        apiStatus: imgRes.status,
        error: `Figma CDN download HTTP ${imgRes.status}`,
        ...cleanMeta,
        nodeId: parsed.nodeId,
        fileKey: parsed.fileKey,
        branchKey: parsed.branchKey
      }
    }
    const buf = Buffer.from(await imgRes.arrayBuffer())
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, buf)
    }
    if (!deps.skipAuthFlag) setAuthFlag('figma', true)
    return {
      ok: true,
      via: 'figma-api',
      scale: usedScale,
      needsLogin: false,
      title: cleanMeta.frameName ? `${cleanMeta.frameName} (${parsed.nodeId})` : `Figma (${parsed.nodeId})`,
      ...cleanMeta,
      nodeId: parsed.nodeId,
      fileKey: parsed.fileKey,
      branchKey: parsed.branchKey,
      effectiveKey: parsed.effectiveKey,
      url,
      anchor: `${cleanMeta.frameName || `Figma API ${usedScale}x`} (${parsed.nodeId})`,
      outPath,
      byteLength: buf.length
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

async function captureFigmaBatch(items = [], deps = {}) {
  const fetchImpl = deps.fetch || fetch
  const trackCooldown = !deps.fetch
  const sleepImpl = deps.sleep || sleep
  const cacheDir = deps.cacheDir || ''
  const headlessFallback = deps.captureFigma || captureFigma
  const sec = deps.token ? { token: deps.token } : readVaultSecret('figma')
  const list = Array.isArray(items) ? items : []
  const results = new Array(list.length).fill(null)
  const byFile = new Map()

  for (let i = 0; i < list.length; i++) {
    const it = list[i] || {}
    const parsed = parseFigmaUrl(it.url)
    if (!parsed?.effectiveKey || !parsed?.nodeId || !sec?.token) continue
    if (!byFile.has(parsed.effectiveKey)) byFile.set(parsed.effectiveKey, [])
    byFile.get(parsed.effectiveKey).push({ idx: i, item: it, parsed })
  }

  for (const [effectiveKey, group] of byFile.entries()) {
    const keyEnc = encodeURIComponent(effectiveKey)
    const headers = { 'X-Figma-Token': sec.token }
    const uniqueNodeIds = [...new Set(group.map((g) => g.parsed.nodeId))]
    const nodeDocs = new Map()
    let fileName = ''
    let nodesStatus = 0
    let rateLimited = trackCooldown && Date.now() < figmaApiBlockedUntil

    // Batch /nodes?ids=... in chunks of 20 (1 API call per Figma file)
    if (!rateLimited) {
      for (let c = 0; c < uniqueNodeIds.length; c += 20) {
        const chunk = uniqueNodeIds.slice(c, c + 20)
        const idsEnc = encodeURIComponent(chunk.join(','))
        const nodesApiUrl = `https://api.figma.com/v1/files/${keyEnc}/nodes?ids=${idsEnc}&depth=2`
        try {
          const res = await fetchFigmaWithRetry(fetchImpl, nodesApiUrl, headers, sleepImpl, 1, trackCooldown)
          nodesStatus = res.status
          if (res.status === 429) {
            rateLimited = true
            break
          }
          if (res.ok) {
            const json = await res.json().catch(() => null)
            if (json?.name) fileName = String(json.name).trim()
            for (const [nid, entry] of Object.entries(json?.nodes || {})) {
              if (entry?.document) nodeDocs.set(nid, entry.document)
            }
          }
        } catch {}
      }
    } else {
      nodesStatus = 429
    }

    const renderCandidates = []
    for (const entry of group) {
      const { idx, item, parsed } = entry
      const nodeDoc = nodeDocs.get(parsed.nodeId) || null
      const indexHit = lookupFigmaIndexNode(effectiveKey, parsed.nodeId, cacheDir)
      const metaPayload = buildNodeMetaPayload({
        url: item.url,
        parsed,
        nodeDoc,
        fileName,
        indexHit,
        skipOverview: Boolean(item.skipOverview)
      })
      entry.metaPayload = metaPayload
      const { isOverview, ...cleanMeta } = metaPayload
      if (isOverview) {
        // If autoResolve is on and API returned childFrames matching item's searchQueries, promote that exact child screen frame
        const queries = Array.isArray(item.searchQueries) ? item.searchQueries.map((q) => String(q || '').trim().toLowerCase()).filter(Boolean) : []
        const matchedChild = (item.autoResolve && queries.length && Array.isArray(cleanMeta.childFrames))
          ? cleanMeta.childFrames.find((cf) => {
            const nm = String(cf.name || '').toLowerCase()
            return queries.some((q) => nm.includes(q) || q.includes(nm))
          })
          : null
        if (matchedChild) {
          entry.resolvedChild = matchedChild
          entry.targetNodeId = matchedChild.nodeId
          entry.targetUrl = matchedChild.url
          entry.metaPayload = {
            ...metaPayload,
            isOverview: false,
            frameName: matchedChild.name,
            nodeType: 'FRAME',
            dimensions: { width: matchedChild.width, height: matchedChild.height },
            resolvedFromOverview: true,
            originalUrl: item.url,
            resolvedUrl: matchedChild.url,
            matchedQuery: matchedChild.name
          }
          renderCandidates.push(entry)
          continue
        }
        const dimTxt = cleanMeta.dimensions ? `, ${cleanMeta.dimensions.width}×${cleanMeta.dimensions.height}px` : ''
        results[idx] = {
          ok: false,
          via: 'figma-api',
          isOverview: true,
          needsLogin: false,
          ...cleanMeta,
          nodeId: parsed.nodeId,
          fileKey: parsed.fileKey,
          branchKey: parsed.branchKey,
          error: `Figma node ${parsed.nodeId} (${cleanMeta.frameName || cleanMeta.nodeType}${dimTxt}) is an overview/oversized container rather than a single screen frame.`
        }
      } else {
        entry.targetNodeId = parsed.nodeId
        entry.targetUrl = item.url
        renderCandidates.push(entry)
      }
    }

    const renderNodeIds = [...new Set(renderCandidates.map((e) => e.targetNodeId || e.parsed.nodeId))]
    const imageUrls = new Map()
    const usedScaleById = new Map()
    let lastError = rateLimited ? `Figma API HTTP ${nodesStatus || 429}` : ''
    let lastStatus = nodesStatus

    if (renderNodeIds.length > 0 && !rateLimited) {
      let pendingIds = [...renderNodeIds]
      for (const scale of [2, 1]) {
        if (!pendingIds.length) break
        const nextPending = []
        for (let c = 0; c < pendingIds.length; c += 20) {
          const chunk = pendingIds.slice(c, c + 20)
          const idsEnc = encodeURIComponent(chunk.join(','))
          const imgApiUrl = `https://api.figma.com/v1/images/${keyEnc}?ids=${idsEnc}&format=png&scale=${scale}`
          try {
            const metaRes = await fetchFigmaWithRetry(fetchImpl, imgApiUrl, headers, sleepImpl, 1, trackCooldown)
            lastStatus = metaRes.status
            if (!metaRes.ok) {
              lastError = `Figma API HTTP ${metaRes.status} (scale=${scale})`
              if (metaRes.status === 401 || metaRes.status === 403 || metaRes.status === 404 || metaRes.status === 429) {
                rateLimited = metaRes.status === 429
                nextPending.length = 0
                break
              }
              nextPending.push(...chunk)
              continue
            }
            const metaJson = await metaRes.json().catch(() => null)
            for (const nid of chunk) {
              const u = metaJson?.images?.[nid]
              if (u) {
                imageUrls.set(nid, u)
                usedScaleById.set(nid, scale)
              } else {
                nextPending.push(nid)
              }
            }
            if (metaJson?.err && !lastError) lastError = String(metaJson.err)
          } catch (err) {
            lastError = String(err?.message || err)
            nextPending.push(...chunk)
          }
        }
        pendingIds = nextPending
        if (rateLimited) break
      }
    }

    // Download CDN PNGs (does not count against Figma API rate limits)
    const bufCache = new Map()
    const uniqueCdnEntries = [...imageUrls.entries()]
    for (let c = 0; c < uniqueCdnEntries.length; c += 3) {
      const slice = uniqueCdnEntries.slice(c, c + 3)
      await Promise.all(slice.map(async ([nid, cdnUrl]) => {
        try {
          const imgRes = await fetchFigmaWithRetry(fetchImpl, cdnUrl, {}, sleepImpl, 1)
          if (imgRes.ok) {
            const buf = Buffer.from(await imgRes.arrayBuffer())
            if (buf.length > 0) bufCache.set(nid, buf)
          }
        } catch {}
      }))
    }

    for (const entry of renderCandidates) {
      const { idx, item, parsed, metaPayload } = entry
      const effNodeId = entry.targetNodeId || parsed.nodeId
      const effUrl = entry.targetUrl || item.url
      const { isOverview: _ov, ...cleanMeta } = metaPayload || {}
      const buf = bufCache.get(effNodeId)
      if (buf) {
        if (item.outPath) {
          fs.mkdirSync(path.dirname(item.outPath), { recursive: true })
          fs.writeFileSync(item.outPath, buf)
        }
        if (!deps.skipAuthFlag) setAuthFlag('figma', true)
        const usedScale = usedScaleById.get(effNodeId) || 2
        results[idx] = {
          ok: true,
          via: 'figma-api',
          scale: usedScale,
          needsLogin: false,
          title: cleanMeta.frameName ? `${cleanMeta.frameName} (${effNodeId})` : `Figma (${effNodeId})`,
          ...cleanMeta,
          nodeId: effNodeId,
          fileKey: parsed.fileKey,
          branchKey: parsed.branchKey,
          effectiveKey,
          url: effUrl,
          anchor: `${cleanMeta.frameName || `Figma API ${usedScale}x`} (${effNodeId})`,
          outPath: item.outPath || '',
          byteLength: buf.length
        }
      } else {
        entry.apiMetaFallback = {
          ...cleanMeta,
          ...(lastError ? { apiError: lastError, apiStatus: lastStatus || undefined } : {})
        }
      }
    }
  }

  // Group headless fallbacks by effectiveKey so we load each Figma file once instead of ping-ponging across files!
  const byItemIdx = new Map()
  for (const group of byFile.values()) {
    for (const e of group) byItemIdx.set(e.idx, e)
  }
  const pendingIndices = []
  for (let i = 0; i < list.length; i++) {
    if (!results[i]) pendingIndices.push(i)
  }
  pendingIndices.sort((a, b) => {
    const ka = parseFigmaUrl(list[a]?.url)?.effectiveKey || ''
    const kb = parseFigmaUrl(list[b]?.url)?.effectiveKey || ''
    return ka.localeCompare(kb)
  })
  const knownOverviewKeys = new Set()
  for (const i of pendingIndices) {
    const it = list[i] || {}
    const entry = byItemIdx.get(i)
    const preMeta = entry?.apiMetaFallback || null
    const skipApi = Boolean(sec?.token && entry)
    results[i] = await headlessFallback({
      url: entry?.targetUrl || it.url,
      outPath: it.outPath || '',
      zoom: it.zoom !== false,
      skipOverview: Boolean(it.skipOverview),
      autoResolve: Boolean(it.autoResolve),
      searchQueries: Array.isArray(it.searchQueries) ? it.searchQueries : [],
      _skipApi: skipApi,
      _preMeta: preMeta,
      _knownOverviewKeys: knownOverviewKeys
    }).catch((err) => ({
      ok: false,
      ...(preMeta || {}),
      error: String(err?.message || err)
    }))
  }
  return results
}

const FIGMA_INDEX_TTL_MS = 6 * 60 * 60 * 1000
const figmaIndexMemCache = new Map()

function getFigmaIndexCachePath(effectiveKey, cacheDir = '') {
  const baseDir = cacheDir || path.join(app.getPath('userData'), 'figma-cache')
  const safeKey = String(effectiveKey || '').replace(/[^a-zA-Z0-9_-]/g, '_')
  return path.join(baseDir, `figma-index-${safeKey}.json`)
}

function buildFigmaNodeUrl(rawUrl, parsed, nodeId) {
  const dashId = String(nodeId || '').replace(/:/g, '-')
  if (rawUrl) {
    try {
      const u = new URL(rawUrl)
      if (dashId) u.searchParams.set('node-id', dashId)
      else u.searchParams.delete('node-id')
      u.searchParams.delete('t')
      return u.toString()
    } catch {}
  }
  const base = parsed?.branchKey
    ? `https://www.figma.com/design/${parsed.fileKey}/branch/${parsed.branchKey}`
    : `https://www.figma.com/design/${parsed?.fileKey || ''}`
  return dashId ? `${base}?node-id=${encodeURIComponent(dashId)}` : base
}

function indexFigmaDocument(fileJson) {
  const doc = fileJson?.document
  const pages = []
  const entries = []
  if (!doc || !Array.isArray(doc.children)) {
    return { fileName: String(fileJson?.name || ''), lastModified: String(fileJson?.lastModified || ''), pages, entries }
  }
  const CONTAINER_TYPES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'SECTION'])
  const NAMED_TYPES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'SECTION', 'INSTANCE', 'GROUP'])

  for (const page of doc.children) {
    if (!page || page.visible === false) continue
    const pageId = String(page.id || '')
    const pageName = String(page.name || '').trim()
    pages.push({ id: pageId, name: pageName })

    const walk = (node, ctx) => {
      if (!node || node.visible === false) return
      const id = String(node.id || '')
      const type = String(node.type || '')
      const name = String(node.name || '').trim()
      const w = Math.round(Number(node.absoluteBoundingBox?.width || 0))
      const h = Math.round(Number(node.absoluteBoundingBox?.height || 0))
      const isFrameContainer = CONTAINER_TYPES.has(type) && type !== 'SECTION'
      const isOversizedFrame = isFrameContainer && (w > 2800 || h > 2800)
      const isTinyFrame = isFrameContainer && w > 0 && h > 0 && (w < 200 || h < 180)
      let nextFrameId = ctx.frameId
      let nextFrameName = ctx.frameName
      let nextFrameOversized = Boolean(ctx.frameOversized)
      if (isFrameContainer) {
        if (!ctx.frameId) {
          nextFrameId = id
          nextFrameName = name
          nextFrameOversized = isOversizedFrame
        } else if (ctx.frameOversized && !isOversizedFrame && !isTinyFrame) {
          // Prefer a screen-sized inner frame over an oversized column/board wrapper
          nextFrameId = id
          nextFrameName = name
          nextFrameOversized = false
        }
      }
      const nextCtx = {
        sectionId: type === 'SECTION' ? id : ctx.sectionId,
        sectionName: type === 'SECTION' ? name : ctx.sectionName,
        frameId: nextFrameId,
        frameName: nextFrameName,
        frameOversized: nextFrameOversized
      }

      if (type === 'TEXT') {
        const text = String(node.characters || '').replace(/\s+/g, ' ').trim()
        if (text) {
          entries.push({
            nodeId: id,
            type,
            name,
            text,
            width: w,
            height: h,
            pageId,
            pageName,
            sectionId: nextCtx.sectionId,
            sectionName: nextCtx.sectionName,
            frameId: nextCtx.frameId || nextCtx.sectionId || id,
            frameName: nextCtx.frameName || nextCtx.sectionName || name
          })
        }
      } else if (NAMED_TYPES.has(type) && name) {
        entries.push({
          nodeId: id,
          type,
          name,
          text: '',
          width: w,
          height: h,
          pageId,
          pageName,
          sectionId: nextCtx.sectionId,
          sectionName: nextCtx.sectionName,
          frameId: nextCtx.frameId || (type === 'SECTION' ? id : ''),
          frameName: nextCtx.frameName || (type === 'SECTION' ? name : '')
        })
      }

      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child, nextCtx)
      }
    }

    if (Array.isArray(page.children)) {
      for (const child of page.children) {
        walk(child, { sectionId: '', sectionName: '', frameId: '', frameName: '' })
      }
    }
  }

  return {
    fileName: String(fileJson?.name || ''),
    lastModified: String(fileJson?.lastModified || ''),
    indexedAt: Date.now(),
    pages,
    entries
  }
}

function readCachedFigmaIndex(effectiveKey, ttlMs = FIGMA_INDEX_TTL_MS, cacheDir = '') {
  const now = Date.now()
  const mem = figmaIndexMemCache.get(effectiveKey)
  if (mem && (now - Number(mem.indexedAt || 0)) < ttlMs) return mem
  try {
    const p = getFigmaIndexCachePath(effectiveKey, cacheDir)
    if (!fs.existsSync(p)) return null
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'))
    if (!raw || !Array.isArray(raw.entries)) return null
    if ((now - Number(raw.indexedAt || 0)) >= ttlMs) return null
    figmaIndexMemCache.set(effectiveKey, raw)
    return raw
  } catch {
    return null
  }
}

function writeCachedFigmaIndex(effectiveKey, indexData, cacheDir = '') {
  figmaIndexMemCache.set(effectiveKey, indexData)
  try {
    const p = getFigmaIndexCachePath(effectiveKey, cacheDir)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, JSON.stringify(indexData), 'utf8')
  } catch {}
}

function normalizeSearchQueries(query, queries) {
  const list = []
  if (Array.isArray(queries)) {
    for (const q of queries) {
      const s = String(q || '').trim()
      if (s) list.push(s)
    }
  }
  const single = String(query || '').trim()
  if (single) list.push(single)
  return [...new Set(list)]
}

function queryFigmaIndex(index, { url = '', parsed = null, queries = [], page = '', limit = 25 }) {
  const pageFilter = String(page || '').trim().toLowerCase()
  const maxResults = Math.max(1, Math.min(100, Number(limit) || 25))
  const textHits = []
  const nameHits = []
  const seen = new Set()

  for (const q of queries) {
    const ql = q.toLowerCase()
    for (const e of index.entries || []) {
      if (pageFilter && !String(e.pageName || '').toLowerCase().includes(pageFilter)) continue
      const inText = e.text && e.text.toLowerCase().includes(ql)
      const inName = !inText && e.name && e.name.toLowerCase().includes(ql)
      if (!inText && !inName) continue
      const targetId = e.frameId || e.nodeId
      const dedupeKey = `${ql}::${targetId}::${inText ? 'text' : 'name'}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const hit = {
        query: q,
        matchIn: inText ? 'text' : 'name',
        matchedText: inText ? e.text.slice(0, 220) : e.name.slice(0, 220),
        nodeId: e.nodeId,
        nodeType: e.type,
        nodeName: e.name,
        pageId: e.pageId,
        pageName: e.pageName,
        sectionName: e.sectionName || '',
        frameId: e.frameId || e.nodeId,
        frameName: e.frameName || e.name,
        url: buildFigmaNodeUrl(url, parsed, targetId),
        nodeUrl: buildFigmaNodeUrl(url, parsed, e.nodeId)
      }
      if (inText) textHits.push(hit)
      else nameHits.push(hit)
    }
  }

  const combined = [...textHits, ...nameHits]
  return {
    totalMatches: combined.length,
    results: combined.slice(0, maxResults)
  }
}

async function searchFigmaViaApi({ url, query = '', queries = [], page = '', limit = 25, refresh = false }, deps = {}) {
  const fetchImpl = deps.fetch || fetch
  const sleepImpl = deps.sleep || sleep
  const cacheDir = deps.cacheDir || ''
  const ttlMs = Number(deps.ttlMs) > 0 ? Number(deps.ttlMs) : FIGMA_INDEX_TTL_MS
  const parsed = parseFigmaUrl(url)
  if (!parsed?.effectiveKey) return { ok: false, error: 'Invalid Figma file URL' }
  const qList = normalizeSearchQueries(query, queries)
  if (!qList.length) return { ok: false, error: 'At least one search query is required' }

  let index = !refresh ? readCachedFigmaIndex(parsed.effectiveKey, ttlMs, cacheDir) : null
  let cached = Boolean(index)

  if (!index) {
    const sec = deps.token ? { token: deps.token } : readVaultSecret('figma')
    if (!sec?.token) return null
    try {
      const keyEnc = encodeURIComponent(parsed.effectiveKey)
      const fileApiUrl = `https://api.figma.com/v1/files/${keyEnc}`
      const headers = { 'X-Figma-Token': sec.token }
      const res = await fetchFigmaWithRetry(fetchImpl, fileApiUrl, headers, sleepImpl, 2)
      if (!res.ok) {
        return { ok: false, apiStatus: res.status, error: `Figma API HTTP ${res.status}` }
      }
      const fileJson = await res.json().catch(() => null)
      if (!fileJson?.document) {
        return { ok: false, error: 'Figma API returned an empty document' }
      }
      index = indexFigmaDocument(fileJson)
      writeCachedFigmaIndex(parsed.effectiveKey, index, cacheDir)
      if (!deps.skipAuthFlag) setAuthFlag('figma', true)
      cached = false
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
  }

  const matched = queryFigmaIndex(index, { url, parsed, queries: qList, page, limit })
  return {
    ok: true,
    via: cached ? 'figma-api-cache' : 'figma-api',
    cached,
    fileKey: parsed.fileKey,
    branchKey: parsed.branchKey,
    effectiveKey: parsed.effectiveKey,
    fileName: index.fileName || '',
    pages: index.pages || [],
    indexedEntries: (index.entries || []).length,
    queries: qList,
    ...matched
  }
}

async function pingDiscordKeepAlive() {
  return enqueueJob(async () => {
    try {
      const win = getWorkerWindow()
      await navigateWorker(win, 'https://discord.com/channels/@me', 15000)
      await sleep(1600)
      const ok = await win.webContents.executeJavaScript(`(() => {
        const href = location.href.toLowerCase();
        const hasLogin = href.includes('/login') || Boolean(document.querySelector('input[type="password"]'));
        return !hasLogin;
      })()`, true).catch(() => false)
      setAuthFlag('discord', Boolean(ok))
      keepAliveState.lastPingAt = new Date().toISOString()
      keepAliveState.lastOk = Boolean(ok)
      keepAliveState.lastError = ok ? '' : 'Discord session expired — cần đăng nhập lại 1 lần trong Accounts'
      return { ok: Boolean(ok), keepAlive: { ...keepAliveState } }
    } catch (err) {
      keepAliveState.lastPingAt = new Date().toISOString()
      keepAliveState.lastOk = false
      keepAliveState.lastError = String(err?.message || err)
      return { ok: false, error: keepAliveState.lastError, keepAlive: { ...keepAliveState } }
    }
  })
}

function startDiscordKeepAlive(intervalHours = 6) {
  stopDiscordKeepAlive()
  const hours = Math.max(1, Math.min(24, Number(intervalHours) || 6))
  keepAliveState.enabled = true
  keepAliveState.intervalHours = hours
  discordKeepAliveTimer = setInterval(() => {
    if (!keepAliveState.enabled) return
    pingDiscordKeepAlive().catch(() => {})
  }, hours * 3600 * 1000)
  return { ...keepAliveState }
}

function stopDiscordKeepAlive() {
  if (discordKeepAliveTimer) {
    clearInterval(discordKeepAliveTimer)
    discordKeepAliveTimer = null
  }
  keepAliveState.enabled = false
  return { ...keepAliveState }
}

function getAuthFilePath() {
  return path.join(app.getPath('userData'), 'auth-state.json')
}

function readAuthState() {
  try {
    const raw = JSON.parse(fs.readFileSync(getAuthFilePath(), 'utf8'))
    return { discord: Boolean(raw.discord), md: Boolean(raw.md), figma: Boolean(raw.figma) }
  } catch {
    return { discord: false, md: false, figma: false }
  }
}

function setAuthFlag(site, val) {
  const cur = readAuthState()
  if (cur[site] === Boolean(val)) return cur
  cur[site] = Boolean(val)
  try {
    fs.mkdirSync(path.dirname(getAuthFilePath()), { recursive: true })
    fs.writeFileSync(getAuthFilePath(), JSON.stringify(cur, null, 2), 'utf8')
  } catch { }
  return cur
}

function getAgentSession() {
  const ses = session.fromPartition(PARTITION)
  const cleanUa = String(app.userAgentFallback || '')
    .replace(/\sElectron\/\S+/gi, '')
    .replace(/\sscalvis\/\S+/gi, '')
  if (cleanUa) ses.setUserAgent(cleanUa)
  return ses
}

function enqueueJob(taskFn) {
  const run = jobQueue.then(taskFn, taskFn)
  jobQueue = run.catch(() => {})
  return run
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function getWorkerWindow() {
  if (workerWin && !workerWin.isDestroyed()) return workerWin
  getAgentSession()
  workerWin = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      partition: PARTITION,
      offscreen: true,
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  workerWin.webContents.setAudioMuted(true)
  workerWin.webContents.on('paint', (_ev, _dirty, image) => {
    if (image && !image.isEmpty()) latestPaintImg = image
  })
  workerWin.on('closed', () => {
    workerWin = null
    latestPaintImg = null
  })
  return workerWin
}

async function navigateWorker(win, url, timeoutMs = 15000) {
  latestPaintImg = null
  const current = win.webContents.getURL()
  if (current === url) {
    await sleep(600)
    return
  }
  const [curBase] = String(current || '').split('#')
  const [tgtBase, tgtHash] = String(url || '').split('#')
  if (tgtHash && curBase && curBase === tgtBase) {
    await win.webContents
      .executeJavaScript(`window.location.hash = ${JSON.stringify('#' + tgtHash)}`, true)
      .catch(() => {})
    await sleep(800)
    return
  }
  await Promise.race([
    win.webContents.loadURL(url),
    sleep(timeoutMs)
  ])
  await sleep(600)
}

async function waitForEval(win, script, timeoutMs = 12000, intervalMs = 350, evalCapMs = 2500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const val = await Promise.race([
        win.webContents.executeJavaScript(script, true),
        sleep(evalCapMs).then(() => null)
      ])
      if (val && val.ready) return val
      if (val && val.needsLogin) return val
    } catch {
      // page still navigating
    }
    await sleep(intervalMs)
  }
  try {
    return await Promise.race([
      win.webContents.executeJavaScript(script, true),
      sleep(evalCapMs).then(() => null)
    ])
  } catch {
    return null
  }
}

async function capturePngBuffer(win) {
  win.webContents.invalidate()
  await sleep(250)
  try {
    const cap = await Promise.race([
      win.webContents.capturePage(),
      sleep(4500).then(() => null)
    ])
    if (cap && !cap.isEmpty()) {
      const buf = cap.toPNG()
      if (buf && buf.length > 1000) return buf
    }
  } catch {
    // fallback to paint buffer
  }
  if (latestPaintImg && !latestPaintImg.isEmpty()) {
    return latestPaintImg.toPNG()
  }
  return null
}

const DISCORD_HOME_RE = /^https?:\/\/(?:www\.)?discord\.com\/channels\/@me\/?(?:[?#].*)?$/i

async function openViaQuickSwitcher(win, query) {
  const before = win.webContents.getURL()
  await win.webContents.executeJavaScript(
    `(() => {
      if (document.querySelector('[class*="quickswitcher"] input, [aria-label*="Quick switcher" i] input')) return true;
      const btn = [...document.querySelectorAll('button, [role="button"]')]
        .find((b) => /find or start a conversation|tìm hoặc bắt đầu/i.test(b.innerText || b.getAttribute('aria-label') || ''));
      if (btn) { btn.click(); return true; }
      return false;
    })()`,
    true
  ).catch(() => false)
  await sleep(350)

  const input = await waitForEval(
    win,
    `(() => {
      const el = document.querySelector('[class*="quickswitcher"] input, [aria-label*="Quick switcher" i] input, input[aria-label*="Quick switcher" i]');
      if (!el) return { ready: false };
      el.focus();
      return { ready: true };
    })()`,
    1500,
    200
  )
  if (!input?.ready) {
    win.webContents.focus()
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: ['control'] })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: ['control'] })
    await sleep(500)
  }

  await win.webContents.executeJavaScript(
    `(() => { const el = document.activeElement; if (el && 'value' in el) { el.select?.(); } })()`,
    true
  ).catch(() => {})
  await win.webContents.insertText(query).catch(() => {})
  await sleep(900)
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })

  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    await sleep(300)
    const now = win.webContents.getURL()
    if (now !== before && !DISCORD_HOME_RE.test(now)) return true
  }
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  await sleep(250)
  return false
}

function discordSearchPlan(target, handle) {
  const isChannel = target.startsWith('#') || handle.toLowerCase() === 'channel'
  const searchTerms = [...new Set([
    handle && handle.toLowerCase() !== 'channel' ? handle : '',
    target.replace(/^#/, ''),
    target.replace(/^(anh|chị|chi|em)\s+/i, '').trim()
  ].map((s) => String(s || '').trim()).filter((s) => s.length >= 2))]
  // Discord Quick Switcher prefixes: '#' = text channels, '@' = users/DMs
  const switcherQueries = [...new Set([
    ...searchTerms.map((t) => `${isChannel ? '#' : '@'}${t}`),
    ...searchTerms
  ])].slice(0, 3)
  return { isChannel, searchTerms, switcherQueries }
}

// Opens the DM/channel matching target/handle from the generic /channels/@me page.
// Returns { ok } or { ok: false, needsLogin, error }.
async function openDiscordTarget(win, { target, handle }) {
  const { isChannel, searchTerms, switcherQueries } = discordSearchPlan(target, handle)
  const appReady = await waitForEval(
    win,
    `(() => {
      const href = location.href;
      if (href.includes('/login') || document.querySelector('input[name="email"], input[name="password"]')) {
        return { needsLogin: true, url: href };
      }
      const hasNav = !!document.querySelector('nav[aria-label], [aria-label*="Direct Messages"], a[href*="/channels/@me/"]');
      return hasNav ? { ready: true } : { ready: false };
    })()`,
    10000,
    400,
    2000
  )
  if (appReady?.needsLogin) {
    setAuthFlag('discord', false)
    return { ok: false, needsLogin: true, error: 'Discord sign-in required in Accounts' }
  }

  // The @me sidebar only lists DMs, so server channels must go through the Quick Switcher.
  const trySidebar = isChannel ? { clicked: false } : await win.webContents.executeJavaScript(
    `(() => {
      const terms = ${JSON.stringify(searchTerms.map((t) => t.toLowerCase()))};
      const links = [...document.querySelectorAll('a[href*="/channels/@me/"]')];
      for (const a of links) {
        const txt = ((a.innerText || '') + ' ' + (a.getAttribute('aria-label') || '')).toLowerCase();
        if (terms.some((t) => txt.includes(t))) {
          a.click();
          return { clicked: true, href: a.href };
        }
      }
      return { clicked: false };
    })()`,
    true
  ).catch(() => ({ clicked: false }))

  if (!trySidebar?.clicked) {
    for (const query of switcherQueries) {
      if (await openViaQuickSwitcher(win, query)) break
    }
  }
  await sleep(800)
  if (DISCORD_HOME_RE.test(win.webContents.getURL())) {
    return {
      ok: false,
      needsLogin: false,
      error: `Không tìm thấy ${isChannel ? 'kênh' : 'DM'} "${target || handle}" trên Discord. Mở kênh đó trên Discord, copy link (dạng https://discord.com/channels/<server>/<channel>) và dán vào Edit Contact.`
    }
  }
  return { ok: true }
}

// Image attachments of one message <li>: prefer the original CDN link, fall back to the rendered thumbnail.
const DISCORD_IMAGES_FN = `(li) => {
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    try {
      const u = new URL(raw, location.href);
      if (!/^(cdn\\.discordapp\\.com|media\\.discordapp\\.net)$/.test(u.hostname)) return;
      if (!/^\\/(ephemeral-)?attachments\\//.test(u.pathname)) return;
      if (!/\\.(png|jpe?g|gif|webp)$/i.test(u.pathname)) return;
      if (seen.has(u.pathname)) return;
      seen.add(u.pathname);
      out.push(u.href);
    } catch {}
  };
  li.querySelectorAll('a[href*="/attachments/"]').forEach((a) => add(a.getAttribute('href')));
  li.querySelectorAll('img[src*="/attachments/"]').forEach((img) => add(img.getAttribute('src')));
  return out.slice(0, 6);
}`

const DISCORD_REACTIONS_FN = `(li) => {
  const out = [];
  const items = li.querySelectorAll('[class*="reactions"] [class*="reaction_"], [class*="reactions"] [role="button"], [class*="reactions"] button');
  const seenEmoji = new Set();
  for (const el of items) {
    if (el.closest('[class*="reactionBtn"], [aria-label*="Add Reaction" i]')) continue;
    const btn = el.matches('button, [role="button"]') ? el : el.querySelector('button, [role="button"]');
    const aria = String(btn?.getAttribute('aria-label') || el.getAttribute('aria-label') || '');
    const img = el.querySelector('img[alt]');
    let emoji = String(img?.getAttribute('alt') || '').trim();
    if (!emoji) {
      const mAria = aria.match(/^([^\\s,]+)/);
      if (mAria && !/^(add|remove|more|reaction)/i.test(mAria[1])) emoji = mAria[1];
    }
    emoji = emoji.replace(/^:+|:+$/g, '');
    if (!emoji || seenEmoji.has(emoji)) continue;
    const countText = el.querySelector('[class*="reactionCount"]')?.textContent?.trim() || '';
    const ariaCount = aria.match(/(\\d+)\\s+reaction/i)?.[1] || '';
    const count = Math.max(1, parseInt(countText || ariaCount || '1', 10) || 1);
    const cls = String(el.className || '') + ' ' + String(btn?.className || '');
    const me = /reactionMe/.test(cls) || btn?.getAttribute('aria-pressed') === 'true';
    seenEmoji.add(emoji);
    out.push({ emoji, count, me });
  }
  return out;
}`

function readDiscord(input, limitArg = 25) {
  const isObj = typeof input === 'object' && input
  const url = isObj ? String(input.url || 'https://discord.com/channels/@me') : String(input || 'https://discord.com/channels/@me')
  const target = isObj ? String(input.target || input.name || '').trim() : ''
  const handle = isObj ? String(input.handle || '').trim() : ''
  const limit = Math.min(80, Math.max(5, Number((isObj ? input.limit : limitArg) || 25)))
  const disableScroll = isObj && input.scroll === false
  const isGenericHome = /^https?:\/\/(?:www\.)?discord\.com\/channels\/@me\/?$/i.test(url)
  const { searchTerms } = discordSearchPlan(target, handle)

  return enqueueJob(async () => {
    const win = getWorkerWindow()
    await navigateWorker(win, url)

    // If URL is generic /channels/@me with a target name/handle, auto-open matching DM or channel
    if (isGenericHome && searchTerms.length > 0) {
      const opened = await openDiscordTarget(win, { target, handle })
      if (!opened.ok) return { ...opened, site: 'discord' }
    }

    if (isGenericHome && searchTerms.length === 0) {
      return {
        ok: false,
        needsLogin: false,
        site: 'discord',
        error: 'URL https://discord.com/channels/@me chỉ là trang chủ Discord, không trỏ tới kênh/DM nào. Truyền contactId (hoặc target/handle), hoặc dán link kênh trực tiếp vào Edit Contact.'
      }
    }

    // If requesting deep history (>30 messages), scroll up to hydrate older messages in Discord's virtualized list
    const collected = new Map()
    const collectBatch = async () => {
      return await waitForEval(
        win,
        `(() => {
          const discordImages = ${DISCORD_IMAGES_FN};
          const readReactions = ${DISCORD_REACTIONS_FN};
          const href = location.href;
          const hasLoginForm = !!document.querySelector('input[name="email"], input[name="password"]');
          if (href.includes('/login') || (hasLoginForm && !document.querySelector('li[id^="chat-messages-"]'))) {
            return { needsLogin: true, url: href };
          }
          const nodes = [...document.querySelectorAll('li[id^="chat-messages-"], [data-list-item-id^="chat-messages"]')];
          if (!nodes.length) return { ready: false, url: href, hasLogin: hasLoginForm };
          const pathParts = href.split('?')[0].split('/').filter(Boolean);
          const chIdx = pathParts.indexOf('channels');
          const channelId = (chIdx >= 0 && pathParts.length >= chIdx + 3) ? String(pathParts[chIdx + 2] || '') : '';
          const baseChanUrl = (chIdx >= 0 && pathParts.length >= chIdx + 3) ? ('https://discord.com/channels/' + pathParts[chIdx + 1] + '/' + pathParts[chIdx + 2]) : '';
          const msgs = nodes.map((li) => {
            const rawId = (li.id || li.getAttribute('data-list-item-id') || '').replace(/^chat-messages-/, '');
            const author = li.querySelector('h3 [class*="username"]')?.textContent?.trim() || '';
            const timeEl = li.querySelector('time');
            const time = timeEl?.getAttribute('datetime') || timeEl?.getAttribute('aria-label') || timeEl?.textContent?.trim() || '';
            const ownContentEl = [...li.querySelectorAll('[id^="message-content-"], div[class*="messageContent"]')].find((el) => !el.closest('[id^="message-reply-context-"]') && !el.closest('[id^="message-accessories-"]'));
            const ownText = ownContentEl?.innerText?.trim() || '';
            const fwdEls = [...li.querySelectorAll('[id^="message-accessories-"] [class*="markup"], [class*="messageSnapshot"] [class*="markup"], [class*="embedTitle"], [class*="embedDescription"]')].filter((el) => el !== ownContentEl && !el.closest('[id^="message-reply-context-"]'));
            const fwdParts = [];
            for (const fe of fwdEls) {
              const t = (fe.innerText || '').trim();
              if (t && t !== ownText && !fwdParts.includes(t)) fwdParts.push(t);
            }
            const content = [ownText, fwdParts.length ? ('[Chuyển tiếp] ' + fwdParts.join(' | ')) : ''].filter(Boolean).join('\\n');
            const replyBox = li.querySelector('[id^="message-reply-context-"]');
            const replyTo = replyBox?.querySelector('[class*="username"]')?.textContent?.trim() || '';
            const replyContentEl = replyBox?.querySelector('[id^="message-content-"], [class*="repliedTextContent"], [class*="repliedTextPreview"]');
            const replyToText = replyContentEl?.innerText?.trim() || '';
            const replyIdPart = String(replyContentEl?.id || '').split('-').pop() || '';
            const replyToId = /^[0-9]{15,22}$/.test(replyIdPart) ? replyIdPart : '';
            const replyToUrl = (replyToId && baseChanUrl) ? (baseChanUrl + '/' + replyToId) : '';
            return {
              id: rawId, channelId, author, time, text: content, images: discordImages(li),
              reactions: readReactions(li),
              mentioned: /mentioned/.test(li.className) || !!li.querySelector('[class*="mentioned"]'),
              replyTo,
              ...(replyToText ? { replyToText: replyToText.slice(0, 220) } : {}),
              ...(replyToId ? { replyToId } : {}),
              ...(replyToUrl ? { replyToUrl } : {})
            };
          }).filter((m) => m.text || m.author || m.images.length);
          if (!msgs.length) return { ready: false, url: href, hasLogin: hasLoginForm };
          return {
            ready: true,
            title: document.title,
            url: href,
            messages: msgs
          };
        })()`,
        12000
      )
    }

    let result = await collectBatch()
    if (result?.ready && Array.isArray(result.messages)) {
      for (const m of result.messages) collected.set(m.id || `${m.time}-${m.text.slice(0, 30)}`, m)
      if (!disableScroll && limit > 30) {
        const maxScrolls = Math.min(28, Math.ceil(limit / 12))
        let staleCount = 0
        for (let s = 0; s < maxScrolls && collected.size < limit; s++) {
          const prevSize = collected.size
          await win.webContents.executeJavaScript(`(() => {
            const list = document.querySelector('ol[data-list-id="chat-messages"]');
            let target = list?.closest('[class*="scroller"]');
            if (!target) {
              const scrollers = [...document.querySelectorAll('[class*="scroller"]')].filter((el) => el.scrollHeight > el.clientHeight + 200);
              target = scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
            }
            if (target) target.scrollTop = 0;
          })()`, true).catch(() => {})
          await sleep(1600)
          const batch = await collectBatch()
          if (batch?.ready && Array.isArray(batch.messages)) {
            for (const m of batch.messages) collected.set(m.id || `${m.time}-${m.text.slice(0, 30)}`, m)
          }
          if (collected.size === prevSize) {
            staleCount += 1
            if (staleCount >= 3) break
          } else {
            staleCount = 0
          }
        }
      }
      const allMsgs = [...collected.values()].sort((a, b) => {
        const sa = String(a.id || '').split('-').pop()
        const sb = String(b.id || '').split('-').pop()
        if (/^\d{15,22}$/.test(sa) && /^\d{15,22}$/.test(sb)) {
          return BigInt(sa) < BigInt(sb) ? -1 : BigInt(sa) > BigInt(sb) ? 1 : 0
        }
        return String(a.time || '').localeCompare(String(b.time || ''))
      })
      result.messages = disableScroll ? allMsgs : allMsgs.slice(-limit)
    }

    if (!result || result.needsLogin || !result.ready) {
      const needsAuth = Boolean(result?.needsLogin || result?.hasLogin || String(result?.url || '').includes('/login'))
      if (needsAuth) setAuthFlag('discord', false)
      return {
        ok: false,
        needsLogin: needsAuth,
        site: 'discord',
        error: needsAuth
          ? 'Discord sign-in required in Accounts'
          : (isGenericHome && searchTerms.length ? `Could not find Discord DM/channel for "${target || handle}". Paste the direct channel URL in Edit Contact.` : 'Timed out loading Discord messages')
      }
    }
    setAuthFlag('discord', true)
    const msgs = result.messages || []
    let lastAuthor = ''
    for (const m of msgs) {
      if (m.author) lastAuthor = m.author
      else m.author = lastAuthor
    }
    const last = msgs[msgs.length - 1]
    const anchor = last ? `${last.time || ''} | ${last.author || 'User'}: ${String(last.text || '').slice(0, 90)}` : ''
    return {
      ok: true,
      needsLogin: false,
      title: result.title || 'Discord',
      url: result.url || url,
      resolvedUrl: result.url && /\/channels\/[^/]+\/\d+/.test(result.url) ? result.url : '',
      anchor,
      messages: msgs
    }
  })
}

function readMd(input) {
  const url = typeof input === 'object' && input ? String(input.url || '') : String(input || '')
  const isMdTools = /md\.is\.community/i.test(url)
  const wantsSpecificFile = isMdTools && /\/file\//i.test(url)
  const minTextLen = isMdTools ? 120 : 30
  return enqueueJob(async () => {
    const win = getWorkerWindow()
    await navigateWorker(win, url)
    const evalMd = () => waitForEval(
      win,
      `(() => {
        const href = location.href;
        const txt = (document.body?.innerText || '').trim();
        const hasLogin = !!document.querySelector('input[type="password"]') || (/sign in|log in/i.test(txt) && txt.length < 600);
        if (href.includes('/login') || hasLogin) return { needsLogin: true, url: href };
        if (txt.length < ${minTextLen} || /^loading/i.test(txt)) return { ready: false };
        const isEmptyShell = ${isMdTools ? 'true' : 'false'} && (
          txt.includes('Chào mừng đến với MD Tools') ||
          txt.includes('Chọn một Workspace từ thanh bên trái') ||
          txt.includes('Chưa có tệp tin hoặc thư mục nào')
        );
        if (${wantsSpecificFile ? 'true' : 'false'} && isEmptyShell) return { ready: false };
        const heading = document.querySelector('main h1, .workspace-main h1, .notion-page-content h1, h1, h2')?.innerText?.trim() || document.title || '';
        const mainEl = document.querySelector('.notion-page-content, [data-block-id], main, article, .markdown-body, [class*="editor"], [class*="content"]') || document.body;
        const mainText = (mainEl?.innerText || txt).trim();
        if (${wantsSpecificFile ? 'true' : 'false'} && mainText.length < 250) return { ready: false };
        const figmaUrls = [...new Set([
          ...[...document.querySelectorAll('a[href*="figma.com"]')].map((a) => a.href),
          ...(mainText.match(/https:\\/\\/(?:www\\.)?figma\\.com\\/[^\\s)\\]]+/gi) || [])
        ])];
        return {
          ready: true,
          title: heading,
          url: href,
          text: mainText.slice(0, 32000),
          figmaUrls
        };
      })()`,
      18000,
      450,
      2500
    )

    let result = await evalMd()
    let autoLoggedIn = false
    if (result?.needsLogin && isMdTools) {
      const loginAttempt = await tryAutoLoginInWindow(win, 'md', url)
      if (loginAttempt.ok) {
        autoLoggedIn = true
        result = await evalMd()
      } else if (loginAttempt.blocked) {
        setAuthFlag('md', false)
        return {
          ok: false,
          needsLogin: true,
          site: 'md',
          error: `MD Tools yêu cầu xác minh thủ công (${loginAttempt.blocked}) — hãy đăng nhập trong Accounts`
        }
      }
    }

    if (!result || result.needsLogin || !result.ready) {
      if (result?.needsLogin && isMdTools) setAuthFlag('md', false)
      return {
        ok: false,
        needsLogin: Boolean(result?.needsLogin),
        site: isMdTools ? 'md' : 'spec',
        error: result?.needsLogin ? 'Spec page sign-in required' : 'Timed out loading Spec doc'
      }
    }
    if (isMdTools) setAuthFlag('md', true)
    return {
      ok: true,
      needsLogin: false,
      autoLoggedIn,
      title: result.title || 'Spec Doc',
      url: result.url || url,
      anchor: `${result.title} (${(result.text || '').length} chars)`,
      text: result.text || '',
      figmaUrls: result.figmaUrls || []
    }
  })
}

async function readFigmaZoomPct(win) {
  return Promise.race([
    win.webContents.executeJavaScript(`(() => {
      const hit = [...document.querySelectorAll('button, [role="button"], span')]
        .map(e => (e.innerText || '').trim())
        .find(t => /^\\d{1,4}%$/.test(t));
      return hit ? Number(hit.replace('%', '')) : 0;
    })()`, true),
    sleep(1200).then(() => 0)
  ]).catch(() => 0)
}

async function readFigmaUiMeta(win, fallbackTitle = '') {
  const raw = await Promise.race([
    win.webContents.executeJavaScript(`(() => {
      const title = document.title || '';
      const sel = document.querySelector(
        '[data-testid="layer-row"][data-selected="true"], ' +
        '[role="treeitem"][aria-selected="true"], ' +
        '[class*="object_row"][class*="selected" i], ' +
        '[class*="layer_row"][class*="selected" i], ' +
        '[class*="selection_name" i]'
      );
      const selectedName = (sel?.innerText || '').trim().split('\\n')[0].trim();
      return {
        title,
        selectedName: selectedName && selectedName.length <= 120 ? selectedName : ''
      };
    })()`, true),
    sleep(1200).then(() => ({ title: fallbackTitle, selectedName: '' }))
  ]).catch(() => ({ title: fallbackTitle, selectedName: '' }))
  const cleanTitle = String(raw?.title || fallbackTitle || '').replace(/\s*[–—-]\s*Figma\s*$/i, '').trim()
  const parts = cleanTitle.split(/\s+[–—]\s+/).map((p) => p.trim()).filter(Boolean)
  const fileName = parts.length > 1 ? parts[parts.length - 1] : (parts[0] || '')
  const pageName = parts.length > 1 ? parts.slice(0, -1).join(' – ') : ''
  return {
    title: raw?.title || fallbackTitle || 'Figma',
    fileName,
    pageName,
    selectedName: raw?.selectedName || ''
  }
}

async function minimizeFigmaUiAndComments(win) {
  const minRect = await Promise.race([
    win.webContents.executeJavaScript(`document.querySelector('button[aria-label="Minimize UI"]')?.getBoundingClientRect().toJSON() || null`, true),
    sleep(1800).then(() => null)
  ]).catch(() => null)
  if (minRect && minRect.width > 0) {
    const cx = Math.round(minRect.x + minRect.width / 2)
    const cy = Math.round(minRect.y + minRect.height / 2)
    win.webContents.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 })
    win.webContents.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 })
    await sleep(350)
  }
  const hadComments = await Promise.race([
    win.webContents.executeJavaScript(`document.body?.innerText?.includes('Comments') || false`, true),
    sleep(1200).then(() => false)
  ]).catch(() => false)
  if (hadComments) {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'c', modifiers: ['shift'] })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'c', modifiers: ['shift'] })
    await sleep(300)
  }
}

async function findAndCaptureInOpenFigma(win, { url, parsed, queries = [], overviewNodeId = '', outPath = '' }) {
  const qList = Array.isArray(queries) ? queries.map((q) => String(q || '').trim()).filter(Boolean) : []
  if (!qList.length) return null

  win.webContents.focus()
  await win.webContents.executeJavaScript(`(() => {
    const showBtn = document.querySelector('button[aria-label="Show UI"]');
    if (showBtn) showBtn.click();
  })()`, true).catch(() => {})
  await sleep(300)

  for (const q of qList.slice(0, 3)) {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'f', modifiers: ['control'] })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'f', modifiers: ['control'] })
    await sleep(400)

    const filled = await win.webContents.executeJavaScript(`((queryText) => {
      const inp = document.querySelector('input[placeholder*="Find" i], input[aria-label*="Find" i], input[data-testid*="find" i], input[type="search"]');
      if (!inp) return false;
      inp.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(inp, queryText);
      else inp.value = queryText;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })(${JSON.stringify(q)})`, true).catch(() => false)
    if (!filled) continue
    await sleep(850)

    const hasMatches = await win.webContents.executeJavaScript(`(() => {
      const txt = document.body?.innerText || '';
      const m = txt.match(/(\\d+)\\s*(?:of|\\/)\\s*(\\d+)/i);
      if (m) return Number(m[2]) > 0;
      return !/no results|0 results/i.test(txt);
    })()`, true).catch(() => false)
    if (!hasMatches) continue

    for (let step = 0; step < 3; step++) {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      await sleep(650)

      const curHref = await win.webContents.executeJavaScript('location.href', true).catch(() => '')
      const hitParsed = parseFigmaUrl(curHref)
      const hitNodeId = hitParsed?.nodeId || ''
      let zoomPct = await readFigmaZoomPct(win)
      if (zoomPct > 0 && zoomPct <= 18) continue
      if (overviewNodeId && hitNodeId && hitNodeId === overviewNodeId && zoomPct <= 18) continue

      // Zoom out slightly if Ctrl+F zoomed tight onto a small text label (>110%) so the enclosing screen is visible
      for (let z = 0; z < 5 && zoomPct > 105; z++) {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '-' })
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '-' })
        await sleep(220)
        zoomPct = await readFigmaZoomPct(win)
      }

      const uiMeta = await readFigmaUiMeta(win)
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await sleep(200)
      await minimizeFigmaUiAndComments(win)

      let pngBuf = null
      if (outPath) {
        pngBuf = await capturePngBuffer(win)
        if (!pngBuf || pngBuf.length < 1000) continue
        fs.mkdirSync(path.dirname(outPath), { recursive: true })
        fs.writeFileSync(outPath, pngBuf)
      }

      const resolvedUrl = hitNodeId ? buildFigmaNodeUrl(url, parsed, hitNodeId) : (curHref || url)
      const frameLabel = uiMeta.selectedName || q
      return {
        ok: true,
        via: 'headless-find',
        resolvedFromOverview: true,
        matchedQuery: q,
        originalUrl: url,
        resolvedUrl,
        needsLogin: false,
        title: uiMeta.title,
        fileName: uiMeta.fileName,
        ...(uiMeta.pageName ? { pageName: uiMeta.pageName } : {}),
        frameName: frameLabel,
        nodeId: hitNodeId,
        fileKey: parsed?.fileKey || '',
        branchKey: parsed?.branchKey || '',
        ...(zoomPct > 0 ? { zoomPct } : {}),
        url: resolvedUrl,
        anchor: `${frameLabel} (${hitNodeId || 'find'})`,
        outPath,
        byteLength: pngBuf ? pngBuf.length : 0
      }
    }
  }

  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  return null
}

function captureFigma({ url, outPath = '', zoom = true, skipOverview = false, autoResolve = false, searchQueries = [], _skipApi = false, _preMeta = null, _knownOverviewKeys = null }) {
  return enqueueJob(async () => {
    // Fast path: if Figma Personal Access Token is stored in safeStorage vault, fetch PNG + node metadata via Figma REST API
    const apiResult = _skipApi ? null : await captureFigmaViaApi({ url, outPath, skipOverview })
    if (apiResult?.ok) return apiResult
    const parsedTarget = parseFigmaUrl(url)
    const cachedHit = parsedTarget?.effectiveKey && parsedTarget?.nodeId
      ? lookupFigmaIndexNode(parsedTarget.effectiveKey, parsedTarget.nodeId)
      : null
    const cachedMeta = cachedHit
      ? buildNodeMetaPayload({ url, parsed: parsedTarget, indexHit: cachedHit, skipOverview })
      : null
    const fallbackMeta = {
      ...(cachedMeta || {}),
      ...(_preMeta || {}),
      ...(apiResult?.frameName ? { frameName: apiResult.frameName } : {}),
      ...(apiResult?.nodeType ? { nodeType: apiResult.nodeType } : {}),
      ...(apiResult?.fileName ? { fileName: apiResult.fileName } : {}),
      ...(apiResult?.dimensions ? { dimensions: apiResult.dimensions } : {}),
      ...(apiResult?.childFrames ? { childFrames: apiResult.childFrames } : {}),
      ...(apiResult?.enclosingFrameId ? { enclosingFrameId: apiResult.enclosingFrameId } : {}),
      ...(apiResult?.enclosingFrameName ? { enclosingFrameName: apiResult.enclosingFrameName } : {}),
      ...(apiResult?.suggestedUrl ? { suggestedUrl: apiResult.suggestedUrl } : {}),
      ...(apiResult?.isSubElement ? { isSubElement: true } : {}),
      ...(apiResult?.isTooZoomedOut ? { isTooZoomedOut: true } : {})
    }
    delete fallbackMeta.isOverview
    const apiError = apiResult?.error || _preMeta?.apiError || ''
    const apiStatus = apiResult?.apiStatus || _preMeta?.apiStatus || 0
    const knownOvKey = parsedTarget?.effectiveKey && parsedTarget?.nodeId ? `${parsedTarget.effectiveKey}:${parsedTarget.nodeId}` : ''
    const isApiOrCacheOverview = Boolean(skipOverview && (apiResult?.isOverview || cachedMeta?.isOverview))
    if (isApiOrCacheOverview && (!autoResolve || !Array.isArray(searchQueries) || !searchQueries.length)) {
      return {
        ok: false,
        via: apiResult?.via || 'figma-cache',
        isOverview: true,
        needsLogin: false,
        ...fallbackMeta,
        nodeId: parsedTarget?.nodeId || '',
        fileKey: parsedTarget?.fileKey || '',
        branchKey: parsedTarget?.branchKey || '',
        ...(apiError ? { apiError, apiStatus } : {}),
        error: `Figma node ${parsedTarget?.nodeId || ''} (${fallbackMeta.frameName || fallbackMeta.nodeType || 'overview'}) is an overview/oversized container rather than a single screen frame.`
      }
    }

    const win = getWorkerWindow()
    const current = win.webContents.getURL()
    const curParsed = parseFigmaUrl(current)
    const sameOpenFile = Boolean(curParsed?.effectiveKey && parsedTarget?.effectiveKey && curParsed.effectiveKey === parsedTarget.effectiveKey)
    const skipLoadForKnownOverview = Boolean(
      sameOpenFile &&
      knownOvKey &&
      _knownOverviewKeys?.has(knownOvKey) &&
      autoResolve &&
      Array.isArray(searchQueries) &&
      searchQueries.length
    )

    if (!skipLoadForKnownOverview && normalizeFigmaComparableUrl(current) !== normalizeFigmaComparableUrl(url)) {
      latestPaintImg = null
      win.loadURL(url).catch(() => {})
      await sleep(1000)
    }

    const state = await waitForEval(
      win,
      `(() => {
        const href = location.href;
        const txt = (document.body?.innerText || '').trim();
        const needsLogin = href.includes('/login') || (!!document.querySelector('input[name="email"], input[name="password"]') && txt.length < 1200);
        if (needsLogin) return { needsLogin: true, url: href };
        const canvas = document.querySelector('canvas');
        const hasCanvas = !!(canvas && canvas.width > 200 && canvas.height > 200);
        const cleaned = txt.replace(/Screenreader support for the board.*?\\n?/g, '').trim();
        const hasLoadingUi = Boolean(
          document.querySelector('[role="progressbar"], [class*="progress_bar" i], [class*="loading_bar" i], [class*="file_loading" i], [data-testid*="loading" i]') ||
          /\\b(?:Loading|Đang tải)\\b/i.test(cleaned)
        );
        if (hasLoadingUi) return { ready: false };
        const hasShare = !!document.querySelector('[data-testid*="share"], button[aria-label*="Share"]');
        const hasLeft = /\\b(?:Layers|Pages|Assets|Design|Inspect|Dev Mode)\\b/.test(cleaned);
        const hasUiToggle = !!document.querySelector('button[aria-label="Show UI"], button[aria-label="Minimize UI"], button[aria-label="Main menu"], [data-testid*="filename"]');
        if (!hasCanvas || (!hasLeft && !hasShare && !hasUiToggle)) return { ready: false };
        return { ready: true, title: document.title, url: href };
      })()`,
      95000,
      1100,
      2500
    )

    if (!state || state.needsLogin || !state.ready) {
      if (state?.needsLogin) setAuthFlag('figma', false)
      return {
        ok: false,
        needsLogin: Boolean(state?.needsLogin),
        site: 'figma',
        ...fallbackMeta,
        ...(apiError ? { apiError, apiStatus } : {}),
        error: state?.needsLogin ? 'Figma sign-in required in Accounts' : `Timed out loading Figma canvas${apiError ? ` (API: ${apiError})` : ''}`
      }
    }
    setAuthFlag('figma', true)

    if (skipLoadForKnownOverview || isApiOrCacheOverview) {
      if (knownOvKey && _knownOverviewKeys) _knownOverviewKeys.add(knownOvKey)
      const resolved = await findAndCaptureInOpenFigma(win, {
        url,
        parsed: parsedTarget,
        queries: searchQueries,
        overviewNodeId: parsedTarget?.nodeId || '',
        outPath
      })
      if (resolved?.ok) {
        return {
          ...resolved,
          ...(apiError ? { apiError, apiStatus } : {})
        }
      }
      return {
        ok: false,
        isOverview: true,
        isTooZoomedOut: true,
        needsLogin: false,
        ...fallbackMeta,
        nodeId: parsedTarget?.nodeId || '',
        fileKey: parsedTarget?.fileKey || '',
        branchKey: parsedTarget?.branchKey || '',
        ...(apiError ? { apiError, apiStatus } : {}),
        error: `Figma node ${parsedTarget?.nodeId || ''} is an overview/oversized container and no matching screen frame was found via search.`
      }
    }

    await sleep(sameOpenFile ? 500 : 1600)
    win.webContents.focus()

    const uiMeta = await readFigmaUiMeta(win, state.title || 'Figma')
    if (!fallbackMeta.fileName && uiMeta.fileName) fallbackMeta.fileName = uiMeta.fileName
    if (!fallbackMeta.pageName && uiMeta.pageName) fallbackMeta.pageName = uiMeta.pageName
    if (!fallbackMeta.frameName && uiMeta.selectedName) fallbackMeta.frameName = uiMeta.selectedName

    await minimizeFigmaUiAndComments(win)
    if (zoom && String(url).includes('node-id=')) {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '2', modifiers: ['shift'] })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '2', modifiers: ['shift'] })
      await sleep(2200)
    } else {
      await sleep(1000)
    }

    let zoomPct = await readFigmaZoomPct(win)

    if (zoomPct > 160) {
      for (let z = 0; z < 4; z++) {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '-' })
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '-' })
        await sleep(220)
      }
      await sleep(500)
      zoomPct = await readFigmaZoomPct(win)
    }

    if (skipOverview && zoomPct > 0 && zoomPct <= 18) {
      if (knownOvKey && _knownOverviewKeys) _knownOverviewKeys.add(knownOvKey)
      if (autoResolve && Array.isArray(searchQueries) && searchQueries.length) {
        const resolved = await findAndCaptureInOpenFigma(win, {
          url,
          parsed: parsedTarget,
          queries: searchQueries,
          overviewNodeId: parsedTarget?.nodeId || '',
          outPath
        })
        if (resolved?.ok) {
          return {
            ...resolved,
            ...(apiError ? { apiError, apiStatus } : {})
          }
        }
      }
      return {
        ok: false,
        isOverview: true,
        isTooZoomedOut: true,
        zoomPct,
        needsLogin: false,
        ...fallbackMeta,
        nodeId: parsedTarget?.nodeId || '',
        fileKey: parsedTarget?.fileKey || '',
        branchKey: parsedTarget?.branchKey || '',
        ...(apiError ? { apiError, apiStatus } : {}),
        error: `Figma URL points to board overview or oversized column (${zoomPct}% zoom); skipped blurry screenshot.`
      }
    }

    let pngBuf = null
    if (outPath) {
      pngBuf = await capturePngBuffer(win)
      if (!pngBuf || pngBuf.length < 1000) {
        return { ok: false, needsLogin: false, ...fallbackMeta, ...(apiError ? { apiError, apiStatus } : {}), error: 'Captured Figma image buffer was empty' }
      }
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, pngBuf)
    }

    const title = uiMeta.title || state.title || 'Figma'
    const resolvedFrameName = fallbackMeta.frameName || uiMeta.pageName || ''
    return {
      ok: true,
      via: 'headless',
      needsLogin: false,
      title,
      ...(zoomPct > 0 ? { zoomPct } : {}),
      ...(zoomPct > 0 && zoomPct <= 18 ? { isTooZoomedOut: true } : {}),
      ...fallbackMeta,
      frameName: resolvedFrameName,
      nodeId: parsedTarget?.nodeId || '',
      fileKey: parsedTarget?.fileKey || '',
      branchKey: parsedTarget?.branchKey || '',
      ...(apiError ? { apiError, apiStatus } : {}),
      url: state.url || url,
      anchor: `${resolvedFrameName || title} (${url.match(/node-id=[^&]+/)?.[0] || 'page'})`,
      outPath,
      byteLength: pngBuf ? pngBuf.length : 0
    }
  })
}

function checkLocalhost(url, opts = {}) {
  return enqueueJob(async () => {
    const win = getWorkerWindow()
    const consoleErrors = []
    const onConsole = (_ev, level, message, line, sourceId) => {
      const msgStr = String(message || '')
      if (level >= 2 && !msgStr.includes('Electron Security Warning')) {
        consoleErrors.push({ level, message: msgStr.slice(0, 300), source: sourceId || '', line })
      }
    }
    win.webContents.on('console-message', onConsole)
    const origBounds = win.getContentBounds ? win.getContentBounds() : { width: 1280, height: 800 }
    try {
      if (win.setContentSize) win.setContentSize(1280, 800)
      await navigateWorker(win, url, 10000)
      await sleep(1800)
      let autoLoggedIn = false
      const isStagingTarget = /scalably\.com/i.test(String(url || ''))
      if (isStagingTarget) {
        const needsStagingLogin = await win.webContents.executeJavaScript(
          `location.href.toLowerCase().includes('/login') || Boolean(document.querySelector('input[type="password"]'))`,
          true
        ).catch(() => false)
        if (needsStagingLogin) {
          const attempt = await tryAutoLoginInWindow(win, 'staging', url)
          if (attempt.ok) {
            autoLoggedIn = true
            await sleep(1800)
          }
        }
      }
      const metrics = await win.webContents.executeJavaScript(
        `(() => ({
          title: document.title,
          url: location.href,
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          textLength: (document.body?.innerText || '').trim().length
        }))()`,
        true
      )

      // Opt-in Mobile QA (390x844) — ONLY runs when explicitly requested (opts.checkMobile === true) for mobile/responsive tasks
      let mobile = null
      if (opts.checkMobile === true && win.setContentSize) {
        try {
          win.setContentSize(390, 844)
          await sleep(600)
          mobile = await win.webContents.executeJavaScript(
            `(() => {
              const vw = document.documentElement.clientWidth || 390;
              const sw = document.documentElement.scrollWidth || vw;
              const mainEl = document.querySelector('main') || document.querySelector('[class*="container"]') || document.body;
              const cs = mainEl ? getComputedStyle(mainEl) : null;
              const padL = cs ? parseFloat(cs.paddingLeft || '0') : 0;
              const padR = cs ? parseFloat(cs.paddingRight || '0') : 0;
              const controls = [...document.querySelectorAll('button, input, select, a[role="button"]')].filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.top >= 0 && r.top < 1200;
              });
              const clippedCount = controls.filter((el) => el.getBoundingClientRect().right > vw + 4).length;
              return {
                viewportWidth: vw,
                scrollWidth: sw,
                overflowX: sw > vw + 2,
                containerPaddingX: Math.round(padL + padR),
                clippedCount
              };
            })()`,
            true
          )
        } catch { }
      }

      return { ok: true, autoLoggedIn, ...metrics, ...(mobile ? { mobile } : {}), consoleErrors }
    } finally {
      if (win.setContentSize && !win.isDestroyed()) {
        try { win.setContentSize(origBounds.width || 1280, origBounds.height || 800) } catch { }
      }
      win.webContents.removeListener('console-message', onConsole)
    }
  })
}

async function probeWindowAuth(win) {
  if (!win || win.isDestroyed()) return
  try {
    const info = await win.webContents.executeJavaScript(
      `(() => {
        const href = location.href;
        const txt = (document.body?.innerText || '').trim();
        const hasEmailOrPwd = !!document.querySelector('input[name="email"], input[name="password"], input[type="password"]');
        return {
          href,
          hasEmailOrPwd,
          textLen: txt.length,
          hasDiscordNav: !!document.querySelector('nav[aria-label], a[href*="/channels/@me/"]'),
          hasFigmaCanvas: !!document.querySelector('canvas')
        };
      })()`,
      true
    )
    const u = String(info?.href || '').toLowerCase()
    if (u.includes('discord.com') && u.includes('/channels/') && !u.includes('/login') && !info.hasEmailOrPwd && info.hasDiscordNav) {
      setAuthFlag('discord', true)
    }
    if (u.includes('md.is.community') && u.includes('/workspace') && !u.includes('/login') && !info.hasEmailOrPwd && info.textLen > 80) {
      setAuthFlag('md', true)
    }
    if (u.includes('figma.com') && (u.includes('/design/') || u.includes('/files/') || info.hasFigmaCanvas) && !u.includes('/login') && !info.hasEmailOrPwd) {
      setAuthFlag('figma', true)
    }
  } catch { }
}

async function checkAccounts() {
  const ses = getAgentSession()
  const cookies = await ses.cookies.get({})
  for (const w of openLoginWins) {
    await probeWindowAuth(w)
  }
  const saved = readAuthState()
  const figmaCookie = cookies.some((c) => String(c.domain || '').includes('figma.com') && /authn|session/i.test(c.name))
  if (figmaCookie && !saved.figma) setAuthFlag('figma', true)
  return {
    discord: saved.discord,
    md: saved.md,
    figma: saved.figma || figmaCookie
  }
}

async function verifyAccountsHeadless(urls = {}) {
  if (verifyInFlight) return verifyInFlight
  verifyInFlight = (async () => {
    const saved = await checkAccounts()
    if (!saved.discord && urls.discord) {
      await enqueueJob(async () => {
        const win = getWorkerWindow()
        await navigateWorker(win, urls.discord, 10000)
        await sleep(1600)
        await probeWindowAuth(win)
      })
    }
    if (!saved.md && urls.md) {
      await enqueueJob(async () => {
        const win = getWorkerWindow()
        await navigateWorker(win, urls.md, 10000)
        await sleep(1600)
        await probeWindowAuth(win)
      })
    }
    if (!saved.figma && urls.figma) {
      await enqueueJob(async () => {
        const win = getWorkerWindow()
        await navigateWorker(win, urls.figma, 10000)
        await sleep(1600)
        await probeWindowAuth(win)
      })
    }
    return await checkAccounts()
  })().finally(() => {
    verifyInFlight = null
  })
  return verifyInFlight
}

function openLoginWindow(targetUrl, parentWindow) {
  let targetHost = ''
  try {
    const parsed = new URL(String(targetUrl || ''))
    if (!/^https?:$/.test(parsed.protocol)) return { ok: false, error: 'Unsupported URL scheme' }
    targetHost = parsed.hostname.replace(/^www\./, '')
  } catch {
    return { ok: false, error: 'Invalid login URL' }
  }

  for (const w of openLoginWins) {
    if (!w || w.isDestroyed()) continue
    try {
      const curHost = new URL(w.webContents.getURL()).hostname.replace(/^www\./, '')
      if (curHost && targetHost && (curHost.includes(targetHost) || targetHost.includes(curHost))) {
        if (w.isMinimized()) w.restore()
        w.show()
        w.focus()
        return { ok: true, reused: true }
      }
    } catch { }
  }

  getAgentSession()
  const authWin = new BrowserWindow({
    width: 1220,
    height: 820,
    parent: parentWindow && !parentWindow.isDestroyed() ? parentWindow : undefined,
    title: 'SCALVIS — Sign In Once (Saved for Headless Mode)',
    autoHideMenuBar: true,
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  openLoginWins.add(authWin)
  authWin.setMenuBarVisibility(false)
  authWin.webContents.setWindowOpenHandler(() => ({ action: 'allow' }))
  authWin.webContents.on('did-finish-load', () => probeWindowAuth(authWin))
  authWin.webContents.on('did-navigate-in-page', () => probeWindowAuth(authWin))
  authWin.on('close', () => { probeWindowAuth(authWin).catch(() => {}) })
  authWin.on('closed', () => openLoginWins.delete(authWin))
  authWin.loadURL(targetUrl)
  return { ok: true }
}

// ---- Discord watcher: one passive offscreen window per contact, observing the page the user would see ----
const WATCH_POLL_MS = 2500
const WATCH_BUFFER_MAX = 120
const watchers = new Map()

function getDiscordCursorsPath() {
  return path.join(app.getPath('userData'), 'discord-cursors.json')
}

function extractSnowflakeBigInt(rawId) {
  const m = String(rawId || '').match(/(\d{15,22})$/)
  try { return m ? BigInt(m[1]) : 0n } catch { return 0n }
}

function readDiscordCursors() {
  try {
    const file = getDiscordCursorsPath()
    if (!fs.existsSync(file)) return {}
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveDiscordCursor(key, messageId) {
  const sf = extractSnowflakeBigInt(messageId)
  if (!key || sf <= 0n) return
  try {
    const cursors = readDiscordCursors()
    const prev = extractSnowflakeBigInt(cursors[key])
    if (sf <= prev) return
    cursors[key] = sf.toString()
    const file = getDiscordCursorsPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(cursors, null, 2), 'utf8')
  } catch { }
}

const WATCH_SCRIPT = `(() => {
  const discordImages = ${DISCORD_IMAGES_FN};
  const href = location.href;
  if (href.includes('/login') || document.querySelector('input[name="email"], input[name="password"]')) return { needsLogin: true, url: href };
  const nodes = [...document.querySelectorAll('li[id^="chat-messages-"]')];
  if (!nodes.length) return { ready: false, url: href };
  const pathParts = href.split('?')[0].split('/').filter(Boolean);
  // Keep offscreen watcher pinned to the newest live messages at the bottom
  const jtp = document.querySelector('[class*="jumpToPresentBar"] button, button[class*="jumpToPresentBar"]');
  if (jtp) { try { jtp.click(); } catch {} }
  const chIdx = pathParts.indexOf('channels');
  const channelId = (chIdx >= 0 && pathParts.length >= chIdx + 3) ? String(pathParts[chIdx + 2] || '') : '';
  const baseChanUrl = (chIdx >= 0 && pathParts.length >= chIdx + 3) ? ('https://discord.com/channels/' + pathParts[chIdx + 1] + '/' + pathParts[chIdx + 2]) : '';
  const readReactions = ${DISCORD_REACTIONS_FN};
  const msgs = nodes.slice(-50).map((li) => {
    const timeEl = li.querySelector('time');
    const ownContentEl = [...li.querySelectorAll('[id^="message-content-"]')].find((el) => !el.closest('[id^="message-reply-context-"]') && !el.closest('[id^="message-accessories-"]'));
    const ownText = ownContentEl?.innerText?.trim() || '';
    const fwdEls = [...li.querySelectorAll('[id^="message-accessories-"] [class*="markup"], [class*="messageSnapshot"] [class*="markup"], [class*="embedTitle"], [class*="embedDescription"]')].filter((el) => el !== ownContentEl && !el.closest('[id^="message-reply-context-"]'));
    const fwdParts = [];
    for (const fe of fwdEls) {
      const t = (fe.innerText || '').trim();
      if (t && t !== ownText && !fwdParts.includes(t)) fwdParts.push(t);
    }
    const contentText = [ownText, fwdParts.length ? ('[Chuyển tiếp] ' + fwdParts.join(' | ')) : ''].filter(Boolean).join('\\n');
    const replyBox = li.querySelector('[id^="message-reply-context-"]');
    const replyTo = replyBox?.querySelector('[class*="username"]')?.textContent?.trim() || '';
    const replyContentEl = replyBox?.querySelector('[id^="message-content-"], [class*="repliedTextContent"], [class*="repliedTextPreview"]');
    const replyToText = replyContentEl?.innerText?.trim() || '';
    const replyIdPart = String(replyContentEl?.id || '').split('-').pop() || '';
    const replyToId = /^[0-9]{15,22}$/.test(replyIdPart) ? replyIdPart : '';
    const replyToUrl = (replyToId && baseChanUrl) ? (baseChanUrl + '/' + replyToId) : '';
    return {
      id: li.id.replace('chat-messages-', ''),
      channelId,
      author: li.querySelector('h3 span[class*="username"]')?.textContent?.trim() || '',
      time: timeEl?.getAttribute('datetime') || '',
      timeLabel: timeEl?.getAttribute('aria-label') || '',
      text: contentText,
      images: discordImages(li),
      reactions: readReactions(li),
      mentioned: /mentioned/.test(li.className) || !!li.querySelector('[class*="mentioned"]'),
      replyTo,
      ...(replyToText ? { replyToText: replyToText.slice(0, 220) } : {}),
      ...(replyToId ? { replyToId } : {}),
      ...(replyToUrl ? { replyToUrl } : {})
    };
  });
  return { ready: true, url: href, channelId, title: document.title, messages: msgs };
})()`

function watchStatus(w) {
  const lastMsg = w.messages.length ? w.messages[w.messages.length - 1] : null
  const lastSnowflake = lastMsg ? String(lastMsg.id || '').split('-').pop() : ''
  return {
    key: w.key,
    state: w.state,
    error: w.error,
    title: w.title,
    url: w.url,
    resolvedUrl: w.resolvedUrl,
    count: w.messages.length,
    lastMessageId: /^\d{15,22}$/.test(lastSnowflake) ? lastSnowflake : '',
    lastMessageAt: w.lastMessageAt
  }
}

const WATCH_MAX_ATTEMPTS = 3

function setWatchState(w, state, error = '') {
  if (w.state === state && w.error === error) return
  w.state = state
  w.error = error
  if (state === 'live') w.attempts = 0
  w.onEvent?.({ type: 'status', key: w.key, status: watchStatus(w), resolvedUrl: w.resolvedUrl })
  // Several windows opening at once can make the Quick Switcher miss; retry a few times, staggered.
  if (state === 'error' && !w.stopped && w.attempts < WATCH_MAX_ATTEMPTS && !/đăng nhập/i.test(error)) {
    w.attempts += 1
    clearTimeout(w.retryTimer)
    w.retryTimer = setTimeout(() => {
      if (w.stopped) return
      teardownWatcher(w)
      startWatcherWindow(w).catch((err) => setWatchState(w, 'error', String(err?.message || err)))
    }, 20000 * w.attempts)
  }
}

async function startWatcherWindow(w) {
  getAgentSession()
  const win = new BrowserWindow({
    width: 1100,
    height: 800,
    show: false,
    webPreferences: {
      partition: PARTITION,
      offscreen: true,
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  w.win = win
  win.webContents.setAudioMuted(true)
  win.webContents.setFrameRate(1)
  win.webContents.on('render-process-gone', () => restartWatcher(w, 'Trang Discord bị dừng, đang mở lại…'))
  win.on('closed', () => { if (w.win === win) w.win = null })
  setWatchState(w, 'connecting')

  await Promise.race([win.loadURL(w.url).catch(() => { }), sleep(20000)])
  if (w.stopped || win.isDestroyed()) return
  if (DISCORD_HOME_RE.test(win.webContents.getURL())) {
    if (!w.target && !w.handle) {
      setWatchState(w, 'error', 'URL contact chỉ là trang chủ Discord. Dán link kênh/DM vào Edit Contact.')
      return
    }
    const opened = await openDiscordTarget(win, { target: w.target, handle: w.handle })
    // Never leave the hidden window focused, so Discord does not mark messages as read.
    win.blur()
    if (w.stopped || win.isDestroyed()) return
    if (!opened.ok) {
      setWatchState(w, 'error', opened.error)
      return
    }
  }
  const href = win.webContents.getURL()
  if (/\/channels\/[^/]+\/\d+/.test(href)) w.resolvedUrl = href
  w.timer = setInterval(() => pollWatcher(w), WATCH_POLL_MS)
  pollWatcher(w)
}

async function pollWatcher(w) {
  const win = w.win
  if (w.polling || !win || win.isDestroyed()) return
  w.polling = true
  try {
    const res = await Promise.race([
      win.webContents.executeJavaScript(WATCH_SCRIPT, true),
      sleep(4000).then(() => null)
    ]).catch(() => null)
    if (res?.needsLogin) {
      setAuthFlag('discord', false)
      setWatchState(w, 'error', 'Cần đăng nhập Discord trong Connections.')
      return
    }
    if (!res?.ready) {
      w.misses += 1
      if (w.state !== 'live' && w.misses > 12) setWatchState(w, 'error', 'Không tải được tin nhắn của kênh này.')
      return
    }
    w.misses = 0
    w.title = res.title || w.title
    let lastAuthor = ''
    for (const m of res.messages) {
      if (m.author) lastAuthor = m.author
      else m.author = lastAuthor
    }
    const firstLoad = w.state !== 'live'
    const savedCursor = firstLoad ? extractSnowflakeBigInt(readDiscordCursors()[w.key]) : 0n
    const fresh = []
    const reactionEvents = []
    const byId = new Map(w.messages.map((m) => [m.id, m]))
    const chanId = String(res.channelId || '').trim()
    let maxSnowflake = savedCursor
    for (const m of res.messages) {
      const mSf = extractSnowflakeBigInt(m.id)
      const msgSnowflake = mSf > 0n ? mSf.toString() : String(m.id || '').split('-').pop()
      if (mSf > maxSnowflake) maxSnowflake = mSf

      // Track reaction diffs (✅/🔄/😇/❤️) on every visible message in both DMs and server channels (0 tokens)
      const nextReacts = Array.isArray(m.reactions) ? m.reactions : []
      const nextMap = new Map()
      for (const r of nextReacts) {
        if (r?.emoji) nextMap.set(String(r.emoji), Number(r.count || 1))
      }
      const prevMap = w.reactionState.get(msgSnowflake) || new Map()
      for (const [emoji, count] of nextMap.entries()) {
        const prevCount = prevMap.get(emoji) || 0
        if (firstLoad || count > prevCount) {
          reactionEvents.push({
            action: 'add',
            emojiName: emoji,
            count,
            channelId: String(m.channelId || chanId),
            messageId: msgSnowflake,
            isInitialSync: firstLoad,
            source: 'watcher'
          })
        }
      }
      if (!firstLoad) {
        for (const [emoji, prevCount] of prevMap.entries()) {
          if (prevCount > 0 && !nextMap.has(emoji)) {
            reactionEvents.push({
              action: 'remove',
              emojiName: emoji,
              count: 0,
              channelId: String(m.channelId || chanId),
              messageId: msgSnowflake,
              isInitialSync: false,
              source: 'watcher'
            })
          }
        }
      }
      w.reactionState.set(msgSnowflake, nextMap)

      if (w.seen.has(m.id)) {
        // Attachments & reactions render/update dynamically after initial text.
        const known = byId.get(m.id)
        if (known) {
          if (m.images?.length > (known.images?.length || 0)) known.images = m.images
          known.reactions = nextReacts
          if (chanId && !known.channelId) known.channelId = chanId
        }
        continue
      }
      w.seen.add(m.id)
      w.messages.push(m)
      if (!firstLoad) {
        fresh.push(m)
      } else if (savedCursor > 0n && mSf > savedCursor) {
        // Offline catch-up: message arrived while SCALVIS was closed!
        fresh.push({ ...m, catchup: true })
      }
    }
    if (maxSnowflake > 0n) saveDiscordCursor(w.key, maxSnowflake.toString())
    if (w.messages.length > WATCH_BUFFER_MAX) w.messages.splice(0, w.messages.length - WATCH_BUFFER_MAX)
    if (w.seen.size > WATCH_BUFFER_MAX * 4) w.seen = new Set(w.messages.map((m) => m.id))
    if (w.reactionState.size > WATCH_BUFFER_MAX * 4) {
      const keepIds = new Set(w.messages.map((m) => String(m.id || '').split('-').pop()))
      for (const k of [...w.reactionState.keys()]) {
        if (!keepIds.has(k)) w.reactionState.delete(k)
      }
    }
    if (firstLoad) {
      setAuthFlag('discord', true)
      setWatchState(w, 'live')
    }
    for (const m of fresh) {
      w.lastMessageAt = new Date().toISOString()
      w.onEvent?.({ type: 'message', key: w.key, message: m, catchup: Boolean(m.catchup) })
    }
    for (const rev of reactionEvents) {
      w.onEvent?.({ type: 'reaction', key: w.key, ...rev })
    }
  } finally {
    w.polling = false
  }
}

function teardownWatcher(w) {
  clearInterval(w.timer)
  w.timer = null
  if (w.stopped) clearTimeout(w.retryTimer)
  try { if (w.win && !w.win.isDestroyed()) w.win.destroy() } catch { }
  w.win = null
}

function restartWatcher(w, reason) {
  if (w.stopped) return
  teardownWatcher(w)
  setWatchState(w, 'connecting', reason)
  setTimeout(() => { if (!w.stopped) startWatcherWindow(w) }, 5000)
}

function stripDiscordMessageUrl(rawUrl) {
  const s = String(rawUrl || '').trim().split('?')[0].split('#')[0]
  const m = s.match(/^(https?:\/\/(?:www\.)?discord\.com\/channels\/(?:@me|\d+)\/\d+)(?:\/\d+)?\/?$/i)
  return m ? m[1] : String(rawUrl || '').trim()
}

function watchDiscord(spec, onEvent) {
  const key = String(spec.key || '')
  const url = stripDiscordMessageUrl(spec.url || '')
  if (!key || !/^https?:\/\/(?:www\.)?discord\.com\//i.test(url)) return null
  const existing = watchers.get(key)
  if (existing && (existing.url === url || existing.resolvedUrl === url)) {
    existing.onEvent = onEvent
    return watchStatus(existing)
  }
  if (existing) unwatchDiscord(key)
  const w = {
    key,
    url,
    target: String(spec.target || '').trim(),
    handle: String(spec.handle || '').trim(),
    onEvent,
    win: null,
    timer: null,
    polling: false,
    stopped: false,
    misses: 0,
    attempts: 0,
    retryTimer: null,
    seen: new Set(),
    reactionState: new Map(),
    messages: [],
    state: 'idle',
    error: '',
    title: '',
    resolvedUrl: '',
    lastMessageAt: ''
  }
  watchers.set(key, w)
  startWatcherWindow(w).catch((err) => setWatchState(w, 'error', String(err?.message || err)))
  return watchStatus(w)
}

function unwatchDiscord(key) {
  const w = watchers.get(key)
  if (!w) return
  w.stopped = true
  teardownWatcher(w)
  watchers.delete(key)
}

function stopAllDiscordWatches() {
  for (const key of [...watchers.keys()]) unwatchDiscord(key)
}

function getDiscordWatch(key) {
  const w = watchers.get(key)
  return w ? { ...watchStatus(w), messages: w.messages.slice() } : null
}

function listDiscordWatches() {
  return [...watchers.values()].map(watchStatus)
}

function destroyHeadlessWorker() {
  stopDiscordKeepAlive()
  stopAllDiscordWatches()
  try {
    if (workerWin && !workerWin.isDestroyed()) workerWin.destroy()
  } catch { }
}

async function reactDiscordMessage({ url, emoji = '😇' }) {
  return enqueueJob(async () => {
    const targetUrl = String(url || '').trim()
    if (!/discord\.com\/channels\//i.test(targetUrl)) {
      return { ok: false, error: 'Discord message URL is required' }
    }
    const win = getWorkerWindow()
    await navigateWorker(win, targetUrl, 18000)

    const msgIdMatch = targetUrl.split('?')[0].match(/(\d{15,22})$/)
    const targetId = msgIdMatch ? msgIdMatch[1] : ''

    const buildFindLiHelpers = () => `
      const tid = ${JSON.stringify(targetId)};
      const targetEmoji = ${JSON.stringify(emoji)};
      const findTargetLi = () => {
        const nodes = [...document.querySelectorAll('li[id^="chat-messages-"]')];
        return tid
          ? nodes.find((n) => n.id.endsWith('-' + tid) || n.id === 'chat-messages-' + tid)
          : nodes[nodes.length - 1];
      };
      const isToolbarEl = (el) => Boolean(
        el.closest('[class*="buttonContainer"], [class*="buttonsInner"], [class*="popover"], [role="toolbar"], [aria-label="Message Actions"]')
      );
      const matchesTargetEmoji = (el) => {
        const img = el.tagName === 'IMG' ? el : el.querySelector('img');
        const text = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('alt') || '',
          el.getAttribute('data-name') || '',
          img?.getAttribute('alt') || '',
          img?.getAttribute('aria-label') || '',
          img?.getAttribute('data-name') || '',
          el.textContent || ''
        ].join(' ');
        return text.includes(targetEmoji) || /\\binnocent\\b|:innocent:/i.test(text);
      };
      const getReactionPillOnLi = (li) => {
        if (!li) return null;
        const pills = [...li.querySelectorAll('[id^="message-accessories-"] [class*="reaction"], [class*="reactions"] [class*="reaction"]')].filter((el) => {
          if (isToolbarEl(el)) return false;
          const cls = String(el.className || '');
          // Skip outer reactions wrapper; keep individual reaction pill / inner button
          if (/\\breactions[_\\s-]|^reactions$/i.test(cls) && !/reactionInner|reactionMe/i.test(cls)) return false;
          return matchesTargetEmoji(el);
        });
        return pills[0] || null;
      };
      const isReactedByMe = (pill) => {
        if (!pill) return false;
        const host = pill.closest('[class*="reaction"]') || pill;
        const btn = host.matches('[role="button"], button') ? host : host.querySelector('[role="button"], button');
        const cls = String(host.className || '') + ' ' + String(pill.className || '');
        if (/reactionMe/i.test(cls)) return true;
        if (btn && btn.getAttribute('aria-pressed') === 'true') return true;
        return false;
      };
    `

    const verifyReactedOnLi = async (waitMs = 1000) => {
      for (let i = 0; i < 4; i++) {
        await sleep(i === 0 ? waitMs : 450)
        const v = await win.webContents.executeJavaScript(`(() => {
          ${buildFindLiHelpers()}
          const li = findTargetLi();
          if (!li) return { ok: false, reason: 'li-missing' };
          const pill = getReactionPillOnLi(li);
          if (!pill) return { ok: false, reason: 'no-pill' };
          return { ok: true, byMe: isReactedByMe(pill) };
        })()`, true)
        if (v?.ok) return v
      }
      return { ok: false, reason: 'not-verified' }
    }

    // Wait up to 8s for Discord Web to hydrate and scroll to the target message
    let prep = null
    for (let attempt = 0; attempt < 16; attempt++) {
      await sleep(500)
      const check = await win.webContents.executeJavaScript(`(() => {
        const href = location.href.toLowerCase();
        const needsLogin = href.includes('/login') || Boolean(document.querySelector('input[type="password"]'));
        if (needsLogin) return { needsLogin: true };
        ${buildFindLiHelpers()}
        const li = findTargetLi();
        if (!li) return { found: false, count: document.querySelectorAll('li[id^="chat-messages-"]').length };
        li.scrollIntoView({ block: 'center' });
        const pill = getReactionPillOnLi(li);
        if (pill && isReactedByMe(pill)) return { found: true, already: true };
        const r = li.getBoundingClientRect();
        return {
          found: true,
          already: false,
          hasOtherPill: Boolean(pill),
          x: Math.round(r.left + Math.min(180, Math.max(40, r.width * 0.4))),
          y: Math.round(r.top + Math.min(28, Math.max(12, r.height * 0.4)))
        };
      })()`, true)
      if (check?.needsLogin) {
        return { ok: false, needsLogin: true, error: 'Discord Web chưa đăng nhập trong Accounts' }
      }
      if (check?.found) {
        prep = check
        break
      }
    }

    if (!prep?.found) return { ok: false, error: `Không tìm thấy tin nhắn ${targetId || '(cuối)'} trên trang Discord` }
    if (prep.already) return { ok: true, alreadyReacted: true }

    // Fast path: someone else already reacted with the same emoji on THIS message -> click that pill to join
    if (prep.hasOtherPill) {
      await win.webContents.executeJavaScript(`(() => {
        ${buildFindLiHelpers()}
        const li = findTargetLi();
        const pill = getReactionPillOnLi(li);
        if (pill && !isReactedByMe(pill)) {
          const btn = pill.matches('[role="button"], button') ? pill : (pill.querySelector('[role="button"], button') || pill);
          btn.click();
        }
      })()`, true)
      const v = await verifyReactedOnLi(900)
      if (v.ok && v.byMe) return { ok: true, reacted: true, verified: true, method: 'existing-pill' }
    }

    const pickEmojiInPicker = async () => {
      await sleep(650)
      const searchOk = await win.webContents.executeJavaScript(`(() => {
        const inp = document.querySelector('[id*="emoji-picker"] input, [class*="emojiPicker"] input, input[placeholder*="emoji" i], input[aria-label*="emoji" i], input[placeholder*="Tìm" i]');
        if (!inp) return false;
        inp.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(inp, 'innocent');
        else inp.value = 'innocent';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`, true)
      if (!searchOk) {
        for (const ch of 'innocent') {
          win.webContents.sendInputEvent({ type: 'char', keyCode: ch })
        }
      }
      await sleep(750)
      const picked = await win.webContents.executeJavaScript(`(() => {
        const root = document.querySelector('[id*="emoji-picker"], [class*="emojiPicker"], [role="dialog"]') || document;
        const items = [...root.querySelectorAll('[role="gridcell"] button, [class*="emojiItem"] button, [data-type="emoji"], button[data-name]')];
        const item = items.find((b) => {
          const img = b.querySelector('img');
          const s = (b.getAttribute('aria-label') || '') + ' ' + (img?.getAttribute('alt') || '') + ' ' + (b.dataset?.name || '');
          return /\\binnocent\\b|:innocent:/i.test(s) || s.includes(${JSON.stringify(emoji)});
        });
        if (item) { item.click(); return true; }
        return false;
      })()`, true)
      return Boolean(picked)
    }

    // Path A: Hover THIS message row (li) and click quick reaction or Add Reaction button INSIDE li ONLY
    await win.webContents.executeJavaScript(`(() => {
      ${buildFindLiHelpers()}
      const li = findTargetLi();
      if (li) {
        li.scrollIntoView({ block: 'center' });
        const r = li.getBoundingClientRect();
        const cx = Math.round(r.left + Math.min(180, Math.max(40, r.width * 0.4)));
        const cy = Math.round(r.top + Math.min(28, Math.max(12, r.height * 0.4)));
        li.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: cx, clientY: cy }));
        li.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, clientX: cx, clientY: cy }));
        li.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: cx, clientY: cy }));
      }
    })()`, true)
    win.webContents.sendInputEvent({ type: 'mouseMove', x: prep.x, y: prep.y })
    await sleep(650)

    const clickedDirect = await win.webContents.executeJavaScript(`(() => {
      ${buildFindLiHelpers()}
      const li = findTargetLi();
      if (!li) return 'no-li';
      // Scope strictly to buttons INSIDE li's action toolbar (never other messages!)
      const toolbar = li.querySelector('[class*="buttonContainer"], [class*="buttonsInner"], [aria-label="Message Actions"]') || li;
      const btns = [...toolbar.querySelectorAll('[role="button"], button')].filter((b) => !b.closest('[id^="message-accessories-"]'));
      const direct = btns.find((b) => matchesTargetEmoji(b));
      if (direct) { direct.click(); return 'direct'; }
      const addBtn = btns.find((b) => /add reaction|thêm biểu cảm|thêm cảm xúc|thả cảm xúc|react/i.test(b.getAttribute('aria-label') || ''));
      if (addBtn) { addBtn.click(); return 'picker'; }
      return 'none';
    })()`, true)

    if (clickedDirect === 'direct') {
      const v = await verifyReactedOnLi(950)
      if (v.ok) return { ok: true, reacted: true, verified: true, method: 'hover-direct' }
    }
    if (clickedDirect === 'picker' && await pickEmojiInPicker()) {
      const v = await verifyReactedOnLi(950)
      if (v.ok) return { ok: true, reacted: true, verified: true, method: 'hover-picker' }
    }

    // Close any stray menu/picker before Path B
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await sleep(250)

    // Path B: Right-click context menu on THIS message (works reliably even in offscreen/hidden Electron window)
    const ctxCoords = await win.webContents.executeJavaScript(`(() => {
      ${buildFindLiHelpers()}
      const li = findTargetLi();
      if (!li) return null;
      li.scrollIntoView({ block: 'center' });
      const target = li.querySelector('[id^="message-content-"]') || li;
      const r = target.getBoundingClientRect();
      const cx = Math.round(r.left + Math.min(140, Math.max(20, r.width * 0.35)));
      const cy = Math.round(r.top + Math.min(20, Math.max(8, r.height * 0.4)));
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: cx, clientY: cy }));
      return { cx, cy };
    })()`, true)
    await sleep(600)

    const ctxResult = await win.webContents.executeJavaScript(`(() => {
      const menu = document.querySelector('[role="menu"]');
      if (!menu) return 'no-menu';
      const quick = [...menu.querySelectorAll('button, [role="menuitem"]')].find((el) => {
        const img = el.querySelector('img');
        const s = (el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '') + ' ' + (img?.getAttribute('alt') || '');
        return s.includes(${JSON.stringify(emoji)}) || /\\binnocent\\b|:innocent:/i.test(s);
      });
      if (quick) { quick.click(); return 'direct'; }
      const addItem = menu.querySelector('[id*="add-reaction"], [id*="reaction"]') ||
        [...menu.querySelectorAll('[role="menuitem"]')].find((el) => /add reaction|thêm biểu cảm|thêm cảm xúc|thả cảm xúc|biểu cảm/i.test(el.textContent || ''));
      if (addItem) { addItem.click(); return 'picker'; }
      return 'no-item';
    })()`, true)

    if (ctxResult === 'direct') {
      const v = await verifyReactedOnLi(950)
      if (v.ok) return { ok: true, reacted: true, verified: true, method: 'ctx-direct' }
    }
    if (ctxResult === 'picker' && await pickEmojiInPicker()) {
      const v = await verifyReactedOnLi(950)
      if (v.ok) return { ok: true, reacted: true, verified: true, method: 'ctx-picker' }
    }

    return {
      ok: false,
      error: `Không xác minh được biểu cảm ${emoji} xuất hiện trên tin nhắn ${targetId || '(cuối)'} (hover=${clickedDirect}, ctx=${ctxResult}, coords=${ctxCoords ? `${ctxCoords.cx},${ctxCoords.cy}` : 'none'})`
    }
  })
}

const DISCORD_COMPOSER_FN = `function findDiscordComposer() {
  const sels = [
    '[class*="channelTextArea"] [role="textbox"][contenteditable="true"]',
    '[class*="channelTextArea"] [data-slate-editor="true"][contenteditable="true"]',
    '[data-slate-editor="true"][role="textbox"][contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"][aria-label*="Message" i]',
    'div[contenteditable="true"][role="textbox"][aria-label*="tin nhắn" i]',
    '[contenteditable="true"][data-slate-editor="true"]',
    '[class*="slateTextArea"] [contenteditable="true"]'
  ];
  for (const s of sels) {
    const el = document.querySelector(s);
    if (el) return el;
  }
  const all = [...document.querySelectorAll('[contenteditable="true"]')];
  return all.find((el) => el.getAttribute('role') === 'textbox') || null;
}`

// Sends a message to a Discord channel/DM using the logged-in Discord Web worker session.
async function sendDiscordMessage({ url = '', target = '', handle = '', message = '' } = {}) {
  const text = String(message || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  if (!text) return { ok: false, error: 'Tin nhắn trống' }
  if (text.length > 1900) return { ok: false, error: 'Tin nhắn quá dài (tối đa 1900 ký tự)' }
  const rawUrl = String(url || '').trim()
  const tgt = String(target || '').trim()
  const hdl = String(handle || '').trim()
  const channelMatch = rawUrl.match(/^https?:\/\/(?:www\.)?discord(?:app)?\.com\/channels\/([^/?#]+)\/(\d+)(?:\/\d+)?/i)
  const channelUrl = channelMatch ? `https://discord.com/channels/${channelMatch[1]}/${channelMatch[2]}` : ''
  const isGenericHome = !channelUrl && (/^https?:\/\/(?:www\.)?discord(?:app)?\.com\/channels\/@me\/?$/i.test(rawUrl) || (!rawUrl && Boolean(tgt || hdl)))
  if (!channelUrl && !isGenericHome) return { ok: false, error: 'Cần link kênh/DM Discord hợp lệ' }
  if (isGenericHome && !tgt && !hdl) return { ok: false, error: 'Cần link kênh/DM Discord hợp lệ' }

  return enqueueJob(async () => {
    try {
      const win = getWorkerWindow()
      await navigateWorker(win, isGenericHome ? 'https://discord.com/channels/@me' : channelUrl, 18000)
      if (isGenericHome) {
        const opened = await openDiscordTarget(win, { target: tgt, handle: hdl })
        if (!opened.ok) return { ...opened, site: 'discord' }
        await sleep(800)
      }
      const composerCheckScript = `(() => {
        const href = location.href;
        const hasLogin = href.includes('/login') || Boolean(document.querySelector('input[name="email"], input[name="password"]'));
        ${DISCORD_COMPOSER_FN}
        const el = findDiscordComposer();
        if (hasLogin && !el) return { needsLogin: true, url: href };
        if (!el) return { ready: false, url: href };
        return { ready: true, url: href };
      })()`
      const composerReady = await waitForEval(win, composerCheckScript, 16000, 400, 2000)
      if (composerReady?.needsLogin) {
        setAuthFlag('discord', false)
        return { ok: false, needsLogin: true, site: 'discord', error: 'Discord Web chưa đăng nhập trong Accounts' }
      }
      if (!composerReady?.ready) {
        return { ok: false, site: 'discord', error: 'Không tìm thấy ô nhập tin nhắn Discord (kênh/DM có thể chưa mở)' }
      }

      const before = await win.webContents.executeJavaScript(
        `[...document.querySelectorAll('li[id^="chat-messages-"]')].map((n) => n.id)`,
        true
      ).catch(() => [])
      const beforeIds = Array.isArray(before) ? before : []

      await win.webContents.executeJavaScript(`(() => {
        ${DISCORD_COMPOSER_FN}
        const el = findDiscordComposer();
        if (!el) return false;
        el.scrollIntoView({ block: 'nearest' });
        const r = el.getBoundingClientRect();
        const cx = Math.round(r.left + Math.min(40, Math.max(8, r.width / 2)));
        const cy = Math.round(r.top + Math.min(20, Math.max(8, r.height / 2)));
        for (const type of ['mousedown', 'mouseup']) {
          el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: cx, clientY: cy }));
        }
        el.click();
        el.focus();
        return true;
      })()`, true).catch(() => false)
      win.webContents.focus()
      await sleep(250)

      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) await win.webContents.insertText(lines[i]).catch(() => {})
        if (i < lines.length - 1) {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return', modifiers: ['shift'] })
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return', modifiers: ['shift'] })
          await sleep(90)
        }
      }
      await sleep(350)

      const readComposer = async () => await win.webContents.executeJavaScript(`(() => {
        ${DISCORD_COMPOSER_FN}
        const el = findDiscordComposer();
        return el ? String(el.innerText || el.textContent || '').trim() : '';
      })()`, true).catch(() => '')
      let composed = await readComposer()
      if (!composed) {
        await win.webContents.executeJavaScript(`(() => {
          ${DISCORD_COMPOSER_FN}
          const el = findDiscordComposer();
          if (!el) return false;
          el.focus();
          document.execCommand('insertText', false, ${JSON.stringify(text)});
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(text)} }));
          return true;
        })()`, true).catch(() => false)
        await sleep(500)
        composed = await readComposer()
      }
      if (!composed) {
        return { ok: false, site: 'discord', error: 'Không nhập được nội dung vào ô tin nhắn Discord' }
      }

      const pressEnter = () => {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      }
      pressEnter()

      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim()
      const probe = norm(text).slice(0, 48)
      const shortProbe = probe.slice(0, Math.min(18, probe.length))
      let verified = null
      for (let attempt = 0; attempt < 18; attempt++) {
        await sleep(attempt === 0 ? 700 : 450)
        const state = await win.webContents.executeJavaScript(`(() => {
          const beforeIds = new Set(${JSON.stringify(beforeIds)});
          const nodes = [...document.querySelectorAll('li[id^="chat-messages-"]')];
          const fresh = nodes.filter((n) => !beforeIds.has(n.id));
          const readText = (li) => {
            const own = [...li.querySelectorAll('[id^="message-content-"], div[class*="messageContent"]')]
              .find((el) => !el.closest('[id^="message-reply-context-"]') && !el.closest('[id^="message-accessories-"]'));
            return String(own?.innerText || own?.textContent || li.innerText || '');
          };
          ${DISCORD_COMPOSER_FN}
          const el = findDiscordComposer();
          const composerText = el ? String(el.innerText || el.textContent || '').trim() : '';
          return {
            composerText,
            fresh: fresh.map((n) => ({ id: n.id, text: readText(n) })),
            href: location.href
          };
        })()`, true).catch(() => null)
        if (!state) continue
        const fresh = Array.isArray(state.fresh) ? state.fresh : []
        const matching = fresh.find((m) => {
          const t = norm(m.text)
          return (probe && t.includes(probe)) || (shortProbe.length >= 6 && t.includes(shortProbe))
        })
        if (matching) { verified = { ...matching, href: state.href }; break }
        if (!state.composerText && fresh.length) { verified = { ...fresh[fresh.length - 1], href: state.href }; break }
        if (attempt === 3 && state.composerText) {
          const clicked = await win.webContents.executeJavaScript(`(() => {
            const btns = [...document.querySelectorAll('[class*="channelTextArea"] button, [aria-label*="Send" i], [aria-label*="Gửi" i]')];
            const btn = btns.find((b) => b.tagName === 'BUTTON' && !b.disabled && /send|gửi/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')));
            if (btn) { btn.click(); return true; }
            return false;
          })()`, true).catch(() => false)
          if (!clicked) pressEnter()
        }
      }
      if (!verified) {
        return { ok: false, site: 'discord', error: 'Đã bấm gửi nhưng chưa xác minh được tin nhắn xuất hiện trên Discord. Kiểm tra lại kênh Discord trước khi gửi lại.' }
      }
      setAuthFlag('discord', true)
      const msgIdMatch = String(verified.id || '').match(/(\d{15,22})$/)
      const currentUrl = String(verified.href || '')
      const finalChannelMatch = currentUrl.match(/^https?:\/\/(?:www\.)?discord(?:app)?\.com\/channels\/([^/?#]+)\/(\d+)/i)
      const finalChannelUrl = finalChannelMatch ? `https://discord.com/channels/${finalChannelMatch[1]}/${finalChannelMatch[2]}` : (channelUrl || '')
      return {
        ok: true,
        sent: true,
        verified: true,
        channelUrl: finalChannelUrl,
        url: currentUrl || finalChannelUrl,
        ...(msgIdMatch ? { messageId: msgIdMatch[1] } : {})
      }
    } catch (err) {
      return { ok: false, site: 'discord', error: String(err?.message || err) }
    }
  })
}

async function captureDiscordMessage({ url, outPath = '', maxHeight = 1400 } = {}) {
  return enqueueJob(async () => {
    const targetUrl = String(url || '').trim()
    if (!/discord(?:app)?\.com\/channels\//i.test(targetUrl)) {
      return { ok: false, error: 'Discord message URL is required' }
    }
    const cleanUrl = targetUrl.split('?')[0]
    const msgIdMatch = cleanUrl.match(/\/channels\/[^/]+\/\d+\/(\d{15,22})$/)
    const targetId = msgIdMatch ? msgIdMatch[1] : ''
    if (!targetId) {
      return { ok: false, error: 'Cần link trỏ thẳng tới tin nhắn Discord (có message ID ở cuối URL).' }
    }

    const win = getWorkerWindow()
    let resized = false
    try {
      const curUrl = String(win.webContents.getURL() || '').split('?')[0]
      const targetChan = cleanUrl.replace(/(\/channels\/[^/]+\/\d+)\/\d+$/, '$1')
      let alreadyInDom = false
      if (curUrl.startsWith(targetChan)) {
        alreadyInDom = await win.webContents.executeJavaScript(`(() => {
          const tid = ${JSON.stringify(targetId)};
          return Boolean([...document.querySelectorAll('li[id^="chat-messages-"]')].find((n) => n.id.endsWith('-' + tid) || n.id === 'chat-messages-' + tid));
        })()`, true).catch(() => false)
      }
      if (!alreadyInDom) {
        await navigateWorker(win, targetUrl, 18000)
      }

      // Wait up to 10s for Discord Web to hydrate and find the target message <li>
      let foundInfo = null
      for (let attempt = 0; attempt < 20; attempt++) {
        await sleep(500)
        const check = await win.webContents.executeJavaScript(`(() => {
          const href = location.href.toLowerCase();
          if (href.includes('/login') || Boolean(document.querySelector('input[type="password"]'))) {
            return { needsLogin: true };
          }
          const tid = ${JSON.stringify(targetId)};
          const li = [...document.querySelectorAll('li[id^="chat-messages-"]')].find((n) => n.id.endsWith('-' + tid) || n.id === 'chat-messages-' + tid);
          if (!li) return { found: false };
          li.scrollIntoView({ block: 'start', inline: 'nearest' });
          const r = li.getBoundingClientRect();
          return { found: true, height: Math.ceil(r.height) };
        })()`, true).catch(() => null)
        if (check?.needsLogin) {
          setAuthFlag('discord', false)
          return { ok: false, needsLogin: true, error: 'Discord Web chưa đăng nhập trong Accounts' }
        }
        if (check?.found) {
          foundInfo = check
          break
        }
      }
      if (!foundInfo?.found) {
        return { ok: false, error: `Không tìm thấy tin nhắn ${targetId} trên trang Discord` }
      }

      // Expand offscreen height temporarily if the message is taller than the default 900px viewport
      const capMaxH = Math.min(2000, Math.max(900, Number(maxHeight) || 1400))
      if (foundInfo.height > 760) {
        const targetWinH = Math.min(capMaxH + 160, Math.max(900, foundInfo.height + 160))
        if (targetWinH > 900) {
          try {
            win.setContentSize(1440, targetWinH)
            resized = true
            await sleep(250)
          } catch { }
        }
      }

      // Wait for attachments / lazy-loaded images inside the message to mount, decode, and paint cleanly
      const rect = await win.webContents.executeJavaScript(`(async () => {
        const tid = ${JSON.stringify(targetId)};
        const li = [...document.querySelectorAll('li[id^="chat-messages-"]')].find((n) => n.id.endsWith('-' + tid) || n.id === 'chat-messages-' + tid);
        if (!li) return null;

        const list = li.closest('ol[data-list-id="chat-messages"]');
        const scroller = list?.closest('[class*="scroller"]') || [...document.querySelectorAll('[class*="scroller"]')].find((el) => el.contains(li));
        li.scrollIntoView({ block: 'start', inline: 'nearest' });

        // Poll up to 4s for Discord lazy media slots & embedded <img> tags to mount and finish loading
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const mediaBoxes = [...li.querySelectorAll('[id^="message-accessories-"] [class*="imageWrapper"], [id^="message-accessories-"] [class*="visualMediaItemContainer"]')];
          const imgs = [...li.querySelectorAll('img')];
          const missingSlotImg = mediaBoxes.some((box) => {
            const im = box.querySelector('img');
            return !im || !im.getAttribute('src');
          });
          const pendingImg = imgs.some((img) => {
            const src = img.getAttribute('src') || '';
            if (!src) return true;
            if (!img.complete || img.naturalWidth === 0) return true;
            const op = parseFloat(getComputedStyle(img).opacity || '1');
            return op < 0.85;
          });
          if (!missingSlotImg && !pendingImg) break;
          await new Promise((r) => setTimeout(r, 150));
        }

        // Ensure decoded bitmap is ready to composite
        await Promise.race([
          Promise.all([...li.querySelectorAll('img')].map((img) => img.decode ? img.decode().catch(() => {}) : null)),
          new Promise((r) => setTimeout(r, 800))
        ]);
        await new Promise((r) => setTimeout(r, 160));

        const scrollerRect = scroller ? scroller.getBoundingClientRect() : { left: 240, top: 48, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth - 240 };
        const minTop = Math.max(48, Math.floor(scrollerRect.top) + 6);
        let r = li.getBoundingClientRect();
        if (scroller && r.top < minTop) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop - Math.ceil(minTop - r.top + 8));
          await new Promise((rsv) => setTimeout(rsv, 120));
          r = li.getBoundingClientRect();
        }

        // Hide hover toolbar if lingering & move focus away so it doesn't obscure top-right text
        try {
          if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
          li.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
          const tb = li.querySelector('[class*="buttonContainer"], [aria-label="Message Actions"]');
          if (tb) tb.style.opacity = '0';
        } catch {}

        const winW = window.innerWidth || 1440;
        const winH = window.innerHeight || 900;
        const x = Math.max(0, Math.floor(Math.max(scrollerRect.left, r.left)));
        const y = Math.max(minTop, Math.floor(r.top - 6));
        const maxRight = Math.min(winW, Math.floor((scrollerRect.right || winW) - 12));
        const width = Math.max(240, Math.min(maxRight - x, Math.ceil(r.width), 1200));
        const height = Math.max(48, Math.min(winH - y, Math.ceil(r.height + 12)));
        return { x, y, width, height };
      })()`, true)

      if (!rect || rect.width < 100 || rect.height < 30) {
        return { ok: false, error: 'Không đo được khung tin nhắn Discord để chụp' }
      }

      win.webContents.invalidate()
      await sleep(260)
      const cap = await Promise.race([
        win.webContents.capturePage(rect),
        sleep(4500).then(() => null)
      ])
      if (!cap || cap.isEmpty()) {
        return { ok: false, error: 'Chụp vùng tin nhắn Discord thất bại (empty frame)' }
      }
      const buf = cap.toPNG()
      if (!buf || buf.length < 500) {
        return { ok: false, error: 'Ảnh chụp tin nhắn Discord không hợp lệ' }
      }
      if (outPath) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true })
        fs.writeFileSync(outPath, buf)
      }
      setAuthFlag('discord', true)
      return {
        ok: true,
        url: targetUrl,
        messageId: targetId,
        outPath,
        width: rect.width,
        height: rect.height,
        byteLength: buf.length,
        ...(outPath ? {} : { pngBase64: buf.toString('base64') })
      }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    } finally {
      if (resized) {
        try { win.setContentSize(1440, 900) } catch { }
      }
    }
  })
}

function searchFigma({ url, query = '', queries = [], page = '', limit = 25, refresh = false, preferBrowser = false }) {
  return enqueueJob(async () => {
    const parsed = parseFigmaUrl(url)
    if (!parsed?.effectiveKey) return { ok: false, error: 'Invalid Figma file URL' }
    const qList = normalizeSearchQueries(query, queries)
    if (!qList.length) return { ok: false, error: 'At least one search query is required' }

    let apiError = ''
    let apiStatus = 0
    if (!preferBrowser) {
      const apiRes = await searchFigmaViaApi({ url, queries: qList, page, limit, refresh })
      if (apiRes?.ok) return apiRes
      if (apiRes?.error) {
        apiError = apiRes.error
        apiStatus = apiRes.apiStatus || 0
      }
    }

    // Fallback: interactive Ctrl+F inside the persistent Electron Figma session (0 REST API calls)
    const win = getWorkerWindow()
    const current = win.webContents.getURL()
    const curParsed = parseFigmaUrl(current)
    if (!curParsed || curParsed.effectiveKey !== parsed.effectiveKey) {
      latestPaintImg = null
      win.loadURL(url).catch(() => {})
      await sleep(1000)
    }

    const state = await waitForEval(
      win,
      `(() => {
        const href = location.href;
        const txt = (document.body?.innerText || '').trim();
        const needsLogin = href.includes('/login') || (!!document.querySelector('input[name="email"], input[name="password"]') && txt.length < 1200);
        if (needsLogin) return { needsLogin: true, url: href };
        const canvas = document.querySelector('canvas');
        const hasCanvas = !!(canvas && canvas.width > 200 && canvas.height > 200);
        const cleaned = txt.replace(/Screenreader support for the board.*?\\n?/g, '').trim();
        const hasLoadingUi = Boolean(
          document.querySelector('[role="progressbar"], [class*="progress_bar" i], [class*="loading_bar" i], [class*="file_loading" i], [data-testid*="loading" i]') ||
          /\\b(?:Loading|Đang tải)\\b/i.test(cleaned)
        );
        if (hasLoadingUi) return { ready: false };
        const hasShare = !!document.querySelector('[data-testid*="share"], button[aria-label*="Share"]');
        const hasLeft = /\\b(?:Layers|Pages|Assets|Design|Inspect|Dev Mode)\\b/.test(cleaned);
        const hasUiToggle = !!document.querySelector('button[aria-label="Show UI"], button[aria-label="Minimize UI"], button[aria-label="Main menu"], [data-testid*="filename"]');
        if (!hasCanvas || (!hasLeft && !hasShare && !hasUiToggle)) return { ready: false };
        return { ready: true, title: document.title, url: href };
      })()`,
      95000,
      1100,
      2500
    )

    if (!state || state.needsLogin || !state.ready) {
      if (state?.needsLogin) setAuthFlag('figma', false)
      return {
        ok: false,
        needsLogin: Boolean(state?.needsLogin),
        site: 'figma',
        ...(apiError ? { apiError, apiStatus } : {}),
        error: state?.needsLogin ? 'Figma sign-in required in Accounts' : `Timed out loading Figma canvas${apiError ? ` (API: ${apiError})` : ''}`
      }
    }
    setAuthFlag('figma', true)
    await sleep(1200)
    win.webContents.focus()

    // Ensure UI is visible if minimized
    await win.webContents.executeJavaScript(`(() => {
      const showBtn = document.querySelector('button[aria-label="Show UI"]');
      if (showBtn) showBtn.click();
    })()`, true).catch(() => {})
    await sleep(300)

    const maxPerQuery = Math.max(1, Math.min(8, Number(limit) || 5))
    const results = []
    const browserQueries = qList.slice(0, 8)

    for (const q of browserQueries) {
      // Open Figma Find bar via Ctrl+F
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'f', modifiers: ['control'] })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'f', modifiers: ['control'] })
      await sleep(450)

      const filled = await win.webContents.executeJavaScript(`((queryText) => {
        const inp = document.querySelector('input[placeholder*="Find" i], input[aria-label*="Find" i], input[data-testid*="find" i], input[type="search"]');
        if (!inp) return false;
        inp.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(inp, queryText);
        else inp.value = queryText;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })(${JSON.stringify(q)})`, true).catch(() => false)

      if (!filled) continue
      await sleep(900)

      // Press Enter to jump to first match and read URL + match counter
      for (let step = 0; step < maxPerQuery; step++) {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
        await sleep(550)

        const info = await win.webContents.executeJavaScript(`(() => {
          const href = location.href;
          const bodyTxt = document.body?.innerText || '';
          const countMatch = bodyTxt.match(/(\\d+)\\s*(?:of|\\/)\\s*(\\d+)/i);
          const idx = countMatch ? Number(countMatch[1]) : 0;
          const total = countMatch ? Number(countMatch[2]) : 0;
          return { href, idx, total, title: document.title };
        })()`, true).catch(() => null)

        if (!info) break
        const hitParsed = parseFigmaUrl(info.href)
        if (hitParsed?.nodeId) {
          const already = results.some((r) => r.query === q && r.nodeId === hitParsed.nodeId)
          if (!already) {
            results.push({
              query: q,
              matchIn: 'browser-find',
              matchedText: q,
              nodeId: hitParsed.nodeId,
              nodeType: 'UNKNOWN',
              nodeName: info.title || '',
              pageName: '',
              frameId: hitParsed.nodeId,
              frameName: info.title || '',
              url: buildFigmaNodeUrl(url, parsed, hitParsed.nodeId),
              nodeUrl: buildFigmaNodeUrl(url, parsed, hitParsed.nodeId)
            })
          }
        }
        if (!info.total || info.total <= 1 || (info.idx && info.idx >= info.total)) break
      }
    }

    // Close Find bar
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })

    return {
      ok: true,
      via: 'figma-browser-find',
      cached: false,
      fileKey: parsed.fileKey,
      branchKey: parsed.branchKey,
      effectiveKey: parsed.effectiveKey,
      queries: browserQueries,
      totalMatches: results.length,
      results,
      ...(apiError ? { apiError, apiStatus } : {})
    }
  })
}

module.exports = {
  readDiscord,
  readMd,
  captureFigma,
  captureFigmaBatch,
  searchFigma,
  checkLocalhost,
  reactDiscordMessage,
  sendDiscordMessage,
  captureDiscordMessage,
  checkAccounts,
  verifyAccountsHeadless,
  openLoginWindow,
  destroyHeadlessWorker,
  watchDiscord,
  unwatchDiscord,
  stopAllDiscordWatches,
  getDiscordWatch,
  listDiscordWatches,
  getVaultStatus,
  saveVaultEntry,
  pingDiscordKeepAlive,
  startDiscordKeepAlive,
  stopDiscordKeepAlive,
  _parseFigmaUrl: parseFigmaUrl,
  _normalizeFigmaComparableUrl: normalizeFigmaComparableUrl,
  _captureFigmaViaApi: captureFigmaViaApi,
  _captureFigmaBatch: captureFigmaBatch,
  _lookupFigmaIndexNode: lookupFigmaIndexNode,
  _indexFigmaDocument: indexFigmaDocument,
  _searchFigmaViaApi: searchFigmaViaApi,
  _captureUrlPng: (url, outPath) => enqueueJob(async () => {
    const win = getWorkerWindow()
    await navigateWorker(win, url, 10000)
    await sleep(1200)
    const buf = await capturePngBuffer(win)
    if (buf && outPath) fs.writeFileSync(outPath, buf)
    return buf ? buf.length : 0
  })
}
