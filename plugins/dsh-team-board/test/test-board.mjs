import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

// 用法: node test-board.mjs [被测 index.js 路径]
const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..')
const REPO = join(PLUGIN, '..', '..')
const SRC = process.argv[2] ?? join(PLUGIN, 'lib', 'index.js')
const TMP = join(PLUGIN, 'lib', '_test_index.tmp.mjs')
const HOME = join(tmpdir(), `dsh-team-board-test-${process.pid}`)

// 测试隔离：在 apply 之前把 DSH_HOME 指到沙盒，避免动到真实库。
process.env.DSH_HOME = HOME
rmSync(HOME, { recursive: true, force: true })
mkdirSync(join(HOME, 'storages'), { recursive: true })
writeFileSync(join(HOME, 'storages', 'workspace.json'), JSON.stringify({ tables: { workspaces: {
  'w-main': { path: join(HOME, 'main'), sessionIds: ['main-core-session'] },
} } }))
// 调度岗(main) 身份取自 workspace.json 里 basename == 'main' 的 sessionIds
const MAIN = { agent: { id: 'main-core-session' } }

// 测试分两层，缺一不可（血的教训：只测逻辑层漏掉了 schema 错误，上线后插件静默不激活）：
//   层1 schema 校验：用真实 defineTool 编译，确保参数定义合法（如 required 只能是 true，可选参数必须省略）
//   层2 逻辑校验：mock defineTool 为 identity，专注测状态机 execute
const rawSrc = readFileSync(SRC, 'utf8')

// ── 层1：真实 defineTool schema 校验（在 deepseek-harness 目录下跑，能解析 @deepseek-ai/dsh-tools）──
// 层1 需要已构建的 deepseek-harness 产物（lib/ 被 .gitignore 忽略，新克隆不存在）：
// 构建过就跑真实 defineTool 校验；没构建就跳过并明示，层2 逻辑校验照常跑。
const REAL_TOOLS_FILE = join(REPO, 'deepseek-harness', 'packages', 'core', 'tools', 'lib', 'index.js')
const REAL_TOOLS_URL = pathToFileURL(REAL_TOOLS_FILE).href
const REAL_TMP = join(PLUGIN, 'lib', '_schema_check.tmp.mjs')
const HAS_REAL_TOOLS = existsSync(REAL_TOOLS_FILE)
if (!HAS_REAL_TOOLS) {
  console.log('  SKIP schema 校验：未找到已构建的 deepseek-harness/packages/core/tools/lib/index.js（构建 DSH 后自动启用）')
} else {
  const { defineTool: realDefineTool } = await import(REAL_TOOLS_URL)
  writeFileSync(REAL_TMP, rawSrc.replace(
    "from '@deepseek-ai/dsh-tools'",
    `from '${REAL_TOOLS_URL}'`
  ).replace("import { createUserMessage } from '@deepseek-ai/dsh-llm'", 'const createUserMessage = (x) => x'))
  const schemaMod = await import(pathToFileURL(REAL_TMP).href)
  const schemaTools = []
  const schemaCtx = { tools: { register: (t) => schemaTools.push(t.name) }, on: () => {}, effect: (f) => f() }
  try {
    schemaMod.apply(schemaCtx)
    if (schemaTools.length !== 10) throw new Error(`期望 10 工具，实际 ${schemaTools.length}`)
    console.log('  PASS schema 校验：真实 defineTool 编译通过，10 工具全部注册')
  } catch (e) {
    console.log('  FAIL schema 校验：', e.message)
    schemaMod.closeDb?.()
    process.exit(1)
  }
  schemaMod.closeDb?.()
}

// ── 层2：逻辑校验 ──
let src = rawSrc.replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = (d) => d')
  .replace("import { createUserMessage } from '@deepseek-ai/dsh-llm'", 'const createUserMessage = (x) => x')
writeFileSync(TMP, src)

const { apply, closeDb } = await import(pathToFileURL(TMP).href)

const tools = {}
const ctx = {
  agents: { list: () => [], get: () => undefined },
  tools: { register: (t) => { tools[t.name] = t } },
  on: () => () => {},
}
apply(ctx)

let passed = 0
let failed = 0
const check = (cond, msg) => {
  if (cond) { passed++; console.log('  PASS', msg) }
  else { failed++; console.log('  FAIL', msg) }
}
const expectThrow = (fn, msg) => {
  try { fn(); failed++; console.log('  FAIL', msg, '（未抛错）') }
  catch (e) { passed++; console.log('  PASS', msg, '→', e.message) }
}

