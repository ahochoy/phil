import { Checkbox, TextInput } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, NOTIFY_EVENT_KINDS, type NotificationLog, type NotificationSettings as Settings, type NotifyEventKind } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import styles from "../components/SettingsLayout.module.css";
import { formatTime } from "../format";
import { FormAlert, monoFieldClasses } from "../projects/fields";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { DotWave } from "../ui/DotWave";

const LEAD = "Where Phil emails you, and what it emails you about.";
const CHECK_CLASSES = { label: styles.checkLabel };

const EVENT_LABEL: Record<NotifyEventKind, string> = {
  budget_threshold: "Budget thresholds crossed",
  budget_reached: "Budget limit reached",
  needs_you: "A build needs me",
  pr_opened: "A pull request was opened",
  build_failed: "A build failed",
  ticket_sync_failed: "Ticket sync failed",
};

const STATUS_TONE: Record<NotificationLog["status"], "outline" | "neutral" | "needs"> = { sent: "outline", pending: "neutral", failed: "needs" };
const STATUS_LABEL: Record<NotificationLog["status"], string> = { sent: "Sent", pending: "Pending", failed: "Failed" };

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

  if (loadError) {
    return (
      <SettingsLayout current="notifications" title="Notifications" lead={LEAD}>
        <FormAlert>{loadError}</FormAlert>
      </SettingsLayout>
    );
  }
  if (!settings) {
    return (
      <SettingsLayout current="notifications" title="Notifications" lead={LEAD}>
        <p className={styles.loading}>
          <DotWave variant="loading" />
          Loading…
        </p>
      </SettingsLayout>
    );
  }

  return (
    <SettingsLayout current="notifications" title="Notifications" lead={LEAD}>
      <section className={styles.card}>
        <div className={styles.cardHead}>
          <h2 className={styles.cardTitle}>Email</h2>
          <p className={styles.cardDescription}>Phil sends its emails to this address.</p>
        </div>
        <div className={`${styles.row} ${styles.rowLine}`}>
          <div className={styles.grow}>
            <TextInput label="Email to" value={settings.email} onChange={(e) => setSettings({ ...settings, email: e.currentTarget.value })} classNames={monoFieldClasses} />
          </div>
          <Button variant="outline" disabled={testing} aria-busy={testing} onClick={() => void sendTest()}>
            Send test email
          </Button>
        </div>
        {testResult && (
          <div className={styles.row}>
            <p className={testResult.ok ? styles.line : `${styles.line} ${styles.cellNote}`} role="status">
              {testResult.text}
            </p>
          </div>
        )}
        <div className={styles.row}>
          <Checkbox label="Email me" checked={settings.enabled} onChange={(e) => setSettings({ ...settings, enabled: e.currentTarget.checked })} classNames={CHECK_CLASSES} />
        </div>
      </section>

      <section className={styles.card}>
        <div className={styles.cardHead}>
          <h2 className={styles.cardTitle}>What to email me about</h2>
        </div>
        {NOTIFY_EVENT_KINDS.map((kind) => (
          <div key={kind} className={styles.row}>
            <Checkbox
              label={EVENT_LABEL[kind]}
              checked={settings.events[kind]}
              onChange={(e) => setSettings({ ...settings, events: { ...settings.events, [kind]: e.currentTarget.checked } })}
              classNames={CHECK_CLASSES}
            />
          </div>
        ))}
      </section>

      <div className={styles.saveBar}>
        {saveError && <FormAlert>{saveError}</FormAlert>}
        {saved && (
          <p className={styles.saved} role="status">
            Saved.
          </p>
        )}
        <Button variant="primary" className={styles.save} disabled={saving} aria-busy={saving} onClick={() => void save(settings)}>
          Save
        </Button>
      </div>

      <section className={styles.card}>
        <div className={styles.cardHead}>
          <h2 className={styles.cardTitle}>Recent</h2>
        </div>
        <div className={styles.row}>
          {recent === null ? (
            <p className={`${styles.line} ${styles.muted}`}>Loading…</p>
          ) : recent.length === 0 ? (
            <p className={`${styles.line} ${styles.muted}`}>No emails yet.</p>
          ) : (
            <table className={styles.table}>
              <tbody>
                {recent.map((entry) => (
                  <tr key={entry.id}>
                    <td className={styles.cellMono}>{formatTime(entry.createdAt)}</td>
                    <td>{entry.subject}</td>
                    <td>
                      <Chip tone={STATUS_TONE[entry.status]}>{STATUS_LABEL[entry.status]}</Chip>
                      {entry.status === "failed" && entry.error && <p className={styles.cellNote}>{entry.error}</p>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </SettingsLayout>
  );
}
