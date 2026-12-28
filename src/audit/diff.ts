// A line diff (longest common subsequence) in unified form. Enough for source files; bails out on huge ones.
export function unifiedDiff(a: string, b: string, path: string, context = 3): string {
  const x = a.split("\n");
  const y = b.split("\n");
  if (x.length * y.length > 4_000_000) return "";
  const len = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) len[i][j] = x[i] === y[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
  const ops: { t: " " | "-" | "+"; line: string; i: number; j: number }[] = [];
  for (let i = 0, j = 0; i < x.length || j < y.length; ) {
    if (i < x.length && j < y.length && x[i] === y[j]) ops.push({ t: " ", line: x[i], i: i++, j: j++ });
    else if (i < x.length && (j >= y.length || len[i + 1][j] >= len[i][j + 1])) ops.push({ t: "-", line: x[i], i: i++, j });
    else ops.push({ t: "+", line: y[j], i, j: j++ });
  }
  const keep = new Set<number>();
  ops.forEach((o, k) => {
    if (o.t !== " ") for (let n = Math.max(0, k - context); n <= Math.min(ops.length - 1, k + context); n++) keep.add(n);
  });
  if (!keep.size) return "";
  const out = [`--- a/${path}`, `+++ b/${path}`];
  let last = -2;
  for (const k of [...keep].sort((p, q) => p - q)) {
    if (k !== last + 1) out.push(`@@ -${ops[k].i + 1} +${ops[k].j + 1} @@`);
    out.push(ops[k].t + ops[k].line);
    last = k;
  }
  return out.join("\n") + "\n";
}
