/**
 * dsh-agent-message — cross-agent messaging plus session lifecycle actions.
 *
 * Host half:
 *  - `send_to_agent` / `list_agents` tools (peer messaging by sessionId).
 *  - `POST /dsh-agent-message/ops` backing the two session context-menu items:
 *    clearing a session's context (history really erased, session kept) and
 *    deleting a session outright.
 *
 * No DSH core source is modified; this is a standalone bundle plugin.
 */
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { clearSessionContext, deleteSessionData } from './ops.js'
// 投递目标判定：与 dispatch.cjs 共用同一份口径（lib/target-guard.cjs）。
import { evaluateTarget, guard as targetGuard } from './deliver.js'

export const name = 'dsh-agent-message'
export const inject = ['agents', 'tools', 'agentPresets', 'workspaceRegistry', 'webServer']

/** Route the browser half posts to. */
const OPS_PATH = '/dsh-agent-message/ops'
/** Header the browser half must send; keeps drive-by form posts out. */
const OPS_HEADER = 'x-dsh-ops'
/** Session ids are generated or configured by us: no separators, no traversal. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/
/** How to invoke the cluster dispatcher (override with DSH_CLUSTER_DISPATCH). */
const DISPATCH_CMD = process.env.DSH_CLUSTER_DISPATCH
  ?? `node "${join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dsh-cluster-dispatch', 'bin', 'dispatch.cjs')}"`

/* 降级路径的两道单飞闸门。
 * 连清多窗时每个失败请求都会落到「写待办 + 退出宿主」：旧实现各自
 * read-modify-write 同一个 `_pending-ops.json`（后写覆盖前写 → 丢任务），
 * 又各自 setTimeout(exit)（多次 exit(0) 竞争 → 宿主被掐成半死）。
 * 现在：① 追加任务走一条串行链，读-改-写不再交错；
 *       ② 全局只安排一次退出，后到的请求只并入任务文件。 */
let pendingOpsChain = Promise.resolve()
let exitScheduled = false

/** Append one job to `_pending-ops.json` on a serialized chain (never rejects). */
const appendPendingOp = (home, op) => {
  pendingOpsChain = pendingOpsChain.then(() => {
    const jobFile = join(home, '_pending-ops.json')
    let jobs = []
    try {
      if (existsSync(jobFile)) {
        const existing = JSON.parse(readFileSync(jobFile, 'utf8'))
        if (Array.isArray(existing && existing.jobs)) jobs = existing.jobs
      }
    } catch {
      // 坏文件按空队列处理：宁可重做一次，也不要让清空请求卡死。
      jobs = []
    }
    jobs.push(op)
    writeFileSync(jobFile, JSON.stringify({ jobs }, null, 2))
  }).catch((error) => {
    console.error('[dsh-agent-message] 写待办失败:', error)
  })
  return pendingOpsChain
}

/** Schedule exactly one host exit for the degrade path; false when one is already pending. */
const scheduleHostExit = () => {
  if (exitScheduled) return false
  exitScheduled = true
  setTimeout(() => { process.exit(0) }, 700)
  return true
}

/**
 * Role roster, loaded from JSON so this plugin is cluster-agnostic.
 * Default path: <DSH_HOME or cwd/.dsh>/cluster-roles.json (override: DSH_CLUSTER_ROLES).
 * Each entry: { sid?, preset, name, role, cwd }. Only `cwd` is required.
 */
function loadRoles() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const file = process.env.DSH_CLUSTER_ROLES ?? join(home, 'cluster-roles.json')
  try {
    if (!existsSync(file)) return []
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const list = Array.isArray(data) ? data : (Array.isArray(data?.roles) ? data.roles : [])
    return list.filter((r) => r && typeof r === 'object' && typeof r.cwd === 'string' && r.cwd !== '')
  } catch {
    return []
  }
}

const ROLES = loadRoles()

/** 会话 id → preset id（agent/created 绑定 persona 用）。 */
const ROLE_PRESETS = Object.fromEntries(ROLES.filter((r) => typeof r.sid === 'string').map((r) => [r.sid, r.preset]))

/** 会话 id → 岗位元信息（名称 + 职责 + 工作盘）。 */
const ROLE_META = Object.fromEntries(ROLES.filter((r) => typeof r.sid === 'string').map((r) => [r.sid, { name: r.name, role: r.role, cwd: r.cwd }]))

/** 工作盘 → 岗位元信息（含 preset）。会话 id 钉选外的稳定回落路径。 */
const META_BY_CWD = new Map(ROLES.map((r) => [normalizeCwd(r.cwd), { name: r.name, role: r.role, cwd: r.cwd, preset: r.preset, sid: r.sid }]))

/** 工作盘 → preset id（懒恢复组合 persona 用）。 */
const PRESET_BY_CWD = new Map(ROLES.map((r) => [normalizeCwd(r.cwd), r.preset]))

/** 岗位别名表：sid / preset / 名称 → 工作盘路径，供 send_to_agent 的 role 参数识别。 */
const ROLE_ALIASES = Object.fromEntries(
  ROLES.flatMap((r) => [
    ...(typeof r.sid === 'string' ? [[r.sid.toLowerCase(), r.cwd]] : []),
    ...(typeof r.preset === 'string' ? [[r.preset.toLowerCase(), r.cwd]] : []),
    ...(typeof r.name === 'string' && r.name !== '' ? [[r.name.toLowerCase(), r.cwd]] : []),
  ]),
)

