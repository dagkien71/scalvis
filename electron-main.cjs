const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFile } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, Menu, Tray, dialog, shell, nativeImage, powerSaveBlocker } = require('electron')
const headless = require('./electron-headless.cjs')

process.env.SCALVIS_EMBEDDED = '1'

const customUserDataArg = process.argv.find((a) => a.startsWith('--user-data-dir='))
const CUSTOM_USER_DATA_DIR = String(
  process.env.SCALVIS_USER_DATA_DIR ||
  (customUserDataArg ? customUserDataArg.slice('--user-data-dir='.length) : '')
).trim()
if (CUSTOM_USER_DATA_DIR) {
  const resolvedUserData = path.resolve(CUSTOM_USER_DATA_DIR)
  fs.mkdirSync(resolvedUserData, { recursive: true })
  app.setPath('userData', resolvedUserData)
}
const INSTANCE_NAME = String(process.env.SCALVIS_INSTANCE_NAME || '').trim()
const IS_ISOLATED_INSTANCE = process.env.SCALVIS_ISOLATED_INSTANCE === '1' || Boolean(CUSTOM_USER_DATA_DIR)
const IS_DEVHUB_FLAVOR = IS_ISOLATED_INSTANCE || process.env.SCALVIS_WORKSPACE_TYPE === 'self'
const INSTANCE_TITLE = INSTANCE_NAME ? `SCALVIS · ${INSTANCE_NAME}` : 'SCALVIS'
if (IS_ISOLATED_INSTANCE && process.platform === 'win32') {
  try { app.setAppUserModelId(process.env.SCALVIS_APP_ID || 'com.scalably.scalvis.devhub') } catch { }
}

// Keep the 24/7 host alive on transient async errors instead of silently crashing.
process.on('uncaughtException', (err) => {
  try { console.error('[SCALVIS uncaughtException]', err?.stack || err) } catch { }
})
process.on('unhandledRejection', (err) => {
  try { console.error('[SCALVIS unhandledRejection]', err?.stack || err) } catch { }
})

let mainWindow = null
let tray = null
let httpServer = null
let stopChildrenFn = null
let localBaseUrl = ''
let shuttingDown = false
let isQuitting = false
let shownTrayTip = false
let psbId = null
let alwaysOnState = IS_ISOLATED_INSTANCE
  ? { closeToTray: false, autoStart: false, preventSleep: false, watchdog: false }
  : { closeToTray: true, autoStart: true, preventSleep: true, watchdog: true }

function normalizeAlwaysOn(raw) {
  const o = raw && typeof raw === 'object' ? raw : {}
  const def = !IS_ISOLATED_INSTANCE
  return {
    closeToTray: o.closeToTray !== undefined ? Boolean(o.closeToTray) : def,
    autoStart: o.autoStart !== undefined ? Boolean(o.autoStart) : def,
    preventSleep: o.preventSleep !== undefined ? Boolean(o.preventSleep) : def,
    watchdog: o.watchdog !== undefined ? Boolean(o.watchdog) : def
  }
}

function manualQuitFlagPath() {
  return path.join(app.getPath('userData'), 'manual-quit.flag')
}

function clearManualQuitFlag() {
  try {
    const fp = manualQuitFlagPath()
    if (fs.existsSync(fp)) fs.unlinkSync(fp)
  } catch { }
}

function writeManualQuitFlag() {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true })
    fs.writeFileSync(manualQuitFlagPath(), new Date().toISOString(), 'utf8')
  } catch { }
}

function readSavedAlwaysOn() {
  try {
    const fp = path.join(app.getPath('userData'), 'config.json')
    if (fs.existsSync(fp)) {
      const cfg = JSON.parse(fs.readFileSync(fp, 'utf8'))
      return normalizeAlwaysOn(cfg?.alwaysOn)
    }
  } catch { }
  return normalizeAlwaysOn({})
}

function persistAlwaysOnToConfig(next) {
  try {
    const fp = path.join(app.getPath('userData'), 'config.json')
    const cfg = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : {}
    cfg.alwaysOn = normalizeAlwaysOn(next)
    fs.mkdirSync(path.dirname(fp), { recursive: true })
    fs.writeFileSync(fp, JSON.stringify(cfg, null, 2), 'utf8')
  } catch { }
}