const execM = { agent: { id: 'michael-dev-session' } }
const execG = { agent: { id: 'gabriel-qa-session' } }

console.log('== 状态机正常流转（SQLite WAL）==')
let r = tools.add_task.execute({ title: '测试任务A', note: '判据：xxx' }, execM)
const idA = r.task.id
check(r.task.status === 'pending', 'add_task → pending')
check(r.task.note === '判据：xxx', 'note 已记录')

r = tools.claim_task.execute({ taskId: idA }, execM)
check(r.task.status === 'in_progress', 'claim_task → in_progress')
check(r.task.owner === 'michael-dev-session', 'owner = 调用者 sessionId')

r = tools.submit_task.execute({ taskId: idA }, execM)
check(r.task.status === 'in_review', 'submit_task → in_review')

r = tools.review_task.execute({ taskId: idA, verdict: 'reject', reason: '判据没过' }, execG)
check(r.task.status === 'rejected', 'review reject → rejected')
check(r.task.reject_reason === '判据没过', 'reject_reason 已记录')

r = tools.claim_task.execute({ taskId: idA }, execM)
check(r.task.status === 'in_progress', '返工 rejected → claim → in_progress')
check(r.task.reject_reason === null, '返工后 reject_reason 清空')

r = tools.submit_task.execute({ taskId: idA }, execM)
r = tools.review_task.execute({ taskId: idA, verdict: 'approve' }, execG)
check(r.archived === true, 'review approve → 归档')
check(r.task.archived_at !== null, 'archived_at 已打时间戳')
check(r.task.owner === 'michael-dev-session', 'reviewer 修复：approve 后 owner 仍=施工者(米迦勒)，不被覆盖')
check(r.task.reviewer === 'gabriel-qa-session', 'reviewer 修复：验收人写入 reviewer 字段')

const list = tools.list_tasks.execute({})
check(!list.tasks.some(t => t.id === idA), 'list_tasks 不含 completed（有界）')

const got = tools.get_task.execute({ taskId: idA })
check(got.ok === true && got.where === 'archived', 'get_task 从归档查到')

console.log('== 非法迁移 / 健壮性 ==')
expectThrow(() => tools.claim_task.execute({ taskId: idA }, execM), '已完成任务不可认领')
expectThrow(() => tools.review_task.execute({ taskId: idA, verdict: 'approve' }, execG), '非 in_review 不可验收')
expectThrow(() => tools.claim_task.execute({ taskId: 't-nonexist' }, execM), '不存在任务报错')
expectThrow(() => tools.add_task.execute({ title: '   ' }, execM), '空标题报错')
expectThrow(() => tools.review_task.execute({ taskId: 't-x', verdict: 'bad' }, execG), '非法 verdict 报错')

console.log('== list_tasks 状态过滤 ==')
tools.add_task.execute({ title: '任务B' }, execM)
tools.add_task.execute({ title: '任务C' }, execM)
const pend = tools.list_tasks.execute({ status: 'pending' })
check(pend.tasks.length >= 2 && pend.tasks.every(t => t.status === 'pending'), '按 pending 过滤正确')
const all = tools.list_tasks.execute({})
check(all.total === all.tasks.length && all.truncated === false, 'total/truncated 口径正确')

console.log('== 治理②：软冻结 / 撤销 / 追加备注 ==')
const g1 = tools.add_task.execute({ title: '[夹具] 冻结用例', note: '原始 note 逐字节基准' }, execM).task
expectThrow(() => tools.freeze_task.execute({ taskId: g1.id }, execM), '非 main 身份冻结被拒')
expectThrow(() => tools.cancel_task.execute({ taskId: g1.id, reason: 'x' }, execM), '非 main 身份撤销被拒')
const f1 = tools.freeze_task.execute({ taskId: g1.id }, MAIN)
check(f1.ok === true && f1.task.frozen === true && f1.task.status === 'pending', 'freeze_task → frozen（status 不动）')
check(!tools.list_tasks.execute({}).tasks.some(t => t.id === g1.id), '冻结后默认视图不含该单')
check(!tools.list_tasks.execute({ view: 'index' }).tasks.some(t => t.id === g1.id), '冻结后 index 视图也不含该单')
const frozenList = tools.list_tasks.execute({ status: 'frozen' })
check(frozenList.tasks.length === 1 && frozenList.tasks[0].frozen === true, 'status="frozen" 可见且带 frozen: true')
check(tools.list_tasks.execute({ include_frozen: true }).tasks.some(t => t.id === g1.id), 'include_frozen=true 可见')
expectThrow(() => tools.claim_task.execute({ taskId: g1.id }, execM), '冻结单不可认领（防孤岛）')
const u1 = tools.unfreeze_task.execute({ taskId: g1.id }, MAIN)
check(u1.ok === true && u1.task.note === '原始 note 逐字节基准', 'unfreeze → note 逐字节原样')
check(tools.list_tasks.execute({}).tasks.some(t => t.id === g1.id), '解冻后默认视图原样回来')

