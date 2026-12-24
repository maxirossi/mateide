import { Fragment, type ReactNode } from "react";

/** Puts elements into the `{name}` placeholders of an already translated sentence, so it stays whole in the dictionary. */
export const rich = (text: string, parts: Record<string, ReactNode>): ReactNode[] =>
  text.split(/\{(\w+)\}/g).map((s, i) => <Fragment key={i}>{i % 2 ? parts[s] : s}</Fragment>);
