const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const LARGE = fs.readFileSync(path.join(root, 'assets/icon/devhub-icon.svg'), 'utf8')
const SMALL = fs.readFileSync(path.join(root, 'assets/icon/devhub-icon-small.svg'), 'utf8')
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
const FAVICON_SIZES = [16, 32, 48]
const PUBLIC_SIZES = [16, 32, 48, 128, 256, 512]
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

const RENDER = `async (svg, size) => {
  const img = new Image()
  img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)))
  await img.decode()
  const c = document.createElement('canvas')
  c.width = c.height = size
  const g = c.getContext('2d')
  g.imageSmoothingEnabled = true
  g.imageSmoothingQuality = 'high'
  g.drawImage(img, 0, 0, size, size)
  return c.toDataURL('image/png')
}`

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } })
  await win.loadURL('data:text/html,<html><body></body></html>')
  const render = async (size) => {
    const svg = size <= SMALL_MAX ? SMALL : LARGE
    const url = await win.webContents.executeJavaScript(`(${RENDER})(${JSON.stringify(svg)}, ${size})`)
    return { size, png: Buffer.from(url.split(',')[1], 'base64') }
  }

  const icoFrames = []
  for (const size of ICO_SIZES) icoFrames.push(await render(size))
  fs.writeFileSync(path.join(root, 'assets/devhub.ico'), packIco(icoFrames))

  const favFrames = icoFrames.filter((f) => FAVICON_SIZES.includes(f.size))
  fs.writeFileSync(path.join(root, 'public/devhub.ico'), packIco(favFrames))

  for (const size of PUBLIC_SIZES) {
    const { png } = icoFrames.find((f) => f.size === size) || await render(size)
    fs.writeFileSync(path.join(root, `public/icons/devhub-${size}.png`), png)
  }
  fs.copyFileSync(path.join(root, 'assets/icon/devhub-icon.svg'), path.join(root, 'public/devhub-mark.svg'))

  console.log('DevHub icons generated cleanly!')
  app.quit()
})
