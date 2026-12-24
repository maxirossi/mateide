const ICON: Record<string, { glyph: string; color: string }> = {
  md: { glyph: "M↓", color: "#519aba" },
  json: { glyph: "{}", color: "#cbcb41" },
  yaml: { glyph: "≡", color: "#c97b7b" },
  yml: { glyph: "≡", color: "#c97b7b" },
  sh: { glyph: ">_", color: "#89e051" },
};
export const iconOf = (name: string) => ICON[name.split(".").pop()?.toLowerCase() ?? ""] ?? { glyph: "·", color: "var(--muted)" };

