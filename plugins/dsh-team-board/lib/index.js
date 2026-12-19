/**
 * dsh-team-board — shared task board for the DSH cluster (SQLite WAL backend).
 *
 * A single-source-of-truth task board for a dispatcher / worker / reviewer team
 * to coordinate work without any agent reading the whole board into context.
 *
 * State machine (aligned with 台账 semantics):
 *   pending     待派   -> claim          -> in_progress
 *   in_progress 在途   -> submit         -> in_review
 *   in_review   待验收 -> review approve -> completed (archived)
 *   in_review   待验收 -> review reject  -> rejected
 *   rejected    打回   -> claim          -> in_progress (返工)
 *
 * Governance markers（软冻结/撤销）—— 与状态机**正交**，不写 status：
 *   frozen_at    软冻结：置时间戳即从默认视图摘掉；解冻置 NULL 即原样回归（note/status/owner 逐字节不动）
 *               仅 pending 可冻结（in_progress/in_review 拒绝，防在途变孤岛）
 *   cancelled_at 撤销墓碑：不可逆，get_task 仍可查；cancel_reason 记原因；仅 pending 可撤销
 *   权限：冻结/解冻/撤销仅调度岗(main)与操作员（按 DSH_HOME/storages/workspace.json 中
 *         path basename == 'main' 的 sessionIds 判定；文件缺失/解析失败一律 fail-closed 拒绝）
 *   视图：默认视图与 view="index" 均过滤 frozen/cancelled；显式 status="frozen"|"cancelled"
 *         或 include_frozen=true 才可见，被治理单带派生字段 frozen: true / cancelled: true
 *
 * Storage: a single SQLite DB in WAL mode (team-board.db).
 *   active   = status != 'completed' AND 未冻结 AND 未撤销   (有界，只存活跃)
 *   archived = status == 'completed'                        (无界，靠 archived_at 索引，永不进上下文)
 *
 * Concurrency: SQLite WAL handles multi-process writes; every state transition
 * is an optimistic CAS (UPDATE ... WHERE id=? AND status=old) so concurrent
 * writers can never stomp each other, whether 3 agents or 8, one process or
 * many. node:sqlite is synchronous, so in-process calls are serialized anyway.
 */

import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { BOARD_SNAPSHOT_KIND, isPostCwd, renderBoardSnapshotText } from './board-snapshot.js'

export const name = 'dsh-team-board'
export const inject = ['agents', 'tools']

const dshHome = () => process.env.DSH_HOME ?? join(homedir(), '.dsh')
const dbPath = () => join(dshHome(), 'team-board.db')

const ACTIVE_STATUSES = ['pending', 'in_progress', 'in_review', 'rejected']
// 伪状态：只进读路径（WHERE 条件），永远不写进 status 列 → 不触发 CHECK，也不用改 LEGAL
const PSEUDO_STATUSES = ['frozen', 'cancelled']
const LEGAL = {
  claim: ['pending', 'rejected'],
  submit: ['in_progress'],
  review: ['in_review'],
}

const now = () => new Date().toISOString()
const genId = () => `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`

// ── 输出瘦身 ──────────────────────────────────
// 病根：append_note 曾回吐整条任务（note 全文 + 全部历史追加），大单 20–25KB/次，
// 同一份内容被反复吃进上下文，集群同损。四条规矩：
//   ① append_note 只回「状态信号」，不回 note（action_hint 替代「靠回显顺手发现状态变化」）；
//   ② render 层统一兜底：任何字符串字段 > 8KB 截断，并强制打 _truncated/_bytes/_hint；
//   ③ title/status/reject_reason 永不截；get_task 豁免（取全文能力不许砍）；
//   ④ append_note 的 text 硬上限 6KB（光锁回显治不住 note 膨胀 —— note 自己还在长）。
const RENDER_FIELD_LIMIT = 8192   // 单字段 8KB
const APPEND_TEXT_LIMIT = 6144    // 单次 append_note text 6KB
const RENDER_NEVER_TRUNCATE = new Set(['title', 'status', 'reject_reason'])

/** 按 UTF-8 字节截断，不切断多字节字符（中文 3B/字，按字符数截会超 8KB）。 */
function truncateUtf8(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8')
  if (buf.length <= maxBytes) return { text: str, bytes: buf.length, truncated: false }
  let cut = maxBytes
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut -= 1   // 落在续字节上 → 回退到字符边界
  return { text: buf.subarray(0, cut).toString('utf8'), bytes: buf.length, truncated: true }
}

