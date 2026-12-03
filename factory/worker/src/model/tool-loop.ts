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

// One streamed call: each text token goes to onToken as it arrives, and the chunks are merged, so
// the tool calls (assembled from their streamed pieces) and the usage on the last chunk can be read.
async function streamRound(
  runnable: Pick<BaseChatModel, "stream">,
  messages: BaseMessage[],
  onToken: (t: string) => void,
): Promise<{ text: string; calls: ToolCall[]; usage: Usage }> {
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
  return { text, calls: merged?.tool_calls ?? [], usage: merged ? usageFrom(merged) : ZERO };
}

function wrap(result: string): string {
  return `${OPEN}${result.slice(0, RESULT_CHARS - OPEN.length - CLOSE.length)}${CLOSE}`;
}

function errorText(err: unknown): string {
  return `Error: ${err instanceof Error ? err.message : String(err)}`;
}

// Runs one call, never throwing: an unknown tool, bad arguments or a failing tool all come back as an
// error the model can read and recover from. A status goes out for every call, even one that won't
// run, since the status is what tells the page to drop the text streamed before the calls.
async function runCall(call: ToolCall, tools: ChatTool[], onStatus: (t: string) => void): Promise<string> {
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
    const reply = await streamRound(bound, history, hooks.onToken);
    usage = addUsage(usage, reply.usage);
    if (reply.calls.length === 0) return { text: reply.text, usage, rounds: round };

    // Every result has to answer its call by id; a provider that sent none gets one made up here.
    const calls = reply.calls.map((call, i) => ({ ...call, id: call.id || `call_${round}_${i}` }));
    history.push(new AIMessage({ content: reply.text, tool_calls: calls }));
    for (const call of calls) {
      const result = await runCall(call, tools, hooks.onStatus);
      history.push(new ToolMessage({ content: wrap(result), tool_call_id: call.id, name: call.name }));
    }
  }

  // Out of rounds: one more call, with no tools bound, so the model has to answer.
  history.push(new HumanMessage(ANSWER_NOW));
  const final = await streamRound(model, history, hooks.onToken);
  return { text: final.text, usage: addUsage(usage, final.usage), rounds: MAX_ROUNDS + 1 };
}
