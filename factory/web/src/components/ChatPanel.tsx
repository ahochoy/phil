import { Textarea } from "@mantine/core";
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type ReactNode } from "react";
import { api, chatSocketUrl, MAX_ATTACHMENTS, PASTE_AS_FILE_CHARS, type AttachmentRef, type ChatTurn } from "../api";
import avatar from "../assets/phil-avatar.png";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { DotWave } from "../ui/DotWave";
import { AttachmentChip, SentAttachment } from "./AttachmentChip";
import styles from "./ChatPanel.module.css";
import { ChatText } from "./ChatText";
import { TicketLink } from "./TicketLink";

type Message = ChatTurn;
/** A file in the composer: uploading, ready (it has the server's reference) or refused (it has the server's message). */
type Pending = { key: number; name: string; size: number; state: "uploading" | "ready" | "error"; attachment?: AttachmentRef; error?: string };
type ConfirmCard = {
  match: { externalKey: string; url: string; title: string; author: string; preview: string } | null;
  draft: { title: string; body: string };
};
type Filed = { id: string; externalKey: string; url: string };
// Mirrors the worker's ChangeRow/ChangesCard (worker/src/chat/changes.ts). Rows from before the worker
// kept the ticket's url have none. A PR kind's url is the PR's.
type ChangeRow = {
  id: string;
  kind: "update" | "pick_up" | "rerun_checks" | "revise_pr";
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
// The chip's word carries the status; the tone only supports it.
const changeChipTone: Record<ChangeRow["status"], "needs" | "review" | "outline" | "neutral"> = {
  pending: "review",
  applying: "outline",
  applied: "outline",
  failed: "needs",
  cancelled: "neutral",
};
const changeChipLabel: Record<ChangeRow["status"], string> = {
  pending: "Pending",
  applying: "Applying",
  applied: "Applied",
  failed: "Failed",
  cancelled: "Cancelled",
};

// A row about a pull request (a rerun or a revision) is named for the PR, from its link; a ticket's, by its key.
const PR_KINDS: ReadonlySet<ChangeRow["kind"]> = new Set(["rerun_checks", "revise_pr"]);
function rowLabel(row: ChangeRow): string {
  if (!PR_KINDS.has(row.kind)) return row.externalKey;
  const n = row.url?.match(/\/pull\/(\d+)\/?$/)?.[1];
  return n ? `PR #${n}` : "Pull request";
}

// A done card with nothing on it has nothing to show.
function visibleChanges(card: ChangesCard | null | undefined): ChangesCard | null {
  if (!card || (card.mode === "done" && card.rows.length === 0)) return null;
  return card;
}
type Status = "connecting" | "open" | "reconnecting";

const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
/** Within this of the bottom, the log counts as read to the end and follows new lines. */
const NEAR_BOTTOM_PX = 48;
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

/**
 * The project's triage chat: streams Phil's reply, shows the confirm card, then the filed ticket's link.
 * It fills its container: a header row, the messages (which scroll) and the composer. `title` heads the
 * header row (a string becomes the `# project` heading; Home passes its channel tabs); `actions` sit at its
 * end, after New chat.
 */
export function ChatPanel({ projectId, title, actions }: { projectId: string; title?: ReactNode; actions?: ReactNode }) {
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
  const [pending, setPending] = useState<Pending[]>([]);
  const [dragging, setDragging] = useState(false);
  const nextKey = useRef(1);
  const pastes = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const chatIdRef = useRef<string | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);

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
    setPending([]);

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
          // A reply naming its chat is a background run's report, not this turn's reply: it joins the
          // conversation if it is this chat's, and the turn under way (if any) carries on.
          if (typeof msg.chatId === "string") {
            if (msg.chatId === chatIdRef.current) setMessages((m) => [...m, { role: "assistant", text: String(msg.text ?? "") }]);
            break;
          }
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

  // The newest line stays in view as the chat grows, for someone already reading at the bottom. Scrolling up
  // to read back stops it; sending a message or opening another chat starts it again.
  const pinned = useRef(true);
  useEffect(() => {
    pinned.current = true;
  }, [projectId, generation]);
  useEffect(() => {
    const log = logRef.current;
    if (log && pinned.current) log.scrollTop = log.scrollHeight;
  }, [messages, streaming, toolStatus, busy, card, changes, filed, error]);

  const open = status === "open";
  // The wave shows while Phil works: a tool's status line, or a sent message with no reply streaming yet.
  const thinking = toolStatus !== "" || (busy && streaming === "");

  const uploading = pending.some((p) => p.state === "uploading");
  const ready = pending.flatMap((p) => (p.state === "ready" && p.attachment ? [p.attachment] : []));
  const full = pending.length >= MAX_ATTACHMENTS;
  const canSend = open && !busy && !uploading && (text.trim() !== "" || ready.length > 0);

  // Each file uploads at once. A chip removed mid-upload drops the result when it lands.
  function addFiles(files: { blob: Blob; name: string }[]) {
    const room = Math.max(0, MAX_ATTACHMENTS - pending.length);
    const taken = files.slice(0, room).map((f) => ({ ...f, key: nextKey.current++ }));
    if (taken.length === 0) return;
    setPending((p) => [...p, ...taken.map((f) => ({ key: f.key, name: f.name, size: f.blob.size, state: "uploading" as const }))]);
    for (const f of taken) {
      api
        .uploadAttachment(projectId, f.blob, f.name)
        .then((attachment) => setPending((p) => p.map((x) => (x.key === f.key ? { ...x, state: "ready", attachment } : x))))
        .catch((err) =>
          setPending((p) =>
            p.map((x) => (x.key === f.key ? { ...x, state: "error", error: err instanceof Error ? err.message : "The upload failed." } : x)),
          ),
        );
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    // At the cap nothing is intercepted, so no pasted text is lost; the "up to 5 files" note is already showing.
    if (full) return;
    const data = event.clipboardData;
    const pasted = data.getData("text");
    const images = Array.from(data.files ?? []).filter((f) => f.type.startsWith("image/"));
    // A spreadsheet or document copy carries text and an image preview; the text is what the person meant.
    if (images.length > 0 && pasted === "") {
      event.preventDefault();
      addFiles(images.map((f) => ({ blob: f, name: f.name || "pasted-image.png" })));
      return;
    }
    // A long paste would swamp the message box and the model's prompt; it travels as a file Phil can read in parts.
    if (pasted.length > PASTE_AS_FILE_CHARS) {
      event.preventDefault();
      pastes.current += 1;
      addFiles([{ blob: new Blob([pasted], { type: "text/plain" }), name: `pasted-text-${pastes.current}.txt` }]);
    }
  }

  const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
  function onDrop(event: DragEvent) {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    setDragging(false);
    addFiles(Array.from(event.dataTransfer.files).map((f) => ({ blob: f, name: f.name })));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = text.trim();
    if (!canSend) return;
    pinned.current = true;
    setMessages((m) => [...m, { role: "user", text: value, ...(ready.length > 0 ? { attachments: ready } : {}) }]);
    setText("");
    setPending([]);
    setError(null);
    setCard(null);
    // A pending card still waits for Apply; a finished one is old news once the chat moves on.
    setChanges((c) => (c?.mode === "pending" ? c : null));
    setBusy(true);
    send({ type: "user", text: value, ...(ready.length > 0 ? { attachments: ready.map((a) => a.id) } : {}) });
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
    <div
      className={styles.panel}
      data-testid="chat-panel"
      data-dragging={dragging ? "true" : undefined}
      onDragEnter={(e) => {
        if (carriesFiles(e)) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragOver={(e) => {
        if (carriesFiles(e)) e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <div className={styles.head}>
        {typeof title === "string" ? <h2 className={styles.title}>{title}</h2> : title}
        <span className={styles.headEnd}>
          {status !== "open" && <Chip tone="outline">{status === "connecting" ? "Connecting…" : "Reconnecting…"}</Chip>}
          <Button variant="ghost" onClick={newChat}>
            New chat
          </Button>
          {actions}
        </span>
      </div>
      <div
        ref={logRef}
        className={styles.log}
        // It scrolls on its own, so it takes focus: a keyboard can then scroll it with the arrow keys.
        tabIndex={0}
        role="region"
        aria-label="Messages"
        data-testid="chat-log"
        onScroll={(event) => {
          const log = event.currentTarget;
          pinned.current = log.scrollHeight - log.scrollTop - log.clientHeight < NEAR_BOTTOM_PX;
        }}
      >
        {messages.map((m, i) => (m.role === "user" ? <Mine key={i} text={m.text} attachments={m.attachments} /> : <Phil key={i} text={m.text} />))}
        {streaming && <Phil text={streaming} />}
        {thinking && (
          <div className={styles.thinking} data-testid="chat-thinking">
            <DotWave variant="thinking" />
            {toolStatus ? <span data-testid="chat-status">{toolStatus}</span> : <span>Thinking…</span>}
          </div>
        )}
        {changes && (
          <div className={styles.card} data-testid="changes-card">
            <p className={styles.cardTitle}>{changes.mode === "pending" ? "Proposed changes" : "Changes"}</p>
            <ul className={styles.rows}>
              {changes.rows.map((row) => (
                <li key={row.id} className={styles.changeRow}>
                  <span className={styles.line}>
                    {/* A row without a url (an old one) shows the key as plain text. */}
                    <TicketLink url={row.url ?? ""} label={rowLabel(row)} />
                    <span className={styles.strong}>{row.title}</span>
                    <Chip tone={changeChipTone[row.status]}>{changeChipLabel[row.status]}</Chip>
                  </span>
                  <span className={styles.line}>
                    <span>{row.field}</span>
                    {/* A revision changes nothing from a value: it shows the instruction. */}
                    <span className={styles.dim}>{row.kind === "revise_pr" ? row.to : `${row.from ?? "none"} → ${row.to}`}</span>
                  </span>
                  {row.status === "failed" && row.error && <span className={styles.rowError}>{row.error}</span>}
                </li>
              ))}
            </ul>
            {changes.mode === "pending" && (
              <div className={styles.actions}>
                <Button variant="primary" disabled={changesTapped || !open || busy} onClick={() => decide("apply")}>
                  Apply
                </Button>
                <Button variant="outline" disabled={changesTapped || !open || busy} onClick={() => decide("cancel")}>
                  Cancel
                </Button>
              </div>
            )}
          </div>
        )}
        {card && (
          <div className={styles.card} data-testid="confirm-card">
            {card.match ? (
              <>
                <p className={styles.cardTitle}>Phil found a matching ticket</p>
                <span className={styles.line}>
                  <TicketLink url={card.match.url} label={card.match.externalKey} />
                  <span className={styles.strong}>{card.match.title}</span>
                </span>
                <span className={styles.dim}>by {card.match.author}</span>
                <p className={styles.preview}>{card.match.preview}</p>
              </>
            ) : (
              <p className={styles.cardTitle}>No matching ticket found</p>
            )}
            <span className={styles.dim}>Agreed goal: {card.draft.title}</span>
            <div className={styles.actions}>
              {card.match && (
                <Button variant="primary" disabled={tapped || !open} onClick={() => choose("use")}>
                  Use this ticket
                </Button>
              )}
              <Button variant={card.match ? "outline" : "primary"} disabled={tapped || !open} onClick={() => choose("file_new")}>
                File a new one
              </Button>
            </div>
          </div>
        )}
        {filed && (
          <div className={styles.filed}>
            <p className={styles.cardTitle}>Queued</p>
            <p className={styles.filedText}>
              Ticket <TicketLink url={filed.url} label={filed.externalKey} /> is with Phil.
            </p>
          </div>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </div>
      <form className={styles.composer} onSubmit={submit}>
        {pending.length > 0 && (
          <ul className={styles.chips} aria-label="Files to send">
            {pending.map((p) => (
              <AttachmentChip
                key={p.key}
                name={p.name}
                size={p.size}
                state={p.state}
                error={p.error}
                onRemove={() => setPending((list) => list.filter((x) => x.key !== p.key))}
              />
            ))}
          </ul>
        )}
        {full && <p className={styles.note}>{`You can attach up to ${MAX_ATTACHMENTS} files per message.`}</p>}
        <div className={styles.composerRow}>
          {/* The input is hidden; the button keeps keyboard focus and opens the picker. */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            aria-label="Files to attach"
            onChange={(e) => {
              addFiles(Array.from(e.currentTarget.files ?? []).map((f) => ({ blob: f, name: f.name })));
              e.currentTarget.value = "";
            }}
          />
          <button
            type="button"
            className={styles.attach}
            aria-label="Attach a file"
            title="Attach a file"
            disabled={full}
            onClick={() => fileInputRef.current?.click()}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
          </button>
          <Textarea
            unstyled
            aria-label="Message"
            placeholder="Ask Phil, or tell him what to start"
            rows={1}
            classNames={{ root: styles.inputRoot, input: styles.input }}
            value={text}
            disabled={!open}
            onChange={(e) => setText(e.currentTarget.value)}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <Button type="submit" variant="primary" className={styles.send} disabled={!canSend}>
            Send
          </Button>
        </div>
      </form>
    </div>
  );
}

/** Phil's line: his avatar and the text, no bubble. */
function Phil({ text }: { text: string }) {
  return (
    <div className={styles.phil} data-testid="assistant-message" data-motion="">
      <img src={avatar} alt="" className={styles.avatar} />
      <div className={styles.philText}>
        <ChatText text={text} />
      </div>
    </div>
  );
}

/** The user's line: a bubble on the right. */
function Mine({ text, attachments }: { text: string; attachments?: AttachmentRef[] }) {
  return (
    <div className={styles.mine} data-testid="user-message" data-bubble="" data-motion="">
      {text !== "" && <ChatText text={text} />}
      {attachments && attachments.length > 0 && (
        <div className={styles.attachments}>
          {attachments.map((a) => (
            <SentAttachment key={a.id} attachment={a} />
          ))}
        </div>
      )}
    </div>
  );
}
