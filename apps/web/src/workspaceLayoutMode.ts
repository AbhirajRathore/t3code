import * as Schema from "effect/Schema";

import { useLocalStorage } from "./hooks/useLocalStorage";
import { isAppModalPage, isSidebarUtilityPage } from "./components/sidebar/mainAppLocation";

export const WORKSPACE_LAYOUT_STORAGE_KEY = "t3code:workspace-layout";

export const WorkspaceLayoutMode = Schema.Literals(["chat", "ide"]);
export type WorkspaceLayoutMode = typeof WorkspaceLayoutMode.Type;

export const DEFAULT_WORKSPACE_LAYOUT_MODE: WorkspaceLayoutMode = "chat";

export function useWorkspaceLayoutMode(): [
  WorkspaceLayoutMode,
  (value: WorkspaceLayoutMode | ((value: WorkspaceLayoutMode) => WorkspaceLayoutMode)) => void,
] {
  return useLocalStorage(
    WORKSPACE_LAYOUT_STORAGE_KEY,
    DEFAULT_WORKSPACE_LAYOUT_MODE,
    WorkspaceLayoutMode,
  );
}

/**
 * IDE columns apply on a wide, non-embedded thread. Narrow widths keep the
 * sheet, and an embedded side chat stays chat-primary.
 */
export function resolveWorkspacePresentation(input: {
  readonly mode: WorkspaceLayoutMode;
  readonly embedded: boolean;
  readonly narrow: boolean;
}): "chat" | "ide" {
  if (input.mode !== "ide" || input.embedded || input.narrow) return "chat";
  return "ide";
}

/** The left thread sidebar moves into the agent dock only on a thread route. */
export function ideLayoutHidesThreadSidebar(input: {
  readonly mode: WorkspaceLayoutMode;
  readonly pathname: string;
  readonly threadRoute: boolean;
}): boolean {
  return (
    input.mode === "ide" &&
    input.threadRoute &&
    !isAppModalPage(input.pathname) &&
    !isSidebarUtilityPage(input.pathname)
  );
}
