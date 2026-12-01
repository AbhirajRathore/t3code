import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  IssueTrackerKind,
  SourceControlProviderKind,
  type GitRunStackedActionInput,
  type IssueListEntry,
  type IssueListInput,
  type ProjectCreateEntryInput,
  type ProjectDeleteEntriesInput,
  type ProjectEntry,
  type ProjectListEntriesInput,
  type ProjectRenameEntryInput,
  type ProjectReadFileInput,
  type ReviewBlameInput,
  type ReviewBranchCommitsInput,
  type VcsOperationInput,
  type VcsResolveConflictInput,
  type VcsStatusLocalResult,
  type PullRequestListEntry,
  type PullRequestListInput,
  type ProjectContentMatch,
  type ProjectSearchContentsInput,
  type VcsPullInput,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily and its first transform is slow; import it up front.
import "~/components/ChatView";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "~/diffPanelStore";
import { writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { installCommandPaletteCommands } from "~/shortcuts/commandPaletteCommands";
import {
  DEFAULT_WORKSPACE_LAYOUT_MODE,
  WORKSPACE_LAYOUT_STORAGE_KEY,
  WorkspaceLayoutMode,
} from "~/workspaceLayoutMode";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  answerVcsLocalStatus,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { IDE_ACTIVITY_STORAGE_KEY, type IdeSideActivity } from "./ideWorkbenchActivity";

// The socket is the only fake layer.
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

/** Renders the app on one thread in IDE layout, and restores the layout settings on dispose. */
async function renderIdeWorkbench(
  threadId: string,
  activity: IdeSideActivity = "files",
  threadOverrides: Partial<FakeThread> = {},
  options: { readonly styled?: boolean } = {},
) {
  await page.viewport(1280, 800);
  localStorage.setItem(IDE_ACTIVITY_STORAGE_KEY, JSON.stringify(activity));
  // Real layout, for the file tree, which draws only the rows that fit its height.
  const style = document.createElement("style");
  if (options.styled) {
    style.textContent = stylesheet;
    document.head.append(style);
  }
  writeLocalStorageValue(
    WORKSPACE_LAYOUT_STORAGE_KEY,
    "ide",
    DEFAULT_WORKSPACE_LAYOUT_MODE,
    WorkspaceLayoutMode,
  );
  // Its own checkout, so git status and history subscriptions are not an earlier test's.
  const thread: FakeThread = {
    ...threadWithHistory(threadId, 1),
    worktreePath: `/workspace/${threadId}`,
    ...threadOverrides,
  };
  const environment = installFakeEnvironment([thread]);
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // App startup installs the palette shortcuts; rendering AppRoot alone does not.
  const uninstallShortcuts = installCommandPaletteCommands(router);
  const app = await render(<AppRoot router={router} />, { router: false });
  await vi.waitFor(() => expect(document.querySelector("[data-ide-workbench]")).toBeTruthy(), {
    timeout: 5_000,
  });
  return {
    threadRef: scopeThreadRef(ENVIRONMENT_ID, thread.id),
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      style.remove();
      uninstallShortcuts();
      platform.mockRestore();
      environment[Symbol.dispose]();
      writeLocalStorageValue(
        WORKSPACE_LAYOUT_STORAGE_KEY,
        DEFAULT_WORKSPACE_LAYOUT_MODE,
        DEFAULT_WORKSPACE_LAYOUT_MODE,
        WorkspaceLayoutMode,
      );
      localStorage.removeItem(IDE_ACTIVITY_STORAGE_KEY);
    },
  };
}

const match = (path: string, lineNumber: number, lineContent: string): ProjectContentMatch => {
  const start = lineContent.indexOf("needle");
  return { path, lineNumber, lineContent, matchRanges: [{ start, end: start + 6 }] };
};

