// App registers how to open a terminal in a given folder; screens deep in dialogs (the task sheet) use it without prop drilling.
type Opener = (cwd: string, title?: string, command?: string) => void;
let opener: Opener | null = null;
export const registerTerminalOpener = (fn: Opener | null) => {
  opener = fn;
};
export const openTerminalAt = (cwd: string, title?: string, command?: string): boolean => {
  if (!opener) return false;
  opener(cwd, title, command);
  return true;
};
