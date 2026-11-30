import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FileDiff, Files, GitBranch, Globe2, TerminalSquare } from "lucide-react";
import { type ReactNode, useState } from "react";

import { isElectron } from "~/env";
import { isMacPlatform } from "~/lib/utils";
import FileBrowserPanel from "../files/FileBrowserPanel";
import { Button } from "../ui/button";
import { IdeSourceControl } from "./IdeSourceControl";

export type IdeActivity = "files" | "changes" | "diff" | "terminal" | "browser";

export function IdeWorkbench(props: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly projectName: string | null;
  readonly projectId?: ProjectId;
  readonly threadId: ThreadId | null;
  readonly selectedPath: string | null;
  readonly workspaceMutationId: string | null;
  readonly onOpenFile: (relativePath: string) => void;
  readonly onAddDiff: () => void;
  readonly onToggleTerminal: () => void;
  readonly onAddBrowser: () => void;
  readonly browserAvailable: boolean;
  readonly diffAvailable: boolean;
  readonly terminalAvailable: boolean;
  readonly terminal: ReactNode;
  readonly children: ReactNode;
  readonly onStatusHost?: (node: HTMLDivElement | null, mounted: boolean) => void;
}) {
  const gt = useGT();
  const [activity, setActivity] = useState<IdeActivity>("files");
  // macOS traffic lights sit on top of the left edge. Drop the rail and file search below them.
  const windowChrome = isElectron && isMacPlatform(navigator.platform);
  const showTree = activity === "files" && props.cwd !== null && props.projectName !== null;
  const showChanges =
    activity === "changes" &&
    props.cwd !== null &&
    props.environmentId !== null &&
    props.threadId !== null;
  const activities = [
    {
      id: "files" as const,
      icon: Files,
      label: gt("Files"),
      available: props.cwd !== null,
      onClick: () => setActivity("files"),
    },
    {
      id: "changes" as const,
      icon: GitBranch,
      label: gt("Changes"),
      available: props.cwd !== null,
      onClick: () => setActivity("changes"),
    },
    {
      id: "diff" as const,
      icon: FileDiff,
      label: gt("Diff"),
      available: props.diffAvailable,
      onClick: () => {
        setActivity("diff");
        props.onAddDiff();
      },
    },
    {
      id: "terminal" as const,
      icon: TerminalSquare,
      label: gt("Terminal"),
      available: props.terminalAvailable,
      onClick: () => {
        setActivity("files");
        props.onToggleTerminal();
      },
    },
    {
      id: "browser" as const,
      icon: Globe2,
      label: gt("Browser"),
      available: props.browserAvailable,
      onClick: () => {
        setActivity("files");
        props.onAddBrowser();
      },
    },
  ];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-ide-workbench="">
      <div className="flex min-h-0 min-w-0 flex-1">
        <div
          aria-label={gt("Workbench")}
          className={
            windowChrome
              ? "flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border px-0 pt-(--workspace-topbar-height) pb-2"
              : "flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border py-2"
          }
          data-ide-activity=""
          role="toolbar"
        >
          {activities.map((item) => {
            const Icon = item.icon;
            return (
              <Button
                key={item.id}
                aria-label={item.label}
                aria-pressed={activity === item.id}
                disabled={!item.available}
                onClick={item.onClick}
                size="icon-sm"
                variant={activity === item.id ? "secondary" : "ghost"}
              >
                <Icon />
              </Button>
            );
          })}
        </div>
        {showTree &&
        props.environmentId !== null &&
        props.cwd !== null &&
        props.projectName !== null ? (
          <div className="flex w-72 shrink-0 flex-col border-r border-border" data-ide-file-tree="">
            {windowChrome ? (
              <div aria-hidden className="h-(--workspace-topbar-height) shrink-0" />
            ) : null}
            <FileBrowserPanel
              answersPanelFind={props.selectedPath === null}
              cwd={props.cwd}
              environmentId={props.environmentId}
              onOpenFile={props.onOpenFile}
              projectName={props.projectName}
              selectedPath={props.selectedPath}
              selectedPathRevealId={0}
              workspaceMutationId={props.workspaceMutationId}
            />
          </div>
        ) : null}
        {showChanges &&
        props.environmentId !== null &&
        props.cwd !== null &&
        props.threadId !== null ? (
          <div className="flex w-80 shrink-0 flex-col border-r border-border" data-ide-changes="">
            {windowChrome ? (
              <div aria-hidden className="h-(--workspace-topbar-height) shrink-0" />
            ) : null}
            <IdeSourceControl
              cwd={props.cwd}
              environmentId={props.environmentId}
              onOpenFile={props.onOpenFile}
              {...(props.projectId ? { projectId: props.projectId } : {})}
              threadId={props.threadId}
            />
          </div>
        ) : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-ide-editor="">
            {props.children}
          </div>
          <div className="flex shrink-0 flex-col" data-ide-terminal="">
            {props.terminal}
          </div>
        </div>
      </div>
      <div
        ref={(node) => props.onStatusHost?.(node, node !== null)}
        className="flex h-8 min-h-8 shrink-0 items-center overflow-x-auto border-t border-border bg-background"
        data-ide-status-bar=""
      />
    </div>
  );
}
