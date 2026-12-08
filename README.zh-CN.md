# agy-codex：在 Google Antigravity 中使用 OpenAI Codex

[English](README.md) · [简体中文](README.zh-CN.md)

在 **Google Antigravity**（Antigravity 2.0 桌面应用、Antigravity IDE 与 `agy` CLI）中，把本机 **OpenAI Codex CLI** 当作独立视角的第二个模型来用：盲写独立方案并与主模型并排对比、做结构化代码审查或对抗性架构质疑、联网调研并附来源、委托局部改码，或把当前任务和会话上下文交接给交互式 Codex 接着做。

> **非官方插件。** 社区开源插件，与 Google、OpenAI 均无关联。命令边界、权限不变量与工程规范参考 [claude-agy-plugin](https://github.com/NathanIceSea/claude-agy-plugin)，并面向 Google Antigravity 原生设计。

## 工作方式

当你在 Antigravity 里输入 `/codex` 命令（或直接用自然语言提出要求）时，`agy-codex` 会通过本机 Codex CLI 启动一个独立的**任务**：Codex 读取需要的代码、按权限运行命令或联网查资料，给出回答后退出。任务运行期间主对话保持畅通，进展实时显示在 **Background Tasks** 面板，结束后自动唤醒主对话。

理解下面这些核心概念，就能掌握插件的日常使用：

- **权限级别（`read` / `write` / `auto`）**：决定 Codex 能不能改文件、能不能跑会改动东西的命令，以及是否继承外部 MCP 工具。每个任务的权限仅对当次运行临时生效，**永不修改 `~/.codex/config.toml`**，同时会在提示词开头用**会话权限说明**同步告知 Codex。
- **工作区**：Codex 运行的根目录。在 Git 仓库内是仓库根目录；在仓库之外是当前工作目录。
- **等待与结果分离**：任务结束时，Antigravity 先收到一份精简的**完成回执**（状态、线程 ID、字数、被拦操作和变更文件数）。之后你可以让主 Agent 按需读取结构元信息（`info`）、摘要预览（`summary`）、指定行段或全文（`content`），也可以直接将原样 Markdown 导出成文件，先自己审阅长方案或审查报告，避免占用主对话上下文。

Codex 读到的一切都会发送给 OpenAI，包括提示词、代码、diff，以及 `/codex transfer` 交接时的 Antigravity 会话记录私有副本。不能交给第三方的内容，不要让它处理。

## 开始之前

- 支持插件的 **Google Antigravity**（Antigravity 2.0 App、Antigravity IDE 或 `agy` CLI）。
- **Node.js 18.18 或更高版本**。插件没有任何第三方运行时依赖。
- **OpenAI Codex CLI**（`npm install -g @openai/codex`）`0.150.0` 或更高版本，并已在终端执行 `codex login` 完成登录（支持 ChatGPT 订阅或 API Key）。
- **Codex 操作系统沙盒**（Windows 11 24H2+ 沙盒 / macOS Seatbelt / Linux Landlock）——**所有权限级别（`read` / `write` / `auto`）均强制要求沙盒可用**。无可用沙盒时任务会直接安全拦截，不会降级为无沙盒运行。

## 安装与验证

### 全局安装（所有工作区生效 - Antigravity 2.0 App / IDE / `agy` CLI）

使用 Antigravity CLI（`agy`）可直接从仓库根目录（或 GitHub 仓库地址）校验并安装：

```bash
agy plugin validate --strict .
agy plugin install .
```

也可以直接将仓库克隆或软链接到 `~/.gemini/config/plugins/agy-codex`：

```bash
mkdir -p ~/.gemini/config/plugins
ln -s "$(pwd)" ~/.gemini/config/plugins/agy-codex
```

Windows PowerShell（使用目录联接同步更新，或直接 `git clone` 到目标目录）：

```powershell
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null
New-Item -ItemType Junction -Path "$HOME\.gemini\config\plugins\agy-codex" -Target (Resolve-Path ".")
```

### 仅对单个工作区生效

将仓库软链接或克隆到 `<目标项目>/.agents/plugins/agy-codex`：

```bash
mkdir -p /path/to/your/project/.agents/plugins
ln -s "$(pwd)" /path/to/your/project/.agents/plugins/agy-codex
```

### 验证安装

打开 Antigravity 并运行 `/codex setup`（或直接说“检查 Codex 是否已配置好”），插件会检查 Node.js、Codex CLI 版本与登录状态、实时模型列表、沙盒就绪度以及 `SessionStart` 会话钩子绑定。

加上 `--probe`（`/codex setup --probe`）会在宿主 OS 沙盒里运行一次**零模型调用**的只读命令，通过退出码与输出实测沙盒是否正常。

首次使用默认后台等待模式时，Antigravity 会弹出一次确认，请求在终端沙盒外运行 `bin/agy-codex-wait`；点击 **Always Allow（始终允许）** 即可把授权严格收窄到该本地等待客户端。如果所在环境禁止放行，可直接改用 `--sync` 或 `--detach`。

## 快速上手

常用斜杠命令示例：

```text
/codex ask 这个仓库里的缓存是在哪里失效的？
/codex plan
/codex research Node.js 内置测试运行器和 Vitest 各有什么取舍？
/codex review --commits main...
/codex adversarial-review 重点质疑取消竞态与错误恢复逻辑
/codex rescue 修好 calc.js 里 add() 的 bug，并运行 npm test 验证
/codex transfer
```

直接用自然语言也能驱动，例如：“让 Codex 独立写一份重构方案，先存到 `docs/codex-plan.md` 给我看，你先别读全文”、“接着刚才的 Codex 会话切到 `--write` 把刚才提到的缓存问题修掉”、“把刚才那个 Codex 线程 `--fork` 出来试一下事件驱动方案”。

`/codex plan` 和 `/codex transfer` 可以不写参数：主 Agent 会结合当前对话自动整理简报。做独立方案时，简报只写目标、约束和验收标准、绝不泄露主模型自己的思路，等 Codex 返回后再并排比较；做任务交接时，Codex 会读完交接简报和会话记录副本、复述它的理解，并给出可直接续聊的 `codex resume <thread-id>` 命令。

### 请求正文

在 Antigravity 中，先写选项，再用 `--prompt <原文>` 将原文直接送给 Codex。`--prompt` 前只写选项。
省略 `--prompt` 时，Antigravity 会把用户指令和上下文整理成自包含请求。每条命令只使用一种模式。

独立 CLI 的正文位于最后一个选项 `--prompt` 之后。用单个带引号的参数或 `--input` 文件保留空白。
多个 argv 参数以一个空格连接。输入文件仅消费标记后的第一个分隔符，保留剩余正文的换行和缩进。
无焦点审查可省略 `--prompt`。

### 运行时你会看到什么

- **启动行**（等待前先输出）：

```text
[codex] starting ask · gpt-5.4-high (Codex default) · read
```

- **完成回执**（后台任务结束时返回）：展示任务状态、耗时、模型与思考强度、线程 ID、输出大小、变更文件、审查结论和分级计数、被拦操作、重试和退出诊断。回执不含回答正文。
- **说明行**（附加在落盘 Markdown 结尾，以 `[codex]` 开头）：依次记录线程确认的模型与思考强度、本次请求值、已观测的模型重路由、权限级别、线程与任务 ID、被拦操作、工作区文件改动、Git `HEAD` 变更观测结果与注意事项。

## 命令一览与常用参数

| 命令 | 做什么 | 默认级别 |
|---|---|---|
| `/codex ask` | 针对代码或设计一问一答 | 只读（`read`） |
| `/codex plan` | 盲写问题简报让 Codex 出独立方案，再与主模型方案并排对比 | 只读（`read`） |
| `/codex research` | 联网调研并附来源（Antigravity Skill 显式传 `--web-search live`；独立 CLI 默认沿用 `read` 的 `cached`，需联网时显式传 `--web-search live`） | 只读（`read`） |
| `/codex review` | 结构化（或 `--review-mode codex`）审查 Git 变更（默认 `--dirty`，可选 `--staged`、`--unstaged` 或 `--commits <rev\|A..B\|ref...B>`） | 只读，不能提升 |
| `/codex adversarial-review` | 针对 Git 变更质疑假设与具体失败场景（范围选项同 `review`；其他审计任务按需选适配命令与级别） | 只读，不能提升 |
| `/codex rescue` | 委托 Codex 在工作区内局部改码并验证 | 写入（`write`） |
| `/codex transfer` | 将当前任务与会话记录副本交接给 `codex resume <id>` | 首轮只读，不能提升 |
| `/codex status` `/codex result` `/codex export` `/codex cancel` | 查询/筛选任务、按需读入上下文、导出到文件或取消任务 | - |
| `/codex jobs` | 预览（`clean`）或删除（`delete`）终态独立任务（`transfer` 交接与未建线程的失败/取消任务） | - |
| `/codex conversations` | 查看、释放、预览清理（`clean`）或删除插件纳管对话 | - |
| `/codex threads` | 直接操作 Codex 线程：发现未纳管非归档线程（`discover`）、纳管（`adopt`）或只读查看任意线程历史（`history`） | - |
| `/codex models` `/codex model` | 查看账号实时可用模型与思考强度；查看或设置默认模型 | - |
| `/codex setup` | 健康检查（`--probe` 零模型沙盒探针，`--doctor` 调 `codex doctor`） | - |
| `/codex help [subcommand\|all]` | 查看命令总览、指定子命令的完整参数与示例，或完整命令行参考文档 | - |

### 常用参数

| 参数 | 作用 |
|---|---|
| `--read` `--write` `--auto` | 指定权限级别（`review`、`adversarial-review`、`transfer` 仅允许 `read`）。 |
| `--model <slug\|别名>` `--effort <effort>` | 通过规范 slug 或家族别名指定模型（不接受显示名，可用 `/codex models` 查看 slug）及思考强度。 |
| `--resume [uuid]` | 按完整 UUID 续聊插件纳管对话，省略 UUID 时使用最近一条符合条件的对话。 |
| `--fork <uuid>` | 按完整 UUID 从插件纳管对话分叉。 |
| `--detach` / `--sync` | 分离到独立后台 Worker 运行，或直接同步阻塞在 MCP `codex_wait`。 |
| `--timeout <秒>` | 可选超时（秒）：运行命令上为任务时限（`20..86400`，到时中断任务）；`status --wait` 与 `codex_wait` 上为等待时限（`1..86400`，到时仅结束等待、不取消任务）。省略一律不限时。 |
| `--dirty` / `--staged` / `--unstaged` / `--commits <revspec>` | 审查目标（适用于 `review` 与 `adversarial-review`；省略默认 `--dirty`；`--commits` 支持 `<rev>`、`<A>..<B>` 或 `<ref>...<B>`）。 |
| `--review-mode <structured\|codex>` | 审查模式（仅 `review` 可用；默认 `structured` 结构化审查；`codex` 仅在新建无焦点无 `--effort` 且目标为 `dirty`、单提交 `<rev>` 或 `<ref>...HEAD` / `<ref>...` 时调用原生 `review/start`）。 |
| `--web-search <live\|cached\|disabled>` | 覆盖本次运行的 Codex 原生网页搜索模式。 |
| `--source <transcript.jsonl>` | `/codex transfer` 时显式指定 Antigravity 会话记录路径。 |
| `--dest <path>` / `--overwrite` | 将线程历史（`threads history --dest <path>`）导出到文件，或在 `export <jobId> <dest> --overwrite`、`threads history --dest <path> --overwrite` 时允许覆盖已有文件。 |
| `--force` | 配合 `/codex cancel <job-id> --force` 在核实 Worker 后仅本地结案单条失联任务（不能与 `--all` 同用）；配合 `/codex threads adopt --force <uuid...>` 将其他工作区或原目录已缺失的线程绑定到当前工作区。 |

## 权限级别

三种权限级别均强制要求 Codex OS 沙盒，且仅使用 Codex 稳定标准参数（`sandbox`、`approvalPolicy`、`approvalsReviewer`），**绝不使用自定义 `permissions.*` profile 或实验开关**。所有落盘会话都能在 Codex Desktop App 与 `codex resume` 中干净打开、自由切换权限，不与 `config.toml` 冲突。

权限级别与命令类型彻底解耦：相同级别下生成的 Codex 运行配置完全一致。

| 能力 | 只读（`read`） | 写入（`write`） | 自动（`auto`） |
|---|---|---|---|
| 修改工作区文件 | 否（`read-only` 沙盒） | 是（`workspace-write` 沙盒；顶层 `.git` 由 Codex 原生保护 + 审批拦截） | 是（`workspace-write` 沙盒） |
| 运行终端命令 | 只读沙盒（Shell 断网） | 工作区沙盒（Shell 断网） | 工作区沙盒（Shell 断网；由 Codex `auto_review` 审查） |
| 本地 Git 写操作（`add`、`commit`、`reset`、`clean` 等） | 否 | 审批拦截 `decline` | 交由 Codex `auto_review` 决定 |
| 远端推送与发布（`git push`、`gh`、`* publish`、`docker push`） | 否 | 审批拦截 `decline` | 审批拦截 `decline`（路由到客户端时） |
| Codex 原生 `web_search` 默认值 | `cached`（Antigravity `/codex research` 显式传 `live`；独立 CLI 沿用 `cached`） | `cached` | `live` |
| Codex 自身外部 MCP 工具 | 关闭（启动前强制核验） | 关闭（启动前强制核验） | 继承用户配置 |
| 磁盘敏感文件（`.env`、`*.key` 等） | 会话权限软约束（且不纳入审查概览） | 会话权限软提醒 | 会话权限软提醒 |

**怎么选：**

- **只读（`read`）**：提问、方案、调研、审查与交接默认级别。Codex 只读代码与执行只读命令，需要改码时会在回答中给出具体修改建议。
- **写入（`write`）**：`/codex rescue` 默认级别。Codex 可在工作区内改码并跑测试，但本地 Git 改写命令（`git add`、`commit`、`pull`、`fetch`、`reset`、`checkout`、`switch`、`rebase`、`merge`、`cherry-pick`、`revert`、`stash`、`tag`、`clean`、`branch`）以及远端推送/发布命令（`git push`、`gh`、`npm`/`pnpm`/`yarn`/`cargo publish`、`twine upload`、`docker push`）均会被拦截，把版本控制留给你和主 Agent。
- **自动（`auto`）**：仅在你明确希望 Codex 自主收尾（包含本地 Git 操作）时使用，由 Codex 自身的 `auto_review` 审查风险。

只有你可以提升权限级别；主 Agent 和插件绝不会为了绕过拦截自行加 `--write` 或 `--auto`。每次任务还会在 `[codex]` 说明行中报告观测到的 Git `HEAD`（引用与提交）变化。

## 敏感文件

插件按文件名和目录名识别常见敏感文件（全平台忽略大小写）：

- `.env` 与 `.env.*`（排除 `.env.example`、`.env.sample`、`.env.template`、`.env.dist` 与 `.env.defaults`）；
- 证书与私钥（`*.pem`、`*.key`、`*.p12`、`*.pfx`、`id_rsa*`、`id_ecdsa*`、`id_ed25519*`，排除 `*.pub`）；
- `secrets/`、`.secrets/`、`credentials/` 与 `.credentials/` 目录下的全部文件。

对敏感文件的约束属于**提示词软约束**（叠加审查文件列表过滤），并非操作系统级禁读或内容扫描（DLP）。你可以在 `<数据目录>/config.json` 中通过 `sensitive.add`、`sensitive.remove` 和 `sensitive.exclude` 自定义匹配规则。

## 模型与思考强度

插件不硬编码任何模型名。`/codex models` 直接从本机 Codex 拉取账号实时可用模型列表（按 Codex 可执行文件指纹缓存 24 小时），并列出支持的思考强度及动态别名（`codex`、`gpt`、`mini`、`spark`、`o3`、`o4`）。

- 任意运行命令都可通过 `--model <slug|别名>` 与 `--effort <强度>` 临时指定；不接受显示名（缓存可匹配时会在报错中给出对应 slug），不在列表里的 slug 形态名称照常交由 Codex 后端校验；
- 通过 `/codex model <slug|别名> --effort <强度>` 保存插件默认项（严格校验所选模型与思考强度属于账号可用组合），或 `/codex model default` 同时重置保存的默认模型与思考强度，恢复跟随 Codex 默认配置（同时传 `--effort <强度>` 时可保留强度覆盖）；
- 仅通过 `/codex model <slug|别名>` 切换插件默认模型且省略 `--effort` 时，插件保留受支持的已存强度，否则先就近降档、再就近升档，无法比较时采用模型支持的默认值或清除强度覆盖，并如实报告每次调整。但在**单次运行**中显式指定 `--model` 且省略 `--effort` 时，插件会原样继承已保存的默认强度——若所选模型不支持该强度，直接报错拒绝，不做自动降档或静默忽略（仅 `--review-mode codex` 因协议不接受强度而忽略已存默认强度，仍拒绝显式 `--effort`）。显式传入不受支持的强度一律报错。
- 启动行、回执和结果页脚使用 `action · <slug>[-<effort>]`。启动行显示请求配置，页脚标明是否拿到线程确认。后端改道时显示观测到的模型和来源，思考强度按请求值或线程默认值单独说明。

## 运行模式与任务取消

- **默认后台模式（Attached）**：通过 Antigravity 原生后台任务运行 `agy-codex-wait`，不阻塞对话、实时流式显示进度、不消耗子 Agent 额度。停止等待或关闭后台任务默认**不会**取消 Codex 任务（`cancelOnAbort: false`），如需中断请执行 `/codex cancel <job-id>`（或显式开启 `cancelOnAbort: true` / `--cancel-on-abort`）。
- **同步模式（`--sync`）**：直接阻塞在 MCP `codex_wait`，不走终端等待命令（适合禁止放行终端沙盒的环境；中止等待默认同样不会取消任务，除非显式传 `cancelOnAbort: true`）。
- **分离模式（`--detach`）**：拉起独立于 MCP Server 的后台 Worker 进程，重载 MCP 或重启 Antigravity 均不中断，后续用 `/codex status`、`/codex result`、`/codex export` 和 `/codex cancel <job-id>`（或 `--all`）管理。
- **失联任务处理**：若 Worker 停止心跳但无法确认其进程已退出，任务会进入 `stalled` 状态并继续保护对应线程不被并发续聊或删除。请先核实后台进程状态，再运行 `/codex cancel <job-id> --force` 在本地结案（进程清理状态会如实标为未确认）。

## 续聊、分叉与线程清理

- **续聊与分叉**：
  - 在 Antigravity（MCP）中，裸 `--resume` 要求已绑定当前宿主 `session`，且仅续接**当前宿主会话**最近一条纳管对话（不会串到其他会话，也不会选到 `/codex transfer` 交接线程）；
  - 在独立 CLI 中，裸 `--resume` 可选择当前工作区最近一条非交接对话并打印所选线程 ID；
  - 续聊、分叉和对话管理（`show` / `release` / `clean` / `delete`）的显式 ID 统一使用插件台账内的完整 UUID。列表和预览直接展示完整 UUID，不接受未纳管的外部 UUID；如需将已有的非归档 Codex 线程（含 `/codex transfer` 线程）纳入插件管理，请先运行 `/codex threads discover [--scope workspace|all] [--records 1..100]` 发现，再用 `/codex threads adopt [--force] <uuid...>` 显式纳管。
  - 针对同一条正在运行或失联的对话，并发 `--resume` 会被安全拒绝。
- **直接操作 Codex 线程（`/codex threads`）**：
  - `/codex threads discover`（只读，默认 `--scope workspace`、`--records 20`，上限 `100`）只查 Codex 非归档分区，列出尚未被插件纳管的线程，自动排除子代理与 `ephemeral` 临时线程，并对本地已知的 `transfer` 交接线程做标注。
  - `/codex threads adopt [--force] <uuid...>` 核实每条完整 UUID 属于 Codex 中存在、非归档、非子代理、非临时的线程，并以与新开对话相同的方式绑定到当前工作区与当前 Antigravity 宿主会话（`--force` 仅跳过远端 `cwd` 存在性与工作区一致检查，不覆盖已纳管条目）。裸 `--resume` 仍只选通过插件聊过的对话（首次续聊需传 `--resume <uuid>`）；原 `transfer` 任务及迁移稿副本始终保持独立，归 `/codex jobs` 管理。
  - `/codex threads history <uuid>` 可只读查看任意 Codex 线程（无论是否已纳管）的历史回合，不消耗模型调用且不写台账：`--mode info` 输出全部回合的结构表（状态、消息与工具计数、行数与字节数），`--mode summary`（默认）输出所选回合的确定性首尾摘要（默认最近 1 轮，支持 `--start-turn <N>`、`--max-turns <1..100>` 或 `--all`），`--mode content` 输出完整回合正文（可加 `--include-tool-output` 展开命令输出与文件 diff）。传入 `--dest <path> [--overwrite]`（MCP 为 `dest` / `overwrite`）可直接导出到调用方工作区或当前会话产物目录。
- **纳管对话列表、释放与交互删除（`/codex conversations`）**：
  - `/codex conversations list` 严格默认 `--scope session`（按当前宿主会话跨工作区列出对话，不回退到 `workspace`；未绑定宿主会话时直接报错并提示来源，改查当前工作区或全部请显式传 `--scope workspace` 或 `--scope all`）、`/codex conversations show <uuid>`（MCP 参数为 `id`）和 `/codex conversations clean`（支持按显式 `<uuid...>` 预览，或按 `--scope workspace|all`（默认 `workspace`）配合 `--older-than 7d` / `--all` 筛选预览）对对话台账、`ledger.ack` 与任务清理队列严格只读（活跃任务存活状态仍可按需对账 `meta.json`）：在 Codex 端已缺失的纳管对话会标为 `[missing in Codex]`，不自动删台账或清理任务，也不写确认状态。
  - `/codex conversations release <uuid...>` 将对话移出插件管理，并级联清除其关联的插件任务、日志与未导出结果（Codex 端底层线程仍完整保留，`transfer` 独立任务与纳管前历史孤儿不受影响；如需留存某次输出请先用 `/codex export` 导出）。
  - 删除时，Antigravity 会列明子代理级联影响及本地任务清理范围并让用户选择，再提交确认过的完整 UUID。插件工作流面向交互式 Antigravity 会话，不支持无头模式。
  - 手工使用独立 CLI 时，可先预览，再运行 `codex-companion.mjs conversations delete <uuid...>`，删除 Codex 远端底层线程并级联清除关联的插件任务与未导出结果。
  - 释放与删除均会拦截存在活跃任务的对话；删除还要求线程来源覆盖完整，在每条请求发出前核查当时的本地占用，之后由 Codex 仲裁删除并处理级联。
- **独立任务清理（`/codex jobs`）**：
  - 归属纳管对话的任务全量保留，直至该对话通过 `conversations release` 或 `delete` 级联清除（不再按 50 条滚动自动删除）。终态独立任务（含私有会话副本的 `transfer` 交接任务，以及未建出线程的失败/取消任务）支持通过 `/codex jobs clean [--scope workspace|all] [--older-than 7d|--all]`（默认 `--scope workspace`）或 `/codex jobs clean <jobId...>` 只读预览，经交互确认后由 `/codex jobs delete <jobId...>` 显式删除。
  - 只要存在超过 7 天未活跃的纳管对话或超过 7 天未更新的终态独立任务，任务结果页脚即给出范围感知的软提示（仅其他工作区有超时记录时会提示加 `--scope all`）。

## 查找任务与读取结果

不传 `jobId` 时，`/codex status` 按最后更新时间倒序列出近期任务，支持 `--state <all|active|finished>`、`--category <all|conversation|standalone>`、`--scope <workspace|all>`（默认 `workspace`）或 `--thread-id <uuid>`（固定跨全部工作区查找，与 `--scope` 互斥，支持搭配 `--category standalone`），以及 `--records <1..2000>`（默认 `10`）。显式 `jobId` 全局唯一，在 `status`、`result`、`export`、`cancel` 与 `jobs clean`/`delete` 中均跨工作区直接命中。传入具体 `jobId` 时返回实时进度或完成回执，单任务可加 `--wait [--timeout <秒>]`（省略 `--timeout` 等到终态且不取消任务）。

用 `/codex result <jobId>` 查看任务元信息或正文：`--mode info` 仅返回回执元信息，`--mode summary`（默认）返回回执加前 20 行预览，`--mode content` 按行段（默认 `--start-line 1 --max-lines 200`）或全文（`--all`）读取。用 `/codex export <jobId> <dest> [--overwrite]`（独立 CLI 同为 `export <jobId> <dest> [--overwrite]`）可将完整原文直接导出到调用方工作区或当前会话产物目录（绝不回退到任务原工作区或原会话），避免正文进入主代理上下文。取消活跃任务须显式指定 `/codex cancel <jobId> [--force]` 或 `/codex cancel --all`。

## 本地数据

在 Antigravity 内运行时数据保存在宿主分配的 `${PLUGIN_DATA}` 目录；独立 CLI 运行时默认保存在 `~/.agy-codex`（可用 `AGY_CODEX_HOME` 覆盖）：

- `jobs/<job-id>/` - 全局唯一任务目录，包含 `meta.json`、`spec.json`、`progress.log`、不可变输出 `output.<nonce>.md`、`ledger.ack` 及交接私有 `transcript/` 副本（受管对话任务随 `conversations release/delete` 清除；独立任务经 `jobs delete` 手动清除，不再自动滚删；目录删除先原子退役至 `jobs/.purging/` 再物理清除）。
- `conversations.json` - 插件线程台账（单线程短寿命跨进程操作锁位于 `locks/`）。
- `sessions/<conversationId>.json` - Antigravity `SessionStart` 钩子静默记录的宿主会话信息（权限 `0600`）。
- `config.json`、`models.json`、`state.json` 与 `runtime/wait-server-<pid>-<nonce>.json`。

## 开发与测试

```bash
# 针对本地模拟 codex app-server 的单元与端到端测试（不消耗配额）
npm test

# 针对本机真实 codex CLI 的实弹冒烟测试
# 默认档：只读探针、实时模型列表、真实 MCP + WaitServer IPC 只读回合、--resume 与清理闭环断言
CODEX_SMOKE=1 npm run smoke

# 写入档：附加工作区改文件与真实 git commit 审批拦截探针
CODEX_SMOKE=1 CODEX_SMOKE_WRITE=1 npm run smoke

# 全协议档：附加结构化 review（真实 outputSchema）、--review-mode codex、--fork + release、transfer + threads history/adopt + jobs 与实时中断取消
CODEX_SMOKE=1 CODEX_SMOKE_WRITE=1 CODEX_SMOKE_FULL=1 npm run smoke
```

Windows PowerShell：

```powershell
$env:CODEX_SMOKE = '1'; npm run smoke
$env:CODEX_SMOKE = '1'; $env:CODEX_SMOKE_WRITE = '1'; $env:CODEX_SMOKE_FULL = '1'; npm run smoke
```

完整架构、核心不变量与维护指南见 [docs/design.md](docs/design.md)。

## 许可证

MIT，详见 [LICENSE](LICENSE)。
