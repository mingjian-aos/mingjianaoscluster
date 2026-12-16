/**
 * 离线校验：清空上下文三选项闭环（t-mxq0c3h0-eiku）宿主侧逻辑。
 * 做法：把 index.js 当逻辑模块装载（stub defineTool/createUserMessage/installModelSelection），
 * 用假 ctx 注入 agents/sessionController/webServer，直接调用 ops 路由 handler，
 * 用一个模拟 agent 在 followup 时写 HANDOFF.md + dsh-notes.db 并发 turn/end 事件。
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const SRC = fileURLToPath(new URL('../lib/index.js', import.meta.url))
const TMP = fileURLToPath(new URL('../lib/_save_clear_check.tmp.mjs', import.meta.url))
const NOTES_SCHEMA = `
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL,
  note_date TEXT NOT NULL, title TEXT, content TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);`

const src = readFileSync(SRC, 'utf8')
  .replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = (d) => d')
  .replace("import { createUserMessage } from '@deepseek-ai/dsh-llm'", 'const createUserMessage = (x) => x')
  .replace("import { installModelSelection } from '@deepseek-ai/dsh-agent'", 'const installModelSelection = () => {}')
  .replace('const SAVE_TURN_TIMEOUT_MS = 180000', 'const SAVE_TURN_TIMEOUT_MS = 250')
writeFileSync(TMP, src)
const mod = await import(pathToFileURL(TMP).href)

let pass = 0
let fail = 0
const check = (cond, name) => {
  if (cond) { pass += 1; console.log('  PASS', name) } else { fail += 1; console.log('  FAIL', name) }
}

function writeDaily(home, text) {
  const db = new DatabaseSync(join(home, 'dsh-notes.db'))
  const ts = new Date().toISOString()
  db.prepare('INSERT INTO notes (id, agent_id, kind, note_date, title, content, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('n-test-' + Math.random().toString(36).slice(2), 'ws-test', 'daily', '2026-12-16', 't', text, ts, ts)
  db.close()
}

function setup(scenario = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-save-clear-'))
  const ws = join(root, 'ws')
  mkdirSync(ws, { recursive: true })
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  process.env.DSH_HOME = home
  const db0 = new DatabaseSync(join(home, 'dsh-notes.db'))
  db0.exec(NOTES_SCHEMA)
  db0.close()
  writeFileSync(join(ws, 'HANDOFF.md'), '旧交接（初始）')
  const listeners = new Map()
  const state = { resetCalls: 0, cancels: 0, followups: [], route: null }
  const emit = (event) => {
    for (const fn of [...(listeners.get('session/event') ?? [])]) fn(agent.session, event)
  }
  const agent = {
    id: 'session-test-1',
    status: 'idle',
    session: { id: 'session-test-1', header: { cwd: ws } },
    followup(msg) {
      state.followups.push(msg)
      if (state.followups.length === 1) scenario.onSaveTurn?.({ ws, home, emit })
      else scenario.onRestoreTurn?.(msg)
    },
    cancel() { state.cancels += 1 },
  }
  const ctx = {
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, [])
      listeners.get(ev).push(fn)
      return () => { const l = listeners.get(ev); const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1) }
    },
    effect(f) { try { f() } catch { /* stub */ } },
    tools: { register() {} },
    webServer: { register(route) { state.route = route.handler } },
    agents: { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] },
    get: (name) => (name === 'sessionController' ? {
      reset: async () => { state.resetCalls += 1 },
      resolveAgent: async (id) => (id === agent.id ? { agent } : { error: new Error('not found') }),
    } : undefined),
    logger: { warn() {}, info() {} },
  }
  mod.apply(ctx)
  return { root, ws, home, state, agent, emit, cleanup: () => { try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ } } }
}

async function callOps(env, body) {
  const res = {
    statusCode: 0, body: null,
    writeHead(code) { this.statusCode = code },
    end(buf) { this.body = JSON.parse(buf.toString('utf8')) },
  }
  const req = new EventEmitter()
  req.method = 'POST'
  req.headers = { 'x-dsh-ops': '1' }
  req.socket = { remoteAddress: '127.0.0.1' }
  const done = env.state.route(req, res)
  setImmediate(() => {
    req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  })
  await done
  return res
}

