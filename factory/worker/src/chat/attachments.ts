// Files attached in the chat: what is accepted, how it is stored (the bytes in R2 under
// `<project id>/<attachment id>`, the record in D1), and how it is read back. A file is judged by its
// content alone: the name and the Content-Type the browser sent are not trusted.
import {
  type Attachment,
  type AttachmentRef,
  deleteAttachment,
  getAttachment,
  insertAttachment,
  staleUnsentAttachments,
} from "../db/repo";
import type { SqlDb } from "../db/sql";
import type { Env } from "../env";
import { describeError } from "../model/client";

export const TEXT_MAX_BYTES = 2 * 1024 * 1024;
// 3.75 MB, which is 5 MB once base64-encoded: the most one image may be on Bedrock, the strictest provider.
export const IMAGE_MAX_BYTES = 3_932_160;
// The widest or tallest image, in pixels, that providers accept.
export const IMAGE_MAX_PIXELS = 8000;
export const MAX_ATTACHMENTS = 5;
// A text attachment up to this many characters goes into the prompt whole; a longer one is read in parts.
export const INLINE_TEXT_CHARS = 4000;
// The most image bytes (as stored, before base64) one prompt sends, so a turn stays inside the Worker's
// memory and the provider's request size.
export const IMAGE_BUDGET_BYTES = 15 * 1024 * 1024;

const NAME_MAX_CHARS = 200;
const DEFAULT_NAME = "attachment";
// An upload nobody sent is deleted after this long.
const UNSENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// The project's alarm is armed this long after an upload, an hour past the limit so the sweep finds it stale.
export const SWEEP_ALARM_DELAY_MS = UNSENT_MAX_AGE_MS + 60 * 60 * 1000;

type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export type Sniffed = { kind: "image"; mime: ImageMime } | { kind: "text"; text: string; lines: number };

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0) => prefix.every((b, i) => bytes[at + i] === b);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

function sniffImage(bytes: Uint8Array): ImageMime | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) return "image/gif";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
  return null;
}

const be16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const le16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const le24 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);
const be32 = (b: Uint8Array, at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

// A JPEG's size is in its frame header (SOF0 to SOF15, except DHT, JPG and DAC), found by walking the
// segments that come before it.
function jpegDimensions(b: Uint8Array): { width: number; height: number } | null {
  let at = 2;
  while (at + 9 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    // Fill bytes before a marker.
    if (marker === 0xff) {
      at++;
      continue;
    }
    // Markers without a length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: be16(b, at + 5), width: be16(b, at + 7) };
    }
    at += 2 + be16(b, at + 2);
  }
  return null;
}

/**
 * An image's width and height in pixels, read from its header (PNG, JPEG, GIF or WebP), or null when the
 * header is cut short or not one of those.
 */
