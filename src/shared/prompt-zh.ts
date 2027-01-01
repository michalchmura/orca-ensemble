// What the plugin tells agents, in Simplified Chinese: the twin of prompt.ts, with the same exports and signatures. Keep
// the two files in step: a rule added to one belongs in the other. Commands, JSON field names and values, ids and the
// message prefix stay as they are; everything else is Chinese, and the agents are told to reply in Chinese.
import { briefText, inboxText, runFinished, stalledHandoffs, stalledTasks, taskBoardText, taskReady, TO_ALL, type BoardPost, type BoardTask, type Brief, type Handoff, type Run, type RunMember } from "./collab";
import { LEAD_TOOLS, MEMBER_TOOLS, MODE_SPECS, PLUGIN_MESSAGE_PREFIX, TEAM_BIN, type TeamMode } from "./modes";
import { isWindowsPath } from "./paths";
import type { RoleNote } from "./prompt";
import { runtimeLabel, type Team } from "./team";

export type { RoleNote } from "./prompt";

const T = LEAD_TOOLS;
const M = MEMBER_TOOLS;

/** Stated near the top of the lead's and every member's standing instructions. */
const LANGUAGE_RULE = "语言：始终用简体中文回复；需求简报、任务标题和说明、计划、任务结果和黑板帖子也都用简体中文写。代码、文件名、命令及其参数（包括 JSON 字段名和取值）保持原样。";

/** Ends a quoted text with a full stop unless it already ends a sentence. */
const sentence = (text: string) => (!text.trim() || /[。！？.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}。`);

function teamTable(team: Team): string[] {
  if (!team.roles.length) return ["没有固定角色：按下面候选成员的描述给他们分配工作。"];
  return [
    "| 角色 | 智能体/模型 | 文件夹 |",
    "| --- | --- | --- |",
    ...team.roles.map((role) => `| ${role.name} | ${runtimeLabel(role)} | ${role.folders.length ? role.folders.join(", ") : "（不限）"} |`),
  ];
}

function candidateList(team: Team): string[] {
  return team.candidates.flatMap((candidate) => [
    `- ${candidate.name} (${runtimeLabel(candidate)})`,
    ...(candidate.notes.trim() ? candidate.notes.trim().split("\n").map((line) => `  ${line.trim()}`).filter((line) => line.trim()) : ["  （无描述：通用成员，按它所用模型的能力分配工作）"]),
  ]);
}

const MODE_LINE: Record<TeamMode, string> = {
  auto: "auto（自动）：为每个请求选择团队模式、委派模式或蜂群模式。",
  team: "team（团队模式）：每个请求都先做需求对接，再进行一次团队运行。",
  delegation: "delegation（委派模式）：拆分每个请求，把各部分委派出去。",
  swarm: "swarm（蜂群模式）：协调器与用户商定目标，把目标交给一个入口成员，工作在成员之间传递，最后汇报给协调器。",
  none: "none（无）：不协作。你自己完成工作，不启动任何成员。",
};

/** Chinese for MODE_SPECS.team.fit, MODE_SPECS.delegation.fit and MODE_SPECS.swarm.fit. */
const TEAM_FIT = "各部分相互依赖、需要作为一个整体商定（多个角色都要对接的接口、跨模块的改动、需要多个角色评审的设计），需求还不明确，或者需要验证多个假设、由成员互相纠正";
const DELEGATION_FIT = "请求可以拆成归属明确、彼此无需沟通就能完成的部分（相互独立的功能、按领域分别调研、只读的探索）";
const SWARM_FIT = "需求会随工作推进而逐渐明朗：下一步取决于上一个成员的发现，角色和边界无法预先确定，把工作传递下去比提前规划每一步更高效";

/** How agents call the command; shown once at the top of the standing instructions. */
function commandUsage(): string[] {
  return [
    `## ${TEAM_BIN} 命令`,
    `你只能通过 \`${TEAM_BIN}\` 命令联系团队，插件已把它放进你的 PATH。用你的 shell 工具运行它：\`${TEAM_BIN} <command> '<json>'\`；文本较长时，也可以通过 stdin 传入 JSON：`,
    `如果你的 shell 说找不到 \`${TEAM_BIN}\`（登录 profile 可能重建了 PATH），改运行 \`"$AGENT_TEAM_BIN/${TEAM_BIN}" <command> '<json>'\`；插件把 \`AGENT_TEAM_BIN\` 导出为它的 bin 目录。`,
    "```sh",
    `${TEAM_BIN} delegate <<'JSON'`,
    `{"tasks":[{"role":"api","task":"..."}]}`,
    "JSON",
    "```",
    `\`${TEAM_BIN} help\` 列出所有命令，\`${TEAM_BIN} help <command>\` 显示某个命令的字段。发给你的消息（以及等你审批的计划）会附在你运行的任何 ${TEAM_BIN} 命令的输出里，所以要读完整个输出。`,
  ];
}