// First in the file: the environment's issues capability comes from the first connection's
// server config, and only this test's thread turns it on.
it("lists the project's pull requests and issues and opens one as an editor tab", async () => {
  const pullRequest: PullRequestListEntry = {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: PROJECT_ID,
    projectTitle: "render",
    repository: "example/render",
    number: 7,
    title: "Teach the workbench about pull requests",
    url: "https://github.com/example/render/pull/7",
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: "feat/prs",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 3,
    deletions: 1,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-02T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
  };
  const issue: IssueListEntry = {
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "example/render",
    key: "12",
    displayKey: "#12",
    title: "Side bar forgets its width",
    url: "https://github.com/example/render/issues/12",
    author: null,
    state: { category: "open", name: "Open" },
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-02T00:00:00Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: PROJECT_ID,
    projectTitle: "render",
  };
  const prQueries: PullRequestListInput[] = [];
  using _prs = answerRpc(WS_METHODS.pullRequestsList, (input: PullRequestListInput) => {
    prQueries.push(input);
    return Effect.succeed({
      viewers: {},
      providers: [],
      entries: [pullRequest],
      errors: [],
      truncated: false,
      nextCursors: {},
    });
  });
  const issueQueries: IssueListInput[] = [];
  using _issues = answerRpc(WS_METHODS.issuesList, (input: IssueListInput) => {
    issueQueries.push(input);
    return Effect.succeed({
      viewers: {},
      trackers: [],
      entries: [issue],
      errors: [],
      nextCursors: {},
    });
  });
  // A thread with a linked issue turns the environment's issues capability on.
  await using workbench = await renderIdeWorkbench("thread-ide-trackers", "pullRequests", {
    issues: [
      {
        projectId: PROJECT_ID,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "example/render",
        key: "12",
        url: issue.url,
        source: "manual",
        linkedAt: "2026-01-01T00:00:00.000Z",
        displayKey: "#12",
        title: issue.title,
      },
    ],
  });

  await page.getByText(pullRequest.title).click();
  expect(prQueries[0]).toMatchObject({ state: "open", projectId: PROJECT_ID });
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, workbench.threadRef)
        .surfaces,
    ).toContainEqual(expect.objectContaining({ kind: "pull-request", number: 7 })),
  );

  await page
    .getByRole("toolbar", { name: "Workbench" })
    .getByRole("button", { name: "Issues", exact: true })
    .click();
  await page.getByText(issue.title).click();
  expect(issueQueries[0]).toMatchObject({ state: "open", projectId: PROJECT_ID });
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, workbench.threadRef)
        .surfaces,
    ).toContainEqual(expect.objectContaining({ kind: "issue", key: "12" })),
  );
});

it("searches the project from the Search side bar and opens a match at its line", async () => {
  const searches: ProjectSearchContentsInput[] = [];
  using _search = answerRpc(
    WS_METHODS.projectsSearchContents,
    (input: ProjectSearchContentsInput) => {
      searches.push(input);
      return Effect.succeed({
        matches: [
          match("src/app.ts", 12, "const needle = 1;"),
          match("src/app.ts", 20, "return needle + 1;"),
          match("README.md", 3, "Find the needle here."),
        ],
        truncated: false,
      });
    },
  );
  await using workbench = await renderIdeWorkbench("thread-ide-search");

  // The search shortcut opens the Search side bar and focuses its box, not the palette dialog.
  await userEvent.keyboard("{Meta>}{Shift>}f{/Shift}{/Meta}");
  const box = page.getByRole("textbox", { name: "Search in files" });
  await expect.element(box).toHaveFocus();
  expect(document.querySelector("[data-testid=project-content-search]")).toBeNull();

  await box.fill("needle");
  await page.getByRole("button", { name: "Match case" }).click();
  await vi.waitFor(() => {
    expect(searches.at(-1)).toMatchObject({ query: "needle", caseSensitive: true });
    expect(document.querySelectorAll("[data-ide-search-match]")).toHaveLength(3);
  });
  await expect.element(page.getByText("3 results in 2 files")).toBeVisible();

  // Collapsing a file hides its matches.
  await page
    .getByRole("treeitem")
    .filter({ hasText: "README.md" })
    .getByRole("button")
    .first()
    .click();
  await vi.waitFor(() =>
    expect(document.querySelectorAll("[data-ide-search-match]")).toHaveLength(2),
  );

  await page.getByRole("button", { name: /return needle \+ 1;/ }).click();
  await vi.waitFor(() => {
    const surface = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      workbench.threadRef,
    ).surfaces.find((candidate) => candidate.kind === "file");
    expect(surface).toMatchObject({ relativePath: "src/app.ts", revealLine: 20 });
  });
});

