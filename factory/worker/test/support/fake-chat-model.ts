import type { BaseMessage } from "@langchain/core/messages";
import { AIMessageChunk } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";

// One scripted reply: a structured answer (sent back as a call to the bound tool) or plain text,
// which the structured-output parser can't read.
export type Scripted = { args: Record<string, unknown> } | { text: string };

export const FAKE_USAGE = { input_tokens: 1200, output_tokens: 80, total_tokens: 1280 };

// A chat model that answers from a script, for tests. It goes through LangChain's real
// withStructuredOutput pipeline (bindTools, then the tool-call parser), and records every prompt.
export class ScriptedChatModel extends BaseChatModel {
  readonly prompts: BaseMessage[][] = [];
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

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.prompts.push(messages);
    const next = this.script.shift();
    if (!next) throw new Error("ScriptedChatModel: script exhausted");
    // A chunk, since the base tool-call parser accepts only AIMessageChunk.
    const message = new AIMessageChunk({
      content: "text" in next ? next.text : "",
      tool_calls: "args" in next ? [{ id: `call_${this.prompts.length}`, name: this.toolName, args: next.args, type: "tool_call" }] : [],
      usage_metadata: FAKE_USAGE,
      response_metadata: { model_name: "scripted" },
    });
    return { generations: [{ text: "", message }] };
  }
}
