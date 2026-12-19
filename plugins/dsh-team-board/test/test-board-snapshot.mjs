/**
 * 任务板 index 快照注入专项验证。
 *
 * 覆盖：
 *   - 白名单来自 cluster-roles.json：已登记岗位 cwd 命中（大小写/斜杠归一），未登记不命中
 *   - index 快照只含 id/status/assignee/title 四字段，不含 note 正文
 *   - agent/pre-step 首次注入 1 条 source.kind=dsh-team-board 消息；同 agent 不重复注入
 *   - surface 已有快照消息 → 不重复注入；子会话/未登记 cwd 不注入
 *   - reset 后新 agent 对象 → 重新注入（去重随会话面重置）
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..')
const SRC = join(PLUGIN, 'lib', 'index.js')
const TMP = join(PLUGIN, 'lib', '_test_snapshot.tmp.mjs')
const HOME = join(tmpdir(), `dsh-team-board-snapshot-${process.pid}`)
const WS_MAIN = join(HOME, 'agents', 'main')
const WS_OTHER = join(HOME, 'agents', 'other')

process.env.DSH_HOME = HOME
delete process.env.DSH_CLUSTER_ROLES
rmSync(HOME, { recursive: true, force: true })
mkdirSync(WS_MAIN, { recursive: true })
fsWriteRoles()

function fsWriteRoles() {
  mkdirSync(HOME, { recursive: true })
  writeFileSync(join(HOME, 'cluster-roles.json'), JSON.stringify({
    roles: [{ preset: 'main-core', name: '调度', role: '调度', cwd: WS_MAIN }],
  }), 'utf8')
}

let passed = 0
let failed = 0
const check = (cond, msg) => {
  if (cond) { passed++; console.log('  PASS', msg) }
  else { failed++; console.log('  FAIL', msg) }
}

const rawSrc = readFileSync(SRC, 'utf8')
writeFileSync(TMP, rawSrc
  .replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = (d) => d')
  .replace("import { createUserMessage } from '@deepseek-ai/dsh-llm'", 'const createUserMessage = (x) => x'))
const { apply, closeDb } = await import(pathToFileURL(TMP).href)

const preStepHandlers = []
const tools = {}
const ctx = {
  agents: { list: () => [], get: () => undefined },
  tools: { register: (t) => { tools[t.name] = t } },
  on(event, fn) {
    if (event === 'agent/pre-step') preStepHandlers.push(fn)
    return () => {}
  },
  effect(f) { try { return f() } catch { return () => {} } },
  logger: { warn() {} },
}
apply(ctx)
check(preStepHandlers.length === 1, 'apply 注册了 agent/pre-step 监听')

// 建 1 个活跃任务（带大 note，确认快照绝不带正文）+ 1 个完成单（不应出现）
const exec = { agent: { id: 'main-session-1', cwd: WS_MAIN } }
const r1 = tools.add_task.execute({ title: '快照可见任务', note: '机密正文-不应注入', assignee: 'mijiake' }, exec)
const idActive = r1.task.id
const r2 = tools.add_task.execute({ title: '已完成任务', note: 'x' }, exec)
tools.claim_task.execute({ taskId: r2.task.id }, exec)
tools.submit_task.execute({ taskId: r2.task.id }, exec)
tools.review_task.execute({ taskId: r2.task.id, verdict: 'approve' }, exec)

const nextEnter = async () => ({ kind: 'enter', messages: [] })
const mkAgent = (cwd, extraSchedule = {}) => ({
  id: 'session-test-1',
  status: 'idle',
  session: {
    id: 'session-test-1',
    header: { cwd, ...extraSchedule.header },
    surface: { nodes: extraSchedule.nodes ?? [] },
    eventAt: extraSchedule.eventAt,
  },
})

const first = await preStepHandlers[0]({ agent: mkAgent(WS_MAIN), signal: { aborted: false } }, nextEnter)
const injected = first?.messages?.[0]
const text = injected?.content?.[0]?.text ?? ''
check(first?.kind === 'enter' && first.messages.length === 1, '已登记岗位首次 pre-step 注入 1 条快照消息')
check(injected?.source?.kind === 'dsh-team-board', '注入消息 source.kind=dsh-team-board（去重标记）')
check(text.includes('<system-reminder>') && text.includes('任务板 index 快照'), '注入文本含 system-reminder 与快照标题')
check(text.includes(idActive) && text.includes('快照可见任务'), '快照含活跃任务 id/title')
check(!text.includes('机密正文-不应注入'), '快照不含 note 正文')
check(!text.includes(r2.task.id), '快照不含 completed 归档单')
check(text.includes('"assignee":"mijiake"'), '快照含 assignee')

// 同一 agent 再次进入 step：WeakSet 去重
const sameAgent = mkAgent(WS_MAIN)
const a1 = await preStepHandlers[0]({ agent: sameAgent, signal: { aborted: false } }, nextEnter)
const a2 = await preStepHandlers[0]({ agent: sameAgent, signal: { aborted: false } }, nextEnter)
check(a1.messages.length === 1 && a2.messages.length === 0, '同一 agent 第二次 pre-step 不重复注入')

// surface 已有同 kind 消息：新 agent 也不注入
const withExisting = mkAgent(WS_MAIN, {
  nodes: [7],
  eventAt: (seq) => (seq === 7 ? { type: 'user/message', data: { source: { kind: 'dsh-team-board' } } } : undefined),
})
const b = await preStepHandlers[0]({ agent: withExisting, signal: { aborted: false } }, nextEnter)
check(b.messages.length === 0, 'surface 已有 dsh-team-board 快照消息 → 不重复注入')

// reset 后新 agent 对象（无旧快照）= 重新注入
const c = await preStepHandlers[0]({ agent: mkAgent(WS_MAIN), signal: { aborted: false } }, nextEnter)
check(c.messages.length === 1, 'reset 后新 agent 对象 → 重新注入快照')

// 未登记 cwd / 子会话：不注入
const d = await preStepHandlers[0]({ agent: mkAgent(WS_OTHER), signal: { aborted: false } }, nextEnter)
check(d.messages.length === 0, '未登记岗位 cwd 不注入')
const e = await preStepHandlers[0]({ agent: mkAgent(WS_MAIN, { header: { parentSession: 'session-parent' } }), signal: { aborted: false } }, nextEnter)
check(e.messages.length === 0, '子会话（parentSession 存在）不注入')
const f = await preStepHandlers[0]({ agent: mkAgent(WS_MAIN, { header: { delegationDepth: 1 } }), signal: { aborted: false } }, nextEnter)
check(f.messages.length === 0, '委派层（delegationDepth>0）不注入')

try { closeDb?.() } catch { /* ignore */ }
try { rmSync(TMP, { force: true }) } catch { /* ignore */ }
try { rmSync(HOME, { recursive: true, force: true }) } catch { /* ignore */ }

console.log(`RESULT=${failed === 0 ? 'PASS' : 'FAIL'} pass=${passed} fail=${failed} total=${passed + failed}`)
process.exit(failed === 0 ? 0 : 1)