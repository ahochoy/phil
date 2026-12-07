import { describe, expect, it, vi } from "vitest";
import { ApiError, api } from "./api";

// A fetch that never answers, and rejects the way a browser does when its signal aborts.
function hangingFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("signal is aborted without reason", "AbortError")));
        }),
    ),
  );
}

describe("request timeouts", () => {
  it("a read that times out rejects with a plain message, not the browser's abort text", async () => {
    vi.useFakeTimers();
    hangingFetch();
    const pending = api.listProjects();
    const caught = pending.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(15_000);
    const err = await caught;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, message: "The factory didn't answer in time. It may still have acted; check before trying again." });
  });

  it("a write that times out says the same", async () => {
    vi.useFakeTimers();
    hangingFetch();
    const caught = api.archiveProject("p1", true).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(29_999);
    await vi.advanceTimersByTimeAsync(1);
    expect(await caught).toMatchObject({ status: 0, message: "The factory didn't answer in time. It may still have acted; check before trying again." });
  });

  it("other network errors pass through unchanged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(api.listProjects()).rejects.toThrow("Failed to fetch");
  });
});
