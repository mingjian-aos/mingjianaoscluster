# 变更记录

对外可见的版本变化。版本号是本仓发布物编号（`v1.0.x`），**不是**上游 DeepSeek Harness 的版本号；上游基线见 [优化版功能报告.md](优化版功能报告.md) §2.6。

## 未发布（main）

**新增宿主级插件 `dsh-tool-thinking`（与本地 DSH 同步，按仓库通用版适配）**

- 新增 `plugins/dsh-tool-thinking`：按工具名把下一步的 `reasoningEffort` 自动切到对应档位——off 15 个（`todo_write` / `job_list` / `list_agents` / `write_note` / `ask_user_question` 等列表、状态、记录类工具）、standard 25 个（`pwsh` / `read` / `grep` / `glob` / `write` / `edit` / 看板与笔记查询等，映射到 `medium`）、max 暂空；未知工具与任何 MCP 工具整批 `defer` 不干预；回合结束或用户新消息恢复基线。不注册工具、不加 UI；决策日志 JSONL 默认写 `<DSH_HOME>/logs/tool-thinking.log`（本地九岗版硬编码的 `F:/dsh/...` 路径已改为 `DSH_HOME` 推导）。不支持目标档位的模型自动跳过（`effort-unsupported`）。
- `cluster/profiles/team-poc/package.json.template`：新增 `dsh-tool-thinking` 的 `link:` 依赖与 `dsh.profile.bundles` 项（profile bundle 插件由 4 个增至 5 个）。
- 新增离线测试 `plugins/dsh-tool-thinking/test/tool-thinking.test.mjs`（16 项）与 `negative.test.mjs`（4 项负向对照），另保留先红对照脚本 `red-baseline.mjs`；`cluster/scripts/test-all.mjs` 支持把额外参数原样排在入口前，一键入口由 16 套增至 18 套。
- 文档同步：`README.md` / `README.en.md`（功能点、目录树、插件测试说明、测试套数）、`安装调试指南.md`、`优化版功能报告.md`、`docs/协作流程说明.md`。

## v1.0.1 — 2026-12-19

**清空上下文 → 自动注入恢复策略（与本地 DSH 同步，按仓库通用版适配）**

- 废止旧的 `RESTORE_PROMPT` / 「自动恢复」followup 通知；清空后由系统（`agent-instructions`）自动注入基线文件，不再让模型自己重读。
- `cluster/profiles/team-poc/cordis.patch.yml.template`：8 个岗位 preset 的 `instructionFileCandidates` 均含 `AGENTS.md`、`SOUL.md`、`IDENTITY.md`、`USER.md`、`TOOLS.md`、`HANDOFF.md`。
- `dsh-team-board`：为已登记岗位首次注入任务板 index 快照（仅 `id/status/assignee/title`，最多 50 条活跃任务，不带 note 正文；`source.kind='dsh-team-board'` 去重；子会话 / `delegationDepth>0` / 未登记 cwd 不注入；注入前先确保表与治理列存在）。
- `dsh-agent-message`：
  - 清空保存要求 `HANDOFF.md` 第一行原样写置顶句，保存时核验首行、覆盖与 note；缺失则不清空，可重试。
  - 轻量 HANDOFF 超过 300 非空白字符只 `warnings` + `logger.warn`，不阻断清空，正文不截断；重点保存仍要求六块齐全。
  - reset 后自动发送 `AUTO_ACTIVATE_TEXT` 起一轮，返回 `autoActivated` / `autoActivateError`；旧无 mode 的 `clear` 路径同样自动激活；激活失败不影响 reset 本身。
  - 前端清空成功通知改为「上下文已清空。」。
- 新增测试 `plugins/dsh-team-board/test/test-board-snapshot.mjs`（14 项）；`test-save-clear.mjs` 47/47，任务板 59 + 21 + 31 全过，离线链路冒烟 10/10，安装幂等冒烟 5/5。
- **旧用户升级注意**：`setup.mjs` 不会覆盖已存在的 `cordis.patch.yml`。若升级后 `setup.mjs` 提示「上下文自动注入配置检查」warning，请手工给 8 个岗位 preset 的 `instructionFileCandidates` 补 `'HANDOFF.md'` 并重启 DSH。新装用户模板已带。

### 文档与工程

- 新增英文版 [`README.en.md`](README.en.md)（与中文版逐节对照）；新增 `cluster/scripts/smoke-docs.mjs` 做中英对照自检（标题数 / 表格分隔行数 / 数字集合 / 相对链接）。
- 新增 `plugins/dsh-cluster-dispatch/test/test-dispatch.mjs`（11 项：ACTIVE 解析、空壳过滤、ticket 校验、`--task` 送达复核、失败锁定与 `--unlock`）。
- 新增 CI：`.github/workflows/test.yml`（`windows-latest`，Node 24，跑插件离线测试 + 集群冒烟 + 文档自检）。
- 测试可移植性：`dsh-agent-message` / `dsh-notes` / `dsh-team-board` 的 schema 校验层需要已构建的 `deepseek-harness`（`lib/` 不入库）。未构建（干净克隆 / CI）时自动跳过并注明，逻辑层照常跑；本机构建过 DSH 时仍执行真实 `defineTool` 校验。`test-dispatch.mjs` 单个子进程超时由 20 秒放宽到 60 秒。
- `dsh-cluster-dispatch`：退出方式改为设置 `process.exitCode` 后自然退出，不再调用 `process.exit()`，修复 Windows CI 上「无可用会话」「没有匹配到岗位」两条报错路径偶发卡住不退的问题（退出码语义不变）。
- [优化版功能报告.md](优化版功能报告.md) §2.6 记录上游基线：`deepseek-ai/deepseek-harness` tag `dsh-v0.2.2-rc.1` → commit `66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db`。

## v1.0.0 — 2026-12-17

首个公开版本（tag `v1.0.0` → `178cc48`）。

- 中枢调度 + 常驻多岗集群协作套件：8 岗提示词模板（28 条通用铁律 + 岗位专精 + SOUL + HANDOFF）、5 个插件（`dsh-team-board` / `dsh-notes` / `dsh-agent-message` / `dsh-workspace-titles` / `dsh-cluster-dispatch`）、共享任务看板状态机、跨岗可靠投递（ACTIVE 解析 + ticket + 送达自证）、岗位记忆沉淀。
- 幂等安装/升级脚本 `cluster/scripts/setup.mjs`、离线链路冒烟、安装幂等冒烟、真实模型最小冒烟 `smoke-model.mjs`、Windows 启动器与桌面快捷方式脚本。
- 基于 DeepSeek Harness 0.2.2-rc.1（MIT）的最小修改版；界面构建品牌文案改为「明鉴 AOS」，上游 `LICENSE` 与版权声明保留。
- 文档：`README.md`、`安装调试指南.md`、`优化版功能报告.md`、`ROADMAP.md`、`docs/协作流程说明.md`、`docs/开源MCP工具与Skill建议.md`；Issue 模板。
- 仓库名由 `jqxz` 更名为 `mingjianaoscluster`（本地目录名 `jqxz` 为历史遗留，不随仓库发布）。