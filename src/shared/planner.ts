// The planner: an agent that reads the project and writes a team file, which the team editor then opens.
import { agentCommand } from "./agents";
import { MODE_SPECS, type PromptLanguage } from "./modes";
import { KNOWN_AGENTS } from "./team";

const EXAMPLE = {
  version: 1,
  name: "<short team name>",
  goal: "<the goal>",
  mode: "auto",
  lead: { agent: "claude", model: "<optional model id>" },
  roles: [{ name: "<lowercase role>", agent: "<agent cli>", model: "<optional model id>", folders: ["<relative/path>"], instructions: "<what this role does>" }],
  candidates: [{ name: "<short handle, may be empty>", agent: "<agent cli>", model: "<optional model id>", notes: "Good at / suited for: …\nCost or speed: …\nDo not give it: …" }],
};

const EXAMPLE_ZH = {
  ...EXAMPLE,
  name: "<简短团队名>",
  goal: "<团队目标>",
  roles: [{ name: "<角色名，小写英文>", agent: "<agent cli>", model: "<可选的模型 id>", folders: ["<相对路径>"], instructions: "<这个角色做什么>" }],
  candidates: [{ name: "<简短标识，可留空>", agent: "<agent cli>", model: "<可选的模型 id>", notes: "擅长 / 适合：…\n成本或速度：…\n不要交给它：…" }],
};

const EXAMPLE_ZH_HANT = {
  ...EXAMPLE,
  name: "<簡短團隊名稱>",
  goal: "<團隊目標>",
  roles: [{ name: "<角色名稱，小寫英文>", agent: "<agent cli>", model: "<選填的模型 id>", folders: ["<相對路徑>"], instructions: "<這個角色負責什麼>" }],
  candidates: [{ name: "<簡短代號，可留空>", agent: "<agent cli>", model: "<選填的模型 id>", notes: "擅長 / 適合：…\n成本或速度：…\n不要交給它：…" }],
};

/**
 * The planner's first step: the agents Orca found on the host (`orca agent installed`), by id, when it could say; else
 * the known ones to look for. A team names an agent by its id, which is not always the command a shell finds (antigravity
 * runs as `agy`), and the planner's shell can be PowerShell, so a check names each command and how bash and PowerShell look
 * one up.
 */
function agentsStep(installed: readonly string[] | null, language: PromptLanguage): string {
  const found = installed?.length ? installed : null;
  const label = (agent: string, word: string) => (agentCommand(agent) === agent ? agent : `${agent} (${word} \`${agentCommand(agent)}\`)`);
  if (language === "zh") {
    if (found) return `1. Orca 检测到本机装了这些 agent CLI，团队文件的 agent 只能用这些 id，不必再自己检查：${found.map((agent) => label(agent, "命令")).join("、")}。`;
    return `1. 查看本机装了下面哪些 agent CLI，只能用装了的。括号里是它的命令，团队文件的 agent 写前面的 id；按你的 shell 检查命令是否存在（bash 用 \`command -v\`，PowerShell 用 \`Get-Command\`）：${KNOWN_AGENTS.map((agent) => label(agent, "命令")).join("、")}。`;
  }
  if (language === "zh-Hant") {
    if (found) return `1. Orca 偵測到本機安裝了這些 agent CLI，團隊檔案的 agent 只能使用這些 id，不必再自行檢查：${found.map((agent) => label(agent, "指令")).join("、")}。`;
    return `1. 查看本機安裝了下面哪些 agent CLI，只能使用已安裝的。括號裡是它的指令，團隊檔案的 agent 寫前面的 id；依你的 shell 檢查指令是否存在（bash 用 \`command -v\`，PowerShell 用 \`Get-Command\`）：${KNOWN_AGENTS.map((agent) => label(agent, "指令")).join("、")}。`;
  }
  if (found) return `1. Orca found these agent CLIs on this host; a team's \`agent\` may name only these ids, and there is no need to check again: ${found.map((agent) => label(agent, "command")).join(", ")}.`;
  return `1. Check which of these agent CLIs this host has, and use only those. In parentheses is the command a shell finds, where it differs from the id a team's \`agent\` names; check it the way your shell does (\`command -v\` in bash, \`Get-Command\` in PowerShell): ${KNOWN_AGENTS.map((agent) => label(agent, "command")).join(", ")}.`;
}

