/**
 * claim_task 打回理由存档专项验证（R1–R4）。
 *
 * 隔离：DSH_HOME 指向本目录下的临时沙盒，库是 <HOME>/team-board.db，跑完整个删掉。
 * 生产库（~/.dsh/team-board.db）只做 stat 探活，不打开。
 */
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir, homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..')
const SRC = process.argv[2] ?? join(PLUGIN, 'lib', 'index.js')
const HOME = join(tmpdir(), `dsh-team-board-claimarchive-${process.pid}`)
const TMP = join(PLUGIN, 'lib', '_test_index_claimarchive.tmp.mjs')
const PROD = join(homedir(), '.dsh', 'team-board.db')

process.env.DSH_HOME = HOME
rmSync(HOME, { recursive: true, force: true })
mkdirSync(`${HOME}/storages`, { recursive: true })

const src = readFileSync(SRC, 'utf8')
writeFileSync(TMP, src.replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = (d) => d')
  .replace("import { createUserMessage } from '@deepseek-ai/dsh-llm'", 'const createUserMessage = (x) => x'))
const { apply, closeDb } = await import(pathToFileURL(TMP).href)

const tools = {}
apply({ agents: { list: () => [], get: () => undefined }, tools: { register: (t) => { tools[t.name] = t } }, on: () => () => {} })

const A = { agent: { id: 'test-alpha-session' } }
const B = { agent: { id: 'test-gabriel-session' } }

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

const board = {
  add: (title, note) => tools.add_task.execute(note === undefined ? { title } : { title, note }, A).task,
  claim: (id) => tools.claim_task.execute({ taskId: id }, A),
  submit: (id, note) => tools.submit_task.execute(note === undefined ? { taskId: id } : { taskId: id, note }, A),
  reject: (id, reason) => tools.review_task.execute({ taskId: id, verdict: 'reject', reason }, B),
  get: (id) => tools.get_task.execute({ taskId: id }).task,
}

const HEADER = (agent) => new RegExp(`— \\[${agent} @ \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z\\] —\\n上轮打回理由（claim 前存档）：\\n`)

console.log('== R1 打回 → claim：note 尾部出现「上轮打回理由」段，原文逐字节保留，reject_reason 为 NULL ==')
{
  const notePrefix = '判据：R1 原始基线\n第二行原样保留 🧱'
  const reason = 'R1 打回：判据③未过（get_task 长度与 DB 不符）\n请补：42 行原始输出 + 逐条截图\n' + 'x'.repeat(5000)
  const task = board.add('[R1] 打回后认领', notePrefix)
  board.claim(task.id)
  board.submit(task.id, '第一次交付')
  const rejected = board.reject(task.id, reason)
  raw('R1 reject 后 status/reject_reason_bytes', [rejected.task.status, Buffer.byteLength(rejected.task.reject_reason ?? '', 'utf8')])
  check(rejected.task.status === 'rejected', 'R1 前置：review reject → rejected')
  const claimed = board.claim(task.id)
  const after = board.get(task.id)
  raw('R1 claim 后 reject_reason', after.reject_reason)
  raw('R1 claim 后 note_bytes（打回前 ' + Buffer.byteLength(notePrefix, 'utf8') + '）', Buffer.byteLength(after.note, 'utf8'))
  raw('R1 note 尾部 300 字', after.note.slice(-300))
  check(after.status === 'in_progress', 'R1 claim → in_progress')
  check(after.reject_reason === null, 'R1 reject_reason 已置 NULL（字段语义不变）')
  check(after.note.startsWith(notePrefix + '\n\n'), 'R1 原 note 前缀逐字节保留')
  check(HEADER('test-alpha-session').test(after.note), 'R1 存档段带审计头 + 段名（claim 人是谁、什么时候存的都在）')
  check(after.note.includes(reason), 'R1 打回理由原文逐字节进了 note（含换行与 5000 字正文）')
  check(claimed.task.note === after.note, 'R1 claim 返回的 note 与库内一致')
  check(after.note.endsWith(reason), 'R1 存档段在尾部、原文结尾未被截断')
}

console.log('== R2 未打回的单 claim：note 逐字节不变（不许写空段）==')
{
  const notePrefix = '判据：R2 基线\n— 已有段落 —\n结论 A'
  const task = board.add('[R2] 未打回有 note', notePrefix)
  board.claim(task.id)
  const after = board.get(task.id)
  raw('R2 有 note：claim 后 note', after.note)
  check(after.note === notePrefix, 'R2 有 note：逐字节不变，没有多余空段')
  check(!after.note.includes('上轮打回理由'), 'R2 有 note：没有出现存档段')

  const bare = board.add('[R2] 未打回无 note')
  board.claim(bare.id)
  const afterBare = board.get(bare.id)
  raw('R2 无 note：claim 后 note', afterBare.note)
  check(afterBare.note === null, 'R2 无 note：原来是 NULL，认领后仍是 NULL（不写空段）')
}

