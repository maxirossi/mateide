// Builds a prompt that fits the context window, or says it does not. Requirement and criteria are never cut; a file
// goes in whole or is listed as omitted.
import type { ChatMessage } from "./ollama.ts";
import type { InferenceParams } from "./types.ts";

/** Conservative estimate (code tokenizes denser than prose). Used before a request and when the provider reports nothing. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3.2);

export class ContextOverflowError extends Error {}

export interface ContextParts {
  system: string;
  required: string[];
  /** In order of importance. `essential` files are needed to do the job: if one does not fit, it is an overflow. */
  files?: { path: string; content: string; essential?: boolean }[];
}

export function buildMessages(parts: ContextParts, params: InferenceParams): { messages: ChatMessage[]; estimatedTokens: number; omitted: string[] } {
  const budget = params.numCtx - params.numPredict - 100;
  const blocks = [...parts.required];
  let used = estimateTokens(parts.system) + estimateTokens(blocks.join("\n\n"));
  if (used > budget) throw new ContextOverflowError(`The task needs about ${used} tokens and only ${budget} fit. Use a shorter requirement or a larger context.`);
  const omitted: string[] = [];
  for (const file of parts.files ?? []) {
    const block = `File ${file.path}:\n\`\`\`\n${file.content}\n\`\`\``;
    const cost = estimateTokens(block);
    if (used + cost <= budget) {
      blocks.push(block);
      used += cost;
    } else if (file.essential) {
      throw new ContextOverflowError(`${file.path} does not fit in the context window of ${params.numCtx} tokens.`);
    } else {
      omitted.push(file.path);
    }
  }
  if (omitted.length) blocks.push(`Other files exist but do not fit here: ${omitted.join(", ")}`);
  return { messages: [{ role: "system", content: parts.system }, { role: "user", content: blocks.join("\n\n") }], estimatedTokens: used, omitted };
}
