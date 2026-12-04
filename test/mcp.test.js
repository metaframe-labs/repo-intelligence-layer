const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { ROOT, cleanEnv, createProject, startFakeOllama } = require('./helpers');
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

async function connect(project, env) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(ROOT, 'bin', 'mcp.js')], cwd: project.root, env: cleanEnv(env), stderr: 'ignore',
  }));
  project.defer(() => client.close());
  return async (arg) => (await client.callTool({ name: 'kg_query', arguments: { command: 'dependents', arg } })).content[0].text;
}

test('graph queries refresh the structure without calling a model, keeping summaries', async (t) => {
  const fake = await startFakeOllama(t);
  const project = createProject(t, {
    'package.json': '{}',
    'src/core.ts': 'export const core = "a value long enough to be summarized by a model";',
  });
  const dependents = await connect(project, fake.env);

  await dependents('src/core.ts');
  assert.ok(project.nodes()['src/core.ts'], 'the graph is created on the first query');
  await project.cli(['watch', '--once'], fake.env);
  fake.calls = 0;

  project.write('src/app.ts', 'import { core } from "./core";\nexport const app = core;');
  project.write('src/core.ts', 'export const core = "an edited value, still long enough to be summarized";');
  const replies = await Promise.all([dependents('src/core.ts'), dependents('src/core.ts')]);

  for (const reply of replies) assert.match(reply, /src\/app\.ts/);
  assert.equal(fake.calls, 0);
  assert.equal(project.nodes()['src/core.ts'].semantic.purpose, 'Provides a value.');

  await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.calls, 2, 'the edited and the new file are summarized');
});

test('no graph is created outside a project, or when automatic refresh is off', async (t) => {
  const outside = createProject(t, { 'src/core.ts': 'export const core = 1;' });
  await (await connect(outside))('src/core.ts');
  assert.equal(outside.exists('ai-reports'), false);

  const disabled = createProject(t, { 'package.json': '{}', 'src/core.ts': 'export const core = 1;' });
  await (await connect(disabled, { REPO_INTELLIGENCE_AUTO_REFRESH: '0' }))('src/core.ts');
  assert.equal(disabled.exists('ai-reports'), false);
});