it("keeps the search match picked with the arrow keys drawn and on screen", async () => {
  // Ten matches in each of 30 files: more than the rows drawn at first.
  using _search = answerRpc(WS_METHODS.projectsSearchContents, () =>
    Effect.succeed({
      matches: Array.from({ length: 300 }, (_, index) =>
        match(
          `src/file${String(Math.floor(index / 10)).padStart(2, "0")}.ts`,
          (index % 10) + 1,
          `const needle${index + 1} = 0;`,
        ),
      ),
      truncated: false,
    }),
  );
  // Styled, so the results list scrolls inside its own viewport.
  await using workbench = await renderIdeWorkbench(
    "thread-ide-search-keys",
    "search",
    {},
    {
      styled: true,
    },
  );
  const selectedRow = () => {
    const row = document.querySelector<HTMLElement>("[data-ide-search-match].bg-accent");
    if (!row) throw new Error("No selected match row");
    return row;
  };
  const isInView = (row: HTMLElement) => {
    const viewport = row.closest('[data-slot="scroll-area-viewport"]')!.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    return rect.top >= viewport.top && rect.bottom <= viewport.bottom;
  };
  const openedFile = () => {
    const state = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      workbench.threadRef,
    );
    return state.surfaces.find((surface) => surface.id === state.activeSurfaceId);
  };

  const box = page.getByRole("textbox", { name: "Search in files" });
  await box.fill("needle");
  await expect.element(page.getByText("300 results in 30 files")).toBeVisible();

  // Up from the first match wraps to the last one, past the rows drawn at first.
  await userEvent.click(box);
  await userEvent.keyboard("{ArrowUp}");
  await vi.waitFor(() => expect(selectedRow().textContent).toContain("needle300 ="));
  await vi.waitFor(() => expect(isInView(selectedRow())).toBe(true));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(openedFile()).toMatchObject({ relativePath: "src/file29.ts", revealLine: 10 }),
  );

  // Moving into a collapsed file opens it.
  await page.getByRole("button", { name: "Collapse all" }).click();
  expect(document.querySelector("[data-ide-search-match]")).toBeNull();
  await userEvent.click(box);
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(selectedRow().textContent).toContain("needle1 ="));
  await vi.waitFor(() => expect(isInView(selectedRow())).toBe(true));

  // Enter on a selection hidden in a collapsed file shows it instead of opening it.
  await page.getByRole("button", { name: "Collapse all" }).click();
  await userEvent.click(box);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(selectedRow().textContent).toContain("needle1 ="));
  expect(openedFile()).toMatchObject({ relativePath: "src/file29.ts" });
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(openedFile()).toMatchObject({ relativePath: "src/file00.ts", revealLine: 1 }),
  );
});

/** Answers the git status subscription with one snapshot, then stays open. */
function answerVcsStatus(input: {
  readonly files: ReadonlyArray<string>;
  readonly aheadCount: number;
  readonly behindCount: number;
}): Disposable {
  return answerRpc(WS_METHODS.subscribeVcsStatus, () =>
    Stream.concat(
      Stream.make({
        _tag: "snapshot" as const,
        local: {
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: "feature",
          hasWorkingTreeChanges: input.files.length > 0,
          workingTree: {
            files: input.files.map((path) => ({ path, insertions: 2, deletions: 1 })),
            insertions: input.files.length * 2,
            deletions: input.files.length,
          },
        },
        remote: {
          hasUpstream: true,
          aheadCount: input.aheadCount,
          behindCount: input.behindCount,
          pr: null,
        },
      }),
      Stream.never,
    ),
  );
}

