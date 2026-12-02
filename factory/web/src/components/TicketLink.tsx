import { Anchor, Text } from "@mantine/core";
import { safeHref } from "../format";

/** A ticket's key as an external link, or plain text when its URL is not http(s). */
export function TicketLink({ url, label }: { url: string; label: string }) {
  const href = safeHref(url);
  if (!href) return <Text span>{label}</Text>;
  return (
    <Anchor href={href} target="_blank" rel="noopener noreferrer">
      {label}
    </Anchor>
  );
}
