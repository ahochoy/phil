import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { AttachmentRef } from "../api";
import { AttachmentChip, formatLines, formatSize, SentAttachment } from "./AttachmentChip";

const text: AttachmentRef = { id: "a1", name: "build.log", kind: "text", mime: "text/plain", size: 188_416, lines: 2431 };
const image: AttachmentRef = { id: "a2", name: "shot.png", kind: "image", mime: "image/png", size: 2_516_582, lines: null };

describe("formatSize and formatLines", () => {
  it("writes sizes people can read", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(188_416)).toBe("184 KB");
    expect(formatSize(2_516_582)).toBe("2.4 MB");
  });
  it("groups the digits of a line count", () => {
    expect(formatLines(2431)).toBe("2,431 lines");
    expect(formatLines(1)).toBe("1 line");
  });
});

describe("AttachmentChip", () => {
  it("shows name and size when ready, and removes on the x", async () => {
    const onRemove = vi.fn();
    render(<AttachmentChip name="build.log" size={188_416} state="ready" onRemove={onRemove} />);
    expect(screen.getByText("build.log")).toBeInTheDocument();
    expect(screen.getByText("184 KB")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(onRemove).toHaveBeenCalled();
  });

  it("shows a spinner while uploading", () => {
    render(<AttachmentChip name="a.txt" size={10} state="uploading" onRemove={() => {}} />);
    expect(screen.getByRole("status", { name: "Uploading" })).toBeInTheDocument();
  });

  it("shows the error message", () => {
    render(<AttachmentChip name="a.png" size={10} state="error" error="That file is too large." onRemove={() => {}} />);
    expect(screen.getByRole("alert")).toHaveTextContent("That file is too large.");
  });
});

describe("SentAttachment", () => {
  it("links a text file with its size and line count", () => {
    render(<SentAttachment attachment={text} />);
    const link = screen.getByRole("link", { name: /build\.log/ });
    expect(link).toHaveAttribute("href", "/api/attachments/a1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveTextContent("2,431 lines");
    expect(link).toHaveTextContent("184 KB");
  });

  it("shows an image as a thumbnail that opens the full image", () => {
    render(<SentAttachment attachment={image} />);
    const img = screen.getByRole("img", { name: "shot.png" });
    expect(img).toHaveAttribute("src", "/api/attachments/a2");
    expect(img.closest("a")).toHaveAttribute("target", "_blank");
    expect(img.closest("a")).toHaveAttribute("href", "/api/attachments/a2");
  });
});
