import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { usePolling } from "../usePolling";

const POLL_MS = 5_000;
const KEEP = 4;

export type LiveLine = { text: string; at: number };
type Held = { lastId?: number; lines: LiveLine[] };

/**
 * The last 4 feed lines of each item, oldest first, for the live status on In progress cards. Each item's
 * feed is read once and then polled every 5 seconds for the lines past the last one held.
 */
export function useLiveLines(itemIds: string[]): Record<string, LiveLine[]> {
  const key = itemIds.join(",");
  const held = useRef<Record<string, Held>>({});
  const loading = useRef(new Set<string>());
  const [lines, setLines] = useState<Record<string, LiveLine[]>>({});

  const load = useCallback(async () => {
    const ids = key === "" ? [] : key.split(",");
    // Items that left the column are forgotten.
    for (const id of Object.keys(held.current)) if (!ids.includes(id)) delete held.current[id];
    await Promise.all(
      ids.map(async (id) => {
        // A slow answer must not overlap the next poll, or the same lines would be added twice.
        if (loading.current.has(id)) return;
        loading.current.add(id);
        const before = held.current[id] ?? { lines: [] };
        try {
          const { feed } = await api.getItem(id, before.lastId);
          if (feed.length === 0 && held.current[id]) return;
          held.current[id] = {
            lastId: feed.at(-1)?.id ?? before.lastId,
            lines: [...before.lines, ...feed.map((line) => ({ text: line.text, at: line.at }))].slice(-KEEP),
          };
        } catch {
          // The card keeps the lines it has; the next poll tries again.
        } finally {
          loading.current.delete(id);
        }
      }),
    );
    setLines(Object.fromEntries(ids.filter((id) => held.current[id]).map((id) => [id, held.current[id].lines])));
  }, [key]);

  useEffect(() => {
    void load();
  }, [load]);
  usePolling(() => void load(), POLL_MS, key !== "");

  return lines;
}
