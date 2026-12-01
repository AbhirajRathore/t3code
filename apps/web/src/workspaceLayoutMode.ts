import * as Schema from "effect/Schema";
import { useLayoutEffect, useSyncExternalStore } from "react";

import { useLocalStorage } from "./hooks/useLocalStorage";
import { isAppModalPage, isSidebarUtilityPage } from "./components/sidebar/mainAppLocation";

export const WORKSPACE_LAYOUT_STORAGE_KEY = "t3code:workspace-layout";

export const WorkspaceLayoutMode = Schema.Literals(["chat", "ide"]);
export type WorkspaceLayoutMode = typeof WorkspaceLayoutMode.Type;

export const DEFAULT_WORKSPACE_LAYOUT_MODE: WorkspaceLayoutMode = "ide";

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

// Agent docks showing the thread list. A count, not a flag, so a dock that mounts before the
// previous one unmounts (thread switches, strict mode) never reports zero in between.
let dockedThreadLists = 0;
const dockedThreadListListeners = new Set<() => void>();

function setDockedThreadLists(next: number) {
  dockedThreadLists = next;
  for (const listener of dockedThreadListListeners) listener();
}

function subscribeToDockedThreadLists(listener: () => void) {
  dockedThreadListListeners.add(listener);
  return () => dockedThreadListListeners.delete(listener);
}

/** Marks the thread list as docked while the calling component is mounted. */
export function useDockThreadList() {
  // Layout effect so the left sidebar hides in the same frame the dock appears.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds a docked-thread-list registry entry until unmount so AppSidebarLayout hides the left sidebar only while the dock shows threads
  useLayoutEffect(() => {
    setDockedThreadLists(dockedThreadLists + 1);
    return () => setDockedThreadLists(dockedThreadLists - 1);
  }, []);
}

/** True while some agent dock shows the thread list. */
export function useThreadListDocked(): boolean {
  return useSyncExternalStore(
    subscribeToDockedThreadLists,
    () => dockedThreadLists > 0,
    () => false,
  );
}

/**
 * The left thread sidebar gives way only while the agent dock actually shows the thread
 * list. The layout setting alone is not enough: narrow windows, side chats, and threads
 * that are loading or missing render no dock, and would otherwise have no thread list.
 */
export function ideLayoutHidesThreadSidebar(input: {
  readonly threadListDocked: boolean;
  readonly pathname: string;
}): boolean {
  return (
    input.threadListDocked &&
    !isAppModalPage(input.pathname) &&
    !isSidebarUtilityPage(input.pathname)
  );
}
