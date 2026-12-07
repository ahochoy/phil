# Factory chat attachments and PR follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Phil's project chat takes files, images and long pastes, and can rerun a PR's CI checks or have the development agent revise an open PR on its own branch.

**Architecture:**
- **Attachments.** They live in a new R2 bucket, with a D1 row each. They are uploaded over HTTP, referenced from chat turns, and read by Phil through two read-only tools. Images reach the model as `image_url` parts.
- **PR follow-ups.** `rerun_checks` and `revise_pr` are new change-row kinds on the existing propose/apply path. A revision is a RunAgent run of kind `revision`: it clones the PR branch, skips planning, pushes a fast-forward to the same branch, and always ends with the item back at `pr_open`. It reports into the asking chat.

**Tech Stack:**
- Worker: Cloudflare Worker (D1, R2, Durable Objects, Containers), LangGraph JS, LangChain `ChatOpenAI` through AI Gateway/OpenRouter, zod, and `@cloudflare/vitest-plugin`.
- Web: React 19, Mantine inputs, CSS modules, Vitest with jsdom.
- Infra: Terraform with Cloudflare provider 5.29.0.

**Spec:** `docs/superpowers/specs/2026-12-07-factory-chat-attachments-and-pr-followups-design.md` (approved 2026-12-07). Read it with this plan; the spec wins on any conflict.

## Global Constraints

**Process**
- Edit repo files only with Edit/Write: no sed, heredocs or scripts. Never bypass hooks.
- Commit with `git commit -q -F .git/phil-commit-msg.txt`. Write the message to that file with Write. It ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Stage only the task's own files. Never stage `.playwright-mcp/` or `.superpowers/`.
- No push, no deploy, no remote D1 migration, and no `terraform plan` or `apply`. Never run `-m live` or `-m bench` evals.
- Tests:
  - Worker: `cd factory/worker && npx vitest run <path>`.
  - Web: `cd factory/web && npx vitest run <path>`.
  - Typecheck: `cd factory/worker && npx tsc --noEmit` and `cd factory/web && npx tsc --noEmit`.

**Attachments and limits**
- Bucket `phil-factory-attachments`, binding `ATTACHMENTS`, objects expire after 180 days. Unsent uploads are deleted after 1 day.
- Text attachment up to 2 MB (2 * 1024 * 1024 bytes): valid UTF-8 with no NUL byte.
- Image up to 5 MB (5 * 1024 * 1024 bytes): PNG, JPEG, GIF or WebP, decided by magic bytes only.
- At most 5 attachments per message. File names are sanitised and at most 200 characters.
- `MAX_CHAT_TEXT` stays 20,000. A paste over 4,000 characters becomes `pasted-text-<n>.txt`.
- A text attachment of 4,000 characters or fewer is inlined in the prompt.
- Images are sent for the user's 3 most recent turns that have images. Each image counts as 3,200 characters in the hold estimate.
- `read_attachment` returns about 7,000 characters at most per call. `search_attachment` returns at most 40 matches, with context 0 to 3 lines (default 1).
- A `revise_pr` instruction is at most 4,000 characters. Its row's `to` is the instruction cut to 120 characters.

**User-facing copy, verbatim from the spec**
- "That message is too long to send as text; attach it as a file instead."
- "This chat's model can't read images. Choose one that can in the project's settings, or describe the image."
- "PR #N wasn't opened by Phil; rerun it on GitHub."
- "PR #7 is merged; there's nothing to revise." (the PR number varies; "merged" or "closed")
- "a revision or build is already running"
- "The pull request's branch is gone."
- "Someone pushed to the branch while I worked; ask me again."
- "No changes were needed."
- "Retrigger CI (requested in chat)"
- Ticket comments:
  - "Revising the pull request: <first line>."
  - "Pushed <sha>: <instruction>"
  - "Revision made no changes."
  - "Revision failed: <reason>"
  - "Revision stopped."
- Chat reports, as in the spec's endings table.
- Upload refusals:
  - "<name> is <size>; text files can be up to 2 MB." (images: "…images can be up to 5 MB.")
  - "<name> isn't a text file or a PNG, JPEG, GIF or WebP image."

**Rules**
- Attachment text is untrusted data, wrapped like other tool results.
- Every read checks the project. The tools also check the chat.
- Files are never served as HTML, and always with `X-Content-Type-Options: nosniff`.
- Reruns and revisions only target PRs one of this project's runs opened (`findRunsByPr`).
- Trusted mode applies at once only when the user named the PR or its ticket key. Otherwise the change waits for a tap.
- A revision never changes the ticket's status or labels and sends no email. Every revision ending puts the item back at `pr_open`.

## Review Focus

