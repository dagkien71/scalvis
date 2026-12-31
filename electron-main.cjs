const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, Menu, dialog, shell, nativeImage } = require('electron')
const headless = require('./electron-headless.cjs')

process.env.SCALVIS_EMBEDDED = '1'

let mainWindow = null
let httpServer = null
let stopChildrenFn = null
let localBaseUrl = ''
let shuttingDown = false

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

    const startPage = process.argv.includes('--settings') ? '#settings' : ''
    await mainWindow.loadURL(`${localBaseUrl}/${startPage}`)
  }

  function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    try {
      headless.destroyHeadlessWorker()
      stopChildrenFn?.()
      httpServer?.close()
    } catch {
      // ignore
    }
    app.quit()
  }

  // Replaces the installed app with a freshly built SCALVIS-Setup-*.exe without the user closing/opening
  // anything by hand: a hidden PowerShell helper waits for this process to exit, runs the installer
  // silently (/S), then launches the app again.
  // Note: can't spawn powershell.exe with `detached: true` on Windows — DETACHED_PROCESS gives it no
  // console and Windows PowerShell exits at startup without running anything. A `cmd /c start "" /b`
  // trampoline gives it a hidden console and lets it outlive this process.
  function installUpdate({ installerPath } = {}) {
    if (process.platform !== 'win32') {
      // On macOS/Linux, open the downloaded .dmg/.zip/.AppImage so the user can drag SCALVIS.app to Applications.
      if (installerPath && fs.existsSync(installerPath)) {
        shell.openPath(installerPath).catch(() => {})
      }
      if (process.platform === 'darwin') {
        setTimeout(() => shutdown(), 900)
      }
      return { ok: true, openedInstaller: Boolean(installerPath) }
    }
    const q = (s) => String(s).replace(/'/g, "''")
    const scriptPath = path.join(os.tmpdir(), `scalvis-update-${Date.now()}.ps1`)
    const logPath = path.join(os.tmpdir(), 'scalvis-update.log')
    const appExe = process.execPath
    const installedExe = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'SCALVIS', 'SCALVIS.exe')
    // Portable (extracts to temp) and dev (electron.exe) runs can't relaunch themselves after the setup
    // replaces the installed copy, so prefer the installed exe there.
    const relaunchExe = app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE ? appExe : installedExe
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$log = '${q(logPath)}'`,
      'function Log($m) { Add-Content -LiteralPath $log -Value ("$(Get-Date -Format o) " + $m) }',
      'try {',
      `  Log 'waiting for app pid ${process.pid}'`,
      `  Wait-Process -Id ${process.pid} -Timeout 30 -ErrorAction SilentlyContinue`,
      '  Start-Sleep -Milliseconds 800',
      `  Log 'running installer ${q(path.basename(installerPath || ''))}'`,
      `  $p = Start-Process -FilePath '${q(installerPath)}' -ArgumentList '/S' -Wait -PassThru`,
      `  Log ("installer exit " + $p.ExitCode)`,
      "} catch { Log ('installer error ' + $_.Exception.Message) }",
      'try {',
      `  $target = @('${q(relaunchExe)}', '${q(appExe)}') | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1`,
      `  if ($target) { Start-Process -FilePath $target -WorkingDirectory (Split-Path -Parent $target); Log ("relaunched " + $target) }`,
      `  else { Log 'relaunch target not found' }`,
      "} catch { Log ('relaunch error ' + $_.Exception.Message) }"
    ].join('\r\n')
    fs.writeFileSync(scriptPath, `\ufeff${script}`, 'utf8')
    const cmdLine = `start "" /b powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}"`
    const helper = spawn('cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true
    })
    helper.on('error', (err) => {
      try { fs.appendFileSync(logPath, `${new Date().toISOString()} spawn helper error ${err?.message || err}\n`) } catch { }
    })
    helper.unref()
    setTimeout(() => shutdown(), 900)
    return { ok: true, scriptPath }
  }

  app.whenReady().then(async () => {
    if (process.platform === 'darwin') {
      if (app.dock) {
        const dockImg = nativeImage.createFromPath(path.join(__dirname, 'public', 'icons', 'icon-512.png'))
        if (!dockImg.isEmpty()) app.dock.setIcon(dockImg)
      }
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'appMenu' },
        { role: 'editMenu' },
        { role: 'windowMenu' }
      ]))
    }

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
        reactDiscordMessage: headless.reactDiscordMessage,
        captureDiscordMessage: headless.captureDiscordMessage,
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
        listDiscordWatches: headless.listDiscordWatches,
        getVaultStatus: headless.getVaultStatus,
        saveVaultEntry: headless.saveVaultEntry,
        pingDiscordKeepAlive: headless.pingDiscordKeepAlive,
        startDiscordKeepAlive: headless.startDiscordKeepAlive,
        stopDiscordKeepAlive: headless.stopDiscordKeepAlive
      },
      updateApp: installUpdate
    })

    headless.startDiscordKeepAlive(6)

    httpServer = started.server
    localBaseUrl = started.url

    await createMainWindow()
  })

  app.on('window-all-closed', shutdown)
}
