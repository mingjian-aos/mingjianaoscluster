/**
 * 离线校验 client.js 的会话右键菜单贡献：不改宿主、不连面板。
 *
 * 做法：把 client.js 当纯脚本求值（只依赖 window.__ModuleLoader__ 与 require('react')），
 * 拿到模块定义后用假 ctx 跑 apply()，再对着菜单注册表的口径断言：
 *   - 两个动作拆成两个贡献（order 500 / 900），删除会话落在最末一组；
 *   - 两项都带 icon.key（没有图标列时标签会左移，这就是对齐的判据）；
 *   - 图标可渲染（refresh 2 条路径 / trash 5 条路径）；
 *   - 旧宿主没有 contextMenu.icon 槽位时只少图形，菜单照旧注册；
 *   - react 取不到时同样降级，不抛异常。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CLIENT = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const code = readFileSync(CLIENT, 'utf8')

const results = []
const check = (name, fn) => {
  try { fn(); results.push(['PASS', name]) }
  catch (error) { results.push(['FAIL', name + ' -> ' + (error && error.message ? error.message : String(error))]) }
}

/** 最小 React：createElement 产出可检视的节点树，够断言图标形状。 */
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
}

/**
 * 装载 client.js。
 * @param {object} opts - react: 是否给 require('react')；iconSlot: 图标槽位是否可用。
 * @returns {{contributions: object[], icons: object[], userBefore: object[], warns: string[]}}
 */
function load(opts = {}) {
  const { react = true, iconSlot = true } = opts
  let definition
  const win = { __ModuleLoader__: { load: (input) => { definition = input } } }
  const requireStub = (name) => {
    if (name === 'react') {
      if (!react) throw new Error('react unavailable')
      return reactStub
    }
    throw new Error('unexpected require: ' + name)
  }
  // eslint-disable-next-line no-new-func
  new Function('window', 'require', code)(win, requireStub)
  assert.ok(definition !== undefined, '模块没有被 __ModuleLoader__ 接管')

  const contributions = []
  const icons = []
  const userBefore = []
  const warns = []
  const disposers = []
  const ctx = {
    effect: (factory) => { disposers.push(factory()) },
    contextMenus: {
      register: (input) => { contributions.push(input); return () => {} },
      notify: () => {},
    },
    slots: {
      inject: (name, callback) => {
        if (name === 'contextMenu.icon' && !iconSlot) throw new Error('unknown slot: ' + name)
        const produced = callback()
        if (produced !== null && produced !== undefined && typeof produced[Symbol.iterator] === 'function'
          && typeof produced.next === 'function') {
          for (const entry of produced) {
            if (name === 'contextMenu.icon') icons.push(entry)
          }
        } else if (name === 'contextMenu.icon') {
          icons.push(produced)
        }
        return () => {}
      },
      register: (spec, component) => {
        if (spec.name === 'conversation.chat.user.before') userBefore.push({ spec, component })
        return { spec, component }
      },
    },
  }
  const mod = definition.factory(requireStub)
  mod.apply(ctx)
  return { contributions, icons, userBefore, warns, mod, ctx }
}

const ordersOf = (state) => state.contributions.map(c => c.order)

check('模块结构：id/inject 未变', () => {
  const state = load()
  assert.equal(state.mod.name, 'dsh-agent-message-client')
  assert.deepEqual(state.mod.inject, ['contextMenus', 'slots'])
})

check('两条会话菜单贡献：order 500 / 900，target 均为 session', () => {
  const state = load()
  assert.equal(state.contributions.length, 2)
  assert.deepEqual(ordersOf(state), [500, 900])
  for (const contribution of state.contributions) assert.equal(contribution.target, 'session')
  assert.deepEqual(state.contributions.map(c => c.id), ['session.dshClearContext', 'session.dshDeleteSession'])
})

check('清空上下文：图标已声明、无分隔线、非危险色', () => {
  const [clear] = load().contributions
  const items = clear.resolve({ sessionId: 's-1', displayTitle: 'T' })
  assert.equal(items.length, 1)
  assert.equal(items[0].label, '清空上下文')
  assert.deepEqual(items[0].icon, { key: 'dsh-agent-message.clearContext' })
  assert.equal(items[0].separatorBefore, undefined)
  assert.equal(items[0].danger, undefined)
})