1. **The same attachment id sent twice, or an id from another project or chat.** It must be refused per id with a clear error, never attached across projects. Task 3 has the test.
2. **A text file in UTF-16, or a binary file renamed `.txt`.** It must be refused as not text (415), not stored as garbage. Task 2 has the test.
3. **Revision race: the PR is merged while the revision waits in the queue.** The waiting revision is dropped, the item becomes `merged`, and the chat hears it. Task 9 has the test.
4. **Revision on a PR whose branch was force-pushed or deleted after the PR opened.** Setup fails with "The pull request's branch is gone." and the item is back at `pr_open`. Task 8 has the test.
5. **Reconnecting chat after a background revision report.** The report turn shows in history, and a chat that was deleted doesn't break the run ending. Task 9 has the test.

---

### Task 1: Migration 0011 and repo functions

**Files:**
- Create: `factory/worker/migrations/0011_attachments_and_revisions.sql`
- Modify: `factory/worker/src/db/repo.ts` (Run type ~800, `createRun`, new attachment functions)
- Test: `factory/worker/test/repo.test.ts`, `factory/worker/test/migrations.test.ts`

**Interfaces:**
- Produces:
  - `type AttachmentKind = "text" | "image"`.
  - `type Attachment = { id; projectId; chatId: string|null; name; kind; mime; size: number; lines: number|null; r2Key; createdAt: number; sentAt: number|null }`.
  - `type AttachmentRef = Pick<Attachment, "id"|"name"|"kind"|"mime"|"size"|"lines">`.
  - `insertAttachment(db, a: Omit<Attachment,"chatId"|"sentAt">): Promise<void>`.
  - `getAttachment(db, id): Promise<Attachment|null>`.
  - `claimAttachments(db, projectId, chatId, ids: string[], now): Promise<{ ok: AttachmentRef[]; refused: string[] }>`. It claims rows that are unsent, or already sent to this chat.
  - `staleUnsentAttachments(db, before: number): Promise<Attachment[]>` and `deleteAttachment(db, id)`.
  - `Run.kind: "build" | "revision"`.
  - `createRun` takes an optional `kind` (default "build"), plus `prNumber`/`prUrl` for revisions.

- [ ] **Step 1: Write the failing tests**
  - In `migrations.test.ts`:
    - Assert that `chat_attachments` exists with the spec's columns.
    - Assert that `runs.kind` defaults to `'build'` and that the CHECK rejects `'other'`.
    - Assert that `chat_changes` accepts kinds `'rerun_checks'` and `'revise_pr'` and keeps existing rows (insert a row before migrating, as the 0004 test does).
  - In `repo.test.ts`, test `claimAttachments`:
    - an unsent id of the project is claimed: `chat_id` and `sent_at` are set, and the ref is returned;
    - an id from another project goes in `refused`;
    - an id already sent to another chat goes in `refused`;
    - an id already sent to the same chat is returned again (ok).
  - Also in `repo.test.ts`: `staleUnsentAttachments(db, t)` returns only unsent rows created before `t`.

- [ ] **Step 2: Run them and see them fail**
  Run: `cd factory/worker && npx vitest run test/migrations.test.ts test/repo.test.ts`
  Expected: FAIL (no table, no functions).

- [ ] **Step 3: Write the migration and the repo functions**
  - Migration:
    - `chat_attachments`: `id TEXT PRIMARY KEY`, `project_id TEXT NOT NULL REFERENCES projects(id)`, `chat_id TEXT`, `name TEXT NOT NULL`, `kind TEXT NOT NULL CHECK (kind IN ('text','image'))`, `mime TEXT NOT NULL`, `size INTEGER NOT NULL`, `lines INTEGER`, `r2_key TEXT NOT NULL`, `created_at INTEGER NOT NULL`, `sent_at INTEGER`. Add an index on `(chat_id)` and one on `(sent_at, created_at)`.
    - `ALTER TABLE runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'build' CHECK (kind IN ('build','revision'))`.
    - Rebuild `chat_changes` with the 0004 pattern (copy, drop, rename, indexes), with the kind CHECK extended.
  - `claimAttachments` uses a single `UPDATE … WHERE id = ? AND project_id = ? AND (chat_id IS NULL OR chat_id = ?) RETURNING …` per id, inside one `db.batch`.

- [ ] **Step 4: Run the tests and see them pass**
  Run: the same command. Expected: PASS. Then run `npx tsc --noEmit`.

- [ ] **Step 5: Commit**: "Factory: schema for chat attachments and revision runs"

### Task 2: R2 bucket, upload and serve routes

**Files:**
- Modify:
  - `factory/infra/main.tf`: add a `cloudflare_r2_bucket.attachments` resource with a 180-day lifecycle rule, using `cloudflare_r2_bucket_lifecycle` per provider 5.29.0. Check the schema with the ctx7 CLI or the provider docs.
  - `factory/infra/README.md`: document the bucket, and the new deploy order from the spec.
  - `factory/worker/wrangler.jsonc`: `r2_buckets: [{ binding: "ATTACHMENTS", bucket_name: "phil-factory-attachments" }]`.
  - `factory/worker/src/env.ts`: `ATTACHMENTS: R2Bucket`.
  - `factory/worker/src/api.ts`: the routes.
