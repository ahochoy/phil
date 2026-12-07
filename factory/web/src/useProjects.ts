import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Project } from "./api";

/**
 * Every project, loaded on mount. `reload` asks again (a caller such as the header search calls it when it
 * is about to show the list, so projects created, archived or renamed since show as they are now). A
 * failed load leaves the last list in place and sets `error`; the next reload tries again. An answer that
 * arrives after a newer one has started is dropped.
 */
export function useProjects(): { projects: Project[]; error: unknown; reload: () => void } {
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<unknown>(null);
  const latest = useRef(0);
  const mounted = useRef(true);

  const reload = useCallback(() => {
    const call = ++latest.current;
    api.listProjects().then(
      (list) => {
        if (!mounted.current || call !== latest.current) return;
        setProjects(list);
        setError(null);
      },
      (err: unknown) => {
        if (!mounted.current || call !== latest.current) return;
        setError(err);
      },
    );
  }, []);

  useEffect(() => {
    mounted.current = true;
    reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  return { projects, error, reload };
}
