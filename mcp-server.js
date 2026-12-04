#!/usr/bin/env node
// MCP server wrapper around the repo-intelligence CLI tools.
// Each tool spawns the matching scripts/<tool>.js as a child process with
// cwd pinned to the target repo, so the underlying scripts behave exactly
// as documented in README.md (they all resolve paths from process.cwd()).
// Zero-config: with no environment variables set at all, the target repo is
// simply process.cwd() — the directory this process was launched from.

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');

const { version } = require('./package.json');
const { TOOLS: TOOL_DEFS } = require('./lib/tools');
const { runScript, resolveTargetRepo } = require('./lib/run-script');
const { AGENT_GUIDANCE } = require('./lib/guidance');
const { refreshGraph } = require('./lib/watcher');

const TARGET_REPO = resolveTargetRepo();
// Tools that answer from the knowledge graph.
const GRAPH_TOOLS = new Set(['kg_query', 'blast_radius']);
const AUTO_REFRESH = process.env.REPO_INTELLIGENCE_AUTO_REFRESH !== '0';

let refreshing = null;

// Concurrent calls share one refresh. A failure must not fail the query itself.
function ensureFreshGraph() {
  refreshing ??= refreshGraph(TARGET_REPO)
    .catch((err) => console.error(`[repo-intel-mcp] graph refresh failed: ${err.message}`))
    .finally(() => { refreshing = null; });
  return refreshing;
}

function toMcpTool({ name, scriptFile, description, commands }) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          enum: commands,
          description: 'The subcommand to run.',
        },
        arg: {
          type: 'string',
          description: 'The file path / name / search term the command takes (depends on the command; some commands take no argument).',
        },
      },
      required: ['command'],
    },
    run: ({ command, arg }) => runScript(scriptFile, arg ? [command, arg] : [command], { targetRepo: TARGET_REPO }),
  };
}

const TOOLS = TOOL_DEFS.map(toMcpTool);

const server = new Server(
  { name: '@metaframelabs/repo-intelligence', version },
  { capabilities: { tools: {} }, instructions: AGENT_GUIDANCE }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = TOOLS.find(t => t.name === request.params.name);
  if (!tool) {
    return { content: [{ type: 'text', text: `Unknown tool: ${request.params.name}` }], isError: true };
  }
  const args = request.params.arguments || {};
  if (!args.command) {
    return { content: [{ type: 'text', text: 'Missing parameter: command' }], isError: true };
  }
  try {
    if (AUTO_REFRESH && GRAPH_TOOLS.has(tool.name)) await ensureFreshGraph();
    const { text, exitCode } = tool.run(args);
    return { content: [{ type: 'text', text }], isError: exitCode !== 0 && exitCode !== null };
  } catch (err) {
    return { content: [{ type: 'text', text: `Error while running tool: ${err.message}` }], isError: true };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[repo-intel-mcp] v${version} — target repo: ${TARGET_REPO}`);
}

main().catch((err) => {
  console.error('[repo-intel-mcp] startup error:', err);
  process.exit(1);
});