/** 岗位简称：去掉「：」后的说明与括注，再按「／」把分段拼到 **≤12 字**。
 *  例：「核心调度：规格审阅／派单／最终拍板」→「核心调度」；
 *      「检索服务维护／部署」→「检索服务维护」；
 *      「前端 UI 负责人（可附带括注）」→「前端 UI 负责人」。 */
const SHORT_ROLE_MAX = 12

function shortRole(role) {
  const raw = String(role ?? '').trim()
  if (raw === '') return ''
  const head = raw
    .split(/[：:]/)[0]
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .trim()
  if (head.length <= SHORT_ROLE_MAX) return head
  const parts = head.split(/[／/]/).map((x) => x.trim()).filter((x) => x !== '')
  let out = ''
  for (const p of parts) {
    const cand = out === '' ? p : `${out}／${p}`
    if (cand.length > SHORT_ROLE_MAX) break
    out = cand
  }
  return out !== '' ? out : (parts[0] ?? head.slice(0, SHORT_ROLE_MAX))
}

/** cwd 归一化：大小写/斜杠/尾斜杠 统一，用于同盘匹配。 */
function normalizeCwd(p) {
  return String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** cwd → 岗位。同一工作盘上手开的窗口（如 main 盘的新会话）也算该岗，
 * 这样消息头不会再只显示 sessionId。 */
const ROLE_BY_CWD = new Map(
  ROLES.map((m) => [normalizeCwd(m.cwd), { name: m.name, role: m.role, cwd: m.cwd }]),
)

/**
 * 解析「谁在跟我说话」。三级回落：
 *   ① 注册岗（ROLE_META 命中）        → 傻大包（核心调度）
 *   ② 同盘手开窗口（cwd 命中工作盘）  → 傻大包（核心调度·新窗口）
 *   ③ 都没有                          → 未登记会话（session-xxxx）
 * 设计约束：消息头必须写人和岗位，不许只写 sessionId。
 */
function resolveAgentLabel(agentsApi, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId : ''
  const roster = ROLE_META[id]
  if (roster !== undefined) {
    const short = shortRole(roster.role)
    return { name: roster.name, role: short, label: short === '' ? roster.name : `${roster.name}（${short}）`, via: 'roster' }
  }
  let cwd
  try {
    cwd = agentsApi?.get?.(id)?.session?.header?.cwd
  } catch {
    cwd = undefined
  }
  const byCwd = typeof cwd === 'string' && cwd.length > 0 ? ROLE_BY_CWD.get(normalizeCwd(cwd)) : undefined
  if (byCwd !== undefined) {
    const short = shortRole(byCwd.role)
    return {
      name: byCwd.name,
      role: short,
      label: short === '' ? `${byCwd.name}·新窗口` : `${byCwd.name}（${short}·新窗口）`,
      via: 'cwd',
    }
  }
  return {
    name: id === '' ? null : id,
    role: null,
    label: id === '' ? '未登记会话' : `未登记会话（${id}）`,
    via: 'unknown',
  }
}

export { resolveAgentLabel, shortRole, normalizeCwd }

/** Config agents are created outside session/create, so they never get attached
 * to a workspace. Attach each role agent to the workspace whose path equals its
 * cwd, so it shows up in the Web sidebar under the right workspace. */
async function attachRoleWorkspace(ctx, agent) {
  const cwd = agent.session?.header?.cwd
  const known = ROLE_PRESETS[agent.id] !== undefined
    || (typeof cwd === 'string' && META_BY_CWD.has(normalizeCwd(cwd)))
  if (!known) return
  try {
    if (cwd === undefined) return
    const registry = ctx.workspaceRegistry
    const ws = await registry.resolveByPath(cwd)
    if (ws !== undefined) await ws.attachSession(agent.id)
  } catch {
    // workspace may not be registered yet; harmless, next startup retries.
  }
}

/** 会话 id / 工作盘 双路回落取 preset：id 钉选外（轮转、手开窗口）按 cwd 命中。 */
function presetForAgent(agent) {
  const byId = ROLE_PRESETS[agent.id]
  if (byId !== undefined) return byId
  const cwd = agent.session?.header?.cwd
  if (typeof cwd === 'string' && cwd.length > 0) return PRESET_BY_CWD.get(normalizeCwd(cwd))
  return undefined
}

/** Stable message source identifying the sending agent.
 * 设计约束：消息要看得出「是谁说的」，所以来源里带上已解析的显示名
 * （`senderLabel`），前端座位据此在气泡上方显示「来自 傻大包（核心调度）」。
 * 保留 `sender`（sessionId）作稳定标识，老读者不受影响。 */
function senderSource(senderId, senderLabel) {
  return {
    kind: 'user',
    label: 'agent-message',
    sender: senderId ?? 'unknown',
    ...(typeof senderLabel === 'string' && senderLabel !== '' ? { senderLabel } : {}),
  }
}

/** JSON response helper; the route owns its response. */
function respond(res, code, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.length),
  })
  res.end(body)
}

/** Only the local panel may call the destructive route. */
function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Read a small JSON request body. */
function readJsonBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

