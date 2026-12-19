// Zero-dependency test harness for dsh-tool-thinking.
// Mocks the DSH host surface the plugin touches: ctx.on waterfall/serial
// events, ctx.llm.resolveModelInfo, and agent.model.{current,select}. A model
// select also publishes a session/event 'model/selection', mirroring the real
// AgentModel.select -> session.append path (so the selfSelecting guard is
// exercised).
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
export const PLUGIN_SRC = join(ROOT, 'lib', 'index.js')

export function tempLogPath(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsh-tt-${tag}-`))
  return join(dir, 'tool-thinking.log')
}

export function makeAgent(id, initialEffort = 'medium', { onSelect } = {}) {
  let selection = { provider: 'mock', model: 'mock-model', reasoningEffort: initialEffort }
  const selections = []
  const agent = {
    id,
    session: { id },
    model: {
      current() {
        return { ...selection }
      },
      select(sel) {
        const next = { provider: sel.provider, model: sel.model }
        if (sel.reasoningEffort !== undefined) next.reasoningEffort = sel.reasoningEffort
        selection = next
        selections.push(next)
        if (onSelect) onSelect(next)
      },
    },
    selections,
  }
  return agent
}

export function createHarness({ efforts = ['off', 'medium', 'max'], logPath } = {}) {
  const handlers = new Map()
  const ctx = {
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    llm: {
      async resolveModelInfo() {
        return { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } }
      },
    },
  }

  function chain(event, args, terminal) {
    const list = (handlers.get(event) ?? []).slice()
    let i = 0
    const next = () => {
      if (i >= list.length) return terminal()
      const h = list[i++]
      return h(...args, next)
    }
    return next()
  }

  async function serial(event, args) {
    for (const h of (handlers.get(event) ?? []).slice()) await h(...args)
  }

  const h = {
    ctx,
    handlers,
    logPath,
    postExecute(exec) {
      const result = { content: [] }
      return chain('tools/post-execute', [exec, result], async () => ({ kind: 'accept', value: result }))
    },
    preStep(agent) {
      const payload = {
        agent,
        messages: [],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: agent.model.current(),
      }
      return chain('agent/pre-step', [payload], async () => ({ kind: 'enter', messages: [] }))
    },
    turnStopping(agent) {
      return serial('agent/turn-stopping', [{ agent, turn: 1, signal: new AbortController().signal }])
    },
    inboxInserted(agent, sourceKind = 'user') {
      return serial('agent/inbox/inserted', [{ agent, message: { source: { kind: sourceKind } } }])
    },
    sessionEvent(session, event) {
      return serial('session/event', [session, event])
    },
    agent(id, initialEffort = 'medium') {
      const a = makeAgent(id, initialEffort, {
        onSelect: (sel) => {
          h.sessionEvent(a.session, { type: 'model/selection', data: sel })
        },
      })
      return a
    },
    entries() {
      if (!logPath || !existsSync(logPath)) return []
      return readFileSync(logPath, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l))
    },
  }
  return h
}