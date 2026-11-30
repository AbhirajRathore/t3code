// @effect-diagnostics nodeBuiltinImport:off - the macOS and Windows cases use real temp files.
import type * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { moveToTrash } from "./workspaceTrash.ts";

type ExecFile = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly env: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => void;

// Only the Windows-only case starts a real process; elsewhere commands are built and inspected.
const execFile = vi.hoisted(() => vi.fn<ExecFile>());
vi.mock("node:child_process", () => ({ execFile }));
// macOS 13 and 14 have no trash command, so moveToTrash falls back to Finder there.
const macosTrashCommand = vi.hoisted(() => ({ present: true }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFS>();
  return {
    ...actual,
    existsSync: (path: NodeFS.PathLike) =>
      path === "/usr/bin/trash" ? macosTrashCommand.present : actual.existsSync(path),
  };
});

describe("moveToTrash", () => {
  beforeEach(() => {
    execFile.mockReset();
    execFile.mockImplementation((_command, _args, _options, callback) => callback(null, "", ""));
    macosTrashCommand.present = true;
  });

  it("hands Windows the path in the environment, never in the script", async () => {
    const absolutePath = "C:\\work\\it's $(here)\\notes.md";

    await moveToTrash(absolutePath, "win32");

    const [command, args, options] = execFile.mock.calls[0] ?? [];
    expect(command).toBe("powershell.exe");
    expect(args?.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(options?.env.T3_TRASH_PATH).toBe(absolutePath);
    const script = Buffer.from(args?.[3] ?? "", "base64").toString("utf16le");
    expect(script).not.toContain(absolutePath);
  });

  it.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "moves a file to the Recycle Bin, and fails without a dialog",
    async () => {
      const native = await vi.importActual<typeof NodeChildProcess>("node:child_process");
      execFile.mockImplementation((command, args, options, callback) => {
        native.execFile(command, args, { ...options, encoding: "utf8" }, callback);
      });
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-trash-recycle-"));
      try {
        const file = NodePath.join(root, "notes.md");
        await NodeFSP.writeFile(file, "notes");

        await moveToTrash(file, "win32");

        await expect(NodeFSP.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(moveToTrash(file, "win32")).rejects.toThrow("Recycle Bin");
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!symlinksSupported)(
    "removes a symbolic link itself where Finder would trash what it points to",
    async () => {
      macosTrashCommand.present = false;
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-trash-link-"));
      try {
        const outside = NodePath.join(root, "outside");
        const link = NodePath.join(root, "workspace-link");
        await NodeFSP.mkdir(outside);
        await NodeFSP.writeFile(NodePath.join(outside, "kept.md"), "kept");
        await NodeFSP.symlink(outside, link, "dir");

        await moveToTrash(link, "darwin");

        expect(execFile).not.toHaveBeenCalled();
        await expect(NodeFSP.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await NodeFSP.readFile(NodePath.join(outside, "kept.md"), "utf8")).toBe("kept");
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("asks Finder for anything other than a link when there is no trash command", async () => {
    macosTrashCommand.present = false;
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-trash-file-"));
    try {
      const file = NodePath.join(root, "notes.md");
      await NodeFSP.writeFile(file, "notes");

      await moveToTrash(file, "darwin");

      const [command, args] = execFile.mock.calls[0] ?? [];
      expect(command).toBe("/usr/bin/osascript");
      expect(args?.at(-1)).toBe(file);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
