/** Small YAML-frontmatter reader: flat `key: value` pairs at any indent, plus `>`/`|` block scalars. */
export function parseFrontmatter(raw: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  const out: Record<string, string> = {};
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(\s*)([A-Za-z_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[3];
    if (/^[>|][+-]?$/.test(value)) {
      const indent = kv[1].length;
      const parts: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1].trim() === "" || lines[i + 1].search(/\S/) > indent)) parts.push(lines[++i].trim());
      value = parts.join(value.startsWith("|") ? "\n" : " ").trim();
    }
    if (value && !(kv[2] in out)) out[kv[2]] = value.replace(/^["']|["']$/g, "");
  }
  return out;
}
