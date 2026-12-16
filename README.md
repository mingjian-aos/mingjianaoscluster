# jqxz — DSH 多岗位集群协作套件

> 🔧 **首次安装请直接看根目录的 [安装调试指南.md](安装调试指南.md)**（7 步安装 + 自检 checklist + 常见问题排查）。
> 📋 **相对原版 DSH 增加了哪些功能，见 [优化版功能报告.md](优化版功能报告.md)**。

一套运行在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）之上的
**多岗位 agent 集群协作方式**，含源码、插件、通用提示词模板与协作流程说明。

```
jqxz/
├─ 安装调试指南.md          # 安装/调试入口（先看这个）
├─ 启动DSH.cmd              # Windows 启动器（双击；窗口＝服务，关窗即停）
├─ run.mjs                  # 启动器 Node 实现（等价 pnpm dsh team-poc，自动开面板/处理重启）
├─ dsh-whale.ico            # 桌面快捷方式图标
├─ deepseek-harness/        # DSH 上游源码（MIT；保留原品牌 明鉴 AOS）
├─ plugins/
│  ├─ dsh-team-board/       # 共享任务看板（状态机唯一依据）
│  ├─ dsh-notes/            # 工作总结与存档（daily / rootcause / acceptance）
│  ├─ dsh-agent-message/    # 跨岗位投递 + 会话右键菜单（清空上下文三选项 / 删除会话）
│  ├─ dsh-workspace-titles/ # 侧边栏工作区中文显示名（读取 cluster/config/workspace-titles.json）
│  └─ dsh-cluster-dispatch/ # dispatch.cjs：按岗位解析 ACTIVE 会话、ticket、送达自证
├─ cluster/
│  ├─ prompts/
│  │  ├─ common/RULES.md    # 通用铁律（唯一正本）
│  │  ├─ roles/<role>.md    # 8 岗岗位专精附录
│  │  ├─ souls/<role>.md    # 8 岗 SOUL 人格底线
│  │  └─ templates/         # HANDOFF.md、TOOLS.example.md
│  ├─ config/roles.example.json   # 角色表（插件 dsh-agent-message 读取）
│  ├─ config/workspace-titles.json # 侧边栏中文显示名覆盖表
│  ├─ profiles/team-poc/cordis.patch.yml.template  # 8 岗 profile 模板（默认完全权限）
│  └─ scripts/render-prompts.mjs   # common + role 合成各岗 AGENTS.md
│      scripts/create-desktop-shortcut.ps1  # 桌面快捷方式创建
└─ docs/
   ├─ 协作流程说明.md
   ├─ 开源MCP工具与Skill建议.md  # 没有明鉴工具时：5 类开源 MCP 推荐 + 提示词改写 + SKILL 固化流程
   └─ examples/
      ├─ mcp-server.example.yml
      └─ mcp-open-source-tools.example.yml
```

## 8 个岗位

| 岗位 | 目录 | 职责 |
|:--|:--|:--|
| 傻大包（核心调度） | `main` | 规格审阅、派单、最终拍板、阶段放行 |
| 天使 | `tianshi` | 开发维护 |
| 恶魔 | `emo` | 开发维护 |
| 撒旦 | `sadan` | 前端 UI 负责人 |
| 米迦勒 | `mijiake` | 代码维护／施工主力 |
| 拉斐尔 | `lafeier` | 专职测试 |
| 加百列 | `jiabailie` | 根因挖掘／方案提议／验收 |
| 雅典娜 | `athena` | 产品架构师／拆规格 |

## 快速开始

> 详细步骤、自检清单与排障见 [安装调试指南.md](安装调试指南.md)。

1. **构建 DSH**：`cd deepseek-harness && pnpm install && pnpm run build`（仓库不含 `lib/` 构建产物，必须自己 build）。
2. **生成提示词**：`node cluster/scripts/render-prompts.mjs` → `agents/<role>/{AGENTS.md,SOUL.md,HANDOFF.md}`。
3. **创建 profile**：把 `cluster/profiles/team-poc/` 下模板复制到 `<DSH_HOME>/profiles/team-poc/`
   （cordis.patch.yml / package.json / cordis.yml / pnpm-workspace.yaml），替换 `<REPO>`，在 profile 目录跑 `pnpm install`
   （三个插件通过 package.json 的 `dsh.profile.bundles` 自动加载）。
4. **配模型端点**：改 `cordis.patch.yml` 的 `llm-pi-ai`（baseURL / Authorization / models）。
5. **配置角色表**：把 `cluster/config/roles.example.json` 里的 `<REPO>` 换掉后复制到
   `<DSH_HOME>/cluster-roles.json`；设置环境变量 `DSH_CLUSTER_DISPATCH=node <REPO>/plugins/dsh-cluster-dispatch/bin/dispatch.cjs`。
6. **启动**：双击仓库根目录的 **`启动DSH.cmd`**（或 `cd <REPO>/deepseek-harness && pnpm dsh team-poc`）→ 打开 http://127.0.0.1:3082 → 8 个岗位各自开窗 → 派单/看板/交付/验收开始流转。
   再让 agent 跑 `cluster/scripts/create-desktop-shortcut.ps1`，在桌面放一个带图标的 DSH 快捷方式（详见指南第 6.5 步）。

> 可选扩展：需要额外工具时用 `@deepseek-ai/dsh-mcp-client` 接任意 MCP 服务，见
> `docs/examples/mcp-server.example.yml`。提示词只写能力、不写死工具名，换工具集不用改提示词。
>
> **没有明鉴工具时**：5 类开源 MCP（静态分析 Semgrep / 影响分析 Wingbox / 数据流分析 codebadger /
> 代码检索 Serena / 安全备份 restic-mcp）＋配置模板＋提示词优化＋SKILL 固化流程，见
> [docs/开源MCP工具与Skill建议.md](docs/开源MCP工具与Skill建议.md)。

## 目录细节

- 环境变量：`DSH_HOME`（DSH 主目录，默认 `~/.dsh`）、`DSH_CLUSTER_ROLES`（角色表 JSON 路径）、
  `DSH_CLUSTER_DISPATCH`（插件提示里用到的 dispatch 命令）。
- 插件依赖：`dsh-team-board`、`dsh-notes`、`dsh-agent-message` 只依赖 node ≥ 22 + DSH 宿主既有包（注意：DSH 本体要求 Node ≥ 24.9.0，见安装调试指南前置条件）
  （`@deepseek-ai/dsh-tools` / `dsh-llm` / `dsh-agent`），无其它第三方依赖。
- 各插件 `test/` 下是离线测试（多数自带 stub，可 `node test/<name>.mjs` 直接跑；少数 schema 层需要
  `deepseek-harness` 已安装依赖）。
- 协作机制与工作流的完整说明见 `docs/协作流程说明.md`。

## 许可

- `deepseek-harness/`：MIT（见其 `LICENSE`，Copyright (c) 2026 DeepSeek）；保留原有品牌（明鉴 AOS）。
- 其余本仓新增内容（插件、提示词、文档）：MIT（见根目录 `LICENSE`）。
