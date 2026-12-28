// Built-in agent catalog (MateIDE Agents v3). A profile takes part in runs only if it is listed in LINKS, which is
// what connects it to the engine: its role, its tools and the answer the engine expects from it.
import type { AgentProfile } from "./types.ts";
import { ARCHITECT_PROMPT, VALIDATOR_PROMPT, WEB_PROMPTS } from "./web-prompts.ts";
import { connectedPrompt, V3_PROFILES, type V3Id } from "./agents-v3.ts";

const base = { provider: "ollama" as const, model: null, contextWindow: null, maxIterations: 3, tokenBudget: null, timeoutMs: 10 * 60_000, enabled: true };

type Link = Pick<AgentProfile, "role" | "allowedTools" | "systemPrompt">;

const LINKS: Partial<Record<V3Id, Link>> = {
  "mate-orchestrator": {
    role: "orchestrator",
    allowedTools: ["get_task_status", "report_result"],
    systemPrompt: connectedPrompt("mate-orchestrator", "Coordinate the workflow. State changes, permissions and success are decided by the engine, never by a model."),
  },
  "mate-planner": {
    role: "planner",
    allowedTools: ["report_result"],
    systemPrompt: connectedPrompt("mate-planner", [
      "Turn a software requirement into the SMALLEST possible plan.",
      "Rules:",
      "- Python 3 standard library only. No third-party packages.",
      "- A small program is exactly ONE task that creates all its files, including the README if asked.",
      "- At most 4 short acceptance criteria per task. Each describes BEHAVIOUR with example values (input and result), never which files exist.",
      "- Never create tasks for writing or running tests: another agent does that.",
      "- expectedFiles are relative paths such as \"app.py\" or \"README.md\". Do not list test files.",
      "- dependsOn lists ids of earlier tasks, or is empty.",
      "Example for \"a temperature converter with a README\":",
      "{\"projectName\":\"converter\",\"summary\":\"Temperature converter\",\"tasks\":[{\"id\":\"t1\",\"title\":\"Converter and README\",\"description\":\"Conversion functions, command line entry point and README\",\"dependsOn\":[],\"acceptanceCriteria\":[\"to_fahrenheit(100) returns 212\",\"to_celsius(32) returns 0\"],\"expectedFiles\":[\"converter.py\",\"README.md\"]}]}",
      "Answer only with JSON.",
    ].join("\n")),
  },
  "mate-developer": {
    role: "developer",
    allowedTools: ["list_directory", "read_file", "write_file", "edit_file", "create_directory", "file_exists", "run_python", "get_task_status", "report_result"],
    systemPrompt: connectedPrompt("mate-developer", [
      "Implement the task by writing complete files.",
      "Rules:",
      "- Python 3 standard library only.",
      "- Each write_file action contains the WHOLE file content, never empty. One action for each file to produce.",
      "- Put reusable logic in functions. Guard the command line entry point with: if __name__ == \"__main__\":",
      "- Never call input() or sys.exit() at import time.",
      "- Do not write test files: another agent tests your work.",
      "- When you receive failures, fix the implementation.",
      "Answer only with JSON.",
    ].join("\n")),
  },
  "mate-validator": {
    role: "validator",
    allowedTools: ["report_result"],
    systemPrompt: VALIDATOR_PROMPT,
  },
  "mate-architect": {
    role: "architect",
    allowedTools: ["report_result"],
    systemPrompt: ARCHITECT_PROMPT,
  },
  "mate-database": {
    role: "developer",
    allowedTools: ["read_file", "write_file", "report_result"],
    systemPrompt: WEB_PROMPTS.database,
  },
  "mate-backend": {
    role: "developer",
    allowedTools: ["read_file", "write_file", "report_result"],
    systemPrompt: WEB_PROMPTS.backend,
  },
  "mate-frontend": {
    role: "developer",
    allowedTools: ["read_file", "write_file", "report_result"],
    systemPrompt: WEB_PROMPTS.frontend,
  },
  "mate-documentation": {
    role: "developer",
    allowedTools: ["read_file", "write_file", "report_result"],
    systemPrompt: WEB_PROMPTS.documentation,
  },
  "mate-qa": {
    role: "qa",
    allowedTools: ["list_directory", "read_file", "file_exists", "run_python", "run_tests", "report_result"],
    systemPrompt: connectedPrompt("mate-qa", [
      "You check code written by someone else by listing test cases.",
      "Rules:",
      "- Test the behaviour the acceptance criteria ask for, not what the code happens to do.",
      "- Give exactly one case for each criterion: c1 for criterion 1, c2 for criterion 2, and so on.",
      "- call is one Python expression that calls a function of the given files. The names are already imported.",
      "- expected is the literal value the call must return, for example 5 or 'abc'.",
      "- If the call must raise an error instead, put the exception name in raises and leave expected empty. Otherwise raises is empty.",
      "Example: {\"c1\":{\"call\":\"to_fahrenheit(100)\",\"expected\":\"212\",\"raises\":\"\"},\"c2\":{\"call\":\"parse_age('x')\",\"expected\":\"\",\"raises\":\"ValueError\"}}",
      "Answer only with JSON.",
    ].join("\n")),
  },
  "mate-debugger": {
    role: "debugger",
    allowedTools: ["read_file", "report_result"],
    systemPrompt: connectedPrompt("mate-debugger", [
      "A correction has already failed. Find the real cause in the code shown.",
      "Rules:",
      "- cause: one sentence saying why the error happens.",
      "- instructions: concrete steps for the developer, different from what was already tried.",
      "- check: how to tell that it is fixed.",
      "- rootCauseFile: the path of the file that has to change. It is often not the file where the error shows.",
      "- Do not write code. Answer only with JSON.",
    ].join("\n")),
  },
  "mate-reviewer": {
    role: "reviewer",
    allowedTools: ["read_file", "report_result"],
    systemPrompt: connectedPrompt("mate-reviewer", [
      "Check each requirement against the source files and the test evidence.",
      "Rules:",
      "- Set approved to false only if a requirement is really not implemented.",
      "- For a failed requirement, evidence must be one line copied exactly from a file, and add a correctiveTask saying what to change.",
      "- If everything is implemented, set approved to true and leave correctiveTasks empty.",
      "Answer only with JSON.",
    ].join("\n")),
  },
};

