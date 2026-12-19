// Offline acceptance tests for dsh-tool-thinking (T0 + T1–T13 + D1).
// Run: node --test test/tool-thinking.test.mjs test/negative.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHarness, tempLogPath, ROOT, PLUGIN_SRC } from './harness.mjs'

const { apply } = await import(pathToFileURL(PLUGIN_SRC).href)

async function setup(opts = {}) {
  const h = createHarness({ efforts: opts.efforts, logPath: tempLogPath(opts.tag ?? 't') })
  await apply(h.ctx, { enabled: true, mode: opts.mode ?? 'apply', logPath: h.logPath })
  return h
}

function parseTableFromYml() {
  const text = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const out = { off: [], standard: [], max: [] }
  let section = null
  for (const line of text.split('\n')) {
    const key = /^\s{10}(off|standard|max):\s*(.*)$/.exec(line)
    if (key !== null) {
      section = key[1]
      if (key[2].trim() === '[]') {
        section = null
      }
      continue
    }
    if (/^\s{10}\S/.test(line)) {
      section = null
      continue
    }
    const item = /^\s{12}-\s+(\S+)\s*$/.exec(line)
    if (item !== null && section !== null) out[section].push(item[1])
  }
  return out
}

const EXPECTED_OFF = [
  'job_list', 'job_kill', 'todo_write', 'working_directory', 'present',
  'ask_user_question', 'create_goal', 'update_goal',
  'schedule_create', 'schedule_edit',
  'add_task', 'append_note', 'write_note', 'send_to_agent', 'list_agents',
]

const EXPECTED_STANDARD = [
  'pwsh', 'read', 'read_image', 'grep', 'glob', 'skill',
  'job_output', 'get_goal', 'schedule_list', 'schedule_view',
  'claim_task', 'submit_task', 'review_task', 'freeze_task', 'unfreeze_task',
  'cancel_task', 'list_tasks', 'get_task', 'get_latest', 'list_notes',
  'search_notes',
  'write', 'edit', 'web_search', 'web_fetch',
]

test('T0 exports: name / inject / apply', async () => {
  const mod = await import(pathToFileURL(PLUGIN_SRC).href)
  assert.equal(mod.name, 'dsh-tool-thinking')
  assert.deepEqual(mod.inject, ['agents', 'llm'])
  assert.equal(typeof mod.apply, 'function')
})

test('T0 config table: off 15 / standard 25 / max 0', () => {
  const table = parseTableFromYml()
  assert.equal(table.off.length, 15)
  assert.equal(table.standard.length, 25)
  assert.equal(table.max.length, 0)
  assert.equal(new Set(table.off).size, 15)
  assert.equal(new Set(table.standard).size, 25)
  assert.deepEqual([...table.off].sort(), [...EXPECTED_OFF].sort())
  assert.deepEqual([...table.standard].sort(), [...EXPECTED_STANDARD].sort())
})

test('D1 decoupling: runtime source has no external-service coupling tokens', () => {
  const text = ['package.json', 'cordis.patch.yml', 'lib/index.js']
    .map((f) => readFileSync(join(ROOT, f), 'utf8'))
    .join('\n')
  assert.equal(/920|921|927|openai_proxy|mingjian/.test(text), false)
})

test('T1 post-execute(todo_write) → off, model/selection +1', async () => {
  const h = await setup({ tag: 't1' })
  const agent = h.agent('s-t1', 'medium')
  await h.postExecute({ name: 'todo_write', agent })
  assert.equal(agent.model.current().reasoningEffort, 'off')
  assert.equal(agent.selections.length, 1)
})

test('T2 post-execute(write) → medium', async () => {
  const h = await setup({ tag: 't2' })
  const agent = h.agent('s-t2', 'off')
  await h.postExecute({ name: 'write', agent })
  assert.equal(agent.model.current().reasoningEffort, 'medium')
  assert.equal(agent.selections.length, 1)
})

test('T3 same batch todo_write then write → medium (standard beats off)', async () => {
  const h = await setup({ tag: 't3' })
  const agent = h.agent('s-t3', 'off')
  await h.postExecute({ name: 'todo_write', agent })
  await h.postExecute({ name: 'write', agent })
  assert.equal(agent.model.current().reasoningEffort, 'medium')
  assert.equal(h.entries().at(-1).tier, 'standard')
})

