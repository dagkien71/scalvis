import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  normalizeEngine,
  resolveOpencodeCli,
  buildOpencodeArgs,
  parseOpencodeModels,
  curateOpencodeModels,
  createOpencodeTranslator
} from '../agent-cli.mjs'

const SID = 'ses_09a6f3d6b0c1'

test('normalizeEngine recognizes opencode alongside agy and cursor', () => {
  assert.equal(normalizeEngine('opencode'), 'opencode')
  assert.equal(normalizeEngine('cursor'), 'cursor')
  assert.equal(normalizeEngine('x'), 'agy')
})

test('buildOpencodeArgs maps SCALVIS modes onto opencode run flags', () => {
  const base = { model: 'auto', prompt: 'do it' }
  const auto = buildOpencodeArgs(base)
  assert.deepEqual(auto.slice(0, 3), ['run', '--format', 'json'])
  assert.ok(auto.includes('--auto'))
  assert.ok(!auto.includes('--model'), 'auto lets OpenCode use its configured default model')
  assert.ok(!auto.includes('do it'), 'prompt is piped over stdin, not argv')

  const explicit = buildOpencodeArgs({ ...base, model: 'anthropic/claude-sonnet-5-5' })
  assert.ok(explicit.join(' ').includes('--model anthropic/claude-sonnet-5-5'))
  assert.ok(buildOpencodeArgs({ ...base, mode: 'plan' }).join(' ').includes('--agent plan'))
  assert.ok(buildOpencodeArgs({ ...base, allowTools: false }).join(' ').includes('--agent plan'))
  assert.ok(buildOpencodeArgs({ ...base, conversationId: SID }).join(' ').includes(`--session ${SID}`))
  assert.ok(buildOpencodeArgs({ ...base, standalone: true }).includes('--standalone'))
  assert.equal(buildOpencodeArgs({ ...base, promptViaStdin: false, prompt: 'hello' }).at(-1), 'hello')
})

test('parseOpencodeModels reads `opencode models` output and drops noise', () => {
  const out = [
    'anthropic/claude-sonnet-5-5',
    'openai/gpt-5.4',
    'opencode/big-pickle',
    '',
    'Starting server...',
    'http://localhost:4096/doc',
    'anthropic/claude-sonnet-5-5'
  ].join('\n')
  assert.deepEqual(parseOpencodeModels(out), [
    { id: 'anthropic/claude-sonnet-5-5', label: 'anthropic/claude-sonnet-5-5' },
    { id: 'openai/gpt-5.4', label: 'openai/gpt-5.4' },
    { id: 'opencode/big-pickle', label: 'opencode/big-pickle' }
  ])
})

test('curateOpencodeModels caps the list and keeps the configured model', () => {
  const all = ['a/one', 'b/two', 'c/three', 'd/four'].map((id) => ({ id, label: id }))
  assert.deepEqual(curateOpencodeModels(all, { limit: 2 }).map((m) => m.id), ['a/one', 'b/two'])
  assert.deepEqual(curateOpencodeModels(all, { limit: 2, keep: ['d/four', 'auto', 'z/missing'] }).map((m) => m.id), ['a/one', 'b/two', 'd/four'])
})

test('resolveOpencodeCli finds the binary from @opencode/cli install, configured paths and PATH', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-oc-'))
  const prefix = path.join(root, 'npm')
  const pkgDir = path.join(prefix, 'node_modules', '@opencode', 'cli')
  const exe = path.join(pkgDir, 'bin', 'opencode.exe')
  fs.mkdirSync(path.dirname(exe), { recursive: true })
  fs.writeFileSync(exe, 'binary')
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@opencode/cli', version: '2.6.6' }))

  const env = { APPDATA: root, LOCALAPPDATA: path.join(root, 'none'), USERPROFILE: path.join(root, 'none'), PATH: '' }
  const found = resolveOpencodeCli('', { env, platform: 'win32' })
  assert.equal(found.exe, exe)
  assert.equal(found.version, '2.6.6')

  // configured package dir, real exe, and npm's .cmd shim all resolve to the same binary
  assert.equal(resolveOpencodeCli(pkgDir, { env: {}, platform: 'win32' }).exe, exe)
  assert.equal(resolveOpencodeCli(exe, { env: {}, platform: 'win32' }).exe, exe)
  const shim = path.join(prefix, 'opencode.cmd')
  fs.writeFileSync(shim, '@echo off')
  assert.equal(resolveOpencodeCli(shim, { env: {}, platform: 'win32' }).exe, exe)

  // validation mode (env: {}) rejects anything that does not resolve from the configured path itself
  assert.equal(resolveOpencodeCli(path.join(root, 'missing'), { env: {}, platform: 'win32' }), null)
  assert.equal(resolveOpencodeCli(shim, { env: {}, platform: 'linux' }), null)

  const pathDir = path.join(root, 'bin')
  fs.mkdirSync(pathDir, { recursive: true })
  fs.writeFileSync(path.join(pathDir, 'opencode.exe'), 'binary')
  const viaPath = resolveOpencodeCli('', {
    env: { APPDATA: path.join(root, 'none'), LOCALAPPDATA: path.join(root, 'none'), USERPROFILE: path.join(root, 'none'), PATH: pathDir },
    platform: 'win32'
  })
  assert.equal(viaPath.exe, path.join(pathDir, 'opencode.exe'))

  fs.rmSync(root, { recursive: true, force: true })
})

