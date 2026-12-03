import { Alert, Badge, Button, Card, Group, Paper, ScrollArea, Stack, Text, Textarea, Title } from "@mantine/core";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, chatSocketUrl } from "../api";
import { TicketLink } from "./TicketLink";

type Message = { role: "user" | "assistant"; text: string };
type ConfirmCard = {
  match: { externalKey: string; url: string; title: string; author: string; preview: string } | null;
  draft: { title: string; body: string };
};
type Filed = { id: string; externalKey: string; url: string };
// Mirrors the worker's ChangeRow/ChangesCard (worker/src/chat/changes.ts). Rows from before the worker
// kept the ticket's url have none.
type ChangeRow = {
  id: string;
  externalKey: string;
  url?: string | null;
  title: string;
  field: string;
  from: string | null;
  to: string;
  status: "pending" | "applying" | "applied" | "failed" | "cancelled";
  error: string | null;
};
type ChangesCard = { mode: "pending" | "done"; rows: ChangeRow[] };
const changeBadgeColours: Record<ChangeRow["status"], string> = {
  pending: "yellow",
  applying: "blue",
  applied: "green",
  failed: "red",
  cancelled: "gray",
};

// A done card with nothing on it has nothing to show.
function visibleChanges(card: ChangesCard | null | undefined): ChangesCard | null {
  if (!card || (card.mode === "done" && card.rows.length === 0)) return null;
  return card;
}
type Status = "connecting" | "open" | "reconnecting";

const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
// Mantine's light variant flips with the colour scheme, so the text stays readable on its bubble in
// both light and dark mode. A fixed shade like blue.0 stays near-white and loses light text in dark mode.
const bubbleColours = {
  user: { bg: "var(--mantine-color-blue-light)", c: "var(--mantine-color-blue-light-color)" },
  assistant: { bg: "var(--mantine-color-gray-light)", c: "var(--mantine-color-gray-light-color)" },
};
const storageKey = (projectId: string) => `phil.chat.${projectId}`;

function readStored(projectId: string): string | null {
  try {
    return localStorage.getItem(storageKey(projectId));
  } catch {
    return null;
  }
}
function writeStored(projectId: string, chatId: string | null) {
  try {
    if (chatId) localStorage.setItem(storageKey(projectId), chatId);
    else localStorage.removeItem(storageKey(projectId));
  } catch {
    // a convenience only
  }
}

