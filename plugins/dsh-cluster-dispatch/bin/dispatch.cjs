/**
 * dispatch.cjs — 派单三合一：解析活跃会话 → 给出待发 id → 送达自证
 *
 * 为什么存在：派单若照抄 AGENTS.md 里写死的逻辑名（如 `mijiake-dev-session`），
 * 而面板早已换成新会话 id，老 id 被删成僵尸，`send_to_agent` 仍返回 ok，
 * 消息落进没人看的会话，对方"没收到"。凡"跨岗寻址用 sessionId"的写法都会复发。
 * 本脚本把寻址锚到「工作盘（岗位）」上，id 只在运行时解析。
 *
 * 为什么加空壳过滤：清上下文/重启后 preset 会话会被
 * 落成极小的空壳文件（实测 394–2,639 B；真窗口 112–857 KB），而它的 mtime 最新 ——
 * 纯 mtime 排序会把空壳选成 ACTIVE，投递即拉起新会话，把用户眼前的窗口顶掉
 * （避免替用户拉起新窗口）。故 ACTIVE 只从 size ≥ MIN_SESSION_BYTES 的候选里选；
 * 全被过滤时报「空壳」并以 2 退出，绝不静默返回空 ACTIVE 让调用方去投。
 *
 * 跨岗投递加固（与 dsh-agent-message 共用 lib/target-guard.cjs）：
 *   - ACTIVE 解析、空壳阈值、会话扫描只剩一份口径（本文件不再自带副本）；
 *   - `--issue-ticket`：签一张 HMAC(role|sid|exp60s) 的 ticket，send_to_agent 可凭它投递；
 *   - 解析成功即解除该岗位的失败锁定（send_to_agent 失败后会锁岗位到失败 sid）；
 *   - `--unlock`：管理员手工解锁（不依赖 ACTIVE 是否解析得到）。
 *
 * 用法：
 *   node dispatch.cjs <岗位>                      # 只解析，打印 ACTIVE sessionId
 *   node dispatch.cjs <岗位> --issue-ticket       # 解析 + 签 60s ticket
 *   node dispatch.cjs <岗位> --task t-xxxx        # 解析 + 查该会话里有没有这条 taskId
 *   node dispatch.cjs <岗位> --task t-xxxx --wait 30   # 最多轮询 30s 等它出现
 *   node dispatch.cjs <岗位> --unlock             # 管理员解锁（清掉失败锁定）
 *   node dispatch.cjs all                         # 全岗总览
 *
 * 环境变量：DSH_HOME 指定 DSH home（默认 ~/.dsh）；DSH_CLUSTER_DISPATCH 指定给插件提示用的调用路径。
 *
 * 退出码：0=OK(有 ACTIVE / 已送到)  2=无 ACTIVE(禁发)  3=taskId 未出现在会话里
 */
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const os = require('node:os')

// 退出统一走 quit(code)：抛一个带退出码的哨兵，由下面的 uncaughtException 处理成 process.exitCode，
// 事件循环自然排空后退出。不用 process.exit()：Windows 下 stdout/stderr 走管道时，紧跟在
// console.error 后的 process.exit() 偶发卡住不退（GitHub Actions windows-latest 实测
// 「无可用会话」「没有匹配到岗位」两条报错路径各挂 60s 被父进程超时杀掉）。
const quit = (code) => { const e = new Error('dispatch-exit'); e.dispatchExit = code; throw e }
process.on('uncaughtException', (e) => {
  if (e && typeof e.dispatchExit === 'number') process.exitCode = e.dispatchExit
  else { console.error(e); process.exitCode = 1 }
})

const GUARD_PATH = path.join(__dirname, '..', '..', 'dsh-agent-message', 'lib', 'target-guard.cjs')
let guard
try {
  guard = require(GUARD_PATH)
} catch (error) {
  console.error(`dispatch: 找不到共用判定模块 ${GUARD_PATH}（${String(error && error.message)}）→ 修好再派单`)
  quit(64)
}

const HOME = guard.resolveHome(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'))
const MAGIC = guard.ZSTD_MAGIC

/** zstd 多帧解压（会话文件是一条条独立 frame） */
function readSessionText(file) {
  const buf = fs.readFileSync(file)
  const starts = []
  let i = 0
  while (true) { const k = buf.indexOf(MAGIC, i); if (k < 0) break; starts.push(k); i = k + 1 }
  const out = []
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k], e = k + 1 < starts.length ? starts[k + 1] : buf.length
    try { out.push(zlib.zstdDecompressSync(buf.subarray(s, e))) } catch { /* 跳过坏帧 */ }
  }
  return Buffer.concat(out).toString('utf8')
}

const fmt = t => new Date(t).toLocaleString('zh-CN', { hour12: false })
const fmtShell = s => `${s.sid}(${s.info.size} B, ${fmt(s.info.mtime)}${s.declared ? ', 已登记' : ''})`

