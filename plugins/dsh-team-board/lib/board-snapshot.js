/**
 * 任务板 index 快照（清空上下文自动注入用）。
 *
 * 只取 list_tasks(view="index") 的定位字段 id/status/assignee/title；
 * 绝不带 note / reject_reason（大单 note 可达 20KB+，注全文会撑爆上下文）。
 * 白名单来自 <DSH_HOME>/cluster-roles.json（或 DSH_CLUSTER_ROLES）中已登记岗位的 cwd；
 * 未登记目录默认不注入（新增岗位须在角色表显式登记）。
 * 纯查询模块：只依赖 node:sqlite，可离线单测。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** 注入消息 source.kind（去重标记：surface 里已有同 kind 的消息 → 不再注入）。 */
export const BOARD_SNAPSHOT_KIND = 'dsh-team-board'

export function normalizePostCwd(cwd) {
  return String(cwd ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 读取角色表，返回已登记岗位 cwd 的白名单集合。角色表缺失/损坏 → 空集（fail-safe，不注入）。 */
export function loadPostCwdWhitelist() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const file = process.env.DSH_CLUSTER_ROLES ?? join(home, 'cluster-roles.json')
  try {
    if (!existsSync(file)) return new Set()
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const list = Array.isArray(data) ? data : (Array.isArray(data?.roles) ? data.roles : [])
    return new Set(
      list
        .filter((r) => r && typeof r === 'object' && typeof r.cwd === 'string' && r.cwd !== '')
        .map((r) => normalizePostCwd(r.cwd)),
    )
  } catch {
    return new Set()
  }
}

export function isPostCwd(cwd) {
  const key = normalizePostCwd(cwd)
  return key !== '' && loadPostCwdWhitelist().has(key)
}

export function formatLocalIso(d) {
  const pad = (n) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
}

/** 读 active index（与 list_tasks 默认视图同口径：无 completed/frozen/cancelled，updated_at 倒序 limit 50）。 */
export function queryBoardIndex(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000;')
    const where = "status != 'completed' AND frozen_at IS NULL AND cancelled_at IS NULL"
    const total = db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE ${where}`).get().c
    const rows = db.prepare(`SELECT id, status, assignee, title FROM tasks WHERE ${where} ORDER BY updated_at DESC LIMIT 50`).all()
    const tasks = rows.map((r) => ({ id: r.id, status: r.status, assignee: r.assignee ?? null, title: r.title }))
    return { total, truncated: total > tasks.length, tasks }
  } finally {
    try { db.close() } catch { /* best effort */ }
  }
}

/** 渲染注入文本：<system-reminder> 包 JSON（list_tasks view=index 同形）+ 生成时间。 */
export function renderBoardSnapshotText(dbPath, now = new Date()) {
  const index = queryBoardIndex(dbPath)
  const payload = JSON.stringify({
    ok: true,
    total: index.total,
    truncated: index.truncated,
    view: 'index',
    tasks: index.tasks,
  }).replace(/</g, '\\u003c')
  return [
    '<system-reminder>',
    `任务板 index 快照（生成时间：${formatLocalIso(now)}；最新以 list_tasks 工具为准）`,
    payload,
    '</system-reminder>',
  ].join('\n')
}