function syncPowerSaveBlocker(enabled) {
  if (enabled) {
    if (psbId === null || !powerSaveBlocker.isStarted(psbId)) {
      psbId = powerSaveBlocker.start('prevent-app-suspension')
    }
  } else if (psbId !== null) {
    try {
      if (powerSaveBlocker.isStarted(psbId)) powerSaveBlocker.stop(psbId)
    } catch { }
    psbId = null
  }
}

function powerCfgBackupPath() {
  return path.join(app.getPath('userData'), 'always-on-powercfg-backup.json')
}

function parsePowerCfgAcMinutes(stdout) {
  const m = String(stdout || '').match(/Current AC Power Setting Index:\s*0x([0-9a-f]+)/i)
  if (!m) return null
  const secs = parseInt(m[1], 16)
  if (!Number.isFinite(secs) || secs < 0) return null
  return Math.round(secs / 60)
}

function queryAcTimeoutMinutes(subgroupAlias, settingAlias, cb) {
  execFile('powercfg.exe', ['/query', 'SCHEME_CURRENT', subgroupAlias, settingAlias], { windowsHide: true }, (err, stdout) => {
    if (err) return cb(null)
    cb(parsePowerCfgAcMinutes(stdout))
  })
}

function syncWindowsSleepSetting(enabled) {
  if (process.platform !== 'win32' || IS_ISOLATED_INSTANCE) return
  const backupFile = powerCfgBackupPath()
  try {
    if (enabled) {
      if (!fs.existsSync(backupFile)) {
        queryAcTimeoutMinutes('SUB_SLEEP', 'STANDBYIDLE', (standbyMinutes) => {
          queryAcTimeoutMinutes('SUB_SLEEP', 'HIBERNATEIDLE', (hibernateMinutes) => {
            try {
              if (!fs.existsSync(backupFile) && (standbyMinutes !== null || hibernateMinutes !== null)) {
                fs.mkdirSync(path.dirname(backupFile), { recursive: true })
                fs.writeFileSync(backupFile, JSON.stringify({
                  standbyMinutes: standbyMinutes ?? 15,
                  hibernateMinutes: hibernateMinutes ?? 0,
                  savedAt: new Date().toISOString()
                }, null, 2), 'utf8')
              }
            } catch { }
            execFile('powercfg.exe', ['/change', 'standby-timeout-ac', '0'], { windowsHide: true }, () => {})
            execFile('powercfg.exe', ['/change', 'hibernate-timeout-ac', '0'], { windowsHide: true }, () => {})
          })
        })
        return
      }
      execFile('powercfg.exe', ['/change', 'standby-timeout-ac', '0'], { windowsHide: true }, () => {})
      execFile('powercfg.exe', ['/change', 'hibernate-timeout-ac', '0'], { windowsHide: true }, () => {})
      return
    }
    if (fs.existsSync(backupFile)) {
      try {
        const saved = JSON.parse(fs.readFileSync(backupFile, 'utf8'))
        const standby = Math.max(0, Number(saved?.standbyMinutes ?? 15))
        const hibernate = Math.max(0, Number(saved?.hibernateMinutes ?? 0))
        execFile('powercfg.exe', ['/change', 'standby-timeout-ac', String(standby)], { windowsHide: true }, () => {})
        execFile('powercfg.exe', ['/change', 'hibernate-timeout-ac', String(hibernate)], { windowsHide: true }, () => {})
        fs.unlinkSync(backupFile)
      } catch { }
    }
  } catch { }
}

function syncLoginItem(enabled) {
  if (!app.isPackaged || IS_ISOLATED_INSTANCE) return
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      ...(process.platform === 'win32'
        ? { path: process.execPath, args: ['--hidden'] }
        : { openAsHidden: true })
    })
  } catch { }
}

function watchdogVbsPath() {
  return path.join(app.getPath('userData'), 'watchdog-24x7.vbs')
}

