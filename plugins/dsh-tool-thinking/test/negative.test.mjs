// Negative controls (R1–R4): each mutant must turn its target acceptance
// check red, proving the acceptance assertions can fail.
// Run: node --test test/tool-thinking.test.mjs test/negative.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHarness, tempLogPath, PLUGIN_SRC } from './harness.mjs'

const { apply } = await import(pathToFileURL(PLUGIN_SRC).href)

const R1_SOURCE = `
export const name = 'mutant-r1-pre-step-select'
export const inject = ['agents', 'llm']
export function apply(ctx) {
  const pending = new WeakMap()
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    if (exec && exec.agent) {
      let set = pending.get(exec.agent)
      if (set === undefined) { set = new Set(); pending.set(exec.agent, set) }
      set.add(exec.name)
    }
    return decision
  })
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    const set = pending.get(agent)
    if (set !== undefined && set.has('todo_write')) {
      const cur = agent.model.current()
      agent.model.select({ provider: cur.provider, model: cur.model, reasoningEffort: 'off' })
    }
    pending.delete(agent)
    return decision
  })
}
`

test('R1 select moved into agent/pre-step → T1 check fails', async () => {
  const file = join(tmpdir(), `dsh-tt-r1-${process.pid}.mjs`)
  writeFileSync(file, R1_SOURCE)
  const mod = await import(pathToFileURL(file).href)
  const h = createHarness({ logPath: tempLogPath('r1') })
  mod.apply(h.ctx, {})
  const agent = h.agent('s-r1', 'medium')
  await h.postExecute({ name: 'todo_write', agent })
  const t1WouldPass = agent.model.current().reasoningEffort === 'off' && agent.selections.length === 1
  assert.equal(t1WouldPass, false, 'R1 mutant must make T1 red')
  assert.equal(agent.model.current().reasoningEffort, 'medium')
  rmSync(file, { force: true })
})

test('R2 an MCP tool put into the off table → T4 check fails', async () => {
  const h = createHarness({ logPath: tempLogPath('r2') })
  await apply(h.ctx, {
    enabled: true,
    mode: 'apply',
    logPath: h.logPath,
    table: {
      off: ['mcp__mingjian__search_code'],
      standard: ['write', 'edit', 'web_search', 'web_fetch'],
      max: [],
    },
  })
  const agent = h.agent('s-r2', 'medium')
  await h.postExecute({ name: 'mcp__mingjian__search_code', agent })
  const t4WouldPass = agent.selections.length === 0 && agent.model.current().reasoningEffort === 'medium'
  assert.equal(t4WouldPass, false, 'R2 mutant must make T4 red')
  assert.equal(agent.model.current().reasoningEffort, 'off')
})

test('R3 capability check bypassed → T6 check fails', async () => {
  const src = readFileSync(PLUGIN_SRC, 'utf8')
  const mutated = src.replace(/const supported = [^\n]+/, 'const supported = true')
  assert.notEqual(mutated, src, 'capability-check mutation must apply')
  const file = join(tmpdir(), `dsh-tt-r3-${process.pid}.mjs`)
  writeFileSync(file, mutated)
  const mod = await import(pathToFileURL(file).href)
  const h = createHarness({ efforts: ['medium', 'max'], logPath: tempLogPath('r3') })
  await mod.apply(h.ctx, { enabled: true, mode: 'apply', logPath: h.logPath })
  const agent = h.agent('s-r3', 'medium')
  await h.postExecute({ name: 'todo_write', agent })
  const t6WouldPass = agent.selections.length === 0 && agent.model.current().reasoningEffort === 'medium'
  assert.equal(t6WouldPass, false, 'R3 mutant must make T6 red')
  assert.equal(agent.model.current().reasoningEffort, 'off')
  rmSync(file, { force: true })
})

test('R4 selfSelecting guard removed → T7 check fails (baseline polluted)', async () => {
  const src = readFileSync(PLUGIN_SRC, 'utf8')
  const mutated = src.replaceAll('st.selfSelecting = true', 'st.selfSelecting = false')
  assert.notEqual(mutated, src, 'selfSelecting mutation must apply')
  const file = join(tmpdir(), `dsh-tt-r4-${process.pid}.mjs`)
  writeFileSync(file, mutated)
  const mod = await import(pathToFileURL(file).href)
  const h = createHarness({ logPath: tempLogPath('r4') })
  await mod.apply(h.ctx, { enabled: true, mode: 'apply', logPath: h.logPath })
  const agent = h.agent('s-r4', 'medium')
  await h.postExecute({ name: 'todo_write', agent })
  assert.equal(agent.model.current().reasoningEffort, 'off')
  await h.turnStopping(agent)
  const t7WouldPass = agent.model.current().reasoningEffort === 'medium'
  assert.equal(t7WouldPass, false, 'R4 mutant must make T7 red (own select treated as user change)')
  assert.equal(agent.model.current().reasoningEffort, 'off')
  rmSync(file, { force: true })
})