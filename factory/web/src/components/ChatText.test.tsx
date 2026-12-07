import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChatText } from "./ChatText";

describe("ChatText", () => {
  it("renders bold, italic, struck text and inline code", () => {
    const { container } = render(<ChatText text={"HH-6 is **blocked** on *one* answer; ~~old~~ run `npm test` first."} />);
    expect(container.querySelector("strong")).toHaveTextContent("blocked");
    expect(container.querySelector("em")).toHaveTextContent("one");
    expect(container.querySelector("del")).toHaveTextContent("old");
    expect(container.querySelector("code")).toHaveTextContent("npm test");
    expect(container.textContent).not.toContain("**");
  });

  it("renders code blocks, lists and quotes", () => {
    const text = "Steps:\n\n1. Fix it\n2. Test it\n\n- a\n- b\n\n> quoted\n\n```ts\nconst x = 1;\n```";
    const { container } = render(<ChatText text={text} />);
    expect(container.querySelectorAll("ol li")).toHaveLength(2);
    expect(container.querySelectorAll("ul li")).toHaveLength(2);
    expect(container.querySelector("blockquote")).toHaveTextContent("quoted");
    expect(container.querySelector("pre code")).toHaveTextContent("const x = 1;");
  });

  it("makes links and bare addresses clickable, opening in a new tab", () => {
    render(<ChatText text={"See [the PR](https://github.com/acme/app/pull/7) and https://linear.app/acme/issue/ENG-1"} />);
    const pr = screen.getByRole("link", { name: "the PR" });
    expect(pr).toHaveAttribute("href", "https://github.com/acme/app/pull/7");
    expect(pr).toHaveAttribute("target", "_blank");
    expect(pr).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByRole("link", { name: "https://linear.app/acme/issue/ENG-1" })).toHaveAttribute("href", "https://linear.app/acme/issue/ENG-1");
  });

  it("never links an address that isn't http(s), and never renders raw HTML", () => {
    const { container } = render(<ChatText text={'[click](javascript:alert(1)) <img src=x onerror="alert(1)"> <b>raw</b>'} />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(container.textContent).toContain("click");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
  });

  it("shows a heading as a bold line and keeps single line breaks", () => {
    const { container } = render(<ChatText text={"# Summary\nfirst line\nsecond line"} />);
    expect(container.querySelector("h1")).toBeNull();
    expect(container.querySelector("p strong")).toHaveTextContent("Summary");
    expect(container.textContent).toContain("first line\nsecond line");
  });
});
