#!/usr/bin/env node
/**
 * test-dispatch.mjs — dsh-cluster-dispatch 独立离线测试
 *
 * 在临时 DSH_HOME 里造会话/工作区 fixture，黑盒调用 bin/dispatch.cjs，校验：
 *   - 用法与参数错误码（无参数 64、未知岗位 2、无 ACTIVE 2、taskId 未送达 3）
 *   - ACTIVE 解析：按 mtime 选真实窗口；空壳（尺寸不足 / 可读但零真实轮次）即使 mtime 最新也不被选中
 *   - --issue-ticket：签出的 ticket 能通过 target-guard.verifyTicket 校验且绑定当前 ACTIVE sid
 *   - --task：会话正文含 taskId → 0；不含 → 3
 *   - 解析成功自动解除失败锁定；--unlock 管理员解锁
 *
 * 只碰临时沙盒，不读写真实 DSH_HOME。
 * 用法：node plugins/dsh-cluster-dispatch/test/test-dispatch.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DISPATCH = path.resolve(HERE, '..', 'bin', 'dispatch.cjs')
const require = createRequire(import.meta.url)
const guard = require(path.resolve(HERE, '..', '..', 'dsh-agent-message', 'lib', 'target-guard.cjs'))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dispatch-test-'))
const WS = (role) => `C:\\dshtest\\${role}`
const encodeProj = (p) => '--' + p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1').split('/').join('-') + '--'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    const detail = fn() ?? ''
    pass++
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (e) {
    fail++
    console.log(`  FAIL  ${name} — ${String(e?.message ?? e)}`)
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }

const NOW = Date.now()
/** 写一个真实的、可解压的多帧 zstd 会话文件；turns=0 时只有 header（零真实轮次）。 */
function makeSession(wsPath, sid, { size = 50_000, turns = 20, ageMs = 60_000, extra = '' } = {}) {
  const dir = path.join(TMP, 'sessions', encodeProj(wsPath), sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const chunks = [zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session/header', wsPath }) + '\n'))]
  if (turns > 0) {
    const one = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'user/message', pad: 'x'.repeat(200), extra }) + '\n'))
    for (let i = 0; i < turns; i++) chunks.push(one)
  }
  let buf = Buffer.concat(chunks)
  if (buf.length < size) {
    const padFrame = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'tool/result', pad: 'y'.repeat(512) }) + '\n'))
    const more = [buf]
    while (Buffer.concat(more).length < size) more.push(padFrame)
    buf = Buffer.concat(more)
  }
  fs.writeFileSync(file, buf)
  const t = (NOW - ageMs) / 1000
  fs.utimesSync(file, t, t)
  return file
}

/* ── fixture ── */
const TASK_MARK = 't-test-0001'
fs.mkdirSync(path.join(TMP, 'storages'), { recursive: true })

// main：一个正常窗口
makeSession(WS('main'), 'main-core-session', { ageMs: 120_000 })
// mijiake：正常窗口（较旧）+ 清上下文后的空壳（最新且 size < 4096）
makeSession(WS('mijiake'), 'sess-live-mijiake', { ageMs: 180_000, extra: TASK_MARK })
makeSession(WS('mijiake'), 'mijiake-dev-session', { size: 300, turns: 0, ageMs: 5_000 })
// lafeier：大尺寸但零真实轮次（只有 header）→ 按轮次判据仍是空壳
makeSession(WS('lafeier'), 'sess-shell-turns0', { size: 60_000, turns: 0, ageMs: 3_000 })
// sadan：登记过的 sid 在磁盘上没有文件 → zombie，无 ACTIVE
// 未登记的工作盘：不应出现在 all 输出里
makeSession(WS('stranger'), 'sess-stranger', { ageMs: 1_000 })

fs.writeFileSync(path.join(TMP, 'storages', 'workspace.json'), JSON.stringify({
  tables: {
    workspaces: {
      'w-main': { path: WS('main'), sessionIds: ['main-core-session'] },
      'w-mijiake': { path: WS('mijiake'), sessionIds: ['mijiake-dev-session', 'sess-live-mijiake'] },
      'w-lafeier': { path: WS('lafeier'), sessionIds: ['sess-shell-turns0'] },
      'w-sadan': { path: WS('sadan'), sessionIds: ['sadan-gone'] },
    },
  },
}, null, 2))

