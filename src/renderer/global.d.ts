import type { MateApi } from "../shared";

declare global {
  interface Window {
    mate: MateApi;
  }
}
