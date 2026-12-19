#!/usr/bin/env node
/**
 * setup.mjs — 幂等安装 / 升级脚本（给 agent 或人执行，可反复运行）
 *
 * 做五件事：
 *   1. 渲染岗位提示词（cluster/prompts/** → agents/）
 *   2. 把 team-poc profile 模板装进 DSH_HOME/profiles/team-poc（替换 <REPO>）
 *   3. 生成 DSH_HOME/cluster-roles.json（替换 <REPO>）
 *   4. 在 profile 目录执行 pnpm install（链接 4 个本地插件）
 *   5. 检查（必要时执行）DSH 构建；最后跑一遍离线链路冒烟
 *
 * 幂等约定：
 *   - 已存在且无需改动的文件不动；
 *   - 只有内容真的变了才写；覆盖前备份为 <file>.bak-<时间戳>；
 *   - 用户已改过的 cordis.patch.yml（如真实 API key / 端点）绝不覆盖，只做 <REPO> 占位替换。
 *
 * 用法：
 *   node cluster/scripts/setup.mjs [选项]
 *     --dsh-home <dir>   指定 DSH_HOME（默认：环境变量 DSH_HOME，否则 ~/.dsh）
 *     --skip-install     跳过 profile 的 pnpm install（调试用）
 *     --no-build         跳过 DSH 构建检查
 *     --build            强制重新构建 DSH（pnpm install + pnpm run build）
 *     --force            强制用模板覆盖 profile 静态文件（package.json / cordis.yml / pnpm-workspace.yaml；不动 cordis.patch.yml 的模型配置）
 *     --json             以 JSON 输出结果（便于 agent 解析）
 *     --help             显示帮助
 *
 * 退出码：0=成功；1=有步骤失败（看输出）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)

function parseArgs(argv) {
  const opts = {
    dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    skipInstall: false,
    noBuild: false,
    forceBuild: false,
    force: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dsh-home') opts.dshHome = argv[++i]
    else if (a === '--skip-install') opts.skipInstall = true
    else if (a === '--no-build') opts.noBuild = true
    else if (a === '--build') opts.forceBuild = true
    else if (a === '--force') opts.force = true
    else if (a === '--json') opts.json = true
    else if (a === '--help' || a === '-h') opts.help = true
    else throw new Error(`未知参数: ${a}`)
  }
  if (!opts.dshHome) throw new Error('--dsh-home 不能为空')
  opts.dshHome = path.resolve(opts.dshHome)
  return opts
}

const HELP = `用法: node cluster/scripts/setup.mjs [选项]
  --dsh-home <dir>   指定 DSH_HOME（默认 $DSH_HOME 或 ~/.dsh）
  --skip-install     跳过 profile 的 pnpm install
  --no-build         跳过 DSH 构建检查
  --build            强制重新构建 DSH（pnpm install + pnpm run build）
  --force            强制用模板覆盖 profile 静态文件（不动 cordis.patch.yml 的模型配置）
  --json             输出 JSON
  --help             显示本帮助`

const toPosix = (p) => p.replace(/\\/g, '/')
const REPO_POSIX = toPosix(REPO)

const steps = []
function record(step, status, detail) {
  steps.push({ step, status, detail })
  if (!opts.json) {
    const tag = { ok: 'OK', skipped: 'SKIP', warning: 'WARN', failed: 'FAIL' }[status] ?? status
    console.log(`[${tag}] ${step}${detail ? ` — ${detail}` : ''}`)
  }
}
let opts

/** 写入文件；内容相同不动；覆盖旧内容前备份。返回 'created' | 'updated' | 'unchanged' */
function writeManaged(file, content) {
  const exists = fs.existsSync(file)
  if (exists) {
    const old = fs.readFileSync(file, 'utf8')
    if (old === content) return 'unchanged'
    fs.copyFileSync(file, `${file}.bak-${STAMP}`)
    fs.writeFileSync(file, content, 'utf8')
    return 'updated'
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
  return 'created'
}

function run(cmd, args, cwd, label) {
  if (!opts.json) console.log(`  $ ${cmd} ${args.join(' ')}  (cwd=${cwd})`)
  const needShell = process.platform === 'win32' && cmd === 'pnpm'
  const r = spawnSync(cmd, args, { cwd, stdio: opts.json ? 'pipe' : 'inherit', encoding: 'utf8', shell: needShell })
  if (r.error) return { ok: false, detail: `${label ?? cmd} 启动失败: ${r.error.message}` }
  if (r.status !== 0) {
    const tail = `${r.stderr ?? ''}${r.stdout ?? ''}`.trim().split('\n').slice(-5).join(' | ')
    return { ok: false, detail: `${label ?? cmd} 退出码 ${r.status}${tail ? `：${tail}` : ''}` }
  }
  return { ok: true, detail: '' }
}

function hasPnpm() {
  const r = spawnSync('pnpm', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' })
  return r.status === 0
}

function main() {
  opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(HELP)
    return 0
  }
  if (!opts.json) {
    console.log(`明鉴 AOS 多岗位集群安装/升级（幂等）`)
    console.log(`  repo     = ${REPO_POSIX}`)
    console.log(`  DSH_HOME = ${opts.dshHome}`)
  }

  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number)
  if (nodeMajor < 24 || (nodeMajor === 24 && nodeMinor < 9)) {
    record('检查 Node.js 版本', 'failed', `当前 Node ${process.versions.node}，DSH 要求 Node >= 24.9.0；请升级 Node.js 后重跑本脚本`)
    return finish()
  }
  record('检查 Node.js 版本', 'ok', `Node ${process.versions.node}`)

  const renderScript = path.join(REPO, 'cluster', 'scripts', 'render-prompts.mjs')
  const tplDir = path.join(REPO, 'cluster', 'profiles', 'team-poc')
  for (const f of [renderScript, path.join(tplDir, 'cordis.patch.yml.template'), path.join(tplDir, 'package.json.template'), path.join(tplDir, 'cordis.yml'), path.join(tplDir, 'pnpm-workspace.yaml'), path.join(REPO, 'cluster', 'config', 'roles.example.json')]) {
    if (!fs.existsSync(f)) {
      record('检查仓库文件', 'failed', `缺少 ${f}`)
      return finish()
    }
  }
  record('检查仓库文件', 'ok', '模板与脚本齐全')

  // 1. 渲染提示词
  {
    const r = run(process.execPath, [renderScript], REPO, 'render-prompts')
    record('渲染岗位提示词 → agents/', r.ok ? 'ok' : 'failed', r.detail || 'cluster/scripts/render-prompts.mjs')
  }

  // 2. profile
  const profileDir = path.join(opts.dshHome, 'profiles', 'team-poc')
  const profileReport = []
  try {
    fs.mkdirSync(profileDir, { recursive: true })

    const staticFiles = [
      ['package.json', path.join(tplDir, 'package.json.template'), true],
      ['cordis.yml', path.join(tplDir, 'cordis.yml'), false],
      ['pnpm-workspace.yaml', path.join(tplDir, 'pnpm-workspace.yaml'), false],
    ]
    for (const [name, src, replaceRepo] of staticFiles) {
      const dest = path.join(profileDir, name)
      // 只有模板文件带 <REPO> 占位；已有用户配置的 package.json 若不强制覆盖，只做占位替换
      const tplText = fs.readFileSync(src, 'utf8')
      let next = replaceRepo ? tplText.replaceAll('<REPO>', REPO_POSIX) : tplText
      if (name === 'package.json' && fs.existsSync(dest) && !opts.force) {
        const cur = fs.readFileSync(dest, 'utf8')
        next = cur.includes('<REPO>') ? cur.replaceAll('<REPO>', REPO_POSIX) : cur
      }
      const result = writeManaged(dest, next)
      profileReport.push(`${name}:${result}`)
      // 校验 JSON
      if (name === 'package.json') JSON.parse(fs.readFileSync(dest, 'utf8'))
    }

    // cordis.patch.yml：存在则只替换 <REPO>（保留用户模型配置），不存在才从模板生成
    const patchDest = path.join(profileDir, 'cordis.patch.yml')
    const tplText = fs.readFileSync(path.join(tplDir, 'cordis.patch.yml.template'), 'utf8')
    if (!fs.existsSync(patchDest)) {
      writeManaged(patchDest, tplText.replaceAll('<REPO>', REPO_POSIX))
      profileReport.push('cordis.patch.yml:created')
    } else {
      const cur = fs.readFileSync(patchDest, 'utf8')
      if (cur.includes('<REPO>')) {
        const result = writeManaged(patchDest, cur.replaceAll('<REPO>', REPO_POSIX))
        profileReport.push(`cordis.patch.yml:${result}(${result === 'updated' ? '已备份' : '占位已替换'})`)
      } else {
        profileReport.push('cordis.patch.yml:unchanged')
      }
    }
    const finalPatch = fs.readFileSync(patchDest, 'utf8')
    const stillPlaceholder = finalPatch.includes('<REPO>')
    if (stillPlaceholder) {
      record('安装 profile 模板 → profiles/team-poc', 'warning', `${profileReport.join(', ')}；cordis.patch.yml 仍含 <REPO>（异常，请检查）`)
    } else {
      record('安装 profile 模板 → profiles/team-poc', 'ok', profileReport.join(', '))
    }
    if (finalPatch.includes('YOUR_API_KEY') || finalPatch.includes('api.example.com')) {
      record('模型端点配置检查', 'warning', 'cordis.patch.yml 仍是占位端点（YOUR_API_KEY / api.example.com），启动前请填入真实模型端点与 Key')
    } else {
      record('模型端点配置检查', 'ok', '已不是占位配置')
    }
    if (finalPatch.includes('HANDOFF.md')) {
      record('上下文自动注入配置检查', 'ok', 'instructionFileCandidates 已含 HANDOFF.md')
    } else {
      record('上下文自动注入配置检查', 'warning', 'cordis.patch.yml 未发现 HANDOFF.md 注入候选；请按模板给每个岗位 preset 的 instructionFileCandidates 追加 HANDOFF.md（脚本不会覆盖你已改过的模型配置）')
    }
  } catch (e) {
    record('安装 profile 模板 → profiles/team-poc', 'failed', String(e.message ?? e))
  }

  // 3. cluster-roles.json
  try {
    const rolesSrc = path.join(REPO, 'cluster', 'config', 'roles.example.json')
    const rolesDest = path.join(opts.dshHome, 'cluster-roles.json')
    const tpl = fs.readFileSync(rolesSrc, 'utf8').replaceAll('<REPO>', REPO_POSIX)
    if (!fs.existsSync(rolesDest)) {
      writeManaged(rolesDest, tpl)
      record('生成 cluster-roles.json', 'ok', rolesDest)
    } else {
      const cur = fs.readFileSync(rolesDest, 'utf8')
      if (cur.includes('<REPO>')) {
        writeManaged(rolesDest, cur.replaceAll('<REPO>', REPO_POSIX))
        record('更新 cluster-roles.json 占位', 'ok', '已替换 <REPO> 并备份旧文件')
      } else {
        record('cluster-roles.json', 'skipped', '已存在且无 <REPO> 占位，保留现配置')
      }
      JSON.parse(fs.readFileSync(rolesDest, 'utf8'))
    }
  } catch (e) {
    record('生成 cluster-roles.json', 'failed', String(e.message ?? e))
  }

  // 4. pnpm install（profile）
  const pnpmOk = opts.skipInstall ? true : hasPnpm()
  if (opts.skipInstall) {
    record('pnpm install（profile）', 'skipped', '--skip-install')
  } else if (!pnpmOk) {
    record('pnpm install（profile）', 'failed', '找不到 pnpm：请先安装 pnpm（如 `npm i -g pnpm` 或 `corepack enable`；本仓要求 pnpm@11.28.5），再重跑本脚本')
  } else {
    const r = run('pnpm', ['install'], profileDir, 'pnpm install')
    record('pnpm install（profile）', r.ok ? 'ok' : 'failed', r.detail || profileDir)
  }

  // 5. DSH 构建检查
  const dshDir = path.join(REPO, 'deepseek-harness')
  const buildMarkers = [
    path.join(dshDir, 'apps', 'cli', 'lib', 'bin.js'),
    path.join(dshDir, 'packages', 'core', 'tools', 'lib', 'index.js'),
    path.join(dshDir, 'apps', 'web', 'dist'),
  ]
  const built = buildMarkers.every((p) => fs.existsSync(p))
  if (opts.noBuild) {
    record('DSH 构建检查', 'skipped', `--no-build（${built ? '当前构建产物存在' : '当前缺少构建产物'}）`)
  } else if (built && !opts.forceBuild) {
    record('DSH 构建检查', 'ok', '构建产物齐全，跳过（需要重建加 --build）')
  } else if (!pnpmOk && !opts.skipInstall) {
    record('DSH 构建', 'failed', '缺构建产物且无 pnpm，无法构建')
  } else {
    const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' })
    if (gitHead.error || gitHead.status !== 0) {
      record('DSH 构建', 'failed', '缺少 .git 或 HEAD 提交：DSH 构建需要 git rev-parse HEAD。请用 git clone 获取仓库，或先在仓库根执行 git init && git add -A && git commit -m init 后重跑；不要用 Download ZIP')
    } else {
      const r1 = run('pnpm', ['install'], dshDir, 'dsh pnpm install')
      const r2 = r1.ok ? run('pnpm', ['run', 'build'], dshDir, 'dsh build') : { ok: false, detail: r1.detail }
      record('DSH 构建', r2.ok ? 'ok' : 'failed', r2.detail || 'pnpm install && pnpm run build（约 10 分钟）')
    }
  }

  // 6. 离线冒烟
  const smoke = path.join(REPO, 'cluster', 'scripts', 'smoke-test.mjs')
  if (fs.existsSync(smoke)) {
    const r = run(process.execPath, [smoke], REPO, 'smoke-test')
    record('离线链路冒烟（smoke-test.mjs）', r.ok ? 'ok' : 'failed', r.detail || '派单→认领→交付→验收 全链路')
  }

  return finish()
}

function finish() {
  const failed = steps.filter((s) => s.status === 'failed').length
  const warnings = steps.filter((s) => s.status === 'warning').length
  if (opts.json) {
    console.log(JSON.stringify({ ok: failed === 0, failed, warnings, steps, repo: REPO_POSIX, dsh_home: opts.dshHome }, null, 2))
  } else {
    console.log('')
    console.log(failed === 0 ? `完成：全部通过${warnings ? `（${warnings} 条警告见上）` : ''}` : `未完成：${failed} 步失败，请按上面 FAIL 处理`)
    if (failed === 0) {
      console.log('下一步：')
      console.log(`  1) 若上面提示模型端点仍是占位：编辑 ${path.join(opts.dshHome, 'profiles', 'team-poc', 'cordis.patch.yml')} 里的 llm-pi-ai（baseURL / Authorization / models）`)
      console.log('  2) 启动：双击仓库根目录的 启动DSH.cmd（或 node run.mjs）')
      console.log('  3) 真实模型冒烟：运行 node cluster/scripts/smoke-model.mjs（按输出的两条提示词在面板的 main、mijiake 两个窗口各发一次）')
    }
  }
  return failed === 0 ? 0 : 1
}

process.exitCode = main()