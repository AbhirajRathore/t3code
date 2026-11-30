import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemWriteScope,
  type EnvironmentId,
  type ProjectEntryKind,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { moveFileSaveSessions } from "./fileSaveSessions";

/** Turns on New File, New Folder, Rename, and Delete in a file tree. */
export interface WorkspaceEntryActionsConfig {
  /** The thread whose editor tabs follow renames and close on deletes. */
  readonly threadRef: ScopedThreadRef | null;
  /** Deletes go to the server machine's trash; without one they are permanent. */
  readonly trashAvailable: boolean;
}

/** Whether `path` is `entry` itself or sits inside the folder `entry`. */
function isWithinEntry(path: string, entry: string): boolean {
  return path === entry || path.startsWith(`${entry}/`);
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * Creates, renames, and deletes workspace entries for a file tree, reporting failures as toasts.
 * Each action resolves to whether it changed anything; `changeCount` tells the tree to reload.
 */
export function useWorkspaceEntryActions(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly config: WorkspaceEntryActionsConfig | undefined;
}) {
  const gt = useGT();
  // Counts finished changes, so the tree reloads its folders after each one.
  const [changeCount, setChangeCount] = useState(0);
  const changed = () => setChangeCount((count) => count + 1);
  const canWrite = useEnvironmentScope(input.environmentId, AuthFilesystemWriteScope);
  const createEntry = useAtomCommand(projectEnvironment.createEntry, { reportFailure: false });
  const renameEntry = useAtomCommand(projectEnvironment.renameEntry, { reportFailure: false });
  const deleteEntries = useAtomCommand(projectEnvironment.deleteEntries, { reportFailure: false });
  const enabled = input.config !== undefined && canWrite;
  const threadRef = input.config?.threadRef ?? null;

  const succeeded = (
    title: string,
    result: AtomCommandResult<unknown, unknown>,
  ): result is Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Success" }> => {
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
      });
    }
    return false;
  };

  const create = async (kind: ProjectEntryKind, relativePath: string): Promise<boolean> => {
    if (!enabled) return false;
    const result = await createEntry({
      environmentId: input.environmentId,
      input: { cwd: input.cwd, relativePath, kind },
    });
    if (
      !succeeded(
        kind === "file" ? gt("Could not create file") : gt("Could not create folder"),
        result,
      )
    )
      return false;
    changed();
    return true;
  };

  const rename = async (fromPath: string, toPath: string): Promise<boolean> => {
    if (!enabled || fromPath === toPath) return false;
    const title = gt("Could not rename {name}", { name: baseName(fromPath) });
    // A write to a file being moved would recreate it at the old path.
    const move = await moveFileSaveSessions({
      environmentId: input.environmentId,
      cwd: input.cwd,
      relativePath: fromPath,
    });
    if (move === null) {
      toastManager.add({ type: "error", title, description: gt("Could not save file") });
      changed();
      return false;
    }
    const result = await renameEntry({
      environmentId: input.environmentId,
      input: { cwd: input.cwd, fromPath, toPath },
    });
    if (!succeeded(title, result)) {
      move.finish(null);
      changed();
      return false;
    }
    // Before the tabs move, so the new path's editor finds edits made during the rename.
    move.finish(toPath);
    if (threadRef !== null) {
      useRightPanelStore.getState().renameFileSurfaces(threadRef, fromPath, toPath);
    }
    changed();
    return true;
  };

  const remove = async (paths: ReadonlyArray<string>): Promise<boolean> => {
    if (!enabled || paths.length === 0) return false;
    const trash = input.config?.trashAvailable === true;
    const name = paths.length === 1 ? baseName(paths[0]!) : null;
    const question = trash
      ? name !== null
        ? gt('Move "{name}" to the trash?', { name })
        : gt("Move {count} items to the trash?", { count: paths.length })
      : [
          name !== null
            ? gt('Delete "{name}" permanently?', { name })
            : gt("Delete {count} items permanently?", { count: paths.length }),
          gt("This server has no trash, so this cannot be undone."),
        ].join("\n");
    const api = readLocalApi();
    const confirmed = await settlePromise(
      () => api?.dialogs.confirm(question, { variant: "destructive" }) ?? Promise.resolve(false),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return false;
    const result = await deleteEntries({
      environmentId: input.environmentId,
      input: { cwd: input.cwd, paths: [...paths], mode: trash ? "trash" : "permanent" },
    });
    if (!succeeded(gt("Could not delete"), result)) {
      changed();
      return false;
    }
    if (threadRef !== null) {
      const surfaces = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      ).surfaces;
      const closing = surfaces
        .filter(
          (surface) =>
            surface.kind === "file" &&
            surface.attachment === undefined &&
            paths.some((path) => isWithinEntry(surface.relativePath, path)),
        )
        .map((surface) => surface.id);
      if (closing.length > 0) useRightPanelStore.getState().closeSurfaces(threadRef, closing);
    }
    changed();
    return true;
  };

  return { enabled, changeCount, create, rename, remove };
}
