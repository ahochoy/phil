import type { BaseMessage } from "@langchain/core/messages";
import { AIMessageChunk } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";

// One scripted reply: a structured answer (sent back as a call to the bound tool), plain text, which
// the structured-output parser can't read, or a failure (a provider error).
export type Scripted = { args: Record<string, unknown> } | { text: string } | { fail: string };

export const FAKE_USAGE = { input_tokens: 1200, output_tokens: 80, total_tokens: 1280 };

// Holds a stream after `after` tokens, setting `reached`, until a test sets `open`. Plain flags polled
// with timers, since workerd won't let a promise from the test's context resolve inside a Durable Object.
export type StreamGate = { after: number; reached: boolean; open: boolean };

// A chat model that answers from a script, for tests. It goes through LangChain's real
// withStructuredOutput pipeline (bindTools, then the tool-call parser), and records every prompt.
// It also streams: text comes out a word at a time and, like OpenAI's stream, the usage arrives on a
// last, empty chunk.
export class ScriptedChatModel extends BaseChatModel {
  readonly prompts: BaseMessage[][] = [];
  gate: StreamGate | null = null;
  private toolName = "extract";

  constructor(private readonly script: Scripted[]) {
    super({});
  }

  _llmType(): string {
    return "scripted";
  }

  // The fake only needs the bound tool's name, to answer with a call to it.
  override bindTools(tools: unknown[]): this {
    const tool = tools[0] as { name?: unknown; function?: { name?: unknown } } | undefined;
    const name = tool?.function?.name ?? tool?.name;
    if (typeof name === "string") this.toolName = name;
    return this;
  }

  private nextStep(messages: BaseMessage[]): { args: Record<string, unknown> } | { text: string } {
    this.prompts.push(messages);
    const next = this.script.shift();
    if (!next) throw new Error("ScriptedChatModel: script exhausted");
    if ("fail" in next) throw new Error(next.fail);
    return next;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const next = this.nextStep(messages);
    // A chunk, since the base tool-call parser accepts only AIMessageChunk.
    const message = new AIMessageChunk({
      content: "text" in next ? next.text : "",
      tool_calls: "args" in next ? [{ id: `call_${this.prompts.length}`, name: this.toolName, args: next.args, type: "tool_call" }] : [],
      usage_metadata: FAKE_USAGE,
      response_metadata: { model_name: "scripted" },
    });
    return { generations: [{ text: "", message }] };
  }

  override async *_streamResponseChunks(messages: BaseMessage[]): AsyncGenerator<ChatGenerationChunk> {
    const next = this.nextStep(messages);
    if ("args" in next) {
      const message = new AIMessageChunk({
        content: "",
        tool_call_chunks: [
          { id: `call_${this.prompts.length}`, name: this.toolName, args: JSON.stringify(next.args), index: 0, type: "tool_call_chunk" },
        ],
      });
      yield new ChatGenerationChunk({ text: "", message });
    } else {
      const tokens = next.text.split(/(?<=\s)/);
      for (const [i, token] of tokens.entries()) {
        if (this.gate && i === this.gate.after) {
          this.gate.reached = true;
          while (!this.gate.open) await new Promise((resolve) => setTimeout(resolve, 5));
        }
        yield new ChatGenerationChunk({ text: token, message: new AIMessageChunk({ content: token }) });
      }
    }
    yield new ChatGenerationChunk({
      text: "",
      message: new AIMessageChunk({ content: "", usage_metadata: FAKE_USAGE, response_metadata: { model_name: "scripted" } }),
    });
  }
}