console.log('== R3 连续两轮打回 → 两轮理由都在 note，顺序正确 ==')
{
  const base = '判据：R3 基线'
  const reason1 = 'R3 第一轮打回：判据②未过（缺 diff）'
  const reason2 = 'R3 第二轮打回：判据④未过（丢了原始输出）'
  const task = board.add('[R3] 两轮打回', base)
  board.claim(task.id)
  board.submit(task.id, 'v1')
  board.reject(task.id, reason1)
  board.claim(task.id)
  board.submit(task.id, 'v2')
  board.reject(task.id, reason2)
  const beforeFinal = board.get(task.id)
  raw('R3 第二次打回后 reject_reason', beforeFinal.reject_reason)
  board.claim(task.id)
  const after = board.get(task.id)
  raw('R3 最终 note', after.note)
  const i1 = after.note.indexOf(reason1)
  const i2 = after.note.indexOf(reason2)
  check(i1 > 0 && i2 > i1, 'R3 两轮理由都在，且第一轮在第二轮之前')
  check((after.note.match(/上轮打回理由（claim 前存档）：/g) ?? []).length === 2, 'R3 两段存档（每轮一个审计头）')
  check(after.note.startsWith(base), 'R3 基线仍逐字节在最前')
  check(after.reject_reason === null, 'R3 最终 reject_reason 为 NULL')
}

console.log('== R4 状态机与并发守卫 ==')
{
  const inProgress = board.add('[R4] in_progress')
  board.claim(inProgress.id)
  const c1 = throws(() => board.claim(inProgress.id))
  raw('R4 in_progress claim', c1.threw ? c1.message : '未抛错')
  check(c1.threw && c1.message.includes('仅 pending/rejected'), 'R4 in_progress 再 claim 被拒')

  const inReview = board.add('[R4] in_review')
  board.claim(inReview.id)
  board.submit(inReview.id, '待验收')
  const c2 = throws(() => board.claim(inReview.id))
  raw('R4 in_review claim', c2.threw ? c2.message : '未抛错')
  check(c2.threw && c2.message.includes('仅 pending/rejected'), 'R4 in_review claim 被拒')

  const completed = board.add('[R4] completed')
  board.claim(completed.id)
  board.submit(completed.id, '通过')
  tools.review_task.execute({ taskId: completed.id, verdict: 'approve', reason: 'ok' }, B)
  const c3 = throws(() => board.claim(completed.id))
  raw('R4 completed claim', c3.threw ? c3.message : '未抛错')
  check(c3.threw, 'R4 completed claim 被拒')

  const pending = board.add('[R4] pending')
  const pendingClaim = throws(() => board.claim(pending.id))
  raw('R4 pending claim（设计上允许：LEGAL.claim = [pending, rejected]）', pendingClaim.threw ? pendingClaim.message : '放行 → in_progress')
  check(pendingClaim.threw === false && pendingClaim.value.task.status === 'in_progress', 'R4 pending 认领按现有设计放行（未改语义）')

  const claimUpdates = [...src.matchAll(/UPDATE tasks SET status = \?, owner = \?/g)].length
  const guarded = [...src.matchAll(/WHERE id = \? AND status = \?/g)].length
  raw('R4 源码内 claim 的 UPDATE 条数 / 全文件状态守卫条数', [claimUpdates, guarded])
  check(claimUpdates === 2 && guarded >= 2, 'R4 claim 两条分支都带 WHERE id = ? AND status = ?（并发守卫未弱化）')
  check(/claim_task: 并发冲突/.test(src), 'R4 并发冲突仍有可读报错')
}

closeDb()
try { rmSync(TMP, { force: true }) } catch {}
try { rmSync(HOME, { recursive: true, force: true }) } catch {}
try {
  const stat = statSync(PROD)
  console.log(`  [红线] 生产库仅 stat 探活：${stat.size} B / mtime ${stat.mtime.toISOString()}（未打开、未读写）`)
} catch {
  console.log('  [红线] 生产库未探到（本测试只碰临时沙盒）')
}
console.log(`RESULT=${failed.length === 0 ? 'PASS' : 'FAIL'} cases=${passed + failed.length} pass=${passed} fail=${failed.length}`)
process.exit(failed.length === 0 ? 0 : 1)
