import { MantineProvider } from "@mantine/core";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";
import type { QueueItem } from "../api";
import { ProjectLayout } from "../pages/ProjectLayout";
import { item, project, runSummary, stubFetch } from "../test/utils";
import { theme } from "../theme";
import { HistoryPage } from "./HistoryPage";

function queued(over: Partial<QueueItem>): QueueItem {
  return { ...item(over), run: null, budgetReason: null, syncState: "in_sync", ...over };
}

const DAY = 86_400_000;

describe("HistoryPage", () => {
  it("a project's history lists stopped, dropped, failed and merged items, newest first, each linking to its item", async () => {
    const now = Date.now();
    stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": {
        body: {
          items: [
            queued({ id: "i1", externalKey: "ENG-1", title: "Old merge", state: "merged", mergedAt: now - 40 * DAY, updatedAt: now }),
            queued({ id: "i2", externalKey: "ENG-2", title: "Gave up", state: "stopped", updatedAt: now - 2 * DAY, run: runSummary({ status: "stopped", outcome: "Stopped by you." }) }),
            queued({ id: "i3", externalKey: "ENG-3", title: "Not for Phil", state: "dropped", updatedAt: now - 3 * DAY }),
            queued({ id: "i4", externalKey: "ENG-4", title: "Fell over", state: "failed", updatedAt: now - DAY, run: runSummary({ status: "failed", outcome: "The agent produced no changes." }) }),
            queued({ id: "i5", externalKey: "ENG-5", title: "Still building", state: "building", updatedAt: now }),
          ],
        },
      },
    });
    render(
      <MantineProvider theme={theme} forceColorScheme="dark">
        <MemoryRouter initialEntries={["/projects/p1/history"]}>
          <Routes>
            <Route path="/projects/:id" element={<ProjectLayout />}>
              <Route path="history" element={<HistoryPage projectId="p1" />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </MantineProvider>,
    );

    const list = within(await screen.findByRole("list", { name: "Ended items" }));
    const rows = list.getAllByRole("listitem");
    expect(rows.map((row) => within(row).getByRole("link").textContent)).toEqual(["Fell over", "Gave up", "Not for Phil", "Old merge"]);
    expect(list.getByRole("link", { name: "Old merge" })).toHaveAttribute("href", "/projects/p1/items/i1");
    expect(rows[0]).toHaveTextContent("ENG-4");
    expect(rows[0]).toHaveTextContent("The agent produced no changes.");
    expect(within(rows[0]).getByRole("img", { name: "Needs you" })).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent("Stopped by you.");
    expect(within(rows[1]).getByRole("img", { name: "Stopped" })).toBeInTheDocument();
    expect(within(rows[2]).getByRole("img", { name: "Dropped" })).toBeInTheDocument();
    expect(rows[3]).toHaveTextContent("Merged");
    expect(within(rows[3]).getByRole("img", { name: "Done" })).toBeInTheDocument();
    expect(screen.queryByText("Still building")).not.toBeInTheDocument();
  });
});
