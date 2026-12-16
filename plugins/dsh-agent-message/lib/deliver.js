/**
 * deliver.js — `send_to_agent` 的目标判定闸门（纯逻辑，无宿主依赖，可离线测试）。
 *
 * 闸门顺序（任一条不过就抛 DeliveryRejected，带 TARGET_* 码）：
 *   ① ticket（可选）：只认 ticket 内的 sid/role，伪造/过期直接拒；
 *   ② 逻辑名：roster 逻辑名（*-session）一律拒收；
 *   ③ 白名单：sid 必须在 sessions/ 下真实存在，且属于目标岗位；
 *   ④ ACTIVE：非 ticket 路径下，sid 必须等于该岗位的 ACTIVE；
 *   ⑤ 失败锁定：该岗位锁在别的 sid 上时拒收（只能重投同一 id）。
 * 之后的「有没有活着的 agent / 是否忙 / 送达」由 index.js 完成，失败同样落锁。
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const guard = require('./target-guard.cjs')

/** 被判据拦下时抛的错误：code 便于调用方与测试断言。 */
export class DeliveryRejected extends Error {
  constructor(code, message, extra) {
    super(message)
    this.name = 'DeliveryRejected'
    this.code = code
    if (extra !== undefined) Object.assign(this, extra)
  }
}

const DISPATCH_CMD = process.env.DSH_CLUSTER_DISPATCH
  ?? `node "${join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dsh-cluster-dispatch', 'bin', 'dispatch.cjs')}"`
const HINT_HOW = '正确做法：`' + DISPATCH_CMD + ' <role>` 取 ACTIVE 再用它投递；'
  + '或用 `dispatch.cjs <岗位> --issue-ticket` 签发的 ticket（60s 内有效）。'

const fmtTime = (iso) => {
  try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }) } catch { return String(iso) }
}

/**
 * 判定投递目标。
 * @param options.home      DSH_HOME（sessions/ 与 workspace.json 的根）
 * @param options.sessionId 调用方给的 sessionId（可空，ticket 路径下忽略）
 * @param options.ticket    dispatch.cjs --issue-ticket 签发的 ticket（可空）
 * @param options.role      调用方声明的目标岗位（可空；用于抓「手填别岗位 UUID」）
 * @param options.aliases   岗位别名表（roster id / 中文名 → 工作盘路径）
 * @returns {{sid:string, roleKey:string, rolePath:string, roleName:string, via:'ticket'|'active', notes:string[]}}
 */
