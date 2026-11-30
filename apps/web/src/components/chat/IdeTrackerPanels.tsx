import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import type {
  EnvironmentId,
  IssueListInput,
  ProjectId,
  PullRequestListInput,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { RefreshCw } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useRightPanelStore } from "~/rightPanelStore";
import { useIssueList } from "~/state/issues";
import { usePullRequestList } from "~/state/pullRequests";
import { useDebouncedValue } from "~/state/queries";

import { IssueRow } from "../issue/IssueRow";
import { PullRequestRow } from "../pullRequest/PullRequestRow";
import type { EnvironmentPullRequestEntry } from "../pullRequest/pullRequestList.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Toggle } from "../ui/toggle";

const LIST_LIMIT = 50;
const QUERY_DEBOUNCE_MS = 300;
const NO_HOST_ACTIONS: ReadonlySet<never> = new Set();

type ListState = "open" | "all";

interface TrackerPanelScope {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadRef: ScopedThreadRef;
}

/** A side-bar list: title, search box, open/all switch, then rows or a status line. */
function TrackerPanelFrame(props: {
  readonly title: string;
  readonly searchLabel: string;
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly state: ListState;
  readonly onStateChange: (state: ListState) => void;
  readonly onRefresh: () => void;
  readonly status: ReactNode;
  readonly children: ReactNode;
  readonly dataAttribute: string;
}) {
  const gt = useGT();
  return (
    <div className="flex min-h-0 flex-1 flex-col" {...{ [props.dataAttribute]: "" }}>
      <div className="flex items-center gap-1 px-3 pt-2">
        <h2 className="min-w-0 flex-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {props.title}
        </h2>
        <Button aria-label={gt("Refresh")} onClick={props.onRefresh} size="icon-xs" variant="ghost">
          <RefreshCw />
        </Button>
      </div>
      <div className="flex flex-col gap-1.5 px-3 py-2">
        <Input
          aria-label={props.searchLabel}
          nativeInput
          onChange={(event) => props.onQueryChange(event.target.value)}
          placeholder={props.searchLabel}
          size="sm"
          value={props.query}
        />
        <div className="flex items-center gap-0.5 self-start rounded-lg border bg-muted/30 p-0.5">
          <Toggle
            onClick={() => props.onStateChange("open")}
            pressed={props.state === "open"}
            size="segmented"
            variant="segmented"
          >
            {gt("Open")}
          </Toggle>
          <Toggle
            onClick={() => props.onStateChange("all")}
            pressed={props.state === "all"}
            size="segmented"
            variant="segmented"
          >
            {gt("All")}
          </Toggle>
        </div>
      </div>
      {props.status ? (
        <div aria-live="polite" className="px-3 pb-1 text-xs text-muted-foreground">
          {props.status}
        </div>
      ) : null}
      <ScrollArea className="min-h-0 flex-1" scrollFade>
        <div className="pb-2">{props.children}</div>
      </ScrollArea>
    </div>
  );
}

/** The project's pull requests; a row opens the pull request as an editor tab. */
export function IdePullRequestsPanel(props: TrackerPanelScope) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [state, setState] = useState<ListState>("open");
  const debouncedQuery = useDebouncedValue(query.trim(), QUERY_DEBOUNCE_MS);
  const input: PullRequestListInput = {
    state,
    projectId: props.projectId,
    limit: LIST_LIMIT,
    ...(debouncedQuery ? { query: debouncedQuery } : {}),
  };
  const list = usePullRequestList([{ environmentId: props.environmentId, input }]);
  const entries: ReadonlyArray<EnvironmentPullRequestEntry> = list.data?.entries ?? [];
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const status = list.isPending ? (
    <span className="flex items-center gap-2">
      <Spinner size="sm" /> {gt("Loading pull requests")}
    </span>
  ) : list.error ? (
    <span className="text-destructive">{list.error.message}</span>
  ) : entries.length === 0 ? (
    gt("No pull requests")
  ) : null;

  return (
    <TrackerPanelFrame
      dataAttribute="data-ide-pull-requests"
      onQueryChange={setQuery}
      onRefresh={() => list.refresh()}
      onStateChange={setState}
      query={query}
      searchLabel={gt("Search pull requests")}
      state={state}
      status={status}
      title={gt("Pull Requests")}
    >
      {entries.map((entry) => {
        const key = `${entry.host} ${entry.repository} ${entry.number}`;
        return (
          <PullRequestRow
            key={key}
            entry={entry}
            hostActions={NO_HOST_ACTIONS}
            onActed={() => list.refresh()}
            onSelect={(target) => {
              setSelectedKey(key);
              useRightPanelStore.getState().openPullRequest(props.threadRef, {
                environmentId: target.environmentId,
                projectId: target.projectId,
                host: target.host,
                repository: target.repository,
                number: target.number,
              });
            }}
            selected={selectedKey === key}
            showProjectTitle={false}
            showProvider={false}
          />
        );
      })}
    </TrackerPanelFrame>
  );
}

/** The project's issues; a row opens the issue as an editor tab. */
export function IdeIssuesPanel(props: TrackerPanelScope) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [state, setState] = useState<ListState>("open");
  const debouncedQuery = useDebouncedValue(query.trim(), QUERY_DEBOUNCE_MS);
  const input: IssueListInput = {
    state,
    projectId: props.projectId,
    limit: LIST_LIMIT,
    ...(debouncedQuery ? { query: debouncedQuery } : {}),
  };
  const list = useIssueList([{ environmentId: props.environmentId, input }]);
  const entries: ReadonlyArray<EnvironmentIssueEntry> = list.answers.flatMap(
    ([environmentId, answer]) => answer.entries.map((entry) => ({ ...entry, environmentId })),
  );
  const trackerCount = new Set(entries.map((entry) => `${entry.tracker} ${entry.host}`)).size;
  const scopeCount = new Set(entries.map((entry) => entry.scope)).size;
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const status = list.isPending ? (
    <span className="flex items-center gap-2">
      <Spinner size="sm" /> {gt("Loading issues")}
    </span>
  ) : list.error ? (
    <span className="text-destructive">{list.error}</span>
  ) : entries.length === 0 ? (
    gt("No issues")
  ) : null;

  return (
    <TrackerPanelFrame
      dataAttribute="data-ide-issues"
      onQueryChange={setQuery}
      onRefresh={() => list.refresh()}
      onStateChange={setState}
      query={query}
      searchLabel={gt("Search issues")}
      state={state}
      status={status}
      title={gt("Issues")}
    >
      {entries.map((entry) => {
        const key = `${entry.tracker} ${entry.host} ${entry.scope} ${entry.key}`;
        return (
          <IssueRow
            key={key}
            entry={entry}
            onSelect={(target) => {
              setSelectedKey(key);
              useRightPanelStore.getState().openIssue(props.threadRef, {
                environmentId: target.environmentId,
                projectId: target.projectId,
                tracker: target.tracker,
                host: target.host,
                scope: target.scope,
                key: target.key,
                url: target.url,
              });
            }}
            selected={selectedKey === key}
            showScope={scopeCount > 1}
            showTracker={trackerCount > 1}
          />
        );
      })}
    </TrackerPanelFrame>
  );
}
