import { createContext, useContext } from "react";

/**
 * True while thread details render docked in the IDE status bar instead of the floating card.
 * Controls inside read it to open their popups upward and drop rows that do not fit one line.
 */
export const ThreadDetailsDockedContext = createContext(false);

export function useThreadDetailsDocked(): boolean {
  return useContext(ThreadDetailsDockedContext);
}