export function evaluateTarget(options) {
  const home = guard.resolveHome(options.home)
  const aliases = options.aliases || {}
  const notes = []
  let rawSid = String(options.sessionId ?? '').trim()
  let rawTicket = String(options.ticket ?? '').trim()
  let declaredRole = String(options.role ?? '').trim()

  if (rawSid === '' && rawTicket === '') {
    throw new DeliveryRejected(
      'TARGET_NOT_ALLOWLISTED',
      `send_to_agent: 必须给 sessionId（dispatch.cjs 的 ACTIVE）或 ticket；两者都没给。${HINT_HOW}`,
    )
  }

  let sid = ''
  let roleFromTicket = ''
  let via = 'active'

  if (rawTicket !== '') {
    const checked = guard.verifyTicket(home, rawTicket)
    if (!checked.ok) {
      throw new DeliveryRejected(
        `TARGET_${checked.code}`,
        `send_to_agent: ticket 不可用（${checked.reason}）。🚫 不要伪造/复用 ticket，也不要换 id 重试；${HINT_HOW}`,
      )
    }
    // 「带 ticket 时只认 ticket 内 sid」：外面的 sessionId 一律不作数。
    if (rawSid !== '' && rawSid !== checked.sid) {
      notes.push(`ticket 权威：已忽略调用方 sessionId="${rawSid}"，按 ticket 内 sid 投递`)
    }
    sid = checked.sid
    roleFromTicket = checked.role
    via = 'ticket'
    if (declaredRole !== '' && guard.normalizePath(declaredRole) !== roleFromTicket) {
      throw new DeliveryRejected(
        'TARGET_ROLE_MISMATCH',
        `send_to_agent: ticket 属于岗位「${roleFromTicket}」，但调用方声明的 role 是「${declaredRole}」→ 拒收。${HINT_HOW}`,
      )
    }
    declaredRole = ''
  } else {
    sid = rawSid
  }

  // ③ 白名单：sessions/ 下真实存在。
  const disk = guard.scanSessions(home)
  const entry = disk.get(sid)
  const logical = guard.isLogicalName(sid)
  if (!entry) {
    throw new DeliveryRejected(
      'TARGET_NOT_ALLOWLISTED',
      logical
        ? `send_to_agent: 目标「${sid}」是 roster 逻辑名（*-session），且 sessions/ 下没有它的真实窗口 —— 投进去 host 会按该 id 新建会话、把用户眼前的窗口挤掉，白名单直接拒收。${HINT_HOW}`
        : `send_to_agent: 目标「${sid}」在 sessions/ 下不存在（不是任何岗位的真实会话窗口），拒收。${HINT_HOW}`,
    )
  }
  const roleKeyOfSid = guard.normalizePath(entry.wsPath)
  if (roleKeyOfSid === '') {
    throw new DeliveryRejected(
      'TARGET_NOT_ALLOWLISTED',
      `send_to_agent: 目标「${sid}」所在工程目录无法解析（${entry.projDir}），拒收。${HINT_HOW}`,
    )
  }

  // 岗位归属：ticket 给了 role 就用它；否则按会话所在工作盘判定。
  let roleKey = roleFromTicket !== '' ? roleFromTicket : roleKeyOfSid
  if (roleKey !== roleKeyOfSid) {
    throw new DeliveryRejected(
      'TARGET_ROLE_MISMATCH',
      `send_to_agent: 目标「${sid}」属于岗位「${roleKeyOfSid}」，但声明/签发的岗位是「${roleKey}」→ 拒收。${HINT_HOW}`,
    )
  }
  if (declaredRole !== '') {
    const wanted = guard.resolveRoleKey(declaredRole, guard.resolveRoles(home), aliases)
    if (wanted === null) {
      throw new DeliveryRejected(
        'TARGET_NOT_ALLOWLISTED',
        `send_to_agent: 无法识别岗位「${declaredRole}」→ 拒收。${HINT_HOW}`,
      )
    }
    if (wanted !== roleKeyOfSid) {
      throw new DeliveryRejected(
        'TARGET_ROLE_MISMATCH',
        `send_to_agent: 目标「${sid}」属于岗位「${roleKeyOfSid}」，与声明的目标岗位「${declaredRole}」不一致 → 拒收（手填别岗位 UUID）。${HINT_HOW}`,
      )
    }
    roleKey = wanted
  }

  // 逻辑名裁决：默认拒收；唯一例外是它「正是该岗位当前 ACTIVE 的真窗口」——
  // 此时它已经是被 dispatch 解析出来的 ACTIVE，不再是盲写的 roster 名。
  // 为什么不能一刀切：main / tianshi / lafeier 三个岗位的活窗口就叫 *-session
  // （实测 578 KB / 69 KB / 112 KB），全拒会立刻切断「傻大包→天使/拉斐尔」现有通信。
  if (logical) {
    const rowsNow = guard.resolveRoles(home)
    const rowNow = rowsNow.get(roleKey)
    const shell = guard.isShellSession(entry)
    const realActive = !shell
      && rowNow && rowNow.active && rowNow.active.sid === sid
      && entry.size >= guard.MIN_SESSION_BYTES
    if (!realActive) {
      if (shell) {
        throw new DeliveryRejected(
          'TARGET_SHELL',
          `send_to_agent: 目标「${sid}」是重启/preset 物化的空壳会话（零真实轮次，${entry.size} B）→ 禁投：投逻辑名会让 host 按该 id 新建/复用会话，把用户眼前的窗口挤掉。${HINT_HOW}`,
        )
      }
      throw new DeliveryRejected(
        'TARGET_NOT_ALLOWLISTED',
        `send_to_agent: 目标「${sid}」是 roster 逻辑名（*-session），且不是岗位「${roleKey}」当前的 ACTIVE 真窗口`
        + (rowNow && rowNow.active ? `（当前 ACTIVE=${rowNow.active.sid}）` : '（该岗位当前无 ACTIVE，只剩空壳/无窗口）')
        + ' → 拒收：投逻辑名会让 host 按该 id 新建/复用会话，把用户眼前的窗口挤掉。'
        + HINT_HOW,
      )
    }
    notes.push(`「${sid}」是逻辑名，但正是 dispatch 可解析出的 ACTIVE 真窗口（${entry.size} B）→ 按 ACTIVE 放行`)
  }

  // ④ 失败锁定（无时间窗）：岗位锁在别的 sid 上时，换 id 一律先拒（带告警）。
  //    放在 ACTIVE 之前，是为了让「失败后换 id」统一落到 TARGET_LOCKED，
  //    而不是被 ACTIVE 闸门顺手挡掉——两者都要拒，但只有锁会明确告警。
  const locks = guard.readLocks(home)
  const lock = locks[roleKey]
  if (lock && String(lock.sid) !== sid) {
    throw new DeliveryRejected(
      'TARGET_LOCKED',
      `send_to_agent: ⚠️ 岗位「${roleKey}」已锁定在失败目标「${lock.sid}」（${fmtTime(lock.at)}，原因 ${lock.code}）。`
      + `只能重投同一 id「${lock.sid}」；换 id 必须先 \`${DISPATCH_CMD} ${guard.roleNameOfPath(roleKey)}\` 重新解析，`
      + `或由管理员 \`dispatch.cjs ${guard.roleNameOfPath(roleKey)} --unlock\` 解锁。🚫 禁止换 id 重试。`,
      { lockedSid: lock.sid, lockedAt: lock.at, lockedCode: lock.code },
    )
  }

  // 空壳：文件存在但没有真实轮次，投进去等于在没人看的窗口里开新会话。
  if (entry.size < guard.MIN_SESSION_BYTES) {
    guard.writeLock(home, roleKey, sid, 'TARGET_SHELL')
    throw new DeliveryRejected(
      'TARGET_NOT_ACTIVE',
      `send_to_agent: 目标「${sid}」是空壳会话（${entry.size} B < ${guard.MIN_SESSION_BYTES} B，疑清上下文/重启后未开轮），禁投。`
      + `该岗位当前无可用窗口，报调度岗开窗口。${HINT_HOW}`,
    )
  }

  // ⑤ ACTIVE：非 ticket 路径必须正好是该岗位的 ACTIVE。
  if (via === 'active') {
    const rows = guard.resolveRoles(home)
    const row = rows.get(roleKey)
    if (!row || !row.active) {
      guard.writeLock(home, roleKey, sid, 'TARGET_NOT_ACTIVE')
      throw new DeliveryRejected(
        'TARGET_NOT_ACTIVE',
        `send_to_agent: 岗位「${roleKey}」当前没有 ACTIVE（无真实窗口，或只剩空壳）→ 拒收，报调度岗开窗口。${HINT_HOW}`,
      )
    }
    if (row.active.sid !== sid) {
      guard.writeLock(home, roleKey, sid, 'TARGET_NOT_ACTIVE')
      throw new DeliveryRejected(
        'TARGET_NOT_ACTIVE',
        `send_to_agent: 目标「${sid}」不是岗位「${roleKey}」的 ACTIVE（当前 ACTIVE=${row.active.sid}）→ 拒收。`
        + '🚫 禁手写/猜 id；只认 dispatch.cjs 打印的那一个。' + HINT_HOW,
      )
    }
  }

  return {
    sid,
    roleKey,
    rolePath: roleKey,
    roleName: guard.roleNameOfPath(roleKey),
    via,
    notes,
  }
}

export { guard }