it("commits only the checked files and opens a change's diff at that file", async () => {
  using _status = answerVcsStatus({
    files: ["src/a.ts", "src/b.ts", "src/c.ts"],
    aheadCount: 0,
    behindCount: 0,
  });
  const actions: GitRunStackedActionInput[] = [];
  using _action = answerRpc(WS_METHODS.gitRunStackedAction, (input: GitRunStackedActionInput) => {
    actions.push(input);
    return Stream.never;
  });
  await using workbench = await renderIdeWorkbench("thread-ide-commit", "scm");

  await expect.element(page.getByRole("checkbox", { name: "Include src/b.ts" })).toBeVisible();
  await page.getByRole("checkbox", { name: "Include src/b.ts" }).click();
  await expect.element(page.getByText("2 of 3 files")).toBeVisible();
  await page.getByRole("textbox", { name: "Commit message" }).fill("Add a and c");
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  await vi.waitFor(() =>
    expect(actions).toEqual([
      expect.objectContaining({
        action: "commit",
        commitMessage: "Add a and c",
        filePaths: ["src/a.ts", "src/c.ts"],
      }),
    ]),
  );

  // Clicking a change shows the uncommitted diff scrolled to that file.
  await page.getByRole("button", { name: /^src\/c\.ts/ }).click();
  await vi.waitFor(() => {
    expect(
      selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, workbench.threadRef),
    ).toMatchObject({ kind: "unstaged", filePath: "src/c.ts" });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, workbench.threadRef)
        .activeSurfaceId,
    ).toBe("diff");
  });
});

it("pulls and pushes from the Source Control header and opens a commit from the graph", async () => {
  using _status = answerVcsStatus({ files: [], aheadCount: 2, behindCount: 1 });
  const pulls: VcsPullInput[] = [];
  using _pull = answerRpc(WS_METHODS.vcsPull, (input: VcsPullInput) => {
    pulls.push(input);
    return Effect.never;
  });
  const actions: GitRunStackedActionInput[] = [];
  using _action = answerRpc(WS_METHODS.gitRunStackedAction, (input: GitRunStackedActionInput) => {
    actions.push(input);
    return Stream.never;
  });
  using _commits = answerRpc(WS_METHODS.reviewGetBranchCommits, () =>
    Effect.succeed({
      commits: [
        {
          sha: "b".repeat(40),
          subject: "Second commit",
          committedAt: "2026-11-30T10:00:00Z",
          parents: ["a".repeat(40)],
          decorations: ["HEAD -> feature"],
        },
        {
          sha: "a".repeat(40),
          subject: "First commit",
          committedAt: "2026-11-29T10:00:00Z",
          parents: [],
          decorations: [],
        },
      ],
      truncated: false,
    }),
  );
  await using workbench = await renderIdeWorkbench("thread-ide-sync", "scm");

  const pull = page.getByRole("button", { name: "Pull", exact: true });
  await expect.element(pull).toHaveTextContent("1");
  await expect
    .element(page.getByRole("button", { name: "Push", exact: true }))
    .toHaveTextContent("2");
  await pull.click();
  await vi.waitFor(() => expect(pulls).toHaveLength(1));

  await page.getByRole("button", { name: /First commit/ }).click();
  await vi.waitFor(() =>
    expect(
      selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, workbench.threadRef),
    ).toMatchObject({ kind: "commit", sha: "a".repeat(40) }),
  );
  expect(actions).toEqual([]);
});

it("drives the workbench from the command palette", async () => {
  using _status = answerVcsStatus({ files: [], aheadCount: 1, behindCount: 0 });
  const actions: GitRunStackedActionInput[] = [];
  using _action = answerRpc(WS_METHODS.gitRunStackedAction, (input: GitRunStackedActionInput) => {
    actions.push(input);
    return Stream.never;
  });
  await using _workbench = await renderIdeWorkbench("thread-ide-palette");

  const runPaletteCommand = async (title: string) => {
    await userEvent.keyboard("{Meta>}k{/Meta}");
    const input = page.getByRole("combobox").first();
    await input.fill(title);
    await page.getByRole("option", { name: title }).click();
  };

  await runPaletteCommand("View: Show Source Control");
  await vi.waitFor(() => expect(document.querySelector("[data-ide-changes]")).toBeTruthy());

  await runPaletteCommand("Git: Push");
  await vi.waitFor(() => expect(actions).toEqual([expect.objectContaining({ action: "push" })]));

  await runPaletteCommand("Git: Commit");
  await expect.element(page.getByRole("textbox", { name: "Commit message" })).toHaveFocus();
});

