'use strict'

/**
 * target-guard.cjs — 跨岗投递的唯一判定源（CJS，无外部依赖）。
 *
 * 为什么存在（跨岗投递加固）：
 *  - `send_to_agent` 只认 sessionId，写错一个字符就静默投进没人看的会话；
 *  - 用 roster 逻辑名（`mijiake-dev-session`）投递时，若 sessions/ 下该 id 已无
 *    可恢复历史，host 会按该 id **新建**会话（packages/core/agent-loop/src/index.ts
 *    的 restoreOrCreateConfigured：resume 抛 SessionPersistenceNotFoundError →
 *    create(sessionId)），面板随即多出一个窗口，把用户眼前的窗口挤掉。
 *
 * 本文件被两处共用，保证口径只有一份：
 *  - plugins/dsh-cluster-dispatch/bin/dispatch.cjs （解析 ACTIVE / 签发 ticket / 解锁）
 *  - lib/index.js                       （send_to_agent 的白名单与失败锁定）
 *
 * 口径：ACTIVE = workspace.json 已登记 ∩ 会话文件真实存在 ∩ size ≥ 4096 ∩ mtime 最新。
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const zlib = require('node:zlib')

/** 空壳阈值（字节）：清上下文/重启后的 preset 空壳就是最新，绝不能被选成 ACTIVE。 */
const MIN_SESSION_BYTES = 4096

/** 会话正文文件（相对 sessions/<projDir>/<sid>/ 的固定文件名）。 */
const SESSION_FILE = 'session.v4.jsonl.zstd'

/** zstd frame magic（会话文件是多条独立 frame 拼接）。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 计为"真实轮次"的事件类型：只有用户/助手发言算一轮；preset/seed/selection/tool 等不算。 */
const TURN_EVENT_TYPES = new Set(['user/message', 'assistant/message'])

/** 轮次计数缓存：resolveRoles 一次投递内会被重复调用，按 (file,size,mtime) 避免重复解压。 */
const turnCache = new Map()

/**
 * 解压会话文件并统计真实轮次（user/assistant 发言事件数）。
 * @returns {{turns:number, readable:boolean}} readable=false 表示文件不可解压/非 JSONL
 *          （老格式或测试桩），调用方应回退尺寸口径，不得据此判壳。
 */
function countSessionTurns(file, size, mtimeMs) {
  const key = `${file}|${size}|${mtimeMs}`
  const hit = turnCache.get(key)
  if (hit) return hit
  let turns = 0
  let readable = false
  try {
    const buf = fs.readFileSync(file)
    const starts = []
    let i = 0
    for (;;) {
      const k = buf.indexOf(ZSTD_MAGIC, i)
      if (k < 0) break
      starts.push(k)
      i = k + 1
    }
    const chunks = []
    for (let k = 0; k < starts.length; k++) {
      const s = starts[k]
      const e = k + 1 < starts.length ? starts[k + 1] : buf.length
      try { chunks.push(zlib.zstdDecompressSync(buf.subarray(s, e))) } catch { /* 坏帧跳过 */ }
    }
    const text = Buffer.concat(chunks).toString('utf8')
    for (const ln of text.split('\n')) {
      if (!ln.trim()) continue
      let j
      try { j = JSON.parse(ln) } catch { continue }
      readable = true
      if (TURN_EVENT_TYPES.has(j.type)) turns += 1
    }
  } catch { /* 读不到/非 zstd：readable=false, turns=0 */ }
  const out = { turns, readable }
  if (turnCache.size > 512) turnCache.clear()
  turnCache.set(key, out)
  return out
}

/**
 * 信息条目是否为空壳：尺寸不足阈值，或文件可读但零真实轮次
 * （重启/preset 物化的同名壳——尺寸被壳体积增长绕过 4096 过滤后的根治判据）。
 */
