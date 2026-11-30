import { describe, expect, it } from "vite-plus/test";

import { ideLayoutHidesThreadSidebar, resolveWorkspacePresentation } from "./workspaceLayoutMode";

describe("resolveWorkspacePresentation", () => {
  it("keeps the chat columns unless IDE layout is wide and not embedded", () => {
    expect(resolveWorkspacePresentation({ mode: "chat", embedded: false, narrow: false })).toBe(
      "chat",
    );
    expect(resolveWorkspacePresentation({ mode: "ide", embedded: true, narrow: false })).toBe(
      "chat",
    );
    expect(resolveWorkspacePresentation({ mode: "ide", embedded: false, narrow: true })).toBe(
      "chat",
    );
    expect(resolveWorkspacePresentation({ mode: "ide", embedded: false, narrow: false })).toBe(
      "ide",
    );
  });
});

describe("ideLayoutHidesThreadSidebar", () => {
  it("hides the left thread list only on a thread route in IDE layout", () => {
    expect(
      ideLayoutHidesThreadSidebar({
        mode: "ide",
        pathname: "/env/thread",
        threadRoute: true,
      }),
    ).toBe(true);
    expect(
      ideLayoutHidesThreadSidebar({
        mode: "chat",
        pathname: "/env/thread",
        threadRoute: true,
      }),
    ).toBe(false);
    expect(
      ideLayoutHidesThreadSidebar({
        mode: "ide",
        pathname: "/settings/appearance",
        threadRoute: false,
      }),
    ).toBe(false);
    expect(
      ideLayoutHidesThreadSidebar({
        mode: "ide",
        pathname: "/pull-requests",
        threadRoute: false,
      }),
    ).toBe(false);
  });
});
