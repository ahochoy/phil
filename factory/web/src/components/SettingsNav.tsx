import { Anchor, Group } from "@mantine/core";
import { Link } from "react-router";

/** The two settings screens, one click apart. */
export function SettingsNav({ current }: { current: "budget" | "notifications" }) {
  return (
    <Group gap="md" component="nav" aria-label="Settings">
      <Anchor component={Link} to="/settings/budget" size="sm" fw={current === "budget" ? 700 : 400} aria-current={current === "budget" ? "page" : undefined}>
        Budget
      </Anchor>
      <Anchor
        component={Link}
        to="/settings/notifications"
        size="sm"
        fw={current === "notifications" ? 700 : 400}
        aria-current={current === "notifications" ? "page" : undefined}
      >
        Notifications
      </Anchor>
    </Group>
  );
}
