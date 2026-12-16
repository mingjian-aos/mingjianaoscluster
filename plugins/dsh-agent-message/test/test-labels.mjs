// 消息头必须写人名+岗位，不许只写 sessionId。
// 只读自测：把 DSH 依赖换成桩，import 插件，mock agents，检查实际投递的 body 文本。
import { writeFileSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeFixtureHome } from './fixture-home.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..')
const TDIR = join(tmpdir(), 'dshtestlabels' + process.pid)
const MI = join(TDIR, 'mijiake')
const MAIN = join(TDIR, 'main')
const TI = join(TDIR, 'tianshi')

// 投递目标必须是岗位 ACTIVE 的真实窗口；本用例只验标签，故造一份临时盘 + 角色表。
const HOME = makeFixtureHome([
  { path: MI, sessions: [{ sid: 'session-label-target', size: 12_000 }] },
  { path: MAIN, sessions: [{ sid: 'main-core-session', size: 12_000 }] },
])
writeFileSync(join(HOME.home, 'cluster-roles.json'), JSON.stringify({ roles: [
  { sid: 'mijiake-dev-session', preset: 'mijiake-dev', name: '米迦勒', role: '代码维护／施工主力', cwd: MI },
  { sid: 'main-core-session', preset: 'main-core', name: '傻大包', role: '核心调度：规格审阅／派单／最终拍板', cwd: MAIN },
  { sid: 'tianshi-retrieval-session', preset: 'tianshi-dev', name: '天使', role: '开发维护', cwd: TI },
] }))
process.env.DSH_HOME = HOME.home
process.env.DSH_CLUSTER_ROLES = join(HOME.home, 'cluster-roles.json')

const SRC = join(PLUGIN, 'lib', 'index.js')
const TMP = join(PLUGIN, 'lib', '_label_check.tmp.mjs')

let passed = 0
let failed = 0
const check = (cond, msg, extra) => {
  if (cond) { passed++; console.log('  PASS', msg) }
  else { failed++; console.log('  FAIL', msg, extra === undefined ? '' : `→ ${extra}`) }
}

const src = readFileSync(SRC, 'utf8')
  .replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = (d) => d')
  .replace("import { createUserMessage } from '@deepseek-ai/dsh-llm'", 'const createUserMessage = (x) => x')
  .replace("import { installModelSelection } from '@deepseek-ai/dsh-agent'", 'const installModelSelection = () => () => {}')
writeFileSync(TMP, src)
const mod = await import(pathToFileURL(TMP).href)

// ---- mock：三个对端 + 两个不同来源的发送者 ----
const mk = (id, status, cwd) => ({
  id, status,
  session: cwd === undefined ? {} : { header: { cwd } },
  received: [],
  followup(m) { this.received.push(m) },
})
const rosterAgent = mk('mijiake-dev-session', 'idle')                // 注册岗 id（只用于 list_agents 标签断言）
const target = mk('session-label-target', 'idle', MI)               // 米迦勒的 ACTIVE 真窗口
const busyTarget = mk('main-core-session', 'running', MAIN)         // 傻大包的 ACTIVE 真窗口 + 忙
const unknownIdle = mk('session-81ef6101-79a0-41e3-9352-3755d65250da', 'idle', MAIN) // 同盘新窗口
const agents = new Map([rosterAgent, target, busyTarget, unknownIdle].map((a) => [a.id, a]))

const tools = {}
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
mod.apply(ctx)
const textOf = (msg) => msg.content.map((c) => c.text).join('')

console.log('== 注册岗发送方 ==')
tools.send_to_agent.execute({ sessionId: target.id, text: 'x' }, { agent: { id: 'tianshi-retrieval-session' } })
const h1 = textOf(target.received.at(-1))
check(h1.startsWith('【同事消息 · 来自天使（开发维护）】'), '消息头 = 人名（岗位简称）', h1.split('\n')[0])
check(!h1.split('\n')[0].includes('tianshi-retrieval-session'), '消息头不再出现裸 sessionId', h1.split('\n')[0])

console.log('== 角色简称映射 ==')
const ROLES = {
  傻大包: '核心调度：规格审阅／派单／最终拍板',
  天使: '开发维护',
  撒旦: '前端 UI 负责人（console 等）',
  米迦勒: '代码维护／施工主力',
  加百列: '根因挖掘／方案提议／验收',
}
for (const [k, v] of Object.entries(ROLES)) console.log('   ', k, '→', mod.shortRole(v))
check(mod.shortRole(ROLES.傻大包) === '核心调度', '傻大包 → 核心调度')
check(mod.shortRole(ROLES.天使) === '开发维护', '天使 → 开发维护')
check(mod.shortRole(ROLES.撒旦) === '前端 UI 负责人', '撒旦 → 去括注')
check(Object.values(ROLES).every((v) => mod.shortRole(v).length <= 12), '各简称都不超过 12 字')

console.log(`== 同盘新窗口（cwd=${MAIN}，非注册 id）==`)
tools.send_to_agent.execute({ sessionId: target.id, text: 'y' }, { agent: { id: unknownIdle.id } })
const h2 = textOf(target.received.at(-1))
check(h2.startsWith('【同事消息 · 来自傻大包（核心调度·新窗口）】'), 'cwd 兜底 → 傻大包（核心调度·新窗口）', h2.split('\n')[0])
check(!h2.split('\n')[0].includes('session-81ef'), '消息头不再出现裸 sessionId', h2.split('\n')[0])
const src2 = target.received.at(-1).source
check(src2 && src2.label === 'agent-message' && src2.senderLabel === '傻大包（核心调度·新窗口）',
  '消息 source 带上 senderLabel（前端据此画「来自 …」标记）', JSON.stringify(src2))

console.log('== 完全未登记 sender ==')
tools.send_to_agent.execute({ sessionId: target.id, text: 'z' }, { agent: { id: 'ghost-session' } })
const h3 = textOf(target.received.at(-1))
check(h3.startsWith('【同事消息 · 来自未登记会话（ghost-session）】'), '未登记 → 显式标注 + id', h3.split('\n')[0])

console.log('== 忙碌拒绝也用人名 ==')
let err = ''
try { await tools.send_to_agent.execute({ sessionId: busyTarget.id, text: 'w' }, { agent: { id: 'tianshi-retrieval-session' } }) } catch (e) { err = e.message }
check(err.includes('目标「傻大包（核心调度）」正在工作'), '拒绝文案用人名+岗位', err.slice(0, 80))
check(!err.includes('main-core-session'), '拒绝文案不出现裸 sessionId', err.slice(0, 80))

console.log('== list_agents 补名 ==')
const la = tools.list_agents.execute({}, { agent: { id: 'tianshi-retrieval-session' } })
const rowUnknown = la.agents.find((a) => a.sessionId === unknownIdle.id)
check(rowUnknown && rowUnknown.name === '傻大包' && rowUnknown.resolved_via === 'cwd', 'list_agents：新窗口 name=傻大包 via=cwd', JSON.stringify(rowUnknown))
const rowRoster = la.agents.find((a) => a.sessionId === rosterAgent.id)
check(rowRoster && rowRoster.name === '米迦勒' && rowRoster.resolved_via === 'roster', 'list_agents：注册岗 via=roster', JSON.stringify(rowRoster))

console.log(`\n结果: ${passed} PASS / ${failed} FAIL`)
try { rmSync(TMP, { force: true }) } catch {}
HOME.cleanup()
process.exit(failed > 0 ? 1 : 0)
