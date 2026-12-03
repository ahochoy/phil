import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type AIMessageChunk, type BaseMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import type { ToolCall } from "@langchain/core/messages/tool";
import type { z } from "zod";
import { type Usage, usageFrom } from "./client";

/** A tool the chat model may call. Its schema is what the model sees and what checks the arguments. */
export type ChatTool = {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  // Both get the arguments already checked against the schema, so each tool types them itself.
  /** A short line for the page while the tool runs, e.g. "Looking up HHA-347…". */
  status(args: any): string;
  run(args: any): Promise<string>;
};

export type LoopHooks = { onToken(t: string): void; onStatus(t: string): void };

/** Rounds that may call tools before the model is made to answer. */
export const MAX_ROUNDS = 8;
/** The longest a tool result may be, wrapper included, so one result can't flood the prompt. */
export const RESULT_CHARS = 8000;

const ANSWER_NOW = "Answer now with what you've found; don't call tools.";
// The answer when the model still won't write one after being told to.
const OUT_OF_LOOKUPS = "I ran out of lookups for this turn. Ask me to keep going and I'll pick up from here.";
const OPEN = "<tool_result>";
const CLOSE = "</tool_result>";

const ZERO: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };

function addUsage(total: Usage, round: Usage): Usage {
  const sum: Usage = {
    inputTokens: total.inputTokens + round.inputTokens,
    outputTokens: total.outputTokens + round.outputTokens,
    cacheReadTokens: total.cacheReadTokens + round.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + round.cacheWriteTokens,
    costUsd: total.costUsd + round.costUsd,
  };
  const logId = round.gatewayLogId ?? total.gatewayLogId;
  if (logId !== undefined) sum.gatewayLogId = logId;
  return sum;
}

// A call from the model, with the reason it can't run when LangChain couldn't assemble it.
type RoundCall = { call: ToolCall & { id: string }; malformed?: string };

// One streamed call: each text token goes to onToken as it arrives, and the chunks are merged, so
// the tool calls (assembled from their streamed pieces) and the usage on the last chunk can be read.
// LangChain puts a call whose streamed pieces don't make a JSON object, or that has no id, in
// invalid_tool_calls. Those still count as calls: each gets an id and empty args here, and the model is
// answered with the error so it can try again, rather than the round passing for a finished answer.
async function streamRound(
  runnable: Pick<BaseChatModel, "stream">,
  messages: BaseMessage[],
  onToken: (t: string) => void,
  round: number,
): Promise<{ text: string; calls: RoundCall[]; usage: Usage }> {
  let merged: AIMessageChunk | undefined;
  let text = "";
  for await (const chunk of await runnable.stream(messages)) {
    const token = typeof chunk.content === "string" ? chunk.content : chunk.text;
    if (token) {
      text += token;
      onToken(token);
    }
    merged = merged ? merged.concat(chunk) : chunk;
  }
  // A call without an id lands in invalid_tool_calls, so every valid one has its id.
  const valid: RoundCall[] = (merged?.tool_calls ?? []).map((call) => ({ call: { ...call, id: call.id ?? "" } }));
  const invalid: RoundCall[] = (merged?.invalid_tool_calls ?? []).map((bad, i) => ({
    call: { name: bad.name ?? "", args: {}, id: bad.id || `call_${round}_invalid_${i}`, type: "tool_call" },
    malformed: bad.error ?? "the arguments weren't a JSON object",
  }));
  return { text, calls: [...valid, ...invalid], usage: merged ? usageFrom(merged) : ZERO };
}

// A result holds text from tickets and code, which anyone may have written. A wrapper tag inside it
// would end the result early (and what follows would read as something else), so its "<" becomes
// "‹". Other angle brackets stay: code read through read_code must stay readable.
function wrap(result: string): string {
  const safe = result.replace(/<(\/?tool_result)/gi, "‹$1");
  return `${OPEN}${safe.slice(0, RESULT_CHARS - OPEN.length - CLOSE.length)}${CLOSE}`;
}

function errorText(err: unknown): string {
  return `Error: ${err instanceof Error ? err.message : String(err)}`;
}

// Runs one call, never throwing: an unknown tool, bad arguments or a failing tool all come back as an
// error the model can read and recover from. A status goes out for every call, even one that won't
// run, since the status is what tells the page to drop the text streamed before the calls.
async function runCall({ call, malformed }: RoundCall, tools: ChatTool[], onStatus: (t: string) => void): Promise<string> {
  if (malformed !== undefined) {
    onStatus(`Running ${call.name}…`);
    return `Error: invalid arguments: ${malformed}`;
  }
  const tool = tools.find((t) => t.name === call.name);
  const parsed = tool?.schema.safeParse(call.args);
  if (!tool || !parsed?.success) {
    onStatus(`Running ${call.name}…`);
    if (!tool) return `Error: unknown tool ${call.name}`;
    return `Error: invalid arguments: ${parsed?.error?.message}`;
  }
  try {
    onStatus(tool.status(parsed.data));
    return await tool.run(parsed.data);
  } catch (err) {
    return errorText(err);
  }
}

/**
 * Lets the model call tools for up to MAX_ROUNDS rounds, then answer. Text streams to onToken as it
 * comes; a status from onStatus means the text streamed so far was a preamble to tool calls, not the
 * answer, so the page drops it. Returns the final round's text, the usage summed over every round,
 * and the number of model calls made.
 */
export async function runToolLoop(
  model: BaseChatModel,
  messages: BaseMessage[],
  tools: ChatTool[],
  hooks: LoopHooks,
): Promise<{ text: string; usage: Usage; rounds: number }> {
  if (!model.bindTools) throw new Error("runToolLoop: the model can't bind tools");
  // No tool_choice: the model decides whether to call a tool or answer.
  const bound = model.bindTools(tools.map(({ name, description, schema }) => ({ name, description, schema })));
  const history = [...messages];
  let usage = ZERO;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const reply = await streamRound(bound, history, hooks.onToken, round);
    usage = addUsage(usage, reply.usage);
    if (reply.calls.length === 0) return { text: reply.text, usage, rounds: round };

    history.push(new AIMessage({ content: reply.text, tool_calls: reply.calls.map((c) => c.call) }));
    for (const roundCall of reply.calls) {
      const result = await runCall(roundCall, tools, hooks.onStatus);
      history.push(new ToolMessage({ content: wrap(result), tool_call_id: roundCall.call.id, name: roundCall.call.name }));
    }
  }

  // Out of rounds: one more call, told to answer. The tools stay bound, since Anthropic and Bedrock
  // reject a history holding tool calls and results when the request defines no tools; any calls it
  // makes anyway are ignored.
  history.push(new HumanMessage(ANSWER_NOW));
  const final = await streamRound(bound, history, hooks.onToken, MAX_ROUNDS + 1);
  return { text: final.text || OUT_OF_LOOKUPS, usage: addUsage(usage, final.usage), rounds: MAX_ROUNDS + 1 };
}
