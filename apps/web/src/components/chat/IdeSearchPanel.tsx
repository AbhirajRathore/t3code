import type { EnvironmentId, ProjectContentMatch } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDown, ChevronRight, ListCollapse } from "lucide-react";
import { useState } from "react";

import { useRenderedAppearance, useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { useProjectContentSearch } from "~/state/queries";

import {
  groupMatches,
  SearchOptionButton,
  splitPath,
  VISIBLE_MATCH_WINDOW,
} from "../search/contentSearchResults";
import { HighlightedSearchLine } from "../search/HighlightedSearchLine";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { PierreEntryIcon } from "./PierreEntryIcon";

const scrollSelectedRowIntoView = (row: HTMLElement | null) => {
  row?.scrollIntoView({ block: "nearest" });
};

/** The workbench Search side bar: find text across the project and open a match at its line. */
export function IdeSearchPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  /** Changes each time a shortcut asks for the search box, so it takes focus again. */
  readonly focusRequest: number;
  readonly onOpenMatch: (relativePath: string, lineNumber: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const renderedAppearance = useRenderedAppearance();
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [visibleCount, setVisibleCount] = useState(VISIBLE_MATCH_WINDOW);

  const search = useProjectContentSearch(
    {
      environmentId: props.environmentId,
      cwd: props.cwd,
      query,
      caseSensitive,
      wholeWord,
      useRegex,
    },
    messages,
  );
  const matches = search.matches;
  const [resultsFor, setResultsFor] = useState(matches);
  if (resultsFor !== matches) {
    setResultsFor(matches);
    setSelectedIndex(0);
    setVisibleCount(VISIBLE_MATCH_WINDOW);
    setCollapsed(new Set());
  }
  if (selectedIndex >= visibleCount) {
    setVisibleCount(selectedIndex + VISIBLE_MATCH_WINDOW);
  }
  const canOpenMatches = search.canReadFiles && search.error === null;
  const groups = groupMatches(matches.slice(0, visibleCount));
  const fileCount = new Set(matches.map((match) => match.path)).size;

  const openMatch = (match: ProjectContentMatch) => {
    if (!canOpenMatches) return;
    props.onOpenMatch(match.path, match.lineNumber);
  };

  /** Selects a match from the keyboard, opening its file's group so the row is on screen. */
  const selectMatch = (index: number) => {
    setSelectedIndex(index);
    const path = matches[index]?.path;
    if (path === undefined || !collapsed.has(path)) return;
    setCollapsed((current) => {
      const next = new Set(current);
      next.delete(path);
      return next;
    });
  };

  const focusInput = (input: HTMLInputElement | null) => {
    // Re-runs when focusRequest changes because the ref callback is keyed on it below.
    input?.focus();
    input?.select();
  };

  const observeLoadMoreSentinel = (sentinel: HTMLElement | null) => {
    if (!sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisibleCount((current) => current + VISIBLE_MATCH_WINDOW);
      }
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-ide-search="">
      <div className="flex items-center justify-between px-3 pt-2">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {gt("Search")}
        </h2>
        <Button
          aria-label={gt("Collapse all")}
          disabled={groups.length === 0}
          onClick={() => setCollapsed(new Set(groups.map((group) => group.path)))}
          size="icon-xs"
          title={gt("Collapse all")}
          variant="ghost"
        >
          <ListCollapse />
        </Button>
      </div>
      <div className="flex flex-col gap-1.5 px-3 py-2">
        <Input
          key={props.focusRequest}
          ref={props.focusRequest > 0 ? focusInput : undefined}
          aria-label={gt("Search in files")}
          disabled={!search.canReadFiles && !search.isCheckingAccess}
          nativeInput
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "ArrowDown" && matches.length > 0) {
              event.preventDefault();
              selectMatch((selectedIndex + 1) % matches.length);
            } else if (event.key === "ArrowUp" && matches.length > 0) {
              event.preventDefault();
              selectMatch((selectedIndex - 1 + matches.length) % matches.length);
            } else if (event.key === "Enter") {
              const match = matches[selectedIndex];
              if (match) {
                event.preventDefault();
                // A match hidden in a collapsed file is shown before Enter can open it.
                if (collapsed.has(match.path)) selectMatch(selectedIndex);
                else openMatch(match);
              }
            }
          }}
          placeholder={gt("Search")}
          size="sm"
          value={query}
        />
        <div className="flex items-center gap-0.5 self-end rounded-lg border bg-muted/30 p-0.5">
          <SearchOptionButton
            active={caseSensitive}
            disabled={!search.canReadFiles}
            label={gt("Match case")}
            onClick={() => setCaseSensitive((current) => !current)}
          >
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- match-case glyph; the label carries the meaning */}
            {"Aa"}
          </SearchOptionButton>
          <SearchOptionButton
            active={wholeWord}
            disabled={!search.canReadFiles}
            label={gt("Match whole word")}
            onClick={() => setWholeWord((current) => !current)}
          >
            <span className="underline decoration-2 underline-offset-2">ab</span>
          </SearchOptionButton>
          <SearchOptionButton
            active={useRegex}
            disabled={!search.canReadFiles}
            label={gt("Use regular expression")}
            onClick={() => setUseRegex((current) => !current)}
          >
            .*
          </SearchOptionButton>
        </div>
      </div>
      <div
        aria-live="polite"
        className="min-h-5 px-3 pb-1 text-xs text-muted-foreground"
        data-ide-search-status=""
      >
        {search.isPending ? (
          <span className="flex items-center gap-2">
            <Spinner size="sm" /> <T>Searching…</T>
          </span>
        ) : search.error ? (
          <span className="text-destructive">{search.error}</span>
        ) : search.invalidRegex ? (
          <span className="text-destructive">
            <T>Invalid regular expression</T>
          </span>
        ) : !search.hasQuery ? null : matches.length === 0 ? (
          gt("No results found.")
        ) : search.truncated ? (
          gt("{results}+ results in {files} files", {
            results: matches.length.toLocaleString(),
            files: fileCount.toLocaleString(),
          })
        ) : (
          gt("{results} results in {files} files", {
            results: matches.length.toLocaleString(),
            files: fileCount.toLocaleString(),
          })
        )}
      </div>
      <ScrollArea className="min-h-0 flex-1" scrollFade>
        <div className="pb-2" role="tree" aria-label={gt("Search results")}>
          {groups.map((group) => {
            const path = splitPath(group.path);
            const isCollapsed = collapsed.has(group.path);
            return (
              <div key={group.path} role="treeitem" aria-expanded={!isCollapsed}>
                <button
                  className="flex h-6 w-full min-w-0 items-center gap-1.5 px-2 text-left text-xs hover:bg-foreground/10"
                  onClick={() =>
                    setCollapsed((current) => {
                      const next = new Set(current);
                      if (next.has(group.path)) next.delete(group.path);
                      else next.add(group.path);
                      return next;
                    })
                  }
                  type="button"
                >
                  {isCollapsed ? (
                    <ChevronRight className="size-3.5 shrink-0" />
                  ) : (
                    <ChevronDown className="size-3.5 shrink-0" />
                  )}
                  <PierreEntryIcon
                    className="size-3.5"
                    kind="file"
                    pathValue={group.path}
                    theme={resolvedTheme}
                  />
                  <span className="shrink-0 font-medium text-foreground">{path.name}</span>
                  {path.directory ? (
                    <span className="min-w-0 truncate text-muted-foreground">{path.directory}</span>
                  ) : null}
                  <span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 tabular-nums text-3xs text-muted-foreground">
                    {group.matches.length}
                  </span>
                </button>
                {isCollapsed
                  ? null
                  : group.matches.map((match) => (
                      <button
                        key={`${match.path}:${match.lineNumber}:${match.resultIndex}`}
                        ref={
                          match.resultIndex === selectedIndex
                            ? scrollSelectedRowIntoView
                            : undefined
                        }
                        className={cn(
                          "flex h-6 w-full min-w-0 items-center gap-2 pr-2 pl-7 text-left font-mono text-xs hover:bg-foreground/10 disabled:pointer-events-none",
                          match.resultIndex === selectedIndex && "bg-accent text-accent-foreground",
                        )}
                        data-ide-search-match=""
                        disabled={!canOpenMatches}
                        onClick={() => {
                          setSelectedIndex(match.resultIndex);
                          openMatch(match);
                        }}
                        type="button"
                      >
                        <span className="min-w-0 flex-1 truncate whitespace-pre">
                          <HighlightedSearchLine
                            match={match}
                            path={group.path}
                            theme={renderedAppearance}
                          />
                        </span>
                        <span className="shrink-0 tabular-nums text-muted-foreground/70">
                          {match.lineNumber}
                        </span>
                      </button>
                    ))}
              </div>
            );
          })}
          {matches.length > visibleCount ? (
            <div ref={observeLoadMoreSentinel} aria-hidden="true" className="h-8" />
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
