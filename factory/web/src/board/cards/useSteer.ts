import { useState } from "react";
import { api, type BuildVerb } from "../../api";

/** Sends one steering verb for a card's item, then asks the board to reload. Busy and error are the card's to show. */
export function useSteer(itemId: string, onChanged?: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function steer(verb: BuildVerb) {
    setBusy(true);
    setError(null);
    try {
      await api.steer(itemId, verb);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "that didn't go through");
    } finally {
      setBusy(false);
    }
  }

  return { busy, error, steer };
}
