// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * Moves files to the trash of the machine this server runs on, so a delete from the workbench can
 * be undone. Every command receives the path as an argument or an environment variable, never
 * spliced into script text.
 */

const MACOS_TRASH_COMMAND = "/usr/bin/trash";

// With FOF_NOERRORUI the Shell API fails at once (say, on a file another program holds open) and
// reports a code, where VisualBasic's FileSystem waits on an error dialog no one may answer.
// FOF_NO_CONNECTED_ELEMENTS keeps a saved page.html from taking its page_files folder along.
const WINDOWS_RECYCLE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -IgnoreWarnings -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class T3RecycleBin {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct SHFILEOPSTRUCTW {
    public IntPtr hwnd;
    public uint wFunc;
    public string pFrom;
    public string pTo;
    public ushort fFlags;
    public bool fAnyOperationsAborted;
    public IntPtr hNameMappings;
    public string lpszProgressTitle;
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHFileOperationW(ref SHFILEOPSTRUCTW operation);

  const uint FO_DELETE = 0x3;
  const ushort FOF_SILENT = 0x4;
  const ushort FOF_NOCONFIRMATION = 0x10;
  const ushort FOF_ALLOWUNDO = 0x40;
  const ushort FOF_NOCONFIRMMKDIR = 0x200;
  const ushort FOF_NOERRORUI = 0x400;
  const ushort FOF_NO_CONNECTED_ELEMENTS = 0x2000;
  const int ERROR_CANCELLED = 0x4C7;

  public static int Recycle(string path) {
    var operation = new SHFILEOPSTRUCTW {
      wFunc = FO_DELETE,
      pFrom = path + "\0\0",
      fFlags = (ushort)(FOF_ALLOWUNDO | FOF_NOERRORUI | FOF_NOCONFIRMATION | FOF_NOCONFIRMMKDIR | FOF_SILENT | FOF_NO_CONNECTED_ELEMENTS)
    };
    int code = SHFileOperationW(ref operation);
    return code == 0 && operation.fAnyOperationsAborted ? ERROR_CANCELLED : code;
  }
}
'@
$code = [T3RecycleBin]::Recycle($env:T3_TRASH_PATH)
if ($code -ne 0) {
  [Console]::Error.WriteLine(('Could not move the item to the Recycle Bin (SHFileOperation error 0x{0:X}).' -f $code))
  exit 1
}
`;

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
      // Finder's alias would follow a symbolic link and trash what it points to, maybe outside the
      // workspace. A link holds no data, so it is removed itself.
      if ((await NodeFSP.lstat(absolutePath)).isSymbolicLink()) {
        await NodeFSP.unlink(absolutePath);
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
      // An encoded command keeps the script's quotes and line breaks out of the command line.
      await run(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(WINDOWS_RECYCLE_SCRIPT, "utf16le").toString("base64"),
        ],
        { ...process.env, T3_TRASH_PATH: absolutePath },
      );
      return;
    }
    default:
      throw new Error(`No trash on ${platform}.`);
  }
}