function isShellSession(info) {
  if (!info) return true
  if (info.size < MIN_SESSION_BYTES) return true
  const { turns, readable } = countSessionTurns(info.file, info.size, info.mtime)
  return readable && turns === 0
}

/** roster 逻辑名（集群固定 id）。这些名字只能用来查岗位，绝不能被投递。 */
const ROSTER_IDS = [
  'main-core-session',
  'tianshi-retrieval-session',
  'emo-ops-session',
  'sadan-frontend-session',
  'mijiake-dev-session',
  'lafeier-test-session',
  'jiabailie-qa-session',
  'athena-arch-session',
]

/** 逻辑名判定：集群固定 id，或任何「全小写/数字/连字符、以 -session 收尾」的名字。
 *  注意 `session-8cd28fe5-…`（真实窗口 UUID）不以 `-session` 收尾，不会被误伤。 */
const LOGICAL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-session$/

function isLogicalName(value) {
  const s = String(value ?? '').trim().toLowerCase()
  if (s === '') return false
  if (ROSTER_IDS.includes(s)) return true
  return LOGICAL_NAME_RE.test(s)
}

/** DSH 主目录：run.mjs 导出 DSH_HOME；退化为 ~/.dsh。 */
function resolveHome(home) {
  if (typeof home === 'string' && home !== '') return home
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '') return process.env.DSH_HOME
  return path.join(os.homedir(), '.dsh')
}

/** 路径归一：斜杠、大小写、尾斜杠。岗位键 = 归一后的工作盘路径。 */
function normalizePath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 岗位简称（工作盘末段）：`<cluster>/mijiake` → `mijiake`。 */
function roleNameOfPath(p) {
  const norm = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  const seg = norm.split('/').filter(Boolean).pop() ?? ''
  return seg
}

/** sessions/<projDir> → 工程路径（与 run.mjs / dispatch.cjs 一致；当前仅按 Windows 盘符解码）。 */
function decodeProjDir(name) {
  const core = String(name).replace(/^--/, '').replace(/--$/, '')
  const parts = core.split('-')
  if (parts.length < 2) return ''
  return (parts[0] + ':\\' + parts.slice(1).join('\\')).replace(/\\\\+/g, '\\')
}

/** 扫描 sessions/：sid → {sid, projDir, wsPath, file, mtime, size}。 */
function scanSessions(home) {
  const root = path.join(resolveHome(home), 'sessions')
  const out = new Map()
  let projDirs = []
  try { projDirs = fs.readdirSync(root) } catch { return out }
  for (const projDir of projDirs) {
    const dir = path.join(root, projDir)
    let isDir = false
    try { isDir = fs.statSync(dir).isDirectory() } catch { continue }
    if (!isDir) continue
    const wsPath = decodeProjDir(projDir)
    let sids = []
    try { sids = fs.readdirSync(dir) } catch { continue }
    for (const sid of sids) {
      const file = path.join(dir, sid, SESSION_FILE)
      try {
        const st = fs.statSync(file)
        out.set(String(sid), { sid: String(sid), projDir, wsPath, file, mtime: st.mtimeMs, size: st.size })
      } catch { /* 无会话文件的空目录：不是候选 */ }
    }
  }
  return out
}

/** 读 workspace.json 的 tables.workspaces（读不到就当没有登记）。 */
function readWorkspaces(home) {
  const file = path.join(resolveHome(home), 'storages', 'workspace.json')
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Object.values((j && j.tables && j.tables.workspaces) || {})
  } catch { return [] }
}

/**
 * 集群 ACTIVE 解析（与 dispatch.cjs 原实现逐条一致）。
 * @returns Map<roleKey, {role, path, active, others, shells, zombies}>
 *   roleKey  = 归一后的工作盘路径（如 `<cluster>/mijiake`）
 *   role     = 工作盘末段（如 `mijiake`）
 *   active   = {sid, info:{file, mtime, size, declared?}} | null
 */
