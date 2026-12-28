#!/usr/bin/env node
// Stands in for the Claude Code CLI in tests: same commands and stream-json shapes, no network, no inference.
// FAKE_CLAUDE picks the behaviour; FAKE_CLAUDE_LOG records each invocation.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// FAKE_CLAUDE_AUTH overrides fields of `auth status` (JSON).
const mode = process.env.FAKE_CLAUDE ?? "ok";
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const flags = "--output-format --json-schema --append-system-prompt --tools --allowedTools --permission-mode --restricted --safe-mode --strict-mcp-config --no-session-persistence --model";

if (args[0] === "--version") console.log("2.1.999 (Claude Code)");
else if (args[0] === "--help") console.log(mode === "old" ? "--output-format --model" : flags);
else if (args[0] === "auth") console.log(JSON.stringify({ loggedIn: mode !== "logged-out", authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max", planTier: "max_5x", email: "someone@example.com", ...JSON.parse(process.env.FAKE_CLAUDE_AUTH ?? "{}") }));
else {
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  const session = `session-${process.pid}`;
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ args, cwd: process.cwd(), prompt, session })}\n`);
  const send = (event) => process.stdout.write(`${JSON.stringify({ session_id: session, ...event })}\n`);
  send({ type: "system", subtype: "init", model: "fake-model", apiKeySource: mode === "api-key-init" ? "ANTHROPIC_API_KEY" : "none" });
  if (mode === "overage") {
    send({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", overageEnabled: true, utilization: 0.9 } });
    await new Promise(() => setInterval(() => {}, 1000));
  }
  if (mode === "hang") await new Promise(() => setInterval(() => {}, 1000));
  if (mode === "crash") {
    process.stderr.write("boom\n");
    process.exit(3);
  }
  const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 500, cache_creation_input_tokens: 7 };
  const result = (more) => send({ type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.01, duration_ms: 5, usage, permission_denials: [], result: "done", ...more });
  if (mode === "rate-limit") {
    send({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1800000000 } });
    result({ is_error: true, result: "You've hit your usage limit" });
    process.exit(1);
  }
  if (flag("--tools")) {
    // File mode: writes the files named in the instructions, plus one it was not asked for.
    const system = flag("--append-system-prompt");
    const wanted = /Create or edit ONLY (.+?)\. Do not write tests/.exec(system)?.[1].split(", ") ?? [];
    const files = JSON.parse(process.env.FAKE_CLAUDE_FILES ?? "{}");
    for (const [n, path] of [...wanted, "extra/not-assigned.txt"].entries()) {
      send({ type: "assistant", message: { content: [{ type: "thinking", thinking: "private" }, { type: "tool_use", id: `t${n}`, name: "Write", input: { file_path: path, content: "x" } }] } });
      if (path.includes("/")) mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, files[path] ?? `# ${path}\n`);
      send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${n}` }] } });
    }
    result({});
  } else {
    const answers = JSON.parse(process.env.FAKE_CLAUDE_ANSWERS ?? "{}");
    const who = /You are (Mate \w+)/.exec(flag("--append-system-prompt") ?? "")?.[1];
    send({ type: "assistant", message: { content: [{ type: "text", text: "Working." }] } });
    result(flag("--json-schema") ? { structured_output: answers[who] ?? {} } : { result: answers[who] ?? "ok" });
  }
}
