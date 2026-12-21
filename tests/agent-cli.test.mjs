import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCursorArgs, createCursorTranslator, parseCursorModels, curateCursorModels, resolveCursorAgent, normalizeEngine } from '../agent-cli.mjs'

const SID = 'f09c0e57-c755-4891-a987-b2ecedf7b17b'
const stream = [
  { type: 'system', subtype: 'init', session_id: SID, model: 'Auto' },
  { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] }, session_id: SID },
  { type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'C:\\x\\hello.txt' } }, startedAtMs: '1000' }, session_id: SID },
  { type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'C:\\x\\hello.txt' }, result: { success: { content: 'hi' } } }, startedAtMs: '1000', completedAtMs: '2500' }, session_id: SID },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'o' }] }, session_id: SID, timestamp_ms: 1 },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'k' }] }, session_id: SID, timestamp_ms: 2 },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] }, session_id: SID },
  { type: 'result', subtype: 'success', duration_ms: 8251, is_error: false, result: 'ok', session_id: SID, usage: { inputTokens: 6, outputTokens: 86, cacheReadTokens: 100, cacheWriteTokens: 8 } }
]

test('translator maps cursor stream-json onto agy-shaped events', () => {
  const translate = createCursorTranslator()
  const out = stream.flatMap((ev) => translate(ev))

  assert.equal(out[0].event, 'init')
  assert.ok(out.every((ev) => ev.conversation_id === SID))

  const tools = out.filter((ev) => ev.step_update?.step_type === 'tool')
  assert.equal(tools.length, 2)
  assert.deepEqual(tools[0].step_update.tool_info.parameters, { AbsolutePath: 'C:\\x\\hello.txt' })
  assert.equal(tools[0].step_update.tool_name, 'view_file')
  assert.equal(tools[1].step_update.state, 'DONE')
  assert.equal(tools[1].step_update.duration_seconds, 1.5)
  assert.equal(tools[0].step_update.step_index, tools[1].step_update.step_index)

  const text = out.map((ev) => ev.step_update?.text_delta || '').join('')
  assert.equal(text, 'ok', 'aggregate assistant message must not duplicate partial deltas')

  const result = out.at(-1)
  assert.equal(result.event, 'result')
  assert.equal(result.result.status, 'SUCCESS')
  assert.equal(result.result.response, 'ok')
  assert.equal(result.result.duration_seconds, 8.251)
  assert.equal(result.result.usage.total_tokens, 200)
})

test('translator drops a segment that cursor re-sends after a tool call', () => {
  const translate = createCursorTranslator()
  const intro = 'Mình sẽ đọc DM với Chị Vân qua SCALVIS headless API.'
  const evs = [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Mình sẽ đọc DM ' }] }, timestamp_ms: 1 },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'với Chị Vân qua SCALVIS headless API.' }] }, timestamp_ms: 2 },
    { type: 'tool_call', subtype: 'started', call_id: 't', tool_call: { shellToolCall: { args: { command: 'irm' } } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: intro }] }, timestamp_ms: 3 },
    { type: 'tool_call', subtype: 'completed', call_id: 't', tool_call: { shellToolCall: { args: { command: 'irm' }, result: { success: {} } } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Hôm nay có 2 task.' }] }, timestamp_ms: 4 },
    { type: 'result', subtype: 'success', is_error: false, result: `${intro}${intro}Hôm nay có 2 task.` }
  ]
  const out = evs.flatMap((ev) => translate(ev))
  const text = out.map((ev) => ev.step_update?.text_delta || '').join('')
  assert.equal(text, `${intro}Hôm nay có 2 task.`)
  assert.equal(out.at(-1).result.response, text)
})

test('translator turns cumulative snapshots into deltas', () => {
  const translate = createCursorTranslator()
  const a = translate({ type: 'assistant', message: { content: [{ type: 'text', text: 'Xin chào bạn' }] }, timestamp_ms: 1 })
  const b = translate({ type: 'assistant', message: { content: [{ type: 'text', text: 'Xin chào bạn, hôm nay' }] }, timestamp_ms: 2 })
  assert.equal(a[0].step_update.text_delta + b[0].step_update.text_delta, 'Xin chào bạn, hôm nay')
})

