import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ProjectContentMatch,
  type ProjectSearchContentsInput,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily and its first transform is slow; import it up front.
import "~/components/ChatView";
import { writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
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
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { IDE_ACTIVITY_STORAGE_KEY } from "./ideWorkbenchActivity";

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
async function renderIdeWorkbench(threadId: string) {
  await page.viewport(1280, 800);
  writeLocalStorageValue(
    WORKSPACE_LAYOUT_STORAGE_KEY,
    "ide",
    DEFAULT_WORKSPACE_LAYOUT_MODE,
    WorkspaceLayoutMode,
  );
  const thread = threadWithHistory(threadId, 1);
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
