import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ItemDetailResponse, type RunEvent } from "../api";
import { isActiveRun } from "../format";
import { usePolling } from "../usePolling";

const POLL_MS = 2_000;
// A held run waits for the project to resume, which needs no quick polling.
const HELD_POLL_MS = 10_000;
/** The most feed lines kept; older ones scroll out of memory. */
export const MAX_FEED_LINES = 2_000;

/** New lines join the feed by id, so a poll that overlaps what is already held adds nothing twice. */
export function mergeFeed(held: RunEvent[], incoming: RunEvent[]): RunEvent[] {
  const ids = new Set(held.map((e) => e.id));
  const fresh = incoming.filter((e) => !ids.has(e.id));
  return fresh.length === 0 ? held : [...held, ...fresh].sort((a, b) => a.id - b.id);
}

export type ItemDetailState = {
  /** The item, its run and the feed held so far (the latest MAX_FEED_LINES lines of the current run). */
  data: ItemDetailResponse | null;
  /** Why the item couldn't be loaded at all. */
  error: string | null;
  /** Reads the item again; resolves once the answer is applied. */
  reload(): Promise<void>;
  /** A refresh failed after the item had loaded; what is shown stays and polling tries again. */
  refreshFailed: boolean;
  /** Older feed lines were dropped to stay within MAX_FEED_LINES. */
  trimmed: boolean;
  /** The time of the latest answer, so durations move with each poll. */
  now: number;
};

/**
 * Loads an item and keeps it current: every 2 s while its run is active or it is queued to build, every 10 s
 * while the run is held. Each poll asks only for feed lines past the last one held.
 */
export function useItemDetail(itemId: string): ItemDetailState {
  const [data, setData] = useState<ItemDetailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [trimmed, setTrimmed] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // What the feed holds, and for which run: a poll asks only for lines past the last one held.
  const held = useRef<{ runId: string | null; lines: RunEvent[]; trimmed: boolean }>({ runId: null, lines: [], trimmed: false });
  // `epoch` changes with the item (and on closing): answers to older requests are dropped. Within one
  // item, a slower, older answer never replaces a newer one that already arrived.
  const epoch = useRef(0);
  const started = useRef(0);
  const applied = useRef(0);
  const inFlight = useRef(0);
  const loaded = useRef(false);

  const load = useCallback(async () => {
    const mine = epoch.current;
    const request = ++started.current;
    inFlight.current++;
    try {
      const { feed: incoming, ...rest } = await api.getItem(itemId, held.current.lines.at(-1)?.id);
      if (mine !== epoch.current || request < applied.current) return;
      applied.current = request;
      // A new attempt starts a new feed.
      const sameRun = rest.run?.id === held.current.runId;
      let lines = sameRun ? mergeFeed(held.current.lines, incoming) : incoming;
      const wasTrimmed = sameRun && held.current.trimmed;
      const over = lines.length > MAX_FEED_LINES;
      if (over) lines = lines.slice(-MAX_FEED_LINES);
      held.current = { runId: rest.run?.id ?? null, lines, trimmed: wasTrimmed || over };
      loaded.current = true;
      setNow(Date.now());
      setData({ ...rest, feed: lines });
      setTrimmed(held.current.trimmed);
      setError(null);
      setRefreshFailed(false);
    } catch (err) {
      // A failure of a request already overtaken by a newer answer says nothing about the server now.
      if (mine !== epoch.current || request < applied.current) return;
      // An item that never loaded says why; one that did keeps what it shows and tries again.
      if (loaded.current) setRefreshFailed(true);
      else setError(err instanceof Error ? err.message : "could not load the item");
    } finally {
      if (mine === epoch.current) inFlight.current--;
    }
  }, [itemId]);

  // A different item starts from nothing.
  useEffect(() => {
    held.current = { runId: null, lines: [], trimmed: false };
    loaded.current = false;
    started.current = 0;
    applied.current = 0;
    inFlight.current = 0;
    setData(null);
    setTrimmed(false);
    setError(null);
    setRefreshFailed(false);
    return () => {
      epoch.current++;
    };
  }, [itemId]);
  useEffect(() => {
    void load();
  }, [load]);

  const run = data?.run ?? null;
  const isHeld = run?.status === "held";
  const polling =
    data !== null && ((run !== null && (isActiveRun(run.status) || isHeld)) || (data.item.state === "ready" && data.item.buildQueuedAt !== null));
  // A tick waits for a request still on its way, so a slow server is not asked again before it has answered.
  usePolling(
    () => {
      if (inFlight.current === 0) void load();
    },
    isHeld ? HELD_POLL_MS : POLL_MS,
    polling,
  );

  return { data, error, reload: load, refreshFailed, trimmed, now };
}