test('opencode translator maps NDJSON events onto agy-shaped events', () => {
  const translate = createOpencodeTranslator()
  const stream = [
    { type: 'step_start', timestamp: 1, sessionID: SID, part: { id: 'p1', sessionID: SID, messageID: 'msg_1', type: 'step-start', snapshot: {} } },
    { type: 'reasoning', timestamp: 2, sessionID: SID, part: { id: 'r1', sessionID: SID, messageID: 'msg_1', type: 'reasoning', text: 'nghĩ', time: { start: 2, end: 3 } } },
    { type: 'text', timestamp: 3, sessionID: SID, part: { id: 't1', sessionID: SID, messageID: 'msg_1', type: 'text', text: 'Xin chào ', time: { start: 3, end: 3 } } },
    {
      type: 'tool_use',
      timestamp: 4,
      sessionID: SID,
      part: {
        partID: 'tp1',
        sessionID: SID,
        messageID: 'msg_1',
        type: 'tool',
        id: 'call_1',
        tool: 'bash',
        state: { status: 'completed', input: { command: 'npm test' }, output: 'ok', title: 'bash', metadata: {}, time: { start: 1000, end: 2500 } }
      }
    },
    { type: 'text', timestamp: 5, sessionID: SID, part: { id: 't2', sessionID: SID, messageID: 'msg_1', type: 'text', text: 'xong.', time: { start: 5, end: 5 } } },
    { type: 'step_finish', timestamp: 6, sessionID: SID, part: { id: 'p1', sessionID: SID, messageID: 'msg_1', type: 'step-finish', reason: 'stop', tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 3, write: 2 } } } }
  ]
  const out = stream.flatMap((ev) => translate(ev))
  out.push(...translate.finish(0))

  assert.equal(out[0].event, 'init')
  assert.ok(out.every((ev) => ev.conversation_id === SID))

  const tools = out.filter((ev) => ev.step_update?.step_type === 'tool')
  assert.equal(tools.length, 1)
  assert.equal(tools[0].step_update.tool_name, 'bash')
  assert.deepEqual(tools[0].step_update.tool_info.parameters, { command: 'npm test' })
  assert.equal(tools[0].step_update.state, 'DONE')
  assert.equal(tools[0].step_update.duration_seconds, 1.5)

  const text = out.map((ev) => ev.step_update?.text_delta || '').join('')
  assert.equal(text, 'Xin chào xong.')

  const result = out.at(-1)
  assert.equal(result.event, 'result')
  assert.equal(result.result.status, 'SUCCESS')
  assert.equal(result.result.response, 'Xin chào xong.')
  assert.equal(result.result.usage.total_tokens, 40)
  assert.equal(result.result.usage.thinking_tokens, 5)
})

test('opencode translator flags failed tools, error events and non-zero exits', () => {
  const translate = createOpencodeTranslator()
  const out = [
    { type: 'tool_use', timestamp: 1, sessionID: 'ses_err', part: { id: 'call_2', tool: 'edit', state: { status: 'error', input: { file: 'a.ts' }, error: 'denied' } } },
    { type: 'error', timestamp: 2, sessionID: 'ses_err', error: { type: 'api', message: 'usage limit reached' } }
  ].flatMap((ev) => translate(ev))
  assert.equal(out.find((ev) => ev.step_update?.step_type === 'tool').step_update.state, 'ERROR')

  const result = translate.finish(1).at(-1)
  assert.equal(result.event, 'result')
  assert.equal(result.result.status, 'ERROR')
  assert.match(result.result.error, /usage limit/)
})
