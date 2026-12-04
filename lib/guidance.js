// lib/guidance.js — the usage guidance given to coding agents. Shared by the MCP
// server (sent on connect) and `repo-intel init` (written into the project).

const AGENT_GUIDANCE = `## Repository Intelligence (use first)

Query the \`repo-intelligence\` MCP tools before reading or searching source files.

### Before exploring
1. \`kg_query\` \`{ "command": "query", "arg": "<keyword>" }\` to locate relevant files.
2. \`kg_query\` \`{ "command": "file", "arg": "<path>" }\` to inspect a file before opening it.
3. Use the domain tools when relevant:
   - Routes and screens: \`route_navigator\` (\`map\`, \`screen\`, \`callers\`, \`params\`)
   - Database tables and RPCs: \`supabase_mapper\` (\`map\`, \`table\`, \`who\`, \`rpc\`)
   - UI copy and translations: \`i18n_indexer\` (\`query\`)

### Before editing
- Run \`kg_query\` with \`dependents\` or \`impact\` on every file you plan to change.

### After editing
- Run \`blast_radius\` \`{ "command": "check", "arg": "<path>" }\` on each changed file.
  Fix the failures your change introduced, and report any that remain.

### Rules
- Read raw source only for the files these tools point you to.
- The MCP server refreshes the knowledge graph before \`kg_query\` and \`blast_radius\`.
  If it is still missing or stale, run:
  \`npx -y --package=@metaframelabs/repo-intelligence repo-intel watch --once --no-llm\`
- If a tool returns nothing useful, fall back to normal search and say so.`;

module.exports = { AGENT_GUIDANCE };
