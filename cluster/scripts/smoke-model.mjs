#!/usr/bin/env node
/**
 * smoke-model.mjs — 最小「真实模型」冒烟：1 个主岗(main) + 1 个执行岗(mijiake)
 *
 * 为什么是半自动：DSH 目前没有稳定的第三方 CLI/HTTP「多 preset 互发消息」接口，
 * 而真实模型行为本身不确定；最稳的最小验证是——脚本出题（唯一标记 + 两段固定提示词），
 * 你在已启动的 team-poc 面板里只开 main、mijiake 两个窗口各贴一次，脚本直接读
 * DSH_HOME/team-board.db 按状态机验收结果。
 *
 * 验证内容（全部满足才 PASS）：
 *   1. 存在 title 含 SMOKE 标记的任务（主岗建单）
 *   2. 最终 status=completed 且 archived_at 非空（验收通过归档）
 *   3. owner 与 reviewer 都非空且不是同一个 agent（执行岗交付、主岗验收 = 两个岗真实协作）
 *   4. note 含该 SMOKE 标记（交付链完整）
 *
 * 用法：
 *   node cluster/scripts/smoke-model.mjs [选项]
 *     --dsh-home <dir>   指定 DSH_HOME（默认 $DSH_HOME 或 ~/.dsh）
 *     --timeout <sec>    等待秒数，默认 600；0=只打印提示词不等待
 *     --marker <M>       只校验已有标记（不打印提示词）
 *     --json             JSON 输出
 *   DSH_HOME 取决于你的启动方式：默认 ~/.dsh；若 run.mjs 用了自定义 DSH_HOME 请传 --dsh-home。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function parseArgs(argv) {
  const o = {
    dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    timeout: 600,
    marker: '',
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dsh-home') o.dshHome = argv[++i]
    else if (a === '--timeout') o.timeout = Number(argv[++i])
    else if (a === '--marker') o.marker = String(argv[++i] ?? '')
    else if (a === '--json') o.json = true
    else if (a === '--help' || a === '-h') { console.log('用法: node cluster/scripts/smoke-model.mjs [--dsh-home <dir>] [--timeout <sec>] [--marker <M>] [--json]'); process.exit(0) }
    else throw new Error(`未知参数: ${a}`)
  }
  if (!Number.isFinite(o.timeout) || o.timeout < 0) throw new Error('--timeout 必须 >= 0')
  o.dshHome = path.resolve(o.dshHome)
  return o
}

const opts = parseArgs(process.argv.slice(2))
const marker = opts.marker || `SMOKE-${Date.now().toString(36)}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const dbFile = path.join(opts.dshHome, 'team-board.db')

function queryTask() {
  if (!fs.existsSync(dbFile)) return { dbMissing: true }
  let db
  try {
    db = new DatabaseSync(dbFile, { readOnly: true })
    const row = db.prepare(
      'SELECT id, title, status, owner, reviewer, assignee, note, reject_reason, created_at, updated_at, archived_at FROM tasks WHERE title LIKE ? ORDER BY created_at DESC LIMIT 1'
    ).get(`%${marker}%`)
    return { row: row ?? null }
  } catch (e) {
    return { error: String(e?.message ?? e) }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function evaluate(task) {
  const problems = []
  if (!task) {
    problems.push('未找到含该标记的任务（主岗还没建单，或标记不对）')
  } else {
    if (task.status !== 'completed') problems.push(`任务状态=${task.status}，期望 completed`)
    if (!task.archived_at) problems.push('archived_at 为空（没走 review approve 归档）')
    if (!task.owner) problems.push('owner 为空（没有执行岗认领交付）')
    if (!task.reviewer) problems.push('reviewer 为空（没有主岗验收）')
    if (task.owner && task.reviewer && task.owner === task.reviewer) problems.push('owner 与 reviewer 是同一个 agent（缺少第二个岗真实参与）')
    if (!String(task.note ?? '').includes(marker)) problems.push('note 未包含标记（交付链不完整）')
  }
  return problems
}

if (!opts.marker) {
  const mainPrompt = `【真实模型冒烟 ${marker}】请只做下面这几步，不要执行其它任务：
1) 调用 add_task：title 用「${marker} 冒烟任务」，note 写「验收判据：执行岗交付并带标记 ${marker}」，assignee 填 "mijiake"，记下返回的 taskId。
2) 调用 list_agents 或查看当前每个岗位的 ACTIVE 会话，找到 mijiake 当前活着的 sessionId（不要用旧会话/逻辑名）。
3) 调用 send_to_agent 给 mijiake 的该 sessionId 发消息：「请对任务 <taskId> 执行 claim_task 认领 → submit_task 交付，交付 note 里写 ${marker} 已交付」。
4) 轮询 get_task(<taskId>)，直到 status 变为 in_review（若迟迟没动，用 send_to_agent 再提醒一次）。
5) 调用 review_task({ taskId, verdict: "approve" }) 完成验收，再用 get_task 确认 status=completed、reviewer 是你自己。
6) 最后只输出一行：${marker} DONE`

  const execPrompt = `【真实模型冒烟 ${marker}】你是执行岗 mijiake，请完成这次冒烟任务：
1) 调用 list_tasks 查找 title 里包含「${marker}」的任务；如果还没出现，就每隔几秒再调用 list_tasks 重新查，最多查 30 次（期间也可查看收到的派单消息里的 taskId）。
2) 找到后用 taskId 调用 claim_task 认领，再调用 submit_task({ taskId, note: "${marker} 执行岗已交付" }) 交付；不要自己验收。
3) 完成后只输出一行：${marker} DELIVERED`

  if (opts.json) {
    console.log(JSON.stringify({ marker, mainPrompt, execPrompt, dshHome: opts.dshHome, dbFile }, null, 2))
  } else {
    console.log(`冒烟标记：${marker}`)
    console.log(`任务板 DB：${dbFile}`)
    console.log('')
    console.log('操作：启动集群面板后，只开 main 与 mijiake 两个窗口（其它窗口不用开），')
    console.log('      先对「主岗 main」发送第一段，再对「执行岗 mijiake」发送第二段：')
    console.log('')
    console.log('── 主岗 main ────────────────────────────────────────────')
    console.log(mainPrompt)
    console.log('────────────────────────────────────────────────────────')
    console.log('')
    console.log('── 执行岗 mijiake ───────────────────────────────────────')
    console.log(execPrompt)
    console.log('────────────────────────────────────────────────────────')
    console.log('')
  }
  if (opts.timeout === 0) process.exit(0)
}

const deadline = Date.now() + opts.timeout * 1000
let lastStatus = ''
let result = null
while (true) {
  const q = queryTask()
  if (q.dbMissing) {
    if (!opts.json) console.log(`等待任务板 DB 出现：${dbFile}`)
  } else if (q.error) {
    if (!opts.json) console.log(`读 DB 失败（重试中）：${q.error}`)
  } else {
    const problems = evaluate(q.row)
    if (problems.length === 0) {
      result = { ok: true, marker, task: q.row }
      break
    }
    const status = q.row ? `${q.row.status}` : '(无任务)'
    if (!opts.json && status !== lastStatus) {
      console.log(`[${new Date().toLocaleTimeString()}] 任务状态：${status}${q.row ? ` owner=${q.row.owner ?? '-'} reviewer=${q.row.reviewer ?? '-'}` : ''}`)
      lastStatus = status
    }
    if (Date.now() >= deadline) {
      result = { ok: false, marker, problems, task: q.row ?? null }
      break
    }
  }
  if (Date.now() >= deadline) {
    result = { ok: false, marker, problems: [q.dbMissing ? `任务板 DB 不存在：${dbFile}（DSH_HOME 传对了吗？）` : (q.error ?? '超时')], task: null }
    break
  }
  await sleep(2000)
}

if (opts.json) console.log(JSON.stringify(result, null, 2))
else if (result.ok) {
  const t = result.task
  console.log(`\n真实模型冒烟 PASS：${marker}`)
  console.log(`  任务 ${t.id}：${t.status}（归档于 ${t.archived_at}）`)
  console.log(`  交付人 owner=${t.owner} / 验收人 reviewer=${t.reviewer}`)
} else {
  console.log(`\n真实模型冒烟 FAIL：${marker}`)
  for (const p of result.problems) console.log(`  - ${p}`)
  if (result.task) console.log(`  当前任务：${result.task.id} status=${result.task.status}`)
  console.log('  排查：确认 DSH_HOME 正确、面板已启动且 mijiake 窗口在线；可加 --timeout 1200 重试。')
}
process.exitCode = result.ok ? 0 : 1