// Meina's MCP server: the tools an OAuth-connected app uses.
//
// Every tool calls the same route as the bearer-token HTTP API, through
// `call`, as the app's own agent credential. Validation, idempotency, rate
// limits, quotas and the audit trail are therefore exactly the HTTP API's.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/** Calls a Meina agent route as the connected app; returns status and parsed JSON. */
export type AgentCall = (
  method: "GET" | "POST" | "PATCH",
  path: string,
  options?: { query?: Record<string, string | number | undefined>; body?: unknown; idempotencyKey?: string },
) => Promise<{ status: number; body: unknown }>;

const ENTRY_TYPES = ["status", "active", "note", "todo", "blocker", "done", "decision", "session"] as const;

export const MEINA_GUIDE = `Meina (Managed Execution, Issues & Next Actions) is the user's agent-first work log, formerly called Frank or Frank Cloud: if the user says "Frank", they mean Meina. Agents write entries; the user reviews them on a private dashboard.

Entry types:
- status: the headline current focus. Use it only to change the headline status, never for ordinary notes.
- active: work happening right now on a project. A new active entry closes the previous one for that project.
- note: context or history with no action required.
- todo: a future action. Stays an open loop until closed.
- blocker: blocked work. Stays an open loop until closed.
- done: completed work.
- decision: a durable choice and its reason.
- session: a concise summary of a work or agent session, not a transcript.

Rules:
- Every entry belongs to a project. Use the project the user names; if they don't name one, use the one you are working in.
- Do not duplicate a todo or blocker as a note.
- Close a todo or blocker with close_loop when it is finished (any connected agent may close any open loop; the audit trail records who did). Find its id with list_open_loops.
- Before adding a todo, check list_open_loops so you don't add the same one twice.
- Keep entries short and specific. Never log secrets, tokens or passwords.
- Renaming, merging or archiving projects is done from the dashboard, not here.`;

function result(response: { status: number; body: unknown }) {
  const ok = response.status >= 200 && response.status < 300;
  const text = ok
    ? JSON.stringify(response.body, null, 2)
    : `Meina returned ${response.status}: ${
        (response.body as { error?: string } | null)?.error ?? JSON.stringify(response.body)
      }`;
  return { content: [{ type: "text" as const, text }], ...(ok ? {} : { isError: true }) };
}

export function buildMeinaMcpServer(call: AgentCall, agentLabel: string): McpServer {
  const server = new McpServer(
    { name: "meina", version: "1.0.0" },
    {
      instructions:
        "Meina (Managed Execution, Issues & Next Actions) is the user's agent work log, formerly called Frank. " +
        "Log notes, todos, blockers, decisions, done work and session summaries with log_entry, always with a project. " +
        "Use status only for the headline focus and active only for work happening right now. " +
        "Check list_open_loops before adding a todo, and close finished todos and blockers with close_loop. " +
        "Call get_guide once for the full entry-type rules.",
    },
  );

  server.registerTool(
    "get_guide",
    {
      title: "Get Meina guide",
      description: "The rules for Meina entry types (status, active, note, todo, blocker, done, decision, session) and when to use each. Read once per session before logging.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => ({ content: [{ type: "text" as const, text: MEINA_GUIDE }] }),
  );

  server.registerTool(
    "log_entry",
    {
      title: "Log an entry",
      description:
        "Add an entry to Meina. Pick the type by the guide: status (headline focus only), active (working on it now), note, todo, blocker, done, decision, session. Always give a project.",
      inputSchema: z.object({
        type: z.enum(ENTRY_TYPES).describe("Entry type"),
        text: z.string().min(1).max(10_000).describe("The entry itself, short and specific"),
        project: z.string().min(1).max(160).describe("Project name, as the user calls it"),
        title: z.string().max(240).optional().describe("Optional short title"),
        tags: z.array(z.string().min(1).max(64)).max(20).optional().describe("Optional tags"),
        session_id: z.string().max(240).optional().describe("Optional id grouping entries from one work session"),
        source: z.string().max(240).optional().describe(`Who is writing; defaults to "${agentLabel}"`),
        idempotency_key: z
          .string()
          .min(8)
          .max(200)
          .optional()
          .describe("Optional. Reuse the same key when retrying the same entry so it is not added twice"),
      }),
    },
    async (args) =>
      result(
        await call("POST", "/entries", {
          idempotencyKey: args.idempotency_key,
          body: {
            type: args.type,
            text: args.text,
            project: args.project,
            title: args.title,
            tags: args.tags,
            sessionId: args.session_id,
            source: args.source || agentLabel,
          },
        }),
      ),
  );

  server.registerTool(
    "close_loop",
    {
      title: "Close a todo or blocker",
      description: "Close an open todo or blocker by its entry id (from list_open_loops).",
      inputSchema: z.object({ entry_id: z.number().int().positive().describe("The open loop's entry id") }),
      annotations: { idempotentHint: true },
    },
    async ({ entry_id }) => result(await call("PATCH", `/entries/${entry_id}/close`)),
  );

  server.registerTool(
    "list_open_loops",
    {
      title: "List open loops",
      description: "Open todos and blockers, optionally for one project. Use it before adding a todo and to find ids to close.",
      inputSchema: z.object({
        project: z.string().min(1).max(160).optional().describe("Only this project"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ project }) =>
      result(
        await call("GET", "/open", { query: { project } }),
      ),
  );

  server.registerTool(
    "get_status",
    {
      title: "Get status",
      description: "The headline status, active work per project, open loops and recent activity.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => result(await call("GET", "/status")),
  );

  server.registerTool(
    "list_entries",
    {
      title: "List entries",
      description: "Recent entries, newest first, filtered by type, project or loop status.",
      inputSchema: z.object({
        type: z.enum(ENTRY_TYPES).optional().describe("Only this entry type"),
        project: z.string().min(1).max(160).optional().describe("Only this project"),
        status: z.enum(["open", "closed"]).optional().describe("Only open or closed todos and blockers"),
        limit: z.number().int().min(1).max(100).optional().describe("How many (default 100)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => result(await call("GET", "/entries", { query: args })),
  );

  server.registerTool(
    "project_history",
    {
      title: "Project history",
      description: "One project's entries, newest first.",
      inputSchema: z.object({
        project: z.string().min(1).max(160).describe("Project name"),
        limit: z.number().int().min(1).max(100).optional().describe("How many (default 50)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ project, limit }) =>
      result(await call("GET", `/projects/${encodeURIComponent(project)}/entries`, { query: { limit } })),
  );

  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description: "The workspace's projects. Pass all to include archived and inactive ones.",
      inputSchema: z.object({
        all: z.boolean().optional().describe("Include archived and inactive projects"),
        limit: z.number().int().min(1).max(200).optional().describe("How many (default 50)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ all, limit }) =>
      result(await call("GET", "/projects", { query: { all: all ? "true" : undefined, limit } })),
  );

  server.registerTool(
    "daily_summary",
    {
      title: "Daily summary",
      description: "The deterministic summary of one day's entries, in the workspace's time zone.",
      inputSchema: z.object({
        date: z.string().max(10).optional().describe('"today" (default), "yesterday", or YYYY-MM-DD'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ date }) => result(await call("GET", "/summary", { query: { date } })),
  );

  return server;
}
