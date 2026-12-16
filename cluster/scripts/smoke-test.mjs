#!/usr/bin/env node
/**
 * smoke-test.mjs — 离线端到端链路冒烟（不需要模型、Key、网络）
 *
 * 在临时 DSH_HOME 里装配**真实插件代码**（team-board / notes / agent-message）
 * 和真实的 dispatch.cjs，走一遍最小集群链路：
 *
 *   main 建单 → dispatch 解析执行岗 ACTIVE 并签票 → send_to_agent 派单送达
 *   → 执行岗 claim → write_note → submit → 主岗 reject → 返工 claim/submit
 *   → 主岗 approve 归档 → 校验归档、验收人、笔记
 *
 * 用法：node cluster/scripts/smoke-test.mjs [--json]
 * 退出码：0=全部通过；1=有失败
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { register } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const PLUGINS = path.join(REPO, 'plugins')
const DISPATCH = path.join(PLUGINS, 'dsh-cluster-dispatch', 'bin', 'dispatch.cjs')
const jsonMode = process.argv.includes('--json')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mingjianaos-smoke-'))
process.env.DSH_HOME = TMP

const results = []
async function check(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true, detail: detail ?? '' })
    if (!jsonMode) console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (e) {
    const msg = String(e?.message ?? e)
    results.push({ name, pass: false, detail: msg })
    if (!jsonMode) console.log(`  FAIL  ${name} — ${msg}`)
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }

/* ── 1. 桩模块（只为脱离宿主依赖，插件逻辑本身都是真的） ── */
const stubTools = path.join(TMP, '_stub-tools.mjs')
const stubLlm = path.join(TMP, '_stub-llm.mjs')
const stubAgent = path.join(TMP, '_stub-agent.mjs')
const loaderPath = path.join(TMP, '_loader.mjs')
fs.writeFileSync(stubTools, 'export function defineTool(tool) { return tool }\n')
fs.writeFileSync(stubLlm, 'export function createUserMessage(message) { return { ...message, stub: true } }\n')
fs.writeFileSync(stubAgent, 'export function installModelSelection() { return () => {} }\n')
fs.writeFileSync(loaderPath, `
const map = {
  '@deepseek-ai/dsh-tools': ${JSON.stringify(pathToFileURL(stubTools).href)},
  '@deepseek-ai/dsh-llm': ${JSON.stringify(pathToFileURL(stubLlm).href)},
  '@deepseek-ai/dsh-agent': ${JSON.stringify(pathToFileURL(stubAgent).href)},
}
export async function resolve(spec, ctx, next) {
  if (Object.hasOwn(map, spec)) return { url: map[spec], shortCircuit: true }
  return next(spec, ctx)
}
`)
register(pathToFileURL(loaderPath).href)

/* ── 2. 造临时 DSH_HOME：main + mijiake 两个 ACTIVE 窗口 ── */
const WS = (role) => `C:\\dshtest\\${role}`
const encodeProj = (p) => '--' + p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1').split('/').join('-') + '--'
const MAIN_SID = 'main-core-session'
const EXEC_SID = 'mijiake-smoke-session'
const NOW = Date.now()

for (const d of ['sessions', 'storages', 'state']) fs.mkdirSync(path.join(TMP, d), { recursive: true })

function makeSession(role, sid, size = 50_000) {
  const dir = path.join(TMP, 'sessions', encodeProj(WS(role)), sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  // 写一条真实可解压的 zstd 帧，避免依赖“任意字节即可读”的宽松判定
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session/header', role }) + '\n')))
  // 补足体积到阈值以上（多帧重复）
  const frame = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'user/message', role, pad: 'x'.repeat(512) }) + '\n'))
  let total = fs.statSync(file).size
  const fd = fs.openSync(file, 'a')
  while (total < size) { fs.writeSync(fd, frame); total += frame.length }
  fs.closeSync(fd)
  const t = (NOW - 60_000) / 1000
  fs.utimesSync(file, t, t)
}
makeSession('main', MAIN_SID)
makeSession('mijiake', EXEC_SID)

