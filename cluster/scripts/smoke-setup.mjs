#!/usr/bin/env node
/**
 * smoke-setup.mjs — 安装脚本幂等冒烟（不需要模型、Key、网络、pnpm）
 *
 * 在临时 DSH_HOME 里对真实 setup.mjs 连续跑两遍（--skip-install --no-build）：
 *   1. 第一遍：校验渲染提示词、profile 模板安装、<REPO> 替换、角色表生成
 *   2. 第二遍：预先填入模型配置，校验不覆盖用户配置、不产生多余备份、幂等 unchanged
 *
 * 用法：node cluster/scripts/smoke-setup.mjs [--json]
 * 退出码：0=全部通过；1=有失败
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const SETUP = path.join(HERE, 'setup.mjs')
const jsonMode = process.argv.includes('--json')
const toPosix = (p) => p.replace(/\\/g, '/')
const REPO_POSIX = toPosix(REPO)

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mingjianaos-setup-smoke-'))
const results = []

function check(name, fn) {
  try {
    const detail = fn()
    results.push({ name, pass: true, detail: detail ?? '' })
    if (!jsonMode) console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (e) {
    const msg = String(e?.message ?? e)
    results.push({ name, pass: false, detail: msg })
    if (!jsonMode) console.log(`  FAIL  ${name} — ${msg}`)
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }

function runSetup() {
  const r = spawnSync(process.execPath, [
    SETUP, '--dsh-home', TMP, '--skip-install', '--no-build', '--json',
  ], { cwd: REPO, encoding: 'utf8' })
  let parsed = null
  try { parsed = JSON.parse(r.stdout) } catch { /* keep null */ }
  return { r, parsed }
}

const profileDir = path.join(TMP, 'profiles', 'team-poc')
const patchFile = path.join(profileDir, 'cordis.patch.yml')
const pkgFile = path.join(profileDir, 'package.json')
const rolesFile = path.join(TMP, 'cluster-roles.json')

let first
try {
  first = runSetup()

  check('setup.mjs 第一遍退出码 0 且输出合法 JSON', () => {
    const out = `${first.r.stdout ?? ''}${first.r.stderr ?? ''}`
    assert(first.r.status === 0, `exit=${first.r.status} ${out.trim().slice(0, 400)}`)
    assert(first.parsed && first.parsed.ok === true, `JSON 解析失败或 ok!=true: ${out.trim().slice(0, 400)}`)
    return `steps=${first.parsed.steps.length} warnings=${first.parsed.warnings}`
  })

  check('第一遍生成 profile 模板（package.json / cordis.yml / pnpm-workspace.yaml / cordis.patch.yml）', () => {
    for (const name of ['package.json', 'cordis.yml', 'pnpm-workspace.yaml', 'cordis.patch.yml']) {
      assert(fs.existsSync(path.join(profileDir, name)), `缺少 ${name}`)
    }
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
    assert(pkg.packageManager === 'pnpm@11.28.5', `packageManager=${pkg.packageManager}`)
    assert(String(pkg.dependencies?.['dsh-team-board']).startsWith(`link:${REPO_POSIX}/plugins/`), '插件 link 路径未替换为仓库路径')
    const patch = fs.readFileSync(patchFile, 'utf8')
    assert(!patch.includes('<REPO>'), 'cordis.patch.yml 仍含 <REPO>')
    const roles = fs.readFileSync(rolesFile, 'utf8')
    assert(!roles.includes('<REPO>'), 'cluster-roles.json 仍含 <REPO>')
    assert(JSON.parse(roles).roles?.length === 8, '角色表不是 8 岗')
    return '4 个 profile 文件 + 8 岗角色表'
  })

  check('第一遍占位端点给出 warning（不视为失败）', () => {
    const warn = first.parsed?.steps?.find((s) => s.step === '模型端点配置检查')
    assert(warn && warn.status === 'warning', `端点检查状态=${warn?.status}`)
    return warn.detail
  })

  // 模拟用户填入真实模型配置，第二遍必须保留
  const custom = fs.readFileSync(patchFile, 'utf8')
    .replace('Bearer YOUR_API_KEY', 'Bearer SMOKE-KEEP-ME')
    .replace('https://api.example.com/v1', 'https://smoke.local/v1')
  fs.writeFileSync(patchFile, custom, 'utf8')

  const beforeBaks = fs.readdirSync(profileDir).filter((f) => f.includes('.bak-'))
  const second = runSetup()

  check('setup.mjs 第二遍退出码 0、无警告（幂等）', () => {
    const out = `${second.r.stdout ?? ''}${second.r.stderr ?? ''}`
    assert(second.r.status === 0, `exit=${second.r.status} ${out.trim().slice(0, 400)}`)
    assert(second.parsed && second.parsed.ok === true && second.parsed.warnings === 0, `ok=${second.parsed?.ok} warnings=${second.parsed?.warnings}`)
    const profileStep = second.parsed.steps.find((s) => s.step.startsWith('安装 profile 模板'))
    assert(String(profileStep?.detail).includes('cordis.patch.yml:unchanged'), `profile 步骤=${profileStep?.detail}`)
    return profileStep.detail
  })

  check('第二遍保留用户模型配置且不产生新备份', () => {
    const after = fs.readFileSync(patchFile, 'utf8')
    assert(after.includes('Bearer SMOKE-KEEP-ME'), '用户 API Key 被覆盖')
    assert(after.includes('https://smoke.local/v1'), '用户 baseURL 被覆盖')
    const afterBaks = fs.readdirSync(profileDir).filter((f) => f.includes('.bak-'))
    assert(afterBaks.length === beforeBaks.length, `备份数量变化：${beforeBaks.length} -> ${afterBaks.length}`)
    return '模型配置保留，无新增备份'
  })
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.pass)
if (jsonMode) {
  console.log(JSON.stringify({ ok: failed.length === 0, total: results.length, failed: failed.length, results }, null, 2))
} else {
  console.log('')
  console.log(failed.length === 0 ? `安装脚本冒烟通过：${results.length}/${results.length}` : `安装脚本冒烟失败：${failed.length} 项失败（共 ${results.length}）`)
}
process.exitCode = failed.length === 0 ? 0 : 1