/** Drop the session from every workspace list, archive set and pin set. */
async function detachEverywhere(ctx, sessionId) {
  const registry = ctx.workspaceRegistry
  if (registry === undefined) return
  try {
    if (Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(sessionId)) {
      await registry.unarchiveSession(sessionId)
    }
  } catch {
    // archive bookkeeping is best-effort
  }
  try {
    if (Array.isArray(registry.pinnedSessionIds) && registry.pinnedSessionIds.includes(sessionId)) {
      await registry.unpinSession(sessionId)
    }
  } catch {
    // pin bookkeeping is best-effort
  }
  for (const workspace of registry.list()) {
    if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) continue
    try {
      await workspace.detachSession(sessionId)
    } catch {
      // the directory removal below is what matters
    }
  }
}

/** Placeholder text the cleared surface shows in place of the wiped history. */
const CLEAR_PLACEHOLDER = '（上下文已清空，此前对话不再参与推理）'

/**
 * Clear a live session's context without restarting anything.
 *
 * The agent derives every model request from the session surface, and a
 * `compaction` transaction may replace a range of that surface with one message.
 * Compaction normally asks a model for a summary; here the summary is empty, so
 * the model forgets everything and the conversation collapses to one notice —
 * immediately, in the same process, with no page reload.
 *
 * The log keeps the shadowed events (they are no longer reachable from the
 * surface). A failure at any step closes the bracket and rethrows so the caller
 * can fall back to the restart-and-truncate path.
 * @param ctx - plugin context carrying the agent registry.
 * @param sessionId - session whose surface should be replaced.
 * @returns the replacement event sequence, or a reason nothing was done.
 */
async function clearLiveSession(ctx, sessionId) {
  const agent = ctx.agents.get(sessionId)
  if (agent === undefined) return { cleared: false, reason: 'no live agent' }
  if (agent.status === 'running') return { cleared: false, reason: 'agent is running a turn' }
  const session = agent.session
  const allNodes = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : []
  if (allNodes.length === 0) return { cleared: false, reason: 'already empty' }
  // The surface head is the rendered system prompt; a compaction transaction
  // replaces conversation history behind it, never the head itself.
  const nodes = allNodes.filter((seq) => {
    try {
      return session.eventAt(seq)?.type !== 'system/message'
    } catch {
      return false
    }
  })
  if (nodes.length === 0) return { cleared: false, reason: 'only the system head is on the surface' }
  if (typeof nodes[0] !== 'number' || typeof nodes[nodes.length - 1] !== 'number') {
    return { cleared: false, reason: 'unexpected surface shape' }
  }
  const start = nodes[0]
  const end = nodes[nodes.length - 1]
  const compactionId = `context-clear-${Date.now()}`
  let startEvent
  try {
    startEvent = session.append('compaction/start', { compactionId, turn: null })
    const summaryEvent = session.append('compaction/summary', {
      compactionId,
      summary: CLEAR_PLACEHOLDER,
      shadowedRange: { start, end },
      shadowedSeqs: nodes,
      shadowedTokenCount: 0,
      provider: 'dsh-agent-message',
      model: 'none',
    })
    const message = createUserMessage({
      content: [{ type: 'text', text: CLEAR_PLACEHOLDER }],
      source: { kind: 'compact-checkpoint', compactionId },
    })
    const replaced = session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...nodes],
    })
    session.append('compaction/end', { compactionId, turn: null })
    return { cleared: true, seq: replaced.seq, shadowed: nodes.length, start, end }
  } catch (error) {
    // Never leave an open compaction bracket behind: close it, then let the
    // caller fall back to the restart path.
    try {
      if (startEvent !== undefined) {
        session.append('compaction/end', { compactionId, turn: null, error: String(error?.message ?? error) })
      }
    } catch {
      // best effort
    }
    // Durable note: the panel log is truncated on every supervised restart.
    try {
      appendFileSync(join(dshHome(), 'agent-message.log'),
        `${new Date().toISOString()} instant clear failed: ${String(error?.stack ?? error)}\n`)
    } catch {
      // diagnostics are optional
    }
    return { cleared: false, reason: String(error?.message ?? error) }
  }
}

/* ═══════════════════════════════════════════════════════════════════════
 * 清空上下文三选项闭环
 *   轻量保存 / 重点保存 → 同一 session 自发一轮真实保存回合（write_note(daily)
 *   + 覆盖 HANDOFF.md）→ 核验通过才 session/reset 清空。
 *   恢复上下文由系统自动注入（AGENTS/SOUL/HANDOFF/任务板快照）
 *   → 清空后不再注入恢复通知；HANDOFF.md 第一行必须原样带置顶句。
 *   清空后自动发一句激活指令起一轮 → 会话非空壳（turns≥1），
 *   dispatch 可解析 ACTIVE，不再需要用户手工再说一句激活。
 *   保存失败/超时 → 不清空、报错可重试；退出 = 不动。
 * ═══════════════════════════════════════════════════════════════════════ */
/** 保存回合超时（毫秒）：超时视为保存失败 → 不清空、可重试。 */
const SAVE_TURN_TIMEOUT_MS = 180000

/** 重点保存 HANDOFF 六块必含标题。 */
const HEAVY_BLOCKS = ['本轮任务项目', '进度', '任务节点', '关键决策', '用户授权原话', '别做什么']

/** HANDOFF.md 第一行固定置顶句：新窗口第一次阅读，未收派单前禁止自主执行任务，看完待命。
 *  saveAndClear 校验首行必须原样等于本句（缺则保存未完成、不清空）；每次保存回合都要带。 */