function resolveRoles(home) {
  const disk = scanSessions(home)
  const workspaces = readWorkspaces(home)
  const rows = new Map()

  for (const w of workspaces) {
    const p = String((w && w.path) || '')
    if (p === '') continue
    const key = normalizePath(p)
    if (rows.has(key)) continue
    const role = roleNameOfPath(p)
    const declared = Array.isArray(w && w.sessionIds) ? w.sessionIds.map(String) : []
    const cands = []
    for (const sid of declared) {
      const info = disk.get(sid)
      if (info) cands.push({ sid, info, declared: true })
    }
    for (const [sid, info] of disk) {
      if (normalizePath(info.wsPath) === key && !declared.includes(sid)) {
        cands.push({ sid, info, declared: false })
      }
    }
    // 空壳过滤：mtime 最新 ≠ 活跃（清上下文/重启后的 preset 空壳就是最新）。
    // 双重判据：尺寸不足 → 壳；可读但零真实轮次 → 壳（根治尺寸被壳体积增长绕过的问题）。
    const shells = cands.filter(c => isShellSession(c.info))
    const live = cands.filter(c => !isShellSession(c.info))
    live.sort((a, b) => b.info.mtime - a.info.mtime)
    rows.set(key, {
      role,
      path: p,
      active: live[0] ? { sid: live[0].sid, info: live[0].info, declared: live[0].declared } : null,
      others: live.slice(1),
      shells,
      zombies: declared.filter(sid => !disk.has(sid)),
    })
  }

  // 只认 workspace.json 登记的岗位（与原 dispatch.cjs 完全一致）：
  // 未登记的工程（如临时工作盘）不是团队岗位，不参与 ACTIVE 解析。
  return rows
}

/**
 * 由「岗位」输入解析 roleKey。容忍：工作盘路径、末段（mijiake）、roster 逻辑名
 * （mijiake-dev-session）、中文名（经 aliases 传入）。
 * @returns roleKey | null
 */
function resolveRoleKey(input, rows, aliases) {
  const raw = String(input ?? '').trim()
  if (raw === '') return null
  const norm = normalizePath(raw)
  const lower = raw.toLowerCase()
  if (rows.has(norm)) return norm
  if (aliases && Object.prototype.hasOwnProperty.call(aliases, lower)) {
    const mapped = normalizePath(aliases[lower])
    if (rows.has(mapped)) return mapped
  }
  for (const key of rows.keys()) {
    if (key === norm) return key
    const name = roleNameOfPath(rows.get(key).path)
    if (name === lower) return key
    if (lower.length >= 3 && name.includes(lower)) return key
    if (norm.length >= 6 && key.includes(norm)) return key
  }
  return null
}

/* ── ticket：HMAC(role|sid|exp)，默认 60s ───────────────────────────── */

/** 共享密钥文件；两端都用 wx 抢占创建，后到者读同一个 key。 */
function ticketKey(home) {
  const dir = path.join(resolveHome(home), 'state')
  const file = path.join(dir, 'dispatch-ticket.key')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* 只读环境：下面读旧 key */ }
  let hex = ''
  try { hex = fs.readFileSync(file, 'utf8').trim() } catch { hex = '' }
  if (hex === '') {
    const fresh = crypto.randomBytes(32).toString('hex')
    try { fs.writeFileSync(file, fresh, { flag: 'wx', mode: 0o600 }) } catch { /* 并发：别人先建了 */ }
    try { hex = fs.readFileSync(file, 'utf8').trim() } catch { hex = fresh }
  }
  return Buffer.from(hex, 'hex')
}

/** 签一张 ticket：`roleKey|sid|exp|sig`（exp 为毫秒时间戳）。 */
function issueTicket(home, roleKey, sid, ttlMs) {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 60_000
  const exp = Date.now() + ttl
  const payload = `${normalizePath(roleKey)}|${String(sid)}|${exp}`
  const sig = crypto.createHmac('sha256', ticketKey(home)).update(payload).digest('base64url')
  return `${payload}|${sig}`
}

