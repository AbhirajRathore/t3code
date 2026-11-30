import { AuthFilesystemWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useEffect } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "~/state/session";

import { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getUnsavedProjectFileQueryData,
  setProjectFileQueryData,
} from "./projectFilesQueryState";

export interface FileSaveTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

export type FilePendingListener = (relativePath: string, pending: boolean) => void;

export interface FileSaveSessionDeps {
  readonly debounceMs: number;
  readonly canPersist: (target: FileSaveTarget) => boolean;
  /** Calls `onWritable` each time the target environment regains write access. */
  readonly subscribeWritable: (target: FileSaveTarget, onWritable: () => void) => () => void;
  readonly persist: (
    target: FileSaveTarget,
    contents: string,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly confirm: (target: FileSaveTarget, contents: string) => boolean;
  readonly readUnsaved: (target: FileSaveTarget) => string | null;
  /** Re-keys an unsaved draft to the path its file was renamed to. */
  readonly moveUnsaved: (from: FileSaveTarget, to: FileSaveTarget, contents: string) => void;
}

/** A rename in progress; edits under the moving path wait until it finishes. */
export interface FileSaveMove {
  /** Pass the new path to carry waiting edits there, or null when the rename failed. */
  readonly finish: (toPath: string | null) => void;
}

interface FileSaveSession {
  readonly target: FileSaveTarget;
  readonly coordinator: FileSaveCoordinator;
  /** Lease count per listener; surfaces may share one listener. */
  readonly listeners: Map<FilePendingListener, number>;
  readonly unsubscribeWritable: () => void;
  leases: number;
  /** The last release flushed, and the session stays open until that settles. */
  flushingOnRelease: boolean;
  /** Resolved when the coordinator's current write pass ends. */
  readonly settleWaiters: Array<() => void>;
}

/**
 * One save session, so one ordered write queue, per file. A released session
 * stays open until its flush settles, so a surface rejoining meanwhile reuses
 * it instead of racing the flush. A session that cannot write closes at once,
 * and the next one, or regained write access, resumes the unsaved draft.
 */
export function createFileSaveSessions(deps: FileSaveSessionDeps) {
  const sessions = new Map<string, FileSaveSession>();
  const moving = new Set<FileSaveTarget>();
  const isMoving = (target: FileSaveTarget) =>
    [...moving].some((from) => isAtOrUnder(target, from));

  const recover = (target: FileSaveTarget, coordinator: FileSaveCoordinator) => {
    if (!deps.canPersist(target)) return;
    const unsaved = deps.readUnsaved(target);
    if (unsaved !== null) coordinator.change(unsaved);
  };

  const create = (key: string, target: FileSaveTarget): FileSaveSession => {
    const listeners = new Map<FilePendingListener, number>();
    const coordinator: FileSaveCoordinator = new FileSaveCoordinator({
      debounceMs: deps.debounceMs,
      canPersist: () => !isMoving(target) && deps.canPersist(target),
      // The last surface's listeners outlive it: a flush that settles after
      // the session is released still has to clear the pending marker.
      onPendingChange: (pending) => {
        for (const listener of listeners.keys()) listener(target.relativePath, pending);
      },
      persist: (contents) => deps.persist(target, contents),
      onConfirmed: (contents) => deps.confirm(target, contents),
      onSettled: () => {
        for (const resolve of session.settleWaiters.splice(0)) resolve();
        if (!session.flushingOnRelease) return;
        // A rename holds this draft back; its finish writes or carries it, then closes the session.
        if (session.leases === 0 && isMoving(target) && coordinator.unconfirmedContents !== null) {
          return;
        }
        session.flushingOnRelease = false;
        if (session.leases === 0) {
          if (sessions.get(key) === session) sessions.delete(key);
          session.unsubscribeWritable();
        } else if (coordinator.unconfirmedContents !== null) {
          // A surface rejoined while the release flush failed; retry it once.
          recover(target, coordinator);
        }
      },
    });
    const unsubscribeWritable = deps.subscribeWritable(target, () => recover(target, coordinator));
    const session: FileSaveSession = {
      target,
      coordinator,
      listeners,
      unsubscribeWritable,
      leases: 0,
      flushingOnRelease: false,
      settleWaiters: [],
    };
    return session;
  };

  const acquire = (target: FileSaveTarget, onPendingChange: FilePendingListener): (() => void) => {
    const key = fileSaveKey(target);
    const existing = sessions.get(key);
    const session = existing ?? create(key, target);
    sessions.set(key, session);
    session.leases += 1;
    session.listeners.set(onPendingChange, (session.listeners.get(onPendingChange) ?? 0) + 1);
    if (!existing) recover(target, session.coordinator);
    else if (session.coordinator.unconfirmedContents !== null) {
      onPendingChange(target.relativePath, true);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      session.leases -= 1;
      if (session.leases > 0) {
        const count = (session.listeners.get(onPendingChange) ?? 1) - 1;
        if (count > 0) session.listeners.set(onPendingChange, count);
        else session.listeners.delete(onPendingChange);
        return;
      }
      session.flushingOnRelease = true;
      session.coordinator.flush();
    };
  };

  /** Writes every draft at or under `target`, including writes under way; resolves whether all saved. */
  const settle = async (target: FileSaveTarget): Promise<boolean> => {
    const settling = [...sessions.values()].filter((session) =>
      isAtOrUnder(session.target, target),
    );
    await Promise.all(
      settling.map(
        (session) =>
          new Promise<void>((resolve) => {
            session.settleWaiters.push(resolve);
            session.coordinator.flush();
          }),
      ),
    );
    return settling.every((session) => session.coordinator.unconfirmedContents === null);
  };

  return {
    /** Holds the file's session open until the returned release runs. */
    acquire,
    /** Edits for a file nobody holds open are dropped, so retired editors stay inert. */
    change(target: FileSaveTarget, contents: string): void {
      const session = sessions.get(fileSaveKey(target));
      if (session && session.leases > 0) session.coordinator.change(contents);
    },
    /** Writes a held file's newest draft now instead of after the debounce. */
    flush(target: FileSaveTarget): void {
      const session = sessions.get(fileSaveKey(target));
      if (session && session.leases > 0) session.coordinator.flush();
    },
    /**
     * Saves every draft at or under `from`, then holds back later edits there until `finish`, so
     * none is written to the old path mid-rename. Resolves null, holding nothing, if a save failed.
     */
    async move(from: FileSaveTarget): Promise<FileSaveMove | null> {
      if (!(await settle(from))) return null;
      moving.add(from);
      // A file opened under `from` meanwhile may have a write under way that must land first.
      await settle(from);
      let finished = false;
      return {
        finish: (toPath) => {
          if (finished) return;
          finished = true;
          const moved = [...sessions.values()].filter((session) =>
            isAtOrUnder(session.target, from),
          );
          moving.delete(from);
          for (const { target, coordinator, listeners, leases } of moved) {
            const draft = coordinator.unconfirmedContents;
            if (toPath !== null && draft !== null) {
              const relativePath = toPath + target.relativePath.slice(from.relativePath.length);
              const carried = { ...target, relativePath };
              deps.moveUnsaved(target, carried, draft);
              coordinator.discard();
              // No tab follows a file closed mid-rename, so its draft is written at the new path here.
              const [listener] = listeners.keys();
              if (leases === 0 && listener) acquire(carried, listener)();
            }
            // Writes what a failed rename held back, and closes sessions released meanwhile.
            coordinator.flush();
          }
        },
      };
    },
  };
}

/** Whether `target` is `entry` itself or sits inside the folder `entry`. */
function isAtOrUnder(target: FileSaveTarget, entry: FileSaveTarget): boolean {
  return (
    target.environmentId === entry.environmentId &&
    target.cwd === entry.cwd &&
    (target.relativePath === entry.relativePath ||
      target.relativePath.startsWith(`${entry.relativePath}/`))
  );
}

function fileSaveKey({ environmentId, cwd, relativePath }: FileSaveTarget): string {
  return `${environmentId}\u0000${cwd}\u0000${relativePath}`;
}

const fileSaveSessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId }) => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
  subscribeWritable: ({ environmentId }, onWritable) => {
    let writable = readEnvironmentScope(environmentId, AuthFilesystemWriteScope);
    return appAtomRegistry.subscribe(
      environmentSession.sessionStateAtom(environmentId),
      (state) => {
        const next = sessionHasScope(state, AuthFilesystemWriteScope);
        if (next && !writable) onWritable();
        writable = next;
      },
    );
  },
  persist: ({ environmentId, cwd, relativePath }, contents) =>
    runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: { cwd, relativePath, contents },
    }),
  confirm: ({ environmentId, cwd, relativePath }, contents) =>
    confirmProjectFileQueryData(environmentId, cwd, relativePath, contents),
  readUnsaved: ({ environmentId, cwd, relativePath }) =>
    getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? null,
  moveUnsaved: (from, to, contents) => {
    setProjectFileQueryData(to.environmentId, to.cwd, to.relativePath, contents);
    clearProjectFileQueryData(from.environmentId, from.cwd, from.relativePath);
  },
});

/** Holds the file's save session while the surface is mounted; the last surface to leave flushes. */
export function useFileSaveSession(
  { environmentId, cwd, relativePath }: FileSaveTarget,
  onPendingChange: FilePendingListener,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the lease is a mount-scoped external resource; React runs every unmount cleanup before mount setups, so a surface switch flushes before the next surface recovers.
  useEffect(
    () => fileSaveSessions.acquire({ environmentId, cwd, relativePath }, onPendingChange),
    [environmentId, cwd, relativePath, onPendingChange],
  );
}

export function changeFileSaveSession(target: FileSaveTarget, contents: string): void {
  fileSaveSessions.change(target, contents);
}

/** Saves now: what Mod+S does in the editor, which otherwise saves after a short pause. */
export function flushFileSaveSession(target: FileSaveTarget): void {
  fileSaveSessions.flush(target);
}

/**
 * Saves every open file at or under `target` before it is renamed and holds edits there until the
 * move finishes. Resolves null when a file could not be saved.
 */
export function moveFileSaveSessions(target: FileSaveTarget): Promise<FileSaveMove | null> {
  return fileSaveSessions.move(target);
}
