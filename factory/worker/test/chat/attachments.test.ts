import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import {
  readAttachmentDataUrl,
  readAttachmentText,
  sanitizeName,
  sniffAttachment,
  storeAttachment,
  sweepUnsentAttachments,
} from "../../src/chat/attachments";
import { claimAttachments, createChat, createProject, getAttachment, insertAttachment, type Project } from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";

const db = d1Sql(env.DB);
let project: Project;

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
  project = await createProject(db, {
    name: "Attachments",
    sourceKind: "linear",
    sourceRef: "team-attachments",
    repo: "acme/attachments",
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: {},
  });
});

const bytes = (...values: number[]) => new Uint8Array(values);
const ascii = (s: string) => new TextEncoder().encode(s);
const stream = (data: Uint8Array) => new Blob([data]).stream();

describe("sniffAttachment", () => {
  test("recognises each image type by its header", () => {
    const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0);
    const jpeg = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0);
    const gif87 = ascii("GIF87a\u0001\u0000");
    const gif89 = ascii("GIF89a\u0001\u0000");
    const webp = new Uint8Array([...ascii("RIFF"), 4, 0, 0, 0, ...ascii("WEBP"), 0, 0]);
    expect(sniffAttachment(png)).toEqual({ kind: "image", mime: "image/png" });
    expect(sniffAttachment(jpeg)).toEqual({ kind: "image", mime: "image/jpeg" });
    expect(sniffAttachment(gif87)).toEqual({ kind: "image", mime: "image/gif" });
    expect(sniffAttachment(gif89)).toEqual({ kind: "image", mime: "image/gif" });
    expect(sniffAttachment(webp)).toEqual({ kind: "image", mime: "image/webp" });
  });

  test("a RIFF file that is not WebP is not an image", () => {
    const wav = new Uint8Array([...ascii("RIFF"), 4, 0, 0, 0, ...ascii("WAVE"), 0, 0]);
    expect(sniffAttachment(wav)).toBeNull();
  });

  test("valid UTF-8 without NUL is text, with its line count", () => {
    expect(sniffAttachment(ascii("hello\nworld"))).toEqual({ kind: "text", text: "hello\nworld", lines: 2 });
    expect(sniffAttachment(ascii("one\ntwo\n"))).toEqual({ kind: "text", text: "one\ntwo\n", lines: 2 });
    expect(sniffAttachment(ascii("caf\u00e9 \u2713"))).toEqual({ kind: "text", text: "caf\u00e9 \u2713", lines: 1 });
    expect(sniffAttachment(new Uint8Array())).toEqual({ kind: "text", text: "", lines: 0 });
  });

  test("bytes with a NUL are not text", () => {
    expect(sniffAttachment(bytes(0x61, 0x00, 0x62))).toBeNull();
  });

  test("invalid UTF-8 (such as UTF-16) is not text", () => {
    expect(sniffAttachment(bytes(0xff, 0xfe, 0x41, 0x00))).toBeNull();
    expect(sniffAttachment(bytes(0xc3, 0x28))).toBeNull();
  });

  test("the content decides, not the file name", () => {
    // sniffAttachment takes only bytes, so a PNG under any name is still an image.
    expect(sniffAttachment(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))?.kind).toBe("image");
  });
});

describe("sanitizeName", () => {
  test("keeps the last path segment", () => {
    expect(sanitizeName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeName("C:\\temp\\build.log")).toBe("build.log");
  });

  test("drops control characters", () => {
    expect(sanitizeName("bad\u0000na\nme\u007f.txt")).toBe("badname.txt");
  });

  test("cuts to 200 characters", () => {
    expect(sanitizeName("a".repeat(300))).toHaveLength(200);
  });

  test("defaults to attachment", () => {
    expect(sanitizeName(null)).toBe("attachment");
    expect(sanitizeName("")).toBe("attachment");
    expect(sanitizeName("   ")).toBe("attachment");
    expect(sanitizeName("dir/")).toBe("attachment");
    expect(sanitizeName("..")).toBe("attachment");
  });
});

