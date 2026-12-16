/**
 * test-target-guard.mjs — 跨岗投递加固（2026-11-23）的离线判据测试。
 *
 * 为什么要离线跑：宿主 :3082 正跑着集群，不允许重启，也不允许为了测试在真实
 * sessions/ 里拉起新会话。这里用一份临时 DSH_HOME（sessions/ + workspace.json
 * + state/ 全在 tmp）驱动**真实的 lib/index.js**（apply → tools.send_to_agent.execute），
 * 只把两个宿主包换成本地 stub，因此闸门、锁、ticket 都是生产代码在跑。
 *
 * 用法：
 *   node --import ./test/stub-register.mjs ./test/test-target-guard.mjs
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const guard = require('../lib/target-guard.cjs')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.join(HERE, '..')
const DISPATCH = path.join(PLUGIN, '..', 'dsh-cluster-dispatch', 'bin', 'dispatch.cjs')
const NODE = process.execPath
// 测试用工作盘根（不碰真实目录；路径形态与宿主一致，encodeProj 与 sessions/ 目录命名一致）
const WS = (role) => 'C:\\dshtest\\' + role
const encodeProj = (p) => '--' + p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1').split('/').join('-') + '--'

const TMP = path.join(os.tmpdir(), `dsh-guard-test-${process.pid}`)
const REAL_HOME = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')

fs.rmSync(TMP, { recursive: true, force: true })
for (const d of ['sessions', 'storages', 'state']) fs.mkdirSync(path.join(TMP, d), { recursive: true })
process.env.DSH_HOME = TMP

const NOW = Date.now()
const MIN = guard.MIN_SESSION_BYTES

/* ── 造盘：四个岗位，覆盖 ACTIVE / 老窗口 / 空壳 / 逻辑名活窗口 ── */

function makeSession(role, sid, size, ageMs) {
  const dir = path.join(TMP, 'sessions', encodeProj(WS(role)), sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, Buffer.alloc(size, 0x61))
  const t = (NOW - ageMs) / 1000
  fs.utimesSync(file, t, t)
  return file
}

makeSession('tianshi', 'session-t-active', 50_000, 60_000)
makeSession('tianshi', 'session-t-old', 9_000, 600_000)
makeSession('tianshi', 'tianshi-retrieval-session', 2_000, 5_000) // 空壳，mtime 最新
makeSession('mijiake', 'session-m-active', 40_000, 120_000)
makeSession('main', 'main-core-session', 60_000, 180_000)
makeSession('lafeier', 'session-l-active', 30_000, 90_000)
makeSession('lafeier', 'session-l-old', 7_000, 900_000)
makeSession('emo', 'emo-ops-session', 2_800, 300_000) // 只有空壳

const WORKSPACES = {
  'w-tianshi': { path: WS('tianshi'), sessionIds: ['tianshi-retrieval-session'] },
  'w-mijiake': { path: WS('mijiake'), sessionIds: ['mijiake-dev-session'] },
  'w-main': { path: WS('main'), sessionIds: ['main-core-session'] },
  'w-lafeier': { path: WS('lafeier'), sessionIds: ['lafeier-test-session'] },
  'w-emo': { path: WS('emo'), sessionIds: ['emo-ops-session'] },
}
fs.writeFileSync(
  path.join(TMP, 'storages', 'workspace.json'),
  JSON.stringify({ tables: { workspaces: WORKSPACES } }, null, 2),
)

/* ── 造活的 agent 集合（只有这三个窗口真的开着，session-t-old 不在） ── */

const followups = []
const mkAgent = (id, cwd, status = 'idle') => ({
  id,
  status,
  session: { header: { cwd } },
  followup(message) { followups.push({ to: id, message }) },
})
const agents = new Map([
  ['session-t-active', mkAgent('session-t-active', WS('tianshi'))],
  ['session-m-active', mkAgent('session-m-active', WS('mijiake'))],
  ['main-core-session', mkAgent('main-core-session', WS('main'))],
])

/* ── 真实插件装配 ── */

const tools = {}
const ctx = {
  on() {},
  get() { return undefined },
  effect(fn) {
    try { const d = fn(); return typeof d === 'function' ? d : () => {} } catch { return () => {} }
  },
  logger: { warn() {}, info() {} },
  tools: { register(tool) { tools[tool.name] = tool } },
  webServer: { register() { return () => {} } },
  agents: {
    get: (id) => agents.get(id),
    list: () => [...agents.values()],
    setFactory() {},
  },
}

