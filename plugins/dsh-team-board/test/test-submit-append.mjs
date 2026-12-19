/**
 * submit_task(note=) 追加语义专项验证（R1–R7）。
 *
 * 隔离：DSH_HOME 指向本目录下的临时沙盒，库是 <HOME>/team-board.db，跑完整个删掉。
 * 绝不开生产库（~/.dsh/team-board.db），只碰临时沙盒。
 */
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir, homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..')
const SRC = process.argv[2] ?? join(PLUGIN, 'lib', 'index.js')
const HOME = join(tmpdir(), `dsh-team-board-subappend-${process.pid}`)
const TMP = join(PLUGIN, 'lib', '_test_index_subappend.tmp.mjs')
const PROD = join(homedir(), '.dsh', 'team-board.db')

process.env.DSH_HOME = HOME
rmSync(HOME, { recursive: true, force: true })
mkdirSync(`${HOME}/storages`, { recursive: true })

const html = readFileSync(SRC, 'utf8')
writeFileSync(TMP, html.replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = (d) => d')
  .replace("import { createUserMessage } from '@deepseek-ai/dsh-llm'", 'const createUserMessage = (x) => x'))
const { apply, closeDb } = await import(pathToFileURL(TMP).href)

const tools = {}
apply({ agents: { list: () => [], get: () => undefined }, tools: { register: (t) => { tools[t.name] = t } }, on: () => () => {} })

const A = { agent: { id: 'test-alpha-session' } }
const B = { agent: { id: 'test-beta-session' } }

let passed = 0
const failed = []
const check = (cond, msg) => {
  if (cond) { passed++; console.log('  PASS ' + msg) } else { failed.push(msg); console.log('  FAIL ' + msg) }
}
const raw = (label, value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  console.log(`  [原始] ${label} = ${JSON.stringify(text)}`)
}
const throws = (fn) => {
  try { return { threw: false, value: fn() } } catch (e) { return { threw: true, message: e.message } }
}

const board = () => ({
  add: (title, note) => tools.add_task.execute(note === undefined ? { title } : { title, note }, A).task,
  claim: (id) => tools.claim_task.execute({ taskId: id }, A).task,
  submit: (id, note) => tools.submit_task.execute(note === undefined ? { taskId: id } : { taskId: id, note }, A),
  note: (id) => tools.get_task.execute({ taskId: id }).task.note,
})

const TS = /^— \[test-alpha-session @ \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] —\n/

console.log('== R1 原 note 有内容 → 原前缀逐字节不变 + 尾追审计段 ==')
{
  const prefix = '判据：R1 原始审计链 —— 这一段绝不能被冲掉（含全角标点、emoji 🧱、换行）\n第二行原样保留'
  const task = board().add('[R1] 原 note 有内容', prefix)
  board().claim(task.id)
  const before = Buffer.byteLength(board().note(task.id), 'utf8')
  const out = board().submit(task.id, '交付：产物在 D:\\out\\r1.md')
  const after = board().note(task.id)
  raw('R1 before_bytes', before)
  raw('R1 after_bytes', Buffer.byteLength(after, 'utf8'))
  raw('R1 note', after)
  check(after.startsWith(prefix + '\n\n'), 'R1 原前缀逐字节保留，且以 \\n\\n 分隔')
  check(after.slice(prefix.length + 2).match(TS) !== null, 'R1 尾段带插件生成的审计头')
  check(after.endsWith('交付：产物在 D:\\out\\r1.md'), 'R1 尾段正文明文在末')
  check(out.task.status === 'in_review', 'R1 状态 in_progress → in_review')
  check(board().note(task.id) === after, 'R1 库内 note 与返回一致')
}

console.log('== R2 不传 note → note 逐字节不变 ==')
{
  const prefix = '判据：R2 基线\n— 已有审计段 —\n旧结论 A'
  const task = board().add('[R2] 不传 note', prefix)
  board().claim(task.id)
  board().submit(task.id)
  const after = board().note(task.id)
  raw('R2 note', after)
  raw('R2 bytes', Buffer.byteLength(after, 'utf8'))
  check(after === prefix, 'R2 note 与改前逐字节相同')
  check(Buffer.byteLength(after, 'utf8') === Buffer.byteLength(prefix, 'utf8'), 'R2 字节数不变')
}

console.log('== R3 空串 / 纯空白 → note 逐字节不变 ==')
for (const [label, value] of [['空串', ''], ['空格', '   '], ['换行制表', '\n\t  \n']]) {
  const prefix = `判据：R3 ${label} 基线\n原样保留`
  const task = board().add(`[R3] ${label}`, prefix)
  board().claim(task.id)
  board().submit(task.id, value)
  const after = board().note(task.id)
  raw(`R3 ${label} note`, after)
  check(after === prefix, `R3 ${label}：note 逐字节不变（未被审计头污染）`)
}

