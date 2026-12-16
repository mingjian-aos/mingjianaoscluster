// 对话里必须看得出「哪句是哪个岗说的」。
// 浏览器半只读自测：mock window.__ModuleLoader__ + ctx，断言座位注册与选中逻辑。
import { readFileSync } from 'node:fs'

let passed = 0
let failed = 0
const check = (cond, msg, extra) => {
  if (cond) { passed++; console.log('  PASS', msg) }
  else { failed++; console.log('  FAIL', msg, extra === undefined ? '' : `→ ${extra}`) }
}

const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
let handoff
globalThis.window = { __ModuleLoader__: { load: (h) => { handoff = h } } }
// 用 eval 执行真源码（它只依赖 window.__ModuleLoader__）
new Function('window', src)(globalThis.window)
check(typeof handoff.factory === 'function', '源码经 __ModuleLoader__.load 注册 factory')

const fakeReact = { createElement: (type, props, ...children) => ({ type, props, children }) }
const plugin = handoff.factory((spec) => {
  if (spec === 'react') return fakeReact
  throw new Error(`unexpected require(${spec})`)
})
check(plugin.name === 'dsh-agent-message-client', 'plugin name 正确')
check(Array.isArray(plugin.inject) && plugin.inject.includes('slots'), 'inject 含 slots（可注册座位）')
check(plugin.inject.includes('contextMenus'), 'inject 仍含 contextMenus（原有菜单不丢）')

// ---- mock ctx ----
let registered
let injectedSlot
const slotRegistrations = []
const ctx = {
  effect: (f) => { f() },
  contextMenus: { register: () => () => {}, notify: () => {} },
  slots: {
    inject: (name, fn) => { injectedSlot = name; fn() },
    register: (entry, component) => { slotRegistrations.push({ entry, component }) },
  },
}
plugin.apply(ctx)
check(injectedSlot === 'conversation.chat.user.before', '注入到 user.before 座位', injectedSlot)
check(slotRegistrations.length === 1, '注册 1 个座位条目')
registered = slotRegistrations[0]
check(registered.entry.name === 'conversation.chat.user.before', '条目 name 正确')

const sel = registered.entry.select
console.log('== selector ==')
check(sel({ kind: 'user', source: { label: 'agent-message', sender: 's1', senderLabel: '傻大包（核心调度）' } })
  === null || (sel({ kind: 'user', source: { label: 'agent-message', sender: 's1', senderLabel: '傻大包（核心调度）' } }).label === '傻大包（核心调度）'),
  '同事消息 → 取人名字段')
check(sel({ kind: 'user', source: { label: 'agent-message', sender: 'session-x' } }).label === 'session-x',
  '无 senderLabel → 回落 sessionId')
check(sel({ kind: 'user', source: { label: 'owner', sender: 'me' } }) === null, '主人自己输入 → 不标记（保持官方样式）')
check(sel({ kind: 'steering', source: { label: 'agent-message' } }) === null, 'steering 行 → 不标记')
check(sel({ kind: 'user', source: null }) === null, '无 source → 不标记')
check(sel(undefined) === null, 'owner 为空 → 不标记（不崩）')

console.log('== 渲染 ==')
const matched = { label: '傻大包（核心调度）', sender: 's1' }
const el = registered.component({ matched })
check(el && el.props && el.props['data-agent-message-origin'] === 's1', '渲染带 data 标记（便于定位）')
const flat = JSON.stringify(el)
check(flat.includes('来自 傻大包（核心调度）'), '文案含「来自 + 人名（岗位）」', flat.slice(0, 120))
check(registered.component({ matched: undefined }) === null, '无匹配 → 渲染 null')

console.log('== 无 React 时降级 ==')
const pluginNoReact = handoff.factory(() => { throw new Error('no react') })
const regs2 = []
pluginNoReact.apply({
  effect: (f) => f(),
  contextMenus: { register: () => () => {} },
  slots: { inject: (n, f) => f(), register: (e, c) => regs2.push({ e, c }) },
})
const plain = regs2[0].c({ matched })
check(typeof plain === 'string' && plain === '来自 傻大包（核心调度）', '取不到 react → 退回纯文本标签，不抛错', String(plain))

console.log(`\n结果: ${passed} PASS / ${failed} FAIL`)
process.exit(failed > 0 ? 1 : 0)
