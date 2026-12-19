import { writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..')
const REPO = join(PLUGIN, '..', '..')
const SRC = join(PLUGIN, 'lib', 'index.js')
const SCHEMA_TMP = join(PLUGIN, 'lib', '_schema_check.tmp.mjs')
const LOGIC_TMP = join(PLUGIN, 'lib', '_logic_check.tmp.mjs')
const HOME = join(tmpdir(), `dsh-notes-test-${process.pid}`)
const REAL_TOOLS_FILE = join(REPO, 'deepseek-harness', 'packages', 'core', 'tools', 'lib', 'index.js')
const REAL_TOOLS = pathToFileURL(REAL_TOOLS_FILE).href
const HAS_REAL_TOOLS = existsSync(REAL_TOOLS_FILE)

const rawSrc = readFileSync(SRC, 'utf8')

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

// 层1 需要已构建的 deepseek-harness 产物（lib/ 被 .gitignore 忽略，新克隆不存在）：
// 构建过就跑真实 defineTool 校验；没构建就跳过并明示，层2 逻辑校验照常跑。
console.log('== schema 校验（真实 defineTool）==')
if (!HAS_REAL_TOOLS) {
  console.log('  SKIP schema 校验：未找到已构建的 deepseek-harness/packages/core/tools/lib/index.js（构建 DSH 后自动启用）')
} else {
  writeFileSync(SCHEMA_TMP, rawSrc.replace("from '@deepseek-ai/dsh-tools'", `from '${REAL_TOOLS}'`))
  const schemaMod = await import(pathToFileURL(SCHEMA_TMP).href)
  const schemaTools = []
  const schemaCtx = { tools: { register: (t) => schemaTools.push(t.name) }, on: () => {}, effect: (f) => f() }
  try {
    process.env.DSH_HOME = HOME
    schemaMod.apply(schemaCtx)
    check(schemaTools.length === 4 && ['write_note', 'get_latest', 'list_notes', 'search_notes'].every(n => schemaTools.includes(n)),
      `4 工具全部注册（实际 ${schemaTools.length}: ${schemaTools.join(',')}）`)
  } catch (e) {
    check(false, `schema 编译失败: ${e.message}`)
  }
  schemaMod.closeDb?.()
}

// ── 层2：逻辑校验（mock defineTool 为 identity）──
console.log('== 逻辑校验 ==')
try { rmSync(HOME, { recursive: true, force: true }) } catch {}
writeFileSync(LOGIC_TMP, rawSrc.replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = (d) => d'))
const { apply, closeDb } = await import(pathToFileURL(LOGIC_TMP).href)
process.env.DSH_HOME = HOME
const tools = {}
apply({ agents: { list: () => [], get: () => undefined }, tools: { register: (t) => { tools[t.name] = t } }, on: () => {}, effect: (f) => f() })

const execM = { agent: { id: 'michael-dev-session' } }
const execG = { agent: { id: 'gabriel-qa-session' } }

console.log('--- daily 一天一份 + 同日追加 ---')
let r = tools.write_note.execute({ kind: 'daily', content: '【任务】修了 acl\n【进度】done', title: '周一' }, execM)
check(r.ok === true && r.mode === 'created', 'daily 首次 → created')
const dayId = r.note.id
r = tools.write_note.execute({ kind: 'daily', content: '【踩坑】权限脚本' }, execM)
check(r.mode === 'appended' && r.note.id === dayId, 'daily 同日再写 → 追加到同一份（id 不变）')
check(r.note.content.includes('修了 acl') && r.note.content.includes('权限脚本'), '追加保留原文 + 新内容')
const allDaily = tools.list_notes.execute({ kind: 'daily' }, execM)
check(allDaily.total === 1, 'daily 同日只有 1 份（不是 2 份）')

console.log('--- 跨 agent 隔离 + 跨岗读取 ---')
r = tools.write_note.execute({ kind: 'daily', content: '加百列今天的活' }, execG)
check(r.note.agent_id === 'gabriel-qa-session', '写入自动归属当前 agent')
const michaelOnly = tools.list_notes.execute({}, execM)
check(michaelOnly.notes.every(n => n.agent_id === 'michael-dev-session'), 'list_notes 默认只看自己')
const cross = tools.get_latest.execute({ agentId: 'gabriel-qa-session' }, execM)
check(cross.ok === true && cross.note.content.includes('加百列'), 'get_latest(agentId) 跨岗读别人')

console.log('--- get_latest 不按日历过滤（停一周也读得回）---')
const gLatest = tools.get_latest.execute({}, execG)
check(gLatest.ok === true && gLatest.note !== undefined, 'get_latest 返回最近一条，无日历限制')

console.log('--- rootcause / acceptance 一次性存档 ---')
r = tools.write_note.execute({ kind: 'rootcause', content: '根因：avio_size stale' }, execG)
check(r.mode === 'archived', 'rootcause → archived')
r = tools.write_note.execute({ kind: 'acceptance', content: '验收通过 12/12' }, execG)
check(r.mode === 'archived', 'acceptance → archived')
const gAll = tools.list_notes.execute({}, execG)
check(gAll.total === 3, '加百列共 3 份（daily 1 + rootcause 1 + acceptance 1）')

console.log('--- search_notes 全文搜 ---')
const s = tools.search_notes.execute({ query: 'avio_size' }, execM)
check(s.ok === true && s.notes.some(n => n.content !== undefined || n.kind === 'rootcause'), 'search 命中根因报告')
const s2 = tools.search_notes.execute({ query: '不存在的关键字xyz' }, execM)
check(s2.total === 0, 'search 无命中返回 0')

console.log('--- 健壮性 ---')
expectThrow(() => tools.write_note.execute({ kind: 'bad', content: 'x' }, execM), '非法 kind 报错')
expectThrow(() => tools.write_note.execute({ kind: 'daily', content: '  ' }, execM), '空 content 报错')
expectThrow(() => tools.search_notes.execute({ query: '' }, execM), '空 query 报错')
const lim = tools.list_notes.execute({ limit: 999 }, execM)
check(lim.notes.length <= 50, 'limit 上限 50 生效')

console.log(`\n结果: ${passed} PASS / ${failed} FAIL（${HAS_REAL_TOOLS ? '含 schema 校验层' : 'schema 校验层已跳过：宿主未构建'}）`)
closeDb()
for (const f of [SCHEMA_TMP, LOGIC_TMP]) { try { rmSync(f, { force: true }) } catch {} }
try { rmSync(HOME, { recursive: true, force: true }) } catch {}
process.exit(failed > 0 ? 1 : 0)