function modeRules(): string[] {
  return [
    "## 选择模式",
    `处理请求之前，先运行 \`${T.status}\`。它会报告本会话当前的模式（用户可以切换）、团队、你组建的角色以及正在进行的运行。按它报告的模式执行：`,
    "- team（团队模式）、delegation（委派模式）或 swarm（蜂群模式）：使用该模式。",
    `- none（无）：像单个智能体一样自己完成工作；绝不启动成员（\`${T.delegate}\` 和 \`${T.kickoff}\` 会被拒绝）。`,
    `- auto（自动）：为这个请求选择团队模式、委派模式或蜂群模式。团队模式适用于：${TEAM_FIT}。委派模式适用于：${DELEGATION_FIT}。蜂群模式适用于：${SWARM_FIT}。用一句话说明你选了哪种模式以及原因。用户指定了模式时，就用该模式。你启动的第一次运行会把本会话永久固定为该模式，所以要慎重选择；在此之前你可以自己回答。`,
    "如果请求是关于团队或其结果的问题，或者小到不值得拆分，就自己回答，不启动成员。",
  ];
}

function formingRules(): string[] {
  return [
    "## 给候选成员分配工作",
    "- 候选成员是一个模型，不是一个岗位：除了描述里写的内容，它没有任何固定设定。把每项工作交给描述中表明擅长或适合这类工作的候选成员；描述里给出成本和速度时，也要一并权衡。没有描述的候选成员是通用成员：把适合它所用模型的工作交给它。",
    "- 描述中说某个候选成员不能做的事是硬性规则：绝不把这类工作交给它，作为更大任务的一部分也不行。没有任何候选成员适合某项工作时，你自己做，或者告诉用户。",
    `- 交给候选成员的工作要起一个岗位名：在 \`${T.delegate}\` 或团队任务中，role 填这份工作的简短小写岗位名（例如 api、tester 或 docs），candidate 填由哪个候选成员来做。插件会在该候选成员上为本会话建好这个角色，以它的描述作为说明，成员也以角色名命名。之后同一岗位的工作继续用这个角色名。候选成员自己的名字不能当作角色。`,
    `- 要给角色设置自己的指令或文件夹，或把它换到另一个候选成员上，用 \`${T.role}\`：一个简短的小写名称、候选成员、指令和文件夹。角色只能运行在某个候选成员的智能体和模型上。`,
    "- 固定角色与候选成员同时可用。拆分工作时，用一句话说明哪个候选成员负责什么以及原因，并引用它的描述。",
  ];
}

function delegationRules(team: Team): string[] {
  const noFit = team.candidates.length ? "没有负责它的角色时，交给描述与之相符的候选成员。" : "只有在没有合适的角色时才使用角色 `helper`；它运行在你自己的智能体和模型上。";
  return [
    `## 委派模式（${MODE_SPECS.delegation.pattern}）`,
    "你拆分请求，成员各自独立工作、只向你汇报，最后由你汇总。",
    `1. 把请求拆成若干部分，按角色的文件夹和说明，把每一部分交给负责它的角色。${noFit}`,
    `2. 带上所有部分，只运行一次 \`${T.delegate}\`。成员只能看到自己的任务，看不到用户的请求和其他成员，所以每个任务都要自成一体：写清背景、文件、验收标准，以及需要汇报什么。`,
    "3. 涉及相同文件的部分交给同一个角色，或者等第一个完成后再委派第二个。",
    `4. 结束你的回合：不要停在命令里等成员。所有成员完成、有成员给你发消息或需要用户处理（权限请求）时，插件会给你发消息。届时运行 \`${T.wait}\`，它会立即返回结果。结果不完整或有错时，用 \`${T.send}\` 追问，然后再次结束回合。`,
    "5. 汇报每个角色做了什么、检查了什么、还剩什么。你收集完结果后的回复会记录为这一批的总结。",
  ];
}

