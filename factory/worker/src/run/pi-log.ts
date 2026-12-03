// Reads the JSONL log that `pi --mode json` writes (Pi @earendil-works/pi-coding-agent 1.7.0). Pi exits 0
// even when every model call failed, so this log, not the exit code, says whether a round did anything.
//
// Field names, confirmed against the package's docs/json.md and its .d.ts files:
//   - session header:  { type: "session", id }                      (docs/json.md, "Session header")
//   - message_end:     { type: "message_end", message }             (pi-agent-core types.d.ts)
//     assistant message: role "assistant", content[] of { type: "text", text } | thinking | toolCall,
//     stopReason "pending"|"stop"|"length"|"toolUse"|"error"|"aborted"|"deferred", optional errorMessage,
//     usage { input, output, cacheRead, cacheWrite, reasoning?, totalTokens, cost { ..., total } }
//     (pi-ai types.d.ts; cost.total is the billed cost when the provider reports it, else the catalog estimate)
//   - tool_execution_start: { toolCallId, toolName, args }          (pi-agent-core types.d.ts)
//   - tool_execution_end:   { toolCallId, toolName, result, isError, durationMs? }
//   - built-in tool names: read, bash, powershell, edit, write, grep, find, ls   (pi-coding-agent tools/index.d.ts)
//   - edit and write take args.path; bash takes args.command.
//
// NOT settled by the types: where a bash exit code appears in tool_execution_end.result. `result` is typed
// `any`. bash.js builds { content, details, structuredContent: { exit_code }, isError } and, for a non-zero
// exit, appends "Command exited with code N" to the text content. Whether structuredContent survives into the
// JSON event is unconfirmed, so exitCodeOf() tries the structured fields first and falls back to that text.
// Round verdict (rule R6): ok is true only when the LAST assistant message_end has a stopReason that is neither
// "error" nor "aborted" (no assistant message at all is not ok). When not ok, error is that message's
// errorMessage, else "Agent stopped: <stopReason>". finalText is the last assistant message with non-empty text.
// The parser is tolerant: every field is optional, malformed lines are skipped, unknown events are ignored.

export type PiRound = {
  ok: boolean;
  error: string | null;
  sessionId: string | null;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number };
  feed: string[];
  finalText: string;
};

type Json = Record<string, unknown>;

const COMMAND_CHARS = 80;
const EDIT_TOOLS = new Set(["edit", "write"]);
const BASH_TOOLS = new Set(["bash", "powershell"]);

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function textOf(message: Json): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is Json => isObject(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function exitCodeOf(result: unknown): number | null {
  if (!isObject(result)) return null;
  for (const holder of [result, result.structuredContent, result.details]) {
    if (isObject(holder) && typeof holder.exit_code === "number") return holder.exit_code;
    if (isObject(holder) && typeof holder.exitCode === "number") return holder.exitCode;
  }
  const content = result.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const text = isObject(part) ? str(part.text) : null;
      const match = text?.match(/Command exited with code (-?\d+)/);
      if (match) return Number(match[1]);
    }
  }
  return null;
}

/**
 * The feed lines of a log still being written: only its complete lines, and only up to the first bash
 * call whose result hasn't come yet (so its line, written later, carries the exit code). `consumed` is
 * how many characters of `chunk` that covers; the rest is read again next time. At most
 * MAX_HELD_CALLS calls hold anything back, and with `holdOpen` false none do (the caller's read was
 * full: a call open that long goes out without its exit code).
 */
export function settledFeed(chunk: string, opts: { holdOpen?: boolean } = {}): { feed: string[]; consumed: number } {
  const complete = chunk.lastIndexOf("\n") + 1;
  const open = new Map<string, number>();
  let pos = 0;
  while (opts.holdOpen !== false && pos < complete) {
    const end = chunk.indexOf("\n", pos);
    let event: unknown = null;
    try {
      event = JSON.parse(chunk.slice(pos, end));
    } catch {
      // Not an event: skipped, as parsePiLog skips it.
    }
    if (isObject(event)) {
      const id = str(event.toolCallId);
      const args = isObject(event.args) ? event.args : {};
      const bashStart = event.type === "tool_execution_start" && id && BASH_TOOLS.has(str(event.toolName) ?? "") && str(args.command) !== null;
      if (bashStart && open.size < MAX_HELD_CALLS) open.set(id, pos);
      else if (event.type === "tool_execution_end" && id) open.delete(id);
    }
    pos = end + 1;
  }
  let consumed = complete;
  for (const at of open.values()) if (at < consumed) consumed = at;
  return { feed: parsePiLog(chunk.slice(0, consumed)).feed, consumed };
}

// Open bash calls settledFeed holds the feed back for.
const MAX_HELD_CALLS = 64;

export function parsePiLog(jsonl: string): PiRound {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  const feed: string[] = [];
  // toolCallId -> index of its "Ran ..." feed line, so the result event can add the exit code.
  const bashLines = new Map<string, number>();
  let sessionId: string | null = null;
  let lastMessage: Json | null = null;
  let finalText = "";

  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isObject(event)) continue;

    if (event.type === "session") {
      sessionId ??= str(event.id);
    } else if (event.type === "message_end") {
      const message = event.message;
      if (!isObject(message) || message.role !== "assistant") continue;
      lastMessage = message;
      const messageUsage = isObject(message.usage) ? message.usage : {};
      usage.input += num(messageUsage.input);
      usage.output += num(messageUsage.output);
      usage.cacheRead += num(messageUsage.cacheRead);
      usage.cacheWrite += num(messageUsage.cacheWrite);
      usage.costUsd += isObject(messageUsage.cost) ? num(messageUsage.cost.total) : 0;
      const text = textOf(message);
      if (text.trim()) finalText = text;
      if (message.stopReason === "error") feed.push(`Agent error: ${str(message.errorMessage) ?? "unknown error"}`);
    } else if (event.type === "tool_execution_start") {
      const name = str(event.toolName) ?? "";
      const args = isObject(event.args) ? event.args : {};
      if (EDIT_TOOLS.has(name)) {
        const path = str(args.path) ?? str(args.file_path);
        if (path) feed.push(`Edited ${path}`);
      } else if (BASH_TOOLS.has(name)) {
        const command = str(args.command);
        if (command !== null) {
          feed.push(`Ran ${command.replace(/\s+/g, " ").trim().slice(0, COMMAND_CHARS)}`);
          const id = str(event.toolCallId);
          if (id) bashLines.set(id, feed.length - 1);
        }
      }
    } else if (event.type === "tool_execution_end") {
      const id = str(event.toolCallId);
      const index = id === null ? undefined : bashLines.get(id);
      if (index === undefined) continue;
      const code = exitCodeOf(event.result);
      if (code !== null) feed[index] += ` (exit ${code})`;
      bashLines.delete(id as string);
    }
  }

  const stopReason = lastMessage ? str(lastMessage.stopReason) : null;
  const ok = lastMessage !== null && stopReason !== "error" && stopReason !== "aborted";
  const error = ok
    ? null
    : lastMessage === null
      ? "Pi wrote no assistant message"
      : (str(lastMessage.errorMessage) ?? `Agent stopped: ${stopReason ?? "unknown"}`);

  return {
    ok,
    error,
    sessionId,
    usage,
    feed,
    finalText,
  };
}
