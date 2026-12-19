# 明鉴 AOS 多岗位 Agent 集群协作套件

中文 | [English](README.en.md)

**一组模型 KEY，生成「中枢调度 + 常驻多岗」的 Agent 集群。** 本仓库是明鉴 AOS 独立发布的「多岗位集群协作套件」，基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH，MIT）构建，包含完整源码、插件、通用提示词模板与协作流程说明，可单独安装使用。

> **关于明鉴 AOS**：明鉴 AOS 是面向代码智能的 Agent 操作系统（工具总线 · 权限 · 任务 · 长期记忆 · 个人网关，内部模块 M1–M6）；**AOS 本体（网关、工具总线、记忆模块等核心）的代码不在本仓库，本仓库只是其独立公开的集群协作套件，不是 AOS 本体**。完整定位、开放边界与其他公开仓库见 [明鉴 AOS 主页](https://github.com/mingjian-aos)。

![明鉴 AOS 多岗位集群界面预览](docs/images/cluster-preview.jpg)

*界面预览：左侧为中枢调度 + 常驻多岗工作区；主对话中展示跨岗派单与返工回报（`submit_task`）；底部状态栏可见上下文缓存命中 99%。*

## 为什么选择明鉴 AOS

常见的多 Agent 集群方案，是套壳整合多家下游 Agent 产品：需要分别注册多个平台、部署繁琐、价格高，使用海外服务还要额外承担网络（梯子）费用。明鉴 AOS 选择另一条路：**不是把多个外部 Agent 平台拼起来，而是在一台机器上用一组 KEY 搭一支分工明确、可审计、可验收的常驻团队。**

- **一组 KEY，中枢调度 + 常驻多岗**：一套 DSH 模型端点和一组 KEY 即可生成整个集群；核心调度岗（傻大包 / `main`）作为唯一总控负责规格审阅、派单与最终拍板，其余专业岗位常驻协作，每个岗位拥有独立的提示词、独立的工作盘与独立会话，不靠外部多平台账号拼装。
- **核心调度岗可开启子 Agent 分集群**：默认关闭，按需选择开启；调度岗可自由开启子 Agent 形成子集群，把复杂任务拆开并行推进。
- **本地部署，无多平台门槛**：不注册下游大厂 Agent 产品，不需要多平台订阅与部署；本地 Windows 单机即可运行（只需你自己的 OpenAI 兼容模型端点）。
- **缓存命中专项优化**：4 岗集群协作的代码生成／开发场景，实测上下文缓存命中率约 99%，显著降低多岗位协作的 token 消耗（命中率随模型平台与任务形态变化）。
- **共享任务看板 + 审计链**：所有任务以状态机流转（`pending → in_progress → in_review → rejected → completed`），验收人与交付人分离，note 追加不覆盖，打回返工全程留痕，主岗验收通过才归档——每一步可追踪、可验收。
- **跨岗可靠投递**：dispatch 解析 ACTIVE 会话 + ticket 鉴权 + 空壳会话过滤 + 送达自证，避免派单发给已失效的旧窗口，解决多 Agent 协作里“消息发出去了，对方其实没收到”的痛点。
- **岗位记忆沉淀**：daily / rootcause / acceptance 三类笔记按岗位沉淀，长周期协作不丢决策与结论；清空上下文时先保存核验，清空后自动注入 AGENTS/SOUL/HANDOFF 与任务板 index 快照并自动激活会话，恢复基线同时避免空壳会话。
- **按工具自动切换思考档位**：宿主级插件 `dsh-tool-thinking` 在工具执行后自动调整下一步的推理强度——列表／状态类工具关闭思考省 token，常规工具保持标准档，MCP 与未知工具不介入，回合结束或用户新消息后恢复原档。
- **开箱即用**：8 岗提示词模板 + 中文工作区名 + 桌面快捷方式 + 幂等安装/升级脚本 + 离线链路冒烟与真实模型最小冒烟，装好即可验证整条派单→交付→验收链路。

## 三种多 Agent 集群架构对比

没有绝对优劣，关键看协作形态与适用场景：

| 维度 | 父子架构集群（主 Agent 按需派生／回收子 Agent） | 套壳下游整合集群（编排多家云端 Agent 产品） | 明鉴 AOS 中枢调度 + 常驻多岗集群 |
|:--|:--|:--|:--|
| 组织方式 | 父 Agent 临时派生、层级汇报，子任务结束即回收 | 外层编排壳调度多个下游大厂 Agent 平台 | 固定岗位常驻；核心调度岗（唯一总控）负责派单／拍板／阶段放行，其他专业岗各司其职、独立工作盘／提示词／会话 |
| 上下文与记忆 | 子 Agent 生命周期短，跨任务记忆弱；复杂任务反复派生需重读上下文 | 记忆分散在各下游平台，跨平台不统一 | 岗位常驻，独立上下文 + daily／rootcause／acceptance 笔记沉淀，清空后仍可恢复基线 |
| 协作与验收 | 过程与结果汇总在父 Agent 上下文，审计链依赖父级实现 | 各家协议与能力不统一，任务链跨平台难追踪 | 共享任务看板状态机 + 验收人／交付人分离 + 打回留痕，主岗验收才归档 |
| 成本 | 按需启动省 token；复杂任务反复派生、重复读上下文时成本回升 | 多平台分别订阅、按坐席／调用计费，综合成本高 | 一组 KEY 驱动整个集群；4 岗代码生成／开发场景缓存命中约 99%，无多平台订阅 |
| 部署与网络 | 需自行设计调度与状态管理，复杂度取决于实现 | 需分别注册多个平台、部署繁琐；海外服务需额外梯子与网络成本 | 本地 Windows 单机，一套 DSH 即装即用；只需自己的 OpenAI 兼容端点，无需多平台账号与海外网络 |
| 可控性 | 调度逻辑通常耦合在应用内 | 数据与模型在第三方平台，受平台条款限制 | 本地可控，模型端点可自由更换 |
| 适合场景 | 一次性并行调研、批处理、临时拆解子任务 | 已有多个厂商 Agent 订阅、愿意承担成本做能力拼装 | 长期迭代的软件工程协作（开发／前端／测试／验收／架构多岗持续配合） |
| 主要短板／前提 | 临时子 Agent 留痕与验收弱，强行做长周期团队协作容易丢上下文 | 账号多、成本高、部署重，依赖海外网络时门槛更高 | 当前仅 Windows；需要模型端点支持工具调用；常驻会话需配合上下文治理（本套件已提供清空上下文与笔记机制）；默认完全权限需知情 |

> 注：DSH 上游本身也支持子 Agent，本套件默认关闭该能力、可按需开启，让核心调度岗在需要时派生临时子集群做补充，而非替代常驻岗位。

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

> **安装前须知**
> - **当前仅支持 Windows**：启动器、快捷方式脚本与岗位预设的命令工具均面向 Windows；macOS / Linux 未适配。
> - **默认「完全权限 + 不弹审批」**（有意为之：避免使用时频繁切换权限/点审批）：agent 可无确认读写/删除本机任意文件、执行命令；任何 agent 若要恢复/收紧/切换权限，必须先征得用户知情同意。风险说明与恢复途径见 [安装调试指南.md §8](安装调试指南.md#8-完全权限默认值风险与恢复途径)。
>
> 详细步骤、自检清单与排障见 [安装调试指南.md](安装调试指南.md)；相对原版 DSH 增加了哪些功能，见 [优化版功能报告.md](优化版功能报告.md)。
>
> **先克隆仓库**：`git clone https://github.com/mingjian-aos/mingjianaoscluster.git D:/aoscluster && cd D:/aoscluster`
> 认准仓库名 **`mingjianaoscluster`**（`dsh-callgraph` 只是调用图资料，不含安装内容）。请用 `git clone`，**不要从 GitHub 下载 ZIP**：DSH 构建会执行 `git rev-parse HEAD`，没有 `.git` 会直接失败。
> 仓库路径请用纯 ASCII、不含 `-` 的路径（如 `D:/aoscluster`）。
>
> **给 agent 的自动化入口**：在仓库根执行 `node cluster/scripts/setup.mjs`（幂等，可反复运行）——自动完成下方第 1、2、3、5 步
> （DSH 构建检查、渲染提示词、复制并替换 profile 模板、生成角色表、`pnpm install`），并检查第 4 步模型端点是否仍是占位，末尾跑离线链路冒烟；
> 已填过真实模型配置的 `cordis.patch.yml` 不会被覆盖。之后跑 `node cluster/scripts/smoke-model.mjs` 按提示在 main / mijiake
> 两个窗口完成真实模型最小冒烟（1 主岗 + 1 执行岗走通派单→交付→验收）。

1. **构建 DSH**：`cd deepseek-harness && pnpm install && pnpm run build`（仓库不含 `lib/` 构建产物，必须自己 build）。
2. **生成提示词**：`node cluster/scripts/render-prompts.mjs` → `agents/<role>/{AGENTS.md,SOUL.md,HANDOFF.md}`。
3. **创建 profile**：把 `cluster/profiles/team-poc/` 下模板复制到 `<DSH_HOME>/profiles/team-poc/`
   （`cordis.patch.yml.template` → `cordis.patch.yml`、`package.json.template` → `package.json`，另复制 `cordis.yml`、`pnpm-workspace.yaml`），
   替换 `<REPO>`（**正斜杠**，如 `D:/aoscluster`；JSON 文件里写单反斜杠会导致解析失败），在 profile 目录跑 `pnpm install`
   （5 个 profile bundle 插件通过 package.json 的 `dsh.profile.bundles` 自动加载；跨岗派单脚本 `dsh-cluster-dispatch` 独立提供）。
4. **配模型端点**：改 `cordis.patch.yml` 的 `llm-pi-ai`（baseURL / Authorization / models）。
5. **配置角色表**：把 `cluster/config/roles.example.json` 里的 `<REPO>` 换掉后复制到
   `<DSH_HOME>/cluster-roles.json`；设置环境变量 `DSH_CLUSTER_DISPATCH=node <REPO>/plugins/dsh-cluster-dispatch/bin/dispatch.cjs`。
6. **启动**：双击仓库根目录的 **`启动DSH.cmd`**（或 `cd <REPO>/deepseek-harness && pnpm dsh team-poc`）→ 打开 http://127.0.0.1:3082 → 8 个岗位各自开窗 → 派单/看板/交付/验收开始流转。
   再让 agent 跑 `cluster/scripts/create-desktop-shortcut.ps1`，在桌面放一个带图标的 DSH 快捷方式（详见指南第 6.5 步）。

> 可选扩展：需要额外工具时用 `@deepseek-ai/dsh-mcp-client` 接任意 MCP 服务，见
> `docs/examples/mcp-server.example.yml`。提示词只写能力、不写死工具名，换工具集不用改提示词。
>
> **没有内部专用工具集时**：5 类开源 MCP（静态分析 Semgrep / 影响分析 Wingbox / 数据流分析 codebadger /
> 代码检索 Serena / 安全备份 restic-mcp）＋配置模板＋提示词优化＋SKILL 固化流程，见
> [docs/开源MCP工具与Skill建议.md](docs/开源MCP工具与Skill建议.md)。

## 目录结构

```
mingjianaoscluster/
├─ README.md / README.en.md  # 中英文说明（cluster/scripts/smoke-docs.mjs 做对照自检）
├─ CHANGELOG.md             # 版本变更记录
├─ 安装调试指南.md          # 安装/调试入口
├─ ROADMAP.md               # 公开方向与反馈说明（不构成时间承诺）
├─ 启动DSH.cmd              # Windows 启动器（双击；窗口＝服务，关窗即停）
├─ run.mjs                  # 启动器 Node 实现（等价 pnpm dsh team-poc，自动开面板/处理重启）
├─ dsh-whale.ico            # 桌面快捷方式图标
├─ deepseek-harness/        # 基于 DeepSeek Harness 上游源码（MIT，Copyright DeepSeek）的修改版；修改清单见「优化版功能报告.md」§2.6
├─ plugins/
│  ├─ dsh-team-board/       # 共享任务看板（状态机唯一依据）
│  ├─ dsh-notes/            # 工作总结与存档（daily / rootcause / acceptance）
│  ├─ dsh-agent-message/    # 跨岗位投递 + 会话右键菜单（清空上下文三选项 / 删除会话）
│  ├─ dsh-workspace-titles/ # 侧边栏工作区中文显示名（读取 cluster/config/workspace-titles.json）
│  ├─ dsh-tool-thinking/    # 按工具名自动切换思考档位（宿主级；不注册工具）
│  └─ dsh-cluster-dispatch/ # dispatch.cjs：按岗位解析 ACTIVE 会话、ticket、送达自证
├─ cluster/
│  ├─ prompts/
│  │  ├─ common/RULES.md    # 通用铁律（唯一正本）
│  │  ├─ roles/<role>.md    # 8 岗岗位专精附录
│  │  ├─ souls/<role>.md    # 8 岗 SOUL 人格底线
│  │  └─ templates/         # HANDOFF.md、TOOLS.example.md
│  ├─ config/roles.example.json   # 角色表（插件 dsh-agent-message 读取）
│  ├─ config/workspace-titles.json # 侧边栏中文显示名覆盖表
│  ├─ profiles/team-poc/    # 8 岗 profile 模板（默认完全权限）
│  └─ scripts/
│     ├─ render-prompts.mjs         # common + role 合成各岗 AGENTS.md
│     ├─ setup.mjs                  # 幂等安装/升级：提示词 + profile + 角色表 + pnpm install + 构建检查 + 离线冒烟
│     ├─ smoke-test.mjs             # 离线端到端链路冒烟（真实插件 + dispatch，无需模型/Key）
│     ├─ smoke-setup.mjs            # 安装脚本幂等冒烟（临时 DSH_HOME，跑两遍 setup.mjs）
│     ├─ smoke-model.mjs            # 真实模型最小冒烟（1 主岗 + 1 执行岗）
│     ├─ smoke-docs.mjs             # 中英 README 对照自检（标题数 / 表格分隔行 / 数字集合 / 相对链接）
│     ├─ test-all.mjs               # 一键跑全部离线测试（插件测试 + 冒烟 + 文档自检；CI 同款入口）
│     └─ create-desktop-shortcut.ps1 # 桌面快捷方式创建
└─ docs/
   ├─ 协作流程说明.md
   ├─ 开源MCP工具与Skill建议.md  # 没有内部专用工具集时：5 类开源 MCP 推荐 + 提示词改写 + SKILL 固化流程
   └─ examples/
      ├─ mcp-server.example.yml
      └─ mcp-open-source-tools.example.yml
```

## 目录细节

- 环境变量：`DSH_HOME`（DSH 主目录，默认 `~/.dsh`）、`DSH_CLUSTER_ROLES`（角色表 JSON 路径）、
  `DSH_CLUSTER_DISPATCH`（插件提示里用到的 dispatch 命令）。
- 插件依赖：`dsh-team-board`、`dsh-notes`、`dsh-agent-message` 只依赖 node ≥ 22 + DSH 宿主既有包（注意：DSH 本体要求 Node ≥ 24.9.0，见安装调试指南前置条件）
  （`@deepseek-ai/dsh-tools` / `dsh-llm` / `dsh-agent`），无其它第三方依赖。`dsh-tool-thinking` 只用 Node 内置模块（`node:fs` / `node:os` / `node:path`），不依赖宿主包。
- 各插件 `test/` 下是离线测试（自带 stub，直接跑无需安装 DSH 依赖）。在各插件目录执行 `pnpm test` 即可跑全套：
  `dsh-team-board`（4 个，含任务板快照注入专项）、`dsh-notes`（1 个）、`dsh-workspace-titles`（1 个）、`dsh-tool-thinking`（2 个，`node --test` 运行：16 项功能 + 4 项负向对照）、`dsh-agent-message`（6 个，其中 `test-target-guard.mjs` 由 `scripts.test` 自动加 `--import ./test/stub-register.mjs`）。
  也可单独 `node test/<name>.mjs`；`dsh-cluster-dispatch`（1 个：`test-dispatch.mjs`，覆盖 ACTIVE 解析 / 空壳过滤 / ticket / `--task` / 解锁）。
- 其中 `dsh-agent-message` / `dsh-notes` / `dsh-team-board` 这 3 个插件的测试分两层：逻辑层用自带 stub 必跑；schema 层需要已构建的 `deepseek-harness`（`lib/index.js`，不进仓库）。本机构建过 DSH 就自动跑真实 `defineTool` 校验；干净克隆或 CI 未构建时自动跳过，并在结果末尾注明「schema 校验层已跳过」，不影响整轮通过。
- 集群级冒烟（在仓库根执行）：`node cluster/scripts/test-all.mjs` 一键跑全部离线测试（下面各插件测试 + 冒烟 + 文档自检，CI 用同一入口，共 18 套）；
  `node cluster/scripts/smoke-test.mjs` 是离线端到端链路冒烟（真实插件 + dispatch，无需模型/Key）；
  `node cluster/scripts/smoke-setup.mjs` 是安装脚本幂等冒烟（临时 `DSH_HOME` 跑两遍 `setup.mjs`，验证创建/二次 unchanged/占位替换/不覆盖已有模型配置）；
  `node cluster/scripts/smoke-model.mjs` 是真实模型最小冒烟（出题 + 读任务板 DB 判定，见安装调试指南 §9）；
  `node cluster/scripts/smoke-docs.mjs` 是中英 README 对照自检（标题数 / 表格分隔行数 / 数字集合 / 相对链接一致，改了 README 必跑）。
- 协作机制与工作流的完整说明见 `docs/协作流程说明.md`。

## 相关仓库与文档

- [明鉴 AOS 主页](https://github.com/mingjian-aos)：明鉴 AOS 的整体定位、M1–M6 模块、开放边界与全部公开仓库。
- [dsh-callgraph](https://github.com/mingjian-aos/dsh-callgraph)：同一上游 DSH（0.2.2-rc.1）的 TypeScript 函数级调用图（研究预览，数据与方法），可作为理解本套件所依赖 DSH 内部实现与插件机制的参考。
- [优化版功能报告.md](优化版功能报告.md)：相对原版 DSH 新增的功能清单与验证情况。
- [协作流程说明.md](docs/协作流程说明.md)：任务看板状态机、跨岗投递与协作流程。
- [开源MCP工具与Skill建议.md](docs/开源MCP工具与Skill建议.md)：没有内部专用工具集时的开源 MCP 推荐与接入流程。
- [ROADMAP.md](ROADMAP.md)：公开方向、当前范围与反馈说明（不构成时间承诺）。

## 许可与上游署名

- `deepseek-harness/`：源自 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)，MIT（见其 `LICENSE`，Copyright (c) 2026 DeepSeek）；本仓在其基础上做了最小修改（修改清单见 [优化版功能报告.md](优化版功能报告.md) §2.6，含将界面构建品牌文案改为「明鉴 AOS」）。本仓非 DeepSeek 官方发布，亦与 DeepSeek 无隶属或背书关系。
- 其余本仓新增内容（插件、提示词、文档）：MIT（见根目录 `LICENSE`）。
- 名称说明：「DeepSeek Harness」为 DeepSeek 的商标/产品名，本仓仅用于如实说明来源关系；对外名称统一为「明鉴 AOS（Mingjian AOS）· 多岗位集群协作套件」。