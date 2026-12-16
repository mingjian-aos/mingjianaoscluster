/**
 * fixture-home.mjs — 给老测试造一份临时 DSH_HOME（sessions/ + workspace.json）。
 *
 * 2026-11-23 起 send_to_agent 只认「真实存在且是岗位 ACTIVE」的 sessionId，
 * 老测试里拿 roster 逻辑名当投递目标会直接被白名单拒绝，故统一改成
 * 「UUID 目标 + 临时盘」，标签/忙态等断言保持不变。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** `C:\cluster\mijiake` → `--C-cluster-mijiake--`（与宿主 sessions/ 目录命名一致）。 */
function encodeProjDir(wsPath) {
  const core = wsPath.replace(/\\/g, '/').replace(/^(\w):/, '$1').split('/')
  return `--${core.join('-')}--`
}

/**
 * @param {Array<{path:string, sessions:Array<{sid:string, size:number}>}>} specs
 * @returns {{home:string, cleanup:() => void, sessionCount:() => number}}
 */
export function makeFixtureHome(specs) {
  const home = path.join(os.tmpdir(), `dsh-fixture-${process.pid}-${Date.now()}`)
  const sessionsRoot = path.join(home, 'sessions')
  fs.mkdirSync(sessionsRoot, { recursive: true })
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.mkdirSync(path.join(home, 'state'), { recursive: true })

  const workspaces = {}
  specs.forEach((spec, index) => {
    const projDir = path.join(sessionsRoot, encodeProjDir(spec.path))
    fs.mkdirSync(projDir, { recursive: true })
    for (const s of spec.sessions) {
      const dir = path.join(projDir, s.sid)
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, 'session.v4.jsonl.zstd')
      fs.writeFileSync(file, Buffer.alloc(s.size, 0x61))
    }
    workspaces[`w${index}`] = { path: spec.path, sessionIds: spec.sessions.map(s => s.sid) }
  })

  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({ tables: { workspaces } }))

  return {
    home,
    cleanup() { try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ } },
    sessionCount() {
      let n = 0
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.isDirectory()) walk(path.join(d, e.name))
          else if (e.name === 'session.v4.jsonl.zstd') n++
        }
      }
      walk(sessionsRoot)
      return n
    },
  }
}