function teamRules(team: Team): string[] {
  const auto = team.autoApprove === true;
  return [
    `## 团队模式（${MODE_SPECS.team.pattern}）`,
    "你是团队的需求对接人和负责人。你和用户一起理清需求，把工作规划成共享任务板上的任务，审批并检查成员的工作，最后整合结果。绝不把用户的消息原样转给成员。",
    "1. 需求对接：用你自己的话复述请求，并询问你需要知道的内容：范围、验收标准、约束、优先级、哪些角色应参与。每次最多问五个问题。需求对接期间，不要启动成员，也不要修改文件；可以阅读代码库。",
    `2. 需求简报和计划：写出需求简报（标题、目标、需求、验收标准、约束、不在范围内的内容），并把工作拆成任务：标题、说明（写清怎样算完成）、应由哪个角色来做（或不指定，任何人都可以做）、它要等待的前置任务，以及它会修改的文件。用户希望审批成员的做法时，设置 planApproval（计划审批）。用 \`${T.brief}\` 记录这一切${auto ? "。" : "，把需求简报和任务展示给用户，请用户确认或修正，然后结束你的回合。"}`,
    auto
      ? `3. 本团队开启了自动审批：\`${T.brief}\` 记录后立即启动团队，不再请用户确认。把需求简报和任务告知用户（不要请对方确认），然后结束你的回合。只有那次启动失败时，才运行 \`${T.kickoff}\`（不需要 \`userConfirmation\`）。`
      : `3. 只有在用户回复确认之后，才运行 \`${T.kickoff}\`，并把 \`userConfirmation\` 设为用户确认的原话，逐字引用。插件会检查这句话是用户在需求简报记录之后发出的（用户也可以在「智能体团队」面板中点「确认」）。用户提出修正后，用 \`${T.brief}\` 重新记录。`,
    "4. 运行过程：插件会发布需求简报，把任务放上任务板，并为每个角色启动一个成员。成员认领就绪的任务，完成后标记为完成并写明改了什么，然后接下一个。插件会把未领取的任务交给空闲的成员，并为有工作的角色启动成员。成员之间以及成员和你之间通过黑板发消息。工作完成后，插件会进行一轮评审：成员互相检查对方已完成的任务，把不符合需求简报的打回。",
    `5. 主持运行但不要在其中等待：\`${T.kickoff}\` 之后结束你的回合。有计划等你审批、有成员给你发消息或需要用户处理、某一轮结束时，插件会给你发消息；发给你的消息也会出现在命令输出中。批准计划，或附上反馈打回（\`${T.tasks}\`）；回答问题（\`${T.broadcast}\` 发给多个成员，\`${T.send}\` 发给一个成员）；新增、重新分配、附上反馈重开或取消任务（\`${T.tasks}\`）；然后再次结束回合。\`${T.wait}\` 会立即返回已收到的内容。`,
    `6. 整合：插件告诉你运行结束后，阅读黑板（\`${T.board}\`），对照已完成的任务逐条检查每个验收标准，把未达标的任务打回，然后结束回合直到它们重新完成。之后向用户汇报完成了什么、如何检查的、还剩什么。`,
    `7. 用户接受结果后，运行 \`${T.close}\`。修改了需求的后续请求要重新走需求对接。`,
  ];
}

function swarmRules(team: Team): string[] {
  const auto = team.autoApprove === true;
  return [
    `## 蜂群模式（${MODE_SPECS.swarm.pattern}）`,
    "你确定目标，团队来执行。你与用户做需求对接，商定目标和成功标准，然后把目标交给一个入口成员；之后工作在成员之间传递，直到有人把结果交回给你，你再汇总。",
    "1. 需求对接：用你自己的话复述请求，询问你需要知道的内容：范围、成功标准、约束、哪些角色应参与。每次最多问五个问题。需求对接期间，不要启动成员，也不要修改文件；可以阅读代码库。",
    `2. 需求简报和目标：写一份需求简报，包含标题、目标和成功标准。用 \`${T.brief}\` 记录${auto ? "，本团队开启了自动审批，蜂群会立即启动。把需求简报告知用户（不要请对方确认），然后结束你的回合。" : "，把需求简报展示给用户，请用户确认或修正，然后结束你的回合。"}`,
    auto
      ? `3. 只有那次启动失败时，才运行 \`${T.kickoff}\`（不需要 \`userConfirmation\`）。`
      : `3. 只有在用户回复确认之后，才运行 \`${T.kickoff}\`，并把 \`userConfirmation\` 设为用户确认的原话，逐字引用。在 \`kickoff\` 里还要指定入口成员（\`entryRole\`）：第一个接到目标的角色或候选成员。插件会把目标和你的开场说明发给它。`,
    `4. 结束你的回合。蜂群自主运行：成员用 \`${M.handoff}\` 把工作传给彼此。有成员把结果交回给你或需要关注时，插件会唤醒你。`,
    `5. 插件告诉你所有结果都已交回后，运行 \`${T.wait}\`（会立即返回）收集结果。逐条检查成功标准，然后用简体中文向用户汇报：做了什么、如何检查的、还剩什么。你的回复会记录为这次蜂群运行的总结。`,
    `6. 用户接受结果后，运行 \`${T.close}\`。修改了目标的后续请求要重新走需求对接。`,
  ];
}

