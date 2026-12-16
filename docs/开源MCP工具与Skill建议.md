# 没有明鉴工具时：开源 MCP 工具推荐 + 提示词优化 + SKILL 固化流程

> 适用场景：把 jqxz 集群交给没有明鉴（MingJian）工具集的人用。
> 原则：**提示词里只写「能力」，不写死工具名**；工具层用开源 MCP 顶上来，缺工具时明确报缺口，不许编造结果。
> 配置文件：可直接复制的示例见 [`docs/examples/mcp-open-source-tools.example.yml`](examples/mcp-open-source-tools.example.yml)。

## 1 推荐组合（5 类各选一个，均为开源 MCP Server）

| 能力 | 推荐工具（仓库） | 许可 | 传输 | 能干什么 | 接入要点 |
|:--|:--|:--|:--|:--|:--|
| 静态分析 | **Semgrep MCP** — <https://github.com/semgrep/semgrep>（原 `semgrep/mcp`） | LGPL-2.1（Semgrep OSS） | stdio | SAST 规则扫描、按规则/严重级出结果；本地扫描不需要云 token | `pip install semgrep`（或 `uv tool install semgrep`）后命令 `semgrep mcp`；也可 `uvx semgrep-mcp` |
| 影响分析 | **Wingbox** — <https://github.com/aileron-tech/wingbox> | MIT | stdio | 本地代码图 + `impact` 变更爆炸半径、find usages、调用方/被调方/调用链、分层；确定性、无模型调用、代码不出本机 | `pipx install wingbox`；命令 `wingbox mcp --root <REPO>`；支持 Python/TS/TSX/Rust/C/C++/C#/Java/Go/Ruby/PHP/Dart（语言支持随版本变动，以仓库说明为准）。项目较新（2026-11 起），建议先在测试仓验证 |
| 数据流分析 | **codebadger** — <https://github.com/qcri/codebadger> | GPL-3.0 | streamable-http | 基于 Joern CPG 的 CPGQL、数据流/污点追踪、程序切片、语义导航；支持 C/C++、Java、JS/TS、Python、Go、Kotlin、C#、PHP、Ruby、Swift 等 | 需要 Docker + Compose；`./scripts/deploy.sh` 起栈，MCP 端点 `http://localhost:4242/mcp`；⚠️ 容器挂 Docker socket ＝ 宿主 root 等价权限，请用专用机器/隔离环境 |
| 代码检索 | **Serena** — <https://github.com/oraios/serena> | GPL-3.0-or-later（应用层；SolidLSP 为 MIT） | stdio | 基于 LSP 的语义检索/编辑：按符号找定义、找引用、符号总览、模式搜索；比整文件读省 token | `uv tool install -p 3.13 serena-agent`；命令 `serena start-mcp-server --project <REPO>`；按语言装好对应 language server（Python 默认 Pyright，需 `uv` 在 PATH） |
| 安全备份 | **restic + restic-mcp** — <https://github.com/mohsenil85/restic-mcp> ；备选 **Backrest + backrest-mcp** — <https://github.com/DasRed/backrest-mcp> | restic：BSD-2-Clause；restic-mcp 仓库许可用前请自行确认；backrest-mcp：MIT | stdio（restic-mcp）/ streamable-http（backrest-mcp） | restic-mcp：列快照、浏览/对比快照、`check_repo` 校验、创建备份、按保留策略清理；backrest-mcp：查备份状态/快照/日志，**默认只读**，写操作需显式开启 | 先装 `restic` 并 `restic init` 建仓；`RESTIC_REPOSITORY` / `RESTIC_PASSWORD`（或 `RESTIC_PASSWORD_COMMAND`）放环境变量或凭据文件，**不要写进仓库/提示词**；先在非生产目录演练备份+恢复，再上生产 |

> 许可提示：GPL/LGPL 只影响「分发/修改」时的义务，内部使用通常没问题；把代码或改过的工具再分发前请按你方合规口径确认。
> 以上信息为 2026-12 调研快照，安装命令、端口、语言支持以各仓库当时的 README 为准。

**轻量兜底（可选）**：代码/配置的版本级"安全网"也可以叠加官方参考 MCP 的 **git** server
（`mcp-server-git`，`uvx mcp-server-git --repository <REPO>`）——改动前 commit/建分支、随时 diff/回滚；但它不能替代 restic 这类真正的数据备份。

## 2 怎么接进 DSH

