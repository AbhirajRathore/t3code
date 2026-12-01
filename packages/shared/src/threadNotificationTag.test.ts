import { describe, expect, it } from "vite-plus/test";

import { threadNotificationTag } from "./threadNotificationTag.ts";

describe("threadNotificationTag", () => {
  // The server's push and the web app's local notification must agree so one replaces the other.
  it("hashes the environment and thread with 64-bit FNV-1a", () => {
    expect(threadNotificationTag("local", "thread-1")).toBe("a2b39fc269b3cc54");
    expect(threadNotificationTag("env-2f1c", "01JABCDEF")).toBe("fd2b6bd0c6d47a11");
    expect(threadNotificationTag("", "")).toBe("af63b74c8601adad");
  });

  it("keeps long identifiers to a 16-character hex tag", () => {
    const tag = threadNotificationTag(
      "6f9b0d8c-3a51-4c8e-9d1a-2b7e4f0c1a93",
      "c2a8f7e1-5b3d-4e9a-8f6c-1d0b9e7a3c45",
    );
    expect(tag).toMatch(/^[0-9a-f]{16}$/);
  });

  it("gives different threads different tags", () => {
    expect(threadNotificationTag("ab", "c")).not.toBe(threadNotificationTag("a", "bc"));
    expect(threadNotificationTag("local", "thread-1")).not.toBe(
      threadNotificationTag("local", "thread-2"),
    );
  });
});
