import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import { cn } from "../../lib/utils";
import { RightPanelResizeHandle } from "../preview/RightPanelResizeHandle";

const AGENT_DOCK_WIDTH_STORAGE_KEY = "t3code:agent-dock-width";
const AGENT_DOCK_DEFAULT_WIDTH = 420;

export function AgentDock(props: {
  readonly hidden: boolean;
  readonly container: HTMLElement | null;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const inlineSize = usePreviewPanelInlineSize({
    container: props.container,
    defaultWidth: AGENT_DOCK_DEFAULT_WIDTH,
    enabled: !props.hidden,
    widthStorageKey: AGENT_DOCK_WIDTH_STORAGE_KEY,
  });
  const attachHost = (host: HTMLDivElement | null) => {
    if (host === null) return;
    return inlineSize.observeRow(host);
  };

  return (
    <div
      ref={attachHost}
      className={cn(
        "relative flex h-full min-h-0 shrink-0 flex-col bg-background",
        props.hidden ? "w-0 overflow-hidden" : "border-l border-border",
      )}
      data-ide-agent-dock=""
      data-ide-agent-dock-hidden={props.hidden ? "true" : "false"}
      inert={props.hidden}
      style={props.hidden ? { width: 0 } : { width: inlineSize.width }}
    >
      {props.hidden ? null : (
        <RightPanelResizeHandle handlers={inlineSize.handlers} label={gt("Resize agent dock")} />
      )}
      {props.children}
    </div>
  );
}
