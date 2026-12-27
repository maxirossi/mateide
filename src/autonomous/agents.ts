// Built-in agent catalog. Adding an agent is adding an entry: the workflow engine selects agents by role.
import type { AgentProfile } from "./types.ts";

const base = { provider: "ollama" as const, model: null, contextWindow: null, maxIterations: 3, tokenBudget: null, timeoutMs: 10 * 60_000, enabled: true };

export const AGENTS: readonly AgentProfile[] = [
  {
    ...base,
    id: "mate-orchestrator",
    displayName: "Mate Orchestrator",
    role: "orchestrator",
    description: "Dispatches tasks, coordinates retries and writes the final summary. Runs as trusted code: it makes no model calls.",
    systemPrompt: "Coordinate the workflow. State changes, permissions and success are decided by the engine, never by a model.",
    allowedTools: ["get_task_status", "report_result"],
  },
  {
    ...base,
    id: "mate-planner",
    displayName: "Mate Planner",
    role: "planner",
    description: "Turns the requirement into small tasks with acceptance criteria.",
    systemPrompt: [
      "You are Mate Planner. Turn a software requirement into the SMALLEST possible plan.",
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
    ].join("\n"),
    allowedTools: ["report_result"],
  },
  {
    ...base,
    id: "mate-developer",
    displayName: "Mate Developer",
    role: "developer",
    description: "Creates and fixes source files.",
    systemPrompt: [
      "You are Mate Developer. Implement the task by writing complete files.",
      "Rules:",
      "- Python 3 standard library only.",
      "- Each write_file action contains the WHOLE file content, never empty. One action for each file to produce.",
      "- Put reusable logic in functions. Guard the command line entry point with: if __name__ == \"__main__\":",
      "- Never call input() or sys.exit() at import time.",
      "- Do not write test files: another agent tests your work.",
      "- When you receive failures, fix the implementation.",
      "Answer only with JSON.",
    ].join("\n"),
    allowedTools: ["list_directory", "read_file", "write_file", "edit_file", "create_directory", "file_exists", "run_python", "get_task_status", "report_result"],
  },
  {
    ...base,
    id: "mate-qa",
    displayName: "Mate QA",
    role: "qa",
    description: "Writes independent tests, runs them and reports failures.",
    systemPrompt: [
      "You are Mate QA. You check code written by someone else by listing test cases.",
      "Rules:",
      "- Test the behaviour the acceptance criteria ask for, not what the code happens to do.",
      "- Give exactly one case for each criterion: c1 for criterion 1, c2 for criterion 2, and so on.",
      "- call is one Python expression that calls a function of the given files. The names are already imported.",
      "- expected is the literal value the call must return, for example 5 or 'abc'.",
      "- If the call must raise an error instead, put the exception name in raises and leave expected empty. Otherwise raises is empty.",
      "Example: {\"c1\":{\"call\":\"to_fahrenheit(100)\",\"expected\":\"212\",\"raises\":\"\"},\"c2\":{\"call\":\"parse_age('x')\",\"expected\":\"\",\"raises\":\"ValueError\"}}",
      "Answer only with JSON.",
    ].join("\n"),
    allowedTools: ["list_directory", "read_file", "file_exists", "run_python", "run_tests", "report_result"],
  },
  {
    ...base,
    id: "mate-reviewer",
    displayName: "Mate Reviewer",
    role: "reviewer",
    description: "Checks every requirement against the sources and the evidence. It can ask for corrections; it cannot override a failed check.",
    systemPrompt: [
      "You are Mate Reviewer. Check each requirement against the source files and the test evidence.",
      "Rules:",
      "- Set approved to false only if a requirement is really not implemented.",
      "- For a failed requirement, evidence must be one line copied exactly from a file, and add a correctiveTask saying what to change.",
      "- If everything is implemented, set approved to true and leave correctiveTasks empty.",
      "Answer only with JSON.",
    ].join("\n"),
    allowedTools: ["read_file", "report_result"],
  },
];

const oneFile = (...rules: string[]) => ["You are Mate Developer.", ...rules, "- Python 3 standard library only.", "- Answer with exactly one code block fenced with ``` and nothing else."].join("\n");

/** One file per answer, no JSON: small models often fail to escape code. One prompt per kind of problem. */
export const DEVELOPER_PROMPTS = {
  implement: oneFile("Write ONE complete file.", "Rules:", "- Guard the command line entry point with: if __name__ == \"__main__\":", "- Keep it short and check that every bracket and quote is closed."),
  syntax: oneFile("The file does not parse. Write the whole file again with the syntax error fixed.", "Rules:", "- Change nothing else.", "- Check that every bracket, quote and indentation is correct."),
  functional: oneFile("Fix the problem described. Write the whole file.", "Rules:", "- Change only what the problem needs and keep everything that already works.", "- Put behaviour in functions that return a value; do not only print it."),
  function: oneFile("Rewrite ONE function.", "Rules:", "- Answer with only that function (def line and body), not the rest of the file.", "- Keep its name and parameters."),
  cli: oneFile("Fix the command line program. Write the whole file.", "Rules:", "- Read values from command line arguments (argparse or sys.argv). Never use input().", "- Print the result. Exit with code 0 on success.", "- End with: if __name__ == \"__main__\": main()", "- Keep the existing functions that work."),
  documentation: [
    "You are Mate Developer. Write the README of this project in Markdown.",
    "Rules:",
    "- Say what the project does, then a Usage section.",
    "- In a ```sh block give real commands like: python3 program.py add 2 3",
    "- Use only files that exist and concrete example values, never placeholders such as <a>.",
    "- Answer with the whole README inside one block fenced with ```` (four backticks).",
  ].join("\n"),
};

export function agentByRole(role: AgentProfile["role"]): AgentProfile {
  const agent = AGENTS.find((a) => a.role === role && a.enabled);
  if (!agent) throw new Error(`No enabled agent with role ${role}`);
  return agent;
}
