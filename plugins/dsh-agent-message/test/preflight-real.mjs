/**
 * preflight-real.mjs — 拿真实 DSH_HOME 的**副本**做只读预检：
 * 集群当前 ACTIVE 走一遍 evaluateTarget，确认上线后不会误拒现有窗口。
 * 不写真实 sessions/、不写真实 state/（锁与 ticket 都落在副本里）。
 *
 * 用法：node ./test/preflight-real.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REAL = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
const CLONE = path.join(os.tmpdir(), `dsh-preflight-${process.pid}`)

fs.rmSync(CLONE, { recursive: true, force: true })
fs.mkdirSync(CLONE, { recursive: true })
fs.cpSync(path.join(REAL, 'sessions'), path.join(CLONE, 'sessions'), { recursive: true })
fs.mkdirSync(path.join(CLONE, 'storages'), { recursive: true })
fs.copyFileSync(path.join(REAL, 'storages', 'workspace.json'), path.join(CLONE, 'storages', 'workspace.json'))

const { evaluateTarget } = await import('../lib/deliver.js')
const guard = (await import('../lib/deliver.js')).guard

const rows = guard.resolveRoles(CLONE)
console.log(`副本 = ${CLONE}`)
console.log('role\tACTIVE\tsize\t结果')
let bad = 0
for (const [key, row] of [...rows.entries()].sort((a, b) => a[1].role.localeCompare(b[1].role))) {
  if (!row.active) {
    console.log(`${row.role}\t<无 ACTIVE>\t-\t该岗没窗口（dispatch 也是禁发，口径一致）`)
    continue
  }
  let verdict = '放行'
  try {
    const g = evaluateTarget({ home: CLONE, sessionId: row.active.sid })
    verdict = `放行${g.notes.length > 0 ? `（${g.notes[0]}）` : ''}`
  } catch (error) {
    verdict = `被拒 ${error.code ?? ''} ${error.message}`
    bad++
  }
  console.log(`${row.role}\t${row.active.sid}\t${row.active.info.size}\t${verdict}`)
}

console.log(`\n误拒数=${bad}`)
fs.rmSync(CLONE, { recursive: true, force: true })
process.exit(bad === 0 ? 0 : 1)
