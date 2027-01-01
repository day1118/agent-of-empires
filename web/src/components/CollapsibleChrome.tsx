import type { ReactNode } from "react";

import { collapsibleInnerClass, collapsibleRegionClass } from "../lib/collapsibleChrome";

/** Chrome region, such as a phone's composer, that collapses to zero layout height. */
export function CollapsibleRegion({
  id,
  collapsed,
  fill = false,
  children,
}: {
  /** Stable unique id, shared with the trigger's aria-controls. */
  id: string;
  collapsed: boolean;
  fill?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      id={id}
      data-testid={id}
      className={fill ? "grid min-h-0 flex-1 grid-rows-[1fr]" : collapsibleRegionClass(collapsed)}
    >
      {/* `inert` keeps the hidden region out of the tab order and off the
          accessibility tree; the toggle itself lives outside so it survives. */}
      <div className={`${collapsibleInnerClass(collapsed)} ${collapsed ? "invisible" : ""}`} inert={collapsed}>
        {children}
      </div>
    </div>
  );
}