const HANDOFF_TOP_LINE = '> 🔴 新窗口置顶：第一次阅读本文件；未收到派单前禁止自主执行任何任务，看完输出当前任务看板进度摘要，然后待命。'

/** 清空后自动激活消息：只负责起一轮（turn），让会话脱离空壳（turns≥1）。
 *  上下文（AGENTS/SOUL/HANDOFF）与任务板快照由系统在下一轮自动注入，本条不需要再说恢复词。 */
const AUTO_ACTIVATE_TEXT = '【自动激活】上下文已清空。按 AGENTS.md 第十八条：直接使用已注入的任务板快照，不要调用 list_tasks；输出当前任务看板进度摘要后待命，不要执行其它任务。'

/** 保存回合提示词：同一 session 内自动发起的一轮真实 agent 回合。 */
const SAVE_PROMPTS = {
  light: [
    '【清空上下文前保存 · 轻量】',
    '本次是系统在清空上下文前自动发起的保存回合。请只做下面两件事，不要做其它事情：',
    '1. 调用 write_note(kind="daily", content=...)：用你自己的上下文写本轮工作总结（做了什么／进度／踩坑／失误）。',
    '2. 用文件写入工具整份覆盖写工作盘根目录的 HANDOFF.md（覆盖，不追加），不超过 300 字（不含空白）。',
    `   HANDOFF.md 第一行固定原样写：${HANDOFF_TOP_LINE}（不得删改）；其后四块：做了什么／断在哪／下次第一步／别做什么。`,
    '完成后简短回复「保存完成」。',
  ].join('\n'),
  heavy: [
    '【清空上下文前保存 · 重点】',
    '本次是系统在清空上下文前自动发起的保存回合。请只做下面两件事，不要做其它事情：',
    '1. 调用 write_note(kind="daily", content=...)：用你自己的上下文写本轮工作总结。',
    `2. 用文件写入工具整份覆盖写工作盘根目录的 HANDOFF.md（覆盖，不追加），第一行固定原样写：${HANDOFF_TOP_LINE}（不得删改）；不限字数，必须含以下六块（标题原样保留）：`,
    '【本轮任务项目】taskId＋名称',
    '【进度】已提交／待验收／被打回／待重启…',
    '【任务节点】下一步第一步、卡点阻塞、等谁',
    '【关键决策】口径／裁定＋放弃方向及原因',
    '【用户授权原话】原句照抄',
    '【别做什么】踩过的坑、不能再走的路',
    '完成后简短回复「保存完成」。',
  ].join('\n'),
}

/** HANDOFF.md 快照（存在性／mtime／size／内容）。 */
function snapshotHandoff(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return { path: null, exists: false }
  const p = join(cwd, 'HANDOFF.md')
  try {
    const st = statSync(p)
    return { path: p, exists: true, mtimeMs: st.mtimeMs, size: st.size, content: readFileSync(p, 'utf8') }
  } catch {
    return { path: p, exists: false }
  }
}

/** dsh-notes.db 中 daily 笔记的（最新 updated_at, 条数）快照，供 write_note 成功核验。 */
function snapshotDailyNotes(home) {
  try {
    const p = join(home, 'dsh-notes.db')
    if (!existsSync(p)) return { ok: false, error: 'dsh-notes.db 不存在' }
    const db = new DatabaseSync(p, { readOnly: true })
    try {
      const row = db.prepare("SELECT MAX(updated_at) AS latest, COUNT(*) AS n FROM notes WHERE kind='daily'").get()
      return { ok: true, latest: String(row?.latest ?? ''), n: Number(row?.n ?? 0) }
    } finally {
      try { db.close() } catch { /* best effort */ }
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/** 在同一 session 内发起一轮真实的保存回合，等它 turn/end。 */
function runSaveTurn(ctx, agent, sessionId, text, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    let off
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { if (typeof off === 'function') off() } catch { /* best effort */ }
      resolve(value)
    }
    const timer = setTimeout(() => { finish({ timedOut: true }) }, timeoutMs)
    off = ctx.on('session/event', (session, event) => {
      if (session?.id !== sessionId) return
      if (event?.type !== 'turn/end') return
      finish({ reasonKind: event.data?.reason?.kind, reason: event.data?.reason })
    }, { global: true })
    try {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    } catch (error) {
      finish({ sendError: String(error?.message ?? error) })
    }
  })
}

/** 清空完成后自动发一句激活（起一个真实 turn → 会话不再是空壳，dispatch 可解析 ACTIVE）。 */
async function activateAfterReset(ctx, controller, sessionId) {
  try {
    let restored = ctx.agents.get(sessionId)
    if (restored === undefined && controller !== undefined && typeof controller.resolveAgent === 'function') {
      const found = await controller.resolveAgent(sessionId)
      if (found && found.agent !== undefined) restored = found.agent
    }
    if (restored === undefined) throw new Error('reset 后找不到 live agent')
    restored.followup(createUserMessage({ content: [{ type: 'text', text: AUTO_ACTIVATE_TEXT }], source: { kind: 'user' } }))
    return { activated: true }
  } catch (error) {
    return { activated: false, error: String(error?.message ?? error) }
  }
}

/** 每会话在途锁：同一会话同时只允许一个保存-清空请求。 */
const sessionOpsInFlight = new Set()