tools.claim_task.execute({ taskId: g1.id }, execM)
const snapBefore = JSON.stringify(tools.get_task.execute({ taskId: g1.id }).task)
expectThrow(() => tools.freeze_task.execute({ taskId: g1.id }, MAIN), 'in_progress 冻结被拒')
expectThrow(() => tools.cancel_task.execute({ taskId: g1.id, reason: 'y' }, MAIN), 'in_progress 撤销被拒')
check(JSON.stringify(tools.get_task.execute({ taskId: g1.id }).task) === snapBefore, '被拒后该单前后状态零变化')

const g2 = tools.add_task.execute({ title: '[夹具] 撤销用例' }, execM).task
expectThrow(() => tools.cancel_task.execute({ taskId: g2.id }, MAIN), 'cancel 缺 reason 被拒')
const c2 = tools.cancel_task.execute({ taskId: g2.id, reason: '夹具撤销原因' }, MAIN)
check(c2.ok === true && c2.task.cancelled === true && c2.task.status === 'pending', 'cancel_task → cancelled（status 不动）')
check(!tools.list_tasks.execute({}).tasks.some(t => t.id === g2.id), '撤销后默认视图不含该单')
check(!tools.list_tasks.execute({ include_frozen: true }).tasks.some(t => t.id === g2.id), 'include_frozen 也不含已撤销单')
const gc = tools.get_task.execute({ taskId: g2.id })
check(gc.ok === true && gc.task.cancelled === true && gc.task.cancel_reason === '夹具撤销原因', '撤销后 get_task 仍可查（墓碑）')
check(tools.list_tasks.execute({ status: 'cancelled' }).tasks.length === 1, 'status="cancelled" 可列出')
expectThrow(() => tools.cancel_task.execute({ taskId: g2.id, reason: '再撤' }, MAIN), '撤销不可逆（重复撤销被拒）')

const g3 = tools.add_task.execute({ title: '[夹具] 追加备注用例', note: '首段原文' }, execM).task
const beforeNote = tools.get_task.execute({ taskId: g3.id }).task
await new Promise((res) => setTimeout(res, 5)) // 同毫秒内 updated_at 会相等，等 5ms 让断言可失败
const ap = tools.append_note.execute({ taskId: g3.id, text: '追加第二段' }, execM)
const afterNote = tools.get_task.execute({ taskId: g3.id }).task
check(afterNote.note.startsWith('首段原文'), 'append_note 原段逐字节一致')
check(afterNote.note.slice('首段原文'.length).startsWith('\n\n— [michael-dev-session @ ') && afterNote.note.endsWith('追加第二段'), '追加段在尾，审计头由插件生成')
check(afterNote.updated_at !== beforeNote.updated_at, 'append_note 更新 updated_at')
// 07dx：回显已瘦身（不再回 task），改为用 get_task 取回比对 + note_bytes 口径
const dbNote = tools.get_task.execute({ taskId: g3.id }).task.note
check(ap.ok === true && ap.note_bytes === Buffer.byteLength(dbNote, 'utf8') && dbNote === afterNote.note,
  'append_note 回显瘦身：note_bytes = get_task 取回的库内 note 字节数')
expectThrow(() => tools.append_note.execute({ taskId: g3.id, text: '   ' }, execM), '空 text 被拒')
const idxKeys = new Set(tools.list_tasks.execute({ view: 'index' }).tasks.flatMap(t => Object.keys(t)))
check(idxKeys.size === 4, `默认 index 视图恒四键（新列不暴露，实测 ${[...idxKeys].join(',')}）`)

