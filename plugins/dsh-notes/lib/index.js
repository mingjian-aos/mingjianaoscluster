/**
 * dsh-notes — per-role memory notes with a shared read surface.
 *
 * Two write modes:
 *   daily          ONE note per agent per calendar day. Re-writing the same day
 *                  APPENDS to that day's note (with a timestamp marker), never
 *                  creates a second note. Written only when the human says so;
 *                  content comes from the agent's OWN context, not from any
 *                  task board / 台账. Used as the baseline after context reset.
 *   rootcause /    Standard one-shot archives. Gabriel writes these when a
 *   acceptance     root-cause or acceptance task finishes — no human prompt.
 *
 * Reads (all via function calling, never injected into system prompt):
 *   get_latest(kind?, agentId?)      最近一条（不按日历过滤，停一周也读得回）
 *   list_notes(kind?, agentId?, n?)  按需翻历史，有界
 *   search_notes(query, kind?)       全文搜，有界
 *
 * Storage: node:sqlite WAL (single file, multi-process safe).
 *   agent_id 自动取 exec.agent.id → 写入按岗隔离；读取默认自己、可指定跨岗。
 *
 * Note on optional params: DSH's defineTool requires that `required`, when
 * present, MUST be true. Optional params simply OMIT the field (learned the
 * hard way — `required: false` silently killed the whole plugin once).
 */