/** A file tree row, which lives in the tree's shadow root where text locators do not reach. */
async function treeRow(path: string): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const tree = document.querySelector("[data-ide-file-tree]");
    const host = [...(tree?.querySelectorAll("*") ?? [])].find((element) => element.shadowRoot);
    const row = host?.shadowRoot?.querySelector<HTMLElement>(
      `[data-item-path="${CSS.escape(path)}"]`,
    );
    if (!row) throw new Error(`No tree row for ${path}`);
    return row;
  });
}

it("creates, renames, and deletes files from the explorer", async () => {
  let files: ProjectEntry[] = [
    { path: "README.md", kind: "file" },
    { path: "notes.md", kind: "file" },
  ];
  using _list = answerRpc(WS_METHODS.projectsListEntries, (input: ProjectListEntriesInput) =>
    Effect.succeed({
      entries: files.filter((entry) =>
        input.directoryPath
          ? entry.path.startsWith(`${input.directoryPath}/`)
          : !entry.path.includes("/"),
      ),
      truncated: false,
    }),
  );
  const created: ProjectCreateEntryInput[] = [];
  using _create = answerRpc(WS_METHODS.projectsCreateEntry, (input: ProjectCreateEntryInput) => {
    created.push(input);
    files = [...files, { path: input.relativePath, kind: input.kind }];
    return Effect.succeed({ relativePath: input.relativePath });
  });
  const renamed: ProjectRenameEntryInput[] = [];
  using _rename = answerRpc(WS_METHODS.projectsRenameEntry, (input: ProjectRenameEntryInput) => {
    renamed.push(input);
    files = files.map((entry) =>
      entry.path === input.fromPath ? { ...entry, path: input.toPath } : entry,
    );
    return Effect.succeed({ relativePath: input.toPath });
  });
  const deleted: ProjectDeleteEntriesInput[] = [];
  using _delete = answerRpc(
    WS_METHODS.projectsDeleteEntries,
    (input: ProjectDeleteEntriesInput) => {
      deleted.push(input);
      files = files.filter((entry) => !input.paths.includes(entry.path));
      return Effect.succeed({ deleted: input.paths, mode: input.mode });
    },
  );
  await using workbench = await renderIdeWorkbench(
    "thread-ide-explorer",
    "files",
    {},
    {
      styled: true,
    },
  );

  await page.getByRole("button", { name: "New file", exact: true }).click();
  await page.getByRole("textbox", { name: "File name" }).fill("src/app.ts");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(created).toEqual([
      expect.objectContaining({ relativePath: "src/app.ts", kind: "file" }),
    ]),
  );
  // A new file opens in the editor.
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, workbench.threadRef)
        .surfaces,
    ).toContainEqual(expect.objectContaining({ kind: "file", relativePath: "src/app.ts" })),
  );

  // F2 renames the selected row in place, and its open tab follows.
  await userEvent.click(await treeRow("notes.md"));
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, workbench.threadRef)
        .surfaces,
    ).toContainEqual(expect.objectContaining({ kind: "file", relativePath: "notes.md" })),
  );
  await userEvent.keyboard("{F2}");
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}todo.md{Enter}");
  await vi.waitFor(() =>
    expect(renamed).toEqual([expect.objectContaining({ fromPath: "notes.md", toPath: "todo.md" })]),
  );
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, workbench.threadRef)
        .surfaces,
    ).toContainEqual(expect.objectContaining({ kind: "file", relativePath: "todo.md" })),
  );

  // Delete asks first, then moves the row to the trash and closes its tab.
  await userEvent.click(await treeRow("todo.md"));
  await userEvent.keyboard("{Delete}");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Move "todo.md" to the trash?',
    ),
  );
  expect(deleted).toEqual([]);
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await vi.waitFor(() =>
    expect(deleted).toEqual([expect.objectContaining({ paths: ["todo.md"], mode: "trash" })]),
  );
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, workbench.threadRef)
        .surfaces,
    ).not.toContainEqual(expect.objectContaining({ kind: "file", relativePath: "todo.md" })),
  );
});

