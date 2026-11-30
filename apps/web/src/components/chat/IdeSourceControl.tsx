import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { ArrowDown, ArrowUp, FileText } from "lucide-react";
import { useState } from "react";

import { useDiffPanelStore } from "~/diffPanelStore";
import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { reviewEnvironment } from "~/state/review";
import { useEnvironmentQuery } from "~/state/query";
import { useGitStackedAction, useVcsPullAction } from "~/state/sourceControlActions";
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

  const showCommitDiff = (sha: string) => {
    if (props.threadRef === null) return;
    useDiffPanelStore.getState().selectCommit(props.threadRef, sha);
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
        <form
          className="flex flex-col gap-2 px-3 py-2"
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
        <h2 className="px-3 pt-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {gt("Graph")}
        </h2>
        <ol className="min-h-0 flex-1 overflow-y-auto px-1 py-2">
          {(history.data?.commits.length ?? 0) === 0 ? (
            <li className="px-2 text-xs text-muted-foreground">
              {history.error ?? (history.isPending ? gt("Loading commits") : gt("No commits"))}
            </li>
          ) : (
            history.data?.commits.map((entry, index, commits) => {
              const badge = graphBadge(entry.decorations);
              const last = index === commits.length - 1;
              return (
                <li key={entry.sha}>
                  <button
                    className="flex w-full gap-2 rounded-md px-2 text-left hover:bg-foreground/10 disabled:pointer-events-none"
                    data-ide-graph-commit={entry.sha}
                    disabled={props.threadRef === null}
                    onClick={() => showCommitDiff(entry.sha)}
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
            })
          )}
        </ol>
      </section>
    </div>
  );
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
