import type { Env } from "./env";

export { ProjectAgent } from "./project-agent";

export default {
  async fetch(_request: Request, _env: Env): Promise<Response> {
    return new Response("phil factory", { status: 200 });
  },
} satisfies ExportedHandler<Env>;
