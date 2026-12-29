import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveCodexCli, resolveCursorAgent, resolveOpencodeCli, buildCursorArgs, buildCursorEnv } from '../agent-cli.mjs'
import { formatApiCall } from '../server.mjs'

function makeFakeBin(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, '#!/bin/sh\necho ok\n', 'utf8')
  return filePath
}

test('resolveCursorAgent discovers native macOS cursor-agent binary and builds args without empty script', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-mac-cursor-'))
  try {
    const bin = makeFakeBin(path.join(root, '.local', 'bin', 'cursor-agent'))
    const found = resolveCursorAgent('', { home: root, env: { PATH: '' }, platform: 'darwin' })
    assert.ok(found, 'Expected cursor-agent to be discovered on darwin')
    assert.equal(found.node, bin)
    assert.equal(found.script, '')

    const args = buildCursorArgs({ script: found.script, model: 'auto', mode: 'auto', allowTools: true, prompt: 'hello' })
    assert.equal(args[0], '-p', 'Native binary must not prepend an empty script arg')
    assert.equal(args[args.length - 1], 'hello')

    const env = buildCursorEnv({}, { platform: 'darwin', home: root })
    assert.equal(env.NODE_COMPILE_CACHE, path.join(root, 'Library', 'Caches', 'cursor-compile-cache'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('resolveCodexCli & resolveOpencodeCli discover macOS vendor and PATH binaries cleanly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-mac-cli-'))
  try {
    const codexBin = makeFakeBin(
      path.join(root, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-darwin-arm64', 'vendor', 'aarch64-apple-darwin', 'bin', 'codex')
    )
    const foundCodex = resolveCodexCli('', { env: { npm_config_prefix: root, PATH: '' }, platform: 'darwin' })
    assert.equal(foundCodex?.exe, codexBin)

    const ocBin = makeFakeBin(path.join(root, '.opencode', 'bin', 'opencode'))
    const foundOc = resolveOpencodeCli('', { env: { HOME: root, PATH: '' }, platform: 'darwin' })
    assert.equal(foundOc?.exe, ocBin)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('formatApiCall emits PowerShell on win32 and curl on darwin/linux', () => {
  const ps = formatApiCall('POST', 'http://localhost:4888/api/tasks', 'tok123', "@{ title='Test' }", { platform: 'win32' })
  assert.match(ps, /Invoke-RestMethod -Method Post/)
  assert.match(ps, /UTF8\.GetBytes/)

  const mac = formatApiCall('POST', 'http://localhost:4888/api/tasks', 'tok123', '{"title":"Test"}', { platform: 'darwin' })
  assert.match(mac, /^curl -sS -X POST 'http:\/\/localhost:4888\/api\/tasks'/)
  assert.match(mac, /-H 'X-Scalvis-Token: tok123'/)
  assert.match(mac, /-d '\{"title":"Test"\}'/)
})

test('package.json mac build target and GitHub Actions macOS workflow are properly configured', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'))
  assert.equal(pkg.scripts['dist:mac'], 'electron-builder --mac')
  assert.equal(pkg.build.mac.identity, null)
  assert.ok(fs.existsSync(path.resolve(pkg.build.mac.icon)), 'mac icon PNG must exist')
  const wfPath = fs.existsSync(path.resolve('.github/workflows/build-mac.yml'))
    ? path.resolve('.github/workflows/build-mac.yml')
    : path.resolve('docs/build-mac.yml')
  const wf = fs.readFileSync(wfPath, 'utf8')
  assert.match(wf, /runs-on:\s*macos-latest/)
  assert.match(wf, /electron-builder --mac --arm64 --x64/)
})