/**
 * 保存回合 → 核验 write_note(daily) + 覆盖 HANDOFF（首行置顶句）→ reset 清空（不再注入恢复提示）。
 * 只有核验全部通过才清空；失败/超时保持原上下文不动。
 */
async function saveAndClear(ctx, sessionId, mode, home) {
  const controller = ctx.get('sessionController')
  let agent = ctx.agents.get(sessionId)
  if (agent === undefined && controller !== undefined && typeof controller.resolveAgent === 'function') {
    try {
      const found = await controller.resolveAgent(sessionId)
      if (found && found.agent !== undefined) agent = found.agent
    } catch { /* fall through */ }
  }
  if (agent === undefined) {
    return { ok: false, status: 409, code: 'not-live', error: '会话无法激活（找不到 live agent），上下文未清空' }
  }
  if (agent.status === 'running') {
    return { ok: false, status: 409, code: 'running', error: '该会话正在运行中，请等待本轮结束再清空上下文' }
  }
  const cwd = agent.session?.header?.cwd
  const handoffBefore = snapshotHandoff(cwd)
  if (!handoffBefore.path) {
    return { ok: false, status: 500, error: '无法确定会话工作盘（cwd 缺失），上下文未清空' }
  }
  const notesBefore = snapshotDailyNotes(home)
  const outcome = await runSaveTurn(ctx, agent, sessionId, SAVE_PROMPTS[mode], SAVE_TURN_TIMEOUT_MS)
  if (outcome.timedOut) {
    try { agent.cancel({ kind: 'user' }, { keepInbox: true }) } catch { /* best effort */ }
    return { ok: false, status: 504, code: 'save-timeout', error: `保存回合超时（${Math.round(SAVE_TURN_TIMEOUT_MS / 1000)}s），上下文未清空，可重试` }
  }
  if (outcome.sendError) {
    return { ok: false, status: 500, code: 'save-send', error: `保存回合发起失败：${outcome.sendError}；上下文未清空，可重试` }
  }
  if (outcome.reasonKind !== 'completed') {
    return { ok: false, status: 500, code: 'save-failed', error: `保存回合未正常完成（${String(outcome.reasonKind ?? 'unknown')}），上下文未清空，可重试` }
  }
  const problems = []
  const warnings = []
  const handoffAfter = snapshotHandoff(cwd)
  if (!handoffAfter.exists) {
    problems.push('HANDOFF.md 不存在')
  } else {
    const changed = !handoffBefore.exists
      || handoffAfter.mtimeMs !== handoffBefore.mtimeMs
      || handoffAfter.size !== handoffBefore.size
    if (!changed) problems.push('HANDOFF.md 未被覆盖写')
    const content = handoffAfter.content.trim()
    if (content === '') problems.push('HANDOFF.md 为空')
    const firstLine = content.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? ''
    if (firstLine !== HANDOFF_TOP_LINE) {
      problems.push('HANDOFF.md 第一行缺置顶句（新窗口第一次阅读／未收派单前禁止自主执行任务／看完待命）')
    }
    if (mode === 'light') {
      const n = content.replace(/\s+/g, '').length
      if (n > 300) {
        // 超字数只降级为 warning，不阻断清空；HANDOFF 正文原样保留，不静默截断。
        const warn = `轻量 HANDOFF 超字数（${n} > 300 非空白字符），已降级为 warning，不阻断清空（正文未截断）`
        warnings.push(warn)
        try { ctx.logger?.warn?.(`dsh-agent-message: ${warn}`) } catch { /* 日志可选 */ }
      }
    } else if (content !== '') {
      for (const block of HEAVY_BLOCKS) {
        if (!content.includes(block)) problems.push(`重点 HANDOFF 缺块「${block}」`)
      }
    }
  }
  const notesAfter = snapshotDailyNotes(home)
  if (!notesBefore.ok || !notesAfter.ok) {
    problems.push(`无法核验 write_note（${notesBefore.error ?? notesAfter.error ?? 'dsh-notes.db 读取失败'}）`)
  } else if (!(notesAfter.latest > notesBefore.latest || notesAfter.n > notesBefore.n)) {
    problems.push('write_note(daily) 未写入／未追加到 dsh-notes.db')
  }
  if (problems.length > 0) {
    return { ok: false, status: 500, code: 'save-unverified', error: `保存未完成，上下文未清空，可重试：${problems.join('；')}`, warnings }
  }
  // 保存已核验通过 → 清空（与旧 clear 同一 session/reset 路径）。
  if (controller === undefined) {
    return { ok: false, status: 500, error: 'sessionController 不可用，上下文未清空（保存已完成，可重试）', warnings }
  }
  try {
    await controller.reset({ sessionId })
  } catch (error) {
    await appendPendingOp(home, { action: 'clear', sessionId, requestedAt: new Date().toISOString() })
    scheduleHostExit()
    return { ok: true, payload: { ok: true, restart: true, saved: true, message: `保存已成功；清空降级为重启方式：${String(error?.message ?? error)}`, ...(warnings.length ? { warnings } : {}) } }
  }
  // 清空完成：恢复上下文由系统注入，原「自动恢复」通知已废止；自动发一句激活，让会话脱离空壳。
  const activation = await activateAfterReset(ctx, controller, sessionId)
  return {
    ok: true,
    payload: {
      ok: true,
      reset: true,
      saved: true,
      autoActivated: activation.activated,
      ...(activation.activated ? {} : { autoActivateError: activation.error }),
      ...(warnings.length ? { warnings } : {}),
      message: '上下文已清空',
    },
  }
}

