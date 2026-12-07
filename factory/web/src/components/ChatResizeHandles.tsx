import type { KeyboardEvent, PointerEvent, RefObject } from "react";
import styles from "./FloatingChat.module.css";
import { type ChatSize, chatLimits, MIN_CHAT_HEIGHT, MIN_CHAT_WIDTH } from "./useChatSize";

const KEY_STEP = 20;

type Axis = "width" | "height" | "both";

type Props = {
  panelRef: RefObject<HTMLElement | null>;
  size: ChatSize;
  set(size: ChatSize): void;
  save(): void;
  reset(): void;
};

/**
 * Handles on the chat panel's left edge (width), top edge (height) and top-left corner (both). The panel
 * sits at the bottom right, so dragging left or up makes it bigger. The edge handles also take the arrow
 * keys; a double click goes back to the default size.
 */
export function ChatResizeHandles({ panelRef, size, set, save, reset }: Props) {
  // The size as drawn: the stored one may be larger than the window allows, and a null height fills it.
  const shown = (): { width: number; height: number } => {
    const rect = panelRef.current?.getBoundingClientRect();
    return { width: rect?.width || size.width, height: rect?.height || size.height || chatLimits().height };
  };

  const startDrag = (axis: Axis) => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const start = { x: event.clientX, y: event.clientY, ...shown() };
    const height = size.height;
    const previousSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";

    const move = (e: globalThis.PointerEvent) => {
      set({
        width: axis === "height" ? start.width : start.width + (start.x - e.clientX),
        height: axis === "width" ? height : start.height + (start.y - e.clientY),
      });
    };
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      document.body.style.userSelect = previousSelect;
      save();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  const onKey = (axis: "width" | "height") => (event: KeyboardEvent<HTMLDivElement>) => {
    const grow = axis === "width" ? { ArrowLeft: 1, ArrowRight: -1 } : { ArrowUp: 1, ArrowDown: -1 };
    const sign = grow[event.key as keyof typeof grow];
    if (sign === undefined) return;
    event.preventDefault();
    const now = shown();
    set(axis === "width" ? { width: now.width + sign * KEY_STEP, height: size.height } : { width: size.width, height: now.height + sign * KEY_STEP });
    save();
  };

  const limits = chatLimits();
  const drawn = { width: Math.min(size.width, limits.width), height: Math.min(size.height ?? limits.height, limits.height) };
  return (
    <>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Chat width"
        aria-valuemin={MIN_CHAT_WIDTH}
        aria-valuemax={limits.width}
        aria-valuenow={Math.round(drawn.width)}
        tabIndex={0}
        className={styles.resizeWidth}
        onPointerDown={startDrag("width")}
        onKeyDown={onKey("width")}
        onDoubleClick={reset}
        title="Drag to change the width. Double-click to reset."
      />
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Chat height"
        aria-valuemin={MIN_CHAT_HEIGHT}
        aria-valuemax={limits.height}
        aria-valuenow={Math.round(drawn.height)}
        tabIndex={0}
        className={styles.resizeHeight}
        onPointerDown={startDrag("height")}
        onKeyDown={onKey("height")}
        onDoubleClick={reset}
        title="Drag to change the height. Double-click to reset."
      />
      <div aria-hidden="true" className={styles.resizeCorner} onPointerDown={startDrag("both")} onDoubleClick={reset} />
    </>
  );
}
