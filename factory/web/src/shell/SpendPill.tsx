import { Popover } from "@mantine/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type BudgetSettings, type SpendResponse } from "../api";
import { formatUsd } from "../format";
import { usePolling } from "../usePolling";
import { SpendPopover } from "./SpendPopover";
import styles from "./SpendPill.module.css";

const POLL_MS = 60_000;

function BarsIcon() {
  return (
    <svg aria-hidden="true" className={styles.icon} width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
      <rect x="1.5" y="8" width="3" height="6.5" rx="0.5" />
      <rect x="6.5" y="3.5" width="3" height="11" rx="0.5" />
      <rect x="11.5" y="6" width="3" height="8.5" rx="0.5" />
    </svg>
  );
}

/**
 * The header's spend pill: the month's spend so far. It opens the spend popover. When spend can't be read
 * the pill says "Spend —" and the popover shows a short error; nothing else on the page depends on it.
 */
export function SpendPill() {
  const [spend, setSpend] = useState<SpendResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [budget, setBudget] = useState<BudgetSettings | null>(null);
  const [opened, setOpened] = useState(false);
  const pillRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    try {
      setSpend(await api.getSpend());
      setFailed(false);
    } catch {
      setFailed(true);
    }
    try {
      setBudget(await api.getBudgetSettings());
    } catch {
      // Without the settings the popover simply has no threshold marker.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  usePolling(() => void load(), POLL_MS, true);

  // Mantine closes on Escape only while focus is inside the dropdown; the pill keeps focus when it opens, so
  // listen on the document and hand focus back to the pill. An Escape something else already handled (a
  // dialog, the search box) is left alone.
  useEffect(() => {
    if (!opened) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setOpened(false);
      pillRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [opened]);

  const amount = spend ? formatUsd(spend.status.month.spentUsd) : null;
  const label = amount ?? (failed ? "Spend —" : "…");
  return (
    // Not in a portal: the dropdown sits right after the pill, so Tab moves into it.
    <Popover opened={opened} onChange={setOpened} position="bottom-end" width={440} offset={8} withinPortal={false} returnFocus closeOnClickOutside>
      <Popover.Target>
        <button
          ref={pillRef}
          type="button"
          className={styles.pill}
          aria-label={amount ? `Spend this month ${amount}` : label}
          onClick={() => setOpened((open) => !open)}
        >
          {amount && <BarsIcon />}
          <span>{label}</span>
        </button>
      </Popover.Target>
      <Popover.Dropdown className={styles.dropdown} aria-label="Spend">
        <SpendPopover spend={spend} failed={failed} thresholds={budget?.thresholds ?? []} onNavigate={() => setOpened(false)} />
      </Popover.Dropdown>
    </Popover>
  );
}