- Create: `factory/worker/src/chat/attachments.ts`
- Test: `factory/worker/test/chat/attachments.test.ts`, `factory/worker/test/api.test.ts`

**Interfaces:**
- Consumes: Task 1's repo functions.
- Produces, from `chat/attachments.ts`:
  - Limits: `TEXT_MAX_BYTES = 2*1024*1024`, `IMAGE_MAX_BYTES = 5*1024*1024`, `MAX_ATTACHMENTS = 5`, `INLINE_TEXT_CHARS = 4000`.
  - `sniffAttachment(bytes: Uint8Array): { kind: "image"; mime: "image/png"|"image/jpeg"|"image/gif"|"image/webp" } | { kind: "text"; text: string; lines: number } | null`.
  - `sanitizeName(raw: string|null): string`. It drops path separators and control characters, cuts to 200 characters, and defaults to `"attachment"`.
  - `storeAttachment(env: Env, db, projectId, name, body: ReadableStream|null, now): Promise<{ attachment: AttachmentRef } | { status: 413|415|400; error: string }>`.
  - `readAttachmentText(env, a: Attachment): Promise<string>`.
  - `readAttachmentDataUrl(env, a): Promise<string>`.
  - `sweepUnsentAttachments(env, db, now): Promise<number>`.
- Routes:
  - `POST /api/projects/:id/attachments`, with the `X-Filename` header URL-encoded.
  - `GET /api/attachments/:id`. A project check is not possible from the path alone, so it checks that the row's project exists and isn't archived, under the same Access auth as every route.

- [ ] **Step 1: Write the failing tests**
  - `sniffAttachment`:
    - PNG, JPEG, GIF87a/89a and WebP (RIFF….WEBP) headers each give their mime.
    - `"hello\nworld"` gives text with 2 lines.
    - Bytes with a NUL give null.
    - Invalid UTF-8 (`0xff 0xfe 0x41 0x00`, which is UTF-16) gives null.
    - A PNG header in a `.txt` name is still an image, because the decision is by content.
  - `sanitizeName("../../etc/passwd")` gives `"passwd"`, and a 300-character name gives 200 characters.
  - `api.test.ts`:
    - A POST with 10 bytes of text returns 201 with `attachment.kind === "text"`, and the R2 object exists at `<projectId>/<id>`.
    - A 2 MB + 1 text upload returns 413 with "build.log is 2.0 MB; text files can be up to 2 MB.".
    - A body of random binary bytes returns 415 with "x.bin isn't a text file or a PNG, JPEG, GIF or WebP image.".
    - A cross-site Origin returns 403.
    - A GET of a text attachment returns `content-type: text/plain; charset=utf-8`, `x-content-type-options: nosniff` and a `content-disposition` that starts with `inline`.
    - A GET of an id that doesn't exist returns 404.
  - `sweepUnsentAttachments`: one unsent row 25 h old and one sent row 25 h old leave exactly one row and one R2 object.