import { mkdirSync, appendFileSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-notes'
export const inject = ['agents', 'tools']

const dshHome = () => process.env.DSH_HOME ?? join(homedir(), '.dsh')
const dbPath = () => join(dshHome(), 'dsh-notes.db')

const KINDS = ['daily', 'rootcause', 'acceptance']
const now = () => new Date().toISOString()
const genId = () => `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`

/** Local calendar date (not UTC — UTC would mislabel 00:00-08:00 CST as yesterday). */
function localDate() {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS notes (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK(kind IN ('daily','rootcause','acceptance')),
  note_date  TEXT NOT NULL,
  title      TEXT,
  content    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_agent_kind_date ON notes(agent_id, kind, note_date DESC);
CREATE INDEX IF NOT EXISTS idx_notes_kind_date       ON notes(kind, note_date DESC);
`

const ROW = 'id, agent_id, kind, note_date, title, content, created_at, updated_at'

let db = null
function getDb() {
  if (db === null) {
    mkdirSync(dirname(dbPath()), { recursive: true })
    db = new DatabaseSync(dbPath())
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA busy_timeout = 5000;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec(SCHEMA)
  }
  return db
}

const ROLES = ['main', 'tianshi', 'emo', 'sadan', 'mijiake', 'lafeier', 'jiabailie', 'athena']

/** 从工作区目录名取岗位（<cluster>/mijiake → mijiake），命中白名单才认 */
function roleOfCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return ''
  const base = cwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || ''
  return ROLES.includes(base) ? base : ''
}

/** 从会话 id 取岗位（mijiake-dev-session / mijiake-qa-session → mijiake）；随机 session-<uuid> 不认 */
function roleOfSessionId(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  const m = raw.match(/^([a-z]+)(?:-[a-z0-9]+)*-session$/i) || raw.match(/^([a-z]+)$/i)
  if (m) {
    const r = m[1].toLowerCase()
    if (ROLES.includes(r)) return r
  }
  return ''
}

/**
 * 工作区注册表兜底：工具运行时 agent 不带 cwd 时（实测 exec.agent.cwd 为空），
 * 用 .dsh/storages/workspace.json 把会话 id 映射回它所属的工作区，从而得到岗位。
 * 该文件由面板维护，新建会话一进工作区就会被登记；按 mtime 缓存，改动即刷新。
 */
let wsCache = { mtimeMs: 0, map: new Map() }

function roleOfRegistry(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return ''
  try {
    const p = join(dshHome(), 'storages', 'workspace.json')
    const st = statSync(p)
    if (st.mtimeMs !== wsCache.mtimeMs) {
      const j = JSON.parse(readFileSync(p, 'utf8'))
      const map = new Map()
      for (const ws of Object.values(j?.tables?.workspaces ?? {})) {
        const role = roleOfCwd(ws?.path ?? '')
        if (!role) continue
        for (const sid of ws.sessionIds ?? []) map.set(String(sid), role)
      }
      wsCache = { mtimeMs: st.mtimeMs, map }
    }
    return wsCache.map.get(sessionId) || ''
  } catch {
    return ''
  }
}

/** 探测日志：确认身份是从哪一层解析出来的（只记键名与来源，不记正文） */
function probeIdentity(exec, raw, cwd, source) {
  try {
    const dir = join(dshHome(), 'logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'notes-identity.log'), JSON.stringify({
      ts: now(),
      v: 3,
      agentId: raw,
      source,
      cwdOk: typeof cwd === 'string' && cwd !== '',
      cwd,
      execKeys: exec && typeof exec === 'object' ? Object.keys(exec) : [],
      agentKeys: exec?.agent && typeof exec.agent === 'object' ? Object.keys(exec.agent) : [],
    }) + '\n')
  } catch { /* 探测失败绝不影响主流程 */ }
}

/**
 * 身份 = 工作区（稳定），不是会话（易变）。
 * 顺序：agent.cwd（实测为空）→ workspace.json 注册表 → 会话 id 归一化 → 原值兜底。
 * 旧的 session 形态 id 在读取侧有 legacy 兼容（见 get_latest）。
 */
export function currentAgentId(exec) {
  const raw = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''
  const cwd = exec?.agent?.cwd ?? exec?.cwd ?? exec?.agent?.meta?.cwd
    ?? exec?.agent?.session?.header?.cwd ?? exec?.agent?.session?.meta?.cwd ?? ''
  let role = roleOfCwd(cwd)
  let source = role ? 'cwd' : ''
  if (!role) { role = roleOfRegistry(raw); if (role) source = 'registry' }
  if (!role) { role = roleOfSessionId(raw); if (role) source = 'sessionId' }
  if (!role) source = 'raw'
  probeIdentity(exec, raw, cwd, source)
  return role ? `ws-${role}` : (raw || 'unknown')
}

/** 显式传进来的 agentId 也归一化到工作区键：main-core-session / session-<uuid> 都能落到 ws-<岗位> */
function resolveId(raw) {
  const s = String(raw).trim()
  if (s === '' || s.startsWith('ws-')) return s
  const role = roleOfRegistry(s) || roleOfSessionId(s)
  return role ? `ws-${role}` : s
}

function checkKind(kind) {
  if (!KINDS.includes(kind)) {
    throw new Error(`dsh-notes: kind 必须是 ${KINDS.join('/')}，收到 ${kind}`)
  }
}

function resolveLimit(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 20
  return Math.min(Math.floor(n), 50)
}

export function apply(ctx) {
  getDb()

  ctx.tools.register(defineTool({
    name: 'write_note',
    description:
      '写一条岗位记忆笔记。kind=daily 是每日工作总结：一天一份，同一天再写会【追加】到当天那份（不会新建第二份），'
      + '只有人类明确通知「写工作总结」时才调用，内容用你【自己的上下文】写——做了什么任务、进度做到哪、踩了什么坑、犯了什么错，'
      + '不要去查台账或任务板抄写。kind=rootcause（根因分析报告）/ acceptance（验收报告）是一次性存档，'
      + '验收岗做完对应任务后直接写、不用等人催。写入自动归属到当前 agent，无需传 agentId。',
    parameters: {
      kind: { type: 'string', required: true, description: 'daily（每日总结，同日追加）/ rootcause（根因分析）/ acceptance（验收报告）。' },
      content: { type: 'string', required: true, description: '笔记正文。daily 建议四块：【任务】做了什么 /【进度】做到哪 /【踩坑】踩了什么坑 /【失误】犯了什么错。' },
      title: { type: 'string', description: '可选标题。daily 可省略（自动用日期作标题）。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      checkKind(args.kind)
      if (typeof args.content !== 'string' || args.content.trim() === '') {
        throw new Error('write_note: content 必须是非空字符串')
      }
      const agent = currentAgentId(exec)
      const kind = args.kind
      const date = localDate()
      const ts = now()
      const title = typeof args.title === 'string' && args.title.trim() !== ''
        ? args.title.trim()
        : (kind === 'daily' ? `${date} 工作总结` : null)

      if (kind === 'daily') {
        // One note per agent per day. read-modify-write with CAS retry so two
        // concurrent writers can't lose an append.
        for (let attempt = 0; attempt < 5; attempt++) {
          const existing = getDb().prepare(
            `SELECT ${ROW} FROM notes WHERE agent_id = ? AND kind = 'daily' AND note_date = ?`
          ).get(agent, date)
          if (existing === undefined) {
            const note = { id: genId(), agent_id: agent, kind, note_date: date, title, content: args.content.trim(), created_at: ts, updated_at: ts }
            try {
              getDb().prepare(
                `INSERT INTO notes (id, agent_id, kind, note_date, title, content, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
              ).run(note.id, note.agent_id, note.kind, note.note_date, note.title, note.content, note.created_at, note.updated_at)
              return { ok: true, mode: 'created', note }
            } catch (e) {
              if (attempt === 4) throw e
              continue // concurrent insert of same day — loop to append instead
            }
          }
          const hhmm = new Date().toTimeString().slice(0, 5)
          const merged = `${existing.content}\n\n--- 追加 ${hhmm} ---\n${args.content.trim()}`
          const res = getDb().prepare(
            'UPDATE notes SET content = ?, updated_at = ? WHERE id = ? AND updated_at = ?'
          ).run(merged, ts, existing.id, existing.updated_at)
          if (res.changes > 0) {
            return { ok: true, mode: 'appended', note: { ...existing, content: merged, updated_at: ts } }
          }
          // CAS failed → someone appended first; retry with fresh read
        }
        throw new Error('write_note: 同日追加并发冲突，重试 5 次仍失败')
      }

      // rootcause / acceptance: always a fresh archive
      const note = { id: genId(), agent_id: agent, kind, note_date: date, title, content: args.content.trim(), created_at: ts, updated_at: ts }
      getDb().prepare(
        `INSERT INTO notes (id, agent_id, kind, note_date, title, content, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(note.id, note.agent_id, note.kind, note.note_date, note.title, note.content, note.created_at, note.updated_at)
      const hint = (kind !== 'daily' && agent !== 'ws-jiabailie' && agent !== 'jiabailie-qa-session')
        ? '（提示：rootcause/acceptance 通常由验收岗写入，请确认 kind 是否用对）'
        : ''
      return { ok: true, mode: 'archived', note, hint }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'get_latest',
    description:
      '读最近一条笔记（按笔记日期倒序，不按日历过滤——即使停了一周也读得回上周那份），用于清空上下文后恢复基线。'
      + '默认读当前 agent 自己的；传 agentId 可读别人岗的最近笔记（共享可见）。',
    parameters: {
      kind: { type: 'string', description: '限定类型 daily/rootcause/acceptance（可选，不传则不限类型）。' },
      agentId: { type: 'string', description: '指定读哪个岗的笔记（可选，不传=自己）。如 mijiake-dev-session。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      if (args.kind) checkKind(args.kind)
      const agent = (typeof args.agentId === 'string' && args.agentId.trim() !== '')
        ? (resolveId(args.agentId) || currentAgentId(exec))
        : currentAgentId(exec)
      const where = args.kind ? 'agent_id = ? AND kind = ?' : 'agent_id = ?'
      const params = args.kind ? [agent, args.kind] : [agent]
      const row = getDb().prepare(
        `SELECT ${ROW} FROM notes WHERE ${where} ORDER BY note_date DESC, created_at DESC LIMIT 1`
      ).get(...params)
      if (row === undefined) {
        // 兼容旧键：历史笔记曾按会话 id 落（如 mijiake-dev-session）。
        // ws-<role> 查不到时，按 "<role>-…" 前缀再查一次，避免改键后老记录失联。
        const role = agent.startsWith('ws-') ? agent.slice(3) : ''
        if (role) {
          const legacyWhere = args.kind ? 'agent_id LIKE ? AND kind = ?' : 'agent_id LIKE ?'
          const legacyParams = args.kind ? [`${role}-%`, args.kind] : [`${role}-%`]
          const legacy = getDb().prepare(
            `SELECT ${ROW} FROM notes WHERE ${legacyWhere} ORDER BY note_date DESC, created_at DESC LIMIT 1`
          ).get(...legacyParams)
          if (legacy !== undefined) {
            return { ok: true, agent: legacy.agent_id, matched_by: 'legacy', note: legacy }
          }
        }
        return { ok: false, error: `没有找到笔记（agent=${agent}${args.kind ? ` kind=${args.kind}` : ''}）` }
      }
      return { ok: true, agent, note: row }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'list_notes',
    description:
      '按需翻笔记历史，按日期倒序，默认最多 20 条（上限 50，超出带 truncated 标记）。'
      + '默认只看自己的，传 agentId 可看别人岗的。这是查历史的主入口，结果有界、不进上下文。',
    parameters: {
      kind: { type: 'string', description: '限定类型 daily/rootcause/acceptance（可选）。' },
      agentId: { type: 'string', description: '指定哪个岗（可选，不传=自己）。' },
      limit: { type: 'number', description: '返回条数，默认 20，上限 50（可选）。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      if (args.kind) checkKind(args.kind)
      const agent = (typeof args.agentId === 'string' && args.agentId.trim() !== '')
        ? (resolveId(args.agentId) || currentAgentId(exec))
        : currentAgentId(exec)
      const n = resolveLimit(args.limit)
      const clauses = ['agent_id = ?']
      const params = [agent]
      if (args.kind) { clauses.push('kind = ?'); params.push(args.kind) }
      const where = clauses.join(' AND ')
      const total = getDb().prepare(`SELECT COUNT(*) AS c FROM notes WHERE ${where}`).get(...params).c
      const rows = getDb().prepare(
        `SELECT id, agent_id, kind, note_date, title, created_at, updated_at FROM notes WHERE ${where} ORDER BY note_date DESC, created_at DESC LIMIT ?`
      ).all(...params, n)
      return { ok: true, agent, total, truncated: total > rows.length, notes: rows }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'search_notes',
    description:
      '全文搜索笔记正文和标题（跨所有岗），按日期倒序，默认最多 20 条（上限 50）。'
      + '用于按需查历史（如「之前那个 avio_size 的根因结论」），不进上下文。',
    parameters: {
      query: { type: 'string', required: true, description: '搜索关键词（支持 % 通配，如 avio_size、验收打回）。' },
      kind: { type: 'string', description: '限定类型 daily/rootcause/acceptance（可选）。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args) {
      if (typeof args.query !== 'string' || args.query.trim() === '') {
        throw new Error('search_notes: query 必须是非空字符串')
      }
      if (args.kind) checkKind(args.kind)
      const like = `%${args.query.trim()}%`
      const where = args.kind
        ? '(content LIKE ? OR title LIKE ?) AND kind = ?'
        : '(content LIKE ? OR title LIKE ?)'
      const params = args.kind ? [like, like, args.kind] : [like, like]
      const total = getDb().prepare(`SELECT COUNT(*) AS c FROM notes WHERE ${where}`).get(...params).c
      const rows = getDb().prepare(
        `SELECT id, agent_id, kind, note_date, title, created_at, updated_at FROM notes WHERE ${where} ORDER BY note_date DESC, created_at DESC LIMIT 20`
      ).all(...params)
      return { ok: true, total, truncated: total > rows.length, notes: rows }
    },
  }))
}

/** Close the DB handle (host shutdown / tests). */
export function closeDb() {
  if (db !== null) {
    db.close()
    db = null
  }
}
