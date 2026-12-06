import { expect, test } from "vitest";
import { loadProjectContext } from "../src/context";
import type { Project } from "../src/db/repo";

function project(overrides: Partial<Project>): Project {
  return {
    id: "p1",
    name: "Acme",
    sourceKind: "github",
    sourceRef: "acme/app",
    repo: "acme/app",
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: {},
    icon: "pebble",
    description: "",
    links: [],
    archivedAt: null,
    ...overrides,
  };
}

test("loadProjectContext omits empty sections", async () => {
  const ctx = await loadProjectContext(project({ specMd: "A shop for tea.", contextMd: "  \n ", policyMd: "No PII in logs." }));
  expect(ctx).toEqual({
    sections: [
      { label: "Spec", text: "A shop for tea." },
      { label: "Policy", text: "No PII in logs." },
    ],
  });
});

test("loadProjectContext keeps Spec, Context and Policy in that order", async () => {
  const ctx = await loadProjectContext(project({ specMd: "s", contextMd: "c", policyMd: "p" }));
  expect(ctx.sections.map((s) => s.label)).toEqual(["Spec", "Context", "Policy"]);
});