test('T4 MCP-only batch → defer, no select; previously applied → restore baseline', async () => {
  const h = await setup({ tag: 't4' })
  const agent = h.agent('s-t4', 'medium')
  await h.postExecute({ name: 'mcp__mingjian__search_code', agent })
  assert.equal(agent.selections.length, 0)
  assert.equal(agent.model.current().reasoningEffort, 'medium')
  assert.equal(h.entries().at(-1).tier, 'defer')

  await h.preStep(agent)
  await h.postExecute({ name: 'todo_write', agent })
  assert.equal(agent.model.current().reasoningEffort, 'off')
  await h.preStep(agent)
  await h.postExecute({ name: 'mcp__mingjian__search_code', agent })
  assert.equal(agent.model.current().reasoningEffort, 'medium')
  assert.equal(h.entries().at(-1).tier, 'defer')
})

test('T5 batch [read, mcp__mingjian__diagnose] → defer (not off)', async () => {
  const h = await setup({ tag: 't5' })
  const agent = h.agent('s-t5', 'medium')
  await h.postExecute({ name: 'read', agent })
  await h.postExecute({ name: 'mcp__mingjian__diagnose', agent })
  assert.equal(h.entries().at(-1).tier, 'defer')
  assert.equal(agent.model.current().reasoningEffort, 'medium')
})

test('T6 target effort unsupported by model → skip, no throw, skipReason effort-unsupported', async () => {
  const h = await setup({ tag: 't6', efforts: ['medium', 'max'] })
  const agent = h.agent('s-t6', 'medium')
  await h.postExecute({ name: 'todo_write', agent })
  assert.equal(agent.selections.length, 0)
  assert.equal(agent.model.current().reasoningEffort, 'medium')
  assert.equal(h.entries().at(-1).skipReason, 'effort-unsupported')
})

test('T7 applied off → turn-stopping → baseline medium', async () => {
  const h = await setup({ tag: 't7' })
  const agent = h.agent('s-t7', 'medium')
  await h.postExecute({ name: 'todo_write', agent })
  assert.equal(agent.model.current().reasoningEffort, 'off')
  await h.turnStopping(agent)
  assert.equal(agent.model.current().reasoningEffort, 'medium')
  assert.equal(h.entries().at(-1).restored, true)
})

test('T8 external model/selection(max) → turn-stopping → max (new baseline)', async () => {
  const h = await setup({ tag: 't8' })
  const agent = h.agent('s-t8', 'medium')
  await h.postExecute({ name: 'todo_write', agent })
  assert.equal(agent.model.current().reasoningEffort, 'off')
  agent.model.select({ provider: 'mock', model: 'mock-model', reasoningEffort: 'max' })
  await h.turnStopping(agent)
  assert.equal(agent.model.current().reasoningEffort, 'max')
})

test('T9 agent/inbox/inserted(user) → baseline', async () => {
  const h = await setup({ tag: 't9' })
  const agent = h.agent('s-t9', 'medium')
  await h.postExecute({ name: 'todo_write', agent })
  assert.equal(agent.model.current().reasoningEffort, 'off')
  await h.inboxInserted(agent, 'user')
  assert.equal(agent.model.current().reasoningEffort, 'medium')
})

test('T10 three same-tier post-executes → only one model/selection', async () => {
  const h = await setup({ tag: 't10' })
  const agent = h.agent('s-t10', 'medium')
  for (let i = 0; i < 3; i++) {
    await h.postExecute({ name: 'todo_write', agent })
    await h.preStep(agent)
  }
  assert.equal(agent.model.current().reasoningEffort, 'off')
  assert.equal(agent.selections.length, 1)
})

test('T11 no agent or nested call → no select and no log', async () => {
  const h = await setup({ tag: 't11' })
  const agent = h.agent('s-t11', 'medium')
  await h.postExecute({ name: 'read', parent: undefined })
  await h.postExecute({ name: 'write', agent, parent: { token: 'ptc-1' } })
  assert.equal(agent.selections.length, 0)
  assert.equal(h.entries().length, 0)
  assert.equal(agent.model.current().reasoningEffort, 'medium')
})

test('T12 same batch [read, glob, mcp__mingjian__debug_logs] → defer, not off', async () => {
  const h = await setup({ tag: 't12' })
  const agent = h.agent('s-t12', 'medium')
  await h.postExecute({ name: 'read', agent })
  await h.postExecute({ name: 'glob', agent })
  await h.postExecute({ name: 'mcp__mingjian__debug_logs', agent })
  assert.equal(h.entries().at(-1).tier, 'defer')
  assert.equal(agent.model.current().reasoningEffort, 'medium')
  assert.notEqual(agent.model.current().reasoningEffort, 'off')
})

test('T13 overlapping parallel batch [todo_write, write] → aggregate tier medium', async () => {
  const h = await setup({ tag: 't13' })
  const agent = h.agent('s-t13', 'medium')
  await Promise.all([
    h.postExecute({ name: 'todo_write', agent }),
    h.postExecute({ name: 'write', agent }),
  ])
  assert.equal(agent.model.current().reasoningEffort, 'medium')
})