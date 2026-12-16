#!/usr/bin/env node
/**
 * DSH 集群启动器（窗口＝服务；关闭本窗口即停止 DSH）。
 *
 * - 启动 `deepseek-harness` 的 team-poc profile（等价 `pnpm dsh team-poc`，但不需要 pnpm）
 * - 输出写到 <DSH_HOME>/web.log，同时转发到当前窗口
 * - **默认由 DSH 自己用默认浏览器打开面板（带 token）**；只有传了 `--no-browser`
 *   才加 `--no-open` 禁止自动开浏览器（这是可选开关，不是唯一用法）
 * - 清空上下文/删除会话的降级路径（<DSH_HOME>/_pending-ops.json）会在进程退出后
 *   先执行 apply-ops.js 再自动重启，与集群原启动器行为一致
 *
 * 用法：node run.mjs [--no-browser]
 */
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const SRC = join(ROOT, 'deepseek-harness')
const PROFILE = 'team-poc'
const HOME = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
  ? process.env.DSH_HOME
  : join(homedir(), '.dsh')
const LOG = join(HOME, 'web.log')
const URL_FILE = join(HOME, '.dsh-launcher-url')
const PENDING = join(HOME, '_pending-ops.json')
const APPLY_OPS = join(ROOT, 'plugins', 'dsh-agent-message', 'lib', 'apply-ops.js')
const TITLE_MAP = join(ROOT, 'cluster', 'config', 'workspace-titles.json')
const NO_BROWSER = process.argv.includes('--no-browser')

function readPort() {
  try {
    const text = readFileSync(join(HOME, 'profiles', PROFILE, 'cordis.patch.yml'), 'utf8')
    const m = text.match(/- id:\s*webserver[\s\S]{0,400}?\bport:\s*(\d+)/)
    if (m) return Number(m[1])
  } catch { /* use default */ }
  return 3082
}
const PORT = readPort()

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const done = (value) => { socket.destroy(); resolve(value) }
    socket.setTimeout(600)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function openBrowser(url) {
  if (NO_BROWSER) return
  try {
    let cmd
    let args
    if (process.platform === 'win32') { cmd = 'cmd'; args = ['/c', 'start', '', url] }
    else if (process.platform === 'darwin') { cmd = 'open'; args = [url] }
    else { cmd = 'xdg-open'; args = [url] }
    const p = spawn(cmd, args, { stdio: 'ignore', detached: true })
    p.on('error', () => {})
    p.unref()
  } catch { /* browser open is best-effort */ }
}

function killTree(child) {
  if (child === null || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
    }
  } catch { /* ignore */ }
}

let current = null
process.on('SIGINT', () => {
  console.log('\n[launcher] 收到 Ctrl+C，正在停止 DSH ...')
  const child = current
  if (child !== null) {
    setTimeout(() => killTree(child), 4000).unref()
  }
})

async function main() {
  if (!existsSync(join(SRC, 'apps', 'cli', 'src', 'bin.ts'))) {
    console.error(`[launcher] 找不到 ${SRC}\\apps\\cli\\src\\bin.ts —— 请确认本脚本放在仓库根目录。`)
    return 1
  }
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 24 || (major === 24 && minor < 9)) {
    console.error(`[launcher] 当前 Node.js 版本为 ${process.versions.node}，DSH 要求 >= 24.9.0。请升级 Node.js 24.9+ 后再启动。`)
    return 1
  }
  mkdirSync(HOME, { recursive: true })

  if (await portOpen(PORT)) {
    console.log(`[launcher] 端口 ${PORT} 已在运行（DSH 已经启动），直接打开面板。`)
    let url = `http://127.0.0.1:${PORT}/`
    try {
      const saved = readFileSync(URL_FILE, 'utf8').trim()
      if (saved.startsWith('http://127.0.0.1:')) url = saved
    } catch { /* no saved url */ }
    if (!NO_BROWSER) openBrowser(url)
    return 0
  }

  const missing = []
  if (!existsSync(join(SRC, 'node_modules', 'tsx', 'package.json'))) missing.push('deepseek-harness/node_modules（依赖未安装）')
  if (!existsSync(join(SRC, 'apps', 'web', 'dist'))) missing.push('deepseek-harness/apps/web/dist（Web 构建产物缺失）')
  if (missing.length > 0) {
    console.error('[launcher] 尚未完成安装/构建，缺少：')
    for (const item of missing) console.error(`  - ${item}`)
    console.error('[launcher] 请先在仓库根执行：node cluster/scripts/setup.mjs')
    return 1
  }

  for (;;) {
    try { writeFileSync(LOG, '') } catch { /* log is best-effort */ }
    console.log('[launcher] 正在启动 DSH（关闭本窗口即停止）...')
    const child = spawn(
      process.execPath,
      [
        '--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', PROFILE,
        ...(NO_BROWSER ? ['--no-open'] : []),
      ],
      {
        cwd: SRC,
        env: {
          ...process.env,
          DSH_HOME: HOME,
          DSH_WORKSPACE_TITLES: TITLE_MAP,
        },
        stdio: ['inherit', 'pipe', 'pipe'],
      },
    )
    current = child

    let probe = ''
    const handle = (chunk, stream) => {
      stream.write(chunk)
      const text = chunk.toString('utf8')
      try { appendFileSync(LOG, text) } catch { /* ignore */ }
      probe = (probe + text).slice(-4096)
      const m = probe.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)
      if (m !== null) {
        try { writeFileSync(URL_FILE, m[0]) } catch { /* ignore */ }
      }
    }
    child.stdout.on('data', (c) => handle(c, process.stdout))
    child.stderr.on('data', (c) => handle(c, process.stderr))

    const exitCode = await new Promise((resolve) => {
      child.once('error', (error) => {
        console.error('[launcher] 启动失败：', error.message)
        resolve(1)
      })
      child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)))
    })
    current = null

    if (existsSync(PENDING)) {
      console.log('[launcher] 面板要重启（执行待处理操作：清空上下文 / 删除会话）...')
      if (existsSync(APPLY_OPS)) {
        const result = spawnSync(process.execPath, [APPLY_OPS, HOME, PENDING], { cwd: SRC, stdio: 'inherit' })
        if (result.status !== 0) console.warn(`[launcher] apply-ops 退出码 ${result.status}（继续重启）`)
      } else {
        console.warn(`[launcher] 找不到 ${APPLY_OPS}，跳过待处理操作`)
        try { spawnSync(process.execPath, ['-e', `require('node:fs').rmSync(${JSON.stringify(PENDING)}, { force: true })`], { stdio: 'ignore' }) } catch { /* ignore */ }
      }
      continue
    }

    console.log(`[launcher] DSH 已退出（exit=${exitCode}）。`)
    return exitCode
  }
}

main().then((code) => { process.exitCode = code }).catch((error) => {
  console.error('[launcher] 异常：', error)
  process.exitCode = 1
})