1. 先装好上面的命令行工具/服务（Semgrep、uv、Docker、restic…）。
2. 把 [`examples/mcp-open-source-tools.example.yml`](examples/mcp-open-source-tools.example.yml) 中的块复制到
   `<DSH_HOME>/profiles/team-poc/cordis.patch.yml` 顶层（与其它 `- id:` 项并列），把 `<REPO>`、路径、端口换成你的。
   `serverName` 必须匹配 `[A-Za-z0-9_-]{1,32}`，且不能重名；工具会以 `mcp__<serverName>__<工具名>` 暴露给 agent。
3. 重启 DSH。自检：agent 的工具清单里出现 `mcp__semgrep__*`、`mcp__wingbox__*`、`mcp__serena__*`、
   `mcp__codebadger__*`、`mcp__restic__*`（前缀名以你配置的 `serverName` 为准）。
4. 任一 server 启动失败不会让其它工具消失（除非你设 `failOnStartupError: true`）；看 `<DSH_HOME>/logs/` 或启动窗口的报错定位。

## 3 提示词优化建议

### 3.1 五条原则
1. **写能力，不写死工具名**：把「用 `search_code`」「先 `diagnose`」改成「用已接入的代码检索工具」；
   工具名只在「能力 → 工具」映射表里出现，接口换了不用改规则正文。
2. **不猜工具名**：明确要求 agent「先看当前工具清单里实际有哪些 `mcp__<server>__*` 工具，不存在就报缺口」。
3. **缺工具是显式分支**：没有对应 MCP 时，允许低风险只读兜底（`read` / `glob` / `grep` / shell），但必须注明
   「因缺少 X 工具，以下为兜底取证」；禁止伪造工具输出、禁止静默降级后当作正式结论。
4. **结论要可复验**：要求引用证据（`文件:行号` / 原始输出 / 复跑命令）；「修复后验证」必须独立复跑，不能只读代码下结论。
5. **保留纪律、替换术语**：看板 / 笔记 / 跨岗投递 / 验收打回 / 恢复上下文这些 jqxz 自带插件的工具（`list_tasks`、
   `write_note`、`send_to_agent` …）继续保留；只把明鉴专属工具名（`audit_code`、`impact_analysis`、`diagnose`、
   `search_code`、`debug_*` …）换成能力句。

### 3.2 能力映射表（改写提示词时照着换）

| 原明鉴工具/术语 | 换成能力句 | 开源工具侧对应 |
|:--|:--|:--|
| `search_code` / 语义检索 | 代码检索（符号级） | Serena `find_symbol` / `find_referencing_symbols` / `search_for_pattern`；Wingbox 搜索工具 |
| `impact_analysis` / `query_call_graph` / `call_relations` | 影响分析 / 调用链 | Wingbox `impact` / `find_callers` / `find_calls` / `find_callchain` |
| 数据流 / 污点 / 切片 | 数据流分析 | codebadger（CPGQL / taint / slice） |
| `audit_code` / `scan_repo` / 安全扫描 | 静态分析（SAST） | Semgrep MCP |
| 修复前备份 / 恢复 | 安全备份 | restic-mcp（先备份、校验、演练恢复；生产写操作要人工确认） |
| `list_tasks` / `write_note` / `send_to_agent` 等 | **保留**（jqxz 自带插件提供） | — |

### 3.3 改写示例

改前（明鉴专用，换环境会失效）：
> 排查先调 `diagnose`；写码前 `impact_analysis` + `call_relations(mode=tree)`；改完 `audit_code`；
> 未调 `diagnose` 禁碰 `curl`/`grep`。

改后（能力句 + 缺口分支）：
> 排查前先用已接入的代码检索/影响分析 MCP 工具定位（工具名以当前工具清单为准）；
> 修改前做影响面分析（调用方/被调方/受影响测试），改完做静态分析（SAST）；
> 若对应 MCP 工具未接入：先报告「缺什么能力、影响哪一步」，再用只读的 read/glob/grep 做最小兜底，
> 并在结论里标明兜底范围；禁止编造工具结果。

### 3.4 改提示词的流程
读原文 → 按 3.2 把工具名换成能力句 → 检查是否残留明鉴专有工具名/内部路径 → 新开一个干净窗口冷启动 →
观察 agent 是否先看工具清单、是否在缺工具时如实报缺口 → 用真实任务回放验收 → 把改动记进 `cluster/prompts/` 并跑
`node cluster/scripts/render-prompts.mjs` 重新生成 `agents/<role>/`。