const run = (...args) => spawnSync(process.execPath, [DISPATCH, ...args], {
  env: { ...process.env, DSH_HOME: TMP }, encoding: 'utf8', timeout: 20_000,
})
const outOf = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}`
const activeOf = (out) => (out.match(/ACTIVE = (\S+)/) ?? [])[1] ?? ''

/* ── 用例 ── */
check('无参数 → 退出码 64 并打印用法', () => {
  const r = run()
  assert(r.status === 64, `exit=${r.status}`)
  assert(outOf(r).includes('用法'), outOf(r).trim())
})

check('all → 列出已登记岗位，不列未登记工作盘', () => {
  const r = run('all')
  const out = outOf(r)
  assert(r.status === 0, `exit=${r.status} ${out.trim()}`)
  for (const role of ['main', 'mijiake', 'lafeier', 'sadan']) assert(out.includes(`[${role}]`), `缺少 [${role}]: ${out}`)
  assert(!out.includes('[stranger]'), '未登记工作盘不应出现')
})

check('mijiake → ACTIVE 选真实窗口，跳过 mtime 最新的空壳', () => {
  const r = run('mijiake')
  const out = outOf(r)
  assert(r.status === 0, `exit=${r.status} ${out.trim()}`)
  assert(activeOf(out) === 'sess-live-mijiake', `ACTIVE=${activeOf(out)}`)
  assert(out.includes('SHELL(空壳,禁发)') && out.includes('mijiake-dev-session'), '空壳未在输出中标注')
  assert(out.includes("send_to_agent(sessionId='sess-live-mijiake'"), '可发提示里的 sessionId 不对')
})

check('lafeier → 大尺寸但零真实轮次仍判空壳，退出码 2', () => {
  const r = run('lafeier')
  assert(r.status === 2, `exit=${r.status} ${outOf(r).trim()}`)
  assert(outOf(r).includes('空壳'), outOf(r).trim())
})

check('sadan → 登记 sid 无文件（zombie），退出码 2 且无 ACTIVE 行', () => {
  const r = run('sadan')
  assert(r.status === 2, `exit=${r.status} ${outOf(r).trim()}`)
  assert(!/ACTIVE = \S/.test(outOf(r)), outOf(r).trim())
  assert(outOf(r).includes('无可用会话'), outOf(r).trim())
})

check('未知岗位 → 退出码 2', () => {
  const r = run('nosuchrole')
  assert(r.status === 2, `exit=${r.status} ${outOf(r).trim()}`)
  assert(outOf(r).includes('没有匹配到岗位'), outOf(r).trim())
})

check('--issue-ticket → ticket 通过 verifyTicket，绑定当前 ACTIVE sid', () => {
  const r = run('mijiake', '--issue-ticket')
  const out = outOf(r)
  assert(r.status === 0, `exit=${r.status} ${out.trim()}`)
  const ticket = (out.match(/TICKET\(60s\)：(.+)/) ?? [])[1]?.trim() ?? ''
  assert(ticket.length > 0, `未解析到 ticket: ${out.trim()}`)
  const v = guard.verifyTicket(TMP, ticket)
  assert(v.ok === true, JSON.stringify(v))
  assert(v.sid === 'sess-live-mijiake', `sid=${v.sid}`)
  assert(v.role === guard.normalizePath(WS('mijiake')), `role=${v.role}`)
  return ticket.split('|').slice(0, 3).join('|')
})

check('--task 命中：会话正文含 taskId → 退出码 0', () => {
  const r = run('mijiake', '--task', TASK_MARK)
  assert(r.status === 0, `exit=${r.status} ${outOf(r).trim()}`)
  assert(outOf(r).includes('已送达复核'), outOf(r).trim())
})

check('--task 未命中：不含 taskId → 退出码 3', () => {
  const r = run('mijiake', '--task', 't-not-there')
  assert(r.status === 3, `exit=${r.status} ${outOf(r).trim()}`)
  assert(outOf(r).includes('未送达复核'), outOf(r).trim())
})

check('解析成功自动解除失败锁定', () => {
  const key = guard.normalizePath(WS('mijiake'))
  guard.writeLock(TMP, key, 'stale-sid', 'DELIVERY_FAILED', '模拟失败')
  assert(Object.prototype.hasOwnProperty.call(guard.readLocks(TMP), key), '前置：锁定未写入')
  const r = run('mijiake')
  assert(r.status === 0, `exit=${r.status} ${outOf(r).trim()}`)
  assert(outOf(r).includes('已解除该岗位上一次失败锁定'), outOf(r).trim())
  assert(!Object.prototype.hasOwnProperty.call(guard.readLocks(TMP), key), '锁定未被清除')
})

check('--unlock 管理员解锁：有锁清锁，无锁提示没有', () => {
  const key = guard.normalizePath(WS('main'))
  guard.writeLock(TMP, key, 'stale-sid', 'DELIVERY_FAILED', '模拟失败')
  let r = run('main', '--unlock')
  const diag = (x) => `exit=${x.status} signal=${x.signal ?? ''} err=${x.error?.code ?? ''} ${outOf(x).trim()}`
  assert(r.status === 0 && outOf(r).includes('已解除失败锁定'), diag(r))
  assert(!Object.prototype.hasOwnProperty.call(guard.readLocks(TMP), key), '锁定未被清除')
  r = run('main', '--unlock')
  assert(r.status === 0 && outOf(r).includes('当前没有失败锁定'), diag(r))
})

/* ── 清理与汇总 ── */
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }

console.log('')
console.log(`RESULT=${fail === 0 ? 'PASS' : 'FAIL'} pass=${pass} fail=${fail} total=${pass + fail}`)
process.exitCode = fail === 0 ? 0 : 1