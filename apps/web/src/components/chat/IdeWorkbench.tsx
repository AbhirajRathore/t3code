import type { EnvironmentId, ProjectId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CircleDot,
  FileDiff,
  Files,
  GitBranch,
  Globe2,
  type LucideIcon,
  Search,
  TerminalSquare,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { isElectron } from "~/env";
import { useStableCallback } from "~/hooks/useStableCallback";
import { isMacPlatform } from "~/lib/utils";
import FileBrowserPanel from "../files/FileBrowserPanel";
import { Button } from "../ui/button";
import { IdeSearchPanel } from "./IdeSearchPanel";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { IdeSidePanel } from "./IdeSidePanel";
import { IdeSourceControl, useIdeGitSync } from "./IdeSourceControl";
import { IdeIssuesPanel, IdePullRequestsPanel } from "./IdeTrackerPanels";
import { type IdeSideActivity, nextIdeActivity, useIdeActivity } from "./ideWorkbenchActivity";
import { type IdeWorkbenchAction, subscribeIdeWorkbenchAction } from "./ideWorkbenchBus";

/** An activity-bar entry: side-bar activities switch the side bar, actions run once. */
type IdeActivityItem =
  | {
      readonly kind: "side";
      readonly id: IdeSideActivity;
      readonly icon: LucideIcon;
      readonly label: string;
      readonly available: boolean;
    }
  | {
      readonly kind: "action";
      readonly id: "diff" | "terminal" | "browser";
      readonly icon: LucideIcon;
      readonly label: string;
      readonly available: boolean;
      readonly run: () => void;
    };

export function IdeWorkbench(props: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly projectName: string | null;
  readonly projectId?: ProjectId;
  readonly threadId: ThreadId | null;
  /** The thread whose editor tabs and diff selection the side bar drives. */
  readonly threadRef: ScopedThreadRef | null;
  readonly selectedPath: string | null;
  readonly workspaceMutationId: string | null;
  readonly onOpenFile: (relativePath: string, line?: number) => void;
  readonly onAddDiff: () => void;
  readonly onToggleTerminal: () => void;
  readonly onAddBrowser: () => void;
  readonly browserAvailable: boolean;
  readonly pullRequestsAvailable: boolean;
  readonly issuesAvailable: boolean;
  /** The server can create, rename, and delete workspace entries. */
  readonly workspaceEntryChanges: boolean;
  /** Deletes go to the server machine's trash. */
  readonly workspaceTrash: boolean;
  readonly diffAvailable: boolean;
  readonly terminalAvailable: boolean;
  readonly terminal: ReactNode;
  readonly children: ReactNode;
  /** Must be stable (a state setter works): it is the status bar's ref. */
  readonly onStatusHost?: (node: HTMLDivElement | null) => void;
}) {
  const gt = useGT();
  const { onStatusHost } = props;
  const [activity, setActivity] = useIdeActivity();
  // macOS traffic lights sit on top of the left edge. Drop the rail and side bar below them.
  const windowChrome = isElectron && isMacPlatform(navigator.platform);
  const hasWorkspace = props.environmentId !== null && props.cwd !== null;

  // Bumped by each focus request so the box takes focus even when its side bar is already open.
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const [commitFocusRequest, setCommitFocusRequest] = useState(0);
  // A file whose history the Source Control graph shows instead of the branch's.
  const [historyPath, setHistoryPath] = useState<string | null>(null);
  const gitSync = useIdeGitSync({
    environmentId: props.environmentId,
    cwd: props.cwd,
    threadId: props.threadId,
    ...(props.projectId ? { projectId: props.projectId } : {}),
  });

  const handleAction = useStableCallback((action: IdeWorkbenchAction) => {
    switch (action.type) {
      case "show":
        setActivity(action.activity);
        return;
      case "focus-search":
        setActivity("search");
        setSearchFocusRequest((current) => current + 1);
        return;
      case "focus-commit":
        setActivity("scm");
        setCommitFocusRequest((current) => current + 1);
        return;
      case "git-pull":
        void gitSync.pull();
        return;
      case "git-push":
        void gitSync.push();
        return;
      case "show-file-history": {
        const path = action.path ?? props.selectedPath;
        if (path === null) return;
        setHistoryPath(path);
        setActivity("scm");
        return;
      }
      case "toggle-blame":
        // The editor tab owns blame; it listens for this itself.
        return;
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to workbench requests from shortcuts and the command palette for as long as the workbench is mounted
  useEffect(() => subscribeIdeWorkbenchAction(handleAction, { isWorkbench: true }), [handleAction]);

  const trackerScope =
    props.environmentId !== null && props.projectId !== undefined && props.threadRef !== null
      ? {
          environmentId: props.environmentId,
          projectId: props.projectId,
          threadRef: props.threadRef,
        }
      : null;

  const items: ReadonlyArray<IdeActivityItem> = [
    {
      kind: "side",
      id: "files",
      icon: Files,
      label: gt("Explorer"),
      available: props.cwd !== null,
    },
    {
      kind: "side",
      id: "search",
      icon: Search,
      label: gt("Search"),
      available: hasWorkspace,
    },
    {
      kind: "side",
      id: "scm",
      icon: GitBranch,
      label: gt("Source Control"),
      available: hasWorkspace && props.threadId !== null,
    },
    {
      kind: "side",
      id: "pullRequests",
      icon: PullRequestGlyph.pullRequest,
      label: gt("Pull Requests"),
      available: props.pullRequestsAvailable && trackerScope !== null,
    },
    {
      kind: "side",
      id: "issues",
      icon: CircleDot,
      label: gt("Issues"),
      available: props.issuesAvailable && trackerScope !== null,
    },
    {
      kind: "action",
      id: "diff",
      icon: FileDiff,
      label: gt("Diff"),
      available: props.diffAvailable,
      run: props.onAddDiff,
    },
    {
      kind: "action",
      id: "terminal",
      icon: TerminalSquare,
      label: gt("Terminal"),
      available: props.terminalAvailable,
      run: props.onToggleTerminal,
    },
    {
      kind: "action",
      id: "browser",
      icon: Globe2,
      label: gt("Browser"),
      available: props.browserAvailable,
      run: props.onAddBrowser,
    },
  ];
  const openSide = items.find(
    (item) => item.kind === "side" && item.id === activity && item.available,
  );

  const sidePanel = (() => {
    if (!openSide || props.environmentId === null || props.cwd === null) return null;
    switch (openSide.id) {
      case "files":
        return props.projectName === null ? null : (
          <IdeSidePanel dataAttribute="data-ide-file-tree" windowChrome={windowChrome}>
            <FileBrowserPanel
              answersPanelFind={props.selectedPath === null}
              cwd={props.cwd}
              {...(props.workspaceEntryChanges
                ? {
                    entryActions: {
                      threadRef: props.threadRef,
                      trashAvailable: props.workspaceTrash,
                    },
                  }
                : {})}
              environmentId={props.environmentId}
              onOpenFile={props.onOpenFile}
              projectName={props.projectName}
              selectedPath={props.selectedPath}
              selectedPathRevealId={0}
              workspaceMutationId={props.workspaceMutationId}
            />
          </IdeSidePanel>
        );
      case "search":
        return (
          <IdeSidePanel dataAttribute="data-ide-search-panel" windowChrome={windowChrome}>
            <IdeSearchPanel
              cwd={props.cwd}
              environmentId={props.environmentId}
              focusRequest={searchFocusRequest}
              onOpenMatch={props.onOpenFile}
            />
          </IdeSidePanel>
        );
      case "scm":
        return props.threadId === null ? null : (
          <IdeSidePanel dataAttribute="data-ide-changes" windowChrome={windowChrome}>
            <IdeSourceControl
              commitFocusRequest={commitFocusRequest}
              historyPath={historyPath}
              onClearHistoryPath={() => setHistoryPath(null)}
              cwd={props.cwd}
              environmentId={props.environmentId}
              onOpenFile={props.onOpenFile}
              {...(props.projectId ? { projectId: props.projectId } : {})}
              threadId={props.threadId}
              threadRef={props.threadRef}
            />
          </IdeSidePanel>
        );
      case "pullRequests":
        return trackerScope === null ? null : (
          <IdeSidePanel dataAttribute="data-ide-pull-requests-panel" windowChrome={windowChrome}>
            <IdePullRequestsPanel {...trackerScope} />
          </IdeSidePanel>
        );
      case "issues":
        return trackerScope === null ? null : (
          <IdeSidePanel dataAttribute="data-ide-issues-panel" windowChrome={windowChrome}>
            <IdeIssuesPanel {...trackerScope} />
          </IdeSidePanel>
        );
    }
  })();

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-ide-workbench="">
      <div className="flex min-h-0 min-w-0 flex-1">
        <div
          aria-label={gt("Workbench")}
          aria-orientation="vertical"
          className={
            windowChrome
              ? "flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border px-0 pt-(--workspace-topbar-height) pb-2"
              : "flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border py-2"
          }
          data-ide-activity=""
          role="toolbar"
        >
          {items.map((item) => {
            const Icon = item.icon;
            const pressed = item.kind === "side" && openSide?.id === item.id;
            return (
              <Button
                key={item.id}
                aria-label={item.label}
                {...(item.kind === "side" ? { "aria-pressed": pressed } : {})}
                data-ide-activity-item={item.id}
                disabled={!item.available}
                onClick={() => {
                  if (item.kind === "action") {
                    item.run();
                    return;
                  }
                  // Opening Search puts the cursor in its box, as VS Code does.
                  if (item.id === "search" && openSide?.id !== "search") {
                    setSearchFocusRequest((current) => current + 1);
                  }
                  setActivity((current) => nextIdeActivity(current, item.id));
                }}
                size="icon-sm"
                title={item.label}
                variant={pressed ? "secondary" : "ghost"}
              >
                <Icon />
              </Button>
            );
          })}
        </div>
        {sidePanel}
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
        ref={onStatusHost}
        className="flex h-8 min-h-8 shrink-0 items-center overflow-x-auto border-t border-border bg-background"
        data-ide-status-bar=""
      />
    </div>
  );
}
