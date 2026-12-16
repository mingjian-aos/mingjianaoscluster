/**
 * dsh-workspace-titles — 工作区显示名插件（不改 DSH 源码）。
 *
 * DSH 首次启动时按工作区目录的末段给 Workspace 取初始标题，于是
 * `<REPO>/agents/main` 在侧边栏里显示成 `main`（tianshi / emoji / ...）。
 * 本插件监听 `domain/changed`，只把「仍是目录自动标题」的工作区改名为
 * cluster/config/workspace-titles.json 里配置的显示名（如「🦞 傻大包·核心调度」）。
 * 用户手动改过的标题（不等于目录末段）永不被覆盖。
 *
 * 配置文件查找顺序：
 *   1. 环境变量 DSH_WORKSPACE_TITLES 指向的 JSON
 *   2. <仓库根>/cluster/config/workspace-titles.json
 *   3. <DSH_HOME>/workspace-titles.json
 * JSON 结构：{ "agents/main": "显示名", ... }（键按路径末尾分段匹配，大小写不敏感；
 * 带 `_` 前缀的键视为注释；更长的后缀优先），读取失败时静默跳过（不影响启动）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-workspace-titles'
export const inject = ['workspaceRegistry']

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(PLUGIN_DIR, '..', '..', '..')

function titleMapFile() {
  const fromEnv = process.env.DSH_WORKSPACE_TITLES
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  const repoFile = join(REPO_ROOT, 'cluster', 'config', 'workspace-titles.json')
  if (existsSync(repoFile)) return repoFile
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'workspace-titles.json')
}

function pathSegments(path) {
  return String(path).replaceAll('\\', '/').split('/').filter(Boolean).map(seg => seg.toLowerCase())
}

/** Read and validate the title rules from the configured JSON map. */
export function readTitleRules() {
  try {
    const parsed = JSON.parse(readFileSync(titleMapFile(), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    return Object.entries(parsed)
      .filter(([key, value]) => !key.startsWith('_') && typeof value === 'string' && value.trim() !== '')
      .map(([key, value]) => ({ segments: pathSegments(key), title: value }))
      .filter(rule => rule.segments.length > 0)
      .sort((left, right) => right.segments.length - left.segments.length)
  } catch {
    return []
  }
}

/** Resolve the configured display title for a workspace path, if any. */
export function resolveTitleFor(path, rules = readTitleRules()) {
  const segments = pathSegments(path)
  for (const rule of rules) {
    if (rule.segments.length > segments.length) continue
    const tail = segments.slice(segments.length - rule.segments.length)
    if (rule.segments.every((segment, index) => segment === tail[index])) return rule.title
  }
  return undefined
}

/** The directory-derived automatic title DSH assigns to a fresh workspace. */
export function automaticTitle(path) {
  return basename(String(path).replaceAll('\\', '/').replace(/\/+$/, ''))
}

export function apply(ctx) {
  const registry = ctx.workspaceRegistry
  const tried = new Set()

  const maybeRename = (id, path, title) => {
    if (typeof path !== 'string' || typeof title !== 'string') return
    const target = resolveTitleFor(path)
    if (target === undefined || target === title) return
    // Only rename workspaces still carrying DSH's automatic directory title.
    if (title !== automaticTitle(path)) return
    const workspace = registry.get(id)
    if (workspace === undefined || workspace.title !== title) return
    const key = `${String(id)}|${target}`
    if (tried.has(key)) return
    tried.add(key)
    Promise.resolve()
      .then(() => workspace.setTitle(target))
      .catch((error) => {
        tried.delete(key)
        try { ctx.logger?.warn?.(`dsh-workspace-titles: rename failed: ${String(error)}`) } catch { /* ignore */ }
      })
  }

  const sweep = () => {
    try {
      for (const workspace of registry.list()) {
        maybeRename(workspace.id, workspace.path, workspace.title)
      }
    } catch (error) {
      try { ctx.logger?.warn?.(`dsh-workspace-titles: sweep failed: ${String(error)}`) } catch { /* ignore */ }
    }
  }

  ctx.on('domain/changed', (change) => {
    if (change === null || typeof change !== 'object') return
    if (change.domain !== 'workspace' || change.table !== 'workspaces' || change.operation !== 'put') return
    const record = change.value
    if (record === null || typeof record !== 'object') return
    maybeRename(change.key, record.path, record.title)
  })

  sweep()
  const timer = setTimeout(sweep, 1500)
  if (typeof timer.unref === 'function') timer.unref()
  ctx.effect(() => () => { clearTimeout(timer) }, 'dsh-workspace-titles.timer')
}