function main() {
  const argv = process.argv.slice(2)
  const flags = new Set(argv.filter(a => a.startsWith('--') && a !== '--task' && a !== '--wait'))
  const role = (argv[0] ?? '').toLowerCase()
  const taskIdx = argv.indexOf('--task')
  const taskId = taskIdx >= 0 ? argv[taskIdx + 1] : ''
  const waitIdx = argv.indexOf('--wait')
  const waitSec = waitIdx >= 0 ? Number(argv[waitIdx + 1] ?? 0) : 0
  if (!role) {
    console.error('用法: node dispatch.cjs <岗位|all> [--issue-ticket] [--task t-xxxx] [--wait 秒] [--unlock]')
    quit(64)
  }

  const rows = guard.resolveRoles(HOME)
  if (role === 'all') {
    for (const r of [...rows.values()].sort((a, b) => a.role.localeCompare(b.role))) {
      console.log(`\n[${r.role}]  ${r.path}`)
      if (r.active) console.log(`  ACTIVE = ${r.active.sid}   (mtime ${fmt(r.active.info.mtime)}, ${r.active.info.size} B${r.active.declared ? '' : ', 未登记但存在'})`)
      else console.log('  ACTIVE = <无可用会话 → 该岗没开窗口，禁发>')
      if (r.others.length) console.log('  其他   = ' + r.others.map(o => `${o.sid}(${fmt(o.info.mtime)})`).join(' | '))
      if (r.shells.length) console.log('  SHELL  = ' + r.shells.map(fmtShell).join(' | ') + '  ← 空壳，禁发')
      if (r.zombies.length) console.log('  ZOMBIE = ' + r.zombies.join(', ') + '  ← 已删，禁发')
    }
    quit(0)
  }

  const r = [...rows.values()].find(x => x.role.toLowerCase() === role || x.path.toLowerCase().includes(role))
  if (!r) { console.error(`没有匹配到岗位「${role}」，可用：${[...rows.values()].map(x => x.role).join(', ')}`); quit(2) }

  const roleKey = guard.normalizePath(r.path)

  if (flags.has('--unlock')) {
    const cleared = guard.clearLock(HOME, roleKey)
    console.log(`[${r.role}]  ${cleared ? '已解除失败锁定（管理员解锁）' : '当前没有失败锁定'}`)
    quit(0)
  }

  if (!r.active) {
    if (r.shells.length) {
      console.error(`[${r.role}] 该岗会话均为空壳（size<${guard.MIN_SESSION_BYTES}B，疑清上下文后未开轮）→ 🚫 禁发，等操作员开窗口`)
      for (const s of r.shells) console.error(`        空壳(不投): ${fmtShell(s)}`)
    } else {
      console.error(`[${r.role}] 无可用会话（登记的 id 全部无会话文件）→ 🚫 禁发，报操作员开窗口`)
    }
    quit(2)
  }

  // 解析成功 = 官方口径已刷新：解除 send_to_agent 留下的失败锁定（换 id 的正规通道）。
  const unlocked = guard.clearLock(HOME, roleKey)

  console.log(`[${r.role}]  ACTIVE = ${r.active.sid}`)
  console.log(`        mtime ${fmt(r.active.info.mtime)}  size ${r.active.info.size} B  ${r.active.declared ? '(已登记)' : '(未登记但存在)'}`)
  if (unlocked) console.log('        （已解除该岗位上一次失败锁定）')
  if (r.zombies.length) console.log(`        ZOMBIE(禁发): ${r.zombies.join(', ')}`)
  if (r.shells.length) console.log(`        SHELL(空壳,禁发): ${r.shells.map(fmtShell).join(' | ')}`)
  if (!taskId) {
    console.log(`\n可以发：send_to_agent(sessionId='${r.active.sid}', ...)`)
    if (flags.has('--issue-ticket')) {
      const ticket = guard.issueTicket(HOME, roleKey, r.active.sid, 60_000)
      console.log(`TICKET(60s)：${ticket}`)
      console.log(`也可以发：send_to_agent(ticket='${ticket}', text='...')`)
    }
    quit(0)
  }

  // 送达自证
  const deadline = Date.now() + waitSec * 1000
  for (;;) {
    let text = ''
    try { text = readSessionText(r.active.info.file) } catch (e) { console.error('读会话失败: ' + e.message); quit(3) }
    if (text.includes(taskId)) {
      console.log(`\n✅ 已送达复核：会话内容里存在 ${taskId}`)
      quit(0)
    }
    if (Date.now() >= deadline) {
      console.log(`\n❌ 未送达复核：该会话里找不到 ${taskId}（等 ${waitSec}s）→ 按硬门重解析/重发`)
      quit(3)
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)
  }
}

main()
