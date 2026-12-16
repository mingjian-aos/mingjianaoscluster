/**
 * Session file operations shared by the in-process handler and the
 * post-shutdown apply-ops runner.
 *
 * Two destructive operations live here:
 *  - clearSessionContext: truncate the session log back to its header frame so
 *    the conversation history is really gone, while the session (id, cwd, title,
 *    preset) survives. The header is the first zstd frame; later events are
 *    appended as extra frames.
 *  - deleteSessionData: move the session directory out of the sessions tree into
 *    _trash so the session disappears from the panel.
 *
 * Both keep a timestamped copy under <DSH_HOME>/_trash so a mistake is recoverable
 * by hand.
 */
import {
  copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** Zstandard frame magic, little endian. */
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Timestamp usable in a directory name. */
function stamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Directory entries, empty on a missing/unreadable directory. */
function entries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/** Session directories (one per encoded cwd) holding this sessionId. */
export function findSessionDirs(dshHome, sessionId) {
  const root = join(dshHome, 'sessions')
  const out = []
  for (const entry of entries(root)) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name, sessionId)
    if (existsSync(dir)) out.push(dir)
  }
  return out
}

/** Persisted log files for one session. */
export function findSessionLogs(dshHome, sessionId) {
  const out = []
  for (const dir of findSessionDirs(dshHome, sessionId)) {
    for (const file of entries(dir)) {
      if (file.isFile() && file.name.endsWith('.zstd')) out.push(join(dir, file.name))
    }
  }
  return out
}

/**
 * Length of the leading zstd frame (the session header) and its decompressed bytes.
 * Node's one-shot zstd decoder returns only the first frame, so candidates are
 * the subsequent frame magic offsets; a prefix is accepted only when it decodes
 * to exactly the header.
 */
function headerFrame(raw) {
  const header = zstdDecompressSync(raw)
  let at = raw.indexOf(MAGIC, 1)
  while (at !== -1) {
    try {
      if (zstdDecompressSync(raw.subarray(0, at)).equals(header)) return { boundary: at, header }
    } catch {
      // not a frame boundary: keep scanning
    }
    at = raw.indexOf(MAGIC, at + 1)
  }
  return { boundary: -1, header }
}

/** Drop the per-session projection cache so nothing replays stale history. */
export function clearProjcache(dshHome, sessionId) {
  const root = join(dshHome, 'storages', 'session_projcache', 'sessions')
  const removed = []
  for (const entry of entries(root)) {
    if (!entry.name.includes(sessionId)) continue
    const target = join(root, entry.name)
    try {
      rmSync(target, { recursive: true, force: true })
      removed.push(entry.name)
    } catch {
      // leave it; a stale cache is not fatal
    }
  }
  return removed
}

/**
 * Really erase a session's conversation history, keeping the session itself.
 * @returns before/after byte counts plus the backup location.
 */
export function clearSessionContext(dshHome, sessionId) {
  const logs = findSessionLogs(dshHome, sessionId)
  if (logs.length === 0) throw new Error(`清空上下文失败：找不到会话日志 ${sessionId}`)
  const backupDir = join(dshHome, '_trash', `clear_${stamp()}`)
  mkdirSync(backupDir, { recursive: true })
  const results = []
  for (const log of logs) {
    const raw = readFileSync(log)
    const { boundary } = headerFrame(raw)
    if (boundary <= 0) {
      results.push({ log, skipped: true, reason: '该会话没有历史，已是空上下文' })
      continue
    }
    copyFileSync(log, join(backupDir, `${basename(dirname(log))}__${basename(log)}`))
    writeFileSync(log, raw.subarray(0, boundary))
    results.push({ log, beforeBytes: raw.length, afterBytes: boundary })
  }
  return {
    ok: true,
    action: 'clear',
    sessionId,
    backupDir,
    logs: results,
    projcacheRemoved: clearProjcache(dshHome, sessionId),
  }
}

/** Remove one session from workspace.json without touching anything else. */
export function forgetWorkspaceRefs(dshHome, sessionId) {
  const file = join(dshHome, 'storages', 'workspace.json')
  if (!existsSync(file)) return { patched: false }
  let data
  try {
    data = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { patched: false, reason: 'workspace.json 无法解析，跳过引用清理' }
  }
  let changed = 0
  const tables = data?.tables ?? {}
  for (const box of Object.values(tables)) {
    if (box === null || typeof box !== 'object') continue
    for (const row of Object.values(box)) {
      if (row === null || typeof row !== 'object') continue
      for (const key of ['sessionIds', 'archivedSessionIds', 'pinnedSessionIds']) {
        const list = row[key]
        if (!Array.isArray(list)) continue
        const kept = list.filter((id) => id !== sessionId)
        if (kept.length !== list.length) {
          row[key] = kept
          changed += 1
        }
      }
    }
  }
  for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
    const list = data?.global?.[key]
    if (!Array.isArray(list)) continue
    const kept = list.filter((id) => id !== sessionId)
    if (kept.length !== list.length) {
      data.global[key] = kept
      changed += 1
    }
  }
  if (changed > 0) writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
  return { patched: changed > 0, changed }
}

/**
 * Remove a session for good: its log directory moves into _trash, its caches and
 * workspace references are dropped.
 */
export function deleteSessionData(dshHome, sessionId) {
  const dirs = findSessionDirs(dshHome, sessionId)
  if (dirs.length === 0) throw new Error(`删除失败：找不到会话 ${sessionId} 的目录`)
  const trashDir = join(dshHome, '_trash', `delete_${stamp()}`)
  mkdirSync(trashDir, { recursive: true })
  const moved = []
  for (const dir of dirs) {
    const dest = join(trashDir, `${basename(dirname(dir))}__${sessionId}`)
    try {
      renameSync(dir, dest)
    } catch {
      // Directory still held: copy then best-effort remove.
      cpSync(dir, dest, { recursive: true })
      rmSync(dir, { recursive: true, force: true })
    }
    moved.push(dest)
    // Drop the now-empty encoded-cwd parent so nothing lingers in the tree.
    try {
      const parent = dirname(dir)
      if (entries(parent).length === 0) rmSync(parent, { recursive: true, force: true })
    } catch {
      // non-fatal
    }
  }
  return {
    ok: true,
    action: 'delete',
    sessionId,
    trashDir,
    moved,
    projcacheRemoved: clearProjcache(dshHome, sessionId),
    workspaceRefs: forgetWorkspaceRefs(dshHome, sessionId),
  }
}