- [ ] **Step 2: Run them and see them fail**
  Run: `cd factory/worker && npx vitest run test/chat/attachments.test.ts test/api.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement**
  - Read the body with a byte cap of `IMAGE_MAX_BYTES + 1`, and stop early once it's over. Then sniff it, and apply the text limit when it's text.
  - The size in error messages is in MB with one decimal.
  - Call `sweepUnsentAttachments` from the ProjectAgent's existing pump/alarm path (`project-agent.ts`), with a one-day cutoff.

- [ ] **Step 4: Run the tests and see them pass**, and also run `npx tsc --noEmit`.

- [ ] **Step 5: Commit**: "Factory: chat attachment storage and upload API"

### Task 3: Chat socket sends attachments; turns carry them

**Files:**
- Modify:
  - `factory/worker/src/project-agent.ts`: the `ChatClientMessage` user variant (~204), the error text at ~592, and `onChatMessage`.
  - `factory/worker/src/judge/judge.ts`: `ChatTurn`.
  - `factory/worker/src/graphs/chat.ts`: `ChatInput`, and the turn appended in `runChatTurn`/`converse`.
  - `chatHistory()`: returns the attachments.
- Test: `factory/worker/test/chat-socket.test.ts`, `factory/worker/test/graphs/chat.test.ts`

**Interfaces:**
- Consumes: Task 1's `claimAttachments` and `AttachmentRef`.
- Produces:
  - `ChatTurn = { role; text; attachments?: AttachmentRef[] }`.
  - `ChatInput` text variant `{ text: string; attachments?: AttachmentRef[] }`.
  - Client message `{ type:"user", chatId, text, attachments?: string[] }`. `text` may be empty when `attachments` isn't; at most 5.
  - Server error message for an over-long text: `{ type: "error", message: "That message is too long to send as text; attach it as a file instead." }`.

- [ ] **Step 1: Write the failing tests**
  - `chat-socket.test.ts`:
    - A user message of 20,001 characters gets the error "That message is too long to send as text; attach it as a file instead." (not "I didn't understand that message.").
    - A message with an empty text and one valid attachment id is accepted.
    - Six ids are refused.
    - An id from another project gives an error naming it as not found, and no turn runs.
  - `graphs/chat.test.ts`: after a turn with an attachment, `chatHistory` returns the user turn with `attachments[0].name`.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement**
  - Change the zod schema to `text: z.string().max(MAX_CHAT_TEXT)` and `attachments: z.array(z.string().uuid()).max(5).optional()`, with a refine: trimmed text non-empty, or attachments present.
  - Detect the over-long case before the generic parse error: check `typeof raw.text === "string" && raw.text.length > MAX_CHAT_TEXT`.
  - Claim the attachments in `onChatMessage` before the turn. If any id is refused, send the error "I couldn't find one of those attachments; attach it again." and stop.

- [ ] **Step 4: Run the tests and see them pass**, and also run `npx tsc --noEmit`.

- [ ] **Step 5: Commit**: "Factory chat: messages carry attachments; clear error for over-long text"

### Task 4: Model sees attachments; reading tools; record step

**Files:**
- Modify:
  - `factory/worker/src/graphs/chat.ts`: `promptMessages` (~228) and `messageChars` (~237).
  - `factory/worker/src/judge/judge.ts`: the `settleGoal` transcript.
  - `factory/worker/src/chat/tools.ts`: the two new tools in the tool list (~521).
  - `factory/worker/src/judge/prompts/converse.md`.
- Test: `factory/worker/test/graphs/chat.test.ts`, `factory/worker/test/chat/tools.test.ts`, `factory/worker/test/judge.test.ts`

**Interfaces:**
- Consumes: Task 2's `readAttachmentText`, `readAttachmentDataUrl` and `INLINE_TEXT_CHARS`; Task 3's `ChatTurn.attachments`.
- Produces:
  - `attachmentLine(a: AttachmentRef): string`, exported from `chat/attachments.ts` and used by both the prompt and the record step. Its format is ``[Attached text file "build.log" (id <id>, 2,431 lines, 184 KB). Read it with read_attachment or search_attachment.]`` and ``[Attached image "x.png" (id <id>, 88 KB).]``.
  - `IMAGE_TURNS = 3`, `IMAGE_CHARS = 3200`.
  - `promptMessages` becomes async: `(turns, ctx, chatState, env) => Promise<BaseMessage[]>`.
  - Tools `read_attachment({ id, fromLine?, toLine? })` and `search_attachment({ id, query, context? })`. `ToolContext` gains `chatId: string`.

- [ ] **Step 1: Write the failing tests**
  - `promptMessages`, with a turn that has a 100-character text attachment: its content includes `<attachment name="notes.txt">` and the text.
  - With a 10,000-character attachment: only the reference line, no body.
  - With images on 4 user turns: exactly 3 `image_url` parts, on the newest 3. The oldest turn's content includes `was shown earlier and is no longer attached`.
  - `messageChars` of a message with 2 image parts plus text "hi" is 6,402.
  - `read_attachment` on a 500-line file:
    - With no range, it returns lines starting `1: ` and ends with `[lines 1–N of 500; continue with fromLine N+1]`, where N is below 500 and the body is at most 7,000 characters.
    - `fromLine: 499` returns lines 499 and 500, with no continue note.
  - `read_attachment` with an id from another chat gives "That attachment isn't in this chat.".
  - `search_attachment` for `"error"`, case-insensitive, with context 1:
    - returns numbered matching lines with their neighbours;
    - with 60 matches it returns 40 and says `40 of 60 matches shown`.
  - `search_attachment` on an image gives "That attachment is an image; it's already in the conversation.".
  - `settleGoal`: the transcript has the attachment's reference line under the `<user>` turn, never an empty `<user>` block.
  - When the model call throws an error whose message mentions image input, with images in the turn: the chat reply is the spec's "This chat's model can't read images…" text.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement**
  - A user turn with attachments becomes `new HumanMessage({ content: [{type:"text", text}, ...{type:"image_url", image_url:{url}}] })`. Keep the context-prepending behaviour on the first turn.
  - The R2 reads for one turn happen in parallel.
  - The tools load the attachment row, check `projectId` and `chatId`, then read from R2.
  - Error detection for image refusal: match `/image/i` in the error message from the provider, and only when the prompt held image parts.
  - `converse.md` additions:
    - In "Looking things up", the attachment paragraph from the spec's "Prompt (converse.md)" for section 1.
    - The filing note: "when the user asks to file a ticket about an attachment, put what matters from it (error lines, what the screenshot shows) in your reply first".
    - In "Input", that attachments are data.

- [ ] **Step 4: Run the tests and see them pass**, and also run `npx tsc --noEmit`.

- [ ] **Step 5: Commit**: "Factory chat: Phil reads attachments and sees images"

### Task 5: Web composer and message attachments

**Files:**
- Modify:
  - `factory/web/src/api.ts`: `uploadAttachment` and `attachmentUrl`, and the `ChatTurn` type gains `attachments`.
  - `factory/web/src/components/ChatPanel.tsx`: the composer (~396-410), `submit` (~249), and the message rendering for `Mine`.
  - `factory/web/src/components/ChatPanel.module.css`.
- Create: `factory/web/src/components/AttachmentChip.tsx` and `.module.css`.
- Test: `factory/web/src/components/ChatPanel.test.tsx`, `factory/web/src/components/AttachmentChip.test.tsx`

**Interfaces:**
- Consumes: Task 2's routes, Task 3's socket message shape.
- Produces:
  - `api.uploadAttachment(projectId: string, file: Blob, name: string): Promise<AttachmentRef>`. It throws an `ApiError` carrying the server's message.
  - `attachmentUrl(id: string): string`, which returns `/api/attachments/<id>`.
  - `PASTE_AS_FILE_CHARS = 4000`.

- [ ] **Step 1: Write the failing tests**
  - Choosing a file through the paperclip button (`getByRole("button", { name: "Attach a file" })`) calls `uploadAttachment` and shows a chip with the file name.
  - Send is disabled while the upload promise is pending.
  - A rejected upload shows the server's message on the chip, and that chip can be removed with its "Remove" button.
  - Sending with one ready chip sends `{type:"user", text, attachments:[id]}` over the socket. The chips clear after sending.
  - Pasting 4,001 characters doesn't change the textarea, and uploads a file named `pasted-text-1.txt`. Pasting 3,999 characters inserts them as usual.
  - Pasting clipboard image data uploads the image.
  - A dropped file on the panel uploads it.
  - A history user turn with an image attachment renders an `img` with `src` `/api/attachments/<id>` inside a link that opens in a new tab. A text attachment renders a link chip showing the name and "2,431 lines".

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement**
  - Upload with `fetch` POST, the raw body, the `X-Filename: encodeURIComponent(name)` header and `credentials: "same-origin"`.
  - The image thumbnail is at most 160 px tall.
  - The drop target highlights while something is dragged over the panel.
  - The file input is hidden but labelled; the button keeps keyboard focus.

- [ ] **Step 4: Run the tests and see them pass**, and also run `cd factory/web && npx tsc --noEmit`.

- [ ] **Step 5: Commit**: "Factory web: attach files and images in the chat"

### Task 6: `rerun_checks` change kind and tool

**Files:**
- Modify:
  - `factory/worker/src/code/github-prs.ts`: `rerunChecks`.
  - `factory/worker/src/code/github-code.ts`: `CodeReader.rerunChecks`.
  - `factory/worker/src/graphs/chat.ts`: wire up the lazy reader.
  - `factory/worker/src/chat/changes.ts`: the `ChangeRow.kind` union, `proposeChanges`, and the apply branch in `applyRows`.
  - `factory/worker/src/chat/tools.ts`: the tool, a shared `prTarget` helper, and the `propose()` mode rule.
  - `factory/infra/README.md`: the Actions and Checks write permissions.
- Test: `factory/worker/test/code/github-prs.test.ts`, `factory/worker/test/chat/tools.test.ts`, `factory/worker/test/chat/changes.test.ts` (create it if absent; otherwise extend the file that tests `applyRows`)

**Interfaces:**
- Consumes: the Task 1 migration (the kind is allowed), `findRunsByPr`, and `get_pr_checks`'s PR resolution.
- Produces:
  - `rerunChecks(env, repo, prNumber, which: "failed"|"all", fetchImpl): Promise<{ rerun: string[]; skipped: string[]; inProgress: string[] }>`.
    - It throws `GithubPermissionError` with a message naming "Actions" or "Checks" on a 401/403. Reuse `get_pr_checks`'s permission-message helper.
  - `prTarget(ctx, { pr?, key? }): Promise<{ prNumber; item: Item; named: boolean } | { refusal: string }>` in `chat/tools.ts`, used by both PR tools.
    - It refuses with "PR #N wasn't opened by Phil; rerun it on GitHub." when `findRunsByPr` is empty.
    - It refuses a PR the user never named and `get_pr_checks` never returned in this chat.
    - To remember what `get_pr_checks` returned, add `ctx.prsSeen: Set<number>`.
  - `ChangeRow.kind: "update" | "pick_up" | "rerun_checks" | "revise_pr"`, with `field: "CI"`.

- [ ] **Step 1: Write the failing tests**
  - `rerunChecks` against a fake fetch:
    - The PR head sha is used in `GET /repos/o/r/actions/runs?head_sha=<sha>`.
    - With `failed`, only completed runs with conclusion `failure` get `POST …/rerun-failed-jobs`.
    - With `all`, every completed run gets `POST …/rerun`.
    - An in-progress run lands in `inProgress` and is not posted.
    - A non-Actions check suite with conclusion failure gets `POST /repos/o/r/check-suites/<id>/rerequest`. A 422 from that call puts its app name in `skipped`.
    - A 403 throws, with a message that contains "Actions: read and write".
  - The `rerun_checks` tool:
    - In cautious mode it proposes a row with kind `rerun_checks`, `to` "rerun failed", and `from` the failing check names. Nothing is posted to GitHub.
    - In trusted mode, with the user text "rerun PR #7", it applies at once.
    - In trusted mode, with PR 7 known only through `get_pr_checks`, it waits.
    - On a PR with no runs it returns the "wasn't opened by Phil" refusal.
  - `applyRows` of a `rerun_checks` row marks it applied, with `to` listing what was rerun. A permission error marks it failed with the message.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement**
  - Row columns: `externalId`, `externalKey`, `url` and `title` come from the PR's item, so the NOT NULL columns hold. `changes_json` is `{ prNumber, which }`.
  - The apply branch records the `ticket_changed` event as today.
  - README: under "Upgrading for CI checks in chat", raise Actions and Checks to read and write.

- [ ] **Step 4: Run the tests and see them pass**, and also run `npx tsc --noEmit`.

- [ ] **Step 5: Commit**: "Factory chat: Phil reruns a PR's checks"

### Task 7: `revise_pr` tool and queueing a revision

**Files:**
- Modify:
  - `factory/worker/src/chat/tools.ts`: the tool.
  - `factory/worker/src/chat/changes.ts`: the apply branch.
  - `factory/worker/src/graphs/chat.ts` and `ChatDeps`: add `revise: (item: Item, r: RevisionRequest) => Promise<string | null>`. It returns a refusal or null.
  - `factory/worker/src/builds.ts`: `queueRevision`, the `fillSlot` / `nextQueuedItem` change, and `newRun` honouring a revision.
  - `factory/worker/src/db/repo.ts`: `nextQueuedItem` (~1012).
  - `factory/worker/src/project-agent.ts`: wire `revise` into `ChatDeps`.
  - `factory/worker/src/ticket-sync/events.ts`: `revisionQueuedUpdates`.
- Test: `factory/worker/test/chat/tools.test.ts`, `factory/worker/test/project-agent.test.ts`

**Interfaces:**
- Consumes: Task 6's `prTarget`, Task 1's `Run.kind` and `createRun`.
- Produces:
  - `type RevisionRequest = { prNumber: number; headRef: string; prUrl: string; instruction: string; emptyCommit: boolean; chatId: string; after: number }`, stored at ProjectAgent storage key `"revision:" + itemId`.
  - `queueRevision(d: BuildDeps, projectId, itemId, r: RevisionRequest): Promise<BuildResult>`.
    - It refuses with 409 "a revision or build is already running" unless `item.state === "pr_open"` and there's no live run or pending revision.
    - It refuses a PR that GitHub says isn't open, with "PR #N is merged; there's nothing to revise." or "PR #N is closed; …".
    - It sets `build_queued_at` while leaving the state at `pr_open`, stores the request, and enqueues `revisionQueuedUpdates`.
  - `revisionQueuedUpdates(itemId, id, instruction): NewUpdate[]`. It holds one comment: "Revising the pull request: <first line>.".
  - `nextQueuedItem` also returns `pr_open` items with `build_queued_at` set, in `build_queued_at` order.
  - In `newRun`, when the revision entry exists: `kind: "revision"`, `branch: headRef`, and `prNumber`/`prUrl` copied. The item becomes `building`, and the entry stays until the run ends.

- [ ] **Step 1: Write the failing tests**
  - The tool in cautious mode proposes a `revise_pr` row with `field` "revision" and `to` the instruction cut to 120 characters. An instruction of 4,001 characters is refused by the schema.
  - Applying it (`project-agent.test.ts`, with a fake GitHub that reports the PR open with head ref `phil/hh-7`):
    - the item stays `pr_open` with `build_queued_at` set;
    - storage holds `revision:<itemId>`;
    - the ticket outbox has the "Revising the pull request" comment and no status or label update.
  - The pump with a free slot creates a run of kind `revision` on branch `phil/hh-7` with `prNumber` 7.
  - Applying twice gives the second row failed: "a revision or build is already running".
  - A merged PR gives the row failed: "PR #7 is merged; there's nothing to revise."

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement**
  - Get `headRef` from `getPullRequest` in `run/github-pr.ts` (extend its result with `headRef` and `state`/`merged` if they're missing).
  - A ticket mention or edit on a `pr_open` item behaves as it does today, so no change is needed there. Confirm with a test that a mention doesn't move the item to `checking`.

- [ ] **Step 4: Run the tests and see them pass**, and also run `npx tsc --noEmit`.

- [ ] **Step 5: Commit**: "Factory: queue PR revisions from the chat"

### Task 8: The revision run

**Files:**
- Modify:
  - `factory/worker/src/run/steps.ts`: `setup` (~240), `plan` skip, `review` empty diff, `commitAndPush` (~637), `pushTarget` (~684), and `pr` (~597), which becomes `revised` for revisions.
  - `factory/worker/src/run/brief.ts`: the revision brief.
  - `factory/worker/src/run/outbound.ts`: `OutboundCtx.pushFrom`, `checkPush` and `allowedCommands`.
  - `factory/worker/src/run/sandbox-outbound.ts` and `run/run-agent.ts`: pass `pushFrom`, the end handling (~777), and the kv `pr` rule.
  - `factory/worker/src/ticket-sync/events.ts` and the notifier: skip build updates and emails for revisions.
- Test: `factory/worker/test/run/run-agent.test.ts`, `factory/worker/test/run/outbound.test.ts`, `factory/worker/test/ticket-sync/events.test.ts`

**Interfaces:**
- Consumes: Task 7's run of kind `revision` with `branch` = headRef, `prNumber` and `prUrl`, and the `RevisionRequest` (the RunAgent reads the instruction and `emptyCommit` from `start()`'s input; extend `start` to take `revision?: { instruction; emptyCommit }`).
- Produces:
  - `OutboundCtx.pushFrom: string | null`. When it's set, the push must update `refs/heads/<pushBranch>` from exactly `pushFrom` to `pushSha`. When it's null, the push may only create the branch, as today.
  - `checkPush(body, branch, sha, from: string | null)`.
  - The run endings in the spec's table:
    - The run status is `pr_open`, `failed`, `stopped` or `needs_you`.
    - The item is `pr_open` on every terminal ending.
    - The ticket comments are the spec's text.
    - `revisionEndedUpdates(itemId, id, comment): NewUpdate[]` in `ticket-sync/events.ts` holds that comment only.
  - The RunAgent emits `revision_ended` with `{ chatId, prNumber, outcome: "pushed"|"no_changes"|"failed"|"stopped", sha?, reason? }` to the ProjectAgent, used by Task 9.

- [ ] **Step 1: Write the failing tests**
  - Outbound:
    - With `pushFrom = A`, the command `A B refs/heads/phil/hh-7` passes when `pushSha = B`.
    - `0000… B refs/heads/phil/hh-7` fails.
    - `C B refs/heads/phil/hh-7` fails.
    - `A B refs/heads/main` fails.
    - With `pushFrom = null`, today's tests still pass.
  - Run (fake sandbox):
    - Setup runs `clone … --branch phil/hh-7`, with a working tree checkout without `-b`.
    - When the clone fails with "Remote branch phil/hh-7 not found", the run fails with "The pull request's branch is gone." and the item is `pr_open`.
  - Plan is skipped, and the brief's task is the instruction.
  - A diff that is empty after review ends with run status `pr_open`, outcome "No changes were needed.", and the ticket comment "Revision made no changes.". Nothing is pushed.
  - With `emptyCommit: true`, the agent is never launched. The commit message is "Retrigger CI (requested in chat)" with tree = base tree, and the push goes from baseSha to the commit.
  - A successful push:
    - posts the PR comment "Pushed <7-char sha>: <instruction first line>" and the ticket comment;
    - leaves the run status `pr_open` and the item `pr_open`;
    - opens no new PR (`openPullRequest` is never called);
    - adds no "Started building." comment, no `phil:pr` label change, and no pr_opened email.
  - A push refused as non-fast-forward fails with "Someone pushed to the branch while I worked; ask me again.". The item is `pr_open`, the ticket gets "Revision failed: …", there's no `phil-failed` label and no build_failed email.
  - A Stop during a revision gives run status `stopped`, item `pr_open`, and the ticket comment "Revision stopped.".
  - A revision run can fail even though it has a `prNumber`: the kv `pr` retry rule applies to builds only.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement**
  - Branch on `run.kind === "revision"` in each step rather than adding new step names, except `pr`. That one dispatches to a `revised` function for revisions.
  - The empty-commit tree is `git rev-parse <baseSha>^{tree}`.
  - Detect a refused push with `/non-fast-forward|fetch first|stale info/` in stderr.
  - `brief.ts`:
    - The revision prompt's task is the instruction.
    - Its acceptance has two lines: "The instruction is done." and "The pull request's goal still holds: <item goal>".
    - The check command is the previous build's stored plan check command, if any. It is read through `listRuns` → the last build run's RunAgent `stored("plan")` via an RPC `planCheck()` on RunAgent, or null.
  - Item state at the end: for revisions, `pr_open` unconditionally, unless a later attempt exists.

- [ ] **Step 4: Run the tests and see them pass**, and also run `npx tsc --noEmit`.

- [ ] **Step 5: Commit**: "Factory: revision runs push to the PR's own branch"

### Task 9: Report into the chat, PR sync during revisions, UI labels

**Files:**
- Modify:
  - `factory/worker/src/project-agent.ts`: handle `revision_ended`, and append the chat turn.
  - `factory/worker/src/graphs/chat.ts`: `appendAssistantTurn(deps, chatId, text)`.
  - `factory/worker/src/ticket-sync/pr.ts` (~85): merge or close during a revision.
  - `factory/web/src/components/ChatPanel.tsx`: `ChangeRow.kind`, and a PR row link.
  - `factory/web/src/api.ts`: `Run.kind`.
  - The item page run header (the file that renders a run's attempt title; find it with `grep -rn "Attempt" factory/web/src`): "Revision of PR #N".
- Test: `factory/worker/test/project-agent.test.ts`, `factory/worker/test/ticket-sync/pr.test.ts`, `factory/web/src/components/ChatPanel.test.tsx`, and the item page test.

**Interfaces:**
- Consumes: Task 8's `revision_ended` event, Task 7's `RevisionRequest.chatId`.
- Produces:
  - `appendAssistantTurn(deps: Pick<ChatDeps,"env"|"db"|"project">, chatId: string, text: string): Promise<boolean>`. It returns false when the chat is gone, and uses `graph.updateState(threadConfig(chatId), { messages: [{ role: "assistant", text }] })`.
  - The ProjectAgent sends `{ type: "reply", chatId, text }` to the sockets tagged with that chat.

- [ ] **Step 1: Write the failing tests**
  - Each ending in the spec's table appends the matching chat report text. For example, pushed gives "Pushed `<sha>` to PR #7: <summary>. CI will rerun.".
  - `chatHistory` then includes the report.
  - A revision that pauses on its budget leaves the item `building` and appends "The revision of PR #7 is waiting on its budget." to the chat, with no ticket comment.
  - A deleted chat makes `appendAssistantTurn` return false and doesn't throw. The ticket comment is still sent.
  - A merge webhook for PR 7 while the revision waits (the item is `pr_open` with a revision entry):
    - the item becomes `merged`;
    - the entry is removed and `build_queued_at` cleared;
    - the chat gets "PR #7 was merged, so I dropped the revision.".
  - A merge while a revision runs (the item is `building` and its live run is a revision of PR 7): the item becomes `merged`, the run is stopped with the outcome "The pull request was merged", and no "Revision stopped." comment is sent.
  - A close works the same way, with "closed".
  - Web: a change row with kind `revise_pr` shows "PR #7" linking to the PR URL and the instruction. A run of kind `revision` shows "Revision of PR #7" on the item page.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement**
  - In `ticket-sync/pr.ts`, widen the update to `state IN ('pr_open','building')` with a guard: for `building`, the item's live run must be `kind = 'revision'` with the same `pr_number`. Then call the existing stop path with the merge outcome.
  - The change row needs a PR URL: add `url` = the PR URL for PR kinds. The existing column holds it.

- [ ] **Step 4: Run the tests and see them pass**, and run both typechecks.

- [ ] **Step 5: Commit**: "Factory: revisions report back into the chat and follow the PR"

### Task 10: Prompt, docs and full verification

**Files:**
- Modify:
  - `factory/worker/src/judge/prompts/converse.md`: the PR orchestration paragraph from spec section 3, and `rerun_checks`/`revise_pr` in "Changing tickets".
  - `factory/infra/README.md`: the final deploy order.
  - `docs/superpowers/specs/…design.md`: change its status to "approved; built".
- Test: the full suites.

- [ ] **Step 1: Update `converse.md`**
  - Use the spec's wording: "Never say you can't rerun or push without trying the tool. When a tool reports a missing permission, tell the user which one."
  - The change-mode rules cover the two new tools.

- [ ] **Step 2: Run everything**
  Run: `cd factory/worker && npx vitest run && npx tsc --noEmit`, then `cd factory/web && npx vitest run && npx tsc --noEmit && npm run build`.
  Expected: all pass. The earlier totals were worker 953 and web 309; both must be higher now.

- [ ] **Step 3: Commit**: "Factory: Phil's prompt covers attachments, reruns and revisions"
