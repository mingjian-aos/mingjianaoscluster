import { writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeFixtureHome } from './fixture-home.mjs'
const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..')
const REPO = join(PLUGIN, '..', '..')
const TDIR = join(tmpdir(), 'dshtestbusy' + process.pid)
const MI = join(TDIR, 'michael')
const GA = join(TDIR, 'gabriel')

// 2026-11-23：投递目标必须是岗位 ACTIVE 的真实窗口，老用例改为「临时盘 + UUID 目标」。
const HOME = makeFixtureHome([
  { path: MI, sessions: [{ sid: 'session-michael-live', size: 12_000 }] },
  { path: GA, sessions: [{ sid: 'session-gabriel-live', size: 12_000 }] },
])
process.env.DSH_HOME = HOME.home

const SRC = join(PLUGIN, 'lib', 'index.js')
const SCHEMA_TMP = join(PLUGIN, 'lib', '_schema_check.tmp.mjs')
const LOGIC_TMP = join(PLUGIN, 'lib', '_logic_check.tmp.mjs')
const REAL_TOOLS_FILE = join(REPO, 'deepseek-harness', 'packages', 'core', 'tools', 'lib', 'index.js')
const REAL_LLM_FILE = join(REPO, 'deepseek-harness', 'packages', 'llm', 'llm', 'lib', 'index.js')
const REAL_TOOLS = pathToFileURL(REAL_TOOLS_FILE).href
const REAL_LLM = pathToFileURL(REAL_LLM_FILE).href
const HAS_REAL_HOST = existsSync(REAL_TOOLS_FILE) && existsSync(REAL_LLM_FILE)

const rawSrc = readFileSync(SRC, 'utf8')
let passed = 0
let failed = 0
const check = (cond, msg) => {
  if (cond) { passed++; console.log('  PASS', msg) }
  else { failed++; console.log('  FAIL', msg) }
}
const expectReject = async (fn, msg) => {
  try { await fn(); failed++; console.log('  FAIL', msg, '（未抛错）') }
  catch (e) { passed++; console.log('  PASS', msg, '→', e.message.slice(0, 90)) }
}

// 把两个真实 DSH 依赖换成绝对 file:// 路径（ESM 按文件目录找 node_modules）
const STUB_AGENT = new URL('./stub-dsh-agent.mjs', import.meta.url).href
const rewriteDeps = (s) => s
  .replace("from '@deepseek-ai/dsh-tools'", `from '${REAL_TOOLS}'`)
  .replace("from '@deepseek-ai/dsh-llm'", `from '${REAL_LLM}'`)
  .replace("from '@deepseek-ai/dsh-agent'", `from '${STUB_AGENT}'`)

// 层1 需要已构建的 deepseek-harness 产物（lib/ 被 .gitignore 忽略，新克隆不存在）：
// 构建过就跑真实 defineTool 校验；没构建就跳过并明示，层2 逻辑校验照常跑。
console.log('== schema 校验（真实 defineTool）==')
if (!HAS_REAL_HOST) {
  console.log('  SKIP schema 校验：未找到已构建的 deepseek-harness（core/tools、llm 的 lib/index.js；构建 DSH 后自动启用）')
} else {
  writeFileSync(SCHEMA_TMP, rewriteDeps(rawSrc))
  const schemaMod = await import(pathToFileURL(SCHEMA_TMP).href)
  const schemaTools = []
  const schemaCtx = {
    on: () => {},
    effect: (f) => { try { f() } catch {} },
    tools: { register: (t) => schemaTools.push(t.name) },
    webServer: { register: () => {} },
    agents: { list: () => [] },
  }
  try {
    schemaMod.apply(schemaCtx)
    check(schemaTools.length === 2 && schemaTools.includes('send_to_agent') && schemaTools.includes('list_agents'),
      `2 工具全部注册（实际 ${schemaTools.length}: ${schemaTools.join(',')}）`)
  } catch (e) {
    check(false, `schema 编译失败: ${e.message}`)
  }
}

// ── 层2：忙态闸门逻辑（mock defineTool + createUserMessage）──
console.log('== 忙态闸门逻辑 ==')
let src = rawSrc
  .replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = (d) => d')
  .replace("import { createUserMessage } from '@deepseek-ai/dsh-llm'", 'const createUserMessage = (x) => x')
  .replace("import { installModelSelection } from '@deepseek-ai/dsh-agent'", 'const installModelSelection = () => () => {}')
writeFileSync(LOGIC_TMP, src)
const mod = await import(pathToFileURL(LOGIC_TMP).href)

const idleTarget = { id: 'session-michael-live', status: 'idle', session: { header: { cwd: MI } }, followup: (m) => { idleTarget.received.push(m) }, received: [] }
const busyTarget = { id: 'session-gabriel-live', status: 'running', session: { header: { cwd: GA } }, followup: (m) => { busyTarget.received.push(m) }, received: [] }
const agents = new Map([[idleTarget.id, idleTarget], [busyTarget.id, busyTarget]])
const ctx = {
  on: () => {},
  effect: (f) => f(),
  tools: { register: (t) => { tools[t.name] = t } },
  agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
  get: () => undefined,
  webServer: { register: () => {} },
  workspaceRegistry: undefined,
  agentPresets: undefined,
}
const tools = {}
mod.apply(ctx)
const execM = { agent: { id: 'shadaba-core-session' } }

console.log('--- 空闲目标 ---')
let r = await tools.send_to_agent.execute({ sessionId: idleTarget.id, text: '开工' }, execM)
check(r.ok === true && r.accepted === true, '发给 idle 目标 → 接受')
check(idleTarget.received.length === 1, 'idle 目标 inbox 收到 1 条')

console.log('--- 忙碌目标（硬拒绝）---')
await expectReject(() => tools.send_to_agent.execute({ sessionId: busyTarget.id, text: '别打扰' }, execM),
  '发给 running 目标 → 硬拒绝')
check(busyTarget.received.length === 0, '忙碌目标 inbox 为空（消息未投递）')

console.log('--- 不存在目标 ---')
await expectReject(() => tools.send_to_agent.execute({ sessionId: 'no-such', text: 'x' }, execM), '不存在的 sessionId 报错')

console.log('--- list_agents ---')
r = tools.list_agents.execute({}, execM)
check(r.ok === true && r.agents.length === 2, 'list_agents 返回 2 个在线岗')

console.log(`\n结果: ${passed} PASS / ${failed} FAIL（${HAS_REAL_HOST ? '含 schema 校验层' : 'schema 校验层已跳过：宿主未构建'}）`)
for (const f of [SCHEMA_TMP, LOGIC_TMP]) { try { rmSync(f, { force: true }) } catch {} }
HOME.cleanup()
process.exit(failed > 0 ? 1 : 0)
