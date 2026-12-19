#!/usr/bin/env node
/**
 * render-prompts.mjs — 把 common/RULES.md + roles/<role>.md 合成到各岗位工作盘：
 *   <out>/<role>/AGENTS.md   (RULES + 岗位专精附录)
 *   <out>/<role>/SOUL.md     (souls/<role>.md)
 *   <out>/<role>/HANDOFF.md  (已存在则不覆盖)
 *
 * 用法：
 *   node cluster/scripts/render-prompts.mjs              # 默认输出 <repo>/agents
 *   node cluster/scripts/render-prompts.mjs --out D:/myagents
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLUSTER = resolve(HERE, '..')
const REPO = resolve(CLUSTER, '..')
const PROMPTS = join(CLUSTER, 'prompts')
const args = process.argv.slice(2)
const outIdx = args.indexOf('--out')
const OUT = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]) : join(REPO, 'agents')

const rules = readFileSync(join(PROMPTS, 'common', 'RULES.md'), 'utf8').trimEnd()
const roles = readdirSync(join(PROMPTS, 'roles')).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''))

for (const role of roles) {
  const dir = join(OUT, role)
  mkdirSync(dir, { recursive: true })
  const roleMd = readFileSync(join(PROMPTS, 'roles', `${role}.md`), 'utf8').trim()
  writeFileSync(join(dir, 'AGENTS.md'), `${rules}\n\n---\n\n${roleMd}\n`, 'utf8')
  const soulPath = join(PROMPTS, 'souls', `${role}.md`)
  if (existsSync(soulPath)) writeFileSync(join(dir, 'SOUL.md'), readFileSync(soulPath, 'utf8'), 'utf8')
  const handoff = join(dir, 'HANDOFF.md')
  if (!existsSync(handoff)) {
    writeFileSync(handoff, `> 🔴 新窗口置顶：第一次阅读本文件；未收到派单前禁止自主执行任何任务，看完输出当前任务看板进度摘要，然后待命。\n\n# HANDOFF — ${role}\n\n- 做了什么：\n- 断在哪：\n- 下次第一步：\n- 别做什么：\n`, 'utf8')
  }
  console.log('rendered', role, '->', dir)
}
console.log('done. out =', OUT)