describe("storeAttachment", () => {
  test("stores a text file in R2 and records it", async () => {
    const result = await storeAttachment(env, db, project.id, "notes.txt", stream(ascii("a\nb\nc")), 1_000);
    if (!("attachment" in result)) throw new Error(`refused: ${result.error}`);
    expect(result.attachment).toMatchObject({ name: "notes.txt", kind: "text", mime: "text/plain", size: 5, lines: 3 });
    const row = await getAttachment(db, result.attachment.id);
    expect(row).toMatchObject({ projectId: project.id, r2Key: `${project.id}/${result.attachment.id}`, createdAt: 1_000, sentAt: null });
    const object = await env.ATTACHMENTS.get(`${project.id}/${result.attachment.id}`);
    expect(await object?.text()).toBe("a\nb\nc");
  });

  test("refuses an empty or missing body", async () => {
    expect(await storeAttachment(env, db, project.id, "x.txt", null, 1)).toEqual({ status: 400, error: "The file is empty." });
  });

  test("refuses an image over 5 MB, and a text file over 2 MB", async () => {
    const png = new Uint8Array(5 * 1024 * 1024 + 1);
    png.set(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a));
    expect(await storeAttachment(env, db, project.id, "big.png", stream(png), 1)).toEqual({
      status: 413,
      // The upload is cut off at the cap, so its real size is unknown.
      error: "big.png is over 5 MB; images can be up to 5 MB.",
    });
    const text = new Uint8Array(2 * 1024 * 1024 + 1).fill(0x61);
    expect(await storeAttachment(env, db, project.id, "build.log", stream(text), 1)).toEqual({
      status: 413,
      error: "build.log is 2.0 MB; text files can be up to 2 MB.",
    });
  });

  test("refuses anything that is not text or a supported image", async () => {
    expect(await storeAttachment(env, db, project.id, "x.bin", stream(bytes(1, 0, 2, 0xff)), 1)).toEqual({
      status: 415,
      error: "x.bin isn't a text file or a PNG, JPEG, GIF or WebP image.",
    });
  });

  test("reads a text attachment back, and an image as a data URL", async () => {
    const text = await storeAttachment(env, db, project.id, "t.txt", stream(ascii("hello")), 1);
    const image = await storeAttachment(env, db, project.id, "i.png", stream(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), 1);
    if (!("attachment" in text) || !("attachment" in image)) throw new Error("refused");
    const textRow = (await getAttachment(db, text.attachment.id))!;
    const imageRow = (await getAttachment(db, image.attachment.id))!;
    expect(await readAttachmentText(env, textRow)).toBe("hello");
    expect(await readAttachmentDataUrl(env, imageRow)).toBe("data:image/png;base64,iVBORw0KGgo=");
  });
});

describe("sweepUnsentAttachments", () => {
  test("deletes old unsent uploads and their R2 objects, and keeps sent ones", async () => {
    // Other tests in this file leave unsent uploads from long ago; the sweep covers every project, so
    // clear them first and the count below is this test's alone.
    await sweepUnsentAttachments(env, db, Date.now());
    const now = Date.now();
    const sweepProject = await createProject(db, {
      name: "Sweep",
      sourceKind: "linear",
      sourceRef: "team-sweep",
      repo: "acme/sweep",
      status: "active",
      specMd: "",
      contextMd: "",
      policyMd: "",
      settings: {},
    });
    const chat = await createChat(db, sweepProject.id);
    const old = now - 25 * 60 * 60 * 1000;
    const ids: string[] = [];
    for (const name of ["unsent.txt", "sent.txt"]) {
      const id = crypto.randomUUID();
      ids.push(id);
      const r2Key = `${sweepProject.id}/${id}`;
      await env.ATTACHMENTS.put(r2Key, "data");
      await insertAttachment(db, { id, projectId: sweepProject.id, name, kind: "text", mime: "text/plain", size: 4, lines: 1, r2Key, createdAt: old });
    }
    await claimAttachments(db, sweepProject.id, chat.id, [ids[1]], old);

    expect(await sweepUnsentAttachments(env, db, now)).toBe(1);

    expect(await getAttachment(db, ids[0])).toBeNull();
    expect(await getAttachment(db, ids[1])).not.toBeNull();
    const left = await env.ATTACHMENTS.list({ prefix: `${sweepProject.id}/` });
    expect(left.objects.map((o) => o.key)).toEqual([`${sweepProject.id}/${ids[1]}`]);
  });
});