fs.writeFileSync(path.join(TMP, 'storages', 'workspace.json'), JSON.stringify({
  tables: {
    workspaces: {
      'w-main': { path: WS('main'), sessionIds: [MAIN_SID] },
      'w-mijiake': { path: WS('mijiake'), sessionIds: [EXEC_SID] },
    },
  },
}, null, 2))

/* ── 3. 装配真实插件 ── */
const deliveries = []
const mkAgent = (id, cwd) => ({
  id, status: 'idle', session: { header: { cwd } },
  followup(message) { deliveries.push({ to: id, message }) },
})
const agents = new Map([
  [MAIN_SID, mkAgent(MAIN_SID, WS('main'))],
  [EXEC_SID, mkAgent(EXEC_SID, WS('mijiake'))],
])

const tools = {}
const ctx = {
  on() {},
  get() { return undefined },
  effect(fn) {
    try { const d = fn(); return typeof d === 'function' ? d : () => {} } catch { return () => {} }
  },
  logger: { warn() {}, info() {} },
  tools: { register(t) { tools[t.name] = t } },
  webServer: { register() { return () => {} } },
  agents: {
    get: (id) => agents.get(id),
    list: () => [...agents.values()],
    setFactory() {},
    resume: async () => {},
  },
}

const board = await import(pathToFileURL(path.join(PLUGINS, 'dsh-team-board', 'lib', 'index.js')).href)
const notes = await import(pathToFileURL(path.join(PLUGINS, 'dsh-notes', 'lib', 'index.js')).href)
const msg = await import(pathToFileURL(path.join(PLUGINS, 'dsh-agent-message', 'lib', 'index.js')).href)
board.apply(ctx)
notes.apply(ctx)
msg.apply(ctx)

const execMain = { agent: { id: MAIN_SID, cwd: WS('main') } }
const execExec = { agent: { id: EXEC_SID, cwd: WS('mijiake') } }
const runDispatch = (args) => spawnSync(process.execPath, [DISPATCH, ...args], {
  env: { ...process.env, DSH_HOME: TMP }, encoding: 'utf8',
})

const MARK = `SMOKE-${Date.now().toString(36)}`
let taskId = ''

/* ── 4. 链路 ── */
await check('dispatch.cjs all 能解析出 main / mijiake 两个 ACTIVE', () => {
  const r = runDispatch(['all'])
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  assert(r.status === 0, `exit=${r.status} ${out.trim()}`)
  assert(out.includes('main') && out.includes('mijiake'), `输出缺少岗位: ${out.trim()}`)
  return `${MAIN_SID}, ${EXEC_SID}`
})

await check('主岗 add_task 建单（pending）', () => {
  const r = tools.add_task.execute({ title: `冒烟任务 ${MARK}`, note: `验收判据：执行岗交付标记 ${MARK}`, assignee: 'mijiake' }, execMain)
  assert(r.ok && r.task?.status === 'pending', `返回异常: ${JSON.stringify(r)}`)
  taskId = r.task.id
  return taskId
})

let ticket = ''
await check('dispatch.cjs 签发 mijiake 派单 ticket', () => {
  const r = runDispatch(['mijiake', '--issue-ticket'])
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  assert(r.status === 0, `exit=${r.status} ${out.trim()}`)
  ticket = (out.match(/TICKET\(60s\)：(.+)/) ?? [])[1]?.trim() ?? ''
  assert(ticket.length > 0, `未解析到 ticket: ${out.trim()}`)
  return ticket.slice(0, 16) + '…'
})

await check('主岗 send_to_agent 凭 ticket 派单 → 消息送达执行岗窗口', async () => {
  const r = await tools.send_to_agent.execute({ ticket, text: `[派单] ${taskId}：请认领并交付（标记 ${MARK}）` }, execMain)
  assert(r && (r.ok === true || r.delivered === true), `send 返回: ${JSON.stringify(r)}`)
  assert(deliveries.length === 1, `预期送达 1 条，实际 ${deliveries.length}`)
  assert(deliveries[0].to === EXEC_SID, `送达目标不对: ${deliveries[0].to}`)
  return `→ ${deliveries[0].to}`
})