/** The project's intake chat: streams Phil's reply, shows the confirm card, then the filed ticket's link. */
export function ChatPanel({ projectId }: { projectId: string }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [streaming, setStreaming] = useState("");
  const [card, setCard] = useState<ConfirmCard | null>(null);
  const [tapped, setTapped] = useState(false);
  const [filed, setFiled] = useState<Filed | null>(null);
  const [toolStatus, setToolStatus] = useState("");
  const [changes, setChanges] = useState<ChangesCard | null>(null);
  const [changesTapped, setChangesTapped] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>("connecting");
  const [text, setText] = useState("");
  const [generation, setGeneration] = useState(0);
  const socketRef = useRef<WebSocket | null>(null);
  const chatIdRef = useRef<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setMessages([]);
    setStreaming("");
    setCard(null);
    setTapped(false);
    setFiled(null);
    setToolStatus("");
    setChanges(null);
    setChangesTapped(false);
    setError(null);
    setBusy(false);
    setStatus("connecting");

    function handle(raw: unknown) {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      switch (msg.type) {
        case "token":
          setStreaming((s) => s + String(msg.text ?? ""));
          break;
        case "status":
          // The tokens so far were a preamble to a tool call, not the reply.
          setStreaming("");
          setToolStatus(String(msg.text ?? ""));
          break;
        case "changes":
          setChanges(visibleChanges({ mode: msg.mode as ChangesCard["mode"], rows: (msg.rows as ChangeRow[]) ?? [] }));
          setChangesTapped(false);
          // A turn can end on a card with no reply, so the status line must not outlive it.
          setToolStatus("");
          break;
        case "reply":
          setStreaming("");
          setToolStatus("");
          setMessages((m) => [...m, { role: "assistant", text: String(msg.text ?? "") }]);
          setBusy(false);
          break;
        case "confirm":
          setCard({ match: (msg.match as ConfirmCard["match"]) ?? null, draft: msg.draft as ConfirmCard["draft"] });
          setTapped(false);
          setToolStatus("");
          setBusy(false);
          break;
        case "filed":
          setFiled(msg.item as Filed);
          setCard(null);
          setToolStatus("");
          setBusy(false);
          break;
        case "history":
          // A (re)connect: rebuild everything from the server's copy.
          setMessages((msg.messages as Message[]) ?? []);
          setStreaming("");
          setCard((msg.confirm as ConfirmCard | undefined) ?? null);
          setTapped(false);
          setFiled((msg.filed as Filed | undefined) ?? null);
          setChanges(visibleChanges(msg.changes as ChangesCard | undefined));
          setChangesTapped(false);
          setToolStatus("");
          setBusy(false);
          break;
        case "error":
          // A stream that failed part way leaves no half reply behind.
          setStreaming("");
          setToolStatus("");
          // A failed Apply or Cancel sends only this, so the card must be tappable again.
          setChangesTapped(false);
          setError(String(msg.message ?? "something went wrong"));
          setBusy(false);
          break;
      }
    }

    function connect() {
      const socket = new WebSocket(chatSocketUrl(projectId));
      socketRef.current = socket;
      socket.onopen = () => {
        attempts = 0;
        setStatus("open");
        socket.send(JSON.stringify({ type: "history", chatId: chatIdRef.current }));
      };
      socket.onmessage = (event) => handle(event.data);
      socket.onclose = () => {
        if (disposed) return;
        setStatus("reconnecting");
        setStreaming("");
        setToolStatus("");
        setBusy(false);
        const wait = Math.min(BACKOFF_START_MS * 2 ** attempts, BACKOFF_MAX_MS);
        attempts += 1;
        timer = setTimeout(connect, wait);
      };
    }

    async function start() {
      try {
        let chatId = readStored(projectId);
        if (!chatId) {
          chatId = (await api.createChat(projectId)).id;
          writeStored(projectId, chatId);
        }
        if (disposed) return;
        chatIdRef.current = chatId;
        connect();
      } catch (err) {
        if (!disposed) setError(err instanceof Error ? err.message : "could not start a chat");
      }
    }
    void start();

    return () => {
      disposed = true;
      clearTimeout(timer);
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
    };
  }, [projectId, generation]);

  const send = useCallback((message: Record<string, unknown>) => {
    socketRef.current?.send(JSON.stringify({ ...message, chatId: chatIdRef.current }));
  }, []);

  const open = status === "open";

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = text.trim();
    if (!value || !open || busy) return;
    setMessages((m) => [...m, { role: "user", text: value }]);
    setText("");
    setError(null);
    setCard(null);
    // A pending card still waits for Apply; a finished one is old news once the chat moves on.
    setChanges((c) => (c?.mode === "pending" ? c : null));
    setBusy(true);
    send({ type: "user", text: value });
  }

  function choose(choice: "use" | "file_new") {
    if (tapped || !open) return;
    setTapped(true);
    setError(null);
    send({ type: "confirm", choice });
  }

  // The tap names the rows on the card that still wait (pending or failed), so the worker never applies
  // a row the user hasn't seen. While a turn runs it may be proposing rows this card doesn't show yet,
  // so the buttons wait for it to finish.
  function decide(action: "apply" | "cancel") {
    if (changesTapped || !open || busy || !changes) return;
    const ids = changes.rows.filter((r) => r.status === "pending" || r.status === "failed").map((r) => r.id);
    if (ids.length === 0) return;
    setChangesTapped(true);
    setError(null);
    send({ type: "changes", action, ids });
  }

  function newChat() {
    writeStored(projectId, null);
    setGeneration((g) => g + 1);
  }

  return (
    <Paper withBorder p="md">
      <Stack>
        <Group justify="space-between">
          <Title order={3}>Chat with Phil</Title>
          <Group gap="xs">
            {status !== "open" && <Badge color="yellow">{status === "connecting" ? "Connecting…" : "Reconnecting…"}</Badge>}
            <Button size="xs" variant="default" onClick={newChat}>
              New chat
            </Button>
          </Group>
        </Group>
        <ScrollArea.Autosize mah={420}>
          <Stack gap="xs">
            {messages.map((m, i) => (
              <Paper key={i} p="xs" {...bubbleColours[m.role === "user" ? "user" : "assistant"]} data-testid={`${m.role}-message`}>
                <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
                  {m.text}
                </Text>
              </Paper>
            ))}
            {streaming && (
              <Paper p="xs" {...bubbleColours.assistant} data-testid="assistant-message">
                <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
                  {streaming}
                </Text>
              </Paper>
            )}
          </Stack>
        </ScrollArea.Autosize>
        {toolStatus && (
          <Text size="sm" c="dimmed" data-testid="chat-status">
            {toolStatus}
          </Text>
        )}
        {changes && (
          <Card withBorder data-testid="changes-card">
            <Stack gap="xs">
              <Text fw={600}>{changes.mode === "pending" ? "Proposed changes" : "Changes"}</Text>
              {changes.rows.map((row) => (
                <Stack key={row.id} gap={2}>
                  <Group gap="xs">
                    {/* A row without a url (an old one) shows the key as plain text. */}
                    <TicketLink url={row.url ?? ""} label={row.externalKey} />
                    <Text fw={600}>{row.title}</Text>
                    <Badge color={changeBadgeColours[row.status]}>{row.status}</Badge>
                  </Group>
                  <Group gap="xs">
                    <Text size="sm">{row.field}</Text>
                    <Text size="sm" c="dimmed">{`${row.from ?? "none"} → ${row.to}`}</Text>
                  </Group>
                  {row.status === "failed" && row.error && (
                    <Text size="sm" c="red">
                      {row.error}
                    </Text>
                  )}
                </Stack>
              ))}
              {changes.mode === "pending" && (
                <Group>
                  <Button disabled={changesTapped || !open || busy} onClick={() => decide("apply")}>
                    Apply
                  </Button>
                  <Button variant="default" disabled={changesTapped || !open || busy} onClick={() => decide("cancel")}>
                    Cancel
                  </Button>
                </Group>
              )}
            </Stack>
          </Card>
        )}
        {card && (
          <Card withBorder data-testid="confirm-card">
            <Stack gap="xs">
              {card.match ? (
                <>
                  <Text fw={600}>Phil found a matching ticket</Text>
                  <Group gap="xs">
                    <TicketLink url={card.match.url} label={card.match.externalKey} />
                    <Text fw={600}>{card.match.title}</Text>
                  </Group>
                  <Text size="sm" c="dimmed">
                    by {card.match.author}
                  </Text>
                  <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
                    {card.match.preview}
                  </Text>
                </>
              ) : (
                <Text fw={600}>No matching ticket found</Text>
              )}
              <Text size="sm" c="dimmed">
                Agreed goal: {card.draft.title}
              </Text>
              <Group>
                {card.match && (
                  <Button disabled={tapped || !open} onClick={() => choose("use")}>
                    Use this ticket
                  </Button>
                )}
                <Button variant={card.match ? "default" : "filled"} disabled={tapped || !open} onClick={() => choose("file_new")}>
                  File a new one
                </Button>
              </Group>
            </Stack>
          </Card>
        )}
        {filed && (
          <Alert color="green" title="Queued">
            <Text>
              Ticket <TicketLink url={filed.url} label={filed.externalKey} /> is with Phil.
            </Text>
          </Alert>
        )}
        {error && (
          <Alert color="red" role="alert">
            {error}
          </Alert>
        )}
        <form onSubmit={submit}>
          <Stack gap="xs">
            <Textarea
              label="Message"
              rows={2}
              resize="vertical"
              value={text}
              disabled={!open}
              onChange={(e) => setText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <Group justify="flex-end">
              <Button type="submit" disabled={!open || busy || !text.trim()}>
                Send
              </Button>
            </Group>
          </Stack>
        </form>
      </Stack>
    </Paper>
  );
}
