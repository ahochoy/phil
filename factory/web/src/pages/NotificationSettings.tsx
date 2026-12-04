import { Alert, Button, Checkbox, Group, Stack, Table, Text, TextInput, Title } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, NOTIFY_EVENT_KINDS, type NotificationLog, type NotificationSettings as Settings, type NotifyEventKind } from "../api";
import { SettingsNav } from "../components/SettingsNav";
import { formatTime } from "../format";

const EVENT_LABEL: Record<NotifyEventKind, string> = {
  budget_threshold: "Budget thresholds crossed",
  budget_reached: "Budget limit reached",
  needs_you: "A build needs me",
  pr_opened: "A pull request was opened",
  build_failed: "A build failed",
  ticket_sync_failed: "Ticket sync failed",
};

export function NotificationSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [recent, setRecent] = useState<NotificationLog[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const loadRecent = useCallback(async () => {
    try {
      setRecent(await api.listNotifications());
    } catch {
      setRecent([]);
    }
  }, []);

  useEffect(() => {
    api.getNotificationSettings().then(setSettings, (err) => setLoadError(err instanceof Error ? err.message : "could not load the notification settings"));
    void loadRecent();
  }, [loadRecent]);

  async function save(current: Settings) {
    setSaving(true);
    setSaved(false);
    setSaveError(null);
    try {
      setSettings(await api.putNotificationSettings(current));
      setSaved(true);
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Couldn't reach the server. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function sendTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.sendTestEmail();
      setTestResult(result.ok ? { ok: true, text: "Test email sent." } : { ok: false, text: `Couldn't send: ${result.error ?? "unknown error"}` });
    } catch (err) {
      setTestResult({ ok: false, text: `Couldn't send: ${err instanceof Error ? err.message : "unknown error"}` });
    } finally {
      setTesting(false);
      void loadRecent();
    }
  }

  if (loadError) return <Alert color="red">{loadError}</Alert>;
  if (!settings) return <Text c="dimmed">Loading…</Text>;

  return (
    <Stack>
      <SettingsNav current="notifications" />
      <Title order={2}>Notifications</Title>
      <Group align="flex-end">
        <TextInput label="Email to" value={settings.email} onChange={(e) => setSettings({ ...settings, email: e.currentTarget.value })} style={{ flex: 1 }} />
        <Button variant="default" loading={testing} onClick={() => void sendTest()}>
          Send test email
        </Button>
      </Group>
      {testResult && (
        <Text size="sm" c={testResult.ok ? undefined : "red"} role="status">
          {testResult.text}
        </Text>
      )}
      <Checkbox label="Email me" checked={settings.enabled} onChange={(e) => setSettings({ ...settings, enabled: e.currentTarget.checked })} />
      <Stack gap="xs">
        {NOTIFY_EVENT_KINDS.map((kind) => (
          <Checkbox
            key={kind}
            label={EVENT_LABEL[kind]}
            checked={settings.events[kind]}
            onChange={(e) => setSettings({ ...settings, events: { ...settings.events, [kind]: e.currentTarget.checked } })}
          />
        ))}
      </Stack>
      <Group>
        <Button loading={saving} onClick={() => void save(settings)}>
          Save
        </Button>
        {saved && (
          <Text size="sm" role="status">
            Saved.
          </Text>
        )}
      </Group>
      {saveError && (
        <Text c="red" size="sm" role="alert">
          {saveError}
        </Text>
      )}

      <Title order={4}>Recent</Title>
      {recent === null ? (
        <Text c="dimmed">Loading…</Text>
      ) : recent.length === 0 ? (
        <Text c="dimmed">No emails yet.</Text>
      ) : (
        <Table>
          <Table.Tbody>
            {recent.map((entry) => (
              <Table.Tr key={entry.id}>
                <Table.Td>{formatTime(entry.createdAt)}</Table.Td>
                <Table.Td>{entry.subject}</Table.Td>
                <Table.Td>
                  <Text span c={entry.status === "failed" ? "red" : undefined}>
                    {entry.status}
                  </Text>
                  {entry.status === "failed" && entry.error && (
                    <Text size="xs" c="dimmed">
                      {entry.error}
                    </Text>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </Stack>
  );
}
