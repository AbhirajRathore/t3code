import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef, VcsConflictResolution } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";

import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  type ConflictChoice,
  composeResolution,
  hasConflictMarkers,
  parseConflictMarkers,
  restoreLineEndings,
} from "./conflictMarkers";

/** Resolves one conflicted file: pick a side per conflict, edit the result, mark it resolved. */
export function ConflictResolver(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  readonly surfaceId: string;
}) {
  const gt = useGT();
  const conflict = useEnvironmentQuery(
    vcsEnvironment.readConflict({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, path: props.path },
    }),
  );
  const resolve = useAtomCommand(vcsEnvironment.resolveConflict, { reportFailure: false });
  const [choices, setChoices] = useState<ReadonlyMap<number, ConflictChoice>>(() => new Map());
  // Set once the result is typed into; choosing a side again rebuilds it.
  const [editedResult, setEditedResult] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (resolution: VcsConflictResolution) => {
    setPending(true);
    const result = await resolve({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, path: props.path, resolution },
    });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt("Could not mark {name} resolved", { name: fileName(props.path) }),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
        });
      }
      return;
    }
    useRightPanelStore.getState().closeSurfaces(props.threadRef, [props.surfaceId]);
  };

  if (conflict.data === undefined || conflict.data === null) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        {conflict.error ? (
          <span className="text-destructive">{conflict.error}</span>
        ) : (
          <>
            <Spinner size="sm" /> {gt("Loading conflict")}
          </>
        )}
      </div>
    );
  }
  const data = conflict.data;
  const segments = data.current === null ? [] : parseConflictMarkers(data.current);
  const conflicts = segments.filter((segment) => segment.kind === "conflict");
  const result = editedResult ?? composeResolution(segments, choices);
  const unresolved = hasConflictMarkers(result);

  const frame = (body: React.ReactNode, footer: React.ReactNode) => (
    <div className="flex min-h-0 flex-1 flex-col" data-conflict-resolver={props.path}>
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium">{props.path}</span>
        <Button disabled={pending} onClick={() => conflict.refresh()} size="xs" variant="ghost">
          {gt("Reload")}
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1" scrollFade>
        <div className="flex flex-col gap-3 p-3">{body}</div>
      </ScrollArea>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-3 py-2">
        {footer}
      </div>
    </div>
  );

  if (data.unreadable) {
    return frame(
      <p className="text-sm text-muted-foreground">
        {gt(
          "This file is binary or too large to resolve here. Resolve it in another editor, or delete it.",
        )}
      </p>,
      <Button
        disabled={pending}
        onClick={() => void submit({ _tag: "delete" })}
        variant="destructive-outline"
      >
        {gt("Delete file")}
      </Button>,
    );
  }

  // Both sides exist but the working file is gone or unreadable: an empty result would drop both.
  if (data.current === null && data.ours !== null && data.theirs !== null) {
    const { ours, theirs } = data;
    return frame(
      <p className="text-sm text-muted-foreground">
        {gt("The working copy of this file is missing or could not be read.")}
      </p>,
      <>
        <Button
          disabled={pending}
          onClick={() => void submit({ _tag: "delete" })}
          variant="destructive-outline"
        >
          {gt("Delete file")}
        </Button>
        <Button
          disabled={pending}
          onClick={() => void submit({ _tag: "contents", contents: theirs })}
          variant="outline"
        >
          {gt("Keep incoming")}
        </Button>
        <Button
          disabled={pending}
          onClick={() => void submit({ _tag: "contents", contents: ours })}
          variant="outline"
        >
          {gt("Keep current")}
        </Button>
      </>,
    );
  }

  // One side deleted the file and the other changed it: keep a version or delete it.
  if (conflicts.length === 0 && (data.ours === null || data.theirs === null)) {
    const kept = data.current ?? data.ours ?? data.theirs;
    return frame(
      <p className="text-sm text-muted-foreground">
        {data.ours === null
          ? gt("This file was deleted on the current side and changed on the incoming side.")
          : gt("This file was changed on the current side and deleted on the incoming side.")}
      </p>,
      <>
        <Button
          disabled={pending}
          onClick={() => void submit({ _tag: "delete" })}
          variant="destructive-outline"
        >
          {gt("Delete file")}
        </Button>
        <Button
          disabled={pending || kept === null}
          onClick={() => kept !== null && void submit({ _tag: "contents", contents: kept })}
        >
          {gt("Keep file")}
        </Button>
      </>,
    );
  }

  return frame(
    <>
      {conflicts.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt("No conflict markers are left in this file. Mark it resolved when it is ready.")}
        </p>
      ) : null}
      {conflicts.map((segment) => {
        const chosen = choices.get(segment.index);
        const choose = (choice: ConflictChoice) => {
          setEditedResult(null);
          setChoices((current) => new Map(current).set(segment.index, choice));
        };
        return (
          <section
            key={segment.index}
            className="overflow-hidden rounded-md border border-border"
            data-conflict-hunk={segment.index}
          >
            <div className="flex flex-wrap items-center gap-1 border-b border-border bg-muted/40 px-2 py-1">
              <span className="mr-auto text-xs text-muted-foreground">
                {gt("Conflict {number} of {total}", {
                  number: segment.index + 1,
                  total: conflicts.length,
                })}
              </span>
              <Button
                onClick={() => choose("ours")}
                size="xs"
                variant={chosen === "ours" ? "secondary" : "ghost"}
              >
                {gt("Accept current")}
              </Button>
              <Button
                onClick={() => choose("theirs")}
                size="xs"
                variant={chosen === "theirs" ? "secondary" : "ghost"}
              >
                {gt("Accept incoming")}
              </Button>
              <Button
                onClick={() => choose("both")}
                size="xs"
                variant={chosen === "both" ? "secondary" : "ghost"}
              >
                {gt("Accept both")}
              </Button>
            </div>
            <div className="grid grid-cols-2 divide-x divide-border text-xs">
              <ConflictSide label={gt("Current")} text={segment.ours} />
              <ConflictSide label={gt("Incoming")} text={segment.theirs} />
            </div>
          </section>
        );
      })}
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {gt("Result")}
        <Textarea
          aria-label={gt("Resolved file")}
          rows={12}
          size="sm"
          onChange={(event) => setEditedResult(event.target.value)}
          spellCheck={false}
          value={result}
        />
      </label>
    </>,
    <>
      {unresolved ? (
        <span className="mr-auto text-xs text-muted-foreground">
          {gt("Resolve every conflict to continue.")}
        </span>
      ) : null}
      <Button
        disabled={pending || unresolved}
        onClick={() =>
          void submit({
            _tag: "contents",
            contents:
              editedResult === null ? result : restoreLineEndings(editedResult, data.current ?? ""),
          })
        }
      >
        {gt("Mark resolved")}
      </Button>
    </>,
  );
}

function ConflictSide(props: { readonly label: string; readonly text: string }) {
  return (
    <div className="min-w-0">
      <div className="px-2 py-1 text-3xs font-medium tracking-wide text-muted-foreground uppercase">
        {props.label}
      </div>
      <pre className="overflow-x-auto px-2 pb-2 font-mono whitespace-pre">{props.text}</pre>
    </div>
  );
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
