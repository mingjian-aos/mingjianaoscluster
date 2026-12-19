# Mingjian AOS Multi-Role Agent Cluster Suite

English | [中文](README.md)

**One set of model API keys generates an "agent cluster" with a central dispatcher plus always-on specialist roles.** This repository is the standalone *Multi-Role Cluster Suite* published by Mingjian AOS. Built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH, MIT), it ships the complete source, plugins, generic prompt templates and collaboration documentation, and can be installed and used on its own.

> **About Mingjian AOS**: Mingjian AOS is an Agent OS for code intelligence (tool bus · permissions · tasks · long-term memory · personal gateway; internal modules M1–M6). **The AOS core (gateway, tool bus, memory modules and other core parts) is not in this repository; this repository is only its independently published cluster suite, not the AOS core.** For the full positioning, open boundaries and other public repositories, see the [Mingjian AOS profile](https://github.com/mingjian-aos).

![Mingjian AOS multi-role cluster UI preview](docs/images/cluster-preview.jpg)

*UI preview: central dispatcher + always-on roles workspace on the left; the main conversation shows cross-role dispatch and rework reports (`submit_task`); the status bar at the bottom shows a 99% context cache hit rate.*

## Why Mingjian AOS

Common multi-agent cluster solutions are wrappers that integrate several downstream agent products: you have to register on each platform separately, deployment is cumbersome and expensive, and overseas services add extra network (proxy) costs. Mingjian AOS takes a different path: **instead of stitching together several external agent platforms, it builds a clearly divided, auditable, acceptance-driven, always-on team on a single machine with one set of keys.**

- **One set of keys, central dispatcher + always-on roles**: one DSH model endpoint and one set of keys generate the whole cluster. The core dispatcher role (Shadabao / `main`) is the single controller responsible for spec review, dispatch and the final decision; the other specialist roles stay on permanently, each with its own prompts, workspace and session, with no external multi-platform accounts involved.
- **The core dispatcher can enable sub-agent sub-clusters**: off by default, opt-in on demand. The dispatcher can freely spawn sub-agents to form a sub-cluster and split complex work into parallel streams.
- **Local deployment, no multi-platform barrier**: no downstream vendor agent products to register with, no multi-platform subscriptions or deployments; it runs on a single local Windows machine (you only need your own OpenAI-compatible model endpoint).
- **Targeted cache-hit optimization**: in code generation / development scenarios with a 4-role cluster, the measured context cache hit rate is about 99%, significantly cutting token consumption for multi-role collaboration (the hit rate varies with model platform and task shape).
- **Shared task board + audit trail**: every task moves through a state machine (`pending → in_progress → in_review → rejected → completed`); the reviewer and the deliverer are separate people, notes are appended rather than overwritten, rejections and rework are fully recorded, and only the main role's acceptance archives a task — every step is traceable and verifiable.
- **Reliable cross-role delivery**: dispatch resolves the ACTIVE session + ticket authentication + shell-session filtering + delivery self-proof, so tasks are not sent to dead old windows. This solves the multi-agent pain point where "the message was sent, but the other side never actually received it".
- **Role memory that accumulates**: three note kinds (daily / rootcause / acceptance) are kept per role so decisions and conclusions survive long-running collaboration. When clearing the context, the handoff is saved and verified first; after clearing, AGENTS/SOUL/HANDOFF plus a task-board index snapshot are injected automatically and the session is auto-activated, restoring the baseline while avoiding shell sessions.
- **Per-tool reasoning-effort tiers**: the host-level `dsh-tool-thinking` plugin adjusts the next step's reasoning effort after each tool call — list/status tools turn thinking off to save tokens, regular tools stay at the standard tier, MCP and unknown tools are left alone, and the original level is restored at turn end or on a new user message.
- **Works out of the box**: 8-role prompt templates + Chinese workspace names + desktop shortcut + idempotent install/upgrade script + offline chain smoke test and real-model minimal smoke test; once installed you can verify the whole dispatch → delivery → acceptance chain.

## Three multi-agent cluster architectures compared

There is no absolute winner; it depends on the collaboration pattern and the use case:

| Dimension | Parent-child cluster (parent agent spawns / reclaims sub-agents on demand) | Wrapper integration cluster (orchestrating several cloud agent products) | Mingjian AOS central dispatcher + always-on multi-role cluster |
|:--|:--|:--|:--|
| Organization | The parent agent spawns sub-agents temporarily, hierarchy reports upward, sub-tasks are reclaimed when done | An outer orchestration shell schedules several downstream vendor agent platforms | Fixed roles stay on; the core dispatcher role (single controller) dispatches / decides / signs off phases, while other specialist roles do their own jobs with their own workspace / prompts / session |
| Context and memory | Sub-agents are short-lived with weak cross-task memory; repeated spawning for complex work re-reads context | Memory is scattered across downstream platforms and not unified | Roles stay on with independent context + daily / rootcause / acceptance notes; the baseline can be restored after clearing |
| Collaboration and acceptance | Process and results pile up in the parent agent's context; the audit trail depends on the parent implementation | Protocols and capabilities differ between vendors; the task chain is hard to trace across platforms | Shared task-board state machine + separate reviewer and deliverer + recorded rejections; only acceptance by the main role archives a task |
| Cost | On-demand startup saves tokens; repeated spawning and context re-reads for complex work push cost back up | Separate subscriptions per platform, billed per seat / call; high total cost | One set of keys drives the whole cluster; a 4-role code generation / development scenario reaches about 99% cache hit rate, with no multi-platform subscriptions |
| Deployment and network | You must design scheduling and state management yourself; complexity depends on the implementation | Register and deploy on multiple platforms separately; overseas services add proxy and network costs | Single local Windows machine, one DSH installation; only your own OpenAI-compatible endpoint is needed, with no multi-platform accounts or overseas network |
| Controllability | Scheduling logic is usually coupled inside the application | Data and models sit on third-party platforms and are bound by their terms | Locally controllable; the model endpoint can be swapped freely |
| Best for | One-off parallel research, batch processing, temporary sub-task breakdown | Teams that already hold several vendor agent subscriptions and accept the cost of assembling them | Long-running software engineering collaboration (development / front-end / testing / acceptance / architecture working together continuously) |
| Main limitations / prerequisites | Temporary sub-agents have weak records and acceptance; forcing long-running team collaboration tends to lose context | Many accounts, high cost, heavy deployment, and a higher bar when overseas network access is needed | Windows only for now; the model endpoint must support tool calling; always-on sessions need context governance (this suite provides context clearing and notes); the default full-access policy requires informed consent |

> Note: upstream DSH itself also supports sub-agents. This suite turns the capability off by default and lets you enable it on demand, so the core dispatcher can spawn temporary sub-clusters as a supplement when needed rather than replacing the always-on roles.

## The 8 roles

| Role | Directory | Responsibilities |
|:--|:--|:--|
| Shadabao (core dispatcher) | `main` | Spec review, task dispatch, final decisions, phase sign-off |
| Tianshi (Angel) | `tianshi` | Development and maintenance |
| Emo (Demon) | `emo` | Development and maintenance |
| Sadan (Satan) | `sadan` | Front-end UI lead |
| Mijiake (Michael) | `mijiake` | Code maintenance / main implementer |
| Lafeier (Raphael) | `lafeier` | Dedicated testing |
| Jiabailie (Gabriel) | `jiabailie` | Root-cause analysis / solution proposals / acceptance |
| Athena | `athena` | Product architect / spec breakdown |

## Quick start

> **Before you install**
> - **Windows only for now**: the launcher, shortcut script and the command tools of every role preset target Windows; macOS / Linux are not adapted.
> - **The default is "full access + no approval prompts"** (intentional: avoids switching permissions / clicking approve during work): agents can read, write or delete any local file and run commands without confirmation; any agent that wants to restore / tighten / switch permissions must first obtain the user's informed consent. For risks and recovery paths see [安装调试指南.md §8](安装调试指南.md#8-完全权限默认值风险与恢复途径) (Chinese).
>
> For detailed steps, self-check lists and troubleshooting see [安装调试指南.md](安装调试指南.md) (Chinese); for what this suite adds over stock DSH see [优化版功能报告.md](优化版功能报告.md) (Chinese).
>
> **Clone the repository first**: `git clone https://github.com/mingjian-aos/mingjianaoscluster.git D:/aoscluster && cd D:/aoscluster`
> Make sure the repository name is **`mingjianaoscluster`** (`dsh-callgraph` only holds call-graph material and no install content). Use `git clone`; **do not download the ZIP** from GitHub: the DSH build runs `git rev-parse HEAD` and fails outright without `.git`.
> Use a pure-ASCII repository path without `-`, such as `D:/aoscluster`.
>
> **Automated entry point for agents**: run `node cluster/scripts/setup.mjs` at the repository root (idempotent, safe to re-run) — it performs steps 1, 2, 3 and 5 below automatically
> (DSH build check, prompt rendering, copying and substituting the profile templates, generating the role table, `pnpm install`), and checks whether the model endpoint in step 4 is still a placeholder, then runs the offline chain smoke test at the end;
> an existing `cordis.patch.yml` that already holds a real model configuration will not be overwritten. Afterwards run `node cluster/scripts/smoke-model.mjs` and follow the prompts in the main / mijiake
> windows to complete the real-model minimal smoke test (1 dispatcher role + 1 worker role walking dispatch → delivery → acceptance).

1. **Build DSH**: `cd deepseek-harness && pnpm install && pnpm run build` (the repo ships no `lib/` build output; you must build it yourself).
2. **Render prompts**: `node cluster/scripts/render-prompts.mjs` → `agents/<role>/{AGENTS.md,SOUL.md,HANDOFF.md}`.
3. **Create the profile**: copy the templates under `cluster/profiles/team-poc/` to `<DSH_HOME>/profiles/team-poc/`
   (`cordis.patch.yml.template` → `cordis.patch.yml`, `package.json.template` → `package.json`, plus `cordis.yml` and `pnpm-workspace.yaml`),
   replace `<REPO>` (**forward slashes**, e.g. `D:/aoscluster`; a single backslash in JSON files breaks parsing), then run `pnpm install` in the profile directory
   (the 5 profile bundle plugins load automatically via `dsh.profile.bundles` in package.json; the cross-role dispatch script `dsh-cluster-dispatch` is provided separately).
4. **Configure the model endpoint**: edit `llm-pi-ai` (baseURL / Authorization / models) in `cordis.patch.yml`.
5. **Configure the role table**: replace `<REPO>` in `cluster/config/roles.example.json`, copy it to
   `<DSH_HOME>/cluster-roles.json`, and set the environment variable `DSH_CLUSTER_DISPATCH=node <REPO>/plugins/dsh-cluster-dispatch/bin/dispatch.cjs`.
6. **Launch**: double-click **`启动DSH.cmd`** at the repository root (or `cd <REPO>/deepseek-harness && pnpm dsh team-poc`) → open http://127.0.0.1:3082 → open one window for each of the 8 roles → dispatch / board / delivery / acceptance start flowing.
   Then have an agent run `cluster/scripts/create-desktop-shortcut.ps1` to place an icon-bearing DSH shortcut on the desktop (see step 6.5 of the guide).

> Optional extension: when you need extra tools, connect any MCP service via `@deepseek-ai/dsh-mcp-client`; see
> `docs/examples/mcp-server.example.yml`. Prompts describe capabilities rather than hard-coding tool names, so switching tool sets needs no prompt edits.
>
> **Without a proprietary internal tool set**: 5 categories of open-source MCP (static analysis Semgrep / impact analysis Wingbox / data-flow analysis codebadger /
> code search Serena / secure backup restic-mcp) + configuration templates + prompt tuning + SKILL solidification workflow; see
> [docs/开源MCP工具与Skill建议.md](docs/开源MCP工具与Skill建议.md) (Chinese).

## Repository layout

```
mingjianaoscluster/
├─ README.md / README.en.md  # Chinese / English docs (parity checked by cluster/scripts/smoke-docs.mjs)
├─ CHANGELOG.md             # release notes
├─ 安装调试指南.md          # install / debugging guide (Chinese)
├─ ROADMAP.md               # public direction and feedback notes (not a schedule commitment)
├─ 启动DSH.cmd              # Windows launcher (double-click; the window is the service, closing it stops it)
├─ run.mjs                  # launcher implementation in Node (equivalent to pnpm dsh team-poc; opens the panel / handles restarts)
├─ dsh-whale.ico            # desktop shortcut icon
├─ deepseek-harness/        # modified version of upstream DeepSeek Harness source (MIT, Copyright DeepSeek); modification list in 优化版功能报告.md §2.6
├─ plugins/
│  ├─ dsh-team-board/       # shared task board (single source of truth for the state machine)
│  ├─ dsh-notes/            # work notes and archive (daily / rootcause / acceptance)
│  ├─ dsh-agent-message/    # cross-role delivery + session context menu (three clear-context options / delete session)
│  ├─ dsh-workspace-titles/ # Chinese sidebar display names for workspaces (reads cluster/config/workspace-titles.json)
│  ├─ dsh-tool-thinking/    # per-tool reasoning-effort tiers (host-level; registers no tools)
│  └─ dsh-cluster-dispatch/ # dispatch.cjs: resolve the ACTIVE session per role, tickets, delivery self-proof
├─ cluster/
│  ├─ prompts/
│  │  ├─ common/RULES.md    # shared iron rules (single canonical copy)
│  │  ├─ roles/<role>.md    # 8 role specialty appendices
│  │  ├─ souls/<role>.md    # 8 role SOUL baselines
│  │  └─ templates/         # HANDOFF.md, TOOLS.example.md
│  ├─ config/roles.example.json   # role table (read by the dsh-agent-message plugin)
│  ├─ config/workspace-titles.json # sidebar Chinese display-name overrides
│  ├─ profiles/team-poc/    # 8-role profile template (default full access)
│  └─ scripts/
│     ├─ render-prompts.mjs         # combine common + role into each role's AGENTS.md
│     ├─ setup.mjs                  # idempotent install/upgrade: prompts + profile + role table + pnpm install + build check + offline smoke
│     ├─ smoke-test.mjs             # offline end-to-end chain smoke (real plugins + dispatch, no model/Key needed)
│     ├─ smoke-setup.mjs            # install-script idempotency smoke (temp DSH_HOME, runs setup.mjs twice)
│     ├─ smoke-model.mjs            # real-model minimal smoke (1 dispatcher role + 1 worker role)
│     ├─ smoke-docs.mjs             # Chinese/English README parity check (headings / table separators / number sets / relative links)
│     ├─ test-all.mjs               # run all offline tests in one shot (plugin tests + smoke + docs check; same entry point CI uses)
│     └─ create-desktop-shortcut.ps1 # create the desktop shortcut
└─ docs/
   ├─ 协作流程说明.md
   ├─ 开源MCP工具与Skill建议.md  # without a proprietary internal tool set: 5 categories of open-source MCP + prompt rewrites + SKILL workflow
   └─ examples/
      ├─ mcp-server.example.yml
      └─ mcp-open-source-tools.example.yml
```

## Directory details

- Environment variables: `DSH_HOME` (DSH home directory, default `~/.dsh`), `DSH_CLUSTER_ROLES` (path to the role-table JSON),
  `DSH_CLUSTER_DISPATCH` (the dispatch command used in plugin hints).
- Plugin dependencies: `dsh-team-board`, `dsh-notes` and `dsh-agent-message` only need node ≥ 22 plus the packages already present in the DSH host (note: DSH itself requires Node ≥ 24.9.0, see the prerequisites in the install guide)
  (`@deepseek-ai/dsh-tools` / `dsh-llm` / `dsh-agent`), with no other third-party dependencies. `dsh-tool-thinking` uses only Node built-in modules (`node:fs` / `node:os` / `node:path`) and needs no host packages.
- Each plugin's `test/` holds offline tests (with their own stubs; run them directly without installing DSH dependencies). Run `pnpm test` in each plugin directory to run the full set:
  `dsh-team-board` (4, including the task-board snapshot injection suite), `dsh-notes` (1), `dsh-workspace-titles` (1), `dsh-tool-thinking` (2, run via `node --test`: 16 functional + 4 negative controls), `dsh-agent-message` (6, of which `test-target-guard.mjs` is automatically given `--import ./test/stub-register.mjs` by `scripts.test`).
  You can also run `node test/<name>.mjs` individually; `dsh-cluster-dispatch` (1: `test-dispatch.mjs`, covering ACTIVE resolution / shell filtering / ticket / `--task` / unlock).
- For 3 plugins (`dsh-agent-message` / `dsh-notes` / `dsh-team-board`) the tests have two layers: the logic layer always runs on built-in stubs; the schema layer needs a built `deepseek-harness` (`lib/index.js`, not committed). If DSH has been built locally, the real `defineTool` check runs automatically; in a clean clone or CI where it is not built, that layer is skipped and marked "schema check layer skipped" in the summary, without failing the run.
- Cluster-level smoke (run at the repository root): `node cluster/scripts/test-all.mjs` runs all offline tests in one shot (the plugin tests + smoke + docs check below; the same entry point CI uses, 18 suites in total);
  `node cluster/scripts/smoke-test.mjs` is the offline end-to-end chain smoke (real plugins + dispatch, no model/Key needed);
  `node cluster/scripts/smoke-setup.mjs` is the install-script idempotency smoke (runs `setup.mjs` twice against a temp `DSH_HOME`, verifying creation / unchanged on second run / placeholder replacement / no overwrite of existing model config);
  `node cluster/scripts/smoke-model.mjs` is the real-model minimal smoke (sets a task + judges via the task-board DB; see install guide §9);
  `node cluster/scripts/smoke-docs.mjs` is the Chinese/English README parity check (heading counts / table separator rows / number sets / relative links must match; run it whenever a README changes).
- For the full description of collaboration mechanics and workflow see `docs/协作流程说明.md` (Chinese).

## Related repositories and docs

- [Mingjian AOS profile](https://github.com/mingjian-aos): overall positioning of Mingjian AOS, M1–M6 modules, open boundaries and all public repositories.
- [dsh-callgraph](https://github.com/mingjian-aos/dsh-callgraph): TypeScript function-level call graph of the same upstream DSH (0.2.2-rc.1) (research preview, data and method), useful as a reference for understanding the DSH internals and plugin mechanics this suite depends on.
- [优化版功能报告.md](优化版功能报告.md) (Chinese): list of features added over stock DSH and their verification status.
- [协作流程说明.md](docs/协作流程说明.md) (Chinese): task-board state machine, cross-role delivery and collaboration workflow.
- [开源MCP工具与Skill建议.md](docs/开源MCP工具与Skill建议.md) (Chinese): open-source MCP recommendations and integration workflow when you have no proprietary internal tool set.
- [ROADMAP.md](ROADMAP.md): public direction, current scope and feedback notes (not a schedule commitment).

## License and upstream attribution

- `deepseek-harness/`: derived from [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness), MIT (see its `LICENSE`, Copyright (c) 2026 DeepSeek); this repository makes minimal modifications on top of it (modification list in [优化版功能报告.md](优化版功能报告.md) §2.6, including changing the UI build brand copy to "明鉴 AOS"). This repository is not an official DeepSeek release and has no affiliation with or endorsement by DeepSeek.
- All other content added by this repository (plugins, prompts, docs): MIT (see the root `LICENSE`).
- Naming note: "DeepSeek Harness" is a trademark / product name of DeepSeek and is used here only to state the source relationship truthfully; the public name is "明鉴 AOS (Mingjian AOS) · Multi-Role Cluster Suite".