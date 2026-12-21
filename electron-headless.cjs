const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, session } = require('electron')

const PARTITION = 'persist:scalvis-agent'

let workerWin = null
let latestPaintImg = null
let jobQueue = Promise.resolve()
let verifyInFlight = null
const openLoginWins = new Set()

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

function readDiscord(input, limitArg = 25) {
  const isObj = typeof input === 'object' && input
  const url = isObj ? String(input.url || 'https://discord.com/channels/@me') : String(input || 'https://discord.com/channels/@me')
  const target = isObj ? String(input.target || input.name || '').trim() : ''
  const handle = isObj ? String(input.handle || '').trim() : ''
  const limit = Math.min(80, Math.max(5, Number((isObj ? input.limit : limitArg) || 25)))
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

    const result = await waitForEval(
      win,
      `(() => {
        const discordImages = ${DISCORD_IMAGES_FN};
        const href = location.href;
        const hasLoginForm = !!document.querySelector('input[name="email"], input[name="password"]');
        if (href.includes('/login') || (hasLoginForm && !document.querySelector('li[id^="chat-messages-"]'))) {
          return { needsLogin: true, url: href };
        }
        const nodes = [...document.querySelectorAll('li[id^="chat-messages-"], [data-list-item-id^="chat-messages"]')];
        if (!nodes.length) return { ready: false, url: href, hasLogin: hasLoginForm };
        const msgs = nodes.slice(-${limit}).map((li) => {
          const author = li.querySelector('h3 [class*="username"]')?.textContent?.trim() || '';
          const time = li.querySelector('time')?.getAttribute('aria-label') || li.querySelector('time')?.textContent?.trim() || '';
          const content = li.querySelector('[id^="message-content-"], div[class*="messageContent"]')?.innerText?.trim() || '';
          return {
            author, time, text: content, images: discordImages(li),
            mentioned: /mentioned/.test(li.className) || !!li.querySelector('[class*="mentioned"]'),
            replyTo: li.querySelector('[id^="message-reply-context-"] [class*="username"]')?.textContent?.trim() || ''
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
  const wantsSpecificFile = /\/file\//i.test(url)
  return enqueueJob(async () => {
    const win = getWorkerWindow()
    await navigateWorker(win, url)
    const result = await waitForEval(
      win,
      `(() => {
        const href = location.href;
        const txt = (document.body?.innerText || '').trim();
        const hasLogin = !!document.querySelector('input[type="password"]') || (/sign in|log in/i.test(txt) && txt.length < 600);
        if (href.includes('/login') || hasLogin) return { needsLogin: true, url: href };
        if (txt.length < 120 || /^loading/i.test(txt)) return { ready: false };
        const isEmptyShell =
          txt.includes('Chào mừng đến với MD Tools') ||
          txt.includes('Chọn một Workspace từ thanh bên trái') ||
          txt.includes('Chưa có tệp tin hoặc thư mục nào');
        if (${wantsSpecificFile ? 'true' : 'false'} && isEmptyShell) return { ready: false };
        const heading = document.querySelector('main h1, .workspace-main h1, h1, h2')?.innerText?.trim() || document.title || '';
        const mainEl = document.querySelector('main, article, .markdown-body, [class*="editor"], [class*="content"]') || document.body;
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

    if (!result || result.needsLogin || !result.ready) {
      if (result?.needsLogin) setAuthFlag('md', false)
      return { ok: false, needsLogin: Boolean(result?.needsLogin), site: 'md', error: result?.needsLogin ? 'MD Tools sign-in required in Accounts' : 'Timed out loading MD doc' }
    }
    setAuthFlag('md', true)
    return {
      ok: true,
      needsLogin: false,
      title: result.title || 'MD Spec',
      url: result.url || url,
      anchor: `${result.title} (${(result.text || '').length} chars)`,
      text: result.text || '',
      figmaUrls: result.figmaUrls || []
    }
  })
}

function captureFigma({ url, outPath = '', zoom = true, skipOverview = false }) {
  return enqueueJob(async () => {
    const win = getWorkerWindow()
    const current = win.webContents.getURL()
    const cleanTarget = String(url || '').replace(/[&?]t=[^&]+/g, '')
    const cleanCurrent = String(current || '').replace(/[&?]t=[^&]+/g, '')
    if (!cleanCurrent.startsWith(cleanTarget.split('&')[0])) {
      latestPaintImg = null
      win.loadURL(url).catch(() => {})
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
        const hasShare = !!document.querySelector('[data-testid*="share"], button[aria-label*="Share"], [class*="share_button"]');
        const hasLeft = cleaned.includes('Layers') || cleaned.includes('Pages') || cleaned.includes('Assets') || cleaned.includes('Design');
        if (!hasCanvas || !hasLeft || (!hasShare && cleaned.length < 250)) return { ready: false };
        return { ready: true, title: document.title, url: href };
      })()`,
      95000,
      1100,
      2500
    )

    if (!state || state.needsLogin || !state.ready) {
      if (state?.needsLogin) setAuthFlag('figma', false)
      return { ok: false, needsLogin: Boolean(state?.needsLogin), site: 'figma', error: state?.needsLogin ? 'Figma sign-in required in Accounts' : 'Timed out loading Figma canvas' }
    }
    setAuthFlag('figma', true)

    await sleep(1400)
    win.webContents.focus()
    // Collapse Figma side panels via Minimize UI button + hide comment bubbles (Shift+C)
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
    if (zoom && String(url).includes('node-id=')) {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '2', modifiers: ['shift'] })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '2', modifiers: ['shift'] })
      await sleep(1600)
    } else {
      await sleep(800)
    }

    const readZoomPct = () => Promise.race([
      win.webContents.executeJavaScript(`(() => {
        const hit = [...document.querySelectorAll('button, [role="button"], span')]
          .map(e => (e.innerText || '').trim())
          .find(t => /^\\d{1,4}%$/.test(t));
        return hit ? Number(hit.replace('%', '')) : 0;
      })()`, true),
      sleep(1200).then(() => 0)
    ]).catch(() => 0)

    let zoomPct = await readZoomPct()

    if (zoomPct > 160) {
      for (let z = 0; z < 4; z++) {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '-' })
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '-' })
        await sleep(220)
      }
      await sleep(500)
      zoomPct = await readZoomPct()
    }

    if (skipOverview && zoomPct > 0 && zoomPct <= 5) {
      return {
        ok: false,
        isOverview: true,
        zoomPct,
        needsLogin: false,
        error: `Figma URL points to board overview (${zoomPct}% zoom); skipped blurry overview screenshot.`
      }
    }

    let pngBuf = null
    if (outPath) {
      pngBuf = await capturePngBuffer(win)
      if (!pngBuf || pngBuf.length < 1000) {
        return { ok: false, needsLogin: false, error: 'Captured Figma image buffer was empty' }
      }
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, pngBuf)
    }

    const title = await Promise.race([
      win.webContents.executeJavaScript('document.title', true),
      sleep(1500).then(() => state.title || 'Figma')
    ]).catch(() => state.title || 'Figma')
    return {
      ok: true,
      needsLogin: false,
      title,
      url: state.url || url,
      anchor: `${title} (${url.match(/node-id=[^&]+/)?.[0] || 'page'})`,
      outPath,
      byteLength: pngBuf ? pngBuf.length : 0
    }
  })
}

function checkLocalhost(url) {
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
    try {
      await navigateWorker(win, url, 10000)
      await sleep(1800)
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
      return { ok: true, ...metrics, consoleErrors }
    } finally {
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

const WATCH_SCRIPT = `(() => {
  const discordImages = ${DISCORD_IMAGES_FN};
  const href = location.href;
  if (href.includes('/login') || document.querySelector('input[name="email"], input[name="password"]')) return { needsLogin: true, url: href };
  const nodes = [...document.querySelectorAll('li[id^="chat-messages-"]')];
  if (!nodes.length) return { ready: false, url: href };
  const msgs = nodes.slice(-50).map((li) => {
    const timeEl = li.querySelector('time');
    return {
      id: li.id.replace('chat-messages-', ''),
      author: li.querySelector('h3 span[class*="username"]')?.textContent?.trim() || '',
      time: timeEl?.getAttribute('datetime') || '',
      timeLabel: timeEl?.getAttribute('aria-label') || '',
      text: li.querySelector('[id^="message-content-"]')?.innerText?.trim() || '',
      images: discordImages(li),
      mentioned: /mentioned/.test(li.className) || !!li.querySelector('[class*="mentioned"]'),
      replyTo: li.querySelector('[id^="message-reply-context-"] [class*="username"]')?.textContent?.trim() || ''
    };
  });
  return { ready: true, url: href, title: document.title, messages: msgs };
})()`

function watchStatus(w) {
  return {
    key: w.key,
    state: w.state,
    error: w.error,
    title: w.title,
    url: w.url,
    resolvedUrl: w.resolvedUrl,
    count: w.messages.length,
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
    const fresh = []
    const byId = new Map(w.messages.map((m) => [m.id, m]))
    for (const m of res.messages) {
      if (w.seen.has(m.id)) {
        // Attachments render after the text, so a message seen earlier may only now have its images.
        const known = byId.get(m.id)
        if (known && m.images?.length > (known.images?.length || 0)) known.images = m.images
        continue
      }
      w.seen.add(m.id)
      w.messages.push(m)
      if (!firstLoad) fresh.push(m)
    }
    if (w.messages.length > WATCH_BUFFER_MAX) w.messages.splice(0, w.messages.length - WATCH_BUFFER_MAX)
    if (w.seen.size > WATCH_BUFFER_MAX * 4) w.seen = new Set(w.messages.map((m) => m.id))
    if (firstLoad) {
      setAuthFlag('discord', true)
      setWatchState(w, 'live')
    }
    for (const m of fresh) {
      w.lastMessageAt = new Date().toISOString()
      w.onEvent?.({ type: 'message', key: w.key, message: m })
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

function watchDiscord(spec, onEvent) {
  const key = String(spec.key || '')
  const url = String(spec.url || '')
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
  stopAllDiscordWatches()
  try {
    if (workerWin && !workerWin.isDestroyed()) workerWin.destroy()
  } catch { }
}

module.exports = {
  readDiscord,
  readMd,
  captureFigma,
  checkLocalhost,
  checkAccounts,
  verifyAccountsHeadless,
  openLoginWindow,
  destroyHeadlessWorker,
  watchDiscord,
  unwatchDiscord,
  stopAllDiscordWatches,
  getDiscordWatch,
  listDiscordWatches,
  _captureUrlPng: (url, outPath) => enqueueJob(async () => {
    const win = getWorkerWindow()
    await navigateWorker(win, url, 10000)
    await sleep(1200)
    const buf = await capturePngBuffer(win)
    if (buf && outPath) fs.writeFileSync(outPath, buf)
    return buf ? buf.length : 0
  })
}
