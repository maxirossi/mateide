/** Resolves a relative link found in a doc against the doc's own path. Null for external, anchor-only or out-of-repo links. */
export function resolveDocLink(fromPath: string, href: string): string | null {
  const clean = href.split("#")[0].split("?")[0];
  if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith("//")) return null;
  const parts = clean.startsWith("/") ? [] : fromPath.split("/").slice(0, -1);
  for (const seg of clean.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(decodeURIComponent(seg));
  }
  return parts.join("/");
}

/** GitHub URL of a file or folder at a branch. */
export function githubUrl(repoUrl: string, branch: string, path: string, kind: "blob" | "tree" = "blob"): string {
  return `${repoUrl}/${kind}/${encodeURIComponent(branch).replace(/%2F/g, "/")}/${path.split("/").map(encodeURIComponent).join("/")}`;
}