const LIGHT_OK = '做了什么：修复单1\n断在哪：无\n下次第一步：开工单2\n别做什么：不动外部服务'

// 1. state 动作：空闲/运行
{
  const env = setup()
  let r = await callOps(env, { action: 'state', sessionId: 'session-test-1' })
  check(r.statusCode === 200 && r.body.ok === true && r.body.running === false, 'state: 空闲会话 → running=false')
  env.agent.status = 'running'
  r = await callOps(env, { action: 'state', sessionId: 'session-test-1' })
  check(r.statusCode === 200 && r.body.running === true, 'state: 运行中会话 → running=true')
  env.cleanup()
}

// 2. 轻量保存成功 → 清空 → 注入恢复提示
{
  const env = setup({
    onSaveTurn: ({ ws, home, emit }) => {
      writeFileSync(join(ws, 'HANDOFF.md'), LIGHT_OK)
      writeDaily(home, '轻量总结')
      setTimeout(() => emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }), 5)
    },
  })
  const r = await callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'light' })
  check(r.statusCode === 200 && r.body.ok === true && r.body.saved === true && r.body.reset === true, '轻量：保存成功 → 清空 ok')
  check(r.body.restoreInjected === true, '轻量：清空后注入恢复提示 restoreInjected=true')
  check(env.state.resetCalls === 1, '轻量：controller.reset 调 1 次')
  check(env.state.followups.length === 2, '轻量：同一 session 2 次 followup（保存回合 + 恢复提示）')
  const p1 = env.state.followups[0]?.content?.[0]?.text ?? ''
  const p2 = env.state.followups[1]?.content?.[0]?.text ?? ''
  check(p1.includes('write_note') && p1.includes('HANDOFF.md') && p1.includes('300'), '轻量：保存提示含 write_note/HANDOFF/300 字')
  check(p1.includes('轻量') && env.state.followups[0]?.source?.kind === 'user', '轻量：保存回合是真 user 消息')
  check(['AGENTS.md', 'SOUL.md', 'HANDOFF.md', 'list_tasks'].every(k => p2.includes(k)), '恢复提示含白名单四件 AGENTS/SOUL/HANDOFF/list_tasks')
  check(readFileSync(join(env.ws, 'HANDOFF.md'), 'utf8') === LIGHT_OK, '轻量：HANDOFF.md 内容已覆盖')
  env.cleanup()
}

// 3. 重点保存成功（六块）
{
  const HEAVY = '【本轮任务项目】t-x 清空三选项\n【进度】已提交待验收\n【任务节点】等验收岗\n【关键决策】宿主侧核验保存\n【用户授权原话】1-2 派单给施工岗\n【别做什么】不重启外部服务'
  const env = setup({
    onSaveTurn: ({ ws, home, emit }) => {
      writeFileSync(join(ws, 'HANDOFF.md'), HEAVY)
      writeDaily(home, '重点总结')
      setTimeout(() => emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }), 5)
    },
  })
  const r = await callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'heavy' })
  check(r.statusCode === 200 && r.body.ok === true && r.body.saved === true && r.body.reset === true, '重点：六块齐全 → 清空 ok')
  check(r.body.restoreInjected === true, '重点：清空后注入恢复提示')
  check(env.state.followups[0]?.content?.[0]?.text?.includes('六块') || env.state.followups[0]?.content?.[0]?.text?.includes('不限字数'), '重点：保存提示不限字数/六块必含')
  env.cleanup()
}

// 4. 重点缺块 → 不清空、报错可重试
{
  const env = setup({
    onSaveTurn: ({ ws, home, emit }) => {
      writeFileSync(join(ws, 'HANDOFF.md'), '【本轮任务项目】x\n【进度】y')
      writeDaily(home, '重点总结')
      setTimeout(() => emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }), 5)
    },
  })
  const r = await callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'heavy' })
  check(r.statusCode === 500 && r.body.ok === false && String(r.body.error).includes('缺块'), '重点缺块 → 失败(缺块)')
  check(env.state.resetCalls === 0 && env.state.followups.length === 1, '重点缺块 → 未清空、未注入恢复提示')
  env.cleanup()
}