/** 递归兜底：超长字符串字段截断，并在其所属对象上打标记（_bytes = 被截字段原始字节数）。 */
function boundForRender(node) {
  if (Array.isArray(node)) return node.map(boundForRender)
  if (node === null || typeof node !== 'object') return node
  const out = {}
  let truncatedBytes = 0
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'string') {
      if (RENDER_NEVER_TRUNCATE.has(key)) { out[key] = value; continue }
      const r = truncateUtf8(value, RENDER_FIELD_LIMIT)
      out[key] = r.text
      if (r.truncated && r.bytes > truncatedBytes) truncatedBytes = r.bytes
    } else if (value !== null && typeof value === 'object') {
      out[key] = boundForRender(value)
    } else {
      out[key] = value
    }
  }
  if (truncatedBytes > 0) {
    out._truncated = true
    out._bytes = truncatedBytes
    out._hint = '用 get_task 取全文'
  }
  return out
}

/** 各工具统一 render 工厂；get_task 豁免截断（取全文是它的职责）。 */
function renderOutput(toolName) {
  return (_args, value) => [{
    type: 'text',
    text: JSON.stringify(toolName === 'get_task' ? value : boundForRender(value)),
  }]
}

/** append_note 的状态信号（替代旧行为「靠 20KB 回显顺手发现状态变化」）。 */
function noteActionHint(task) {
  if (task.cancelled_at !== null && task.cancelled_at !== undefined) return '本单已撤销（墓碑），不可恢复'
  if (task.status === 'rejected') {
    const reason = (task.reject_reason ?? '').slice(0, 200)
    return reason ? `本单已被打回：${reason}；请 claim 后返工` : '本单已被打回；请 claim 后返工'
  }
  if (task.status === 'in_review') return '已提交，等验收'
  if (task.status === 'pending') return '未认领'
  if (task.status === 'in_progress') return '在途，施工完成后 submit_task'
  if (task.status === 'completed') return '已归档完成，无需动作'
  return `状态=${task.status}`
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  status        TEXT NOT NULL CHECK(status IN ('pending','in_progress','in_review','rejected','completed')),
  owner         TEXT,
  reviewer      TEXT,
  assignee      TEXT,
  note          TEXT,
  reject_reason TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  archived_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_status   ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_archived ON tasks(archived_at);
`

const ROW = 'id, title, status, owner, reviewer, assignee, note, reject_reason, created_at, updated_at, archived_at'
// 内部读取含治理列；对外输出一律经 publicTask() 剥掉新列（加列后默认返回体逐字段不变）
const ROW_GOVERNANCE = `${ROW}, frozen_at, cancelled_at, cancel_reason`

let db = null
function getDb() {
  if (db === null) {
    mkdirSync(dirname(dbPath()), { recursive: true })
    db = new DatabaseSync(dbPath())
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA busy_timeout = 5000;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec(SCHEMA)
    // 兼容已存在的 db：老表没有 reviewer 列，补上（SQLite 无 IF NOT EXISTS for ADD COLUMN，
    // 用 PRAGMA 检查列是否存在，避免重复 ALTER 报错）
    const cols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name)
    if (!cols.includes('reviewer')) db.exec('ALTER TABLE tasks ADD COLUMN reviewer TEXT')
    // 软冻结/撤销走正交列，status 一律不动（不放宽 CHECK、不重建表）
    if (!cols.includes('frozen_at')) db.exec('ALTER TABLE tasks ADD COLUMN frozen_at TEXT')
    if (!cols.includes('cancelled_at')) db.exec('ALTER TABLE tasks ADD COLUMN cancelled_at TEXT')
    if (!cols.includes('cancel_reason')) db.exec('ALTER TABLE tasks ADD COLUMN cancel_reason TEXT')
  }
  return db
}

function getTaskById(id) {
  return getDb().prepare(`SELECT ${ROW_GOVERNANCE} FROM tasks WHERE id = ?`).get(id)
}

/**
 * 内部行 → 对外任务体。
 * 未冻/未撤的单：原样 11 字段（与加列前逐字段一致，新列不暴露）。
 * 被冻结单补派生字段 frozen: true；被撤销单补 cancelled: true + cancel_reason。
 */
function publicTask(row) {
  const { frozen_at, cancelled_at, cancel_reason, ...rest } = row
  if (frozen_at !== null && frozen_at !== undefined) rest.frozen = true
  if (cancelled_at !== null && cancelled_at !== undefined) {
    rest.cancelled = true
    rest.cancel_reason = cancel_reason ?? null
  }
  return rest
}

function assertTask(task, id) {
  if (task === undefined) {
    throw new Error(`dsh-team-board: 任务不存在: ${id}（先 list_tasks 查活跃任务，或 get_task 查归档）`)
  }
}

function currentAgentId(exec) {
  return exec?.agent?.id ?? null
}

// ── 治理权限：调度岗(main)+操作员 ──────────────────────────────────────────────
// 真源 DSH_HOME/storages/workspace.json → tables.workspaces[*] 里 path basename == 'main' 的 sessionIds。
// 按 mtimeMs 缓存（调度岗换窗口会换 sessionId，必须能刷新）；文件缺失/解析失败 → fail-closed 拒绝。
// 🚫 不硬编码任何 UUID。
let mainSidsCache = { mtimeMs: null, sids: null }

function mainSessionIds() {
  const file = join(dshHome(), 'storages', 'workspace.json')
  let stat = null
  try {
    stat = statSync(file)
  } catch (e) {
    throw new Error(`冻结/解冻/撤销仅调度岗(main)与操作员可执行：workspace.json 不可读（fail-closed 拒绝）: ${e.code ?? e.message}`)
  }
  if (mainSidsCache.mtimeMs === stat.mtimeMs && mainSidsCache.sids !== null) return mainSidsCache.sids
  let sids
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const workspaces = raw?.tables?.workspaces
    if (workspaces === null || typeof workspaces !== 'object') throw new Error('tables.workspaces 结构不符')
    sids = new Set()
    for (const ws of Object.values(workspaces)) {
      if (ws === null || typeof ws !== 'object') continue
      if (typeof ws.path !== 'string' || basename(ws.path) !== 'main') continue
      if (!Array.isArray(ws.sessionIds)) continue
      for (const sid of ws.sessionIds) if (typeof sid === 'string' && sid !== '') sids.add(sid)
    }
  } catch (e) {
    throw new Error(`冻结/解冻/撤销仅调度岗(main)与操作员可执行：workspace.json 解析失败（fail-closed 拒绝）: ${e.message}`)
  }
  mainSidsCache = { mtimeMs: stat.mtimeMs, sids }
  return sids
}

function assertMainRole(exec, tool, action) {
  const agentId = currentAgentId(exec)
  if (typeof agentId !== 'string' || agentId === '') {
    throw new Error(`${tool}: ${action}仅调度岗(main)与操作员可执行，当前身份未识别（拒绝）`)
  }
  if (!mainSessionIds().has(agentId)) {
    throw new Error(`${tool}: ${action}仅调度岗(main)与操作员可执行，当前身份=${agentId}（拒绝）`)
  }
  return agentId
}

export function apply(ctx) {
  getDb()

  ctx.tools.register(defineTool({
    name: 'add_task',
    description:
      '在共享任务板上新建一个任务，进入待派(pending)状态。调度岗派单、或任何岗登记新事项时用。'
      + '可指定 assignee 建议派给谁；可写 note 补充关键信息或验收判据摘要。',
    parameters: {
      title: { type: 'string', required: true, description: '任务标题，一句话说清要做什么（如「批 6：七卡点 + flow/type 陈旧检测」）。' },
      assignee: { type: 'string', description: '建议派给的岗 sessionId（可选，如 mijiake-dev-session）。' },
      note: { type: 'string', description: '备注/关键信息/验收判据摘要（可选）。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('add_task'),
    },
    execute(args) {
      const title = args.title
      if (typeof title !== 'string' || title.trim() === '') {
        throw new Error('add_task: title 必须是非空字符串')
      }
      const task = {
        id: genId(),
        title: title.trim(),
        status: 'pending',
        owner: null,
        reviewer: null,
        assignee: typeof args.assignee === 'string' ? args.assignee : null,
        note: typeof args.note === 'string' ? args.note : null,
        reject_reason: null,
        created_at: now(),
        updated_at: now(),
        archived_at: null,
      }
      getDb().prepare(
        `INSERT INTO tasks (id, title, status, owner, reviewer, assignee, note, reject_reason, created_at, updated_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(task.id, task.title, task.status, task.owner, task.reviewer, task.assignee, task.note, task.reject_reason, task.created_at, task.updated_at, task.archived_at)
      return { ok: true, task }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'claim_task',
    description:
      '认领一个待派(pending)或被打回(rejected)的任务，状态变为在途(in_progress)，owner 记为当前 agent。'
      + '接到派单、或被打回需要返工时用。先 list_tasks 拿到 taskId。'
      + '被打回的单认领时，上轮 reject_reason 会先原文存档进 note 尾部（带审计头「— [<agentId> @ <ISO>] —」，段名「上轮打回理由（claim 前存档）」），再把 reject_reason 置空——打回理由不会因为认领而丢失。'
      + '已冻结/已撤销的单不可认领（需调度岗先解冻）。',
    parameters: {
      taskId: { type: 'string', required: true, description: '要认领的任务 id。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('claim_task'),
    },
    execute(args, exec) {
      const task = getTaskById(args.taskId)
      assertTask(task, args.taskId)
      // 冻结/撤销是正交通道，不写 status；但认领若跨过它会把单变成「默认视图外 + 在途」的孤岛
      if (task.frozen_at !== null) {
        throw new Error('claim_task: 任务已冻结，需先由调度岗 unfreeze_task 解冻后才能认领')
      }
      if (task.cancelled_at !== null) {
        throw new Error('claim_task: 任务已撤销，不可认领')
      }
      if (!LEGAL.claim.includes(task.status)) {
        throw new Error(`claim_task: 任务当前状态 ${task.status} 不可认领（仅 pending/rejected 可认领）`)
      }
      const ts = now()
      const owner = currentAgentId(exec)
      // 打回理由不再凭空消失：认领前先把旧 reject_reason 原文存档进 note 尾部
      // （审计头与 submit_task/append_note 同构），再把 reject_reason 置 NULL——字段语义不变
      // （认领后无待处理理由）。没被打回的单不写空段，note 逐字节不动。
      const reason = typeof task.reject_reason === 'string' ? task.reject_reason : ''
      const archiving = reason.trim() !== ''
      const base = typeof task.note === 'string' ? task.note : ''
      const chunk = archiving
        ? (base === '' ? '' : '\n\n')
          + `— [${owner ?? 'unknown'} @ ${ts}] —\n上轮打回理由（claim 前存档）：\n${reason}`
        : ''
      const db = getDb()
      const res = archiving
        ? db.prepare(
          "UPDATE tasks SET status = ?, owner = ?, note = COALESCE(note, '') || ?, reject_reason = NULL, updated_at = ? WHERE id = ? AND status = ?"
        ).run('in_progress', owner, chunk, ts, args.taskId, task.status)
        : db.prepare(
          'UPDATE tasks SET status = ?, owner = ?, reject_reason = NULL, updated_at = ? WHERE id = ? AND status = ?'
        ).run('in_progress', owner, ts, args.taskId, task.status)
      if (res.changes === 0) throw new Error('claim_task: 并发冲突，任务状态已变化，请 list_tasks 重新确认')
      const note = archiving ? base + chunk : task.note
      return { ok: true, task: publicTask({ ...task, status: 'in_progress', owner, note, reject_reason: null, updated_at: ts }) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'submit_task',
    description:
      '交付一个在途(in_progress)任务，状态变为待验收(in_review)，交给验收岗验收。'
      + '施工完成后用。note 是**追加**语义：传了就自动生成审计头「— [<当前agentId> @ <ISO时间戳>] —」并把「审计头 + 正文」尾追到原 note 后面，原 note 一字不改；未传/空串则 note 原样保留。'
      + '单次 note 上限 6KB（长内容写文件，note 里放路径；更多分段用 append_note）。',
    parameters: {
      taskId: { type: 'string', required: true, description: '要交付的任务 id。' },
      note: { type: 'string', description: '交付说明/产物路径/关键结论（可选；会追加到原 note 尾部而非替换，审计头由插件生成，≤6KB）。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('submit_task'),
    },
    execute(args, exec) {
      const task = getTaskById(args.taskId)
      assertTask(task, args.taskId)
      if (!LEGAL.submit.includes(task.status)) {
        throw new Error(`submit_task: 任务当前状态 ${task.status} 不可交付（仅 in_progress 可交付）`)
      }
      const ts = now()
      // note 是「追加」不是「替换」：整条替换会把审计链冲掉，
      // 生产上已发生 4 次（最近两次 27,786 B→256 B、43,389 B→1,600 B）。
      // 口径与 append_note 同构：
      //   非空 note  → 原 note 逐字节保留 + 尾追「审计头 + 正文」；
      //   未传/空串/纯空白 → note 逐字节不变（原来是 NULL 就仍是 NULL）；
      //   原 note 为 NULL/空串 → 直接「审计头 + 正文」，不会出现 "null" 字样。
      const text = typeof args.note === 'string' ? args.note : ''
      const appending = text.trim() !== ''
      let chunk = ''
      if (appending) {
        // 单次 6KB 上限，与 append_note 的 APPEND_TEXT_LIMIT 同一个口径
        const textBytes = Buffer.byteLength(text, 'utf8')
        if (textBytes > APPEND_TEXT_LIMIT) {
          throw new Error(`submit_task: note 超限（${textBytes} B > ${APPEND_TEXT_LIMIT} B 硬上限）——长内容请写文件，note 里放路径（如「详见 <文件路径>」），或用 append_note 分段追加`)
        }
        const agentId = currentAgentId(exec) ?? 'unknown'
        const base = typeof task.note === 'string' ? task.note : ''
        chunk = base === '' ? `— [${agentId} @ ${ts}] —\n${text}` : `\n\n— [${agentId} @ ${ts}] —\n${text}`
      }
      const db = getDb()
      const res = appending
        ? db.prepare(
          "UPDATE tasks SET status = ?, note = COALESCE(note, '') || ?, updated_at = ? WHERE id = ? AND status = ?"
        ).run('in_review', chunk, ts, args.taskId, task.status)
        : db.prepare(
          'UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = ?'
        ).run('in_review', ts, args.taskId, task.status)
      if (res.changes === 0) throw new Error('submit_task: 并发冲突，任务状态已变化，请 list_tasks 重新确认')
      const note = appending ? (typeof task.note === 'string' ? task.note : '') + chunk : task.note
      return { ok: true, task: publicTask({ ...task, status: 'in_review', note, updated_at: ts }) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'review_task',
    description:
      '验收一个待验收(in_review)任务。verdict=approve 则任务闭环(completed)并自动归档；'
      + 'verdict=reject 则打回(rejected)，必须填 reason 说明打回原因。验收岗用。',
    parameters: {
      taskId: { type: 'string', required: true, description: '要验收的任务 id。' },
      verdict: { type: 'string', required: true, description: '验收结论：approve（通过）或 reject（打回）。' },
      reason: { type: 'string', description: '打回时必须填：打回原因（哪条判据没过、缺什么）。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('review_task'),
    },
    execute(args, exec) {
      const verdict = args.verdict
      if (verdict !== 'approve' && verdict !== 'reject') {
        throw new Error('review_task: verdict 必须是 approve 或 reject')
      }
      const task = getTaskById(args.taskId)
      assertTask(task, args.taskId)
      if (!LEGAL.review.includes(task.status)) {
        throw new Error(`review_task: 任务当前状态 ${task.status} 不可验收（仅 in_review 可验收）`)
      }
      const ts = now()
      if (verdict === 'approve') {
        // 验收人写 reviewer，owner 保持施工者不动（修掉之前 owner 被覆盖的 bug）
        const reviewer = currentAgentId(exec)
        const res = getDb().prepare(
          'UPDATE tasks SET status = ?, reviewer = ?, updated_at = ?, archived_at = ? WHERE id = ? AND status = ?'
        ).run('completed', reviewer, ts, ts, args.taskId, task.status)
        if (res.changes === 0) throw new Error('review_task: 并发冲突，任务状态已变化，请 list_tasks 重新确认')
        return { ok: true, archived: true, task: publicTask({ ...task, status: 'completed', reviewer, updated_at: ts, archived_at: ts }) }
      }
      const reason = typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason : '未说明原因'
      const res = getDb().prepare(
        'UPDATE tasks SET status = ?, reject_reason = ?, updated_at = ? WHERE id = ? AND status = ?'
      ).run('rejected', reason, ts, args.taskId, task.status)
      if (res.changes === 0) throw new Error('review_task: 并发冲突，任务状态已变化，请 list_tasks 重新确认')
      return { ok: true, archived: false, task: publicTask({ ...task, status: 'rejected', reject_reason: reason, updated_at: ts }) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'freeze_task',
    description:
      '软冻结一个待派(pending)任务：从默认视图与目录索引里摘掉，但 note/判据/owner 全部原样保留，随时可 unfreeze_task 解冻。'
      + '仅 pending 可冻结（in_progress/in_review 一律拒绝，防在途变孤岛）。仅调度岗(main)与操作员可执行。'
      + '冻结不改 status（正交标记），因此状态机、CHECK 约束、其他消费方零影响。',
    parameters: {
      taskId: { type: 'string', required: true, description: '要冻结的任务 id（必须存在且为 pending）。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('freeze_task'),
    },
    execute(args, exec) {
      assertMainRole(exec, 'freeze_task', '冻结')
      const task = getTaskById(args.taskId)
      assertTask(task, args.taskId)
      if (task.cancelled_at !== null) throw new Error('freeze_task: 任务已撤销（墓碑），不可冻结')
      if (task.status !== 'pending') {
        throw new Error(`freeze_task: 任务当前状态 ${task.status} 不可冻结（仅 pending 可冻结；in_progress/in_review 拒绝）`)
      }
      if (task.frozen_at !== null) throw new Error('freeze_task: 任务已冻结（解冻请用 unfreeze_task）')
      const ts = now()
      const res = getDb().prepare(
        "UPDATE tasks SET frozen_at = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND frozen_at IS NULL AND cancelled_at IS NULL"
      ).run(ts, ts, args.taskId)
      if (res.changes === 0) throw new Error('freeze_task: 并发冲突，任务状态已变化，请 list_tasks 重新确认')
      return { ok: true, task: publicTask({ ...task, frozen_at: ts, updated_at: ts }) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'unfreeze_task',
    description:
      '解冻一个被软冻结的任务：frozen_at 置 NULL，任务原样回到活跃视图（note/status/owner 逐字节不动）。'
      + '仅调度岗(main)与操作员可执行。',
    parameters: {
      taskId: { type: 'string', required: true, description: '要解冻的任务 id（必须处于冻结状态）。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('unfreeze_task'),
    },
    execute(args, exec) {
      assertMainRole(exec, 'unfreeze_task', '解冻')
      const task = getTaskById(args.taskId)
      assertTask(task, args.taskId)
      if (task.frozen_at === null) throw new Error('unfreeze_task: 任务未被冻结（无需解冻）')
      const ts = now()
      const res = getDb().prepare(
        'UPDATE tasks SET frozen_at = NULL, updated_at = ? WHERE id = ? AND frozen_at IS NOT NULL'
      ).run(ts, args.taskId)
      if (res.changes === 0) throw new Error('unfreeze_task: 并发冲突，任务状态已变化，请 list_tasks 重新确认')
      return { ok: true, task: publicTask({ ...task, frozen_at: null, updated_at: ts }) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cancel_task',
    description:
      '撤销（作废）一个待派(pending)任务：写 cancelled_at 墓碑 + cancel_reason 留因，默认视图与目录索引不再显示，'
      + '但 get_task 仍可查到完整记录（证据链保留）。不可逆，不提供「反撤销」（误撤只能新建单）。'
      + '仅在 pending 可撤销。仅调度岗(main)与操作员可执行。',
    parameters: {
      taskId: { type: 'string', required: true, description: '要撤销的任务 id（必须存在且为 pending）。' },
      reason: { type: 'string', required: true, description: '撤销原因（必填，写入 cancel_reason，作为墓碑证据）。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('cancel_task'),
    },
    execute(args, exec) {
      assertMainRole(exec, 'cancel_task', '撤销')
      const reason = args.reason
      if (typeof reason !== 'string' || reason.trim() === '') {
        throw new Error('cancel_task: reason 必填（撤销原因写入 cancel_reason）')
      }
      const task = getTaskById(args.taskId)
      assertTask(task, args.taskId)
      if (task.cancelled_at !== null) throw new Error('cancel_task: 任务已撤销（撤销不可逆，不提供重复撤销）')
      if (task.status !== 'pending') {
        throw new Error(`cancel_task: 任务当前状态 ${task.status} 不可撤销（仅 pending 可撤销；in_progress/in_review 拒绝）`)
      }
      const ts = now()
      const res = getDb().prepare(
        "UPDATE tasks SET cancelled_at = ?, cancel_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND cancelled_at IS NULL"
      ).run(ts, reason.trim(), ts, args.taskId)
      if (res.changes === 0) throw new Error('cancel_task: 并发冲突，任务状态已变化，请 list_tasks 重新确认')
      return { ok: true, task: publicTask({ ...task, cancelled_at: ts, cancel_reason: reason.trim(), updated_at: ts }) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'append_note',
    description:
      '往已有任务的 note **尾部追加**一段（不改写原文，原 note 逐字节保留），用于补证据/补判据/补踩坑。'
      + '审计头由插件自动生成「— [<当前agentId> @ <ISO时间戳>] —」，调用方不得自己写头。'
      + '追加会更新 updated_at（该单按更新时间浮到列表前面是正确行为）。不限岗（与 submit_task 同权限面）。'
      + '单次 text 硬上限 6KB（长内容写文件，note 里放路径）。'
      + '返回已瘦身：只回 taskId/status/updated_at/appended_bytes/note_bytes/action_hint，**不回 note**（全文用 get_task）。',
    parameters: {
      taskId: { type: 'string', required: true, description: '要追加备注的任务 id（活跃或归档均可）。' },
      text: { type: 'string', required: true, description: '要追加的正文（必填，≤6KB；不要自己写审计头，插件会生成）。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('append_note'),
    },
    execute(args, exec) {
      const text = args.text
      if (typeof text !== 'string' || text.trim() === '') {
        throw new Error('append_note: text 必须是字符串且非空')
      }
      // ④ text 硬上限 6KB：光锁回显治不住 note 膨胀，单次追加本身也要有界
      const textBytes = Buffer.byteLength(text, 'utf8')
      if (textBytes > APPEND_TEXT_LIMIT) {
        throw new Error(`append_note: text 超限（${textBytes} B > ${APPEND_TEXT_LIMIT} B 硬上限）——长内容请写文件，note 里放路径（如「详见 <文件路径>」）`)
      }
      const task = getTaskById(args.taskId)
      assertTask(task, args.taskId)
      const agentId = currentAgentId(exec) ?? 'unknown'
      const ts = now()
      const chunk = `\n\n— [${agentId} @ ${ts}] —\n${text}`
      const res = getDb().prepare(
        "UPDATE tasks SET note = COALESCE(note, '') || ?, updated_at = ? WHERE id = ?"
      ).run(chunk, ts, args.taskId)
      if (res.changes === 0) throw new Error('append_note: 并发冲突，任务已被删除，请重新确认')
      const note = (task.note ?? '') + chunk
      // ① 瘦身返回：不回 note / 不回整条任务（note_bytes 给规模，全文用 get_task 取）
      return {
        ok: true,
        taskId: args.taskId,
        status: task.status,
        updated_at: ts,
        appended_bytes: Buffer.byteLength(chunk, 'utf8'),
        note_bytes: Buffer.byteLength(note, 'utf8'),
        action_hint: noteActionHint(task),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'list_tasks',
    description:
      '列出任务板上的活跃任务（非 completed，即 pending/in_progress/in_review/rejected），按更新时间倒序。'
      + '这是了解当前在干什么的唯一入口，只返回活跃任务、不会返回已归档历史，因此结果有界、不会膨胀上下文。'
      + '可用 status 过滤某一种状态。'
      + '被软冻结(status="frozen")或已撤销(status="cancelled")的单不在默认视图里，需显式指定才可见（也可用 include_frozen=true）。'
      + 'view="index" 只回目录索引（id/status/assignee/title，不含 note 等正文），用于恢复上下文时避免把整板 note 读进上下文；'
      + '缺省/ view="full" 与旧行为逐字段一致。',
    parameters: {
      status: { type: 'string', description: '按状态过滤：pending/in_progress/in_review/rejected（可选）；另支持伪状态 frozen（只看已冻结）/cancelled（只看已撤销）。' },
      view: { type: 'string', description: '视图（可选）：缺省或 "full" = 全量，与旧行为逐字段一致；"index" = 目录索引，每单只回 id/status/assignee/title，不返回 note / reject_reason / 时间戳。' },
      include_frozen: { type: 'boolean', description: '是否把已冻结的单也列出来（可选，默认 false；已撤销的单始终不列）。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('list_tasks'),
    },
    execute(args) {
      const allowed = ACTIVE_STATUSES.concat(PSEUDO_STATUSES)
      const status = typeof args.status === 'string' && args.status.trim() !== '' ? args.status.trim() : ''
      if (status !== '' && !allowed.includes(status)) {
        throw new Error(`list_tasks: 非法 status（仅 ${allowed.join('/')}）`)
      }
      const view = typeof args.view === 'string' && args.view.trim() !== '' ? args.view.trim() : 'full'
      if (view !== 'full' && view !== 'index') {
        throw new Error('list_tasks: 非法 view（仅 full/index）')
      }
      const includeFrozen = args.include_frozen === true
      let where
      let params
      if (status === 'frozen') {
        where = 'frozen_at IS NOT NULL AND cancelled_at IS NULL'
        params = []
      } else if (status === 'cancelled') {
        where = 'cancelled_at IS NOT NULL'
        params = []
      } else if (status !== '') {
        where = includeFrozen
          ? 'status = ? AND cancelled_at IS NULL'
          : 'status = ? AND frozen_at IS NULL AND cancelled_at IS NULL'
        params = [status]
      } else {
        where = includeFrozen
          ? "status != 'completed' AND cancelled_at IS NULL"
          : "status != 'completed' AND frozen_at IS NULL AND cancelled_at IS NULL"
        params = []
      }
      const total = getDb().prepare(`SELECT COUNT(*) AS c FROM tasks WHERE ${where}`).get(...params).c
      const rows = getDb().prepare(`SELECT ${ROW_GOVERNANCE} FROM tasks WHERE ${where} ORDER BY updated_at DESC LIMIT 50`).all(...params)
      const truncated = total > rows.length
      if (view === 'index') {
        // 目录索引视图：只回定位用的四个字段；note / reject_reason / owner / reviewer / 时间戳一律不返回。
        // 「有界」口径：硬门 INDEX <= 4KB 字节必过；<= FULL * 10% 仅趋势参考、不判红。
        // 仅在显式看被治理单时追加派生标记（默认视图里不存在这类行 → keyset 恒四键不变）
        const indexRows = rows.map((r) => {
          const t = publicTask(r)
          const row = { id: t.id, status: t.status, assignee: t.assignee, title: t.title }
          if (t.frozen === true) row.frozen = true
          if (t.cancelled === true) row.cancelled = true
          return row
        })
        return { ok: true, total, truncated, view: 'index', tasks: indexRows }
      }
      return { ok: true, total, truncated, tasks: rows.map(publicTask) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'get_task',
    description:
      '按 id 查单条任务详情（活跃或已归档都可查）。用于核对某个任务的完整信息，避免 list_tasks 返回过多。'
      + '已撤销的单同样可查（墓碑证据链），返回体带 cancelled: true 与 cancel_reason。',
    parameters: {
      taskId: { type: 'string', required: true, description: '任务 id。' },
    },
    output: {
      schema: { type: 'json' },
      render: renderOutput('get_task'),
    },
    execute(args) {
      const task = getTaskById(args.taskId)
      if (task === undefined) return { ok: false, error: `任务不存在: ${args.taskId}` }
      const where = task.status === 'completed' ? 'archived' : 'active'
      return { ok: true, where, task: publicTask(task) }
    },
  }))

  // ── 任务板 index 快照注入（清空上下文自动恢复用）──────────────────────────
  // session 启动（含清空上下文重置日志后）首次进入步骤时注入一次：
  // 只注入 cluster-roles.json 已登记岗位的 cwd ＋ 非子会话；surface 已有本插件
  // 注入的消息（source.kind=dsh-team-board）→ 不再重复注入。
  const snapshotAgents = new WeakSet()
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter' || signal?.aborted) return decision
    try {
      const header = agent?.session?.header
      if (header === undefined || header === null) return decision
      if (!isPostCwd(header.cwd)) return decision
      if (header.parentSession !== undefined) return decision
      if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return decision
      if (snapshotAgents.has(agent) || sessionHasBoardSnapshot(agent)) return decision
      // 先确保库/表/治理列存在（老库首次启动、或刚装好尚无 team-board.db 时也能注入空快照）。
      getDb()
      const text = renderBoardSnapshotText(dbPath(), new Date())
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: BOARD_SNAPSHOT_KIND, form: 'snapshot' },
      })
      snapshotAgents.add(agent)
      return { ...decision, messages: [...decision.messages, message] }
    } catch (error) {
      try { ctx.logger?.warn?.(`dsh-team-board: board snapshot inject failed: ${String(error?.message ?? error)}`) } catch { /* best effort */ }
      return decision
    }
  })
}

/** 该 agent 的会话 surface 是否已有任务板快照注入（去重；reset 清空日志后归 false）。 */
function sessionHasBoardSnapshot(agent) {
  try {
    const session = agent?.session
    const nodes = session?.surface?.nodes
    if (!Array.isArray(nodes)) return false
    for (const seq of nodes) {
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && event.data?.source?.kind === BOARD_SNAPSHOT_KIND) return true
    }
  } catch { /* 读不到按未注入处理 */ }
  return false
}

/** Close the DB handle (host shutdown / tests). */
export function closeDb() {
  if (db !== null) {
    db.close()
    db = null
  }
}