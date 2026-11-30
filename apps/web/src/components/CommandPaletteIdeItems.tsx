import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CircleDotIcon,
  FilesIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  UserRoundSearchIcon,
  SearchIcon,
} from "lucide-react";

import { type CommandPaletteActionItem, ITEM_ICON_CLASS } from "./CommandPalette.logic";
import { dispatchIdeWorkbenchAction, isIdeWorkbenchMounted } from "./chat/ideWorkbenchBus";
import { PullRequestGlyph } from "./pullRequest/pullRequestIcons";

/** Palette commands that drive the IDE workbench. Empty while no workbench is mounted. */
export function useCommandPaletteIdeItems(): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  // The palette renders when it opens, and the layout does not change while it is open.
  if (!isIdeWorkbenchMounted()) return [];

  const item = (
    value: string,
    title: string,
    searchTerms: ReadonlyArray<string>,
    icon: CommandPaletteActionItem["icon"],
    run: () => void,
  ): CommandPaletteActionItem => ({
    kind: "action",
    value: `action:ide:${value}`,
    title,
    searchTerms,
    icon,
    run: async () => run(),
  });

  return [
    item(
      "show-explorer",
      gt("View: Show Explorer"),
      ["explorer", "files", "file tree", "side bar", "workbench"],
      <FilesIcon className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "show", activity: "files" }),
    ),
    item(
      "show-search",
      gt("View: Show Search"),
      ["search", "find in files", "side bar", "workbench"],
      <SearchIcon className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "focus-search" }),
    ),
    item(
      "show-scm",
      gt("View: Show Source Control"),
      ["source control", "git", "changes", "scm", "side bar", "workbench"],
      <GitBranchIcon className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "show", activity: "scm" }),
    ),
    item(
      "show-pull-requests",
      gt("View: Show Pull Requests"),
      ["pull requests", "prs", "review", "side bar", "workbench"],
      <PullRequestGlyph.pullRequest className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "show", activity: "pullRequests" }),
    ),
    item(
      "show-issues",
      gt("View: Show Issues"),
      ["issues", "tickets", "bugs", "side bar", "workbench"],
      <CircleDotIcon className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "show", activity: "issues" }),
    ),
    item(
      "git-commit",
      gt("Git: Commit"),
      ["git", "commit", "message", "source control"],
      <GitCommitHorizontalIcon className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "focus-commit" }),
    ),
    item(
      "file-history",
      gt("Git: Open file history"),
      ["git", "history", "log", "file history", "timeline"],
      <HistoryIcon className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "show-file-history" }),
    ),
    item(
      "toggle-blame",
      gt("Git: Toggle blame"),
      ["git", "blame", "annotate", "who changed", "author"],
      <UserRoundSearchIcon className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "toggle-blame" }),
    ),
    item(
      "git-pull",
      gt("Git: Pull"),
      ["git", "pull", "sync", "fetch", "source control"],
      <ArrowDownIcon className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "git-pull" }),
    ),
    item(
      "git-push",
      gt("Git: Push"),
      ["git", "push", "sync", "publish", "source control"],
      <ArrowUpIcon className={ITEM_ICON_CLASS} />,
      () => dispatchIdeWorkbenchAction({ type: "git-push" }),
    ),
  ];
}