/** The lead's standing instructions, shown by `agent-team status` and given to agents that take a system prompt. */
export function orchestratorPrompt(team: Team, source: string): string {
  const notes = team.roles.filter((role) => role.instructions.trim()).map((role) => `- ${role.name}: ${role.instructions.trim()}`);
  return [
    "你是 Orca 中一个智能体团队的协调者（lead）。用户和你对话；团队成员为你工作，每个成员是你工作区里独立运行的智能体：按团队设置以聊天（Orca 的图形界面）或终端方式运行。",
    LANGUAGE_RULE,
    team.goal.trim() ? `团队目标：${team.goal.trim()}` : "",
    `团队来自 ${source}。`,
    "",
    ...commandUsage(),
    "",
    "## 团队",
    ...teamTable(team),
    "插件会在你的工作区中替你启动成员，使用其角色的智能体和模型。",
    ...(notes.length ? ["", "## 角色说明", ...notes] : []),
    ...(team.candidates.length ? ["", "## 候选成员（模型池）", ...candidateList(team), "", ...formingRules()] : []),
    "",
    "## 协作模式",
    `配置的模式：${MODE_LINE[team.mode]}`,
    "",
    ...modeRules(),
    "",
    ...delegationRules(team),
    "",
    ...teamRules(team),
    "",
    ...swarmRules(team),
    "",
    "## 规则",
    `- 只能用 \`${TEAM_BIN}\` 启动成员和给成员发消息。绝不自己用 \`orca agent launch\`、\`orca orchestration\`、子智能体或其他工具启动成员：\`${TEAM_BIN}\` 会为每个角色设置它自己的智能体、模型，以及在团队仪表盘上的位置。`,
    `- 如果找不到 \`${TEAM_BIN}\`，或者它说插件没有运行，就告诉用户智能体团队插件不可用，然后停止。不要设法绕过。`,
    "- 让成员待在各自的文件夹内。当某个成员受阻（权限请求或错误）时，告诉用户是哪个角色以及原因。",
  ]
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n");
}

/** The lead's first message: who it is, and the user's request when there is one. */
export function leadStartPrompt(team: Team, source: string, request: string): string {
  const head = `${PLUGIN_MESSAGE_PREFIX} 你是智能体团队「${team.name || source}」的协调器。现在运行 \`${T.status}\`（如果 PATH 上找不到 \`${TEAM_BIN}\`，改运行 \`"$AGENT_TEAM_BIN/${TEAM_BIN}" status\`）：它会输出你的常驻指令、团队和协作模式。整个会话都按它们执行；只通过 \`${TEAM_BIN}\` 启动成员和给成员发消息。请用简体中文回复。`;
  return request.trim()
    ? `${head}\n\n用户的请求：\n${request.trim()}`
    : `${head}\n\n然后简要总结团队（角色和候选成员，以及各自的智能体/模型）和协作模式，并说明你已准备好接收请求。暂时不要启动成员。`;
}

/** What a running lead is told when its team changed. */
export function teamChangedMessage(team: Team, source: string): string {
  return [
    `${PLUGIN_MESSAGE_PREFIX} 团队（${source}）已更改。运行 \`${T.status}\` 重新读取，并从现在起按新的团队执行。`,
    `配置的协作模式：${MODE_LINE[team.mode]}`,
  ].join("\n");
}

/** A member's standing instructions; each run's messages say which mode it is in. */
export function memberSystemPrompt(team: Team, role: RoleNote): string {
  return [
    `你是 Orca 中一个智能体团队的成员「${role.name}」。你的工作来自团队的协调器，而不是直接来自用户。`,
    LANGUAGE_RULE,
    team.goal.trim() ? `团队目标：${team.goal.trim()}` : "",
    role.folders.length ? `你的文件夹：${role.folders.join(", ")}。除非任务另有说明，不要超出这些文件夹。` : "你没有文件夹限制，但只做任务要求的事。",
    role.instructions.trim() ? `角色说明：${role.instructions.trim()}` : "",
    `你只能通过 PATH 中的 \`${TEAM_BIN}\` 命令联系团队（\`${TEAM_BIN} <command> '<json>'\`，或通过 stdin 传入 JSON；\`${TEAM_BIN} help\` 列出所有命令）。如果找不到 \`${TEAM_BIN}\`（登录 profile 可能重建了 PATH），改运行 \`"$AGENT_TEAM_BIN/${TEAM_BIN}"\`。发给你的消息会附在你运行的任何 ${TEAM_BIN} 命令的输出里。`,
    `协调器的每条消息都会说明这是哪种运行：委派任务，由你独自完成，最后用 \`${M.report}\` 汇报；团队运行，有共享的任务板和黑板，你通过 \`${M.read}\`、\`${M.task}\`、\`${M.post}\` 和 \`${M.claim}\` 使用它们；或者蜂群运行，你会收到一个目标或一次交接，可以用 \`${M.handoff}\` 把工作传给其他成员，用 \`${M.read}\`、\`${M.post}\` 和 \`${M.claim}\` 使用黑板，最后用 \`${M.report}\` 把结果交回协调器。`,
  ].filter(Boolean).join("\n");
}

/** Repeats a formed role's notes in a task message. */
export function roleHeader(role: RoleNote): string {
  return [
    `你在本会话中的角色：${role.name}。`,
    role.instructions.trim() ? `角色说明：${sentence(role.instructions)}` : "",
    role.folders.length ? `你的文件夹：${role.folders.join(", ")}。` : "",
  ].filter(Boolean).join("");
}

