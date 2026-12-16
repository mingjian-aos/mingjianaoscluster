import assert from 'node:assert/strict'
import { automaticTitle, resolveTitleFor, apply } from '../lib/index.js'

const rules = [
  { segments: ['agents', 'main'], title: '🦞 傻大包·核心调度' },
  { segments: ['agents', 'jiabailie'], title: '👼 加百列·验收' },
]

// path suffix matching is slash- and case-insensitive
assert.equal(resolveTitleFor('F:\\GitHub\\mingjianaoscluster\\agents\\main', rules), '🦞 傻大包·核心调度')
assert.equal(resolveTitleFor('/home/me/repo/agents/jiabailie/', rules), '👼 加百列·验收')
assert.equal(resolveTitleFor('/home/me/agents/other', rules), undefined)
assert.equal(automaticTitle('F:\\GitHub\\mingjianaoscluster\\agents\\main'), 'main')
assert.equal(automaticTitle('/home/me/repo/agents/main/'), 'main')

// apply(): renames auto-titled workspace; leaves a user-customised title alone
async function tick() { await new Promise(r => setTimeout(r, 10)) }
const workspaces = [
  { id: 'w1', path: 'F:/repo/agents/main', title: 'main' },
  { id: 'w2', path: 'F:/repo/agents/jiabailie', title: '验收（我改的）' },
]
const listeners = {}
const log = []
const registry = {
  list: () => workspaces,
  get: id => workspaces.find(w => w.id === id),
}
for (const w of workspaces) {
  const originalSetTitle = async (title) => { log.push([w.id, title]); w.title = title }
  Object.defineProperty(w, 'setTitle', { value: originalSetTitle, writable: true, enumerable: false })
}
const ctx = {
  workspaceRegistry: registry,
  on: (event, fn) => { listeners[event] = fn },
  effect: () => {},
  logger: { warn: () => {} },
}
apply(ctx)
await tick()
assert.equal(workspaces[0].title, '🦞 傻大包·核心调度', 'auto title should be renamed')
assert.equal(workspaces[1].title, '验收（我改的）', 'user title must not be overwritten')
assert.deepEqual(log, [['w1', '🦞 傻大包·核心调度']])
// a later new workspace also gets renamed through the change event
workspaces.push({ id: 'w3', path: 'F:/repo/agents/main', title: 'main', setTitle: async (t) => { workspaces[2].title = t } })
listeners['domain/changed']({ domain: 'workspace', table: 'workspaces', operation: 'put', key: 'w3', value: workspaces[2] })
await tick()
assert.equal(workspaces[2].title, '🦞 傻大包·核心调度')
console.log('dsh-workspace-titles: ALL PASS')