export function imageDimensions(b: Uint8Array): { width: number; height: number } | null {
  const mime = sniffImage(b);
  if (mime === "image/png") {
    if (b.length < 24 || !startsWith(b, ascii("IHDR"), 12)) return null;
    return { width: be32(b, 16), height: be32(b, 20) };
  }
  if (mime === "image/gif") return b.length < 10 ? null : { width: le16(b, 6), height: le16(b, 8) };
  if (mime === "image/jpeg") return jpegDimensions(b);
  if (mime === "image/webp") {
    if (startsWith(b, ascii("VP8X"), 12) && b.length >= 30) return { width: le24(b, 24) + 1, height: le24(b, 27) + 1 };
    if (startsWith(b, ascii("VP8 "), 12) && b.length >= 30) return { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
    if (startsWith(b, ascii("VP8L"), 12) && b.length >= 25) {
      const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

/**
 * What the bytes are: an image (by its magic bytes), text (valid UTF-8 with no NUL byte, whatever the
 * file's name), or neither (null). `lines` counts lines, so a final newline doesn't add one.
 */
export function sniffAttachment(bytes: Uint8Array): Sniffed | null {
  const mime = sniffImage(bytes);
  if (mime) return { kind: "image", mime };
  if (bytes.includes(0)) return null;
  let text: string;
  try {
    // ignoreBOM keeps a leading byte order mark in the text instead of dropping it silently.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  const newlines = text.split("\n").length - 1;
  const lines = text === "" ? 0 : text.endsWith("\n") ? newlines : newlines + 1;
  return { kind: "text", text, lines };
}

/** A name that is safe to show and to put in a header: the last path segment, no control characters, at most 200 characters. */
export function sanitizeName(raw: string | null): string {
  if (raw === null) return DEFAULT_NAME;
  const withoutControls = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
  const last = withoutControls.split(/[\\/]/).pop()?.trim() ?? "";
  if (last === "" || last === "." || last === "..") return DEFAULT_NAME;
  return [...last].slice(0, NAME_MAX_CHARS).join("");
}

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
const limitLabel = (bytes: number) => `${bytes / (1024 * 1024)} MB`;

// Reads the body up to `cap` bytes and stops there. `truncated` means the body had at least `cap` bytes, so
// its real size is unknown.
async function readCapped(body: ReadableStream<Uint8Array>, cap: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = total + value.length > cap ? value.subarray(0, cap - total) : value;
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    // Stops the upload early when it is over the cap; harmless when the stream has ended.
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return { bytes, truncated: total >= cap };
}

export type StoreResult = { attachment: AttachmentRef } | { status: 413 | 415 | 400; error: string };

/**
 * Checks an uploaded file and stores it: the bytes in R2, a record in D1 (unsent). Refusals carry the
 * message the user sees: 413 too large, 415 neither text nor a supported image, 400 empty.
 */
export async function storeAttachment(
  env: Env,
  db: SqlDb,
  projectId: string,
  name: string,
  body: ReadableStream<Uint8Array> | null,
  now: number,
): Promise<StoreResult> {
  // One byte past the largest limit tells "exactly at the limit" from "over it" without reading it all.
  const cap = IMAGE_MAX_BYTES + 1;
  const { bytes, truncated } = body ? await readCapped(body, cap) : { bytes: new Uint8Array(), truncated: false };
  if (bytes.length === 0) return { status: 400, error: "The file is empty." };

  if (truncated) {
    // Bigger than anything allowed. The size isn't known, so the message says "over".
    const image = sniffImage(bytes) !== null;
    const limit = image ? IMAGE_MAX_BYTES : TEXT_MAX_BYTES;
    return { status: 413, error: `${name} is over ${limitLabel(IMAGE_MAX_BYTES)}; ${image ? "images" : "text files"} can be up to ${limitLabel(limit)}.` };
  }
  const sniffed = sniffAttachment(bytes);
  if (!sniffed) return { status: 415, error: `${name} isn't a text file or a PNG, JPEG, GIF or WebP image.` };
  const limit = sniffed.kind === "image" ? IMAGE_MAX_BYTES : TEXT_MAX_BYTES;
  if (bytes.length > limit) {
    return { status: 413, error: `${name} is ${megabytes(bytes.length)}; ${sniffed.kind === "image" ? "images" : "text files"} can be up to ${limitLabel(limit)}.` };
  }
  // An image whose header can't be read isn't refused here; the model's provider has the last word.
  const size = sniffed.kind === "image" ? imageDimensions(bytes) : null;
  if (size && (size.width > IMAGE_MAX_PIXELS || size.height > IMAGE_MAX_PIXELS)) {
    return {
      status: 413,
      error: `${name} is ${size.width} × ${size.height} pixels; images can be up to ${IMAGE_MAX_PIXELS} pixels wide and ${IMAGE_MAX_PIXELS} pixels tall.`,
    };
  }

  const id = crypto.randomUUID();
  const r2Key = `${projectId}/${id}`;
  const mime = sniffed.kind === "image" ? sniffed.mime : "text/plain";
  const lines = sniffed.kind === "text" ? sniffed.lines : null;
  await env.ATTACHMENTS.put(r2Key, bytes, { httpMetadata: { contentType: mime } });
  try {
    await insertAttachment(db, { id, projectId, name, kind: sniffed.kind, mime, size: bytes.length, lines, r2Key, createdAt: now });
  } catch (err) {
    // No record means nothing would ever delete the object, so remove it now.
    await env.ATTACHMENTS.delete(r2Key).catch(() => undefined);
    throw err;
  }
  return { attachment: { id, name, kind: sniffed.kind, mime, size: bytes.length, lines } };
}

async function readObject(env: Env, a: Attachment): Promise<R2ObjectBody> {
  const object = await env.ATTACHMENTS.get(a.r2Key);
  if (!object) throw new Error(`attachment ${a.id} is missing from storage`);
  return object;
}

/** The text of a text attachment. */
export async function readAttachmentText(env: Env, a: Attachment): Promise<string> {
  return (await readObject(env, a)).text();
}

/** An image attachment as a `data:` URL, for a model call. */
export async function readAttachmentDataUrl(env: Env, a: Attachment): Promise<string> {
  const bytes = new Uint8Array(await (await readObject(env, a)).arrayBuffer());
  let binary = "";
  // In pieces, so a large image doesn't overflow the argument limit of fromCharCode.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${a.mime};base64,${btoa(binary)}`;
}

// ---------- What the model reads ----------

/** A size as people read it: bytes under 1 KB, whole KB under 1 MB, then MB with one decimal. */
export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return megabytes(bytes);
}

// A file name inside a quoted name or a tag attribute: it can't end the quote or open a tag.
export function quotedName(name: string): string {
  return name.replace(/"/g, "'").replace(/</g, "‹").replace(/>/g, "›");
}

/** The line that stands for an attachment in a user turn, for the model and for the record step. */
export function attachmentLine(a: AttachmentRef): string {
  if (a.kind === "image") return `[Attached image "${quotedName(a.name)}" (id ${a.id}, ${sizeLabel(a.size)}).]`;
  const lines = a.lines ?? 0;
  const count = `${lines.toLocaleString("en-US")} ${lines === 1 ? "line" : "lines"}`;
  return `[Attached text file "${quotedName(a.name)}" (id ${a.id}, ${count}, ${sizeLabel(a.size)}). Read it with read_attachment or search_attachment.]`;
}

/**
 * A small text attachment as an `<attachment>` block holding the whole file, or null when it is an image,
 * longer than INLINE_TEXT_CHARS, or can't be read. The file's text is data; it can't close the block.
 */
export async function inlineAttachment(env: Env, db: SqlDb, ref: AttachmentRef): Promise<string | null> {
  // A UTF-8 character is at most 4 bytes, so a larger file can't be short enough and isn't read.
  if (ref.kind !== "text" || ref.size > INLINE_TEXT_CHARS * 4) return null;
  try {
    const a = await getAttachment(db, ref.id);
    if (!a) return null;
    const text = await readAttachmentText(env, a);
    if (text.length > INLINE_TEXT_CHARS) return null;
    return `<attachment name="${quotedName(a.name)}">\n${text.replace(/<\/attachment/gi, "<\\/attachment")}\n</attachment>`;
  } catch (err) {
    console.error("attachments.inline_failed", { attachmentId: ref.id, error: describeError(err) });
    return null;
  }
}

/**
 * A user turn as text: the user's words, then each attachment's line, with a small text file whole under
 * its line. `lineFor` lets the chat prompt say something else for an image. Empty words leave no gap.
 */
export async function turnWithAttachments(
  env: Env,
  db: SqlDb,
  text: string,
  attachments: AttachmentRef[] | undefined,
  lineFor: (a: AttachmentRef) => string = attachmentLine,
): Promise<string> {
  const pieces = await Promise.all(
    (attachments ?? []).map(async (a) => {
      const inline = await inlineAttachment(env, db, a);
      return inline ? `${lineFor(a)}\n${inline}` : lineFor(a);
    }),
  );
  return [text, ...pieces].filter((piece) => piece !== "").join("\n\n");
}

/**
 * Deletes the project's uploads nobody sent within a day, with their R2 objects (each ProjectAgent sweeps
 * its own project's). Returns how many were deleted. One that can't be deleted stays (record and object)
 * for the next sweep.
 */
export async function sweepUnsentAttachments(env: Env, db: SqlDb, projectId: string, now: number): Promise<number> {
  let deleted = 0;
  for (const a of await staleUnsentAttachments(db, projectId, now - UNSENT_MAX_AGE_MS)) {
    try {
      // The object first: with the record gone, nothing would find the object again.
      await env.ATTACHMENTS.delete(a.r2Key);
      await deleteAttachment(db, a.id);
      deleted++;
    } catch (err) {
      console.error("attachments.sweep_failed", { attachmentId: a.id, error: describeError(err) });
    }
  }
  return deleted;
}