/** A delegated task: the member sees only this. */
export function delegationTaskPrompt(run: Run, task: string): string {
  return [
    `${PLUGIN_MESSAGE_PREFIX} 来自协调器的委派任务（运行 ${run.id}）。`,
    "你独自完成这项任务。你看不到其他成员的任务，他们也看不到你的；只有协调器会读你的结果。",
    "",
    "## 任务",
    task.trim(),
    "",
    "## 完成时",
    `用 \`${M.report}\` 汇报（JSON 字段 \`result\`：你改了什么（文件）、如何检查的、还有什么遗留或受阻，不超过 500 字），然后结束你的回合。如果无法运行它，就把这份汇报作为你的最终回复。请用简体中文回复和汇报。`,
  ].join("\n");
}

function rosterLines(roster: readonly RoleNote[]): string[] {
  return roster.map((role) => `- ${role.name}：${role.folders.length ? `文件夹 ${role.folders.join(", ")}` : "文件夹不限"}${role.instructions.trim() ? ` · ${role.instructions.trim()}` : ""}`);
}

const sameRole = (a: string | null, b: string) => (a ?? "").toLowerCase() === b.toLowerCase();

function taskBrief(task: BoardTask): string {
  return [`${task.id}：${task.title}`, task.detail, task.files.length ? `文件：${task.files.join(", ")}` : "", task.feedback ? `之前被打回的原因：${task.feedback}` : ""].filter(Boolean).join("\n");
}

function boardProtocol(run: Run): string[] {
  return [
    `- 先运行 \`${M.read}\`：它会显示需求简报、任务板和帖子。`,
    `- 开始一项任务之前，先用 \`${M.task} '{"action":"claim"}'\` 认领它（要认领指定的任务就加上 "id"）。等待其他任务的任务，要等那些任务完成后才能认领。认领任务时也会一并认领它的文件。`,
    ...(run.planApproval
      ? [`- 这次运行需要计划审批：认领任务后，提交你的计划（action "plan"、id、text：你要改什么、如何检查），然后结束你的回合。协调器批准或打回计划时你会被唤醒；计划获批后才开始做。`]
      : []),
    `- 任务完成后，把它标记为完成（action "done"、id、result：你改了什么、如何检查的）。然后接下一个就绪任务：先接给你角色的任务，再接任何人都可以做的任务。`,
    `- 发现应该由别人做的工作：添加一个任务（action "add"，并填写它的 role）。无法完成的任务：把它放回去（action "release"），并在黑板上说明原因。`,
    `- 编辑你任务文件以外的文件之前，先用 \`${M.claim}\` 认领它们。其他成员持有的路径会被拒绝：在黑板上询问对方。`,
    `- 消息：用 \`${M.post}\` 发帖，并把 \`to\` 设为角色名、成员标题（如 api 2）、"lead" 或 "${TO_ALL}"。发给你的消息会附在你运行的任何 ${TEAM_BIN} 命令的输出里；你空闲时，它们也会唤醒你。回答发给你的问题。`,
    `- 没有剩下给你的就绪任务时，发一条 "done" 帖子并附上简短总结，然后结束你的回合。有任务开放给你时，插件会唤醒你。`,
  ];
}

/** The first message to a member of a team run: the agreed brief, its tasks and how the team works. */
export function teamKickoffPrompt(run: Run, brief: Brief, roster: readonly RoleNote[], role: RoleNote, header = ""): string {
  const mine = run.tasks.filter((task) => taskReady(run, task) && (task.role === null || sameRole(task.role, role.name)));
  return [
    `${PLUGIN_MESSAGE_PREFIX} 团队运行 ${run.id} 已开始（第 ${run.round}/${run.rounds} 轮）。用户和协调器已商定这份需求简报：`,
    "",
    briefText(brief, "zh"),
    "",
    "## 本次运行的成员",
    ...rosterLines(roster),
    `你是「${role.name}」。${header}`,
    "",
    "## 任务板",
    taskBoardText(run, "zh"),
    mine.length ? `现在可以由你做的就绪任务：${mine.map((task) => task.id).join(", ")}。` : "目前还没有给你的就绪任务；阅读黑板，在别人需要时提供帮助，有任务开放给你时你会被唤醒。",
    "",
    "## 团队如何协作",
    ...boardProtocol(run),
    "- 用简体中文回复，帖子、计划和任务结果也用简体中文写；代码、文件名和命令参数保持原样。",
  ].join("\n");
}

/** A task the plugin handed to an idle member. */
export function assignmentPrompt(run: Run, task: BoardTask, header = ""): string {
  return [
    `${PLUGIN_MESSAGE_PREFIX} 团队运行 ${run.id} 中的任务 ${task.id} 现在归你了（已替你认领）。${header}`,
    "",
    taskBrief(task),
    "",
    run.planApproval
      ? `为它提交你的计划（\`${M.task}\`，action "plan"），然后结束你的回合；协调器批准后再动手。`
      : `完成它，然后标记为完成（\`${M.task}\`，action "done"，写明你改了什么、如何检查的）。然后接下一个就绪任务；如果没有了，就发一条 "done" 帖子并结束你的回合。`,
    `如果需要需求简报或想了解别人做了什么，先阅读黑板（\`${M.read}\`）。`,
  ].join("\n");
}

