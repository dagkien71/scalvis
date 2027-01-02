import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const port = Number(process.env.DEVHUB_PORT || 4988)
const userDataDir = process.env.DEVHUB_USER_DATA_DIR || (
  process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'scalvis-devhub')
    : path.join(os.homedir(), '.scalvis-devhub')
)

function checkPortOpen(targetPort) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: targetPort })
    const done = (ok) => { try { sock.destroy() } catch { } resolve(ok) }
    sock.setTimeout(350)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

async function resolveElectronBin() {
  const winBin = path.join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
  const macBin = path.join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  const linBin = path.join(repoRoot, 'node_modules', 'electron', 'dist', 'electron')
  for (const p of [winBin, macBin, linBin]) {
    if (fs.existsSync(p)) return p
  }
  throw new Error('Electron binary not found in node_modules/electron/dist')
}

function ensureDevHubRemoteConfig() {
  fs.mkdirSync(userDataDir, { recursive: true })
  const cfgPath = path.join(userDataDir, 'config.json')
  const defaultCfgPath = path.join(repoRoot, 'data', 'config.json')
  let cfg = {}
  if (fs.existsSync(cfgPath)) {
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) } catch { cfg = {} }
  } else if (fs.existsSync(defaultCfgPath)) {
    try {
      const def = JSON.parse(fs.readFileSync(defaultCfgPath, 'utf8'))
      cfg = {
        ...(def.agyExePath ? { agyExePath: def.agyExePath } : {}),
        ...(def.defaultModel ? { defaultModel: def.defaultModel } : {}),
        ...(def.defaultMode ? { defaultMode: def.defaultMode } : {})
      }
    } catch { cfg = {} }
  }

  let generatedPin = ''
  const ra = cfg.remoteAccess && typeof cfg.remoteAccess === 'object' ? { ...cfg.remoteAccess } : {}
  ra.enabled = true
  ra.bindHost = ra.bindHost || '0.0.0.0'
  if (!ra.sessionSecret) ra.sessionSecret = crypto.randomBytes(32).toString('hex')
  if (!ra.pinHash || !ra.pinSalt) {
    generatedPin = String(process.env.DEVHUB_PIN || crypto.randomInt(100000, 999999))
    ra.pinSalt = crypto.randomBytes(16).toString('hex')
    ra.pinHash = crypto.scryptSync(generatedPin, ra.pinSalt, 32).toString('hex')
  }

  const defaultDevHubContacts = [
    {
      id: 'matchball-channel',
      name: '#matchball',
      handle: 'Channel',
      role: 'DevHub Test Channel',
      accent: '#0D9488',
      url: 'https://discord.com/channels/1529914603386175578/1529914604610785285',
      promptTemplate: 'Đọc tin nhắn mới nhất ở kênh #matchball tại {{url}} và xử lý các task/bug test cho DevHub.'
    }
  ]

  const nextCfg = {
    ...cfg,
    instanceName: cfg.instanceName || 'DevHub AI Team',
    workspacePath: repoRoot,
    workspaceType: 'self',
    selfSourceDir: repoRoot,
    localhostUrl: `http://localhost:${port}`,
    stagingBaseUrl: `http://localhost:${port}`,
    liveUiFromSource: true,
    requireTesterGate: true,
    qaUnitTestFile: 'tests/lab-self-isolation.test.mjs',
    contacts: Array.isArray(cfg.contacts) && cfg.contacts.length ? cfg.contacts : defaultDevHubContacts,
    mdLinks: Array.isArray(cfg.mdLinks) ? cfg.mdLinks : [],
    figmaLinks: Array.isArray(cfg.figmaLinks) ? cfg.figmaLinks : [],
    alwaysOn: cfg.alwaysOn || { closeToTray: false, autoStart: false, preventSleep: false, watchdog: false },
    remoteAccess: ra
  }
  fs.writeFileSync(cfgPath, JSON.stringify(nextCfg, null, 2), 'utf8')
  return { generatedPin }
}

function launchWindowsDetached(electronBin, envMap) {
  const q = (s) => String(s).replace(/'/g, "''")
  const envExports = Object.entries(envMap)
    .map(([k, v]) => `$env:${k} = '${q(v)}'`)
    .join('; ')
  const innerCmd = `Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; ${envExports}; Start-Process -FilePath '${q(electronBin)}' -ArgumentList @('.', '--user-data-dir=${q(userDataDir)}') -WorkingDirectory '${q(repoRoot)}'`
  const encoded = Buffer.from(innerCmd, 'utf16le').toString('base64')
  const psCreate = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'powershell.exe -NoProfile -WindowStyle Hidden -EncodedCommand ${encoded}'; CurrentDirectory = '${q(repoRoot)}' } | Select-Object -ExpandProperty ProcessId`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCreate], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true
  })
  return String(out || '').trim()
}

async function waitForStatus(targetPort, timeoutMs = 10000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${targetPort}/api/mobile/status`, {
        headers: { Host: `localhost:${targetPort}` },
        signal: AbortSignal.timeout(800)
      })
      if (res.ok) return await res.json()
    } catch { }
    await new Promise((r) => setTimeout(r, 300))
  }
  return null
}

async function main() {
  const { generatedPin } = ensureDevHubRemoteConfig()
  const alreadyUp = await checkPortOpen(port)
  const electronBin = await resolveElectronBin()
  const envMap = {
    HUB_PORT: String(port),
    SCALVIS_USER_DATA_DIR: userDataDir,
    SCALVIS_INSTANCE_NAME: 'DevHub AI Team',
    SCALVIS_ISOLATED_INSTANCE: '1',
    SCALVIS_APP_ID: 'com.scalably.scalvis.devhub',
    SCALVIS_BOOTSTRAP_WORKSPACE: repoRoot,
    SCALVIS_WORKSPACE_TYPE: 'self'
  }

  let launchedPid = ''
  if (!alreadyUp) {
    if (process.platform === 'win32') {
      launchedPid = launchWindowsDetached(electronBin, envMap)
    } else {
      const env = { ...process.env, ...envMap }
      delete env.ELECTRON_RUN_AS_NODE
      const child = spawn(electronBin, ['.', `--user-data-dir=${userDataDir}`], {
        cwd: repoRoot,
        env,
        detached: true,
        stdio: 'ignore'
      })
      child.unref()
      launchedPid = String(child.pid || '')
    }
  }

  const status = await waitForStatus(port, 10000)
  console.log(JSON.stringify({
    ok: Boolean(status?.ok),
    alreadyRunning: alreadyUp,
    launchedPid,
    port,
    userDataDir,
    generatedPin: generatedPin || undefined,
    status
  }))
}

main().catch((err) => {
  console.error('[DevHub] Launch failed:', err?.message || err)
  process.exit(1)
})
