import type { BaseMessage } from "@langchain/core/messages";
import { AIMessageChunk } from "@langchain/core/messages";
import { BaseChatModel, type BaseChatModelCallOptions } from "@langchain/core/language_models/chat_models";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";

// A tool call. String args are streamed as they are, so a test can send args that aren't JSON, and
// noId drops the call's id; LangChain reads either as a malformed call.
export type ScriptedCall = { name: string; args: Record<string, unknown> | string; noId?: boolean };

// One scripted reply: a structured answer (sent back as a call to the first bound tool), plain text,
// which the structured-output parser can't read, tool calls by name (optionally after some text), as
// the tool loop sees them, or a failure (a provider error).
export type Scripted =
  | { args: Record<string, unknown> }
  | { text: string }
  | { calls: ScriptedCall[]; text?: string }
  | { fail: string };

type Step = Exclude<Scripted, { fail: string }>;

// The call options a bound model passes down: bindTools puts the tools there, as LangChain's own
// models do, so each prompt can record what it was sent with.
type ScriptedCallOptions = BaseChatModelCallOptions & { tools?: unknown[] };

function toolName(tool: unknown): string | undefined {
  const t = tool as { name?: unknown; function?: { name?: unknown } } | undefined;
  const name = t?.function?.name ?? t?.name;
  return typeof name === "string" ? name : undefined;
}

export const FAKE_USAGE = { input_tokens: 1200, output_tokens: 80, total_tokens: 1280 };

// Holds a stream after `after` tokens, setting `reached`, until a test sets `open`. Plain flags polled
// with timers, since workerd won't let a promise from the test's context resolve inside a Durable Object.
export type StreamGate = { after: number; reached: boolean; open: boolean };

// A chat model that answers from a script, for tests. It goes through LangChain's real
// withStructuredOutput pipeline (bindTools, then the tool-call parser), and records every prompt, with
// the names of the tools bound for it (empty when none were). It also streams: text comes out a word at
// a time and, like OpenAI's stream, the usage arrives on a last, empty chunk.
export class ScriptedChatModel extends BaseChatModel<ScriptedCallOptions> {
  readonly prompts: BaseMessage[][] = [];
  readonly boundTools: string[][] = [];
  gate: StreamGate | null = null;
  private toolName = "extract";

  constructor(private readonly script: Scripted[]) {
    super({});
  }

  _llmType(): string {
    return "scripted";
  }

  // An `args` entry answers with a call to the first bound tool, so its name is kept. The tools go
  // into the call options of a bound copy, so a later call on the model itself sends none.
  override bindTools(tools: unknown[], kwargs?: Partial<ScriptedCallOptions>) {
    const name = toolName(tools[0]);
    if (name) this.toolName = name;
    return this.withConfig({ ...kwargs, tools } as Partial<ScriptedCallOptions>);
  }

  private nextStep(messages: BaseMessage[], options: ScriptedCallOptions): Step {
    this.prompts.push(messages);
    this.boundTools.push((options.tools ?? []).map((tool) => toolName(tool) ?? ""));
    const next = this.script.shift();
    if (!next) throw new Error("ScriptedChatModel: script exhausted");
    if ("fail" in next) throw new Error(next.fail);
    return next;
  }

  private scriptedCalls(next: Step): ScriptedCall[] {
    if ("calls" in next) return next.calls;
    if ("args" in next) return [{ name: this.toolName, args: next.args }];
    return [];
  }

  async _generate(messages: BaseMessage[], options: ScriptedCallOptions): Promise<ChatResult> {
    const next = this.nextStep(messages, options);
    const calls = this.scriptedCalls(next).map((call, i) => ({ ...call, id: call.noId ? undefined : `call_${this.prompts.length}_${i}` }));
    const wellFormed = (call: (typeof calls)[number]) => typeof call.args !== "string" && call.id !== undefined;
    // A chunk, since the base tool-call parser accepts only AIMessageChunk.
    const message = new AIMessageChunk({
      content: "text" in next ? (next.text ?? "") : "",
      tool_calls: calls.filter(wellFormed).map((call) => ({
        id: call.id,
        name: call.name,
        args: call.args as Record<string, unknown>,
        type: "tool_call" as const,
      })),
      invalid_tool_calls: calls
        .filter((call) => !wellFormed(call))
        .map((call) => ({
          id: call.id,
          name: call.name,
          args: typeof call.args === "string" ? call.args : JSON.stringify(call.args),
          error: "Malformed args.",
          type: "invalid_tool_call" as const,
        })),
      usage_metadata: FAKE_USAGE,
      response_metadata: { model_name: "scripted" },
    });
    return { generations: [{ text: "", message }] };
  }

  override async *_streamResponseChunks(messages: BaseMessage[], options: ScriptedCallOptions): AsyncGenerator<ChatGenerationChunk> {
    const next = this.nextStep(messages, options);
    if ("text" in next && next.text) {
      const tokens = next.text.split(/(?<=\s)/);
      for (const [i, token] of tokens.entries()) {
        if (this.gate && i === this.gate.after) {
          this.gate.reached = true;
          while (!this.gate.open) await new Promise((resolve) => setTimeout(resolve, 5));
        }
        yield new ChatGenerationChunk({ text: token, message: new AIMessageChunk({ content: token }) });
      }
    }
    for (const [i, call] of this.scriptedCalls(next).entries()) {
      const message = new AIMessageChunk({
        content: "",
        tool_call_chunks: [
          {
            id: call.noId ? undefined : `call_${this.prompts.length}_${i}`,
            name: call.name,
            args: typeof call.args === "string" ? call.args : JSON.stringify(call.args),
            index: i,
            type: "tool_call_chunk",
          },
        ],
      });
      yield new ChatGenerationChunk({ text: "", message });
    }
    yield new ChatGenerationChunk({
      text: "",
      message: new AIMessageChunk({ content: "", usage_metadata: FAKE_USAGE, response_metadata: { model_name: "scripted" } }),
    });
  }
}
