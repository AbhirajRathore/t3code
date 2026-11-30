import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

/** Activities that own the side bar. Diff, Terminal, and Browser are actions, not side bars. */
export const IdeSideActivity = Schema.Literals([
  "files",
  "search",
  "scm",
  "pullRequests",
  "issues",
]);
export type IdeSideActivity = typeof IdeSideActivity.Type;

/** "none" is a collapsed side bar: clicking the active activity again hides it, as in VS Code. */
const StoredIdeActivity = Schema.Union([IdeSideActivity, Schema.Literal("none")]);
export type StoredIdeActivity = typeof StoredIdeActivity.Type;

export const IDE_ACTIVITY_STORAGE_KEY = "t3code:ide-activity";

export function useIdeActivity(): [
  StoredIdeActivity,
  (value: StoredIdeActivity | ((value: StoredIdeActivity) => StoredIdeActivity)) => void,
] {
  return useLocalStorage(IDE_ACTIVITY_STORAGE_KEY, "files", StoredIdeActivity);
}

/** Clicking the open activity collapses the side bar; any other activity opens. */
export function nextIdeActivity(
  current: StoredIdeActivity,
  clicked: IdeSideActivity,
): StoredIdeActivity {
  return current === clicked ? "none" : clicked;
}