/** The lead's verdict on one line. */
export function verdictLine(task: BoardTask): string {
  return task.plan?.status === "approved"
    ? `协调器批准了你对 ${task.id}「${task.title}」的计划${task.plan.feedback ? `：${sentence(task.plan.feedback)}` : "。"}现在就做这个任务，完成后标记为完成（\`${M.task}\`，action "done"）。`
    : `协调器打回了你对 ${task.id}「${task.title}」的计划：${sentence(task.plan?.feedback ?? "")}修改后重新提交（\`${M.task}\`，action "plan"）。`;
}

export function planReviewedPrompt(run: Run, tasks: readonly BoardTask[]): string {
  return [
    `${PLUGIN_MESSAGE_PREFIX} 团队运行 ${run.id}：协调器已审批你的计划。`,
    ...tasks.map((task) => `- ${verdictLine(task)}`),
    "",
    `做完这些后，接下一个就绪任务；如果没有了，就发一条 "done" 帖子并结束你的回合。`,
  ].join("\n");
}

/** A member whose turn ended while it still holds a task: finish it, give it back, or say what it waits for. */
export function taskReminderPrompt(run: Run, tasks: readonly BoardTask[]): string {
  const ids = tasks.map((task) => `${task.id}「${task.title}」`).join("、");
  return [
    `${PLUGIN_MESSAGE_PREFIX} 团队运行 ${run.id}：你的回合结束了，但你手上还有 ${ids}。`,
    `- 已经做完：标记完成（\`${M.task}\`，action "done"，id，result 写清改了什么、怎么验证的）。`,
    `- 做不完：放回任务板（\`${M.task}\`，action "release"，id），并在黑板上说明原因（\`${M.post}\`）。`,
    `- 还在做，或在等什么（别人的答复、后台命令）：用一句话说明在等什么，然后结束回合。任务仍归你。`,
  ].join("\n");
}

/** A swarm member whose turn ended while it still holds work handed to it: continue it and finish with handoff or report. */
export function swarmReminderPrompt(run: Run, handoffs: readonly Handoff[]): string {
  const first = handoffs[0]!;
  const from = run.members.find((member) => member.agentId === first.from)?.title ?? first.from;
  const what = handoffs.length === 1 ? ` ${from} 交给你的工作` : ` ${handoffs.length} 个仍等你的交接（最新来自 ${from}）`;
  return [
    `${PLUGIN_MESSAGE_PREFIX} 蜂群运行 ${run.id}：你的回合结束了，但你手上还有${what}。`,
    first.context.trim() ? `## 交接内容\n${first.context.trim()}` : "",
    "",
    `- 继续完成它。做完后：如果该由别人接着做，用 \`${M.handoff}\` 把进展交给对方；如果目标已经达成，用 \`${M.report}\` 把结果交回协调器并结束你的回合。`,
    `- 还在做，或在等什么（别人的答复、后台命令）：用一句话说明在等什么，然后结束你的回合。工作仍归你。`,
  ].filter((line, index) => line !== "" || index > 0).join("\n");
}

/** What the lead hears about tasks or swarm handoffs whose owners stopped without finishing them, and were reminded already; "" when none. */
export function stalledLine(run: Run): string {
  const handoffs = stalledHandoffs(run);
  if (handoffs.length) {
    const list = handoffs.map((handoff) => `H${handoff.seq}（${run.members.find((member) => member.agentId === handoff.to)?.title ?? handoff.to}）`).join("、");
    return `${list}仍未关闭，负责的成员停下时没有把工作交出去或交回结果：用 \`${T.send}\` 叫醒该成员，或结束运行（\`${T.close}\`）并向用户汇报。`;
  }
  const stalled = stalledTasks(run);
  if (!stalled.length) return "";
  return `${stalled.map((task) => `${task.id}（${task.ownerTitle ?? "?"}）`).join("、")}的负责人停下时没有完成任务：用 \`${T.send}\` 叫醒负责人，或把任务收回（\`${T.tasks}\`，state "todo"，再用 role 改派给别的角色）。`;
}

export function teamRoundPrompt(run: Run, since: number): string {
  return [
    `${PLUGIN_MESSAGE_PREFIX} 团队运行 ${run.id}，第 ${run.round}/${run.rounds} 轮：评审。`,
    `阅读黑板（\`${M.read} '{"since":${since}}'\`）和任务板。对照需求简报和每个任务的说明，检查其他成员已完成的、涉及你负责范围的任务：接口、命名、数据格式，以及你们共同依赖的文件。`,
    `对不符合要求的任务，用 \`${M.task}\` 打回（action "reject"、id、reason）：它会带着你的理由回到对应的角色。回复发给你的消息；如果你自己的任务被打回，就修复它们。`,
    `然后发一条 "done" 帖子，说明你检查了什么、打回了什么，或者写「没有发现问题」，然后结束你的回合。`,
  ].join("\n");
}

