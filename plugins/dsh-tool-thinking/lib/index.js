/**
 * dsh-tool-thinking — DSH-side tool-name → reasoningEffort tier controller.
 *
 * Watches the DSH-native tools a model just executed (tools/post-execute,
 * root calls only) and switches the agent's own model selection to the
 * configured tier (off / standard / max) so the NEXT step's request carries
 * the matching reasoningEffort. Unknown tool names (including every MCP tool)
 * are deferred: the selection is left untouched so the external policy keeps
 * ownership.
 *
 * No tools are registered, no UI is added, and no other process or config is
 * read or written. The decision log is a local JSONL file (config.logPath;
 * defaults to <DSH_HOME>/logs/tool-thinking.log, DSH_HOME defaults to ~/.dsh).
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'dsh-tool-thinking'
export const inject = ['agents', 'llm']

const DEFAULT_TIERS = { off: 'off', standard: 'medium', max: 'max' }

const DEFAULT_TABLE = {
  off: [
    // ── DSH core native tools ──
    'job_list', 'job_kill', 'todo_write', 'working_directory', 'present',
    'ask_user_question', 'create_goal', 'update_goal',
    'schedule_create', 'schedule_edit',
    // ── DSH-side local host plugins ──
    'add_task', 'append_note', 'write_note', 'send_to_agent', 'list_agents',
  ],
  standard: [
    // ── DSH core native tools ──
    'pwsh', 'read', 'read_image', 'grep', 'glob', 'skill',
    'job_output', 'get_goal', 'schedule_list', 'schedule_view',
    // ── DSH-side local host plugins ──
    'claim_task', 'submit_task', 'review_task', 'freeze_task', 'unfreeze_task',
    'cancel_task', 'list_tasks', 'get_task', 'get_latest', 'list_notes',
    'search_notes',
    // ── original standard ──
    'write', 'edit', 'web_search', 'web_fetch',
  ],
  max: [],
}

const dshHome = () => process.env.DSH_HOME ?? join(homedir(), '.dsh')
const defaultLogPath = () => join(dshHome(), 'logs', 'tool-thinking.log')

/**
 * Merge user config over defaults. Missing `table` falls back to DEFAULT_TABLE;
 * a supplied table replaces it section by section (missing sections = empty).
 */
function normalizeConfig(config) {
  const c = config ?? {}
  const table = c.table ?? DEFAULT_TABLE
  const tiers = { ...DEFAULT_TIERS, ...(c.tiers ?? {}) }
  return {
    enabled: c.enabled !== false,
    mode: c.mode === 'observe' ? 'observe' : 'apply',
    tiers,
    sets: {
      off: new Set(table.off ?? []),
      standard: new Set(table.standard ?? []),
      max: new Set(table.max ?? []),
    },
    logPath: typeof c.logPath === 'string' && c.logPath.length > 0 ? c.logPath : defaultLogPath(),
  }
}

/**
 * Aggregate a batch of executed tool names into one tier.
 *   empty → defer; any unknown name → defer; any max → max; all off → off; else standard.
 */
function classify(names, sets) {
  if (names.size === 0) return 'defer'
  for (const n of names) {
    if (!sets.off.has(n) && !sets.standard.has(n) && !sets.max.has(n)) return 'defer'
  }
  for (const n of names) {
    if (sets.max.has(n)) return 'max'
  }
  for (const n of names) {
    if (!sets.off.has(n)) return 'standard'
  }
  return 'off'
}

function safeCurrent(agent) {
  try {
    return agent?.model?.current?.()
  } catch {
    return undefined
  }
}

function sessionIdOf(agent) {
  return agent?.id ?? agent?.session?.id
}

/**
 * Read the tail of the plugin's own decision log: a session whose last
 * `applied: true` row has no later `restored: true` row still carries the
 * plugin-selected effort after a host restart; its `from` value is the
 * baseline to put back when that agent is first seen again.
 */
