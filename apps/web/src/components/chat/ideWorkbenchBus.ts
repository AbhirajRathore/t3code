import type { IdeSideActivity } from "./ideWorkbenchActivity";

/** Requests that shortcuts and the command palette send to the mounted IDE workbench. */
export type IdeWorkbenchAction =
  | { readonly type: "show"; readonly activity: IdeSideActivity }
  | { readonly type: "focus-search" }
  | { readonly type: "focus-commit" }
  | { readonly type: "git-pull" }
  | { readonly type: "git-push" };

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

export function subscribeIdeWorkbenchAction(
  listener: (action: IdeWorkbenchAction) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<IdeWorkbenchAction>).detail;
    if (detail && typeof detail === "object") listener(detail);
  };
  mountedWorkbenches += 1;
  window.addEventListener(EVENT_NAME, handler);
  return () => {
    mountedWorkbenches -= 1;
    window.removeEventListener(EVENT_NAME, handler);
  };
}
