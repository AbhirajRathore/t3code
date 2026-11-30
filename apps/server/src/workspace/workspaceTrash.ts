// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Moves files to the trash of the machine this server runs on, so a delete from the workbench can
 * be undone. Every command receives the path as an argument or an environment variable, never
 * spliced into script text.
 */

const MACOS_TRASH_COMMAND = "/usr/bin/trash";

function findOnPath(command: string): string | null {
  for (const directory of (process.env.PATH ?? "").split(NodePath.delimiter)) {
    if (!directory) continue;
    const candidate = NodePath.join(directory, command);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

/** Whether `moveToTrash` can work here. macOS and Windows always have a trash. */
export function isTrashAvailable(platform: NodeJS.Platform): boolean {
  if (platform === "darwin" || platform === "win32") return true;
  if (platform === "linux") return findOnPath("gio") !== null;
  return false;
}

function run(command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      args,
      { env: env ?? process.env, timeout: 30_000, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message, { cause: error }));
          return;
        }
        resolve();
      },
    );
  });
}

/** Moves one file or folder, given as an absolute path, to the trash. */
export async function moveToTrash(absolutePath: string, platform: NodeJS.Platform): Promise<void> {
  switch (platform) {
    case "darwin": {
      // macOS 15 ships a trash command; older systems ask Finder, which keeps "Put Back".
      if (NodeFS.existsSync(MACOS_TRASH_COMMAND)) {
        await run(MACOS_TRASH_COMMAND, [absolutePath]);
        return;
      }
      await run("/usr/bin/osascript", [
        "-e",
        "on run argv",
        "-e",
        'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)',
        "-e",
        "end run",
        absolutePath,
      ]);
      return;
    }
    case "linux": {
      const gio = findOnPath("gio");
      if (gio === null) throw new Error("No trash command (gio) on this machine.");
      await run(gio, ["trash", "--", absolutePath]);
      return;
    }
    case "win32": {
      // The path travels in an environment variable, so no quoting can turn it into script.
      const script =
        "Add-Type -AssemblyName Microsoft.VisualBasic; $p = $env:T3_TRASH_PATH; " +
        "if (Test-Path -LiteralPath $p -PathType Container) { " +
        "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') " +
        "} else { " +
        "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }";
      await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        ...process.env,
        T3_TRASH_PATH: absolutePath,
      });
      return;
    }
    default:
      throw new Error(`No trash on ${platform}.`);
  }
}
