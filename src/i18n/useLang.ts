import { useSyncExternalStore } from "react";
import { getLang, subscribeLang, type Lang } from "./index.ts";

/** Re-renders when the language changes. Needed in the app root and in every `memo` component that shows text. */
export const useLang = (): Lang => useSyncExternalStore(subscribeLang, getLang);
