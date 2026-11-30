import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useState } from "react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import { randomUUID } from "~/lib/utils";
import { reviewEnvironment } from "~/state/review";
import { useEnvironmentQuery } from "~/state/query";
import { useGitStackedAction } from "~/state/sourceControlActions";
import { vcsEnvironment } from "~/state/vcs";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export function IdeSourceControl(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId;
  readonly onOpenFile: (relativePath: string) => void;
}) {
  const gt = useGT();
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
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
  const commit = useGitStackedAction({
    environmentId: props.environmentId,
    cwd: props.cwd,
  });
  const files = status.data?.workingTree.files ?? [];
  const canCommit =
    commit.isAllowed &&
    !pending &&
    message.trim().length > 0 &&
    (status.data?.hasWorkingTreeChanges ?? false);

  const submit = async () => {
    const commitMessage = message.trim();
    if (!canCommit) return;
    setPending(true);
    setCommitError(null);
    const result = await commit.run({
      actionId: randomUUID(),
      action: "commit",
      commitMessage,
      threadId: props.threadId,
      ...(props.projectId ? { projectId: props.projectId } : {}),
    });
    setPending(false);
    if (AsyncResult.isSuccess(result)) {
      setMessage("");
      history.refresh();
      return;
    }
    setCommitError(gt("Commit failed"));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-ide-source-control="">
      <section className="flex max-h-1/2 min-h-0 flex-col border-b border-border">
        <h2 className="px-3 pt-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {gt("Changes")}
        </h2>
        <form
          className="flex flex-col gap-2 px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Textarea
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
        <ul className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
          {files.length === 0 ? (
            <li className="px-2 py-1 text-xs text-muted-foreground">{gt("No changes")}</li>
          ) : (
            files.map((file) => (
              <li key={file.path}>
                <button
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-foreground/10"
                  onClick={() => props.onOpenFile(file.path)}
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
              </li>
            ))
          )}
        </ul>
      </section>
      <section className="flex min-h-0 flex-1 flex-col">
        <h2 className="px-3 pt-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {gt("Graph")}
        </h2>
        <ol className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
          {(history.data?.commits.length ?? 0) === 0 ? (
            <li className="text-xs text-muted-foreground">
              {history.error ?? (history.isPending ? gt("Loading commits") : gt("No commits"))}
            </li>
          ) : (
            history.data?.commits.map((entry, index, commits) => {
              const badge = graphBadge(entry.decorations);
              const last = index === commits.length - 1;
              return (
                <li key={entry.sha} className="flex gap-2">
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
                </li>
              );
            })
          )}
        </ol>
      </section>
    </div>
  );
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
