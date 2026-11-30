import { EnvironmentId } from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createFileSaveSessions,
  type FileSaveMove,
  type FileSaveSessionDeps,
  type FileSaveTarget,
} from "./fileSaveSessions";

const target: FileSaveTarget = {
  environmentId: EnvironmentId.make("file-save-sessions"),
  cwd: "/workspace",
  relativePath: "file.txt",
};

function setup() {
  vi.useFakeTimers();
  const state = {
    writable: true,
    unsaved: null as string | null,
    onWritable: [] as Array<() => void>,
  };
  const persist = vi.fn<FileSaveSessionDeps["persist"]>(async () => AsyncResult.success(undefined));
  const confirm = vi.fn((_target: FileSaveTarget, _contents: string) => true);
  const moveUnsaved = vi.fn((_from: FileSaveTarget, _to: FileSaveTarget, contents: string) => {
    state.unsaved = contents;
  });
  const onPendingChange = vi.fn();
  const sessions = createFileSaveSessions({
    debounceMs: 500,
    canPersist: () => state.writable,
    subscribeWritable: (_target, onWritable) => {
      state.onWritable.push(onWritable);
      return () => {
        state.onWritable = state.onWritable.filter((listener) => listener !== onWritable);
      };
    },
    persist,
    confirm,
    readUnsaved: () => state.unsaved,
    moveUnsaved,
  });
  const writes = () => persist.mock.calls.map(([written, contents]) => [written, contents]);
  return {
    state,
    sessions,
    persist,
    confirm,
    moveUnsaved,
    onPendingChange,
    writes,
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

describe("file save sessions", () => {
  it("debounces edits and clears the pending marker once confirmed", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "a");
    h.sessions.change(target, "ab");
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "ab"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("flushes on the last release and drops edits from retired editors", async () => {
    using h = setup();
    const releaseFirst = h.sessions.acquire(target, h.onPendingChange);
    const releaseSecond = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "pending edit");
    releaseFirst();
    expect(h.persist).not.toHaveBeenCalled();
    releaseSecond();
    h.sessions.change(target, "stale editor contents");
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([[target, "pending edit"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("gives a replaced file a fresh session and flushes the old one", async () => {
    using h = setup();
    const other = { ...target, relativePath: "other.txt" };
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "old file edit");
    release();
    h.sessions.acquire(other, h.onPendingChange);
    h.sessions.change(target, "stale editor contents");
    h.sessions.change(other, "new file edit");
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([
      [target, "old file edit"],
      [other, "new file edit"],
    ]);
  });

  it("resumes an unsaved draft when a session is created", async () => {
    using h = setup();
    h.state.unsaved = "pending draft";
    h.sessions.acquire(target, h.onPendingChange);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "pending draft"]]);
  });

  it("does not queue a draft that a retired session is still writing", async () => {
    using h = setup();
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "draft");
    h.state.unsaved = "draft";
    release();
    // A StrictMode ref replay reacquires while the flush is in flight.
    h.sessions.acquire(target, h.onPendingChange);
    finishWrite();
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([[target, "draft"]]);
  });

  it("writes a rejoining surface's edit last, over the released session's queued draft", async () => {
    using h = setup();
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "X");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.change(target, "Y");
    release();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "Z");
    await vi.advanceTimersByTimeAsync(500);
    finishWrite();
    await vi.runAllTimersAsync();
    expect(h.writes().at(-1)).toEqual([target, "Z"]);
  });

  it("tells a surface joining a session with an unsaved edit that the file is pending", () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "edit");
    const joiningListener = vi.fn();
    h.sessions.acquire(target, joiningListener);
    expect(joiningListener).toHaveBeenCalledWith("file.txt", true);
  });

  it("lets go of a released session that cannot write and recovers its draft later", async () => {
    using h = setup();
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.state.writable = false;
    h.sessions.change(target, "draft");
    h.state.unsaved = "draft";
    release();
    expect(h.state.onWritable).toEqual([]);
    h.sessions.change(target, "retired editor contents");
    h.state.writable = true;
    h.sessions.acquire(target, h.onPendingChange);
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([[target, "draft"]]);
  });

  it("recovers a draft that a retired session gave up on when write access dropped", async () => {
    using h = setup();
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "X");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.change(target, "Y");
    release();
    h.state.writable = false;
    finishWrite();
    await vi.runAllTimersAsync();
    h.state.unsaved = "Y";
    h.sessions.acquire(target, h.onPendingChange);
    h.state.writable = true;
    for (const onWritable of h.state.onWritable) onWritable();
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([
      [target, "X"],
      [target, "Y"],
    ]);
  });

  it("stops notifying a surface's listener once it releases a shared session", async () => {
    using h = setup();
    const retiredListener = vi.fn();
    const release = h.sessions.acquire(target, retiredListener);
    h.sessions.acquire(target, h.onPendingChange);
    release();
    h.sessions.change(target, "edit");
    await vi.runAllTimersAsync();
    expect(retiredListener).not.toHaveBeenCalled();
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("requeues a draft whose retired flush failed on the live session", async () => {
    using h = setup();
    let failWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          failWrite = () => resolve(AsyncResult.failure(Cause.fail("offline")));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "draft");
    h.state.unsaved = "draft";
    release();
    h.sessions.acquire(target, h.onPendingChange);
    failWrite();
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([
      [target, "draft"],
      [target, "draft"],
    ]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("saves every open file in a folder before a rename, waiting on a write under way", async () => {
    using h = setup();
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    const inFolder = { ...target, relativePath: "src/a.ts" };
    const nested = { ...target, relativePath: "src/lib/b.ts" };
    const sibling = { ...target, relativePath: "srcx/c.ts" };
    for (const file of [inFolder, nested, sibling]) h.sessions.acquire(file, h.onPendingChange);
    h.sessions.change(inFolder, "X");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.change(inFolder, "Y");
    h.sessions.change(nested, "nested edit");
    h.sessions.change(sibling, "sibling edit");

    let move: FileSaveMove | null | undefined;
    const moving = h.sessions.move({ ...target, relativePath: "src" }).then((result) => {
      move = result;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(move).toBeUndefined();
    finishWrite();
    await moving;
    expect(move).not.toBeNull();
    expect(h.writes()).toEqual([
      [inFolder, "X"],
      [nested, "nested edit"],
      [inFolder, "Y"],
    ]);
  });

  it("keeps edits pending while unwritable and resumes them when access returns", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.state.writable = false;
    h.sessions.change(target, "pending edit");
    h.state.unsaved = "pending edit";
    await vi.runAllTimersAsync();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);

    h.state.writable = true;
    for (const onWritable of h.state.onWritable) onWritable();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "pending edit"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("skips recovery while unwritable and stops watching access after release", async () => {
    using h = setup();
    h.state.writable = false;
    h.state.unsaved = "pending draft";
    const release = h.sessions.acquire(target, h.onPendingChange);
    expect(h.onPendingChange).not.toHaveBeenCalled();
    release();
    expect(h.state.onWritable).toEqual([]);
    await vi.runAllTimersAsync();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it.each([
    { tab: "follows the file", closesMidRename: false },
    { tab: "closes mid-rename", closesMidRename: true },
  ])(
    "holds edits made during a rename and writes them at the new path when the tab $tab",
    async ({ closesMidRename }) => {
      using h = setup();
      const from = { ...target, relativePath: "src/a.ts" };
      const moved = { ...target, relativePath: "lib/a.ts" };
      const release = h.sessions.acquire(from, h.onPendingChange);
      h.sessions.change(from, "before");
      const move = await h.sessions.move({ ...target, relativePath: "src" });
      // Typed while the rename request is in flight, for longer than the save delay.
      h.sessions.change(from, "during");
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.writes()).toEqual([[from, "before"]]);

      if (closesMidRename) release();
      move?.finish("lib");
      expect(h.moveUnsaved).toHaveBeenCalledExactlyOnceWith(from, moved, "during");
      if (!closesMidRename) {
        // The tab moves to the new path: the old editor lets go and a new one opens.
        release();
        h.sessions.acquire(moved, h.onPendingChange);
      }
      await vi.runAllTimersAsync();
      expect(h.writes()).toEqual([
        [from, "before"],
        [moved, "during"],
      ]);
      expect(h.onPendingChange).toHaveBeenLastCalledWith("lib/a.ts", false);
      expect(h.state.onWritable).toHaveLength(closesMidRename ? 0 : 1);
    },
  );

  it.each([
    { tab: "stays open", closesMidRename: false },
    { tab: "closes mid-rename", closesMidRename: true },
  ])(
    "saves edits held during a failed rename at the old path when the tab $tab",
    async ({ closesMidRename }) => {
      using h = setup();
      const from = { ...target, relativePath: "src/a.ts" };
      const release = h.sessions.acquire(from, h.onPendingChange);
      const move = await h.sessions.move({ ...target, relativePath: "src" });
      h.sessions.change(from, "during");
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.persist).not.toHaveBeenCalled();

      if (closesMidRename) release();
      move?.finish(null);
      await vi.runAllTimersAsync();
      expect(h.writes()).toEqual([[from, "during"]]);
      expect(h.moveUnsaved).not.toHaveBeenCalled();
      expect(h.onPendingChange).toHaveBeenLastCalledWith("src/a.ts", false);
      expect(h.state.onWritable).toHaveLength(closesMidRename ? 0 : 1);
    },
  );

  it("waits for a write to a file opened under a folder while the folder's files saved", async () => {
    using h = setup();
    const finishWrite = new Map<string, () => void>();
    h.persist.mockImplementation(
      (_written, contents) =>
        new Promise((resolve) => {
          finishWrite.set(contents, () => resolve(AsyncResult.success(undefined)));
        }),
    );
    const open = { ...target, relativePath: "src/a.ts" };
    const opened = { ...target, relativePath: "src/b.ts" };
    h.sessions.acquire(open, h.onPendingChange);
    h.sessions.change(open, "a");

    let move: FileSaveMove | null | undefined;
    const moving = h.sessions.move({ ...target, relativePath: "src" }).then((result) => {
      move = result;
    });
    h.sessions.acquire(opened, h.onPendingChange);
    h.sessions.change(opened, "b");
    await vi.advanceTimersByTimeAsync(500);
    finishWrite.get("a")?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(move).toBeUndefined();

    finishWrite.get("b")?.();
    await moving;
    expect(move).not.toBeNull();
    expect(h.writes()).toEqual([
      [open, "a"],
      [opened, "b"],
    ]);
  });

  it("refuses a rename whose draft could not be saved and holds nothing back", async () => {
    using h = setup();
    h.persist.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("offline")));
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "draft");
    expect(await h.sessions.move(target)).toBeNull();
    h.sessions.change(target, "next");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([
      [target, "draft"],
      [target, "next"],
    ]);
  });
});
