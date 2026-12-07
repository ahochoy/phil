import type { ComponentPropsWithoutRef } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { safeHref } from "../format";
import styles from "./ChatText.module.css";

// Light formatting only: what a chat needs. Anything else (headings aside, below) shows as its text.
const ALLOWED = ["p", "br", "strong", "em", "del", "code", "pre", "a", "ul", "ol", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"];

// A heading in a chat line reads as a bold line, not a page title.
function Heading({ node: _node, ...rest }: ComponentPropsWithoutRef<"p"> & { node?: unknown }) {
  return (
    <p>
      <strong {...rest} />
    </p>
  );
}

const components: Components = {
  a({ node: _node, href, children, ...rest }) {
    // urlTransform leaves only http(s) addresses; anything else shows as plain text.
    if (!href) return <span>{children}</span>;
    return (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  h1: Heading,
  h2: Heading,
  h3: Heading,
  h4: Heading,
  h5: Heading,
  h6: Heading,
};

/**
 * A chat message as light Markdown: **bold**, *italic*, ~~struck~~, `code`, code blocks, lists, quotes and
 * links (bare addresses too). Raw HTML is never rendered and links open only http(s) addresses, in a new tab.
 */
export function ChatText({ text }: { text: string }) {
  return (
    <div className={styles.text}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        allowedElements={ALLOWED}
        unwrapDisallowed
        components={components}
        urlTransform={(url) => safeHref(url) ?? ""}
      >
        {text}
      </Markdown>
    </div>
  );
}