console.log('== R4 原 note 为 NULL → 审计头 + 正文，无 "null" 字样 ==')
{
  const task = board().add('[R4] 原 note 为 NULL')
  raw('R4 add 后 note', board().note(task.id))
  check(board().note(task.id) === null, 'R4 前置：原 note 确为 NULL')
  board().claim(task.id)
  board().submit(task.id, '交付：R4 首段')
  const after = board().note(task.id)
  raw('R4 note', after)
  check(TS.test(after), 'R4 以审计头开头')
  check(after.endsWith('交付：R4 首段'), 'R4 正文在末')
  check(!/null/i.test(after), 'R4 结果中不含 "null" 字样')
  check(!after.startsWith('\n'), 'R4 首行不是空行')
}

console.log('== R5 reject → claim → submit 两次，两段都在且顺序正确 ==')
{
  const base = '判据：R5 基线'
  const task = board().add('[R5] 连提两次', base)
  board().claim(task.id)
  board().submit(task.id, '第一次交付：v1')
  tools.review_task.execute({ taskId: task.id, verdict: 'reject', reason: 'R5 判据不足，返工' }, B)
  board().claim(task.id)
  board().submit(task.id, '第二次交付：v2 已补齐')
  const after = board().note(task.id)
  raw('R5 note', after)
  const i1 = after.indexOf('第一次交付：v1')
  const i2 = after.indexOf('第二次交付：v2 已补齐')
  check(i1 > 0 && i2 > i1, 'R5 两段都在，且 v1 在 v2 之前')
  check((after.match(/— \[test-alpha-session @ /g) ?? []).length === 3, 'R5 三个审计头（两次 submit + 一次 claim 打回理由存档）')
  check(after.startsWith(base), 'R5 基线仍逐字节在最前')
  check(after.length > Buffer.byteLength(base, 'utf8'), 'R5 note 是增长的，没有被覆盖')
}

console.log('== R6 note 超 6144 B → 被拒 + 可读错误 ==')
{
  const task = board().add('[R6] 超限')
  board().claim(task.id)
  const over = throws(() => board().submit(task.id, 'x'.repeat(6145)))
  raw('R6 6145B 结果', over.threw ? over.message : '未抛错')
  check(over.threw === true, 'R6 6145 B 被拒')
  check(over.threw && over.message.includes('6145') && over.message.includes('6144'), 'R6 错误里带实测字节与上限')
  check(over.threw && over.message.includes('写文件'), 'R6 错误里给出「写文件」的处置建议')
  check(board().note(task.id) === null, 'R6 被拒后 note 仍是 NULL（没有半截写入）')
  check(tools.get_task.execute({ taskId: task.id }).task.status === 'in_progress', 'R6 被拒后状态仍是 in_progress（未误转 in_review）')
  const boundary = tools.submit_task.execute({ taskId: task.id, note: 'y'.repeat(6144) }, A)
  raw('R6 6144B 边界 status', boundary.task.status)
  check(boundary.task.status === 'in_review', 'R6 6144 B（正好等于上限）放行')
}

console.log('== R7 状态机与并发保护 ==')
{
  const pending = board().add('[R7] pending 不可交付')
  const denied = throws(() => board().submit(pending.id, '不该成功'))
  raw('R7 pending 提交', denied.threw ? denied.message : '未抛错')
  check(denied.threw && denied.message.includes('仅 in_progress'), 'R7 仅 in_progress 可交付（pending 被拒）')

  const done = board().add('[R7] 二次提交')
  board().claim(done.id)
  board().submit(done.id, '第一次')
  const again = throws(() => board().submit(done.id, '第二次'))
  raw('R7 in_review 再提交', again.threw ? again.message : '未抛错')
  check(again.threw && again.message.includes('不可交付'), 'R7 in_review 再提交被拒')
  raw('R7 二次提交后 note', board().note(done.id))
  check(!board().note(done.id).includes('第二次'), 'R7 被拒的那次没有写进 note（没有脏写）')

  // 并发保护：两条 UPDATE 都带 AND status = ?，changes === 0 必报并发错误
  const sqlGuards = [...html.matchAll(/UPDATE tasks SET status = \?,? ?(?:note = COALESCE\(note, ''\) \|\| \?, )?updated_at = \? WHERE id = \? AND status = \?/g)].length
  raw('R7 源码内 submit 的带状态守卫 UPDATE 条数', sqlGuards)
  check(sqlGuards >= 2, 'R7 两条分支都带 WHERE id = ? AND status = ?（并发冲突 changes=0 才会报错）')
  check(/submit_task: 并发冲突/.test(html), 'R7 并发冲突有可读报错')
  check(/LEGAL\.submit\.includes\(task\.status\)/.test(html), 'R7 状态机先过 LEGAL.submit 再写库')
}

closeDb()
for (const file of [TMP]) { try { rmSync(file, { force: true }) } catch {} }
try { rmSync(HOME, { recursive: true, force: true }) } catch {}
try {
  const stat = statSync(PROD)
  console.log(`  [红线] 生产库仅做 stat 探活：${stat.size} B / mtime ${stat.mtime.toISOString()}（未打开、未读写）`)
} catch {
  console.log('  [红线] 生产库未探到（不影响本测试：本测试只碰临时沙盒）')
}
console.log(`RESULT=${failed.length === 0 ? 'PASS' : 'FAIL'} cases=${passed + failed.length} pass=${passed} fail=${failed.length}`)
process.exit(failed.length === 0 ? 0 : 1)
