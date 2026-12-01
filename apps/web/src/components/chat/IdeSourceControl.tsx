import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  ReviewBranchCommitsResult,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { ArrowDown, ArrowLeft, ArrowUp, FileText } from "lucide-react";
import { useState } from "react";

import { useDiffPanelStore } from "~/diffPanelStore";
import { m } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { randomUUID } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { reviewEnvironment } from "~/state/review";
import { useEnvironmentQuery } from "~/state/query";
import { useGitStackedAction, useVcsPullAction } from "~/state/sourceControlActions";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

export function IdeSourceControl(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly threadId: ThreadId;
  readonly threadRef: ScopedThreadRef | null;
  readonly projectId?: ProjectId;
  /** Changes each time the palette asks for the commit message box, so it takes focus. */
  readonly commitFocusRequest: number;
  /** Shows one file's history in the Graph section instead of the branch's. */
  readonly historyPath: string | null;
  readonly onClearHistoryPath: () => void;
  readonly onOpenFile: (relativePath: string) => void;
}) {
  const gt = useGT();
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  // Unchecked files stay out of the next commit. Tracking exclusions keeps new files included.
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(() => new Set());
  const scope = { environmentId: props.environmentId, cwd: props.cwd };
  const status = useEnvironmentQuery(
    vcsEnvironment.status({
      environmentId: props.environmentId,
      input: { cwd: props.cwd },
    }),
  );
  const history = useEnvironmentQuery(
    reviewEnvironment.branchCommits({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, scope: "history" },
    }),
  );
  const commit = useGitStackedAction(scope);
  const sync = useIdeGitSync({
    environmentId: props.environmentId,
    cwd: props.cwd,
    threadId: props.threadId,
    ...(props.projectId ? { projectId: props.projectId } : {}),
    onSynced: history.refresh,
  });
  const files = status.data?.workingTree.files ?? [];
  const selectedFiles = files.filter((file) => !excludedFiles.has(file.path));
  const allSelected = selectedFiles.length === files.length;
  const noneSelected = selectedFiles.length === 0;
  const canCommit =
    commit.isAllowed &&
    !pending &&
    message.trim().length > 0 &&
    !noneSelected &&
    (status.data?.hasWorkingTreeChanges ?? false);
  const hasUpstream = status.data?.hasUpstream ?? false;
  const aheadCount = status.data?.aheadCount ?? 0;
  const behindCount = status.data?.behindCount ?? 0;
  const syncBusy = sync.isPending || commit.isPending;
  const operation = status.data?.workingTree.operation ?? null;
  const operationStep = status.data?.workingTree.operationStep ?? null;
  const conflictedFiles = files.filter((file) => file.conflicted === true);
  const continueOperation = useAtomCommand(vcsEnvironment.continueOperation, {
    reportFailure: false,
  });
  const abortOperation = useAtomCommand(vcsEnvironment.abortOperation, { reportFailure: false });
  const [operationPending, setOperationPending] = useState(false);

  const runOperation = async (step: "continue" | "abort") => {
    if (step === "abort") {
      const confirmed = await readLocalApi()?.dialogs.confirm(abortQuestion(operation, gt), {
        variant: "destructive",
      });
      if (!confirmed) return;
    }
    setOperationPending(true);
    const run = step === "continue" ? continueOperation : abortOperation;
    const result = await run({ environmentId: props.environmentId, input: { cwd: props.cwd } });
    setOperationPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: step === "continue" ? gt("Could not continue") : gt("Could not abort"),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
        });
      }
      return;
    }
    history.refresh();
  };

  const openConflict = (path: string) => {
    if (props.threadRef === null) return;
    useRightPanelStore.getState().openConflict(props.threadRef, path);
  };

  const submit = async () => {
    const commitMessage = message.trim();
    if (!canCommit) return;
    setPending(true);
    setCommitError(null);
    const result = await commit.run({
      actionId: randomUUID(),
      action: "commit",
      commitMessage,
      // Leaving filePaths out commits everything, which also picks up files the list has not shown yet.
      ...(allSelected ? {} : { filePaths: selectedFiles.map((file) => file.path) }),
      threadId: props.threadId,
      ...(props.projectId ? { projectId: props.projectId } : {}),
    });
    setPending(false);
    if (AsyncResult.isSuccess(result)) {
      setMessage("");
      setExcludedFiles(new Set());
      history.refresh();
      return;
    }
    setCommitError(gt("Commit failed"));
  };

  const showWorkingTreeDiff = (path: string) => {
    if (props.threadRef === null) {
      props.onOpenFile(path);
      return;
    }
    useDiffPanelStore.getState().selectWorkingTreeFile(props.threadRef, path);
    useRightPanelStore.getState().open(props.threadRef, "diff");
  };

  const showCommitDiff = (sha: string, filePath?: string) => {
    if (props.threadRef === null) return;
    useDiffPanelStore.getState().selectCommit(props.threadRef, sha, filePath);
    useRightPanelStore.getState().open(props.threadRef, "diff");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-ide-source-control="">
      <section className="flex max-h-1/2 min-h-0 flex-col border-b border-border">
        <div className="flex items-center gap-1 px-3 pt-2">
          <h2 className="min-w-0 flex-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {gt("Changes")}
          </h2>
          <Button
            aria-label={gt("Pull")}
            data-ide-pull=""
            disabled={!sync.isAllowed || syncBusy || !hasUpstream}
            onClick={() => void sync.pull()}
            size="xs"
            variant="ghost"
          >
            <ArrowDown />
            {behindCount > 0 ? <span className="tabular-nums">{behindCount}</span> : null}
          </Button>
          <Button
            aria-label={gt("Push")}
            data-ide-push=""
            // Without an upstream the first push publishes the branch.
            disabled={!sync.isAllowed || syncBusy || (hasUpstream && aheadCount === 0)}
            onClick={() => void sync.push()}
            size="xs"
            variant="ghost"
          >
            <ArrowUp />
            {aheadCount > 0 ? <span className="tabular-nums">{aheadCount}</span> : null}
          </Button>
        </div>
        {operation !== null ? (
          <div
            className="mx-3 my-2 flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs"
            data-ide-operation={operation}
          >
            <span className="font-medium">
              {operationStep
                ? gt("Rebasing {current} of {total}", {
                    current: operationStep.current,
                    total: operationStep.total,
                  })
                : gt("{operation} in progress", { operation: operationLabel(operation, gt) })}
            </span>
            {conflictedFiles.length > 0 ? (
              <span className="text-muted-foreground">
                {gt(
                  "{count, plural, one {Resolve # conflicted file to continue.} other {Resolve # conflicted files to continue.}}",
                  { count: conflictedFiles.length },
                )}
              </span>
            ) : null}
            <div className="flex gap-1">
              <Button
                disabled={operationPending || conflictedFiles.length > 0 || !commit.isAllowed}
                onClick={() => void runOperation("continue")}
                size="xs"
              >
                {gt("Continue")}
              </Button>
              <Button
                disabled={operationPending || !commit.isAllowed}
                onClick={() => void runOperation("abort")}
                size="xs"
                variant="ghost"
              >
                {gt("Abort")}
              </Button>
            </div>
            {conflictedFiles.length > 0 ? (
              <ul aria-label={gt("Merge changes")} className="flex flex-col">
                {conflictedFiles.map((file) => (
                  <li key={file.path}>
                    <button
                      className="flex w-full items-center gap-2 rounded-md px-1 py-0.5 text-left hover:bg-foreground/10"
                      data-ide-conflict={file.path}
                      onClick={() => openConflict(file.path)}
                      type="button"
                    >
                      <span className="min-w-0 flex-1 truncate">{file.path}</span>
                      <span className="shrink-0 text-warning">{gt("Conflict")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        <form
          className="flex flex-col gap-2 px-3 py-2"
          // While a merge or rebase is open, Continue finishes it instead of a commit.
          hidden={operation !== null}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Textarea
            key={props.commitFocusRequest}
            ref={props.commitFocusRequest > 0 ? focusElement : undefined}
            aria-label={gt("Commit message")}
            placeholder={gt("Message")}
            rows={2}
            size="sm"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
              event.preventDefault();
              void submit();
            }}
          />
          <Button disabled={!canCommit} type="submit">
            {pending ? gt("Committing") : gt("Commit")}
          </Button>
          {commitError ? <p className="text-xs text-destructive">{commitError}</p> : null}
        </form>
        {files.length > 0 ? (
          <label className="flex items-center gap-2 px-3 pb-1 text-xs text-muted-foreground">
            <Checkbox
              aria-label={gt("Include all files")}
              checked={allSelected}
              indeterminate={!allSelected && !noneSelected}
              onCheckedChange={() =>
                setExcludedFiles(allSelected ? new Set(files.map((file) => file.path)) : new Set())
              }
            />
            {gt("{selected} of {total} files", {
              selected: selectedFiles.length,
              total: files.length,
            })}
          </label>
        ) : null}
        <ul className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
          {files.length === 0 ? (
            <li className="px-2 py-1 text-xs text-muted-foreground">{gt("No changes")}</li>
          ) : (
            files.map((file) => (
              <li
                key={file.path}
                className="flex items-center gap-1 rounded-md px-2 hover:bg-foreground/10"
                data-ide-change={file.path}
              >
                <Checkbox
                  aria-label={gt("Include {path}", { path: file.path })}
                  checked={!excludedFiles.has(file.path)}
                  onCheckedChange={() =>
                    setExcludedFiles((current) => {
                      const next = new Set(current);
                      if (next.has(file.path)) next.delete(file.path);
                      else next.add(file.path);
                      return next;
                    })
                  }
                />
                <button
                  className="flex min-w-0 flex-1 items-center gap-2 py-1 pl-1 text-left text-xs"
                  onClick={() => showWorkingTreeDiff(file.path)}
                  type="button"
                >
                  <span className="min-w-0 flex-1 truncate">{file.path}</span>
                  <span className="shrink-0 font-mono text-diff-addition-foreground">
                    +{file.insertions}
                  </span>
                  <span className="shrink-0 font-mono text-diff-deletion-foreground">
                    -{file.deletions}
                  </span>
                </button>
                <Button
                  aria-label={gt("Open {path}", { path: file.path })}
                  onClick={() => props.onOpenFile(file.path)}
                  size="icon-xs"
                  variant="ghost-muted"
                >
                  <FileText />
                </Button>
              </li>
            ))
          )}
        </ul>
      </section>
      <section className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center gap-1 px-3 pt-2">
          {props.historyPath !== null ? (
            <Button
              aria-label={gt("Back to the branch graph")}
              onClick={props.onClearHistoryPath}
              size="icon-xs"
              variant="ghost"
            >
              <ArrowLeft />
            </Button>
          ) : null}
          <h2 className="min-w-0 flex-1 truncate text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {props.historyPath !== null
              ? gt("History: {path}", { path: props.historyPath })
              : gt("Graph")}
          </h2>
        </div>
        <ol className="min-h-0 flex-1 overflow-y-auto px-1 py-2" data-ide-graph="">
          {props.historyPath === null ? (
            <GraphRows
              commits={history.data?.commits ?? []}
              disabled={props.threadRef === null}
              emptyText={
                history.error ?? (history.isPending ? gt("Loading commits") : gt("No commits"))
              }
              onOpen={(commit) => showCommitDiff(commit.sha)}
            />
          ) : (
            <FileHistory
              key={props.historyPath}
              cwd={props.cwd}
              disabled={props.threadRef === null}
              environmentId={props.environmentId}
              onOpen={(commit) =>
                showCommitDiff(commit.sha, commit.path ?? props.historyPath ?? undefined)
              }
              path={props.historyPath}
            />
          )}
        </ol>
      </section>
    </div>
  );
}

type HistoryCommit = ReviewBranchCommitsResult["commits"][number];

function GraphRows(props: {
  readonly commits: ReadonlyArray<HistoryCommit>;
  readonly disabled: boolean;
  readonly emptyText: string;
  readonly onOpen: (commit: HistoryCommit) => void;
  /** Draws the line below the last row, where another page follows. */
  readonly continues?: boolean;
}) {
  if (props.commits.length === 0) {
    return <li className="px-2 text-xs text-muted-foreground">{props.emptyText}</li>;
  }
  return props.commits.map((entry, index, commits) => {
    const badge = graphBadge(entry.decorations);
    const last = index === commits.length - 1 && props.continues !== true;
    return (
      <li key={entry.sha}>
        <button
          className="flex w-full gap-2 rounded-md px-2 text-left hover:bg-foreground/10 disabled:pointer-events-none"
          data-ide-graph-commit={entry.sha}
          disabled={props.disabled}
          onClick={() => props.onOpen(entry)}
          type="button"
        >
          <span aria-hidden className="flex w-3 shrink-0 flex-col items-center">
            <span className="mt-1 size-2 shrink-0 rounded-full bg-primary" />
            {last ? null : <span className="w-px flex-1 bg-border" />}
          </span>
          <span className="flex min-w-0 flex-1 items-baseline gap-2 pb-2">
            <span className="min-w-0 flex-1 truncate text-xs">{entry.subject}</span>
            {badge ? (
              <span className="shrink-0 rounded-full bg-primary/15 px-1.5 text-xs text-primary">
                {badge}
              </span>
            ) : null}
          </span>
        </button>
      </li>
    );
  });
}

/**
 * One file's commits, a page at a time; each page is its own query, so earlier pages stay put. A
 * page starts after the commits the earlier pages returned, since a page can come back short.
 */
function FileHistory(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly path: string;
  readonly disabled: boolean;
  readonly onOpen: (commit: HistoryCommit) => void;
}) {
  const [skips, setSkips] = useState<ReadonlyArray<number>>([0]);
  return skips.map((skip, page) => (
    <FileHistoryPage
      key={skip}
      {...props}
      isLast={page === skips.length - 1}
      onLoadMore={(nextSkip) =>
        setSkips((current) => (current.includes(nextSkip) ? current : [...current, nextSkip]))
      }
      skip={skip}
    />
  ));
}

function FileHistoryPage(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly path: string;
  readonly skip: number;
  readonly disabled: boolean;
  readonly isLast: boolean;
  readonly onOpen: (commit: HistoryCommit) => void;
  readonly onLoadMore: (nextSkip: number) => void;
}) {
  const gt = useGT();
  const page = useEnvironmentQuery(
    reviewEnvironment.branchCommits({
      environmentId: props.environmentId,
      input: {
        cwd: props.cwd,
        scope: "history",
        path: props.path,
        ...(props.skip > 0 ? { skip: props.skip } : {}),
      },
    }),
  );
  const commits = page.data?.commits ?? [];
  const more = page.data?.truncated === true;
  return (
    <>
      <GraphRows
        commits={commits}
        continues={more}
        disabled={props.disabled}
        emptyText={
          page.error ??
          (page.isPending ? gt("Loading commits") : props.skip === 0 ? gt("No commits") : "")
        }
        onOpen={props.onOpen}
      />
      {props.isLast && more ? (
        <li className="px-2">
          <Button
            onClick={() => props.onLoadMore(props.skip + commits.length)}
            size="xs"
            variant="ghost"
          >
            {gt("Load more")}
          </Button>
        </li>
      ) : null}
    </>
  );
}

/** A whole sentence per operation, so each language can word it naturally. */
function abortQuestion(operation: string | null, gt: ReturnType<typeof useGT>): string {
  switch (operation) {
    case "merge":
      return gt("Abort the merge? Changes made while resolving it are discarded.");
    case "rebase":
      return gt("Abort the rebase? The branch goes back to where it was before the rebase.");
    case "cherry-pick":
      return gt("Abort the cherry-pick? Changes made while resolving it are discarded.");
    default:
      return gt("Abort the revert? Changes made while resolving it are discarded.");
  }
}

function operationLabel(operation: string | null, gt: ReturnType<typeof useGT>): string {
  switch (operation) {
    case "merge":
      return gt("Merge");
    case "rebase":
      return gt("Rebase");
    case "cherry-pick":
      return gt("Cherry-pick");
    case "revert":
      return gt("Revert");
    default:
      return gt("Operation");
  }
}

const focusElement = (element: HTMLElement | null) => {
  element?.focus();
};

/**
 * Pull and push for the workbench: the Source Control header and the command palette share it.
 * Failures show as toasts; a cancelled run shows nothing.
 */
export function useIdeGitSync(input: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly threadId: ThreadId | null;
  readonly projectId?: ProjectId;
  readonly onSynced?: () => void;
}) {
  const gt = useGT();
  const scope = { environmentId: input.environmentId, cwd: input.cwd };
  const pullAction = useVcsPullAction(scope);
  const stackedAction = useGitStackedAction(scope);

  const reportFailure = (
    title: string,
    result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  ) => {
    if (isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
    });
  };

  const pull = async () => {
    const result = await pullAction.run();
    if (result._tag === "Failure") {
      reportFailure(gt("Pull failed"), result);
      return;
    }
    input.onSynced?.();
  };

  const push = async () => {
    const result = await stackedAction.run({
      actionId: randomUUID(),
      action: "push",
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
    });
    if (result._tag === "Failure") {
      reportFailure(gt("Push failed"), result);
      return;
    }
    input.onSynced?.();
  };

  return {
    isAllowed: pullAction.isAllowed && stackedAction.isAllowed,
    isPending: pullAction.isPending || stackedAction.isPending,
    pull,
    push,
  };
}

function graphBadge(decorations: ReadonlyArray<string> | undefined): string | null {
  if (!decorations) return null;
  const head = decorations.find((decoration) => decoration.startsWith("HEAD -> "));
  if (head) return head.slice("HEAD -> ".length);
  return (
    decorations.find((decoration) => decoration !== "HEAD" && !decoration.startsWith("tag: ")) ??
    null
  );
}
