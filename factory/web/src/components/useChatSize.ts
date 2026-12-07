import { useCallback, useRef, useState } from "react";

/** The floating chat's size in pixels. A null height fills the window below the header. */
export type ChatSize = { width: number; height: number | null };

export const DEFAULT_CHAT_SIZE: ChatSize = { width: 420, height: null };
export const MIN_CHAT_WIDTH = 340;
export const MIN_CHAT_HEIGHT = 300;
/** The widest the chat gets, as a share of the window. */
export const MAX_CHAT_WIDTH_SHARE = 0.7;
/** The header and the gaps above and below the chat (FloatingChat.module.css). */
export const CHAT_VERTICAL_ROOM = 112;

const STORAGE_KEY = "phil.chatSize";

/** The largest width and height the window allows now. */
export function chatLimits(): { width: number; height: number } {
  return {
    width: Math.max(MIN_CHAT_WIDTH, Math.floor(window.innerWidth * MAX_CHAT_WIDTH_SHARE)),
    height: Math.max(MIN_CHAT_HEIGHT, window.innerHeight - CHAT_VERTICAL_ROOM),
  };
}

/** Keeps a size within the minimums and what the window allows; a height at the maximum fills the window. */
export function clampChatSize(size: ChatSize): ChatSize {
  const limits = chatLimits();
  const width = Math.round(Math.min(Math.max(size.width, MIN_CHAT_WIDTH), limits.width));
  if (size.height === null || size.height >= limits.height) return { width, height: null };
  return { width, height: Math.round(Math.max(size.height, MIN_CHAT_HEIGHT)) };
}

function readSize(): ChatSize {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return DEFAULT_CHAT_SIZE;
    const { width, height } = raw as { width?: unknown; height?: unknown };
    if (typeof width !== "number" || !Number.isFinite(width)) return DEFAULT_CHAT_SIZE;
    return { width, height: typeof height === "number" && Number.isFinite(height) ? height : null };
  } catch {
    return DEFAULT_CHAT_SIZE;
  }
}

function writeSize(size: ChatSize) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(size));
  } catch {
    // Storage can be full or switched off; the size then lasts as long as the page.
  }
}

/**
 * The floating chat's size, kept in localStorage for every project. `set` changes it while dragging;
 * `save` stores it when the drag or key press ends; `reset` goes back to the default and stores that.
 */
export function useChatSize(): { size: ChatSize; set(size: ChatSize): void; save(): void; reset(): void } {
  const [size, setSize] = useState<ChatSize>(readSize);
  // The latest size, so save stores what the last set gave even before the re-render.
  const latest = useRef(size);
  const set = useCallback((next: ChatSize) => {
    latest.current = clampChatSize(next);
    setSize(latest.current);
  }, []);
  const save = useCallback(() => writeSize(latest.current), []);
  const reset = useCallback(() => {
    latest.current = DEFAULT_CHAT_SIZE;
    writeSize(DEFAULT_CHAT_SIZE);
    setSize(DEFAULT_CHAT_SIZE);
  }, []);
  return { size, set, save, reset };
}