/**
 * 验 ticket。只认 ticket 内的 sid/role，不接受外部再拼一个 id。
 * @returns {ok:true, role, sid, exp} | {ok:false, code, reason}
 */
function verifyTicket(home, ticket) {
  const raw = String(ticket ?? '').trim()
  if (raw === '') return { ok: false, code: 'TICKET_MISSING', reason: 'ticket 为空' }
  const parts = raw.split('|')
  if (parts.length !== 4) return { ok: false, code: 'TICKET_MALFORMED', reason: 'ticket 结构不是 role|sid|exp|sig' }
  const [role, sid, expText, sig] = parts
  const exp = Number(expText)
  if (!Number.isFinite(exp) || sid === '') {
    return { ok: false, code: 'TICKET_MALFORMED', reason: 'ticket 内 exp/sid 非法' }
  }
  const payload = `${role}|${sid}|${expText}`
  const expect = crypto.createHmac('sha256', ticketKey(home)).update(payload).digest('base64url')
  const a = Buffer.from(sig)
  const b = Buffer.from(expect)
  const sigOk = a.length === b.length && crypto.timingSafeEqual(a, b)
  if (!sigOk) return { ok: false, code: 'TICKET_FORGED', reason: 'ticket 签名不匹配（不是本机 dispatch.cjs 签发）' }
  if (exp <= Date.now()) return { ok: false, code: 'TICKET_EXPIRED', reason: 'ticket 已过期（有效期 60s）' }
  return { ok: true, role: normalizePath(role), sid, exp }
}

/* ── 失败锁定：无时间窗，锁定只能由 dispatch.cjs 重新解析 / --unlock 解除 ── */

function lockFile(home) {
  return path.join(resolveHome(home), 'state', 'dispatch-lock.json')
}

function readLocks(home) {
  try {
    const j = JSON.parse(fs.readFileSync(lockFile(home), 'utf8'))
    return j && typeof j.locks === 'object' && j.locks !== null ? j.locks : {}
  } catch { return {} }
}

function writeLocks(home, locks) {
  const file = lockFile(home)
  try { fs.mkdirSync(path.dirname(file), { recursive: true }) } catch { /* ignore */ }
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), locks }, null, 2))
  fs.renameSync(tmp, file)
}

/** 锁定某岗位到「失败的那个 sid」。已锁定到同一个 sid 时只刷新原因，不动目标。 */
function writeLock(home, roleKey, sid, code, detail) {
  const key = normalizePath(roleKey)
  if (key === '') return null
  const locks = readLocks(home)
  const prev = locks[key]
  if (prev && prev.sid === sid) {
    locks[key] = { ...prev, at: new Date().toISOString(), code: code || prev.code }
  } else {
    locks[key] = {
      sid: String(sid),
      at: new Date().toISOString(),
      code: code || 'DELIVERY_FAILED',
      detail: detail === undefined ? '' : String(detail).slice(0, 400),
    }
  }
  writeLocks(home, locks)
  return locks[key]
}

/** 解锁（成功投递 / dispatch.cjs 重新解析 / 管理员 --unlock 都走这里）。 */
function clearLock(home, roleKey) {
  const key = normalizePath(roleKey)
  const locks = readLocks(home)
  if (!locks[key]) return false
  delete locks[key]
  writeLocks(home, locks)
  return true
}

module.exports = {
  MIN_SESSION_BYTES,
  SESSION_FILE,
  ZSTD_MAGIC,
  ROSTER_IDS,
  isLogicalName,
  countSessionTurns,
  isShellSession,
  resolveHome,
  normalizePath,
  roleNameOfPath,
  decodeProjDir,
  scanSessions,
  readWorkspaces,
  resolveRoles,
  resolveRoleKey,
  issueTicket,
  verifyTicket,
  ticketKey,
  lockFile,
  readLocks,
  writeLock,
  clearLock,
}
