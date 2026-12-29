// Generates ALL cross-platform SCALVIS icons from assets/icon/*.svg:
// - Windows multi-size .ico (assets/scalably-hub.ico & public/favicon.ico)
// - macOS native .icns with Apple Big Sur+ safe margin & soft shadow (assets/scalvis.icns)
// - Web / Electron PNGs (public/icons/icon-{16,32,48,128,256,512,1024}.png)
// Usage: env -u ELECTRON_RUN_AS_NODE npx electron scripts/make-icon.cjs
const { app, BrowserWindow } = require('electron')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const root = path.join(__dirname, '..')
const LARGE = fs.readFileSync(path.join(root, 'assets/icon/scalvis-icon.svg'), 'utf8')
const SMALL = fs.readFileSync(path.join(root, 'assets/icon/scalvis-icon-small.svg'), 'utf8')
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
const FAVICON_SIZES = [16, 32, 48]
const PUBLIC_SIZES = [16, 32, 48, 128, 256, 512, 1024]
const SMALL_MAX = 32

function packIco(frames) {
  const header = Buffer.alloc(6 + 16 * frames.length)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(frames.length, 4)
  let offset = header.length
  frames.forEach(({ size, png }, i) => {
    const o = 6 + 16 * i
    header.writeUInt8(size >= 256 ? 0 : size, o)
    header.writeUInt8(size >= 256 ? 0 : size, o + 1)
    header.writeUInt16LE(1, o + 4)
    header.writeUInt16LE(32, o + 6)
    header.writeUInt32LE(png.length, o + 8)
    header.writeUInt32LE(offset, o + 12)
    offset += png.length
  })
  return Buffer.concat([header, ...frames.map((f) => f.png)])
}

const RENDER = `async (svg, size, macPadding) => {
  const img = new Image()
  img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)))
  await img.decode()
  const c = document.createElement('canvas')
  c.width = c.height = size
  const g = c.getContext('2d')
  g.imageSmoothingEnabled = true
  g.imageSmoothingQuality = 'high'
  if (macPadding) {
    // Apple macOS HIG: 82.4% squircle canvas inside 1024px box + soft ambient shadow
    const inset = size * 0.088
    const drawSize = size - inset * 2
    g.save()
    g.shadowColor = 'rgba(7, 11, 36, 0.34)'
    g.shadowBlur = size * 0.042
    g.shadowOffsetY = size * 0.022
    g.drawImage(img, inset, inset, drawSize, drawSize)
    g.restore()
  } else {
    g.drawImage(img, 0, 0, size, size)
  }
  return c.toDataURL('image/png')
}`

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } })
  await win.loadURL('data:text/html,<html><body></body></html>')
  const render = async (size, macPadding = false) => {
    const svg = size <= SMALL_MAX ? SMALL : LARGE
    const url = await win.webContents.executeJavaScript(`(${RENDER})(${JSON.stringify(svg)}, ${size}, ${Boolean(macPadding)})`)
    return { size, png: Buffer.from(url.split(',')[1], 'base64') }
  }

  // 1. Windows multi-size .ico + public/favicon.ico
  const icoFrames = []
  for (const size of ICO_SIZES) icoFrames.push(await render(size, false))
  fs.writeFileSync(path.join(root, 'assets/scalably-hub.ico'), packIco(icoFrames))

  const favFrames = icoFrames.filter((f) => FAVICON_SIZES.includes(f.size))
  fs.writeFileSync(path.join(root, 'public/favicon.ico'), packIco(favFrames))

  // 2. Public web/in-app PNGs + SVG mark
  for (const size of PUBLIC_SIZES) {
    const { png } = icoFrames.find((f) => f.size === size) || await render(size, false)
    fs.writeFileSync(path.join(root, `public/icons/icon-${size}.png`), png)
  }
  fs.copyFileSync(path.join(root, 'assets/icon/scalvis-icon.svg'), path.join(root, 'public/scalably-mark.svg'))

  // 3. macOS native .icns via iconutil (Apple HIG squircle padding)
  if (process.platform === 'darwin') {
    const iconsetDir = path.join(os.tmpdir(), `scalvis-${Date.now()}.iconset`)
    fs.mkdirSync(iconsetDir, { recursive: true })
    const macEntries = [
      ['icon_16x16.png', 16],
      ['icon_16x16@2x.png', 32],
      ['icon_32x32.png', 32],
      ['icon_32x32@2x.png', 64],
      ['icon_128x128.png', 128],
      ['icon_128x128@2x.png', 256],
      ['icon_256x256.png', 256],
      ['icon_256x256@2x.png', 512],
      ['icon_512x512.png', 512],
      ['icon_512x512@2x.png', 1024]
    ]
    for (const [name, px] of macEntries) {
      const { png } = await render(px, true)
      fs.writeFileSync(path.join(iconsetDir, name), png)
    }
    execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', path.join(root, 'assets/scalvis.icns')])
    fs.rmSync(iconsetDir, { recursive: true, force: true })
    console.log('macOS icns written: assets/scalvis.icns')
  }

  console.log('All SCALVIS icons generated cleanly!')
  app.quit()
})