## 4 SKILL 制作与固化流程

### 4.1 放哪、什么格式
放到**该岗位工作盘**下的 `.dsh/skills/<skill-name>/SKILL.md`（例：`agents/<role>/.dsh/skills/impact-analysis-sop/SKILL.md`），
agent 用 `skill(<skill-name>)` 加载。每个 skill 一个目录一份 `SKILL.md`，YAML frontmatter 至少有 `name` 与 `description`，
`description` 要写清「**什么时候必须触发**」；正文写步骤、工具选择、判据、失败处理、踩坑。

```markdown
---
name: impact-analysis-sop
description: "（前置强制）修改代码前做影响面分析时先加载本 skill：调用方/被调方/受影响测试怎么查、输出什么、什么算完成。"
---

# 影响面分析 SOP

## 什么时候用 / 不用
- 用：修改函数、接口、配置、数据结构之前。
- 不用：纯读代码解释（只做代码检索即可）。

## 步骤
1. 确认要改的符号与文件（先用代码检索工具定位到 `文件:行号`）。
2. 用 Wingbox `impact` 看爆炸半径，再 `find_callers` / `find_calls` 补 1-hop 直接调用方。
3. 列出受影响测试，标出关键路径（入口/对外接口/数据读写）。
4. 工具未接入 → 明确写「缺少影响分析工具」并降到只读搜索，标注兜底。

## 判据（可失败）
- 输出里每个受影响点都带 `文件:行号`，不是「大概在某模块」。
- 至少回答了：谁调用它？它调用谁？哪些测试覆盖？动了会不会影响用户可见行为？

## 输出模板
- 改动点：...
- 直接调用方（1-hop）：...
- 下游/测试：...
- 风险与未覆盖：...
```

### 4.2 固化七步
1. **采样**：从真实任务里取同类重复场景（至少 2 次，或 1 次真实事故+1 次复现），记下输入与踩坑点。
2. **起草**：把触发条件、步骤、工具选择（只写能力 + 可替换的工具名）、判据、失败分支写进 `SKILL.md`。
3. **回放验证**：用正例/反例各跑一遍；确认判据能失败（不是恒真），失败路径明确可达；记录证据。
4. **挂载**：在该岗位 `AGENTS.md` 或派单模板写「开工前先 `skill(<name>)`」；`description` 写全触发语，避免"听过但没用上"。
5. **版本化**：把定稿收进仓库（建议 `cluster/skills/<name>/SKILL.md`，安装/渲染脚本复制到各岗 `.dsh/skills/`），
   改动留 changelog（改了什么、为什么、哪次任务踩的坑）。
6. **发布**：随仓库提交发布；新装环境在指南/脚本里明确把 skill 复制到各岗工作盘，否则只有老窗口能用。
7. **维护**：每次返工或新事故 → 往 skill 里追加一条踩坑或判据；失效/重复的合并删除；定期审计是否还有害人的旧工具名。

### 4.3 建议先固化的 5 个 starter skill
| skill | 触发 | 核心判据 |
|:--|:--|:--|
| `code-search-sop` | 不知道函数/实现在哪 | 先符号检索后读文件；结论带 `文件:行号`；不整仓盲读 |
| `impact-analysis-sop` | 修改前 | 列出 1-hop 调用方/被调方/受影响测试；关键路径显式列出 |
| `static-analysis-sop` | 改完代码/提交前 | SAST 结果逐条分类（真实/误报/需复现）；真实项带复现证据 |
| `dataflow-sop` | 查污点/数据泄漏/边界数据流向 | 写明 source→sink 路径与文件行号；确认语言支持与 CPG 构建成功 |
| `backup-sop` | 动数据/批量改动前 | 先有可验证快照；演练一次恢复；凭据不进仓库；生产写操作需人工确认 |

## 5 上线前自检
- [ ] 5 个 MCP server 都出现在工具清单里，`serverName` 无冲突、启动日志无报错
- [ ] 每类工具用一个真实小样本点一次，记录输出与耗时（确认真的可用，不是只有工具名）
- [ ] 故意停掉一个 MCP，agent 会如实报缺口并走只读兜底，而不是编结果
- [ ] 提示词里搜不到残留的明鉴专属工具名/内部盘符路径
- [ ] 至少 1 个 skill 完成「起草 → 回放 → 挂载 → 固化」闭环
- [ ] 备份恢复演练通过；密钥/令牌只在环境变量或凭据文件里
