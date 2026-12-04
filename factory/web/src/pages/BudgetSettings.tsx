import { Alert, Button, Group, NumberInput, Progress, Select, Stack, Table, Text, TextInput, Title } from "@mantine/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, type BudgetSettings as Budget, type LimitStatus, type SpendBreakdown, type SpendResponse } from "../api";
import { SettingsNav } from "../components/SettingsNav";
import { formatReset, formatUsd } from "../format";

const LIMITS_NOTE = "Work already running can finish a call past the limit, so a period can end slightly over.";

function SpendBar({ label, limit, timezone }: { label: string; limit: LimitStatus; timezone: string }) {
  const percent = limit.limitUsd > 0 ? Math.min(100, (limit.spentUsd / limit.limitUsd) * 100) : 0;
  return (
    <Stack gap={4}>
      <Text size="sm">
        <Text span fw={600}>
          {label}
        </Text>{" "}
        {`${formatUsd(limit.spentUsd)} of ${formatUsd(limit.limitUsd)} · resets ${formatReset(limit.resetsAt, timezone)}`}
      </Text>
      <Progress value={percent} color={limit.reached ? "red" : "blue"} aria-label={label} />
    </Stack>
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
    <Stack gap="xs">
      <Title order={4}>Where it went (this month)</Title>
      {breakdown.byProject.length === 0 ? (
        <Text c="dimmed">No spend yet this month.</Text>
      ) : (
        <>
          <Table>
            <Table.Tbody>
              {breakdown.byProject.map((project) => (
                <Table.Tr key={project.projectId ?? "none"}>
                  <Table.Td>{project.name ?? "Not attributed to a project"}</Table.Td>
                  <Table.Td>{formatUsd(project.costUsd)}</Table.Td>
                  <Table.Td>
                    <Text size="sm" c="dimmed">
                      {stepSplit(project.bySteps)}
                    </Text>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <Text size="sm">{`By step: ${stepSplit(Object.fromEntries(byStep))}`}</Text>
        </>
      )}
    </Stack>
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

  if (loadError) return <Alert color="red">{loadError}</Alert>;
  if (!saved) return <Text c="dimmed">Loading…</Text>;

  return (
    <Stack>
      <SettingsNav current="budget" />
      <Title order={2}>Budget</Title>
      {spend ? (
        <Stack gap="sm">
          <SpendBar label="This week" limit={spend.status.week} timezone={spend.status.timezone} />
          <SpendBar label="This month" limit={spend.status.month} timezone={spend.status.timezone} />
        </Stack>
      ) : (
        spendDown && (
          <Text c="dimmed" role="status">
            Couldn't reach the budget just now.
          </Text>
        )
      )}

      <Group align="flex-start">
        <NumberInput label="Weekly limit (USD)" value={week} onChange={setWeek} min={0} decimalScale={2} fixedDecimalScale hideControls />
        <NumberInput label="Monthly limit (USD)" value={month} onChange={setMonth} min={0} decimalScale={2} fixedDecimalScale hideControls />
        <TextInput label="Alert at (%)" value={thresholds} onChange={(e) => setThresholds(e.currentTarget.value)} />
        <Select label="Timezone" data={zones} value={timezone} onChange={(value) => value && setTimezone(value)} searchable allowDeselect={false} />
      </Group>
      <Text size="sm" c="dimmed">
        {LIMITS_NOTE}
      </Text>
      <Group>
        <Button loading={saving} onClick={() => void save()}>
          Save
        </Button>
        {done && (
          <Text size="sm" role="status">
            Saved.
          </Text>
        )}
      </Group>
      {formError && (
        <Text c="red" size="sm" role="alert">
          {formError}
        </Text>
      )}

      {spend && <WhereItWent breakdown={spend.month} />}
    </Stack>
  );
}