/** Default home; run.mjs exports DSH_HOME for every panel launch. */
function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** 懒恢复超时：boot 恢复是后台并发进行的，目标尚未发布进注册表时给一次短窗口挂载。 */
const LAZY_RESUME_TIMEOUT_MS = 12_000

/**
 * 懒挂载兜底（TARGET_NO_LIVE_AGENT 的第二道闸）。
 * 背景：boot 时集群恢复在后台并发跑，配置 agent 尚未 publish 进内存注册表时，
 * 插件侧裸查 `ctx.agents.get(id)` 会落空；网页打开走 session-controller 的懒恢复，
 * 插件侧原先没有这条路径。这里在投递前对「闸门已放行的在役真窗口」补一次 resume：
 * 注册表里没有 → 按会话 id 冷加载并组合 preset，挂上后再投；仍失败才落锁报错。
 * 闸门已保证：sid 在磁盘真实存在、非空壳、归属岗位一致，故不会拉起新壳。
 * @returns true 表示恢复后注册表已能查到该 agent（调用方需重新 get）。
 */
async function lazyResumeAgent(ctx, targetId, roleKey) {
  const registry = ctx.agents
  if (registry === undefined || typeof registry.resume !== 'function') return false
  const meta = [...META_BY_CWD.values()].find(
    (m) => m !== undefined && normalizeCwd(m.cwd) === roleKey,
  )
  const preset = meta?.preset ?? ROLE_PRESETS[targetId]
  const presets = ctx.get('agentPresets')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LAZY_RESUME_TIMEOUT_MS)
  try {
    await registry.resume({
      resumeSessionId: targetId,
      agentOptions: {},
      signal: controller.signal,
      setup: async (agentCtx) => {
        installModelSelection(agentCtx)
        if (preset !== undefined && presets !== undefined) {
          try { await presets.mount(agentCtx, preset) } catch { /* 已组合则忽略 */ }
        }
      },
    })
    return true
  } catch (error) {
    try {
      appendFileSync(join(dshHome(), 'agent-message.log'),
        `${new Date().toISOString()} lazy resume ${targetId} (${roleKey}) failed: ${String(error?.stack ?? error)}\n`)
    } catch { /* 诊断可选 */ }
    return false
  } finally {
    clearTimeout(timer)
  }
}

