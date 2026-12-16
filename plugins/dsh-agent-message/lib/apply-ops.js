/**
 * Post-shutdown applier for destructive session operations.
 *
 * A live agent keeps its session log open, so Windows cannot move or rewrite it.
 * The panel therefore writes a job file and exits; run.mjs then invokes this
 * script while nothing holds the files, and finally restarts the panel.
 *
 * Usage: node apply-ops.js <dshHome> <jobFile>
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearSessionContext, deleteSessionData } from './ops.js'

const [dshHome, jobFile] = process.argv.slice(2)

if (dshHome === undefined || jobFile === undefined) {
  console.error('usage: node apply-ops.js <dshHome> <jobFile>')
  process.exit(2)
}

if (!existsSync(jobFile)) {
  console.log('no pending ops file; nothing to do')
  process.exit(0)
}

let job
try {
  job = JSON.parse(readFileSync(jobFile, 'utf8'))
} catch (error) {
  console.error(`pending ops file is unreadable: ${String(error)}`)
  process.exit(1)
}

const results = []
for (const item of job.jobs ?? []) {
  try {
    if (item.action === 'clear') {
      results.push(clearSessionContext(dshHome, item.sessionId))
    } else if (item.action === 'delete') {
      results.push(deleteSessionData(dshHome, item.sessionId))
    } else {
      results.push({ ok: false, error: `unknown action ${String(item.action)}` })
    }
  } catch (error) {
    results.push({ ok: false, action: item.action, sessionId: item.sessionId, error: String(error?.message ?? error) })
  }
}

try {
  writeFileSync(join(dshHome, '_pending-ops.result.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2))
} catch {
  // result file is diagnostic only
}

for (const item of results) {
  if (item.ok) {
    console.log(`ok   ${item.action} ${item.sessionId ?? ''}`.trim())
  } else {
    console.error(`fail ${item.action ?? ''} ${item.sessionId ?? ''} ${item.error ?? ''}`.trim())
  }
}

rmSync(jobFile, { force: true })
process.exit(results.every((item) => item.ok !== false) ? 0 : 1)