function syncWatchdogTask(enabled) {
  if (process.platform !== 'win32' || !app.isPackaged || IS_ISOLATED_INSTANCE) return
  const taskName = 'SCALVIS-24x7-Watchdog'
  const exeName = path.basename(process.execPath)
  try {
    if (enabled) {
      const vbsPath = watchdogVbsPath()
      const quitPath = manualQuitFlagPath().replace(/"/g, '""')
      const exePath = process.execPath.replace(/"/g, '""')
      const vbs = [
        'On Error Resume Next',
        'Set fso = CreateObject("Scripting.FileSystemObject")',
        `If fso.FileExists("${quitPath}") Then WScript.Quit 0`,
        'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
        `Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name='${exeName}'")`,
        'If procs.Count > 0 Then WScript.Quit 0',
        'Set sh = CreateObject("WScript.Shell")',
        `sh.Run """${exePath}"" --hidden", 0, False`
      ].join('\r\n')
      fs.mkdirSync(path.dirname(vbsPath), { recursive: true })
      fs.writeFileSync(vbsPath, vbs, 'utf8')
      execFile(
        'schtasks.exe',
        ['/Create', '/F', '/SC', 'MINUTE', '/MO', '1', '/TN', taskName, '/TR', `wscript.exe //B "${vbsPath}"`],
        { windowsHide: true },
        () => {}
      )
    } else {
      execFile('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], { windowsHide: true }, () => {})
    }
  } catch { }
}

function getAlwaysOnStatus() {
  let openAtLogin = Boolean(alwaysOnState.autoStart)
  if (app.isPackaged) {
    try {
      openAtLogin = Boolean(app.getLoginItemSettings(process.platform === 'win32' ? { path: process.execPath, args: ['--hidden'] } : undefined)?.openAtLogin)
    } catch { }
  }
  return {
    supported: true,
    isPackaged: Boolean(app.isPackaged),
    alwaysOn: { ...alwaysOnState },
    powerSaveBlocking: psbId !== null && powerSaveBlocker.isStarted(psbId),
    openAtLogin,
    windowVisible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible())
  }
}

function applyAlwaysOnSettings(next = {}) {
  alwaysOnState = normalizeAlwaysOn({ ...alwaysOnState, ...(next && typeof next === 'object' ? next : {}) })
  syncPowerSaveBlocker(alwaysOnState.preventSleep)
  syncWindowsSleepSetting(alwaysOnState.preventSleep)
  syncLoginItem(alwaysOnState.autoStart)
  syncWatchdogTask(alwaysOnState.watchdog)
  refreshTrayMenu()
  return getAlwaysOnStatus()
}

function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    return
  }
  if (localBaseUrl) {
    createMainWindow(true).catch(() => {})
  }
}

function refreshTrayMenu() {
  if (!tray) return
  const toggleItem = (label, key) => ({
    label,
    type: 'checkbox',
    checked: Boolean(alwaysOnState[key]),
    click: (menuItem) => {
      const next = { ...alwaysOnState, [key]: Boolean(menuItem.checked) }
      persistAlwaysOnToConfig(next)
      applyAlwaysOnSettings(next)
    }
  })
  const menu = Menu.buildFromTemplate([
    { label: 'Mở cửa sổ SCALVIS', click: () => showMainWindow() },
    { label: 'Ẩn xuống khay (chạy nền 24/7)', click: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide() } },
    { type: 'separator' },
    toggleItem('Ẩn khay khi bấm X', 'closeToTray'),
    toggleItem('Chống Sleep (vẫn tắt màn hình)', 'preventSleep'),
    toggleItem('Tự bật ẩn cùng Windows', 'autoStart'),
    toggleItem('Watchdog tự bật lại (≤ 1 phút)', 'watchdog'),
    { type: 'separator' },
    {
      label: 'Thoát hẳn SCALVIS',
      click: () => {
        writeManualQuitFlag()
        try { syncWindowsSleepSetting(false) } catch { }
        isQuitting = true
        shutdown()
      }
    }
  ])
  tray.setContextMenu(menu)
}

