import type { IdeSideActivity } from "./ideWorkbenchActivity";

/** Requests that shortcuts and the command palette send to the mounted IDE workbench. */
export type IdeWorkbenchAction =
  | { readonly type: "show"; readonly activity: IdeSideActivity }
  | { readonly type: "focus-search" }
  | { readonly type: "focus-commit" }
  | { readonly type: "git-pull" }
  | { readonly type: "git-push" }
  /** No path means the file open in the editor. */
  | { readonly type: "show-file-history"; readonly path?: string }
  | { readonly type: "toggle-blame" };

const EVENT_NAME = "t3code:ide-workbench-action";

// Counts mounted workbenches, so a shortcut knows whether anything will answer it.
let mountedWorkbenches = 0;

export function isIdeWorkbenchMounted(): boolean {
  return mountedWorkbenches > 0;
}

export function dispatchIdeWorkbenchAction(action: IdeWorkbenchAction): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<IdeWorkbenchAction>(EVENT_NAME, { detail: action }));
}

/**
 * Listens for workbench requests. Only the workbench itself passes `isWorkbench`, which is what
 * tells shortcuts a workbench is there to answer; other listeners, such as an editor tab, do not.
 */
export function subscribeIdeWorkbenchAction(
  listener: (action: IdeWorkbenchAction) => void,
  options?: { readonly isWorkbench?: boolean },
): () => void {
  if (typeof window === "undefined") return () => {};
  const isWorkbench = options?.isWorkbench === true;
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<IdeWorkbenchAction>).detail;
    if (detail && typeof detail === "object") listener(detail);
  };
  if (isWorkbench) mountedWorkbenches += 1;
  window.addEventListener(EVENT_NAME, handler);
  return () => {
    if (isWorkbench) mountedWorkbenches -= 1;
    window.removeEventListener(EVENT_NAME, handler);
  };
}