console.log('== 07dx：append_note 回显瘦身 / render 8KB 兜底 / text 6KB 上限 ==')
// ① 回显瘦身：不回 note、不回整条 task；回显 ≤2KB；action_hint 随状态生成
const apBytes = Buffer.byteLength(JSON.stringify(ap), 'utf8')
check(ap.task === undefined && ap.note === undefined && ap.appended === undefined, 'append_note 不回吐 note / 整条 task')
check(ap.status === 'pending' && ap.action_hint === '未认领', `action_hint 随状态生成（实测 ${ap.action_hint}）`)
check(apBytes <= 2048, `append_note 回显 ≤2KB（实测 ${apBytes} B）`)

// ⑤ text 6KB 硬上限：>6KB 拒、≤6KB 过（边界两侧都打，防恒真）
expectThrow(() => tools.append_note.execute({ taskId: g3.id, text: 'y'.repeat(6145) }, execM), 'text 6145B 被拒（>6KB）')
const apBoundary = tools.append_note.execute({ taskId: g3.id, text: 'z'.repeat(6144) }, execM)
check(apBoundary.ok === true && apBoundary.appended_bytes > 6144, `text 6144B 通过（appended_bytes=${apBoundary.appended_bytes}）`)

// ② render 8KB 兜底 + 强制标记；③ get_task 豁免（长度=DB，不截）
const bigTask = tools.add_task.execute({ title: '[夹具] 超长 note 用例', note: 'x'.repeat(9000) }, execM).task
const dbBig = tools.get_task.execute({ taskId: bigTask.id }).task.note
const listRendered = JSON.parse(tools.list_tasks.output.render({}, tools.list_tasks.execute({}))[0].text)
const listBig = listRendered.tasks.find((t) => t.id === bigTask.id)
const listBigNoteBytes = Buffer.byteLength(listBig.note, 'utf8')
check(listBigNoteBytes <= 8192, `list_tasks 每单 note ≤8KB（实测 ${listBigNoteBytes} B）`)
check(listBig._truncated === true && listBig._bytes === Buffer.byteLength(dbBig, 'utf8') && listBig._hint === '用 get_task 取全文',
  `_truncated/_bytes/_hint 标记齐备，_bytes=${listBig._bytes}=原始字节数`)
check(listBig.title === bigTask.title && listBig.status === 'pending', 'title/status 永不截')
const gotBig = JSON.parse(tools.get_task.output.render({}, tools.get_task.execute({ taskId: bigTask.id }))[0].text)
check(Buffer.byteLength(gotBig.task.note, 'utf8') === Buffer.byteLength(dbBig, 'utf8') && gotBig.task._truncated === undefined,
  '反向：get_task 不截（长度=DB，无 _truncated）')

// action_hint：rejected / in_review 两个方向（替代旧回显「顺手」发现状态变化）
const gj = tools.add_task.execute({ title: '[夹具] action_hint 用例' }, execM).task
tools.claim_task.execute({ taskId: gj.id }, execM)
tools.submit_task.execute({ taskId: gj.id }, execM)
tools.review_task.execute({ taskId: gj.id, verdict: 'reject', reason: '判据③未过：get_task 长度与 DB 不符' }, execG)
const apRej = tools.append_note.execute({ taskId: gj.id, text: '返工记录' }, execM)
check(apRej.status === 'rejected' && apRej.action_hint.startsWith('本单已被打回：判据③未过') && apRej.action_hint.endsWith('请 claim 后返工'),
  `rejected → action_hint 带打回原因（实测 ${apRej.action_hint}）`)
tools.claim_task.execute({ taskId: gj.id }, execM)
tools.submit_task.execute({ taskId: gj.id }, execM)
const apRev = tools.append_note.execute({ taskId: gj.id, text: '补交说明' }, execM)
check(apRev.status === 'in_review' && apRev.action_hint === '已提交，等验收', `in_review → action_hint=已提交，等验收（实测 ${apRev.action_hint}）`)

console.log(`\n结果: ${passed} PASS / ${failed} FAIL（另 schema 校验 ${HAS_REAL_TOOLS ? '1 项已通过' : '已跳过：宿主未构建'}）`)
closeDb()
for (const f of [TMP, REAL_TMP]) { try { rmSync(f, { force: true }) } catch {} }
try { rmSync(HOME, { recursive: true, force: true }) } catch {}
process.exit(failed > 0 ? 1 : 0)