function createTray() {
  if (tray) return tray
  const devWinIco = path.join(__dirname, 'assets', 'devhub.ico')
  const devPngIco = path.join(__dirname, 'public', 'icons', 'devhub-32.png')
  const winIco = IS_DEVHUB_FLAVOR && fs.existsSync(devWinIco) ? devWinIco : path.join(__dirname, 'assets', 'scalably-hub.ico')
  const pngIco = IS_DEVHUB_FLAVOR && fs.existsSync(devPngIco) ? devPngIco : path.join(__dirname, 'public', 'icons', 'icon-32.png')
  let img = nativeImage.createFromPath(process.platform === 'win32' && fs.existsSync(winIco) ? winIco : pngIco)
  if (process.platform === 'darwin' && !img.isEmpty()) img = img.resize({ width: 18, height: 18 })
  tray = new Tray(img)
  const portLabel = process.env.HUB_PORT || '4888'
  tray.setToolTip(`${INSTANCE_TITLE} · Port ${portLabel} (Desktop + Mobile /m)`)
  tray.on('click', () => showMainWindow())
  tray.on('double-click', () => showMainWindow())
  refreshTrayMenu()
  return tray
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow()
    mainWindow?.webContents.executeJavaScript('window.playScalvisPortal?.(950)').catch(() => {})
  })

  app.on('before-quit', () => {
    isQuitting = true
  })

  const iconPng = () => {
    const devPng = path.join(__dirname, 'public', 'icons', 'devhub-256.png')
    const stdPng = path.join(__dirname, 'public', 'icons', 'icon-256.png')
    return nativeImage.createFromPath(IS_DEVHUB_FLAVOR && fs.existsSync(devPng) ? devPng : stdPng)
  }

  async function createMainWindow(forceShow = false) {
    const startHidden = !forceShow && (process.argv.includes('--hidden') || process.argv.includes('--tray'))
    mainWindow = new BrowserWindow({
      width: 1460,
      height: 920,
      minWidth: 380,
      minHeight: 560,
      show: !startHidden,
      title: INSTANCE_TITLE,
      backgroundColor: '#F2F7FF',
      autoHideMenuBar: true,
      icon: iconPng(),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    })

    mainWindow.webContents.on('will-navigate', (event, url) => {
      if (url.startsWith(localBaseUrl)) return
      event.preventDefault()
      if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    })

    mainWindow.setMenuBarVisibility(false)
    if (!startHidden) mainWindow.maximize()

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

    mainWindow.webContents.on('render-process-gone', () => {
      if (!isQuitting && !shuttingDown && mainWindow && !mainWindow.isDestroyed()) {
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(`${localBaseUrl}/`).catch(() => {})
        }, 800)
      }
    })

    // Hide to System Tray on X when closeToTray is enabled so PC keeps serving /m 24/7.
    mainWindow.on('close', (event) => {
      if (!isQuitting && alwaysOnState.closeToTray) {
        event.preventDefault()
        mainWindow.hide()
        if (!shownTrayTip && process.platform === 'win32' && tray) {
          shownTrayTip = true
          try {
            tray.displayBalloon({
              title: 'SCALVIS đang chạy ngầm 24/7',
              content: 'Cổng điện thoại /m và các tác vụ nền vẫn hoạt động. Chuột phải icon khay để Thoát hẳn.'
            })
          } catch { }
        }
        return
      }
    })

    mainWindow.on('closed', () => {
      mainWindow = null
      if (isQuitting || !alwaysOnState.closeToTray) shutdown()
    })

    const startPage = process.argv.includes('--settings') ? '#settings' : ''
    await mainWindow.loadURL(`${localBaseUrl}/${startPage}`)
  }

  function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    isQuitting = true
    try { syncPowerSaveBlocker(false) } catch { }
    try { tray?.destroy(); tray = null } catch { }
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
    isQuitting = true
    setTimeout(() => shutdown(), 900)
    return { ok: true, scriptPath }
  }

  app.whenReady().then(async () => {
    clearManualQuitFlag()
    alwaysOnState = readSavedAlwaysOn()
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
        captureFigmaBatch: headless.captureFigmaBatch,
        searchFigma: headless.searchFigma,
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
        stopDiscordKeepAlive: headless.stopDiscordKeepAlive,
        getAlwaysOnStatus,
        applyAlwaysOnSettings
      },
      updateApp: installUpdate
    })

    if (!IS_ISOLATED_INSTANCE) {
      headless.startDiscordKeepAlive(6)
    }

    httpServer = started.server
    localBaseUrl = started.url

    createTray()
    applyAlwaysOnSettings(alwaysOnState)
    await createMainWindow(IS_ISOLATED_INSTANCE)
  })

  app.on('window-all-closed', () => {
    if (isQuitting || !alwaysOnState.closeToTray) shutdown()
  })
}