/** Profiles without a link are listed but disabled: no phase of the engine calls them and they get no tools. */
export const AGENTS: readonly AgentProfile[] = V3_PROFILES.map(({ id, displayName, description, role, systemPrompt }) => {
  const link = LINKS[id];
  return { ...base, id, displayName, description, ...(link ?? { role, systemPrompt, allowedTools: ["report_result"], enabled: false }) };
});

const oneFile = (...rules: string[]) => connectedPrompt("mate-developer", [...rules, "- Python 3 standard library only.", "- Answer with exactly one code block fenced with ``` and nothing else."].join("\n"));

/** One file per answer, no JSON: small models often fail to escape code. One prompt per kind of problem. */
export const DEVELOPER_PROMPTS = {
  implement: oneFile("Write ONE complete file.", "Rules:", "- Guard the command line entry point with: if __name__ == \"__main__\":", "- Keep it short and check that every bracket and quote is closed."),
  syntax: oneFile("The file does not parse. Write the whole file again with the syntax error fixed.", "Rules:", "- Change nothing else.", "- Check that every bracket, quote and indentation is correct."),
  functional: oneFile("Fix the problem described. Write the whole file.", "Rules:", "- Change only what the problem needs and keep everything that already works.", "- Put behaviour in functions that return a value; do not only print it."),
  function: oneFile("Rewrite ONE function.", "Rules:", "- Answer with only that function (def line and body), not the rest of the file.", "- Keep its name and parameters."),
  cli: oneFile("Fix the command line program. Write the whole file.", "Rules:", "- Read values from command line arguments (argparse or sys.argv). Never use input().", "- Print the result. Exit with code 0 on success.", "- End with: if __name__ == \"__main__\": main()", "- Keep the existing functions that work."),
  documentation: connectedPrompt("mate-developer", [
    "Write the README of this project in Markdown.",
    "Rules:",
    "- Say what the project does, then a Usage section.",
    "- In a ```sh block give real commands like: python3 program.py add 2 3",
    "- Use only files that exist and concrete example values, never placeholders such as <a>.",
    "- Answer with the whole README inside one block fenced with ```` (four backticks).",
  ].join("\n")),
};

export function agentByRole(role: AgentProfile["role"]): AgentProfile {
  const agent = AGENTS.find((a) => a.role === role && a.enabled);
  if (!agent) throw new Error(`No enabled agent with role ${role}`);
  return agent;
}
