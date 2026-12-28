// Prompts of the web specialists. Only pure imports: the renderer loads the agent profiles too.
import { connectedPrompt } from "./agents-v3.ts";

export type Owner = "database" | "backend" | "frontend" | "documentation";

export const ARCHITECT_PROMPT = connectedPrompt("mate-architect", [
  "Design a small local web application before anyone writes code.",
  "Rules:",
  "- Python 3 standard library only (http.server, sqlite3). Vanilla HTML, CSS and JavaScript. No external services.",
  "- app.py starts the server. Put the database code in its own file and the web files in static/.",
  "- At most 7 files, including README.md. Few files with clear responsibilities.",
  "- tables: one line per SQLite table with its columns.",
  "- api: every route the page needs, with the exact JSON field names of the body and the response.",
  "- domIds: the id of every element the scripts will look up in the page.",
  "Answer only with JSON.",
].join("\n"));

const rules = (owner: Owner, extra: string[]) => connectedPrompt(`mate-${owner}`, ["Write ONE complete file of a local web application.", "Rules:", ...extra, "- Follow the shared design exactly: same file names, routes and JSON field names.", "- No external libraries, fonts, CDNs or URLs.", "- Answer with exactly one code block fenced with ``` containing the whole file, and nothing else."].join("\n"));

export const WEB_PROMPTS: Record<Owner, string> = {
  database: rules("database", ["- sqlite3 with parameterized queries only. Create the tables if they do not exist and keep a schema version.", "- Store money as integer minor units.", "- Plain functions that open the database, do one thing and close it."]),
  backend: rules("backend", ["- http.server only. Listen on 127.0.0.1. Serve the files of static/ and the JSON API.", "- Validate every input and answer 400 with a JSON error. Never let an exception escape a handler.", "- Start the server under: if __name__ == \"__main__\":"]),
  frontend: rules("frontend", ["- Semantic HTML with labels, vanilla JavaScript using fetch, responsive CSS with a media query.", "- Every id the script uses exists in the page.", "- Show errors and empty states. Ask for confirmation before deleting."]),
  documentation: rules("documentation", ["- Describe only what exists. Say how to start it and the address to open.", "- Answer with the whole README inside one block fenced with ```` (four backticks)."]),
};

export const VALIDATOR_PROMPT = connectedPrompt("mate-validator", [
  "Another agent expects something and the program did something else. Decide who is wrong.",
  "Rules:",
  "- The request is the only authority. An expectation that the request does not support is INVALID_TEST_EXPECTATION.",
  "- If the program breaks what the request asks, it is IMPLEMENTATION_ERROR.",
  "- Work out the right result yourself from the inputs before deciding.",
  "- confidence is between 0 and 1. If you cannot tell, use UNKNOWN.",
  "Answer only with JSON.",
].join("\n"));
