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
  it("hides the left thread list only while the agent dock shows it", () => {
    expect(ideLayoutHidesThreadSidebar({ threadListDocked: true, pathname: "/env/thread" })).toBe(
      true,
    );
    // Narrow windows, side chats, and loading or missing threads render no dock.
    expect(ideLayoutHidesThreadSidebar({ threadListDocked: false, pathname: "/env/thread" })).toBe(
      false,
    );
    expect(
      ideLayoutHidesThreadSidebar({ threadListDocked: true, pathname: "/settings/appearance" }),
    ).toBe(false);
    expect(
      ideLayoutHidesThreadSidebar({ threadListDocked: true, pathname: "/pull-requests" }),
    ).toBe(false);
  });
});