test('translator flags errors and maps shell tools', () => {
  const translate = createCursorTranslator()
  const started = translate({ type: 'tool_call', subtype: 'started', call_id: 's', tool_call: { shellToolCall: { args: { command: 'npm test' } } } })
  assert.equal(started[0].step_update.tool_name, 'run_command')
  assert.equal(started[0].step_update.tool_info.parameters.CommandLine, 'npm test')
  const failed = translate({ type: 'tool_call', subtype: 'completed', call_id: 's', tool_call: { shellToolCall: { args: { command: 'npm test' }, result: { failure: { exitCode: 1 } } } } })
  assert.equal(failed[0].step_update.state, 'ERROR')
  const res = translate({ type: 'result', subtype: 'error', is_error: true, result: 'usage limit reached' })
  assert.equal(res[0].result.status, 'ERROR')
  assert.match(res[0].result.error, /usage limit/)
})

test('buildCursorArgs maps SCALVIS modes onto cursor-agent flags', () => {
  const base = { script: 'index.js', model: 'auto', prompt: 'do it' }
  const auto = buildCursorArgs({ ...base })
  assert.deepEqual(auto.slice(0, 2), ['index.js', '-p'])
  assert.ok(auto.includes('--force'))
  assert.equal(auto.at(-1), 'do it')
  assert.ok(buildCursorArgs({ ...base, mode: 'plan' }).join(' ').includes('--mode plan'))
  assert.ok(!buildCursorArgs({ ...base, mode: 'accept-edits' }).includes('--force'))
  const ask = buildCursorArgs({ ...base, allowTools: false })
  assert.ok(ask.join(' ').includes('--mode ask') && !ask.includes('--force'))
  assert.ok(buildCursorArgs({ ...base, conversationId: 'abc' }).join(' ').includes('--resume abc'))
})

test('parseCursorModels reads `cursor-agent --list-models` output', () => {
  const out = 'Loading models…\nAvailable models\n\nauto - Auto (current, default)\ncomposer-2.5 - Composer 2.5 (current)\nclaude-opus-5-thinking-high - Claude Opus 5 Thinking High\n\nTip: use --model <id>'
  assert.deepEqual(parseCursorModels(out), [
    { id: 'auto', label: 'Auto' },
    { id: 'composer-2.5', label: 'Composer 2.5' },
    { id: 'claude-opus-5-thinking-high', label: 'Claude Opus 5 Thinking High' }
  ])
})

test('curateCursorModels drops -fast variants, caps the list and keeps the configured model', () => {
  const all = ['auto', 'a-fast', 'b', 'c', 'd'].map((id) => ({ id, label: id }))
  assert.deepEqual(curateCursorModels(all, { limit: 2 }).map((m) => m.id), ['auto', 'b'])
  assert.deepEqual(curateCursorModels(all, { limit: 2, keep: ['d', 'zzz'] }).map((m) => m.id), ['auto', 'b', 'd'])
})

test('resolveCursorAgent picks the newest versions/ entry', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvis-ca-'))
  for (const v of ['2026.9.1-aaaaaaa', '2026.10.22-27dcf5f']) {
    fs.mkdirSync(path.join(root, 'versions', v), { recursive: true })
    fs.writeFileSync(path.join(root, 'versions', v, 'index.js'), '')
    fs.writeFileSync(path.join(root, 'versions', v, 'node.exe'), '')
  }
  const ca = resolveCursorAgent(root, { localAppData: path.join(root, 'none') })
  assert.equal(ca.version, '2026.10.22-27dcf5f')
  assert.equal(resolveCursorAgent(path.join(root, 'missing'), { localAppData: path.join(root, 'none') }), null)
  fs.rmSync(root, { recursive: true, force: true })
  assert.equal(normalizeEngine('cursor'), 'cursor')
  assert.equal(normalizeEngine('x'), 'agy')
})
