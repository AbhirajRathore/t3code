import { useGT } from "gt-react";
import { type CSSProperties, type ReactNode } from "react";

import { RightPanelResizeHandle } from "~/components/preview/RightPanelResizeHandle";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "~/hooks/useResizableWidth";

const IDE_SIDE_PANEL_WIDTH_STORAGE_KEY = "t3code:ide-side-panel-width";
const IDE_SIDE_PANEL_DEFAULT_WIDTH = 300;
const IDE_SIDE_PANEL_MIN_WIDTH = 200;
const IDE_SIDE_PANEL_MAX_WIDTH = 640;
const KEYBOARD_STEP = 16;

/** The workbench side bar: one resizable column shared by every activity, sized from its right edge. */
export function IdeSidePanel(props: {
  readonly windowChrome: boolean;
  readonly children: ReactNode;
  readonly dataAttribute: string;
}) {
  const gt = useGT();
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey: IDE_SIDE_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: IDE_SIDE_PANEL_DEFAULT_WIDTH,
    minWidth: IDE_SIDE_PANEL_MIN_WIDTH,
    maxWidth: IDE_SIDE_PANEL_MAX_WIDTH,
    edge: "right",
  });

  return (
    <div
      className="relative flex min-h-0 shrink-0 flex-col border-r border-border"
      {...{ [props.dataAttribute]: "" }}
      data-ide-side-panel=""
      style={
        {
          [RESIZABLE_WIDTH_PROPERTY]: `${width}px`,
          width: `var(${RESIZABLE_WIDTH_PROPERTY})`,
        } as CSSProperties
      }
    >
      {/* macOS traffic lights sit over the top-left corner; start the panel below them. */}
      {props.windowChrome ? (
        <div aria-hidden className="h-(--workspace-topbar-height) shrink-0" />
      ) : null}
      {props.children}
      <RightPanelResizeHandle
        aria-valuemax={IDE_SIDE_PANEL_MAX_WIDTH}
        aria-valuemin={IDE_SIDE_PANEL_MIN_WIDTH}
        aria-valuenow={width}
        className="right-0 left-auto translate-x-1/2"
        handlers={handlers}
        label={gt("Resize side bar")}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          let nextWidth: number;
          switch (event.key) {
            case "ArrowLeft":
              nextWidth = width - KEYBOARD_STEP;
              break;
            case "ArrowRight":
              nextWidth = width + KEYBOARD_STEP;
              break;
            case "Home":
              nextWidth = IDE_SIDE_PANEL_MIN_WIDTH;
              break;
            case "End":
              nextWidth = IDE_SIDE_PANEL_MAX_WIDTH;
              break;
            default:
              return;
          }
          event.preventDefault();
          event.stopPropagation();
          setWidth(nextWidth);
        }}
        tabIndex={0}
      />
    </div>
  );
}