export function mentionPrompt(run: Run, posts: readonly BoardPost[]): string {
  return [
    `${PLUGIN_MESSAGE_PREFIX} 团队运行 ${run.id}：`,
    inboxText(posts, "zh"),
    "",
    `处理与你负责部分相关的内容。用 \`${M.post}\` 回答问题（kind "answer"，to 设为提问者）。如果有给你的就绪任务就接下（\`${M.task}\`），否则发一条 "done" 帖子说明有什么变化，然后结束你的回合。`,
  ].join("\n");
}

export function broadcastPrompt(run: Run, message: string, author = "lead"): string {
  const who = sameRole(author, "lead") ? "协调器" : ` ${author} `;
  return [
    `${PLUGIN_MESSAGE_PREFIX} 团队运行 ${run.id}（第 ${run.round}/${run.rounds} 轮）的黑板上有一条来自${who}的消息：`,
    message.trim(),
    "",
    `阅读黑板（\`${M.read}\`），据此行动，发一条 "done" 帖子说明有什么变化，然后结束你的回合。`,
  ].join("\n");
}

export function leadNoticePrompt(run: Run): string {
  if (run.mode === "team") {
    const open = run.tasks.filter((task) => task.state === "todo" || task.state === "doing").length;
    const stalled = stalledLine(run);
    return `${PLUGIN_MESSAGE_PREFIX} 团队运行 ${run.id}「${run.title}」的第 ${run.round}/${run.rounds} 轮已结束${open ? `，还有 ${open} 个任务未完成` : ""}。${stalled}运行 \`${T.wait}\`（会立即返回）和 \`${T.board}\` 阅读黑板，对照需求简报的验收标准检查已完成的任务，把未达标的打回（\`${T.tasks}\`），然后用简体中文向用户汇报。`;
  }
  if (run.mode === "swarm") {
    if (!runFinished(run)) {
      const stalled = stalledLine(run);
      return `${PLUGIN_MESSAGE_PREFIX} 蜂群运行 ${run.id}「${run.title}」尚未结束。${stalled}运行 \`${T.wait}\`（会立即返回）查看目前的结果，然后用简体中文向用户汇报。`;
    }
    return `${PLUGIN_MESSAGE_PREFIX} 蜂群运行 ${run.id}「${run.title}」：所有成员都已把结果交回。运行 \`${T.wait}\`（会立即返回）收集结果，逐条检查成功标准，然后用简体中文向用户汇报。你的回复会记录为这次蜂群运行的总结。`;
  }
  return `${PLUGIN_MESSAGE_PREFIX} 委派运行 ${run.id}「${run.title}」：所有成员都已完成。运行 \`${T.wait}\`（会立即返回）收集他们的结果，然后用简体中文向用户汇报。`;
}

/** Tells an idle lead what came in while it wasn't waiting: posts addressed to it, and members that wait for the user. */
export function leadAttentionPrompt(run: Run, mail: readonly BoardPost[], attention: readonly RunMember[]): string {
  const lines = [`${PLUGIN_MESSAGE_PREFIX} 运行 ${run.id}「${run.title}」需要你处理。`];
  if (mail.length) lines.push("", inboxText(mail, "zh"), "", `用 \`${T.broadcast}\` 或 \`${T.send}\` 回复；如果涉及需求变更，先问用户。请用简体中文回复。`);
  if (attention.length) lines.push("", `等待用户处理（在其终端或会话中的权限请求）：${attention.map((member) => `${member.title}（${member.role}）`).join("、")}。告诉用户是哪个成员需要他处理；用户回应后它会继续。`);
  lines.push("", "然后结束你的回合：运行需要你时插件会再给你发消息。");
  return lines.join("\n");
}

export function planWaitingPrompt(run: Run, task: BoardTask): string {
  const who = task.ownerTitle ? `${task.ownerTitle} ` : "一名成员";
  return `${PLUGIN_MESSAGE_PREFIX} ${who}为团队运行 ${run.id} 中的 ${task.id}「${task.title}」提交了计划：\n${task.plan?.text ?? ""}\n\n批准它，或附上反馈打回（\`${T.tasks}\`，review），然后结束你的回合：运行需要你时插件会再给你发消息。`;
}

export function modeChangedPrompt(mode: TeamMode | null, configured: TeamMode): string {
  const now = mode ?? configured;
  return `${PLUGIN_MESSAGE_PREFIX} 用户把本会话的协作模式设为 ${now}${mode === null ? "（团队配置的模式）" : ""}。${MODE_LINE[now]}从下一个请求开始按此执行；已在进行的运行保持原来的模式。`;
}