function loadRecoveredBaselines(logPath) {
  const recovered = new Map()
  let text
  try {
    text = readFileSync(logPath, 'utf8')
  } catch {
    return recovered
  }
  const lines = text.split('\n')
  const tail = lines.slice(Math.max(0, lines.length - 500))
  for (const line of tail) {
    if (line.trim().length === 0) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row === null || typeof row !== 'object') continue
    const sid = row.sessionId
    if (sid === undefined || sid === null) continue
    if (row.restored === true) {
      recovered.delete(sid)
      continue
    }
    if (row.applied === true) recovered.set(sid, row.from ?? undefined)
  }
  return recovered
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  if (!cfg.enabled) return

  const states = new WeakMap()
  const statesBySession = new Map()
  const recovered = loadRecoveredBaselines(cfg.logPath)

  function log(row) {
    try {
      mkdirSync(dirname(cfg.logPath), { recursive: true })
      appendFileSync(cfg.logPath, JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n', 'utf8')
    } catch {
      /* the decision log must never break a request */
    }
  }

  function logBase(agent, batch, tier) {
    return {
      sessionId: sessionIdOf(agent) ?? null,
      agentId: agent?.id ?? null,
      batch,
      tier,
    }
  }

  function getState(agent) {
    let st = states.get(agent)
    if (st !== undefined) return st
    st = {
      pending: new Set(),
      baselineEffort: undefined,
      baselineKnown: false,
      selfSelecting: false,
      applied: false,
    }
    const cur = safeCurrent(agent)
    if (cur !== undefined) {
      st.baselineEffort = cur.reasoningEffort
      st.baselineKnown = true
    }
    const sid = sessionIdOf(agent)
    if (sid !== undefined && sid !== null) {
      statesBySession.set(sid, st)
      if (recovered.has(sid)) {
        const base = recovered.get(sid)
        recovered.delete(sid)
        st.baselineEffort = base
        st.baselineKnown = true
        if (cur !== undefined && cur.reasoningEffort !== base) {
          const sel = { provider: cur.provider, model: cur.model }
          if (base !== undefined) sel.reasoningEffort = base
          st.selfSelecting = true
          try {
            agent.model.select(sel)
          } catch {
            /* keep the recovered baseline even if the select is rejected */
          } finally {
            st.selfSelecting = false
          }
          log({ ...logBase(agent, [], 'restore'), from: cur.reasoningEffort ?? null, to: base ?? null, applied: false, restored: true })
          st.applied = false
        }
      }
    }
    states.set(agent, st)
    return st
  }

  async function applyEffort(agent, st, tier) {
    const batch = [...st.pending]
    const cur = safeCurrent(agent)
    if (cur === undefined) {
      log({ ...logBase(agent, batch, tier), from: null, to: null, applied: false, skipReason: 'no-selection' })
      return
    }
    const baseRow = { ...logBase(agent, batch, tier), from: cur.reasoningEffort ?? null }
    const target = cfg.tiers[tier]
    if (typeof target !== 'string' || target.length === 0) {
      log({ ...baseRow, to: null, applied: false, skipReason: 'no-target' })
      return
    }
    if (cur.reasoningEffort === target) {
      st.applied = true
      log({ ...baseRow, to: target, applied: false, skipReason: 'already-at-target' })
      return
    }
    if (cfg.mode !== 'apply') {
      log({ ...baseRow, to: target, applied: false, skipReason: 'observe' })
      return
    }
    let info
    try {
      info = await ctx.llm.resolveModelInfo(cur.provider, cur.model)
    } catch {
      log({ ...baseRow, to: target, applied: false, skipReason: 'resolve-failed' })
      return
    }
    // A parallel batch may have accumulated more tool names while the metadata
    // lookup was awaited; the latest aggregate tier wins.
    const freshTier = classify(st.pending, cfg.sets)
    if (freshTier !== tier) {
      if (freshTier === 'defer') {
        if (st.applied) restoreBaseline(agent)
        const nowCur = safeCurrent(agent)
        log({ ...logBase(agent, [...st.pending], 'defer'), from: nowCur?.reasoningEffort ?? null, to: nowCur?.reasoningEffort ?? null, applied: false })
      } else {
        await applyEffort(agent, st, freshTier)
      }
      return
    }
    const efforts = info?.reasoning?.efforts
    const supported = Array.isArray(efforts) && efforts.some((e) => e !== null && typeof e === 'object' && e.id === target)
    if (!supported) {
      log({ ...baseRow, to: target, applied: false, skipReason: 'effort-unsupported' })
      return
    }
    const fresh = safeCurrent(agent)
    if (fresh === undefined) return
    st.selfSelecting = true
    try {
      agent.model.select({ provider: fresh.provider, model: fresh.model, reasoningEffort: target })
      st.applied = true
      log({ ...baseRow, from: fresh.reasoningEffort ?? null, to: target, applied: true })
    } catch {
      log({ ...baseRow, from: fresh.reasoningEffort ?? null, to: target, applied: false, skipReason: 'select-failed' })
    } finally {
      st.selfSelecting = false
    }
  }

  function restoreBaseline(agent) {
    const st = states.get(agent)
    if (st === undefined || !st.applied) return
    const cur = safeCurrent(agent)
    if (cur === undefined) return
    const target = st.baselineEffort
    if (cur.reasoningEffort !== target) {
      const sel = { provider: cur.provider, model: cur.model }
      if (target !== undefined) sel.reasoningEffort = target
      st.selfSelecting = true
      try {
        agent.model.select(sel)
      } catch {
        return
      } finally {
        st.selfSelecting = false
      }
    }
    st.applied = false
    st.pending.clear()
    log({ ...logBase(agent, [], 'restore'), from: cur.reasoningEffort ?? null, to: target ?? null, applied: false, restored: true })
  }

  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    try {
      const agent = exec?.agent
      if (agent === undefined || agent === null) return decision
      if (exec.parent !== undefined) return decision
      const st = getState(agent)
      st.pending.add(exec.name)
      const tier = classify(st.pending, cfg.sets)
      if (tier === 'defer') {
        if (st.applied) restoreBaseline(agent)
        const cur = safeCurrent(agent)
        log({ ...logBase(agent, [...st.pending], 'defer'), from: cur?.reasoningEffort ?? null, to: cur?.reasoningEffort ?? null, applied: false })
        return decision
      }
      await applyEffort(agent, st, tier)
    } catch {
      /* a controller failure must never break the tool pipeline */
    }
    return decision
  })

  ctx.on('agent/pre-step', (payload, next) => {
    try {
      const agent = payload?.agent
      if (agent !== undefined && agent !== null) getState(agent).pending.clear()
    } catch {
      /* ignore */
    }
    return next()
  })

  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      restoreBaseline(agent)
    } catch {
      /* ignore */
    }
  })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    try {
      if (message?.source?.kind !== 'user') return
      const st = states.get(agent)
      if (st === undefined) return
      st.pending.clear()
      restoreBaseline(agent)
    } catch {
      /* ignore */
    }
  })

  ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'model/selection') return
      const sid = session?.id
      if (sid === undefined || sid === null) return
      const st = statesBySession.get(sid)
      if (st === undefined || st.selfSelecting) return
      st.baselineEffort = event.data?.reasoningEffort
      st.baselineKnown = true
    } catch {
      /* ignore */
    }
  })
}