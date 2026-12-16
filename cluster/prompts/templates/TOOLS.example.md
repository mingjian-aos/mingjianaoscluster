# TOOLS.md（可选 · 本岗工具说明）

> 本文件是可选叠加层：profile 的 `agent-instructions.instructionFileCandidates` 会按
> `AGENTS.md` → `SOUL.md` → `IDENTITY.md` → `USER.md` → `TOOLS.md` 顺序加载存在的文件。
> 把本文件复制到工作盘根目录改名为 `TOOLS.md` 即可生效，无需改 profile。

## 已接入的工具

| 工具 | 用途 | 备注 |
|:--|:--|:--|
| `send_to_agent` / `list_agents` | 跨岗位投递与在线状态 | 目标取 `dispatch.cjs <role>` 的 ACTIVE |
| `add_task` / `claim_task` / `submit_task` / `review_task` / `list_tasks` / `get_task` / `append_note` | 任务看板 | 状态唯一依据 |
| `write_note` / `get_latest` / `list_notes` / `search_notes` | 工作总结与存档 | kind = daily / rootcause / acceptance |
| （按需）MCP 工具 | `mcp__<server>__<tool>` | 由 profile 里 `@deepseek-ai/dsh-mcp-client` 接入 |

## 通用工具策略（不绑定具体工具名）

- 工具优先：先用已接入工具的对应能力；确无能力再用基础工具，并注明「工具集无此能力，走例外」。
- 引用可信度：亲眼读过的可直接引用；推测内容标 `[待考证]`；结论分级 `[实测]`／`[推断]`／`[待考证]`。
- 发现工具缺陷：有修复能力先修再干；无修复能力报调度岗（工具名＋现象/错误＋证据＋已试次数≤3＋建议）。
