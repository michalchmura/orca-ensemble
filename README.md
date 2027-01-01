<p align="center"><img src="assets/logo.png" width="128" alt="Ensemble logo: a round robot orca with an antenna and a black visor, two small robots in front of it"></p>

# [MC] Ensemble for Orca · Orca 智能体团队插件

**[English](#english)** · **[中文](#中文)**

![Run report of a team run: members, the live data-flow diagram from the lead and members to the brief, task board, plan approval, team board and file claims, and the latest flows](docs/images/run-report-team.png)

---

## English

**Ensemble** runs a request with a team of coding agents in [Orca](https://github.com/stablyai/orca). A **lead** agent talks to you; **members** run in their own Orca terminals, each on its own agent CLI and model (Claude, Codex, Gemini, OpenCode, …). The lead works in one of two collaboration modes, or picks one per request:

| Mode | Pattern | How it goes |
| --- | --- | --- |
| **Team** | MA-08, shared board | Intake with you first (the lead restates the request and asks), then a brief and a task plan you confirm (or, with **Auto-approve** on, that start right away). Members share a task board (dependencies, atomic claims, the plugin hands ready tasks to idle members), post on a team board (questions, findings, answers), claim the files they edit, optionally get their plans approved, and review each other's done tasks in a review round. |
| **Delegation** | MA-04, orchestrator–workers | The lead splits the request into self-contained packets, one per role; each member works alone in its own context and reports only to the lead, who sums up. |
| **Swarm** | MA-01, peer handoffs | The lead agrees a goal and success criteria with you, hands the goal to one entry member, and the work then passes between members (`agent-team handoff`, each carrying its progress) until they report back; the lead sums up. |
| **Auto** | | The lead picks team, delegation or swarm per request; the first run fixes the session to that mode. |
| **None** | | No members: the lead works alone. |

Everything the team does is recorded as a **data flow**: who wrote into which part of the mode (the brief, the task board, plan approval, the board, file claims; or the split, the sub-agent contexts, the reports and the summary) and what each part handed to whom. The plugin shows it live.

### Screenshots

**Task board** of a team run (Kanban by state, role filter, plans and sent-back tasks, the task's history):

![Task board in Kanban columns To do, In progress, Done and Dropped, with plan approval and sent-back badges](docs/images/task-board.png)

**Delegation run**: task split, sub-agent contexts, reports and the lead's summary:

![Delegation run report: three isolated sub-agents, the data flow into task split, sub-agent contexts, reports and summary](docs/images/run-report-delegation.png)

**Ensemble panel** in the right sidebar: the brief waiting for your confirmation, the data flow, and a page per component (task board, team board with read progress):

![Sidebar views: brief waiting for confirmation with data-flow cards, the task board page, and the team board timeline with inbox progress](docs/images/sidebar.png)

**Team editor** for `.agents/teams/*.team.json`:

![Visual team editor: collaboration mode cards, agent language, the lead's agent, model and effort, and fixed role cards with folders and instructions](docs/images/team-editor.png)

**Swarm mode workflow** (labels in Chinese): the lead agrees the brief with you, kicks off the entry member, members pass work to each other with `agent-team handoff`, a member reports back with `agent-team report`, and the lead checks the success criteria and sums up:

![Swarm mode workflow: the user and the lead agree the brief, the lead kicks off the entry member, members pass work to each other with agent-team handoff, a member reports back to the lead, and the lead checks the success criteria and gives the summary](social/swarm-workflow.png)

<sub>The editable diagram sources are `social/swarm-workflow.drawio` and `social/swarm-workflow.svg`.</sub>

<sub>Some screenshots show a generated demo run; the Chinese ones below were taken in Orca during real runs.</sub>

### What you get in Orca

- **Ensemble panel** (right sidebar, robot icon): the focused workspace's team session, its mode (switch it, or see it locked), the brief waiting for your **Confirm**, the members with their live state (click to show a member's terminal), and the run's diagram — switch between the data-flow, sequence and tree diagrams — with a page per component. Members are named after their role, and each shows its agent CLI's mark with the model's mark on the corner.
  - **Start**: pick a team file of the project or a preset, write the request, choose this workspace or a **new worktree**, the mode and the language; or make an agent already running here the lead.
  - **Teams**: the project's team files (open one in the team editor), create a team, **plan a team with AI** (an agent reads the project, checks which agent CLIs you have and writes the team file), and the presets (edit one in the team editor, copy one to the project, rename or delete it). The list follows the files: after you save a team in the editor, a renamed team shows here within a few seconds, and the refresh button reads the files again right away.
- **Team editor**: `.agents/teams/*.team.json` files open in a visual editor (Orca's Source view still shows the JSON): mode cards, language, **Auto-approve**, the lead's agent/model/effort, fixed roles (folders, instructions) and the candidate pool (described by what each is good at and must not do), inline validation, undo/redo, **Save** (⌘S), **Save as preset**, **Start a session**. Edits reach Orca as you type; the file changes when you save it in Orca.
  - **Chat or terminal**: for an agent Orca can open as a chat, each runtime (lead, role, candidate) has an **Opens as** choice: **Chat (GUI)**, Orca's own chat client, or **Terminal (CLI)**. claude, codex, grok, cursor, kimi and copilot default to a chat; pi and opencode default to a terminal, because a pi chat starts and stays idle on Orca 1.4.261; antigravity also starts in a terminal unless you choose the chat; dsh (DeepSeek Harness) also starts in a terminal, and a dsh member with a model is started as its chat, the only place Orca passes dsh a model. Where Orca refuses a chat, the agent starts in a terminal instead and the run says so. A chat has no PATH from the launch hook, so the plugin installs `agent-team` in `~/.local/bin` and its first message names that command (falling back to the plugin's full path if it could not be installed); the plugin's messages reach it as Orca mail.
  - **A model Orca won't pass**: when an agent can't take a model at launch (zcode, or dsh in a terminal), the plugin retries where the model works or without it, and the run says that the agent runs its own configured model instead.
  - **Models from Orca**: each model list offers the models Orca's own model picker shows for that agent, the ones of the account or gateway it runs on, with each model's name (for example `group/auto-claude-opus[1m]` · Claude Opus). The effort list follows the chosen model (Codex models that take `ultra` offer it). When Orca has no list for an agent yet, opening the list asks Orca to make one, as its picker does; an agent Orca can't list (not installed or signed in) keeps the plugin's suggestions, and the list says where it came from. Any model id can still be typed.
  - **pi models**: Orca passes pi only a `provider/id` model (`pi --list-models` lists them, with the provider). One provider's model can be written bare (`deepseek-v4.1-flash`) and is completed at start; the editor warns and names the choices otherwise. On an Orca that can't give pi a model at launch (before 1.4.261), a pi member starts in a terminal and the plugin adds pi's own `--model` and `--thinking` to its command line.
- **Run report**: a full-width tab per run: the data-flow, sequence (every flow in time order) and tree (request → orchestrator → members → work) diagrams, members, a Kanban task board, the brief, plans, a chat-like team board with read progress, file claims; for delegation the split, sub-agent contexts, reports and summary.
- **`@team` in Orca's own new agent**: start any agent in terminal mode with a first prompt such as

  ```
  @team web auto
  Add a dark mode toggle to the settings page
  ```

  and it becomes the lead of the team `web` (a team file or preset name; optional when the project has one team), in the given mode (optional). Turn it off in Settings → Plugins → Ensemble.
- **Tab names**: a member's chat or terminal is named after its role. With several runs going, turn on "Run title in member tab names" in Settings → Plugins → Ensemble to get `Add retry logic · tester`.
- **Status bar**: active runs, working members and briefs waiting for you; click to open the latest run report.
- **Chinese or English**: set per team (or follow Orca's language): the plugin's instructions to the agents, their replies, briefs and board posts, and the plugin's own UI.

### Drive it from other agents (`orca-ensemble`)

Any agent or shell on the same Mac, inside Orca or not (Claude Code, Codex, a script), can run tasks through a team with the `orca-ensemble` command. Run **Ensemble: Install the orca-ensemble command** in Orca's command palette once: it writes `~/.local/bin/orca-ensemble`, which always runs the plugin Orca is running now, even after updates.

```sh
orca-ensemble projects                                   # Orca's projects, their teams, the presets
orca-ensemble presets                                    # the preset teams: lead, roles, candidates, mode
orca-ensemble start ~/code/app --team web "Add a dark mode toggle to the settings page" --wait
orca-ensemble start ~/code/app --preset "Fast pair" "Fix the flaky login test"
orca-ensemble wait <lead>          # until the lead replies, a brief waits for confirmation, or it needs a permission
orca-ensemble say <lead> "Keep the toggle in Appearance"     # answer the lead, as the person
orca-ensemble confirm <lead>       # confirm a team-mode brief (as the panel's Confirm)
orca-ensemble report <lead>        # the run: brief, tasks, what each member did
orca-ensemble sessions | status <lead> | mode <lead> <mode> | end <lead>
```

`start` takes `--preset` (a preset team, by name, id or a unique start of its name; it works in any project, even one without a team file), or `--team` (a team file of the project; a preset name also works when no team file has it), plus `--mode`, `--language` and `--worktree <name>` (a new worktree). Without either it uses the project's only team, else the "Default team for @team" setting, else (no team file and no preset at all) the built-in default team, a Claude lead that picks the mode; `<lead>` is the id `start` prints, and a prefix is enough. Add `--json` to any command for JSON. Sessions started this way are ordinary sessions: they show in the Ensemble panel and the run report. The command talks to the plugin over a socket only you can open, and it needs Orca running.

### From an Orca bot

A bot's chat runs in its home folder, which holds only the bot's notes, so Ensemble never puts team files there or starts a lead in it: with a bot's chat focused, the panel says so and turns Start and Teams off. A bot runs a team in one of your projects with `orca-ensemble start <project> --worktree <name> "<request>"`, on the computer the bot runs on (that computer's copy of Ensemble serves it; the plugin installs `~/.local/bin/orca-ensemble` when it starts). `orca-ensemble skill` prints the how-to as a SKILL.md for the bot's `skills/ensemble/` folder ([skills/ensemble/SKILL.md](skills/ensemble/SKILL.md)); see [docs/bots.md](docs/bots.md).

### How it works

Orca plugins can't give agents new tools, so the plugin puts a command, `agent-team`, on the PATH of every agent Orca starts (an `agent.launch.before` hook). The lead runs `agent-team status`, `agent-team delegate '<json>'`, `agent-team brief`, `agent-team kickoff`, `agent-team wait`, …; members run `agent-team read`, `task`, `post`, `claim`, `report`. Each call goes over a Unix socket to the plugin's worker, which knows the caller by its Orca terminal (`ORCA_TERMINAL_HANDLE`). The socket lives in `~/.orca-ensemble`, a folder only you can open (on Windows it is a named pipe), and `agent-team` and `orca-ensemble` only connect to a socket that belongs to you, so another user on the same machine can't answer in the plugin's place. `agent-team help [command]` lists the commands and their JSON fields.

- Members start with `orca agent launch` (a chat or a terminal, the role's model and effort) in the lead's checkout; the launch hook ties each launch to its terminal and gives Claude its standing instructions as an appended system prompt (other agents get them in their first message).
- Messages to idle agents are typed with `orca terminal send`, never into an agent mid-turn. Messages to a busy agent arrive in the output of its next `agent-team` command.
- The lead never waits in a command for its members: after handing out work it ends its turn, so its terminal or chat stays free while they work. The plugin messages it when it is needed: every member of a delegation batch has reported, a team round has finished, a plan waits for approval, a member writes to it, or a member waits for you on a permission prompt (it then tells you which one). `agent-team wait` returns at once with what has come in; a notice the lead was too busy for is sent when its turn ends, or by the minute sweep.
- A member whose turn ends while it still holds a team-mode task (it waits for another member, or for a background command) keeps the task, and its last reply goes on the board as an update, not as "done". The plugin reminds it twice; after that the lead hears which task is still held and wakes the member or gives the task to someone else. The review round starts only once every task is done. `agent-team board '{"task":"T1"}'` (members: `agent-team read`) shows one task in full, with its whole result.
- Turn ends come from Orca's agent status and, for Claude, its session transcript (`stop_reason: end_turn`), so an agent's idle status while it starts up is not taken for a finished turn.
- Team mode's intake can't be skipped: `agent-team kickoff` needs your own words confirming the brief, found in the lead's transcript or on its screen after the brief was recorded, or your **Confirm** in the panel. The one exception is a team with **Auto-approve** (`"autoApprove": true`): once the lead records the brief and task plan (`agent-team brief`), the team starts right away, and the run report notes that it was auto-approved.
- State lives in `~/.orca-ensemble/<plugin>/` (sessions and runs), one folder for every version Orca installs: updating the plugin while a team runs keeps the team, and the agents it started still reach the new version. Team files live in the project, `.agents/teams/*.team.json`, shared through git. A run report opens on a small link file in `.agents/runs/`, which the plugin keeps out of git.

**Native delegation.** When the lead runs `agent-team delegate` or `kickoff`, the plugin has that command run `orca agent launch` in the lead's own shell, so Orca treats the lead as the one delegating: each member shows in the lead's chat as **Handed off to agent**, exactly as when an agent in Orca launches another one itself. In delegation mode each task is also an Orca task assigned to its member (`orchestration task-create` and `dispatch`, without injecting another turn); when the member runs `agent-team report`, the plugin sends Orca's `worker_done` from the member's own shell, so the result shows in the lead's chat as **Update from worker** and Orca settles the task. Swarm runs ride Orca's orchestration the same way: one Orca Run per swarm run, one task and one dispatch per handoff (the goal to the entry member, each pass to its receiver); a member hands the work on with Orca's `handoff` mail from its own shell, which wakes the receiver and tells the lead nothing, and its final `agent-team report` goes to the lead as `worker_done`. Team-mode members work many turns (claims, reviews, mentions) and are tracked by the plugin. On an older Orca without `orca orchestration`, or when Orca does not take a run, the plugin launches and reads members itself.

**Permissions.** A member the plugin starts in a terminal runs with full access (`--dangerously-skip-permissions` for Claude, `--dangerously-bypass-approvals-and-sandbox` for Codex, the same arguments Orca's own Full access uses), so delegated work never waits on a prompt. A chat's permission is Orca's per-agent setting (Settings → Agents), which a launch can't change: set the agents you delegate to as chats to **Full access** there, or choose **Terminal (CLI)** for them in the team. A lead you start yourself keeps its own sandbox: when that denies local sockets, `agent-team` says it is not allowed to connect. Approve the command to run outside the sandbox; for Codex's workspace-write sandbox, `network_access = true` under `[sandbox_workspace_write]` in `~/.codex/config.toml` also allows it, but opens the network to the agent.

**Model lists.** Orca gives plugins no method for its model lists, so the worker asks Orca's own CLI: `orca agent models --agent <id>` (Orca 1.4.288+), run like any other Orca command. The plugin reads no file of Orca's and no token. On an older Orca the command does not exist, and the editor quietly falls back to the plugin's suggestions (and to pi or omp's own list).

**Agents.** claude, codex, omp and grok open as chats by default; pi always runs in a terminal (its chat starts and does nothing). omp takes its own `provider/model` ids and roles; the team editor lists their models from Orca, like every agent's. When Orca has no list for omp or pi, it asks the agent itself: `omp models --json` (OMP 19; `omp --list-models` before it) and `pi --list-models`.

### Requirements

- **Orca 1.4.259 or later** (plugin host API 1.9). Older Orca can't load this plugin.
- Node.js on the PATH for the `agent-team` command (Orca's bundled runtime is used as a fallback).
- Agents in **terminal mode**. Orca's Chat UI sessions don't run launch hooks, so `@team` and `agent-team` work only in terminal agents; the panel always starts terminal agents.
- Workspaces on the machine the plugin runs on. The desktop plugin never writes to SSH and remote-server workspaces (the panel hides Start and Teams there). For a paired Orca server that hosts plugins ([michalchmura/orca](https://github.com/michalchmura/orca/releases)), the panel shows the server's own Ensemble in the window (the fork's Orca app) or offers it in the browser (the official app); see [docs/remote-hosts.md](docs/remote-hosts.md).
- macOS, Linux or Windows. On Windows, set Orca's terminal shell to **Git Bash**: the plugin rewrites an agent's launch command as a POSIX shell command, which PowerShell and cmd don't read. An agent that runs its own commands in PowerShell or cmd (Codex does) gets `agent-team` from `bin\agent-team.cmd`, beside the shell script Git Bash runs. Agents in WSL workspaces don't get `agent-team`, and the panel doesn't start teams there.

### Install

```sh
orca plugin install https://github.com/DueGin/orca-ensemble
```

or Orca → Settings → Plugins → install from the Git URL above. Review and enable it: it asks for workspace, agent, terminal, notification and storage access. `dist/` is committed, so a Git install needs no build.

From a folder (development):

```sh
npm install
npm run build
orca plugin dev load .        # asks you to approve its access once
```

### Team file

```json
{
  "version": 1,
  "name": "web",
  "goal": "Ship features in the web app end to end",
  "mode": "auto",
  "autoApprove": false,
  "language": "en",
  "lead": { "agent": "claude", "model": "opus", "effort": "high" },
  "roles": [
    { "name": "frontend", "agent": "claude", "model": "sonnet", "folders": ["web/src"], "instructions": "Builds the React UI." },
    { "name": "backend", "agent": "codex", "model": "gpt-5.5-codex", "folders": ["api"], "instructions": "Owns the HTTP API." }
  ],
  "candidates": [
    { "name": "", "agent": "gemini", "model": "gemini-2.5-flash", "notes": "Good at: quick research, reading large files\nDo not give it: changes to the API" }
  ]
}
```

Roles own stable areas; candidates are a pool the lead assigns work to by their notes (and treats "do not give it" as a hard rule). Either may be empty, not both. `model` and `effort` are optional (the CLI's defaults). `language` is `zh`, `en`, or left out to follow Orca. `maxMembers` (optional, 1–16, default 8) is how many members a run may have: past it, a role that gets work later gets no member of its own, and a retired member (`agent-team role` with `remove`) frees its place. `autoApprove: true` starts a team-mode run as soon as the lead has divided the work among the members, without asking you to confirm the brief (off when left out).

### Development

```sh
npm run typecheck && npm test   # unit tests, including a fake Orca that runs both modes end to end
npm run watch                    # rebuild dist/ on change; Orca reloads a development plugin
```

Layout: `src/worker/` (the plugin worker: hooks, the `agent-team` server, runs, the panel API), `src/cli/agent-team.ts` (the command), `src/shared/` (run model, task board, data flow, prompts in English and Chinese), `src/ui/` (panel, team editor and run report frames, React), `dev/` (static harnesses for the UI with a fake `window.orca`).

Versions: each release is a git tag `vX.Y.Z`, the version in `orca-plugin.json` and `package.json`. To release, bump both, run `npm run build`, commit, then tag and push the tag.

---

## 中文

**Ensemble** 在 [Orca](https://github.com/stablyai/orca) 里用一个智能体团队完成需求。你只和**协调器**对话；**成员**各自运行在自己的 Orca 终端里，每个角色用自己的 agent CLI 和模型（Claude、Codex、Gemini、OpenCode……）。协调器按下面的协作模式工作，也可以按需求自动选择：

| 模式 | 模式编号 | 过程 |
| --- | --- | --- |
| **团队** | MA-08，共享黑板 | 先需求对接：协调器复述需求、提问，再写出需求简报和任务计划，由你确认（开启**自动审批**后则直接开工）。成员共用任务板（依赖、原子认领、插件把就绪任务派给空闲成员），在团队黑板上提问、报告问题、回答，认领要改的文件，可选计划审批，最后一轮互相评审已完成的任务。 |
| **委派** | MA-04，编排者-执行者 | 协调器把需求拆成独立的任务包，每个角色一个；成员各自在自己的上下文里完成，只向协调器汇报，协调器汇总。 |
| **蜂群** | MA-01，对等交接 | 协调器与你商定目标和成功标准，把目标交给一个入口成员；工作在成员之间传递（`agent-team handoff`，每次附上当前进展），直到成员交回结果；协调器汇总。 |
| **自动** | | 协调器按需求选择团队或委派；第一次运行后整个会话固定为该模式。 |
| **无** | | 不启动成员，协调器独自完成。 |

团队的每一步都会记录成**数据流**：谁写入了模式的哪个组件（需求简报、任务板、计划审批、黑板、文件认领；或任务拆分、子智能体上下文、结果汇报、汇总），以及组件交给了谁。插件实时展示。

### 截图

在 Orca 里打开的**运行报告**（一次真实的团队运行）：成员、数据流图、最近的数据流，下方按组件分页：

![Orca 中的运行报告：协调器和两个成员，数据流连到需求简报、共享任务板、计划审批、团队黑板和文件认领](docs/images/run-report-zh.png)

浅色主题下的运行报告：

![浅色主题的运行报告：需求简报、共享任务板、计划审批、团队黑板、文件认领和最近的数据流](docs/images/run-report-team-zh-light.png)

右侧边栏的**「智能体团队」面板**（Orca 中实拍）和**团队编辑器**：

<p>
<img src="docs/images/panel-zh.png" alt="智能体团队面板：会话、协作模式、成员和数据流" width="300">
<img src="docs/images/team-editor-zh.png" alt="团队编辑器：协作方式卡片、智能体语言、协调器和固定角色" width="520">
</p>

**蜂群模式工作流程**：协调器与你商定需求简报，把目标交给入口成员，成员之间用 `agent-team handoff` 对等传递工作，成员用 `agent-team report` 把结果交回协调器，协调器核对成功标准并汇总：

![蜂群模式工作流程：用户与协调器商定需求简报，协调器交给入口成员，成员之间用 agent-team handoff 传递工作，成员用 agent-team report 交回结果，协调器核对成功标准后向用户汇报总结](social/swarm-workflow.png)

<sub>可编辑的图源文件：`social/swarm-workflow.drawio`、`social/swarm-workflow.svg`。</sub>

### 在 Orca 里能看到的

- **「智能体团队」面板**（右侧边栏，机器人图标）：当前工作区的团队会话、协作模式（可切换，自动模式确定后显示锁定）、等你**确认**的需求简报、成员及实时状态（点击可打开成员终端）、运行的数据流 / 时序 / 树状图（可切换），每个组件都能点进详情。
  - **开始**：选项目里的团队文件或预设，写需求，选择在当前工作区或**新建 worktree**、模式和语言；也可以把当前工作区里已经在运行的 agent 设为协调器。
  - **团队**：项目里的团队文件（在团队编辑器里打开）、新建团队、**用 AI 规划团队**（一个 agent 阅读项目、查看你装了哪些 agent CLI，然后写出团队文件），以及预设（在团队编辑器里编辑、复制到项目、重命名或删除）。列表会跟着文件更新：在团队编辑器里保存之后，改过名的团队几秒内就会显示新名字；右上角的刷新按钮会立即重读文件。
- **团队编辑器**：`.agents/teams/*.team.json` 会用可视化编辑器打开（Orca 的 Source 视图仍可看 JSON）：模式卡片、语言、**自动审批**、协调器的 agent / 模型 / 推理强度、固定角色（目录、说明）和候选成员池（写清擅长什么、不要交给它什么），即时校验、撤销重做、**保存**（⌘S）、**另存为预设**、**开始会话**。编辑会实时交给 Orca，保存文件时才写入磁盘。
  - **图形界面或命令行**：对 Orca 能以聊天打开的智能体，协调器、角色和候选成员各有一个**打开方式**选项：**图形界面**（Orca 自带的聊天客户端）或**命令行**（终端）。claude、codex、grok、cursor、kimi、copilot 默认图形界面；pi 和 opencode 默认命令行，因为在 Orca 1.4.261 上 pi 的聊天会启动后不干活；antigravity 也默认命令行，可以改选图形界面；dsh（DeepSeek Harness）也从终端启动，带模型的 dsh 成员会改以它的聊天启动，因为 Orca 只在聊天里给 dsh 传模型。选图形界面但 Orca 打不开时，会改用终端启动，运行结果里会写明。聊天没有启动钩子给的 PATH，所以插件把 `agent-team` 安装到 `~/.local/bin`，第一条消息直接让它用这个命令（装不上时才给插件的完整路径）；插件给它的消息以 Orca 邮件送达。
  - **Orca 不接受的模型**：智能体不能在启动时接收模型时（zcode，或终端里的 dsh），插件会改在能用的地方重试或去掉模型，运行结果里会说明它改用自己配置的模型。
  - **模型来自 Orca**：每个模型下拉列出的是 Orca 自己的模型选择器为该智能体显示的模型，也就是它所用账号或网关接入的模型，并附模型名称（例如 `group/auto-claude-opus[1m]` · Claude Opus）。推理强度跟随所选模型（支持 `ultra` 的 Codex 模型会多出这一档）。Orca 还没有某个智能体的列表时，打开下拉会请 Orca 去列，和它自己的选择器一样；Orca 列不出来的智能体（没装或没登录）保留插件自带的建议值，列表底部会注明来源。也可以直接输入任意模型 id。
  - **pi 的模型**：Orca 只把 `provider/id` 形式的模型交给 pi（`pi --list-models` 里有，前面是 provider）。只有一个 provider 有的模型可以只写模型名（如 `deepseek-v4.1-flash`），启动时自动补全；否则编辑器会提示并列出可选值。在无法在启动时给 pi 指定模型的 Orca（1.4.261 之前）上，pi 成员改用终端启动，插件把 pi 自己的 `--model` 和 `--thinking` 加到它的命令行上。
- **运行报告**：每次运行一个全宽页面：数据流图、时序图（按时间排列每一次数据流动）和树状图（需求 → 协调器 → 成员 → 工作），以及成员、看板式任务板、需求简报、计划审批、带已读进度的聊天式黑板、文件认领；委派模式下是任务拆分、子智能体上下文、结果汇报和汇总。
- **在 Orca 自带的新建 agent 里用 `@team`**：以终端模式新建任意 agent，第一条消息这样写：

  ```
  @team web auto
  给设置页加一个深色模式开关
  ```

  它就会成为团队 `web`（团队文件或预设的名字；项目里只有一个团队时可省略）的协调器，模式可选。可在 设置 → 插件 → Ensemble 里关闭。
- **标签页名称**：成员的聊天或终端默认以角色命名。同时有多个运行时，可在 设置 → 插件 → Ensemble 里打开 “Run title in member tab names”，名称会变成 `Add retry logic · tester` 这样。
- **状态栏**：进行中的运行、工作中的成员、等你确认的简报；点击打开最新的运行报告。
- **中文或英文**：按团队设置（或跟随 Orca 的界面语言），影响插件给智能体的指令、它们的回复、简报和黑板帖子，以及插件自己的界面。

### 让其他 agent 来驱动（`orca-ensemble`）

同一台 Mac 上的任何 agent 或终端，无论在不在 Orca 里（Claude Code、Codex、脚本），都可以用 `orca-ensemble` 命令通过团队执行任务。在 Orca 命令面板里运行一次 **Ensemble: Install the orca-ensemble command**：它会写入 `~/.local/bin/orca-ensemble`，这个命令总是调用 Orca 当前运行的插件，插件更新后也不用重装。

```sh
orca-ensemble projects                                   # Orca 里的项目、各自的团队、预设
orca-ensemble presets                                    # 预设团队：协调器、角色、候选成员、模式
orca-ensemble start ~/code/app --team web "给设置页加一个暗色模式开关" --wait
orca-ensemble start ~/code/app --preset "Fast pair" "修复不稳定的登录测试"
orca-ensemble wait <lead>          # 等到协调器回复、简报待确认，或需要授权
orca-ensemble say <lead> "开关放在外观设置里"                 # 以用户身份回复协调器
orca-ensemble confirm <lead>       # 确认团队模式的需求简报（等同面板里的「确认」）
orca-ensemble report <lead>        # 运行情况：简报、任务、每个成员做了什么
orca-ensemble sessions | status <lead> | mode <lead> <模式> | end <lead>
```

`start` 用 `--preset` 指定预设团队（写名称、id 或能唯一区分的名称开头；任何项目都能用，没有团队文件的项目也可以），或用 `--team` 指定项目里的团队文件（没有同名团队文件时也接受预设名），另外支持 `--mode`、`--language` 和 `--worktree <名称>`（新建 worktree）。两者都不写时，用项目里唯一的团队，否则用设置里的「@team 默认团队」，再否则（既没有团队文件也没有预设）用内置默认团队：由 Claude 协调器自己选择模式；`<lead>` 是 `start` 打印的 id，写前缀即可。任何命令加 `--json` 输出 JSON。这样启动的会话和面板里启动的完全一样，会出现在 Ensemble 面板和运行报告里。命令通过只有你本人能打开的 socket 与插件通信，需要 Orca 正在运行。

### 在 Orca 机器人里使用

机器人的对话运行在它的主目录里，那里只存放机器人的笔记，所以 Ensemble 不会在那里放团队文件或启动协调器：聚焦机器人的对话时，面板会说明这一点并关闭「开始」和「团队」。机器人可以在机器人所在的电脑上用 `orca-ensemble start <项目> --worktree <名称> "<需求>"` 在你的某个项目里运行团队（由那台电脑上的 Ensemble 提供服务；插件启动时会安装 `~/.local/bin/orca-ensemble`）。`orca-ensemble skill` 会打印一份 SKILL.md 说明，放进机器人的 `skills/ensemble/` 文件夹即可（[skills/ensemble/SKILL.md](skills/ensemble/SKILL.md)）；详见 [docs/bots.md](docs/bots.md)。

### 原理

Orca 插件不能给 agent 加工具，所以插件通过 `agent.launch.before` 钩子把一个命令 `agent-team` 放进 Orca 启动的每个 agent 的 PATH。协调器运行 `agent-team status`、`agent-team delegate '<json>'`、`brief`、`kickoff`、`wait`……，成员运行 `read`、`task`、`post`、`claim`、`report`。每次调用经 Unix socket 发给插件的 worker，worker 按调用者所在的 Orca 终端（`ORCA_TERMINAL_HANDLE`）识别身份。socket 放在只有你本人能打开的 `~/.orca-ensemble` 目录里（Windows 上是命名管道），`agent-team` 和 `orca-ensemble` 只连接属于你本人的 socket，同一台机器上的其他用户无法冒充插件。`agent-team help [命令]` 列出命令和 JSON 字段。

- 成员用 `orca agent launch`（图形界面或终端、角色的模型和推理强度）启动在协调器的检出目录里；启动钩子把每次启动和它的终端对应起来，并以追加系统提示的方式给 Claude 常驻指令（其他 agent 在第一条消息里收到）。
- 给空闲 agent 的消息用 `orca terminal send` 输入，绝不打断进行中的回合；给忙碌 agent 的消息会附在它下一次 `agent-team` 命令的输出里。
- 协调器不会停在命令里等成员：派出工作后就结束本轮，成员工作期间它的终端或会话保持空闲。需要它时插件会给它发消息：委派的一批成员都已汇报、团队的一轮结束、有计划待审批、有成员给它留言，或有成员在等你处理权限请求（它会告诉你是哪一个）。`agent-team wait` 立即返回已收到的内容；协调器正忙时错过的通知，会在它这一轮结束或每分钟的巡检时补发。
- 团队模式下，成员在手上还有任务时结束回合（比如在等别的成员，或在等后台命令），任务仍归它，它的最后回复会作为 update 而不是 done 贴到黑板上。插件会提醒它两次；之后协调器会收到哪个任务还被占着的通知，由它叫醒成员或把任务交给别人。所有任务完成后才进入互评轮。`agent-team board '{"task":"T1"}'`（成员用 `agent-team read`）可读取单个任务的全文和完整结果。
- 回合结束依据 Orca 的 agent 状态，Claude 还会读取它的会话记录（`stop_reason: end_turn`），不会把启动时的空闲状态误当成完成。
- 团队模式的需求对接不能跳过：`agent-team kickoff` 需要你在简报之后亲口确认的原话（从协调器的会话记录或屏幕里核对），或你在面板里按**确认**。唯一的例外是开启了**自动审批**的团队（`"autoApprove": true`）：协调器记录需求简报和任务计划（`agent-team brief`）后团队直接开工，运行报告会注明这次是自动审批。
- 状态保存在 `~/.orca-ensemble/<plugin>/`，Orca 安装的各个版本共用这一个目录：团队运行中更新插件，团队不会丢，已启动的 agent 也能连上新版本。团队文件保存在项目里的 `.agents/teams/*.team.json`，通过 git 共享。运行报告打开的是 `.agents/runs/` 下的小链接文件，插件会把它排除在 git 之外。

**原生委派。** 协调者运行 `agent-team delegate` 或 `kickoff` 时，插件让这个命令在协调者自己的 shell 里执行 `orca agent launch`，所以在 Orca 看来是协调者自己在委派：每个成员都会在协调者的聊天里显示为「**已移交给智能体**」，和在 Orca 里让一个 agent 直接启动另一个 agent 时完全一样。委派模式下，每个任务还会登记为 Orca 任务并派给对应成员（`orchestration task-create` 和 `dispatch`，不额外注入回合）；成员运行 `agent-team report` 时，插件从成员自己的 shell 发出 Orca 的 `worker_done`，结果会在协调者的聊天里显示为「**来自工作者的更新**」，Orca 同时把任务标记为完成。蜂群运行同样接入 Orca 编排：每次蜂群运行对应一个 Orca Run，每次交接对应一个任务和一个 dispatch（目标交给入口成员，之后每次交接交给接手方）；成员在自己的 shell 里用 Orca 的 `handoff` 邮件把工作交给下一位，Orca 唤醒接手方而不通知协调者；最后的 `agent-team report` 以 `worker_done` 交给协调者。团队模式的成员会有很多回合（认领、互评、被 @），由插件跟踪。没有 `orca orchestration` 的旧版 Orca 上，或 Orca 没有接管运行时，仍由插件自己启动和读取成员。

**权限。** 插件以命令行（终端）启动的成员一律完全访问（Claude 加 `--dangerously-skip-permissions`，Codex 加 `--dangerously-bypass-approvals-and-sandbox`，与 Orca 自己的「完全访问」用的参数相同），委派的工作不会停下来等授权。图形界面（聊天）的权限是 Orca 里按智能体的设置（设置 → 智能体），启动时无法改变：把要以图形界面委派的智能体在那里设为「**完全访问**」，或者在团队里给它们选「命令行」。你自己启动的协调器保留它自己的沙箱：沙箱禁止本地套接字时，`agent-team` 会提示不允许连接。批准该命令在沙箱外运行即可；对 Codex 的 workspace-write 沙箱，在 `~/.codex/config.toml` 的 `[sandbox_workspace_write]` 下设 `network_access = true` 也能连接，但会同时对智能体开放网络。

**模型列表。** Orca 没有给插件提供读取模型列表的方法，所以 worker 调用 Orca 自带的命令行：`orca agent models --agent <id>`（Orca 1.4.288+），和其他 Orca 命令一样执行。插件不读取 Orca 的任何文件，也不读取 token。更老的 Orca 没有这个命令，编辑器会悄悄退回插件自带的建议值（以及 pi、omp 自己的列表）。

**智能体。** claude、codex、omp、grok 默认以图形界面打开；pi 一律用命令行（它的聊天启动后不干活）。omp 使用它自己的 `provider/model` 和角色写法；团队编辑器里它们的模型和其他智能体一样来自 Orca。Orca 没有 omp 或 pi 的列表时，直接问智能体本身：`omp models --json`（OMP 19；更早的版本用 `omp --list-models`）和 `pi --list-models`。

### 要求

- **Orca 1.4.259 或更新**（插件宿主 API 1.9）。旧版 Orca 无法加载。
- `agent-team` 命令需要 PATH 里有 Node.js（没有时用 Orca 自带的运行时）。
- agent 使用**终端模式**。Orca 的 Chat UI 会话不经过启动钩子，`@team` 和 `agent-team` 只在终端 agent 里可用；面板启动的总是终端 agent。
- 插件所在机器上的工作区。桌面端插件不会写入 SSH 和远程服务器上的工作区（面板在那里隐藏“开始”和“团队”）。对于托管插件的已配对 Orca 服务器（[michalchmura/orca](https://github.com/michalchmura/orca/releases)），面板会提供服务器自己的 Ensemble 面板，在浏览器中打开；见 [docs/remote-hosts.md](docs/remote-hosts.md)。
- macOS、Linux 或 Windows。在 Windows 上，请把 Orca 的终端 shell 设为 **Git Bash**：插件会把 agent 的启动命令改写成 POSIX shell 命令，PowerShell 和 cmd 读不了。在 PowerShell 或 cmd 里执行自身命令的 agent（Codex 就是）通过 `bin\agent-team.cmd` 使用 `agent-team`，它和 Git Bash 运行的 shell 脚本放在一起。WSL 工作区里的 agent 用不了 `agent-team`，面板也不会在那里启动团队。

### 安装

```sh
orca plugin install https://github.com/DueGin/orca-ensemble
```

或在 Orca → 设置 → 插件 里用上面的 Git 地址安装，查看并启用（它会请求工作区、agent、终端、通知和存储权限）。`dist/` 已提交到仓库，从 Git 安装无需构建。

从本地目录安装（开发）：

```sh
npm install
npm run build
orca plugin dev load .        # 第一次需要批准权限
```

### 团队文件

格式见上方英文部分的 [Team file](#team-file)。固定角色负责项目中稳定的区域；候选成员是一个模型池，协调器按描述分工（"不要交给它"的工作一律不给）。两者可以只有其一，但不能都为空。`model` 和 `effort` 可省略（用该 CLI 的默认值）；`language` 填 `zh`、`en`，或省略以跟随 Orca。`maxMembers`（可选，1–16，默认 8）是一次运行最多有多少成员：到了上限，后来才有任务的角色不再启动新成员；退役的成员（`agent-team role` 加 `remove`）会让出名额。`autoApprove: true` 表示团队模式下协调器给成员分好工后直接开工，不再请你确认需求简报（省略即关闭）。

### 开发

```sh
npm run typecheck && npm test   # 单元测试，包括用模拟的 Orca 把两种模式各跑一遍
npm run watch                    # 改动后重新构建 dist/；Orca 会重载开发中的插件
```

版本：每个发布版本都有对应的 git tag `vX.Y.Z`，与 `orca-plugin.json` 和 `package.json` 里的版本号一致。发布时同时改这两处的版本号，运行 `npm run build`，提交后打 tag 并推送。

## License

MIT
