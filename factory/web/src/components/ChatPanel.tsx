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
        case "reply":
          setStreaming("");
          setMessages((m) => [...m, { role: "assistant", text: String(msg.text ?? "") }]);
          setBusy(false);
          break;
        case "confirm":
          setCard({ match: (msg.match as ConfirmCard["match"]) ?? null, draft: msg.draft as ConfirmCard["draft"] });
          setTapped(false);
          setBusy(false);
          break;
        case "filed":
          setFiled(msg.item as Filed);
          setCard(null);
          setBusy(false);
          break;
        case "history":
          // A (re)connect: rebuild everything from the server's copy.
          setMessages((msg.messages as Message[]) ?? []);
          setStreaming("");
          setCard((msg.confirm as ConfirmCard | undefined) ?? null);
          setTapped(false);
          setFiled((msg.filed as Filed | undefined) ?? null);
          setBusy(false);
          break;
        case "error":
          // A stream that failed part way leaves no half reply behind.
          setStreaming("");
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
    if (!value || !open || busy || filed) return;
    setMessages((m) => [...m, { role: "user", text: value }]);
    setText("");
    setError(null);
    setCard(null);
    setBusy(true);
    send({ type: "user", text: value });
  }

  function choose(choice: "use" | "file_new") {
    if (tapped || !open) return;
    setTapped(true);
    setError(null);
    send({ type: "confirm", choice });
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
              Ticket <TicketLink url={filed.url} label={filed.externalKey} /> is with Phil. Start a new chat for another task.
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
              disabled={!open || Boolean(filed)}
              onChange={(e) => setText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <Group justify="flex-end">
              <Button type="submit" disabled={!open || busy || Boolean(filed) || !text.trim()}>
                Send
              </Button>
            </Group>
          </Stack>
        </form>
      </Stack>
    </Paper>
  );
}
