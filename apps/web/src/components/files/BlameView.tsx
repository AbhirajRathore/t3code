import type { EnvironmentId, ReviewBlameCommit, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { useDiffPanelStore } from "~/diffPanelStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";

/** Large files would render tens of thousands of rows; blame shows their start. */
const BLAME_MAX_LINES = 5_000;

/**
 * A file's lines with who last changed them. The first line of each run names the commit; clicking
 * it opens that commit's diff at this file.
 */
export function BlameView(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly path: string;
  readonly contents: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const messages = useMessages();
  const blame = useEnvironmentQuery(
    reviewEnvironment.blame({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, path: props.path },
    }),
  );

  if (blame.data === undefined || blame.data === null) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        {blame.error ? (
          <span className="px-6 text-center text-destructive">{blame.error}</span>
        ) : (
          <>
            <Spinner size="sm" /> {gt("Loading blame")}
          </>
        )}
      </div>
    );
  }

  const commits = new Map(blame.data.commits.map((commit) => [commit.sha, commit]));
  const rangeStarts = new Map(blame.data.ranges.map((range) => [range.startLine, range]));
  const lines = props.contents.replace(/\n$/, "").split("\n");
  const shown = lines.slice(0, BLAME_MAX_LINES);
  // The commit each shown line belongs to, from the run it falls in.
  const shaByLine: Array<string | null> = [];
  let runSha: string | null = null;
  for (let lineNumber = 1; lineNumber <= shown.length; lineNumber++) {
    runSha = rangeStarts.get(lineNumber)?.sha ?? runSha;
    shaByLine.push(runSha);
  }

  const openCommit = (commit: ReviewBlameCommit) => {
    if (commit.uncommitted) return;
    // The diff names the file from the repository root, by its name in that commit.
    useDiffPanelStore
      .getState()
      .selectCommit(props.threadRef, commit.sha, commit.path ?? props.path);
    useRightPanelStore.getState().open(props.threadRef, "diff");
  };

  return (
    <ScrollArea className="min-h-0 flex-1" scrollFade>
      <div className="min-w-max py-1 font-mono text-xs" data-blame-view={props.path} role="table">
        {shown.map((text, index) => {
          const lineNumber = index + 1;
          const range = rangeStarts.get(lineNumber);
          const commit = range ? commits.get(range.sha) : undefined;
          return (
            <div
              key={lineNumber}
              className={range && lineNumber > 1 ? "flex border-t border-border/60" : "flex"}
              role="row"
            >
              <div className="w-60 shrink-0 truncate px-2 text-muted-foreground" role="cell">
                {commit ? (
                  <button
                    className="w-full truncate text-left font-sans hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground"
                    data-blame-commit={commit.sha}
                    disabled={commit.uncommitted}
                    onClick={() => openCommit(commit)}
                    type="button"
                  >
                    {commit.uncommitted
                      ? gt("Not committed yet")
                      : `${commit.author} · ${formatRelativeTimeLabel(commit.authorTime, undefined, messages)} · ${commit.summary}`}
                  </button>
                ) : null}
              </div>
              <div
                className="w-12 shrink-0 pr-3 text-right text-muted-foreground/70 tabular-nums"
                data-blame-line-sha={shaByLine[index] ?? ""}
                role="cell"
              >
                {lineNumber}
              </div>
              <div className="pr-4 whitespace-pre" role="cell">
                {text}
              </div>
            </div>
          );
        })}
        {lines.length > shown.length || blame.data.truncated ? (
          <div className="px-2 py-2 font-sans text-muted-foreground">
            {gt("Blame shows the first {count} lines of this file.", {
              count: Math.min(shown.length, lines.length).toLocaleString(),
            })}
          </div>
        ) : null}
      </div>
    </ScrollArea>
  );
}
