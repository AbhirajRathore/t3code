import type { IdeSideActivity } from "./ideWorkbenchActivity";

/** Requests that shortcuts and the command palette send to the mounted IDE workbench. */
type IdeWorkbenchAction = { readonly type: "show"; readonly activity: IdeSideActivity };

const EVENT_NAME = "t3code:ide-workbench-action";

export function subscribeIdeWorkbenchAction(
  listener: (action: IdeWorkbenchAction) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<IdeWorkbenchAction>).detail;
    if (detail && typeof detail === "object") listener(detail);
  };
  window.addEventListener(EVENT_NAME, handler);
  return () => window.removeEventListener(EVENT_NAME, handler);
}