const conflictedStatus = (conflicted: boolean): VcsStatusLocalResult => ({
  isRepo: true,
  hasPrimaryRemote: false,
  isDefaultRef: false,
  refName: "main",
  hasWorkingTreeChanges: true,
  workingTree: {
    files: [
      { path: "shared.txt", insertions: 1, deletions: 1, ...(conflicted ? { conflicted } : {}) },
    ],
    insertions: 1,
    deletions: 1,
    operation: "merge",
  },
});

it("resolves a merge conflict in its tab, then continues the merge", async () => {
  using status = answerVcsLocalStatus(conflictedStatus(true));
  using _read = answerRpc(WS_METHODS.vcsReadConflict, () =>
    Effect.succeed({
      path: "shared.txt",
      base: "base\n",
      ours: "main\n",
      theirs: "feature\n",
      current: "<<<<<<< HEAD\nmain\n=======\nfeature\n>>>>>>> feature\n",
      unreadable: false,
    }),
  );
  const resolutions: VcsResolveConflictInput[] = [];
  using _resolve = answerRpc(WS_METHODS.vcsResolveConflict, (input: VcsResolveConflictInput) => {
    resolutions.push(input);
    return Effect.succeed({ path: input.path });
  });
  await using workbench = await renderIdeWorkbench("thread-ide-conflict", "scm");

  await expect.element(page.getByText("Merge in progress")).toBeVisible();
  const continueButton = page.getByRole("button", { name: "Continue", exact: true });
  await expect.element(continueButton).toBeDisabled();
  // Committing is replaced by Continue while the merge is open.
  expect(document.querySelector("[data-ide-source-control] form")?.hasAttribute("hidden")).toBe(
    true,
  );

  await userEvent.click(
    await vi.waitFor(() => {
      const button = document.querySelector<HTMLElement>('[data-ide-conflict="shared.txt"]');
      if (!button) throw new Error("No conflicted file row");
      return button;
    }),
  );
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, workbench.threadRef)
        .surfaces,
    ).toContainEqual(expect.objectContaining({ kind: "conflict", path: "shared.txt" })),
  );
  const markResolved = page.getByRole("button", { name: "Mark resolved", exact: true });
  await expect.element(markResolved).toBeDisabled();
  await page.getByRole("button", { name: "Accept both", exact: true }).click();
  await markResolved.click();
  await vi.waitFor(() =>
    expect(resolutions).toEqual([
      {
        cwd: expect.any(String),
        path: "shared.txt",
        resolution: { _tag: "contents", contents: "main\nfeature\n" },
      },
    ]),
  );
  // A resolved file's tab closes.
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, workbench.threadRef)
        .surfaces,
    ).not.toContainEqual(expect.objectContaining({ kind: "conflict" })),
  );

  // Once the server reports the file resolved, Continue becomes available.
  await status.update(conflictedStatus(false));
  await expect.element(continueButton).toBeEnabled();
});

it("continues a merge with no conflicts left, and asks before aborting", async () => {
  using _status = answerVcsLocalStatus(conflictedStatus(false));
  const continued: VcsOperationInput[] = [];
  using _continue = answerRpc(WS_METHODS.vcsContinueOperation, (input: VcsOperationInput) => {
    continued.push(input);
    return Effect.succeed({ operation: "merge", finished: true });
  });
  const aborted: VcsOperationInput[] = [];
  using _abort = answerRpc(WS_METHODS.vcsAbortOperation, (input: VcsOperationInput) => {
    aborted.push(input);
    return Effect.succeed({ operation: "merge", finished: true });
  });
  // Styled, so the confirmation dialog settles where its buttons can be clicked.
  await using _workbench = await renderIdeWorkbench(
    "thread-ide-continue",
    "scm",
    {},
    {
      styled: true,
    },
  );

  await page.getByRole("button", { name: "Abort", exact: true }).click();
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Abort the merge?",
    ),
  );
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(aborted).toEqual([]);

  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await vi.waitFor(() => expect(continued).toHaveLength(1));
});

