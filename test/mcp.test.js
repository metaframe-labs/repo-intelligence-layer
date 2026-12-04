const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { ROOT, cleanEnv, createProject } = require('./helpers');
const { TOOLS } = require('../lib/tools');
const { version } = require('../package.json');

test('the MCP server exposes every tool and answers a graph query', async (t) => {
  const project = createProject(t, {
    'src/core.ts': 'export const core = 1;',
    'src/app.ts': 'import { core } from "./core";\nexport const app = core;',
  });
  await project.cli(['watch', '--once', '--no-llm']);

  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(ROOT, 'bin', 'mcp.js')], cwd: project.root, env: cleanEnv(), stderr: 'ignore',
  }));
  project.defer(() => client.close());

  assert.equal(client.getServerVersion().version, version);
  assert.match(client.getInstructions(), /Repository Intelligence/);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), TOOLS.map((tool) => tool.name));

  const reply = await client.callTool({ name: 'kg_query', arguments: { command: 'dependents', arg: 'src/core.ts' } });
  assert.match(reply.content[0].text, /src\/app\.ts/);
});