export function plannerPrompt(goal: string, file: string, language: PromptLanguage, installed: readonly string[] | null = null): string {
  const given = goal.trim();
  if (language === "zh") {
    return [
      "[ensemble] 请为这个项目设计一个智能体团队，并把它写成团队文件。团队由一个协调器带领，成员在协调器的工作区里各自运行在自己的 agent CLI 和模型上。",
      given ? `目标：${given}` : "没有给出目标：请先阅读项目（README、目录结构、主要源码），弄清它是什么、需要哪些工作，再写出目标。",
      "",
      "## 步骤",
      agentsStep(installed, language),
      `2. 把团队写成 JSON 文件：${file}（相对当前目录；没有目录就创建）。格式与下面完全一致，键名保持英文：`,
      "```json",
      JSON.stringify(EXAMPLE_ZH, null, 2),
      "```",
      `3. 运行 \`agent-team check-team ${file}\` 检查；有错误就改到通过为止。`,
      "4. 最后用一两句话说明团队的组成和模式，然后结束。不要改动项目里的其他文件。",
      "",
      "## 规则",
      `- mode："delegation"（委派，${MODE_SPECS.delegation.pattern}：拆分需求，成员各自独立完成）适合能拆成职责清晰、互不依赖的工作；"team"（团队，${MODE_SPECS.team.pattern}：先与用户确认需求简报，成员共用任务板并互相评审）适合相互依赖、需要统一约定或需求尚不清楚的工作；"swarm"（蜂群，${MODE_SPECS.swarm.pattern}：成员之间直接交接工作，协调器只负责接收目标和汇总）适合边做边定、下一步取决于上一步发现的工作；"auto" 由协调器按需求选择；"none" 不启动成员。除非目标明显需要某一种，否则用 "auto"。`,
      "- 固定角色负责项目中稳定的区域（文件夹），2 到 6 个，职责不重叠；候选成员是模型池，协调器按描述分工，2 到 4 个，能力有差异。两者都可以有，但不能都为空。",
      "- model 可以留空（用该 CLI 的默认模型）；要写就写该 CLI 认得的模型 id，例如 claude 的 opus / sonnet / haiku。",
      "- 文字内容（goal、instructions、notes）用简体中文；name、角色名用小写英文。",
    ].join("\n");
  }
  if (language === "zh-Hant") {
    return [
      "[ensemble] 請為這個專案設計一個代理團隊，並把它寫成團隊檔案。團隊由一個協調者帶領，成員在協調者的工作區裡各自以自己的 agent CLI 和模型執行。",
      given ? `目標：${given}` : "沒有提供目標：請先閱讀專案（README、目錄結構、主要原始碼），弄清楚它是什麼、需要哪些工作，再寫出目標。",
      "",
      "## 步驟",
      agentsStep(installed, language),
      `2. 把團隊寫成 JSON 檔案：${file}（相對於目前目錄；資料夾不存在就建立）。格式與下面完全一致，鍵名保持英文：`,
      "```json",
      JSON.stringify(EXAMPLE_ZH_HANT, null, 2),
      "```",
      `3. 執行 \`agent-team check-team ${file}\` 檢查；有錯誤就修改到通過為止。`,
      "4. 最後用一兩句話說明團隊的組成和模式，然後結束。不要更動專案裡的其他檔案。",
      "",
      "## 規則",
      `- mode："delegation"（委派，${MODE_SPECS.delegation.pattern}：拆分需求，成員各自獨立完成）適合能拆成職責清楚、互不相依的工作；"team"（團隊，${MODE_SPECS.team.pattern}：先與使用者確認需求簡報，成員共用任務看板並互相審查）適合彼此相依、需要統一約定或需求尚不明確的工作；"swarm"（蜂群，${MODE_SPECS.swarm.pattern}：成員之間直接交接工作，協調者只負責接收目標和彙總）適合邊做邊定、下一步取決於上一步發現的工作；"auto" 由協調者依需求選擇；"none" 不啟動成員。除非目標明顯需要某一種，否則用 "auto"。`,
      "- 固定角色負責專案中穩定的區域（資料夾），2 到 6 個，職責不重疊；候選成員是模型池，協調者依描述分工，2 到 4 個，能力有所差異。兩者都可以有，但不能都是空的。",
      "- model 可以留空（使用該 CLI 的預設模型）；要寫就寫該 CLI 認得的模型 id，例如 claude 的 opus / sonnet / haiku。",
      "- 文字內容（goal、instructions、notes）用繁體中文（台灣慣用語）；name、角色名稱用小寫英文。",
    ].join("\n");
  }
  return [
    "[ensemble] Design an agent team for this project and write it as a team file. A lead runs the team; each member runs in the lead's workspace on its own agent CLI and model.",
    given ? `Goal: ${given}` : "No goal was given: first read the project (README, layout, main sources) to work out what it is and what work it needs, then write the goal yourself.",
    "",
    "## Steps",
    agentsStep(installed, language),
    `2. Write the team as JSON to ${file} (relative to the current directory; create the folder if needed), in exactly this shape:`,
    "```json",
    JSON.stringify(EXAMPLE, null, 2),
    "```",
    `3. Run \`agent-team check-team ${file}\` and fix the file until it passes.`,
    "4. End with one or two sentences on the team and its mode. Change no other file of the project.",
    "",
    "## Rules",
    `- mode: "delegation" (${MODE_SPECS.delegation.pattern}: the lead splits each request and members work alone) when ${MODE_SPECS.delegation.fit}; "team" (${MODE_SPECS.team.pattern}: intake with the user, then a shared task board and review) when ${MODE_SPECS.team.fit}; "swarm" (${MODE_SPECS.swarm.pattern}: members hand the work to each other, the lead only takes intake and summary) when ${MODE_SPECS.swarm.fit}; "auto" to let the lead pick per request; "none" for no members. Prefer "auto" unless the goal clearly calls for one.`,
    "- Fixed roles own stable areas of the project (folders): 2 to 6, with separate work. Candidates are a pool of models the lead assigns work to by their notes: 2 to 4 that differ in strengths. Use either or both, never neither.",
    "- model may be empty (the CLI's default); otherwise use a model id that CLI accepts, such as opus / sonnet / haiku for claude.",
  ].join("\n");
}