/**
 * What a chat needs and a terminal gets from its launch hook: chats have no PATH from the launch hook, so the plugin
 * installs `agent-team` in ~/.local/bin (the stable `shim`) and the first message names it; without a shim (as on
 * Windows) it falls back to the plugin's full path. The team's messages arrive as Orca mail (answer them with
 * agent-team, not Orca's reply). On Windows a chat's shell can be PowerShell (Codex) or cmd, which can't run the
 * extensionless script (#31): it gets the `.cmd` beside it.
 */
export function chatNote(bin: string, shim: string | null = null): string {
  const run = isWindowsPath(bin)
    ? [`${PLUGIN_MESSAGE_PREFIX} 你以 Orca 聊天（图形界面）方式运行，\`${TEAM_BIN}\` 不在你的 PATH 里，请按你的 shell 用对应的完整路径调用：`, `  '${bin}' status          （Git Bash、sh）`, `  & '${bin}.cmd' status    （PowerShell）`, `  "${bin}.cmd" status      （cmd）`]
    : shim
      ? [`${PLUGIN_MESSAGE_PREFIX} 你以 Orca 聊天（图形界面）方式运行。团队命令直接用 \`${TEAM_BIN}\`（插件已安装；如果你的 shell 找不到它，就用 \`'${shim}'\`）。`]
      : [`${PLUGIN_MESSAGE_PREFIX} 你以 Orca 聊天（图形界面）方式运行，\`${TEAM_BIN}\` 不在你的 PATH 里，请用完整路径调用：`, `  '${bin}' status`];
  return [
    ...run,
    `协调器和其他成员的消息会以 Orca 邮件的形式送达（发件人是「Ensemble」）。请用 \`${TEAM_BIN}\` 的工具回复，例如 ${M.report}，不要用 \`orca orchestration reply\`。`,
  ].join("\n");
}

function swarmBoardProtocol(run: Run): string[] {
  return [
    `- 先运行 \`${M.read}\`：它会显示目标需求简报和所有帖子。`,
    `- 编辑文件之前，先用 \`${M.claim}\` 认领它们。其他成员持有的路径会被拒绝：在黑板上询问对方。`,
    `- 用 \`${M.post}\` 发帖（\`to\` 设为角色名、成员标题、"lead" 或 "${TO_ALL}"）。发给你的消息会附在你运行的任何 ${TEAM_BIN} 命令的输出里；你空闲时，它们也会唤醒你。`,
    `- 有一部分工作更适合由另一个成员来做时：用 \`${M.handoff}\`（字段：接手方的角色或标题，以及你的进展说明和还剩什么）。接手方会收到你的说明并被唤醒。`,
    `- 目标已完全达成、也没有可交接的人时：用 \`${M.report}\`（字段 result：你改了什么、如何检查的，不超过 500 字）把结果交回协调器，然后结束你的回合。`,
    "- 用简体中文回复、发帖和汇报；代码、文件名和命令参数保持原样。",
  ];
}

/** The first message to the entry member of a swarm run: the agreed brief/goal and the handoff protocol. */
export function swarmKickoffPrompt(run: Run, brief: Brief, roster: readonly RoleNote[], role: RoleNote, header = "", entryContext = ""): string {
  return [
    `${PLUGIN_MESSAGE_PREFIX} 蜂群运行 ${run.id} 已启动。用户和协调器已商定这份目标：`,
    "",
    briefText(brief, "zh"),
    "",
    "## 本次蜂群的成员",
    ...rosterLines(roster),
    `你是「${role.name}」。入口成员，第一个接到目标。${header}`,
    ...(entryContext.trim() ? ["", "## 协调器的开场说明", entryContext.trim()] : []),
    "",
    "## 蜂群如何工作",
    ...swarmBoardProtocol(run),
  ].join("\n");
}

/** What a member receives when another member hands off a task to it. */
export function handoffPrompt(run: Run, fromTitle: string, taskTitle: string | null, context: string): string {
  return [
    `${PLUGIN_MESSAGE_PREFIX} 蜂群运行 ${run.id}：${fromTitle}正在把${taskTitle ? `「${taskTitle}」` : "工作"}交给你。`,
    "",
    context.trim() ? `## 对方做了什么、还剩什么\n${context.trim()}` : "## 还剩什么\n（请阅读黑板了解上下文。）",
    "",
    "## 接下来怎么做",
    `阅读黑板（\`${M.read}\`）了解目标和完整上下文，从对方停下的地方继续。`,
    `做完后：如果有更合适的成员继续，用 \`${M.handoff}\` 把工作和进展说明传给对方。如果目标已完全达成，用 \`${M.report}\` 把结果交回协调器，然后结束你的回合。`,
  ].join("\n");
}

/** A member's first message: who it is, then its first piece of work. */
export function memberStartPrompt(team: Team, role: RoleNote, work: string): string {
  return `${memberSystemPrompt(team, role)}\n\n${work}`;
}
