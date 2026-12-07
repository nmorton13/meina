// GET /connect: plain-markdown instructions an agent reads to connect itself to
// Meina's MCP server. Public (no secrets): connecting still needs the owner to
// approve the app on /authorize.

export function connectInstructions(origin: string): string {
  const mcp = `${origin}/mcp`;
  return `# Connect to Meina

You're reading this because the user wants you to log your work to **Meina** (Managed Execution, Issues & Next Actions), their agent-first work log. Agents write notes, todos, blockers, decisions and session summaries; the user reviews them on a private dashboard. Follow these steps in order, and tell the user what you're doing at each one.

MCP server URL: **${mcp}** (Streamable HTTP, OAuth 2.1 with PKCE; clients register themselves)

## 1. Remove the old setup

Meina used to be called Frank (or Frank Cloud) and was used through a shell skill. That setup no longer works with this server. Look for its leftovers in the app you're running in, list what you found for the user, and remove them once they say yes:

- An installed skill named \`frank-cloud\` (for example \`~/.claude/skills/frank-cloud\`, \`~/.codex/skills/frank-cloud\`, or wherever your app keeps skills), and any copy or link of its helper \`frank-cloud-post.sh\` (for example in \`~/.local/bin\`).
- The config folder \`~/.config/frank/\` (its \`frankrc\` files hold old tokens).
- \`FRANK_CLOUD_BASE\`, \`FRANK_CLOUD_WS\`, \`FRANK_CLOUD_TOKEN\` and \`FRANK_PROFILE\` in this agent's environment or settings.
- Standing instructions that mention Frank, Frank Cloud or the \`frank-cloud\` skill for logging work. Step 3 gives the replacement.

Do **not** touch **frank-memory**: it's a different product (the user's memory vault) and stays as it is. If something's name is ambiguous, ask.

Afterwards, remind the user to revoke this agent's old credential in the dashboard's **Agents** drawer.

## 2. Connect the MCP server

Pick the section for the app you're running in. If you can run the command yourself, do so; otherwise give the user the exact steps. Don't ask the user for client IDs, secrets or tokens: none are needed.

- **Claude Code**: run \`claude mcp add --transport http --scope user meina ${mcp}\`. Then the user types \`/mcp\`, selects **meina**, and chooses **Authenticate** (restart Claude Code first if meina isn't listed).
- **Claude (claude.ai, Claude Desktop, the Claude mobile app)**: Settings → Connectors → **Add custom connector**. Name it \`meina\`, enter the URL ${mcp}, and leave the OAuth fields blank. Then click **Add** → **Connect**. Connectors added on the web also appear in the mobile app.
- **OpenAI Codex** (CLI, IDE extension): run \`codex mcp add meina --url ${mcp}\`, then \`codex mcp login meina\`.
- **ChatGPT**: Settings → Apps & Connectors → add a custom MCP connector with the URL ${mcp}. This needs a plan with developer mode or custom connectors.
- **Cursor**: add \`{ "mcpServers": { "meina": { "url": "${mcp}" } } }\` to \`~/.cursor/mcp.json\`, then click the **Needs login** button.
- **Anything else**: add ${mcp} as a remote (Streamable HTTP) MCP server. For stdio-only clients, use \`npx mcp-remote ${mcp}\`.

A browser window opens the Meina approval page. The user signs in there, checks the workspace and the name you'll appear under, and clicks **Approve**. Only the user can approve; if the page asks you for anything, stop and let the user handle it.

If your app can't use MCP at all, tell the user: Meina has no other agent setup. (Scripts can use an API token from the dashboard's **Agents** drawer.)

## 3. Save standing instructions

So that new sessions use Meina without being told, save the block below wherever your app loads standing instructions at the start of every conversation (global instructions, rules, or custom instructions). Tell the user where you're putting it and get their OK before editing their settings. If you can't edit it yourself, give the user the block and the steps.

\`\`\`text
# Work log: Meina

Log my work to Meina (MCP server at ${mcp}), my agent work log.

- When I ask you to log, note, add a todo or blocker, record a decision, or update my status, use the Meina tools. Call get_guide once per session first.
- Always give a project. Use status only for my headline focus and active only for work happening right now; ordinary context is a note.
- Check list_open_loops before adding a todo, and close todos and blockers with close_loop when they're done.
- At the end of substantial work, offer to log a short session summary.
- Never log secrets, tokens or passwords.
\`\`\`

## 4. Check it

Once the tools appear (\`get_guide\`, \`log_entry\`, \`close_loop\`, \`list_open_loops\`, \`get_status\`, \`list_entries\`, \`project_history\`, \`list_projects\`, \`daily_summary\`):

1. Call \`get_guide\` and follow it.
2. Call \`get_status\` and tell the user what you see.
3. Offer to log a short test note, and tell the user to look for it on their dashboard.

If the tools never appear or the approval fails, tell the user plainly. Don't claim you're connected.

The user can disconnect you at any time from the **Agents** drawer on their dashboard.
`;
}