await check('执行岗 claim_task 认领（in_progress）', () => {
  const r = tools.claim_task.execute({ taskId }, execExec)
  assert(r.ok && r.task.status === 'in_progress', JSON.stringify(r))
  assert(r.task.owner === EXEC_SID, `owner=${r.task.owner}`)
  return r.task.owner
})

await check('执行岗 write_note 写岗位笔记', () => {
  const r = tools.write_note.execute({ kind: 'daily', content: `冒烟 ${MARK}：执行岗完成交付。` }, execExec)
  assert(r.ok === true, JSON.stringify(r))
  return r.mode
})

await check('执行岗 submit_task → 待验收（note 追加审计头）', () => {
  const r = tools.submit_task.execute({ taskId, note: `已交付，标记 ${MARK}` }, execExec)
  assert(r.ok && r.task.status === 'in_review', JSON.stringify(r))
  assert(String(r.task.note).includes(`[${EXEC_SID} @`) && String(r.task.note).includes(MARK), `note=${r.task.note}`)
  return `note ${String(r.task.note).length}B`
})

await check('主岗 review_task reject 打回 → 执行岗返工重交', () => {
  let r = tools.review_task.execute({ taskId, verdict: 'reject', reason: '模拟打回：请补充交付说明' }, execMain)
  assert(r.ok && r.task.status === 'rejected' && r.task.reject_reason, JSON.stringify(r))
  r = tools.claim_task.execute({ taskId }, execExec)
  assert(r.ok && r.task.status === 'in_progress', JSON.stringify(r))
  assert(String(r.task.note).includes('上轮打回理由（claim 前存档）'), '打回理由未存档进 note')
  r = tools.submit_task.execute({ taskId, note: `返工后重新交付 ${MARK}` }, execExec)
  assert(r.ok && r.task.status === 'in_review', JSON.stringify(r))
  return 'rejected → in_progress → in_review'
})

await check('主岗 review_task approve 验收 → 归档 completed（owner/reviewer 正确）', () => {
  const r = tools.review_task.execute({ taskId, verdict: 'approve' }, execMain)
  assert(r.ok && r.archived === true && r.task.status === 'completed', JSON.stringify(r))
  assert(r.task.owner === EXEC_SID, `owner=${r.task.owner}`)
  assert(r.task.reviewer === MAIN_SID, `reviewer=${r.task.reviewer}`)
  assert(r.task.archived_at !== null, 'archived_at 为空')
  const got = tools.get_task.execute({ taskId })
  assert(got.ok && got.where === 'archived' && got.task.status === 'completed', JSON.stringify(got))
  const list = tools.list_tasks.execute({})
  assert(!list.tasks.some((t) => t.id === taskId), '完成单仍出现在默认活跃列表')
  return `${r.task.owner} 交付 / ${r.task.reviewer} 验收`
})

await check('执行岗 get_latest 读回刚写的笔记', () => {
  const r = tools.get_latest.execute({ kind: 'daily' }, execExec)
  assert(r.ok === true && String(r.note?.content ?? '').includes(MARK), JSON.stringify(r))
  return r.note.id
})

/* ── 清理 ── */
try { board.closeDb?.() } catch { /* ignore */ }
try { notes.closeDb?.() } catch { /* ignore */ }
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }

const failed = results.filter((r) => !r.pass)
if (jsonMode) {
  console.log(JSON.stringify({ ok: failed.length === 0, total: results.length, failed: failed.length, results }, null, 2))
} else {
  console.log('')
  console.log(failed.length === 0 ? `冒烟通过：${results.length}/${results.length}` : `冒烟失败：${failed.length} 项失败（共 ${results.length}）`)
}
process.exitCode = failed.length === 0 ? 0 : 1