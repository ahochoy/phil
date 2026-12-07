import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useBoardPrefs } from "./useBoardPrefs";

const KEY = "phil.board.p1";

describe("useBoardPrefs", () => {
  it("starts with every column shown and the 3 day window", () => {
    const { result } = renderHook(() => useBoardPrefs("p1"));
    expect([...result.current.hidden]).toEqual([]);
    expect(result.current.window).toBe("3d");
  });

  it("junk in storage falls back to the defaults", () => {
    localStorage.setItem(KEY, "{not json");
    const broken = renderHook(() => useBoardPrefs("p1"));
    expect([...broken.result.current.hidden]).toEqual([]);
    expect(broken.result.current.window).toBe("3d");
    broken.unmount();

    localStorage.setItem(KEY, JSON.stringify({ hidden: ["nope"], window: "1y" }));
    const unknown = renderHook(() => useBoardPrefs("p1"));
    expect([...unknown.result.current.hidden]).toEqual([]);
    expect(unknown.result.current.window).toBe("3d");
  });

  it("keeps the known columns when the stored list mixes in junk", () => {
    localStorage.setItem(KEY, JSON.stringify({ hidden: ["done", 7, "nope"], window: "7d" }));
    const { result } = renderHook(() => useBoardPrefs("p1"));
    expect([...result.current.hidden]).toEqual(["done"]);
    expect(result.current.window).toBe("7d");
  });

  it("saves toggles and the window per project", () => {
    const { result } = renderHook(() => useBoardPrefs("p1"));
    act(() => result.current.toggle("incoming"));
    act(() => result.current.setWindow("30d"));
    expect(result.current.hidden.has("incoming")).toBe(true);
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ hidden: ["incoming"], window: "30d" });

    act(() => result.current.toggle("incoming"));
    expect(result.current.hidden.has("incoming")).toBe(false);
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ hidden: [], window: "30d" });

    // Another project has its own settings.
    const other = renderHook(() => useBoardPrefs("p2"));
    expect(other.result.current.window).toBe("3d");
  });

  it("reads the new project's settings when the project changes", () => {
    localStorage.setItem("phil.board.p2", JSON.stringify({ hidden: ["review"], window: "24h" }));
    const { result, rerender } = renderHook(({ id }) => useBoardPrefs(id), { initialProps: { id: "p1" } });
    expect(result.current.window).toBe("3d");
    rerender({ id: "p2" });
    expect(result.current.window).toBe("24h");
    expect([...result.current.hidden]).toEqual(["review"]);
  });
});
