// 先红留痕对照组：未装插件 / enabled:false 时 T1/T2/T3 的过线断言必须为红。
// 用法：node test/red-baseline.mjs
// 输出逐条 FAIL 原始行；若有任何一条意外 PASS，脚本以非 0 退出。
import { createHarness, tempLogPath, PLUGIN_SRC } from './harness.mjs'
import { pathToFileURL } from 'node:url'

const { apply } = await import(pathToFileURL(PLUGIN_SRC).href)

async function run(mode) {
  const results = []
  async function make(tag, initial) {
    const h = createHarness({ logPath: tempLogPath(`red-${mode}-${tag}`) })
    if (mode === 'disabled') await apply(h.ctx, { enabled: false, mode: 'apply', logPath: h.logPath })
    return { h, agent: h.agent(`red-${mode}-${tag}`, initial) }
  }

  // T1: post-execute(todo_write) → off, selections +1 (starting medium)
  {
    const { h, agent } = await make('t1', 'medium')
    await h.postExecute({ name: 'todo_write', agent })
    const pass = agent.model.current().reasoningEffort === 'off' && agent.selections.length === 1
    results.push({ id: 'T1', pass, actual: `${agent.model.current().reasoningEffort}, selections=${agent.selections.length}` })
  }
  // T2: post-execute(write) → medium (starting off)
  {
    const { h, agent } = await make('t2', 'off')
    await h.postExecute({ name: 'write', agent })
    const pass = agent.model.current().reasoningEffort === 'medium'
    results.push({ id: 'T2', pass, actual: `${agent.model.current().reasoningEffort}` })
  }
  // T3: same batch todo_write then write → medium (starting off)
  {
    const { h, agent } = await make('t3', 'off')
    await h.postExecute({ name: 'todo_write', agent })
    await h.postExecute({ name: 'write', agent })
    const pass = agent.model.current().reasoningEffort === 'medium'
    results.push({ id: 'T3', pass, actual: `${agent.model.current().reasoningEffort}` })
  }
  return results
}

let allRed = true
for (const mode of ['absent', 'disabled']) {
  console.log(`== 先红留痕对照组：${mode === 'absent' ? '未装插件（不调 apply）' : 'enabled:false'} ==`)
  const results = await run(mode)
  for (const r of results) {
    if (r.pass) allRed = false
    console.log(`${r.id} ${r.pass ? 'PASS(意外绿)' : 'FAIL(预期红)'} actual=${r.actual}`)
  }
}
console.log(allRed ? 'RED-BASELINE CONFIRMED: T1/T2/T3 在两组均红（6/6 预期失败）' : 'RED-BASELINE VIOLATED: 有断言意外为绿')
if (!allRed) process.exitCode = 1