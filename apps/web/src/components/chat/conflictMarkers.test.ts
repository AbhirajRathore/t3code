import { describe, expect, it } from "vite-plus/test";

import {
  composeResolution,
  hasConflictMarkers,
  parseConflictMarkers,
  restoreLineEndings,
} from "./conflictMarkers";

const merge = [
  "start\n",
  "<<<<<<< HEAD\n",
  "ours line\n",
  "=======\n",
  "theirs line\n",
  ">>>>>>> feature\n",
  "middle\n",
  "<<<<<<< HEAD\n",
  "second ours\n",
  "||||||| base\n",
  "second base\n",
  "=======\n",
  "second theirs\n",
  ">>>>>>> feature\n",
  "end\n",
].join("");

describe("conflict markers", () => {
  it("splits a file into text and conflicts, with the diff3 base when present", () => {
    const segments = parseConflictMarkers(merge);
    expect(segments.map((segment) => segment.kind)).toEqual([
      "text",
      "conflict",
      "text",
      "conflict",
      "text",
    ]);
    expect(segments[1]).toMatchObject({
      index: 0,
      ours: "ours line\n",
      theirs: "theirs line\n",
      base: null,
    });
    expect(segments[3]).toMatchObject({ index: 1, base: "second base\n" });
  });

  it("applies each choice and keeps undecided conflicts as Git wrote them", () => {
    const segments = parseConflictMarkers(merge);
    const partial = composeResolution(segments, new Map([[0, "both"]]));
    expect(partial.startsWith("start\nours line\ntheirs line\nmiddle\n<<<<<<< HEAD\n")).toBe(true);
    expect(hasConflictMarkers(partial)).toBe(true);
    const done = composeResolution(
      segments,
      new Map([
        [0, "theirs"],
        [1, "ours"],
      ]),
    );
    expect(done).toBe("start\ntheirs line\nmiddle\nsecond ours\nend\n");
    expect(hasConflictMarkers(done)).toBe(false);
  });

  it("leaves a block that never closes as plain text", () => {
    const text = "a\n<<<<<<< HEAD\nb\n=======\nc\n";
    expect(parseConflictMarkers(text)).toEqual([{ kind: "text", text }]);
    expect(hasConflictMarkers(text)).toBe(false);
  });

  it("gives an edited result the line ending most of the original's lines use", () => {
    const crlf = "<<<<<<< HEAD\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> feature\r\n";
    expect(restoreLineEndings("ours\nedited\n", crlf)).toBe("ours\r\nedited\r\n");
    expect(restoreLineEndings("ours\nedited\n", "a\nb\n")).toBe("ours\nedited\n");
    expect(restoreLineEndings("x\ny", "a\r\nb\r\nc\n")).toBe("x\r\ny");
    expect(restoreLineEndings("x\ny", "a\r\nb\nc\n")).toBe("x\ny");
  });
});
