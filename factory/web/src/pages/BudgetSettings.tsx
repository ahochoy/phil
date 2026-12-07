import { NumberInput, Select, TextInput } from "@mantine/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, type BudgetSettings as Budget, type LimitStatus, type SpendBreakdown, type SpendResponse } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import styles from "../components/SettingsLayout.module.css";
import { formatReset, formatUsd } from "../format";
import { FormAlert, fieldClasses, monoFieldClasses } from "../projects/fields";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { DotWave } from "../ui/DotWave";

const LIMITS_NOTE = "Work already running can finish a call past the limit, so a period can end slightly over.";
const LEAD = "What Phil may spend, and where it has gone.";

function SpendBar({ label, limit, timezone }: { label: string; limit: LimitStatus; timezone: string }) {
  const percent = limit.limitUsd > 0 ? Math.min(100, (limit.spentUsd / limit.limitUsd) * 100) : 0;
  return (
    <div className={styles.row}>
      <div className={styles.spendHead}>
        <p className={styles.line}>
          <span className={styles.lineStrong}>{label}</span>{" "}
          {`${formatUsd(limit.spentUsd)} of ${formatUsd(limit.limitUsd)} · resets ${formatReset(limit.resetsAt, timezone)}`}
        </p>
        {limit.reached && <Chip tone="needs">Limit reached</Chip>}
      </div>
      <div className={styles.bar} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}>
        <div className={limit.reached ? `${styles.barFill} ${styles.barFillReached}` : styles.barFill} style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

/** "build $6.10 · triage $0.40", biggest first. */
function stepSplit(steps: Record<string, number>): string {
  return Object.entries(steps)
    .sort((a, b) => b[1] - a[1])
    .map(([step, usd]) => `${step} ${formatUsd(usd)}`)
    .join(" · ");
}

function WhereItWent({ breakdown }: { breakdown: SpendBreakdown }) {
  // The spend by step, summed over models.
  const byStep = new Map<string, number>();
  for (const row of breakdown.byStepModel) byStep.set(row.step, (byStep.get(row.step) ?? 0) + row.costUsd);
  return (
    <section className={styles.card}>
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle}>Where it went (this month)</h2>
      </div>
      {breakdown.byProject.length === 0 ? (
        <div className={styles.row}>
          <p className={`${styles.line} ${styles.muted}`}>No spend yet this month.</p>
        </div>
      ) : (
        <>
          <div className={styles.row}>
            <table className={styles.table}>
              <tbody>
                {breakdown.byProject.map((project) => (
                  <tr key={project.projectId ?? "none"}>
                    <td>{project.name ?? "Not attributed to a project"}</td>
                    <td className={styles.cellMono}>{formatUsd(project.costUsd)}</td>
                    <td className={styles.cellMuted}>{stepSplit(project.bySteps)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className={styles.row}>
            <p className={styles.line}>{`By step: ${stepSplit(Object.fromEntries(byStep))}`}</p>
          </div>
        </>
      )}
    </section>
  );
}

/** Whole percentages separated by commas (or spaces), or null when the text isn't that. */
function parseThresholds(text: string): number[] | null {
  const parts = text.split(/[\s,]+/).filter((part) => part !== "");
  return parts.every((part) => /^\d+$/.test(part)) ? parts.map(Number) : null;
}

export function BudgetSettings() {
  const [saved, setSaved] = useState<Budget | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [spend, setSpend] = useState<SpendResponse | null>(null);
  const [spendDown, setSpendDown] = useState(false);

  const [week, setWeek] = useState<number | string>("");
  const [month, setMonth] = useState<number | string>("");
  const [thresholds, setThresholds] = useState("");
  const [timezone, setTimezone] = useState("UTC");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);

  const fill = useCallback((budget: Budget) => {
    setSaved(budget);
    setWeek(budget.weekLimitUsd);
    setMonth(budget.monthLimitUsd);
    setThresholds(budget.thresholds.join(", "));
    setTimezone(budget.timezone);
  }, []);

  const loadSpend = useCallback(async () => {
    try {
      setSpend(await api.getSpend());
      setSpendDown(false);
    } catch {
      // Never shown as $0: the page says the budget can't be read.
      setSpend(null);
      setSpendDown(true);
    }
  }, []);

  useEffect(() => {
    api.getBudgetSettings().then(fill, (err) => setLoadError(err instanceof Error ? err.message : "could not load the budget settings"));
    void loadSpend();
  }, [fill, loadSpend]);

  const zones = useMemo(() => {
    const all: string[] = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
    // The saved zone (UTC, say) may not be in the platform's list; it must stay selectable.
    return all.includes(timezone) ? all : [timezone, ...all];
  }, [timezone]);

  async function save() {
    setDone(false);
    const parsed = parseThresholds(thresholds);
    if (parsed === null) {
      setFormError("Alert at: whole percentages separated by commas");
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      fill(await api.putBudgetSettings({ weekLimitUsd: Number(week), monthLimitUsd: Number(month), thresholds: parsed, timezone }));
      setDone(true);
      void loadSpend();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : "Couldn't reach the server. Try again.");
    } finally {
      setSaving(false);
    }
  }

  if (loadError) {
    return (
      <SettingsLayout current="budget" title="Budget" lead={LEAD}>
        <FormAlert>{loadError}</FormAlert>
      </SettingsLayout>
    );
  }
  if (!saved) {
    return (
      <SettingsLayout current="budget" title="Budget" lead={LEAD}>
        <p className={styles.loading}>
          <DotWave variant="loading" />
          Loading…
        </p>
      </SettingsLayout>
    );
  }

  return (
    <SettingsLayout current="budget" title="Budget" lead={LEAD}>
      {(spend || spendDown) && (
        <section className={styles.card}>
          <div className={styles.cardHead}>
            <h2 className={styles.cardTitle}>Spend</h2>
            <p className={styles.cardDescription}>What has been spent against each limit so far.</p>
          </div>
          {spend ? (
            <>
              <SpendBar label="This week" limit={spend.status.week} timezone={spend.status.timezone} />
              <SpendBar label="This month" limit={spend.status.month} timezone={spend.status.timezone} />
            </>
          ) : (
            <div className={styles.row}>
              <p className={`${styles.line} ${styles.muted}`} role="status">
                Couldn't reach the budget just now.
              </p>
            </div>
          )}
        </section>
      )}

      <section className={styles.card}>
        <div className={styles.cardHead}>
          <h2 className={styles.cardTitle}>Limits</h2>
          <p className={styles.cardDescription}>{LIMITS_NOTE}</p>
        </div>
        <div className={styles.row}>
          <div className={styles.fields}>
            <NumberInput
              label="Weekly limit (USD)"
              value={week}
              onChange={setWeek}
              min={0}
              decimalScale={2}
              fixedDecimalScale
              hideControls
              classNames={monoFieldClasses}
            />
            <NumberInput
              label="Monthly limit (USD)"
              value={month}
              onChange={setMonth}
              min={0}
              decimalScale={2}
              fixedDecimalScale
              hideControls
              classNames={monoFieldClasses}
            />
            <TextInput label="Alert at (%)" value={thresholds} onChange={(e) => setThresholds(e.currentTarget.value)} classNames={monoFieldClasses} />
            <Select
              label="Timezone"
              data={zones}
              value={timezone}
              onChange={(value) => value && setTimezone(value)}
              searchable
              allowDeselect={false}
              classNames={fieldClasses}
            />
          </div>
        </div>
      </section>

      <div className={styles.saveBar}>
        {formError && <FormAlert>{formError}</FormAlert>}
        {done && (
          <p className={styles.saved} role="status">
            Saved.
          </p>
        )}
        <Button variant="primary" className={styles.save} disabled={saving} aria-busy={saving} onClick={() => void save()}>
          Save
        </Button>
      </div>

      {spend && <WhereItWent breakdown={spend.month} />}
    </SettingsLayout>
  );
}
