import { useGT } from "gt-react";
import { useState } from "react";

import ThreadSidebar from "../Sidebar";
import type { SidebarRouteReveal } from "../sidebar/routeReveal";
import { Sidebar, useSidebarVisibility } from "../ui/sidebar";
import { useDockThreadList } from "../../workspaceLayoutMode";

/** Thread list for the agent dock. The sidebar shortcut still collapses it. */
export function IdeThreadList() {
  const gt = useGT();
  // Registers even while collapsed: the list still lives here, so the left sidebar stays away.
  useDockThreadList();
  const visible = useSidebarVisibility();
  const [routeReveal] = useState<SidebarRouteReveal>(() => ({
    observedKey: null,
    pendingKey: null,
  }));
  if (!visible) return null;
  return (
    <div className="h-72 shrink-0 overflow-hidden border-b border-border" data-ide-thread-list="">
      <Sidebar
        aria-label={gt("Threads")}
        collapsible="none"
        side="right"
        style={{ height: "100%", width: "100%" }}
      >
        <ThreadSidebar routeReveal={routeReveal} />
      </Sidebar>
    </div>
  );
}
