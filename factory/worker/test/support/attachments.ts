import { env } from "cloudflare:workers";
import { storeAttachment } from "../../src/chat/attachments";
import { type AttachmentRef, claimAttachments } from "../../src/db/repo";
import type { SqlDb } from "../../src/db/sql";
import type { Env } from "../../src/env";

// A PNG header and a few bytes: enough for the upload check to call it an image.
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

/** Stores a file as the upload API does and sends it with a message of the chat; returns what the message carries. */
export async function seedAttachment(db: SqlDb, projectId: string, chatId: string, name: string, body: string | Uint8Array): Promise<AttachmentRef> {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const stored = await storeAttachment(env as unknown as Env, db, projectId, name, new Blob([bytes]).stream(), Date.now());
  if (!("attachment" in stored)) throw new Error(`seedAttachment: ${stored.error}`);
  const { ok } = await claimAttachments(db, projectId, chatId, [stored.attachment.id], Date.now());
  return ok[0];
}

/** `count` numbered lines, `line 1` to `line <count>`. */
export const numberedLines = (count: number, line = (n: number) => `line ${n}`) =>
  Array.from({ length: count }, (_, i) => line(i + 1)).join("\n") + "\n";