check('删除会话：图标已声明、danger、独占末组（separatorBefore）', () => {
  const [, remove] = load().contributions
  const items = remove.resolve({ sessionId: 's-1', displayTitle: 'T' })
  assert.equal(items.length, 1)
  assert.equal(items[0].label, '删除会话')
  assert.deepEqual(items[0].icon, { key: 'dsh-agent-message.deleteSession' })
  assert.equal(items[0].danger, true)
  assert.equal(items[0].separatorBefore, true)
})

check('真实菜单顺序：删除会话最末，且与清空上下文不相邻', () => {
  const state = load()
  // 内置会话菜单的 order（ui-workspace/session-actions/context-menus.tsx）
  const builtIn = [
    { id: 'session.pin', order: 100, label: '固定' },
    { id: 'session.rename', order: 200, label: '重命名' },
    { id: 'session.fork', order: 300, label: '分支' },
    { id: 'session.id', order: 450, label: '复制会话 ID' },
    { id: 'session.archive', order: 600, label: '归档会话' },
  ]
  const ours = state.contributions.map(c => ({
    id: c.id,
    order: c.order,
    label: c.resolve({ sessionId: 's-1', displayTitle: 'T' })[0].label,
  }))
  // 注册表的排序口径：order 升序，同 order 按 id 字典序。
  const rows = [...builtIn, ...ours].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  assert.deepEqual(rows.map(r => r.label), ['固定', '重命名', '分支', '复制会话 ID', '清空上下文', '归档会话', '删除会话'])
  const labels = rows.map(r => r.label)
  const clearAt = labels.indexOf('清空上下文')
  const deleteAt = labels.indexOf('删除会话')
  assert.equal(deleteAt, labels.length - 1, '删除会话必须在最末')
  assert.ok(deleteAt - clearAt >= 2, '删除会话不能紧挨清空上下文')
  assert.equal(labels[deleteAt - 1], '归档会话', '末组上一行应是归档会话')
})

check('图标可渲染：refresh 2 条路径、trash 5 条路径，尺寸交给菜单列', () => {
  const state = load()
  assert.equal(state.icons.length, 2)
  const keys = state.icons.map(entry => entry.spec.key)
  assert.deepEqual(keys, ['dsh-agent-message.clearContext', 'dsh-agent-message.deleteSession'])
  const counts = {}
  for (const entry of state.icons) {
    const node = entry.component({ icon: entry.spec })
    assert.equal(node.type, 'svg')
    assert.equal(node.props.viewBox, '0 0 16 16')
    assert.equal(node.props.stroke, 'currentColor')
    assert.equal(node.props.strokeWidth, 1)
    assert.equal(node.props.width, undefined, '宽度应留给菜单图标列（14px）')
    counts[entry.spec.key] = node.props.children.flat(Infinity).length
  }
  assert.equal(counts['dsh-agent-message.clearContext'], 2)
  assert.equal(counts['dsh-agent-message.deleteSession'], 5)
})

check('旧宿主无 contextMenu.icon 槽位：菜单照旧注册，仅少图形', () => {
  const state = load({ iconSlot: false })
  assert.equal(state.contributions.length, 2)
  assert.deepEqual(ordersOf(state), [500, 900])
  assert.equal(state.icons.length, 0)
})

check('react 不可用：图标跳过但不抛异常，菜单仍注册', () => {
  const state = load({ react: false })
  assert.equal(state.contributions.length, 2)
  assert.equal(state.icons.length, 0)
})

check('消息来源标记的座位注册未被这次改动打断', () => {
  const state = load()
  assert.equal(state.userBefore.length, 1)
  assert.equal(state.userBefore[0].spec.name, 'conversation.chat.user.before')
  assert.equal(state.userBefore[0].spec.select({ kind: 'user', source: { label: 'agent-message', sender: 'tianshi', senderLabel: '天使' } }).label, '天使')
  assert.equal(state.userBefore[0].spec.select({ kind: 'user', source: { label: 'user' } }), null)
})

check('动作回调仍走同一个 ops 通道（clear / delete 各自的 run 存在）', () => {
  const [clear, remove] = load().contributions
  assert.equal(typeof clear.resolve({ sessionId: 's-1', displayTitle: 'T' })[0].run, 'function')
  assert.equal(typeof remove.resolve({ sessionId: 's-1', displayTitle: 'T' })[0].run, 'function')
})

for (const [status, name] of results) console.log(status.padEnd(4), name)
const failed = results.filter(([status]) => status === 'FAIL').length
console.log(`RESULT=${failed === 0 ? 'PASS' : 'FAIL'} cases=${results.length}`)
process.exit(failed === 0 ? 0 : 1)
