#!/usr/bin/env node
/**
 * smoke-docs.mjs — 中英 README 对照自检（对图、对模型零依赖，纯 Node 标准库）
 *
 * 校验 README.md 与 README.en.md 三口径一致（与数据仓 smoke_test.py 的 S4/S6 同思路）：
 *   D1 两版都存在，且各只有 1 个一级标题
 *   D2 标题数（按 # 级别分组）一致
 *   D3 表格分隔行数一致
 *   D4 数字集合一致（同一组数字必须同时出现在两版；千分位写法原样比较）
 *   D5 两版的相对链接目标在仓内都存在
 *
 * 用法：node cluster/scripts/smoke-docs.mjs [--json]
 * 退出码：0=全部通过；1=有失败
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const ZH = path.join(REPO, 'README.md')
const EN = path.join(REPO, 'README.en.md')
const jsonMode = process.argv.includes('--json')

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

function read(p) {
  assert(fs.existsSync(p), `缺少文件: ${path.relative(REPO, p)}`)
  return fs.readFileSync(p, 'utf8')
}
function headings(text) {
  const out = new Map()
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(#{1,6})\s+/)
    if (m) out.set(m[1].length, (out.get(m[1].length) ?? 0) + 1)
  }
  return out
}
function sepRows(text) {
  return text.split(/\r?\n/).filter((l) => /^\|[\s:|-]+\|\s*$/.test(l)).length
}
function numbers(text) {
  const set = new Set()
  for (const m of text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) set.add(m[0].replace(/,+$/, ''))
  return set
}
function linkTargets(text) {
  const out = []
  for (const m of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    const t = m[1]
    if (/^(https?:|mailto:|#)/.test(t)) continue
    out.push(decodeURIComponent(t))
  }
  return out
}
const diff = (a, b) => [...a].filter((x) => !b.has(x)).sort()

const zh = read(ZH)
const en = read(EN)

check('D1 两版存在且各只有 1 个一级标题', () => {
  assert(headings(zh).get(1) === 1, `中文版 H1=${headings(zh).get(1) ?? 0}`)
  assert(headings(en).get(1) === 1, `英文版 H1=${headings(en).get(1) ?? 0}`)
  return `${path.basename(ZH)} / ${path.basename(EN)}`
})
check('D2 标题数按级别一致', () => {
  const a = headings(zh), b = headings(en)
  const levels = new Set([...a.keys(), ...b.keys()])
  const bad = [...levels].filter((l) => (a.get(l) ?? 0) !== (b.get(l) ?? 0)).sort((x, y) => x - y)
  assert(bad.length === 0, bad.map((l) => `H${l}: 中 ${a.get(l) ?? 0} / 英 ${b.get(l) ?? 0}`).join('; '))
  return [...a.entries()].sort((x, y) => x[0] - y[0]).map(([l, n]) => `H${l}=${n}`).join(' ')
})
check('D3 表格分隔行数一致', () => {
  const a = sepRows(zh), b = sepRows(en)
  assert(a === b, `中 ${a} / 英 ${b}`)
  return `${a} 行`
})
check('D4 数字集合一致', () => {
  const a = numbers(zh), b = numbers(en)
  const onlyZh = diff(a, b), onlyEn = diff(b, a)
  assert(onlyZh.length === 0 && onlyEn.length === 0,
    `仅中文版: [${onlyZh.join(', ')}]  仅英文版: [${onlyEn.join(', ')}]`)
  return `${a.size} 个数字`
})
check('D5 相对链接目标在仓内可达', () => {
  const broken = []
  for (const [label, text] of [['README.md', zh], ['README.en.md', en]]) {
    for (const t of linkTargets(text)) {
      if (!fs.existsSync(path.join(REPO, t))) broken.push(`${label} -> ${t}`)
    }
  }
  assert(broken.length === 0, broken.join('; '))
  return `${linkTargets(zh).length + linkTargets(en).length} 个链接`
})

const failed = results.filter((r) => !r.pass)
if (jsonMode) {
  console.log(JSON.stringify({ ok: failed.length === 0, total: results.length, failed: failed.length, results }, null, 2))
} else {
  console.log('')
  console.log(failed.length === 0 ? `文档自检通过：${results.length}/${results.length}` : `文档自检失败：${failed.length} 项失败（共 ${results.length}）`)
}
process.exitCode = failed.length === 0 ? 0 : 1