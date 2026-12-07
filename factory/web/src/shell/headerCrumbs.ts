import { createContext, useContext, useEffect } from "react";
import type { Crumb } from "./Breadcrumbs";

/** AppShell's setter for the header's breadcrumbs. Outside the shell (in tests of one page) it does nothing. */
export const SetCrumbsContext = createContext<(crumbs: Crumb[] | undefined) => void>(() => undefined);

/**
 * Shows these breadcrumbs in the header in place of the main nav while the calling page is mounted.
 * Pass undefined while there is nothing to show yet.
 */
export function useHeaderCrumbs(crumbs: Crumb[] | undefined) {
  const setCrumbs = useContext(SetCrumbsContext);
  // Compared by value, so a page can build the list on every render.
  const key = JSON.stringify(crumbs ?? null);
  useEffect(() => {
    setCrumbs((JSON.parse(key) as Crumb[] | null) ?? undefined);
  }, [key, setCrumbs]);
  useEffect(() => () => setCrumbs(undefined), [setCrumbs]);
}