const indexUrl = pathToFileURL(path.join(PLUGIN, 'lib', 'index.js')).href
const { apply } = await import(indexUrl)
apply(ctx)

const send = (args, sender = 'main-core-session') => tools.send_to_agent.execute(args, { agent: { id: sender } })

/* ── 记录 ── */

const cases = []
async function runCase(id, action, expected, fn, expectedCode = '') {
  let actual = ''
  let code = ''
  let raw = ''
  try {
    const value = await fn()
    actual = '放行'
    raw = JSON.stringify(value)
  } catch (error) {
    actual = '被拒'
    code = error && error.code ? String(error.code) : ''
    raw = `${error && error.name ? `${error.name}: ` : ''}${error && error.message ? error.message : String(error)}`
  }
  const pass = expected === actual && (expectedCode === '' || code === expectedCode)
  cases.push({ id, action, expected, actual, code, pass, raw })
  return { id, actual, code, raw, pass }
}

const dispatch = (args) => {
  try {
    const out = execFileSync(NODE, [DISPATCH, ...args], {
      env: { ...process.env, DSH_HOME: TMP },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { code: 0, out: String(out) }
  } catch (error) {
    return { code: error.status ?? -1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

const locksNow = () => JSON.stringify(guard.readLocks(TMP))
const countSessions = (home) => {
  let n = 0
  const walk = (d) => {
    let entries = []
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isDirectory()) walk(path.join(d, e.name))
      else if (e.name === 'session.v4.jsonl.zstd') n++
    }
  }
  walk(path.join(home, 'sessions'))
  return n
}

const tmpBefore = countSessions(TMP)
const realBefore = countSessions(REAL_HOME)

console.log('=== 环境 ===')
console.log(`DSH_HOME(测试) = ${TMP}`)
console.log(`DSH_HOME(真实) = ${REAL_HOME}`)
console.log(`sessions/ 文件数：测试盘 ${tmpBefore} / 真实盘 ${realBefore}`)
console.log('ACTIVE(TMP) =\n' + dispatch(['all']).out)

/* ── 用例 ── */

await runCase('R1', "send sessionId='mijiake-dev-session'（逻辑名）", '被拒', () =>
  send({ sessionId: 'mijiake-dev-session', text: 'R1 逻辑名投递' }))

await runCase('R2', "send sessionId='emo-ops-session'（首次直接用逻辑名，无失败前置）", '被拒', () =>
  send({ sessionId: 'emo-ops-session', text: 'R2 无前置逻辑名' }))

const r3a = await runCase('R3-1', "send sessionId='session-t-old'（真实但不 live、非 ACTIVE）", '被拒', () =>
  send({ sessionId: 'session-t-old', text: 'R3 第一步：投不 live 的 UUID' }))
const r3aLocks = locksNow()

await runCase('R3-2', "换 id：send sessionId='session-t-active'（该岗 ACTIVE）", '被拒', () =>
  send({ sessionId: 'session-t-active', text: 'R3 第二步：换 id 再投' }))

await runCase('R3b-1', "send sessionId='session-l-active'（盘上 ACTIVE，但内存无活 agent）", '被拒', () =>
  send({ sessionId: 'session-l-active', text: 'R3b 第一步：no live agent' }), 'TARGET_NO_LIVE_AGENT')
const r3bLocks = locksNow()
await runCase('R3b-2', "同一 id 重试：send sessionId='session-l-active'（锁应放行到活体检查）", '被拒', () =>
  send({ sessionId: 'session-l-active', text: 'R3b 第二步：同一 id 重试' }), 'TARGET_NO_LIVE_AGENT')
await runCase('R3b-3', "换 id：send sessionId='session-l-old'（同岗另一个真实窗口）", '被拒', () =>
  send({ sessionId: 'session-l-old', text: 'R3b 第三步：换 id 再投' }), 'TARGET_LOCKED')

await runCase('R4', "role='tianshi' + sessionId='session-m-active'（别岗位真实 UUID）", '被拒', () =>
  send({ role: 'tianshi', sessionId: 'session-m-active', text: 'R4 手填别岗位 UUID' }))

console.log('\n=== dispatch.cjs tianshi（重新解析 → 应解除 R3 锁定）===')
const dispatchT = dispatch(['tianshi'])
console.log(dispatchT.out.trim())
console.log(`locks after dispatch = ${locksNow()}`)

// R7：懒挂载兜底——注册表查不到、但磁盘 ACTIVE 在，resume 挂载成功后应放行。
dispatch(['lafeier']) // 清掉 R3b 留下的岗位锁
let resumeCalled = null
ctx.agents.resume = async (opts) => {
  resumeCalled = opts.resumeSessionId
  agents.set(opts.resumeSessionId, mkAgent(opts.resumeSessionId, WS('lafeier')))
}
await runCase('R7', '盘上 ACTIVE 未 live → 懒 resume 挂载后投递', '放行', () =>
  send({ sessionId: 'session-l-active', text: 'R7 懒挂载兜底' }))
console.log(`R7 resumeCalled=${resumeCalled}`)
ctx.agents.resume = undefined

const r5a = await runCase('R5-1', "send sessionId='session-t-active'（ACTIVE，第 1 次）", '放行', () =>
  send({ sessionId: 'session-t-active', text: 'R5 第一次' }))
const r5b = await runCase('R5-2', "send sessionId='session-t-active'（同一 id 第 2 次）", '放行', () =>
  send({ sessionId: 'session-t-active', text: 'R5 第二次' }))
console.log(`locks after R5 = ${locksNow()}`)

const tianshiTicket = dispatch(['tianshi', '--issue-ticket']).out
const ticketLine = (tianshiTicket.match(/TICKET\(60s\)：(.+)/) ?? [])[1] ?? ''
const forged = ticketLine === '' ? 'x|x|0|x' : `${ticketLine.slice(0, -4)}AAAA`
await runCase('R6-1', '伪造 ticket（尾签名改掉）', '被拒', () =>
  send({ ticket: forged, text: 'R6 伪造 ticket' }))

const expiredTicket = (() => {
  const role = guard.normalizePath(WS('tianshi'))
  const sid = 'session-t-active'
  const exp = Date.now() - 5_000
  const payload = `${role}|${sid}|${exp}`
  const sig = crypto.createHmac('sha256', guard.ticketKey(TMP)).update(payload).digest('base64url')
  return `${payload}|${sig}`
})()
await runCase('R6-2', '过期 ticket（正确签名但 exp 已过）', '被拒', () =>
  send({ ticket: expiredTicket, text: 'R6 过期 ticket' }))

const dispatchM = dispatch(['mijiake'])
console.log('\n=== dispatch.cjs mijiake（P1 前置：重新解析）===')
console.log(dispatchM.out.trim())
const p1 = await runCase('P1', '正常派单：dispatch 解析出的 ACTIVE → 投递', '放行', () =>
  send({ sessionId: 'session-m-active', text: 'P1 正常派单' }))

await runCase('P1-logical', "send sessionId='main-core-session'（逻辑名，但正是 ACTIVE 真窗口）", '放行', () =>
  send({ sessionId: 'main-core-session', text: 'P1 逻辑名 ACTIVE 例外' }))

const ticket2 = dispatch(['tianshi', '--issue-ticket']).out
const ticket2Line = (ticket2.match(/TICKET\(60s\)：(.+)/) ?? [])[1] ?? ''
await runCase('P1-ticket', '凭 dispatch 签发的 ticket 投递（不带 sessionId）', '放行', () =>
  send({ ticket: ticket2Line, text: 'P1 ticket 投递' }))

/* ── 输出 ── */

console.log('\n=== 用例总表 ===')
for (const c of cases) {
  console.log(JSON.stringify({
    case: c.id,
    action: c.action,
    expected: c.expected,
    actual: c.actual,
    code: c.code || null,
    pass: c.pass,
    raw: c.raw,
  }))
}

console.log('\n=== 锁文件原文 ===')
console.log(`R3 后：${r3aLocks}`)
console.log(`R3b 后：${r3bLocks}`)
console.log(`当前：${locksNow()}`)

const tmpAfter = countSessions(TMP)
const realAfter = countSessions(REAL_HOME)
console.log('\n=== sessions/ 文件数 ===')
console.log(`测试盘 前/${tmpBefore} 后/${tmpAfter}  真实盘 前/${realBefore} 后/${realAfter}`)
console.log(`真实盘 sessions/ 未被测试改动：${realBefore === realAfter ? 'YES' : 'NO'}`)
console.log(`测试盘未新增会话文件：${tmpBefore === tmpAfter ? 'YES' : 'NO'}`)

const failed = cases.filter(c => !c.pass)
console.log(`\nRESULT=${failed.length === 0 ? 'PASS' : `FAIL(${failed.map(c => c.id).join(',')})`}  cases=${cases.length}`)
console.log(`deliveries(实际 followup 次数)=${followups.length}`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* 临时盘清理失败不影响判据 */ }
process.exit(failed.length === 0 ? 0 : 1)
