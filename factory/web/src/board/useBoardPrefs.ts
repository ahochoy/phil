import { useState } from "react";
import { COLUMNS, type Column } from "../ui/columns";
import { DEFAULT_DONE_WINDOW, DONE_WINDOWS, type DoneWindow } from "./model";

type Stored = { hidden: Column[]; window: DoneWindow };

const storageKey = (projectId: string) => `phil.board.${projectId}`;

/** The stored settings, checked value by value: anything unknown falls back to the defaults. */
function readPrefs(projectId: string): Stored {
  const fallback: Stored = { hidden: [], window: DEFAULT_DONE_WINDOW };
  let raw: unknown;
  try {
    const text = localStorage.getItem(storageKey(projectId));
    if (text === null) return fallback;
    raw = JSON.parse(text);
  } catch {
    return fallback;
  }
  if (typeof raw !== "object" || raw === null) return fallback;
  const { hidden, window } = raw as { hidden?: unknown; window?: unknown };
  return {
    hidden: Array.isArray(hidden) ? COLUMNS.filter((column) => hidden.includes(column)) : [],
    window: DONE_WINDOWS.some((w) => w.value === window) ? (window as DoneWindow) : DEFAULT_DONE_WINDOW,
  };
}

function writePrefs(projectId: string, prefs: Stored) {
  try {
    localStorage.setItem(storageKey(projectId), JSON.stringify(prefs));
  } catch {
    // Storage can be full or switched off; the settings then last as long as the page.
  }
}

/**
 * Which columns a project's board hides and how far back Done reaches, kept per project in localStorage.
 * The column header's collapse button and the toolbar toggles share this one state.
 */
export function useBoardPrefs(projectId: string): {
  hidden: Set<Column>;
  toggle(column: Column): void;
  window: DoneWindow;
  setWindow(window: DoneWindow): void;
} {
  const [state, setState] = useState(() => ({ projectId, prefs: readPrefs(projectId) }));
  // Another project's board: read its settings in place of the old ones.
  let prefs = state.prefs;
  if (state.projectId !== projectId) {
    prefs = readPrefs(projectId);
    setState({ projectId, prefs });
  }

  const save = (next: Stored) => {
    writePrefs(projectId, next);
    setState({ projectId, prefs: next });
  };

  return {
    hidden: new Set(prefs.hidden),
    toggle: (column) =>
      save({
        ...prefs,
        hidden: prefs.hidden.includes(column) ? prefs.hidden.filter((c) => c !== column) : COLUMNS.filter((c) => c === column || prefs.hidden.includes(c)),
      }),
    window: prefs.window,
    setWindow: (window) => save({ ...prefs, window }),
  };
}