/** Opens shared.txt's resolver tab from its Source Control row. */
async function openConflictTab() {
  await userEvent.click(
    await vi.waitFor(() => {
      const button = document.querySelector<HTMLElement>('[data-ide-conflict="shared.txt"]');
      if (!button) throw new Error("No conflicted file row");
      return button;
    }),
  );
}

it("keeps either side, or deletes the file, when the conflicted working file is missing", async () => {
  using _status = answerVcsLocalStatus(conflictedStatus(true));
  using _read = answerRpc(WS_METHODS.vcsReadConflict, () =>
    Effect.succeed({
      path: "shared.txt",
      base: "base\n",
      ours: "main\n",
      theirs: "feature\n",
      current: null,
      unreadable: false,
    }),
  );
  const resolutions: VcsResolveConflictInput[] = [];
  using _resolve = answerRpc(WS_METHODS.vcsResolveConflict, (input: VcsResolveConflictInput) => {
    resolutions.push(input);
    return Effect.succeed({ path: input.path });
  });
  await using _workbench = await renderIdeWorkbench("thread-ide-conflict-missing", "scm");

  await openConflictTab();
  await expect
    .element(page.getByText("The working copy of this file is missing or could not be read."))
    .toBeVisible();
  // An empty result would write a 0-byte file over both sides.
  await expect
    .element(page.getByRole("button", { name: "Mark resolved", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Keep current", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Delete file", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Keep incoming", exact: true }).click();
  await vi.waitFor(() =>
    expect(resolutions).toEqual([
      {
        cwd: expect.any(String),
        path: "shared.txt",
        resolution: { _tag: "contents", contents: "feature\n" },
      },
    ]),
  );
});

it("keeps a CRLF file's line endings when the result is edited", async () => {
  using _status = answerVcsLocalStatus(conflictedStatus(true));
  using _read = answerRpc(WS_METHODS.vcsReadConflict, () =>
    Effect.succeed({
      path: "shared.txt",
      base: "base\r\n",
      ours: "main\r\n",
      theirs: "feature\r\n",
      current: "<<<<<<< HEAD\r\nmain\r\n=======\r\nfeature\r\n>>>>>>> feature\r\n",
      unreadable: false,
    }),
  );
  const resolutions: VcsResolveConflictInput[] = [];
  using _resolve = answerRpc(WS_METHODS.vcsResolveConflict, (input: VcsResolveConflictInput) => {
    resolutions.push(input);
    return Effect.succeed({ path: input.path });
  });
  await using _workbench = await renderIdeWorkbench("thread-ide-conflict-crlf", "scm");

  await openConflictTab();
  // The textarea hands this back with LF line endings.
  await page.getByRole("textbox", { name: "Resolved file" }).fill("main\r\nedited\r\n");
  await page.getByRole("button", { name: "Mark resolved", exact: true }).click();
  await vi.waitFor(() =>
    expect(resolutions).toEqual([
      {
        cwd: expect.any(String),
        path: "shared.txt",
        resolution: { _tag: "contents", contents: "main\r\nedited\r\n" },
      },
    ]),
  );
});

it("blames the open file and opens a commit at the file's name in it, and pages a file's history", async () => {
  using _status = answerVcsStatus({ files: [], aheadCount: 0, behindCount: 0 });
  using _read = answerRpc(WS_METHODS.projectsReadFile, (input: ProjectReadFileInput) =>
    Effect.succeed({
      relativePath: input.relativePath,
      contents: "first\nsecond\nthird\n",
      byteLength: 19,
      truncated: false,
    }),
  );
  const sha = "c".repeat(40);
  const blames: ReviewBlameInput[] = [];
  using _blame = answerRpc(WS_METHODS.reviewGetBlame, (input: ReviewBlameInput) => {
    blames.push(input);
    return Effect.succeed({
      ranges: [
        { startLine: 1, lineCount: 2, sha },
        { startLine: 3, lineCount: 1, sha: "0".repeat(40) },
      ],
      commits: [
        {
          sha,
          author: "Ada",
          authorTime: "2026-11-01T00:00:00Z",
          summary: "Write lines",
          uncommitted: false,
          // The project sits below the repository root, and the file had another name then.
          path: "apps/web/old-notes.md",
        },
        {
          sha: "0".repeat(40),
          author: "Not Committed Yet",
          authorTime: "",
          summary: "",
          uncommitted: true,
        },
      ],
      truncated: false,
    });
  });
  const olderSha = "d".repeat(40);
  const histories: ReviewBranchCommitsInput[] = [];
  using _history = answerRpc(
    WS_METHODS.reviewGetBranchCommits,
    (input: ReviewBranchCommitsInput) => {
      histories.push(input);
      if (!input.path) return Effect.succeed({ commits: [], truncated: false });
      // A first page cut short of a full page; the next one starts after its one commit.
      return Effect.succeed(
        input.skip === undefined
          ? {
              commits: [
                {
                  sha,
                  subject: "Write lines",
                  committedAt: "2026-11-01T00:00:00Z",
                  parents: [],
                  decorations: [],
                  path: "apps/web/notes.md",
                },
              ],
              truncated: true,
            }
          : {
              commits:
                input.skip === 1
                  ? [
                      {
                        sha: olderSha,
                        subject: "Start notes",
                        committedAt: "2026-10-01T00:00:00Z",
                        parents: [],
                        decorations: [],
                        path: "apps/web/old-notes.md",
                      },
                    ]
                  : [],
              truncated: false,
            },
      );
    },
  );
  await using workbench = await renderIdeWorkbench("thread-ide-blame");
  useRightPanelStore.getState().openFile(workbench.threadRef, "notes.md");

  await page.getByRole("button", { name: "Show blame", exact: true }).click();
  await vi.waitFor(() => expect(blames).toEqual([expect.objectContaining({ path: "notes.md" })]));
  await expect.element(page.getByText("Not committed yet")).toBeVisible();
  await page.getByRole("button", { name: /Ada · .* · Write lines/ }).click();
  await vi.waitFor(() =>
    expect(
      selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, workbench.threadRef),
    ).toMatchObject({ kind: "commit", sha, filePath: "apps/web/old-notes.md" }),
  );

  // The palette's file history opens the open file's commits in Source Control.
  useRightPanelStore.getState().openFile(workbench.threadRef, "notes.md");
  await userEvent.keyboard("{Meta>}k{/Meta}");
  await page.getByRole("combobox").first().fill("Git: Open file history");
  await page.getByRole("option", { name: "Git: Open file history" }).click();
  await expect.element(page.getByText("History: notes.md")).toBeVisible();
  await vi.waitFor(() =>
    expect(histories).toContainEqual(
      expect.objectContaining({ scope: "history", path: "notes.md" }),
    ),
  );
  await userEvent.click(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[data-ide-graph] [data-ide-graph-commit="${sha}"]`,
      );
      if (!row) throw new Error("No history row");
      return row;
    }),
  );
  await vi.waitFor(() =>
    expect(
      selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, workbench.threadRef),
    ).toMatchObject({ kind: "commit", sha, filePath: "apps/web/notes.md" }),
  );

  await page.getByRole("button", { name: "Load more", exact: true }).click();
  await vi.waitFor(() =>
    expect(histories).toContainEqual(
      expect.objectContaining({ scope: "history", path: "notes.md", skip: 1 }),
    ),
  );
  await userEvent.click(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[data-ide-graph] [data-ide-graph-commit="${olderSha}"]`,
      );
      if (!row) throw new Error("No second page row");
      return row;
    }),
  );
  await vi.waitFor(() =>
    expect(
      selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, workbench.threadRef),
    ).toMatchObject({ kind: "commit", sha: olderSha, filePath: "apps/web/old-notes.md" }),
  );
});