export function apply(ctx) {
  // Bind each configured role agent to its专属 preset (persona = role system prompt).
  // select() only works before the session's first turn; do it on agent/created.
  // 面板重启后会话已开过轮（lastTurn>0），select() 会抛
  // agent-preset/locked，导致 persona/工具整层丢失。此时改用 mount() 把同一
  // preset 重新挂载到新建的 agent ctx 上（不写 agent-preset/selected 事件，
  // 因为会话头里记录的 preset 没变，只是恢复组合）。
  ctx.on('agent/created', async ({ agent }) => {
    const preset = presetForAgent(agent)
    if (preset === undefined) return
    const presets = ctx.get('agentPresets')
    if (presets === undefined) return
    try {
      await presets.select(agent, preset)
    } catch {
      // locked（会话已开过轮）或 preset 未就绪：尝试按原 preset 恢复组合。
      try {
        if (presets.composedPreset(agent.ctx) === undefined) {
          await presets.mount(agent.ctx, preset)
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-agent-message: 恢复 preset "${preset}" 失败：${String(error)}`)
      }
    }
    await attachRoleWorkspace(ctx, agent)
  })

  // Config agents are created during startup, before this plugin's event listener
  // can see them. After the host settles: 恢复缺失的 preset 组合 + 挂工作区。
  setTimeout(async () => {
    const presets = ctx.get('agentPresets')
    for (const agent of ctx.agents.list()) {
      const preset = presetForAgent(agent)
      if (preset === undefined) continue
      try {
        if (presets !== undefined && presets.composedPreset(agent.ctx) === undefined) {
          await presets.mount(agent.ctx, preset)
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-agent-message: 启动期恢复 preset "${preset}" 失败：${String(error)}`)
      }
      await attachRoleWorkspace(ctx, agent)
    }
  }, 3000)

  ctx.tools.register(defineTool({
    name: 'send_to_agent',
    description:
      '目标只能来自 dispatch.cjs 的 ACTIVE 或 ticket；禁止手写 sessionId、禁止 *-session 逻辑名；被拒时按错误提示上报，不要换 id 重试。'
      + 'Send a message to another configured agent: run `' + DISPATCH_CMD + ' <role>` for the ACTIVE sessionId, '
      + 'or `dispatch.cjs <role> --issue-ticket` for a 60s ticket. The target receives it in its inbox and immediately runs a turn to respond. '
      + 'A roster logical name (*-session) must never be used: the host then creates a fresh session under that id and pushes the '
      + 'user\'s current window aside.',
    parameters: {
      sessionId: {
        type: 'string',
        description: 'ACTIVE sessionId printed by dispatch.cjs — a real session UUID (e.g. session-8cd28fe5-…). '
          + 'Never a roster logical name such as <role>-session.',
      },
      role: {
        type: 'string',
        description: '声明的目标岗位（工作盘路径 / preset / 名称）。不填则按会话所在工作盘判定；'
          + '填了就必须与 sessionId 的归属一致，用来抓「手填别岗位 UUID」。',
      },
      ticket: {
        type: 'string',
        description: '`dispatch.cjs <岗位> --issue-ticket` 签发的 ticket（60s 内有效）。带 ticket 时只认 ticket 内 sid。',
      },
      text: {
        type: 'string',
        required: true,
        description: 'The message content to deliver to the target agent.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const home = dshHome()
      const text = args.text
      if (typeof text !== 'string' || text.trim() === '') {
        throw new Error('send_to_agent: text must be a non-empty string')
      }
      const senderId = exec?.agent?.id
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId : ''
      const ticket = typeof args.ticket === 'string' ? args.ticket : ''
      const role = typeof args.role === 'string' ? args.role : ''

      // ── 目标判定（ticket → 逻辑名 → 白名单 → ACTIVE → 失败锁定）──
      // 全部口径在 lib/deliver.js + lib/target-guard.cjs，与 dispatch.cjs 共用同一份。
      const gate = evaluateTarget({ home, sessionId, ticket, role, aliases: ROLE_ALIASES })
      const targetId = gate.sid

      let target = ctx.agents.get(targetId)
      if (target === undefined) {
        // 注册表查不到：先按在役真窗口懒恢复挂载一次（boot 并发恢复尚未 publish 的情形）。
        const resumed = await lazyResumeAgent(ctx, targetId, gate.roleKey)
        if (resumed) target = ctx.agents.get(targetId)
      }
      if (target === undefined) {
        // 投递失败 → 该岗位锁定在本次失败 sid（无时间窗）：换 id 必须走 dispatch.cjs 重新解析。
        targetGuard.writeLock(home, gate.roleKey, targetId, 'TARGET_NO_LIVE_AGENT')
        const error = new Error(
          `send_to_agent: no live agent for sessionId "${targetId}". `
          + 'Call list_agents to see available sessionIds.'
          + `\n[TARGET_NO_LIVE_AGENT] 已试 1 次，禁止换 id 重试。当前 ACTIVE 解析：岗位 ${gate.roleName} → ${targetId}（via ${gate.via}）。`
          + `请 \`${DISPATCH_CMD} ${gate.roleName}\` 复核 ACTIVE 后报调度岗，不得自行换 id。`,
        )
        error.code = 'TARGET_NO_LIVE_AGENT'
        throw error
      }
      // 忙态闸门（设计约束）：对方非 idle 一律拒发，
      // 消息不进 inbox。拒发是提醒不是故障——先 list_agents 看谁空闲，记为待发，
      // 等对方空闲再发一次；不许连续重试轰炸。
      // Agent.status 是字符串 'idle' | 'running'（不是对象），maintenance 也归 idle。
      if (target.status === 'running') {
        const targetLabel = resolveAgentLabel(ctx.agents, targetId).label
        let idleNames = []
        try {
          idleNames = ctx.agents.list()
            .filter((agent) => agent.id !== targetId && agent.status !== 'running')
            .map((agent) => resolveAgentLabel(ctx.agents, agent.id).label)
        } catch {
          // 空闲清单是附加信息，取不到不影响拒绝
        }
        targetGuard.writeLock(home, gate.roleKey, targetId, 'TARGET_BUSY')
        const error = new Error(
          `send_to_agent: 目标「${targetLabel}」正在工作（status=running），消息未发送。`
          + '这是刻意闸门，不是故障：先 list_agents 确认谁空闲，把它记为「待发」，等对方空闲再发一次；'
          + '🚫 禁止连续重试（同一任务最多 3 次）。'
          + (idleNames.length > 0 ? ` 当前空闲：${idleNames.join('、')}。` : '')
          + `\n[TARGET_BUSY] 岗位 ${gate.roleName} 已锁定在本次失败目标：只能等它空闲后重投同一 id，换 id 须 dispatch.cjs 重新解析。`,
        )
        error.code = 'TARGET_BUSY'
        throw error
      }
      const senderLabel = resolveAgentLabel(ctx.agents, senderId).label
      const body = `【同事消息 · 来自${senderLabel}】\n${text}`
      const message = createUserMessage({
        content: [{ type: 'text', text: body }],
        source: senderSource(senderId, senderLabel),
      })
      try {
        target.followup(message)
      } catch (error) {
        targetGuard.writeLock(home, gate.roleKey, targetId, 'TARGET_DELIVERY_FAILED')
        throw error
      }
      // 送达成立 → 解除该岗位的失败锁定。
      targetGuard.clearLock(home, gate.roleKey)
      return {
        ok: true,
        from: senderId ?? null,
        to: targetId,
        accepted: true,
        targetRunning: false,
        role: gate.roleName,
        via: gate.via,
        ...(gate.notes.length > 0 ? { notes: gate.notes } : {}),
        delivery: 'delivered：对方空闲，已立即唤醒处理。',
        standby: '本回合到此为止：立即结束、不要再调用任何工具，等回执唤醒；禁止轮询/催问。',
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'list_agents',
    description:
      'List every configured teammate: sessionId, Chinese name, role, working directory and running status. '
      + '只用于「看谁在线、谁忙」：这里的 sessionId 不一定是投递目标。跨岗投递的目标只能取 '
      + '`' + DISPATCH_CMD + ' <role>` 输出的 ACTIVE（或它签发的 ticket）；'
      + 'targetable=true 的那一行才是该岗当前 ACTIVE。',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute() {
      const items = []
      let rows = new Map()
      try { rows = targetGuard.resolveRoles(dshHome()) } catch { /* 解析不到就全标 false */ }
      try {
        for (const agent of ctx.agents.list()) {
          const cwd0 = agent.session?.header?.cwd
          const meta = ROLE_META[agent.id]
            ?? (typeof cwd0 === 'string' && cwd0.length > 0 ? META_BY_CWD.get(normalizeCwd(cwd0)) : undefined)
          const resolved = resolveAgentLabel(ctx.agents, agent.id)
          const cwd = cwd0 ?? meta?.cwd ?? null
          const key = typeof cwd === 'string' && cwd !== '' ? targetGuard.normalizePath(cwd) : ''
          const row = rows.get(key)
          const activeId = row && row.active ? row.active.sid : null
          items.push({
            sessionId: agent.id,
            name: resolved.name,
            role: meta?.role ?? resolved.role,
            preset: presetForAgent(agent) ?? null,
            cwd,
            label: resolved.label,
            resolved_via: resolved.via,
            running: agent.status === 'running',
            status: agent.status,
            activeSessionId: activeId,
            targetable: activeId !== null && activeId === agent.id,
          })
        }
      } catch {
        // best-effort: return whatever was collected
      }
      return { ok: true, agents: items }
    },
  }))

  // Session context-menu actions. A live agent holds its log file open, so the
  // operation is deferred to the post-shutdown runner; a cold session can be
  // handled in place.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: OPS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        respond(res, 405, { ok: false, error: 'only POST is supported' })
        return
      }
      if (!isLoopback(req)) {
        respond(res, 403, { ok: false, error: 'local panel only' })
        return
      }
      if (req.headers[OPS_HEADER] !== '1') {
        respond(res, 403, { ok: false, error: `missing ${OPS_HEADER} header` })
        return
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        respond(res, 400, { ok: false, error: String(error?.message ?? error) })
        return
      }
      const action = body.action
      const sessionId = body.sessionId
      if (action !== 'clear' && action !== 'delete' && action !== 'state') {
        respond(res, 400, { ok: false, error: 'action must be clear, delete or state' })
        return
      }
      if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
        respond(res, 400, { ok: false, error: 'invalid sessionId' })
        return
      }

      const home = dshHome()
      const live = ctx.agents.get(sessionId) !== undefined

      // 清空上下文三选项：三选项只在会话空闲时弹（turn 中不弹）。
      if (action === 'state') {
        const agent = ctx.agents.get(sessionId)
        respond(res, 200, { ok: true, live: agent !== undefined, running: agent !== undefined && agent.status === 'running' })
        return
      }

      // 「清空上下文」走 session/reset：dispose 该会话的 agent、把持久化日志
      // 截回 header 帧、再 resume 出一个空白 agent。全程零重启、零刷新。
      if (action === 'clear') {
        const saveMode = body.mode === 'light' || body.mode === 'heavy' ? body.mode : ''
        if (saveMode !== '') {
          // 保存回合（同一 session 真实回合）→ 核验 write_note + HANDOFF → 才清空（恢复提示已废止）。
          if (sessionOpsInFlight.has(sessionId)) {
            respond(res, 409, { ok: false, error: '该会话正在保存/清空中，请稍候' })
            return
          }
          sessionOpsInFlight.add(sessionId)
          try {
            const result = await saveAndClear(ctx, sessionId, saveMode, home)
            if (result.ok) {
              respond(res, 200, result.payload)
            } else {
              respond(res, result.status ?? 500, {
                ok: false,
                error: result.error,
                ...(result.code === undefined ? {} : { code: result.code }),
                ...(Array.isArray(result.warnings) && result.warnings.length ? { warnings: result.warnings } : {}),
              })
            }
          } finally {
            sessionOpsInFlight.delete(sessionId)
          }
          return
        }
        try {
          const controller = ctx.get('sessionController')
          if (controller === undefined) throw new Error('sessionController 不可用')
          await controller.reset({ sessionId })
          const activation = await activateAfterReset(ctx, controller, sessionId)
          respond(res, 200, {
            ok: true,
            reset: true,
            autoActivated: activation.activated,
            ...(activation.activated ? {} : { autoActivateError: activation.error }),
            message: '上下文已清空',
          })
        } catch (error) {
          // reset 失败时回退到「写待办 + 重启」旧路径，清空仍可用。
          // 串行追加 + 单飞退出（多窗并发不再互相覆盖任务、不再抢 exit）。
          await appendPendingOp(home, {
            action: 'clear',
            sessionId,
            requestedAt: new Date().toISOString(),
          })
          respond(res, 200, {
            ok: true,
            restart: true,
            message: `清空降级为重启方式：${String(error?.message ?? error)}`,
          })
          scheduleHostExit()
        }
        return
      }

      // 「删除会话」秒删：先 dispose 释放写句柄，再删目录 + 清引用，不重启。
      try {
        if (live) {
          const agentLoop = ctx.get('agentLoop')
          if (agentLoop !== undefined) await agentLoop.disposeAgent(sessionId)
        }
        await detachEverywhere(ctx, sessionId)
        const result = deleteSessionData(home, sessionId)
        respond(res, 200, { ok: true, restart: false, result })
      } catch (error) {
        respond(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    },
  }), 'dsh-agent-message: session ops route')
}
