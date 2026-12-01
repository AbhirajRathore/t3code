/** One run of a conflicted file: plain text, or a conflict with each side's lines. */
export type ConflictSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "conflict";
      readonly index: number;
      readonly ours: string;
      /** Present in diff3 or zdiff3 style. */
      readonly base: string | null;
      readonly theirs: string;
      /** The marker block as Git wrote it, kept while the conflict is undecided. */
      readonly raw: string;
    };

export type ConflictChoice = "ours" | "theirs" | "both";

const MARKER = /^(<{7}|\|{7}|={7}|>{7})(?: .*)?$/;

/** Splits text into lines, each keeping its own line ending. */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function markerOf(line: string): string | null {
  const match = MARKER.exec(line.replace(/\r?\n$/, ""));
  return match ? match[1]! : null;
}

/**
 * Reads Git's conflict markers. A block that does not close is left as text, so a file that only
 * looks like it has markers is never mangled.
 */
export function parseConflictMarkers(text: string): ConflictSegment[] {
  const lines = splitLines(text);
  const segments: ConflictSegment[] = [];
  let plain = "";
  let conflictIndex = 0;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (markerOf(line) !== "<".repeat(7)) {
      plain += line;
      index += 1;
      continue;
    }
    // Collect one block; give up (and keep it as text) if it does not close.
    let cursor = index + 1;
    let ours = "";
    let base: string | null = null;
    let theirs = "";
    let section: "ours" | "base" | "theirs" = "ours";
    let closed = false;
    while (cursor < lines.length) {
      const current = lines[cursor]!;
      const marker = markerOf(current);
      if (marker === "|".repeat(7) && section === "ours") {
        section = "base";
        base = "";
      } else if (marker === "=".repeat(7) && section !== "theirs") {
        section = "theirs";
      } else if (marker === ">".repeat(7) && section === "theirs") {
        closed = true;
        break;
      } else if (section === "ours") {
        ours += current;
      } else if (section === "base") {
        base += current;
      } else {
        theirs += current;
      }
      cursor += 1;
    }
    if (!closed) {
      plain += line;
      index += 1;
      continue;
    }
    if (plain) segments.push({ kind: "text", text: plain });
    plain = "";
    segments.push({
      kind: "conflict",
      index: conflictIndex,
      ours,
      base,
      theirs,
      raw: lines.slice(index, cursor + 1).join(""),
    });
    conflictIndex += 1;
    index = cursor + 1;
  }
  if (plain) segments.push({ kind: "text", text: plain });
  return segments;
}

/** The file with each decided conflict replaced by its choice; undecided ones keep their markers. */
export function composeResolution(
  segments: ReadonlyArray<ConflictSegment>,
  choices: ReadonlyMap<number, ConflictChoice>,
): string {
  return segments
    .map((segment) => {
      if (segment.kind === "text") return segment.text;
      const choice = choices.get(segment.index);
      if (choice === "ours") return segment.ours;
      if (choice === "theirs") return segment.theirs;
      if (choice === "both") return segment.ours + segment.theirs;
      return segment.raw;
    })
    .join("");
}

/** Whether Git's conflict markers are still in the text. */
export function hasConflictMarkers(text: string): boolean {
  return parseConflictMarkers(text).some((segment) => segment.kind === "conflict");
}

/**
 * A textarea hands back every line ending as LF. Gives the edited text the line ending most of the
 * original's lines use, so editing a CRLF file does not rewrite every line.
 */
export function restoreLineEndings(edited: string, original: string): string {
  const crlf = original.match(/\r\n/g)?.length ?? 0;
  const lf = (original.match(/\n/g)?.length ?? 0) - crlf;
  return crlf > lf ? edited.replace(/\r?\n/g, "\r\n") : edited;
}
