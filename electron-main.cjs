const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, dialog, shell, nativeImage } = require('electron')
const headless = require('./electron-headless.cjs')

process.env.SCALVIS_EMBEDDED = '1'

let mainWindow = null
let httpServer = null
let stopChildrenFn = null
let localBaseUrl = ''

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
      mainWindow.webContents.executeJavaScript('window.playScalvisPortal?.(950)').catch(() => {})
    } else if (localBaseUrl) {
      createMainWindow().catch(() => {})
    }
  })

  const iconPng = () => nativeImage.createFromPath(path.join(__dirname, 'public', 'icons', 'icon-256.png'))

  async function createMainWindow() {
    mainWindow = new BrowserWindow({
      width: 1460,
      height: 920,
      minWidth: 380,
      minHeight: 560,
      show: true,
      title: 'SCALVIS',
      backgroundColor: '#F2F7FF',
      autoHideMenuBar: true,
      icon: iconPng(),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })

    mainWindow.webContents.on('will-navigate', (event, url) => {
      if (url.startsWith(localBaseUrl)) return
      event.preventDefault()
      if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    })

    mainWindow.setMenuBarVisibility(false)
    mainWindow.maximize()

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (
        /^https?:\/\//i.test(url) &&
        !url.startsWith(localBaseUrl) &&
        !/^https?:\/\/(localhost|127\.0\.0\.1):3000/i.test(url)
      ) {
        shell.openExternal(url)
        return { action: 'deny' }
      }
      return { action: 'allow' }
    })

    // The hidden headless worker window would otherwise keep the app alive with no visible UI.
    mainWindow.on('closed', () => {
      mainWindow = null
      shutdown()
    })

    await mainWindow.loadURL(`${localBaseUrl}/`)
  }

  function shutdown() {
    try {
      headless.destroyHeadlessWorker()
      stopChildrenFn?.()
      httpServer?.close()
    } catch {
      // ignore
    }
    app.quit()
  }

  app.whenReady().then(async () => {

    const serverUrl = pathToFileURL(path.join(__dirname, 'server.mjs')).href
    const { startServer, stopAllChildren } = await import(serverUrl)
    stopChildrenFn = stopAllChildren

    const started = await startServer({
      port: Number(process.env.HUB_PORT || 4888),
      userDataDir: app.getPath('userData'),
      openExternal: (target) => shell.openExternal(target),
      pickFolder: async () => {
        if (!mainWindow) return ''
        const res = await dialog.showOpenDialog(mainWindow, {
          title: 'Select Project Folder',
          properties: ['openDirectory']
        })
        if (res.canceled || !res.filePaths?.length) return ''
        return res.filePaths[0]
      },
      pickFile: async () => {
        if (!mainWindow) return ''
        const res = await dialog.showOpenDialog(mainWindow, {
          title: 'Select Markdown Spec File',
          properties: ['openFile'],
          filters: [
            { name: 'Markdown Files', extensions: ['md', 'mdx', 'txt'] },
            { name: 'All Files', extensions: ['*'] }
          ]
        })
        if (res.canceled || !res.filePaths?.length) return ''
        return res.filePaths[0]
      },
      headless: {
        readDiscord: headless.readDiscord,
        readMd: headless.readMd,
        captureFigma: headless.captureFigma,
        checkLocalhost: headless.checkLocalhost,
        checkAccounts: headless.checkAccounts,
        verifyAccounts: headless.verifyAccountsHeadless,
        openLogin: (url) => headless.openLoginWindow(url, mainWindow),
        watchDiscord: headless.watchDiscord,
        unwatchDiscord: headless.unwatchDiscord,
        stopAllDiscordWatches: headless.stopAllDiscordWatches,
        getDiscordWatch: headless.getDiscordWatch,
        listDiscordWatches: headless.listDiscordWatches
      }
    })

    httpServer = started.server
    localBaseUrl = started.url

    await createMainWindow()
  })

  app.on('window-all-closed', shutdown)
}
