import type { Project } from "./db/repo";

export type ProjectContext = { sections: { label: string; text: string }[] };

// The single seam the judgements and chat read project context through. Phase 1 returns the web
// form's fields; later phases add the repository and the ticket system's documents behind it, in
// that order of precedence, without changing callers. Async for those later sources.
export async function loadProjectContext(project: Project): Promise<ProjectContext> {
  const fields: [string, string][] = [
    ["Spec", project.specMd],
    ["Context", project.contextMd],
    ["Policy", project.policyMd],
  ];
  return {
    sections: fields.filter(([, text]) => text.trim() !== "").map(([label, text]) => ({ label, text: text.trim() })),
  };
}