// 5. 轻量超 300 字 → 不清空
{
  const env = setup({
    onSaveTurn: ({ ws, home, emit }) => {
      writeFileSync(join(ws, 'HANDOFF.md'), '字'.repeat(301))
      writeDaily(home, '轻量总结')
      setTimeout(() => emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }), 5)
    },
  })
  const r = await callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'light' })
  check(r.statusCode === 500 && r.body.ok === false && String(r.body.error).includes('超字数'), '轻量超 300 字 → 失败(超字数)')
  check(env.state.resetCalls === 0, '轻量超字数 → 未清空')
  env.cleanup()
}

// 6. 保存回合 error → 不清空
{
  const env = setup({
    onSaveTurn: ({ emit }) => {
      setTimeout(() => emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } } }), 5)
    },
  })
  const r = await callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'light' })
  check(r.statusCode === 500 && r.body.ok === false && String(r.body.error).includes('未正常完成'), '保存回合 error → 失败')
  check(env.state.resetCalls === 0, '保存回合 error → 未清空')
  env.cleanup()
}

// 7. 回合 completed 但什么都没写 → 核验失败，不清空
{
  const env = setup({
    onSaveTurn: ({ emit }) => {
      setTimeout(() => emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }), 5)
    },
  })
  const r = await callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'light' })
  check(r.statusCode === 500 && r.body.ok === false
    && String(r.body.error).includes('HANDOFF.md 未被覆盖写')
    && String(r.body.error).includes('write_note'), '回合完成但无产物 → 失败(未覆盖 HANDOFF + write_note 未写入)')
  check(env.state.resetCalls === 0, '无产物 → 未清空')
  env.cleanup()
}

// 8. 超时 → 不清空、cancel 保存回合
{
  const env = setup({ onSaveTurn: () => { /* 永不 emit turn/end */ } })
  const t0 = Date.now()
  const r = await callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'light' })
  const dt = Date.now() - t0
  check(r.statusCode === 504 && r.body.ok === false && String(r.body.error).includes('超时'), '保存超时 → 504 超时')
  check(env.state.cancels === 1, '保存超时 → agent.cancel 调 1 次')
  check(env.state.resetCalls === 0, '保存超时 → 未清空')
  check(dt >= 200 && dt < 2000, `超时判据在 250ms 门限触发（实际 ${dt}ms）`)
  env.cleanup()
}

// 9. 会话运行中 → 拒绝保存清空
{
  const env = setup({ onSaveTurn: () => {} })
  env.agent.status = 'running'
  const r = await callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'light' })
  check(r.statusCode === 409 && r.body.ok === false && String(r.body.error).includes('正在运行'), '运行中会话 → 409 拒绝')
  check(env.state.followups.length === 0 && env.state.resetCalls === 0, '运行中会话 → 未发起保存、未清空')
  env.cleanup()
}

// 10. 无 mode 的旧 clear 路径仍可用（向后兼容）
{
  const env = setup()
  const r = await callOps(env, { action: 'clear', sessionId: 'session-test-1' })
  check(r.statusCode === 200 && r.body.ok === true && r.body.reset === true, '旧 clear（无 mode）→ reset 仍 ok')
  check(env.state.resetCalls === 1, '旧 clear → controller.reset 1 次')
  env.cleanup()
}

// 11. 在途锁：同一会话并发保存/清空 → 第二个 409
{
  const env = setup({ onSaveTurn: () => { /* 挂起，触发超时前仍占用 */ } })
  const p1 = callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'light' })
  await new Promise(r => setTimeout(r, 30))
  const r2 = await callOps(env, { action: 'clear', sessionId: 'session-test-1', mode: 'heavy' })
  check(r2.statusCode === 409 && String(r2.body.error).includes('正在保存'), '在途锁：同会话第二个请求 → 409')
  const r1 = await p1
  check(r1.statusCode === 504, '在途锁：第一个请求按超时收场')
  env.cleanup()
}

try { rmSync(TMP, { force: true }) } catch { /* ignore */ }
console.log(`RESULT=${fail === 0 ? 'PASS' : 'FAIL'} pass=${pass} fail=${fail} total=${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
