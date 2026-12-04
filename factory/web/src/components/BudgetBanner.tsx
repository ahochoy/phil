import { Alert, Anchor } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type Refusal } from "../api";
import { formatUsd } from "../format";
import { usePolling } from "../usePolling";

const POLL_MS = 60_000;

const WORDS = {
  week: { this: "This week's", resumes: "Monday 00:00" },
  month: { this: "This month's", resumes: "the 1st 00:00" },
} as const;

/** A thin bar across every page while a factory budget limit is reached. Quiet when the budget can't be read. */
export function BudgetBanner() {
  const [reached, setReached] = useState<Refusal | null>(null);

  const load = useCallback(async () => {
    try {
      setReached((await api.getSpend()).status.reached);
    } catch {
      // The banner only reports a limit it knows is reached; the settings screen says when the budget can't be read.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  usePolling(() => void load(), POLL_MS, true);

  if (!reached) return null;
  const words = WORDS[reached.limit];
  return (
    <Alert color="orange" role="status" radius={0} py="xs">
      {`${words.this} budget (${formatUsd(reached.limitUsd)}) is reached. Work resumes ${words.resumes}, or raise the limit in `}
      <Anchor component={Link} to="/settings/budget">
        Settings
      </Anchor>
      .
    </Alert>
  );
}
