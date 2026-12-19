#!/usr/bin/env node
/**
 * test-all.mjs — 一键跑全部离线测试（本机与 CI 共用；不需要 pnpm / 网络 / 模型 Key）
 *
 * 依次执行：6 个插件的离线测试 + 集群冒烟（smoke-test / smoke-setup / smoke-docs）。
 * 任一项退出码非 0 即整轮失败；最后打印汇总。
 *
 * 用法：node cluster/scripts/test-all.mjs [--json]
 * 退出码：0=全部通过；1=有失败
 */
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const jsonMode = process.argv.includes('--json')

/** [cwd 相对仓库根, 入口文件, 额外参数[]]（额外参数原样排在入口文件之前） */
const CASES = [
  ['plugins/dsh-agent-message', 'test/test-labels.mjs', []],
  ['plugins/dsh-agent-message', 'test/test-origin.mjs', []],
  ['plugins/dsh-agent-message', 'test/test-busyguard.mjs', []],
  ['plugins/dsh-agent-message', 'test/test-client-menu.mjs', []],
  ['plugins/dsh-agent-message', 'test/test-save-clear.mjs', []],
  ['plugins/dsh-agent-message', 'test/test-target-guard.mjs', ['--import', './test/stub-register.mjs']],
  ['plugins/dsh-notes', 'test/test-notes.mjs', []],
  ['plugins/dsh-team-board', 'test/test-board.mjs', []],
  ['plugins/dsh-team-board', 'test/test-claim-reject-archive.mjs', []],
  ['plugins/dsh-team-board', 'test/test-submit-append.mjs', []],
  ['plugins/dsh-team-board', 'test/test-board-snapshot.mjs', []],
  ['plugins/dsh-workspace-titles', 'test/test-titles.mjs', []],
  ['plugins/dsh-tool-thinking', 'test/tool-thinking.test.mjs', ['--test']],
  ['plugins/dsh-tool-thinking', 'test/negative.test.mjs', ['--test']],
  ['plugins/dsh-cluster-dispatch', 'test/test-dispatch.mjs', []],
  ['.', 'cluster/scripts/smoke-test.mjs', []],
  ['.', 'cluster/scripts/smoke-setup.mjs', []],
  ['.', 'cluster/scripts/smoke-docs.mjs', []],
]

const results = []
for (const [cwd, entry, extra] of CASES) {
  // extra 里的参数原样排在入口脚本之前（如 --import ./test/stub-register.mjs、--test）
  const argv = extra.length ? [...extra, entry] : [entry]
  const started = Date.now()
  const r = spawnSync(process.execPath, argv, { cwd: path.join(REPO, cwd), encoding: 'utf8', timeout: 180_000 })
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim()
  const last = output.split(/\r?\n/).filter(Boolean).pop() ?? ''
  const ok = r.status === 0
  const label = cwd === '.' ? entry : `${cwd} ${entry.replace(/^test\//, '')}`
  results.push({ label, ok, code: r.status, ms: Date.now() - started, summary: last.slice(0, 160) })
  if (!jsonMode) console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  (${Date.now() - started} ms)  ${last.slice(0, 120)}`)
  if (!ok && !jsonMode) console.log(output.split(/\r?\n/).slice(-25).map((l) => `      ${l}`).join('\n'))
}

const failed = results.filter((r) => !r.ok)
if (jsonMode) {
  console.log(JSON.stringify({ ok: failed.length === 0, total: results.length, failed: failed.length, results }, null, 2))
} else {
  console.log('')
  console.log(failed.length === 0
    ? `全部通过：${results.length}/${results.length} 套`
    : `有失败：${failed.length} 套失败（共 ${results.length} 套）— ${failed.map((f) => f.label).join(', ')}`)
}
process.exitCode = failed.length === 0 ? 0 : 1